'use strict';

/**
 * Golden Contract Snapshot Test for all `/__app_api/*` endpoints.
 * Locks HTTP methods, auth boundaries, status codes, key response shapes,
 * and SSE event sequences before and after Phase 1 modular decomposition.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { createAppApi } = require('./app-api.cjs');
const { httpRequest, makeProject, startSidecar, startServer, closeServer, startRelayMock,
  sendJson, readRawBody, writeMockAgyScript } = require('./test-sync-api.cjs');

function parseSseFrames(raw) {
  const frames = [];
  for (const block of raw.split('\n\n')) {
  const lines = block.trim().split('\n').filter(Boolean);
  if (!lines.length) continue;
  let id = '';
  let event = '';
  const data = [];
  for (const line of lines) {
    if (line.startsWith('id:')) id = line.slice(3).trim();
    else if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (data.length) {
    frames.push({ id, event, data: JSON.parse(data.join('\n')) });
  }
  }
  return frames;
}

async function interruptedChat(t, { mode = 'normal', messages = [], failure, complete = false } = {}) {
  const { createChatRoutes } = require('./routes/chat-routes.cjs');
  const { createStreamJobStore } = require('./stream-jobs.cjs');
  const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');
  const STATE = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'chat-receipt-'));
  const store = createAppSessionsStore({ STATE });
  const projectId = 'project_status', sessionId = 'app_status', requestId = 'req_status_01';
  store.upsertAppSession({ id: sessionId, projectId, messages });
  const initial = createStreamJobStore(STATE);
  const { taskId } = initial.createJob({ projectId, sessionId, requestId, mode });
  initial.appendEvent(taskId, 'delta', { text: '片段' });
  if (failure) initial.appendEvent(taskId, 'error', failure);
  if (complete) initial.appendEvent(taskId, 'done', { msgId: 'asst_done' });
  initial.shutdown();

  const activeStreams = new Map();
  let routes, streamJobs;
  function reload() {
    // Don't call shutdown on the previous reader. The HTTP reply must already be durable.
    streamJobs = createStreamJobStore(STATE);
    routes = createChatRoutes({ ...store, ...require('./storage/safe-fs.cjs'), sendJson, activeStreams, streamJobs });
  }
  reload();
  const server = await startServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    return routes['GET ' + u.pathname]({ req, res, u });
  });
  t.after(async () => {
    await closeServer(server.srv);
    streamJobs.shutdown();
    fs.rmSync(STATE, { recursive: true, force: true });
  });
  const get = path => httpRequest(server.port, 'GET', '/__app_api/chat/' + path);
  async function statusReply() {
    const reply = await get('request-status?' + new URLSearchParams({ sessionId, requestId }));
    assert.equal(reply.status, 200);
    return reply.json;
  }
  async function status() {
    return (await statusReply()).status;
  }
  async function resume(afterSeq = 0) {
    const reply = await get('resume?' + new URLSearchParams({ taskId, afterSeq }));
    assert.equal(reply.status, 200);
    assert.match(reply.headers['content-type'], /^text\/event-stream/);
    const frames = parseSseFrames(reply.text);
    assert.equal(frames.at(-1).event, 'error');
    assert.equal(frames.filter(f => f.event === 'error').length, 1);
    return frames;
  }
  return { status, statusReply, resume, reload, activeStreams, sessionId, STATE, read: () => store.getAppSession(sessionId).messages };
}

test('chat recovery: a confirmed tail rollback survives another restart before any later flush', async t => {
  const msg = { id: 'user_story', role: 'user', requestId: 'req_status_01', text: '继续' };
  const p = await interruptedChat(t, { messages: [msg] });
  assert.equal((await p.resume()).at(-1).data.rolledBack, false);
  assert.deepEqual(p.read(), [msg]);
  assert.equal(await p.status(), 'rolled_back');
  assert.deepEqual(p.read(), []);
  assert.equal((await p.resume()).at(-1).data.rolledBack, true);
  p.reload();
  const frames = await p.resume();
  assert.deepEqual(frames.map(f => [f.event, f.data.seq]), [['snapshot', 1], ['error', 2]]);
  assert.equal(frames.at(-1).data.rolledBack, true);
  assert.equal(await p.status(), 'rolled_back');
  assert.equal((await p.resume(5)).at(-1).data.rolledBack, true);
});

for (const mode of ['edit_last', 'swipe']) {
  test('chat recovery: only an uncommitted ' + mode + ' can report rollback in either call order', async t => {
    const user = { id: 'user_base', role: 'user', requestId: 'req_previous', text: '上一句' };
    const p = await interruptedChat(t, { mode, messages: [user] });
    assert.equal((await p.resume()).at(-1).data.rolledBack, true);
    assert.equal(await p.status(), 'rolled_back');
    p.reload();
    assert.equal(await p.status(), 'rolled_back');
    assert.equal((await p.resume()).at(-1).data.rolledBack, true);
    assert.deepEqual(p.read(), [user]);
    const binding = mode === 'edit_last' ? { replyToRequestId: 'req_status_01' }
      : { variants: [{ requestId: 'req_status_01' }] };
    const committed = await interruptedChat(t, {
      mode, complete: true, messages: [user, { role: 'assistant', id: 'asst_done', ...binding }],
    });
    assert.equal(await committed.status(), 'completed');
  });
}

test('chat recovery: a missing normal input alone never proves a safe retry', async t => {
  for (const failure of [undefined, { error: '未确认', rolledBack: false }, { error: '旧终态' }]) {
    const p = await interruptedChat(t, { failure });
    assert.equal(await p.status(), 'accepted_incomplete');
    assert.notEqual((await p.resume()).at(-1).data.rolledBack, true);
  }
  const safe = await interruptedChat(t, { failure: { error: '已撤回', rolledBack: true } });
  assert.equal(await safe.status(), 'failed');
  assert.equal((await safe.resume()).at(-1).data.rolledBack, true);
});

test('chat recovery: failed stream-jobs flush in markRolledBack preserves userMsg and rolledBack:false', async t => {
  const msg = { id: 'user_story', role: 'user', requestId: 'req_status_01', text: '继续' };
  const p = await interruptedChat(t, { messages: [msg] });
  const realRename = fs.renameSync;
  let failJobsFlush = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (failJobsFlush && to.endsWith('stream-jobs.json')) throw new Error('ENOSPC stream-jobs');
    return realRename(from, to);
  });
  const first = await p.statusReply();
  assert.equal(first.status, 'accepted_incomplete');
  assert.equal(first.userMsgId, msg.id);
  assert.deepEqual(p.read(), [msg]);
  assert.equal((await p.resume()).at(-1).data.rolledBack, false);
  failJobsFlush = false;
  assert.equal(await p.status(), 'rolled_back');
  assert.deepEqual(p.read(), []);
  p.reload();
  assert.equal((await p.resume()).at(-1).data.rolledBack, true);
});

test('chat recovery: failed session deletion after markRolledBack keeps resume rolledBack:false until convergence', async t => {
  const msg = { id: 'user_story', role: 'user', requestId: 'req_status_01', text: '继续' };
  const p = await interruptedChat(t, { messages: [msg] });
  const realRename = fs.renameSync;
  let failSessionsWrite = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (failSessionsWrite && to.endsWith('app-sessions.json')) throw new Error('ENOSPC app-sessions');
    return realRename(from, to);
  });
  const first = await p.statusReply();
  assert.equal(first.status, 'accepted_incomplete');
  assert.equal(first.userMsgId, msg.id);
  assert.deepEqual(p.read(), [msg]);
  // Even though stream-jobs.json already persisted rolledBack=true, resume must NOT lie while userMsg is on disk.
  assert.equal((await p.resume()).at(-1).data.rolledBack, false);
  p.reload();
  assert.equal((await p.resume()).at(-1).data.rolledBack, false);
  assert.deepEqual(p.read(), [msg]);
  // Once app-sessions.json is writable again, the next request-status converges and removes the orphan.
  failSessionsWrite = false;
  assert.equal(await p.status(), 'rolled_back');
  assert.deepEqual(p.read(), []);
  assert.equal((await p.resume()).at(-1).data.rolledBack, true);
  p.reload();
  assert.equal((await p.resume()).at(-1).data.rolledBack, true);
});

for (const mode of ['edit_last', 'swipe']) {
  test('chat recovery: committed ' + mode + ' interrupted before done flush never reports rolledBack:true on resume', async t => {
    const user = { id: 'user_base', role: 'user', requestId: 'req_previous', text: '新改写' };
    const binding = mode === 'edit_last' ? { replyToRequestId: 'req_status_01' }
      : { variants: [{ requestId: 'req_status_01' }] };
    const p = await interruptedChat(t, {
      mode,
      messages: [user, { role: 'assistant', id: 'asst_done', text: '已落盘', ...binding }],
    });
    assert.equal(await p.status(), 'completed');
    assert.equal((await p.resume()).at(-1).data.rolledBack, false);
  });
}

test('scene POST negotiates progress on that response only, preserving JSON and preflight failures', async () => {
  const {createDirectorSceneRoutes} = require('./routes/director-scene-routes.cjs');
  const {createRpSidecarBridge} = require('./services/rp-sidecar-bridge.cjs');
  const replies = [];
  const bridge = createRpSidecarBridge({
    extractFilename: x => x,
    handleLocalRpRequest: async (_method, _url, body, _state, options) => {
      options?.onSceneProgress?.({stage:'receiving',bytes:1234});
      replies.push(body.project);
      return {status:200,json:{ok:true,scene:{id:'sc_demo_mock'}}};
    },
  });
  const handler = createDirectorSceneRoutes({
    ...bridge, sendJson,
    generateAppScene: async ({body,onProgress}) => {
      if (body.project === 'desktop') return null;
      if (body.project === 'busy') return {status:429,payload:{ok:false,busy:true}};
      replies.push(body.project);
      onProgress?.({stage:'drawing',bytes:0,privateNote:'never forward arbitrary fields'});
      onProgress?.({stage:'receiving',bytes:4085077});
      return body.project === 'error' ? {status:400,payload:{ok:false,error:'接收超时'}} :
        {status:200,payload:{ok:true,scene:{id:'sc_demo_mock'}}};
    },
  })['POST /__app_api/scene/generate'];
  const server = await startServer(async (req,res) => {
    const body = JSON.parse((await readRawBody(req, 1024)).toString());
    await handler({req,res,u:new URL(req.url,'http://localhost'),current:{},body});
  });
  const submit = (project, stream = true) => httpRequest(server.port,'POST','/__app_api/scene/generate',
    {project}, stream ? {Accept:'text/event-stream'} : {});
  try {
    const old = await submit('legacy',false);
    assert.equal(old.status,200);
    assert.equal(old.json.scene.id,'sc_demo_mock');
    const busy = await submit('busy');
    assert.equal(busy.status,429);
    assert.equal(busy.json.busy,true);
    const live = await submit('app');
    assert.match(live.headers['content-type'],/^text\/event-stream/);
    assert.doesNotMatch(live.text,/privateNote/);
    const events = parseSseFrames(live.text);
    assert.deepEqual(events.map(e=>e.event),['progress','progress','result']);
    assert.deepEqual(events[1].data,{stage:'receiving',bytes:4085077});
    assert.equal(events[2].data.scene.id,'sc_demo_mock');
    const failed = parseSseFrames((await submit('error')).text).at(-1);
    assert.equal(failed.event,'result');
    assert.equal(failed.data.ok,false);
    assert.equal(failed.data.error,'接收超时');
    const desktop = parseSseFrames((await submit('desktop')).text);
    assert.deepEqual(desktop.map(e=>e.event),['progress','result']);
    assert.match(desktop[1].data.scene.fullUrl,/scene%3Asc_demo_mock/);
    assert.deepEqual(replies,['legacy','app','error','desktop']);
  } finally { await closeServer(server.srv); }
});

function fakeSceneResponse(accept = 'text/event-stream') {
  const {EventEmitter} = require('node:events');
  const {createSceneResponse} = require('./services/scene-response.cjs');
  const writes = [];
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(frame) { writes.push(frame); return true; },
    end(frame) { this.writableEnded = true; writes.push(frame); this.emit('finish'); },
    destroy() { this.destroyed = true; this.emit('close'); },
  });
  const reply = createSceneResponse({headers:{accept}}, res, sendJson);
  return {res, reply, writes};
}

test('scene Accept handles media parameters, case, quality and explicit opt-out', () => {
  for (const [value, enabled] of [
    ['application/json, TEXT/Event-Stream; charset=utf-8; Q=0.25',true],
    ['text/event-stream; q=1',true], ['text/event-stream; q=0',false],
    ['text/event-stream; q=0.000, */*',false], ['text/event-stream;Q=bad',false],
    ['*/*',false], ['application/json',false],
  ]) {
    const {reply} = fakeSceneResponse(value);
    assert.equal(typeof reply.onProgress === 'function',enabled,value);
  }
});

test('scene stream detaches exactly once on response errors, closure, and backpressure', async t => {
  for (const mode of ['headers','progress','heartbeat','backpressure','error','finish','close','end','destroy']) {
    await t.test(mode, sub => {
      sub.mock.timers.enable({apis:['setInterval']});
      const {res,reply,writes} = fakeSceneResponse();
      const fail = () => { throw Error('closed viewer'); };
      if (mode === 'headers') res.writeHead = fail;
      if (mode === 'progress') res.write = fail;
      if (mode === 'backpressure' || mode === 'destroy') res.write = () => false;
      if (mode === 'destroy') res.destroy = fail;
      if (mode === 'end') res.end = fail;
      const send = () => reply.onProgress({stage:'drawing',bytes:0});
      assert.doesNotThrow(send);
      if (mode === 'heartbeat') {
        res.write = fail;
        assert.doesNotThrow(() => sub.mock.timers.tick(15000));
      }
      if (['error','finish','close'].includes(mode)) assert.doesNotThrow(() => res.emit(mode, Error('peer gone')));
      if (mode === 'end') assert.doesNotThrow(() => reply.finish(200, {ok:true}));
      const sent = writes.length;
      res.write = frame => { writes.push(frame); return true; };
      sub.mock.timers.tick(45000);
      send();
      reply.finish(200,{ok:true});
      assert.equal(writes.length,sent);
      for (const event of ['close','finish','error']) assert.equal(res.listenerCount(event),0);
    });
  }
});

test('scene response keeps heartbeating until the first terminal frame only', t => {
  t.mock.timers.enable({apis:['setInterval']});
  const {reply,writes,res} = fakeSceneResponse();
  reply.onProgress({stage:'drawing',bytes:0});
  t.mock.timers.tick(15000);
  assert.match(writes[1],/^: keepalive/);
  reply.finish(200,{ok:true});
  t.mock.timers.tick(30000);
  reply.finish(500,{ok:false});
  assert.equal(writes.length,3);
  assert.match(writes[2],/^event: result/);
  for (const event of ['close','finish','error']) assert.equal(res.listenerCount(event),0);
});

test('scene desktop timeout metrics stay internal across the adapter, JSON and SSE', async t => {
  const bridge = require('./services/scene-bridge.cjs');
  const {createDirectorSceneRoutes} = require('./routes/director-scene-routes.cjs');
  const {createRpSidecarBridge} = require('./services/rp-sidecar-bridge.cjs');
  const loader = {
    discoverProjects:() => [{id:'desk',name:'test',path:__dirname}],
    queryHostTrajectoriesAsync:async () => [],
    loadTheaterState:() => ({activeSessionId:'session'}),
  };
  const snapshot = {stage:'downloading',firstByteMs:1250,relayBytes:580,downloadBytes:4070000};
  const image = {
    resolveTargetMessageForScene:() => ({effectiveMsgId:'msg1',targetText:'test'}),
    normalizeSceneStyle:x=>x, normalizeSceneFraming:x=>x, normalizeSceneAspect:x=>x,
    generateSceneImageAsync:async (_input, deps) => {
      deps.onProgress?.({stage:'drawing',bytes:0});
      return {ok:false,error:'下载超时',transfer:{...snapshot,extra:'PRIVATE_FIELD'}};
    },
  };
  t.mock.method(bridge,'loadRpModules',async () => ({image,loader}));
  const file = require.resolve('./local-rp-adapter.cjs');
  const cached = require.cache[file];
  delete require.cache[file];
  t.after(() => {
    if (cached) require.cache[file] = cached;
    else delete require.cache[file];
  });
  const {handleLocalRpRequest} = require(file);
  const raw = await handleLocalRpRequest('POST','/api/scene/generate',{project:'desk'});
  assert.deepEqual(raw.transfer,snapshot);
  assert.doesNotMatch(raw.buffer.toString(),/transfer|firstByteMs|PRIVATE_FIELD/);
  const logs = [];
  const handler = createDirectorSceneRoutes({
    ...createRpSidecarBridge({
      handleLocalRpRequest:async (...args) => {
        const reply = await handleLocalRpRequest(...args);
        // Diagnostics accidentally included by an older adapter must still stop at the route.
        reply.json.transfer = {...snapshot,extra:'PRIVATE_FIELD'};
        return reply;
      },
    }), sendJson,
    log:line=>logs.push(line), generateAppScene:async()=>null,
  })['POST /__app_api/scene/generate'];
  for (const accept of ['application/json','text/event-stream']) {
    const {res,writes} = fakeSceneResponse(accept);
    await handler({req:{headers:{accept}},res,u:{pathname:'/__app_api/scene/generate'},body:{project:'desk'}});
    const text = writes.join('');
    assert.match(text,/下载超时/);
    assert.doesNotMatch(text,/transfer|firstByteMs|relayBytes|downloadBytes|PRIVATE_FIELD/);
    if (accept === 'text/event-stream') assert.match(text,/event: result/);
    else assert.equal(JSON.parse(text).ok,false);
  }
  assert.equal(logs.length,2);
  for (const line of logs) {
    assert.doesNotMatch(line,/PRIVATE_FIELD|下载超时/);
    assert.deepEqual(JSON.parse(line.split(' transfer=')[1]), snapshot);
  }
});

async function checkDiscovery(appServer, relayMock) {
  // Route 1: GET /__app_api/ping (unauthenticated allowed)
  const ping = await httpRequest(appServer.port, 'GET', '/__app_api/ping', null, { 'x-test-auth': '0' });
  assert.equal(ping.status, 200);
  assert.equal(ping.json.ok, true);
  assert.equal(ping.json.app, 'zhijian-theater');
  assert.equal(ping.json.rev, 'v4.1.2-contract');
  assert.match(ping.json.gatewayId, /^gw_/);
  assert.equal(ping.json.httpPort, 8788);
  assert.equal(ping.json.httpsPort, 8789);

  // Defense-in-depth 401 gate on protected routes
  const unauth = await httpRequest(appServer.port, 'GET', '/__app_api/bootstrap', null, { 'x-test-auth': '0' });
  assert.equal(unauth.status, 401);

  // Method & unknown endpoint gates
  const wrongMethod = await httpRequest(appServer.port, 'GET', '/__app_api/sessions/create');
  assert.equal(wrongMethod.status, 405);
  const badJson = await httpRequest(appServer.port, 'POST', '/__app_api/sessions/create', '{bad-json');
  assert.equal(badJson.status, 400);
  const unknown = await httpRequest(appServer.port, 'POST', '/__app_api/does-not-exist', {});
  assert.equal(unknown.status, 404);

  // Route 2: GET /__app_api/events (SSE connected event)
  const firstEvent = await new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: appServer.port, path: '/__app_api/events' }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /text\/event-stream/);
      let acc = '';
      res.on('data', (chunk) => {
        acc += chunk.toString('utf8');
        if (acc.includes('\n\n')) {
          req.destroy();
          resolve(parseSseFrames(acc));
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });
  assert.equal(firstEvent[0].event, 'connected');
  assert.equal(firstEvent[0].data.ok, true);
  assert.ok(Array.isArray(firstEvent[0].data.activeStreams));

  // Route 3: GET /__app_api/bootstrap
  const boot = await httpRequest(appServer.port, 'GET', '/__app_api/bootstrap');
  assert.equal(boot.status, 200);
  assert.equal(boot.json.ok, true);
  assert.ok(Array.isArray(boot.json.novels) && boot.json.novels.length === 1);
  assert.ok(Array.isArray(boot.json.models) && boot.json.models.length >= 1);
  assert.ok(Array.isArray(boot.json.relays));

  // Route 4: GET /__app_api/models
  const models = await httpRequest(appServer.port, 'GET', '/__app_api/models?force=1');
  assert.equal(models.status, 200);
  assert.equal(models.json.ok, true);
  assert.ok(Array.isArray(models.json.models));

  // Route 5: GET /__app_api/quota
  const quota = await httpRequest(appServer.port, 'GET', '/__app_api/quota?force=1');
  assert.equal(quota.status, 200);
  assert.equal(typeof quota.json.ok, 'boolean');

  // Route 6-10: Relay CRUD & probes + GET /__app_api/relays
  const upserted = await httpRequest(appServer.port, 'POST', '/__app_api/relays/upsert', {
    name: '契约中转站',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${relayMock.port}`,
    apiKey: 'sk-contract-secret-123456',
    defaultModel: 'mock-story-model',
    models: ['mock-story-model'],
    enabled: true,
  });
  assert.equal(upserted.status, 200);
  assert.equal(upserted.json.ok, true);
  const relayId = upserted.json.relay.id;
  assert.ok(!JSON.stringify(upserted.json).includes('sk-contract-secret-123456'));

  const relaysList = await httpRequest(appServer.port, 'GET', '/__app_api/relays');
  assert.equal(relaysList.status, 200);
  assert.equal(relaysList.json.relays.length, 1);

  const relayTest = await httpRequest(appServer.port, 'POST', '/__app_api/relays/test', { id: relayId });
  assert.equal(relayTest.status, 200);
  assert.equal(relayTest.json.ok, true);
  assert.ok(relayTest.json.models.includes('mock-story-model'));

  const relayDeep = await httpRequest(appServer.port, 'POST', '/__app_api/relays/deep-test', { id: relayId });
  assert.equal(relayDeep.status, 200);
  assert.equal(relayDeep.json.ok, true);
  assert.equal(relayDeep.json.status, 'ok');

  // Route 11-12: CCS channels & import
  const ccsChannels = await httpRequest(appServer.port, 'GET', '/__app_api/ccs/channels');
  assert.equal(ccsChannels.status, 200);
  assert.equal(typeof ccsChannels.json.available, 'boolean');
  const ccsImport = await httpRequest(appServer.port, 'POST', '/__app_api/ccs/import', { ccsRefs: [] });
  assert.ok([200, 400].includes(ccsImport.status));
  assert.equal(typeof ccsImport.json.ok, 'boolean');
  return relayId;
}

async function checkSessions(appServer, relayId, options, lsUpdateLog, mirrorLog) {
  // Route 13: GET /__app_api/image (+ ETag 304 + invalid 400)
  const imgBad = await httpRequest(appServer.port, 'GET', '/__app_api/image?project=bad!&file=../x');
  assert.equal(imgBad.status, 400);
  const imgOk = await httpRequest(appServer.port, 'GET', '/__app_api/image?project=proj_1&file=heroine.png');
  assert.equal(imgOk.status, 200);
  assert.ok(imgOk.headers.etag);
  const img304 = await httpRequest(appServer.port, 'GET', '/__app_api/image?project=proj_1&file=heroine.png', null, {
    'If-None-Match': imgOk.headers.etag,
  });
  assert.equal(img304.status, 304);

  // Route 14: GET /__app_api/lore/entry (sidecar + fallback + invalid 400)
  const loreBad = await httpRequest(appServer.port, 'GET', '/__app_api/lore/entry?project=proj_1&entry=../bad');
  assert.equal(loreBad.status, 400);
  const loreOk = await httpRequest(appServer.port, 'GET', '/__app_api/lore/entry?project=proj_1&entry=lore_cafe');
  assert.equal(loreOk.status, 200);
  assert.equal(loreOk.json.ok, true);
  options.loreFallbackMode = true;
  const loreFb = await httpRequest(appServer.port, 'GET', '/__app_api/lore/entry?project=proj_1&entry=lore_cafe');
  assert.equal(loreFb.status, 200);
  assert.equal(loreFb.json.ok, true);
  options.loreFallbackMode = false;

  // Route 15: GET /__app_api/clipboard
  const clip = await httpRequest(appServer.port, 'GET', '/__app_api/clipboard');
  assert.equal(clip.status, 200);
  assert.equal(clip.json.ok, true);
  assert.equal(clip.json.text, '来自 Mac 剪贴板的测试台词');

  // Route 16: POST /__app_api/sessions/create
  const created = await httpRequest(appServer.port, 'POST', '/__app_api/sessions/create', {
    project: 'proj_1',
    title: '契约测试章',
    model: `relay:${relayId}:mock-story-model`,
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.ok, true);
  const appSessionId = created.json.session.id;

  // Route 17: GET /__app_api/theater
  const theater = await httpRequest(appServer.port, 'GET', `/__app_api/theater?project=proj_1&sessionId=${appSessionId}&source=app`);
  assert.equal(theater.status, 200);
  assert.equal(theater.json.ok, true);
  assert.equal(theater.json.activeSessionId, appSessionId);
  assert.equal(theater.json.activeSource, 'app');
  assert.equal(theater.json.canSend, true);
  assert.equal(theater.json.supportsSceneCast, true);

  // Route 18: POST /__app_api/sessions/update (App + Desktop + Protected 403)
  const updApp = await httpRequest(appServer.port, 'POST', '/__app_api/sessions/update', {
    sessionId: appSessionId,
    source: 'app',
    title: '契约重命名章',
  });
  assert.equal(updApp.status, 200);
  assert.equal(updApp.json.title, '契约重命名章');

  const updDesk = await httpRequest(appServer.port, 'POST', '/__app_api/sessions/update', {
    sessionId: 'desk_conv_01',
    source: 'desktop',
    title: '桌面新名',
  });
  assert.equal(updDesk.status, 200);
  assert.equal(lsUpdateLog.length, 1);
  assert.equal(mirrorLog.length, 1);

  const updProt = await httpRequest(appServer.port, 'POST', '/__app_api/sessions/update', {
    sessionId: 'protected_conv_01',
    source: 'desktop',
    archived: true,
  });
  assert.equal(updProt.status, 403);
  return appSessionId;
}

async function checkChat(appServer, relayId, appSessionId) {
  // Route 19: POST /__app_api/chat/stream (Relay SSE sequence)
  const relayReqId = 'req_contract_relay_01';
  const relayStream = await httpRequest(appServer.port, 'POST', '/__app_api/chat/stream', {
    project: 'proj_1',
    sessionId: appSessionId,
    message: '来一杯热咖啡。',
    model: `relay:${relayId}:mock-story-model`,
    requestId: relayReqId,
  });
  assert.equal(relayStream.status, 200);
  const relayFrames = parseSseFrames(relayStream.text);
  const relayEvents = relayFrames.map((f) => f.event);
  assert.equal(relayEvents[0], 'session');
  assert.ok(relayEvents.includes('status'));
  assert.ok(relayEvents.includes('delta'));
  assert.equal(relayEvents[relayEvents.length - 1], 'done');
  const relayStages = relayFrames.filter(f => f.event === 'status').map(f => f.data.stage);
  assert.equal(relayStages[0], 'starting');
  assert.ok(relayStages.includes('loading_world') && relayStages.includes('thinking'));
  assert.equal(relayStages.at(-1), 'writing');
  const doneFrame = relayFrames[relayFrames.length - 1].data;
  assert.equal(doneFrame.text, '她抬眼望来，轻声笑道。');
  const firstMsgId = doneFrame.msgId;
  const relayTheater = await httpRequest(appServer.port, 'GET',
    `/__app_api/theater?project=proj_1&sessionId=${appSessionId}&source=app`);
  const relayMessage = relayTheater.json.messages.find(m => m.id === firstMsgId);
  assert.equal(relayMessage.mountReceipt.channel, 'relay');
  assert.equal(relayMessage.mountReceipt.coverage, 'complete');
  assert.ok(relayMessage.mountReceipt.lore.some(item => item.id === 'lore_cafe'));
  assert.doesNotMatch(JSON.stringify(relayMessage), /relayContextSuffix|relayLoreIds|relayContextSnapshot/);

  // Official agy SSE sequence on a second turn
  const offStream = await fetch(`http://127.0.0.1:${appServer.port}/__app_api/chat/stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj_1', sessionId: appSessionId, message: '外面还在下雨吗？',
      model: 'gemini-4-neon-medium', requestId: 'req_contract_off_01' }),
  });
  assert.equal(offStream.status, 200);
  // Headers have arrived and the official mock is still generating. A delayed relay stop must leave it running.
  const late = await httpRequest(appServer.port, 'POST', '/__app_api/chat/cancel', {
    sessionId: appSessionId, taskId: relayFrames[0].data.taskId, requestId: relayReqId,
  });
  assert.equal(late.status, 409);
  assert.equal(late.json.code, 'TASK_MISMATCH');
  assert.equal(late.json.cancelled, false);
  const offText = await offStream.text();
  const offFrames = parseSseFrames(offText);
  assert.equal(offFrames[0].event, 'session');
  assert.equal(offFrames[offFrames.length - 1].event, 'done');
  assert.equal(offFrames[offFrames.length - 1].data.text, '窗外雨声渐轻。');
  const officialTheater = await httpRequest(appServer.port, 'GET',
    `/__app_api/theater?project=proj_1&sessionId=${appSessionId}&source=app`);
  const officialMessage = officialTheater.json.messages.find(m => m.id === offFrames.at(-1).data.msgId);
  assert.equal(officialMessage.mountReceipt.channel, 'official');
  assert.equal(officialMessage.mountReceipt.coverage, 'unavailable');
  assert.deepEqual(officialMessage.mountReceipt.lore, []);
  assert.deepEqual(officialMessage.mountReceipt.unobservedReasons, ['official_cli_worldbook_unobserved']);
  assert.doesNotMatch(JSON.stringify(officialMessage), /relayContextSuffix|relayLoreIds|relayContextSnapshot/);
  const statuses = offFrames.filter(f => f.event === 'status').map(f => f.data);
  assert.deepEqual(statuses.map(s => s.stage), ['starting', 'loading_world', 'thinking', 'tool', 'thinking', 'writing']);
  assert.equal(statuses[3].toolName, 'read_file');
  assert.match(statuses[3].label, /read_file/);
  assert.ok(!offText.includes('private-arguments'));
  const pulse = offFrames.find(f => f.event === 'ping');
  assert.equal(pulse.id, '');
  assert.deepEqual(Object.keys(pulse.data).sort(), ['elapsedMs', 'hotPool', 'label', 'stage', 'taskId', 'ts']);
  assert.equal(pulse.data.stage, 'thinking');
  assert.equal(pulse.data.label, '世界书已挂载 · 云端思考中…');
  assert.equal(pulse.data.hotPool, false);
  assert.equal(pulse.data.taskId, offFrames[0].data.taskId);
  assert.ok(pulse.data.elapsedMs >= 5000 && Number.isSafeInteger(pulse.data.ts));
  const durable = offFrames.filter(f => f.event !== 'ping');
  assert.deepEqual(durable.map(f => Number(f.id)), durable.map((_, i) => i + 1));
  const replay = await httpRequest(appServer.port, 'GET', '/__app_api/chat/resume?taskId=' + pulse.data.taskId);
  assert.deepEqual(parseSseFrames(replay.text), durable);
  for (const params of [{ taskId: pulse.data.taskId, sessionId: 'app_other' },
    { taskId: pulse.data.taskId, requestId: relayReqId }, { taskId: 'tsk_missing_01', sessionId: appSessionId }]) {
    const miss = await httpRequest(appServer.port, 'GET', '/__app_api/chat/resume?' + new URLSearchParams(params));
    assert.equal(miss.status, 404);
    assert.equal(miss.json.code, 'JOB_NOT_FOUND');
  }
  const lastAsstId = offFrames[offFrames.length - 1].data.msgId;

  // Swipe regenerate so swipe/select has 2 variants
  const swipeStream = await httpRequest(appServer.port, 'POST', '/__app_api/chat/stream', {
    project: 'proj_1',
    sessionId: appSessionId,
    mode: 'swipe',
    targetMsgId: lastAsstId,
    model: `relay:${relayId}:mock-story-model`,
    requestId: 'req_contract_swipe_01',
  });
  assert.equal(swipeStream.status, 200);
  const swipeDone = parseSseFrames(swipeStream.text).find((f) => f.event === 'done');
  assert.ok(swipeDone && swipeDone.data.variants.length >= 2);
  const firstVariantId = swipeDone.data.variants[0].id;

  // Route 20: POST /__app_api/chat/swipe/select
  const missingVariant = await httpRequest(appServer.port, 'POST', '/__app_api/chat/swipe/select', {
    sessionId: appSessionId, msgId: lastAsstId, variantId: 'missing_variant',
  });
  assert.equal(missingVariant.status, 404);
  assert.deepEqual(missingVariant.json, { ok: false, error: '目标版本不存在' });
  const swipeSel = await httpRequest(appServer.port, 'POST', '/__app_api/chat/swipe/select', {
    sessionId: appSessionId,
    msgId: lastAsstId,
    variantId: firstVariantId,
  });
  assert.equal(swipeSel.status, 200);
  assert.equal(swipeSel.json.ok, true);
  assert.equal(swipeSel.json.activeVariantId, firstVariantId);
  const stale = await httpRequest(appServer.port, 'POST', '/__app_api/chat/swipe/select', {
    sessionId: appSessionId, msgId: lastAsstId, variantId: swipeDone.data.activeVariantId,
    expectedActiveVariantId: swipeDone.data.activeVariantId,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'VARIANT_CHANGED');
  for (const payload of [swipeSel.json, swipeDone.data]) {
    assert.doesNotMatch(JSON.stringify(payload), /relayContextSuffix|relayLoreIds|relayContextSnapshot/);
  }

  // Route 21: GET /__app_api/chat/request-status
  const statusDone = await httpRequest(appServer.port, 'GET', `/__app_api/chat/request-status?sessionId=${appSessionId}&requestId=${relayReqId}`);
  assert.equal(statusDone.status, 200);
  assert.equal(statusDone.json.status, 'completed');
  assert.equal(statusDone.json.assistantMsgId, firstMsgId);
  const statusUnknown = await httpRequest(appServer.port, 'GET', `/__app_api/chat/request-status?sessionId=${appSessionId}&requestId=req_missing_99999`);
  assert.equal(statusUnknown.status, 200);
  assert.equal(statusUnknown.json.status, 'unknown');

  // Route 22: GET /__app_api/chat/resume (400 / 404 / SSE replay)
  const resumeBad = await httpRequest(appServer.port, 'GET', '/__app_api/chat/resume');
  assert.equal(resumeBad.status, 400);
  const resumeMissing = await httpRequest(appServer.port, 'GET', '/__app_api/chat/resume?taskId=tsk_99999999_deadbeef');
  assert.equal(resumeMissing.status, 404);
  assert.equal(resumeMissing.json.code, 'JOB_NOT_FOUND');
  const resumeHit = await httpRequest(appServer.port, 'GET', `/__app_api/chat/resume?requestId=${relayReqId}&afterSeq=0`);
  assert.equal(resumeHit.status, 200);
  const resumeFrames = parseSseFrames(resumeHit.text);
  assert.equal(resumeFrames[resumeFrames.length - 1].event, 'done');

  // Route 23: GET /__app_api/usage/ledger
  const ledger = await httpRequest(appServer.port, 'GET', `/__app_api/usage/ledger?project=proj_1&sessionId=${appSessionId}`);
  assert.equal(ledger.status, 200);
  assert.equal(ledger.json.ok, true);

  // Route 24: POST /__app_api/chat/cancel
  const cancelIdle = await httpRequest(appServer.port, 'POST', '/__app_api/chat/cancel', { sessionId: appSessionId });
  assert.equal(cancelIdle.status, 200);
  assert.equal(cancelIdle.json.ok, true);
  assert.equal(cancelIdle.json.cancelled, false);
}

async function checkTools(appServer, relayId, appSessionId, sidecarPostLog) {
  // Route 25: POST /__app_api/caffeinate
  const caff = await httpRequest(appServer.port, 'POST', '/__app_api/caffeinate', { minutes: 30 });
  assert.equal(caff.status, 200);
  assert.equal(caff.json.ok, true);
  assert.equal(caff.json.caffeinate.active, true);

  // Route 26-27: POST /__app_api/suggest & rehearse (both Relay-intercepted & Sidecar-forwarded)
  const sugRelay = await httpRequest(appServer.port, 'POST', '/__app_api/suggest', {
    project: 'proj_1',
    sessionId: appSessionId,
    model: `relay:${relayId}:mock-story-model`,
  });
  assert.equal(sugRelay.status, 200);
  const sugSidecar = await httpRequest(appServer.port, 'POST', '/__app_api/suggest', {
    project: 'proj_1',
    model: 'gemini-4-neon-medium',
  });
  assert.equal(sugSidecar.status, 200);
  assert.equal(sugSidecar.json.forwarded, '/api/suggest');

  const rehRelay = await httpRequest(appServer.port, 'POST', '/__app_api/rehearse', {
    project: 'proj_1',
    sessionId: appSessionId,
    model: `relay:${relayId}:mock-story-model`,
    draftAction: '我递给她一杯热美式',
  });
  assert.equal(rehRelay.status, 200);
  const rehSidecar = await httpRequest(appServer.port, 'POST', '/__app_api/rehearse', {
    project: 'proj_1',
    model: 'gemini-4-neon-medium',
    draftAction: '我递给她一杯热美式',
  });
  assert.equal(rehSidecar.status, 200);
  assert.equal(rehSidecar.json.forwarded, '/api/rehearse');

  // Route 28: POST /__app_api/scene/relay (validation only)
  const sceneRelay = await httpRequest(appServer.port, 'POST', '/__app_api/scene/relay', {
    baseUrl: 'ftp://invalid-scheme.example',
    apiKey: 'x',
    model: 'gpt-image-2.6-exact',
  });
  assert.equal(sceneRelay.status, 400);
  assert.equal(sceneRelay.json.ok, false);

  // Route 29-33: Sidecar POST pass-through routes (prefs, scene/generate, scene/delete, scene/export, gallery/delete)
  const prefsRes = await httpRequest(appServer.port, 'POST', '/__app_api/prefs', { project: 'proj_1', nightDim: true });
  assert.equal(prefsRes.status, 200);
  assert.equal(prefsRes.json.forwarded, '/api/prefs');

  const sceneGen = await httpRequest(appServer.port, 'POST', '/__app_api/scene/generate', { project: 'proj_1' });
  assert.equal(sceneGen.status, 200);
  for (const bad of [
    {castMode:'manual',subjects:[]},
    {castMode:'auto',subjects:[{role:'player',name:'周青'},{role:'supporting',name:'周青'}]},
    {castMode:'manual',subjects:[{role:'player',name:'周青',refFile:'@persona:local'}]},
    {framing:'heroine',subjects:[{role:'player',name:'甲'},{role:'supporting',name:'乙'}]},
    {subjects:[{role:'supporting',name:'甲',refFile:'../example.png'}]},
  ]) {
    const reply = await httpRequest(appServer.port,'POST','/__app_api/scene/generate',{project:'proj_1',...bad});
    assert.equal(reply.status,400);
    assert.equal(reply.json.ok,false);
  }
  assert.match(sceneGen.json.scene.thumbUrl, /^\/__app_api\/image\?project=proj_1&file=scene%3Asc_abcd_1234&thumb=1$/);
  assert.match(sceneGen.json.scene.fullUrl, /^\/__app_api\/image\?project=proj_1&file=scene%3Asc_abcd_1234$/);

  const sceneDel = await httpRequest(appServer.port, 'POST', '/__app_api/scene/delete', { project: 'proj_1', sceneId: 'sc_abcd_1234' });
  assert.equal(sceneDel.status, 200);
  assert.equal(sceneDel.json.forwarded, '/api/scene/delete');

  const sceneImport = await httpRequest(appServer.port, 'POST', '/__app_api/scene/import', {
    project: 'proj_1',
    imageBase64: 'iVBORw0KGgo=',
    caption: '自定义底图',
  });
  assert.equal(sceneImport.status, 200);
  assert.equal(sceneImport.json.forwarded, '/api/scene/import');

  const sceneRename = await httpRequest(appServer.port, 'POST', '/__app_api/scene/rename', {
    project: 'proj_1',
    sceneId: 'sc_abcd_1234',
    caption: '新标题',
  });
  assert.equal(sceneRename.status, 200);
  assert.equal(sceneRename.json.forwarded, '/api/scene/rename');

  const sceneExp = await httpRequest(appServer.port, 'POST', '/__app_api/scene/export', { project: 'proj_1', sceneId: 'sc_abcd_1234' });
  assert.equal(sceneExp.status, 200);
  assert.equal(sceneExp.json.forwarded, '/api/scene/export');

  const galDel = await httpRequest(appServer.port, 'POST', '/__app_api/gallery/delete', { project: 'proj_1', filename: 'old.png' });
  assert.equal(galDel.status, 200);
  assert.equal(galDel.json.forwarded, '/api/gallery/delete');

  // Finally delete the created relay profile (verifies Route /__app_api/relays/delete)
  const relayDel = await httpRequest(appServer.port, 'POST', '/__app_api/relays/delete', { id: relayId });
  assert.equal(relayDel.status, 200);
  assert.equal(relayDel.json.deleted, true);
  assert.equal(relayDel.json.relays.length, 0);

  // Ensure every pass-through route hit Sidecar as expected
  assert.ok(sidecarPostLog.some((x) => x.path === '/api/prefs'));
  assert.ok(sidecarPostLog.some((x) => x.path === '/api/scene/generate'));
  assert.ok(sidecarPostLog.some((x) => x.path === '/api/scene/import'));
  assert.ok(sidecarPostLog.some((x) => x.path === '/api/scene/rename'));
  assert.ok(sidecarPostLog.some((x) => x.path === '/api/scene/delete'));
  assert.ok(sidecarPostLog.some((x) => x.path === '/api/scene/export'));
  assert.ok(sidecarPostLog.some((x) => x.path === '/api/gallery/delete'));
}

async function checkSync(port, relayId) {
  const root = '/__app_api/sync/';
  for (const [method, suffix] of [['GET', 'manifest'], ['GET', 'bundle'], ['POST', 'push'], ['POST', 'relay-export/prepare'], ['POST', 'relay-export/claim']]) {
    const path = root + suffix;
    assert.equal((await httpRequest(port, method, path, null, { 'x-test-auth': '0' })).status, 401);
    assert.equal((await httpRequest(port, method === 'GET' ? 'POST' : 'GET', path)).status, method === 'GET' ? 404 : 405);
  }
  const manifest = await httpRequest(port, 'GET', root + 'manifest');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers['cache-control'], 'no-store');
  assert.equal(manifest.json.schemaVersion, 1);
  const book = manifest.json.books[0];
  assert.equal(book.sessionsComplete, true);
  assert.match(book.bookId, /^bk_[a-f0-9]{16}$/);
  assert.equal(book.archetype, 'rich_tri_v2');
  const bundle = await httpRequest(port, 'GET', root + 'bundle?bookId=' + book.bookId);
  assert.equal(bundle.status, 200);
  assert.equal(bundle.headers['cache-control'], 'no-store');
  assert.equal(bundle.json.sessionsComplete, true);
  const cafe = bundle.json.lore.entries.find(e => e.entryId === 'lore_cafe');
  assert.deepEqual(cafe.keywords, ['咖啡']);
  assert.deepEqual(cafe.keywordRules, [{ text: '咖啡' }]);
  assert.deepEqual(cafe.regexRules, []);
  assert.equal(cafe.alwaysActive, false);
  assert.equal(bundle.json.archive.rev, book.archiveRev);
  assert.equal(bundle.json.sessions.items.some(s => s.source === 'app' && s.messages.some(m => m.variants.length >= 2)), true);
  assert.equal(bundle.json.sessions.items.some(s => s.source === 'desktop'), true);
  const localSessionId = 'local_123456789abc';
  const remoteSessionId = 'app_' + require('node:crypto').createHash('sha256')
    .update(book.bookId + '\n' + localSessionId).digest('hex').slice(0, 12);
  const pushed = await httpRequest(port, 'POST', root + 'push', { schemaVersion: 1, bookId: book.bookId,
    sessions: [{ localSessionId, headMsgId: 'm1', nodes: [{ id: 'm1', parentId: '', role: 'user', text: '推门', orderIndex: 0 }] }] });
  assert.equal(pushed.status, 200);
  assert.equal(pushed.headers['cache-control'], 'no-store');
  assert.deepEqual(pushed.json, { ok: true, schemaVersion: 1, gatewayId: manifest.json.gatewayId, bookId: book.bookId,
    legacyProjectId: book.legacyProjectId, sessions: [{ localSessionId, remoteSessionId, headMsgId: 'm1', nodeCount: 1 }], archive: null });
  const prepare = await httpRequest(port, 'POST', root + 'relay-export/prepare', { confirmExplicitExport: true, profileIds: [relayId] });
  assert.equal(prepare.status, 200);
  assert.equal(prepare.headers['cache-control'], 'no-store');
  assert.ok(!prepare.text.includes('sk-contract-secret-123456'));
  assert.ok(/^[a-f0-9]{48}$/.test(prepare.json.exportToken));
  const { confirmPhrase, exportToken } = prepare.json;
  assert.equal(confirmPhrase, 'EXPORT_RELAY_KEYS_ONCE');
  const claim = () => httpRequest(port, 'POST', root + 'relay-export/claim', { confirmPhrase, exportToken });
  const pair = await Promise.all([claim(), claim()]);
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 410]);
  const result = pair.find(r => r.status === 200);
  assert.equal(result.headers.pragma, 'no-cache');
  assert.equal(result.headers['cache-control'], 'no-store, no-cache, must-revalidate');
  assert.equal(result.json.oneTime, true);
  for (const row of [manifest.json.relayProfiles.find(p => p.id === relayId), prepare.json.profiles[0], result.json.credentials[0]]) {
    assert.ok(['system', 'user_turn'].includes(row.systemPromptMode));
    assert.ok(Object.hasOwn(row, 'temperature') && Object.hasOwn(row, 'maxTokens'));
  }
  assert.ok(result.json.credentials[0].apiKey === 'sk-contract-secret-123456');
}

async function checkCapacityErrors(port, stateDir) {
  const root = '/__app_api/';
  const file = require('node:path').join(stateDir, 'app-sessions.json');
  const { bookId } = (await httpRequest(port, 'GET', root + 'sync/manifest')).json.books[0];
  const sessions = Object.fromEntries(Array.from({ length: 200 }, (_, i) => {
    const id = 'app_cap_' + i;
    return [id, { id, projectId: 'proj_1', messages: [] }];
  }));
  sessions.app_cap_0.messages = Array.from({ length: 399 }, (_, i) => ({ id: 'msg_' + i, role: 'user', text: '正文' }));
  const before = JSON.stringify({ version: 1, sessions });
  fs.writeFileSync(file, before);
  const push = await httpRequest(port, 'POST', root + 'sync/push', {
    schemaVersion: 1, bookId, sessions: [{ localSessionId: 'local_abcdef123456', nodes: [], headMsgId: '' }],
  });
  assert.equal(push.status, 409);
  assert.equal(push.json.error, 'SESSION_LIMIT_REACHED');
  assert.equal(push.json.errorCode, push.json.error);
  assert.equal(push.json.capacityCode, push.json.error);
  assert.match(push.json.hint, /归档/);
  const chat = await httpRequest(port, 'POST', root + 'chat/stream',
    { project: 'proj_1', sessionId: 'app_cap_0', message: '继续' });
  assert.equal(chat.status, 413);
  assert.equal(chat.json.errorCode, 'SESSION_MESSAGE_LIMIT');
  assert.match(chat.json.error, /新章/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
}

test('all app API routes preserve method, auth, status, payload and SSE contracts', async t => {
  const { tmpRoot, stateDir, projDir } = makeProject();
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const mockAgy = writeMockAgyScript(tmpRoot);
  const options = {}, lsUpdateLog = [], mirrorLog = [];
  const { sidecar, sidecarPostLog } = await startSidecar(projDir, options);
  const relayMock = await startRelayMock();
  const api = createAppApi({
    STATE: stateDir,
    UPSTREAM: '127.0.0.1',
    HTTP_PORT: 8788,
    HTTPS_PORT: 8789,
    PROXY_REV: 'v4.1.2-contract',
    MAX_JSON_BODY: 2 * 1024 * 1024,
    httpAgent: new http.Agent({ keepAlive: false }),
    sendJson,
    readRawBody,
    getLanIPv4: () => '192.168.10.46',
    rpRequest: httpRequest.bind(null, sidecar.port),
    getSameGenSidecars: async () => ({
      list: [],
      sidecarProjectIds: new Set(['protected_sidecar_proj']),
    }),
    getMacPowerInfo: async () => ({ known: true, onAc: true, percent: 100 }),
    caffeinateStatus: () => ({ active: false, remainingSec: 0 }),
    setCaffeinate: (minutes) => ({ active: minutes > 0, remainingSec: Math.max(0, minutes * 60) }),
    readMacClipboard: async () => ({ text: '来自 Mac 剪贴板的测试台词', truncated: false }),
    lsPostJson: async (_cur, rpcPath, bodyObj) => {
      if (rpcPath.endsWith('/GetConversation')) {
        const proj = bodyObj.conversationId === 'protected_conv_01' ? 'protected_sidecar_proj' : 'proj_1';
        return { metadata: { projectId: proj } };
      }
      if (rpcPath.endsWith('/UpdateConversation')) {
        lsUpdateLog.push(bodyObj);
        return { ok: true };
      }
      return { ok: true };
    },
    mirrorTrustedSessionToRpPlugin: (convId, patch) => mirrorLog.push({ convId, patch }),
    agyBin: mockAgy,
  });

  const appServer = await startServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const authed = req.headers['x-test-auth'] !== '0';
    api.handleAppApi(req, res, u, { port: 12345 }, { isAuthenticated: authed });
  });

  try {
    const relayId = await checkDiscovery(appServer, relayMock);
    const appSessionId = await checkSessions(appServer, relayId, options, lsUpdateLog, mirrorLog);
    const archive = '/__app_api/desktop/archive/commit';
    const body = { project: 'proj_1', rawEnvelope: '{}', coveredTurns: [{ id: 'u', role: 'user', text: '推门' }] };
    assert.equal((await httpRequest(appServer.port, 'POST', archive, body, { 'x-test-auth': '0' })).status, 401);
    const missingChapter = await httpRequest(appServer.port, 'POST', archive, body);
    assert.equal(missingChapter.status, 400);
    assert.deepEqual(missingChapter.json, { ok: false, error: '提交参数无效' });
    assert.equal((await httpRequest(appServer.port, 'POST', archive, { ...body, sessionId: 'missing' })).status, 404);
    const delNovel = '/__app_api/desktop/novels/delete';
    assert.equal((await httpRequest(appServer.port, 'POST', delNovel, { project: 'proj_1' }, { 'x-test-auth': '0' })).status, 401);
    assert.equal((await httpRequest(appServer.port, 'GET', delNovel)).status, 405);
    assert.equal((await httpRequest(appServer.port, 'POST', delNovel, { project: '../bad' })).status, 400);
    assert.equal((await httpRequest(appServer.port, 'POST', delNovel, { project: 'missing_proj' })).status, 404);
    const importCard = '/__app_api/novels/import-card';
    assert.equal((await httpRequest(appServer.port, 'POST', importCard, { title: 'x', geminiMd: 'y' }, { 'x-test-auth': '0' })).status, 401);
    assert.equal((await httpRequest(appServer.port, 'GET', importCard)).status, 405);
    assert.equal((await httpRequest(appServer.port, 'POST', importCard, { title: '' })).status, 400);
    await checkChat(appServer, relayId, appSessionId);
    await checkSync(appServer.port, relayId);
    await checkTools(appServer, relayId, appSessionId, sidecarPostLog);
    await checkCapacityErrors(appServer.port, stateDir);
  } finally {
    api.shutdown();
    await Promise.all([closeServer(appServer.srv), closeServer(sidecar.srv), closeServer(relayMock.srv)]);
  }
});
