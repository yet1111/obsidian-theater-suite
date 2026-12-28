'use strict';
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createConfig } = require('./gateway/config.cjs');
const { createNetworkAuth } = require('./gateway/network-auth.cjs');
const { createMacHostTools } = require('./gateway/mac-host-tools.cjs');
const { createDesktopBridge } = require('./gateway/desktop-bridge.cjs');
const { createTlsCertManager } = require('./gateway/tls-cert-manager.cjs');
const { mirrorTrustedSessionToRpPlugin, checkProtectedSidecarConversation } = require('./gateway/trusted-sessions.cjs');
const { LEGACY_SW_UNREGISTER_SCRIPT, retireLegacyRequest } = require('./gateway/legacy-retirement.cjs');

const { AUTH, createDesktopAuth, requireEncryptedDesktop } = require('./gateway/desktop-auth.cjs');
const { serveDesktop } = require('./routes/desktop-routes.cjs');

const ENABLE_LEGACY_PWA = process.env.AGY_ENABLE_LEGACY_PWA === '1';

// Construction is explicit: require() never reads secrets, creates timers or listens.
function createGatewayHandler(options = {}) {
  const ctx = createConfig(options);
  ctx.enableLegacyPwa = options.enableLegacyPwa ?? ENABLE_LEGACY_PWA;
  ctx.lifecycle = { shuttingDown: false };
  ctx.log = options.log || (message => console.log(new Date().toISOString(), message));
  ctx.httpAgent = new http.Agent({ keepAlive: true });
  ctx.httpsAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });
  ctx.hop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade']);
  Object.assign(ctx, createNetworkAuth(ctx));
  ctx.desktopAuth = createDesktopAuth(ctx);
  Object.assign(ctx, createMacHostTools(ctx));
  Object.assign(ctx, createDesktopBridge(ctx), options.dependencies);
  ctx.mirrorTrustedSessionToRpPlugin = mirrorTrustedSessionToRpPlugin;
  ctx.checkProtectedSidecarConversation = (current, id) => checkProtectedSidecarConversation(current, id, ctx);
  let appApiInstance;
  let legacy;

  function getAppApi() {
    if (!appApiInstance) {
      const createAppApi = options.createAppApi || require('./app-api.cjs').createAppApi;
      appApiInstance = createAppApi({ ...ctx, getMacPowerInfo: ctx.readMacPower });
    }
    return appApiInstance;
  }
  function getLegacy() {
    if (!legacy) legacy = require('./legacy/pwa-routes.cjs').createLegacyPwa(ctx);
    return legacy;
  }

  async function handleAppRequest(req, res, u) {
    if (req.method === 'GET' && u.pathname === '/__app_api/ping') {
      return getAppApi().handleAppApi(req, res, u, null, { isAuthenticated: false });
    }
    const opts = ctx.desktopAuth.authorize(req, res, u.pathname);
    if (!opts) return;
    const current = u.pathname.startsWith(AUTH) ? null
      : await ctx.desktopSession(false, { allowLaunch: false }).catch(() => null);
    if (!res.destroyed) return getAppApi().handleAppApi(req, res, u, current, opts);
  }

  async function handleRequest(req, res) {
    if (!ctx.isAllowedHostHeader(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('非法 Host 头，已拒绝访问。');
    }
    let u;
    try { u = new URL(req.url, 'http://localhost'); }
    catch { res.writeHead(400); return res.end(); }
    const staticDesktop = /^\/desktop(?:[/?]|$)/.test(req.url) || u.pathname === '/desktop' || u.pathname.startsWith('/desktop/');
    if (requireEncryptedDesktop(ctx, req, res, u.pathname, staticDesktop)) return;
    if (staticDesktop) return serveDesktop(req, res);
    if (u.pathname === '/__lan_ca.crt') {
      return ctx.serveStaticFile(res, path.join(ctx.CERTS_DIR, 'antigravity-lan-ca.crt'), 'application/x-x509-ca-cert', {
        'Content-Disposition': 'attachment; filename="Antigravity_Phone_CA.crt"', 'Cache-Control': 'no-store',
      });
    }
    if (u.pathname.startsWith('/__app_api/')) return handleAppRequest(req, res, u);
    if (!ctx.enableLegacyPwa) return retireLegacyRequest(req, res, u, ctx.sendJson);
    return getLegacy().handleLegacyRequest(req, res, u);
  }

  async function handler(req, res) {
    try { return await handleRequest(req, res); }
    catch (err) {
      ctx.log(`Request error: ${err?.message || 'unknown'}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('网关内部错误，请刷新重试。');
      } else res.destroy();
    }
  }

  handler.handleUpgrade = (req, socket, head) => {
    if (!ctx.enableLegacyPwa) {
      socket.on('error', () => {});
      return socket.end('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n');
    }
    return getLegacy().handleLegacyUpgrade(req, socket, head);
  };
  handler.shutdown = () => {
    if (ctx.lifecycle.shuttingDown) return;
    ctx.lifecycle.shuttingDown = true;
    ctx.desktopAuth.shutdown();
    appApiInstance?.shutdown?.();
    legacy?.shutdown();
    ctx.stopCaffeinate();
    if (ctx.enableLegacyPwa) ctx.saveSessions();
    ctx.httpAgent.destroy();
    ctx.httpsAgent.destroy();
  };
  handler.context = ctx;
  return handler;
}

function startGateway() {
  const handler = createGatewayHandler();
  const ctx = handler.context;
  const { BIND, HTTP_PORT, HTTPS_PORT, CERTS_DIR, PROXY_REV, log } = ctx;
  function attachCommon(server, label) {
    server.requestTimeout = 0;
    server.keepAliveTimeout = 65000;
    server.on('upgrade', handler.handleUpgrade);
    server.on('connection', socket => { if (!ctx.isAllowedPeer(socket.remoteAddress)) socket.destroy(); });
    server.on('error', error => {
      log(`${label} listener error: ${error.code || 'unknown'}`);
      if (label === 'HTTP') process.exit(1);
    });
  }
  const httpServer = http.createServer(handler);
  attachCommon(httpServer, 'HTTP');
  httpServer.listen({ port: HTTP_PORT, host: BIND, ipv6Only: false }, () =>
    log(`Phone HTTP gateway listening on ${BIND}:${HTTP_PORT}; access key stored privately`));
  const tlsCertManager = createTlsCertManager(ctx);
  let httpsServer;
  if (HTTPS_PORT > 0) {
    const tlsMaterial = tlsCertManager.ensureServerCertSync();
    if (!tlsMaterial.key || !tlsMaterial.cert) {
      log(`WARNING: HTTPS cert missing at ${CERTS_DIR}; HTTPS ${HTTPS_PORT} not started`);
    } else {
      httpsServer = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, handler);
      attachCommon(httpsServer, 'HTTPS');
      httpsServer.listen({ port: HTTPS_PORT, host: BIND, ipv6Only: false }, () =>
        log(`Phone HTTPS gateway listening on ${BIND}:${HTTPS_PORT}`));
    }
  }
  function maintain() {
    if (ctx.enableLegacyPwa) ctx.desktopSession(true).catch(() => {});
    ctx.syncAdbReverse();
    if (httpsServer) tlsCertManager.syncServerCertAsync(httpsServer).catch(() => {});
  }
  const maintenance = setInterval(maintain, 20000);
  maintenance.unref();
  maintain();
  let mdnsProc;
  try {
    const port = HTTPS_PORT > 0 ? HTTPS_PORT : HTTP_PORT;
    mdnsProc = spawn('/usr/bin/dns-sd',
      ['-R', 'ZhijianTheater', '_zhijiantheater._tcp', 'local', String(port),
        `http=${HTTP_PORT}`, `https=${HTTPS_PORT}`, `rev=${PROXY_REV}`], { stdio: 'ignore' });
    mdnsProc.on('error', () => { mdnsProc = null; });
    mdnsProc.unref?.();
    log(`Bonjour mDNS advertising _zhijiantheater._tcp on port ${port}`);
  } catch { mdnsProc = null; }

  function shutdown() {
    if (ctx.lifecycle.shuttingDown) return;
    handler.shutdown();
    clearInterval(maintenance);
    if (mdnsProc && mdnsProc.exitCode === null && mdnsProc.signalCode === null) {
      const child = mdnsProc;
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }
      }, 1500);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    }
    const exitAfterCleanup = () => setTimeout(() => process.exit(0), 1700);
    httpServer.close(() => {
      if (httpsServer) httpsServer.close(exitAfterCleanup);
      else exitAfterCleanup();
    });
    setTimeout(() => process.exit(0), 3000).unref();
  }
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, shutdown);
}

module.exports = { mirrorTrustedSessionToRpPlugin, checkProtectedSidecarConversation,
  createGatewayHandler, LEGACY_SW_UNREGISTER_SCRIPT };
if (require.main === module) startGateway();
