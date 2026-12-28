'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fork, spawnSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { canonicalRev, canonicalRevForLayout, detectArchiveLayout } = require('./services/save-core.cjs');
const { validateArchive, validateStoredArchive } = require('./storage/archive-files.cjs');
const tx = require('./storage/archive-tx-store.cjs');
const { createSyncPush } = require('./services/sync-push.cjs');
const { createDesktopArchiveService } = require('./services/desktop-archive-service.cjs');
const { ensureBookBinding } = require('./storage/book-registry.cjs');

const cli = path.join(__dirname, 'scripts/seal-archive.cjs');
const paths = { 'record.md': '剧情记录.md', 'near.md': '存档/近场.md', 'state.json': '关系状态.json',
  'cast_memory.json': '角色智能体/配角记忆.json', 'chronicle_index.md': '存档/编年史/INDEX.md', 'AGENTS.md': 'AGENTS.md' };
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const header = '<!-- ZJ_ARCHIVE_AGENTS_MIRROR -->\r\n# 镜像  \r\n原样保留。\r\n\r\n';
const layered = 'layered_v2';
const projectId = 'book_test';

function story(n, label = '风声') {
  return { 'record.md': '# 书名 剧情记录\n状态版本：v' + n + '\n\n留空白  \n\n',
    'near.md': '状态版本：v' + n + '\n' + label,
    'state.json': JSON.stringify({ state_version: n, stage: 10, recent_summary: '雨'.repeat(180) }) + '\n',
    'cast_memory.json': JSON.stringify({ state_version: n, actors: {} }),
    'chronicle_index.md': '卷一\n' };
}

function put(root, files) {
  for (const [key, value] of Object.entries(files)) {
    const file = path.join(root, paths[key]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  }
}

function disk(root) {
  return Object.fromEntries(Object.entries(paths).flatMap(([key, rel]) =>
    fs.existsSync(path.join(root, rel)) ? [[key, fs.readFileSync(path.join(root, rel), 'utf8')]] : []));
}

function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'layered-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, '书'), stateDir = path.join(root, 'state');
  fs.mkdirSync(projectDir);
  if (!files) {
    files = story(1);
    delete files['near.md'];
    delete files['chronicle_index.md'];
    delete files['cast_memory.json'];
    files['AGENTS.md'] = header + files['record.md'];
  }
  put(projectDir, files);
  const { bookId } = ensureBookBinding({ projectDir, stateDir, legacyProjectId: projectId, archetype: 'rich_tri_v2' });
  return { projectDir, stateDir, bookId, projectId };
}

const vault = (p, id) => path.join(p.stateDir, 'archive-vault', p.bookId, id);
const revision = p => canonicalRevForLayout(disk(p.projectDir), detectArchiveLayout(p.projectDir));
const command = (p, opId = 'seal-2', files = story(2)) => ({ ...p, opId, files, baseRev: revision(p) });
function runCli(p, sub, ...args) {
  return spawnSync(process.execPath, [cli, sub, '--project', p.projectDir, '--state', p.stateDir, '--book-id', p.bookId, ...args],
    { cwd: path.dirname(p.projectDir), encoding: 'utf8' });
}
function run(p, sub, ...args) {
  const out = runCli(p, sub, ...args);
  assert.equal(out.status, 0, out.stderr);
  const result = JSON.parse(out.stdout);
  assert.equal(result.ok, true);
  return result;
}

test('five ordered keys, legacy defaults, equal-byte near change and layout indicators', t => {
  const p = fixture(t), a = story(1), b = story(1, '雨声');
  assert.equal(detectArchiveLayout(p.projectDir), 'legacy_v1');
  assert.equal(canonicalRev(a), canonicalRev(b));
  assert.equal(Buffer.byteLength(a['near.md']), Buffer.byteLength(b['near.md']));
  const expected = Object.entries(a).map(([k, v]) => k + '\n' + Buffer.byteLength(v) + '\n' + v + '\n').join('');
  assert.equal(canonicalRevForLayout(a, layered), 'sha256:' + sha(expected));
  assert.notEqual(canonicalRevForLayout(a, layered), canonicalRevForLayout(b, layered));
  assert.notEqual(canonicalRevForLayout(a, layered), canonicalRevForLayout({ ...a, 'chronicle_index.md': '卷二\n' }, layered));
  for (const key of ['near.md', 'chronicle_index.md', 'state.json']) {
    put(p.projectDir, { [key]: key === 'state.json' ? '{"archive_layout":"layered_v2"}' : a[key] });
    assert.equal(detectArchiveLayout(p.projectDir), layered);
    fs.unlinkSync(path.join(p.projectDir, paths[key]));
  }
});

test('immutable baseline, idempotent retry, restore, alternate revision and lineage', async t => {
  const p = fixture(t), before = disk(p.projectDir);
  const base = await tx.preserveBaseline(p);
  assert.deepEqual(fs.readdirSync(p.stateDir).sort(), ['archive-vault', 'sync-state']);
  await assert.rejects(tx.preserveBaseline({ ...p, expectedHashes: { 'record.md': 'changed' } }), /基线/);
  const request = command(p);
  const saved = await tx.commitLayeredArchive(request);
  assert.equal(saved.ok, true);
  assert.equal(saved.newRev, revision(p));
  assert.equal(disk(p.projectDir)['AGENTS.md'], header + request.files['record.md']);
  assert.deepEqual(await tx.commitLayeredArchive(request), { ...saved, replayed: true });
  assert.equal((await tx.commitLayeredArchive({ ...request, files: story(2, '雨声') })).errorCode, 'OP_ID_CONFLICT');
  assert.equal((await tx.commitLayeredArchive({ ...request, opId: 'old-base' })).errorCode, 'EXTERNAL_CONFLICT');
  const restore = { ...p, opId: 'rollback', snapshot: base.snapshot, baseRev: saved.newRev };
  const restored = await tx.restoreVaultSnapshot(restore);
  assert.equal(restored.ok, true);
  assert.deepEqual(disk(p.projectDir), before);
  assert.deepEqual(await tx.restoreVaultSnapshot(restore), { ...restored, replayed: true });
  const second = await tx.commitLayeredArchive(command(p, 'branch-2', story(2, '雨声')));
  assert.match(saved.snapshot, /v000002\/rev_01_/);
  assert.match(second.snapshot, /v000002\/rev_02_/);
  for (const [i, step] of [saved, second].entries()) {
    const root = vault(p, step.snapshot);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json')));
    assert.equal(manifest.layoutRevision, i + 1);
    assert.equal(manifest.parentSnapshot, base.snapshot);
    assert.equal(manifest.agentsHeaderBytes, Buffer.byteLength(header));
    assert.equal(manifest.canonicalRev, step.newRev);
    assert.equal(manifest.mirrorSha256, sha(disk(root)['AGENTS.md']));
    assert.equal(manifest.files['near.md'].sha256, sha(i ? story(2, '雨声')['near.md'] : story(2)['near.md']));
    assert.equal(fs.statSync(path.join(root, 'manifest.json')).mode & 0o222, 0);
  }
  await tx.restoreVaultSnapshot({ ...p, opId: 'older-alt', snapshot: saved.snapshot, baseRev: second.newRev });
  assert.equal(revision(p), saved.newRev);
});

test('mirror write failure rolls back all files without a successful receipt or a new snapshot', async t => {
  const p = fixture(t), before = disk(p.projectDir), request = command(p);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (a, b) => {
    if (b === path.join(fs.realpathSync(p.projectDir), 'AGENTS.md')) throw Object.assign(Error('mirror failed'), { code: 'ENOSPC' });
    rename(a, b);
  });
  await assert.rejects(tx.commitLayeredArchive(request), /mirror failed/);
  mock.mock.restore();
  assert.deepEqual(disk(p.projectDir), before);
  assert.ok(!fs.existsSync(path.join(p.stateDir, 'archive-tx', p.bookId, 'operations', sha(request.opId) + '.json')));
  assert.ok(!fs.existsSync(vault(p, 'main/v000002/rev_01_' + sha(request.files['record.md']).slice(0, 8))));
  assert.equal((await tx.commitLayeredArchive(request)).ok, true);
});

test('preflight refuses version, UTF-8, budget, missing near, bad stage, summary and forged mirror before writing', async t => {
  const p = fixture(t), before = disk(p.projectDir);
  for (const patch of [
    { 'near.md': '状态版本：v99\n' }, { 'near.md': '雨'.repeat(3334) }, { 'near.md': '' },
    { 'record.md': story(1)['record.md'] }, { 'record.md': story(2)['record.md'] + '甲'.repeat(7200) },
    { 'near.md': '\ud800' }, { 'state.json': '{"stage":13,"state_version":2}' },
    { 'state.json': JSON.stringify({ state_version: 2, stage: 2, recent_summary: '甲'.repeat(261) }) },
    { 'cast_memory.json': '{"state_version":1}' }, { 'AGENTS.md': '伪造头' }
  ]) {
    const request = command(p, 'invalid', { ...story(2), ...patch });
    await assert.rejects(tx.commitLayeredArchive(request));
    assert.deepEqual(disk(p.projectDir), before);
  }
  const good = story(2);
  good['state.json'] = JSON.stringify({ state_version: 2, stage: 10, recent_summary: '雨'.repeat(260) }) + '\n';
  good['record.md'] += 'a'.repeat(21500 - Buffer.byteLength(good['record.md']));
  good['near.md'] = 'a'.repeat(10000);
  const ok = await tx.commitLayeredArchive(command(p, 'limit', good));
  assert.equal(ok.ok, true);
  assert.ok(ok.warnings.some(w => w.includes('17,000')));
  assert.ok(ok.warnings.some(w => w.includes('180')));
  assert.ok(ok.warnings.some(w => w.includes('8,000')));
  // AGENTS.md 24,000 B host truncation ceiling remains strictly enforced even when record <= 21,500 B.
  const oversizeHeader = header + 'b'.repeat(2500) + '\n';
  put(p.projectDir, { 'AGENTS.md': oversizeHeader + good['record.md'] });
  const next = story(3);
  next['record.md'] += 'a'.repeat(21500 - Buffer.byteLength(next['record.md']));
  await assert.rejects(tx.commitLayeredArchive(command(p, 'agents-cap', next)), /24,000/);
});

function stageFiles(n, stage, layout) {
  const files = story(n);
  files['state.json'] = JSON.stringify({ state_version: n, stage, archive_layout: layout });
  return layout === layered ? files : { 'record.md': files['record.md'], 'state.json': files['state.json'] };
}

test('layered stage advances from 10 to 11 to 12, verifies snapshots and restores between 11 and 12', async t => {
  const p = fixture(t, stageFiles(1, 10, layered));
  let parent = await tx.preserveBaseline(p);
  const snapshots = {};
  for (const [version, stage] of [[2, 11], [3, 12]]) {
    const files = stageFiles(version, stage, layered);
    const saved = await tx.commitLayeredArchive(command(p, 'stage-' + stage, files));
    assert.equal(saved.ok, true);
    assert.equal(saved.parentSnapshot, parent.snapshot);
    assert.deepEqual(disk(p.projectDir), files);
    assert.deepEqual(disk(vault(p, saved.snapshot)), files);
    assert.equal(tx.verifyArchive({ ...p, snapshot: saved.snapshot }).newRev, saved.newRev);
    snapshots[stage] = { saved, files };
    parent = saved;
  }
  const back = await tx.restoreVaultSnapshot({ ...p, opId: 'restore-11', snapshot: snapshots[11].saved.snapshot,
    baseRev: snapshots[12].saved.newRev });
  assert.equal(back.ok, true);
  assert.deepEqual(disk(p.projectDir), snapshots[11].files);
  assert.equal(tx.verifyArchive({ ...p, snapshot: snapshots[11].saved.snapshot }).newRev, snapshots[11].saved.newRev);
  const forward = await tx.restoreVaultSnapshot({ ...p, opId: 'restore-12', snapshot: snapshots[12].saved.snapshot,
    baseRev: back.newRev });
  assert.equal(forward.ok, true);
  assert.deepEqual(disk(p.projectDir), snapshots[12].files);
  assert.equal(tx.verifyArchive({ ...p, snapshot: snapshots[12].saved.snapshot }).newRev, snapshots[12].saved.newRev);
});

for (const layout of [layered, 'legacy_v1']) {
  test(layout + ' rejects invalid stages on write and read without replacing a valid archive', async t => {
    const max = layout === layered ? 12 : 10;
    const p = fixture(t, stageFiles(1, 0, layout));
    await tx.preserveBaseline(p);
    const before = stageFiles(2, max, layout);
    const saved = await tx.commitLayeredArchive({ ...command(p, 'limit', before), layout });
    assert.equal(saved.ok, true);
    const error = { message: '阶段须为 0–' + max };
    for (const stage of [max + 1, -1, 1.5, String(max), null, true, false, undefined, 1e20]) {
      const files = stageFiles(3, stage, layout);
      await assert.rejects(tx.commitLayeredArchive({ ...command(p, 'bad-stage', files), layout }), error);
      assert.throws(() => validateStoredArchive(files, layout), error);
      assert.deepEqual(disk(p.projectDir), before);
      assert.equal(tx.verifyArchive({ ...p, snapshot: saved.snapshot }).newRev, saved.newRev);
    }
    assert.ok(!fs.existsSync(vault(p, 'main/v000003')));
  });
}

function budgetFiles(n, bytes, points) {
  const record = story(n)['record.md'];
  return { 'record.md': record + 'a'.repeat(bytes - Buffer.byteLength(record)),
    'state.json': JSON.stringify({ state_version: n, stage: 1, recent_summary: '🌧'.repeat(points) }) };
}

test('legacy budget accepts 18,000 UTF-8 bytes and 180 code points, rejects each next unit before sealing', async t => {
  const p = fixture(t), before = disk(p.projectDir), layout = 'legacy_v1';
  const candidate = path.join(path.dirname(p.projectDir), 'candidate');
  const args = ['--candidate', candidate, '--layout', layout, '--op-id', 'limit', '--base-rev', revision(p)];
  for (const [bytes, points, error] of [[18001, 180, /18,000/], [18000, 181, /recent_summary.*180/]]) {
    const files = budgetFiles(2, bytes, points);
    put(candidate, files);
    const check = runCli(p, 'seal', ...args, '--check');
    assert.equal(check.status, 1);
    assert.match(JSON.parse(check.stderr).error, error);
    assert.throws(() => validateArchive(files, layout), error);
    await assert.rejects(tx.commitLayeredArchive({ ...command(p, 'limit', files), layout, restore: true }), error);
    assert.deepEqual(disk(p.projectDir), before);
    assert.ok(!fs.existsSync(path.join(p.stateDir, 'archive-vault')));
    assert.ok(!fs.existsSync(path.join(p.stateDir, 'archive-tx')));
  }
  put(candidate, budgetFiles(2, 18000, 180));
  assert.equal(run(p, 'seal', ...args, '--check').checkOnly, true);
  const saved = run(p, 'seal', ...args);
  assert.equal(run(p, 'verify', '--snapshot', saved.snapshot).newRev, saved.newRev);
});

test('layered budget keeps independent record, summary, near and marked mirror boundaries', () => {
  const files = (bytes, points) => ({ ...budgetFiles(2, bytes, points), 'near.md': '雨' });
  const check = f => validateArchive(f, layered);
  assert.deepEqual(check(files(17000, 180)).warnings, []);
  assert.deepEqual(check(files(17001, 180)).warnings, ['剧情记录超过 17,000 B 控量目标']);
  assert.deepEqual(check(files(17000, 181)).warnings, ['recent_summary 超过 180 字建议长度']);
  const max = { ...files(21500, 260), 'near.md': 'a'.repeat(10000) };
  const prefix = header + 'x'.repeat(23998 - Buffer.byteLength(header + max['record.md'])) + '\n';
  const mirror = prefix + max['record.md'];
  assert.equal(Buffer.byteLength(mirror), 23999);
  assert.equal(check({ ...max, 'AGENTS.md': mirror }).mirrorSha256, sha(mirror));
  assert.throws(() => check({ ...max, 'AGENTS.md': 'x' + mirror }), /24,000/);
  assert.throws(() => check(files(21501, 260)), /21,500/);
  assert.throws(() => check(files(21500, 261)), /recent_summary.*260/);
  assert.throws(() => check({ ...max, 'near.md': max['near.md'] + 'x' }), /10,000/);
});

// Construct a pre-fix committed legacy snapshot without asking the current writer to bypass validation.
function historicLegacy(t) {
  const files = budgetFiles(2, 21500, 260);
  files['AGENTS.md'] = header + files['record.md'];
  const p = fixture(t, files), canonicalRev = revision(p), txId = 'a'.repeat(32);
  const opId = 'historic', saveId = 'sv_0000000000000001', bookId = p.bookId;
  const snapshot = 'main/v000002/rev_01_' + sha(files['record.md']).slice(0, 8);
  const root = vault(p, snapshot), ledger = path.join(p.stateDir, 'archive-tx', bookId);
  const manifest = { schemaVersion: 1, bookId, branchId: 'main', layoutRevision: 1, archiveLayout: 'legacy_v1',
    storyVersion: 2, opId, saveId, canonicalRev, parentSnapshot: null, coveredRange: null, createdAtMs: 1,
    agentsHeaderBytes: Buffer.byteLength(header), mirrorSha256: sha(files['AGENTS.md']),
    files: Object.fromEntries(Object.entries(files).map(([key, value]) =>
      [key, { path: paths[key], bytes: Buffer.byteLength(value), sha256: sha(value) }])) };
  const manifestSha256 = sha(JSON.stringify(manifest));
  put(root, files);
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  fs.mkdirSync(path.join(ledger, 'operations'), { recursive: true });
  fs.writeFileSync(path.join(ledger, 'operations', sha(opId) + '.json'), JSON.stringify({ ok: true, bookId, opId,
    saveId, snapshot, manifestSha256, newVersion: 2, newRev: canonicalRev }));
  fs.writeFileSync(path.join(ledger, 'vault-head.json'), JSON.stringify({ snapshot, generation: 1, txId, manifestSha256 }));
  return { p, files, snapshot, canonicalRev };
}

test('historical legacy budget allows verification, restoration and a smaller child, never a new oversize proposal', async t => {
  const { p, files, snapshot, canonicalRev } = historicLegacy(t);
  const verify = () => tx.verifyArchive({ ...p, snapshot });
  assert.equal(verify().newRev, canonicalRev);
  assert.equal(tx.verifyArchive(p).newRev, canonicalRev);
  assert.equal((await tx.preserveBaseline(p)).snapshot, snapshot);
  const saved = await tx.commitLayeredArchive(command(p, 'switch', story(3)));
  const restore = { ...p, opId: 'restore-old', snapshot, baseRev: saved.newRev };
  assert.equal((await tx.restoreVaultSnapshot({ ...restore, checkOnly: true })).newRev, canonicalRev);
  assert.equal((await tx.restoreVaultSnapshot(restore)).newRev, canonicalRev);
  assert.deepEqual(disk(p.projectDir), files);
  assert.equal(verify().newRev, canonicalRev);
  const seal = (id, f) => tx.commitLayeredArchive({ ...command(p, id, f), layout: 'legacy_v1', snapshot });
  await assert.rejects(seal('oversize', budgetFiles(3, 18001, 180)), /18,000/);
  const child = await seal('slim', budgetFiles(3, 18000, 180));
  const manifest = JSON.parse(fs.readFileSync(path.join(vault(p, child.snapshot), 'manifest.json')));
  assert.equal(manifest.parentSnapshot, snapshot);
  assert.equal(tx.verifyArchive({ ...p, snapshot: child.snapshot }).newRev, child.newRev);
  put(vault(p, snapshot), { 'state.json': files['state.json'].replace('"stage":1', '"stage":2') });
  await assert.rejects(tx.restoreVaultSnapshot({ ...restore, opId: 'tampered', baseRev: child.newRev }), /SHA-256/);
  assert.equal(revision(p), child.newRev);
});

test('historical legacy budget still rejects data beyond the former hard limits', t => {
  assert.throws(() => tx.verifyArchive(fixture(t, budgetFiles(2, 21501, 180))), /21,500/);
  assert.throws(() => tx.verifyArchive(fixture(t, budgetFiles(2, 18000, 261))), /recent_summary.*260/);
});

test('real child processes serialize, stale leases recover, wrong token cannot remove a successor', async t => {
  const p = fixture(t);
  const mod = path.join(__dirname, 'storage/cross-process-lock.cjs');
  assert.ok(fs.existsSync(mod));
  const root = path.dirname(p.projectDir), log = path.join(root, 'calls');
  const src = [
    'const fs = require("node:fs"), { withArchiveFileLock } = require(process.argv[1]);',
    'const p = JSON.parse(process.argv[2]);',
    'process.once("message", () => withArchiveFileLock(p, {}, async () => {',
    '  fs.appendFileSync(process.argv[3], "enter " + process.pid + "\\n");',
    '  await new Promise(r => setTimeout(r, 45));',
    '  fs.appendFileSync(process.argv[3], "exit " + process.pid + "\\n");',
    '}).then(() => process.disconnect(), err => {console.error(err); process.exit(2)}));',
    'process.send("ready");'
  ].join('\n');
  const locks = path.join(p.stateDir, 'archive-locks'), lock = path.join(locks, p.bookId + '.lock');
  fs.mkdirSync(locks);
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: 'dead', acquiredAtMs: 1, expiresAtMs: Date.now() + 60000 }));
  const group = Array.from({ length: 5 }, () => fork('-e', [src, mod, JSON.stringify({ ...p, project: p.projectDir }), log],
    { cwd: root, execArgv: [], timeout: 8000 }));
  t.after(() => group.forEach(c => { if (c.exitCode == null) c.kill(); }));
  const finished = group.map(c => once(c, 'exit'));
  await Promise.all(group.map(c => once(c, 'message')));
  group.forEach(c => c.send('start'));
  for (const [code] of await Promise.all(finished)) assert.equal(code, 0);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 10);
  for (let i = 0; i < calls.length; i += 2) assert.equal(calls[i].replace('enter', 'exit'), calls[i + 1]);
  assert.equal(fs.existsSync(lock), false);
  const { withArchiveFileLock } = require(mod);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'expired', acquiredAtMs: 1, expiresAtMs: 2 }));
  await withArchiveFileLock({ ...p, project: p.projectDir }, {}, () => {
    const lease = JSON.parse(fs.readFileSync(lock));
    assert.ok(lease.expiresAtMs > lease.acquiredAtMs && lease.token !== 'expired');
    fs.writeFileSync(lock, JSON.stringify({ ...lease, token: 'another' }));
  });
  assert.equal(JSON.parse(fs.readFileSync(lock)).token, 'another');
});

test('layered WAL after process death recovers partial writes before replay', async t => {
  const p = fixture(t), request = command(p), before = disk(p.projectDir);
  const child = spawnSync(process.execPath, ['-e',
    'require(process.argv[1]).commitLayeredArchive({...JSON.parse(process.argv[2]),beforeRenameHook(key){if(key==="AGENTS.md")process.exit(72)}})',
    path.join(__dirname, 'storage/archive-tx-store.cjs'), JSON.stringify(request)], { cwd: path.dirname(p.projectDir) });
  assert.equal(child.status, 72, String(child.stderr));
  assert.notDeepEqual(disk(p.projectDir), before);
  const [recovery] = await tx.recoverPendingTransactions(p);
  assert.equal(recovery.status, 'rolled_back');
  assert.deepEqual(disk(p.projectDir), before);
  assert.equal((await tx.commitLayeredArchive(request)).ok, true);
});

test('old desktop and sync archive writers refuse layered books before proposal/fork, session-only remains enabled', async t => {
  const p = fixture(t, story(1)), book = { bookId: p.bookId, dir: p.projectDir, legacyProjectId: projectId,
    archetype: 'rich_tri_v2', det: { project: { path: p.projectDir, name: '演练' } } };
  const store = { sessions: {} };
  const deps = { STATE: p.stateDir, gatewayId: 'test', acquireProjectArchiveLock: async () => () => {},
    findRpSidecar: async () => ({}), getAppSession: () => ({ projectId, messages: [] }),
    mutateAppSessions: cb => cb(store), loadAppSessionsStore: () => structuredClone(store),
    sidecarRequest: async (_, method, uri) => ({ status: 200, json: uri.endsWith('/rp') ? { projects: [{ id: projectId }] } :
      { project: { id: projectId, path: p.projectDir } } }) };
  const desk = createDesktopArchiveService(deps), push = createSyncPush(deps, async () => book, () => {});
  const unsupported = e => e.code === 'UNSUPPORTED_ARCHIVE_LAYOUT' && e.status === 409;
  const body = { project: projectId, sessionId: 'sess_test', coveredTurns: [{ id: 'a', role: 'user', text: '话' }], rawEnvelope: '{}' };
  await assert.rejects(desk.proposeDesktopArchive({}, body, new AbortController().signal), unsupported);
  await assert.rejects(desk.commitDesktopArchive({}, body, new AbortController().signal), unsupported);
  const input = { schemaVersion: 1, bookId: p.bookId, sessions: [] };
  for (const archive of [{}, { archiveLayout: layered }]) {
    await assert.rejects(push.handle({}, {}, { ...input, archive }), unsupported);
  }
  assert.equal((await push.handle({}, {}, { ...input, archive: null })).ok, true);
  const sessions = [{ localSessionId: 'local_001122334455', headMsgId: 'u', nodes: [
    { id: 'u', parentId: '', role: 'user', text: '早上好', orderIndex: 0, tsMs: 20 }
  ] }];
  await assert.rejects(push.handle({}, {}, { ...input, archive: {}, sessions }), unsupported);
  assert.deepEqual(store.sessions, {});
  const success = await push.handle({}, {}, { ...input, sessions });
  assert.equal(success.sessions[0].headMsgId, 'u');
  assert.equal(Object.values(store.sessions)[0].messages[0].text, '早上好');
  fs.unlinkSync(path.join(p.projectDir, paths['near.md']));
  fs.unlinkSync(path.join(p.projectDir, paths['chronicle_index.md']));
  assert.equal(detectArchiveLayout(p.projectDir), 'legacy_v1');
  for (const archive of [{ tipFiles: { 'state.json': '{"archive_layout":"layered_v2"}' } },
    { tipFiles: { 'state.json': '{"archive_layout":"layered_v3"}' } },
    { archive_layout: layered }, { tipFiles: { 'near.md': '摘要' } }]) {
    await assert.rejects(push.handle({}, {}, { ...input, archive }), unsupported);
  }
  put(p.projectDir, { 'state.json': '{"archive_layout":"layered_v3"}' });
  await assert.rejects(desk.proposeDesktopArchive({}, body), unsupported);
  await assert.rejects(desk.commitDesktopArchive({}, body), unsupported);
  await assert.rejects(push.handle({}, {}, { ...input, archive: {} }), unsupported);
  assert.equal((await push.handle({}, {}, { ...input, archive: null })).ok, true);
  assert.ok(!fs.existsSync(path.join(p.stateDir, 'archive-tx', p.bookId, 'forks')));
});

test('explicit restore repairs a truncated marked mirror but preserves a custom AGENTS document', async t => {
  const p = fixture(t), original = disk(p.projectDir), base = await tx.preserveBaseline(p);
  const request = { ...p, opId: 'repair', baseRev: base.newRev, snapshot: base.snapshot };
  put(p.projectDir, { 'AGENTS.md': header });
  assert.throws(() => tx.verifyArchive(p), /镜像/);
  assert.equal((await tx.restoreVaultSnapshot(request)).ok, true);
  assert.deepEqual(disk(p.projectDir), original);
  put(p.projectDir, { 'AGENTS.md': '# 人工维护的说明' });
  await assert.rejects(tx.restoreVaultSnapshot({ ...request, opId: 'not-mirror' }), /自定义/);
  assert.equal(disk(p.projectDir)['AGENTS.md'], '# 人工维护的说明');
});

test('safe path detection refuses linked parents and files, invalid branch, tampered vault', async t => {
  const p = fixture(t), root = p.projectDir;
  const folder = path.join(root, '存档');
  fs.symlinkSync(p.stateDir, folder);
  assert.throws(() => detectArchiveLayout(root));
  fs.unlinkSync(folder);
  fs.mkdirSync(folder);
  fs.symlinkSync(path.join(root, paths['record.md']), path.join(root, paths['near.md']));
  assert.throws(() => detectArchiveLayout(root));
  fs.unlinkSync(path.join(root, paths['near.md']));
  await assert.rejects(tx.preserveBaseline({ ...p, branchId: '../x' }));
  const snap = await tx.preserveBaseline(p);
  const target = path.join(vault(p, snap.snapshot), '剧情记录.md');
  fs.chmodSync(target, 0o600);
  fs.appendFileSync(target, 'corrupt');
  const before = disk(root);
  await assert.rejects(tx.restoreVaultSnapshot({ ...p, snapshot: snap.snapshot, baseRev: snap.newRev, opId: 'corrupt' }));
  assert.deepEqual(disk(root), before);
});

test('synthetic v38 R3 CLI: preserve, verify, split, restore and compare exact source bytes in sandbox', t => {
  const original = story(38, '初雪');
  const p = fixture(t, original), base = run(p, 'preserve-baseline');
  assert.match(base.snapshot, /^main\/v000038\/rev_01_/);
  assert.equal(run(p, 'preserve-baseline').snapshot, base.snapshot);
  assert.deepEqual(disk(vault(p, base.snapshot)), original);
  const rev = run(p, 'verify', '--snapshot', base.snapshot).newRev;
  const near = '# 近场摘要\n\n第 38 轮雪夜对话已封存。\n';
  const hot = original['record.md'] + '\n## 近期详细剧情摘要\n详记见 `存档/近场.md`。\n';
  const candidate = path.join(p.projectDir, '.agents/.archive_stage/candidate');
  put(candidate, { 'record.md': hot, 'near.md': near, 'state.json': original['state.json'] });
  const args = ['--candidate', candidate, '--op-id', 'split', '--base-rev', rev];
  const check = run(p, 'seal', ...args, '--check');
  assert.equal(check.checkOnly, true);
  assert.equal(revision(p), rev);
  const now = run(p, 'seal', ...args);
  assert.equal(now.newRev, check.newRev);
  assert.match(now.snapshot, /rev_02_/);
  assert.equal(run(p, 'seal', ...args).replayed, true);
  run(p, 'verify', '--snapshot', now.snapshot);
  run(p, 'restore', '--snapshot', base.snapshot, '--op-id', 'restore', '--base-rev', now.newRev);
  run(p, 'verify', '--snapshot', base.snapshot);
  assert.deepEqual(disk(p.projectDir), original);
});
test('two independent CLI writers race from one base, only one near-only commit wins', async t => {
  const p = fixture(t, story(2));
  const base = run(p, 'preserve-baseline');
  const root = path.dirname(p.projectDir);
  const attempts = ['清晨', '黄昏'].map((label, i) => {
    const dir = path.join(root, 'draft-' + i);
    put(dir, story(2, label));
    return promisify(execFile)(process.execPath, [cli, 'seal', '--project', p.projectDir, '--book-id', p.bookId,
      '--state', p.stateDir, '--candidate', dir, '--op-id', 'edit-' + i, '--base-rev', base.newRev],
    { cwd: root, timeout: 10000 }).catch(err => {
      assert.equal(err.code, 1);
      assert.equal(err.stderr, '');
      return err;
    });
  });
  const receipts = (await Promise.all(attempts)).map(r => JSON.parse(r.stdout));
  assert.equal(receipts.filter(r => r.ok).length, 1);
  assert.equal(receipts.find(r => !r.ok).errorCode, 'EXTERNAL_CONFLICT');
  const winner = receipts.find(r => r.ok);
  assert.equal(winner.newRev, revision(p));
  assert.notEqual(winner.newRev, base.newRev);
  assert.match(winner.snapshot, /rev_02_/);
  assert.deepEqual(disk(p.projectDir), story(2, receipts[0].ok ? '清晨' : '黄昏'));
  run(p, 'verify', '--snapshot', winner.snapshot);
});

test('vault publication failure rolls back bytes and new folders, retry publishes exactly once', async t => {
  const p = fixture(t), before = disk(p.projectDir), request = command(p);
  const listing = () => fs.readdirSync(p.projectDir, { recursive: true }).sort();
  const original = listing();
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (a, b) => {
    if (path.basename(b).startsWith('rev_')) throw Object.assign(Error('vault full'), { code: 'ENOSPC' });
    rename(a, b);
  });
  await assert.rejects(tx.commitLayeredArchive(request), /vault full/);
  mock.mock.restore();
  assert.deepEqual(disk(p.projectDir), before);
  assert.deepEqual(listing(), original);
  const retry = await tx.commitLayeredArchive(request);
  assert.equal(retry.replayed, false);
  assert.match(retry.snapshot, /rev_01_/);
  assert.deepEqual(fs.readdirSync(vault(p, 'main/v000002')), [path.basename(retry.snapshot)]);
});

test('a durable layered decision repairs a lost receipt without repeating the snapshot', async t => {
  const p = fixture(t), request = command(p);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (a, b) => {
    if (path.basename(path.dirname(b)) === 'operations') throw Error('receipt offline');
    rename(a, b);
  });
  await assert.rejects(tx.commitLayeredArchive(request), /receipt offline/);
  mock.mock.restore();
  const replay = await tx.commitLayeredArchive(request);
  assert.equal(replay.replayed, true);
  assert.equal(replay.newRev, revision(p));
  assert.deepEqual(fs.readdirSync(vault(p, 'main/v000002')), [path.basename(replay.snapshot)]);
});

test('legacy seal supports staging, exact 24 KB mirror is rejected, custom AGENTS survives, wrong book cannot preserve', async t => {
  const p = fixture(t);
  const record = '# 原稿 剧情记录\n状态版本：v2\n';
  const candidate = { 'record.md': record, 'state.json': '{"stage":0,"state_version":2}' };
  const legacy = { ...command(p, 'legacy', candidate), layout: 'legacy_v1' };
  assert.equal((await tx.commitLayeredArchive(legacy)).ok, true);
  assert.equal(detectArchiveLayout(p.projectDir), 'legacy_v1');
  assert.equal(disk(p.projectDir)['AGENTS.md'], header + record);
  await assert.rejects(tx.preserveBaseline({ ...p, bookId: 'bk_0000000000000000' }), /绑定/);
  const longHeader = header + 'x'.repeat(23999 - Buffer.byteLength(header + story(3)['record.md'])) + '\n';
  put(p.projectDir, { 'AGENTS.md': longHeader + record });
  await assert.rejects(tx.commitLayeredArchive(command(p, 'mirror-limit', story(3))), /24,000/);
  put(p.projectDir, { 'AGENTS.md': '# 自定说明\n' });
  assert.ok((await tx.commitLayeredArchive(command(p, 'custom', story(3)))).ok);
  assert.equal(disk(p.projectDir)['AGENTS.md'], '# 自定说明\n');
});

test('caller mutation after queuing cannot detach the opId hash from the candidate', async t => {
  const p = fixture(t);
  const request = command(p);
  const saved = tx.commitLayeredArchive(request);
  request.files['near.md'] = '事后修改的候选';
  const receipt = await saved;
  assert.ok(receipt.ok);
  assert.equal(disk(p.projectDir)['near.md'], story(2)['near.md']);
  assert.equal((await tx.commitLayeredArchive(request)).errorCode, 'OP_ID_CONFLICT');
});

test('crash inside vault staging recovers the full transaction and leaves no scratch snapshot', async t => {
  const p = fixture(t), request = command(p);
  const code = [
    'const fs = require("node:fs"), rename = fs.renameSync;',
    'fs.renameSync = (a,b) => { if (b.endsWith("/manifest.json")) process.exit(73); return rename(a,b); };',
    'require(process.argv[1]).commitLayeredArchive(JSON.parse(process.argv[2]));'
  ].join('\n');
  const child = spawnSync(process.execPath, ['-e', code, path.join(__dirname, 'storage/archive-tx-store.cjs'),
    JSON.stringify(request)], { cwd: path.dirname(p.projectDir), timeout: 6000 });
  assert.equal(child.status, 73, String(child.stderr));
  assert.throws(() => tx.verifyArchive(p), /未完成/);
  const replay = await tx.commitLayeredArchive(request);
  assert.equal(replay.replayed, true);
  assert.deepEqual(fs.readdirSync(vault(p, 'main/v000002')), [path.basename(replay.snapshot)]);
  assert.equal(tx.verifyArchive({ ...p, snapshot: replay.snapshot }).newRev, replay.newRev);
});

test('a short write to the staged mirror cannot replace the previous exact mirror', async t => {
  const p = fixture(t), original = disk(p.projectDir), request = command(p);
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, 'writeFileSync', (fd, value, ...args) => {
    if (value === header + story(2)['record.md']) value = value.slice(0, -1);
    return write(fd, value, ...args);
  });
  await assert.rejects(tx.commitLayeredArchive(request), /回读/);
  mock.mock.restore();
  assert.deepEqual(disk(p.projectDir), original);
  assert.equal((await tx.commitLayeredArchive(request)).ok, true);
});

test('an unreadable unmodified mirror cannot prevent the other files from rolling back', async t => {
  const p = fixture(t), original = disk(p.projectDir), request = command(p);
  const mirror = path.join(fs.realpathSync(p.projectDir), 'AGENTS.md');
  const open = fs.openSync;
  let unreadable = false;
  const mock = t.mock.method(fs, 'openSync', (name, ...args) => {
    if (unreadable && name === mirror) throw Object.assign(Error('mirror unavailable'), { code: 'EACCES' });
    return open(name, ...args);
  });
  await assert.rejects(tx.commitLayeredArchive({ ...request,
    beforeRenameHook(key) { if (key === 'AGENTS.md') unreadable = true; }
  }));
  mock.mock.restore();
  assert.deepEqual(disk(p.projectDir), original);
  assert.equal((await tx.commitLayeredArchive(request)).ok, true);
});

function lockFixture(t) {
  const p = fixture(t), dir = path.join(p.stateDir, 'archive-locks');
  fs.mkdirSync(dir);
  const file = path.join(dir, p.bookId + '.lock');
  return { ctx: { ...p, project: p.projectDir }, file, guard: file + '.guard' };
}

test('reused live PID cannot pin an abandoned guard with an overdue, missing or mismatched lease', async t => {
  const { withArchiveFileLock } = require('./storage/cross-process-lock.cjs');
  const { ctx, file, guard } = lockFixture(t);
  const token = '1'.repeat(32);
  const marker = path.join(guard, process.pid + '_' + token);
  const old = Date.now() - 300_000;
  for (const prior of [token, null, '2'.repeat(32)]) {
    fs.mkdirSync(guard);
    fs.writeFileSync(marker, '');
    fs.utimesSync(marker, old / 1000, old / 1000);
    fs.utimesSync(guard, old / 1000, old / 1000);
    if (prior) fs.writeFileSync(file, JSON.stringify({
      pid: process.pid, token: prior, acquiredAtMs: old, expiresAtMs: prior === token ? old + 60_000 : Date.now() - 500
    }));
    const state = {};
    const abort = setTimeout(() => { state.aborted = true; }, 600);
    try {
      await withArchiveFileLock(ctx, state, () => {
        const lease = JSON.parse(fs.readFileSync(file));
        assert.notEqual(lease.token, prior);
        assert.ok(fs.existsSync(path.join(guard, process.pid + '_' + lease.token)));
      });
    } finally { clearTimeout(abort); }
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(guard), false);
  }
});

test('a fresh guard or a matching unexpired lease protects a live writer from reclamation', async t => {
  const { withArchiveFileLock } = require('./storage/cross-process-lock.cjs');
  const { ctx, file, guard } = lockFixture(t), token = '3'.repeat(32);
  fs.mkdirSync(guard);
  const marker = path.join(guard, process.pid + '_' + token);
  fs.writeFileSync(marker, '');
  const old = Date.now() - 300_000;
  for (const [mtime, expiry] of [[Date.now(), old], [old, Date.now() + 60_000], [old, Date.now() - 500]]) {
    fs.utimesSync(marker, mtime / 1000, mtime / 1000);
    fs.utimesSync(guard, mtime / 1000, mtime / 1000);
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token, acquiredAtMs: old, expiresAtMs: expiry }));
    const state = {};
    const cancel = setTimeout(() => { state.aborted = true; }, 80);
    try { await assert.rejects(withArchiveFileLock(ctx, state, () => assert.fail('stole lease')), /取消/); }
    finally { clearTimeout(cancel); }
    assert.equal(JSON.parse(fs.readFileSync(file)).token, token);
    assert.ok(fs.existsSync(marker));
  }
});

test('near version applies only to the 2048-byte preamble before the first level-two heading', async t => {
  const p = fixture(t);
  const check = text => tx.commitLayeredArchive({ ...command(p, 'head-check', { ...story(2), 'near.md': text }), checkOnly: true });
  const body = '## 已完结的旧场次\n来源「状态版本：v1」\n她看了一眼状态版本。';
  for (const text of [body, '状态版本：v2\r\n' + body, '# 近场\n## 标题\n状态版本不详', '# 近场\r## 旧场\r状态版本：v1',
    '状态版本: v2\n状态版本：v2\n' + body, '雨'.repeat(683) + '\n状态版本：v9']) {
    assert.equal((await check(text)).ok, true);
  }
  for (const head of ['状态版本：v3', '状态版本：v2\n状态版本：v4', '状态版本：v2\n状态版本：vX',
    '状态版本：v2x', '状态版本 v2', '状态版本：v2.5', '状态版本：v9007199254740992']) {
    await assert.rejects(check(head + '\n' + body), /版本/);
  }
});

test('unknown layout on disk, layered indicator plus unknown layout, and old API request layouts fail closed', async t => {
  const p = fixture(t);
  const { layoutOf } = require('./storage/archive-files.cjs');
  for (const value of ['layered_v3', '', 0, false, {}, ['legacy_v1']]) {
    const state = { 'state.json': JSON.stringify({ archive_layout: value }) };
    assert.throws(() => layoutOf(state), /布局/);
    assert.throws(() => layoutOf({ ...story(1), ...state }), /布局/);
  }
  for (const value of [null, undefined, 'legacy_v1']) {
    assert.equal(layoutOf({ 'state.json': JSON.stringify({ archive_layout: value }) }), 'legacy_v1');
  }
  let bookReads = 0;
  const deps = { STATE: p.stateDir, findRpSidecar: async () => { bookReads++; throw Error('unexpected book read'); } };
  const desk = createDesktopArchiveService(deps);
  const push = createSyncPush(deps, deps.findRpSidecar, () => {});
  const input = { project: projectId, sessionId: 'sess_test', bookId: p.bookId, schemaVersion: 1, sessions: [],
    coveredTurns: [{ id: 'u', role: 'user', text: '早' }], rawEnvelope: '{}' };
  const blocked = e => e.status === 409 && e.code === 'UNSUPPORTED_ARCHIVE_LAYOUT';
  for (const key of ['archiveLayout', 'archive_layout', 'layout']) {
    for (const value of ['layered_v2', 'layered_v3', 'LEGACY_V1', true, false, 0, {}]) {
      const flag = { [key]: value }, body = { ...input, ...flag };
      await assert.rejects(desk.proposeDesktopArchive({}, body), blocked);
      await assert.rejects(desk.commitDesktopArchive({}, body), blocked);
      await assert.rejects(push.handle({}, {}, { ...body, archive: {} }), blocked);
      await assert.rejects(push.handle({}, {}, { ...input, archive: flag }), blocked);
      await assert.rejects(push.handle({}, {}, { ...input, archive: { commits: [flag] } }), blocked);
    }
  }
  await assert.rejects(desk.commitDesktopArchive({}, { ...input, archiveLayout: 'legacy_v1', layout: 'layered_v3' }), blocked);
  await assert.rejects(push.handle({}, {}, { ...input, archiveLayout: 'legacy_v1', archive: { layout: 'layered_v3' } }), blocked);
  assert.equal(bookReads, 0);
  put(p.projectDir, { 'state.json': '{"archive_layout":"layered_v3"}' });
  assert.throws(() => detectArchiveLayout(p.projectDir), /布局/);
  put(p.projectDir, { 'near.md': '近场' });
  assert.throws(() => detectArchiveLayout(p.projectDir), /布局/);
});

async function interruptedRestore(t, afterMirror = false) {
  const p = fixture(t), legacy = disk(p.projectDir), base = await tx.preserveBaseline(p);
  const saved = await tx.commitLayeredArchive(command(p)), layeredFiles = disk(p.projectDir);
  const restore = { ...p, snapshot: base.snapshot, baseRev: saved.newRev, opId: 'restore-crash' };
  const interrupted = spawnSync(process.execPath, ['-e',
    'const fs=require("node:fs"),rename=fs.renameSync,late=process.argv[3]==="true";' +
    'fs.renameSync=(a,b)=>{rename(a,b);if(late&&b.endsWith("/AGENTS.md")) process.exit(74)};' +
    'require(process.argv[1]).restoreVaultSnapshot({...JSON.parse(process.argv[2]),' +
    'beforeRenameHook(key){if(!late&&key==="state.json") process.exit(74)}})',
    require.resolve('./storage/archive-tx-store.cjs'), JSON.stringify(restore), String(afterMirror)],
    { cwd: path.dirname(p.projectDir), encoding: 'utf8', timeout: 5000 });
  assert.equal(interrupted.status, 74, interrupted.stderr);
  assert.equal(fs.existsSync(path.join(p.projectDir, paths['near.md'])), false);
  assert.throws(() => tx.verifyArchive(p), /未完成/);
  return { p, legacy, layeredFiles, base, saved, restore };
}

test('recover rolls back a crash just after near deletion, then restore cleans only empty managed parents', async t => {
  const { p, legacy, layeredFiles, base, saved, restore } = await interruptedRestore(t);
  assert.equal(disk(p.projectDir)['state.json'], layeredFiles['state.json']);
  assert.equal(run(p, 'recover').recovered[0].status, 'rolled_back');
  assert.deepEqual(disk(p.projectDir), layeredFiles);
  run(p, 'verify', '--snapshot', saved.snapshot);
  assert.deepEqual(run(p, 'recover').recovered, []);
  const keep = path.join(p.projectDir, '角色智能体', '保留.txt');
  fs.writeFileSync(keep, '保留');
  assert.equal((await tx.restoreVaultSnapshot(restore)).ok, true);
  assert.deepEqual(disk(p.projectDir), legacy);
  assert.equal(fs.existsSync(path.join(p.projectDir, '存档')), false);
  assert.equal(fs.readFileSync(keep, 'utf8'), '保留');
  run(p, 'verify', '--snapshot', base.snapshot);
});

test('recover finishes a fully published restore, prunes empty parents and replays its receipt', async t => {
  const { p, legacy, base, restore } = await interruptedRestore(t, true);
  assert.deepEqual(disk(p.projectDir), legacy);
  assert.equal(run(p, 'recover').recovered[0].status, 'committed');
  for (const name of ['存档', '角色智能体']) assert.equal(fs.existsSync(path.join(p.projectDir, name)), false);
  assert.equal((await tx.restoreVaultSnapshot(restore)).replayed, true);
  run(p, 'verify', '--snapshot', base.snapshot);
});

test('recover reports conflicts and preserves unrelated changes after an interrupted restore', async t => {
  const { p, layeredFiles } = await interruptedRestore(t);
  put(p.projectDir, { 'near.md': '外部修改' });
  const out = spawnSync(process.execPath, [cli, 'recover', '--project', p.projectDir, '--state', p.stateDir,
    '--book-id', p.bookId], { cwd: path.dirname(p.projectDir), encoding: 'utf8' });
  assert.equal(out.status, 1, out.stderr);
  const result = JSON.parse(out.stdout);
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'EXTERNAL_CONFLICT');
  assert.equal(result.recovered[0].status, 'conflict_preserved');
  assert.deepEqual(disk(p.projectDir), { ...layeredFiles, 'near.md': '外部修改' });
});

test('ordinary restore removes empty managed parents and keeps unrelated folders', async t => {
  const p = fixture(t), base = await tx.preserveBaseline(p);
  const files = story(2);
  delete files['cast_memory.json'];
  fs.mkdirSync(path.join(p.projectDir, '角色智能体'));
  const saved = await tx.commitLayeredArchive(command(p, 'init', files));
  assert.equal((await tx.restoreVaultSnapshot({ ...p, opId: 'return', snapshot: base.snapshot, baseRev: saved.newRev })).ok, true);
  assert.equal(fs.existsSync(path.join(p.projectDir, '存档')), false);
  assert.ok(fs.existsSync(path.join(p.projectDir, '角色智能体')));
});

test('recover only prunes old private snapshot staging for the bound book and branch', async t => {
  const p = fixture(t), base = await tx.preserveBaseline(p);
  const folder = path.dirname(vault(p, base.snapshot)), name = '.snapshot-' + 'a'.repeat(32);
  const old = new Date(Date.now() - 48 * 3600_000);
  const expired = path.join(folder, name), fresh = path.join(folder, name.replace(/a{32}$/, 'b'.repeat(32)));
  const unrelated = path.join(folder, '.snapshot-not-ours'), elsewhere = vault(p, 'draft/v000001/' + name);
  for (const dir of [expired, fresh, unrelated, elsewhere]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
    if (dir !== fresh) fs.utimesSync(dir, old, old);
  }
  const link = path.join(folder, '.snapshot-' + 'c'.repeat(32));
  fs.symlinkSync(elsewhere, link);
  const check = spawnSync(process.execPath, [cli, 'recover', '--check', '--project', p.projectDir,
    '--state', p.stateDir, '--book-id', p.bookId], { cwd: path.dirname(p.projectDir) });
  assert.equal(check.status, 1);
  assert.ok(fs.existsSync(expired));
  assert.equal(run(p, 'recover').cleaned, 1);
  assert.equal(fs.existsSync(expired), false);
  for (const dir of [fresh, unrelated, elsewhere, link]) assert.ok(fs.existsSync(path.join(dir, 'manifest.json')));
  assert.equal(run(p, 'recover').cleaned, 0);
  run(p, 'verify', '--snapshot', base.snapshot);
});

test('heartbeat renews both the lease and marker even while the publisher blocks its event loop', async t => {
  const { withArchiveFileLock } = require('./storage/cross-process-lock.cjs');
  const { ctx, file, guard } = lockFixture(t);
  await withArchiveFileLock(ctx, {}, () => {
    const first = JSON.parse(fs.readFileSync(file));
    const marker = path.join(guard, process.pid + '_' + first.token);
    const start = fs.statSync(marker).mtimeMs;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 9000;
    let current = first;
    while (current.expiresAtMs === first.expiresAtMs && Date.now() < deadline) {
      Atomics.wait(wait, 0, 0, 50);
      current = JSON.parse(fs.readFileSync(file));
    }
    assert.equal(current.token, first.token);
    assert.equal(current.acquiredAtMs, first.acquiredAtMs);
    assert.ok(current.expiresAtMs > first.expiresAtMs);
    assert.ok(fs.statSync(marker).mtimeMs > start);
  });
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(guard), false);
});
