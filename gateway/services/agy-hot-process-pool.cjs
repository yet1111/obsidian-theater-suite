'use strict';

const { spawn: nodeSpawn } = require('node:child_process');

const HOT_ARGS = Object.freeze([
  '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--mode', 'accept-edits', '--disable-slash-commands',
]);

function keySignature(key) {
  return JSON.stringify([
    key?.canonicalProjectDir || '', key?.sessionId || '', key?.cliConvId || '',
    key?.agyModel || '', key?.scopedSessionSettings || '', key?.AGY_BIN || '',
    key?.signature || HOT_ARGS,
  ]);
}

function isSameKey(left, right) {
  return keySignature(left) === keySignature(right);
}

function clearTimer(worker, name) {
  if (!worker[name]) return;
  clearTimeout(worker[name]);
  worker[name] = null;
}

function awaitClose(worker) {
  if (worker.closed) return Promise.resolve();
  return new Promise(resolve => worker.closeWaiters.push(resolve));
}

function detachWorker(state, worker) {
  clearTimer(worker, 'idleTimer');
  clearTimer(worker, 'killTimer');
  if (state.slot === worker) state.slot = null;
}

function poisonWorker(worker, signal = 'SIGTERM') {
  if (!worker) return;
  worker.poisoned = true;
  clearTimer(worker, 'idleTimer');
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  if (worker.terminating && signal !== 'SIGKILL') return;
  worker.terminating = signal !== 'SIGKILL';
  try { worker.child.kill(signal); } catch { /* process is already exiting */ }
  if (signal !== 'SIGKILL') {
    worker.killTimer = setTimeout(() => {
      worker.killTimer = null;
      if (!worker.closed) poisonWorker(worker, 'SIGKILL');
    }, worker.killGraceMs);
    worker.killTimer.unref?.();
  }
}

function armTerminationLadder(worker, initialDelay) {
  worker.killTimer = setTimeout(() => {
    worker.killTimer = null;
    if (worker.closed) return;
    try { worker.child.kill('SIGTERM'); } catch { /* process is already exiting */ }
    worker.killTimer = setTimeout(() => {
      worker.killTimer = null;
      if (!worker.closed) {
        try { worker.child.kill('SIGKILL'); } catch { /* process is already exiting */ }
      }
    }, worker.killGraceMs);
    worker.killTimer.unref?.();
  }, initialDelay);
  worker.killTimer.unref?.();
}

function terminateIdle(state, worker, closeStdin) {
  if (!worker) return Promise.resolve(false);
  if (worker.busy && !(worker.poisoned && !worker.closed)) return Promise.resolve(false);
  worker.poisoned = true;
  clearTimer(worker, 'idleTimer');
  if (closeStdin && !worker.child.stdin.destroyed && !worker.child.stdin.writableEnded) {
    try { worker.child.stdin.end(); } catch { /* stdin is already closed */ }
  }
  if (!worker.closed && !worker.killTimer) armTerminationLadder(worker, worker.killGraceMs);
  return awaitClose(worker).then(() => {
    detachWorker(state, worker);
    return true;
  });
}

function armIdle(state, worker) {
  clearTimer(worker, 'idleTimer');
  worker.idleTimer = setTimeout(() => {
    worker.idleTimer = null;
    if (state.slot !== worker || worker.busy || worker.poisoned) return;
    worker.poisoned = true;
    try { worker.child.stdin.end(); } catch { /* stdin is already closed */ }
    armTerminationLadder(worker, worker.killGraceMs);
  }, Math.max(1, state.idleMs));
  worker.idleTimer.unref?.();
}

function resolveTurn(state, worker, outcome, poison) {
  const turn = worker.turn;
  if (!turn || turn.settled) return false;
  turn.settled = true;
  clearTimeout(turn.timer);
  worker.turn = null;
  outcome.stderr = worker.stderr;
  if (poison) {
    poisonWorker(worker);
    awaitClose(worker).then(() => detachWorker(state, worker));
  }
  turn.resolve(outcome);
  return true;
}

function acceptLine(state, worker, line) {
  if (!line.trim()) return null;
  const turn = worker.turn;
  if (!turn || turn.settled) {
    poisonWorker(worker);
    return null;
  }
  let frame;
  try { frame = JSON.parse(line); } catch {
    resolveTurn(state, worker, { ok: false, error: 'agy 返回非法 NDJSON 帧', poisoned: true }, true);
    return null;
  }
  try { turn.onLine?.(line, frame); } catch (error) {
    resolveTurn(state, worker, { ok: false, error: error.message, poisoned: true }, true);
    return null;
  }
  if (frame.event === 'result') {
    const resolvedCliConvId = frame.result?.conversation_id || turn.initialCliConvId;
    resolveTurn(state, worker, { ok: true, frame, resolvedCliConvId, spawned: !worker.reused }, false);
  }
  return frame;
}

function bindWorker(state, worker) {
  const child = worker.child;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (!worker.turn && String(chunk).trim()) {
      poisonWorker(worker);
      return;
    }
    worker.buffer += chunk;
    if (worker.buffer.length > state.maxLineChars) {
      resolveTurn(state, worker, { ok: false, error: 'agy 输出行超限', poisoned: true }, true);
      return;
    }
    const lines = worker.buffer.split('\n');
    worker.buffer = lines.pop() || '';
    for (let i = 0; i < lines.length; i += 1) {
      const frame = acceptLine(state, worker, lines[i]);
      if (frame?.event !== 'result') continue;
      const trailing = `${lines.slice(i + 1).join('\n')}\n${worker.buffer}`;
      if (trailing.trim()) poisonWorker(worker);
      break;
    }
  });
  child.stderr.on('data', chunk => {
    if (worker.stderr.length < 2000) worker.stderr += chunk;
  });
  child.stdin.on('error', error => resolveTurn(state, worker, {
    ok: false, error: error.message, poisoned: true,
  }, true));
  child.once('error', error => {
    const turn = worker.turn;
    if (turn && !turn.writeInvoked) {
      resolveTurn(state, worker, { fallback: true, retrySafe: true, error: error.message }, true);
    } else {
      resolveTurn(state, worker, { ok: false, error: error.message, retrySafe: false, poisoned: true }, true);
    }
  });
  child.once('close', (code, signal) => {
    worker.closed = true;
    clearTimer(worker, 'killTimer');
    for (const done of worker.closeWaiters.splice(0)) done();
    const turn = worker.turn;
    if (turn && !turn.settled) {
      if (!turn.writeInvoked) {
        resolveTurn(state, worker, { fallback: true, retrySafe: true, error: `agy 启动失败 ${code}` }, true);
      } else {
        resolveTurn(state, worker, {
          ok: false, error: `agy 进程意外退出 ${code || signal || ''}`, retrySafe: false, poisoned: true,
        }, true);
      }
    } else {
      detachWorker(state, worker);
    }
  });
}

function createTurnHandle(state, worker, turn, promise) {
  return {
    fallback: false,
    promise,
    cancel: reason => resolveTurn(state, worker, {
      ok: false, cancelled: true, error: reason || '本轮已取消', poisoned: true,
    }, true),
    bindConversation: cliConvId => {
      if (!turn.settled || !cliConvId) return false;
      worker.boundCliConvId = cliConvId;
      worker.key = { ...worker.key, cliConvId };
      return true;
    },
    complete: reusable => {
      if (worker.turn) return false;
      if (!reusable || worker.poisoned || !worker.boundCliConvId || worker.closed) {
        if (!worker.closed) poisonWorker(worker);
        else detachWorker(state, worker);
        return false;
      }
      worker.busy = false;
      armIdle(state, worker);
      return true;
    },
  };
}

function writeTurnInput(state, worker, turn, options) {
  if (worker.turn !== turn || turn.settled) return;
  const input = JSON.stringify({ event: 'user', message: { content: options.message } }) + '\n';
  turn.writeInvoked = worker.writeInvoked = true;
  options.onWrite?.(Date.now());
  try {
    const accepted = worker.child.stdin.write(input, error => {
      if (error) resolveTurn(state, worker, {
        ok: false, error: error.message, retrySafe: false, poisoned: true,
      }, true);
    });
    if (!accepted) worker.child.stdin.once('drain', () => {});
  } catch (error) {
    resolveTurn(state, worker, { ok: false, error: error.message, retrySafe: false, poisoned: true }, true);
  }
}

function startTurn(state, worker, options, reused) {
  worker.busy = true;
  worker.reused = reused;
  worker.writeInvoked = false;
  worker.stderr = '';
  clearTimer(worker, 'idleTimer');
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  const turn = worker.turn = {
    resolve, onLine: options.onLine, initialCliConvId: worker.boundCliConvId,
    writeInvoked: false, settled: false,
  };
  const handle = createTurnHandle(state, worker, turn, promise);
  turn.timer = setTimeout(() => resolveTurn(state, worker, {
    ok: false, error: '本次续写超过 10 分钟超时', poisoned: true,
  }, true), Math.max(1, Number(options.timeoutMs) || 600000));
  turn.timer.unref?.();
  const writeIfAvailable = () => {
    if (worker.poisoned || worker.child.stdin.destroyed || worker.child.stdin.writableEnded) {
      resolveTurn(state, worker, { fallback: true, retrySafe: true }, true);
    } else {
      writeTurnInput(state, worker, turn, options);
    }
  };
  if (worker.spawned) {
    if (worker.child.exitCode !== null) resolveTurn(state, worker, { fallback: true, retrySafe: true }, true);
    else writeIfAvailable();
  } else {
    worker.child.once('spawn', () => {
      worker.spawned = true;
      writeIfAvailable();
    });
  }
  return handle;
}

function createAgyHotProcessPool({ spawn = nodeSpawn, idleMs = 600000, killGraceMs = 3000, maxLineChars = 1048576 } = {}) {
  const state = { spawn, idleMs, killGraceMs, maxLineChars, slot: null, acquiring: false, closed: false };

  async function beginTurn(options) {
    if (state.closed || state.acquiring || state.slot?.busy) {
      return { fallback: true, retrySafe: true, busy: Boolean(state.acquiring || state.slot?.busy) };
    }
    state.acquiring = true;
    try {
      const worker = state.slot;
      if (worker && (!isSameKey(worker.key, options.key) || worker.poisoned || worker.closed)) {
        await terminateIdle(state, worker, true);
      }
      if (state.closed) return { fallback: true, retrySafe: true };
      const reused = Boolean(state.slot && isSameKey(state.slot.key, options.key)
        && !state.slot.poisoned && !state.slot.closed);
      if (!reused) {
        let child;
        try {
          child = state.spawn(options.AGY_BIN, options.args, {
            cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch (error) {
          return { fallback: true, retrySafe: true, error: error.message };
        }
        state.slot = {
          child, key: options.key, busy: false, poisoned: false, closed: false, spawned: false,
          buffer: '', stderr: '', turn: null, idleTimer: null, killTimer: null, closeWaiters: [],
          killGraceMs: options.killGraceMs || state.killGraceMs,
          boundCliConvId: options.key?.cliConvId || '',
        };
        bindWorker(state, state.slot);
      }
      return startTurn(state, state.slot, options, reused);
    } finally {
      state.acquiring = false;
    }
  }

  function evictMatching(matches) {
    const worker = state.slot;
    if (!worker || !matches(worker)) return Promise.resolve(false);
    if (worker.busy && !(worker.poisoned && !worker.closed)) return Promise.resolve(false);
    return terminateIdle(state, worker, true);
  }

  function evictSession(sessionId) {
    return evictMatching(worker => worker.key?.sessionId === sessionId);
  }

  function evictProject(canonicalProjectDir) {
    return evictMatching(worker => worker.key?.canonicalProjectDir === canonicalProjectDir);
  }

  async function shutdown() {
    state.closed = true;
    const worker = state.slot;
    if (!worker) return;
    if (worker.busy) resolveTurn(state, worker, {
      ok: false, cancelled: true, error: '网关正在关闭', poisoned: true,
    }, true);
    if (!worker.closed) poisonWorker(worker);
    await awaitClose(worker);
    detachWorker(state, worker);
  }

  function inspect() {
    return {
      childCount: state.slot && !state.slot.closed ? 1 : 0,
      busy: Boolean(state.slot?.busy), poisoned: Boolean(state.slot?.poisoned),
    };
  }

  return { beginTurn, evictSession, evictProject, shutdown, inspect };
}

module.exports = { createAgyHotProcessPool, isSameKey, HOT_ARGS };
