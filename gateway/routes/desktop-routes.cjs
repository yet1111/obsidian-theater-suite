'use strict';
const path = require('node:path');
const { AUTH, COOKIE, desktopCookie } = require('../gateway/desktop-auth.cjs');
const { resolveCanonicalDir, safeResolveInside, readBoundedFileNoFollow } = require('../storage/safe-fs.cjs');

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
  "font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const types = { '.mjs': 'text/javascript', '.css': 'text/css' };

function serveDesktop(req, res, dir = path.join(__dirname, '..', 'desktop')) {
  const raw = req.url.split('?')[0];
  const html = raw === '/desktop' || raw === '/desktop/';
  function deny(status) { res.writeHead(status, { 'Cache-Control': 'no-store' }); res.end(); }
  if (!['GET', 'HEAD'].includes(req.method)) return deny(405);
  let relative;
  try { relative = html ? 'index.html' : decodeURIComponent(raw.slice('/desktop/'.length)); }
  catch { return deny(404); }
  if (!html && (!raw.startsWith('/desktop/assets/') ||
      !/^assets\/(?:[\w-]+\/)*[\w-][\w.-]*$/.test(relative))) return deny(404);
  const type = html ? 'text/html' : types[path.extname(relative)];
  const root = resolveCanonicalDir(dir);
  if (!type || !root || root !== path.join(resolveCanonicalDir(path.dirname(dir)), path.basename(dir))) return deny(404);
  const target = safeResolveInside(root, relative);
  if (!target || target !== path.join(root, relative)) return deny(404);
  const result = readBoundedFileNoFollow(target, 512 * 1024);
  if (!result.ok) return deny(result.status);
  res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Content-Length': Buffer.byteLength(result.content),
    'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Cache-Control': html ? 'no-store' : 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : result.content);
}

function createDesktopRoutes({ ctx, gatewayId }) {
  const { sendJson, desktopAuth } = ctx;
  function view(s) {
    const { createdAt, lastSeen, expiresAt } = s;
    return { ok: true, authenticated: true, gatewayId, csrfToken: s.csrfToken,
      session: { idPrefix: s.sid.slice(0, 8), createdAt, lastSeen, expiresAt } };
  }
  function session({ req, res, desktopSession }) {
    if (desktopSession) return sendJson(res, 200, { ...view(desktopSession), activeSessionCount: desktopSession.activeSessionCount });
    if (Object.hasOwn(ctx.parseCookies(req), COOKIE)) res.setHeader('Set-Cookie', desktopCookie(req));
    return sendJson(res, 200, { ok: true, authenticated: false, gatewayId });
  }
  function login({ req, res, body }) {
    const result = desktopAuth.login(req.socket.remoteAddress, body);
    if (!result.session) {
      const { status, errorCode, error } = result;
      return sendJson(res, status, { ok: false, errorCode, error });
    }
    res.setHeader('Set-Cookie', desktopCookie(req, result.session.sid));
    return sendJson(res, 200, view(result.session));
  }
  function logout({ req, res, desktopSession }) {
    if (!desktopSession) return sendJson(res, 401, { ok: false, error: '需要桌面会话' });
    desktopAuth.revoke(desktopSession.sid, res);
    res.setHeader('Set-Cookie', desktopCookie(req));
    return sendJson(res, 200, { ok: true, loggedOut: true });
  }
  function revokeAll({ req, res, desktopSession, appAuthed }) {
    if (!desktopSession && !appAuthed) return sendJson(res, 401, { ok: false, error: '需要桌面会话或 App 密钥' });
    const revokedCount = desktopAuth.revoke(null, res);
    res.setHeader('Set-Cookie', desktopCookie(req));
    return sendJson(res, 200, { ok: true, revokedCount });
  }
  return { ['GET ' + AUTH + 'session']: session, ['POST ' + AUTH + 'login']: login,
    ['POST ' + AUTH + 'logout']: logout, ['POST ' + AUTH + 'revoke-all']: revokeAll };
}

module.exports = { serveDesktop, createDesktopRoutes };
