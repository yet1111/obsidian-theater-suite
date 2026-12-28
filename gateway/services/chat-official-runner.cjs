'use strict';

const spawn = require('child_process').spawn;
const path = require('path');
const { withArchiveFileLock } = require('../storage/cross-process-lock.cjs');
const { bindArchive, prepareOfficialArchive } = require('./chat-official-archive.cjs');

function canUseHotPool(ctx, turn) {
  const enabled = ctx.enableAgyHotPool ?? (process.env.AGY_ENABLE_HOT_POOL === '1');
  return enabled && !turn.relaySpec && !turn.isArchiveCmd && !turn.useRelayArchiveBridge
    && turn.mode === 'normal' && !turn.forceFreshOfficialBridge;
}

function createChatOfficialRunner(deps) {
  const {
    activeStreams, acquireProjectArchiveLock, lifecycle, AGY_BIN, readArchiveFingerprint,
    terminateChildProcess, MAX_STREAM_MS, createOfficialEvents,
    agyHotPool, ctx = {}, SAFE_ID_RE, STATE, buildOfficialPrompt,
  } = deps;

  async function runHotTurn(turn, runState, state, events) {
    const {
      sessionId, canonicalProjectDir, sess, agyModel, scopedSessionSettings,
      effectivePrompt, onHotPoolComplete,
    } = turn;
    const args = [
      '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--model', agyModel, '--mode', 'accept-edits', '--settings', scopedSessionSettings,
      '--disable-slash-commands',
    ];
    if (sess.cliConvId) args.push('--resume', sess.cliConvId);
    const key = {
      canonicalProjectDir, sessionId, cliConvId: sess.cliConvId || '', agyModel,
      scopedSessionSettings, AGY_BIN, signature: JSON.stringify(args.filter((arg, index) => arg !== '--resume' && args[index - 1] !== '--resume')),
    };
    const hotTurn = await agyHotPool.beginTurn({
      key, AGY_BIN, args, cwd: canonicalProjectDir,
      env: { ...process.env, PATH: `${path.join(require('os').homedir(), '.local/bin')}:${process.env.PATH || ''}` },
      message: effectivePrompt,
      timeoutMs: MAX_STREAM_MS,
      killGraceMs: 3000,
      onWrite: timestamp => {
        state.startedAt = timestamp;
        turn.emit('status', { stage: 'loading_world', hotPool: true });
      },
      onLine: line => events.handleNdjsonLine(line),
    });
    if (hotTurn.fallback) return false;
    runState.hotTurn = hotTurn;
    if (runState.aborted || lifecycle.shuttingDown) {
      runState.aborted = true;
      hotTurn.cancel('本轮已取消');
      const cancelled = await hotTurn.promise;
      if (cancelled.stderr) state.stderrBuf = cancelled.stderr;
      await events.finishProcess(null);
      runState.hotTurn = null;
      return true;
    }
    const outcome = await hotTurn.promise;
    if (outcome.stderr) state.stderrBuf = outcome.stderr;
    if (outcome.fallback && outcome.retrySafe) {
      runState.hotTurn = null;
      return false;
    }
    if (!outcome.ok) {
      state.failedError = outcome.error || 'agy 热进程失败';
      if (outcome.cancelled) runState.aborted = true;
      await events.finishProcess(-1, new Error(state.failedError));
      runState.hotTurn = null;
      return true;
    }
    await events.finishTurn();
    const resolved = state.resolvedCliConvId || outcome.resolvedCliConvId || '';
    if (state.persisted && resolved && SAFE_ID_RE.test(resolved)) hotTurn.bindConversation(resolved);
    hotTurn.complete(Boolean(state.persisted && resolved && SAFE_ID_RE.test(resolved)));
    onHotPoolComplete?.(state.persisted);
    runState.hotTurn = null;
    return true;
  }

  async function runOfficialTurn(turn) {
    const {
      projectId, requestId, taskId, sessionId, forceFreshOfficialBridge, sess, emit, isArchiveCmd, canonicalProjectDir,
    } = turn;
    const runState = { child: null, hotTurn: null, aborted: false, cancelling: false, killTimer: null, projectId, requestId, taskId };
    activeStreams.set(sessionId, runState);
    const startedAt = Date.now();
    const state = {
      archiveBefore: null, lineBuf: '', accText: '', stderrBuf: '', finalUsage: null,
      resolvedCliConvId: forceFreshOfficialBridge ? '' : (sess.cliConvId || ''),
      gotResult: false, failedError: null, finalized: false, hardTimeout: null, persisted: false,
    };
    const events = createOfficialEvents(turn, runState, state, startedAt);

    function cancelled() {
      if (lifecycle.shuttingDown) runState.aborted = true;
      return runState.aborted;
    }

    async function execute(archiveCtx) {
      try {
        const eligible = agyHotPool && canUseHotPool(ctx, turn);
        if (agyHotPool && !eligible) await agyHotPool.evictSession(sessionId);
        if (cancelled()) return events.finishProcess(null);
        if (isArchiveCmd) {
          turn.archive = await prepareOfficialArchive(turn, archiveCtx, runState, deps);
          if (cancelled()) return events.finishProcess(null);
          state.archiveBefore = readArchiveFingerprint(canonicalProjectDir);
          state.resolvedCliConvId = '';
          if (turn.archive.pendingReceipt || turn.archive.reuse) {
            turn.useRelayArchiveBridge = !!turn.relaySpec;
            return await events.finishArchiveResume();
          }
          Object.assign(turn, buildOfficialPrompt(turn));
        }
        if (eligible && await runHotTurn(turn, runState, state, events)) return;
        if (cancelled()) return events.finishProcess(null);
        await runColdTurn(deps, turn, runState, state, events);
      } catch (error) {
        await events.finishProcess(-1, error);
      }
    }
    if (!isArchiveCmd) return execute();
    let release;
    // Route cancellation normally interrupts immediately. Also honor shutdown/aborted flags set alone.
    const watch = setInterval(() => {
      if (!cancelled()) return;
      runState.cancelArchiveWait?.();
      if (runState.child && !runState.killTimer) terminateChildProcess(runState, 3000);
    }, 25).unref();
    try {
      release = await acquireProjectArchiveLock(projectId, runState, () => {
        emit('status', { stage: 'tool', label: '正在等待同项目上一次存档写入完成…' });
      });
      if (!release || cancelled()) {
        runState.aborted = true;
        return await events.finishProcess(null);
      }
      const archiveCtx = bindArchive(turn, STATE);
      if (!archiveCtx.stateDir) return await execute(archiveCtx);
      return await withArchiveFileLock(archiveCtx, runState, () => execute(archiveCtx));
    } catch (error) {
      if (state.finalized) deps.logChatError('agy', sessionId, turn.model, Date.now() - startedAt, false, error.message);
      else await events.finishProcess(-1, error);
    } finally {
      clearInterval(watch);
      release?.();
    }
  }

  return { runOfficialTurn };
}

async function runColdTurn(deps, turn, runState, state, events) {
  const { AGY_BIN, MAX_LINE_CHARS, MAX_STREAM_MS, terminateChildProcess } = deps;
  turn.emit('status', { stage: 'starting', hotPool: false });
  const { canonicalProjectDir, cliArgs } = turn;
  let child;
  try {
    child = runState.child = spawn(AGY_BIN, cliArgs, {
      cwd: canonicalProjectDir,
      env: { ...process.env, PATH: `${path.join(require('os').homedir(), '.local/bin')}:${process.env.PATH || ''}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
  } catch (error) {
    return events.finishProcess(-1, error);
  }
  state.hardTimeout = setTimeout(() => {
    if (state.finalized) return;
    state.failedError = '本次续写超过 10 分钟超时，已自动终止';
    terminateChildProcess(runState, 3000);
  }, MAX_STREAM_MS);
  state.hardTimeout.unref?.();
  child.stdout.on('data', chunk => {
    state.lineBuf += chunk;
    if (state.lineBuf.length > MAX_LINE_CHARS) state.lineBuf = state.lineBuf.slice(-MAX_LINE_CHARS);
    const lines = state.lineBuf.split('\n');
    state.lineBuf = lines.pop() || '';
    for (const line of lines) events.handleNdjsonLine(line);
  });
  child.stderr.on('data', chunk => { if (state.stderrBuf.length < 2000) state.stderrBuf += chunk; });
  let failure;
  const exit = await new Promise(resolve => {
    // 'error' may precede 'close'. Wait for stdio to drain even on a failed spawn or kill.
    child.once('error', error => { failure = error; });
    child.once('close', resolve);
    turn.onColdStart?.();
  });
  return events.finishProcess(exit, failure);
}

module.exports = { createChatOfficialRunner };
