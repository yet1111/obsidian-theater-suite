'use strict';

/**
 * Automated test suite for ZhijianTheater v2.0.0 M1 Gateway Upgrade:
 *  - Stable persistent gatewayId + resumable stream job cursor log (`stream-jobs.cjs`)
 *  - Read-only CC-Switch bridge + zero raw-key leak + idempotent import + usage ledger (`ccs-bridge.cjs`)
 *  - Isolated ≈1-token deep-test 7-class outcome classification (`relay-engine.cjs`)
 *  - End-to-end `app-api.cjs` Swipe variants, Edit-Last-User-Message with lossless rollback, and `/chat/resume`
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const { ensureGatewayId, createStreamJobStore } = require('./stream-jobs.cjs');
const { listPublicCcsChannels, importCcsChannels, computeUsageLedger } = require('./ccs-bridge.cjs');
const { createRelayManager } = require('./relay-engine.cjs');
const { createAppApi } = require('./app-api.cjs');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}: ${err?.stack || err}`);
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpReq(port, method, reqPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* SSE or plain */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseSseFrames(raw) {
  const frames = [];
  for (const block of raw.split('\n\n')) {
    const lines = block.trim().split('\n').filter(Boolean);
    if (!lines.length) continue;
    let id = '';
    let event = '';
    const data = [];
    for (const l of lines) {
      if (l.startsWith('id:')) id = l.slice(3).trim();
      else if (l.startsWith('event:')) event = l.slice(6).trim();
      else if (l.startsWith('data:')) data.push(l.slice(5).trim());
    }
    if (data.length) {
      frames.push({ id, event, data: JSON.parse(data.join('\n')) });
    }
  }
  return frames;
}

(async () => {
  console.log('Running ZhijianTheater v2.0.0 M1 Gateway Tests...');

  await runTest('1. ensureGatewayId persists stable id with 0600 permissions', () => {
    const dir = makeTempDir('zj-gwid-');
    try {
      const id1 = ensureGatewayId(dir);
      const id2 = ensureGatewayId(dir);
      assert.strictEqual(id1, id2);
      assert.match(id1, /^gw_[a-f0-9]{24}$/);
      const mode = fs.statSync(path.join(dir, 'gateway-id')).mode & 0o777;
      assert.strictEqual(mode, 0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await runTest('2. stream-jobs replays afterSeq & live-attaches concurrent resume subscriber', async () => {
    const dir = makeTempDir('zj-jobs-');
    const store = createStreamJobStore(dir);
    const job = store.createJob({ projectId: 'p1', sessionId: 'app_1234', requestId: 'req_12345678', model: 'm1' });
    store.appendEvent(job.taskId, 'session', { sessionId: 'app_1234' }); // seq 1
    store.appendEvent(job.taskId, 'delta', { text: '你好' }); // seq 2
    store.appendEvent(job.taskId, 'delta', { text: '，世界' }); // seq 3

    // Spin up a tiny HTTP server to test real attachResumeStream with afterSeq=2
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      store.attachResumeStream(req, res, {
        taskId: u.searchParams.get('taskId'),
        afterSeq: Number(u.searchParams.get('afterSeq') || 0),
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const reqPromise = httpReq(port, 'GET', `/resume?taskId=${job.taskId}&afterSeq=2`);
      await new Promise((r) => setTimeout(r, 40));
      store.appendEvent(job.taskId, 'delta', { text: '！' }); // seq 4 (live pushed!)
      store.appendEvent(job.taskId, 'done', { text: '你好，世界！' }); // seq 5 (closes stream!)
      const resp = await reqPromise;
      assert.strictEqual(resp.status, 200);
      const frames = parseSseFrames(resp.text);
      assert.deepStrictEqual(frames.map((f) => [f.event, Number(f.id)]), [
        ['delta', 3],
        ['delta', 4],
        ['done', 5],
      ]);
      assert.strictEqual(frames[0].data.text, '，世界');
      assert.strictEqual(frames[1].data.text, '！');
      assert.strictEqual(frames[2].data.text, '你好，世界！');

      // Replaying after finish with afterSeq=0 emits full snapshot + terminal done cleanly
      const postResp = await httpReq(port, 'GET', `/resume?taskId=${job.taskId}&afterSeq=0`);
      const postFrames = parseSseFrames(postResp.text);
      assert.ok(postFrames.some((f) => f.event === 'done' && f.data.text === '你好，世界！'));
    } finally {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await runTest('3. ccs-bridge reads CC-Switch read-only, leaks ZERO raw keys, imports idempotently', () => {
    const dir = makeTempDir('zj-ccs-');
    const dbPath = path.join(dir, 'cc-switch.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE providers (
        id TEXT, app_type TEXT, name TEXT, settings_config TEXT, is_current INTEGER, sort_index INTEGER
      );
    `);
    const ins = db.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('c1', 'claude', 'cc cursor', JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://relay.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-ant-SECRET-99998888', ANTHROPIC_MODEL: 'claude-opus-5-5' },
      effortLevel: 'high',
    }), 1, 1);
    ins.run('x1', 'codex', 'gpt 主力', JSON.stringify({
      auth: { OPENAI_API_KEY: 'sk-codex-SECRET-77776666' },
      config: 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "high"\n[model_providers.custom]\nbase_url = "https://relay.example.com/v1"\n',
    }), 1, 2);
    ins.run('d1', 'dsh', '星云 gemini', JSON.stringify({
      api: 'openai-completions',
      baseURL: 'https://nebula.example.com/v1',
      options: { apiKey: 'sk-dsh-SECRET-55554444' },
      models: [{ id: 'gemini-4-neon' }, { id: 'gemini-4-argon' }],
    }), 0, 3);
    ins.run('off1', 'claude', 'Official No Key', JSON.stringify({ env: {} }), 0, 4);
    db.close();

    try {
      const rm = createRelayManager(dir);
      const pub = listPublicCcsChannels(rm, dbPath);
      assert.strictEqual(pub.available, true);
      assert.strictEqual(pub.channels.length, 3);
      const serialized = JSON.stringify(pub);
      assert.ok(!serialized.includes('SECRET-99998888'), 'Claude raw key leaked!');
      assert.ok(!serialized.includes('SECRET-77776666'), 'Codex raw key leaked!');
      assert.ok(!serialized.includes('SECRET-55554444'), 'DSH raw key leaked!');
      assert.strictEqual(pub.channels[0].protocol, 'anthropic');
      assert.strictEqual(pub.channels[1].protocol, 'openai');
      assert.strictEqual(pub.channels[2].models.length, 2);

      // Import twice -> second time updates instead of duplicating!
      const imp1 = importCcsChannels(rm, ['ccs:claude:c1', 'ccs:dsh:d1'], dbPath);
      assert.strictEqual(imp1.importedCount, 2);
      assert.strictEqual(imp1.updatedCount, 0);
      assert.strictEqual(imp1.relays.length, 2);
      assert.ok(!JSON.stringify(imp1).includes('SECRET-'), 'Import response leaked raw key!');

      const imp2 = importCcsChannels(rm, ['ccs:claude:c1'], dbPath);
      assert.strictEqual(imp2.importedCount, 0);
      assert.strictEqual(imp2.updatedCount, 1);
      assert.strictEqual(imp2.relays.length, 2);

      const pubAfter = listPublicCcsChannels(rm, dbPath);
      assert.strictEqual(pubAfter.channels.find((c) => c.ccsRef === 'ccs:claude:c1').alreadyImported, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await runTest('4. computeUsageLedger aggregates session & today cache hit rate + multi-variant cost', () => {
    const now = Date.now();
    const sessions = {
      app_s1: {
        id: 'app_s1',
        projectId: 'p1',
        model: 'relay:rp_11111111:claude-opus-5-5',
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            text: 'v2',
            tsMs: now,
            model: 'relay:rp_11111111:claude-opus-5-5',
            variants: [
              { id: 'v1', text: 'v1', model: 'relay:rp_11111111:claude-opus-5-5', tsMs: now, usage: { input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 500, total_tokens: 10500 } },
              { id: 'v2', text: 'v2', model: 'relay:rp_11111111:claude-opus-5-5', tsMs: now, usage: { input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 500, total_tokens: 10500 } },
            ],
          },
        ],
      },
    };
    const ledger = computeUsageLedger(sessions, { projectId: 'p1', sessionId: 'app_s1', nowMs: now });
    assert.strictEqual(ledger.session.turns, 2);
    assert.strictEqual(ledger.session.cacheReadTokens, 17000);
    assert.strictEqual(ledger.session.inputTokens, 3000);
    assert.strictEqual(ledger.session.cacheHitRatePct, 85);
    assert.ok(ledger.session.estimatedCostUsd > 0);
    assert.strictEqual(ledger.byModelToday[0].model, 'claude-opus-5-5');
  });

  await runTest('5. deepTestProfile classifies ok / auth_error / model_not_found / rate_limited / protocol_mismatch', async () => {
    const dir = makeTempDir('zj-dt-');
    let nextMode = 'ok';
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (nextMode === 'ok') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        } else if (nextMode === '401') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
        } else if (nextMode === '404') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Model does not exist' } }));
        } else if (nextMode === '429') {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Bad request payload' } }));
        }
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const uPort = upstream.address().port;
    try {
      const rm = createRelayManager(dir);
      const prof = rm.upsertProfile({
        name: 'Test Relay',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${uPort}/v1`,
        apiKey: 'sk-test-1234567890',
        defaultModel: 'gpt-6.1-sol',
        models: ['gpt-6.1-sol'],
      });
      nextMode = 'ok';
      const rOk = await rm.deepTestProfile({ id: prof.id });
      assert.strictEqual(rOk.ok, true);
      assert.strictEqual(rOk.status, 'ok');
      assert.strictEqual(rm.listPublicProfiles()[0].lastDeepTest.status, 'ok');

      nextMode = '401';
      assert.strictEqual((await rm.deepTestProfile({ id: prof.id })).status, 'auth_error');
      nextMode = '404';
      assert.strictEqual((await rm.deepTestProfile({ id: prof.id })).status, 'model_not_found');
      nextMode = '429';
      assert.strictEqual((await rm.deepTestProfile({ id: prof.id })).status, 'rate_limited');
      nextMode = '400';
      assert.strictEqual((await rm.deepTestProfile({ id: prof.id })).status, 'protocol_mismatch');
    } finally {
      upstream.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await runTest('6. End-to-end app-api: Swipe, Select, Edit-Last-User-Message, Rollback & Resume', async () => {
    const stateDir = makeTempDir('zj-e2e-state-');
    const novelDir = makeTempDir('zj-e2e-novel-');
    fs.writeFileSync(path.join(novelDir, 'GEMINI.md'), '你正在演绎现代现实主义小说。', 'utf8');

    // Mock upstream relay that echoes variant tag + records seen turns
    let upstreamFail = false;
    let replySeq = 0;
    const seenRequests = [];
    const mockRelay = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        seenRequests.push(body);
        if (upstreamFail) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Simulated upstream error' } }));
          return;
        }
        replySeq += 1;
        const text = `第${replySeq}稿回应`;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 600 } } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    // Mock RP sidecar returning our synthetic novel project
    const mockSidecar = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          found: true,
          project: { id: 'novel_test', name: '测试小说', title: '测试小说', path: novelDir, suggestedChapterTitle: '第一章' },
          heroineName: '林测试',
          playerName: '我',
          projects: [{ id: 'novel_test', name: '测试小说', path: novelDir }],
          sessions: [],
          messages: [],
        }));
      });
    });

    await new Promise((r) => mockRelay.listen(0, '127.0.0.1', r));
    await new Promise((r) => mockSidecar.listen(0, '127.0.0.1', r));
    const relayPort = mockRelay.address().port;
    const sidecarPort = mockSidecar.address().port;

    const appApi = createAppApi({
      STATE: stateDir,
      UPSTREAM: '127.0.0.1',
      HTTP_PORT: 8788,
      HTTPS_PORT: 8789,
      PROXY_REV: 'v2.0.0-test',
      MAX_JSON_BODY: 256 * 1024,
      httpAgent: new http.Agent(),
      sendJson: (res, code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      },
      readRawBody: (req) => new Promise((resolve) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
      }),
      getLanIPv4: () => '192.168.1.10',
      rpRequest: require('./test-sync-api.cjs').httpRequest.bind(null, sidecarPort),
      getMacPowerInfo: async () => ({ known: false }),
      caffeinateStatus: () => ({ active: false, remainingSec: 0 }),
      setCaffeinate: () => ({ active: false, remainingSec: 0 }),
      readMacClipboard: async () => ({ text: '' }),
      lsPostJson: async () => ({}),
      mirrorTrustedSessionToRpPlugin: () => {},
    });

    const apiServer = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      appApi.handleAppApi(req, res, u, { pid: 1 }, { isAuthenticated: true });
    });
    await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
    const apiPort = apiServer.address().port;

    try {
      // 6a. Ping exposes stable gatewayId
      const ping = await httpReq(apiPort, 'GET', '/__app_api/ping');
      assert.strictEqual(ping.status, 200);
      assert.match(ping.json.gatewayId, /^gw_[a-f0-9]+$/);

      // 6b. Upsert mock relay profile
      const up = await httpReq(apiPort, 'POST', '/__app_api/relays/upsert', {
        name: 'MockRelay',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${relayPort}/v1`,
        apiKey: 'sk-mock-1234567890',
        defaultModel: 'test-model',
        models: ['test-model'],
      });
      assert.strictEqual(up.status, 200);
      const relayModel = `relay:${up.json.relay.id}:test-model`;

      // 6c. Turn 1 normal stream
      const s1 = await httpReq(apiPort, 'POST', '/__app_api/chat/stream', {
        project: 'novel_test',
        message: '第一句开场白',
        model: relayModel,
        requestId: 'req_turn1_123456',
      });
      const f1 = parseSseFrames(s1.text);
      const sessEv = f1.find((f) => f.event === 'session').data;
      const done1 = f1.find((f) => f.event === 'done').data;
      assert.ok(sessEv.taskId.startsWith('tsk_'));
      assert.strictEqual(done1.text, '第1稿回应');
      const sid = sessEv.sessionId;
      const u1Id = sessEv.userMsgId;
      const a1Id = done1.msgId;

      // 6d. Resume replay of completed Turn 1 works!
      const res1 = await httpReq(apiPort, 'GET', `/__app_api/chat/resume?taskId=${sessEv.taskId}&afterSeq=0`);
      assert.strictEqual(res1.status, 200);
      assert.ok(parseSseFrames(res1.text).some((f) => f.event === 'done' && f.data.text === '第1稿回应'));

      // 6e. Swipe regenerate Turn 1 -> creates Variant 2 while preserving Variant 1!
      const sw = await httpReq(apiPort, 'POST', '/__app_api/chat/stream', {
        project: 'novel_test',
        sessionId: sid,
        mode: 'swipe',
        targetMsgId: a1Id,
        model: relayModel,
        requestId: 'req_swipe1_12345',
      });
      const doneSw = parseSseFrames(sw.text).find((f) => f.event === 'done').data;
      assert.strictEqual(doneSw.msgId, a1Id);
      assert.strictEqual(doneSw.variantCount, 2);
      assert.strictEqual(doneSw.text, '第2稿回应');
      const v1Id = doneSw.variants[0].id;
      const v2Id = doneSw.variants[1].id;
      assert.strictEqual(doneSw.variants[0].text, '第1稿回应');
      assert.strictEqual(doneSw.variants[1].text, '第2稿回应');
      // Verify old rejected reply did NOT leak into Swipe prompt context!
      const swipeReqMsgs = seenRequests[1].messages;
      assert.ok(!JSON.stringify(swipeReqMsgs).includes('第1稿回应'), 'Rejected draft leaked into Swipe context!');

      // 6f. Edit-Last-User-Message -> edits prompt, folds Variant 3 into variants
      const ed = await httpReq(apiPort, 'POST', '/__app_api/chat/stream', {
        project: 'novel_test',
        sessionId: sid,
        mode: 'edit_last',
        targetUserMsgId: u1Id,
        message: '改写后的开场白',
        model: relayModel,
        requestId: 'req_edit1_123456',
      });
      const doneEd = parseSseFrames(ed.text).find((f) => f.event === 'done').data;
      assert.strictEqual(doneEd.variantCount, 3);
      assert.strictEqual(doneEd.text, '第3稿回应');
      assert.strictEqual(doneEd.variants[2].userText, '改写后的开场白');

      // 6g. Select Variant 1 -> restores BOTH original reply AND original user prompt cleanly!
      const sel = await httpReq(apiPort, 'POST', '/__app_api/chat/swipe/select', {
        sessionId: sid,
        msgId: a1Id,
        variantId: v1Id,
      });
      assert.strictEqual(sel.status, 200);
      assert.strictEqual(sel.json.text, '第1稿回应');
      assert.strictEqual(sel.json.pairedUserText, '第一句开场白');

      // 6h. Subsequent normal turn sees ONLY Variant 1 ("第1稿回应"), NOT Variant 2 or 3!
      const t2 = await httpReq(apiPort, 'POST', '/__app_api/chat/stream', {
        project: 'novel_test',
        sessionId: sid,
        message: '第二轮对话',
        model: relayModel,
        requestId: 'req_turn2_123456',
      });
      assert.ok(parseSseFrames(t2.text).some((f) => f.event === 'done'));
      const t2Ctx = JSON.stringify(seenRequests[3].messages);
      assert.ok(t2Ctx.includes('第1稿回应'), 'Active Variant 1 missing from next turn context!');
      assert.ok(!t2Ctx.includes('第2稿回应') && !t2Ctx.includes('第3稿回应'), 'Inactive variants leaked into context!');

      // 6i. Edit-Last-User-Message failure rolls back user message cleanly!
      const thBeforeFail = await httpReq(apiPort, 'GET', `/__app_api/theater?project=novel_test&sessionId=${sid}&source=app`);
      const lastU = thBeforeFail.json.messages.filter((m) => m.role === 'user').pop();
      upstreamFail = true;
      const failEd = await httpReq(apiPort, 'POST', '/__app_api/chat/stream', {
        project: 'novel_test',
        sessionId: sid,
        mode: 'edit_last',
        targetUserMsgId: lastU.id,
        message: '会失败的改写',
        model: relayModel,
        requestId: 'req_fail_1234567',
      });
      assert.ok(parseSseFrames(failEd.text).some((f) => f.event === 'error' && f.data.rolledBack === true));
      const thAfterFail = await httpReq(apiPort, 'GET', `/__app_api/theater?project=novel_test&sessionId=${sid}&source=app`);
      const lastUAfter = thAfterFail.json.messages.filter((m) => m.role === 'user').pop();
      assert.strictEqual(lastUAfter.text, '第二轮对话', 'Failed edit_last did not roll back user text!');

      // 6j. Usage ledger reflects all 4 generations with 60% cache hit rate!
      const ledger = await httpReq(apiPort, 'GET', `/__app_api/usage/ledger?project=novel_test&sessionId=${sid}`);
      assert.strictEqual(ledger.status, 200);
      assert.strictEqual(ledger.json.session.turns, 4);
      assert.strictEqual(ledger.json.session.cacheHitRatePct, 60);

      // 6k. Regression P1-7: request-status recognizes completed Swipe requestId!
      const stSwipe = await httpReq(apiPort, 'GET', `/__app_api/chat/request-status?sessionId=${sid}&requestId=req_swipe1_12345`);
      assert.strictEqual(stSwipe.status, 200);
      assert.strictEqual(stSwipe.json.status, 'completed');

      // 6l. Regression P1-4: selecting a historical non-tail variant is rejected (409)!
      const staleSel = await httpReq(apiPort, 'POST', '/__app_api/chat/swipe/select', {
        sessionId: sid,
        msgId: a1Id,
        variantId: v2Id,
      });
      assert.strictEqual(staleSel.status, 409);
    } finally {
      apiServer.close();
      mockRelay.close();
      mockSidecar.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(novelDir, { recursive: true, force: true });
    }
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
})();
