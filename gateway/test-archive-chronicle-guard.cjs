'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter, once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { execFileSync } = require('node:child_process');
const { createAppApi } = require('./app-api.cjs');
const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
const { marker, names, readDisk } = require('./storage/archive-files.cjs');
const { ensureBookBinding } = require('./storage/book-registry.cjs');
const { verifyArchive } = require('./storage/archive-tx-store.cjs');

const indexKey = 'chronicle_index.md';
const volume = '# 卷二\n\n1. 桥边的雨停了。  \n2. 灯亮了。\n';
const header = marker + '\n# 说明\n\n';
const layout = 'layered_v2';
const projectId = 'book_guard', sessionId = 'app_guard';
const turns = [{ id: 'u1', role: 'user', text: '我推开门。' }, { id: 'a1', role: 'assistant', text: '铃响了。' }];
const list = dir => fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function story(version) {
  return {
    'record.md': '# 小站 剧情记录\n状态版本：v' + version + '\n停点 ' + version + '\n',
    'state.json': JSON.stringify({ archive_layout: layout, stage: 8, state_version: version }),
    'near.md': '状态版本：v' + version + '\n\n## 近场\n第 ' + version + ' 场\n',
  };
}

function delta(version) {
  return { ...story(version), 'near.md': '状态版本：v' + version + '\n\n## 新场｜门铃\n我推开门，铃响了。\n' };
}

function writeFiles(dir, files) {
  for (const [key, contents] of Object.entries(files)) {
    const file = path.join(dir, names[key]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
}

// This local stub deliberately ignores tool permissions to exercise the pre-commit checks.
function editStage(edits) {
  const fs = require('node:fs'), path = require('node:path');
  fs.appendFileSync(path.join(__dirname, 'calls'), '1');
  const prompt = process.argv[process.argv.indexOf('-p') + 1];
  const parent = path.resolve('.agents/.archive_stage');
  const op = fs.readdirSync(parent).find(name => prompt.includes(path.join(parent, name)));
  if (fs.existsSync(path.join(parent, op, '存档/编年史/INDEX.md'))) fs.writeFileSync(path.join(__dirname, 'seeded-index'), '1');
  for (const [relative, contents] of edits) {
    const target = path.join(parent, op, relative);
    if (contents === null) fs.unlinkSync(target);
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, contents);
    }
  }
  process.stdout.write(JSON.stringify({ event: 'result', result: { response: '候选已核对' } }));
}

function fixture(t, { hasIndex = true, messages = turns, baseVersion = 1 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chronicle-')));
  const projectDir = path.join(root, '小 站'), stateDir = path.join(root, 'state');
  const stage = path.join(projectDir, '.agents/.archive_stage');
  const store = path.join(stateDir, 'app-sessions.json'), agyBin = path.join(root, 'editor.cjs');
  const files = story(baseVersion);
  if (hasIndex) files[indexKey] = volume;
  writeFiles(projectDir, { ...files, 'AGENTS.md': header + files['record.md'] });
  fs.mkdirSync(stateDir);
  const { bookId } = ensureBookBinding({ projectDir, stateDir, legacyProjectId: projectId, archetype: 'rich_tri_v2' });
  const txDir = path.join(stateDir, 'archive-tx', bookId);
  const vault = path.join(stateDir, 'archive-vault', bookId);
  const session = { id: sessionId, projectId, messages, model: 'test-model' };
  fs.writeFileSync(store, JSON.stringify({ version: 1, sessions: { [sessionId]: session } }));
  const project = { id: projectId, path: projectDir, name: '小站' };
  let requestText;
  const api = createAppApi({ STATE: stateDir, agyBin, MAX_JSON_BODY: 1024 * 1024,
    readRawBody: async () => Buffer.from(JSON.stringify({ project: projectId, sessionId, message: requestText })),
    sendJson(res, code, data) { res.writeHead(code); res.end(JSON.stringify(data)); },
    rpRequest: async (_method, url) => ({ status: 200, json: url === '/api/rp'
      ? { projects: [project] } : { project, found: true, sessions: [] } }) });
  t.after(() => {
    api.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function save(changes = {}, message = '((存档))') {
    requestText = message;
    const edits = Object.entries(changes).map(([key, contents]) => [names[key], contents]);
    fs.writeFileSync(agyBin, '#!' + process.execPath + '\n(' + editStage + ')(' + JSON.stringify(edits) + ');\n',
      { mode: 0o700 });
    const req = Object.assign(new EventEmitter(), { method: 'POST' });
    const res = Object.assign(new EventEmitter(), {
      output: '',
      writeHead(code) { this.status = code; this.headersSent = true; },
      write(frame) { this.output += frame; return true; },
      end(frame = '') { this.output += frame; this.writableEnded = true; this.emit('finish'); },
    });
    const url = new URL('http://test/__app_api/chat/stream');
    const signal = AbortSignal.timeout(10000);
    await Promise.all([once(res, 'finish', { signal }), api.handleAppApi(req, res, url, {}, { isAuthenticated: true })]);
    // SSE ends while the runner still owns the book lease. Wait before retry or teardown.
    while (list(path.join(stateDir, 'archive-locks')).length) await delay(5, undefined, { signal });
    assert.equal(res.status, 200);
    const frames = [...res.output.matchAll(/^event: (.+)\ndata: (.+)$/gm)]
      .map(([, event, data]) => ({ event, ...JSON.parse(data) }));
    const terminal = frames.filter(f => ['done', 'error', 'cancelled'].includes(f.event));
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0], frames.at(-1));
    if (terminal[0].event === 'error') assert.ok(!frames.some(f => f.event === 'delta'));
    return terminal[0];
  }

  const disk = () => readDisk(projectDir, layout);
  const before = disk();
  function assertUncommitted() {
    assert.deepEqual(disk(), before);
    assert.deepEqual(list(txDir), []);
    assert.deepEqual(list(vault), []);
    assert.ok(!json(store).sessions[sessionId].messages.some(m => m.kind === 'save' || m.archiveOpId));
  }
  return { root, projectDir, stateDir, bookId, stage, vault, files, save, disk, assertUncommitted, store,
    pending: messages.length > 0,
    history: () => list(path.join(txDir, 'history')).map(file => json(path.join(txDir, 'history', file))) };
}

function stagedPrompt() {
  const canonicalProjectDir = path.join(os.tmpdir(), '小 站');
  const dir = path.join(canonicalProjectDir, '.agents/.archive_stage/op_phone_test');
  const { buildOfficialPrompt } = createChatOfficialPrompt({ DEFAULT_APP_MODEL: 'test-model' });
  const { cliArgs } = buildOfficialPrompt({ canonicalProjectDir, sessionId, sess: {}, mode: 'normal',
    message: '((存档))', isArchiveCmd: true, archive: { stage: { dir } }, priorMessagesBeforeSend: turns });
  return { dir, prompt: cliArgs[cliArgs.indexOf('-p') + 1],
    permissions: JSON.parse(cliArgs[cliArgs.indexOf('--settings') + 1]).permissions };
}

test('phone settings deny both staged INDEX writers without denying reads', () => {
  const { dir, permissions: { deny } } = stagedPrompt();
  const file = path.join(dir, names[indexKey]);
  for (const tool of ['write_file', 'edit_file']) assert.ok(deny.includes(tool + '(' + file + ')'));
  assert.ok(!deny.some(rule => rule.startsWith('read_file')));
  assert.ok(deny.includes('run_command'));
});

test('phone prompt excludes the chronicle from edits and version bumps', () => {
  const { prompt } = stagedPrompt();
  const rule = prompt.split('。').find(s => s.includes(names[indexKey]) && s.includes('只读'));
  assert.ok(rule);
  for (const word of ['严禁', '修改', '清空', '压缩', '递增状态版本']) assert.ok(rule.includes(word), word);
});

async function rejected(p, changes, error) {
  const result = await p.save(changes);
  assert.equal(result.event, 'error', result.error);
  assert.match(result.error, error);
  assert.equal(result.rolledBack, true);
  p.assertUncommitted();
  const ops = list(p.stage);
  assert.equal(ops.length, 1);
  const seed = { ...p.files };
  delete seed[indexKey];
  const expected = { ...seed, ...(p.pending && { 'near.md': '' }), ...changes };
  for (const key of Object.keys(expected)) if (expected[key] === null) delete expected[key];
  assert.deepEqual(readDisk(path.join(p.stage, ops[0]), layout).files, expected);
}

for (const [name, value, hasIndex = true] of [
  ['identical copy', volume], ['empty', ''], ['summarize', '卷二摘要'], ['change LF to CRLF', volume.replaceAll('\n', '\r\n')],
  ['same-size rewrite', volume.replace('雨', '雪')], ['append', volume + '3. 风起。\n'], ['create', volume, false],
  ['create empty file', '', false],
]) test('phone rejects INDEX change even with an advancing version / ' + name, async t => {
  const p = fixture(t, { hasIndex });
  await rejected(p, { ...delta(2), [indexKey]: value }, /编年史.*保留候选/);
});

test('a change to INDEX alone cannot consume turns, and a valid retry still covers the batch', async t => {
  const p = fixture(t);
  await rejected(p, { [indexKey]: '' }, /编年史.*保留候选/);
  const evidence = list(p.stage);
  const retained = path.join(p.stage, evidence[0], names[indexKey]);
  assert.equal(fs.readFileSync(retained).length, 0);
  const retry = await p.save(delta(2));
  assert.equal(fs.readFileSync(retained).length, 0);
  assert.equal(retry.event, 'done', retry.error);
  assert.deepEqual(p.history().map(r => r.coveredTurnRefs), [['u1', 'a1']]);
  assert.deepEqual(list(p.stage), evidence);
});

test('the chronicle stays read-only even when there are no story turns', async t => {
  const p = fixture(t, { messages: [] });
  await rejected(p, { [indexKey]: volume + '附录' }, /编年史.*保留候选/);
});

for (const [name, changes] of [
  ['same version, changed content', { 'near.md': story(1)['near.md'] + '新场次\n' }],
  ['formatting only', { 'state.json': story(1)['state.json'] + '\n' }],
  ['rollback', story(0)],
  ['nonnumeric version', { ...story(2), 'state.json': JSON.stringify({ stage: 8, state_version: '2' }) }],
  ['malformed JSON', { ...story(2), 'state.json': '{broken' }],
]) test('pending story turns require a valid increasing state_version / ' + name, async t => {
  await rejected(fixture(t), changes, /state_version.*保留候选/);
});

test('a string version on disk cannot be coerced into a valid base for coverage', async t => {
  await rejected(fixture(t, { baseVersion: '1' }), story(2), /state_version.*保留候选/);
});

test('state version rejection reports the retained candidate exactly once', async t => {
  const p = fixture(t);
  const result = await p.save({ ...story(2), 'state.json': '{broken' });
  assert.equal(result.event, 'error');
  assert.equal((result.error.match(/已保留候选/g) || []).length, 1);
});

test('an unchanged phone candidate cleans the stage without a coverage receipt', async t => {
  const p = fixture(t);
  const done = await p.save();
  assert.equal(done.event, 'done', done.error);
  assert.equal(done.archiveUpdated, false);
  assert.equal(done.archiveRemainingTurns, 2);
  assert.equal(done.archiveOpId, undefined);
  assert.deepEqual(list(p.stage), []);
  p.assertUncommitted();
});

test('no pending story turns leaves same-version non-chronicle corrections available', async t => {
  const p = fixture(t, { messages: [] });
  const done = await p.save({ 'near.md': story(1)['near.md'] + '补正\n' });
  assert.equal(done.event, 'done', done.error);
  assert.equal(done.archiveUpdated, true);
  assert.equal(done.archiveVersion, 1);
  assert.deepEqual(p.history().map(r => r.coveredTurnRefs), [[]]);
});

test('a version jump covers the batch once and prior covered turns do not require a further bump', async t => {
  const p = fixture(t);
  const first = await p.save(delta(3));
  assert.equal(first.event, 'done', first.error);
  assert.equal(first.archiveVersion, 3);
  const next = await p.save({ 'record.md': story(3)['record.md'] + '补正\n' });
  assert.equal(next.event, 'done', next.error);
  assert.equal(next.archiveUpdated, true);
  assert.equal(next.archiveVersion, 3);
  const rows = p.history().sort((a, b) => a.createdAtMs - b.createdAtMs);
  assert.deepEqual(rows.map(r => r.coveredTurnRefs), [['u1', 'a1'], []]);
});

for (const hasIndex of [true, false]) test('phone v1 to v2 preserves INDEX presence and bytes / ' + hasIndex, async t => {
  const p = fixture(t, { hasIndex });
  const files = delta(2);
  const done = await p.save(files);
  assert.equal(done.event, 'done', done.error);
  assert.equal(done.archiveUpdated, true);
  assert.equal(done.archiveVersion, 2);
  assert.equal(done.archiveRemainingTurns, 0);
  assert.deepEqual(list(p.stage), []);
  const near = p.disk().files['near.md'];
  assert.equal(near.split('第 1 场').length, 2);
  assert.equal(near.split('我推开门，铃响了。').length, 2);
  assert.ok(near.indexOf('第 1 场') < near.indexOf('我推开门，铃响了。'));
  assert.deepEqual(p.disk().files, { ...p.files, ...files, 'near.md': near, 'AGENTS.md': header + files['record.md'] });
  const snapshot = path.join(p.vault, done.archiveSnapshot);
  const verified = verifyArchive({ ...p, snapshot: done.archiveSnapshot });
  assert.equal(verified.ok, true);
  assert.equal(verified.newRev, done.archiveRev);
  const rows = p.history();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].coveragePending, false);
  assert.deepEqual(rows[0].coveredRange, json(path.join(snapshot, 'manifest.json')).coveredRange);
  assert.ok(json(path.join(snapshot, 'manifest.json')).sceneMap);
  assert.equal(fs.readFileSync(path.join(snapshot, names['near.md']), 'utf8'), near);
  assert.deepEqual(rows[0].coveredRange.coveredTurnRefs, ['u1', 'a1']);
  assert.equal(rows[0].coveredRange.coversUpToMsgId, 'a1');
  if (hasIndex) assert.deepEqual(fs.readFileSync(path.join(snapshot, names[indexKey])), Buffer.from(volume));
});

for (const [name, near] of [
  ['overwrite', story(2)['near.md']], ['only version', '状态版本：v2\n'], ['empty', ''],
  ['no body', '状态版本：v2\n\n## 新场｜门铃\n'], ['no edit', undefined],
]) test('layered phone cannot cover a batch with a missing or unsupported delta / ' + name, async t => {
  const changes = delta(2);
  if (near === undefined) delete changes['near.md'];
  else changes['near.md'] = near;
  await rejected(fixture(t), changes, /增量|近场|新场|续场/);
});

test('invalid delta stops an identical blind retry and a deliberate new command can regenerate it', async t => {
  const p = fixture(t);
  await rejected(p, { ...delta(2), 'near.md': '状态版本：v2\n' }, /近场|增量/);
  const evidence = list(p.stage);
  const blocked = await p.save(delta(2));
  assert.equal(blocked.event, 'error');
  assert.match(blocked.error, /归档/);
  assert.deepEqual(list(p.stage), evidence);
  p.assertUncommitted();
  assert.equal((await p.save(delta(2), '归档')).event, 'done');
  assert.deepEqual(list(p.stage), evidence);
});

test('managed scene text cannot be erased by a same-version correction to a covered session', async t => {
  const p = fixture(t);
  assert.equal((await p.save(delta(2))).event, 'done');
  const before = p.disk();
  const rejected = await p.save({ 'near.md': '状态版本：v2\n误删前情' });
  assert.equal(rejected.event, 'error');
  assert.deepEqual(p.disk(), before);
  assert.equal(p.history().length, 1);
});

test('a changed committed source cannot be replayed under a second scene heading', async t => {
  const p = fixture(t);
  assert.equal((await p.save(delta(2))).event, 'done');
  const before = p.disk(), state = json(p.store);
  state.sessions[sessionId].messages[1].activeVariantId = 'alternate';
  fs.writeFileSync(p.store, JSON.stringify(state));
  const blocked = await p.save({ ...delta(3), 'near.md': '状态版本：v3\n## 新场｜别处\n门铃坏了。\n' });
  assert.equal(blocked.event, 'error');
  assert.match(blocked.error, /恢复|分支/);
  assert.deepEqual(p.disk(), before);
  assert.equal(p.history().length, 1);
  assert.deepEqual(list(p.stage), []);
});

for (const change of ['delete', 'reorder']) test('committed prefix order and length must survive ' + change, async t => {
  const p = fixture(t);
  assert.equal((await p.save(delta(2))).event, 'done');
  const before = p.disk(), state = json(p.store);
  const messages = state.sessions[sessionId].messages;
  if (change === 'delete') messages.splice(1, 1);
  else [messages[1], messages[0]] = [messages[0], messages[1]];
  messages.push({ id: 'u3', role: 'user', text: '拐进另一条街。' });
  fs.writeFileSync(p.store, JSON.stringify(state));
  const blocked = await p.save({ ...delta(3), 'near.md': '状态版本：v3\n## 新场｜别处\n走进另一条街。\n' });
  assert.equal(blocked.event, 'error');
  assert.match(blocked.error, /恢复|分支/);
  assert.deepEqual(p.disk(), before);
  assert.deepEqual(list(p.stage), []);
});

test('neither a version-only hot record nor a long verbatim scene copy can consume this batch', async t => {
  const p = fixture(t);
  await rejected(p, { ...delta(2), 'record.md': story(1)['record.md'].replace('v1', 'v2') }, /热舱|剧情记录/);
  const q = fixture(t), prose = '走廊的灯映在湿漉漉的伞上，脚步声从门外传来。'.repeat(12);
  await rejected(q, { ...delta(2), 'record.md': story(2)['record.md'] + prose + '\n',
    'near.md': '状态版本：v2\n\n## 新场｜走廊\n' + prose + '\n' }, /热舱|剧情记录/);
});

test('a verified receipt exposes real byte warnings without trimming a valid hot record', async t => {
  const p = fixture(t);
  const record = story(2)['record.md'] + '线'.repeat(5800);
  const result = await p.save({ ...delta(2), 'record.md': record });
  assert.equal(result.event, 'done', result.error);
  assert.match(result.text, /17,000 B/);
  assert.ok(result.text.includes(String(Buffer.byteLength(record))));
  assert.equal(p.disk().files['record.md'], record);
});

test('a large pair rotates the closed scene through one verified WAL without replacing INDEX', async t => {
  const p = fixture(t);
  const old = '状态版本：v1\n\n## 近场\n' + '伞'.repeat(2280) + '\n';
  writeFiles(p.projectDir, { 'near.md': old });
  const next = '雨点'.repeat(630) + '最后一滴。';
  const done = await p.save({ ...delta(2), 'near.md': '状态版本：v2\n\n## 新场｜雨停\n' + next + '\n' });
  assert.equal(done.event, 'done', done.error);
  assert.match(done.text, /轮转|移入编年史/);
  const disk = p.disk().files;
  assert.ok(disk[indexKey].startsWith(volume));
  assert.ok(disk[indexKey].includes('伞'.repeat(2280)));
  assert.ok(!disk['near.md'].includes('伞') && disk['near.md'].includes(next));
  assert.ok(Buffer.byteLength(disk['near.md']) <= 10000);
  assert.equal(verifyArchive({ ...p, snapshot: done.archiveSnapshot }).newRev, done.archiveRev);
  assert.equal(p.history().length, 1);
  assert.deepEqual(list(p.stage), []);
});

test('desktop CLI can add and extend the chronicle at v1 and restore either layout revision', t => {
  const p = fixture(t, { hasIndex: false });
  const cli = (command, ...args) => JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, 'scripts/seal-archive.cjs'), command, '--project', p.projectDir,
    '--state', p.stateDir, '--book-id', p.bookId, ...args,
  ], { encoding: 'utf8' }));
  const base = cli('preserve-baseline');
  const candidate = path.join(p.root, 'candidate');
  function seal(opId, previous, contents) {
    writeFiles(candidate, { ...story(1), [indexKey]: contents });
    const result = cli('seal', '--candidate', candidate, '--layout', layout, '--op-id', opId, '--base-rev', previous.newRev);
    assert.equal(result.newVersion, 1);
    assert.notEqual(result.newRev, previous.newRev);
    assert.equal(p.disk().files[indexKey], contents);
    assert.equal(cli('verify', '--snapshot', result.snapshot).newRev, result.newRev);
    const manifest = json(path.join(p.vault, result.snapshot, 'manifest.json'));
    assert.equal(manifest.parentSnapshot, previous.snapshot);
    assert.equal(manifest.coveredRange, null);
    return result;
  }
  const added = seal('add', base, volume);
  const extended = seal('extend', added, volume + '3. 风起。\n');
  const back = cli('restore', '--snapshot', base.snapshot, '--base-rev', extended.newRev, '--op-id', 'back');
  assert.equal(back.newRev, base.newRev);
  assert.equal(p.disk().files[indexKey], undefined);
  const again = cli('restore', '--snapshot', extended.snapshot, '--base-rev', back.newRev, '--op-id', 'again');
  assert.equal(again.newRev, extended.newRev);
  assert.deepEqual(fs.readFileSync(path.join(p.projectDir, names[indexKey])), Buffer.from(volume + '3. 风起。\n'));
  assert.equal(cli('verify', '--snapshot', extended.snapshot).newRev, extended.newRev);
});

test('the fake CLI is never spawned for an unpreserved full INDEX until preservation', async t => {
  const p = fixture(t), calls = path.join(p.root, 'calls');
  const prefix = '雨'.repeat(43690) + '\r\n';
  assert.equal(Buffer.byteLength(prefix), 131072);
  writeFiles(p.projectDir, { [indexKey]: prefix, 'near.md': '状态版本：v1\n' + 'b'.repeat(7990) });
  const before = p.disk(), blocked = await p.save(delta(2));
  assert.equal(blocked.event, 'error');
  assert.match(blocked.error, /preserve-baseline/);
  assert.doesNotMatch(blocked.error, /重新生成|重发|可发送/);
  assert.equal(fs.existsSync(calls), false);
  assert.equal(fs.existsSync(p.stage), false);
  assert.deepEqual(p.disk(), before);
  assert.deepEqual(p.history(), []);
  await require('./storage/archive-tx-store.cjs').preserveBaseline(p);
  const done = await p.save(delta(2));
  assert.equal(done.event, 'done', done.error);
  assert.equal(fs.readFileSync(calls, 'utf8'), '1');
  assert.equal(fs.existsSync(path.join(p.root, 'seeded-index')), false);
  assert.equal(p.history().length, 1);
});

test('the fake CLI is never spawned for a rich legacy book with a lost HEAD', async t => {
  const p = fixture(t, { hasIndex: false });
  fs.unlinkSync(path.join(p.projectDir, names['near.md']));
  writeFiles(p.projectDir, { 'state.json': '{"stage":1,"state_version":1}' });
  const files = p.disk().files;
  delete files['AGENTS.md'];
  const receipt = await require('./storage/archive-tx-store.cjs').commitLayeredArchive({
    ...p, files, baseRev: require('./services/save-core.cjs').canonicalRev(files), opId: 'old', layout: 'legacy_v1' });
  assert.ok(receipt.ok);
  fs.unlinkSync(path.join(p.stateDir, 'archive-tx', p.bookId, 'vault-head.json'));
  const blocked = await p.save();
  assert.equal(blocked.event, 'error');
  assert.match(blocked.error, /HEAD|指针/);
  assert.equal(fs.existsSync(path.join(p.root, 'calls')), false);
  assert.equal(fs.existsSync(p.stage), false);
});

test('a single fake CLI batch turns a full INDEX once and reports the oversized new volume through SSE', async t => {
  const p = fixture(t);
  const prefix = '## 旧页\r\n' + 'x'.repeat(131050);
  writeFiles(p.projectDir, { [indexKey]: prefix });
  const root = await require('./storage/archive-tx-store.cjs').preserveBaseline(p);
  const text = Array.from({ length: 16 }, (_, i) => '## 新场｜桥边' + i + '\n一盏' + i + '号灯' + 'x'.repeat(8300) + '\n').join('');
  const done = await p.save({ ...delta(2), 'near.md': '状态版本：v2\n' + text + '## 新场｜末尾\n敲响了门。' });
  assert.equal(done.event, 'done', done.error);
  assert.match(done.text, /128 KiB/);
  assert.match(done.text, /17 场/);
  assert.equal(fs.existsSync(path.join(p.root, 'seeded-index')), false);
  assert.equal(p.history().length, 1);
  assert.equal(p.history()[0].coveragePending, false);
  const saved = json(path.join(p.vault, done.archiveSnapshot, 'manifest.json'));
  assert.equal(saved.chronicleVolume.prevVolumeSnapshot, root.snapshot);
  assert.equal(saved.chronicleVolume.volumeNumber, 2);
  assert.equal(saved.parentSnapshot, root.snapshot);
  assert.equal(readDisk(path.join(p.vault, root.snapshot), layout).files[indexKey], prefix);
  assert.match(p.disk().files[indexKey], /^# 编年史\n\n/);
  assert.equal(p.disk().files['near.md'], '状态版本：v2\n## 末尾\n敲响了门。');
  assert.deepEqual(list(path.join(p.projectDir, '存档/编年史')), ['INDEX.md']);
  assert.deepEqual(list(p.stage), []);
});
