'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectArchiveLock } = require('./storage/project-archive-lock.cjs');
const { withArchiveFileLock } = require('./storage/cross-process-lock.cjs');
const { filePath, hash, marker, readDisk } = require('./storage/archive-files.cjs');
const { writeAtomicJson, readJson } = require('./storage/book-registry.cjs');
const tx = require('./storage/archive-tx-store.cjs');
const { bindArchive, prepareOfficialArchive, finishOfficialArchive } = require('./services/chat-official-archive.cjs');

const projectId = 'p_test', layout = 'layered_v2';
const msg = (id, text = id, role = 'user') => ({ id, text, role });
const write = (dir, key, value) => fs.writeFileSync(filePath(dir, key, true), value);
const list = dir => fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const original = [msg('one', '推门。'), msg('two', '铃响。', 'assistant')];

function fill(dir, version = 2, action = '新场') {
  write(dir, 'record.md', '# 小站 剧情记录\n状态版本：v' + version + '\n在第' + version + '个站台等车。\n');
  write(dir, 'state.json', JSON.stringify({ stage: 1, state_version: version, archive_layout: layout }));
  write(dir, 'near.md', '状态版本：v' + version + '\n\n## ' + action + '｜等车\n走到第' + version + '个站台，打开了伞。\n');
}

// A synchronous editor stands in for the model. The real queue, lease, WAL, snapshots,
// verifier and acknowledgement run together. The HTTP/CLI/SSE path is covered by the P2 suite.
function book(t, messages = original) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phone-flow-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, '车站'), stateDir = path.join(root, 'state');
  fs.mkdirSync(projectDir);
  fs.mkdirSync(stateDir);
  fill(projectDir, 1);
  write(projectDir, 'near.md', '状态版本：v1\n## 车站\n街角亮着灯。  \r\n');
  write(projectDir, 'AGENTS.md', marker + '\n\n' + fs.readFileSync(filePath(projectDir, 'record.md')));
  const project = { projectId, canonicalProjectDir: projectDir, rp: { heroineName: '阿星' } };
  const { bookId } = bindArchive(project, stateDir);
  const txDir = path.join(stateDir, 'archive-tx', bookId), history = path.join(txDir, 'history');
  const stages = path.join(projectDir, '.agents/.archive_stage');
  const disk = () => readDisk(projectDir, layout);
  const rows = () => list(history).map(file => readJson(path.join(history, file)));
  const app = { stateDir, bookId, projectDir, txDir, stages, disk, rows,
    messages: structuredClone(messages), model: 'test', sessionId: 'session_a', calls: 0 };
  const deps = { ...createProjectArchiveLock({ ...require('./storage/safe-fs.cjs'), lifecycle: {} }),
    getAppSession: () => ({ projectId, messages: app.messages }) };
  app.save = async ({ version = 2, message = '((存档))', confirm = true, edit, beforeFinish, beforeConfirm } = {}) => {
    const turn = { ...project, message, model: app.model, sessionId: app.sessionId,
      priorMessagesBeforeSend: structuredClone(app.messages) };
    const runState = { aborted: false }, ctx = bindArchive(turn, stateDir);
    const release = await deps.acquireProjectArchiveLock(projectId, runState, () => {});
    try {
      return await withArchiveFileLock(ctx, runState, async () => {
        const archive = turn.archive = await prepareOfficialArchive(turn, ctx, runState, deps);
        if (!archive.reuse && !archive.pendingReceipt) {
          app.calls++;
          if (edit) edit(archive.stage.dir, archive);
          else fill(archive.stage.dir, version);
        }
        await beforeFinish?.(archive);
        const saved = await finishOfficialArchive(turn, deps);
        beforeConfirm?.();
        if (confirm) saved.confirm();
        return saved.payload;
      });
    } finally { release(); }
  };
  return app;
}

async function interrupted(t, app, options) {
  const fault = t.mock.method(tx, 'commitLayeredArchive', async () => { throw Error('临时写入失败'); });
  try { await assert.rejects(app.save(options), /临时写入失败/); }
  finally { fault.mock.restore(); }
  assert.equal(app.calls, 1);
  assert.deepEqual(app.rows(), []);
  const [opId] = list(app.stages);
  assert.ok(opId);
  return opId;
}

const indexKey = 'chronicle_index.md';
const indexText = '## 旧站台\r\n风吹动了车票。  \r\n';
const { readStage, rememberCandidate } = require('./services/archive-resume.cjs');

for (const incremental of [true, false]) for (const index of [undefined, '', indexText]) {
  test('phone stage separates INDEX from the proposal / ' + (incremental ? 'delta' : 'correction') +
      ' / ' + (index === undefined ? 'absent' : index ? 'CRLF' : 'empty'), async t => {
    const p = book(t, incremental ? original : []);
    if (index !== undefined) write(p.projectDir, indexKey, index);
    const before = p.disk(), commit = tx.commitLayeredArchive;
    let seed, proposal;
    t.mock.method(tx, 'commitLayeredArchive', args => {
      assert.deepEqual(args.beforeHashes, before.hashes);
      assert.ok(!Object.hasOwn(args.files, 'AGENTS.md'));
      proposal = { ...args.files };
      return commit(args);
    });
    const saved = await p.save({ edit(dir, archive) {
      seed = readStage(archive.stage);
      assert.ok(!Object.hasOwn(archive.inlineContext.files, indexKey));
      if (incremental) fill(dir);
      else write(dir, 'record.md', before.files['record.md'] + '补记。');
    } });
    assert.equal(seed.hashes[indexKey], null);
    assert.ok(!Object.hasOwn(seed.files, indexKey));
    assert.equal(seed.files['near.md'], incremental ? '' : before.files['near.md']);
    assert.equal(Object.hasOwn(proposal, indexKey), index !== undefined);
    assert.equal(proposal[indexKey], index);
    assert.equal(saved.archiveVersion, incremental ? 2 : 1);
    assert.equal(p.disk().hashes[indexKey], before.hashes[indexKey]);
    assert.deepEqual(p.rows().map(r => r.coveredTurnRefs), [incremental ? ['one', 'two'] : []]);
    assert.deepEqual(list(p.stages), []);
  });
}

test('preserved revisions: official phone saves bind the exact second root and reject later raw drift', async t => {
  const p = book(t), a = await tx.preserveBaseline(p), near = 'near.md';
  write(p.projectDir, near, p.disk().files[near] + '改稿。');
  await assert.rejects(p.save(), /字节|保全/);
  assert.equal(p.calls, 0);
  const b = await tx.preserveBaseline(p);
  assert.equal(b.layoutRevision, 2);
  const dir = id => path.join(p.stateDir, 'archive-vault', p.bookId, id);
  const first = await p.save();
  assert.equal(readJson(path.join(dir(first.archiveSnapshot), 'manifest.json')).parentSnapshot, b.snapshot);
  p.messages.push(msg('three'));
  await p.save({ version: 3 });
  const raw = filePath(dir(b.snapshot), near);
  fs.chmodSync(raw, 0o600);
  fs.appendFileSync(raw, '!');
  p.messages.push(msg('four'));
  await assert.rejects(p.save({ version: 4 }), /保全|字节|底本/);
  assert.equal(p.calls, 2);
  assert.equal(p.rows().length, 2);
  assert.notEqual(a.snapshot, b.snapshot);
});

test('phone stage no-op preserves the existing INDEX and does not cover anything', async t => {
  const p = book(t, []);
  write(p.projectDir, indexKey, indexText);
  const before = p.disk();
  const result = await p.save({ edit() {} });
  assert.equal(result.archiveUpdated, false);
  assert.deepEqual(p.disk(), before);
  assert.deepEqual(p.rows(), []);
  assert.deepEqual(list(p.stages), []);
});

test('phone stage retry ticket binds only raw stage bytes, including null INDEX', async t => {
  const p = book(t);
  write(p.projectDir, indexKey, indexText);
  const op = await interrupted(t, p);
  const result = await p.save({ message: '归档', beforeFinish({ reuse, stage, beforeHashes }) {
    assert.equal(reuse.opId, op);
    assert.equal(beforeHashes[indexKey], hash(indexText));
    assert.equal(reuse.hashes[indexKey], null);
    assert.deepEqual(reuse.hashes, readStage(stage).hashes);
  } });
  assert.equal(result.archiveOpId, op);
  assert.equal(p.calls, 1);
  assert.equal(p.disk().files[indexKey], indexText);
  assert.deepEqual(list(p.stages), []);
});

test('phone stage rejects a prefilled ticket from an older writer once and preserves its directory', async t => {
  const p = book(t);
  write(p.projectDir, indexKey, indexText);
  const before = p.disk();
  await assert.rejects(p.save({ beforeFinish(archive) {
    write(archive.stage.dir, indexKey, indexText);
    rememberCandidate(archive, readStage(archive.stage).hashes);
    throw Error('旧版中断');
  } }), /旧版中断/);
  const [op] = list(p.stages), dir = path.join(p.stages, op), old = readDisk(dir, layout);
  await assert.rejects(p.save(), /无法安全复用/);
  assert.equal(p.calls, 1);
  assert.deepEqual(p.disk(), before);
  assert.deepEqual(p.rows(), []);
  assert.notEqual((await p.save()).archiveOpId, op);
  assert.deepEqual(readDisk(dir, layout), old);
  assert.deepEqual(list(p.stages), [op]);
});

for (const status of ['untracked', 'expired', 'pending']) {
  test('phone stage never removes prefilled evidence / ' + status, async t => {
    const p = book(t);
    write(p.projectDir, indexKey, indexText);
    let captured;
    const opts = { confirm: false, beforeFinish(a) { captured = a; } };
    if (status === 'pending') await p.save(opts);
    else await assert.rejects(p.save({ beforeFinish(a) { captured = a; throw Error('中断'); } }), /中断/);
    const { stage, opId } = captured;
    write(stage.dir, indexKey, indexText);
    const old = readStage(stage);
    if (status !== 'untracked') rememberCandidate(captured, old.hashes);
    if (status === 'expired') {
      const now = Date.now();
      t.mock.method(Date, 'now', () => now + 86_400_001);
    }
    const result = await p.save();
    assert.equal(result.archiveOpId === opId, status === 'pending');
    assert.equal(p.calls, status === 'pending' ? 1 : 2);
    assert.deepEqual(p.rows().map(r => r.coveragePending), [false]);
    assert.deepEqual(list(p.stages), [opId]);
    assert.deepEqual(readStage(stage), old);
  });
}

for (const kind of ['directory', 'symlink', 'hardlink']) test('phone stage rejects non-regular INDEX / ' + kind, async t => {
  const p = book(t), before = p.disk();
  let target;
  await assert.rejects(p.save({ beforeFinish({ stage }) {
    target = filePath(stage.dir, indexKey, true);
    if (kind === 'directory') fs.mkdirSync(target);
    else if (kind === 'symlink') fs.symlinkSync(filePath(p.projectDir, 'record.md'), target);
    else fs.linkSync(filePath(stage.dir, 'record.md'), target);
  } }), /候选目录禁止/);
  assert.ok(fs.lstatSync(target));
  assert.deepEqual(p.disk(), before);
  assert.deepEqual(p.rows(), []);
});

for (const changed of [true, false]) test('phone stage late INDEX blocks cleanup / changed=' + changed, async t => {
  const p = book(t, changed ? original : []);
  if (changed) write(p.projectDir, indexKey, indexText);
  const before = p.disk();
  let stage;
  await assert.rejects(p.save({ edit(dir) { stage = dir; if (changed) fill(dir); },
    beforeConfirm() { write(stage, indexKey, indexText); } }), /候选目录或内容已变化/);
  assert.equal(readDisk(stage, layout).files[indexKey], indexText);
  if (!changed) {
    assert.deepEqual(p.rows(), []);
    assert.deepEqual(p.disk(), before);
    return;
  }
  const [row] = p.rows();
  assert.equal(row.coveragePending, true);
  assert.equal((await p.save()).archiveOpId, row.opId);
  assert.equal(p.calls, 1);
  assert.deepEqual(p.rows().map(r => r.coveragePending), [false]);
  assert.equal(readDisk(stage, layout).files[indexKey], indexText);
});

test('phone stage rechecks INDEX after selecting a reusable candidate', async t => {
  const p = book(t);
  write(p.projectDir, indexKey, indexText);
  const op = await interrupted(t, p), before = p.disk();
  await assert.rejects(p.save({ beforeFinish({ stage, reuse }) {
    assert.equal(reuse.opId, op);
    write(stage.dir, indexKey, indexText);
  } }), /编年史.*保留候选/);
  assert.equal(p.calls, 1);
  assert.deepEqual(p.rows(), []);
  assert.deepEqual(p.disk(), before);
  assert.equal(readDisk(path.join(p.stages, op), layout).files[indexKey], indexText);
});

for (const action of ['remove', 'create', 'line endings']) test('phone stage blocks formal INDEX drift / ' + action, async t => {
  const p = book(t);
  if (action !== 'create') write(p.projectDir, indexKey, indexText);
  const before = p.disk(), commit = t.mock.method(tx, 'commitLayeredArchive');
  let external;
  await assert.rejects(p.save({ beforeFinish() {
    if (action === 'remove') fs.unlinkSync(filePath(p.projectDir, indexKey));
    else write(p.projectDir, indexKey, indexText.replaceAll('\r\n', '\n'));
    external = p.disk();
  } }), /正式档案.*外部变更/);
  assert.notEqual(before.hashes[indexKey], external.hashes[indexKey]);
  assert.equal(commit.mock.callCount(), 0);
  assert.deepEqual(p.disk(), external);
  assert.deepEqual(p.rows(), []);
  assert.equal(list(p.stages).length, 1);
});

test('phone stage retry identity includes formal raw INDEX bytes even at equal canonical revision', async t => {
  const p = book(t);
  write(p.projectDir, indexKey, indexText);
  let baseRev;
  const op = await interrupted(t, p, { beforeFinish(a) { baseRev = a.baseRev; } });
  const lf = indexText.replaceAll('\r\n', '\n');
  write(p.projectDir, indexKey, lf);
  const result = await p.save({ beforeFinish(a) { assert.equal(a.baseRev, baseRev); } });
  assert.notEqual(result.archiveOpId, op);
  assert.equal(p.calls, 2);
  assert.equal(p.disk().files[indexKey], lf);
  assert.deepEqual(list(p.stages), [op]);
});

test('unchanged full source resumes the exact operation without a second model call, including harmless OOC', async t => {
  const p = book(t), opId = await interrupted(t, p);
  p.messages.push({ ...msg('aside'), isOoc: true });
  const result = await p.save();
  assert.equal(p.calls, 1);
  assert.equal(result.archiveOpId, opId);
  assert.deepEqual(p.rows()[0].coveredTurnRefs, ['one', 'two']);
  assert.deepEqual(list(p.stages), []);
});

test('a legal candidate survives switching between the two archive command spellings', async t => {
  const p = book(t), opId = await interrupted(t, p, { message: '归档' });
  const result = await p.save();
  assert.equal(p.calls, 1);
  assert.equal(result.archiveOpId, opId);
  assert.deepEqual(list(p.stages), []);
});

for (const change of ['variant', 'text', 'append', 'model', 'session', 'protocol', 'partial suffix']) {
  test('a changed ' + change + ' invalidates an uncommitted candidate', async t => {
    const p = book(t);
    if (change === 'partial suffix') p.messages.push(msg('third', 'x'.repeat(95990)));
    const opId = await interrupted(t, p);
    if (change === 'variant') p.messages[1].activeVariantId = 'right';
    if (change === 'text') p.messages[1].text = '换一句。';
    if (change === 'append') p.messages.push(msg('new'));
    if (change === 'model') p.model = 'other';
    if (change === 'session') p.sessionId = 'session_b';
    if (change === 'partial suffix') p.messages.at(-1).text = 'y'.repeat(95990);
    if (change === 'protocol') {
      fs.mkdirSync(path.join(p.projectDir, '世界书'));
      fs.writeFileSync(path.join(p.projectDir, '世界书/00_存档协议.md'), '新协议');
    }
    const done = await p.save();
    assert.equal(p.calls, 2);
    assert.notEqual(done.archiveOpId, opId);
    assert.equal(done.archiveRemainingTurns, change === 'partial suffix' ? 1 : 0);
    assert.deepEqual(list(p.stages), [opId]);
  });
}

for (const change of ['bytes', 'directory', 'link', 'unknown entry']) {
  test('an altered stage cannot be reused or removed / ' + change, async t => {
    const p = book(t), opId = await interrupted(t, p), dir = path.join(p.stages, opId);
    const before = p.disk();
    if (change === 'bytes') write(dir, 'near.md', '改过的候选');
    if (change === 'directory') { fs.renameSync(dir, dir + '-old'); fs.cpSync(dir + '-old', dir, { recursive: true }); }
    if (change === 'link') { fs.unlinkSync(filePath(dir, 'near.md')); fs.symlinkSync(filePath(p.projectDir, 'near.md'), filePath(dir, 'near.md')); }
    if (change === 'unknown entry') fs.writeFileSync(path.join(dir, 'unrelated'), '请勿删除');
    await assert.rejects(p.save(), /无法安全复用/);
    assert.equal(p.calls, 1);
    assert.deepEqual(p.disk(), before);
    assert.deepEqual(p.rows(), []);
    assert.ok(fs.existsSync(dir));
    assert.notEqual((await p.save()).archiveOpId, opId);
    assert.ok(fs.existsSync(dir));
  });
}

test('expiry removes only a provably owned stage under its own lease', async t => {
  const p = book(t), q = book(t), op = await interrupted(t, p), foreignOp = await interrupted(t, q);
  const foreign = path.join(q.stages, foreignOp);
  write(foreign, 'near.md', '第三方改写');
  fs.mkdirSync(path.join(p.stages, 'unknown'));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 86_400_001);
  assert.notEqual((await p.save()).archiveOpId, op);
  assert.deepEqual(list(p.stages), ['unknown']);
  assert.ok(fs.existsSync(foreign));
  assert.notEqual((await q.save()).archiveOpId, foreignOp);
  assert.equal(fs.readFileSync(filePath(foreign, 'near.md'), 'utf8'), '第三方改写');
});

test('an unconfirmed WAL replays only its immutable prefix and leaves newly appended messages for the next batch', async t => {
  const p = book(t);
  const first = await p.save({ confirm: false });
  const before = p.disk();
  p.messages.push(msg('three'));
  const receipt = await p.save();
  assert.equal(p.calls, 1);
  assert.equal(receipt.archiveOpId, first.archiveOpId);
  assert.equal(receipt.archivePartialBatch, true);
  assert.equal(receipt.archiveRemainingTurns, 1);
  assert.deepEqual(p.disk(), before);
  assert.equal(p.rows().length, 1);
  assert.deepEqual(p.rows()[0].coveredTurnRefs, ['one', 'two']);
  const next = await p.save({ version: 3 });
  assert.equal(next.archiveRemainingTurns, 0);
  assert.deepEqual(p.rows().find(r => r.newVersion === 3).coveredTurnRefs, ['three']);
});

test('a pending WAL rejects a changed covered message or a different session without falling back to model generation', async t => {
  const p = book(t), saved = await p.save({ confirm: false }), disk = p.disk();
  p.sessionId = 'session_b';
  await assert.rejects(p.save(), /原会话/);
  p.sessionId = 'session_a';
  p.messages[0].text = '改写';
  await assert.rejects(p.save(), /恢复|分支/);
  assert.deepEqual(p.disk(), disk);
  assert.equal(p.rows()[0].coveragePending, true);
  p.messages = structuredClone(original);
  assert.equal((await p.save()).archiveOpId, saved.archiveOpId);
  assert.equal(p.calls, 1);
});

test('recovery tolerates a crash between operation and history publication and missing model workspace', async t => {
  const p = book(t), first = await p.save({ confirm: false });
  fs.rmSync(path.join(p.stages, first.archiveOpId), { recursive: true });
  const file = path.join(p.txDir, 'operations', hash(first.archiveOpId) + '.json');
  writeAtomicJson(file, { ...readJson(file), coveragePending: false });
  assert.equal((await p.save()).archiveOpId, first.archiveOpId);
  assert.equal(p.rows()[0].coveragePending, false);
  assert.equal(p.calls, 1);
});

test('a changed live session before WAL publication cannot consume the originally captured batch', async t => {
  const p = book(t), before = p.disk();
  await assert.rejects(p.save({ beforeFinish: () => { p.messages[1].activeVariantId = 'new'; } }), /发生变化/);
  assert.deepEqual(p.rows(), []);
  assert.deepEqual(p.disk(), before);
});

test('same-byte restore invalidates an earlier uncommitted candidate and coverage follows the restored snapshot', async t => {
  const p = book(t), base = await tx.preserveBaseline(p);
  const op = await interrupted(t, p);
  const transition = await tx.restoreVaultSnapshot({ ...p, snapshot: base.snapshot, opId: 'reset', baseRev: base.newRev });
  assert.equal(transition.ok, true);
  const next = await p.save();
  assert.notEqual(next.archiveOpId, op);
  assert.equal(p.calls, 2);
  await tx.restoreVaultSnapshot({ ...p, snapshot: base.snapshot, opId: 'rewind', baseRev: next.archiveRev });
  const repeated = await p.save();
  assert.equal(repeated.archiveVersion, 2);
  assert.equal(p.calls, 3);
  assert.deepEqual(p.rows().find(r => r.opId === repeated.archiveOpId).coveredTurnRefs, ['one', 'two']);
  assert.equal(p.disk().files['near.md'].split('打开了伞。').length, 2);
});

test('large batches reserve real manifest space for scene metadata and preserve every message in order', async t => {
  const messages = Array.from({ length: 1800 }, (_, i) => msg('msg_' + String(i).padStart(70, '0'), '雨'));
  const p = book(t, messages);
  let version = 2, receipt;
  do {
    assert.ok(version < 7);
    receipt = await p.save({ version: version++ });
    const file = path.join(p.stateDir, 'archive-vault', p.bookId, receipt.archiveSnapshot, 'manifest.json');
    assert.ok(fs.statSync(file).size <= 256 * 1024);
    assert.ok(readJson(file).sceneMap);
  } while (receipt.archiveRemainingTurns);
  assert.ok(p.calls > 1);
  assert.deepEqual(p.rows().sort((a, b) => a.newVersion - b.newVersion).flatMap(r => r.coveredTurnRefs), messages.map(m => m.id));
});

test('first volume turn requires preservation before generation, confirms once and rejects frozen prose', async t => {
  const p = book(t), key = 'chronicle_index.md';
  const prose = '我把车票放在雨伞旁。她绕过空荡荡的候车室，把先前借去的自动铅笔放回铁盒。';
  const prefix = '## 前夜\r\n' + prose + '\r\n' + 'x'.repeat(131000);
  const old = '## 站台末尾\r\n' + '甲'.repeat(2600);
  write(p.projectDir, key, prefix);
  write(p.projectDir, 'near.md', '状态版本：v1\n' + old);
  const before = p.disk();
  function edit(dir, archive) {
    assert.equal(archive.inlineContext.files[key], undefined);
    assert.equal(readStage(archive.stage).hashes[key], null);
    fill(dir);
    write(dir, 'near.md', '状态版本：v2\n## 新场｜今晨\n' + '乙'.repeat(100));
  }
  assert.ok(Buffer.byteLength(prefix) >= 128 * 1024);
  await assert.rejects(p.save({ edit }), /preserve-baseline/);
  assert.deepEqual(p.disk(), before);
  assert.equal(p.calls, 0);
  assert.deepEqual(list(p.stages), []);
  const base = await tx.preserveBaseline(p);
  const saved = await p.save({ edit, confirm: false });
  assert.equal(p.disk().files[key], '# 编年史\n\n' + old);
  assert.equal(p.rows()[0].coveragePending, true);
  const op = path.join(p.txDir, 'operations', hash(saved.archiveOpId) + '.json');
  writeAtomicJson(op, { ...readJson(op), coveragePending: false });
  assert.equal((await p.save()).archiveOpId, saved.archiveOpId);
  assert.equal(p.calls, 1);
  assert.equal(p.rows().length, 1);
  assert.equal(p.rows()[0].coveragePending, false);
  const read = r => readJson(path.join(p.stateDir, 'archive-vault', p.bookId, r.archiveSnapshot, 'manifest.json'));
  assert.equal(read(saved).chronicleVolume.prevVolumeSnapshot, base.snapshot);
  const corrected = await p.save({ edit(dir) {
    write(dir, 'record.md', p.disk().files['record.md'] + '补正。');
  } });
  assert.deepEqual(read(corrected).chronicleVolume, read(saved).chronicleVolume);
  assert.deepEqual(read(corrected).sceneMap, read(saved).sceneMap);
  p.messages.push(msg('three'));
  await assert.rejects(p.save({ edit(dir) {
    fill(dir, 3);
    write(dir, 'near.md', '状态版本：v3\n## 续场｜风景\n' + prose + '她离开了。');
  } }), /重复.*保留候选/);
  assert.equal(p.rows().length, 2);
  const frozen = filePath(path.join(p.stateDir, 'archive-vault', p.bookId, base.snapshot), key);
  const { openSync } = fs;
  let reads = 0;
  const count = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === frozen) reads++;
    return openSync(file, ...args);
  });
  const next = await p.save({ version: 3, message: '归档' });
  count.mock.restore();
  assert.equal(reads, 1, 'read each prior INDEX once during an incremental phone save');
  assert.deepEqual(read(next).chronicleVolume, read(saved).chronicleVolume);
  assert.deepEqual(p.rows().find(row => row.newVersion === 3).coveredTurnRefs, ['three']);
});

test('full INDEX without new messages permits a correction, a smaller INDEX permits a first save', async t => {
  const p = book(t, []), q = book(t);
  write(p.projectDir, 'chronicle_index.md', 'a'.repeat(131072));
  write(q.projectDir, 'chronicle_index.md', 'b'.repeat(131071));
  const saved = await p.save({ edit(dir) { write(dir, 'record.md', p.disk().files['record.md'] + '订正。'); } });
  assert.equal(saved.archiveVersion, 1);
  assert.equal((await q.save()).archiveVersion, 2);
  assert.equal(p.calls, 1);
  assert.equal(q.calls, 1);
});

test('below threshold a real turn reports missing preservation without rejecting the candidate', async t => {
  const p = book(t);
  write(p.projectDir, 'chronicle_index.md', 'a'.repeat(131071));
  write(p.projectDir, 'near.md', '状态版本：v1\n' + 'b'.repeat(7990));
  const before = p.disk();
  for (const message of ['((存档))', '归档']) {
    await assert.rejects(p.save({ message }), error => {
      assert.match(error.message, /preserve-baseline/);
      assert.doesNotMatch(error.message, /重新生成|重发|可发送/);
      return error.code === 'BASELINE_REQUIRED' && !error.invalidCandidate;
    });
  }
  assert.equal(p.calls, 1);
  assert.equal(list(p.stages).length, 1);
  assert.equal(readDisk(path.join(p.stages, list(p.stages)[0]), layout).hashes[indexKey], null);
  assert.deepEqual(p.disk(), before);
  assert.deepEqual(p.rows(), []);
  await tx.preserveBaseline(p);
  assert.equal((await p.save()).archiveVersion, 2);
});

function sameByteSeal(p, layout) {
  const { canonicalRevForLayout } = require('./services/save-core.cjs');
  const files = p.disk().files;
  delete files['AGENTS.md'];
  const baseRev = canonicalRevForLayout(files, layout);
  return (opId, coveredRange) => tx.commitLayeredArchive({ ...p, files, baseRev, opId, layout, coveredRange });
}

for (const action of ['verify', 'plain verify', 'phone', 'seal', 'restore', 'pending', 'sync']) {
  test('lost operation plus same-byte HEAD rollback fails closed / ' + action, async t => {
    const p = book(t), seal = sameByteSeal(p, layout), head = path.join(p.txDir, 'vault-head.json');
    const a = await seal('A'), old = readJson(head), b = await seal('B');
    assert.equal(a.newRev, b.newRev);
    writeAtomicJson(head, old);
    const missing = path.join(p.txDir, 'operations', hash('B') + '.json');
    fs.unlinkSync(missing);
    const problem = /HEAD|代次|回执|指针/;
    if (action === 'plain verify') assert.throws(() => tx.verifyArchive(p), problem);
    if (action === 'verify') assert.throws(() => tx.verifyArchive({ ...p, snapshot: a.snapshot }), problem);
    if (action === 'phone') await assert.rejects(p.save(), problem);
    if (action === 'seal') await assert.rejects(seal('C'), problem);
    if (action === 'restore') await assert.rejects(tx.restoreVaultSnapshot({ ...p, opId: 'back',
      snapshot: a.snapshot, baseRev: a.newRev }), problem);
    if (action === 'pending') await assert.rejects(tx.recoverArchive({ ...p, pendingOnly: true }), problem);
    if (action === 'sync') assert.throws(() => require('./services/sync-files.cjs')
      .archiveHistory(p.stateDir, p.projectDir, p.bookId), problem);
    assert.equal(p.calls, 0);
    assert.deepEqual(list(p.stages), []);
    assert.deepEqual(readJson(head), old);
    assert.equal(fs.existsSync(missing), false);
    assert.equal(p.rows().length, 2);
  });
}

for (const fault of ['reverted', 'missing', 'operation', 'older receipt', 'confirmation']) {
  test('rich legacy preflight blocks the CLI / ' + fault, async t => {
    const p = book(t), head = path.join(p.txDir, 'vault-head.json');
    fs.unlinkSync(filePath(p.projectDir, 'near.md'));
    write(p.projectDir, 'state.json', '{"stage":1,"state_version":1}');
    const seal = sameByteSeal(p, 'legacy_v1');
    await seal('A');
    const old = readJson(head);
    await seal('B');
    const file = id => path.join(p.txDir, 'operations', hash(id) + '.json');
    if (fault === 'reverted') writeAtomicJson(head, old);
    if (fault === 'missing') fs.unlinkSync(head);
    if (fault === 'operation') fs.unlinkSync(file('B'));
    if (fault === 'older receipt') fs.unlinkSync(file('A'));
    if (fault === 'confirmation') writeAtomicJson(file('B'), { ...readJson(file('B')), requiresConfirmation: true });
    await assert.rejects(p.save({ edit() {} }), /HEAD|代次|回执|指针|确认/);
    assert.equal(p.calls, 0);
    assert.deepEqual(list(p.stages), []);
  });
}

test('fully delivered same-byte B fences a reverted A before phone generation, phone commit and desktop seal', async t => {
  const p = book(t);
  const { activeArchiveContext } = require('./storage/archive-lineage.cjs');
  const seal = sameByteSeal(p, layout);
  const first = await seal('A'), head = path.join(p.txDir, 'vault-head.json');
  const a = readJson(head), baseRev = first.newRev;
  const { sceneSource } = activeArchiveContext({ ...p, captureSource: true }, p.disk());
  const request = { ...p, opId: 'stale-save', baseRev, beforeHashes: p.disk().hashes, sceneSource,
    files: { 'record.md': '# 小站 剧情记录\n状态版本：v2\n出站。',
      'state.json': '{"stage":1,"state_version":2}', 'near.md': '状态版本：v2\n## 新场｜出发\n列车开走了。' },
    sourceDevice: 'phone_official', coveredRange: { sessionId: p.sessionId, coveredTurnRefs: ['one'] } };
  const second = await seal('B', request.coveredRange);
  assert.equal(first.newRev, second.newRev);
  const b = readJson(head);
  writeAtomicJson(head, a);
  await assert.rejects(p.save(), /HEAD|代次|指针/);
  assert.equal(p.calls, 0);
  await assert.rejects(tx.commitLayeredArchive(request), /HEAD|代次|指针/);
  await assert.rejects(seal('C'), /HEAD|代次|指针/);
  assert.equal(p.rows().length, 2);
  assert.deepEqual(readJson(head), a);
  writeAtomicJson(head, b);
  const restored = await tx.restoreVaultSnapshot({ ...p, baseRev, opId: 'back-to-A', snapshot: first.snapshot });
  assert.equal(restored.generation, 3);
  assert.equal((await p.save()).archiveVersion, 2);
  assert.equal(p.calls, 1);
  assert.equal(readJson(head).generation, 4);
});

async function turnedBook(t) {
  const p = book(t), key = 'chronicle_index.md', prefix = 'v'.repeat(131072);
  write(p.projectDir, key, prefix);
  write(p.projectDir, 'near.md', '状态版本：v1\n' + 'a'.repeat(7990));
  const base = await tx.preserveBaseline(p), first = await p.save();
  return { p, base, first, prefix, key };
}

for (const key of ['near.md', 'cast_memory.json']) for (const hook of ['beforeFinish', 'beforeConfirm']) {
  test('preserved revisions: cached frozen root guards ' + key + ' at ' + hook, async t => {
    const { p, base } = await turnedBook(t), before = p.disk();
    const raw = filePath(path.join(p.stateDir, 'archive-vault', p.bookId, base.snapshot), key, true);
    p.messages.push(msg('more'));
    await assert.rejects(p.save({ version: 3, [hook]() {
      if (key === 'near.md') {
        fs.chmodSync(raw, 0o600);
        fs.appendFileSync(raw, '!');
      } else fs.writeFileSync(raw, '{}');
    } }), /底本|保全|变化/);
    if (hook === 'beforeFinish') assert.deepEqual(p.disk(), before);
    else assert.equal(p.rows().find(row => row.newVersion === 3).coveragePending, true);
  });
}

test('a frozen INDEX replaced during the CLI cannot reuse its cached bytes', async t => {
  const { p, base, key, prefix } = await turnedBook(t), before = p.disk();
  p.messages.push(msg('more'));
  const old = filePath(path.join(p.stateDir, 'archive-vault', p.bookId, base.snapshot), key);
  await assert.rejects(p.save({ version: 3, beforeFinish() {
    const st = fs.statSync(old);
    fs.unlinkSync(old);
    fs.writeFileSync(old, prefix.replace('v', 'z'));
    fs.utimesSync(old, st.atime, st.mtime);
  } }), /卷|底本|校验/);
  assert.deepEqual(p.disk(), before);
  assert.equal(p.rows().length, 1);
});

test('a changed publishing generation cannot acknowledge a pending save', async t => {
  const p = book(t), head = path.join(p.txDir, 'vault-head.json');
  let original;
  await assert.rejects(p.save({ beforeConfirm() {
    original = readJson(head);
    writeAtomicJson(head, { ...original, generation: original.generation + 1 });
  } }), /代次|确认|指针/);
  assert.equal(p.rows()[0].coveragePending, true);
  writeAtomicJson(head, original);
  assert.equal((await p.save()).archiveOpId, original.opId);
  assert.equal(p.calls, 1);
  assert.equal(p.rows()[0].coveragePending, false);
});

test('volume phone save opens each historical manifest and operation at most once per lease', async t => {
  const { p, base } = await turnedBook(t);
  for (const n of [3, 4]) { p.messages.push(msg('m' + n)); await p.save({ version: n }); }
  const prior = p.rows(), dir = id => path.join(p.stateDir, 'archive-vault', p.bookId, id);
  const names = [base.snapshot, ...prior.map(row => row.snapshot)].map(id => path.join(dir(id), 'manifest.json'));
  const ops = prior.map(row => path.join(p.txDir, 'operations', hash(row.opId) + '.json'));
  const wal = prior.map(row => path.join(p.txDir, row.txId + '.json'));
  const history = prior.map(row => path.join(p.txDir, 'history', row.txId + '.json'));
  const { openSync, readdirSync } = fs, reads = new Map(), listings = { operations: 0, history: 0 };
  const enumeration = t.mock.method(fs, 'readdirSync', (file, ...args) => {
    if (path.dirname(file) === p.txDir && Object.hasOwn(listings, path.basename(file))) listings[path.basename(file)]++;
    return readdirSync(file, ...args);
  });
  const spy = t.mock.method(fs, 'openSync', (file, ...args) => {
    reads.set(file, (reads.get(file) ?? 0) + 1);
    return openSync(file, ...args);
  });
  p.messages.push(msg('m5'));
  await p.save({ version: 5 });
  spy.mock.restore();
  enumeration.mock.restore();
  t.diagnostic('phone directory reads ' + JSON.stringify(listings));
  const count = list => list.reduce((n, f) => n + (reads.get(f) ?? 0), 0);
  const metrics = { manifests: count(names), operations: count(ops), wal: count(wal), history: count(history),
    frozen: count([filePath(dir(base.snapshot), 'chronicle_index.md')]) };
  t.diagnostic('phone reads ' + JSON.stringify(metrics));
  assert.deepEqual(metrics, { manifests: 4, operations: 3, wal: 0, history: 1, frozen: 1 });
  assert.ok(listings.operations <= 3 && listings.history <= 3);
  for (const f of [...names, ...ops]) assert.equal(reads.get(f), 1);
});

for (const hook of ['beforeFinish', 'beforeConfirm']) for (const kind of ['manifest', 'operation']) {
  test('a replaced ancestor invalidates phone cache / ' + hook + ' / ' + kind, async t => {
    const { p, first } = await turnedBook(t), confirm = hook === 'beforeConfirm';
    assert.equal(readJson(path.join(p.stateDir, 'archive-vault', p.bookId, first.archiveSnapshot, 'manifest.json')).chronicleVolume.volumeNumber, 2);
    p.messages.push(msg('next'));
    if (!confirm) { await p.save({ version: 3 }); p.messages.push(msg('last')); }
    const file = kind === 'operation' ? path.join(p.txDir, 'operations', hash(first.archiveOpId) + '.json')
      : path.join(p.stateDir, 'archive-vault', p.bookId, first.archiveSnapshot, 'manifest.json');
    const before = p.disk(), row = readJson(file), head = path.join(p.txDir, 'vault-head.json');
    let published;
    await assert.rejects(p.save({ version: confirm ? 3 : 4, [hook]() {
      published = readJson(head);
      const st = fs.statSync(file);
      writeAtomicJson(file, { ...row, saveId: 'sv_0000000000000000' });
      fs.utimesSync(file, st.atime, st.mtime);
    } }), /回执|清单|变化|底本/);
    assert.deepEqual(readJson(head), published);
    assert.equal(p.rows().length, 2);
    if (!confirm) return assert.deepEqual(p.disk(), before);
    const pending = () => p.rows().find(r => r.opId === published.opId).coveragePending;
    assert.equal(pending(), true);
    assert.equal(readJson(path.join(p.txDir, 'operations', hash(published.opId) + '.json')).coveragePending, true);
    writeAtomicJson(file, row);
    assert.equal((await p.save()).archiveOpId, published.opId);
    assert.equal(pending(), false);
    assert.equal(p.calls, 2);
  });
}

test('phone official layered save advances stage 10 to 11 to 12 and rejects 13 without mutating disk or ledger', async t => {
  const p = book(t);
  const state = (version, stage) => JSON.stringify({ stage, state_version: version, archive_layout: layout });
  write(p.projectDir, 'state.json', state(1, 10));
  let parent = (await tx.preserveBaseline(p)).snapshot;
  const save = (version, stage) => p.save({ edit(dir) {
    fill(dir, version);
    write(dir, 'state.json', state(version, stage));
  } });
  for (const [version, stage] of [[2, 11], [3, 12]]) {
    if (version === 3) p.messages.push(msg('three'));
    const result = await save(version, stage);
    assert.equal(result.archiveUpdated, true);
    assert.equal(result.archiveVersion, version);
    assert.equal(result.archiveLayout, layout);
    assert.equal(p.disk().files['state.json'], state(version, stage));
    assert.equal(tx.verifyArchive({ ...p, snapshot: result.archiveSnapshot }).newRev, result.archiveRev);
    const receipt = p.rows().find(r => r.newVersion === version);
    assert.equal(receipt.parentSnapshot, parent);
    assert.equal(receipt.coveragePending, false);
    parent = result.archiveSnapshot;
  }
  const before = p.disk(), ledger = p.rows();
  p.messages.push(msg('four'));
  await assert.rejects(save(4, 13), /阶段须为 0–12/);
  assert.deepEqual(p.disk(), before);
  assert.deepEqual(p.rows(), ledger);
  assert.equal(tx.verifyArchive({ ...p, snapshot: parent }).ok, true);
});
