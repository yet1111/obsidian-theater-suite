'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');
const { createChatTurnHelpers } = require('./services/chat-turn-helpers.cjs');
const { createChatTurnPrepare } = require('./services/chat-turn-prepare.cjs');
const { createChatTurnPersistence } = require('./services/chat-turn-persistence.cjs');
const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
const { createChatOfficialEvents } = require('./services/chat-official-events.cjs');
const { createChatRoutes } = require('./routes/chat-routes.cjs');
const { archiveBatch } = require('./services/chat-official-archive.cjs');
const { createSyncService } = require('./services/sync-service.cjs');
const { buildRelayPromptPayload } = require('./relay-engine.cjs');

const sessionId = 'app_fixture', projectId = 'project_fixture';
const user = (id, text, extra) => ({ id, role: 'user', text, ...extra });
const reply = (id, text, extra) => ({ id, role: 'assistant', text, ...extra });
const story = () => [user('user_start', '我推开窗。'), reply('asst_start', '雨已经停了。')];
function batch(messages, ranges = []) {
  return archiveBatch({ sessionId, priorMessagesBeforeSend: messages, rp: {} }, ranges);
}

function fixture(t, messages = [], meta = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-ooc-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const STATE = path.join(root, 'state'), dir = path.join(root, 'book');
  fs.mkdirSync(STATE);
  fs.mkdirSync(dir);
  const project = { id: projectId, name: '测试', path: dir };
  const deps = {
    STATE, ...require('./services/app-limits.cjs'), ...require('./storage/safe-fs.cjs'),
    ...createAppSessionsStore({ STATE }), activeStreams: new Map(), lifecycle: {},
    findRpSidecar: async () => ({}), resolveProjectInfo: async () => ({ project }),
    sendJson: (_, status, body) => ({ status, body }), parseRelayModelId: () => null,
    streamJobs: { createJob: () => ({ taskId: 'tsk_test_123' }), findJob: () => null },
    broadcastAppEvent() {}, redactSecretFromText: s => s,
  };
  Object.assign(deps, createChatTurnHelpers(deps));
  deps.upsertAppSession({ id: sessionId, projectId, messages, ...meta });
  const { prepareChatTurn } = createChatTurnPrepare(deps);
  const { createTurnPersistence } = createChatTurnPersistence(deps);
  const { buildOfficialPrompt } = createChatOfficialPrompt(deps);
  const routes = createChatRoutes(deps);
  let n = 0;
  const read = () => deps.getAppSession(sessionId);
  const prepare = (message, body = {}) => prepareChatTurn({ res: {}, body: {
    sessionId, project: projectId, message, requestId: 'req_test_' + ++n, ...body,
  } }, turn => turn);
  async function send(message, textToSave, body, options) {
    const turn = await prepare(message, body);
    assert.ok(turn.mode, turn.body?.error);
    const saved = createTurnPersistence(turn).persistAssistantTurn({ engineName: 'official', textToSave, ...options });
    assert.equal(saved.ok, true, saved.error);
    return { turn, message: saved.message };
  }
  const select = (msgId, variantId) => routes['POST /__app_api/chat/swipe/select']({ body: { sessionId, msgId, variantId } });
  const status = requestId => routes['GET /__app_api/chat/request-status']({
    u: { searchParams: new URLSearchParams({ sessionId, requestId }) },
  });
  return { deps, read, prepare, send, select, status, createTurnPersistence, buildOfficialPrompt, project };
}

test('new OOC inputs are flagged before generation and survive an unmarked reply', async t => {
  const f = fixture(t);
  for (const input of [' Ooc，聊聊节奏', 'ooc', 'OOC: 好', '【OOC】嗯', '[oOc]继续',
    '（（暂停））', '((换行\n再说))', '((讨论', 'OOC 先别存档', 'OOC，存档了吗？']) {
    const turn = await f.prepare(input, { directorNotes: ['留给正戏'] });
    assert.equal(turn.isOoc, true, input);
    assert.equal(turn.isArchiveCmd, false);
    assert.equal(turn.appliedDirectorNotesCount, 0);
    assert.equal(f.read().messages.at(-1).isOoc, true);
    const out = f.createTurnPersistence(turn).persistAssistantTurn({ engineName: 'official', textToSave: '好' });
    assert.equal(out.ok, true);
    assert.equal(f.read().messages.at(-1).isOoc, true, input);
    assert.equal(out.message.kind, undefined);
  }
  assert.deepEqual(batch(f.read().messages).coveredRange.coveredTurnRefs, []);
});

test('a wrapped player aside also excludes a plain relay reply and its cache metadata', async t => {
  const f = fixture(t, story(), { relayTrimAnchorId: 'user_start' });
  const { message } = await f.send('((先停一下))', '好，停在这里。', {}, {
    engineName: 'relay', relayCacheMeta: { relayContextSuffix: '场外专用', relayLoreIds: ['aside'], relayTrimAnchorId: '' },
  });
  assert.equal(message.isOoc, true);
  const s = f.read();
  assert.equal(s.relayTrimAnchorId, 'user_start');
  assert.equal(s.messages[2].relayContextSuffix, undefined);
  const built = buildRelayPromptPayload({ canonicalProjectDir: f.project.path, session: s, message: '关窗。' });
  assert.deepEqual(built.turns.map(m => m.content), ['我推开窗。', '雨已经停了。', '关窗。']);
});

test('explicit assistant headers classify only their own new pair, not quotes or narrative parentheses', async t => {
  const f = fixture(t, story(), { cliConvId: 'story_cli' });
  for (const text of [' 【OOC】节奏偏快', '[ooc]这里暂停', 'Ooc，好的', '((先停一下))', '（（好））']) {
    await f.send('这段怎么样？', text, {}, { resolvedCliConvId: 'story_cli' });
    assert.deepEqual(f.read().messages.slice(-2).map(m => m.isOoc), [true, true], text);
  }
  const s = f.read();
  assert.deepEqual(s.messages.slice(0, 2), story());
  assert.deepEqual(batch(s.messages).coveredRange.coveredTurnRefs, ['user_start', 'asst_start']);
  const next = f.buildOfficialPrompt(await f.prepare('关窗。'));
  assert.equal(next.cliArgs.includes('--resume'), false);
  assert.match(next.effectivePrompt, /雨已经停了/);
  assert.doesNotMatch(next.effectivePrompt, /节奏偏快|这段怎么样/);
});

test('ordinary prose does not acquire OOC semantics through substrings, a bare reply or inline asides', async t => {
  const f = fixture(t);
  for (const text of ['oocytes 存档', 'oocclusion', '她说【OOC】', '“[OOC]”', '帮我存档', '说起((往事))']) {
    const { turn, message } = await f.send(text, text);
    assert.equal(turn.isOoc, false);
    assert.equal(turn.isArchiveCmd, false);
    assert.ok(!message.isOoc);
  }
  for (const text of ['存档', '((轻笑))她望过来。', '（（点头））故事继续', '((未闭合']) {
    assert.ok(!(await f.send('走吧', text)).message.isOoc);
  }
  const msgs = f.read().messages;
  assert.deepEqual(batch(msgs).coveredRange.coveredTurnRefs, msgs.map(m => m.id));
});

test('bare saves and OOC save requests are offstage from staging through full, partial and unchanged receipts', async t => {
  const f = fixture(t, story());
  for (const [text, updated, partial] of [['存档', true, false], ['归档', false, false],
    ['（（同步存档））', true, true], ['Ooc，帮我存档好吗？', true, false]]) {
    const turn = await f.prepare(text);
    assert.equal(turn.isArchiveCmd, true);
    assert.equal(f.read().messages.at(-1).isOoc, true);
    assert.equal(turn.isOoc, true);
    let confirmed = 0;
    const saved = f.createTurnPersistence(turn).persistAssistantTurn({ engineName: 'official', textToSave: '回执',
      archive: { payload: { archiveUpdated: updated, archivePartialBatch: partial, archiveOpId: 'op_stub' },
        confirm() { confirmed++; } } });
    assert.equal(saved.ok, true);
    assert.equal(confirmed, 1);
    assert.equal(saved.message.kind === 'save', updated && !partial);
    assert.deepEqual(f.read().messages.slice(-2).map(m => m.isOoc), [true, true]);
    assert.deepEqual(batch(f.read().messages).coveredRange.coveredTurnRefs, ['user_start', 'asst_start']);
  }
});

test('a completed archive CLI cannot inject an OOC request or its receipt into the next story', async t => {
  const f = fixture(t, story(), { cliConvId: 'story_before' });
  await f.send('Ooc，场外打分，然后存档', '场外回执', {}, {
    resolvedCliConvId: 'archive_context',
    archive: { payload: { archiveUpdated: true, archiveOpId: 'op_new' }, confirm() {} },
  });
  const next = f.buildOfficialPrompt(await f.prepare('关窗。'));
  assert.equal(next.cliArgs.includes('--resume'), false);
  assert.match(next.effectivePrompt, /雨已经停了/);
  assert.doesNotMatch(next.effectivePrompt, /场外打分|场外回执/);
});

test('official asides are isolated from the resumable story and keep enough context for follow-up', async t => {
  const f = fixture(t, story(), { cliConvId: 'cli_story' });
  const { turn } = await f.send('Ooc，讨论一下', '刚才过得太快', {}, { resolvedCliConvId: 'cli_aside' });
  const aside = f.buildOfficialPrompt(turn);
  assert.equal(aside.forceFreshOfficialBridge, true);
  assert.equal(aside.cliArgs.includes('--resume'), false);
  assert.match(aside.effectivePrompt, /雨已经停了/);
  const follow = await f.send('【OOC】再说一次', '放慢一点', {}, { resolvedCliConvId: 'cli_aside_two' });
  assert.match(f.buildOfficialPrompt(follow.turn).effectivePrompt, /刚才过得太快/);
  assert.equal(f.read().cliConvId, 'cli_story');
  const next = f.buildOfficialPrompt(await f.prepare('关窗。'));
  assert.deepEqual(next.cliArgs.slice(-2), ['--resume', 'cli_story']);
  assert.doesNotMatch(next.effectivePrompt, /讨论一下|刚才过得太快/);
});

test('selecting a prior version cannot resume a CLI that answered offstage later', async t => {
  const f = fixture(t);
  const original = await f.send('正文前句', '正文后句', {}, { resolvedCliConvId: 'old_story' });
  await f.send('讨论节奏', '[OOC]暂停', {}, { resolvedCliConvId: 'old_story' });
  const sw = await f.send('', '新版', { mode: 'swipe' }, { resolvedCliConvId: 'new_story' });
  assert.equal((await f.select(original.message.id, sw.message.variants[0].id)).status, 200);
  const next = f.buildOfficialPrompt(await f.prepare('继续'));
  assert.equal(next.cliArgs.includes('--resume'), false);
  assert.match(next.effectivePrompt, /正文后句/);
  assert.doesNotMatch(next.effectivePrompt, /讨论节奏|暂停|新版/);
});

test('OOC-only history cannot suppress the first story recap or leak into an archive bridge', async t => {
  const f = fixture(t, [], { recapSnapshot: '窗边的雨' });
  await f.send('【OOC】场外甲', '场外乙', {}, { resolvedCliConvId: 'cli_aside' });
  const next = f.buildOfficialPrompt((await f.send('走吧', '门开了。')).turn);
  assert.match(next.effectivePrompt, /窗边的雨/);
  assert.doesNotMatch(next.effectivePrompt, /场外甲|场外乙/);
  const archive = f.buildOfficialPrompt(await f.prepare('归档'));
  assert.doesNotMatch(archive.effectivePrompt, /场外甲|场外乙/);
});

test('edit_last refuses offstage input before writes, variant creation or stream admission', async t => {
  const f = fixture(t, story());
  const before = f.read();
  for (const message of ['存档', '归档', '((存档))', 'Ooc，聊聊', '【OOC】先别归档', '[OOC]暂停', '（（嗯））']) {
    const denied = await f.prepare(message, { mode: 'edit_last', targetUserMsgId: 'user_start' });
    assert.equal(denied.status, 400, message);
    assert.equal(denied.body.ok, false);
    assert.match(denied.body.error, /OOC|场外/);
    assert.deepEqual(f.read(), before);
  }
});

test('swipe and edit keep the prior story paired through multiple OOC turns, with reversible fingerprints', async t => {
  const f = fixture(t);
  const original = await f.send('我推开窗。', '雨停了。');
  const u = original.turn.userMsg.id, a = original.message.id;
  const ranges = [batch(f.read().messages).coveredRange];
  await f.send('【OOC】评价', '不错。');
  await f.send('((暂停))', '好。');
  const tail = f.read().messages.slice(2);
  const pending = () => batch(f.read().messages, ranges).coveredRange;
  assert.deepEqual(pending().coveredTurnRefs, []);
  assert.equal((await f.prepare('改写', { mode: 'edit_last', targetUserMsgId: tail[0].id })).status, 409);
  assert.equal((await f.prepare('', { mode: 'swipe', targetMsgId: tail.at(-1).id })).status, 409);
  const sw = await f.send('', '第二稿', { mode: 'swipe', targetMsgId: a });
  assert.equal(sw.turn.userMsg.id, u);
  assert.equal(sw.turn.message, '我推开窗。');
  const [first, second] = sw.message.variants;
  assert.deepEqual(pending().coveredTurnRefs, [a]);
  assert.equal(pending().coveredTurnFingerprints[0].variantId, second.id);
  ranges.push(pending());
  const edit = await f.send('关窗。', '第三稿', { mode: 'edit_last', targetUserMsgId: u });
  assert.equal(edit.message.id, a);
  assert.deepEqual(pending().coveredTurnRefs, [u, a]);
  ranges.push(pending());
  const pick = await f.select(a, first.id);
  assert.equal(pick.status, 200);
  assert.equal(pick.body.pairedUserMsgId, u);
  assert.equal(pick.body.pairedUserText, '我推开窗。');
  assert.equal(pick.body.text, '雨停了。');
  assert.deepEqual(pending().coveredTurnRefs, [u, a]);
  ranges.push(pending());
  assert.deepEqual(pending().coveredTurnRefs, []);
  assert.deepEqual(f.read().messages.slice(2), tail);
  for (const { turn } of [original, sw, edit]) {
    const result = await f.status(turn.requestId);
    assert.equal(result.body.userMsgId, u);
    assert.equal(result.body.assistantMsgId, a);
  }
});

test('request-status maps OOC and save replies to their actual caller, never to an orphan story user', async t => {
  const f = fixture(t, [user('user_orphan', '等等')]);
  for (const input of ['((暂停))', '【OOC】提问', '存档']) {
    const archive = input === '存档' ? { payload: { archiveUpdated: true, archiveOpId: 'op_new' }, confirm() {} } : null;
    const { turn, message } = await f.send(input, '回复', {}, { archive });
    const status = await f.status(turn.requestId);
    assert.equal(status.body.status, 'completed');
    assert.equal(status.body.assistantMsgId, message.id);
    assert.equal(status.body.userMsgId, turn.userMsg.id);
  }
  const msgs = f.read().messages;
  assert.equal(f.deps.findLastStoryIndex(msgs, 'assistant'), -1);
  assert.equal(f.deps.findLastStoryIndex(msgs, 'user'), 0);
  assert.equal((await f.prepare('', { mode: 'swipe' })).status, 400);
  const edit = await f.send('再等等。', '她点头。', { mode: 'edit_last' });
  assert.equal(f.deps.findPairedUserIndex(f.read().messages, msgs.length), 0);
  assert.deepEqual(batch(f.read().messages).coveredRange.coveredTurnRefs, ['user_orphan', edit.message.id]);
});

for (const mode of ['swipe', 'edit_last']) test(mode + ' rejects an OOC completion before changing the active pair', async t => {
  const f = fixture(t, story(), { model: 'original-model' });
  const before = f.read();
  const turn = await f.prepare('新的正文', { mode, model: 'new-model' });
  const frames = [];
  turn.emit = (name, payload) => frames.push([name, payload]);
  turn.res = { end() { this.writableEnded = true; } };
  Object.assign(turn, createChatTurnPersistence({ ...f.deps, logChatError() {} }).createTurnPersistence(turn));
  const state = { lineBuf: '', accText: '【OOC】这次不演了。', gotResult: true };
  await createChatOfficialEvents(f.deps).createOfficialEvents(turn, {}, state, Date.now()).finishTurn();
  assert.deepEqual(frames.map(([event]) => event), ['error']);
  assert.match(frames[0][1].error, /OOC|场外/);
  assert.deepEqual(f.read(), before);
  const partial = f.createTurnPersistence(turn).persistAssistantTurn({ engineName: 'relay', textToSave: '[OOC]暂停' });
  assert.equal(partial.ok, false);
  assert.deepEqual(f.read(), before);
});

test('official story completion stores an unavailable mount receipt', async t => {
  const f = fixture(t, story());
  const turn = await f.prepare('继续');
  const frames = [];
  turn.emit = (name, payload) => frames.push([name, payload]);
  turn.res = { end() { this.writableEnded = true; } };
  Object.assign(turn, f.createTurnPersistence(turn));
  const state = { lineBuf: '', accText: '她抬眼看向窗外。', gotResult: true };
  await createChatOfficialEvents(f.deps).createOfficialEvents(turn, {}, state, Date.now()).finishTurn();
  const assistant = f.read().messages.at(-1);
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.mountReceipt.channel, 'official');
  assert.equal(assistant.mountReceipt.coverage, 'unavailable');
  assert.deepEqual(assistant.mountReceipt.lore, []);
  assert.deepEqual(assistant.mountReceipt.unobservedReasons, ['official_cli_worldbook_unobserved']);
  assert.deepEqual(frames.map(([event]) => event), ['done']);
});

test('official cancelled partial stores a partial mount receipt', async t => {
  const f = fixture(t, story());
  const turn = await f.prepare('继续');
  const frames = [];
  turn.emit = (name, payload) => frames.push([name, payload]);
  turn.res = { end() { this.writableEnded = true; } };
  Object.assign(turn, f.createTurnPersistence(turn));
  const state = { lineBuf: '', accText: '她抬眼看向窗外。', gotResult: true };
  const runState = { aborted: true, child: null, killTimer: null };
  await createChatOfficialEvents(f.deps).createOfficialEvents(turn, runState, state, Date.now()).finishProcess(0);
  const assistant = f.read().messages.at(-1);
  assert.equal(assistant.mountReceipt.coverage, 'partial');
  assert.ok(assistant.mountReceipt.unobservedReasons.includes('turn_cancelled_partial'));
  assert.deepEqual(frames.map(([event]) => event), ['cancelled']);
});

test('story-only persistence strips a supplied receipt from OOC turns', async t => {
  const f = fixture(t, story());
  const turn = await f.prepare('【OOC】讨论节奏');
  const saved = f.createTurnPersistence(turn).persistAssistantTurn({
    engineName: 'official', textToSave: '好', mountReceipt: { channel: 'official', coverage: 'unavailable' },
  });
  assert.equal(saved.ok, true);
  assert.equal(f.read().messages.at(-1).mountReceipt, undefined);
});

test('a legacy unflagged OOC pair is not lazily converted into a story variant or backfilled', async t => {
  for (const [question, answer] of [['Ooc，讨论', '好的'], ['这句呢', '【OOC】暂停']]) {
    const f = fixture(t, [user('user_old', question, { isOoc: false }), reply('asst_old', answer)]);
    const before = f.read();
    for (const mode of ['edit_last', 'swipe']) {
      assert.equal((await f.prepare('走吧', { mode })).status, 409);
      assert.deepEqual(f.read(), before);
    }
  }
});

test('select cannot activate an offstage variant or its paired command', async t => {
  const pair = story();
  pair[1].activeVariantId = 'good';
  pair[1].variants = [
    { id: 'good', text: '原文', userText: '原问' }, { id: 'aside', text: '【OOC】暂停' },
    { id: 'cmd1', text: '已处理', userText: '归档' }, { id: 'cmd2', text: '回答', userText: 'Ooc，问题' },
    { id: 'flag', text: '回答', isOoc: true },
  ];
  const f = fixture(t, pair);
  for (const id of ['aside', 'cmd1', 'cmd2', 'flag']) {
    assert.equal((await f.select('asst_start', id)).status, 409);
    assert.deepEqual(f.read().messages, pair);
  }
});

test('save markers, tombstones and empty messages cannot become edit/swipe targets or bridge prose', async t => {
  const history = [...story(), reply('save_marker', '旧回执', { kind: 'save' }),
    user('deleted_user', '已删除', { tombstone: true }), reply('deleted_reply', '已删除', { tombstone: true }),
    user('empty_user', '  '), reply('empty_reply', ' ')];
  const f = fixture(t, history, { needsOfficialBridge: true });
  assert.equal(f.deps.findLastStoryIndex(history, 'assistant'), 1);
  assert.equal(f.deps.findLastStoryIndex(history, 'user'), 0);
  assert.equal((await f.prepare('', { mode: 'swipe' })).targetAsstId, 'asst_start');
  assert.equal((await f.prepare('改写', { mode: 'edit_last' })).targetAsstId, 'asst_start');
  const next = f.buildOfficialPrompt(await f.prepare('走吧'));
  assert.match(next.effectivePrompt, /雨已经停了/);
  assert.doesNotMatch(next.effectivePrompt, /旧回执|已删除/);
});

test('legacy prefix and partial receipts ignore OOC on both sides, still detect a changed story prefix', async t => {
  const f = fixture(t, story());
  await f.send('Ooc，旧场外', '旧场外回答');
  f.deps.mutateAppSession(sessionId, s => s.messages.push(reply('old_save', '旧回执', { kind: 'save' })));
  await f.send('（（新场外））', '新场外回答');
  const one = await f.send('甲'.repeat(7000), '乙'.repeat(90000));
  const messages = f.read().messages;
  const first = batch(messages).coveredRange;
  assert.equal(first.legacyAnchorId, 'old_save');
  assert.equal(first.partialBatch, true);
  assert.equal(first.remainingUnarchivedCount, 1);
  assert.deepEqual(first.coveredTurnRefs, [one.turn.userMsg.id]);
  messages[3].text = '场外内容更新';
  const second = batch(messages, [first]).coveredRange;
  assert.deepEqual(second.coveredTurnRefs, [one.message.id]);
  assert.equal(second.legacyPrefixHash, first.legacyPrefixHash);
  assert.deepEqual(batch(messages, [first, second]).coveredRange.coveredTurnRefs, []);
  messages[0].text = '正戏内容更新';
  assert.equal(batch(messages, [first, second]).coveredRange.coveredTurnRefs[0], 'user_start');
});

test('Android bundle projects booleans for both sides and keeps non-story IDs outside coverage', async t => {
  const f = fixture(t, story());
  await f.send('Ooc，场外提问', '场外回答');
  await f.send('（（暂停））', '好的');
  const project = f.project;
  fs.writeFileSync(path.join(project.path, 'GEMINI.md'), '设定');
  fs.writeFileSync(path.join(project.path, '剧情记录.md'), '停点');
  const service = createSyncService({ ...f.deps, formatTimeHHMM: () => '12:00',
    sidecarRequest: async (_, method, url) => ({ status: 200, json: url === '/api/rp'
      ? { projects: [project] } : { project, sessions: [] } }) });
  t.after(() => service.shutdownSync());
  const bundle = await service.syncBundle(null, new URLSearchParams({ project: projectId, skipAssets: '1' }));
  const { messages } = bundle.sessions.items[0];
  assert.deepEqual(messages.map(m => m.isOoc), [false, false, true, true, true, true]);
  assert.deepEqual(batch(messages).coveredRange.coveredTurnRefs, ['user_start', 'asst_start']);
});
