'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeAtomicJson, readJson } = require('../storage/book-registry.cjs');

const TTL_SECONDS = 7 * 24 * 3600;
const COOKIE = 'zj_desktop_session';
const HEX = /^[a-f0-9]{64}$/;
const AUTH = '/__app_api/desktop/auth/';
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function records(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return {};
  if (!st.isFile() || st.size > 65536) throw Error('鉴权状态文件无效');
  try {
    const value = readJson(file);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* JSON parser messages can include credential material. */ }
  throw Error('无法读取鉴权状态');
}

// CLI and gateway share a kernel-managed SQLite write lock. No token data enters
// SQLite, and process death releases the lock without a stale-lock takeover race.
function withLaunchTokens(STATE, action) {
  const file = path.join(STATE, 'desktop-launch-tokens.json');
  const lock = path.join(STATE, 'desktop-launch-tokens.lock');
  const fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error('启动令牌锁无效');
  } finally { fs.closeSync(fd); }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(lock);
  try {
    db.exec('PRAGMA busy_timeout=500; BEGIN IMMEDIATE');
    const now = Date.now();
    const active = Object.fromEntries(Object.entries(records(file))
      .filter(([hash, record]) => HEX.test(hash) && record?.expiresAt > now));
    return action(file, active, now);
  } finally { db.close(); }
}

function issueDesktopLaunchToken({ STATE, ttlMs = 45000 }) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 45000) throw Error('启动令牌有效期无效');
  return withLaunchTokens(STATE, (file, active, now) => {
    const token = crypto.randomBytes(24).toString('hex');
    active[digest(token)] = { createdAt: now, expiresAt: now + ttlMs };
    writeAtomicJson(file, Object.fromEntries(Object.entries(active).slice(-4)));
    return token;
  });
}

function consumeLaunchToken(STATE, token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return false;
  return withLaunchTokens(STATE, (file, active) => {
    const hash = digest(token);
    if (!Object.hasOwn(active, hash)) return false;
    delete active[hash];
    writeAtomicJson(file, active);
    return true;
  });
}

function desktopCookie(req, sid = '') {
  return COOKIE + '=' + sid + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' +
    (sid ? TTL_SECONDS : 0) + (req.socket?.encrypted ? '; Secure' : '');
}

function createResponseTracker() {
  const groups = new Map();
  function disconnect(sid, currentRes) {
    const group = groups.get(sid);
    if (!group) return;
    groups.delete(sid);
    clearTimeout(group.timer);
    for (const res of group.responses) {
      if (res !== currentRes && !res.destroyed && !res.writableEnded) res.destroy();
    }
  }
  function track(session, res) {
    if (res.destroyed || res.writableEnded) return;
    const { sid, expiresAt } = session;
    let group = groups.get(sid);
    if (!group) {
      const timer = setTimeout(() => disconnect(sid), Math.max(0, expiresAt - Date.now()));
      timer.unref();
      group = { timer, responses: new Set() };
      groups.set(sid, group);
    }
    group.responses.add(res);
    function cleanup() {
      res.off('close', cleanup);
      res.off('finish', cleanup);
      group.responses.delete(res);
      if (!group.responses.size && groups.get(sid) === group) disconnect(sid);
    }
    res.once('close', cleanup);
    res.once('finish', cleanup);
  }
  return { track, disconnect, shutdown() { for (const sid of groups.keys()) disconnect(sid); } };
}

function requireEncryptedDesktop(ctx, req, res, pathname, staticDesktop) {
  const peer = req.socket?.remoteAddress;
  if (req.socket?.encrypted || !peer || ctx.isLoopbackPeer(peer)) return false;
  if (!staticDesktop && (pathname.startsWith('/__app_api/desktop/') || Object.hasOwn(ctx.parseCookies(req), COOKIE))) {
    ctx.sendJson(res, 403, { ok: false, errorCode: 'HTTPS_REQUIRED', error: '局域网桌面访问必须使用 HTTPS 加密通道' });
    return true;
  }
  if (!staticDesktop && !ctx.HTTP_LOOPBACK_ONLY) return false;
  const { host } = ctx.parseHostAndPort(req.headers.host, ctx.HTTP_PORT);
  res.writeHead(307, { Location: `https://${host.includes(':') ? `[${host}]` : host}:${ctx.HTTPS_PORT}${req.url}`,
    'Cache-Control': 'no-store' });
  res.end();
  return true;
}

function createDesktopAuth(ctx) {
  const file = path.join(ctx.STATE, 'desktop-auth-state.json');
  const tracker = createResponseTracker();
  const failures = new Map();

  function activeSessions() {
    const active = records(file);
    const now = Date.now();
    for (const [sid, s] of Object.entries(active)) {
      if (!HEX.test(sid) || !HEX.test(s?.csrfToken) || !Number.isSafeInteger(s.createdAt) ||
          !Number.isSafeInteger(s.lastSeen) || !Number.isSafeInteger(s.expiresAt) ||
          s.expiresAt <= now || s.expiresAt > s.createdAt + TTL_SECONDS * 1000) {
        delete active[sid];
        tracker.disconnect(sid);
      }
    }
    return active;
  }

  function desktopAuthState(req, modifying, foreignSite, reject) {
    const sid = ctx.parseCookies(req)[COOKIE];
    if (!sid || !HEX.test(sid)) return null;
    const active = activeSessions();
    if (!Object.hasOwn(active, sid)) return null;
    const session = active[sid];
    if (foreignSite || !ctx.isSameOriginHeader(req, modifying) ||
        (req.headers.origin !== undefined && req.headers.origin !== ctx.requestOrigin(req))) {
      return reject(403, '拒绝跨站访问');
    }
    if (modifying && !ctx.equal(req.headers['x-zj-csrf-token'], session.csrfToken)) {
      return reject(403, 'CSRF 校验失败，请刷新桌面工作台重试', 'CSRF_INVALID');
    }
    delete active[sid]; // Keep recency ordering even for requests in the same millisecond.
    session.lastSeen = Date.now();
    active[sid] = session;
    writeAtomicJson(file, active);
    return { ...session, sid, activeSessionCount: Object.keys(active).length };
  }

  function mintDesktopSession() {
    const active = activeSessions();
    const sid = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    active[sid] = { csrfToken: crypto.randomBytes(32).toString('hex'), createdAt: now,
      lastSeen: now, expiresAt: now + TTL_SECONDS * 1000 };
    const oldest = Object.keys(active).sort((a, b) => active[a].lastSeen - active[b].lastSeen);
    const removed = oldest.slice(0, Math.max(0, oldest.length - 16));
    for (const id of removed) delete active[id];
    try { writeAtomicJson(file, active); }
    finally { for (const id of removed) tracker.disconnect(id); }
    return { ...active[sid], sid };
  }

  function revoke(sid, res) {
    const active = activeSessions();
    const revoked = sid ? [sid].filter(id => Object.hasOwn(active, id)) : Object.keys(active);
    for (const id of revoked) delete active[id];
    try { writeAtomicJson(file, active); }
    finally { for (const id of revoked) tracker.disconnect(id, res); }
    return revoked.length;
  }

  function login(remote, body) {
    const cutoff = Date.now() - 60000;
    for (const [ip, times] of failures) {
      if (times.at(-1) <= cutoff) failures.delete(ip);
    }
    const times = (failures.get(remote) || []).filter(time => time > cutoff);
    if (times.length >= 8) return { status: 429, errorCode: 'AUTH_RATE_LIMITED', error: '尝试过多，请稍后重试' };
    if (!(typeof body?.accessKey === 'string' && ctx.equal(body.accessKey, ctx.KEY)) &&
        !consumeLaunchToken(ctx.STATE, body?.launchToken)) {
      failures.set(remote, [...times, Date.now()]);
      return { status: 401, errorCode: 'INVALID_CREDENTIALS', error: '登录凭据无效或已过期' };
    }
    const session = mintDesktopSession();
    failures.delete(remote);
    return { session };
  }

  function authorize(req, res, pathname) {
    const reject = (status, error, errorCode) => { ctx.sendJson(res, status, { ok: false, error, errorCode }); return null; };
    const isLogin = req.method === 'POST' && pathname === AUTH + 'login';
    const isSession = req.method === 'GET' && pathname === AUTH + 'session';
    const origin = req.headers.origin;
    if (!ctx.isSameOriginHeader(req, isLogin) ||
        ((isLogin || isSession) && origin !== undefined && origin !== ctx.requestOrigin(req))) {
      return reject(403, 'Invalid origin');
    }
    const site = req.headers['sec-fetch-site'];
    const foreignSite = site !== undefined && site !== 'same-origin';
    if ((isLogin || isSession) && foreignSite) return reject(403, '拒绝跨站访问');
    if (isLogin) return { isAuthenticated: false, allowPublicAuthRoute: true };

    const appAuthed = ctx.isAppKeyAuthenticated(req);
    const modifying = !['GET', 'HEAD'].includes(req.method);
    const session = (!appAuthed || isSession) ? desktopAuthState(req, modifying, foreignSite, reject) : null;
    if (res.headersSent) return null;
    if (session) tracker.track(session, res);
    if (isSession && !session && !appAuthed && Object.hasOwn(ctx.parseCookies(req), 'agy_lan_session')) {
      return reject(401, '访问密钥无效或未提供，请重新配对 Mac 网关');
    }
    if (isSession) return { isAuthenticated: false, desktopSession: session };
    if (!session && !appAuthed) {
      if (pathname.startsWith('/__app_api/desktop/')) return reject(401, '访问密钥无效或未提供，请重新配对 Mac 网关');
      const legacy = ctx.authState(req);
      if (!legacy.ok || legacy.legacy) return reject(401, '访问密钥无效或未提供，请重新配对 Mac 网关');
      if (modifying && site && site !== 'same-origin' && site !== 'none') return reject(403, '拒绝跨站修改请求');
    }
    return { isAuthenticated: true, desktopSession: session, appAuthed };
  }

  return { authorize, login, revoke, shutdown: tracker.shutdown };
}

module.exports = { AUTH, COOKIE, requireEncryptedDesktop, createDesktopAuth, desktopCookie, issueDesktopLaunchToken };
