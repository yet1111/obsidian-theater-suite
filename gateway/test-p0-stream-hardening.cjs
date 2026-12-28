'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const { createStreamJobStore } = require('./stream-jobs.cjs');
const { createRelayManager } = require('./relay-engine.cjs');

function startSseServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function runRelayStream(mgr, profile, modelId) {
  return new Promise((resolve) => {
    let text = '';
    mgr.streamRelayChat({
      profile,
      modelId,
      systemPrompt: 'system',
      turns: [{ role: 'user', content: 'hi' }],
      onDelta: (d) => { text += d; },
      onDone: (finalText) => resolve({ ok: true, text: typeof finalText === 'string' ? finalText : text }),
      onError: (err) => resolve({ ok: false, error: err, text }),
    });
  });
}

test('stream-jobs deterministically evicts oldest job, response and heartbeat in the same millisecond', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-stream-evict-'));
  const store = createStreamJobStore(dir);
  const realNow = Date.now;
  const heartbeat = { unref() {} };
  const cleared = [];
  t.mock.method(global, 'setInterval', () => heartbeat);
  t.mock.method(global, 'clearInterval', timer => cleared.push(timer));
  Date.now = () => 1797000000000;
  try {
    const first = store.createJob({ projectId: 'p1', sessionId: 's1', requestId: 'r0' });
    const req = new EventEmitter();
    const res = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.writableLength = 0;
    let ended = false;
    res.writeHead = () => {};
    res.flushHeaders = () => {};
    res.write = () => true;
    res.end = () => { ended = true; res.writableEnded = true; };

    const attached = store.attachResumeStream(req, res, { taskId: first.taskId, afterSeq: 0 });
    assert.equal(attached.ok, true);
    assert.equal(attached.attached, true);
    assert.equal(ended, false);

    const created = [first];
    // Every insertion beyond MAX_JOBS (24) must evict the oldest remaining job.
    for (let i = 1; i <= 48; i++) {
      created.push(store.createJob({ projectId: 'p1', sessionId: 's1', requestId: `r${i}` }));
      if (i >= 24) {
        assert.equal(store.findJob({ taskId: created[i - 24].taskId }), null);
        assert.ok(store.findJob({ taskId: created[i - 23].taskId }));
        assert.equal(ended, true, 'pruned job must end subscriber response');
        assert.deepEqual(cleared, [heartbeat], 'pruned job must clear its heartbeat exactly once');
      }
    }
    assert.equal(store.findJob({ taskId: first.taskId }), null);
    assert.equal(ended, true, 'pruned job must end subscriber response and clear heartbeat timer');
  } finally {
    store.shutdown();
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isolatedJobs(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-job-id-'));
  const store = createStreamJobStore(dir);
  t.after(() => { store.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, dir };
}

for (const [name, mismatch] of Object.entries({
  session: { sessionId: 'other' }, request: { requestId: 'other' }, missing: { taskId: 'tsk_unknown_00' },
  collision: { taskId: '', sessionId: 'other' },
})) test('strict resume identity: ' + name, t => {
  const { store } = isolatedJobs(t);
  const { taskId, sessionId, requestId } = store.createJob({ sessionId: 'chapter', requestId: 'request1' });
  const query = { taskId, sessionId, requestId };
  assert.equal(store.findJob(query).taskId, taskId);
  assert.equal(store.findJob({ ...query, ...mismatch }), null);
});

test('latest terminal across done, cancelled and error, running still wins', t => {
  const { store } = isolatedJobs(t);
  const query = { sessionId: 'chapter' };
  const first = store.createJob(query), second = store.createJob(query);
  store.appendEvent(first.taskId, 'done', {});
  assert.equal(store.findJob(query).taskId, second.taskId);
  store.appendEvent(second.taskId, 'cancelled', {});
  assert.equal(store.findJob(query).taskId, second.taskId);
  const third = store.createJob(query);
  store.appendEvent(third.taskId, 'error', {});
  assert.equal(store.findJob(query).taskId, third.taskId);
});

test('latest terminal uses last update order for ties even across restart', t => {
  t.mock.method(Date, 'now', () => 1797000000000);
  const { store, dir } = isolatedJobs(t);
  const query = { sessionId: 'chapter' };
  const [a, b, c] = Array.from({ length: 3 }, () => store.createJob(query));
  for (const job of [a, c, b]) store.appendEvent(job.taskId, 'done', {});
  assert.equal(store.findJob(query).taskId, b.taskId);
  const restored = createStreamJobStore(dir);
  try { assert.equal(restored.findJob(query).taskId, b.taskId); } finally { restored.shutdown(); }
});

for (const field of ['taskId', 'requestId']) test('late cancel cannot stop the next turn: ' + field, async () => {
  const activeStreams = new Map(), sessionId = 'app_next';
  let stops = 0;
  const current = { taskId: 'tsk_next_0001', requestId: 'req_next_0001', abortRelay: () => stops++, cancelArchiveWait: () => stops++ };
  activeStreams.set(sessionId, current);
  const routes = require('./routes/chat-routes.cjs').createChatRoutes({ ...require('./storage/safe-fs.cjs'),
    activeStreams, sendJson: (_, status, data) => ({ status, data }) });
  const cancel = body => routes['POST /__app_api/chat/cancel']({ u: {}, body: { sessionId, ...body } });
  const identity = { taskId: current.taskId, requestId: current.requestId };
  const old = { [field]: 'tsk_previous_0001' };
  for (const ids of [old, { ...identity, ...old }]) {
    const result = await cancel(ids);
    assert.equal(result.status, 409);
    assert.equal(result.data.code, 'TASK_MISMATCH');
    assert.equal(result.data.cancelled, false);
    assert.equal(stops, 0);
    assert.ok(!current.aborted && !current.cancelling);
  }
  assert.equal((await cancel({ [field]: identity[field] })).data.cancelled, true);
  assert.equal(stops, 2);
});

test('stream-jobs retain same-millisecond updates and running priority without persisting order metadata', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-stream-order-'));
  const realNow = Date.now;
  Date.now = () => 1797000000000;
  const store = createStreamJobStore(dir);
  try {
    const jobs = Array.from({ length: 24 }, (_, i) => store.createJob({ requestId: `r${i}` }));
    store.appendEvent(jobs[0].taskId, 'delta', { text: 'updated' });
    store.createJob({ requestId: 'overflow' });
    assert.ok(store.findJob({ taskId: jobs[0].taskId }));
    assert.equal(store.findJob({ taskId: jobs[1].taskId }), null);

    store.appendEvent(jobs[0].taskId, 'done', {});
    const terminal = { ...jobs[0] };
    assert.equal(store.appendEvent(jobs[0].taskId, 'delta', { text: 'late' }), null);
    assert.equal(store.appendEvent(jobs[0].taskId, 'error', {}), null);
    assert.deepEqual(jobs[0], terminal);
    store.flushToDiskNow();
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'stream-jobs.json'), 'utf8'));
    assert.equal(saved.jobs.length, 24);
    assert.ok(saved.jobs.every(job => !Object.hasOwn(job, '_orderSeq')));
    store.createJob({ requestId: 'running-priority' });
    assert.equal(store.findJob({ taskId: jobs[0].taskId }), null);
    assert.ok(store.findJob({ taskId: jobs[2].taskId }));
  } finally {
    store.shutdown();
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stream-jobs restore legacy same-millisecond jobs in array order before new updates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-stream-restore-order-'));
  const realNow = Date.now;
  Date.now = () => 1797000000000;
  let store;
  try {
    const jobs = Array.from({ length: 25 }, (_, i) => ({
      taskId: `tsk_legacy_${String(i).padStart(2, '0')}`, status: 'done', updatedAt: Date.now(),
    }));
    fs.writeFileSync(path.join(dir, 'stream-jobs.json'), JSON.stringify({ version: 1, jobs }));
    store = createStreamJobStore(dir);
    assert.equal(store.findJob({ taskId: jobs[0].taskId }), null);
    assert.ok(store.findJob({ taskId: jobs[1].taskId }));
    assert.ok(store.findJob({ taskId: jobs[24].taskId }));
    store.createJob({ requestId: 'after-restore' });
    assert.equal(store.findJob({ taskId: jobs[1].taskId }), null);
    store.appendEvent(jobs[2].taskId, 'done', {});
    store.createJob({ requestId: 'after-update' });
    assert.ok(store.findJob({ taskId: jobs[2].taskId }));
    assert.equal(store.findJob({ taskId: jobs[3].taskId }), null);
  } finally {
    store?.shutdown();
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('relay-engine rejects truncated SSE streams without terminal marker across all three protocols', async () => {
  const scenarios = [
    {
      name: 'openai truncated',
      protocol: 'openai',
      body: 'data: {"choices":[{"delta":{"content":"半句话"}}]}\n\n',
      expectOk: false,
    },
    {
      name: 'openai [DONE]',
      protocol: 'openai',
      body: 'data: {"choices":[{"delta":{"content":"完整句"}}]}\n\ndata: [DONE]\n\n',
      expectOk: true,
      expectText: '完整句',
    },
    {
      name: 'openai finish_reason without [DONE]',
      protocol: 'openai',
      body: 'data: {"choices":[{"delta":{"content":"正常结束"},"finish_reason":"stop"}]}\n\n',
      expectOk: true,
      expectText: '正常结束',
    },
    {
      name: 'anthropic truncated',
      protocol: 'anthropic',
      body: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"半句"}}\n\n',
      expectOk: false,
    },
    {
      name: 'anthropic message_stop',
      protocol: 'anthropic',
      body: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"收尾"}}\n\n' +
        'data: {"type":"message_stop"}\n\n',
      expectOk: true,
      expectText: '收尾',
    },
    {
      name: 'gemini truncated',
      protocol: 'gemini',
      body: 'data: {"candidates":[{"content":{"parts":[{"text":"半段"}]}}]}\n\n',
      expectOk: false,
    },
    {
      name: 'gemini finishReason STOP',
      protocol: 'gemini',
      body: 'data: {"candidates":[{"content":{"parts":[{"text":"全段"}]},"finishReason":"STOP"}]}\n\n',
      expectOk: true,
      expectText: '全段',
    },
  ];

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-relay-eof-'));
  const mgr = createRelayManager(dir);
  let activeBody = '';
  const { server, baseUrl } = await startSseServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.end(activeBody);
  });
  try {
    for (const sc of scenarios) {
      activeBody = sc.body;
      const profile = {
        id: 'p_test',
        name: sc.name,
        protocol: sc.protocol,
        baseUrl: sc.protocol === 'openai' ? `${baseUrl}/v1` : baseUrl,
        apiKey: 'test-key-1234',
        defaultModel: 'test-model',
        models: ['test-model'],
        enabled: true,
      };
      const out = await runRelayStream(mgr, profile, 'test-model');
      assert.equal(out.ok, sc.expectOk, `${sc.name}: unexpected ok=${out.ok} error=${out.error}`);
      if (sc.expectOk) {
        assert.equal(out.text, sc.expectText, sc.name);
      } else {
        assert.match(String(out.error), /提前中断/, sc.name);
      }
    }
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
