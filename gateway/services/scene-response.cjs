'use strict';

const STAGES = new Set(['preparing', 'drawing', 'receiving', 'downloading', 'saving']);
const heartbeatMs = 15_000;
const Phase = Object.freeze({READY:0, STREAMING:1, ENDING:2, CLOSED:3});

function acceptsSceneStream(header) {
  return String(header || '').split(',').some(range => {
    const [type, ...params] = range.toLowerCase().split(';').map(part => part.trim());
    if (type !== 'text/event-stream') return false;
    const weights = params.filter(part => /^q\s*=/.test(part));
    if (!weights.length) return true;
    const value = weights[0].slice(weights[0].indexOf('=') + 1).trim();
    return weights.length === 1 && /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) && Number(value) > 0;
  });
}

// This object is internal diagnostic metadata. Never spread an upstream object into the log or reply.
function sceneTransferSnapshot(value) {
  if (!value || !STAGES.has(value.stage)) return undefined;
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  return {
    stage:value.stage,
    firstByteMs:value.firstByteMs == null ? null : count(value.firstByteMs),
    relayBytes:count(value.relayBytes),
    downloadBytes:count(value.downloadBytes),
  };
}

// This response is bound to a single POST. Streaming only starts after the engine has
// acquired the generation lock. Busy/invalid requests retain their normal HTTP status.
function createSceneResponse(req, res, sendJson) {
  const stream = acceptsSceneStream(req.headers?.accept);
  let phase = Phase.READY;
  let heartbeat;
  function close() {
    if (phase === Phase.CLOSED) return;
    phase = Phase.CLOSED;
    clearInterval(heartbeat);
    res.off('close', close);
    res.off('finish', close);
    res.off('error', detach);
  }
  function detach() {
    if (phase === Phase.CLOSED) return;
    close();
    // Only the viewer is detached. The paid operation can still save its result.
    try { if (!res.destroyed) res.destroy(); } catch { /* socket already gone */ }
  }
  function listen() {
    res.once('error', detach);
    res.once('finish', close);
    res.once('close', close);
  }
  function available() {
    if (phase === Phase.CLOSED || phase === Phase.ENDING) return false;
    if (res.destroyed || res.writableEnded) close();
    return phase !== Phase.CLOSED;
  }
  function write(text) {
    try {
      if (available() && !res.write(text)) detach();
    } catch { detach(); }
  }
  function onProgress({stage, bytes}) {
    try {
      if (!available() || !STAGES.has(stage)) return;
      if (phase === Phase.READY) {
        listen();
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          'X-Accel-Buffering': 'no',
        });
        if (!available()) return;
        phase = Phase.STREAMING;
        heartbeat = setInterval(() => write(': keepalive\n\n'), heartbeatMs);
        heartbeat.unref?.();
      }
      const event = {stage, bytes:Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0};
      write('event: progress\ndata: ' + JSON.stringify(event) + '\n\n');
    } catch { detach(); }
  }
  function finish(status, payload) {
    try {
      if (!available()) return;
      const sendAsJson = phase === Phase.READY;
      phase = Phase.ENDING;
      clearInterval(heartbeat);
      if (sendAsJson) {
        listen();
        return sendJson(res, status, payload);
      }
      res.end('event: result\ndata: ' + JSON.stringify({...payload, status}) + '\n\n');
    } catch { detach(); }
  }
  return {onProgress:stream ? onProgress : undefined, finish};
}

module.exports = {createSceneResponse, sceneTransferSnapshot};
