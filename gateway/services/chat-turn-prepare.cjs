'use strict';

const crypto = require('crypto');
const { SessionCapacityError, checkMessageGrowth } = require('../storage/app-sessions-store.cjs');
const { isOocInput, isOocVariant, isStoryMessage } = require('./chat-turn-helpers.cjs');

function createTurnValidator({ findLastStoryIndex, findPairedUserIndex, isArchiveLikeOoc }) {
  function prepareTurnHistory({ mode, targetMsgId, targetUserMsgId, existingMsgs, message }) {
    let targetAsst = null;
    let editUserMsgId = '';
    let prevUserText = '';
    let historyForContext = existingMsgs;
    let userMsg = null;

    if (mode === 'swipe') {
      const lastAsstIdx = findLastStoryIndex(existingMsgs, 'assistant');
      if (lastAsstIdx < 0) {
        return { status: 400, error: '当前章节暂无可重写的上一轮正文' };
      }
      targetAsst = existingMsgs[lastAsstIdx];
      if (targetMsgId && targetAsst.id !== targetMsgId) {
        return { status: 409, error: '仅支持对最新一轮回复生成多版本，请刷新后重试' };
      }
      const pairedUserIdx = findPairedUserIndex(existingMsgs, lastAsstIdx);
      if (pairedUserIdx >= 0) {
        userMsg = existingMsgs[pairedUserIdx];
        message = String(userMsg.text || '').trim();
        historyForContext = existingMsgs.slice(0, pairedUserIdx);
      } else {
        historyForContext = existingMsgs.slice(0, lastAsstIdx);
        message = message || '继续自然承接上文剧情，换一种更细腻的画面节奏演绎这一轮。';
      }
    } else if (mode === 'edit_last') {
      const lastUserIdx = findLastStoryIndex(existingMsgs, 'user');
      if (lastUserIdx < 0) {
        return { status: 400, error: '当前章节暂无可改写的上一句发言' };
      }
      const lastUser = existingMsgs[lastUserIdx];
      if (targetUserMsgId && lastUser.id !== targetUserMsgId) {
        return { status: 409, error: '仅支持改写你发出的最新一条正文消息' };
      }
      // The first variant is created only when the edited reply actually commits.
      for (let i = lastUserIdx + 1; i < existingMsgs.length; i++) {
        const m = existingMsgs[i];
        if (!isStoryMessage(m)) continue;
        if (m.role === 'assistant') targetAsst = m;
        break;
      }
      editUserMsgId = lastUser.id;
      prevUserText = String(lastUser.text || '');
      userMsg = lastUser;
      historyForContext = existingMsgs.slice(0, lastUserIdx);
    }

    if (mode !== 'normal' && (isOocInput(userMsg?.text) || isOocVariant(targetAsst))) {
      return { status: 409, error: '目标轮含场外讨论或存档命令，不能作为正文改写' };
    }
    const isArchiveCmd = mode === 'normal' && isArchiveLikeOoc(message);
    const isOoc = isArchiveCmd || isOocInput(message);
    if (mode !== 'normal' && isOoc) {
      return { status: 400, error: '正文版本不能改为场外讨论或存档命令，请另发一条消息' };
    }
    return { targetAsstId: targetAsst?.id || '', editUserMsgId, prevUserText, historyForContext,
      userMsg, message, isArchiveCmd, isOoc };
  }

  function alreadyProcessed(messages, requestId) {
    return !!requestId && Array.isArray(messages) && messages.some(m => m && (
      (m.role === 'user' && m.requestId === requestId) || m.replyToRequestId === requestId ||
      (Array.isArray(m.variants) && m.variants.some(v => v?.requestId === requestId))));
  }

  function sanitizePlayerPersona(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const displayName = typeof raw.displayName === 'string' ? raw.displayName.replace(/[\r\n]+/g, ' ').trim().slice(0, 128) : '';
    const pronouns = typeof raw.pronouns === 'string' ? raw.pronouns.replace(/[\r\n]+/g, ' ').trim().slice(0, 48) : '';
    const personaText = typeof raw.personaText === 'string' ? raw.personaText.trim().slice(0, 3072) : '';
    if (!displayName && !personaText) return null;
    return { displayName, pronouns, personaText };
  }

  return { prepareTurnHistory, alreadyProcessed, sanitizePlayerPersona };
}

function createChatTurnPrepare(deps) {
  const {
    lifecycle, sendJson, activeStreams, MAX_CONCURRENT_STREAMS, findRpSidecar, isValidModelId,
    REQUEST_ID_RE, sanitizeDirectorNotes, SAFE_ID_RE, MAX_PROMPT_CHARS, resolveProjectInfo,
    resolveCanonicalDir, getAppSession, upsertAppSession, DEFAULT_APP_MODEL, parseRelayModelId,
    relayManager, streamJobs
  } = deps;
  const { prepareTurnHistory, alreadyProcessed, sanitizePlayerPersona } = createTurnValidator(deps);
  async function prepare({req,res,u,current,body}, onPrepared) {
    if (lifecycle.shuttingDown) return sendJson(res, 503, { ok: false, error: '网关正在关闭' });
    if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
      return sendJson(res, 429, { ok: false, error: '当前并发续写任务过多，请稍候再试' });
    }
    const entry = await findRpSidecar(current);
    const projectId = String(body.project || '').trim();
    let sessionId = String(body.sessionId || '').trim();
    const rawMode = String(body.mode || 'normal').trim().toLowerCase();
    const mode = rawMode === 'swipe' || rawMode === 'edit_last' ? rawMode : 'normal';
    const targetMsgId = String(body.targetMsgId || '').trim();
    const targetUserMsgId = String(body.targetUserMsgId || '').trim();
    let message = String(body.message || '').trim();
    const reqModel = typeof body.model === 'string' && isValidModelId(body.model.trim()) ? body.model.trim() : '';
    const rawReqId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
    if (rawReqId && !REQUEST_ID_RE.test(rawReqId)) {
      return sendJson(res, 400, { ok: false, error: '无效请求 ID 格式' });
    }
    const requestId = rawReqId;
    const directorNotes = sanitizeDirectorNotes(body.directorNotes);
    const playerPersona = sanitizePlayerPersona(body.playerPersona);

    if (!SAFE_ID_RE.test(projectId)) return sendJson(res, 400, { ok: false, error: '无效小说项目 ID' });
    if (mode !== 'swipe' && !message) return sendJson(res, 400, { ok: false, error: '消息内容不能为空' });
    if (message.length > MAX_PROMPT_CHARS) return sendJson(res, 400, { ok: false, error: '消息过长' });

    const rp = await resolveProjectInfo(entry, projectId);
    const canonicalProjectDir = resolveCanonicalDir(rp?.project?.path || '');
    if (!canonicalProjectDir) {
      return sendJson(res, 404, { ok: false, error: '未找到有效的小说项目工作目录' });
    }

    let sess = sessionId && SAFE_ID_RE.test(sessionId) ? getAppSession(sessionId) : null;
    if (mode !== 'normal' && (!sess || sess.projectId !== projectId)) {
      return sendJson(res, 404, { ok: false, error: '未找到可重写或改写的手机端会话' });
    }
    if (!sess || sess.projectId !== projectId) {
      sess = upsertAppSession({
        id: `app_${crypto.randomBytes(6).toString('hex')}`,
        projectId,
        projectName: rp.project.name,
        projectPath: canonicalProjectDir,
        cliConvId: '',
        title: rp.project.suggestedChapterTitle || rp.project.name,
        model: reqModel || DEFAULT_APP_MODEL,
        recapSnapshot: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archived: false,
        messages: [],
      });
      sessionId = sess.id;
    }
    const existingRun = activeStreams.get(sessionId);
    if (existingRun) {
      if (requestId && existingRun.requestId === requestId) {
        return sendJson(res, 409, {
          ok: false,
          code: 'IN_PROGRESS',
          duplicate: true,
          sessionId,
          requestId,
          taskId: existingRun.taskId || '',
          error: '该条消息正在生成中，无需重复发送',
        });
      }
      return sendJson(res, 409, { ok: false, error: '当前会话正在续写或停止中，请稍候' });
    }
    if (alreadyProcessed(sess.messages, requestId)) {
      return sendJson(res, 409, {
        ok: false,
        code: 'ALREADY_PROCESSED',
        duplicate: true,
        sessionId,
        requestId,
        error: '该条消息已受理，无需重复发送',
      });
    }

    const model = reqModel || sess.model || DEFAULT_APP_MODEL;
    const relaySpec = parseRelayModelId(model);
    const existingMsgs = Array.isArray(sess.messages) ? [...sess.messages] : [];
    const prepared = prepareTurnHistory({ mode, targetMsgId, targetUserMsgId, existingMsgs, message });
    if (prepared.error) return sendJson(res, prepared.status, { ok: false, error: prepared.error });
    message = prepared.message;
    const { targetAsstId, editUserMsgId, prevUserText, historyForContext, isArchiveCmd, isOoc } = prepared;
    let { userMsg } = prepared;
    const relayProfile = relaySpec ? relayManager.getProfileById(relaySpec.profileId) : null;
    if (relaySpec && !isArchiveCmd && (!relayProfile || relayProfile.enabled === false)) {
      return sendJson(res, 400, { ok: false, error: '该第三方中转站不存在或已停用，请在模型面板重新选择' });
    }
    if (lifecycle.shuttingDown) return sendJson(res, 503, { ok: false, error: '网关正在关闭' });
    // Re-check global concurrency synchronously after all awaits so concurrent arrivals never exceed cap!
    if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
      return sendJson(res, 429, { ok: false, error: '当前并发续写任务过多，请稍候再试' });
    }
    // Archive batching needs the original save markers to locate the legacy boundary.
    const priorMessagesBeforeSend = relaySpec && !isArchiveCmd ? historyForContext.filter(isStoryMessage) : historyForContext;

    // Check the entire turn before staging a user message or opening SSE.
    const added = mode === 'normal' ? 2 : targetAsstId ? 0 : 1;
    checkMessageGrowth(sess, existingMsgs.length, existingMsgs.length + added, deps.MAX_MSGS_PER_SESSION);
    if (mode === 'normal') {
      userMsg = {
        id: `u_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        role: 'user',
        text: message,
        tsMs: Date.now(),
        isOoc,
        ...(requestId ? { requestId } : {}),
      };
      sess.messages = [...existingMsgs, userMsg];
      sess.updatedAt = Date.now();
    }
    // Keep all edit/swipe changes private until a successful reply or accepted partial.
    sess = { ...sess, model, projectPath: canonicalProjectDir };
    if (mode === 'normal') upsertAppSession(sess);

    const appliedDirectorNotesCount = !isOoc && directorNotes.length > 0 ? directorNotes.length : 0;
    const streamJob = streamJobs.createJob({ projectId, sessionId, requestId, model, mode });
    const taskId = streamJob.taskId;
    return onPrepared({
      req, res, projectId, sessionId, mode, message, requestId, directorNotes, playerPersona, rp,
      canonicalProjectDir, sess, model, relaySpec, targetAsstId, editUserMsgId, prevUserText,
      userMsg, isOoc, isArchiveCmd, relayProfile, priorMessagesBeforeSend,
      appliedDirectorNotesCount, taskId
    });
  }

  async function prepareChatTurn(request, onPrepared) {
    try {
      return await prepare(request, onPrepared);
    } catch (err) {
      if (!(err instanceof SessionCapacityError) || request.res.headersSent) throw err;
      return err.send(request.res, sendJson);
    }
  }

  return { prepareChatTurn };
}

module.exports = { createChatTurnPrepare };
