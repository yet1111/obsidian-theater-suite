'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const vm = require('node:vm');
const { EventEmitter, once } = require('node:events');
const { PassThrough, Writable, Readable } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { createGatewayHandler, LEGACY_SW_UNREGISTER_SCRIPT } = require('./antigravity-lan-proxy.cjs');

const TEST_KEY = 'isolated_gateway_test_key_123456789';
const CA = '-----BEGIN CERTIFICATE-----\nTEST ONLY\n-----END CERTIFICATE-----\n';
class Response extends Writable {
  constructor() { super(); this.headers = {}; this.statusCode = 200; this.headersSent = false; this.chunks = []; }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  getHeader(name) { return this.headers[name.toLowerCase()]; }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
  }
  _write(chunk, _encoding, cb) { this.chunks.push(Buffer.from(chunk)); cb(); }
  get text() { return Buffer.concat(this.chunks).toString('utf8'); }
  get json() { return JSON.parse(this.text); }
}

function fixture(t, options = {}) {
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-shell-'));
  fs.mkdirSync(path.join(STATE, 'certs'));
  fs.mkdirSync(path.join(STATE, 'kit'));
  fs.writeFileSync(path.join(STATE, 'certs', 'antigravity-lan-ca.crt'), CA);
  for (const file of ['sw.js', 'phone.js', 'phone.css']) {
    fs.writeFileSync(path.join(STATE, 'kit', file), fs.readFileSync(path.join(__dirname, 'kit', file)));
  }
  const calls = [];
  const desktopCalls = [];
  const handler = createGatewayHandler({
    STATE, key: TEST_KEY, HTTP_PORT: 18088, HTTPS_PORT: 18089, log: () => {},
    dependencies: {
      desktopSession: async (...args) => { desktopCalls.push(args); throw new Error('CDP unavailable'); },
      readMacPower: async () => ({ known: false }),
    },
    createAppApi: ctx => ({
      handleAppApi: (req, res, u, current, auth) => {
        calls.push({ route: u.pathname, current, ...auth });
        ctx.sendJson(res, 200, { ok: true, route: u.pathname });
      },
      shutdown() {},
    }),
    ...options,
  });
  t.after(() => { handler.shutdown(); fs.rmSync(STATE, { recursive: true, force: true }); });
  async function request(url, headers = {}, method = 'GET', body = '') {
    const req = new PassThrough();
    req.url = url; req.method = method;
    req.headers = { host: 'localhost:18088', ...headers };
    req.socket = { encrypted: false, remoteAddress: '127.0.0.1' };
    const res = new Response();
    const finished = once(res, 'finish');
    process.nextTick(() => req.end(body));
    await handler(req, res);
    await finished;
    return res;
  }
  return { STATE, handler, calls, desktopCalls, request };
}

test('default mode: public ping and strict native key/origin boundary without CDP', async t => {
  const f = fixture(t);
  assert.equal(f.handler.context.enableLegacyPwa, false);
  assert.equal((await f.request('/__app_api/ping')).statusCode, 200);
  assert.equal(f.calls[0].isAuthenticated, false);
  assert.equal(f.desktopCalls.length, 0);
  assert.equal((await f.request('/__app_api/bootstrap')).statusCode, 401);
  for (const headers of [
    { 'x-app-key': TEST_KEY }, { authorization: `Bearer ${TEST_KEY}` }, { 'x-agy-app-key': TEST_KEY },
  ]) {
    const res = await f.request('/__app_api/bootstrap', headers);
    assert.equal(res.statusCode, 200);
    assert.equal(f.calls.at(-1).isAuthenticated, true);
    assert.equal(f.calls.at(-1).current, null);
    assert.deepEqual(f.desktopCalls.at(-1), [false, { allowLaunch: false }]);
  }
  for (const headers of [
    { 'x-app-key': 'invalid' }, { authorization: 'Bearer invalid' },
  ]) assert.equal((await f.request('/__app_api/bootstrap', headers)).statusCode, 401);
  const before = f.calls.length;
  for (const method of ['GET', 'POST']) {
    assert.equal((await f.request('/__app_api/bootstrap', {
      'x-app-key': TEST_KEY, origin: 'https://foreign.invalid',
    }, method)).statusCode, 403);
  }
  assert.equal(f.calls.length, before);
  assert.equal((await f.request('/__app_api/bootstrap', {
    'x-app-key': TEST_KEY, origin: 'http://localhost:18088',
  })).statusCode, 200);
  assert.equal(fs.existsSync(path.join(f.STATE, 'access-key')), false);
  assert.equal(fs.existsSync(path.join(f.STATE, 'sessions.json')), false);
});

test('default mode: retirement SW and CA stay public; every legacy path is gone', async t => {
  const f = fixture(t);
  const sw = await f.request('/__lan_kit/sw.js');
  assert.equal(sw.statusCode, 200);
  assert.equal(sw.headers['content-type'], 'application/javascript; charset=utf-8');
  assert.equal(sw.headers['service-worker-allowed'], '/');
  assert.equal(sw.headers['cache-control'], 'no-store');
  assert.equal(sw.text, LEGACY_SW_UNREGISTER_SCRIPT);
  assert.match(sw.text, /self\.registration\.unregister\(\)/);
  const ca = await f.request('/__lan_ca.crt');
  assert.equal(ca.statusCode, 200); assert.equal(ca.text, CA);
  for (const route of ['/manifest.webmanifest', '/__lan_icons/icon-192.png', '/__lan_kit/phone.js',
    '/__lan_kit/phone.css', '/__lan_login', '/__lan_health', '/__lan_api/status',
    '/__lan_go/project/test', '/__sidecar/12345/', '/', '/c/test', '/assets/app.js']) {
    const res = await f.request(route);
    assert.equal(res.statusCode, 410, route);
    assert.equal(res.headers['cache-control'], 'no-store');
    if (route.startsWith('/__lan_api/')) assert.equal(res.json.legacyDisabled, true);
    else assert.match(res.text, /指尖剧场/);
  }
  const json = await f.request('/', { accept: 'application/json', 'x-app-key': TEST_KEY });
  assert.deepEqual(json.json, { ok: false, legacyDisabled: true,
    error: '旧版 PWA 网页入口已停用，请使用「指尖剧场」原生 App。' });
  assert.equal(f.desktopCalls.length, 0);
  const socket = new EventEmitter();
  socket.end = data => { socket.output = data; };
  f.handler.handleUpgrade({}, socket, Buffer.alloc(0));
  assert.equal(socket.output, 'HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n');
});

test('invalid Host values are rejected before public or private routing', async t => {
  const f = fixture(t);
  for (const host of ['foreign.invalid:18088', 'localhost:8788', '[::1]garbage',
    '[::1]:18088garbage', 'localhost:1.8088e4', 'localhost:18088@foreign.invalid', '']) {
    assert.equal((await f.request('/__app_api/ping', { host })).statusCode, 403, host);
  }
  assert.equal(f.calls.length, 0);
});

test('retirement worker installs, deletes every cache, unregisters and claims clients', async () => {
  const events = new Map();
  const actions = [];
  vm.runInNewContext(LEGACY_SW_UNREGISTER_SCRIPT, {
    self: {
      addEventListener: (name, cb) => events.set(name, cb),
      skipWaiting: async () => actions.push('skip'),
      registration: { unregister: async () => actions.push('unregister') },
      clients: { claim: async () => actions.push('claim') },
    },
    caches: { keys: async () => ['old-assets', 'old-pages'], delete: async key => actions.push(key) },
  });
  for (const name of ['install', 'activate']) {
    let done;
    events.get(name)({ waitUntil: promise => { done = promise; } });
    await done;
  }
  assert.deepEqual(actions, ['skip', 'old-assets', 'old-pages', 'unregister', 'claim']);
});

test('compatibility mode: manifest, original SW, authenticated assets and cookie logout', async t => {
  const f = fixture(t, { enableLegacyPwa: true });
  const manifest = await f.request('/manifest.webmanifest');
  assert.equal(manifest.statusCode, 200);
  assert.equal(manifest.json.display, 'standalone');
  const sw = await f.request('/__lan_kit/sw.js');
  assert.equal(sw.statusCode, 200);
  assert.equal(sw.text, fs.readFileSync(path.join(f.STATE, 'kit', 'sw.js'), 'utf8'));
  assert.notEqual(sw.text, LEGACY_SW_UNREGISTER_SCRIPT);
  assert.equal((await f.request('/__lan_kit/phone.js')).statusCode, 403);
  const authenticated = await f.request('/__lan_kit/phone.js', { cookie: `agy_lan_access=${TEST_KEY}` });
  assert.equal(authenticated.statusCode, 200);
  const cookies = authenticated.headers['set-cookie'];
  assert.equal(cookies.length, 2);
  const sessionCookie = cookies[0].split(';')[0];
  assert.match(sessionCookie, /^agy_lan_session=[a-f0-9]{64}$/);
  assert.equal((await f.request('/__lan_kit/phone.css', { cookie: sessionCookie })).statusCode, 200);
  assert.equal((await f.request('/__lan_api/logout', { cookie: sessionCookie,
    'x-agy-lan-request': '1', origin: 'http://localhost:18088' }, 'POST')).statusCode, 200);
  assert.equal((await f.request('/__lan_kit/phone.js', { cookie: sessionCookie })).statusCode, 403);
  assert.equal(f.desktopCalls.length, 0);
  assert.equal((await f.request('/__app_api/ping')).statusCode, 200);
});

test('native cookie sessions survive PWA retirement and retain same-origin write checks', async t => {
  const f = fixture(t);
  const sid = 'a'.repeat(64);
  fs.writeFileSync(path.join(f.STATE, 'sessions.json'), JSON.stringify({
    [sid]: { createdAt: Date.now(), lastSeen: Date.now(), expiresAt: Date.now() + 60000 },
  }));
  const native = createGatewayHandler({ STATE: f.STATE, key: TEST_KEY, HTTP_PORT: 18088,
    dependencies: { desktopSession: async () => null },
    createAppApi: ctx => ({ handleAppApi: (_req, res) => ctx.sendJson(res, 200, { ok: true }) }),
  });
  t.after(() => native.shutdown());
  async function invoke(headers, method = 'GET') {
    const res = new Response();
    await native({ url: '/__app_api/bootstrap', method, socket: {},
      headers: { host: 'localhost:18088', cookie: `agy_lan_session=${sid}`, ...headers } }, res);
    return res;
  }
  assert.equal((await invoke({})).statusCode, 200);
  assert.equal((await invoke({ 'sec-fetch-site': 'cross-site' }, 'POST')).statusCode, 403);
  assert.equal((await invoke({ origin: 'https://foreign.invalid' })).statusCode, 403);
  assert.equal((await invoke({ origin: 'http://localhost:18088', 'sec-fetch-site': 'same-origin' }, 'POST')).statusCode, 200);
});

test('real app-api serves ping and bootstrap with the desktop unavailable', async t => {
  const localAdapter = require('./local-rp-adapter.cjs');
  t.mock.method(localAdapter, 'handleLocalRpRequest', async () => ({ status: 200, json: { projects: [] } }));
  const f = fixture(t, { createAppApi: ctx => {
    const script = path.join(ctx.STATE, 'mock-agy.cjs');
    fs.writeFileSync(script, `#!${process.execPath}\nconsole.log('test-model\\tTest model');\n`, { mode: 0o700 });
    return require('./app-api.cjs').createAppApi({ ...ctx, agyBin: script });
  } });
  const ping = await f.request('/__app_api/ping');
  assert.equal(ping.statusCode, 200); assert.equal(ping.json.app, 'zhijian-theater');
  const bootstrap = await f.request('/__app_api/bootstrap', { 'x-app-key': TEST_KEY });
  assert.equal(bootstrap.statusCode, 200);
  assert.equal(bootstrap.json.ok, true);
  assert.deepEqual(bootstrap.json.novels, []);
  assert.deepEqual(f.desktopCalls, [[false, { allowLaunch: false }]]);
});

test('compatibility mode forwards desktop HTML and sidecar CSS with rewriting', async t => {
  const current = { port: 12340, token: 'desktop-test', generation: 'gen-test' };
  const entry = { port: 12341, token: 'sidecar-test' };
  const observed = [];
  function upstream(options, cb) {
    observed.push(options);
    const req = new PassThrough();
    process.nextTick(() => {
      const res = Readable.from([Buffer.from(options.port === entry.port ? 'a{background:url(/image.png)}' : '<html><head></head><body>desktop</body></html>')]);
      res.statusCode = 200;
      res.headers = { 'content-type': options.port === entry.port ? 'text/css' : 'text/html' };
      cb(res);
    });
    return req;
  }
  t.mock.method(http, 'request', upstream); t.mock.method(https, 'request', upstream);
  const f = fixture(t, { enableLegacyPwa: true, dependencies: {
    desktopSession: async () => current, getSidecarEntry: async () => entry,
    getSameGenSidecars: async () => ({ sidecarProjectIds: new Set(), byPort: new Map() }),
  } });
  const headers = { cookie: `agy_lan_access=${TEST_KEY}` };
  const html = await f.request('/?project=test&useWebSocket=true', headers);
  assert.equal(html.statusCode, 200); assert.match(html.text, /data-agy-phone-core/);
  assert.match(html.text, /\/__lan_kit\/phone.js/);
  assert.equal(observed[0].headers.cookie, undefined);
  const css = await f.request('/__sidecar/12341/style.css', headers);
  assert.equal(css.statusCode, 200); assert.match(css.text, /url\(\/__sidecar\/12341\/image.png\)/);
  assert.equal(observed[1].headers['x-sidecar-token'], entry.token);
});

test('fresh require is side-effect free; default factory never loads legacy or WebSocket modules', () => {
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const http = require('node:http');
    const cp = require('node:child_process');
    http.Server.prototype.listen = () => { throw Error('unexpected listener'); };
    cp.spawn = cp.execFile = () => { throw Error('unexpected process'); };
    global.setInterval = () => { throw Error('unexpected timer'); };
    const read = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      assert.ok(!/(?:access-key|sessions.json|server.key|server.crt)$/.test(String(file)));
      return read.call(this, file, ...args);
    };
    const api = require('./antigravity-lan-proxy.cjs');
    assert.equal(typeof api.mirrorTrustedSessionToRpPlugin, 'function');
    assert.equal(typeof api.checkProtectedSidecarConversation, 'function');
    const handler = api.createGatewayHandler({ STATE: '/nonexistent-test-state', key: ${JSON.stringify(TEST_KEY)} });
    handler.shutdown();
    assert.ok(!Object.keys(require.cache).some(p => /[/\\\\](legacy|ws)[/\\\\]/.test(p)));
  `;
  for (const enabled of ['', '1']) {
    const result = spawnSync(process.execPath, ['-e', enabled ? script.replace('handler.shutdown();',
      'assert.equal(handler.context.enableLegacyPwa, true); handler.context.enableLegacyPwa = false; handler.shutdown();') : script], {
      cwd: __dirname, encoding: 'utf8', env: { ...process.env, AGY_ENABLE_LEGACY_PWA: enabled },
    });
    assert.equal(result.status, 0, result.stderr);
  }
});

test('direct startup preserves listeners, Bonjour, ADB maintenance and shutdown without default desktop launch', () => {
  const source = fs.readFileSync(path.join(__dirname, 'antigravity-lan-proxy.cjs'), 'utf8');
  for (const enabled of [false, true]) {
    const listeners = [];
    const intervals = [];
    const timeouts = [];
    const signals = new Map();
    const calls = { desktop: 0, adb: 0, tlsEnsure: 0, tlsSync: 0, stopped: 0, saved: 0, killed: [] };
    const config = require('./gateway/config.cjs').createConfig({
      STATE: '/synthetic-state', HTTP_PORT: 8788, HTTPS_PORT: 8789, BIND: '::',
    });
    const fakeServer = () => {
      const server = new EventEmitter();
      server.listen = (options, cb) => { listeners.push(options); cb(); };
      server.close = cb => { calls.stopped++; cb(); };
      return server;
    };
    const child = new EventEmitter();
    child.exitCode = child.signalCode = null;
    child.unref = () => {};
    child.kill = signal => calls.killed.push(signal);
    let advertisement;
    let tlsServerPassedToSync;
    const requireMock = id => {
      if (id === 'node:http') return { Agent: http.Agent, createServer: fakeServer };
      if (id === 'node:https') return { Agent: https.Agent, createServer: (tls, handler) => {
        assert.equal(tls.key.toString(), 'synthetic-certificate');
        assert.equal(tls.cert.toString(), 'synthetic-certificate');
        assert.equal(typeof handler, 'function'); return fakeServer();
      } };
      if (id === 'node:child_process') return { spawn: (file, args) => { advertisement = [file, args]; return child; } };
      if (id === './gateway/config.cjs') return { createConfig: () => config };
      if (id === './gateway/network-auth.cjs') return { createNetworkAuth: () => ({ saveSessions: () => calls.saved++ }) };
      if (id === './gateway/mac-host-tools.cjs') return { createMacHostTools: () => ({
        syncAdbReverse: () => calls.adb++, stopCaffeinate: () => {},
      }) };
      if (id === './gateway/desktop-bridge.cjs') return { createDesktopBridge: () => ({
        desktopSession: async () => { calls.desktop++; },
      }) };
      if (id === './gateway/tls-cert-manager.cjs') return { createTlsCertManager: () => ({
        ensureServerCertSync: () => {
          calls.tlsEnsure++;
          return { updated: false, key: Buffer.from('synthetic-certificate'), cert: Buffer.from('synthetic-certificate') };
        },
        syncServerCertAsync: async server => {
          calls.tlsSync++;
          tlsServerPassedToSync = server;
          return { updated: false };
        },
      }) };
      assert.ok(!id.includes('legacy/'), 'startup must not load legacy modules');
      return require(id);
    };
    const mod = { exports: {} };
    requireMock.main = mod;
    vm.runInNewContext(source, {
      require: requireMock, module: mod, Buffer,
      console: { log() {} },
      process: { env: { AGY_ENABLE_LEGACY_PWA: enabled ? '1' : '' },
        on: (signal, cb) => signals.set(signal, cb), exit() {} },
      setInterval: (cb, ms) => { intervals.push({ cb, ms }); return { unref() {} }; },
      clearInterval() {}, clearTimeout() {},
      setTimeout: (cb, ms) => { timeouts.push(ms); return { unref() {} }; },
    });
    assert.equal(listeners.length, 2);
    assert.deepEqual(Array.from(listeners, item => item.port), [8788, 8789]);
    assert.ok(listeners.every(item => item.host === '::' && item.ipv6Only === false));
    assert.equal(calls.tlsEnsure, 1);
    assert.equal(advertisement[0], '/usr/bin/dns-sd');
    assert.deepEqual(Array.from(advertisement[1]).slice(0, 5), ['-R', 'ZhijianTheater', '_zhijiantheater._tcp', 'local', '8789']);
    assert.equal(intervals[0].ms, 20000);
    intervals[0].cb();
    assert.equal(calls.adb, 2);
    assert.equal(calls.tlsSync, 2);
    assert.ok(tlsServerPassedToSync);
    assert.equal(calls.desktop, enabled ? 2 : 0);
    signals.get('SIGTERM')(); signals.get('SIGINT')();
    assert.equal(calls.stopped, 2);
    assert.equal(calls.saved, enabled ? 1 : 0);
    assert.deepEqual(calls.killed, ['SIGTERM']);
    assert.ok(timeouts.includes(1500) && timeouts.includes(1700) && timeouts.includes(3000));
  }
});

test('legacy WebSocket relay validates origin, forwards frames, preserves protocol and revokes sessions', async t => {
  const remotes = [];
  class Socket extends EventEmitter {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url, protocols, options) {
      super(); this.url = url; this.protocol = protocols?.[0]; this.options = options;
      this.readyState = Socket.OPEN; this.bufferedAmount = 0; this.sent = [];
      if (url) { remotes.push(this); queueMicrotask(() => this.emit('open')); }
    }
    send(data, options) { this.sent.push([data, options]); }
    ping() { this.emit('pong'); }
    terminate() { this.readyState = Socket.CLOSED; this.emit('close'); }
    close() { if (this.readyState !== Socket.CLOSED) this.terminate(); }
  }
  let server;
  class Server extends EventEmitter {
    constructor(options) { super(); this.options = options; this.clients = new Set(); server = this; }
    handleUpgrade(req, _socket, _head, cb) {
      const local = new Socket(); local.protocol = this.options.handleProtocols(null, req);
      this.clients.add(local); local.once('close', () => this.clients.delete(local)); cb(local);
    }
    close() {}
  }
  let heartbeat;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'legacy/pwa-upgrade.cjs'), 'utf8'), {
    module, Buffer, URL, require: () => ({ WebSocket: Socket, WebSocketServer: Server }),
    setInterval: cb => { heartbeat = cb; return 1; }, clearInterval() {},
  });
  const current = { port: 12000 };
  const f = fixture(t, { enableLegacyPwa: true });
  const sid = f.handler.context.mintSession();
  const relay = module.exports.createLegacyUpgrade({ ...f.handler.context,
    desktopSession: async () => current,
    getSidecarEntry: async () => ({ port: 12001 }),
    mainHeaders: () => ({ 'sec-websocket-key': 'remove-this' }),
    sidecarHeaders: () => ({ 'x-sidecar-token': 'test-token', 'sec-websocket-key': 'remove-this' }),
  });
  t.after(() => relay.closeUpgrades());
  const request = { url: '/__sidecar/12001/chat', socket: {}, headers: {
    host: 'localhost:18088', origin: 'http://localhost:18088',
    cookie: `agy_lan_session=${sid}`, 'sec-websocket-protocol': 'test-protocol',
  } };
  const socket = new EventEmitter(); socket.end = data => { socket.output = data; };
  socket.destroy = () => { socket.destroyed = true; };
  relay.handleLegacyUpgrade({ ...request, headers: { ...request.headers, origin: 'https://foreign.invalid' } }, socket, Buffer.alloc(0));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(socket.output, /403 Forbidden/); assert.equal(remotes.length, 0);
  relay.handleLegacyUpgrade(request, socket, Buffer.alloc(0));
  await new Promise(resolve => setImmediate(resolve));
  const [local] = server.clients;
  const [remote] = remotes;
  assert.equal(remote.url, 'ws://127.0.0.1:12001/chat');
  assert.equal(remote.options.headers['x-sidecar-token'], 'test-token');
  assert.equal(remote.options.headers['sec-websocket-key'], undefined);
  assert.equal(local.protocol, 'test-protocol');
  local.emit('message', Buffer.from('request'), true);
  remote.emit('message', Buffer.from('reply'), false);
  assert.equal(remote.sent[0][0].toString(), 'request');
  assert.equal(local.sent[0][0].toString(), 'reply');
  heartbeat();
  f.handler.context.revokeSession(sid);
  assert.equal(local.readyState, Socket.CLOSED);
  assert.equal(remote.readyState, Socket.CLOSED);
});
