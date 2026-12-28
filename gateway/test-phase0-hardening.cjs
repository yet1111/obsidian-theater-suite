'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { createAppApi, terminateChildProcess } = require('./app-api.cjs');
const { createRelayManager, isSafeLinearRegex } = require('./relay-engine.cjs');
const { createStreamJobStore } = require('./stream-jobs.cjs');
// Requiring the gateway must neither read runtime secrets nor start production listeners.
const { mirrorTrustedSessionToRpPlugin, checkProtectedSidecarConversation } = require('./antigravity-lan-proxy.cjs');

const tmpRoot = path.join(__dirname, '.codex_tmp');
function tempDir(t) {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'phase0-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    try { fs.rmdirSync(tmpRoot); } catch { /* other tests or review files */ }
  });
  return dir;
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for test condition');
    await delay(10);
  }
}

class Response extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 200;
    this.headersSent = false;
    this.writableEnded = false;
    this.destroyed = false;
    this.writableLength = 0;
    this.output = '';
    this.writeResult = true;
  }
  writeHead(status) { this.statusCode = status; this.headersSent = true; }
  flushHeaders() {}
  write(data) { this.output += String(data); this.emit('written'); return this.writeResult; }
  end(data = '') { this.output += String(data); this.writableEnded = true; this.emit('finish'); }
  destroy() { this.destroyed = true; this.emit('close'); }
  frames() {
    return this.output.split('\n\n').flatMap((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return event && data ? [{ event, data: JSON.parse(data) }] : [];
    });
  }
}

let memoryPort = 23000;
// Real local HTTP when permitted. Under a socket-denying sandbox, exercise the same
// Server request handlers and stream parsers using PassThrough transport instead.
async function mockServer(t, handler) {
  const server = http.createServer(handler);
  let failure;
  await new Promise((resolve) => {
    server.once('error', (err) => { failure = err; resolve(); });
    server.listen(0, '127.0.0.1', resolve);
  });
  if (!failure) {
    t.after(() => { server.closeAllConnections(); server.close(); });
    return server.address().port;
  }
  if (failure.code !== 'EPERM' && failure.code !== 'EACCES') throw failure;
  t.diagnostic('Loopback listen denied; using in-memory HTTP transport for this mock server.');
  const port = memoryPort++;
  const original = http.request;
  t.mock.method(http, 'request', (options, cb) => {
    if (Number(options.port) !== port) return original.call(http, options, cb);
    const req = new PassThrough();
    const res = new PassThrough();
    req.method = options.method;
    req.url = options.path;
    req.headers = options.headers || {};
    req.socket = { setNoDelay() {} };
    req.setTimeout = () => req;
    res.headers = {};
    res.statusCode = 200;
    let sent = false;
    const sendHeaders = () => {
      if (sent) return;
      sent = true;
      cb(res);
    };
    res.setHeader = (key, value) => { res.headers[key.toLowerCase()] = value; };
    res.writeHead = (code, headers = {}) => {
      res.statusCode = code;
      for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
      sendHeaders();
    };
    const write = res.write.bind(res);
    const end = res.end.bind(res);
    res.write = (...args) => { sendHeaders(); return write(...args); };
    res.end = (...args) => { sendHeaders(); return end(...args); };
    req.on('close', () => res.destroy());
    // IncomingMessage may finish before its response; don't auto-destroy the request.
    req._readableState.autoDestroy = false;
    req._writableState.autoDestroy = false;
    queueMicrotask(() => server.emit('request', req, res));
    return req;
  });
  return port;
}

async function fixture(t, { relay, script, deps = {} } = {}) {
  const dir = tempDir(t);
  const state = path.join(dir, 'state');
  const project = path.join(dir, 'project');
  fs.mkdirSync(state); fs.mkdirSync(project);
  const scriptPath = path.join(dir, 'mock-agy');
  const records = path.join(dir, 'executions.jsonl');
  fs.writeFileSync(scriptPath, `#!${process.execPath}\n'use strict';\nconst fs = require('fs');\nconst record = (kind) => fs.appendFileSync(${JSON.stringify(records)}, JSON.stringify({kind, pid:process.pid, time:process.hrtime.bigint().toString()})+'\\n');\nconst result = () => console.log(JSON.stringify({event:'result',result:{response:'测试回复'}}));\n${script || "record('start'); result(); record('end');"}\n`, { mode: 0o700 });
  const port = await mockServer(t, (req, res) => {
    if (req.url === '/api/theater') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ found: true, project: { id: 'novel_test', name: '测试项目' }, sessions: [], messages: [] }));
      return;
    }
    if (req.url.startsWith('/api/rp')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ found: true, project: { id: 'novel_test', name: '测试项目', path: project }, heroineName: '测试角色', messages: [] }));
    } else if (relay) relay(req, res, { dir, state });
    else { res.writeHead(404); res.end(); }
  });
  const api = createAppApi({
    STATE: state, UPSTREAM: '127.0.0.1', HTTP_PORT: 8788, HTTPS_PORT: 8789,
    PROXY_REV: 'phase0-test', MAX_JSON_BODY: 256 * 1024,
    agyBin: scriptPath,
    sendJson: (res, status, body) => { res.writeHead(status); res.end(JSON.stringify(body)); },
    readRawBody: async (req) => Buffer.from(JSON.stringify(req.body || {})),
    rpRequest: require('./test-sync-api.cjs').httpRequest.bind(null, port),
    getSameGenSidecars: async () => ({ list: [], sidecarProjectIds: new Set(['plugin-project']) }),
    lsPostJson: async () => ({}), mirrorTrustedSessionToRpPlugin() {}, getLanIPv4: () => '127.0.0.1',
    ...deps,
  });
  const calls = [];
  t.after(async () => {
    api.shutdown();
    await Promise.all(calls.map((r) => until(() => r.writableEnded || r.destroyed, 4000)));
  });
  const invoke = async (route, body = {}, options = {}) => {
    const req = new EventEmitter();
    req.method = options.method || 'POST'; req.body = body; req.url = route;
    const res = options.res || new Response();
    if (route === '/__app_api/chat/stream') calls.push(res);
    await api.handleAppApi(req, res, new URL(route, 'http://test'), { pid: 1 }, { isAuthenticated: options.auth !== false });
    return res;
  };
  const begin = (body) => invoke('/__app_api/chat/stream', { project: 'novel_test', message: '你好', ...body });
  const finished = async (res) => { await until(() => res.writableEnded); return res.frames(); };
  const readRecords = () => fs.existsSync(records) ? fs.readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return { api, port, state, dir, project, scriptPath, invoke, begin, finished, readRecords };
}

for (const engine of ['relay', 'official']) {
  test(`G-1 ${engine}: real session rename failure produces error, never done/chat_done`, async (t) => {
    const f = await fixture(t, {
      script: "record('start'); setTimeout(() => { result(); record('end'); }, 200);",
      relay: (_req, res, { state }) => {
        fs.rmSync(path.join(state, 'app-sessions.json'));
        fs.mkdirSync(path.join(state, 'app-sessions.json'));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"测试回复"}}]}\n\ndata: [DONE]\n\n');
      },
    });
    const events = await f.invoke('/__app_api/events', {}, { method: 'GET' });
    let model = 'gemini-test';
    if (engine === 'relay') {
      const up = await f.invoke('/__app_api/relays/upsert', { name: 'Mock', protocol: 'openai', baseUrl: `http://127.0.0.1:${f.port}`, apiKey: 'test-only-placeholder', defaultModel: 'test' });
      model = `relay:${JSON.parse(up.output).relay.id}:test`;
    }
    const res = await f.begin({ model });
    if (engine === 'official') {
      await until(() => f.readRecords().some((r) => r.kind === 'start'));
      fs.rmSync(path.join(f.state, 'app-sessions.json'));
      fs.mkdirSync(path.join(f.state, 'app-sessions.json'));
    }
    const frames = await f.finished(res);
    assert.equal(frames.some((v) => v.event === 'done'), false);
    assert.equal(frames.filter((v) => v.event === 'error').length, 1);
    const error = frames.find((v) => v.event === 'error').data;
    assert.match(error.error, /本地落盘失败/);
    assert.equal(error.rolledBack, false);
    assert.equal(events.frames().some((v) => v.event === 'chat_done'), false);
    assert.equal(events.frames().filter((v) => v.event === 'chat_error').length, 1);
  });
}

for (const engine of ['relay', 'official']) {
  for (const failSave of [true, false]) test(`partial cancel ${engine}: rename ${failSave ? 'fails' : 'succeeds'}`, async t => {
    const f = await fixture(t, {
      script: `console.log(JSON.stringify({event:'step_update',step_update:{step_type:'agent_response',text_delta:'半段'}}));
        setInterval(() => {}, 1000);`,
      relay: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"半段"}}]}\n\n');
      },
    });
    const events = await f.invoke('/__app_api/events', {}, { method: 'GET' });
    let model = 'gemini-test';
    if (engine === 'relay') {
      const up = await f.invoke('/__app_api/relays/upsert', { name: 'Mock', protocol: 'openai',
        baseUrl: `http://127.0.0.1:${f.port}`, apiKey: 'test-placeholder', defaultModel: 'test' });
      model = `relay:${JSON.parse(up.output).relay.id}:test`;
    }
    const stream = await f.begin({ model });
    await until(() => stream.frames().some(v => v.event === 'delta'));
    const sessionId = stream.frames().find(v => v.event === 'session').data.sessionId;
    const file = path.join(f.state, 'app-sessions.json'), before = fs.readFileSync(file, 'utf8');
    const rename = fs.renameSync;
    if (failSave) t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === file) throw new Error('forced partial failure');
      return rename(from, to);
    });
    const cancel = await f.invoke('/__app_api/chat/cancel', { sessionId });
    assert.equal(JSON.parse(cancel.output).cancelled, true);
    const frames = await f.finished(stream);
    const outcome = failSave ? 'error' : 'cancelled';
    assert.deepEqual(frames.filter(v => ['done', 'error', 'cancelled'].includes(v.event)).map(v => v.event), [outcome]);
    assert.equal(frames.at(-1).event, outcome);
    const broadcasts = events.frames().map(v => v.event).filter(name => ['chat_done', 'chat_cancelled', 'chat_error'].includes(name));
    assert.deepEqual(broadcasts, [failSave ? 'chat_error' : 'chat_cancelled']);
    const after = fs.readFileSync(file, 'utf8');
    if (failSave) {
      assert.match(frames.at(-1).data.error, /本地落盘失败/);
      assert.equal(frames.at(-1).data.rolledBack, false);
      assert.equal(after, before);
    } else {
      assert.equal(frames.at(-1).data.partialText, '半段');
      assert.equal(JSON.parse(after).sessions[sessionId].messages.at(-1).text, '半段');
    }
    f.api.shutdown();
    const [job] = JSON.parse(fs.readFileSync(path.join(f.state, 'stream-jobs.json'))).jobs;
    assert.equal(job.terminalEvent.event, outcome);
  });
}

for (const count of [398, 399, 400, 401]) test('capacity: reserve whole chat turn at ' + count, async t => {
  const f = await fixture(t);
  const sessionId = 'app_full';
  const messages = Array.from({ length: count }, (_, i) => ({ id: 'msg_' + i, role: i % 2 ? 'assistant' : 'user', text: '旧' }));
  const file = path.join(f.state, 'app-sessions.json');
  const before = JSON.stringify({ version: 1, sessions: { [sessionId]: { id: sessionId, projectId: 'novel_test', messages } } });
  fs.writeFileSync(file, before);
  const res = await f.begin({ model: 'gemini-test', sessionId });
  await f.finished(res);
  if (count === 398) {
    assert.equal(res.frames().at(-1).event, 'done');
    const saved = JSON.parse(fs.readFileSync(file)).sessions[sessionId].messages;
    assert.equal(saved.length, 400);
    assert.deepEqual(saved.slice(0, 398), messages);
    return;
  }
  assert.equal(res.statusCode, 413);
  assert.equal(JSON.parse(res.output).errorCode, 'SESSION_MESSAGE_LIMIT');
  assert.match(JSON.parse(res.output).error, /新章/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(f.readRecords(), []);
});

test('capacity: over-limit chapter supports swipe, selection, paired edit and archive via API', async t => {
  const f = await fixture(t);
  const sessionId = 'app_legacy', file = path.join(f.state, 'app-sessions.json');
  const messages = Array.from({ length: 402 }, (_, i) => ({ id: 'msg_' + i, role: i % 2 ? 'assistant' : 'user', text: '旧' }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: { [sessionId]: { id: sessionId, projectId: 'novel_test', messages } } }));
  const read = () => JSON.parse(fs.readFileSync(file)).sessions[sessionId];
  const swipe = await f.begin({ model: 'gemini-test', sessionId, mode: 'swipe' });
  assert.equal((await f.finished(swipe)).at(-1).event, 'done');
  const variantId = read().messages.at(-1).variants[0].id;
  const selected = await f.invoke('/__app_api/chat/swipe/select', { sessionId, msgId: 'msg_401', variantId });
  assert.equal(selected.statusCode, 200);
  assert.equal(read().messages.at(-1).text, '旧');
  const edit = await f.begin({ model: 'gemini-test', sessionId, mode: 'edit_last', message: '新' });
  assert.equal((await f.finished(edit)).at(-1).event, 'done');
  const archived = await f.invoke('/__app_api/sessions/update', { sessionId, source: 'app', archived: true });
  assert.equal(archived.statusCode, 200);
  const saved = read();
  assert.ok(saved.archived);
  assert.equal(saved.messages.length, 402);
  assert.equal(saved.messages.at(-2).text, '新');
  assert.deepEqual(saved.messages.slice(0, 400), messages.slice(0, 400));
});

for (const route of ['sessions/create', 'chat/stream', 'theater']) test('capacity: full store returns 409 for ' + route, async t => {
  const f = await fixture(t);
  const file = path.join(f.state, 'app-sessions.json');
  const sessions = Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['app_' + i,
    { id: 'app_' + i, projectId: 'other', messages: [] }]));
  const before = JSON.stringify({ version: 1, sessions });
  fs.writeFileSync(file, before);
  const res = route === 'theater' ? await f.invoke('/__app_api/theater?project=novel_test', {}, { method: 'GET' })
    : await f.invoke('/__app_api/' + route, { project: 'novel_test', message: '继续', model: 'gemini-test' });
  await f.finished(res);
  assert.equal(res.statusCode, 409);
  assert.equal(JSON.parse(res.output).errorCode, 'SESSION_LIMIT_REACHED');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('G-2 terminateChildProcess escalates ignored SIGTERM to SIGKILL', async (t) => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"]);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await once(child.stdout, 'data');
  const closed = once(child, 'close');
  const run = { child, killTimer: null };
  terminateChildProcess(run, 80);
  const timer = run.killTimer;
  terminateChildProcess(run, 80);
  assert.equal(run.killTimer, timer);
  assert.equal(timer.hasRef(), false);
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  assert.equal(run.killTimer, null);
});

test('G-2 shutdown kills active official child and records cancelled terminal', async (t) => {
  const f = await fixture(t, { script: "process.on('SIGTERM',()=>{}); record('start'); setInterval(()=>{},1000);" });
  const res = await f.begin({ model: 'gemini-test' });
  await until(() => f.readRecords().length === 1);
  const pid = f.readRecords()[0].pid;
  f.api.shutdown();
  const frames = await f.finished(res);
  assert.ok(frames.some((v) => v.event === 'cancelled'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const jobs = JSON.parse(fs.readFileSync(path.join(f.state, 'stream-jobs.json'))).jobs;
  assert.equal(jobs[0].terminalEvent.event, 'cancelled');
});

test('G-2 stream store shutdown closes resume subscribers and flushes immediately', (t) => {
  const dir = tempDir(t);
  const store = createStreamJobStore(dir);
  const job = store.createJob({ projectId: 'test', sessionId: 'app_test' });
  const res = new Response();
  store.attachResumeStream(new EventEmitter(), res, { taskId: job.taskId });
  store.shutdown();
  assert.equal(res.writableEnded, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'stream-jobs.json'))).jobs.length, 1);
});

test('G-3 same-project archives serialize; cancelled waiter cannot block third archive', async (t) => {
  const f = await fixture(t, { script: "record('start'); setTimeout(()=>{ fs.writeFileSync('剧情记录.md', '# 剧情记录\\n状态版本：v' + Date.now()); result(); record('end'); },350);" });
  const first = await f.begin({ message: '((存档))', model: 'gemini-test' });
  await until(() => f.readRecords().length === 1);
  const secondPending = f.begin({ message: '((存档))', model: 'gemini-test' });
  // Observe the third queued request while handleAppApi awaits the lock.
  const second = new Response();
  const thirdPending = f.invoke('/__app_api/chat/stream', { project: 'novel_test', message: '((存档))', model: 'gemini-test' }, { res: second });
  await until(() => second.frames().some((v) => v.event === 'status' && /正在等待同项目/.test(v.data.label)));
  const cancelSid = second.frames().find((v) => v.event === 'session').data.sessionId;
  await f.invoke('/__app_api/chat/cancel', { sessionId: cancelSid });
  await thirdPending;
  assert.ok(second.frames().some((v) => v.event === 'cancelled'));
  const fourthPending = f.begin({ message: '((存档))', model: 'gemini-test' });
  const secondRes = await secondPending;
  const fourthRes = await fourthPending;
  for (const res of [first, secondRes, fourthRes]) assert.ok((await f.finished(res)).some((v) => v.event === 'done' && v.data.archiveUpdated));
  const records = f.readRecords();
  assert.equal(records.length, 6);
  assert.deepEqual(records.map((r) => r.kind), ['start', 'end', 'start', 'end', 'start', 'end']);
  for (let i = 2; i < records.length; i += 2) assert.ok(BigInt(records[i].time) > BigInt(records[i - 1].time));
});

test('G-3 shutdown wakes queued archive without spawning it', async (t) => {
  const f = await fixture(t, { script: "process.on('SIGTERM',()=>{}); record('start'); setInterval(()=>{},1000);" });
  const first = await f.begin({ message: '((存档))', model: 'gemini-test' });
  await until(() => f.readRecords().length === 1);
  const queued = new Response();
  const pending = f.invoke('/__app_api/chat/stream', { project: 'novel_test', message: '((存档))', model: 'gemini-test' }, { res: queued });
  await until(() => queued.frames().some((v) => /正在等待/.test(v.data.label || '')));
  f.api.shutdown(); await pending;
  assert.ok(queued.frames().some((v) => v.event === 'cancelled'));
  await f.finished(first);
  assert.equal(f.readRecords().length, 1);
});

test('G-4 cross-process lock waits, rereads latest file, merges and preserves newer values', async (t) => {
  const dir = tempDir(t);
  const fp = path.join(dir, 'trusted_sessions.json');
  const lock = path.join(dir, '.sessions.lock');
  fs.writeFileSync(fp, JSON.stringify({ sessions: { same: { title: 'old', preserved: true, lastModifiedMs: 1 } } }));
  fs.mkdirSync(lock);
  const helperPath = path.join(__dirname, 'antigravity-lan-proxy.cjs');
  const child = spawn(process.execPath, ['-e', `console.log('ready'); require(${JSON.stringify(helperPath)}).mirrorTrustedSessionToRpPlugin('same',{title:'new',lastModifiedMs:5},{dataDir:${JSON.stringify(dir)}});`]);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const closed = once(child, 'close');
  await once(child.stdout, 'data'); await delay(80);
  assert.equal(child.exitCode, null);
  fs.writeFileSync(fp, JSON.stringify({ extra: true, sessions: { other: { title: 'parallel' }, same: { title: 'old', preserved: true, lastModifiedMs: 1 } } }));
  fs.rmdirSync(lock);
  assert.deepEqual(await closed, [0, null]);
  let saved = JSON.parse(fs.readFileSync(fp));
  assert.equal(saved.sessions.other.title, 'parallel');
  assert.equal(saved.sessions.same.preserved, true);
  assert.equal(saved.sessions.same.title, 'new');
  mirrorTrustedSessionToRpPlugin('same', { title: 'stale', lastModifiedMs: 2 }, { dataDir: dir });
  saved = JSON.parse(fs.readFileSync(fp));
  assert.equal(saved.sessions.same.title, 'new');
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.statSync(fp).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['trusted_sessions.json']);
});

test('G-4 stale directory lock recovers and symlinks are rejected', (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'target.json');
  const fp = path.join(dir, 'trusted_sessions.json');
  const lock = path.join(dir, '.sessions.lock');
  fs.writeFileSync(target, '{"sessions":{}}');
  fs.symlinkSync(target, fp);
  mirrorTrustedSessionToRpPlugin('test', { title: 'x' }, { dataDir: dir });
  assert.equal(fs.readFileSync(target, 'utf8'), '{"sessions":{}}');
  fs.unlinkSync(fp); fs.copyFileSync(target, fp);
  fs.symlinkSync(dir, lock);
  mirrorTrustedSessionToRpPlugin('test', { title: 'x' }, { dataDir: dir });
  assert.equal(fs.lstatSync(lock).isSymbolicLink(), true);
  fs.unlinkSync(lock); fs.mkdirSync(lock);
  fs.utimesSync(lock, new Date(0), new Date(0));
  mirrorTrustedSessionToRpPlugin('test', { title: 'fresh', lastModifiedMs: 3 }, { dataDir: dir });
  assert.equal(JSON.parse(fs.readFileSync(fp)).sessions.test.title, 'fresh');
  assert.equal(fs.existsSync(lock), false);
});

test('G-5 oldest SSE client eviction, drain reset, repeated backpressure and buffer caps', async (t) => {
  const f = await fixture(t, { deps: { maxEventSseClients: 2, maxEventSseBufferedBytes: 100 } });
  const first = await f.invoke('/__app_api/events', {}, { method: 'GET' });
  const second = await f.invoke('/__app_api/events', {}, { method: 'GET' });
  const third = await f.invoke('/__app_api/events', {}, { method: 'GET' });
  assert.equal(first.writableEnded, true);
  second.writeResult = false;
  f.api.broadcastAppEvent('probe', {});
  assert.equal(second.destroyed, false);
  second.emit('drain');
  f.api.broadcastAppEvent('probe', {});
  assert.equal(second.destroyed, false);
  f.api.broadcastAppEvent('probe', {});
  assert.equal(second.destroyed, true);
  const prior = second.output;
  third.writableLength = 101;
  f.api.broadcastAppEvent('probe', {});
  assert.equal(third.destroyed, true);
  f.api.broadcastAppEvent('probe', {});
  assert.equal(second.output, prior);
});

for (const attack of ['lines', 'event-bytes', 'line-bytes', 'json', 'error-body', 'models']) {
  test(`G-6 oversized upstream ${attack} aborts promptly and closes upstream`, async (t) => {
    const dir = tempDir(t);
    let closed = false;
    const port = await mockServer(t, (_req, res) => {
      res.on('close', () => { closed = true; });
      res.writeHead(attack === 'error-body' ? 500 : 200, { 'Content-Type': ['json', 'models'].includes(attack) ? 'application/json' : 'text/event-stream' });
      const chunks = attack === 'lines' ? Array(2050).fill('data: x\n')
        : attack === 'event-bytes' ? Array(1100).fill(`data: ${'中'.repeat(400)}\n`)
          : [Buffer.alloc((['json', 'error-body', 'models'].includes(attack) ? 4 : 2) * 1024 * 1024 + 1, 'x')];
      let i = 0;
      const send = () => {
        if (res.destroyed) return;
        if (i < chunks.length) { res.write(chunks[i++]); setImmediate(send); }
        // Deliberately never end or send a blank event separator.
      };
      send();
    });
    const manager = createRelayManager(dir);
    const profile = { protocol: 'openai', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'test-placeholder', defaultModel: 'test' };
    const start = performance.now();
    let error;
    if (attack === 'models') {
      const saved = manager.upsertProfile({ ...profile, name: 'test' });
      await assert.rejects(manager.testAndFetchModels({ id: saved.id }), /体积过大/);
    } else {
      error = await new Promise((resolve, reject) => manager.streamRelayChat({
        profile, modelId: 'test', systemPrompt: '', turns: [], timeoutMs: 3000,
        onDone: () => reject(new Error('oversized response incorrectly succeeded')), onError: resolve,
      }));
      assert.match(error, /异常过大|体积过大/);
    }
    assert.ok(performance.now() - start < 2500);
    await until(() => closed);
  });
}

test('G-7 rejects ReDoS probes under 10ms and accepts actual Chinese lore patterns', () => {
  const probes = ['(a|aa)+$', '([a-z]|a)+$', '(a+)+$', '((a|b))+', '.*.*', '.+.+', '.*.+', 'a++', 'a*+', 'a+*', 'a{2,}{2,}', 'a{65}', 'a{2,129}'];
  const start = performance.now();
  for (const pattern of probes) assert.equal(isSafeLinearRegex(pattern), false, pattern);
  assert.ok(performance.now() - start < 10);
  for (const pattern of [
    '(?:这本|那本)?', '(?:这本|那本){0,1}', '(?:这本|那本){1}', '(?:这本|那本){1,1}',
    '(?:这本|那本|这几本|这些|一本)?(?:旧书|书|画册|咖啡|美式|拿铁).{0,10}(?:多少钱|价钱|价格|怎么卖|结账|买单|付款)',
    '(?:买书|买咖啡|书和咖啡|书款|咖啡钱|书钱).{0,12}(?:转账给你|我来买单|我来付|转给你)',
    '(?:书里|小说里|画册上).{0,10}(?:女生|女孩|姑娘|女人)',
    String.raw`\(a\|aa\)\+`, '[|+*]+', 'abc.*?def',
  ]) assert.equal(isSafeLinearRegex(pattern), true, pattern);
});

test('G-8 auth and shared sidecar protection precede desktop UpdateConversation', async (t) => {
  let updates = 0;
  const rpc = async (_current, method, body) => {
    if (method.endsWith('/GetConversation')) return { conversation: { metadata: { projectId: body.conversationId === 'plugin-session' ? 'plugin-project' : 'normal-project' } } };
    if (method.endsWith('/UpdateConversation')) updates++;
    return {};
  };
  const sidecars = async () => ({ sidecarProjectIds: new Set(['plugin-project']) });
  const f = await fixture(t, { deps: { lsPostJson: rpc } });
  const body = { sessionId: 'plugin-session', source: 'desktop', title: 'updated' };
  assert.equal((await f.invoke('/__app_api/sessions/update', body, { auth: false })).statusCode, 401);
  const blocked = await f.invoke('/__app_api/sessions/update', body);
  assert.equal(blocked.statusCode, 403);
  assert.deepEqual(JSON.parse(blocked.output), { ok: false, error: '拒绝修改系统插件内部会话' });
  assert.equal(updates, 0);
  assert.equal((await f.invoke('/__app_api/sessions/update', { ...body, sessionId: 'normal-session' })).statusCode, 200);
  assert.equal(updates, 1);
  assert.deepEqual(await checkProtectedSidecarConversation({}, 'plugin-session', { getSameGenSidecars: sidecars, lsPostJson: rpc }), { blocked: true, error: '拒绝修改系统插件内部会话' });
});

test('G-2 cancel and hard timeout both request a 3000ms kill escalation', async (t) => {
  const scheduled = [];
  const originalTimer = global.setTimeout;
  let shortenTimeout = false;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    scheduled.push(ms);
    return originalTimer(fn, ms === 3000 ? 80 : shortenTimeout && ms === 600000 ? 500 : ms, ...args);
  });
  const f = await fixture(t, { script: "process.on('SIGTERM',()=>{}); record('start'); setInterval(()=>{},1000);" });
  const first = await f.begin({ model: 'gemini-test' });
  await until(() => f.readRecords().length === 1);
  const sid = first.frames().find((v) => v.event === 'session').data.sessionId;
  await f.invoke('/__app_api/chat/cancel', { sessionId: sid });
  assert.ok((await f.finished(first)).some((v) => v.event === 'cancelled'));
  shortenTimeout = true;
  const second = await f.begin({ model: 'gemini-test' });
  assert.ok((await f.finished(second)).some((v) => v.event === 'error' && /超时/.test(v.data.error)));
  assert.equal(scheduled.filter((ms) => ms === 3000).length, 2);
});

test('G-3 queued archive reads fingerprint after prior write before rollback decision', async (t) => {
  const f = await fixture(t, { script: `
    const second = fs.existsSync('关系状态.json');
    record('start');
    setTimeout(() => {
      if (second) console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:'injected failure'}}));
      else { fs.writeFileSync('关系状态.json', JSON.stringify({state_version:1})); result(); }
      record('end');
    }, 200);
  ` });
  const first = await f.begin({ message: '((存档))', model: 'gemini-test' });
  await until(() => f.readRecords().length === 1);
  const second = await f.begin({ message: '((存档))', model: 'gemini-test' });
  await f.finished(first);
  const frames = await f.finished(second);
  assert.equal(frames.find((v) => v.event === 'error').data.rolledBack, true);
});

test('G-3 synchronous spawn failures release archive lock for subsequent tasks', async (t) => {
  const f = await fixture(t, { deps: { agyBin: {} } });
  for (let i = 0; i < 2; i++) {
    const res = await f.begin({ message: '((存档))', model: 'gemini-test' });
    const frames = await f.finished(res);
    assert.ok(frames.some((v) => v.event === 'error'));
    assert.equal(frames.some((v) => v.event === 'done'), false);
  }
});

test('G-2 shutdown aborts relay request and closes app event subscribers', async (t) => {
  let upstreamClosed = false;
  const f = await fixture(t, { relay: (_req, res) => {
    res.on('close', () => { upstreamClosed = true; });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  } });
  const up = await f.invoke('/__app_api/relays/upsert', { name: 'Mock', protocol: 'openai', baseUrl: `http://127.0.0.1:${f.port}`, apiKey: 'test-placeholder', defaultModel: 'test' });
  const events = await f.invoke('/__app_api/events', {}, { method: 'GET' });
  const res = await f.begin({ model: `relay:${JSON.parse(up.output).relay.id}:test` });
  await until(() => res.frames().some((v) => v.event === 'delta'));
  f.api.shutdown();
  assert.ok((await f.finished(res)).some((v) => v.event === 'cancelled'));
  assert.equal(events.destroyed, true);
  await until(() => upstreamClosed);
});
