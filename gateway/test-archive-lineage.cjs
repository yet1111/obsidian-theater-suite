'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { filePath, readDisk, layoutOf, hash } = require('./storage/archive-files.cjs');
const { readJson, writeAtomicJson, ensureBookBinding } = require('./storage/book-registry.cjs');
const { canonicalRevForLayout } = require('./services/save-core.cjs');
const { archiveHistory, committedHistory } = require('./services/sync-files.cjs');
const { createSyncService } = require('./services/sync-service.cjs');
const { composeScenes } = require('./services/archive-scenes.cjs');
const { activeArchiveContext } = require('./storage/archive-lineage.cjs');
const tx = require('./storage/archive-tx-store.cjs');

function story(n) {
  return { 'record.md': '# 例 剧情记录\n状态版本：v' + n + '\n',
    'state.json': JSON.stringify({ state_version: n, stage: 1 }),
    'near.md': '状态版本：v' + n + '\n\n## 新场｜巷口\n有人撑开伞。\n',
    'chronicle_index.md': '卷一\n' };
}

function fixture(t, files = story(1)) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'archive-lineage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, '书'), stateDir = path.join(root, 'state');
  fs.mkdirSync(projectDir);
  for (const [key, data] of Object.entries(files)) fs.writeFileSync(filePath(projectDir, key, true), data);
  return { projectDir, stateDir, bookId: 'bk_0123456789abcdef' };
}

const disk = p => readDisk(p.projectDir, 'layered_v2');
const active = p => activeArchiveContext(p, disk(p));
const history = p => archiveHistory(p.stateDir, p.projectDir, p.bookId);
const range = (id, sessionId = 's1') => ({ sessionId, coveredTurnRefs: [id], coversUpToMsgId: id });
const rev = files => canonicalRevForLayout(files, layoutOf(files));
const cmd = (p, opId, files, extra) => ({ ...p, opId, baseRev: rev(disk(p).files), files, ...extra });
const commit = (p, opId, files, extra) => tx.commitLayeredArchive(cmd(p, opId, files, extra));
const restore = (p, opId, snapshot) => tx.restoreVaultSnapshot(cmd(p, opId, undefined, { snapshot }));
const ledger = (p, ...parts) => path.join(p.stateDir, 'archive-tx', p.bookId, ...parts);
const manifest = (p, id) => path.join(p.stateDir, 'archive-vault', p.bookId, id, 'manifest.json');
const operation = (p, op) => ledger(p, 'operations', hash(op) + '.json');

async function volumeChain(t, tail = ['middle', 'last']) {
  const files = { ...story(1), 'chronicle_index.md': 'x'.repeat(131072), 'near.md': '状态版本：v1\n' + 'a'.repeat(7990) };
  const p = fixture(t, files), root = await tx.preserveBaseline(p);
  const first = await commit(p, 'turn', story(2), { files: { ...story(2), 'chronicle_index.md': files['chronicle_index.md'] },
    sceneSource: active({ ...p, captureSource: true }).sceneSource, beforeHashes: disk(p).hashes,
    sourceDevice: 'phone_official', coveredRange: range('turn') });
  assert.equal(readJson(manifest(p, first.snapshot)).chronicleVolume.volumeNumber, 2);
  for (const id of tail) await commit(p, id, disk(p).files, { coveredRange: range(id) });
  return { ...p, frozen: filePath(path.dirname(manifest(p, root.snapshot)), 'chronicle_index.md') };
}

test('a tip at the volume boundary rechecks the lease proof without opening frozen prose', async t => {
  const p = await volumeChain(t, []), { openSync } = fs;
  const archiveReads = require('./storage/archive-snapshots.cjs').createArchiveReads();
  const { snapshot } = active({ ...p, archiveReads });
  assert.ok(tx.verifyArchive({ ...p, archiveReads, snapshot }).ok);
  const spy = t.mock.method(fs, 'openSync', (file, ...args) => {
    assert.notEqual(file, p.frozen);
    return openSync(file, ...args);
  });
  assert.deepEqual(active({ ...p, tipOnly: true }).ranges, [range('turn')]);
  assert.deepEqual(active({ ...p, archiveReads, tipOnly: true }).ranges, [range('turn')]);
  const replacement = p.frozen + '.replacement';
  fs.writeFileSync(replacement, 'z'.repeat(131072));
  fs.renameSync(replacement, p.frozen);
  assert.throws(() => active({ ...p, archiveReads, tipOnly: true }), /卷|底本|变化/);
  spy.mock.restore();
});

for (const mode of ['tip', 'one', 'all', 'mismatch']) test('volume sync and tip read bounds / ' + mode, async t => {
  const p = await volumeChain(t), { openSync } = fs;
  const { archiveSnapshot } = require('./services/sync-files.cjs');
  const archive = archiveSnapshot(p.projectDir, 'rich_tri_v2');
  assert.ok(archive.hashes['near.md'].startsWith('sha256:'));
  assert.equal(archive.files['cast_memory.json'], undefined);
  if (mode === 'mismatch') archive.files['near.md'] = archive.files['near.md'].replace(/\n/g, '\r\n');
  const reads = { manifests: 0, operations: 0, frozen: 0 };
  const spy = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (path.basename(file) === 'manifest.json') reads.manifests++;
    if (path.dirname(file) === ledger(p, 'operations') && fs.existsSync(file)) reads.operations++;
    if (file === p.frozen) reads.frozen++;
    return openSync(file, ...args);
  });
  const rows = mode === 'tip' ? active({ ...p, tipOnly: true }).ranges :
    archiveHistory(p.stateDir, p.projectDir, p.bookId, mode === 'one' ? 1 : 50, mode === 'all' ? undefined : archive);
  spy.mock.restore();
  t.diagnostic(mode + ' reads ' + JSON.stringify(reads));
  assert.deepEqual(rows.flatMap(row => row.coveredTurnRefs),
    mode === 'all' ? ['last', 'middle', 'turn'] : mode === 'mismatch' ? [] : ['last']);
  assert.deepEqual(reads, { manifests: mode === 'all' ? 4 : mode === 'tip' ? 2 : 1, frozen: 0,
    operations: mode === 'tip' ? 2 : mode === 'mismatch' ? 0 : 3 });
});

test('an old receipt without txId or HEAD opId still permits a restore and new child', async t => {
  const p = fixture(t), root = await tx.preserveBaseline(p), old = await commit(p, 'old', story(2));
  const head = ledger(p, 'vault-head.json'), file = operation(p, 'old');
  const { opId, ...legacyHead } = readJson(head);
  const { txId, generation, requestHash, ...legacyReceipt } = readJson(file);
  writeAtomicJson(head, legacyHead);
  writeAtomicJson(file, legacyReceipt);
  const row = ledger(p, 'history', txId + '.json');
  writeAtomicJson(row, { ...readJson(row), txId: undefined, generation: undefined, requestHash: undefined });
  assert.ok((await tx.recoverArchive({ ...p, pendingOnly: true })).ok);
  assert.equal(tx.verifyArchive({ ...p, snapshot: old.snapshot }).ok, true);
  assert.equal((await restore(p, 'original', root.snapshot)).generation, 2);
  assert.equal((await commit(p, 'child', story(2))).generation, 3);
});

test('classic history without an operation and non-vault ledgers consume no vault generation', async t => {
  const p = fixture(t), id = 'a'.repeat(32);
  for (const part of ['history', 'operations']) fs.mkdirSync(ledger(p, part), { recursive: true });
  writeAtomicJson(ledger(p, 'history', id + '.json'), { bookId: p.bookId, opId: 'classic', txId: id, ok: true });
  writeAtomicJson(operation(p, 'direct'), { ok: true, opId: 'direct', bookId: p.bookId, newRev: rev(story(1)) });
  assert.equal((await tx.recoverArchive({ ...p, pendingOnly: true })).ok, true);
  const root = await tx.preserveBaseline(p);
  assert.equal((await restore(p, 'back', root.snapshot)).generation, 1);
  assert.equal((await commit(p, 'child', story(2))).generation, 2);
});

test('an explicit null map and an unrelated map are rejected before writing a WAL', async t => {
  const p = fixture(t);
  for (const sceneMap of [null, { schemaVersion: 1, storyVersion: 2, near: [], moved: [] }]) {
    await assert.rejects(commit(p, 'bad', story(2), { sceneMap }));
  }
  assert.deepEqual(disk(p).files, story(1));
  assert.equal(fs.existsSync(ledger(p)), false);
});

test('restore hides discarded coverage from phone sync even when two revisions have identical bytes', async t => {
  const p = fixture(t);
  const first = await commit(p, 'first', story(2), { coveredRange: range('m1') });
  const other = await commit(p, 'other', story(2), { coveredRange: range('m2') });
  assert.equal(first.newRev, other.newRev);
  assert.notEqual(first.snapshot, other.snapshot);
  await restore(p, 'back', first.snapshot);
  const rows = history(p);
  assert.deepEqual(rows.flatMap(r => r.coveredTurnRefs), ['m1']);
  assert.equal(rows.some(r => 'sceneMap' in r || 'manifestSha256' in r || 'coveredRange' in r), false);
  assert.equal(fs.readdirSync(ledger(p, 'history')).length, 3);
});

test('restore, alternate revision and same-number branch select only the active parent chain', async t => {
  const p = fixture(t);
  const pre = await tx.preserveBaseline(p);
  const a = await commit(p, 'a', story(2), { coveredRange: range('a') });
  const b = await commit(p, 'b', story(3), { coveredRange: range('b', 's2') });
  assert.deepEqual(active(p).ranges, [range('a'), range('b', 's2')]);
  const c = await commit(p, 'c', story(3), { coveredRange: range('c') });
  assert.equal(c.newRev, b.newRev);
  await restore(p, 'to-b', b.snapshot);
  assert.deepEqual(active(p), { snapshot: b.snapshot, generation: 4, ranges: [range('a'), range('b', 's2')],
    sceneMap: undefined, pendingReceipt: null });
  await restore(p, 'to-a', a.snapshot);
  const d = await commit(p, 'd', story(3), { coveredRange: range('d') });
  assert.deepEqual(active(p).ranges, [range('a'), range('d')]);
  assert.equal(readJson(manifest(p, d.snapshot)).parentSnapshot, a.snapshot);
  await commit(p, 'side', story(3), { branchId: 'side', coveredRange: range('side') });
  assert.deepEqual(active(p).ranges, []);
  assert.throws(() => active({ ...p, requireActiveBranch: true }), /分支/);
  assert.deepEqual(active({ ...p, branchId: 'side' }).ranges, [range('side')]);
  await restore(p, 'to-root', pre.snapshot);
  assert.deepEqual(active(p).ranges, []);
});

test('no head or legacy files do not guess coverage or create a store', async t => {
  const legacy = story(1);
  delete legacy['near.md'];
  delete legacy['chronicle_index.md'];
  const p = fixture(t, legacy);
  assert.deepEqual(active(p), { snapshot: null, generation: 0, sceneMap: undefined, ranges: [], pendingReceipt: null });
  assert.equal(fs.existsSync(p.stateDir), false);
  await commit(p, 'legacy', legacy, { layout: 'legacy_v1', coveredRange: range('old') });
  assert.deepEqual(history(p).map(r => r.coveredTurnRefs), [['old']]);
  fs.unlinkSync(ledger(p, 'vault-head.json'));
  assert.deepEqual(active(p).ranges, []);
});

test('pending and interrupted confirmations stay out of coverage until history is visible', async t => {
  const p = fixture(t);
  await commit(p, 'base', story(2), { coveredRange: range('a') });
  const receipt = await commit(p, 'pending', story(3), {
    coveredRange: range('b'), archiveSessionId: 's1', deferCoverage: true });
  const opFile = operation(p, receipt.opId), row = ledger(p, 'history', receipt.txId + '.json');
  assert.deepEqual(active(p).pendingReceipt, receipt);
  assert.deepEqual(active({ ...p, tipOnly: true }), { snapshot: receipt.snapshot, generation: 2, ranges: [],
    pendingReceipt: receipt, sceneMap: undefined });
  assert.deepEqual(active(p).ranges, [range('a')]);
  assert.deepEqual(history(p).flatMap(r => r.coveredTurnRefs), ['a']);
  const half = { ...receipt, coveragePending: false };
  writeAtomicJson(opFile, half);
  assert.deepEqual(active(p).pendingReceipt, half);
  assert.deepEqual(active(p).ranges, [range('a')]);
  await assert.rejects(commit(p, 'bypass', story(4)), /确认/);
  assert.equal(fs.existsSync(operation(p, 'bypass')), false);
  writeAtomicJson(row, { ...readJson(row), coveragePending: false });
  assert.equal(active(p).pendingReceipt, null);
  assert.deepEqual(active(p).ranges, [range('a'), range('b')]);
  writeAtomicJson(opFile, receipt);
  assert.throws(() => active(p), /确认回执/);
});

test('a forged parent or coverage, stale raw bytes and cycle never authorize a range', async t => {
  const p = fixture(t);
  const a = await commit(p, 'a', story(2), { coveredRange: range('a') });
  const b = await commit(p, 'b', story(3), { coveredRange: range('b') });
  const file = manifest(p, b.snapshot), saved = readJson(file);
  for (const patch of [{ parentSnapshot: b.snapshot }, { parentSnapshot: null }, { coveredRange: range('fake') }]) {
    writeAtomicJson(file, { ...saved, ...patch });
    assert.throws(() => active(p));
  }
  writeAtomicJson(file, saved);
  const prev = manifest(p, a.snapshot), ancestor = readJson(prev);
  writeAtomicJson(prev, { ...ancestor, coveredRange: range('old-fake') });
  assert.throws(() => active(p), /提交回执/);
  writeAtomicJson(prev, ancestor);
  const near = filePath(p.projectDir, 'near.md');
  fs.writeFileSync(near, story(3)['near.md'].replace(/\n/g, '\r\n'));
  assert.equal(rev(disk(p).files), b.newRev);
  assert.throws(() => active(p), /字节/);
  assert.deepEqual(history(p), []);
});

test('loading lineage reads no unrelated histories, WAL bodies or ancestor novel files', async t => {
  const p = fixture(t);
  const a = await commit(p, 'a', story(2), { coveredRange: range('a') });
  await commit(p, 'b', story(3), { coveredRange: range('b') });
  const previous = path.dirname(manifest(p, a.snapshot));
  const { openSync } = fs;
  t.mock.method(fs, 'readdirSync', () => assert.fail('no enumeration'));
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name.startsWith(previous + path.sep)) assert.equal(name, manifest(p, a.snapshot));
    assert.notEqual(path.dirname(name), ledger(p, 'history'));
    if (path.dirname(name) === ledger(p)) assert.equal(name, ledger(p, 'vault-head.json'));
    return openSync(name, ...args);
  });
  assert.deepEqual(active(p).ranges, [range('a'), range('b')]);
});

function sceneCommand(p, opId, version, text = '远处飘来桂花香。') {
  const baseFiles = disk(p).files, baseSceneMap = active(p).sceneMap;
  const candidateFiles = { ...story(version), 'near.md': '状态版本：v' + version + '\n\n## 新场｜巷口\n' + text + '\n' };
  const coveredRange = range(opId);
  const { files, sceneMap } = composeScenes({ baseFiles, candidateFiles, coveredRange, baseSceneMap });
  return cmd(p, opId, files, { sceneMap, coveredRange, archiveSessionId: 's1' });
}

test('real map survives publication, check, no-op replay and byte-identical desktop correction', async t => {
  const p = fixture(t), request = sceneCommand(p, 'second', 2);
  const initial = structuredClone(request);
  const pending = tx.commitLayeredArchive(request);
  request.sceneMap.near[0].start = 999;
  const saved = await pending;
  assert.equal(saved.ok, true);
  assert.equal(saved.newRev, rev(initial.files));
  assert.deepEqual(active(p).sceneMap, initial.sceneMap);
  assert.deepEqual(readJson(manifest(p, saved.snapshot)).sceneMap, initial.sceneMap);
  assert.equal(tx.verifyArchive({ ...p, snapshot: saved.snapshot }).newRev, saved.newRev);
  assert.deepEqual(await tx.commitLayeredArchive(initial), { ...saved, replayed: true });
  assert.equal((await tx.commitLayeredArchive(request)).errorCode, 'OP_ID_CONFLICT');
  assert.equal((await tx.commitLayeredArchive({ ...initial, sceneMap: undefined })).errorCode, 'OP_ID_CONFLICT');
  const files = { ...initial.files, 'record.md': initial.files['record.md'] + '补正\n' };
  delete files['chronicle_index.md'];
  const correction = await commit(p, 'correction', files);
  assert.equal(correction.ok, true);
  assert.deepEqual(active(p).sceneMap, initial.sceneMap);
  assert.deepEqual(active(p).ranges, [range('second')]);
  const revised = { ...disk(p).files, 'near.md': initial.files['near.md'].replace('桂花', '茶花') };
  await assert.rejects(commit(p, 'wrong-map', revised, { sceneMap: initial.sceneMap }), /场次清单/);
  await commit(p, 'revised-near', revised);
  assert.equal(active(p).sceneMap, undefined);
  await restore(p, 'again', correction.snapshot);
  await commit(p, 'revised-index', { ...disk(p).files, 'chronicle_index.md': '卷二\n' });
  assert.equal(active(p).sceneMap, undefined);
});

test('restore to a mapped revision or an unmarked preservation seeds only that branch on the next save', async t => {
  const p = fixture(t), base = await tx.preserveBaseline(p);
  const second = sceneCommand(p, 'second', 2), a = await tx.commitLayeredArchive(second);
  const third = sceneCommand(p, 'third', 3, '她关上了窗户。');
  await tx.commitLayeredArchive(third);
  await restore(p, 'restore-second', a.snapshot);
  assert.deepEqual(active(p).sceneMap, second.sceneMap);
  const alternate = sceneCommand(p, 'alternate', 3, '她推开了院门。');
  assert.ok(!alternate.files['near.md'].includes('窗户'));
  const b = await tx.commitLayeredArchive(alternate);
  assert.equal(readJson(manifest(p, b.snapshot)).parentSnapshot, a.snapshot);
  assert.deepEqual(active(p).ranges, [range('second'), range('alternate')]);
  await restore(p, 'restore-base', base.snapshot);
  assert.equal(active(p).sceneMap, undefined);
  const replay = await tx.commitLayeredArchive(sceneCommand(p, 'after-base', 2, '竹帘垂下来。'));
  assert.equal(readJson(manifest(p, replay.snapshot)).parentSnapshot, base.snapshot);
  assert.deepEqual(active(p).ranges, [range('after-base')]);
  assert.deepEqual(history(p).flatMap(r => r.coveredTurnRefs), ['after-base']);
  assert.equal(disk(p).files['near.md'].includes('桂花'), false);
});

test('stripped or forged scene map cannot downgrade verification, restore or committed recovery', async t => {
  const p = fixture(t), request = sceneCommand(p, 'second', 2);
  const { snapshot } = await tx.commitLayeredArchive(request);
  const file = manifest(p, snapshot), original = readJson(file);
  for (const sceneMap of [undefined, null, { ...original.sceneMap, near: [] }]) {
    writeAtomicJson(file, { ...original, sceneMap });
    assert.throws(() => active(p), /清单/);
    assert.throws(() => tx.verifyArchive({ ...p, snapshot }), /清单/);
    await assert.rejects(restore(p, 'reject', snapshot), /清单/);
    await assert.rejects(tx.recoverArchive(p), /清单|事务/);
    assert.equal(fs.existsSync(operation(p, 'reject')), false);
    assert.deepEqual(disk(p).files, request.files);
  }
});

test('prepared WAL validates its original plan, refuses tampering and can finish an interrupted publication', async t => {
  const p = fixture(t), request = sceneCommand(p, 'second', 2);
  const saved = await tx.commitLayeredArchive(request);
  const head = ledger(p, 'vault-head.json'), { txId } = readJson(head);
  const file = ledger(p, txId + '.json'), wal = { ...readJson(file), status: 'prepared' };
  assert.deepEqual(wal.vault.plan.manifest.sceneMap, request.sceneMap);
  const published = path.dirname(manifest(p, saved.snapshot));
  fs.rmSync(published, { recursive: true });
  for (const name of [head, ledger(p, 'history', txId + '.json'), operation(p, saved.opId)]) fs.unlinkSync(name);
  const damaged = structuredClone(wal);
  delete damaged.vault.plan.manifest.sceneMap;
  writeAtomicJson(file, damaged);
  await assert.rejects(tx.recoverArchive(p), /计划/);
  assert.equal(fs.existsSync(published), false);
  assert.equal(fs.existsSync(head), false);
  writeAtomicJson(file, wal);
  assert.deepEqual((await tx.recoverArchive(p)).recovered, [{ txId, status: 'committed' }]);
  assert.deepEqual(active(p).sceneMap, request.sceneMap);
  assert.deepEqual(await tx.commitLayeredArchive(request), { ...saved, replayed: true });
});

test('the combined serialized manifest respects the exact 256 KiB limit before preparing a transaction', async t => {
  const p = fixture(t), request = sceneCommand(p, 'second', 2);
  const other = fixture(t);
  const result = await tx.commitLayeredArchive({ ...request, ...other });
  const size = fs.statSync(manifest(other, result.snapshot)).size;
  const overhead = Buffer.byteLength(',"extra":""');
  const chars = 256 * 1024 - size - overhead;
  request.coveredRange.extra = 'x'.repeat(chars + 1);
  await assert.rejects(tx.commitLayeredArchive(request), /清单过大/);
  assert.equal(fs.existsSync(ledger(p)), false);
  request.coveredRange.extra = 'x'.repeat(chars);
  const saved = await tx.commitLayeredArchive(request);
  assert.equal(fs.statSync(manifest(p, saved.snapshot)).size, 256 * 1024);
  assert.deepEqual(active(p).sceneMap, request.sceneMap);
});

test('a confirmed parent has a compact proof and older chains consult only the corresponding history', async t => {
  const p = fixture(t);
  const first = await commit(p, 'first', story(2), { coveredRange: range('one'), deferCoverage: true });
  const file = ledger(p, 'history', first.txId + '.json'), row = readJson(file);
  writeAtomicJson(operation(p, first.opId), { ...first, coveragePending: false });
  writeAtomicJson(file, { ...row, coveragePending: false });
  const second = await commit(p, 'second', story(3), { coveredRange: range('two') });
  const { openSync } = fs;
  const mock = t.mock.method(fs, 'openSync', (name, ...args) => {
    assert.notEqual(name, file, 'a sealed parent must not load the history with full source files');
    return openSync(name, ...args);
  });
  assert.deepEqual(active(p).ranges, [range('one'), range('two')]);
  mock.mock.restore();
  // Simulate an old child lacking a durable parent confirmation proof and a half-confirmed parent.
  const child = manifest(p, second.snapshot), head = ledger(p, 'vault-head.json'), childOp = operation(p, second.opId);
  const old = readJson(child);
  assert.ok(old.parentReceiptSha256);
  delete old.parentReceiptSha256;
  writeAtomicJson(child, old);
  for (const target of [head, childOp]) {
    const data = readJson(target);
    delete data.manifestSha256;
    writeAtomicJson(target, data);
  }
  writeAtomicJson(file, row);
  assert.deepEqual(active(p).ranges, [range('two')]);
  assert.deepEqual(history(p).flatMap(r => r.coveredTurnRefs), ['two']);
});

test('a legacy restore retains legacy receipts without importing later layered coverage', async t => {
  const files = story(1);
  delete files['near.md'];
  delete files['chronicle_index.md'];
  const p = fixture(t, files);
  const root = await commit(p, 'legacy', files, { layout: 'legacy_v1', coveredRange: range('legacy') });
  await commit(p, 'later', story(2), { coveredRange: range('later') });
  await restore(p, 'back', root.snapshot);
  assert.deepEqual(history(p).flatMap(r => r.coveredTurnRefs), ['legacy']);
  assert.deepEqual([...committedHistory(p.stateDir, p.projectDir, p.bookId)].flatMap(r => r.coveredTurnRefs), ['legacy']);
});

test('sync bundle freezes files and active history together before the asynchronous session lookup', async t => {
  const p = fixture(t);
  const project = { id: 'book_example', path: p.projectDir, name: '例' };
  p.bookId = ensureBookBinding({ ...p, legacyProjectId: project.id, archetype: 'rich_tri_v2' }).bookId;
  fs.writeFileSync(path.join(p.projectDir, 'GEMINI.md'), '例');
  const root = await tx.preserveBaseline(p);
  const request = sceneCommand(p, 'tip', 2);
  const saved = await tx.commitLayeredArchive(request);
  let called = false;
  const sync = createSyncService({
    STATE: p.stateDir, gatewayId: 'example', loadAppSessionsStore: () => ({ sessions: {} }),
    findRpSidecar: async () => 'synthetic', sidecarRequest: async (_, method, url) => {
      if (url === '/api/rp') return { status: 200, json: { projects: [project] } };
      if (url.startsWith('/api/rp?')) return { status: 200, json: { project, sessions: [{ id: 'desktop' }] } };
      assert.equal(url, '/api/theater');
      if (!called) await restore(p, 'restore', root.snapshot);
      called = true;
      return { status: 200, json: { messages: [] } };
    }
  });
  t.after(() => sync.shutdownSync());
  const query = new URLSearchParams({ project: project.id, skipAssets: '1' });
  const { archive } = await sync.syncBundle(null, query);
  assert.equal(called, true);
  assert.deepEqual(archive.files, request.files);
  assert.equal(archive.rev, saved.newRev);
  assert.deepEqual(archive.history.flatMap(r => r.coveredTurnRefs), ['tip']);
  assert.deepEqual(Object.keys(archive.history[0]).sort(), ['saveId', 'opId', 'parentRev', 'newRev', 'newVersion',
    'coversUpToMsgId', 'coveredTurnRefs', 'sourceDevice', 'createdAtMs'].sort());
  const after = (await sync.syncBundle(null, query)).archive;
  assert.deepEqual(after.files, story(1));
  assert.deepEqual(after.history, []);
});

test('synthetic v38 CLI preserves, checks, seals, replays and restores an exact same-version split', t => {
  function filled(start, target, end = '\n') {
    const n = target - Buffer.byteLength(start + end);
    const value = start + '雨'.repeat(Math.floor(n / 3)) + ' '.repeat(n % 3) + end;
    assert.equal(Buffer.byteLength(value), target);
    return value;
  }
  const header = filled('<!-- ZJ_ARCHIVE_AGENTS_MIRROR -->\r\n# 合成说明\r\n', 321, '  \r\n\r\n');
  const bridge = '\n## 附记\n参见近场。\n';
  const near = filled('\n## 合成场次\n屋檐下的风铃响了。\n', 2781, '  \n');
  const hot = filled('# 合成 剧情记录\n状态版本：v38\n\n', 14846, bridge + '\n尾页  \n');
  const record = hot.replace(bridge, near);
  const state = JSON.stringify({ state_version: 38, stage: 1 }) + '\n';
  const original = { 'record.md': record, 'state.json': state, 'AGENTS.md': header + record };
  const p = fixture(t, original), root = path.dirname(p.projectDir), candidate = path.join(root, 'candidate');
  const before = fs.readdirSync(p.projectDir).sort();
  fs.mkdirSync(candidate);
  const files = { 'record.md': hot, 'near.md': near, 'state.json': state };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(candidate, name), text);
  function run(command, ...args) {
    const cli = path.join(__dirname, 'scripts', 'seal-archive.cjs');
    const proc = spawnSync(process.execPath, [cli, command, '--project', p.projectDir,
      '--state', p.stateDir, '--book-id', p.bookId, ...args], {
      cwd: root, env: { HOME: root, AGY_STATE_DIR: p.stateDir }, encoding: 'utf8', timeout: 15000
    });
    assert.equal(proc.status, 0, proc.stderr || proc.error?.message);
    const result = JSON.parse(proc.stdout);
    assert.equal(result.ok, true);
    return result;
  }
  const base = run('preserve-baseline');
  assert.equal(base.snapshot, 'main/v000038/rev_01_' + hash(record).slice(0, 8));
  assert.equal(run('preserve-baseline').replayed, true);
  assert.deepEqual(readDisk(path.dirname(manifest(p, base.snapshot)), 'layered_v2').files, original);
  const initial = run('verify', '--snapshot', base.snapshot);
  assert.equal(initial.archiveLayout, 'legacy_v1');
  assert.equal(initial.agentsHeaderBytes, 321);
  const args = ['--candidate', candidate, '--base-rev', initial.newRev, '--op-id', 'split-38'];
  const check = run('seal', ...args, '--check');
  assert.equal(check.checkOnly, true);
  assert.deepEqual(disk(p).files, original);
  assert.equal(fs.existsSync(ledger(p)), false);
  const sealed = run('seal', ...args);
  assert.equal(sealed.newRev, check.newRev);
  assert.equal(sealed.newVersion, 38);
  assert.equal(sealed.snapshot, 'main/v000038/rev_02_' + hash(hot).slice(0, 8));
  assert.equal(readJson(manifest(p, sealed.snapshot)).parentSnapshot, base.snapshot);
  assert.deepEqual(run('seal', ...args), { ...sealed, replayed: true });
  const verified = run('verify', '--snapshot', sealed.snapshot);
  assert.equal(verified.archiveLayout, 'layered_v2');
  assert.equal(verified.files['record.md'].bytes, 14846);
  assert.equal(verified.files['near.md'].bytes, 2781);
  assert.equal(verified.files['AGENTS.md'].bytes, 15167);
  const current = disk(p).files;
  assert.deepEqual(current, { ...files, 'AGENTS.md': header + hot });
  assert.deepEqual(Buffer.from(current['record.md'].replace(bridge, current['near.md'])), Buffer.from(record));
  const back = ['--snapshot', base.snapshot, '--base-rev', sealed.newRev, '--op-id', 'back-38'];
  assert.equal(run('restore', ...back, '--check').newRev, initial.newRev);
  assert.deepEqual(disk(p).files, current);
  assert.equal(run('restore', ...back).newRev, initial.newRev);
  assert.equal(run('verify', '--snapshot', base.snapshot).archiveLayout, 'legacy_v1');
  assert.deepEqual(disk(p).files, original);
  assert.deepEqual(fs.readdirSync(p.projectDir).sort(), before);
});
