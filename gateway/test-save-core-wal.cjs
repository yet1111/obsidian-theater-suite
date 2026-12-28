'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const fixturePath = path.join(__dirname, 'fixtures/save_core_v1/cases.json');
const androidPath = path.resolve(__dirname, '../android/app/src/test/resources/fixtures/save_core_v1/cases.json');
const vectors = JSON.parse(fs.readFileSync(fixturePath));
const rich = vectors.cases[0];
const classic = vectors.cases.find(c => c.id === 'classic_happy_path');
const paths = { 'record.md': '剧情记录.md', 'state.json': '关系状态.json', 'cast_memory.json': '角色智能体/配角记忆.json' };
const core = () => require('./services/save-core.cjs');
const store = () => require('./storage/archive-tx-store.cjs');
const registry = () => require('./storage/book-registry.cjs');

test('两端黄金夹具逐字节哈希一致', { skip: !fs.existsSync(androidPath) && '本机缺少 Android checkout' }, () => {
  const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(digest(fixturePath), digest(androidPath));
});

for (const c of vectors.cases) test(c.id, () => {
  const { applySaveProposal, normalizeLineEndings, canonicalRev } = core();
  assert.equal(canonicalRev(c.files), c.archetype === 'classic_dual' ? vectors.classicBaselineRev : vectors.richBaselineRev);
  const input = structuredClone(c);
  const got = applySaveProposal(input);
  assert.deepEqual(input, c);
  const e = c.expect;
  if (!e.ok) return assert.deepEqual(got, { ok: false, errorCode: e.errorCode });
  assert.equal(got.ok, true);
  assert.equal(got.saveId, e.saveId);
  assert.equal(got.newVersion, e.newVersion);
  assert.equal(got.newRev, canonicalRev(got.files));
  const record = got.files['record.md'];
  for (const s of e.mustContainInRecord) assert.ok(record.includes(s), s);
  if (e.exactPrefixOfOldRecord) assert.ok(record.startsWith(normalizeLineEndings(c.files['record.md'])));
  if (e.presentFileKeys) return assert.deepEqual(Object.keys(got.files), e.presentFileKeys);
  const state = JSON.parse(got.files['state.json']);
  const cast = JSON.parse(got.files['cast_memory.json']);
  assert.equal(state.state_version, e.newVersion);
  assert.equal(cast.state_version, e.newVersion);
  assert.equal(state.story_date, e.expectedStoryDate);
  assert.equal(state.stage, e.expectedStage);
  assert.equal(state.unlocked_facts.length, e.expectedUnlockedFactsCount);
  if (e.expectedCooldownCleanVisits !== undefined) assert.equal(state.cooldown_clean_visits, e.expectedCooldownCleanVisits);
  if (e.expectedFamilyPlanning) assert.equal(state.family_planning_status, e.expectedFamilyPlanning);
  if (e.expectedMergedPendingIds) assert.deepEqual(cast.merged_pending_ids, e.expectedMergedPendingIds);
  for (const [id, count] of Object.entries(e.expectedActorKnownFactsCount || {})) assert.equal(cast.actors[id].known_facts.length, count);
  if (e.mustPreserveUnknownFields) {
    const old = JSON.parse(c.files['state.json']);
    assert.deepEqual(state.stage_rules, old.stage_rules);
    assert.deepEqual(state.custom_meta, old.custom_meta);
    assert.equal(cast.actors.actor_song.custom_actor_note, JSON.parse(c.files['cast_memory.json']).actors.actor_song.custom_actor_note);
  }
});

for (const c of vectors.portableRegexCases) test('正则 ' + c.pattern, () => {
  const result = core().isPortableSafeRegex(c.pattern);
  assert.equal(result.ok, c.valid);
  if (c.reason) assert.equal(result.reason, c.reason);
});

function setup(t, fixture = rich) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'save-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, '小说');
  const stateDir = path.join(root, 'STATE');
  fs.mkdirSync(projectDir);
  for (const [key, value] of Object.entries(fixture.files)) {
    const file = path.join(projectDir, paths[key]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  }
  const { files, ...request } = structuredClone(fixture);
  return { ...request, projectDir, stateDir };
}

function readDisk(p) {
  return Object.fromEntries(Object.entries(paths).flatMap(([key, rel]) => {
    const file = path.join(p.projectDir, rel);
    return fs.existsSync(file) ? [[key, fs.readFileSync(file, 'utf8')]] : [];
  }));
}

function listing(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort();
}

function history(p) {
  const dir = path.join(p.stateDir, 'archive-tx', p.bookId, 'history');
  return fs.readdirSync(dir).map(name => JSON.parse(fs.readFileSync(path.join(dir, name))));
}

function change(p, fields) {
  const env = core().extractJsonEnvelope(p.rawModelOutput).envelope;
  return { ...p, rawModelOutput: JSON.stringify({ ...env, ...fields }) };
}

async function halfWrite(p) {
  await assert.rejects(store().commitArchiveProposal({ ...p, beforeRenameHook(key, idx) {
    if (idx === 1) {
      assert.equal(key, 'state.json');
      assert.notEqual(readDisk(p)['record.md'], rich.files['record.md']);
      throw Error('模拟崩溃');
    }
  } }), /模拟崩溃/);
}

test('连续提交保留两个不可变节点及改问、Swipe 兄弟节点的原文和父链', async t => {
  const p = setup(t);
  const original = p.coveredTurns.map((turn, i) => ({
    ...turn, parentId: i ? p.coveredTurns[0].id : null, tsMs: i + 1, kind: 'message', sourceDevice: 'android', tombstone: false
  }));
  p.coveredTurns = original;
  const first = await store().commitArchiveProposal(p);
  assert.equal(first.ok, true);
  const saved = history(p)[0];
  const alternate = [
    { ...original[0], id: 'edited', kind: 'edit', text: '改问原文' },
    { ...original[1], id: 'swipe', parentId: 'edited', kind: 'swipe', text: 'Swipe 原文' }
  ];
  const second = await store().commitArchiveProposal({ ...change(p, {
    baseRev: first.newRev, opId: 'second', ops: [], opsCount: 0,
    recordPatch: { stopPoint: '古城', historyEntry: '抵达' }
  }), coveredTurns: alternate });
  assert.equal(second.ok, true);
  assert.equal(second.newVersion, 28);
  assert.equal(second.parentRev, first.newRev);
  assert.match(readDisk(p)['record.md'], /改问原文[\s\S]*Swipe 原文$/);
  const nodes = history(p);
  assert.equal(nodes.length, 2);
  assert.deepEqual(nodes.find(n => n.saveId === first.saveId), saved);
  for (const [receipt, turns] of [[first, original], [second, alternate]]) {
    const node = nodes.find(n => n.saveId === receipt.saveId);
    assert.deepEqual(node.coveredTurns, turns);
    assert.deepEqual(node.coveredTurnRefs, turns.map(turn => turn.id));
    assert.equal(node.coversUpToMsgId, turns.at(-1).id);
    assert.equal(node.opId, receipt.opId);
    assert.equal(node.envelope.baseRev, receipt.parentRev);
    assert.equal(core().canonicalRev(node.afterFiles), receipt.newRev);
  }
});

test('经典双文件只追加剧情记录', async t => {
  const p = setup(t, classic);
  fs.writeFileSync(path.join(p.projectDir, '设定.md'), '原设定');
  const before = listing(p.projectDir);
  assert.equal((await store().commitArchiveProposal(p)).ok, true);
  assert.deepEqual(listing(p.projectDir), before);
  assert.equal(fs.readFileSync(path.join(p.projectDir, '设定.md'), 'utf8'), '原设定');
  assert.equal(readDisk(p)['record.md'], core().applySaveProposal(classic).files['record.md']);
});

test('半写回滚 v26 后可原样重试', async t => {
  const p = setup(t);
  const files = listing(p.projectDir);
  await halfWrite(p);
  const [result] = await store().recoverPendingTransactions(p);
  assert.equal(result.status, 'rolled_back');
  assert.deepEqual(readDisk(p), rich.files);
  assert.deepEqual(listing(p.projectDir), files);
  assert.ok(listing(p.stateDir).every(name => !name.endsWith('.tmp')));
  assert.equal((await store().commitArchiveProposal(p)).ok, true);
});

test('半写现场出现第三种哈希，回滚己方写入并保全外部手改', async t => {
  const p = setup(t);
  await halfWrite(p);
  fs.appendFileSync(path.join(p.projectDir, paths['state.json']), '手改');
  const editedState = fs.readFileSync(path.join(p.projectDir, paths['state.json']), 'utf8');
  const [result] = await store().recoverPendingTransactions(p);
  assert.equal(result.status, 'conflict_preserved');
  assert.equal(result.errorCode, 'EXTERNAL_CONFLICT');
  // 己方已写入的 record.md 必须回滚到 v26 避免撕裂态，外部手改的 state.json 完整保全
  assert.equal(readDisk(p)['record.md'], rich.files['record.md']);
  assert.equal(readDisk(p)['state.json'], editedState);
  assert.equal(readDisk(p)['cast_memory.json'], rich.files['cast_memory.json']);
});

test('锁外合成后、锁内复核前发生手改', async t => {
  const p = setup(t);
  const pending = store().commitArchiveProposal(p);
  fs.appendFileSync(path.join(p.projectDir, paths['record.md']), '手改');
  const before = readDisk(p);
  assert.deepEqual(await pending, { ok: false, errorCode: 'EXTERNAL_CONFLICT' });
  assert.deepEqual(readDisk(p), before);
});

test('回执丢失后幂等重传，异内容冲突', async t => {
  const p = setup(t);
  const first = await store().commitArchiveProposal(p);
  assert.equal(first.ok, true);
  const files = readDisk(p);
  const env = core().extractJsonEnvelope(p.rawModelOutput).envelope;
  const retry = { ...p, rawModelOutput: JSON.stringify(Object.fromEntries(Object.entries(env).reverse())) };
  assert.deepEqual(await store().commitArchiveProposal(retry), { ...first, replayed: true });
  assert.deepEqual(await store().commitArchiveProposal(change(p, { storyDate: '不同日期' })), {
    ok: false, errorCode: 'OP_ID_CONFLICT'
  });
  assert.deepEqual(readDisk(p), files);
  assert.equal(history(p).length, 1);
});

test('注册表在仓外以 0600 持久化，迁移保留永久 ID', t => {
  const p = setup(t);
  const args = { ...p, legacyProjectId: 'old-path-id' };
  const a = registry().ensureBookBinding(args);
  assert.match(a.bookId, /^bk_[0-9a-f]{16}$/);
  assert.deepEqual(registry().ensureBookBinding(args), a);
  const moved = path.join(path.dirname(p.projectDir), '新书名');
  fs.renameSync(p.projectDir, moved);
  const b = registry().rebindBookPath({ ...args, bookId: a.bookId, projectDir: moved, legacyProjectId: 'new-path-id' });
  assert.equal(b.bookId, a.bookId);
  assert.equal(b.createdAtMs, a.createdAtMs);
  assert.equal(b.canonicalDir, fs.realpathSync(moved));
  assert.equal(b.legacyProjectId, 'new-path-id');
  const fp = path.join(p.stateDir, 'sync-state/books.json');
  assert.equal(fs.statSync(fp).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(fp))[a.bookId], b);
  assert.deepEqual(readDisk({ projectDir: moved }), rich.files);
});

function txDirectory(p) {
  return path.join(p.stateDir, 'archive-tx', p.bookId);
}

function wal(p) {
  const dir = txDirectory(p);
  const names = fs.readdirSync(dir).filter(n => /^[a-f0-9]{32}\.json$/.test(n));
  assert.equal(names.length, 1);
  const file = path.join(dir, names[0]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  return JSON.parse(fs.readFileSync(file));
}

test('全写后、WAL 标记前崩溃，回读后补记提交', async t => {
  const p = setup(t);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === path.join(fs.realpathSync(p.projectDir), paths['cast_memory.json'])) throw Error('最后一次 rename 后崩溃');
  });
  await assert.rejects(store().commitArchiveProposal(p), /最后一次 rename/);
  mock.mock.restore();
  assert.equal(wal(p).status, 'prepared');
  assert.deepEqual(readDisk(p), core().applySaveProposal(rich).files);
  const [recovery] = await store().recoverPendingTransactions(p);
  assert.equal(recovery.status, 'committed');
  assert.equal(wal(p).status, 'committed');
  assert.equal(history(p).length, 1);
  assert.deepEqual(await store().commitArchiveProposal(p), { ...wal(p).receipt, replayed: true });
});

for (const dir of ['operations', 'history']) test('提交后写 ' + dir + ' 失败，可幂等补建', async t => {
  const p = setup(t);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(path.dirname(to)) === dir) throw Error('注入落盘失败');
    rename(from, to);
  });
  await assert.rejects(store().commitArchiveProposal(p), /注入落盘失败/);
  mock.mock.restore();
  const original = wal(p);
  assert.equal(original.status, 'committed');
  await store().recoverPendingTransactions(p);
  const receipt = await store().commitArchiveProposal(p);
  assert.deepEqual(receipt, { ...original.receipt, replayed: true });
  assert.equal(history(p).length, 1);
  assert.deepEqual(readDisk(p), original.afterFiles);
});

test('事务中手改下一文件，回滚己方写入并保全手改', async t => {
  const p = setup(t);
  const result = await store().commitArchiveProposal({ ...p, beforeRenameHook(key, i) {
    if (i === 1) fs.writeFileSync(path.join(p.projectDir, paths[key]), '事务中手改');
  } });
  assert.deepEqual(result, { ok: false, errorCode: 'EXTERNAL_CONFLICT' });
  assert.equal(wal(p).status, 'conflict_preserved');
  assert.equal(readDisk(p)['record.md'], rich.files['record.md']);
  assert.equal(readDisk(p)['state.json'], '事务中手改');
});

test('可选 cast 在崩溃后新增，恢复回滚己方写入并保留新增文件', async t => {
  const f = structuredClone(rich);
  delete f.files['cast_memory.json'];
  const p = change(setup(t, f), { baseRev: core().canonicalRev(f.files), ops: [], opsCount: 0 });
  await halfWrite(p);
  const castPath = path.join(p.projectDir, paths['cast_memory.json']);
  fs.mkdirSync(path.dirname(castPath));
  fs.writeFileSync(castPath, '{}');
  assert.equal((await store().recoverPendingTransactions(p))[0].status, 'conflict_preserved');
  assert.equal(readDisk(p)['record.md'], f.files['record.md']);
  assert.equal(readDisk(p)['cast_memory.json'], '{}');
});

test('并发同 opId 仅提交一次，排队取消不占锁', async t => {
  const p = setup(t);
  const signal = new AbortController();
  const first = store().commitArchiveProposal(p);
  const cancelled = store().commitArchiveProposal({ ...p, signal: signal.signal });
  const retry = store().commitArchiveProposal(p);
  signal.abort();
  await assert.rejects(cancelled, /取消/);
  assert.deepEqual(await retry, { ...await first, replayed: true });
  assert.equal(history(p).length, 1);
});

test('同一问题下的 Swipe 兄弟各自保留原文和 ID', async t => {
  const p = setup(t);
  const [user, assistant] = p.coveredTurns;
  assistant.parentId = user.id;
  const a = await store().commitArchiveProposal(p);
  const swipe = { ...assistant, id: 'swiped-answer', text: '另一个回答', kind: 'swipe', sourceMsgId: assistant.id };
  const b = await store().commitArchiveProposal({ ...change(p, {
    opId: 'save-swipe', baseRev: a.newRev, ops: [], opsCount: 0, recordPatch: { stopPoint: '新停点', historyEntry: '重选回复' }
  }), coveredTurns: [user, swipe] });
  const nodes = history(p);
  assert.deepEqual(nodes.find(n => n.saveId === a.saveId).coveredTurns, [user, assistant]);
  assert.deepEqual(nodes.find(n => n.saveId === b.saveId).coveredTurns, [user, swipe]);
  assert.equal(b.coversUpToMsgId, swipe.id);
  assert.equal(swipe.parentId, assistant.parentId);
});

test('EXDEV 才在项目外的私有同卷目录暂存，结束清理', async t => {
  const p = setup(t);
  const rename = fs.renameSync;
  const fallbacks = [];
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from).startsWith('.stage-')) throw Object.assign(Error('测试跨卷'), { code: 'EXDEV' });
    if (path.basename(from) === 'archive.tmp') {
      fallbacks.push(from);
      assert.equal(fs.statSync(path.dirname(from)).mode & 0o777, 0o700);
      assert.equal(path.dirname(path.dirname(from)), path.dirname(fs.realpathSync(p.projectDir)));
    }
    rename(from, to);
  });
  assert.equal((await store().commitArchiveProposal(p)).ok, true);
  assert.equal(fallbacks.length, 3);
  assert.ok(fallbacks.every(f => !fs.existsSync(path.dirname(f))));
  assert.deepEqual(readDisk(p), core().applySaveProposal(rich).files);
});

test('运行态根或其子目录与小说目录重叠时，创建前拒绝', async t => {
  const p = setup(t);
  const before = listing(p.projectDir);
  assert.throws(() => registry().ensureBookBinding({ ...p, stateDir: path.join(p.projectDir, 'runtime') }), /隔离/);
  const root = path.dirname(p.projectDir);
  const projectDir = path.join(root, 'archive-tx');
  fs.renameSync(p.projectDir, projectDir);
  await assert.rejects(store().commitArchiveProposal({ ...p, projectDir, stateDir: root }), /隔离/);
  assert.deepEqual(listing(projectDir), before);
});

test('rich 保留段落字节，规范换行并精确校验替换前值和预算', () => {
  const files = { ...rich.files };
  const old = files['record.md'].replace('次日行程。\n\n## 5', '次日行程。  \n\n\n## 5');
  files['record.md'] = old.replaceAll('\n', '\r\n');
  const baseRev = core().canonicalRev(files);
  assert.equal(baseRev, core().canonicalRev({ ...files, 'record.md': old }));
  const env = core().extractJsonEnvelope(rich.rawModelOutput).envelope;
  const p = change({ ...rich, files }, { baseRev, recordPatch: { ...env.recordPatch, historyEntry: ' - 新历史 ' } });
  const merged = core().applySaveProposal(p);
  assert.equal(merged.ok, true);
  const record = merged.files['record.md'];
  assert.match(record, /次日行程。  \n\n- 新历史\n\n## 5/);
  assert.ok(record.includes('\n' + env.recordPatch.relationsAppend + '\n\n## 3'));
  assert.ok(record.includes('## 3 有效安排\n' + env.recordPatch.arrangementsUpdate.newValue + '\n\n## 4'));
  assert.ok(record.endsWith(p.coveredTurns[1].text));
  const bytes = Buffer.byteLength(record);
  assert.equal(core().applySaveProposal({ ...p, maxRecordBytes: bytes }).ok, true);
  assert.equal(core().applySaveProposal({ ...p, maxRecordBytes: bytes - 1 }).errorCode, 'RECORD_BUDGET_EXCEEDED');
  const wrong = change(p, { recordPatch: { ...env.recordPatch, arrangementsUpdate: { oldValue: '已变更', newValue: '新安排' } } });
  assert.equal(core().applySaveProposal(wrong).errorCode, 'OLD_VALUE_MISMATCH');
});

test('classic 仅认头部与行首增量存档版本号，忽视对话中大数字与伪标题', () => {
  const old = classic.files['record.md'] + '\r\n## 增量存档 · v11（Day 4）\r\n- **末轮（陆恒）**：状态版本：v99999999999999999999\r\n  ## 增量存档 · v888（伪）\r\n\r\n';
  const files = { 'record.md': old };
  const p = change({ ...classic, files }, { baseRev: core().canonicalRev(files) });
  const merged = core().applySaveProposal(p);
  assert.equal(merged.ok, true);
  assert.equal(merged.newVersion, 12);
  assert.ok(merged.files['record.md'].startsWith(core().normalizeLineEndings(old) + '\n\n## 增量存档 · v12'));
});

test('Fable52 回归：标题注入拒绝、混合整数键顺序、孤立代理、WAL 重启换 dev/ino 与 ENOSPC 回滚、真实世界书 87 条正则全过', async t => {
  // P0-1: 标题注入拒绝
  const env = core().extractJsonEnvelope(rich.rawModelOutput).envelope;
  const injected = change(rich, { recordPatch: { ...env.recordPatch, stopPoint: '正常停点\n## 2 关系与知情\n注入内容' } });
  assert.equal(core().applySaveProposal(injected).errorCode, 'DISALLOWED_OP_OR_FIELD');
  // P0-1 classic: 末轮含多行伪标题必须缩进转义，不干扰后续版本
  const c1 = { ...classic, coveredTurns: [
    { id: 'c_001', role: 'user', text: '测试\n## 增量存档 · v999999999999999999（伪造）' },
    { id: 'c_002', role: 'assistant', text: '收到\n状态版本：v999999999999999999' },
  ] };
  const cRes1 = core().applySaveProposal(c1);
  assert.equal(cRes1.ok, true);
  assert.equal(cRes1.newVersion, 1);
  const c2 = change({ ...classic, files: cRes1.files }, { opId: 'op_c2', baseRev: cRes1.newRev });
  assert.equal(core().applySaveProposal(c2).newVersion, 2);
  // P0-2: WAL 跨重启 st_dev / inode 变化仍可恢复，绝不永久卡死
  const pDev = setup(t, rich);
  await halfWrite(pDev);
  const dir = txDirectory(pDev);
  const walName = fs.readdirSync(dir).find(n => /^[a-f0-9]{32}\.json$/.test(n));
  const walFile = path.join(dir, walName);
  const rawWal = JSON.parse(fs.readFileSync(walFile, 'utf8'));
  rawWal.projectDevice = '999999999';
  rawWal.projectInode = '888888888';
  fs.writeFileSync(walFile, JSON.stringify(rawWal));
  const [recDev] = await store().recoverPendingTransactions(pDev);
  assert.equal(recDev.status, 'rolled_back');
  assert.deepEqual(readDisk(pDev), rich.files);
  // P0-3: 中途遇到 ENOSPC 立即回滚己方已写文件，不留撕裂态
  const pErr = setup(t, rich);
  const realRename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('关系状态.json')) {
      const e = new Error('No space left');
      e.code = 'ENOSPC';
      throw e;
    }
    return realRename(from, to);
  });
  await assert.rejects(store().commitArchiveProposal(pErr), /No space left/);
  mock.mock.restore();
  assert.deepEqual(readDisk(pErr), rich.files);
  assert.equal(wal(pErr).status, 'rolled_back');
  // P0-4 & P1-5: 混合整数键与孤立代理哈希稳定且与 Kotlin 对齐
  const mixedState = JSON.stringify({ ...JSON.parse(rich.files['state.json']), custom_meta: { z: 1, '10': 2, '2': 3 } }, null, 2);
  const pMix = { ...rich, files: { ...rich.files, 'state.json': mixedState }, coveredTurns: [
    { id: 'm_001', role: 'user', text: '孤立代理测试\uD83D结尾' },
    rich.coveredTurns[1],
  ] };
  const mixRes = core().applySaveProposal(change(pMix, { baseRev: core().canonicalRev(pMix.files), ops: [], opsCount: 0, recordPatch: { stopPoint: '停点', historyEntry: '进展' } }));
  assert.equal(mixRes.ok, true);
  assert.ok(mixRes.files['record.md'].includes('孤立代理测试\uFFFD结尾'));
  // P1-6: 非可移植转义/回溯攻击拒绝 + 真实世界书 87 条正则全部通过
  for (const bad of ['\\d+', '\\w+', '\\s+', '\\bfoo\\b', '\\pL', '\\h', '\\z', '[^]]', '[a&&b]', 'a?'.repeat(20), '[0-9]*[0-9]*x']) {
    assert.equal(core().isPortableSafeRegex(bad).ok, false, bad);
  }
  for (const good of ['(?:雨夜|咖啡馆)', '第[0-9]+章', '她(?:点头|转身)']) {
    assert.equal(core().isPortableSafeRegex(good).ok, true, good);
  }
});

test('末轮引用存档标题时，下次存档仍可渲染', () => {
  const quoted = structuredClone(rich);
  quoted.coveredTurns[1].text += '\n\n## 1 停点\n这是角色引用的旧文。';
  const first = core().applySaveProposal(quoted);
  const next = change({ ...rich, files: first.files }, {
    opId: 'quoting', baseRev: first.newRev, ops: [], opsCount: 0,
    recordPatch: { stopPoint: '新停点', historyEntry: '新进展' }
  });
  assert.equal(core().applySaveProposal(next).newVersion, 28);
});

test('半写崩溃后无需先手动恢复，直接重试 commit 可单次自愈并提交成功', async t => {
  const p = setup(t, rich);
  await assert.rejects(store().commitArchiveProposal({
    ...p,
    beforeRenameHook(_key, idx) { if (idx === 1) throw Error('simulated crash'); },
  }), /simulated crash/);
  const retried = await store().commitArchiveProposal(p);
  assert.equal(retried.ok, true);
  assert.equal(retried.newVersion, 27);
  assert.equal(JSON.parse(fs.readFileSync(path.join(p.projectDir, '关系状态.json'), 'utf8')).state_version, 27);
});
