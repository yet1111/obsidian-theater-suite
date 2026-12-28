'use strict';
const path = require('node:path');
const { createPwaHtml } = require('./pwa-html.cjs');
const { createPwaProxy } = require('./pwa-proxy.cjs');
const { createLegacyApi } = require('./pwa-api.cjs');
const { createLegacyUpgrade } = require('./pwa-upgrade.cjs');

function createLegacyPwa(ctx) {
  const {
    authState, serveStaticFile, ICONS_DIR, KIT_DIR, readUserProjects, getSidecarCache, KEY, equal,
    sendJson, requireSameOriginPost, revokeSession, clearLegacyCookie, mintSession,
    getOrMintMigratedSession, makeSessionCookie, applyMigrationCookies, desktopSession,
    getSameGenSidecars, caffeinateStatus, sidecarSlug, SIDECAR_PREFIX, SIDECAR_RE, isSameOriginHeader
  } = ctx;
  const html = createPwaHtml(ctx);
  const { resolveThemeMetaFromReq, unavailable, safeDecodeURIComponent } = html;
  const proxy = createPwaProxy({ ...ctx, ...html });
  const { handleLegacyApi } = createLegacyApi({ ...ctx, ...html });
  const { landing, refererSidecarPort, proxySidecar, proxyDesktop } = proxy;
  const { handleLegacyUpgrade, closeUpgrades } = createLegacyUpgrade({ ...ctx, ...proxy });
  async function buildManifest(isAuthed, req) {
    const themeMeta = resolveThemeMetaFromReq(req);
    const shortcuts = [
      {
        name: '最新对话',
        short_name: '最新对话',
        url: '/?source=pwa&useWebSocket=true',
        icons: [{ src: '/__lan_icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
      },
    ];
    if (isAuthed) {
      const projects = readUserProjects(getSidecarCache().sidecarProjectIds || new Set());
      for (const p of projects.slice(0, 2)) {
        shortcuts.push({
          name: p.name.slice(0, 20),
          short_name: p.name.slice(0, 12),
          url: `/__lan_go/project/${encodeURIComponent(p.id)}`,
          icons: [{ src: '/__lan_icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
        });
      }
      shortcuts.push({
        name: 'RP 伴侣全屏',
        short_name: 'RP 伴侣',
        url: '/__lan_go/sidecar/rp-companion',
        icons: [{ src: '/__lan_icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
      });
    }
    return {
      id: '/',
      name: '反重力',
      short_name: '反重力',
      description: 'Antigravity 手机独立伴侣与插件入口',
      start_url: '/?source=pwa&useWebSocket=true',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: themeMeta.bg,
      theme_color: themeMeta.bg,
      icons: [
        { src: '/__lan_icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/__lan_icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/__lan_icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
      shortcuts: shortcuts.slice(0, 4),
    };
  }

  async function handleLegacyRequest(req, res, u) {
    const isHttps = Boolean(req.socket?.encrypted);
    const auth = authState(req);
    if (u.pathname === '/manifest.webmanifest') {
      const manifest = await buildManifest(auth.ok, req);
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(manifest));
    }
    if (u.pathname === '/__lan_icons/icon-192.png') return serveStaticFile(res, path.join(ICONS_DIR, 'icon-192.png'), 'image/png');
    if (u.pathname === '/__lan_icons/icon-512.png') return serveStaticFile(res, path.join(ICONS_DIR, 'icon-512.png'), 'image/png');
    if (u.pathname === '/__lan_icons/icon-maskable-512.png') {
      return serveStaticFile(res, path.join(ICONS_DIR, 'icon-maskable-512.png'), 'image/png');
    }
    if (u.pathname === '/__lan_kit/sw.js') {
      return serveStaticFile(res, path.join(KIT_DIR, 'sw.js'), 'application/javascript; charset=utf-8', {
        'Service-Worker-Allowed': '/',
        'Cache-Control': 'no-store',
      });
    }
    const isLogin = u.pathname === '/__lan_login' && equal(u.searchParams.get('key'), KEY);
    if (!isLogin && !auth.ok) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('请使用保存的完整手机入口链接打开。');
    }

    // Handle logout BEFORE desktopSession so revocation works even if desktop is closed.
    if (u.pathname === '/__lan_api/logout') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      if (!requireSameOriginPost(req)) return sendJson(res, 403, { ok: false, error: 'Invalid origin' });
      if (auth.sid) revokeSession(auth.sid, true);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': [
          `agy_lan_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isHttps ? '; Secure' : ''}`,
          clearLegacyCookie(isHttps),
        ],
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    const migrationCookies = [];
    if (isLogin) {
      const sid = mintSession();
      migrationCookies.push(makeSessionCookie(sid, isHttps), clearLegacyCookie(isHttps));
    } else if (auth.legacy) {
      const sid = getOrMintMigratedSession();
      migrationCookies.push(makeSessionCookie(sid, isHttps), clearLegacyCookie(isHttps));
    }
    applyMigrationCookies(res, migrationCookies);

    if (u.pathname === '/__lan_kit/phone.css') {
      return serveStaticFile(res, path.join(KIT_DIR, 'phone.css'), 'text/css; charset=utf-8', { 'Cache-Control': 'no-cache' });
    }
    if (u.pathname === '/__lan_kit/phone.js') {
      return serveStaticFile(res, path.join(KIT_DIR, 'phone.js'), 'application/javascript; charset=utf-8', { 'Cache-Control': 'no-cache' });
    }

    let current;
    try {
      current = await desktopSession(u.pathname === '/__lan_health');
    } catch {
      if (u.pathname === '/__lan_health' || u.pathname.startsWith('/__lan_api/')) {
        return sendJson(res, 503, { ready: false, ok: false, error: 'Desktop session unavailable' });
      }
      return unavailable(res);
    }

    if (u.pathname === '/__lan_health') {
      const sc = await getSameGenSidecars(current);
      return sendJson(res, 200, {
        ready: true,
        generation: current.generation,
        upstreamPort: current.port,
        sidecarCount: sc ? sc.byPort.size : 0,
        caffeinate: caffeinateStatus(),
      });
    }

    const preserveKitZero = u.searchParams.get('kit') === '0';

    if (isLogin) {
      const nextProject = u.searchParams.get('project') || '';
      res.writeHead(302, {
        Location: await landing(current, nextProject, preserveKitZero),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      return res.end();
    }

    if (u.pathname.startsWith('/__lan_api/')) {
      return handleLegacyApi(req, res, u, current);
    }

    if (u.pathname.startsWith('/__lan_go/project/')) {
      const pid = safeDecodeURIComponent(u.pathname.slice('/__lan_go/project/'.length));
      if (pid === null) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('非法项目参数');
      }
      res.writeHead(302, { Location: await landing(current, pid, preserveKitZero), 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (u.pathname.startsWith('/__lan_go/sidecar/')) {
      const rawSlug = safeDecodeURIComponent(u.pathname.slice('/__lan_go/sidecar/'.length));
      if (rawSlug === null) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('非法插件参数');
      }
      const slug = sidecarSlug(rawSlug);
      const sc = await getSameGenSidecars(current);
      const entry = sc?.bySlug?.get(slug);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('未找到对应插件，请确认已在电脑端启用。');
      }
      const qs = new URLSearchParams();
      if (entry.token) qs.set('token', entry.token);
      const cid = u.searchParams.get('conversationId');
      if (cid) qs.set('conversationId', cid);
      res.writeHead(302, { Location: `${SIDECAR_PREFIX}${entry.port}/?${qs.toString()}`, 'Cache-Control': 'no-store' });
      return res.end();
    }

    const directSidecar = u.pathname.match(SIDECAR_RE);
    if (directSidecar) {
      const portStr = directSidecar[1];
      if (!directSidecar[2]) {
        res.writeHead(308, { Location: `${SIDECAR_PREFIX}${portStr}/${u.search}`, 'Cache-Control': 'no-store' });
        return res.end();
      }
      return proxySidecar(req, res, current, portStr, directSidecar[2] + u.search);
    }
    const refPort = refererSidecarPort(req, u.pathname);
    if (refPort) {
      return proxySidecar(req, res, current, refPort, u.pathname + u.search);
    }


    if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOriginHeader(req, false)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('非法来源请求');
    }
    return proxyDesktop(req, res, u, current, preserveKitZero, migrationCookies);
  }

  return { handleLegacyRequest, handleLegacyUpgrade, shutdown: closeUpgrades };
}

module.exports = { createLegacyPwa };
