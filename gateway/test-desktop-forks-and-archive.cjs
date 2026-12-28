'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createAppApi } = require('./app-api.cjs');
const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');
const { ensureBookBinding } = require('./storage/book-registry.cjs');
const { canonicalRev, applySaveProposal } = require('./services/save-core.cjs');
const { archiveSnapshot } = require('./services/sync-files.cjs');
const wal = require('./storage/archive-tx-store.cjs');

const project = 'proj_test', sessionId = 'app_test', archetype = 'rich_tri_v2';
const record = '# 剧情｜存档v1\n状态版本：v1\n\n## 1 停点\n桥头\n\n## 2 关系与知情\n朋友\n\n## 3 有效安排\n无\n\n## 4 历史\n- 初见\n\n## 5 末条（勿重演）\n旧对白';
const coveredTurns = [{ id: 'user1', role: 'user', text: '开门' }, { id: 'reply1', role: 'assistant', text: '欢迎' }];
function envelope(opId, baseRev) {
  return { schemaVersion: 1, opId, baseRev, storyDate: '周一', finishReason: 'stop', opsCount: 0, ops: [],
    recordPatch: { stopPoint: '门前', historyEntry: opId + ' 相遇' } };
}

function fixture(t, extra = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phase-b-')));
  const STATE = path.join(root, 'state'), dir = path.join(root, 'book');
  fs.mkdirSync(STATE);
  fs.mkdirSync(path.join(dir, '角色智能体'), { recursive: true });
  fs.writeFileSync(path.join(dir, '剧情记录.md'), record);
  fs.writeFileSync(path.join(dir, '关系状态.json'), JSON.stringify({ state_version: 1, stage: 2 }));
  fs.writeFileSync(path.join(dir, '角色智能体/配角记忆.json'), JSON.stringify({ actors: {} }));
  const detail = { found: true, project: { id: project, path: dir, title: '书店', name: '书店' },
    heroineName: '苏晚', playerName: '我' };
  t.mock.method(require('./local-rp-adapter.cjs'), 'handleLocalRpRequest', async () => ({
    status: 200, json: { ...detail, projects: [detail.project] } }));
  const api = createAppApi({ STATE, readRawBody: async req => Buffer.from(req.raw),
    sendJson(res, status, json) { Object.assign(res, { status, json }); }, ...extra });
  t.after(() => { api.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  const { bookId } = ensureBookBinding({ stateDir: STATE, projectDir: dir, legacyProjectId: project, archetype });
  const args = { stateDir: STATE, projectDir: dir, projectId: project, bookId, archetype, playerName: '我', heroineName: '苏晚' };
  const store = createAppSessionsStore({ STATE, MAX_MSGS_PER_SESSION: 400 });
  const disk = () => archiveSnapshot(dir, archetype).files;
  async function call(method, suffix, body, authenticated = true) {
    const u = new URL('/__app_api/' + suffix, 'http://localhost'), req = new EventEmitter(), res = new EventEmitter();
    Object.assign(req, { method, raw: JSON.stringify(body ?? {}) });
    res.frames = [];
    res.writeHead = status => { res.status = status; };
    res.write = frame => { res.frames.push(frame); return true; };
    res.end = () => {};
    await api.handleAppApi(req, res, u, null, { isAuthenticated: authenticated });
    return res;
  }
  return { root, STATE, dir, args, bookId, detail, disk, store, call };
}

test('直接合并在锁内回读，通过 WAL 幂等提交；经典盘面可省略配角记忆', async t => {
  const f = fixture(t);
  const targetFiles = { 'record.md': '# 书店\r\n状态版本：v3' };
  const args = { ...f.args, archetype: 'classic_dual', targetFiles, opId: 'direct',
    expectedBaseRev: canonicalRev({ 'record.md': record }) };
  const receipt = await wal.commitDirectArchiveFiles(args);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.newVersion, 3);
  assert.equal(receipt.sourceDevice, 'mac_merge');
  assert.equal(receipt.newRev, canonicalRev(targetFiles));
  assert.deepEqual(await wal.commitDirectArchiveFiles(args), { ...receipt, replayed: true });
  assert.equal((await wal.commitDirectArchiveFiles({ ...args, targetFiles: { 'record.md': '改稿' } })).errorCode, 'OP_ID_CONFLICT');
});

test('Swipe 成功通过 SSE 通知当前章节', async t => {
  const f = fixture(t);
  f.store.upsertAppSession({ id: sessionId, projectId: project, messages: [coveredTurns[0], {
    ...coveredTurns[1], variants: [{ id: 'var1', text: '另一句' }] }] });
  const sse = await f.call('GET', 'events');
  const res = await f.call('POST', 'chat/swipe/select', { sessionId, msgId: 'reply1', variantId: 'var1' });
  assert.equal(res.status, 200);
  assert.ok(sse.frames.some(frame => frame.includes('event: session_updated') && frame.includes('swipe_select')));
});

function phoneCommit(f, files, opId) {
  const baseRev = canonicalRev(files), rawEnvelope = JSON.stringify(envelope(opId, baseRev));
  const result = applySaveProposal({ ...f.args, files, rawModelOutput: rawEnvelope, coveredTurns });
  assert.ok(result.ok, result.errorCode);
  return { files: result.files, commit: { opId, baseRev, rawEnvelope, saveId: result.saveId, expectedNewRev: result.newRev,
    coveredTurns, coveredTurnRefs: coveredTurns.map(t => t.id), coversUpToMsgId: coveredTurns.at(-1).id } };
}

function eventData(sse, name) {
  return sse.frames.filter(frame => frame.startsWith('event: ' + name + '\n')).map(frame => JSON.parse(frame.split('\n')[1].slice(6)));
}

async function diverged(t) {
  const f = fixture(t), baseFiles = f.disk(), mac = phoneCommit(f, baseFiles, 'mac_head'), phone = phoneCommit(f, baseFiles, 'phone_head');
  const receipt = await wal.commitArchiveProposal({ ...f.args, coveredTurns, rawModelOutput: mac.commit.rawEnvelope });
  assert.equal(receipt.ok, true);
  const sse = await f.call('GET', 'events');
  const body = { schemaVersion: 1, bookId: f.bookId, sessions: [{ localSessionId: 'local_1234567890ab',
    headMsgId: 'u', nodes: [{ id: 'u', parentId: '', role: 'user', text: '手机对白', orderIndex: 0 }] }],
    archive: { commits: [phone.commit] } };
  const push = await f.call('POST', 'sync/push', body);
  assert.equal(push.status, 200, JSON.stringify(push.json));
  const { forkId, status } = push.json.archive, bookId = f.bookId;
  assert.equal(status, 'DIVERGED');
  assert.deepEqual(eventData(sse, 'fork_created'), [{ projectId: project, bookId, forkId }]);
  assert.equal(eventData(sse, 'session_updated')[0].action, 'sync_push');
  const call = (suffix, query) => f.call('GET', 'desktop/forks' + suffix + '?' + new URLSearchParams(query));
  const resolve = (action, args) => f.call('POST', 'desktop/forks/resolve', {
    bookId, forkId, expectedMacRev: receipt.newRev, opId: 'resolve_' + action, action, ...args });
  return { ...f, body, baseFiles, mac, phone, forkId, sse, resolve, list: query => call('', query),
    detail: (override = {}) => call('/detail', { bookId, forkId, ...override }) };
}

test('真实 Stage 3 分叉可审阅三路档案，采纳、重放、冲突与 SSE', async t => {
  const f = await diverged(t);
  const list = (await f.list({ project, bookId: f.bookId })).json;
  assert.equal(list.totalPendingCount, 1);
  assert.equal(list.forks[0].forkId, f.forkId);
  assert.equal(list.forks[0].currentMacRev, canonicalRev(f.mac.files));
  assert.equal(list.forks[0].commitCount, 1);
  assert.equal(list.forks[0].commitsSummary[0].opId, 'phone_head');
  const detail = (await f.detail()).json;
  assert.deepEqual(detail.fork.commits, [f.phone.commit]);
  assert.deepEqual(detail.fork.forkFiles, f.phone.files);
  assert.deepEqual(detail.baseFiles, f.baseFiles);
  assert.deepEqual(detail.currentMac, { rev: list.forks[0].currentMacRev, version: 2, files: f.mac.files });
  assert.equal(detail.bookTitle, '书店');
  assert.equal(detail.heroineName, '苏晚');
  assert.doesNotMatch(JSON.stringify([list, detail]), /canonicalDir|projectPath|private\/var|"dir":/);
  assert.ok(!JSON.stringify([list, detail]).includes(f.root));
  assert.equal((await f.detail({ forkId: '../fork' })).status, 400);
  assert.equal((await f.detail({ bookId: 'bk_0000000000000000' })).status, 404);
  assert.equal((await f.detail({ forkId: 'fk_0000000000000000' })).status, 404);
  const results = await Promise.all([f.resolve('adopt_phone'), f.resolve('adopt_phone')]);
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.deepEqual(results.map(r => r.json.replayed).sort(), [false, true]);
  assert.deepEqual(f.disk(), f.phone.files);
  assert.equal(canonicalRev(f.disk()), detail.fork.phoneHeadRev);
  assert.deepEqual(eventData(f.sse, 'archive_synced'), [{ projectId: project, bookId: f.bookId,
    newRev: detail.fork.phoneHeadRev, newVersion: 2, resolvedForkId: f.forkId }]);
  assert.equal(eventData(f.sse, 'fork_resolved').length, 1);
  const conflict = await f.resolve('manual_merge');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.errorCode, 'FORK_ALREADY_RESOLVED');
  assert.equal((await f.list()).json.totalPendingCount, 0);
  assert.equal((await f.list({ includeResolved: '1' })).json.forks[0].resolution.action, 'adopt_phone');
  const tx = path.join(f.STATE, 'archive-tx', f.bookId);
  assert.equal(fs.readdirSync(path.join(tx, 'operations')).length, 2);
  const rows = fs.readdirSync(path.join(tx, 'history')).map(name => JSON.parse(fs.readFileSync(path.join(tx, 'history', name))));
  const merged = rows.find(r => r.resolvedForkId === f.forkId);
  assert.deepEqual(merged.beforeFiles, f.mac.files);
  assert.deepEqual(merged.afterFiles, f.phone.files);
  assert.deepEqual(merged.coveredTurnRefs, []);
});

test('审阅后外部改写、非法 JSON、删除配角记忆均保留既有字节和未裁决状态', async t => {
  const f = await diverged(t);
  fs.appendFileSync(path.join(f.dir, '剧情记录.md'), '\r\n手动编辑');
  const edited = f.disk(), expectedMacRev = canonicalRev(edited);
  const stale = await f.resolve('adopt_phone');
  assert.equal(stale.status, 409);
  assert.equal(stale.json.errorCode, 'EXTERNAL_CONFLICT');
  assert.deepEqual(f.disk(), edited);
  const withoutCast = { ...edited };
  delete withoutCast['cast_memory.json'];
  for (const [mergedFiles, code] of [[{ ...edited, 'state.json': '{' }, 'MALFORMED_ARCHIVE_FILES'],
    [{ ...edited, 'cast_memory.json': '[]' }, 'MALFORMED_ARCHIVE_FILES'], [withoutCast, 'DISALLOWED_OP_OR_FIELD']]) {
    const res = await f.resolve('manual_merge', { expectedMacRev, mergedFiles });
    assert.equal(res.status, 422);
    assert.equal(res.json.errorCode, code);
    assert.deepEqual(f.disk(), edited);
    assert.equal((await f.detail()).json.fork.resolution, null);
  }
  const mergedFiles = { ...edited, 'record.md': record + '\n人工合并', 'state.json': '{"state_version":5,"stage":3}' };
  const success = await f.resolve('manual_merge', { expectedMacRev, mergedFiles });
  assert.equal(success.status, 200);
  assert.equal(success.json.version, 5);
  assert.equal(success.json.headRev, canonicalRev(f.disk()));
  assert.equal(f.disk()['state.json'], JSON.stringify({ state_version: 5, stage: 3 }, null, 2));
  assert.deepEqual(fs.readdirSync(f.dir, { recursive: true }).sort(),
    ['剧情记录.md', '关系状态.json', '角色智能体', '角色智能体/配角记忆.json'].sort());
});

test('ignore 仅修改仓外分叉记录，重复裁决幂等', async t => {
  const f = await diverged(t), before = f.disk();
  assert.equal((await f.resolve('bad_action')).status, 400);
  const res = await f.resolve('ignore');
  assert.deepEqual(res.json, { ok: true, action: 'ignore', forkId: f.forkId, headRev: canonicalRev(before) });
  assert.deepEqual(f.disk(), before);
  assert.equal((await f.detail()).json.fork.resolution.status, 'ignored');
  assert.deepEqual((await f.resolve('ignore')).json, res.json);
  assert.equal(eventData(f.sse, 'archive_synced').length, 0);
  assert.equal(eventData(f.sse, 'fork_resolved').length, 1);
});

test('预演中转纠正 opsCount 一次、提交 WAL、回执去重及待归档筛选', async t => {
  const prompts = [];
  const relayManager = {
    getProfileById: () => ({ enabled: true }),
    streamRelayChat(opts) {
      assert.equal(opts.modelId, 'mock-model');
      assert.equal(opts.timeoutMs, 60_000);
      const prompt = opts.turns[0].content;
      prompts.push(prompt);
      const { template } = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"template"')));
      const output = envelope(template.opId, template.baseRev);
      if (prompts.length === 1) output.opsCount = 10;
      opts.onDone(JSON.stringify(output));
      return { abort() {} };
    }
  };
  const f = fixture(t, { relayManager, runOfficialArchiveCompletion: assert.fail });
  const bookId = f.bookId, model = 'relay:rp_0123456789ab:mock-model';
  f.store.upsertAppSession({ id: sessionId, projectId: project, model, messages: [
    { ...coveredTurns[0], id: 'old' }, { kind: 'save', role: 'assistant', text: '归档' },
    { ...coveredTurns[1], id: 'aside', isOoc: true }, { ...coveredTurns[0], id: 'already' }, ...coveredTurns ] });
  const history = path.join(f.STATE, 'archive-tx', bookId, 'history');
  fs.mkdirSync(history, { recursive: true });
  fs.writeFileSync(path.join(history, 'covered.json'), JSON.stringify({ coveredTurnRefs: ['already'], createdAtMs: 1 }));
  const before = f.disk(), messages = f.store.getAppSession(sessionId).messages;
  const sse = await f.call('GET', 'events');
  const propose = () => f.call('POST', 'desktop/archive/propose', { project, sessionId, model });
  const res = await propose();
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const preview = res.json;
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /修复.*OPS_COUNT_MISMATCH/);
  assert.deepEqual(preview.coveredTurns, [{ ...coveredTurns[0], id: 'old' }, ...coveredTurns]);
  assert.equal(preview.preview.recordBudgetBytes, 18000);
  assert.equal(preview.rawEnvelope, JSON.stringify(preview.envelope));
  assert.equal(preview.baseRev, canonicalRev(before));
  assert.deepEqual(f.disk(), before);
  assert.deepEqual(f.store.getAppSession(sessionId).messages, messages);
  const commit = () => f.call('POST', 'desktop/archive/commit', { project, sessionId, rawEnvelope: preview.rawEnvelope, coveredTurns: preview.coveredTurns });
  const result = await commit();
  assert.equal(result.status, 200);
  assert.equal(result.json.receipt.sourceDevice, 'mac');
  assert.equal(result.json.receipt.newRev, preview.expectedNewRev);
  assert.equal(canonicalRev(f.disk()), preview.expectedNewRev);
  assert.equal((await commit()).json.receipt.replayed, true);
  const saved = f.store.getAppSession(sessionId).messages.filter(m => m.opId === preview.opId);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, 'save');
  assert.equal(saved[0].text, '已同步结构化存档 v2：门前');
  assert.equal(eventData(sse, 'archive_synced')[0].newRev, preview.expectedNewRev);
  assert.equal(eventData(sse, 'session_updated')[0].action, 'archive_committed');
  const empty = await propose();
  assert.equal(empty.status, 400);
  assert.equal(empty.json.errorCode, 'NO_UNARCHIVED_TURNS');
});

test('新增接口统一鉴权，会话创建、更新后发送轻量事件', async t => {
  const f = fixture(t);
  for (const [method, endpoint] of [['GET', 'forks'], ['GET', 'forks/detail'], ['POST', 'forks/resolve'],
    ['POST', 'archive/propose'], ['POST', 'archive/commit']]) {
    assert.equal((await f.call(method, 'desktop/' + endpoint, {}, false)).status, 401);
  }
  const sse = await f.call('GET', 'events');
  const created = await f.call('POST', 'sessions/create', { project, title: '第一章' });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const id = created.json.session.id;
  assert.equal((await f.call('POST', 'sessions/update', { sessionId: id, source: 'app', title: '雨夜' })).status, 200);
  assert.deepEqual(eventData(sse, 'session_updated'), ['created', 'updated'].map(action => ({ projectId: project, sessionId: id, action })));
  assert.equal((await f.call('POST', 'desktop/archive/propose', { project: 'other', sessionId: id })).status, 404);
});

test('首次读取分叉前恢复半写 WAL，列表与详情均返回恢复后的基线', async t => {
  const f = await diverged(t);
  const args = { ...f.args, opId: 'crash',
    targetFiles: { ...f.phone.files, 'state.json': JSON.stringify({ state_version: 9, stage: 4 }) }, expectedBaseRev: canonicalRev(f.mac.files),
    beforeRenameHook(_key, i) { if (i === 1) throw Error('模拟中断'); } };
  for (const read of [async () => (await f.list()).json.forks[0].currentMacRev,
    async () => (await f.detail()).json.currentMac.rev]) {
    await assert.rejects(wal.commitDirectArchiveFiles(args), /模拟中断/);
    assert.notEqual(canonicalRev(f.disk()), args.expectedBaseRev);
    assert.equal(await read(), args.expectedBaseRev);
    assert.deepEqual(f.disk(), f.mac.files);
  }
});

test('新发现的 WAL 冲突返回 409，历史冲突允许新基线与回执重放', async t => {
  const f = await diverged(t);
  const args = { ...f.args, opId: 'first', targetFiles: f.phone.files, expectedBaseRev: canonicalRev(f.mac.files) };
  const prior = await wal.commitDirectArchiveFiles(args);
  const next = { ...args, opId: 'next', expectedBaseRev: prior.newRev, targetFiles: f.mac.files };
  await assert.rejects(wal.commitDirectArchiveFiles({ ...next,
    beforeRenameHook(_key, i) { if (i === 1) throw Error('半写'); } }), /半写/);
  fs.appendFileSync(path.join(f.dir, '关系状态.json'), '\n ');
  assert.deepEqual(await wal.commitDirectArchiveFiles(args), { ...prior, replayed: true });
  assert.equal((await wal.commitDirectArchiveFiles(next)).errorCode, 'EXTERNAL_CONFLICT');
  const refreshed = (await f.detail()).json.currentMac.rev;
  assert.equal((await f.resolve('manual_merge', { expectedMacRev: refreshed, mergedFiles: f.mac.files })).status, 200);
});

test('WAL 对已打开的剧情和 JSON 档案执行大小上限', async t => {
  const f = fixture(t), files = f.disk();
  for (const [name, limit] of [['剧情记录.md', 512], ['关系状态.json', 256], ['角色智能体/配角记忆.json', 256]]) {
    const file = path.join(f.dir, name), original = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.alloc(limit * 1024 + 1));
    await assert.rejects(wal.commitDirectArchiveFiles({ ...f.args, opId: 'bounded',
      expectedBaseRev: canonicalRev(files), targetFiles: files }), /超过读取上限/);
    fs.writeFileSync(file, original);
  }
});

test('格式化后 JSON 超过读取预算时在 WAL 和小说文件写入前拒绝提交', async t => {
  const f = fixture(t);
  const stateFile = path.join(f.dir, '关系状态.json');
  fs.writeFileSync(stateFile, JSON.stringify({ stage: 1, state_version: 1, facts: Array(40000).fill('x') }));
  const files = f.disk();
  const phone = phoneCommit(f, files, 'oversized');
  assert.ok(Buffer.byteLength(phone.files['state.json']) > 256 * 1024);
  const receipt = await wal.commitArchiveProposal({ ...f.args, coveredTurns, rawModelOutput: phone.commit.rawEnvelope });
  assert.equal(receipt.errorCode, 'ARCHIVE_FILE_TOO_LARGE');
  assert.deepEqual(f.disk(), files);
  assert.equal(fs.existsSync(path.join(f.STATE, 'archive-tx', f.bookId)), false);
});

test('sync/push 重推保留忽略裁决', async t => {
  const f = await diverged(t);
  await f.resolve('ignore');
  const before = (await f.detail()).json.fork.resolution;
  assert.equal((await f.call('POST', 'sync/push', f.body)).json.archive.status, 'DIVERGED');
  assert.deepEqual((await f.detail()).json.fork.resolution, before);
});

test('分叉行丢失 resolution 时读取并持久化原裁决', async t => {
  const f = await diverged(t), mergedFiles = f.phone.files;
  await f.resolve('manual_merge', { mergedFiles, opId: 'custom' });
  const file = path.join(f.STATE, 'archive-tx', f.bookId, 'forks', f.forkId + '.json');
  const row = JSON.parse(fs.readFileSync(file));
  const { resolution, ...unresolved } = row;
  fs.writeFileSync(file, JSON.stringify(unresolved));
  assert.equal((await f.list()).json.totalPendingCount, 0);
  assert.deepEqual((await f.detail()).json.fork.resolution, resolution);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).resolution, resolution);
  assert.equal((await f.resolve('ignore')).status, 409);
});

test('会话创建、修改与切换回复的内部错误隐藏本机路径', async () => {
  const { createChatRoutes } = require('./routes/chat-routes.cjs');
  const { createSessionRoutes } = require('./routes/session-routes.cjs');
  for (const message of ['/private/test', 'C:\\fiction', '状态异常']) {
    const fail = () => { throw Error(message); };
    const deps = { SAFE_ID_RE: /^\w+$/, activeStreams: new Map(), findRpSidecar: fail,
      loadAppSessionsStore: fail, getAppSession: fail, sendJson: (_res, status, json) => ({ status, json }) };
    const routes = { ...createChatRoutes(deps), ...createSessionRoutes(deps) };
    for (const [suffix, fallback] of [['chat/swipe/select', '切换回复版本失败'], ['sessions/create', '创建新局失败'],
      ['sessions/update', '更新会话失败']]) {
      const pathname = '/__app_api/' + suffix;
      const res = await routes['POST ' + pathname]({ u: { pathname }, body: { sessionId, msgId: 'm', variantId: 'v' } });
      assert.deepEqual(res, { status: 500, json: { ok: false, error: message === '状态异常' ? message : fallback } });
    }
  }
});

test('存档预演先恢复 WAL，跨越旧 save 从全部历史选取最早未覆盖的 200 条', async t => {
  let input;
  const f = fixture(t, { runOfficialArchiveCompletion: ({ prompt }) => {
    input = JSON.parse(prompt.split('\n').at(-1));
    return JSON.stringify(envelope(input.template.opId, input.template.baseRev));
  } });
  const before = f.disk(), phone = phoneCommit(f, before, 'crash');
  await assert.rejects(wal.commitArchiveProposal({ ...f.args, coveredTurns, rawModelOutput: phone.commit.rawEnvelope,
    beforeRenameHook(_key, i) { if (i === 1) throw Error('半写'); } }), /半写/);
  assert.notDeepEqual(f.disk(), before);
  const history = path.join(f.STATE, 'archive-tx', f.bookId, 'history');
  fs.mkdirSync(history);
  for (let i = 0; i < 51; i++) fs.writeFileSync(path.join(history, i + '.json'),
    JSON.stringify({ createdAtMs: i, coveredTurnRefs: i ? [] : ['m0'] }));
  const messages = Array.from({ length: 204 }, (_, i) => ({ ...coveredTurns[i % 2], id: 'm' + i }));
  f.store.upsertAppSession({ id: sessionId, projectId: project, messages: [...messages.slice(0, 3),
    { kind: 'save', role: 'assistant', id: 'oldsave', text: '归档' }, ...messages.slice(3)] });
  const result = await f.call('POST', 'desktop/archive/propose', { project, sessionId });
  assert.equal(result.status, 200);
  assert.deepEqual(input.files, before);
  assert.equal(result.json.baseRev, canonicalRev(before));
  assert.deepEqual(result.json.coveredTurns, messages.slice(1, 201));
});

test('提交绑定当前章节并验证消息内容与顺序，精确插入标记且允许已提交回执重放', async t => {
  const f = fixture(t);
  const save = (id, projectId, messages) => f.store.upsertAppSession({ id, projectId, messages });
  const aside = { ...coveredTurns[0], id: 'aside', isOoc: true }, next = { ...coveredTurns[0], id: 'next' };
  save(sessionId, project, [coveredTurns[0], aside, coveredTurns[1], next]);
  save('other', project, coveredTurns);
  save('foreign', 'foreign_project', coveredTurns);
  const before = f.disk(), rawEnvelope = phoneCommit(f, before, 'chapter_commit').commit.rawEnvelope;
  const commit = (patch = {}) => f.call('POST', 'desktop/archive/commit', { project, sessionId, coveredTurns, rawEnvelope, ...patch });
  for (const [id, status] of [[undefined, 400], ['', 400], ['missing', 404], ['foreign', 404]]) {
    assert.equal((await commit({ sessionId: id })).status, status);
  }
  for (const turns of [[...coveredTurns].reverse(), [{ ...coveredTurns[0], text: '改写' }, coveredTurns[1]],
    [{ ...coveredTurns[0], role: 'assistant' }, coveredTurns[1]], [aside, coveredTurns[1]], [coveredTurns[0], ...coveredTurns]]) {
    assert.equal((await commit({ coveredTurns: turns })).json.errorCode, 'CHAPTER_TURNS_CHANGED');
    assert.deepEqual(f.disk(), before);
  }
  const submitted = await commit();
  assert.equal(submitted.status, 200);
  const messages = f.store.getAppSession(sessionId).messages;
  assert.deepEqual(messages.map(m => m.kind === 'save' ? 'save' : m.id), ['user1', 'aside', 'reply1', 'save', 'next']);
  save(sessionId, project, messages.map(m => m.id === 'reply1' ? { ...m, text: '后来编辑' } : m));
  assert.equal((await commit()).json.receipt.replayed, true);
  assert.equal((await commit({ sessionId: 'other' })).status, 409);
  assert.equal(f.store.getAppSession('other').messages.length, 2);
});

test('官方预演子进程在空临时目录仅通过 stdin 接收对白，成功和异常退出均清理', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agyBin = path.join(root, 'fake-agy'), observed = path.join(root, 'observed');
  fs.writeFileSync(agyBin, '#!' + process.execPath + '\n' + `
    const fs = require('node:fs'), path = require('node:path');
    const args = process.argv.slice(2), cwd = process.cwd(), entries = fs.readdirSync('.');
    const input = JSON.parse(fs.readFileSync(0, 'utf8').split('\\n').at(-1));
    fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ args, cwd, entries, turns: input.coveredTurns }));
    fs.writeFileSync('scratch', 'fixture');
    if (fs.existsSync(path.join(__dirname, 'fail'))) process.exit(1);
    const result = { ...input.template, storyDate: '周一', recordPatch: { stopPoint: '门前', historyEntry: '相遇' } };
    console.log(JSON.stringify({ event: 'result', result: { response: JSON.stringify(result) } }));
  `, { mode: 0o700 });
  const f = fixture(t, { agyBin });
  f.store.upsertAppSession({ id: sessionId, projectId: project, messages: coveredTurns });
  for (const status of [200, 502]) {
    if (status === 502) fs.writeFileSync(path.join(root, 'fail'), 'yes');
    assert.equal((await f.call('POST', 'desktop/archive/propose', { project, sessionId })).status, status);
    const { args, cwd, entries, turns } = JSON.parse(fs.readFileSync(observed));
    assert.deepEqual(entries, []);
    assert.equal(path.dirname(cwd), fs.realpathSync(os.tmpdir()));
    assert.equal(fs.existsSync(cwd), false);
    assert.deepEqual(turns, coveredTurns);
    assert.equal(args.length, 9);
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).permissions.deny,
      ['read_file', 'list_dir', 'grep_search', 'find_by_name', 'run_command', 'write_file', 'edit_file']);
  }
});
