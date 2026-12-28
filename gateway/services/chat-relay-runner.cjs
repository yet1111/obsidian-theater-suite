'use strict';

const { variantContextSource } = require('./chat-turn-persistence.cjs');
const { buildRelayMountReceipt, markMountReceiptPartial } = require('./chat-mount-receipt.cjs');

function relayLoreItems(ids, canonicalProjectDir, readLocalLorebookIndex, delivery) {
  const titleById = new Map();
  try {
    const entries = readLocalLorebookIndex?.(canonicalProjectDir)?.index?.entries;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        const id = typeof entry?.id === 'string' && entry.id.trim()
          ? entry.id.trim() : typeof entry?.file === 'string' ? entry.file.trim() : '';
        if (!id) continue;
        const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : id;
        titleById.set(id, title);
      }
    }
  } catch {
    // Receipt stays honest with the stable ID when a title index cannot be read.
  }
  return (Array.isArray(ids) ? ids : []).map(id => {
    const clean = String(id || '').trim();
    return clean ? { id: clean, title: titleById.get(clean) || clean, delivery } : null;
  }).filter(Boolean);
}

function createChatRelayRunner(deps) {
  const {
    activeStreams, broadcastAppEvent, redactSecretFromText, logChatError, toPublicVariants,
    buildRelayPromptPayload, relayManager, MAX_STREAM_MS, readLocalLorebookIndex
  } = deps;
  function runRelayTurn(turn) {
    const {
      projectId, requestId, taskId, sessionId, reportPersistenceFailure,
      persistAssistantTurn, mode, rollbackTurnOnFailure, emit, res, relayProfile, model, sess, rp,
      priorMessagesBeforeSend, appliedDirectorNotesCount, directorNotes, canonicalProjectDir, message,
      relaySpec, userMsg
    } = turn;
    const startedAt = Date.now();
    let finalized = false;
    let relayCacheMeta = null;
    const runState = { child: null, abortRelay: null, aborted: false, cancelling: false, killTimer: null, projectId, requestId, taskId };
    activeStreams.set(sessionId, runState);

    const finishRelay = (kind, { text = '', usage = null, error = '' } = {}) => {
      if (finalized) return;
      finalized = true;
      if (activeStreams.get(sessionId) === runState) {
        activeStreams.delete(sessionId);
      }
      if (kind === 'cancelled') {
        const partial = String(text || '').trim();
        if (partial) {
          const partialReceipt = !turn.isOoc && relayCacheMeta?.mountReceipt
            ? markMountReceiptPartial(relayCacheMeta.mountReceipt, 'turn_cancelled_partial') : null;
          const persisted = persistAssistantTurn({ textToSave: partial, usageObj: usage, engineName: 'relay', relayCacheMeta,
            mountReceipt: partialReceipt });
          if (reportPersistenceFailure(persisted, 'relay', startedAt, true)) return;
        } else if (mode === 'edit_last') {
          rollbackTurnOnFailure();
        }
        emit('cancelled', { sessionId, partialText: partial });
        broadcastAppEvent('chat_cancelled', { projectId, sessionId });
        if (!res.writableEnded) res.end();
        return;
      }
      if (kind === 'error') {
        const secret = relayProfile?.apiKey || '';
        const errMsg = redactSecretFromText(error || '第三方中转请求失败', secret);
        const rolledBack = rollbackTurnOnFailure();
        logChatError('relay', sessionId, model, Date.now() - startedAt, rolledBack, errMsg, secret);
        emit('error', { error: errMsg, rolledBack });
        broadcastAppEvent('chat_error', { projectId, sessionId, error: errMsg, rolledBack });
        if (!res.writableEnded) res.end();
        return;
      }
      const finalText = String(text || '').trim();
      if (!finalText) {
        const errMsg = '中转站未返回正文内容，请检查所选模型或重试';
        const rolledBack = rollbackTurnOnFailure();
        logChatError('relay', sessionId, model, Date.now() - startedAt, rolledBack, errMsg);
        emit('error', { error: errMsg, rolledBack });
        broadcastAppEvent('chat_error', { projectId, sessionId, error: errMsg, rolledBack });
        if (!res.writableEnded) res.end();
        return;
      }
      const persisted = persistAssistantTurn({ textToSave: finalText, usageObj: usage, engineName: 'relay', relayCacheMeta });
      if (reportPersistenceFailure(persisted, 'relay', startedAt)) return;
      const asstMsg = persisted.message;
      const donePayload = {
        sessionId,
        cliConvId: sess.cliConvId || '',
        msgId: asstMsg?.id || '',
        text: finalText,
        model,
        mode,
        activeVariantId: asstMsg?.activeVariantId || '',
        variantCount: Array.isArray(asstMsg?.variants) ? asstMsg.variants.length : 1,
        variants: toPublicVariants(asstMsg),
        durationMs: Date.now() - startedAt,
        usage,
        gotResult: true,
      };
      emit('done', donePayload);
      broadcastAppEvent('chat_done', {
        projectId,
        projectName: rp.project.name,
        heroineName: rp.heroineName || rp.project.name,
        sessionId,
        msgId: donePayload.msgId,
        preview: finalText.replace(/\s+/g, ' ').slice(0, 72),
        durationMs: donePayload.durationMs,
      });
      if (!res.writableEnded) res.end();
    };

    try {
      const contextSession = { ...sess, messages: priorMessagesBeforeSend };
      const effectiveDirectorNotes = appliedDirectorNotesCount > 0 ? [...directorNotes] : [];
      const swipeHint = mode === 'swipe'
        ? '请换一种更自然细腻的画面节奏与表达重新演绎本轮，不要重复上一稿的句式。'
        : '';
      const targetAsst = mode === 'swipe'
        ? sess.messages?.find(m => m?.id === turn.targetAsstId) : null;
      const source = mode === 'swipe' ? variantContextSource(targetAsst, userMsg) : null;
      const reuseSuffix = typeof source?.relayContextSuffix === 'string' ? source.relayContextSuffix : null;
      emit('status', { stage: 'loading_world' });
      const built = buildRelayPromptPayload({
        canonicalProjectDir,
        session: contextSession,
        message,
        directorNotes: effectiveDirectorNotes,
        playerPersona: !turn.isOoc ? turn.playerPersona : null,
        ephemeralTurnHint: swipeHint,
        reuseUserContextSuffix: reuseSuffix,
        currentUserMsgId: userMsg?.id || '',
      });
      relayCacheMeta = {
        userMsgId: userMsg?.id || '',
        relayContextSuffix: reuseSuffix !== null ? undefined : built.currentContextSuffix,
        relayLoreIds: reuseSuffix !== null ? undefined : built.newLoreIds,
        relayTrimAnchorId: built.nextTrimAnchorId || '',
      };
      const sourceReceipt = source === userMsg ? targetAsst?.mountReceipt : source?.mountReceipt;
      const upstreamReceipt = reuseSuffix !== null && sourceReceipt?.channel === 'relay'
        ? sourceReceipt : null;
      const receiptLore = relayLoreItems(
        reuseSuffix !== null ? source?.relayLoreIds : built.newLoreIds,
        canonicalProjectDir,
        readLocalLorebookIndex,
        reuseSuffix !== null ? 'reused' : 'added',
      );
      if (!turn.isOoc) {
        const reuseReasons = (upstreamReceipt?.unobservedReasons || [])
          .filter(reason => reason !== 'turn_cancelled_partial');
        const reuseCoverage = upstreamReceipt
          ? (reuseReasons.length ? upstreamReceipt.coverage : 'complete') : 'partial';
        relayCacheMeta.mountReceipt = reuseSuffix === null
          ? buildRelayMountReceipt({ lore: receiptLore, directorNotes: effectiveDirectorNotes })
          : buildRelayMountReceipt({
            lore: upstreamReceipt?.lore?.length ? upstreamReceipt.lore : receiptLore,
            delivery: 'reused',
            directorNotes: upstreamReceipt?.directorNotes?.items || [],
            coverage: reuseCoverage,
            unobservedReasons: upstreamReceipt ? reuseReasons : ['relay_reused_notes_unobserved'],
          });
      }
      emit('status', {
        stage: 'thinking',
        label: built.matchedLoreCount > 0 ? `已挂载 ${built.matchedLoreCount} 条新世界书 · 云端思考中…` : undefined,
      });
      const handle = relayManager.streamRelayChat({
        profile: relayProfile,
        modelId: relaySpec.modelId,
        systemPrompt: built.systemPrompt,
        turns: built.turns,
        sessionId,
        heroineName: rp.heroineName || '她',
        timeoutMs: MAX_STREAM_MS,
        onStatus: (stage, label) => emit('status', { stage, label }),
        onDelta: (piece) => emit('delta', { text: piece }),
        onDone: (finalText, usageObj) => finishRelay('done', { text: finalText, usage: usageObj }),
        onError: (errMsg) => finishRelay('error', { error: errMsg }),
      });
      runState.abortRelay = () => {
        const partial = handle.getPartialText();
        finishRelay('cancelled', { text: partial });
        handle.abort();
      };
    } catch (err) {
      finishRelay('error', { error: err?.message || '构造中转请求失败' });
    }
    return;
  }

  return { runRelayTurn };
}

module.exports = { createChatRelayRunner };
