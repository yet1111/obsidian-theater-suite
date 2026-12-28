'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const { createAgyHotProcessPool } = require('./services/agy-hot-process-pool.cjs');
const { createChatOfficialRunner } = require('./services/chat-official-runner.cjs');
const { createChatOfficialEvents } = require('./services/chat-official-events.cjs');
const { createChatTurnPersistence } = require('./services/chat-turn-persistence.cjs');
const { createChatRoutes } = require('./routes/chat-routes.cjs');
const { createDesktopNovelService } = require('./services/desktop-novel-service.cjs');
const { createChatTurnService } = require('./services/chat-turn-service.cjs');
const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');

function sessionFixture(t) {
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mutations-'));
  t.after(() => fs.rmSync(STATE, { recursive: true, force: true }));
  const store = createAppSessionsStore({ STATE, MAX_SESSIONS_TOTAL: 200, MAX_MSGS_PER_SESSION: 400 });
  store.upsertAppSession({ id: 'app_one', projectId: 'proj', messages: [
    { id: 'user', role: 'user', text: '原文' },
    { id: 'asst', role: 'assistant', text: '初稿', variants: [{ id: 'pick', text: '新稿', userText: '改文' }] },
  ] });
  const file = path.join(STATE, 'app-sessions.json');
  return { store, file, bytes: () => fs.readFileSync(file, 'utf8') };
}

test('session mutation: latest strict snapshot, synchronous callbacks, no nested or partial commits', t => {
  const { store, bytes, file } = sessionFixture(t);
  store.mutateAppSession('app_one', s => { s.title = '改名'; });
  store.upsertAppSession({ id: 'app_two', messages: [] });
  store.mutateAppSessions(({ sessions }) => {
    assert.equal(sessions.app_one.title, '改名');
    sessions.app_two.title = '另一章';
  });
  assert.equal(store.getAppSession('app_two').title, '另一章');
  const before = bytes();
  assert.throws(() => store.mutateAppSession('app_one', async s => { s.messages = []; }), /同步/);
  assert.throws(() => store.mutateAppSessions(s => { s.sessions = {}; return Promise.resolve(); }), /同步/);
  assert.throws(() => store.mutateAppSession('app_one', () => store.upsertAppSession({ id: 'nested' })), /嵌套/);
  assert.throws(() => store.mutateAppSessions(s => { s.sessions = {}; throw new Error('abort'); }), /abort/);
  assert.equal(bytes(), before);
  fs.writeFileSync(file, '{');
  assert.throws(() => store.mutateAppSession('app_one', () => {}), SyntaxError);
  assert.throws(() => store.mutateAppSessions(() => {}), SyntaxError);
  assert.equal(bytes(), '{');
});

async function pendingSwipe(t) {
  const { store, file, bytes } = sessionFixture(t);
  const activeStreams = new Map(), events = [];
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const routes = createChatRoutes({
    ...store, activeStreams, SAFE_ID_RE: /^[a-z_]+$/,
    sendJson: (_, status, body) => ({ status, body }),
    broadcastAppEvent: (name, data) => events.push({ name, data, disk: bytes() }),
    agyHotPool: { evictSession() { entered.resolve(); return release.promise; } },
  });
  const pending = routes['POST /__app_api/chat/swipe/select']({
    res: {}, u: {}, body: { sessionId: 'app_one', msgId: 'asst', variantId: 'pick' },
  });
  await entered.promise;
  return { store, activeStreams, events, file, bytes, finish() { release.resolve(); return pending; } };
}

test('pending swipe preserves concurrent appends and metadata and broadcasts only the committed snapshot', async t => {
  const f = await pendingSwipe(t);
  const one = f.store.getAppSession('app_one');
  one.title = '并发改名';
  one.messages.push({ id: 'note', role: 'assistant', kind: 'save', text: '新存档' });
  f.store.upsertAppSession(one);
  const two = { id: 'app_two', messages: [{ id: 'more', role: 'user', text: '新增' }] };
  f.store.upsertAppSession(two);
  const response = await f.finish();
  assert.equal(response.status, 200);
  assert.deepEqual(f.store.getAppSession('app_two'), two);
  const saved = f.store.getAppSession('app_one');
  assert.equal(saved.title, one.title);
  assert.deepEqual(saved.messages.map(m => m.text), ['改文', '新稿', '新存档']);
  assert.deepEqual(f.events, [{ name: 'session_updated', disk: f.bytes(),
    data: { projectId: 'proj', sessionId: 'app_one', action: 'swipe_select' } }]);
});

for (const [reason, status, change] of [
  ['busy', 409, (s, active) => active.set('app_one', {})],
  ['deleted', 404, s => { delete s.app_one; }],
  ['new turn', 409, s => s.app_one.messages.push({ id: 'next', role: 'assistant', text: '续写' })],
  ['missing message', 404, s => s.app_one.messages.pop()],
  ['missing variant', 404, s => { s.app_one.messages[1].variants = []; }],
]) test('pending swipe rechecks ' + reason + ' without writing or broadcasting', async t => {
  const f = await pendingSwipe(t);
  const current = f.store.loadAppSessionsStore();
  change(current.sessions, f.activeStreams);
  f.store.saveAppSessionsStore(current);
  const before = f.bytes();
  assert.equal((await f.finish()).status, status);
  assert.equal(f.bytes(), before);
  assert.deepEqual(f.events, []);
});

test('pending swipe rename failure has no broadcast or temporary residue', async t => {
  const f = await pendingSwipe(t), before = f.bytes();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file) throw new Error('forced rename failure');
    return rename(from, to);
  });
  assert.equal((await f.finish()).status, 500);
  assert.equal(f.bytes(), before);
  assert.deepEqual(f.events, []);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['app-sessions.json']);
});

function makeResponse() {
  return { writableEnded: false, headersSent: true, end() { this.writableEnded = true; } };
}

function makeConnectedHarness(script, { failPersistence = false, pool = null } = {}) {
  const activeStreams = new Map();
  const emitted = [];
  const broadcasts = [];
  const session = {
    id: 'app_connected', projectId: 'project_connected', cliConvId: '', messages: [],
  };
  const sessions = { sessions: { [session.id]: session } };
  const hotPool = pool || createAgyHotProcessPool({
    spawn: (_bin, args, opts) => spawn(process.execPath, [script, ...args], opts),
    idleMs: 60_000, killGraceMs: 60,
  });
  const persistenceFactory = createChatTurnPersistence({
    rollbackOrphanUserMessage: (_sessionId, userMsgId) => {
      session.messages = session.messages.filter(message => message.id !== userMsgId);
      return true;
    },
    getAppSession: () => session,
    ensureVariantsInitialized: message => ({ ...message, variants: message.variants || [] }),
    MAX_VARIANTS_PER_TURN: 8,
    upsertAppSession: next => {
      if (failPersistence) throw new Error('forced persistence failure');
      Object.assign(session, next);
    },
    sanitizeLogError: value => value,
    logChatError: () => {},
    broadcastAppEvent: (name, payload) => broadcasts.push([name, payload]),
  });
  const createOfficialEvents = (turn, runState, state, startedAt) => createChatOfficialEvents({
    activeStreams,
    broadcastAppEvent: (name, payload) => broadcasts.push([name, payload]),
    hasArchiveChanged: () => false,
    readArchiveFingerprint: () => null,
    logChatError: () => {},
    toPublicVariants: message => message?.variants || [],
    SAFE_ID_RE: /^[A-Za-z0-9_-]+$/,
    MAX_OUTPUT_CHARS: 10_000,
  }).createOfficialEvents(turn, runState, state, startedAt);
  const runner = createChatOfficialRunner({
    activeStreams, acquireProjectArchiveLock: async () => () => {},
    lifecycle: { shuttingDown: false }, AGY_BIN: process.execPath,
    readArchiveFingerprint: () => null, terminateChildProcess: () => {},
    MAX_STREAM_MS: 10_000, MAX_LINE_CHARS: 10_000, createOfficialEvents,
    agyHotPool: hotPool, ctx: { enableAgyHotPool: true }, SAFE_ID_RE: /^[A-Za-z0-9_-]+$/,
  });
  const routes = createChatRoutes({
    sendJson: (res, status, payload) => { res.statusCode = status; res.payload = payload; return payload; },
    SAFE_ID_RE: /^[A-Za-z0-9_-]+$/, REQUEST_ID_RE: /^[A-Za-z0-9_-]+$/,
    streamJobs: {}, activeStreams, getAppSession: () => session,
    findPairedUserIndex: () => -1, loadAppSessionsStore: () => sessions,
    findLastStoryIndex: messages => messages.map(message => message.role).lastIndexOf('assistant'),
    mutateAppSession: (id, change) => change(sessions.sessions[id]),
    toPublicVariants: message => message?.variants || [], terminateChildProcess: () => {},
    executeChatTurn: () => {}, agyHotPool: hotPool,
  });
  function makeTurn(requestId, message = 'hello') {
    const res = makeResponse();
    const userMsg = { id: `u_${requestId}`, role: 'user', text: message, requestId };
    session.messages.push(userMsg);
    const turn = {
      projectId: session.projectId, projectName: 'Connected Book', requestId,
      taskId: `tsk_${requestId}`, sessionId: session.id, canonicalProjectDir: path.dirname(script),
      sess: session, agyModel: 'test-model', scopedSessionSettings: '{}', effectivePrompt: message,
      forceFreshOfficialBridge: false, emit: (event, payload) => emitted.push([event, payload]),
      isArchiveCmd: false, useRelayArchiveBridge: false, relaySpec: null, mode: 'normal',
      cliArgs: [], model: 'test-model', rp: { project: { name: 'Connected Book' }, heroineName: 'A' },
      res, userMsg, targetAsstId: '', message,
      rollbackOrphanUserMessage: () => {},
    };
    Object.assign(turn, persistenceFactory.createTurnPersistence(turn));
    return { turn, res };
  }
  return { activeStreams, emitted, broadcasts, session, sessions, hotPool, runner, routes, makeTurn };
}

function makeFakeAgy(dir) {
  const script = path.join(dir, 'fake-agy.cjs');
  fs.writeFileSync(script, `
    const readline = require('node:readline');
    let turn = 0;
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv_test_123' }) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      let input;
      try { input = JSON.parse(line); } catch { process.exit(23); }
      if (input.event !== 'user' || typeof input.message?.content !== 'string') process.exit(24);
      turn += 1;
      const content = input.message.content;
      if (content === 'wait') return;
      if (content === 'ignore-sigterm') {
        process.on('SIGTERM', () => {});
        return;
      }
      if (content === 'exit-after-write') process.exit(29);
      if (content === 'malformed') {
        process.stdout.write('not-json\\n');
        return;
      }
      if (content === 'empty') {
        process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } }) + '\\n');
        return;
      }
      process.stdout.write(JSON.stringify({ event: 'step_update', step_update: {
        step_type: 'agent_response', text_delta: 'reply-' + turn,
        usage: { input_tokens: turn * 100, cache_read_tokens: turn * 20 },
      } }) + '\\n');
      process.stdout.write(JSON.stringify({ event: 'result', result: {
        status: 'SUCCESS', response: 'reply-' + turn, conversation_id: 'conv_test_123',
        usage: { input_tokens: turn * 100, cache_read_tokens: turn * 20 },
      } }) + '\\n');
    });
  `);
  return script;
}

function poolFor(script, idleMs = 60_000) {
  return createAgyHotProcessPool({
    spawn,
    idleMs,
    killGraceMs: 80,
    maxLineChars: 16_384,
  });
}

function options(script, overrides = {}) {
  return {
    key: { canonicalProjectDir: '/tmp/book', sessionId: 'app_test', cliConvId: '',
      agyModel: 'test-model', scopedSessionSettings: '{}', AGY_BIN: process.execPath, signature: 'stream-v1' },
    AGY_BIN: process.execPath,
    args: [script, '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'test-model', '--mode', 'accept-edits', '--disable-slash-commands'],
    cwd: path.dirname(script),
    env: process.env,
    message: '你好',
    ...overrides,
  };
}

async function withFakeAgy(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hot-pool-'));
  const script = makeFakeAgy(dir);
  try { await fn({ dir, script }); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('two successful turns reuse one process and bind the initially empty conversation key', async () => {
  await withFakeAgy(async ({ script }) => {
    const pool = poolFor(script);
    const firstFrames = [];
    const first = await pool.beginTurn(options(script, { onLine: line => firstFrames.push(JSON.parse(line)) }));
    assert.equal(first.fallback, false);
    const firstDone = await first.promise;
    assert.equal(firstDone.ok, true);
    assert.equal(firstDone.resolvedCliConvId, 'conv_test_123');
    assert.equal(first.bindConversation('conv_test_123'), true);
    first.complete(true);

    const secondFrames = [];
    const second = await pool.beginTurn(options(script, {
      key: { ...options(script).key, cliConvId: 'conv_test_123' },
      onLine: line => secondFrames.push(JSON.parse(line)),
    }));
    assert.equal(second.fallback, false);
    const secondDone = await second.promise;
    assert.equal(secondDone.ok, true);
    assert.equal(secondDone.spawned, false);
    assert.deepEqual(secondFrames.filter(x => x.event === 'result').map(x => x.result.usage.input_tokens), [200]);
    second.complete(true);
    await pool.shutdown();
  });
});

test('busy slot bypasses another session without killing or writing to the active worker', async () => {
  await withFakeAgy(async ({ script }) => {
    const pool = poolFor(script);
    let release;
    const active = await pool.beginTurn(options(script, { message: 'wait' }));
    assert.equal(active.fallback, false);
    const other = await pool.beginTurn(options(script, { key: { ...options(script).key, sessionId: 'app_other' } }));
    assert.equal(other.fallback, true);
    active.cancel('test cleanup');
    await active.promise.catch(() => {});
    await pool.shutdown();
  });
});

test('a dead worker before stdin.write falls back, while EPIPE after write never replays', async () => {
  let spawnCount = 0;
  const fakeSpawn = (...args) => { spawnCount += 1; return spawn(...args); };
  const pool = createAgyHotProcessPool({ spawn: fakeSpawn, idleMs: 60_000, killGraceMs: 80 });
  const dead = await pool.beginTurn({ key: { sessionId: 's1' }, AGY_BIN: '/missing/binary', args: [], cwd: '/', message: 'x' });
  assert.equal((await dead.promise).fallback, true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-epipe-'));
  try {
    const script = makeFakeAgy(dir);
    const postWritePool = createAgyHotProcessPool({ spawn: fakeSpawn, idleMs: 60_000, killGraceMs: 80 });
    const attempt = await postWritePool.beginTurn(options(script, { message: 'exit-after-write' }));
    assert.equal(attempt.fallback, false);
    const result = await attempt.promise;
    assert.equal(result.ok, false);
    assert.equal(result.retrySafe, false);
    assert.equal(spawnCount, 2, 'one failed preflight spawn plus one post-write attempt, with no replay');
    await postWritePool.shutdown();
    const activePool = poolFor(script, 60_000);
    const active = await activePool.beginTurn(options(script, { message: 'wait' }));
    assert.equal(active.fallback, false);
    active.cancel('shutdown test');
    await active.promise;
    await activePool.shutdown();
    assert.equal(activePool.inspect().childCount, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cancel, timeout, malformed frames, empty results, and unexpected exits poison the worker', async () => {
  await withFakeAgy(async ({ script }) => {
    const pool = poolFor(script);
    const turn = await pool.beginTurn(options(script, { timeoutMs: 30, message: 'wait' }));
    assert.equal(turn.fallback, false);
    const out = await turn.promise;
    assert.equal(out.ok, false);
    assert.equal(out.poisoned, true);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(pool.inspect().childCount, 0);
    await pool.shutdown();

    for (const message of ['malformed', 'exit-after-write', 'empty']) {
      const isolatedPool = poolFor(script);
      const attempt = await isolatedPool.beginTurn(options(script, { message }));
      const outcome = await attempt.promise;
      if (message === 'empty') {
        assert.equal(outcome.ok, true);
        attempt.complete(false);
      } else {
        assert.equal(outcome.ok, false);
      }
      await isolatedPool.shutdown();
      assert.equal(isolatedPool.inspect().childCount, 0);
    }

    const cancelPool = poolFor(script);
    const cancelled = await cancelPool.beginTurn(options(script, { message: 'wait' }));
    cancelled.cancel('test cancel');
    assert.equal((await cancelled.promise).cancelled, true);
    await cancelPool.shutdown();
    assert.equal(cancelPool.inspect().childCount, 0);
  });
});

test('key changes, swipe/edit/fresh turns, swipe selection, model or project changes evict idle worker', async () => {
  await withFakeAgy(async ({ script }) => {
    const pool = poolFor(script);
    let turn = await pool.beginTurn(options(script));
    const first = await turn.promise;
    turn.bindConversation(first.resolvedCliConvId);
    turn.complete(true);
    assert.equal(await pool.evictSession('app_test'), true);
    assert.equal(pool.inspect().childCount, 0);

    turn = await pool.beginTurn(options(script));
    const second = await turn.promise;
    turn.bindConversation(second.resolvedCliConvId);
    turn.complete(true);
    assert.equal(await pool.evictProject('/tmp/book'), true);
    assert.equal(pool.inspect().childCount, 0);
    await pool.shutdown();
  });
});

test('idle TTL closes stdin then reaps the worker, and shutdown escalates after the configured grace', async () => {
  await withFakeAgy(async ({ script }) => {
    const pool = poolFor(script, 20);
    const turn = await pool.beginTurn(options(script));
    const result = await turn.promise;
    turn.bindConversation(result.resolvedCliConvId);
    turn.complete(true);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(pool.inspect().childCount, 0);

    await pool.shutdown();
    assert.equal(pool.inspect().childCount, 0);

    const stubbornPool = createAgyHotProcessPool({ spawn, idleMs: 60_000, killGraceMs: 40 });
    const stubborn = await stubbornPool.beginTurn(options(script, { message: 'ignore-sigterm' }));
    assert.equal(stubborn.fallback, false);
    const shutdownStarted = Date.now();
    await stubbornPool.shutdown();
    assert.ok(Date.now() - shutdownStarted < 1500);
    assert.equal(stubbornPool.inspect().childCount, 0);
  });
});

test('slash-prefixed user text is sent as JSON content without terminating the process', async () => {
  await withFakeAgy(async ({ script }) => {
    const pool = poolFor(script);
    const turn = await pool.beginTurn(options(script, { message: '/model this is story text' }));
    assert.equal(turn.fallback, false);
    assert.equal((await turn.promise).ok, true);
    turn.complete(true);
    await pool.shutdown();
  });
});

test('key binds every project, session, conversation, model, settings, binary, and protocol field', () => {
  const { isSameKey } = require('./services/agy-hot-process-pool.cjs');
  const base = options('/tmp/fake-agy').key;
  for (const field of ['canonicalProjectDir', 'sessionId', 'cliConvId', 'agyModel', 'scopedSessionSettings', 'AGY_BIN', 'signature']) {
    assert.equal(isSameKey(base, { ...base, [field]: `${base[field]}-changed` }), false, field);
  }
});

test('successful multiple-turn usage is retained per result for message and health accounting', async () => {
  await withFakeAgy(async ({ script }) => {
    const pool = poolFor(script);
    const usages = [];
    let key = options(script).key;
    for (const expected of [100, 200]) {
      const turn = await pool.beginTurn(options(script, { key, onLine: line => {
        const frame = JSON.parse(line);
        if (frame.event === 'result') usages.push(frame.result.usage);
      } }));
      const out = await turn.promise;
      assert.equal(out.ok, true);
      if (!key.cliConvId) {
        key = { ...key, cliConvId: out.resolvedCliConvId };
        turn.bindConversation(out.resolvedCliConvId);
      }
      turn.complete(true);
      assert.equal(usages.at(-1).input_tokens, expected);
    }
    assert.deepEqual(usages.map(u => u.input_tokens), [100, 200]);
    const assistantMessages = usages.map((usage, index) => ({ role: 'assistant', text: `reply-${index + 1}`, usage, engine: 'official' }));
    assert.equal(assistantMessages.length, 2);
    const originalHome = os.homedir;
    try {
      os.homedir = () => path.dirname(script);
      const brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', 'conv_test_123', '.system_generated', 'logs');
      fs.mkdirSync(brainDir, { recursive: true });
      fs.writeFileSync(path.join(brainDir, 'transcript.jsonl'), [
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'test-model', input_tokens: 100, cache_read_tokens: 20 }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'test-model', input_tokens: 200, cache_read_tokens: 40 }),
      ].join('\n'));
      const { createSessionHealth } = require('./services/session-health.cjs');
      const health = createSessionHealth({
        SAFE_ID_RE: /^[A-Za-z0-9_-]+$/, resolveCanonicalDir: value => { try { return fs.realpathSync(value); } catch { return ''; } },
        readBoundedFileNoFollow: value => ({ ok: true, content: fs.readFileSync(value, 'utf8') }),
        activeStreams: new Map(), DEFAULT_APP_MODEL: 'test-model',
      }).computeAppSessionHealth({ id: 'app_test', cliConvId: 'conv_test_123', messages: assistantMessages, model: 'test-model' });
      assert.equal(health.calls, 2);
      assert.equal(health.totalContextTokens, 240);
      assert.equal(health.cacheHitRatePct, 17);
    } finally {
      os.homedir = originalHome;
    }
    await pool.shutdown();
  });
});

test('real runner, events, persistence, and swipe-select route bind then evict without a completion race', async () => {
  await withFakeAgy(async ({ script }) => {
    const h = makeConnectedHarness(script);
    const first = h.makeTurn('request_one');
    await h.runner.runOfficialTurn(first.turn);
    assert.equal(first.res.writableEnded, true);
    assert.deepEqual(h.emitted.filter(([name]) => name === 'done').length, 1);
    assert.equal(h.session.cliConvId, 'conv_test_123');
    assert.equal(h.hotPool.inspect().busy, false);
    const second = h.makeTurn('request_two');
    await h.runner.runOfficialTurn(second.turn);
    assert.equal(h.hotPool.inspect().busy, false);
    assert.equal(h.hotPool.inspect().childCount, 1);
    assert.equal(h.emitted.filter(([name, data]) =>
      name === 'status' && data.stage === 'loading_world' && data.hotPool === true).length, 2);
    const assistant = h.session.messages.filter(message => message.role === 'assistant').at(-1);
    assistant.variants = [{ id: 'variant_one', text: assistant.text, model: assistant.model, engine: 'official', cliConvId: assistant.cliConvId }];
    const selectRes = {};
    await h.routes['POST /__app_api/chat/swipe/select']({
      req: {}, res: selectRes, u: { pathname: '/__app_api/chat/swipe/select' },
      body: { sessionId: h.session.id, msgId: assistant.id, variantId: 'variant_one' },
    });
    assert.equal(selectRes.statusCode, 200);
    assert.equal(h.hotPool.inspect().childCount, 0);
    await h.hotPool.shutdown();
  });
});

test('real cancel route during beginTurn wait prevents persistence and destroys the worker', async () => {
  await withFakeAgy(async ({ script }) => {
    const h = makeConnectedHarness(script);
    const attempt = h.makeTurn('request_cancel', 'wait');
    const running = h.runner.runOfficialTurn(attempt.turn);
    const cancelRes = {};
    await h.routes['POST /__app_api/chat/cancel']({ req: {}, res: cancelRes, u: { pathname: '/__app_api/chat/cancel' }, body: { sessionId: h.session.id } });
    assert.equal(cancelRes.statusCode, 200);
    await running;
    assert.equal(h.session.messages.some(message => message.role === 'assistant'), false);
    assert.equal(h.emitted.filter(([name]) => name === 'done').length, 0);
    assert.equal(h.emitted.filter(([name]) => name === 'cancelled').length, 1);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(h.hotPool.inspect().childCount, 0);
    await h.hotPool.shutdown();
  });
});

test('real persistence failure emits one error without done and poisons the worker', async () => {
  await withFakeAgy(async ({ script }) => {
    const h = makeConnectedHarness(script, { failPersistence: true });
    const attempt = h.makeTurn('request_fail');
    await h.runner.runOfficialTurn(attempt.turn);
    assert.equal(h.emitted.filter(([name]) => name === 'error').length, 1);
    assert.equal(h.emitted.filter(([name]) => name === 'done').length, 0);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(h.hotPool.inspect().childCount, 0);
    await h.hotPool.shutdown();
  });
});

test('relay branch synchronously evicts the official slot and reserves its turn before yielding', async () => {
  const order = [];
  const activeStreams = new Map();
  const relayTurn = {
    sessionId: 'relay_session', relaySpec: {}, isArchiveCmd: false, emit: () => {},
    sess: {}, userMsg: {}, mode: 'normal', model: 'test-model', requestId: 'req',
    rp: { project: { name: 'Book' } }, projectId: 'project', taskId: 'task',
  };
  const service = createChatTurnService({
    broadcastAppEvent: () => {},
    prepareChatTurn: (_request, startPreparedTurn) => startPreparedTurn(relayTurn),
    openChatStream: () => ({}), createTurnPersistence: () => ({}),
    runRelayTurn: turn => {
      order.push('relay');
      activeStreams.set(turn.sessionId, { busy: true });
      return 'relay-started';
    }, buildOfficialPrompt: () => {}, runOfficialTurn: () => {}, sendJson: () => {},
    activeStreams, terminateChildProcess: () => {},
    agyHotPool: { evictSession: sessionId => {
      assert.equal(sessionId, relayTurn.sessionId);
      order.push('evict');
      return new Promise(() => {});
    } },
  });
  const result = service.executeChatTurn({ res: {} });
  assert.deepEqual(order, ['evict', 'relay']);
  assert.equal(activeStreams.get(relayTurn.sessionId).busy, true);
  assert.equal(await result, 'relay-started');
});

test('desktop deletion waits for poisoned worker close before moving its project directory', async () => {
  await withFakeAgy(async ({ dir, script }) => {
    const projectRoot = path.join(dir, 'managed');
    const target = path.join(projectRoot, 'Novel');
    const trash = path.join(dir, 'trash');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'GEMINI.md'), 'managed novel');
    const pool = poolFor(script);
    const turn = await pool.beginTurn(options(script, {
      key: { ...options(script).key, canonicalProjectDir: fs.realpathSync(target) },
      cwd: fs.realpathSync(target), message: 'ignore-sigterm',
    }));
    await new Promise(resolve => setTimeout(resolve, 25));
    turn.cancel('cancel before deletion');
    await turn.promise;
    const deletion = createDesktopNovelService({
      ctx: { isLoopbackPeer: () => true, allowedNovelRoots: [projectRoot], trashDir: trash },
      findRpSidecar: async () => ({}),
      resolveProjectInfo: async () => ({ found: true, project: { id: 'project_delete', name: 'Novel', path: target } }),
      acquireProjectArchiveLock: async () => () => {}, listAppSessionsForProject: () => [],
      loadAppSessionsStore: () => ({ sessions: {} }), saveAppSessionsStore: () => {},
      activeStreams: new Map(), agyHotPool: pool, broadcastAppEvent: () => {}, lifecycle: {},
    });
    const result = await deletion.deleteDesktopNovel({
      req: { socket: { remoteAddress: '127.0.0.1' } }, current: {}, body: { project: 'project_delete' },
    });
    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(trash, result.trashedName)), true);
    assert.equal(pool.inspect().childCount, 0);
    await pool.shutdown();
  });
});

