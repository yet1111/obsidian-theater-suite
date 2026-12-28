'use strict';

function createEventBus(deps) {
  const { ctx, activeStreams, PROXY_REV, gatewayId } = deps;
  const MAX_EVENT_SSE_CLIENTS = Math.max(1, ctx.maxEventSseClients ?? 16);
  const MAX_EVENT_SSE_BUFFERED_BYTES = Math.max(1, ctx.maxEventSseBufferedBytes ?? 512 * 1024);
  const sseClients = new Set();
  function evictEventClient(client, destroy = false) {
    sseClients.delete(client);
    const { res } = client;
    try {
      if (destroy) res.destroy();
      else if (!res.writableEnded && !res.destroyed) res.end();
    } catch { /* closed */ }
  }

  function writeEventClient(client, payload) {
    const { res } = client;
    try {
      if (res.writableEnded || res.destroyed || (res.writableLength || 0) > MAX_EVENT_SSE_BUFFERED_BYTES) {
        evictEventClient(client, true);
        return;
      }
      const ok = res.write(payload);
      if ((res.writableLength || 0) > MAX_EVENT_SSE_BUFFERED_BYTES || (!ok && client.backpressured)) {
        evictEventClient(client, true);
      } else if (!ok) client.backpressured = true;
    } catch { evictEventClient(client, true); }
  }

  function broadcastAppEvent(eventName, data) {
    if (!sseClients.size) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(sseClients)) writeEventClient(client, payload);
  }

  const hbTimer = setInterval(() => {
    if (!sseClients.size) return;
    broadcastAppEvent('heartbeat', { ts: Date.now(), activeCount: activeStreams.size });
  }, 20000);
  hbTimer.unref?.();
  function connectEvents({req,res}) {
    req.socket?.setNoDelay?.(true);
    res.socket?.setNoDelay?.(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    while (sseClients.size >= MAX_EVENT_SSE_CLIENTS) {
      evictEventClient(sseClients.values().next().value);
    }
    const client = { res, connectedAt: Date.now(), backpressured: false };
    sseClients.add(client);
    const cleanup = () => sseClients.delete(client);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', () => evictEventClient(client, true));
    res.on('drain', () => { client.backpressured = false; });
    writeEventClient(client, `event: connected\ndata: ${JSON.stringify({ ok: true, rev: PROXY_REV, gatewayId, activeStreams: Array.from(activeStreams.keys()) })}\n\n`);
    return;

  }
  function shutdownEvents() { clearInterval(hbTimer); for (const client of Array.from(sseClients)) evictEventClient(client, true); }

  return { broadcastAppEvent, connectEvents, shutdownEvents };
}

module.exports = { createEventBus };
