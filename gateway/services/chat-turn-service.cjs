'use strict';

function createChatTurnService(deps) {
  const {
    broadcastAppEvent, prepareChatTurn, openChatStream, createTurnPersistence, runRelayTurn,
    buildOfficialPrompt, runOfficialTurn, sendJson, activeStreams, terminateChildProcess, agyHotPool
  } = deps;
  function announceTurn(turn) {
    const {
      emit, taskId, sessionId, sess, userMsg, targetAsstId, mode, model, requestId,
      appliedDirectorNotesCount, rp, projectId
    } = turn;
    emit('session', {
      taskId,
      sessionId,
      cliConvId: sess.cliConvId || '',
      userMsgId: userMsg?.id || '',
      targetMsgId: targetAsstId,
      mode,
      model,
      requestId,
      directorNotesCount: appliedDirectorNotesCount,
    });
    emit('status', { stage: 'starting' });
    broadcastAppEvent('chat_started', {
      projectId,
      projectName: rp.project.name,
      heroineName: rp.heroineName || rp.project.name,
      sessionId,
      taskId,
    });
  }
  // Continue synchronously after the final concurrency check and reserve the slot
  // before yielding again, exactly as the original chat handler did.
  function startPreparedTurn(turn) {
    Object.assign(turn, openChatStream(turn));
    Object.assign(turn, createTurnPersistence(turn));
    announceTurn(turn);
    if (turn.relaySpec && !turn.isArchiveCmd) {
      Promise.resolve(agyHotPool?.evictSession(turn.sessionId)).catch(() => {});
      return runRelayTurn(turn);
    }
    if (!turn.isArchiveCmd) Object.assign(turn, buildOfficialPrompt(turn));
    // The SSE handler can return once the child is listening. Its runner still owns the locks.
    const spawned = new Promise(resolve => { turn.onColdStart = resolve; });
    return Promise.race([runOfficialTurn(turn), spawned]);
  }
  async function executeChatTurn(request) {
    try {
      return await prepareChatTurn(request, startPreparedTurn);
    } catch (err) {
      const { res } = request;
      if (!res.headersSent) return sendJson(res, 500, { ok: false, error: err?.message || '发送失败' });
      res.end();
    }
  }
  function shutdownChatTurns() {
    for (const runState of Array.from(activeStreams.values())) {
      runState.aborted = true;
      runState.cancelArchiveWait?.();
      try { runState.abortRelay?.(); } catch { /* keep cleaning up */ }
      // Shutdown has a shorter grace period than an earlier user cancellation.
      if (runState.killTimer) {
        clearTimeout(runState.killTimer);
        runState.killTimer = null;
      }
      terminateChildProcess(runState, 1500);
    }
    return agyHotPool?.shutdown?.();
  }

  return { executeChatTurn, shutdownChatTurns };
}

module.exports = { createChatTurnService };
