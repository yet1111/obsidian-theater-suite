'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, sendJson } = require('./test-sync-api.cjs');
const { createSyncService } = require('./services/sync-service.cjs');
const { createSyncRoutes } = require('./routes/sync-routes.cjs');
const { createTheaterRoutes } = require('./routes/theater-routes.cjs');
const { createTheaterViewService } = require('./services/theater-view-service.cjs');
const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');
const { createProjectArchiveLock } = require('./storage/project-archive-lock.cjs');
const { archiveSnapshot, archiveHistory } = require('./services/sync-files.cjs');
const { applySaveProposal, canonicalRev, computeSaveId, isPortableSafeRegex } = require('./services/save-core.cjs');
const { createChatTurnPersistence } = require('./services/chat-turn-persistence.cjs');
const { createAppApi } = require('./app-api.cjs');

const localSessionId = 'local_0123456789ab';
const projectId = 'proj_1';
const hash = str => crypto.createHash('sha256').update(str).digest('hex');
const richRecord = '# 剧情｜存档v2\n状态版本：v2\n\n## 1 停点\n雨\n\n## 2 关系与知情\n认识\n\n## 3 有效安排\n无\n\n## 4 历史\n- 初见\n\n## 5 末条（勿重演）\n旧对白';

async function fixture(t, classic = false) {
  const { tmpRoot, stateDir, projDir } = makeProject();
  t.after(() => fs.rmSync(tmpRoot, { force: true, recursive: true }));
  const dir = fs.realpathSync(projDir);
  if (classic) fs.unlinkSync(path.join(dir, '关系状态.json'));
  else fs.writeFileSync(path.join(dir, '剧情记录.md'), richRecord);
  const project = { id: projectId, name: '书店', path: dir, version: 2 };
  const detail = { found: true, project, projects: [project], playerName: '我', heroineName: '苏晚', sessions: [] };
  const events = [];
  const deps = { STATE: stateDir, gatewayId: 'gw_stage3', sendJson, ...require('./storage/safe-fs.cjs'),
    lifecycle: { shuttingDown: false }, relayManager: { listPublicProfiles: () => [] },
    activeStreams: new Map(), streamJobs: { getActiveTaskIdForSession: () => '' },
    findRpSidecar: async () => ({}), sidecarRequest: async () => ({ status: 200, json: detail }),
    formatTimeHHMM: () => '', rewriteImageUrl: () => '', computeAppSessionHealth: () => null,
    broadcastAppEvent: (...args) => events.push(args), ...createAppSessionsStore({ STATE: stateDir }) };
  Object.assign(deps, createProjectArchiveLock(deps), createTheaterViewService(deps), createSyncService(deps));
  t.after(deps.shutdownSync);
  const routes = { ...createSyncRoutes(deps), ...createTheaterRoutes(deps) };
  async function call(method, suffix, body) {
    const u = new URL('/__app_api/' + suffix, 'http://localhost');
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(bytes) { this.json = JSON.parse(bytes); } };
    await routes[method + ' ' + u.pathname]({ u, res, body });
    return res;
  }
  const book = (await call('GET', 'sync/manifest')).json.books[0];
  const { bookId, archetype } = book;
  const push = (sessions, archive, extras) => call('POST', 'sync/push', { schemaVersion: 1, bookId, sessions, archive, ...extras });
  return { bookId, dir, stateDir, deps, call, push, events, archetype,
    tx: path.join(stateDir, 'archive-tx', bookId), disk: () => archiveSnapshot(dir, archetype).files };
}

function session() {
  const node = (id, parentId, role, text, orderIndex, more) => ({ id, parentId, role, text, orderIndex, tsMs: 80, ...more });
  return { localSessionId, headMsgId: 'a2', title: '雨夜', createdAtMs: 1, updatedAtMs: 100, nodes: [
    node('u', '', 'user', '初稿', 0, { turnId: 'turn' }), node('a1', 'u', 'assistant', '答一', 1),
    node('u2', '', 'user', '改稿', 2, { turnId: 'turn' }),
    node('a2', 'u2', 'assistant', '答二', 3, { requestId: 'req_2' }),
    node('a0', 'u', 'assistant', '重答', 1), node('gone', 'u', 'assistant', '旧稿', 4, { tombstone: true }),
    node('save', 'u', 'assistant', '存档', 5, { kind: 'save' }), node('ooc', 'u', 'assistant', '旁白', 6, { isOoc: true }),
  ] };
}

function expectError(res, status, code) {
  assert.equal(res.status, status);
  assert.deepEqual(res.json, { ok: false, error: code, errorCode: code });
}

function tree(dir) {
  const files = {};
  for (const rel of fs.readdirSync(dir, { recursive: true }).sort()) {
    const file = path.join(dir, rel);
    files[rel] = fs.statSync(file).isFile() ? fs.readFileSync(file) : null;
  }
  return files;
}

test('父链、同槽 Swipe / edit_last 在 theater 与 bundle 一致，重推与 Mac 在线续写无损', async t => {
  const f = await fixture(t), s = session();
  const before = tree(f.dir);
  const id = 'app_' + hash(f.bookId + '\n' + localSessionId).slice(0, 12);
  const result = await f.push([s]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.json.sessions, [{ localSessionId, remoteSessionId: id, headMsgId: 'a2', nodeCount: 8 }]);
  const stored = f.deps.getAppSession(id);
  assert.equal(stored.messages.at(-1).replyToRequestId, 'req_2');
  assert.equal(fs.statSync(path.join(f.stateDir, 'app-sessions.json')).mode & 0o777, 0o600);
  const theater = await f.call('GET', 'theater?source=app&project=proj_1&sessionId=' + id);
  const bundle = await f.call('GET', 'sync/bundle?bookId=' + f.bookId);
  for (const msgs of [theater.json.messages, bundle.json.sessions.items[0].messages]) {
    assert.deepEqual(msgs.map(m => m.id), ['u2', 'a2']);
    assert.equal(msgs[1].activeVariantId, 'a2');
    assert.deepEqual(msgs[1].variants.map(v => [v.id, v.userText]), [['a0', '初稿'], ['a1', '初稿'], ['a2', '改稿']]);
  }
  assert.deepEqual((await f.push([s])).json, result.json);
  assert.deepEqual(f.deps.getAppSession(id), stored);
  stored.messages.push({ id: 'mac-u', role: 'user', text: '继续' }, { id: 'mac-a', role: 'assistant', text: '续写' });
  stored.updatedAt = 200;
  f.deps.upsertAppSession(stored);
  const older = await f.push([s]);
  assert.equal(older.json.sessions[0].headMsgId, 'mac-a');
  assert.deepEqual(f.deps.getAppSession(id).messages.map(n => n.id), ['u2', 'a2', 'mac-u', 'mac-a']);
  assert.equal((await f.push([{ ...s, headMsgId: '', nodes: [] }])).json.sessions[0].headMsgId, 'mac-a');
  assert.deepEqual(tree(f.dir), before);
});

test('整批图预检包含非活跃分支、墓碑和已有会话身份', async t => {
  const f = await fixture(t), s = session();
  const id = (await f.push([s])).json.sessions[0].remoteSessionId;
  const file = path.join(f.stateDir, 'app-sessions.json'), before = fs.readFileSync(file);
  const good = { ...s, localSessionId: 'local_111111111111' };
  const tampered = structuredClone(s);
  tampered.nodes[0].text += '!';
  expectError(await f.push([good, tampered]), 409, 'NODE_CONFLICT');
  const cycle = [{ ...s.nodes[0], id: 'x', parentId: 'y' }, { ...s.nodes[1], id: 'y', parentId: 'x' }];
  for (const headMsgId of ['x', 'a2']) {
    expectError(await f.push([good, { ...s, headMsgId, nodes: cycle }]), 400, 'INVALID_PUSH_REQUEST');
  }
  expectError(await f.push([{ ...s, nodes: [{ ...s.nodes[1], id: 'new', parentId: 'missing' }] }]), 400, 'INVALID_PUSH_REQUEST');
  expectError(await f.push([{ ...s, nodes: [{ ...s.nodes[5], tombstone: false }] }]), 409, 'NODE_CONFLICT');
  assert.deepEqual(fs.readFileSync(file), before);
  const tombstone = { ...s.nodes[3], tombstone: true };
  assert.equal((await f.push([{ ...s, nodes: [tombstone] }])).status, 200);
  assert.deepEqual(f.deps.getAppSession(id).messages.map(n => n.id), ['u2']);
  const manifest = (await f.call('GET', 'sync/manifest')).json;
  assert.equal(manifest.books[0].sessions[0].headMsgId, 'u2');
  f.deps.upsertAppSession({ ...f.deps.getAppSession(id), projectId: 'other' });
  expectError(await f.push([s]), 409, 'SESSION_CONFLICT');
});

function proposal(f, files, opId) {
  const baseRev = canonicalRev(files);
  const coveredTurns = [{ id: opId + '_u', role: 'user', text: '推门' }, { id: opId + '_a', role: 'assistant', text: '抬头' }];
  const rawEnvelope = JSON.stringify({ schemaVersion: 1, opId, baseRev, finishReason: 'stop', storyDate: '周五',
    recordPatch: { stopPoint: '书店', historyEntry: '见面 ' + opId }, ops: [], opsCount: 0 });
  const applied = applySaveProposal({ bookId: f.bookId, archetype: f.archetype, playerName: '我', heroineName: '苏晚',
    files, coveredTurns, rawModelOutput: rawEnvelope });
  assert.ok(applied.ok, applied.errorCode);
  const coveredTurnRefs = coveredTurns.map(t => t.id);
  return { files: applied.files, commit: { opId, baseRev, rawEnvelope, expectedNewRev: applied.newRev, saveId: applied.saveId,
    coveredTurns, coveredTurnRefs, coversUpToMsgId: coveredTurnRefs.at(-1) } };
}

for (const resume of [true, false]) test('v2 → v3 → v4 仓外 WAL，断点续推=' + resume, async t => {
  const f = await fixture(t), a = proposal(f, f.disk(), 'first'), b = proposal(f, a.files, 'second');
  const archive = { commits: [a.commit, b.commit], tipFiles: b.files }, initialFiles = Object.keys(tree(f.dir));
  if (resume) {
    const first = (await f.push([], { commits: [a.commit] })).json.archive;
    assert.equal(first.version, 3);
    assert.equal(first.appliedCount, 1);
  }
  const result = (await f.push([], archive)).json.archive;
  assert.deepEqual(result, { baseRev: a.commit.baseRev, phoneHeadRev: b.commit.expectedNewRev, headRev: b.commit.expectedNewRev,
    status: 'FAST_FORWARD', version: 4, appliedCount: resume ? 1 : 2, forkId: '', macFiles: {} });
  assert.deepEqual(f.disk(), b.files);
  assert.deepEqual(Object.keys(tree(f.dir)), initialFiles);
  assert.deepEqual(f.events.at(-1), ['archive_synced', { projectId, bookId: f.bookId, newRev: b.commit.expectedNewRev, newVersion: 4 }]);
  for (const c of archive.commits) {
    const receipt = JSON.parse(fs.readFileSync(path.join(f.tx, 'operations', hash(c.opId) + '.json')));
    assert.equal(receipt.sourceDevice, 'android');
    assert.equal(receipt.newRev, c.expectedNewRev);
  }
  for (const commits of [archive.commits, [a.commit]]) {
    const replayed = (await f.push([], { commits })).json.archive;
    assert.equal(replayed.status, 'ALREADY_SYNCED');
    assert.equal(replayed.appliedCount, 0);
    assert.equal(replayed.headRev, b.commit.expectedNewRev);
    assert.equal(replayed.version, 4);
  }
  const before = tree(f.dir), altered = { ...a.commit, rawEnvelope: a.commit.rawEnvelope.replace('书店', '车站') };
  expectError(await f.push([session()], { commits: [altered, b.commit] }), 409, 'OP_ID_CONFLICT');
  assert.deepEqual(tree(f.dir), before);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'app-sessions.json')));
});

test('后缀复算、连续链、覆盖消息及信封全部在首次落盘前校验', async t => {
  const f = await fixture(t), a = proposal(f, f.disk(), 'first'), b = proposal(f, a.files, 'second');
  const before = tree(f.dir), badRev = 'sha256:' + '0'.repeat(64);
  for (const [patch, status, code] of [
    [{ expectedNewRev: badRev }, 422, 'REV_MISMATCH'], [{ saveId: 'sv_0000000000000000' }, 422, 'REV_MISMATCH'],
    [{ baseRev: badRev }, 400, 'INVALID_PUSH_REQUEST'], [{ coveredTurnRefs: ['other', b.commit.coversUpToMsgId] }, 400, 'INVALID_PUSH_REQUEST'],
    [{ rawEnvelope: '{' }, 422, 'MALFORMED_ENVELOPE'], [{ rawEnvelope: b.commit.rawEnvelope.replace('"stop"', '"length"') }, 422, 'TRUNCATED_OUTPUT'],
  ]) expectError(await f.push([session()], { commits: [a.commit, { ...b.commit, ...patch }] }), status, code);
  const duplicate = { ...b.commit, opId: a.commit.opId, rawEnvelope: b.commit.rawEnvelope.replace('"second"', '"first"') };
  expectError(await f.push([session()], { commits: [a.commit, duplicate] }), 409, 'OP_ID_CONFLICT');
  for (const tipFiles of [a.files, { ...b.files, unknown: 'x' }, { 'record.md': b.files['record.md'] },
    { ...b.files, 'record.md': '汉'.repeat(175000) }]) {
    expectError(await f.push([session()], { commits: [a.commit, b.commit], tipFiles }), 400, 'INVALID_PUSH_REQUEST');
  }
  assert.deepEqual(tree(f.dir), before);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'app-sessions.json')));
  assert.ok(!fs.existsSync(f.tx));
});

for (const fromHistory of [false, true]) test('分叉双留完整字节、0600 与信息边界，历史重建=' + fromHistory, async t => {
  const f = await fixture(t, !fromHistory), base = f.disk();
  const phone = proposal(f, base, 'phone'), commits = [phone.commit];
  if (fromHistory) {
    const mac = proposal(f, base, 'mac');
    assert.equal((await f.push([], { commits: [mac.commit] })).json.archive.status, 'FAST_FORWARD');
  } else {
    fs.appendFileSync(path.join(f.dir, '剧情记录.md'), '\r\n手工修改');
    expectError(await f.push([], { commits, tipFiles: { ...phone.files, 'state.json': '{}' } }), 400, 'INVALID_PUSH_REQUEST');
  }
  const before = tree(f.dir), disk = f.disk();
  const response = await f.push([], { commits, ...(fromHistory ? {} : { tipFiles: phone.files }) });
  assert.equal(response.status, 200);
  const forkId = 'fk_' + hash([f.bookId, phone.commit.baseRev, phone.commit.expectedNewRev].join('\n')).slice(0, 16);
  assert.deepEqual(response.json.archive, { status: 'DIVERGED', baseRev: phone.commit.baseRev, phoneHeadRev: phone.commit.expectedNewRev,
    headRev: canonicalRev(disk), macFiles: disk, version: fromHistory ? 3 : 2, appliedCount: 0, forkId });
  const file = path.join(f.tx, 'forks', forkId + '.json');
  const saved = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(saved.forkFiles, phone.files);
  assert.deepEqual(saved.commits, commits);
  assert.equal(saved.macHeadRevAtPush, canonicalRev(disk));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(tree(f.dir), before);
  assert.ok(!JSON.stringify(response.json).includes(f.dir));
  assert.doesNotMatch(JSON.stringify(response.json), /projectPath|canonicalDir|apiKey|access-key/);
  fs.appendFileSync(path.join(f.dir, '剧情记录.md'), '\n正文中的路径 ' + f.dir);
  const prose = await f.push([], { commits, tipFiles: phone.files });
  assert.ok(prose.json.archive.macFiles['record.md'].includes(f.dir));
  const privateMetadata = session();
  privateMetadata.nodes[0].usage = { apiKey: crypto.randomBytes(16).toString('hex') };
  const rejected = await f.push([privateMetadata]);
  assert.equal(rejected.status, 422);
  assert.ok(!JSON.stringify(rejected.json).includes(privateMetadata.nodes[0].usage.apiKey));
});

test('回传排队使用聊天项目锁，连接中止立即出队', async t => {
  const f = await fixture(t);
  const acquire = f.deps.acquireProjectArchiveLock;
  const release = await acquire(projectId, { aborted: false }, () => {});
  let queued;
  const waiting = new Promise(resolve => { queued = resolve; });
  f.deps.acquireProjectArchiveLock = (id, state) => {
    assert.equal(id, projectId);
    return acquire(id, state, queued);
  };
  const controller = new AbortController();
  try {
    const pushing = f.deps.syncPush(null, null, { schemaVersion: 1, bookId: f.bookId, sessions: [session()] }, controller.signal);
    await waiting;
    controller.abort();
    await assert.rejects(pushing, { status: 503, code: 'PUSH_CANCELLED' });
  } finally { release(); }
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'app-sessions.json')));
});

test('仅 push 增大请求体上限，支持独立覆盖并保持 JSON 错误码', async t => {
  const f = await fixture(t);
  for (const override of [undefined, 1024]) {
    const seen = [];
    const api = createAppApi({ STATE: f.stateDir, MAX_JSON_BODY: 128, MAX_SYNC_PUSH_BODY: override, sendJson,
      readRawBody(req, max) { seen.push(max); if (Buffer.byteLength(req.raw) > max) throw Error('Body too large'); return Buffer.from(req.raw); } });
    t.after(api.shutdown);
    const limit = override || 2 * 1024 * 1024;
    for (const [suffix, raw, status] of [['push', ' '.repeat(limit + 1), 413], ['push', ' '.repeat(256) + '{', 400],
      ['relay-export/prepare', ' '.repeat(129), 413]]) {
      const res = { writeHead(code) { this.status = code; }, end() {} };
      await api.handleAppApi({ method: 'POST', raw }, res, new URL('/__app_api/sync/' + suffix, 'http://localhost'), {}, { isAuthenticated: true });
      assert.equal(res.status, status);
    }
    assert.deepEqual(seen, [limit, limit, 128]);
  }
});

test('真实 App 分发入口接收 500 节点，增量后完整投影并保留鉴权与错误契约', async t => {
  const f = await fixture(t);
  const project = { id: projectId, name: '书店', path: f.dir };
  t.mock.method(require('./local-rp-adapter.cjs'), 'handleLocalRpRequest', async () => ({
    status: 200, json: { found: true, project, projects: [project], sessions: [] } }));
  const api = createAppApi({ STATE: f.stateDir, sendJson, MAX_JSON_BODY: 128,
    readRawBody(req, limit) { assert.ok(req.raw.length <= limit); return Buffer.from(req.raw); } });
  t.after(api.shutdown);
  async function dispatch(method, endpoint, body, isAuthenticated = true) {
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(buffer) { this.json = JSON.parse(buffer); } };
    await api.handleAppApi({ method, raw: JSON.stringify(body || {}) }, res, new URL('/__app_api/' + endpoint, 'http://local'),
      null, { isAuthenticated });
    return res;
  }
  assert.equal((await dispatch('POST', 'sync/push', {}, false)).status, 401);
  assert.equal((await dispatch('GET', 'sync/push')).status, 405);
  const push = (sessions, extra) => dispatch('POST', 'sync/push', { schemaVersion: 1, bookId: f.bookId, sessions, ...extra });
  expectError(await push([], { bookId: 'bk_0000000000000000' }), 404, 'BOOK_NOT_FOUND');
  const nodes = Array.from({ length: 501 }, (_, i) => ({ id: 'n' + i, parentId: i ? 'n' + (i - 1) : '',
    role: i % 2 ? 'assistant' : 'user', text: '一行', orderIndex: i }));
  const record = { localSessionId, nodes, headMsgId: 'n500' };
  expectError(await push([record]), 400, 'INVALID_PUSH_REQUEST');
  const first = await push([{ ...record, nodes: nodes.slice(0, 500), headMsgId: 'n499' }]);
  assert.equal(first.status, 200);
  assert.equal(first.headers['Cache-Control'], 'no-store');
  assert.equal(first.json.sessions[0].nodeCount, 500);
  assert.equal((await push([{ ...record, nodes: nodes.slice(500) }])).json.sessions[0].nodeCount, 501);
  const bundle = (await dispatch('GET', 'sync/bundle?bookId=' + f.bookId)).json;
  assert.equal(bundle.sessions.items[0].messages.length, 501);
  assert.equal(bundle.sessions.items[0].messages.at(0).id, 'n0');
});

test('分叉缺少基线时可补传手机快照重试', async t => {
  const f = await fixture(t, true), phone = proposal(f, f.disk(), 'phone');
  fs.appendFileSync(path.join(f.dir, '剧情记录.md'), '\n手工修改');
  const commits = [phone.commit], before = tree(f.dir);
  expectError(await f.push([session()], { commits }), 422, 'FORK_BASE_UNAVAILABLE');
  assert.deepEqual(tree(f.dir), before);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'app-sessions.json')));
  assert.ok(!fs.existsSync(f.tx));
  const retry = await f.push([session()], { commits, tipFiles: phone.files });
  assert.equal(retry.json.archive.status, 'DIVERGED');
  assert.deepEqual(tree(f.dir), before);
});

function macReply(store, sessionId, mode, text) {
  const persistence = createChatTurnPersistence({ ...store, MAX_VARIANTS_PER_TURN: 12, sanitizeLogError: String });
  const turn = persistence.createTurnPersistence({ sessionId, mode, targetAsstId: 'a2', editUserMsgId: 'u2',
    model: 'mac', message: 'Mac 改稿', prevUserText: '改稿' });
  const saved = turn.persistAssistantTurn({ textToSave: text, engineName: 'relay' });
  assert.ok(saved.ok, saved.error);
  return saved.message;
}

async function phoneFork(t) {
  const f = await fixture(t);
  const nodes = ['u1', 'a1', 'u2', 'a2'].map((id, i, ids) => ({
    id, parentId: ids[i - 1] || '', orderIndex: i, role: i % 2 ? 'assistant' : 'user', text: '手机' + i,
  }));
  nodes[3].model = 'mobile-model';
  const phone = { ...session(), nodes, model: nodes[3].model, archived: false, recapSnapshot: '序言' };
  const base = await f.push([{ ...phone, nodes: nodes.slice(0, 2), headMsgId: 'a1' }]);
  const baseId = base.json.sessions[0].remoteSessionId;
  macReply(f.deps, baseId, 'normal', '主线续写');
  const first = await f.push([phone]);
  assert.equal(first.status, 200);
  const forkId = 'app_f_' + hash([f.bookId, localSessionId, phone.headMsgId].join('\n')).slice(0, 10);
  assert.deepEqual(first.json.sessions, [{ localSessionId, remoteSessionId: forkId, headMsgId: 'a2', nodeCount: 4 }]);
  const fork = f.deps.getAppSession(forkId);
  assert.equal(fork.messages.length, 4);
  const file = path.join(f.stateDir, 'app-sessions.json');
  return { ...f, phone, first, fork, file };
}

function continueFork(f) {
  f.fork.messages.push({ id: 'mac-user', role: 'user', text: '第五条' });
  f.deps.upsertAppSession(f.fork);
  const sixth = macReply(f.deps, f.fork.id, 'normal', '第六条');
  const saved = f.deps.getAppSession(f.fork.id);
  assert.equal(saved.messages.length, 6);
  assert.equal(saved.headMsgId, sixth.id);
  return saved;
}

test('fork retry: 4 → 6 → retry 4 acknowledges Android head while keeping all six and Mac head', async t => {
  const f = await phoneFork(t);
  const saved = continueFork(f);
  const before = f.deps.loadAppSessionsStore();
  const retry = await f.push([f.phone]);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.json.sessions, f.first.json.sessions);
  assert.equal(f.deps.getAppSession(f.fork.id).headMsgId, saved.headMsgId);
  assert.deepEqual(f.deps.loadAppSessionsStore(), before);
});

for (const [field, value] of Object.entries({ title: '修改标题', archived: true, recapSnapshot: '新摘要', model: 'other-model' })) {
  test('fork retry: do not acknowledge a changed ' + field + ' as an identical push', async t => {
    const f = await phoneFork(t);
    continueFork(f);
    const before = fs.readFileSync(f.file);
    f.events.length = 0;
    expectError(await f.push([{ ...f.phone, [field]: value }]), 409, 'SESSION_CONFLICT');
    assert.deepEqual(fs.readFileSync(f.file), before);
    assert.deepEqual(f.events, []);
  });
}

for (const edit of ['swipe', 'edit_last', 'new node', 'tombstone', 'missing prefix', 'changed order']) {
  test('fork retry: conflict preserves entire batch on ' + edit, async t => {
    const f = await phoneFork(t);
    if (edit === 'swipe' || edit === 'edit_last') {
      macReply(f.deps, f.fork.id, edit, '手机3');
    } else {
      const saved = continueFork(f);
      if (edit === 'new node') f.phone.nodes.push({ ...f.phone.nodes[3], id: 'other' });
      if (edit === 'tombstone') f.phone.nodes[2].tombstone = true;
      if (edit === 'changed order') f.phone.nodes[2].orderIndex = 8;
      if (edit === 'missing prefix') {
        saved.messages.splice(0, 2);
        f.deps.upsertAppSession(saved);
      }
    }
    const before = fs.readFileSync(f.file);
    f.events.length = 0;
    const other = { ...session(), localSessionId: 'local_111111111111' };
    expectError(await f.push([other, f.phone]), 409, 'SESSION_CONFLICT');
    assert.deepEqual(fs.readFileSync(f.file), before);
    assert.deepEqual(f.events, []);
  });
}

test('session batch: two sessions use one atomic rename and broadcast after both are readable', async t => {
  const f = await fixture(t);
  const file = path.join(f.stateDir, 'app-sessions.json');
  const rename = fs.renameSync, writes = [];
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) writes.push(Object.keys(JSON.parse(fs.readFileSync(from)).sessions).length);
    return rename(from, to);
  });
  const notices = [];
  f.deps.broadcastAppEvent = name => notices.push([name, Object.keys(f.deps.loadAppSessionsStore().sessions).length]);
  const result = await f.push([session(), { ...session(), localSessionId: 'local_111111111111' }]);
  assert.equal(result.status, 200);
  assert.deepEqual(writes, [2]);
  assert.deepEqual(notices, [['session_updated', 2]]);
});

test('session batch: failing two-session rename leaves the original file and no broadcast', async t => {
  const f = await fixture(t);
  const file = path.join(f.stateDir, 'app-sessions.json');
  f.deps.upsertAppSession({ id: 'existing', messages: [] });
  const before = fs.readFileSync(file), rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && Object.keys(JSON.parse(fs.readFileSync(from)).sessions).length === 3) throw new Error('rename failed');
    return rename(from, to);
  });
  const result = await f.push([session(), { ...session(), localSessionId: 'local_111111111111' }]);
  assert.equal(result.status, 502);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(f.events, []);
  assert.deepEqual(fs.readdirSync(f.stateDir).filter(n => n.startsWith('app-sessions.json.')), []);
});

test('在线追加回复更新晋升章节的持久化 head', async t => {
  const f = await fixture(t);
  const { remoteSessionId: id } = (await f.push([session()])).json.sessions[0];
  const reply = macReply(f.deps, id, 'normal', 'Mac 续写');
  assert.equal(f.deps.getAppSession(id).headMsgId, reply.id);
});

test('晋升章节超过 400 条仍可在线续写，普通章节保持原上限', async t => {
  const f = await fixture(t);
  const store = createAppSessionsStore({ STATE: f.stateDir, MAX_MSGS_PER_SESSION: 400 });
  const nodes = Array.from({ length: 500 }, (_, i) => ({ id: 'n' + i, parentId: i ? 'n' + (i - 1) : '',
    text: '正文', role: i % 2 ? 'assistant' : 'user', orderIndex: i }));
  const { remoteSessionId: id } = (await f.push([{ ...session(), nodes, headMsgId: 'n499' }])).json.sessions[0];
  macReply(store, id, 'normal', 'Mac 续写');
  assert.equal(store.getAppSession(id).messages.length, 501);
  assert.equal(store.getAppSession(id).messages[0].id, 'n0');
  assert.throws(() => store.upsertAppSession({ id: 'ordinary', messages: nodes, immutableNodes: [] }),
    { status: 413, code: 'SESSION_MESSAGE_LIMIT' });
  assert.equal(store.getAppSession('ordinary'), null);
});

for (const limit of [400, 2048]) test('capacity: append at boundary ' + limit + ' preserves first message', async t => {
  const f = await fixture(t);
  const store = createAppSessionsStore({ STATE: f.stateDir, MAX_MSGS_PER_SESSION: 400 });
  const messages = Array.from({ length: limit - 1 }, (_, i) => ({ id: 'n' + i, role: 'assistant', text: '正文' }));
  const id = 'app_limit';
  store.upsertAppSession({ id, projectId, messages, immutableNodes: limit === 2048 ? [messages[0]] : [] });
  store.upsertAppSession({ ...store.getAppSession(id), messages: [...messages, { id: 'last' }] });
  const before = store.getAppSession(id);
  assert.equal(before.messages.length, limit);
  assert.throws(() => store.upsertAppSession({ ...before, messages: [...before.messages, { id: 'overflow' }] }),
    { status: 413, code: 'SESSION_MESSAGE_LIMIT' });
  assert.throws(() => store.mutateAppSession(id, s => s.messages.push({ id: 'overflow' })), { code: 'SESSION_MESSAGE_LIMIT' });
  assert.deepEqual(store.getAppSession(id), before);
});

function seedSessions(f, count) {
  const sessions = Object.fromEntries(Array.from({ length: count }, (_, i) => {
    const id = 'app_seed_' + i;
    return [id, { id, projectId, updatedAt: i, messages: [] }];
  }));
  const file = path.join(f.stateDir, 'app-sessions.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions }));
  return file;
}

test('capacity: 199 to 200, reject session 201 across ordinary push, batch mutation and raw save', async t => {
  const f = await fixture(t);
  f.deps.MAX_SESSIONS_TOTAL = 200;
  Object.assign(f.deps, createAppSessionsStore({ STATE: f.stateDir, MAX_SESSIONS_TOTAL: 200 }));
  const file = seedSessions(f, 199);
  const next = { id: 'app_last', projectId, messages: [] };
  f.deps.upsertAppSession(next);
  assert.equal(Object.keys(f.deps.loadAppSessionsStore().sessions).length, 200);
  const before = fs.readFileSync(file, 'utf8');
  const pushed = await f.push([session()]);
  assert.equal(pushed.status, 409);
  assert.equal(pushed.json.errorCode, 'SESSION_LIMIT_REACHED');
  assert.equal(pushed.json.error, 'SESSION_LIMIT_REACHED');
  assert.match(pushed.json.hint, /归档/);
  const overflow = { ...next, id: 'app_new' };
  const store = f.deps.loadAppSessionsStore();
  store.sessions.app_new = overflow;
  for (const attempt of [() => f.deps.upsertAppSession(overflow), () => f.deps.saveAppSessionsStore(store),
    () => f.deps.mutateAppSessions(s => { s.sessions.app_new = overflow; })]) {
    assert.throws(attempt, { code: 'SESSION_LIMIT_REACHED', status: 409 });
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(f.events, []);
});

test('capacity: reject a mixed push before archive commit', async t => {
  const f = await fixture(t);
  const file = seedSessions(f, 200);
  const original = fs.readFileSync(file, 'utf8');
  const files = f.disk();
  const result = await f.push([session()], { commits: [proposal(f, files, 'capacity').commit] });
  assert.equal(result.status, 409);
  assert.equal(result.json.errorCode, 'SESSION_LIMIT_REACHED');
  assert.deepEqual(f.disk(), files);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('capacity: concurrent fill during generation reports capacity in terminal and broadcast', async t => {
  const f = await fixture(t);
  const id = 'app_busy', frames = [];
  const messages = Array.from({ length: 400 }, (_, i) => ({ id: 'm' + i, role: 'user', text: '内容' }));
  f.deps.upsertAppSession({ id, projectId, messages });
  const persistence = createChatTurnPersistence({ ...f.deps, sanitizeLogError: String, logChatError() {} });
  const turn = persistence.createTurnPersistence({ sessionId: id, projectId, mode: 'normal',
    emit: (...args) => frames.push(args), res: { end() {} } });
  const saved = turn.persistAssistantTurn({ textToSave: '超过容量' });
  assert.equal(turn.reportPersistenceFailure(saved, 'relay', Date.now()), true);
  assert.equal(frames[0][0], 'error');
  assert.equal(frames[0][1].errorCode, 'SESSION_MESSAGE_LIMIT');
  assert.equal(f.events.at(-1)[1].errorCode, 'SESSION_MESSAGE_LIMIT');
  assert.deepEqual(f.deps.getAppSession(id).messages, messages);
});

test('capacity: over-limit legacy data permits edit, archive, rollback and removal without clipping', async t => {
  const f = await fixture(t);
  const store = createAppSessionsStore({ STATE: f.stateDir, MAX_SESSIONS_TOTAL: 200, MAX_MSGS_PER_SESSION: 400 });
  const file = seedSessions(f, 201);
  const raw = JSON.parse(fs.readFileSync(file));
  const id = 'app_seed_0';
  raw.sessions[id].messages = Array.from({ length: 402 }, (_, i) => ({ id: 'u' + i, role: 'user', text: '原文' }));
  fs.writeFileSync(file, JSON.stringify(raw));
  store.upsertAppSession({ ...store.getAppSession(id), archived: true });
  const current = store.getAppSession(id);
  assert.equal(current?.messages.length, 402);
  assert.equal(Object.keys(store.loadAppSessionsStore().sessions).length, 201);
  store.mutateAppSession(id, s => { s.messages.at(-1).text = '改文'; });
  assert.equal(store.getAppSession(id).messages.at(-1).text, '改文');
  assert.throws(() => store.upsertAppSession({ id: 'extra', messages: [] }), { status: 409 });
  assert.throws(() => store.mutateAppSession(id, s => s.messages.push({ id: 'more' })), { status: 413 });
  assert.ok(store.rollbackOrphanUserMessage(id, 'u401'));
  assert.equal(store.getAppSession(id).messages.length, 401);
  assert.equal(store.getAppSession(id).messages[0].id, 'u0');
  store.mutateAppSessions(s => { delete s.sessions.app_seed_1; });
  assert.equal(Object.keys(store.loadAppSessionsStore().sessions).length, 200);
});

test('capacity: desktop archive commits without inserting a save marker at the message limit', async t => {
  const f = await fixture(t);
  const { createDesktopArchiveService } = require('./services/desktop-archive-service.cjs');
  const { commit } = proposal(f, f.disk(), 'fullchapter');
  const messages = [...Array.from({ length: 398 }, (_, i) => ({ id: 'm' + i, role: 'assistant', text: '正文' })),
    ...commit.coveredTurns];
  const sessionId = 'app_full';
  Object.assign(f.deps, createAppSessionsStore({ STATE: f.stateDir, MAX_MSGS_PER_SESSION: 400 }));
  f.deps.upsertAppSession({ id: sessionId, projectId, messages });
  const result = await createDesktopArchiveService(f.deps).commitDesktopArchive(null, {
    project: projectId, sessionId, rawEnvelope: commit.rawEnvelope, coveredTurns: commit.coveredTurns,
  });
  assert.equal(result.ok, true);
  assert.equal(result.saveMarkerSkipped, 'SESSION_MESSAGE_LIMIT');
  assert.equal(canonicalRev(f.disk()), commit.expectedNewRev);
  assert.deepEqual(f.deps.getAppSession(sessionId).messages, messages);
});

for (const mode of ['normal', 'swipe', 'edit_last']) test('Mac ' + mode + ' 与手机分支分别保留，重复回传幂等', async t => {
  const f = await fixture(t), s = session(), before = tree(f.dir);
  const { remoteSessionId: baseId } = (await f.push([s])).json.sessions[0];
  const reply = macReply(f.deps, baseId, mode, '答二'); // Same text isolates variant-ID detection.
  if (mode !== 'normal') assert.match(reply.activeVariantId, /^v_/);
  const base = f.deps.getAppSession(baseId);
  const node = { id: 'phone', parentId: 'a2', orderIndex: 8, role: 'user', text: '手机续写' };
  const updatedAtMs = base.updatedAt + 1;
  const pushes = [{ ...s, title: '新名', nodes: [node], headMsgId: node.id, updatedAtMs }];
  if (mode !== 'normal') pushes.unshift({ ...s, title: '新名（手机分支）', updatedAtMs });
  else pushes.push({ ...s, title: '新名', nodes: [], headMsgId: 'a1', updatedAtMs });
  for (const push of pushes) {
    const forkId = 'app_f_' + hash([f.bookId, localSessionId, push.headMsgId].join('\n')).slice(0, 10);
    const result = await f.push([push]);
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.sessions, [{ localSessionId, remoteSessionId: forkId, headMsgId: push.headMsgId,
      nodeCount: s.nodes.length + Number(push.headMsgId === 'phone') }]);
    const fork = f.deps.getAppSession(forkId);
    assert.equal(fork.title, '新名（手机分支）');
    assert.equal(fork.messages.at(-1).id, push.headMsgId);
    assert.ok(!fork.messages.some(m => m.variants?.some(v => v.id.startsWith('v_'))));
    assert.deepEqual((await f.push([push])).json, result.json);
    assert.deepEqual(f.deps.getAppSession(forkId), fork);
    assert.deepEqual(f.deps.getAppSession(baseId), base);
  }
  assert.deepEqual(tree(f.dir), before);
});

test('快进复算漂移仅对已验证快照降级，非法操作仍拒绝', async t => {
  const f = await fixture(t), disk = f.disk(), phone = proposal(f, disk, 'phone'), before = tree(f.dir);
  function pushEnvelope(change, tipFiles) {
    const envelope = JSON.parse(phone.commit.rawEnvelope);
    change(envelope);
    return f.push([], { commits: [{ ...phone.commit, rawEnvelope: JSON.stringify(envelope) }], tipFiles });
  }
  const drift = e => { e.recordPatch.arrangementsUpdate = { oldValue: '已失效', newValue: '新安排' }; };
  expectError(await pushEnvelope(drift), 422, 'OLD_VALUE_MISMATCH');
  const illegal = e => { e.ops = [{ target: 'state', op: 'set', field: 'unexpected' }]; e.opsCount = 1; };
  expectError(await pushEnvelope(illegal, phone.files), 422, 'DISALLOWED_OP_OR_FIELD');
  assert.ok(!fs.existsSync(f.tx));
  for (const change of [drift, e => { e.recordPatch.stopPoint = '不同上下文'; }]) {
    const result = await pushEnvelope(change, phone.files);
    assert.equal(result.status, 200);
    assert.equal(result.json.archive.status, 'DIVERGED');
    assert.deepEqual(result.json.archive.macFiles, disk);
    const file = path.join(f.tx, 'forks', result.json.archive.forkId + '.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).forkFiles, phone.files);
  }
  assert.deepEqual(tree(f.dir), before);
  assert.deepEqual(f.events.filter(([name]) => name === 'archive_synced'), []);
  assert.equal(f.events.length, 2);
  assert.ok(f.events.every(([name, data]) => name === 'fork_created' && data.bookId === f.bookId));
});

test('磁盘恢复到已提交操作的基线后，重推有快照则保留分叉', async t => {
  const f = await fixture(t, true), base = f.disk(), phone = proposal(f, base, 'restore');
  const commits = [phone.commit];
  assert.equal((await f.push([], { commits })).json.archive.status, 'FAST_FORWARD');
  fs.writeFileSync(path.join(f.dir, '剧情记录.md'), base['record.md']);
  expectError(await f.push([], { commits }), 409, 'EXTERNAL_CONFLICT');
  const result = await f.push([], { commits, tipFiles: phone.files });
  assert.equal(result.json.archive.status, 'DIVERGED');
  assert.deepEqual(f.disk(), base);
});

test('覆盖轮次上限 500，超限整批拒绝', async t => {
  const f = await fixture(t), p = proposal(f, f.disk(), 'many');
  async function pushCount(count) {
    const prefix = Array.from({ length: count - 2 }, (_, i) => ({ id: 'u' + i, role: 'user', text: '推门' }));
    const coveredTurns = [...prefix, ...p.commit.coveredTurns], coveredTurnRefs = coveredTurns.map(n => n.id);
    const saveId = computeSaveId(f.bookId, p.commit.baseRev, coveredTurnRefs);
    return f.push([], { commits: [{ ...p.commit, coveredTurns, coveredTurnRefs, saveId }] });
  }
  expectError(await pushCount(501), 400, 'INVALID_PUSH_REQUEST');
  assert.equal((await pushCount(500)).json.archive?.status, 'FAST_FORWARD');
});

test('最近 50 条存档历史按 createdAtMs 截取', async t => {
  const f = await fixture(t), dir = path.join(f.tx, 'history');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 51; i++) {
    const file = path.join(dir, i + '.json');
    fs.writeFileSync(file, JSON.stringify({ createdAtMs: i }));
    fs.utimesSync(file, 100 - i, 100 - i);
  }
  assert.deepEqual(archiveHistory(f.stateDir, f.dir, f.bookId).map(row => row.createdAtMs),
    Array.from({ length: 50 }, (_, i) => 50 - i));
});

test('可选分组保留前一重复量词', () => {
  for (const pattern of ['a+(b)?a+', 'a+(?:b){0,1}a+']) {
    assert.equal(isPortableSafeRegex(pattern).reason, 'adjacent_quantifier', pattern);
  }
  assert.equal(isPortableSafeRegex('a+(b)a+').ok, true);
});

test('快进第二笔写入失败，仅广播已提交前缀', async t => {
  const f = await fixture(t, true), first = proposal(f, f.disk(), 'first'), second = proposal(f, first.files, 'second');
  const rename = fs.renameSync;
  let writes = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(f.dir, '剧情记录.md') && ++writes === 2) {
      throw Object.assign(new Error('模拟磁盘空间不足'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  });
  assert.equal((await f.push([session()], { commits: [first.commit, second.commit] })).status, 502);
  assert.deepEqual(f.disk(), first.files);
  assert.deepEqual(f.events, [['archive_synced', { projectId, bookId: f.bookId, newRev: first.commit.expectedNewRev, newVersion: 3 }]]);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'app-sessions.json')));
});

test('会话随存档回传时，提交期间的 Mac 在线续写也保留', async t => {
  const f = await fixture(t), s = session();
  const { remoteSessionId: baseId } = (await f.push([s])).json.sessions[0];
  let macSession;
  f.deps.broadcastAppEvent = () => {
    macReply(f.deps, baseId, 'normal', '提交期间续写');
    macSession = f.deps.getAppSession(baseId);
  };
  const node = { id: 'phone', parentId: s.headMsgId, role: 'user', orderIndex: 8, text: '手机续写' };
  const phone = proposal(f, f.disk(), 'both');
  const result = await f.push([{ ...s, headMsgId: node.id, nodes: [node] }], { commits: [phone.commit] });
  assert.equal(result.status, 200);
  assert.deepEqual(f.deps.getAppSession(baseId), macSession);
  assert.match(result.json.sessions[0].remoteSessionId, /^app_f_/);
});

test('会话库已满时创建兄弟章节不会淘汰 Mac 原章', async t => {
  const f = await fixture(t), s = session();
  f.deps.MAX_SESSIONS_TOTAL = 1;
  Object.assign(f.deps, createAppSessionsStore({ STATE: f.stateDir, MAX_SESSIONS_TOTAL: 1, MAX_MSGS_PER_SESSION: 400 }));
  const { remoteSessionId: id } = (await f.push([s])).json.sessions[0];
  macReply(f.deps, id, 'swipe', 'Mac 改稿');
  const before = f.deps.loadAppSessionsStore().sessions;
  const rejected = await f.push([{ ...s, updatedAtMs: before[id].updatedAt + 1 }]);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.json.errorCode, 'SESSION_CONFLICT');
  assert.equal(rejected.json.error, 'SESSION_CONFLICT');
  assert.equal(rejected.json.capacityCode, 'SESSION_LIMIT_REACHED');
  assert.match(rejected.json.hint, /归档/);
  assert.deepEqual(f.deps.loadAppSessionsStore().sessions, before);
});

test('capacity: immutable node overflow retains the push code and suggests a new chapter', async t => {
  const f = await fixture(t);
  const s = session();
  const id = (await f.push([s])).json.sessions[0].remoteSessionId;
  const existing = f.deps.getAppSession(id);
  const nodes = Array.from({ length: 2048 }, (_, i) => ({
    id: 'n' + i, parentId: i ? 'n' + (i - 1) : '', role: 'user', text: '内容', orderIndex: i,
  }));
  f.deps.upsertAppSession({ ...existing, immutableNodes: nodes, messages: nodes, headMsgId: 'n2047' });
  const next = { ...nodes[0], id: 'extra', parentId: 'n2047', orderIndex: 2048 };
  const rejected = await f.push([{ ...s, nodes: [next], headMsgId: next.id }]);
  assert.equal(rejected.status, 413);
  assert.equal(rejected.json.errorCode, 'SESSION_TOO_LARGE');
  assert.equal(rejected.json.error, 'SESSION_TOO_LARGE');
  assert.match(rejected.json.hint, /新章/);
  assert.deepEqual(f.deps.getAppSession(id).messages, nodes);
});
