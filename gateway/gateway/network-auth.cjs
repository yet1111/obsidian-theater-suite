'use strict';
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

function createNetworkAuth(ctx) {
  const { STATE, HTTP_PORT, HTTPS_PORT, EXTRA_ALLOWED_HOSTS, SESSION_TTL_SEC, SESSION_TTL_MS, MAX_SESSIONS } = ctx;
  if (ctx.key === undefined) fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const keyPath = path.join(STATE, 'access-key');
  if (ctx.key === undefined && !fs.existsSync(keyPath)) {
    fs.writeFileSync(keyPath, process.env.AGY_LAN_KEY || crypto.randomBytes(24).toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  const KEY = ctx.key === undefined ? fs.readFileSync(keyPath, 'utf8').trim() : ctx.key;
  if (!/^[a-zA-Z0-9_-]{24,128}$/.test(KEY)) throw new Error('Invalid saved access key');

  const sessionsPath = path.join(STATE, 'sessions.json');
  const sessions = new Map();
  const sessionSockets = new Map(); // sid -> Set<WebSocket>
  let migratedLegacySid = '';
  let migratedLegacyAt = 0;

  function loadSessions() {
    try {
      if (!fs.existsSync(sessionsPath)) return;
      const raw = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
      const now = Date.now();
      for (const [sid, meta] of Object.entries(raw || {})) {
        if (typeof sid === 'string' && /^[a-f0-9]{64}$/.test(sid) && meta && Number(meta.expiresAt) > now) {
          sessions.set(sid, {
            createdAt: Number(meta.createdAt) || now,
            lastSeen: Number(meta.lastSeen) || now,
            expiresAt: Number(meta.expiresAt),
          });
        }
      }
    } catch {
      /* ignore corrupted session file */
    }
  }

  function saveSessions() {
    try {
      const now = Date.now();
      for (const [sid, meta] of sessions.entries()) {
        if (meta.expiresAt <= now) revokeSession(sid, false);
      }
      const entries = Array.from(sessions.entries())
        .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
        .slice(0, MAX_SESSIONS);
      const keep = new Set(entries.map(([s]) => s));
      for (const sid of Array.from(sessions.keys())) {
        if (!keep.has(sid)) revokeSession(sid, false);
      }
      const obj = {};
      for (const [sid, meta] of entries) obj[sid] = meta;
      const tmp = `${sessionsPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, sessionsPath);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
      }
    } catch {
      /* best effort */
    }
  }

  function mintSession() {
    const now = Date.now();
    const sid = crypto.randomBytes(32).toString('hex');
    sessions.set(sid, { createdAt: now, lastSeen: now, expiresAt: now + SESSION_TTL_MS });
    saveSessions();
    return sid;
  }

  function getOrMintMigratedSession() {
    const now = Date.now();
    if (migratedLegacySid && sessions.has(migratedLegacySid) && now - migratedLegacyAt < 15000) {
      return migratedLegacySid;
    }
    migratedLegacySid = mintSession();
    migratedLegacyAt = now;
    return migratedLegacySid;
  }

  function revokeSession(sid, persist = true) {
    if (!sid) return;
    sessions.delete(sid);
    const socks = sessionSockets.get(sid);
    if (socks) {
      for (const ws of socks) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
      sessionSockets.delete(sid);
    }
    if (persist) saveSessions();
  }

  function trackSessionSocket(sid, ws) {
    if (!sid) return;
    let set = sessionSockets.get(sid);
    if (!set) {
      set = new Set();
      sessionSockets.set(sid, set);
    }
    set.add(ws);
    ws.on('close', () => {
      const s = sessionSockets.get(sid);
      if (s) {
        s.delete(ws);
        if (s.size === 0) sessionSockets.delete(sid);
      }
    });
  }

  const LOCAL_HOST_NAME = (() => {
    try {
      const h = os.hostname().replace(/\.local$/i, '');
      return `${h}.local`.toLowerCase();
    } catch {
      return 'localhost';
    }
  })();

  function getLocalInterfaceIPs() {
    const ips = new Set(['127.0.0.1', '::1']);
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const item of entries || []) {
        if (item && item.address) ips.add(item.address.split('%')[0].toLowerCase());
      }
    }
    return ips;
  }

  function getLanIPv4() {
    const ifaces = os.networkInterfaces();
    for (const name of ['en0', 'en1']) {
      for (const item of ifaces[name] || []) {
        if ((item.family === 'IPv4' || item.family === 4) && !item.internal) return item.address;
      }
    }
    for (const entries of Object.values(ifaces)) {
      for (const item of entries || []) {
        if ((item.family === 'IPv4' || item.family === 4) && !item.internal) return item.address;
      }
    }
    return '127.0.0.1';
  }

  const PRIVATE_V4 = (() => {
    const bl = new net.BlockList();
    bl.addSubnet('127.0.0.0', 8, 'ipv4');
    bl.addSubnet('10.0.0.0', 8, 'ipv4');
    bl.addSubnet('172.16.0.0', 12, 'ipv4');
    bl.addSubnet('192.168.0.0', 16, 'ipv4');
    bl.addSubnet('169.254.0.0', 16, 'ipv4');
    bl.addSubnet('100.64.0.0', 10, 'ipv4');
    return bl;
  })();

  function isLoopbackPeer(address) {
    const raw = String(address || '').split('%')[0].toLowerCase();
    return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
  }

  function isAllowedPeer(address) {
    const raw = String(address || '').split('%')[0];
    if (!raw) return false;
    if (raw.startsWith('::ffff:')) {
      const v4 = raw.slice(7);
      return net.isIP(v4) === 4 && PRIVATE_V4.check(v4, 'ipv4');
    }
    const kind = net.isIP(raw);
    if (kind === 4) return PRIVATE_V4.check(raw, 'ipv4');
    if (kind !== 6) return false;
    const local = new net.BlockList();
    local.addAddress('::1', 'ipv6');
    local.addSubnet('fe80::', 10, 'ipv6');
    local.addSubnet('fc00::', 7, 'ipv6');
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const item of entries || []) {
        if ((item.family === 'IPv6' || item.family === 6) && !item.internal && item.cidr) {
          const prefix = Number(item.cidr.split('/')[1]);
          if (prefix >= 48 && prefix <= 128) {
            try {
              local.addSubnet(item.address.split('%')[0], prefix, 'ipv6');
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    return local.check(raw, 'ipv6');
  }

  function parseHostAndPort(hostHeader, defaultPort) {
    const raw = String(hostHeader || '').trim().toLowerCase();
    if (!raw) return null;
    if (raw.startsWith('[')) {
      const end = raw.indexOf(']');
      if (end === -1) return null;
      const host = raw.slice(1, end);
      const rest = raw.slice(end + 1);
      if (net.isIP(host) !== 6 || (rest && !/^:\d+$/.test(rest))) return null;
      const port = rest.startsWith(':') ? Number(rest.slice(1)) : defaultPort;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      return { host, port };
    }
    const colon = raw.lastIndexOf(':');
    const host = colon > -1 ? raw.slice(0, colon) : raw;
    if (!/^[a-z0-9.-]+$/.test(host) || (colon > -1 && !/^\d+$/.test(raw.slice(colon + 1)))) return null;
    const port = colon > -1 ? Number(raw.slice(colon + 1)) : defaultPort;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }

  function isAllowedHostHeader(req) {
    const isHttps = Boolean(req.socket?.encrypted);
    const expectedPort = isHttps ? HTTPS_PORT : HTTP_PORT;
    const parsed = parseHostAndPort(req.headers.host, expectedPort);
    if (!parsed || parsed.port !== expectedPort) return false;
    const h = parsed.host;
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
    if (h === LOCAL_HOST_NAME || EXTRA_ALLOWED_HOSTS.has(h)) return true;
    return getLocalInterfaceIPs().has(h);
  }

  function requestOrigin(req) {
    const scheme = req.socket?.encrypted ? 'https' : 'http';
    return `${scheme}://${String(req.headers.host || '').trim().toLowerCase()}`;
  }

  function isSameOriginHeader(req, requirePresent) {
    const origin = req.headers.origin;
    if (!origin) return !requirePresent;
    try {
      const o = new URL(origin);
      const expectedScheme = req.socket?.encrypted ? 'https:' : 'http:';
      const expectedHost = String(req.headers.host || '').trim().toLowerCase();
      return o.protocol === expectedScheme && o.host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  function equal(a, b) {
    const sa = String(a || '');
    const sb = String(b || '');
    const ha = crypto.createHash('sha256').update(sa).digest();
    const hb = crypto.createHash('sha256').update(sb).digest();
    return crypto.timingSafeEqual(ha, hb) && sa.length === sb.length;
  }

  function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k) out[k] = v;
    }
    return out;
  }

  function authState(req) {
    const cookies = parseCookies(req);
    const sid = cookies.agy_lan_session;
    const now = Date.now();
    if (sid && sessions.has(sid)) {
      const meta = sessions.get(sid);
      if (meta.expiresAt > now) {
        meta.lastSeen = now;
        return { ok: true, sid, legacy: false };
      }
      revokeSession(sid, true);
    }
    if (cookies.agy_lan_access && equal(cookies.agy_lan_access, KEY)) {
      return { ok: true, sid: null, legacy: true };
    }
    return { ok: false, sid: null, legacy: false };
  }

  function makeSessionCookie(sid, isHttps) {
    return `agy_lan_session=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}${isHttps ? '; Secure' : ''}`;
  }

  function clearLegacyCookie(isHttps) {
    return `agy_lan_access=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isHttps ? '; Secure' : ''}`;
  }

  function applyMigrationCookies(res, cookiesList) {
    if (!cookiesList || !cookiesList.length || res.headersSent) return;
    const prev = res.getHeader('Set-Cookie');
    const next = Array.isArray(prev) ? [...prev, ...cookiesList] : prev ? [prev, ...cookiesList] : [...cookiesList];
    res.setHeader('Set-Cookie', next);
  }

  function requireSameOriginPost(req) {
    if (req.headers['x-agy-lan-request'] !== '1') return false;
    return isSameOriginHeader(req, false);
  }
  function sendJson(res, status, obj) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }

  function readRawBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        if (tooLarge) return;
        total += chunk.length;
        if (total > maxBytes) {
          tooLarge = true;
          chunks.length = 0;
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) return reject(new Error('Body too large'));
        resolve(Buffer.concat(chunks));
      });
      req.on('error', reject);
    });
  }

  function serveStaticFile(res, filePath, contentType, extraHeaders = {}) {
    try {
      if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const buf = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': buf.length,
        'Cache-Control': 'no-cache',
        ...extraHeaders,
      });
      res.end(buf);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end('Internal error');
    }
  }

  function isAppKeyAuthenticated(req) {
    const rawAuth = String(req.headers.authorization || '').trim();
    if (/^Bearer\s+/i.test(rawAuth)) {
      const tok = rawAuth.replace(/^Bearer\s+/i, '').trim();
      if (tok && equal(tok, KEY)) return true;
    }
    for (const name of ['x-app-key', 'x-agy-app-key']) {
      const hdrKey = String(req.headers[name] || '').trim();
      if (hdrKey && equal(hdrKey, KEY)) return true;
    }
    return false;
  }


  // Existing native same-origin sessions remain valid when the PWA is retired.
  loadSessions();

  return {
    KEY, LOCAL_HOST_NAME, sessions, saveSessions, mintSession, getOrMintMigratedSession, revokeSession,
    trackSessionSocket, getLocalInterfaceIPs, getLanIPv4, isLoopbackPeer, isAllowedPeer,
    parseHostAndPort, isAllowedHostHeader, requestOrigin, isSameOriginHeader, equal, parseCookies,
    authState, makeSessionCookie, clearLegacyCookie, applyMigrationCookies, requireSameOriginPost,
    sendJson, readRawBody, serveStaticFile, isAppKeyAuthenticated
  };
}

module.exports = { createNetworkAuth };
