'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const { createProjectArchiveLock } = require('./storage/project-archive-lock.cjs');
const { createStreamJobStore } = require('./stream-jobs.cjs');
const { mirrorTrustedSessionToRpPlugin } = require('./gateway/trusted-sessions.cjs');

class MockSseRes extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 200;
    this.writableEnded = false;
    this.destroyed = false;
    this.writableLength = 0;
    this.output = '';
  }
  writeHead(status) { this.statusCode = status; }
  flushHeaders() {}
  write(chunk) { this.output += String(chunk); return true; }
  end(chunk = '') { this.output += String(chunk); this.writableEnded = true; }
  frames() {
    return this.output.split('\n\n').flatMap((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return event && data ? [{ event, data: JSON.parse(data) }] : [];
    });
  }
}

test('P1-3 hasArchiveChanged ignores mtimeMs-only touches and detects hash/size/stateVersion changes', () => {
  const { hasArchiveChanged } = createProjectArchiveLock({
    lifecycle: { shuttingDown: false },
    readBoundedFileNoFollow: () => ({ ok: false }),
  });

  const before = {
    stateVersion: 5,
    storyDate: '2026-11-30',
    files: {
      '剧情记录.md': { mtimeMs: 1000, size: 120, hash: 'aaaa1111bbbb2222' },
      '关系状态.json': { mtimeMs: 1000, size: 80, hash: 'cccc3333dddd4444' },
    },
  };

  // Pure mtimeMs change MUST return false (prevents false archive confirmation!)
  const mtimeOnlyAfter = {
    stateVersion: 5,
    storyDate: '2026-11-30',
    files: {
      '剧情记录.md': { mtimeMs: 999999, size: 120, hash: 'aaaa1111bbbb2222' },
      '关系状态.json': { mtimeMs: 999999, size: 80, hash: 'cccc3333dddd4444' },
    },
  };
  assert.equal(hasArchiveChanged(before, mtimeOnlyAfter), false);

  // Hash change -> true
  assert.equal(hasArchiveChanged(before, {
    ...before,
    files: { ...before.files, '剧情记录.md': { mtimeMs: 1000, size: 120, hash: 'ffff9999eeee8888' } },
  }), true);

  // Size change -> true
  assert.equal(hasArchiveChanged(before, {
    ...before,
    files: { ...before.files, '剧情记录.md': { mtimeMs: 1000, size: 140, hash: 'aaaa1111bbbb2222' } },
  }), true);

  // stateVersion strictly incremented -> true
  assert.equal(hasArchiveChanged(before, { ...before, stateVersion: 6 }), true);

  // stateVersion equal or decreased without content/size change -> false
  assert.equal(hasArchiveChanged(before, { ...before, stateVersion: 4 }), false);
  assert.equal(hasArchiveChanged(before, { ...before, stateVersion: null }), false);
  assert.equal(hasArchiveChanged({ ...before, stateVersion: null }, before), false);
  assert.equal(hasArchiveChanged(before, { ...before, files: {} }), false);
  assert.equal(hasArchiveChanged({ ...before, files: {} }, before), true);
});

test('P2-5 pruneJobs terminates stale >10min running jobs with error and closes live subscribers', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-zombie-'));
  let now = 1_760_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const store = createStreamJobStore(dir);
  try {
    const job = store.createJob({ projectId: 'p1', sessionId: 's_zombie', requestId: 'req_z1', model: 'm1', mode: 'normal' });
    store.appendEvent(job.taskId, 'delta', { text: '半截正文' });

    const req = new EventEmitter();
    const res = new MockSseRes();
    const attached = store.attachResumeStream(req, res, { taskId: job.taskId, afterSeq: 1 });
    assert.equal(attached.ok, true);
    assert.equal(attached.attached, true);
    assert.equal(store.getActiveTaskIdForSession('s_zombie'), job.taskId);

    // 9m59s later: still alive
    now += 10 * 60 * 1000 - 1000;
    assert.equal(store.getActiveTaskIdForSession('s_zombie'), job.taskId);
    assert.equal(res.writableEnded, false);

    now += 1000;
    assert.equal(store.getActiveTaskIdForSession('s_zombie'), job.taskId, 'Exactly 10min is not stale');

    // Past 10min without updates: pruneJobs (triggered via findJob / getActiveTaskIdForSession / flush) emits error!
    now += 2000;
    assert.equal(store.getActiveTaskIdForSession('s_zombie'), '');
    const found = store.findJob({ taskId: job.taskId });
    assert.equal(found.status, 'error');
    assert.equal(found.terminalEvent?.event, 'error');
    assert.equal(found.terminalEvent?.payload?.rolledBack, false);
    assert.equal(res.writableEnded, true);
    assert.ok(res.frames().some((f) => f.event === 'error' && f.data.rolledBack === false));
  } finally {
    store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function variantFixture(t) {
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-variant-'));
  t.after(() => fs.rmSync(STATE, { recursive: true, force: true }));
  const sessionId = 'app_story', events = [];
  const deps = { ...require('./storage/app-sessions-store.cjs').createAppSessionsStore({ STATE }),
    ...require('./storage/safe-fs.cjs'), activeStreams: new Map(), MAX_VARIANTS_PER_TURN: 12,
    broadcastAppEvent: (...args) => events.push(args), sendJson: (_, status, body) => ({ status, body }),
    sanitizeLogError: String, agyHotPool: { async evictSession() {} } };
  const turn = { mode: 'edit_last', sessionId, editUserMsgId: 'user_1', targetAsstId: 'asst_1',
    model: 'test', prevUserText: '原问', message: '新问', projectId: 'proj_story' };
  const user = { id: 'user_1', role: 'user', text: '原问', relayContextSuffix: 'PRIVATE_A', relayLoreIds: ['lore-A'] };
  const assistant = { id: 'asst_1', role: 'assistant', text: '原答' };
  const save = () => deps.upsertAppSession({ id: sessionId, projectId: turn.projectId, messages: [user, assistant] });
  const read = () => deps.getAppSession(sessionId).messages;
  const persistence = require('./services/chat-turn-persistence.cjs').createChatTurnPersistence(deps);
  const selectRoute = require('./routes/chat-routes.cjs').createChatRoutes(deps)['POST /__app_api/chat/swipe/select'];
  const select = (variantId, extras) => selectRoute({ body: { sessionId, msgId: assistant.id, variantId, ...extras } });
  return { deps, user, assistant, turn, events, save, read, select, persistence };
}

for (const initialized of [true, false]) test('private context survives edit and bidirectional selection, initialized=' + initialized, async t => {
  const f = variantFixture(t);
  if (initialized) f.deps.ensureVariantsInitialized(f.assistant, f.user.text);
  f.save();
  const nextMeta = { relayContextSuffix: 'PRIVATE_B', relayLoreIds: ['lore-B'] };
  const saved = f.persistence.createTurnPersistence(f.turn).persistAssistantTurn({
    engineName: 'relay', textToSave: '新答', relayCacheMeta: nextMeta });
  assert.ok(saved.ok, saved.error);
  const [, assistant] = f.read();
  const [first, second] = assistant.variants;
  assert.doesNotMatch(JSON.stringify(f.deps.toPublicVariants(assistant)), /PRIVATE|lore-|relayContext|relayLoreIds/);
  for (const [v, text, expected] of [[first, '原问', f.user], [second, '新问', nextMeta]]) {
    const operationId = 'op_' + 'f'.repeat(32);
    const result = await f.select(v.id, { operationId });
    assert.equal(f.events.at(-1)?.[1].operationId, operationId);
    assert.equal(result.status, 200, result.body.error);
    assert.doesNotMatch(JSON.stringify(result.body), /PRIVATE|lore-|relayContext|relayLoreIds/);
    const [user] = f.read();
    assert.equal(user.text, text);
    assert.equal(user.relayContextSuffix, expected.relayContextSuffix);
    assert.deepEqual(user.relayLoreIds, expected.relayLoreIds);
  }
});

test('mount receipts stay per variant and active top-level projection follows selection', async t => {
  const f = variantFixture(t);
  f.assistant.mountReceipt = { channel: 'relay', coverage: 'complete', lore: [{ id: 'old' }] };
  f.save();
  const nextReceipt = { channel: 'relay', coverage: 'complete', lore: [{ id: 'new' }] };
  const saved = f.persistence.createTurnPersistence(f.turn).persistAssistantTurn({
    engineName: 'relay', textToSave: '新答', mountReceipt: nextReceipt,
  });
  assert.ok(saved.ok, saved.error);
  const [, assistant] = f.read();
  assert.deepEqual(assistant.variants.map(v => v.mountReceipt?.channel), ['relay', 'relay']);
  assert.deepEqual(assistant.variants.map(v => v.mountReceipt?.lore?.map(item => item.id)), [['old'], ['new']]);
  assert.deepEqual(assistant.mountReceipt.lore.map(item => item.id), ['new']);
  await f.select(assistant.variants[0].id);
  assert.deepEqual(f.read()[1].mountReceipt.lore.map(item => item.id), ['old']);
  await f.select(assistant.variants[1].id);
  assert.deepEqual(f.read()[1].mountReceipt.lore.map(item => item.id), ['new']);
  assert.doesNotMatch(JSON.stringify(f.deps.toPublicVariants(f.read()[1])), /mountReceipt|old|new/);
});

test('relay reuse rebuilds a safe reused receipt and marks missing upstream receipt partial', async t => {
  for (const hasReceipt of [true, false]) {
    const f = variantFixture(t);
    const old = hasReceipt ? { channel: 'relay', coverage: 'complete', lore: [{ id: 'old', title: '旧', delivery: 'added' }],
      directorNotes: { count: 1, items: [{ kind: 'director_note', summary: '慢一点' }] }, guards: ['assistant_only', 'no_model_use_claim'],
      unobservedReasons: [] } : null;
    f.assistant.variants = [{ id: 'v_old', text: '旧答', userText: f.user.text,
      relayContextSuffix: 'PRIVATE', relayLoreIds: ['old'], ...(old ? { mountReceipt: old } : {}) }];
    f.assistant.activeVariantId = 'v_old';
    f.save();
    const turn = { ...f.turn, mode: 'swipe', targetAsstId: f.assistant.id, message: f.user.text,
      userMsg: f.user, sess: { messages: f.read() }, relaySpec: {}, rp: { project: {} }, res: { end() {} }, emit() {} };
    const runner = require('./services/chat-relay-runner.cjs').createChatRelayRunner({ ...f.deps,
      readLocalLorebookIndex: () => null,
      buildRelayPromptPayload() { return { currentContextSuffix: 'PRIVATE', newLoreIds: ['old'] }; },
      relayManager: { streamRelayChat(opts) { opts.onDone('重写'); return { getPartialText: () => '', abort() {} }; } },
    });
    runner.runRelayTurn({ ...turn, ...f.persistence.createTurnPersistence(turn) });
    const receipt = f.read()[1].mountReceipt;
    assert.equal(receipt.channel, 'relay');
    assert.equal(receipt.lore[0].delivery, 'reused');
    if (hasReceipt) {
      assert.equal(receipt.coverage, 'complete');
      assert.equal(receipt.directorNotes.items[0].summary, '慢一点');
    } else {
      assert.equal(receipt.coverage, 'partial');
      assert.ok(receipt.unobservedReasons.includes('relay_reused_notes_unobserved'));
    }
  }
});

test('official swipe preserves first legacy relay snapshot while adding a clean variant', async t => {
  const f = variantFixture(t);
  f.save();
  const turn = { ...f.turn, mode: 'swipe', targetAsstId: f.assistant.id,
    message: f.user.text, userMsg: f.user, sess: { messages: f.read() } };
  const saved = f.persistence.createTurnPersistence(turn).persistAssistantTurn({
    engineName: 'official', textToSave: '官方重写', resolvedCliConvId: 'official_cli',
  });
  assert.ok(saved.ok, saved.error);
  const assistant = f.read()[1];
  assert.equal(assistant.variants.length, 2);
  assert.equal(assistant.variants[0].relayContextSuffix, 'PRIVATE_A');
  assert.equal(assistant.variants[1].relayContextSuffix, undefined);
  assert.equal(assistant.activeVariantId, assistant.variants[1].id);
  const [pairedUser] = f.read();
  assert.equal(pairedUser.relayContextSuffix, undefined);
  assert.equal(pairedUser.relayLoreIds, undefined);
  await f.select(assistant.variants[0].id);
  assert.equal(f.read()[0].relayContextSuffix, 'PRIVATE_A');
  await f.select(assistant.variants[1].id);
  assert.equal(f.read()[0].relayContextSuffix, undefined);
});

test('first relay swipe without variants preserves the assistant receipt as reused', async t => {
  const f = variantFixture(t);
  f.assistant.mountReceipt = {
    channel: 'relay', coverage: 'complete', lore: [{ id: 'old', title: '旧', delivery: 'added' }],
    directorNotes: null, unobservedReasons: [],
  };
  f.save();
  const turn = { ...f.turn, mode: 'swipe', targetAsstId: f.assistant.id,
    message: f.user.text, userMsg: f.user, sess: { messages: f.read() }, relaySpec: {}, rp: { project: {} },
    res: { end() {} }, emit() {} };
  const runner = require('./services/chat-relay-runner.cjs').createChatRelayRunner({ ...f.deps,
    readLocalLorebookIndex: () => null,
    buildRelayPromptPayload() { return { currentContextSuffix: 'PRIVATE', newLoreIds: ['old'] }; },
    relayManager: { streamRelayChat(opts) { opts.onDone('重写'); return { getPartialText: () => '', abort() {} }; } },
  });
  runner.runRelayTurn({ ...turn, ...f.persistence.createTurnPersistence(turn) });
  const assistant = f.read()[1];
  assert.equal(assistant.variants.length, 2);
  assert.equal(assistant.variants[1].mountReceipt.lore[0].delivery, 'reused');
  assert.equal(assistant.mountReceipt.lore[0].delivery, 'reused');
});

test('reuse with only cancelled partial reason returns complete coverage', async t => {
  const f = variantFixture(t);
  f.assistant.variants = [{ id: 'v_old', text: '旧答', userText: f.user.text,
    relayContextSuffix: 'PRIVATE', relayLoreIds: ['old'], mountReceipt: {
      channel: 'relay', coverage: 'partial', lore: [{ id: 'old', title: '旧', delivery: 'reused' }],
      directorNotes: null, unobservedReasons: ['turn_cancelled_partial'],
    } }];
  f.assistant.activeVariantId = 'v_old';
  f.save();
  const turn = { ...f.turn, mode: 'swipe', targetAsstId: f.assistant.id,
    message: f.user.text, userMsg: f.user, sess: { messages: f.read() }, relaySpec: {}, rp: { project: {} },
    res: { end() {} }, emit() {} };
  const runner = require('./services/chat-relay-runner.cjs').createChatRelayRunner({ ...f.deps,
    readLocalLorebookIndex: () => null,
    buildRelayPromptPayload() { return { currentContextSuffix: 'PRIVATE', newLoreIds: ['old'] }; },
    relayManager: { streamRelayChat(opts) { opts.onDone('重写'); return { getPartialText: () => '', abort() {} }; } },
  });
  runner.runRelayTurn({ ...turn, ...f.persistence.createTurnPersistence(turn) });
  assert.equal(f.read()[1].mountReceipt.coverage, 'complete');
  assert.deepEqual(f.read()[1].mountReceipt.unobservedReasons, []);
});

test('relay cancelled partial stores a partial mount receipt', async t => {
  const f = variantFixture(t);
  f.save();
  let handle;
  const turn = { ...f.turn, mode: 'normal', message: '新问', userMsg: f.user,
    sess: { messages: f.read() }, relaySpec: {}, rp: { project: {} }, res: { end() {} }, emit() {} };
  const runner = require('./services/chat-relay-runner.cjs').createChatRelayRunner({ ...f.deps,
    readLocalLorebookIndex: () => null,
    buildRelayPromptPayload() { return { currentContextSuffix: 'CTX', newLoreIds: [], nextTrimAnchorId: '' }; },
    relayManager: { streamRelayChat(opts) {
      handle = { getPartialText: () => '半截', abort() {} };
      return handle;
    } },
  });
  runner.runRelayTurn({ ...turn, ...f.persistence.createTurnPersistence(turn) });
  await f.deps.activeStreams.get(f.turn.sessionId).abortRelay();
  const receipt = f.read().at(-1).mountReceipt;
  assert.equal(receipt.coverage, 'partial');
  assert.ok(receipt.unobservedReasons.includes('turn_cancelled_partial'));
});

for (const direct of [true, false]) test('legacy variant forces relay swipe recompute, direct=' + direct, async t => {
  const f = variantFixture(t);
  f.assistant.variants = [{ id: 'v_old', text: '旧版', userText: '旧问' }, { id: 'v_new', text: '新版', userText: '原问' }];
  f.assistant.activeVariantId = direct ? 'v_old' : 'v_new';
  if (direct) f.user.text = '旧问';
  f.save();
  if (!direct) assert.equal((await f.select('v_old')).status, 200);
  const [user] = f.read();
  if (!direct) assert.ok(!Object.hasOwn(user, 'relayContextSuffix') && !Object.hasOwn(user, 'relayLoreIds'));
  const turn = { ...f.turn, mode: 'swipe', message: user.text, userMsg: user, sess: { messages: f.read() },
    relaySpec: {}, rp: { project: {} }, res: { end() {} }, emit() {} };
  let reuse;
  const runner = require('./services/chat-relay-runner.cjs').createChatRelayRunner({ ...f.deps,
    buildRelayPromptPayload(input) {
      reuse = input.reuseUserContextSuffix;
      return { currentContextSuffix: 'PRIVATE_C', newLoreIds: ['lore-C'] };
    },
    relayManager: { streamRelayChat(opts) { opts.onDone('重写'); return {}; } },
  });
  runner.runRelayTurn({ ...turn, ...f.persistence.createTurnPersistence(turn) });
  assert.equal(reuse, null);
  const [updated, reply] = f.read();
  assert.equal(reply.variants[0].relayContextSuffix, undefined);
  assert.equal(updated.relayContextSuffix, 'PRIVATE_C');
  assert.deepEqual(updated.relayLoreIds, ['lore-C']);
  await f.select('v_new');
  await f.select(reply.activeVariantId);
  assert.equal(f.read()[0].relayContextSuffix, 'PRIVATE_C');
  assert.deepEqual(f.read()[0].relayLoreIds, ['lore-C']);
});

test('legacy edit cannot promote a mismatched user cache into the active snapshot', async t => {
  const f = variantFixture(t);
  f.assistant.variants = [{ id: 'v_aaa', text: '原答', userText: '原问' }, { id: 'v_bbb', text: 'B', userText: 'B' }];
  f.assistant.activeVariantId = 'v_aaa';
  f.save();
  const saved = f.persistence.createTurnPersistence(f.turn).persistAssistantTurn({ engineName: 'official', textToSave: '新答' });
  assert.ok(saved.ok, saved.error);
  assert.equal((await f.select('v_aaa')).status, 200);
  assert.equal(f.read()[0].relayContextSuffix, undefined);
  assert.equal(f.read()[0].relayLoreIds, undefined);
});

test('swipe preserves a reused context after a later edit', async t => {
  const f = variantFixture(t);
  f.save();
  const swipe = { ...f.turn, mode: 'swipe', userMsg: f.user, message: f.user.text };
  const result = f.persistence.createTurnPersistence(swipe).persistAssistantTurn({
    engineName: 'relay', textToSave: '重写', relayCacheMeta: { userMsgId: f.user.id } });
  assert.ok(result.ok);
  const swipeId = result.message.activeVariantId;
  f.persistence.createTurnPersistence(f.turn).persistAssistantTurn({ engineName: 'official', textToSave: '改后正文' });
  assert.equal(f.read()[0].relayContextSuffix, undefined);
  await f.select(swipeId);
  assert.equal(f.read()[0].relayContextSuffix, 'PRIVATE_A');
  assert.deepEqual(f.read()[0].relayLoreIds, ['lore-A']);
});

test('swipe compare-and-set rechecks the active variant after awaiting eviction', async t => {
  const f = variantFixture(t);
  f.assistant.variants = ['v_old', 'v_next', 'v_other'].map(id => ({ id, text: id, userText: '原问' }));
  f.assistant.activeVariantId = 'v_old';
  f.save();
  f.deps.agyHotPool.evictSession = async id => f.deps.mutateAppSession(id, s => { s.messages[1].activeVariantId = 'v_other'; });
  const response = await f.select('v_next', { expectedActiveVariantId: 'v_old' });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'VARIANT_CHANGED');
  assert.equal(f.read()[1].activeVariantId, 'v_other');
  assert.equal(f.events.length, 0);
});

test('P2-5 all prune entry points persist multiple zombie errors exactly once and release heartbeats', (t) => {
  let now = 1_760_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const rename = t.mock.method(fs, 'renameSync');
  const clearHeartbeat = t.mock.method(global, 'clearInterval');
  for (const trigger of ['active', 'find', 'flush']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-prune-'));
    const store = createStreamJobStore(dir);
    try {
      const jobs = [1, 2].map((i) => store.createJob({ sessionId: `stale_${i}` }));
      const responses = jobs.map((job) => {
        const res = new MockSseRes();
        store.attachResumeStream(new EventEmitter(), res, { taskId: job.taskId });
        return res;
      });
      now += 600_001;
      const writesBefore = rename.mock.callCount();
      const clearsBefore = clearHeartbeat.mock.callCount();
      if (trigger === 'active') store.getActiveTaskIdForSession('stale_1');
      if (trigger === 'find') store.findJob({ taskId: jobs[0].taskId });
      if (trigger === 'flush') store.flushToDiskNow();
      assert.equal(rename.mock.callCount() - writesBefore, 1, `${trigger}: one disk flush`);
      assert.equal(clearHeartbeat.mock.callCount() - clearsBefore, 2, `${trigger}: heartbeat cleanup`);
      for (const [i, job] of jobs.entries()) {
        assert.equal(job.seq, 1);
        assert.equal(job.status, 'error');
        assert.equal(job.terminalEvent.payload.sessionId, job.sessionId);
        assert.equal(job.terminalEvent.payload.error, '后台生成任务超过 10 分钟无更新，已自动终止');
        assert.equal(responses[i].writableEnded, true);
        assert.deepEqual(responses[i].frames().map((frame) => frame.event), ['error']);
      }
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'stream-jobs.json'), 'utf8'));
      assert.ok(saved.jobs.every((job) => job.status === 'error' && job.terminalEvent.seq === 1));
      store.findJob({ taskId: jobs[0].taskId });
      assert.equal(rename.mock.callCount() - writesBefore, 1, 'Repeated prune must not reflush errors');
      now += 900_001;
      assert.equal(store.findJob({ taskId: jobs[0].taskId }), null, 'Terminal TTL still applies');
    } finally {
      store.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('P2-8 fresh owner prevents stale-directory cleanup and replaced owner prevents finally cleanup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-owner-'));
  const fp = path.join(dir, 'trusted_sessions.json');
  const lockDir = path.join(dir, '.sessions.lock');
  const freshOwner = path.join(lockDir, 'owner_fresh12345678');
  const readFile = fs.readFileSync;
  const rmdir = t.mock.method(fs, 'rmdirSync');
  try {
    fs.writeFileSync(fp, JSON.stringify({ sessions: {} }));
    fs.mkdirSync(lockDir);
    fs.writeFileSync(freshOwner, 'fresh');
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(lockDir, oldTime, oldTime);
    // Skip real waiting while leaving directory/owner ages unchanged.
    const wait = t.mock.method(Atomics, 'wait', () => 'timed-out');
    let now = Date.now();
    const clock = t.mock.method(Date, 'now', () => (now += 100));
    mirrorTrustedSessionToRpPlugin('c1', { lastModifiedMs: 10 }, { dataDir: dir });
    clock.mock.restore();
    wait.mock.restore();
    assert.equal(fs.readFileSync(freshOwner, 'utf8'), 'fresh');
    assert.equal(rmdir.mock.callCount(), 0, 'Fresh owner must prevent any cleanup attempt');
    assert.deepEqual(JSON.parse(fs.readFileSync(fp, 'utf8')).sessions, {});

    fs.unlinkSync(freshOwner);
    fs.rmdirSync(lockDir);
    let tookOver = false;
    t.mock.method(fs, 'readFileSync', function(file, ...args) {
      if (file === fp && !tookOver) {
        tookOver = true;
        const owners = fs.readdirSync(lockDir);
        assert.equal(owners.length, 1);
        assert.match(owners[0], new RegExp(`^owner_${process.pid}_[a-f0-9]{16}$`));
        fs.unlinkSync(path.join(lockDir, owners[0]));
        fs.rmdirSync(lockDir);
        fs.mkdirSync(lockDir);
        fs.writeFileSync(freshOwner, 'new owner');
        rmdir.mock.resetCalls();
      }
      return readFile.call(this, file, ...args);
    });
    mirrorTrustedSessionToRpPlugin('c1', { lastModifiedMs: 20 }, { dataDir: dir });
    assert.equal(tookOver, true);
    assert.equal(fs.readFileSync(freshOwner, 'utf8'), 'new owner');
    assert.equal(rmdir.mock.callCount(), 0, 'Lost owner token must prevent finally from removing the directory');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-6 snapshot frames preserve job.mode across resume, compaction, and interrupted restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-snap-mode-'));
  const store = createStreamJobStore(dir);
  try {
    // 1. Live resume with needsSnapshot (afterSeq=0 and >16 events)
    const swipeJob = store.createJob({ projectId: 'p1', sessionId: 's_sw', requestId: 'req_sw1', model: 'm1', mode: 'swipe' });
    for (let i = 0; i < 20; i++) store.appendEvent(swipeJob.taskId, 'delta', { text: `字${i}` });
    const res1 = new MockSseRes();
    store.attachResumeStream(new EventEmitter(), res1, { taskId: swipeJob.taskId, afterSeq: 0 });
    const snap1 = res1.frames().find((f) => f.event === 'snapshot');
    assert.ok(snap1, 'Expected snapshot frame on live resume');
    assert.equal(snap1.data.mode, 'swipe');

    // 2. Compaction snapshot (>480 events)
    const editJob = store.createJob({ projectId: 'p1', sessionId: 's_ed', requestId: 'req_ed1', model: 'm1', mode: 'edit_last' });
    for (let i = 0; i < 485; i++) store.appendEvent(editJob.taskId, 'delta', { text: 'a' });
    assert.equal(editJob.events[0].event, 'snapshot');
    assert.equal(editJob.events[0].payload.mode, 'edit_last');

    // 3. Interrupted job reloaded after gateway restart
    store.flushToDiskNow();
    store.shutdown();
    const restarted = createStreamJobStore(dir);
    try {
      const res3 = new MockSseRes();
      restarted.attachResumeStream(new EventEmitter(), res3, { taskId: swipeJob.taskId, afterSeq: 0 });
      const snap3 = res3.frames().find((f) => f.event === 'snapshot');
      assert.ok(snap3, 'Expected snapshot frame for interrupted job');
      assert.equal(snap3.data.mode, 'swipe');
    } finally {
      restarted.shutdown();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-8 gateway trusted-sessions mirror recovers stale non-empty owner lock cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-gw-lock-'));
  try {
    const fp = path.join(dir, 'trusted_sessions.json');
    const lockDir = path.join(dir, '.sessions.lock');
    const staleOwner = path.join(lockDir, 'owner_deadbeef12345678');
    fs.writeFileSync(fp, JSON.stringify({ sessions: { c1: { title: 'old', lastModifiedMs: 1 } } }));
    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(staleOwner, 'deadbeef12345678', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(staleOwner, oldTime, oldTime);
    fs.utimesSync(lockDir, oldTime, oldTime);

    mirrorTrustedSessionToRpPlugin('c1', { title: 'updated', lastModifiedMs: 10 }, { dataDir: dir });
    const saved = JSON.parse(fs.readFileSync(fp, 'utf8'));
    assert.equal(saved.sessions.c1.title, 'updated');
    assert.equal(fs.existsSync(lockDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-5 appendEvent ignores late events once a job reached a terminal state', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-term-guard-'));
  let now = 1_760_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const store = createStreamJobStore(dir);
  try {
    const job = store.createJob({ projectId: 'p1', sessionId: 's_term', requestId: 'req_term1', model: 'm1', mode: 'normal' });
    store.appendEvent(job.taskId, 'delta', { text: '前半' });
    now += 600_001;
    // Prune terminates the stale job with error
    assert.equal(store.getActiveTaskIdForSession('s_term'), '');
    const seqAfterError = job.seq;
    assert.equal(job.status, 'error');
    assert.equal(job.terminalEvent.event, 'error');

    // Late runner events MUST be dropped and never flip error -> done!
    assert.equal(store.appendEvent(job.taskId, 'delta', { text: '晚到片段' }), null);
    assert.equal(store.appendEvent(job.taskId, 'done', { text: '晚到完成' }), null);
    assert.equal(job.status, 'error');
    assert.equal(job.terminalEvent.event, 'error');
    assert.equal(job.seq, seqAfterError);
  } finally {
    store.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-8 gateway trusted-sessions retries acquisition if owner write hits ENOENT race', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-gw-enoent-'));
  const fp = path.join(dir, 'trusted_sessions.json');
  const lockDir = path.join(dir, '.sessions.lock');
  const realWrite = fs.writeFileSync;
  let injected = false;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (!injected && String(file).startsWith(path.join(lockDir, 'owner_'))) {
      injected = true;
      try { fs.rmdirSync(lockDir); } catch { /* ignore */ }
      throw Object.assign(new Error('ENOENT race'), { code: 'ENOENT' });
    }
    return realWrite(file, ...args);
  });
  try {
    fs.writeFileSync(fp, JSON.stringify({ sessions: { c1: { title: 'old', lastModifiedMs: 1 } } }));
    mirrorTrustedSessionToRpPlugin('c1', { title: 'after-enoent', lastModifiedMs: 10 }, { dataDir: dir });
    assert.equal(injected, true);
    assert.equal(JSON.parse(fs.readFileSync(fp, 'utf8')).sessions.c1.title, 'after-enoent');
    assert.equal(fs.existsSync(lockDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
