'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readDisk, filePath, hash, layeredKeys, fileLimit } = require('./storage/archive-files.cjs');
const { readJson, writeAtomicJson } = require('./storage/book-registry.cjs');
const { canonicalRevForLayout } = require('./services/save-core.cjs');
const { archiveSnapshot, archiveHistory } = require('./services/sync-files.cjs');
const { activeArchiveContext } = require('./storage/archive-lineage.cjs');
const tx = require('./storage/archive-tx-store.cjs');

const layout = 'layered_v2', index = 'chronicle_index.md', near = 'near.md', soft = 128 * 1024;
const header = '# 编年史\n\n', literal = '藏在旧伞里的第三张站票没有打孔，检票员把蓝铅笔搁在椅背上，抬起头等他找零。';
const tableRow = '| 周三傍晚 | 市桥站C口 | 两人 | 把备用钥匙交接完毕并约定下周三复查水电表读数与门禁卡 | 已结 |';
const oldIndex = '## 微场\r\n雨停了。\r\n## 底本\r\n' + '─'.repeat(40) + '\r\n“我先回去了。”\r\n' + tableRow + '\r\n' + literal + '  \r\n' + 'x'.repeat(soft - 600);
const oldNear = '## 老街\r\n' + '灯'.repeat(2570) + '  ';
const story = (n, body) => ({ 'record.md': '# 合成 剧情记录\n状态版本：v' + n + '\n停点 ' + n,
  'state.json': JSON.stringify({ stage: 1, state_version: n, archive_layout: layout }),
  'cast_memory.json': '{"actors":{}}', [near]: '状态版本：v' + n + '\n' + body });
const scene = (id, text = '风'.repeat(180), action = '新场') => '## ' + action + '｜' + id + '\n' + text;
const disk = p => readDisk(p.projectDir, layout);
const active = p => activeArchiveContext({ ...p, requireActiveBranch: true, captureSource: true }, disk(p));
const rev = p => canonicalRevForLayout(disk(p).files, layout);
const ledger = (p, ...parts) => path.join(p.stateDir, 'archive-tx', p.bookId, ...parts);
const vault = (p, id) => path.join(p.stateDir, 'archive-vault', p.bookId, id);
const manifestFile = (p, id) => path.join(vault(p, id), 'manifest.json');
const manifest = (p, receipt) => readJson(manifestFile(p, receipt.snapshot));
const op = (p, id) => ledger(p, 'operations', hash(id) + '.json');
const head = p => ledger(p, 'vault-head.json');
const walFile = p => ledger(p, readJson(head(p)).txId + '.json');
const verify = (p, item) => tx.verifyArchive({ ...p, snapshot: item.snapshot });
const restore = (p, id, item) => tx.restoreVaultSnapshot({ ...p, baseRev: rev(p), opId: id, snapshot: item.snapshot });
const desktop = (p, opId, changes = {}, options = {}) => tx.commitLayeredArchive({ ...p, opId,
  baseRev: rev(p), files: { ...disk(p).files, ...changes }, ...options });

function book(t, prefix = oldIndex) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'volumes-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, '合成书'), stateDir = path.join(root, 'state');
  fs.mkdirSync(projectDir);
  const files = story(1, oldNear);
  if (prefix !== null) files[index] = prefix;
  for (const [key, data] of Object.entries(files)) fs.writeFileSync(filePath(projectDir, key, true), data);
  return { projectDir, stateDir, bookId: 'bk_0123456789abcdef' };
}

function request(p, opId, body = scene(opId)) {
  const { files, hashes } = disk(p);
  const n = JSON.parse(files['state.json']).state_version + 1;
  return { ...p, opId, baseRev: rev(p), beforeHashes: hashes, sceneSource: active(p).sceneSource,
    files: { ...files, ...story(n, body) }, sourceDevice: 'phone_official',
    coveredRange: { sessionId: 's', coveredTurnRefs: [opId], coversUpToMsgId: opId } };
}
const advance = (p, ...args) => tx.commitLayeredArchive(request(p, ...args));
const edge = (n, item, text) => ({ schemaVersion: 1, volumeNumber: n, prevVolumeSnapshot: item.snapshot,
  prevVolumeIndexSha256: hash(text), prevVolumeBytes: Buffer.byteLength(text) });
function bigBatch(prefix) {
  return Array.from({ length: 16 }, (_, i) => scene(prefix + i, prefix + '-' + i + 'y'.repeat(8500) + '\n')).join('') +
    scene('末场', prefix + '还没关门。');
}

test('first turn requires a real byte-matching preservation, never invents a head or grants it coverage', async t => {
  const p = book(t), before = disk(p);
  await assert.rejects(advance(p, 'turn'), /preserve-baseline/);
  assert.deepEqual(disk(p), before);
  assert.equal(fs.existsSync(ledger(p)), false);
  const base = await tx.preserveBaseline(p);
  assert.equal(fs.existsSync(head(p)), false);
  assert.deepEqual(active(p).ranges, []);
  const command = request(p, 'turn'), original = structuredClone(command);
  const pending = tx.commitLayeredArchive(command);
  command.sceneSource.snapshot = 'main/fake';
  const turn = await pending;
  assert.equal(turn.ok, true);
  assert.equal(manifest(p, turn).parentSnapshot, base.snapshot);
  assert.deepEqual(manifest(p, turn).chronicleVolume, edge(2, base, oldIndex));
  assert.deepEqual(readDisk(vault(p, base.snapshot), layout), before);
  assert.equal(disk(p).files[index], header + oldNear);
  assert.equal(verify(p, turn).newRev, rev(p));
  assert.deepEqual(active(p).ranges, [original.coveredRange]);
  assert.deepEqual(await tx.commitLayeredArchive(original), { ...turn, replayed: true });
  assert.equal((await tx.commitLayeredArchive(command)).errorCode, 'OP_ID_CONFLICT');
  assert.equal(fs.readdirSync(ledger(p, 'history')).length, 1);
  assert.equal(fs.readdirSync(vault(p, 'main/v000002')).length, 1);
});

test('three volumes use the last direct revision, retain all five keys, and consult only the active line', async t => {
  const p = book(t);
  const base = await tx.preserveBaseline(p);
  const b = await advance(p, 'b', bigBatch('B'));
  const bText = disk(p).files[index];
  assert.ok(b.warnings.some(w => w.includes('128 KiB')));
  assert.deepEqual(manifest(p, b).chronicleVolume, edge(2, base, oldIndex));
  const same = await desktop(p, 'same');
  assert.deepEqual(manifest(p, same).chronicleVolume, manifest(p, b).chronicleVolume);
  const c = await advance(p, 'c', bigBatch('C'));
  assert.deepEqual(manifest(p, c).chronicleVolume, edge(3, same, bText));
  const cText = disk(p).files[index];
  const d = await advance(p, 'd', bigBatch('D'));
  assert.deepEqual(manifest(p, d).chronicleVolume, edge(4, c, cText));
  assert.equal(verify(p, d).newRev, rev(p));
  const sync = archiveSnapshot(p.projectDir, 'rich_tri_v2');
  assert.deepEqual(Object.keys(sync.files), [...layeredKeys]);
  assert.equal(sync.rev, d.newRev);
  assert.equal(sync.archiveLayout, layout);
  const history = archiveHistory(p.stateDir, p.projectDir, p.bookId);
  assert.deepEqual(history.flatMap(row => row.coveredTurnRefs), ['d', 'c', 'b']);
  assert.doesNotMatch(JSON.stringify(history), /chronicleVolume|manifestSha256|sceneSource|generation/);
  for (const copy of [literal, tableRow, `| ${literal} |`, `### ${literal}`, 'B-1' + 'y'.repeat(8500), 'C-2' + 'y'.repeat(8500)]) {
    await assert.rejects(advance(p, 'copy', scene('复贴', copy + '\n后来。', '续场')), /重复/);
  }
  await assert.rejects(advance(p, 'short-new-copy', scene('微场照搬', '雨停了。', '新场')), /重复/);
  const okDivider = await advance(p, 'divider-ok', scene('分隔线与短续场', '─'.repeat(40) + '\n她在台灯下翻开新买的笔记本。\n## 续场｜道别\n雨停了。'));
  assert.equal(okDivider.ok, true);
  await restore(p, 'undo', b);
  const branch = await advance(p, 'other', bigBatch('C'));
  assert.deepEqual(manifest(p, branch).chronicleVolume, edge(3, b, bText));
  assert.equal(verify(p, branch).newRev, rev(p));
  assert.equal(c.newRev, branch.newRev);
  assert.deepEqual(readDisk(vault(p, c.snapshot), layout), disk(p));
  assert.throws(() => verify(p, c), /当前|分支|HEAD/);
  await restore(p, 'select-c', c);
  assert.equal(verify(p, c).newRev, rev(p));
  assert.throws(() => verify(p, branch), /当前|分支|HEAD/);
  await restore(p, 'select-other', branch);
  assert.deepEqual(active(p).ranges.flatMap(r => r.coveredTurnRefs), ['b', 'other']);
  assert.equal((await tx.recoverArchive(p)).ok, true);
  assert.equal(active(p).snapshot, branch.snapshot);
});

test('no INDEX creates volume one; desktop near edits lose only the map, manual INDEX and raw drift fail closed', async t => {
  const first = book(t, null);
  const one = await advance(first, 'new', bigBatch('A'));
  assert.equal(manifest(first, one).chronicleVolume, undefined);
  assert.ok(disk(first).files[index].startsWith(header));
  assert.ok(verify(first, one).warnings.some(w => w.includes('128 KiB')));
  const two = await advance(first, 'again', bigBatch('B'));
  const changed = await desktop(first, 'near', { [near]: '状态版本：v3\n## 手工补正\n雨夜。' });
  assert.equal(manifest(first, changed).sceneMap, undefined);
  assert.deepEqual(manifest(first, changed).chronicleVolume, manifest(first, two).chronicleVolume);
  await assert.rejects(desktop(first, 'bad', { [index]: '手改' }), /INDEX|编年史/);
  await assert.rejects(desktop(first, 'cross', {}, { branchId: 'other' }), /分支/);
  await assert.rejects(desktop(first, 'fake', {}, { chronicleVolume: edge(7, one, '假') }), /卷/);
  const before = disk(first);
  fs.writeFileSync(filePath(first.projectDir, index), before.files[index].replace(/\n/g, '\r\n'));
  assert.equal(rev(first), changed.newRev);
  await assert.rejects(desktop(first, 'direct'), /字节|盘面/);
  await assert.rejects(tx.preserveBaseline(first), /字节|盘面/);
  assert.throws(() => verify(first, changed), /字节/);
  await restore(first, 'fix', changed);
  assert.deepEqual(disk(first), before);
});

test('same-byte re-seal or restore invalidates an in-flight scene source, original op replays after later heads', async t => {
  const p = book(t);
  const a = await desktop(p, 'a');
  const stale = request(p, 'stale');
  const b = await desktop(p, 'b');
  assert.equal(a.newRev, b.newRev);
  await assert.rejects(tx.commitLayeredArchive(stale), /底本|来源/);
  await restore(p, 'back', a);
  await assert.rejects(tx.commitLayeredArchive(stale), /底本|来源/);
  const good = request(p, 'good'), saved = await tx.commitLayeredArchive(good);
  assert.equal(manifest(p, saved).chronicleVolume.prevVolumeSnapshot, a.snapshot);
  const next = await desktop(p, 'next');
  assert.deepEqual(await tx.commitLayeredArchive(good), { ...saved, replayed: true });
  assert.equal(active(p).snapshot, next.snapshot);
  assert.equal(fs.existsSync(op(p, 'stale')), false);
});

test('partial phone confirmation is visible only to the tip, never to a child or a volume turn', async t => {
  const p = book(t);
  const prior = await desktop(p, 'unconfirmed', {}, { deferCoverage: true });
  const file = op(p, prior.opId);
  writeAtomicJson(file, { ...readJson(file), coveragePending: false });
  await assert.rejects(advance(p, 'blocked'), /确认/);
  const history = ledger(p, 'history', prior.txId + '.json');
  writeAtomicJson(history, { ...readJson(history), coveragePending: false });
  const pending = await tx.commitLayeredArchive({ ...request(p, 'turn'), deferCoverage: true });
  assert.equal(verify(p, pending).newRev, pending.newRev);
  assert.equal(active(p).pendingReceipt.opId, 'turn');
  assert.deepEqual(active(p).ranges, []);
  assert.equal(manifest(p, pending).chronicleVolume.prevVolumeSnapshot, prior.snapshot);
});

test('missing HEAD, frozen bytes and stripped volume metadata cannot become an untracked first volume', async t => {
  const p = book(t), base = await tx.preserveBaseline(p), saved = await advance(p, 'b');
  const original = readJson(head(p));
  fs.unlinkSync(head(p));
  assert.throws(() => verify(p, saved), /指针|HEAD/);
  await assert.rejects(tx.recoverArchive(p), /指针|HEAD/);
  assert.equal(fs.existsSync(head(p)), false);
  await assert.rejects(desktop(p, 'drop'), /指针|HEAD/);
  writeAtomicJson(head(p), original);
  const frozen = filePath(vault(p, base.snapshot), index);
  fs.chmodSync(frozen, 0o600);
  fs.writeFileSync(frozen, oldIndex.replace('x', 'Q'));
  assert.throws(() => verify(p, saved));
  await assert.rejects(restore(p, 'bad', saved));
  await assert.rejects(tx.recoverArchive(p));
  fs.unlinkSync(frozen);
  assert.throws(() => verify(p, saved));
  fs.writeFileSync(frozen, oldIndex);
  const tip = manifest(p, saved);
  delete tip.chronicleVolume;
  writeAtomicJson(manifestFile(p, saved.snapshot), tip);
  assert.throws(() => verify(p, saved));
  await assert.rejects(restore(p, 'bad', saved));
});

test('even a rehashed child may not skip the last same-volume snapshot, jump a number or discard a link', async t => {
  const p = book(t), first = await tx.preserveBaseline(p);
  const last = await desktop(p, 'last');
  const saved = await advance(p, 'flip');
  const original = manifest(p, saved);
  assert.deepEqual(original.chronicleVolume, edge(2, last, oldIndex));
  for (const bad of [edge(2, first, oldIndex), edge(3, last, oldIndex), edge(2, saved, oldIndex),
    edge(2, last, oldIndex + ' '), { ...original.chronicleVolume, extra: 1 }, null]) {
    const child = { ...original, chronicleVolume: bad };
    writeAtomicJson(manifestFile(p, saved.snapshot), child);
    for (const file of [head(p), op(p, saved.opId)]) {
      writeAtomicJson(file, { ...readJson(file), manifestSha256: hash(JSON.stringify(child)) });
    }
    assert.throws(() => verify(p, saved));
    assert.throws(() => active(p));
  }
});

function interrupted(p, command, after) {
  const code = [
    "const fs=require('node:fs'),rename=fs.renameSync;",
    "fs.renameSync=(from,to)=>{rename(from,to);if(to.endsWith(process.argv[3])) process.exit(76)};",
    "const tx=require(process.argv[1]), args=JSON.parse(fs.readFileSync(process.argv[2]));",
    "(args.snapshot?tx.restoreVaultSnapshot:tx.commitLayeredArchive)(args);"
  ].join('');
  const input = path.join(path.dirname(p.projectDir), 'input.json');
  writeAtomicJson(input, command);
  const proc = spawnSync(process.execPath, ['-e', code, require.resolve('./storage/archive-tx-store.cjs'), input, after],
    { encoding: 'utf8', timeout: 10000 });
  assert.equal(proc.status, 76, proc.stderr);
  const files = fs.readdirSync(ledger(p)).filter(n => /^[a-f0-9]{32}\.json$/.test(n));
  const pending = files.map(n => ledger(p, n)).filter(f => {
    const tx = readJson(f);
    return tx.opId === command.opId && tx.status === 'prepared';
  });
  assert.equal(pending.length, 1);
  const [file] = pending;
  assert.equal(readJson(file).status, 'prepared');
  return file;
}

test('power loss during a turn rolls back a prefix, completes all bytes, and never advances a historical WAL', async t => {
  const p = book(t), base = await tx.preserveBaseline(p), before = disk(p);
  const command = request(p, 'interrupted');
  interrupted(p, command, '/近场.md');
  assert.equal((await tx.recoverArchive(p)).recovered[0].status, 'rolled_back');
  assert.deepEqual(disk(p), before);
  assert.equal(fs.existsSync(head(p)), false);
  const file = interrupted(p, command, '/INDEX.md'), prepared = readJson(file);
  assert.deepEqual(prepared.vault.plan.manifest.chronicleVolume, edge(2, base, oldIndex));
  const damaged = structuredClone(prepared);
  damaged.vault.plan.manifest.chronicleVolume.prevVolumeBytes++;
  writeAtomicJson(file, damaged);
  await assert.rejects(tx.recoverArchive(p));
  assert.equal(fs.existsSync(head(p)), false);
  writeAtomicJson(file, prepared);
  assert.equal((await tx.recoverArchive(p)).recovered[0].status, 'committed');
  const saved = await tx.commitLayeredArchive(command);
  assert.equal(saved.replayed, true);
  assert.equal(verify(p, saved).newRev, rev(p));
  const reset = await restore(p, 'reset', base);
  const original = readJson(head(p));
  assert.equal((await tx.recoverArchive(p)).ok, true);
  assert.deepEqual(readJson(head(p)), original);
  assert.equal(active(p).snapshot, reset.snapshot);
  const restoreCommand = { ...p, baseRev: rev(p), snapshot: saved.snapshot, opId: 'forward' };
  const restoreFile = interrupted(p, restoreCommand, '/INDEX.md');
  assert.equal(readJson(restoreFile).vault.plan, undefined);
  assert.equal((await tx.recoverArchive(p)).recovered[0].status, 'committed');
  assert.equal((await tx.restoreVaultSnapshot(restoreCommand)).replayed, true);
  assert.equal(active(p).snapshot, saved.snapshot);
  const wal = readJson(walFile(p));
  wal.vault.snapshot = base.snapshot;
  writeAtomicJson(walFile(p), wal);
  await assert.rejects(tx.recoverArchive(p));
});

test('CLI check and seal inherit the active volume even with a cleared map and reject replacing INDEX', async t => {
  const p = book(t);
  const root = await tx.preserveBaseline(p), turned = await advance(p, 'cli');
  const candidate = path.join(path.dirname(p.projectDir), 'candidate');
  fs.mkdirSync(candidate);
  const files = { ...disk(p).files, [near]: '状态版本：v2\n桌面修订。' };
  for (const key of layeredKeys) fs.writeFileSync(path.join(candidate, key), files[key]);
  const run = (...extra) => spawnSync(process.execPath, [require.resolve('./scripts/seal-archive.cjs'), 'seal',
    '--project', p.projectDir, '--state', p.stateDir, '--book-id', p.bookId, '--base-rev', turned.newRev,
    '--op-id', 'edit', '--candidate', candidate, ...extra], { encoding: 'utf8' });
  fs.writeFileSync(path.join(candidate, index), '最新手改');
  for (const flags of [['--check'], []]) assert.match(run(...flags).stderr, /INDEX|编年史/);
  fs.unlinkSync(path.join(candidate, index));
  assert.equal(JSON.parse(run('--check').stdout).checkOnly, true);
  const result = JSON.parse(run().stdout);
  assert.equal(JSON.parse(run().stdout).replayed, true);
  assert.deepEqual(manifest(p, result).chronicleVolume, edge(2, root, oldIndex));
  assert.equal(manifest(p, result).sceneMap, undefined);
});

test('verify detects changing HEAD during a read even if both revisions have identical five files', async t => {
  const p = book(t);
  await tx.preserveBaseline(p);
  const first = await advance(p, 'turn');
  const prior = readJson(head(p));
  const second = await desktop(p, 'twin');
  assert.equal(first.newRev, second.newRev);
  const current = readJson(head(p));
  const { openSync } = fs;
  for (const swap of [() => writeAtomicJson(head(p), prior), () => fs.unlinkSync(head(p))]) {
    let switched = false;
    const hook = t.mock.method(fs, 'openSync', (name, ...args) => {
      if (!switched && name === manifestFile(p, second.snapshot)) {
        switched = true;
        swap();
      }
      return openSync(name, ...args);
    });
    assert.throws(() => verify(p, second), /HEAD|指针|变化|当前/);
    hook.mock.restore();
    assert.ok(switched);
    writeAtomicJson(head(p), current);
  }
  assert.equal(verify(p, second).newRev, rev(p));
});

test('replacing both parent pointers with an earlier byte-identical revision does not rewrite the effective proposal', async t => {
  const p = book(t);
  const one = await desktop(p, 'a');
  await desktop(p, 'b');
  const turned = await advance(p, 'c');
  const fake = { ...manifest(p, turned), parentSnapshot: one.snapshot, chronicleVolume: edge(2, one, oldIndex) };
  writeAtomicJson(manifestFile(p, turned.snapshot), fake);
  for (const file of [head(p), op(p, turned.opId)]) {
    writeAtomicJson(file, { ...readJson(file), manifestSha256: hash(JSON.stringify(fake)) });
  }
  assert.throws(() => verify(p, turned));
  await assert.rejects(restore(p, 'fake', turned));
});

test('published but undelivered volume and restore both recover once; replay checks the original target without moving HEAD', async t => {
  const p = book(t);
  const base = await tx.preserveBaseline(p);
  const turn = request(p, 'interrupt');
  async function loseReceipt(command, apply) {
    const { renameSync } = fs;
    const mock = t.mock.method(fs, 'renameSync', (a, b) => {
      if (b === op(p, command.opId)) throw Error('simulated receipt failure');
      return renameSync(a, b);
    });
    try { await assert.rejects(apply(command), /simulated receipt failure/); }
    finally { mock.mock.restore(); }
    assert.equal(fs.existsSync(op(p, command.opId)), false);
    assert.ok((await tx.recoverArchive(p)).ok);
    const replay = await apply(command);
    assert.equal(replay.replayed, true);
    assert.equal(active(p).snapshot, replay.snapshot);
    return replay;
  }
  const saved = await loseReceipt(turn, tx.commitLayeredArchive);
  const undo = { ...p, baseRev: rev(p), opId: 'rollback', snapshot: base.snapshot };
  await loseReceipt(undo, tx.restoreVaultSnapshot);
  await restore(p, 'redo', saved);
  assert.equal((await tx.restoreVaultSnapshot(undo)).replayed, true);
  assert.equal(active(p).snapshot, saved.snapshot);
  const m = manifest(p, saved);
  delete m.chronicleVolume;
  writeAtomicJson(manifestFile(p, saved.snapshot), m);
  await assert.rejects(tx.commitLayeredArchive(turn), /清单|底本|卷/);
  await assert.rejects(tx.restoreVaultSnapshot({ ...p, baseRev: base.newRev, opId: 'redo', snapshot: saved.snapshot }));
});

test('a stale or missing HEAD is not recovered by choosing the largest historical generation', async t => {
  const p = book(t);
  const a = await desktop(p, 'oldest'), old = readJson(head(p));
  const b = await advance(p, 'flip');
  await desktop(p, 'equal');
  writeAtomicJson(head(p), old);
  await assert.rejects(tx.recoverArchive(p), /HEAD|代次|指针/);
  assert.deepEqual(readJson(head(p)), old);
  fs.unlinkSync(head(p));
  fs.unlinkSync(ledger(p, 'history', a.txId + '.json'));
  await assert.rejects(tx.recoverArchive(p), /HEAD|代次|指针/);
  assert.equal(fs.existsSync(head(p)), false);
  assert.equal(disk(p).files[index], header + oldNear);
  assert.equal(b.newRev, rev(p));
});

test('combined volume, scene map and coverage fit exactly 256 KiB, overflow creates no transaction', async t => {
  const p = book(t), q = book(t);
  await tx.preserveBaseline(p);
  await tx.preserveBaseline(q);
  const reference = await advance(q, 'boundary');
  const bytes = fs.statSync(manifestFile(q, reference.snapshot)).size;
  const command = request(p, 'boundary');
  const room = fileLimit(index) - bytes - Buffer.byteLength(',"pad":""');
  command.coveredRange.pad = 'a'.repeat(room + 1);
  await assert.rejects(tx.commitLayeredArchive(command), /清单过大/);
  assert.equal(fs.existsSync(ledger(p)), false);
  command.coveredRange.pad = 'a'.repeat(room);
  const saved = await tx.commitLayeredArchive(command);
  assert.equal(fs.statSync(manifestFile(p, saved.snapshot)).size, fileLimit(index));
  assert.equal(verify(p, saved).newRev, rev(p));
});

test('legacy unvolumed request hashes still replay without a live recalculation', async t => {
  const p = book(t, '短卷');
  const files = disk(p).files, baseRev = rev(p), opId = 'old_seal';
  const input = ['seal', layout, layeredKeys.map(k => files[k] ?? null), null];
  const proposalHash = 'sha256:' + hash(JSON.stringify([p.bookId, 'main', baseRev, input]));
  const prior = { ok: true, opId, bookId: p.bookId, proposalHash, newRev: baseRev, newVersion: 1 };
  fs.mkdirSync(ledger(p, 'operations'), { recursive: true });
  writeAtomicJson(op(p, opId), prior);
  const command = { ...p, opId, baseRev, files };
  assert.deepEqual(await tx.commitLayeredArchive(command), { ...prior, replayed: true });
  assert.equal((await tx.commitLayeredArchive({ ...command, files: { ...files, [near]: '改写' } })).errorCode, 'OP_ID_CONFLICT');
  assert.equal(fs.existsSync(head(p)), false);
});

test('book binding must still match after entering the project queue and before disk writes', async t => {
  const p = book(t);
  await tx.preserveBaseline(p);
  const command = request(p, 'queued'), before = disk(p);
  const dir = path.join(p.stateDir, 'sync-state');
  fs.mkdirSync(dir);
  command.acquireProjectArchiveLock = async () => {
    writeAtomicJson(path.join(dir, 'books.json'), { [p.bookId]: { bookId: p.bookId, canonicalDir: dir } });
    return () => {};
  };
  await assert.rejects(tx.commitLayeredArchive(command), /绑定/);
  assert.deepEqual(disk(p), before);
  assert.equal(fs.existsSync(head(p)), false);
});

test('no-head preservation cannot borrow a lost transactional root or authorize invented coverage', async t => {
  const p = book(t);
  await assert.rejects(tx.preserveBaseline({ ...p, coveredRange: { sessionId: 's', coveredTurnRefs: ['a'] } }), /覆盖/);
  const prior = await desktop(p, 'has-receipt');
  fs.rmSync(ledger(p), { recursive: true });
  assert.throws(() => active(p), /回执|保全/);
  assert.throws(() => verify(p, prior), /回执/);
  await assert.rejects(tx.preserveBaseline(p), /回执|保全/);
});

test('a prepared flip cannot override a same-byte HEAD switch or tampered beforeHashes', async t => {
  const p = book(t);
  await desktop(p, 'old');
  const old = readJson(head(p));
  await desktop(p, 'direct');
  const current = readJson(head(p));
  const command = request(p, 'interrupted');
  const file = interrupted(p, command, '/INDEX.md'), prepared = readJson(file);
  writeAtomicJson(head(p), old);
  await assert.rejects(tx.recoverArchive(p), /HEAD|指针|代次/);
  assert.deepEqual(readJson(head(p)), old);
  writeAtomicJson(head(p), current);
  writeAtomicJson(file, { ...prepared, beforeHashes: { ...prepared.beforeHashes, [near]: hash('fake') } });
  await assert.rejects(tx.recoverArchive(p), /计划|事务/);
  assert.equal(fs.existsSync(op(p, command.opId)), false);
  writeAtomicJson(file, prepared);
  assert.equal((await tx.recoverArchive(p)).recovered[0].status, 'committed');
  assert.equal(active(p).chronicleVolume.prevVolumeSnapshot, current.snapshot);
});

test('a continuation closed in the turning batch moves whole; later appends keep the exact volume descriptor', async t => {
  const p = book(t);
  await tx.preserveBaseline(p);
  const closing = scene('收伞', '挤上末班车。\r\n', '续场');
  const first = await advance(p, 'turn', closing + scene('天亮', '山'.repeat(2000)));
  const expected = header + oldNear + '\n## 收伞\n挤上末班车。\r\n';
  assert.equal(disk(p).files[index], expected);
  assert.equal(manifest(p, first).sceneMap.moved.length, 1);
  const second = await advance(p, 'next', scene('去车站', '晚'.repeat(1000)));
  const current = manifest(p, second);
  assert.deepEqual(current.chronicleVolume, manifest(p, first).chronicleVolume);
  assert.equal(current.sceneMap.indexPrefix.bytes, Buffer.byteLength(expected));
  assert.equal(current.sceneMap.indexPrefix.sha256, hash(expected));
  assert.equal(disk(p).files[index], expected + '## 天亮\n' + '山'.repeat(2000));
  assert.equal(verify(p, second).newRev, rev(p));
});
