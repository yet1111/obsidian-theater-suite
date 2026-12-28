'use strict';

const { isOocVariant } = require('../services/chat-turn-helpers.cjs');
const { requestStatus } = require('../services/chat-request-status.cjs');

class SwipeSelectionError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function createSwipeSelectHandler(deps) {
  const { sendJson, SAFE_ID_RE, activeStreams, findPairedUserIndex, loadAppSessionsStore,
    findLastStoryIndex, mutateAppSession, toPublicVariants, agyHotPool } = deps;

  function checkIdle(sessionId) {
    if (activeStreams.has(sessionId)) {
      throw new SwipeSelectionError(409, '当前会话正在生成中，请稍后再切换版本');
    }
  }

  function target(curS, msgId, variantId, expected) {
    if (!Array.isArray(curS?.messages)) throw new SwipeSelectionError(404, '目标会话不存在');
    const idx = curS.messages.findIndex(m => m?.role === 'assistant' && m.id === msgId);
    if (idx < 0) throw new SwipeSelectionError(404, '未找到目标回复消息');
    if (idx !== findLastStoryIndex(curS.messages, 'assistant')) {
      throw new SwipeSelectionError(409, '仅支持切换最新一轮回复的版本，避免破坏后续剧情上下文');
    }
    const asst = curS.messages[idx];
    if (expected !== undefined && (asst.activeVariantId || '') !== expected) {
      throw new SwipeSelectionError(409, '当前版本已变化，请刷新后重试', 'VARIANT_CHANGED');
    }
    const picked = Array.isArray(asst.variants) && asst.variants.find(v => v?.id === variantId);
    if (!picked) throw new SwipeSelectionError(404, '目标版本不存在');
    if (isOocVariant(picked)) {
      throw new SwipeSelectionError(409, '不能将场外讨论或存档命令切换为正文版本');
    }
    return { idx, asst, picked };
  }

  function select(curS, msgId, variantId, expected) {
    const { idx, asst, picked } = target(curS, msgId, variantId, expected);
    const switched = asst.activeVariantId !== picked.id;
    asst.activeVariantId = picked.id;
    asst.text = picked.text;
    asst.model = picked.model || asst.model || '';
    asst.engine = picked.engine || asst.engine || '';
    asst.usage = picked.usage || null;
    asst.cliConvId = picked.cliConvId || '';
    if (picked.mountReceipt) asst.mountReceipt = picked.mountReceipt;
    else delete asst.mountReceipt;

    let pairedUserMsgId = '';
    let pairedUserText = '';
    const uIdx = findPairedUserIndex(curS.messages, idx);
    if (uIdx >= 0 && switched) {
      const user = curS.messages[uIdx];
      delete user.relayContextSuffix;
      delete user.relayLoreIds;
      if (typeof picked.relayContextSuffix === 'string') {
        user.relayContextSuffix = picked.relayContextSuffix;
        if (Array.isArray(picked.relayLoreIds) && picked.relayLoreIds.length) user.relayLoreIds = [...picked.relayLoreIds];
      }
    }
    if (uIdx >= 0 && typeof picked.userText === 'string' && picked.userText.trim()) {
      curS.messages[uIdx].text = picked.userText;
      pairedUserMsgId = curS.messages[uIdx].id || '';
      pairedUserText = picked.userText;
    }

    // Keep Official CLI session clean if user switches to a variant without a matching cliConvId
    if (picked.cliConvId) {
      curS.cliConvId = picked.cliConvId;
      curS.needsOfficialBridge = false;
    } else {
      curS.needsOfficialBridge = true;
    }
    curS.updatedAt = Date.now();
    return { projectId: curS.projectId, reply: {
      msgId: asst.id, activeVariantId: asst.activeVariantId, text: asst.text, model: asst.model || '',
      pairedUserMsgId, pairedUserText, variants: toPublicVariants(asst),
    } };
  }

  return async function handleChatSwipeSelect({ res, body }) {
    try {
      const sessionId = String(body.sessionId || '').trim();
      const msgId = String(body.msgId || '').trim();
      const variantId = String(body.variantId || '').trim();
      if (!SAFE_ID_RE.test(sessionId) || !SAFE_ID_RE.test(msgId) || !SAFE_ID_RE.test(variantId)) {
        return sendJson(res, 400, { ok: false, error: '无效会话、消息或版本 ID' });
      }
      checkIdle(sessionId);
      const { expectedActiveVariantId, operationId } = body;
      target(loadAppSessionsStore().sessions[sessionId], msgId, variantId, expectedActiveVariantId);
      await agyHotPool?.evictSession(sessionId);

      const { projectId, reply } = mutateAppSession(sessionId, curS => {
        checkIdle(sessionId);
        return select(curS, msgId, variantId, expectedActiveVariantId);
      });
      const echo = typeof operationId === 'string' && /^op_[0-9a-f]{32}$/.test(operationId) ? { operationId } : {};
      deps.broadcastAppEvent?.('session_updated', { projectId, sessionId, action: 'swipe_select', ...echo });
      return sendJson(res, 200, { ok: true, sessionId, ...reply });
    } catch (err) {
      if (err instanceof SwipeSelectionError) {
        return sendJson(res, err.status, { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
      }
      const safe = typeof err?.message === 'string' && err.message && !/[/\\]/.test(err.message);
      return sendJson(res, 500, { ok: false, error: safe ? err.message : '切换回复版本失败' });
    }
  };
}

function createChatQueryHandlers(deps) {
  const { sendJson, SAFE_ID_RE, REQUEST_ID_RE, streamJobs } = deps;
  async function handleChatResume({ req, res, u }) {
    const taskId = String(u.searchParams.get('taskId') || '').trim();
    const sessionId = String(u.searchParams.get('sessionId') || '').trim();
    const requestId = String(u.searchParams.get('requestId') || '').trim();
    const afterSeq = Number(u.searchParams.get('afterSeq') || 0);
    if (!taskId && !sessionId && !requestId) {
      return sendJson(res, 400, { ok: false, error: '请提供 taskId、sessionId 或 requestId' });
    }
    if (taskId && !/^tsk_[a-zA-Z0-9_-]{8,48}$/.test(taskId)) {
      return sendJson(res, 400, { ok: false, error: '无效任务 ID' });
    }
    if (sessionId && !SAFE_ID_RE.test(sessionId)) {
      return sendJson(res, 400, { ok: false, error: '无效会话 ID' });
    }
    if (requestId && !REQUEST_ID_RE.test(requestId)) {
      return sendJson(res, 400, { ok: false, error: '无效请求 ID' });
    }
    const resolveRolledBack = job => {
      if (!job?.sessionId || !job?.requestId) return null;
      return requestStatus(deps, { sessionId: job.sessionId, requestId: job.requestId }, job, false).status === 'rolled_back';
    };
    const attached = streamJobs.attachResumeStream(req, res, { taskId, sessionId, requestId, afterSeq, resolveRolledBack });
    if (!attached.ok) {
      return sendJson(res, 404, { ok: false, code: 'JOB_NOT_FOUND', error: '该流式任务记录已过期或不存在' });
    }
  }

  async function handleChatRequestStatus({ res, u }) {
    const sessionId = String(u.searchParams.get('sessionId') || '').trim();
    const requestId = String(u.searchParams.get('requestId') || '').trim();
    if (!SAFE_ID_RE.test(sessionId) || !REQUEST_ID_RE.test(requestId)) {
      return sendJson(res, 400, { ok: false, error: '无效会话或请求 ID' });
    }
    const query = { sessionId, requestId };
    const result = requestStatus(deps, query, streamJobs.findJob(query), true);
    return sendJson(res, 200, { ok: true, ...query, ...result });
  }

  return { handleChatResume, handleChatRequestStatus };
}

function createChatRoutes(deps) {
  const { sendJson, SAFE_ID_RE, activeStreams, terminateChildProcess, executeChatTurn } = deps;
  const { handleChatResume, handleChatRequestStatus } = createChatQueryHandlers(deps);
  async function handleChatCancel({ req, res, u, current, body }) {
    const pathname = u.pathname;

    const sessionId = String(body.sessionId || '').trim();
    const active = activeStreams.get(sessionId);
    if (active) {
      const mismatch = ['taskId', 'requestId'].some(key => {
        const value = body[key];
        return value != null && value !== '' && (typeof value !== 'string' || !value.trim() || value.trim() !== active[key]);
      });
      if (mismatch) {
        return sendJson(res, 409, { ok: false, code: 'TASK_MISMATCH', cancelled: false, cancelling: false,
          error: '当前生成任务已变化，已忽略过期的停止请求' });
      }
      active.aborted = true;
      active.cancelling = true;
      active.cancelArchiveWait?.();
      if (typeof active.abortRelay === 'function') {
        try {
          active.abortRelay();
        } catch {
          /* ignore */
        }
        return sendJson(res, 200, { ok: true, cancelled: true, cancelling: true });
      }
      if (typeof active.hotTurn?.cancel === 'function') {
        active.hotTurn.cancel('本轮已取消');
        return sendJson(res, 200, { ok: true, cancelled: true, cancelling: true });
      }
      terminateChildProcess(active, 3000);
      return sendJson(res, 200, { ok: true, cancelled: true, cancelling: true });
    }
    return sendJson(res, 200, { ok: true, cancelled: false, cancelling: false });

  }

  async function handleChatStream({ req, res, u, current, body }) {
    const pathname = u.pathname;
    return executeChatTurn({req,res,u,current,body});
  }

  return { "GET /__app_api/chat/resume": handleChatResume,
    "GET /__app_api/chat/request-status": handleChatRequestStatus,
    "POST /__app_api/chat/swipe/select": createSwipeSelectHandler(deps),
    "POST /__app_api/chat/cancel": handleChatCancel,
    "POST /__app_api/chat/stream": handleChatStream };
}

module.exports = { createChatRoutes };
