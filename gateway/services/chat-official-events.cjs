'use strict';
const { finishOfficialArchive } = require('./chat-official-archive.cjs');
const { buildOfficialMountReceipt, markMountReceiptPartial } = require('./chat-mount-receipt.cjs');
function createParser(turn, state, SAFE_ID_RE, MAX_OUTPUT_CHARS) {
  const { sessionId, mode, emit, isArchiveCmd, model, taskId, userMsg, targetAsstId } = turn;
  return (line) => {
    const t = line.trim();
    if (!t || state.finalized) return;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      return;
    }
    if (obj.event === 'init') {
      if (obj.conversation_id && SAFE_ID_RE.test(obj.conversation_id)) {
        state.resolvedCliConvId = obj.conversation_id;
        emit('session', { taskId, sessionId, cliConvId: state.resolvedCliConvId, userMsgId: userMsg?.id || '', targetMsgId: targetAsstId, mode, model });
      }
      emit('status', { stage: 'loading_world' });
      return;
    }
    if (obj.event === 'step_update' && obj.step_update) {
      const su = obj.step_update;
      if (su.conversation_id && SAFE_ID_RE.test(su.conversation_id)) {
        state.resolvedCliConvId = su.conversation_id;
      }
      if (su.step_type === 'agent_response') {
        if (typeof su.text_delta === 'string' && su.text_delta && state.accText.length < MAX_OUTPUT_CHARS) {
          const slice = su.text_delta.slice(0, MAX_OUTPUT_CHARS - state.accText.length);
          state.accText += slice;
          if (!isArchiveCmd) emit('delta', { text: slice });
        }
        if (su.usage) state.finalUsage = su.usage;
      } else if (su.step_type === 'tool_call' || su.step_type === 'tool_execution' || su.step_type === 'tool') {
        if (su.state === 'DONE') {
          emit('status', { stage: 'thinking' });
          return;
        }
        const name = su.tool_name || su.tool_info?.name;
        const toolName = typeof name === 'string' && /^[A-Za-z][\w.-]{0,95}$/.test(name) ? name : '';
        const label = toolName ? `正在调用工具 · ${toolName}…`
          : isArchiveCmd ? '正在写入并核对存档文件…' : '正在翻阅世界书与状态板…';
        emit('status', { stage: 'tool', label, ...(toolName && { toolName }) });
      } else if (su.step_type === 'thinking' || (su.step_type === 'user_input' && su.state === 'DONE')) {
        emit('status', { stage: 'thinking' });
      }
      return;
    }
    if (obj.event === 'result' && obj.result) {
      state.gotResult = true;
      const r = obj.result;
      if (r.conversation_id && SAFE_ID_RE.test(r.conversation_id)) {
        state.resolvedCliConvId = r.conversation_id;
      }
      if (r.usage) state.finalUsage = r.usage;
      if (r.status === 'ERROR' || r.error || (isArchiveCmd && r.status && !/^(SUCCESS|OK)$/i.test(r.status))) {
        state.failedError = String(r.error || '生成失败').slice(0, 260);
        return;
      }
      if (Array.isArray(r.denied_actions) && r.denied_actions.length > 0) {
        const deniedNames = r.denied_actions
        .map((a) => String(a?.display_name || a?.action || '受限工具').trim())
        .filter(Boolean)
        .join('、');
        state.failedError = `无头终端拦截了受限操作（${deniedNames || '权限受限'}），本轮未完成`;
        return;
      }
      const fullText = String(r.response || state.accText || '').trim().slice(0, MAX_OUTPUT_CHARS);
      if (!isArchiveCmd && !state.accText && fullText) {
        emit('delta', { text: fullText });
      }
      state.accText = fullText;
    }
  };
}

function archiveReply(text, { payload: summary, report }) {
  if (!summary.archiveUpdated) return '本次档案没有变化，未推进存档进度。';
  if (report) {
    const parts = [(report.resumed ? '续存成功，' : '') + '存档 v' + summary.archiveVersion + ' 已验真。'];
    if (summary.archivePartialBatch) parts.push('仍有 ' + summary.archiveRemainingTurns + ' 条剧情待续存，请再次发送 ((存档))。');
    if (report.moved) parts.push('已将 ' + report.moved + ' 场轮转至编年史。');
    parts.push('近场 ' + report.nearBytes + ' B，热舱 ' + report.hotBytes + ' B。');
    for (const warning of report.warnings) parts.push(warning + '。');
    return parts.join('');
  }
  if (!summary.archivePartialBatch) return text;
  return '本批已存档，仍有 ' + summary.archiveRemainingTurns + ' 条剧情待续存。请再次发送 ((存档))。';
}

function createChatOfficialEvents(deps) {
  const { activeStreams, broadcastAppEvent, hasArchiveChanged, readArchiveFingerprint, logChatError,
    toPublicVariants, SAFE_ID_RE, MAX_OUTPUT_CHARS } = deps;
  function createOfficialEvents(turn, runState, state, startedAt) {
    const { projectId, sessionId, mode, reportPersistenceFailure, persistAssistantTurn,
      rollbackTurnOnFailure, emit, res, isArchiveCmd, isOoc, canonicalProjectDir, model, rp,
      directorNotes, appliedDirectorNotesCount } = turn;
    const handleNdjsonLine = createParser(turn, state, SAFE_ID_RE, MAX_OUTPUT_CHARS);
    const duration = () => Date.now() - (state.startedAt || startedAt);
    const mountReceipt = !isArchiveCmd && !isOoc
      ? buildOfficialMountReceipt({ directorNotes, appliedDirectorNotesCount }) : null;

    function archiveChangedOnDisk() {
      return Boolean(isArchiveCmd && state.archiveBefore &&
        hasArchiveChanged(state.archiveBefore, readArchiveFingerprint(canonicalProjectDir)));
    }

    function directClassicArchiveChanged() {
      return turn.archive?.layout === 'legacy_v1' && archiveChangedOnDisk();
    }

    function fail(message) {
      const changed = directClassicArchiveChanged();
      const shouldRollback = (isArchiveCmd || !state.accText.trim()) && !changed;
      const rolledBack = shouldRollback ? rollbackTurnOnFailure() : false;
      logChatError('agy', sessionId, model, duration(), rolledBack, message);
      emit('error', { error: message, rolledBack });
      broadcastAppEvent('chat_error', { projectId, sessionId, error: message, rolledBack });
    }

    function cancel() {
      const partial = isArchiveCmd ? '' : state.accText.trim();
      if (partial) {
        const partialReceipt = mountReceipt ? markMountReceiptPartial(mountReceipt, 'turn_cancelled_partial') : null;
        const persisted = persistAssistantTurn({
          textToSave: partial, usageObj: state.finalUsage, engineName: 'official',
          resolvedCliConvId: state.resolvedCliConvId, useRelayArchiveBridge: turn.useRelayArchiveBridge,
          mountReceipt: partialReceipt,
        });
        if (reportPersistenceFailure(persisted, 'agy', startedAt, true)) return;
      } else if (mode === 'edit_last' || (isArchiveCmd && !directClassicArchiveChanged())) rollbackTurnOnFailure();
      emit('cancelled', { sessionId, partialText: partial });
      broadcastAppEvent('chat_cancelled', { projectId, sessionId });
    }

    // The previous process could have saved this assistant message before publishing
    // coverage. Keep its original request binding. Remove only this retry's staged command.
    function acknowledgeExisting(archive) {
      try {
        if (!rollbackTurnOnFailure()) throw Error('无法安全撤回重复的存档命令，请核对会话后重试');
        archive.confirm();
        return { ok: true, message: archive.existing };
      } catch (error) {
        return { ok: false, error: deps.sanitizeLogError(error.message) };
      }
    }

    function complete(finalText, archive) {
      // Identified retries need their own durable request/reply binding. Persist a
      // plain OOC acknowledgement with the usual atomic confirm, never another save.
      const replay = archive?.existing && !turn.requestId;
      const persisted = replay ? acknowledgeExisting(archive) : persistAssistantTurn({
        textToSave: finalText, usageObj: state.finalUsage, engineName: 'official',
        resolvedCliConvId: state.resolvedCliConvId, useRelayArchiveBridge: turn.useRelayArchiveBridge,
        archive: archive?.existing ? { confirm: archive.confirm } : archive,
        mountReceipt,
      });
      if (archive && !replay && !persisted?.ok && !directClassicArchiveChanged()) rollbackTurnOnFailure();
      if (reportPersistenceFailure(persisted, 'agy', state.startedAt || startedAt)) return;
      state.persisted = true;
      const asstMsg = persisted.message;
      const donePayload = {
        sessionId, cliConvId: state.resolvedCliConvId, msgId: asstMsg?.id || '',
        text: finalText, model, mode, activeVariantId: asstMsg?.activeVariantId || '',
        variantCount: Array.isArray(asstMsg?.variants) ? asstMsg.variants.length : 1,
        variants: toPublicVariants(asstMsg), durationMs: duration(), usage: state.finalUsage,
        gotResult: state.gotResult, ...archive?.payload,
      };
      // Never stream a model's unverified success claim as an archive receipt.
      if (archive) emit('delta', { text: finalText });
      emit('done', donePayload);
      broadcastAppEvent('chat_done', {
        projectId, projectName: rp.project.name, heroineName: rp.heroineName || rp.project.name,
        sessionId, msgId: donePayload.msgId, preview: finalText.replace(/\s+/g, ' ').slice(0, 72),
        durationMs: donePayload.durationMs,
      });
    }

    async function finalize(exitCode, spawnErr = null, resumeArchive = false) {
      if (state.finalized) return;
      if (state.lineBuf.trim()) handleNdjsonLine(state.lineBuf);
      state.lineBuf = '';
      state.finalized = true;
      clearTimeout(state.hardTimeout);
      clearTimeout(runState.killTimer);
      runState.killTimer = null;
      try {
        if (runState.aborted || (isArchiveCmd && deps.lifecycle?.shuttingDown)) return cancel();
        const badExit = isArchiveCmd ? exitCode !== 0 || (!resumeArchive && !state.gotResult) : exitCode !== 0 && !state.gotResult;
        if (spawnErr || state.failedError || badExit) {
          return fail(spawnErr?.message || state.failedError || state.stderrBuf.trim().slice(0, 240) ||
            (exitCode === 0 ? '存档进程未返回最终结果' : 'agy 退出码 ' + exitCode));
        }
        const text = state.accText.trim();
        if (!text && !resumeArchive) return fail(state.stderrBuf.trim().slice(0, 240) ||
          '模型未返回正文（可能触发了无头权限拦截或中途中断），请重试');
        if (!isArchiveCmd) return complete(text);
        let archive;
        try { archive = await finishOfficialArchive(turn, deps); }
        catch (error) { return fail(error.message); }
        complete(archiveReply(text, archive), archive);
      } finally {
        if (activeStreams.get(sessionId) === runState) activeStreams.delete(sessionId);
        if (!res.writableEnded) res.end();
      }
    }
    return { finalize, finishTurn: () => finalize(0), finishArchiveResume: () => finalize(0, null, true),
      finishProcess: finalize, handleNdjsonLine };
  }
  return { createOfficialEvents };
}
module.exports = { createChatOfficialEvents };
