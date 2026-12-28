'use strict';

const crypto = require('crypto');
const { SessionCapacityError } = require('../storage/app-sessions-store.cjs');
const { isOocInput, isOocReply } = require('./chat-turn-helpers.cjs');
const { sanitizeMountReceipt } = require('./chat-mount-receipt.cjs');

// Missing suffix means an uncached turn. An empty string is a valid cached result.
function relaySnapshot(source) {
  if (typeof source?.relayContextSuffix !== 'string') return {};
  const snapshot = { relayContextSuffix: source.relayContextSuffix };
  if (Array.isArray(source.relayLoreIds) && source.relayLoreIds.length) snapshot.relayLoreIds = [...source.relayLoreIds];
  return snapshot;
}

// Before per-variant snapshots, switching versions could leave the previous user's cache behind.
function variantContextSource(assistant, user) {
  const variants = assistant?.variants;
  if (!Array.isArray(variants) || !variants.length) return user;
  const active = variants.find(v => v?.id === assistant.activeVariantId);
  if (typeof active?.relayContextSuffix === 'string') return active;
  return variants.length === 1 ? user : null;
}

function preparePairedUser(msgs, turn, cache, findPairedUserIndex, allowRelayContext = true) {
  const { mode, targetAsstId, editUserMsgId, message } = turn;
  const target = mode === 'normal' ? -1 : msgs.findIndex(m => m?.role === 'assistant' && m.id === targetAsstId);
  const userId = mode === 'edit_last' ? editUserMsgId : cache?.userMsgId || turn.userMsg?.id;
  const index = mode === 'swipe' && target >= 0
    ? findPairedUserIndex(msgs, target)
    : userId ? msgs.findIndex(m => m?.role === 'user' && m.id === userId) : -1;
  const previous = relaySnapshot(variantContextSource(msgs[target], msgs[index]));
  const fresh = allowRelayContext && typeof cache?.relayContextSuffix === 'string';
  if (index >= 0 && (mode === 'edit_last' || mode === 'swipe' || fresh)) {
    const { relayContextSuffix, relayLoreIds, ...user } = msgs[index];
    if (mode === 'edit_last') Object.assign(user, { text: message, tsMs: Date.now() });
    const context = !allowRelayContext
      ? {}
      : mode === 'swipe' && !fresh ? previous : relaySnapshot(cache);
    msgs[index] = { ...user, ...context };
  }
  return { target, previous, current: allowRelayContext ? relaySnapshot(msgs[index]) : {} };
}

function createChatTurnPersistence(deps) {
  const {
    rollbackOrphanUserMessage, getAppSession, ensureVariantsInitialized, MAX_VARIANTS_PER_TURN,
    upsertAppSession, sanitizeLogError, logChatError, broadcastAppEvent
  } = deps;
  function createTurnPersistence(turn) {
    const {
      mode, sessionId, userMsg, sess, model, message, prevUserText,
      requestId, emit, projectId, res
    } = turn;
    const rollbackTurnOnFailure = () => {
      if (mode === 'normal') {
        return rollbackOrphanUserMessage(sessionId, userMsg?.id);
      }
      // For edit_last and swipe, disk messages were never mutated prior to commit -> already clean!
      return mode === 'edit_last';
    };

    const persistAssistantTurn = ({
      textToSave,
      usageObj,
      engineName,
      resolvedCliConvId = '',
      useRelayArchiveBridge = false,
      relayCacheMeta = null,
      mountReceipt = relayCacheMeta?.mountReceipt || null,
      archive = null,
    }) => {
      if (!textToSave) return { ok: false, error: '保存会话失败：回复为空' };
      const inputOoc = !!(turn.isOoc || userMsg?.isOoc || turn.isArchiveCmd || isOocInput(message));
      const isOoc = inputOoc || !!archive || isOocReply(textToSave);
      if (mode !== 'normal' && isOoc) {
        return { ok: false, error: '本次生成了场外回复，原正文版本已保留，请另发一条消息' };
      }
      const safeReceipt = !isOoc && !archive ? sanitizeMountReceipt(mountReceipt) : null;
      const nowTs = Date.now();
      try {
        const liveSession = getAppSession(sessionId);
        if (!liveSession) {
          return { ok: false, error: '当前会话或所属书目已被删除，未写入回复' };
        }
        const curS = { ...liveSession };
        const msgs = Array.isArray(curS.messages) ? [...curS.messages] : [];
        const summary = archive?.payload;
        const fullSave = summary?.archiveUpdated && !summary.archivePartialBatch;
        if (isOoc && !archive) {
          // A requested aside has its own CLI. A spontaneous one may have tainted the story CLI.
          if (!inputOoc && engineName === 'official') curS.needsOfficialBridge = true;
        } else if (archive && !fullSave) {
          curS.needsOfficialBridge = true;
        } else if (!useRelayArchiveBridge && resolvedCliConvId) {
          curS.cliConvId = resolvedCliConvId;
          curS.needsOfficialBridge = false;
        } else if (engineName === 'relay') {
          curS.needsOfficialBridge = true;
        }
        curS.model = model;
        if (turn.canonicalProjectDir) curS.projectPath = turn.canonicalProjectDir;
        curS.updatedAt = nowTs;
        if (!isOoc && typeof relayCacheMeta?.relayTrimAnchorId === 'string') {
          if (relayCacheMeta.relayTrimAnchorId) curS.relayTrimAnchorId = relayCacheMeta.relayTrimAnchorId;
          else delete curS.relayTrimAnchorId;
        }

        // Capture the old user before replacing its text or worldbook metadata.
        const { target: tIdx, previous, current } = preparePairedUser(
          msgs, turn, isOoc ? null : relayCacheMeta, deps.findPairedUserIndex, engineName === 'relay',
        );
        if (tIdx >= 0) {
          const target = ensureVariantsInitialized(msgs[tIdx], mode === 'edit_last' ? prevUserText : message, previous);
          const newVarId = `v_${crypto.randomBytes(4).toString('hex')}`;
          const newVar = {
            id: newVarId,
            text: textToSave,
            model,
            engine: engineName,
            tsMs: nowTs,
            usage: usageObj || null,
            userText: message,
            ...current,
            cliConvId: resolvedCliConvId || '',
            ...(requestId ? { requestId } : {}),
            ...(safeReceipt ? { mountReceipt: safeReceipt } : {}),
          };
          target.variants = [...target.variants, newVar].slice(-MAX_VARIANTS_PER_TURN);
          target.activeVariantId = newVarId;
          if (safeReceipt) target.mountReceipt = safeReceipt;
          else delete target.mountReceipt;
          target.text = textToSave;
          target.model = model;
          target.engine = engineName;
          target.tsMs = nowTs;
          target.usage = usageObj || null;
          target.cliConvId = resolvedCliConvId || '';
          if (requestId) target.replyToRequestId = requestId;
          msgs[tIdx] = target;
          curS.messages = msgs;
          upsertAppSession(curS);
          return { ok: true, message: target };
        }

        const asstId = `a_${nowTs}_${crypto.randomBytes(3).toString('hex')}`;
        if (isOoc && userMsg) {
          // Reclassify only this newly staged input, in the same commit as its response.
          const index = msgs.findIndex(m => m?.role === 'user' && m.id === userMsg.id);
          if (index >= 0) msgs[index] = { ...msgs[index], isOoc: true };
        }
        const asstMsg = {
          id: asstId,
          turnId: asstId,
          role: 'assistant',
          text: textToSave,
          tsMs: nowTs,
          model,
          engine: engineName,
          cliConvId: resolvedCliConvId || '',
          ...(requestId ? { replyToRequestId: requestId } : {}),
          ...(archive ? { ...summary, ...(fullSave ? { kind: 'save' } : {}) } : {}),
          ...(isOoc ? { isOoc: true } : {}),
          ...(safeReceipt ? { mountReceipt: safeReceipt } : {}),
          usage: usageObj || null,
        };
        curS.messages = [...msgs, asstMsg];
        if (curS.headMsgId) curS.headMsgId = asstMsg.id;
        upsertAppSession(curS);
        if (archive) {
          try { archive.confirm(); }
          catch (err) {
            // Synchronous critical section. Do not leave a terminal save marker if confirmation failed.
            upsertAppSession(liveSession);
            throw err;
          }
        }
        return { ok: true, message: asstMsg };
      } catch (err) {
        if (err instanceof SessionCapacityError) return { ok: false, error: err.message, errorCode: err.code };
        return { ok: false, error: sanitizeLogError(err?.message || '保存会话失败') };
      }
    };

    const reportPersistenceFailure = (persisted, engine, startedAt, terminal = true) => {
      if (persisted?.ok && persisted.message) return false;
      const error = '本轮回复已生成但本地落盘失败：' + (persisted?.error || '保存会话失败');
      logChatError(engine, sessionId, model, Date.now() - startedAt, false, error);
      if (terminal) {
        const failure = { error, rolledBack: false, ...(persisted?.errorCode ? { errorCode: persisted.errorCode } : {}) };
        emit('error', failure);
        broadcastAppEvent('chat_error', { projectId, sessionId, ...failure });
        if (!res.writableEnded) res.end();
      }
      return true;
    };
    return { rollbackTurnOnFailure, persistAssistantTurn, reportPersistenceFailure };
  }

  return { createTurnPersistence };
}

module.exports = { createChatTurnPersistence, variantContextSource };
