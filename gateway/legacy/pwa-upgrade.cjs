'use strict';
const { WebSocketServer, WebSocket } = require('../vendor/ws');

function createLegacyUpgrade(ctx) {
  const {
    MAX_WS_PAYLOAD, MAX_WS_CLIENTS, MAX_WS_BUFFERED, WS_PROTO_RE, isAllowedHostHeader,
    isSameOriginHeader, authState, desktopSession, SIDECAR_RE, getSidecarEntry, UPSTREAM,
    sidecarHeaders, mainHeaders, trackSessionSocket, sessions, log
  } = ctx;
  let wsPending = 0;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD,
    handleProtocols: (_protocols, req) => req.agyUpstreamProtocol || false,
  });

  async function handleLegacyUpgradeInner(req, socket, head) {
    socket.on('error', () => {});
    if (!isAllowedHostHeader(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!isSameOriginHeader(req, true)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const auth = authState(req);
    if (!auth.ok) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (wss.clients.size + wsPending >= MAX_WS_CLIENTS) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }

    let u;
    try {
      u = new URL(req.url, 'http://localhost');
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }

    const rawProtocols = String(req.headers['sec-websocket-protocol'] || '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    for (const p of rawProtocols) {
      if (!WS_PROTO_RE.test(p)) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        return;
      }
    }
    const protocols = Array.from(new Set(rawProtocols));

    wsPending += 1;
    let pendingReleased = false;
    const releasePending = () => {
      if (!pendingReleased) {
        pendingReleased = true;
        wsPending = Math.max(0, wsPending - 1);
      }
    };

    try {
      let current;
      try {
        current = await desktopSession();
      } catch {
        releasePending();
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }

      let targetUrl;
      let h;
      const scMatch = u.pathname.match(SIDECAR_RE);
      if (scMatch) {
        const entry = await getSidecarEntry(current, scMatch[1]);
        if (!entry) {
          releasePending();
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        const subPath = (scMatch[2] || '/') + u.search;
        targetUrl = `ws://${UPSTREAM}:${entry.port}${subPath}`;
        h = sidecarHeaders(req, entry, false);
      } else {
        targetUrl = `wss://${UPSTREAM}:${current.port}${req.url}`;
        h = mainHeaders(req, current);
      }

      for (const k of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']) {
        delete h[k];
      }

      const remote = new WebSocket(targetUrl, protocols, {
        headers: h,
        rejectUnauthorized: false,
        handshakeTimeout: 7000,
        maxPayload: MAX_WS_PAYLOAD,
      });

      remote.on('open', () => {
        releasePending();
        if (socket.destroyed || wss.clients.size >= MAX_WS_CLIENTS) return remote.terminate();
        req.agyUpstreamProtocol = remote.protocol;
        wss.handleUpgrade(req, socket, head, (local) => {
          relaySockets(local, remote, auth, req);
        });
      });
      remote.on('error', () => {
        releasePending();
        socket.destroy();
      });
      socket.on('close', () => {
        releasePending();
        if (remote.readyState !== WebSocket.CLOSED) remote.terminate();
      });
    } catch (err) {
      releasePending();
      throw err;
    }
  }

  function handleLegacyUpgrade(req, socket, head) {
    handleLegacyUpgradeInner(req, socket, head).catch((err) => {
      log(`WS upgrade error: ${err?.message || 'unknown'}`);
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    });
  }


  function relaySockets(local, remote, auth, req) {
    trackSessionSocket(auth.sid, local);
    local.isAlive = true;
    remote.isAlive = true;
    local.on('pong', () => {
      local.isAlive = true;
    });
    remote.on('pong', () => {
      remote.isAlive = true;
    });
    const heartbeat = setInterval(() => {
      if (auth.sid && !sessions.has(auth.sid)) {
        local.terminate();
        remote.terminate();
        return;
      }
      if (!local.isAlive || !remote.isAlive) {
        local.terminate();
        remote.terminate();
        return;
      }
      local.isAlive = false;
      remote.isAlive = false;
      if (local.readyState === WebSocket.OPEN) local.ping();
      if (remote.readyState === WebSocket.OPEN) remote.ping();
    }, 30000);
    local.on('message', (data, binary) => {
      if (remote.readyState !== WebSocket.OPEN) return;
      const sz = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data));
      if (remote.bufferedAmount + sz > MAX_WS_BUFFERED) return remote.terminate();
      remote.send(data, { binary });
    });
    remote.on('message', (data, binary) => {
      if (local.readyState !== WebSocket.OPEN) return;
      const sz = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data));
      if (local.bufferedAmount + sz > MAX_WS_BUFFERED) return local.terminate();
      local.send(data, { binary });
    });
    const close = () => clearInterval(heartbeat);
    local.on('close', () => {
      close();
      remote.close();
    });
    remote.on('close', () => {
      close();
      local.close();
    });
    local.on('error', () => remote.terminate());
    remote.on('error', () => local.terminate());
    wss.emit('connection', local, req);
  }

  return { handleLegacyUpgrade, closeUpgrades: () => { wss.clients.forEach(c => c.terminate()); wss.close(); } };
}

module.exports = { createLegacyUpgrade };
