'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { PassThrough, Writable } = require('node:stream');
const { createGatewayHandler } = require('./antigravity-lan-proxy.cjs');
const { serveDesktop } = require('./routes/desktop-routes.cjs');
const { issueDesktopLaunchToken } = require('./open-desktop.cjs');

const BASE = '/__app_api/desktop/auth/';
const same = { origin: 'http://localhost:18088', 'sec-fetch-site': 'same-origin' };
const events = '/__app_api/events';
const KEY = 'fixture_key_'.repeat(3);
const HEX = /^[a-f0-9]{64}$/;
class Response extends Writable {
  constructor() {
    super({ autoDestroy: false });
    this.headers = {};
    this.text = '';
  }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }
  _write(chunk, encoding, done) { this.text += chunk.toString(); done(); }
  get json() { return JSON.parse(this.text); }
}

function fixture(t, options = {}) {
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-auth-'));
  function start() {
    return createGatewayHandler({ STATE, key: KEY, HTTP_PORT: 18088, HTTPS_PORT: 18089,
      enableLegacyPwa: false, log() {}, dependencies: { desktopSession: async () => null }, ...options });
  }
  let handler = start();
  t.after(() => { handler.shutdown(); fs.rmSync(STATE, { recursive: true, force: true }); });
  async function request(url, { headers = {}, method = 'GET', body = '', encrypted = false, ip = '127.0.0.1' } = {}) {
    const req = new PassThrough();
    req.url = url;
    req.method = method;
    req.socket = { encrypted, remoteAddress: ip };
    req.headers = { host: encrypted ? 'localhost:18089' : 'localhost:18088', ...headers };
    const res = new Response();
    const pending = handler(req, res);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
    await pending;
    return res;
  }
  function post(action, body, headers = same, options = {}) {
    return request(BASE + action, { method: 'POST', body, headers, ...options });
  }
  async function login() {
    const res = await post('login', { accessKey: KEY });
    assert.equal(res.statusCode, 200);
    return { cookie: res.headers['set-cookie'].split(';')[0], 'x-zj-csrf-token': res.json.csrfToken, ...same };
  }
  return { STATE, request, post, login, restart() { handler.shutdown(); handler = start(); },
    get ctx() { return handler.context; } };
}

test('public session contract, persistent cookie, private CSRF and HTTPS clearing', async t => {
  const f = fixture(t);
  const publicState = await f.request(BASE + 'session');
  const gatewayId = publicState.json.gatewayId;
  assert.match(gatewayId, /^gw_/);
  assert.deepEqual(publicState.json, { ok: true, authenticated: false, gatewayId });
  assert.equal(publicState.headers['set-cookie'], undefined);
  assert.equal(fs.existsSync(path.join(f.STATE, 'desktop-auth-state.json')), false);

  const headers = { origin: 'https://localhost:18089' };
  const res = await f.post('login', { accessKey: KEY }, headers, { encrypted: true });
  assert.equal(res.statusCode, 200);
  const set = res.headers['set-cookie'];
  assert.match(set, /^zj_desktop_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800; Secure$/);
  const cookie = set.split(';')[0], sid = cookie.split('=')[1];
  const { csrfToken, session } = res.json;
  assert.match(csrfToken, HEX);
  assert.notEqual(csrfToken, sid);
  assert.equal(session.idPrefix, sid.slice(0, 8));
  assert.equal(session.expiresAt - session.createdAt, 604800000);
  assert.equal(session.lastSeen, session.createdAt);
  assert.deepEqual(res.json, { ok: true, authenticated: true, gatewayId, csrfToken, session });
  assert.ok(!res.text.includes(sid));
  const file = path.join(f.STATE, 'desktop-auth-state.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file))[sid].csrfToken, csrfToken);

  f.restart();
  const stored = await f.request(BASE + 'session', { encrypted: true, headers: { cookie } });
  assert.equal(stored.json.csrfToken, csrfToken);
  assert.equal(stored.json.activeSessionCount, 1);
  assert.ok(stored.json.session.lastSeen >= session.lastSeen);
  const clear = 'zj_desktop_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure';
  const out = await f.post('logout', {}, { ...headers, cookie, 'x-zj-csrf-token': csrfToken }, { encrypted: true });
  assert.deepEqual(out.json, { ok: true, loggedOut: true });
  assert.equal(out.headers['set-cookie'], clear);
  f.restart();
  const stale = await f.request(BASE + 'session', { encrypted: true, headers: { cookie } });
  assert.deepEqual(stale.json, publicState.json);
  assert.equal(stale.headers['set-cookie'], clear);
});

test('Host, Origin and Fetch Metadata gate public login, session, desktop SSE and mutations', async t => {
  const f = fixture(t);
  const h = await f.login();
  for (const url of [BASE + 'login', BASE + 'session', events, BASE + 'logout']) {
    const method = /login|logout/.test(url) ? 'POST' : 'GET';
    for (const headers of [{ host: 'foreign.invalid:18088' }, { host: 'localhost:9999' },
      { origin: 'https://localhost:18088' }, { origin: 'null' }, { origin: 'http://foreign.invalid' },
      ...['cross-site', 'same-site', 'none', ''].map(site => ({ 'sec-fetch-site': site }))]) {
      const res = await f.request(url, { method, headers: { ...h, ...headers }, body: { accessKey: KEY } });
      assert.equal(res.statusCode, 403, url);
    }
  }
  assert.equal((await f.post('login', { accessKey: KEY }, {})).statusCode, 403);
  assert.equal((await f.post('logout', {}, { cookie: h.cookie, 'x-zj-csrf-token': h['x-zj-csrf-token'] })).statusCode, 403);
  const another = await f.login();
  for (const token of [undefined, '0'.repeat(64), another['x-zj-csrf-token']]) {
    const headers = { ...same, cookie: h.cookie };
    if (token) headers['x-zj-csrf-token'] = token;
    const res = await f.request('/__app_api/chat/cancel', { method: 'POST', headers, body: {} });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json, { ok: false, errorCode: 'CSRF_INVALID', error: 'CSRF 校验失败，请刷新桌面工作台重试' });
    assert.equal((await f.post('revoke-all', {}, headers)).statusCode, 403);
  }
  assert.equal((await f.request(BASE + 'session', { headers: { cookie: h.cookie } })).json.activeSessionCount, 2);
  assert.equal((await f.request(events)).statusCode, 401);
  const old = { cookie: 'agy_lan_access=' + KEY };
  assert.equal((await f.request(BASE + 'session', { headers: old })).json.authenticated, false);
  assert.equal((await f.request(events, { headers: old })).statusCode, 401);
  const legacy = { cookie: 'agy_lan_session=' + f.ctx.mintSession(), ...same };
  assert.equal((await f.post('revoke-all', {}, legacy)).statusCode, 401);
  assert.equal((await f.post('logout', {}, { 'x-app-key': KEY })).statusCode, 401);
});

test('logout destroys only its open streams, revoke-all accepts desktop and native credentials', async t => {
  const f = fixture(t);
  const first = await f.login(), second = await f.login();
  const a = await f.request(events, { headers: first });
  const b = await f.request(events, { headers: first });
  const c = await f.request(events, { headers: second });
  assert.match(a.text, /^event: connected/);
  assert.equal(c.writableEnded, false);
  const logout = await f.post('logout', {}, first);
  assert.deepEqual(logout.json, { ok: true, loggedOut: true });
  assert.equal(logout.destroyed, false);
  assert.equal(a.destroyed && b.destroyed, true);
  assert.equal(c.destroyed, false);
  assert.equal((await f.request(events, { headers: first })).statusCode, 401);

  const third = await f.login();
  const d = await f.request(events, { headers: third });
  const all = await f.post('revoke-all', {}, third);
  assert.deepEqual(all.json, { ok: true, revokedCount: 2 });
  assert.equal(all.destroyed, false);
  assert.equal(c.destroyed && d.destroyed, true);
  const fourth = await f.login();
  const e = await f.request(events, { headers: fourth });
  const native = await f.post('revoke-all', {}, { cookie: fourth.cookie, authorization: 'Bearer ' + KEY });
  assert.deepEqual(native.json, { ok: true, revokedCount: 1 });
  assert.equal(e.destroyed, true);
});

test('revocation during desktop bridge lookup prevents stale dispatch', async t => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = fixture(t, { dependencies: { desktopSession: () => new Promise(resolve => { release = resolve; entered(); }) } });
  const headers = await f.login();
  const pending = f.request(events, { headers });
  await started;
  await f.post('logout', {}, headers);
  release(null);
  const res = await pending;
  assert.ok(res.destroyed);
  assert.equal(res.headersSent, undefined);
});

test('LRU tracks lastSeen, caps sessions at 16 and drops evicted connections', async t => {
  const f = fixture(t);
  const first = await f.login(), second = await f.login();
  const evicted = await f.request(events, { headers: second });
  for (let i = 0; i < 14; i++) await f.login();
  const kept = await f.request(events, { headers: first });
  await f.login();
  assert.equal(evicted.destroyed, true);
  assert.equal(kept.destroyed, false);
  assert.equal((await f.request(BASE + 'session', { headers: first })).json.activeSessionCount, 16);
  assert.equal((await f.request(BASE + 'session', { headers: second })).json.authenticated, false);
});

test('deadline destroys an idle SSE without another request', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(t);
  const h = await f.login();
  const open = await f.request(events, { headers: h });
  t.mock.timers.tick(604800000);
  assert.equal(open.destroyed, true);
  const res = await f.request(BASE + 'session', { headers: h });
  assert.equal(res.json.authenticated, false);
  assert.match(res.headers['set-cookie'], /Max-Age=0$/);
});

test('bounded body errors and per-peer rolling failure window with success reset', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.equal((await f.post('login', '{')).statusCode, 400);
  assert.equal((await f.post('login', 'x'.repeat(262145))).statusCode, 413);
  const bad = () => f.post('login', { accessKey: 'invalid' });
  for (let i = 0; i < 7; i++) assert.equal((await bad()).statusCode, 401);
  await f.login();
  for (let i = 0; i < 8; i++) {
    const res = await bad();
    assert.equal(res.statusCode, 401);
    assert.equal(res.json.errorCode, 'INVALID_CREDENTIALS');
    t.mock.timers.tick(1000);
  }
  const limited = await f.post('login', { accessKey: KEY });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json.errorCode, 'AUTH_RATE_LIMITED');
  assert.equal((await f.post('login', { accessKey: KEY }, same, { ip: '::1' })).statusCode, 200);
  t.mock.timers.tick(52000);
  await f.login();
});

test('concurrent CLI issuers, token cap, private hashes, expiration and one-shot consumption', async t => {
  const f = fixture(t);
  const run = args => execFile(process.execPath, [path.join(__dirname, 'open-desktop.cjs'), ...args], {
    env: { ...process.env, AGY_STATE_DIR: f.STATE, AGY_LAN_PORT: '8788' }
  });
  const outputs = await Promise.all([run([]), run(['--print-only']), run([]), run([])]);
  const tokens = outputs.map(({ stdout }) => {
    const match = /^http:\/\/127\.0\.0\.1:8788\/desktop#launch=([a-f0-9]{48})\n$/.exec(stdout);
    assert.ok(match);
    return match[1];
  });
  const file = path.join(f.STATE, 'desktop-launch-tokens.json');
  const raw = fs.readFileSync(file, 'utf8'), records = JSON.parse(raw);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const token of tokens) {
    assert.ok(!raw.includes(token));
    const record = records[crypto.createHash('sha256').update(token).digest('hex')];
    assert.equal(record.expiresAt - record.createdAt, 45000);
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const launchToken = issueDesktopLaunchToken({ STATE: f.STATE, ttlMs: 500 });
  t.mock.timers.tick(501);
  assert.equal((await f.post('login', { launchToken })).statusCode, 401);
  const statuses = await Promise.all(tokens.map(token => f.post('login', { launchToken: token })));
  assert.deepEqual(statuses.map(r => r.statusCode).sort(), [200, 200, 200, 401]);
  const fresh = issueDesktopLaunchToken({ STATE: f.STATE });
  const race = await Promise.all([1, 2].map(() => f.post('login', { launchToken: fresh })));
  assert.deepEqual(race.map(r => r.statusCode).sort(), [200, 401]);
  f.restart();
  assert.equal((await f.post('login', { launchToken: fresh })).statusCode, 401);
});

test('secret state rejects symlinks and failed writes never return a cookie or leave a temp', async t => {
  const f = fixture(t);
  const target = path.join(f.STATE, 'target');
  fs.writeFileSync(target, '{}');
  for (const name of ['desktop-auth-state.json', 'desktop-launch-tokens.json']) {
    const file = path.join(f.STATE, name);
    fs.symlinkSync(target, file);
    if (name.includes('launch')) assert.throws(() => issueDesktopLaunchToken({ STATE: f.STATE }));
    else assert.equal((await f.post('login', { accessKey: KEY })).statusCode, 500);
    fs.unlinkSync(file);
  }
  assert.equal(fs.readFileSync(target, 'utf8'), '{}');
  await f.request(BASE + 'session');
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('desktop-auth-state.json')) throw Error('simulated disk error');
    return original(from, to);
  });
  const res = await f.post('login', { accessKey: KEY });
  assert.equal(res.statusCode, 500);
  assert.equal(res.headers['set-cookie'], undefined);
  assert.ok(!fs.readdirSync(f.STATE).some(name => name.endsWith('.tmp')));
});

test('desktop GET and HEAD enforce exact mount, CSP, MIME, no-store and no secret injection', async t => {
  const f = fixture(t);
  const policy = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
    "font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
  for (const [url, type, cache] of [['/desktop', 'text/html', 'no-store'], ['/desktop/', 'text/html', 'no-store'],
    ['/desktop/assets/boot.mjs', 'text/javascript', 'no-cache'], ['/desktop/assets/base.css', 'text/css', 'no-cache']]) {
    const get = await f.request(url);
    assert.equal(get.statusCode, 200);
    assert.equal(get.headers['content-security-policy'], policy);
    assert.equal(get.headers['content-type'], type + '; charset=utf-8');
    assert.equal(get.headers['referrer-policy'], 'no-referrer');
    assert.equal(get.headers['x-content-type-options'], 'nosniff');
    assert.equal(get.headers['cache-control'], cache);
    assert.ok(get.text.length > 0 && !get.text.includes(KEY));
    if (type === 'text/html') assert.doesNotMatch(get.text, /<style\b|\sstyle=|\son\w+=|<script(?![^>]*\bsrc=)/i);
    const head = await f.request(url, { method: 'HEAD' });
    assert.equal(head.text, '');
    assert.deepEqual(head.headers, get.headers);
  }
  for (const url of ['/desktop/index.html', '/desktop/assets/../assets/boot.mjs', '/desktop/assets/%2e%2e/index.html',
    '/desktop/assets/../../__app_api/ping', '/desktop/assets/%5cboot.mjs', '/desktop/assets/not-found.css']) {
    assert.ok([403, 404].includes((await f.request(url)).statusCode), url);
  }
  assert.equal((await f.request('/desktop', { method: 'POST' })).statusCode, 405);
  assert.equal((await f.request('/desktop', { headers: { host: 'invalid' } })).statusCode, 403);
  assert.equal((await f.request('/assets/app.js')).statusCode, 410);
  const dir = path.join(f.STATE, 'desktop');
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'real.css'), 'body {}');
  fs.symlinkSync('real.css', path.join(dir, 'assets', 'alias.css'));
  fs.symlinkSync('.', path.join(dir, 'assets', 'alias'));
  fs.symlinkSync(dir, dir + '-link');
  for (const [root, name] of [[dir, 'alias.css'], [dir, 'alias/real.css'], [dir + '-link', 'real.css']]) {
    const res = new Response();
    serveDesktop({ method: 'GET', url: '/desktop/assets/' + name }, res, root);
    assert.equal(res.statusCode, 404);
  }
});

test('非回环 HTTP 重定向静态桌面并在解析请求体前拒绝桌面 API 和 Cookie', async t => {
  for (const HTTP_LOOPBACK_ONLY of [false, true]) {
    const f = fixture(t, { HTTP_LOOPBACK_ONLY }), ip = '192.168.1.8';
    for (const url of ['/desktop', '/desktop/assets/app.mjs?v=1']) {
      const res = await f.request(url, { ip });
      assert.equal(res.statusCode, 307);
      assert.equal(res.headers.location, 'https://localhost:18089' + url);
      assert.equal(res.headers['cache-control'], 'no-store');
    }
    for (const url of [BASE + 'login', BASE + 'session', '/__app_api/ping', events, '/__lan_ca.crt']) {
      const res = await f.request(url, { ip, method: 'POST', body: '{', headers: { ...same,
        ...(url.startsWith(BASE) ? {} : { cookie: 'zj_desktop_session=' }) } });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json, { ok: false, errorCode: 'HTTPS_REQUIRED', error: '局域网桌面访问必须使用 HTTPS 加密通道' });
    }
    for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      assert.equal((await f.request(BASE + 'session', { ip: peer })).statusCode, 200);
    }
    assert.equal((await f.request(BASE + 'session', { ip, encrypted: true })).statusCode, 200);
    if (!HTTP_LOOPBACK_ONLY) assert.equal((await f.request(events, { ip, headers: { 'x-app-key': KEY } })).statusCode, 200);
  }
});

test('旧版会话可订阅原有事件，不能访问 desktop/forks', async t => {
  const f = fixture(t), headers = { cookie: 'agy_lan_session=' + f.ctx.mintSession() };
  assert.equal((await f.request(events, { headers })).statusCode, 200);
  assert.equal((await f.request('/__app_api/desktop/forks', { headers })).statusCode, 401);
  assert.equal((await f.request(BASE + 'session', { headers })).statusCode, 401);
});

test('--open 仅调用系统打开器，标准输出为空', async t => {
  const f = fixture(t), mock = path.join(f.STATE, 'mock-open.cjs');
  fs.writeFileSync(mock, `require('node:child_process').execFileSync = (cmd, args) => {
    require('node:assert/strict').equal(cmd, '/usr/bin/open');
    require('node:assert/strict').match(args[0], /#launch=[a-f0-9]{48}$/);
    require('node:fs').writeFileSync(process.env.AGY_STATE_DIR + '/opened', 'yes');
  };`);
  const { stdout } = await execFile(process.execPath, ['--require', mock, path.join(__dirname, 'open-desktop.cjs'), '--open'],
    { env: { ...process.env, AGY_STATE_DIR: f.STATE } });
  assert.equal(stdout.length, 0);
  assert.equal(fs.existsSync(path.join(f.STATE, 'opened')), true);
});
