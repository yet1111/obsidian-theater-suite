'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createAppApi } = require('./app-api.cjs');
const { buildRelayPromptPayload } = require('./relay-engine.cjs');
const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
const { syncAgentsArchiveMirror } = require('./services/rp-project-scaffold.cjs');
const { archiveSnapshot, archiveHistory } = require('./services/sync-files.cjs');
const { archiveError } = require('./services/fork-merge-service.cjs');
const { canonicalRev, canonicalRevForLayout } = require('./services/save-core.cjs');
const { createProjectArchiveLock } = require('./storage/project-archive-lock.cjs');
const { ensureBookBinding } = require('./storage/book-registry.cjs');
const { withArchiveFileLock } = require('./storage/cross-process-lock.cjs');
const { names, marker, hash, readDisk } = require('./storage/archive-files.cjs');
const tx = require('./storage/archive-tx-store.cjs');

const header = marker + '\r\n# 自定义说明头  \r\n保留末行。\r\n\r\n';
const projectId = 'book_test', sessionId = 'app_test';
const msg = (id, text, role = 'user', extra = {}) => ({ id, text, role, ...extra });
const original = [msg('u1', '第一场'), msg('a1', '已存档至 v99，原来这是文件名。', 'assistant'), msg('u2', '第二场')];
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const entries = dir => fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const read = (dir, key) => fs.readFileSync(path.join(dir, names[key]), 'utf8');
function put(dir, key, text) {
  const file = path.join(dir, names[key]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function story(version, layout) {
  const files = { 'record.md': '# 雨夜 剧情记录\r\n状态版本：v' + version + '\r\n原始末尾  \r\n\r\n' };
  if (layout === 'classic_dual') return files;
  files['state.json'] = JSON.stringify({ state_version: version, stage: 5, story_date: '周三', archive_layout: layout });
  files['cast_memory.json'] = JSON.stringify({ actors: {}, state_version: version });
  if (layout === 'layered_v2') {
    files['near.md'] = '状态版本：v' + version + '\n近场的雨';
    files['chronicle_index.md'] = '卷一';
  }
  return files;
}

function phoneDraft(version, layout = 'layered_v2') {
  const files = story(version, layout);
  if (layout === 'layered_v2') {
    delete files['chronicle_index.md'];
    files['near.md'] = '状态版本：v' + version + '\n\n## 新场｜雨夜' + version + '\n第' + version + '次敲门，灯亮了。\n';
    files['record.md'] += '停点在第' + version + '盏路灯下。\r\n';
  }
  return files;
}
async function until(condition, ms = 4000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw Error('等待测试事件超时');
    await delay(10);
  }
}
class Response extends EventEmitter {
  output = '';
  writeHead(status) { this.status = status; this.headersSent = true; }
  write(chunk) { this.output += chunk; return true; }
  end(chunk = '') { this.output += chunk; this.writableEnded = true; this.emit('finish'); }
  frames() {
    return this.output.split('\n\n').flatMap(block => {
      const event = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
      return event && data ? [{ event, ...JSON.parse(data) }] : [];
    });
  }
}

// The process only knows the same cwd, prompt and settings as the real CLI. All I/O is in the fixture.
function mockCli() {
  const fs = require('node:fs'), path = require('node:path');
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'mock.json')));
  const args = process.argv.slice(2), prompt = args[args.indexOf('-p') + 1];
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  const match = /\.agents\/\.archive_stage\/(op_phone_[A-Za-z0-9_-]+)/.exec(prompt);
  const stage = match ? path.resolve('.agents/.archive_stage', match[1]) : '';
  const file = key => path.join(stage, config.names[key]);
  const before = {};
  if (stage) for (const key of Object.keys(config.names)) {
    if (fs.existsSync(file(key))) before[key] = fs.readFileSync(file(key), 'utf8');
  }
  fs.writeFileSync(path.join(__dirname, 'started'), JSON.stringify({ prompt, settings, stage, before, args }));
  const finish = () => {
    if (config.direct) fs.appendFileSync(config.names[config.direct], ' ');
    if (config.classic) fs.writeFileSync(config.names['record.md'], config.classic);
    if (stage) {
      for (const [key, text] of Object.entries(config.files || {})) {
        fs.mkdirSync(path.dirname(file(key)), { recursive: true });
        fs.writeFileSync(file(key), text);
      }
      if (config.invalid) fs.writeFileSync(file('record.md'), Buffer.from([255]));
      if (config.remove) fs.unlinkSync(file(config.remove));
      if (config.link) {
        fs.unlinkSync(file('record.md'));
        fs.symlinkSync(path.resolve('剧情记录.md'), file('record.md'));
      }
      if (config.replaceRoot) {
        fs.renameSync(stage, stage + '-old');
        fs.symlinkSync(__dirname, stage);
      }
    }
    process.stdout.write(JSON.stringify({ event: 'result',
      result: { response: '模型回报', conversation_id: 'conv_test', ...config.result } }));
    process.exitCode = config.exit || 0;
  };
  if (!config.wait) return finish();
  const timer = setInterval(() => {
    if (fs.existsSync(path.join(__dirname, 'go'))) { clearInterval(timer); finish(); }
  }, 10);
  setTimeout(() => process.exit(81), 6500).unref();
}

function fixture(t, layout = 'legacy_v1', messages = original) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'archive-p2-')));
  const stateDir = path.join(root, 'state'), projectDir = path.join(root, '雨 夜');
  fs.mkdirSync(stateDir);
  const files = story(1, layout);
  for (const [key, value] of Object.entries(files)) put(projectDir, key, value);
  put(projectDir, 'AGENTS.md', header + files['record.md']);
  fs.writeFileSync(path.join(projectDir, 'GEMINI.md'), '# 书');
  const archetype = layout === 'classic_dual' ? layout : 'rich_tri_v2';
  const { bookId } = ensureBookBinding({ stateDir, projectDir, legacyProjectId: projectId, archetype });
  const txDir = path.join(stateDir, 'archive-tx', bookId), history = path.join(txDir, 'history');
  const stage = path.join(projectDir, '.agents/.archive_stage'), started = path.join(root, 'started');
  const lock = path.join(stateDir, 'archive-locks', bookId + '.lock');
  const agyBin = path.join(root, 'mock-cli.cjs'), store = path.join(stateDir, 'app-sessions.json');
  const session = () => json(store).sessions[sessionId];
  const save = s => fs.writeFileSync(store, JSON.stringify({ version: 1, sessions: { [sessionId]: s } }));
  save({ id: sessionId, projectId, messages, cliConvId: 'conv_old', model: 'test-model' });
  fs.writeFileSync(agyBin, '#!' + process.execPath + '\n(' + mockCli.toString() + ')();\n', { mode: 0o700 });
  const project = { id: projectId, path: projectDir, name: '雨夜' };
  const api = createAppApi({ STATE: stateDir, agyBin, MAX_JSON_BODY: 1024 * 1024,
    readRawBody: async req => Buffer.from(JSON.stringify(req.body)),
    sendJson(res, code, data) { res.writeHead(code); res.end(JSON.stringify(data)); },
    rpRequest: async (_method, url) => ({ status: 200, json: url === '/api/rp'
      ? { projects: [project] } : { project, found: true, heroineName: '阿雨', sessions: [] } }) });
  const responses = [];
  t.after(async () => {
    api.shutdown();
    await until(() => responses.every(r => r.writableEnded));
    await until(() => !fs.existsSync(lock));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function call(route, body, res = new Response()) {
    const req = Object.assign(new EventEmitter(), { method: body ? 'POST' : 'GET', body });
    const u = new URL('/__app_api/' + route, 'http://test');
    return api.handleAppApi(req, res, u, {}, { isAuthenticated: true }).then(() => res);
  }
  const events = new Response();
  call('events', null, events);
  function begin(config = {}, body = {}) {
    fs.rmSync(started, { force: true });
    fs.writeFileSync(path.join(root, 'mock.json'), JSON.stringify({ names, ...config }));
    const res = new Response();
    responses.push(res);
    const pending = call('chat/stream', { project: projectId, sessionId, message: '((存档))', ...body }, res);
    return { res, pending };
  }
  async function finish({ res, pending }) {
    await pending;
    await until(() => res.writableEnded);
    const terminal = res.frames().filter(f => ['done', 'cancelled', 'error'].includes(f.event));
    assert.equal(terminal.length, 1);
    return terminal[0];
  }
  const run = (config, body) => finish(begin(config, body));
  const disk = () => readDisk(projectDir, 'layered_v2').files;
  const rows = () => entries(history).map(file => json(path.join(history, file)));
  return { root, projectDir, stateDir, bookId, layout, files, txDir, history, stage, started, lock, store,
    events, session, save, call, begin, finish, run, disk, rows, go: () => fs.writeFileSync(path.join(root, 'go'), '') };
}

function failed(p, terminal) {
  assert.equal(terminal.event, 'error');
  assert.equal(p.events.frames().filter(e => e.event === 'chat_error').length, 1);
  assert.equal(p.events.frames().some(e => e.event === 'chat_done'), false);
  assert.deepEqual(p.rows().filter(row => !row.coveragePending), []);
  assert.equal(p.session().messages.some(m => m.kind === 'save'), false);
}

for (const layout of ['legacy_v1', 'layered_v2']) test('official staged seal round-trips ' + layout, async t => {
  const p = fixture(t, layout), files = phoneDraft(2, layout);
  const done = await p.run({ files });
  assert.equal(done.event, 'done', done.error);
  assert.equal(done.archiveUpdated, true);
  assert.equal(done.archiveVersion, 2);
  assert.equal(done.archiveStoryDate, '周三');
  assert.equal(done.archiveLayout, layout);
  if (layout === 'layered_v2') {
    files['chronicle_index.md'] = p.files['chronicle_index.md'];
    files['near.md'] = p.disk()['near.md'];
    assert.match(files['near.md'], /近场的雨[\s\S]*第2次敲门，灯亮了。/);
    assert.match(done.text, /已验真|已核验/);
    assert.ok(!done.text.includes('模型回报'));
  }
  assert.equal(done.archiveRev, canonicalRevForLayout(files, layout));
  assert.equal(done.archivePartialBatch, false);
  assert.equal(done.archiveRemainingTurns, 0);
  assert.deepEqual(p.disk(), { ...files, 'AGENTS.md': header + files['record.md'] });
  assert.equal(tx.verifyArchive({ ...p, snapshot: done.archiveSnapshot }).newRev, done.archiveRev);
  const cli = json(p.started);
  assert.equal(cli.stage, path.join(p.stage, done.archiveOpId));
  const seed = { ...p.files };
  if (layout === 'layered_v2') {
    delete seed['chronicle_index.md'];
    seed['near.md'] = '';
    assert.ok(!cli.prompt.includes(p.files['chronicle_index.md']));
    for (const tool of ['write_file', 'edit_file']) {
      assert.ok(cli.settings.permissions.deny.includes(tool + '(' + path.join(cli.stage, names['chronicle_index.md']) + ')'));
    }
  }
  assert.deepEqual(cli.before, seed);
  if (layout === 'layered_v2') {
    for (const term of ['## 续场｜', '## 新场｜', '热舱', '21,500 B', '260 字', '往期脉络', 'edit_file', '未结']) assert.ok(cli.prompt.includes(term), term);
    for (const term of ['无需读取', '末轮原文切片', '以本次增量格式为准']) assert.ok(cli.prompt.includes(term), term);
    assert.doesNotMatch(cli.prompt, /逐一回读/);
  }
  assert.ok(cli.prompt.includes('第一场') && cli.prompt.includes('已存档至 v99'));
  assert.ok(!cli.args.includes('--resume'));
  assert.match(cli.prompt, /AGENTS\.md/);
  const { allow, deny } = cli.settings.permissions;
  assert.ok(allow.length && allow.every(rule => rule.includes(cli.stage + '/')));
  assert.ok(deny.some(rule => rule.includes('run_command')));
  for (const file of Object.values(names)) {
    assert.ok(deny.includes('write_file(' + path.join(p.projectDir, file) + ')'));
  }
  const snapshot = path.join(p.stateDir, 'archive-vault', p.bookId, done.archiveSnapshot);
  for (const file of ['manifest.json', ...Object.keys(p.disk()).map(k => names[k])]) {
    assert.equal(fs.statSync(path.join(snapshot, file)).mode & 0o777, 0o400);
  }
  const [receipt] = p.rows();
  const op = json(path.join(p.txDir, 'operations', hash(done.archiveOpId) + '.json'));
  const range = json(path.join(snapshot, 'manifest.json')).coveredRange;
  assert.equal(receipt.sourceDevice, 'phone_official');
  assert.equal(receipt.archiveSessionId, sessionId);
  assert.deepEqual(op.coveredRange, range);
  assert.deepEqual(receipt.coveredRange, range);
  assert.deepEqual(receipt.coveredTurnRefs, ['u1', 'a1', 'u2']);
  assert.equal(receipt.coversUpToMsgId, 'u2');
  assert.equal(range.sessionId, sessionId);
  assert.deepEqual(range.coveredTurnFingerprints[1],
    { id: 'a1', role: 'assistant', variantId: '', sha256: hash(original[1].text) });
  assert.equal(p.session().messages.at(-1).kind, 'save');
  assert.equal(p.session().messages.at(-1).archiveRev, done.archiveRev);
  assert.deepEqual(entries(p.stage), []);
  const bundle = jsonResult(await p.call('sync/bundle?bookId=' + p.bookId));
  assert.equal(bundle.archive.history[0].coveredRange, undefined);
  assert.equal(bundle.archive.history[0].archiveSessionId, undefined);
  assert.equal(JSON.stringify(bundle).includes(p.projectDir), false);
});
function jsonResult(res, status = 200) {
  assert.equal(res.status, status, res.output.slice(0, 130));
  return JSON.parse(res.output);
}

test('child, verified receipt and SSE stay inside the same lease against a concurrent desktop seal', async t => {
  const p = fixture(t, 'layered_v2');
  const candidate = path.join(p.root, 'desktop');
  for (const [k, v] of Object.entries(story(3, p.layout))) put(candidate, k, v);
  const request = p.begin({ wait: true, files: phoneDraft(2) });
  await until(() => fs.existsSync(p.started));
  const held = fs.existsSync(p.lock);
  const cli = spawn(process.execPath, [path.join(__dirname, 'scripts/seal-archive.cjs'), 'seal',
    '--project', p.projectDir, '--state', p.stateDir, '--book-id', p.bookId, '--op-id', 'desktop',
    '--base-rev', canonicalRevForLayout(p.files, p.layout), '--candidate', candidate], { cwd: p.root });
  const closed = once(cli, 'close');
  let stdout = '', heldOnDone = false;
  cli.stdout.on('data', x => { stdout += x; });
  request.res.once('finish', () => { heldOnDone = fs.existsSync(p.lock) && p.rows().length === 1; });
  await delay(160);
  const blocked = cli.exitCode === null && p.rows().length === 0;
  p.go();
  const done = await p.finish(request);
  const [code] = await closed;
  assert.ok(held && blocked && heldOnDone);
  assert.equal(done.event, 'done');
  assert.equal(code, 1);
  assert.equal(JSON.parse(stdout).errorCode, 'EXTERNAL_CONFLICT');
  assert.equal(p.rows().length, 1);
});

test('cancel during a foreign lease never constructs a prompt, starts a CLI or creates a stage', async t => {
  const p = fixture(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const lease = withArchiveFileLock({ ...p, project: p.projectDir }, {}, () => gate);
  try {
    await until(() => fs.existsSync(p.lock));
    const request = p.begin({ wait: true });
    await until(() => request.res.frames().some(frame => frame.event === 'session'));
    await delay(80);
    const cancelled = jsonResult(await p.call('chat/cancel', { sessionId }));
    assert.equal(cancelled.cancelled, true);
    const result = await p.finish(request);
    assert.equal(result.event, 'cancelled');
    assert.equal(fs.existsSync(p.started), false);
    assert.equal(fs.existsSync(p.stage), false);
    assert.deepEqual(p.rows(), []);
    assert.deepEqual(p.session().messages, original);
  } finally { release(); await lease; }
});

test('cancelling a live archive terminates the child without acknowledging partial output', async t => {
  const p = fixture(t), before = p.disk();
  const req = p.begin({ wait: true });
  await until(() => fs.existsSync(p.started));
  await p.call('chat/cancel', { sessionId });
  assert.equal((await p.finish(req)).event, 'cancelled');
  assert.deepEqual(p.rows(), []);
  assert.deepEqual(p.disk(), before);
  assert.equal(entries(p.stage).length, 1);
});

test('existing conflict_preserved WAL blocks every later attempt before CLI start', async t => {
  const p = fixture(t), txId = 'e'.repeat(32);
  fs.mkdirSync(p.txDir, { recursive: true });
  fs.writeFileSync(path.join(p.txDir, txId + '.json'), JSON.stringify({
    txId, bookId: p.bookId, status: 'conflict_preserved' }));
  const result = await p.run();
  failed(p, result);
  assert.match(result.error, /冲突|CONFLICT/);
  assert.equal(fs.existsSync(p.started), false);
});

test('normal close with unchanged candidates cleans only its own stage and has no watermark', async t => {
  const p = fixture(t);
  fs.mkdirSync(path.join(p.stage, 'other'), { recursive: true });
  const result = await p.run();
  assert.equal(result.archiveUpdated, false);
  assert.ok(json(p.started).stage);
  assert.deepEqual(entries(p.stage), ['other']);
  assert.deepEqual(p.rows(), []);
  assert.equal(fs.existsSync(path.join(p.stateDir, 'archive-vault')), false);
  assert.equal(p.session().messages.at(-1).isOoc, true);
  assert.notEqual(p.session().messages.at(-1).kind, 'save');
});

for (const [name, config] of Object.entries({
  'direct record': { direct: 'record.md' }, 'direct mirror': { direct: 'AGENTS.md' },
  'direct near': { direct: 'near.md' }, 'direct state whitespace': { direct: 'state.json' },
  'wrong version': { files: { 'near.md': '状态版本：v88' } },
  'oversize record': { files: { 'record.md': story(1)['record.md'] + '甲'.repeat(6000) } },
  'oversize near': { files: { 'near.md': '甲'.repeat(3334) } },
  'forged mirror': { files: { 'AGENTS.md': '伪造' } },
  'invalid UTF-8': { invalid: true }, 'linked candidate': { link: true },
  'replaced stage': { replaceRoot: true }, 'removed cast': { remove: 'cast_memory.json' },
  'nonzero after result': { exit: 7 }, 'denied tool': { result: { denied_actions: [{ action: 'run_command' }] } },
  'mirror over 24 KB': { files: phoneDraft(2) },
})) test('rejected candidate retains evidence and never advances coverage / ' + name, async t => {
  const p = fixture(t, 'layered_v2');
  if (name === 'mirror over 24 KB') put(p.projectDir, 'AGENTS.md', marker + '\n' + 'x'.repeat(23950) + '\n' + p.files['record.md']);
  const before = p.disk();
  const request = p.begin(config);
  failed(p, await p.finish(request));
  if (!config.direct) assert.deepEqual(p.disk(), before);
  else assert.equal(p.disk()[config.direct], before[config.direct] + ' ');
  assert.ok(entries(p.stage).length);
  assert.equal(request.res.frames().some(e => e.event === 'delta' && e.text === '模型回报'), false);
});

for (const [bytes, points, error] of [[18001, 180, /18,000/], [18000, 181, /recent_summary.*180/]]) {
  test('official legacy budget rejects ' + bytes + ' bytes / ' + points + ' code points before publication', async t => {
    const p = fixture(t), before = p.disk(), files = phoneDraft(2, 'legacy_v1');
    files['record.md'] += 'a'.repeat(bytes - Buffer.byteLength(files['record.md']));
    files['state.json'] = JSON.stringify({ ...JSON.parse(files['state.json']), recent_summary: '🌧'.repeat(points) });
    const result = await p.run({ files });
    failed(p, result);
    assert.match(result.error, error);
    assert.deepEqual(p.disk(), before);
    assert.equal(fs.existsSync(path.join(p.stateDir, 'archive-vault')), false);
  });
}

test('stage parent symlink is rejected before calling the CLI', async t => {
  const p = fixture(t);
  fs.symlinkSync(p.stateDir, path.join(p.projectDir, '.agents'));
  failed(p, await p.run());
  assert.equal(fs.existsSync(path.join(p.stateDir, '.archive_stage')), false);
  assert.equal(fs.existsSync(p.started), false);
});

test('strict mirror preserves existing header, CRLF, leading and trailing whitespace, and rejects 24000 bytes', t => {
  const p = fixture(t, 'classic_dual');
  const mirror = () => syncAgentsArchiveMirror(p.projectDir, '不能替换原头');
  const body = '  \n' + p.files['record.md'] + '  \r\n';
  put(p.projectDir, 'record.md', body);
  assert.equal(mirror(), true);
  assert.equal(read(p.projectDir, 'AGENTS.md'), header + body);
  put(p.projectDir, 'AGENTS.md', header + p.files['record.md']);
  const bound = p.files['record.md'] + 'x'.repeat(23999 - Buffer.byteLength(header + p.files['record.md']));
  put(p.projectDir, 'record.md', bound);
  assert.equal(mirror(), true);
  assert.equal(read(p.projectDir, 'AGENTS.md'), header + bound);
  put(p.projectDir, 'record.md', bound + 'x');
  assert.throws(mirror, /24,?000/);
  assert.equal(read(p.projectDir, 'AGENTS.md'), header + bound);
  put(p.projectDir, 'AGENTS.md', '自己的常驻规则');
  assert.equal(mirror(), false);
});

async function assertUnconfirmedClassic(p, requestId) {
  const command = p.session().messages.at(-1);
  assert.equal(command.requestId, requestId);
  assert.equal(command.isOoc, true);
  const status = jsonResult(await p.call('chat/request-status?' + new URLSearchParams({ sessionId, requestId })));
  assert.equal(status.status, 'accepted_incomplete');
  assert.equal(status.userMsgId, command.id);
  const duplicate = await p.call('chat/stream', { project: projectId, sessionId, message: '((存档))', requestId });
  assert.equal(jsonResult(duplicate, 409).code, 'ALREADY_PROCESSED');
  assert.deepEqual(p.session().messages.at(-1), command);
}

test('chat recovery: classic write followed by a bad exit preserves the command and request binding', async t => {
  const p = fixture(t, 'classic_dual'), requestId = 'req_classic_exit';
  const classic = story(2, p.layout)['record.md'];
  const result = await p.run({ classic, exit: 1 }, { requestId });
  failed(p, result);
  assert.equal(result.rolledBack, false);
  assert.equal(read(p.projectDir, 'record.md'), classic);
  await assertUnconfirmedClassic(p, requestId);
  const resumed = await p.call('chat/resume?requestId=' + requestId);
  assert.equal(resumed.frames().at(-1).rolledBack, false);
});

test('chat recovery: cancelling after a direct classic write retains the request', async t => {
  const p = fixture(t, 'classic_dual'), requestId = 'req_classic_cancel';
  const request = p.begin({ wait: true }, { requestId });
  await until(() => fs.existsSync(p.started));
  put(p.projectDir, 'record.md', story(2, p.layout)['record.md']);
  await p.call('chat/cancel', { sessionId, requestId });
  assert.equal((await p.finish(request)).event, 'cancelled');
  await assertUnconfirmedClassic(p, requestId);
});

test('chat recovery: a classic failure before any write still permits a retry', async t => {
  const p = fixture(t, 'classic_dual'), requestId = 'req_classic_unchanged';
  const result = await p.run({ exit: 1 }, { requestId });
  assert.equal(result.event, 'error');
  assert.equal(result.rolledBack, true);
  assert.deepEqual(p.session().messages, original);
  const status = jsonResult(await p.call('chat/request-status?' + new URLSearchParams({ sessionId, requestId })));
  assert.equal(status.status, 'failed');
  const retry = await p.run({ classic: story(2, p.layout)['record.md'] }, { requestId });
  assert.equal(retry.event, 'done', retry.error);
});

test('classic mirror readback mismatch is a chat_error, never a successful save', async t => {
  const p = fixture(t, 'classic_dual'), rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === path.join(p.projectDir, 'AGENTS.md')) fs.appendFileSync(to, '外部改写');
  });
  failed(p, await p.run({ classic: story(2, 'classic_dual')['record.md'] }));
});

test('classic archive keeps direct writes and consumes successful batches only', async t => {
  const p = fixture(t, 'classic_dual', [msg('1', '最早' + 'a'.repeat(54000)), msg('2', '最后' + 'z'.repeat(45000))]);
  const body = n => story(n, 'classic_dual')['record.md'];
  const first = await p.run({ classic: body(2) });
  assert.equal(first.archivePartialBatch, true);
  assert.equal(read(p.projectDir, 'AGENTS.md'), header + body(2));
  const second = await p.run({ classic: body(3) });
  assert.equal(second.archiveUpdated, true);
  assert.equal(second.archivePartialBatch, false);
  assert.ok(!json(p.started).prompt.includes('最早a') && json(p.started).prompt.includes('最后z'));
  assert.equal(fs.existsSync(p.stage), false);
});

test('receipt fingerprints ignore OOC, tombstones and prose lookalikes, detect Swipe, reversion and edits', async t => {
  const messages = [msg('u1', '第一行\r\n第二行'), msg('a1', '已存档至 v99', 'assistant', { activeVariantId: 'left' }),
    msg('u2', '未完场景'), msg('ghost', '不可见', 'user', { tombstone: true }),
    msg('ooc', '不可见', 'assistant', { isOoc: true }), msg('empty', ' '), msg('foreign', '不可见', 'system')];
  const p = fixture(t, 'legacy_v1', messages);
  const save = async n => {
    const result = await p.run({ files: story(n, p.layout) }, { message: '存档' });
    assert.equal(result.event, 'done', result.error);
    return p.rows().find(row => row.newVersion === n)?.coveredRange;
  };
  const first = await save(2);
  assert.deepEqual(first.coveredTurnRefs, ['u1', 'a1', 'u2']);
  assert.equal(first.coveredTurnFingerprints[0].sha256, hash('第一行\n第二行'));
  assert.equal(json(p.started).prompt.includes('不可见'), false);
  const edit = (index, fields) => {
    const s = p.session();
    Object.assign(s.messages[index], fields);
    p.save(s);
  };
  edit(0, { text: '第一行\n第二行' });
  edit(1, { activeVariantId: 'right' });
  assert.deepEqual((await save(3)).coveredTurnRefs, ['a1', 'u2']);
  edit(1, { activeVariantId: 'left' });
  assert.deepEqual((await save(4)).coveredTurnRefs, ['a1', 'u2']);
  edit(0, { text: '重写后的台词' });
  assert.deepEqual((await save(5)).coveredTurnRefs, ['u1', 'a1', 'u2']);
});

test('older ID-only receipt wins over later save markers and ignores receipts from other sessions', async t => {
  const p = fixture(t, 'legacy_v1', [...original, msg('s', '旧标记', 'assistant', { kind: 'save' })]);
  fs.mkdirSync(p.history, { recursive: true });
  const receipt = { ok: true, bookId: p.bookId, archiveSessionId: sessionId, coveredTurnRefs: ['u1'], createdAtMs: 5 };
  fs.writeFileSync(path.join(p.history, 'old.json'), JSON.stringify(receipt));
  fs.writeFileSync(path.join(p.history, 'other.json'), JSON.stringify({
    ...receipt, archiveSessionId: 'other', coveredTurnRefs: ['a1', 'u2'] }));
  fs.writeFileSync(path.join(p.history, 'failed.json'), JSON.stringify({ ...receipt, ok: false, coveredTurnRefs: ['a1', 'u2'] }));
  await p.run({ files: story(2, p.layout) });
  const prompt = json(p.started).prompt;
  assert.ok(!prompt.includes('第一场') && prompt.includes('已存档至 v99') && prompt.includes('第二场'));
});

test('two lossless prefix batches resume after the legacy boundary with no receipt text in the next prompt', async t => {
  const old = [msg('old', '已归档老场景'), msg('marker', '旧存档', 'assistant', { kind: 'save' })];
  const long = [msg('one', '开头甲' + 'a'.repeat(47000)), msg('two', '中间乙' + 'b'.repeat(48000), 'assistant'),
    msg('three', '后续丙' + 'c'.repeat(37000)), msg('four', '末尾丁', 'assistant')];
  const p = fixture(t, 'layered_v2', [...old, ...long]);
  const first = await p.run({ files: phoneDraft(2) }, { model: 'relay:rp_12345678:mock' });
  assert.equal(first.archivePartialBatch, true);
  assert.equal(first.archiveRemainingTurns, 2);
  assert.equal(p.session().needsOfficialBridge, true);
  assert.notEqual(p.session().messages.at(-1).kind, 'save');
  const a = json(p.started).prompt;
  assert.ok(a.includes(long[0].text) && a.includes(long[1].text));
  assert.ok(!a.includes('后续丙') && !a.includes('已归档老场景'));
  assert.match(a, /仅覆盖本批最早 2 条，仍有后续 2 条待下次续存，严禁宣称已完整归档全部历史/);
  const [row] = p.rows();
  assert.equal(row.coveredRange.partialBatch, true);
  assert.equal(row.coversUpToMsgId, 'two');
  assert.deepEqual(row.coveredTurnRefs, ['one', 'two']);
  const second = await p.run({ files: phoneDraft(3) });
  assert.equal(second.archivePartialBatch, false);
  assert.equal(second.archiveRemainingTurns, 0);
  const b = json(p.started).prompt;
  assert.ok(b.includes(long[2].text) && b.includes(long[3].text));
  for (const omitted of ['开头甲', '中间乙', '已归档老场景', '模型回报']) assert.ok(!b.includes(omitted));
  assert.equal(p.session().messages.at(-1).kind, 'save');
  assert.deepEqual(p.rows().sort((x, y) => x.newVersion - y.newVersion).flatMap(r => r.coveredTurnRefs), long.map(m => m.id));
  assert.match(p.disk()['near.md'], /近场的雨[\s\S]*第2次敲门[\s\S]*第3次敲门/);
});

test('a single oversized turn fails explicitly before staging or spawning', async t => {
  const p = fixture(t, 'legacy_v1', [msg('large', 'x'.repeat(96001))]);
  const result = await p.run();
  failed(p, result);
  assert.match(result.error, /分段/);
  assert.equal(fs.existsSync(p.started), false);
  assert.equal(fs.existsSync(p.stage), false);
});

test('prefix prompt budget includes speaker and separators, and partial legacy markers cannot cut history', () => {
  const { buildOfficialPrompt } = createChatOfficialPrompt({ DEFAULT_APP_MODEL: 'test' });
  const build = messages => buildOfficialPrompt({ isArchiveCmd: true, message: '((存档))', sessionId,
    mode: 'normal', rp: {}, sess: {}, priorMessagesBeforeSend: messages, canonicalProjectDir: os.tmpdir() }).effectivePrompt;
  const full = 'x'.repeat(96000 - '【玩家】\n'.length);
  const prompt = build([msg('first', full), msg('old', '标记', 'assistant', { kind: 'save', archivePartial: true }),
    msg('last', '延后')]);
  assert.ok(prompt.includes(full) && !prompt.includes('延后'));
  assert.throws(() => build([msg('big', full + 'x')]), /分段/);
});

test('equal-byte near/index changes invalidate five-key sync, unchanged delta and legacy revisions stay compatible', async t => {
  const p = fixture(t, 'layered_v2');
  const lock = createProjectArchiveLock(require('./storage/safe-fs.cjs'));
  const fp = () => lock.readArchiveFingerprint(p.projectDir);
  const manifest = async () => jsonResult(await p.call('sync/manifest')).books[0];
  const bundle = async rev => jsonResult(await p.call('sync/bundle?bookId=' + p.bookId + '&sinceArchiveRev=' + rev));
  const book = await manifest();
  assert.equal(book.archiveLayout, p.layout);
  assert.equal(book.archiveRev, canonicalRevForLayout(p.files, p.layout));
  assert.equal(Object.keys(book.archiveFileHashes).length, 5);
  assert.equal((await bundle(book.archiveRev)).archive.unchanged, true);
  const before = fp();
  put(p.projectDir, 'near.md', p.files['near.md'].replace('雨', '雪'));
  assert.equal(lock.hasArchiveChanged(before, fp()), true);
  assert.equal(lock.hasArchiveChanged(before, { ...before, files: {} }), false);
  const current = await manifest(), updated = await bundle(book.archiveRev);
  assert.notEqual(current.archiveRev, book.archiveRev);
  assert.equal(updated.archiveLayout, p.layout);
  assert.equal(updated.archive.rev, current.archiveRev);
  assert.equal(updated.archive.unchanged, false);
  assert.equal(updated.archive.files['near.md'], '状态版本：v1\n近场的雪');
  const mid = fp();
  put(p.projectDir, 'chronicle_index.md', '卷二');
  assert.equal(lock.hasArchiveChanged(mid, fp()), true);
  assert.notEqual((await manifest()).archiveRev, current.archiveRev);
  fs.rmSync(path.join(p.projectDir, '存档'), { recursive: true });
  const legacy = story(1, 'legacy_v1');
  put(p.projectDir, 'state.json', legacy['state.json']);
  const old = await manifest();
  assert.equal(old.archiveLayout, 'legacy_v1');
  assert.equal(old.archiveRev, canonicalRev(legacy));
  assert.equal((await bundle(old.archiveRev)).archiveLayout, 'legacy_v1');
});

test('unknown layout cannot be written by official, desktop legacy or direct merge and maps to HTTP 409', async t => {
  const p = fixture(t), blocked = { ok: false, errorCode: 'UNSUPPORTED_ARCHIVE_LAYOUT' };
  const args = { ...p, archetype: 'rich_tri_v2', opId: 'merge', expectedBaseRev: canonicalRev(p.files), targetFiles: p.files };
  const future = story(1, 'layered_v3');
  assert.deepEqual(await tx.commitDirectArchiveFiles({ ...args, targetFiles: future }), blocked);
  put(p.projectDir, 'state.json', future['state.json']);
  assert.deepEqual(await tx.commitDirectArchiveFiles(args), blocked);
  assert.deepEqual(await tx.commitArchiveProposal({ ...args, rawModelOutput: '{}', coveredTurns: [] }), blocked);
  assert.throws(() => archiveError(blocked), e => e.status === 409 && e.code === blocked.errorCode);
  for (const route of ['bundle?bookId=' + p.bookId, 'manifest?project=' + projectId]) {
    assert.equal(jsonResult(await p.call('sync/' + route), 409).errorCode, blocked.errorCode);
  }
  failed(p, await p.run());
  assert.equal(fs.existsSync(p.started), false);
});

test('sync rejects symlinked archive parents, fingerprint never follows them', t => {
  const p = fixture(t, 'layered_v2'), archive = path.join(p.projectDir, '存档');
  const lock = createProjectArchiveLock(require('./storage/safe-fs.cjs'));
  for (const target of [path.join(archive, '编年史'), archive]) {
    const moved = path.join(p.root, path.basename(target));
    fs.renameSync(target, moved);
    fs.symlinkSync(moved, target);
    const fp = lock.readArchiveFingerprint(p.projectDir);
    assert.ok(!fp.files[names['chronicle_index.md']]);
    if (target === archive) assert.ok(!fp.files[names['near.md']]);
    assert.throws(() => archiveSnapshot(p.projectDir, 'rich_tri_v2'));
  }
});

test('relay preserves legacy system bytes and warns without injecting unsafe near scenes', t => {
  const p = fixture(t), near = path.join(p.projectDir, names['near.md']);
  const system = () => buildRelayPromptPayload({ canonicalProjectDir: p.projectDir, session: { messages: [] }, message: '接着说' }).systemPrompt;
  assert.equal(hash(system()), 'e7a329d0151dfc29a13f202d3b57b757e557265a098ce670d735f22779c0df33');
  put(p.projectDir, 'near.md', '状态版本：v1\n已过的近场');
  const ok = system();
  assert.ok(ok.indexOf('原始末尾') < ok.indexOf('已过的近场') && ok.indexOf('已过的近场') < ok.indexOf('### 关系状态快照'));
  put(p.projectDir, 'near.md', '已发生的无版本旧近场');
  assert.ok(system().includes('已发生的无版本旧近场'));
  for (const bad of ['状态版本：v2\n不可注入', '状态版本：v1\n状态版本错\n不可注入', '不可注入' + 'a'.repeat(10000),
    Buffer.from([255])]) {
    put(p.projectDir, 'near.md', bad);
    assert.match(system(), /近场.*警告|警告.*近场/);
    assert.ok(!system().includes('不可注入'));
  }
  const outside = path.join(p.root, 'outside');
  fs.writeFileSync(outside, '不可注入');
  fs.unlinkSync(near);
  fs.symlinkSync(outside, near);
  assert.match(system(), /警告/);
  assert.ok(!system().includes('不可注入'));
  fs.rmSync(path.dirname(near), { recursive: true });
  fs.symlinkSync(p.root, path.dirname(near));
  assert.match(system(), /警告/);
});

test('WAL recovery and history repair precede prompt selection and candidate seeding', async t => {
  const p = fixture(t);
  const range = { sessionId, coveredTurnRefs: ['u1'], coversUpToMsgId: 'u1', partialBatch: false, remainingUnarchivedCount: 0 };
  const args = { stateDir: p.stateDir, projectDir: p.projectDir, bookId: p.bookId, layout: p.layout,
    files: story(2, p.layout), opId: 'prior', baseRev: canonicalRev(p.files), archiveSessionId: sessionId, coveredRange: range };
  const saved = await tx.commitLayeredArchive(args);
  assert.equal(saved.ok, true);
  const file = path.join(p.txDir, entries(p.txDir).find(name => /^[a-f0-9]{32}\.json$/.test(name)));
  const wal = json(file);
  fs.rmSync(p.history, { recursive: true });
  fs.rmSync(path.join(p.txDir, 'operations'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...wal, status: 'prepared' }));
  const done = await p.run({ files: story(3, p.layout) });
  assert.equal(done.event, 'done', done.error);
  assert.equal(json(file).status, 'committed');
  const cli = json(p.started);
  assert.deepEqual(cli.before, args.files);
  assert.ok(!cli.prompt.includes('第一场') && cli.prompt.includes('第二场'));
  assert.deepEqual(p.rows().find(row => row.opId === 'prior').coveredRange, range);
});

test('verification failure leaves staged candidates, rejects SSE and hides unconfirmed coverage on retry', async t => {
  const p = fixture(t);
  const verify = t.mock.method(tx, 'verifyArchive', () => { throw Error('二次验证失败'); });
  const result = await p.run({ files: story(2, p.layout) });
  failed(p, result);
  assert.match(result.error, /二次验证失败/);
  assert.ok(entries(p.stage).length);
  assert.deepEqual(archiveHistory(p.stateDir, p.projectDir, p.bookId), []);
  verify.mock.restore();
  assert.equal((await p.run({ files: story(3, p.layout) })).archiveUpdated, true);
  assert.ok(json(p.started).prompt.includes('第一场'));
});

test('short promoted turns respect the vault manifest byte ceiling without silently omitting history', async t => {
  const p = fixture(t);
  const messages = Array.from({ length: 1800 }, (_, i) => msg('msg_' + String(i).padStart(70, '0'), '雨'));
  p.save({ ...p.session(), immutableNodes: [{}], messages });
  const first = await p.run({ files: story(2, p.layout) });
  assert.equal(first.event, 'done', first.error);
  assert.equal(first.archivePartialBatch, true);
  assert.ok(first.archiveRemainingTurns > 0 && first.archiveRemainingTurns < messages.length);
  const range = p.rows()[0].coveredRange;
  assert.deepEqual(range.coveredTurnRefs, messages.slice(0, -first.archiveRemainingTurns).map(m => m.id));
});

test('unconfirmed modern save markers cannot replace a missing durable receipt', async t => {
  const p = fixture(t, 'legacy_v1', [...original, msg('m1', '看似已归档', 'assistant', {
    kind: 'save', isOoc: true, archiveOpId: 'op_phone_incomplete', archiveUpdated: true })]);
  const done = await p.run({ files: story(2, p.layout) });
  assert.equal(done.event, 'done');
  assert.deepEqual(p.rows()[0].coveredTurnRefs, original.map(m => m.id));
});

test('a later edit invalidates a previously complete tail even when re-archiving takes two batches', async t => {
  const p = fixture(t);
  await p.run({ files: story(2, p.layout) });
  const s = p.session();
  s.messages[0].text = 'x'.repeat(95990);
  p.save(s);
  const first = await p.run({ files: story(3, p.layout) });
  assert.equal(first.archiveRemainingTurns, 2);
  const last = await p.run({ files: story(4, p.layout) });
  assert.equal(last.archiveRemainingTurns, 0);
  assert.deepEqual(p.rows().find(row => row.newVersion === 4).coveredTurnRefs, ['a1', 'u2']);
});

test('a failed model status with a response cannot commit even on exit code zero', async t => {
  const p = fixture(t), before = p.disk();
  failed(p, await p.run({ files: story(2, p.layout), result: { status: 'CANCELLED' } }));
  assert.deepEqual(p.disk(), before);
});

for (const fault of ['session', 'history', 'cleanup']) test('confirmation failure is retryable / ' + fault, async t => {
  const p = fixture(t, 'layered_v2'), rename = fs.renameSync, rm = fs.rmSync;
  let injected = false;
  const mock = fault === 'cleanup' ? t.mock.method(fs, 'rmSync', (file, options) => {
    if (!injected && path.dirname(file) === p.stage) {
      injected = true;
      throw Error('模拟清理失败');
    }
    return rm(file, options);
  }) : t.mock.method(fs, 'renameSync', (from, to) => {
    if (!injected && (fault === 'session'
      ? to === p.store && json(from).sessions[sessionId].messages.at(-1)?.role === 'assistant'
      : path.dirname(to) === p.history && !json(from).coveragePending)) {
      injected = true;
      throw Error('模拟确认失败');
    }
    return rename(from, to);
  });
  const result = await p.run({ files: phoneDraft(2) }, { message: '归档' });
  mock.mock.restore();
  assert.equal(injected, true);
  failed(p, result);
  assert.equal(entries(p.stage).length, 1);
  assert.deepEqual(p.session().messages, original);
  assert.deepEqual(archiveHistory(p.stateDir, p.projectDir, p.bookId), []);
  const [pending] = p.rows();
  assert.equal(json(path.join(p.txDir, 'operations', hash(pending.opId) + '.json')).coveragePending, true);
  const sealed = p.disk();
  const retry = await p.run({ files: phoneDraft(3) });
  assert.equal(retry.event, 'done', retry.error);
  assert.equal(fs.existsSync(p.started), false);
  assert.equal(retry.archiveOpId, pending.opId);
  assert.equal(retry.archiveVersion, 2);
  assert.equal(retry.archiveSnapshot, pending.snapshot);
  assert.deepEqual(p.disk(), sealed);
  assert.equal(p.rows().length, 1);
  assert.equal(p.rows()[0].coveragePending, false);
  assert.deepEqual(p.rows()[0].coveredTurnRefs, original.map(m => m.id));
  assert.equal(json(path.join(p.txDir, 'operations', hash(pending.opId) + '.json')).coveragePending, false);
});

test('a confirmed phone receipt repaired after history loss still covers exactly the sealed batch', async t => {
  const p = fixture(t, 'layered_v2');
  const done = await p.run({ files: phoneDraft(2) });
  assert.equal(done.event, 'done');
  fs.rmSync(p.history, { recursive: true });
  const recovery = await tx.recoverArchive(p);
  assert.equal(recovery.ok, true);
  const history = archiveHistory(p.stateDir, p.projectDir, p.bookId);
  assert.equal(history.length, 1);
  assert.deepEqual(history[0].coveredTurnRefs, original.map(m => m.id));
});

test('a crash after session persistence resends its existing archive message without adding another save marker', async t => {
  const p = fixture(t, 'layered_v2');
  const first = await p.run({ files: phoneDraft(2) });
  assert.equal(first.event, 'done', first.error);
  const initial = p.session().messages, [row] = p.rows();
  const historyFile = path.join(p.history, row.txId + '.json');
  fs.writeFileSync(historyFile, JSON.stringify({ ...row, coveragePending: true }));
  const retry = await p.run({ files: phoneDraft(3) });
  assert.equal(retry.event, 'done', retry.error);
  assert.equal(retry.archiveOpId, first.archiveOpId);
  assert.equal(retry.msgId, first.msgId);
  assert.equal(fs.existsSync(p.started), false);
  assert.deepEqual(p.session().messages, initial);
  assert.equal(p.rows()[0].coveragePending, false);
});

test('receipt replay with a new request ID keeps both bindings and reports an appended tail through SSE', async t => {
  const p = fixture(t, 'layered_v2');
  const first = await p.run({ files: phoneDraft(2) }, { requestId: 'request_first' });
  assert.equal(first.event, 'done', first.error);
  const session = p.session(), [row] = p.rows();
  const historyFile = path.join(p.history, row.txId + '.json');
  fs.writeFileSync(historyFile, JSON.stringify({ ...row, coveragePending: true }));
  session.messages.push(msg('next', '走向第三座车站。'));
  p.save(session);
  const request = p.begin({ files: phoneDraft(3) }, { requestId: 'request_retry' });
  const retry = await p.finish(request);
  assert.equal(retry.event, 'done', retry.error);
  assert.equal(retry.archiveOpId, first.archiveOpId);
  assert.notEqual(retry.msgId, first.msgId);
  assert.equal(retry.archiveRemainingTurns, 1);
  assert.equal(retry.archivePartialBatch, true);
  assert.match(retry.text, /仍有 1 条/);
  assert.deepEqual(request.res.frames().slice(-2).map(f => f.event), ['delta', 'done']);
  assert.equal(request.res.frames().at(-2).text, retry.text);
  assert.equal(fs.existsSync(p.started), false);
  const after = p.session().messages;
  assert.deepEqual(after.slice(0, -2), session.messages);
  assert.equal(after.filter(m => m.kind === 'save' || m.archiveOpId).length, 1);
  assert.equal(after.at(-1).isOoc, true);
  assert.equal(after.at(-1).replyToRequestId, 'request_retry');
  assert.equal(p.rows()[0].coveragePending, false);
  for (const [requestId, response] of [['request_first', first], ['request_retry', retry]]) {
    const status = jsonResult(await p.call('chat/request-status?sessionId=' + sessionId + '&requestId=' + requestId));
    assert.equal(status.status, 'completed');
    assert.equal(status.assistantMsgId, response.msgId);
    const duplicate = await p.call('chat/stream', { project: projectId, sessionId, message: '((存档))', requestId });
    assert.equal(jsonResult(duplicate, 409).code, 'ALREADY_PROCESSED');
  }
});

test('a classic change outside the record alone cannot claim a successful archive', async t => {
  const p = fixture(t, 'classic_dual');
  const request = p.begin({ wait: true });
  await until(() => fs.existsSync(p.started));
  put(p.projectDir, 'state.json', JSON.stringify({ state_version: 3, archive_layout: 'layered_v3' }));
  p.go();
  failed(p, await p.finish(request));
});

test('repeated classic mirror sync must not absorb leading record whitespace into its header', async t => {
  const p = fixture(t, 'classic_dual');
  for (const version of [2, 3]) {
    const body = '\r\n' + story(version, 'classic_dual')['record.md'];
    const done = await p.run({ classic: body });
    assert.equal(done.event, 'done', done.error);
    assert.equal(read(p.projectDir, 'AGENTS.md'), header + body);
  }
});

test('layered sync refuses malformed UTF-8 instead of hashing replacement characters', async t => {
  const p = fixture(t, 'layered_v2');
  put(p.projectDir, 'near.md', Buffer.from([255]));
  jsonResult(await p.call('sync/bundle?bookId=' + p.bookId), 422);
});

test('equal canonical rev cannot conceal raw external changes or a direct mirror write', async t => {
  const p = fixture(t), before = readDisk(p.projectDir, 'layered_v2');
  put(p.projectDir, 'record.md', before.files['record.md'].replace(/\r\n/g, '\n'));
  const baseRev = canonicalRev(before.files);
  assert.equal(canonicalRev(p.disk()), baseRev);
  const result = await tx.commitLayeredArchive({ ...p, opId: 'bytes', baseRev, beforeHashes: before.hashes,
    files: story(2, p.layout) });
  assert.equal(result.errorCode, 'EXTERNAL_CONFLICT');
  assert.equal(p.rows().length, 0);
});

test('live swipe selection and edit_last routes re-open the changed suffix without re-saving commands', async t => {
  const user = msg('user_01', '先等一等');
  const variants = ['v_01', 'v_02'].map(id => ({ id, text: '雨停了', userText: user.text }));
  const p = fixture(t, 'legacy_v1', [user, msg('asst_01', '雨停了', 'assistant', { variants, activeVariantId: 'v_01' })]);
  const archive = async n => {
    const done = await p.run({ files: story(n, p.layout) });
    assert.equal(done.event, 'done', done.error);
    return p.rows().find(r => r.newVersion === n).coveredTurnRefs;
  };
  assert.deepEqual(await archive(2), ['user_01', 'asst_01']);
  const picked = jsonResult(await p.call('chat/swipe/select', { sessionId, msgId: 'asst_01', variantId: 'v_02' }));
  assert.equal(picked.activeVariantId, 'v_02');
  assert.deepEqual(await archive(3), ['asst_01']);
  const edit = await p.run({}, { mode: 'edit_last', message: '我们走吧', targetUserMsgId: 'user_01' });
  assert.equal(edit.event, 'done');
  assert.deepEqual(await archive(4), ['user_01', 'asst_01']);
  assert.ok(json(p.started).prompt.includes('我们走吧'));
});

test('an actual repeated commit can only prefill after the desktop lease and updated history', async t => {
  const p = fixture(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const desktop = withArchiveFileLock({ ...p, project: p.projectDir }, {}, async () => {
    await gate;
    return tx.commitLayeredArchive({ ...p, opId: 'desktop-prefix', baseRev: canonicalRev(p.files),
      files: story(2, p.layout), coveredRange: { sessionId, coveredTurnRefs: ['u1'], coversUpToMsgId: 'u1' } });
  });
  await until(() => fs.existsSync(p.lock));
  const req = p.begin({ files: story(3, p.layout) });
  try {
    await until(() => req.res.frames().some(f => f.event === 'session'));
    await delay(60);
    assert.equal(fs.existsSync(p.stage), false);
    assert.equal(fs.existsSync(p.started), false);
  } finally { release(); }
  const previous = await desktop;
  assert.equal(previous.ok, true);
  const result = await p.finish(req), cli = json(p.started);
  assert.equal(result.event, 'done', result.error);
  assert.deepEqual(cli.before, story(2, p.layout));
  assert.ok(!cli.prompt.includes('第一场') && cli.prompt.includes('第二场'));
  assert.equal(p.rows().find(r => r.newVersion === 3).parentRev, previous.newRev);
});

test('WAL failure after candidate write rolls back every formal byte including the mirror', async t => {
  const p = fixture(t, 'layered_v2'), before = p.disk();
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(p.projectDir, 'AGENTS.md')) throw Error('模拟镜像提交失败');
    return rename(from, to);
  });
  const failure = await p.run({ files: phoneDraft(2) });
  mock.mock.restore();
  failed(p, failure);
  assert.match(failure.error, /镜像提交失败/);
  assert.deepEqual(p.disk(), before);
  assert.equal(entries(p.stage).length, 1);
  const [opId] = entries(p.stage);
  const kept = readDisk(path.join(p.stage, opId), p.layout);
  assert.deepEqual(kept.files, phoneDraft(2));
  assert.equal(kept.hashes['chronicle_index.md'], null);
  const retry = await p.run({ files: phoneDraft(3) });
  assert.equal(retry.archiveUpdated, true, retry.error);
  assert.equal(retry.archiveOpId, opId);
  assert.equal(retry.archiveVersion, 2);
  assert.equal(fs.existsSync(p.started), false);
  assert.deepEqual(entries(p.stage), []);
  assert.equal(p.rows().length, 1);
});

test('a marked classic mirror cannot silently disappear while its child runs', async t => {
  const p = fixture(t, 'classic_dual');
  const request = p.begin({ wait: true, classic: story(2, p.layout)['record.md'] });
  await until(() => fs.existsSync(p.started));
  fs.unlinkSync(path.join(p.projectDir, 'AGENTS.md'));
  p.go();
  failed(p, await p.finish(request));
});

test('relay macro preserves literal text, missing/wrong state and unsafe state links cannot authorize a near scene', t => {
  const p = fixture(t, 'layered_v2');
  fs.writeFileSync(path.join(p.projectDir, 'GEMINI.md'), '# 开头\n@[剧情记录](剧情记录.md)\n# 结束');
  const system = () => buildRelayPromptPayload({ canonicalProjectDir: p.projectDir, session: {}, message: '听着' }).systemPrompt;
  put(p.projectDir, 'near.md', '状态版本：v1\n如实保留 $& 和 $$');
  assert.match(system(), /如实保留 \$& 和 \$\$\n# 结束/);
  const state = path.join(p.projectDir, names['state.json']);
  const moved = path.join(p.projectDir, '另一个状态');
  fs.renameSync(state, moved);
  assert.match(system(), /警告/);
  fs.symlinkSync(moved, state);
  assert.ok(!system().includes('如实保留'));
  assert.match(system(), /警告/);
});

test('foreign changes are not mistaken for valid candidate-driven layout switches', async t => {
  const p = fixture(t), before = p.disk();
  const result = await p.run({ files: phoneDraft(2) });
  failed(p, result);
  assert.match(result.error, /布局/);
  assert.equal(entries(p.stage).length, 1);
  assert.deepEqual(p.disk(), before);
  assert.equal(fs.existsSync(path.join(p.projectDir, '存档')), false);
});

test('backfilled legacy boundary cannot conceal a later edit to the old prefix', async t => {
  const p = fixture(t, 'legacy_v1', [
    msg('prefix', '台阶上'), msg('old_save', '以前的存档', 'assistant', { kind: 'save' }), msg('next', '雨中'),
  ]);
  await p.run({ files: story(2, p.layout) });
  assert.deepEqual(p.rows()[0].coveredTurnRefs, ['next']);
  const session = p.session();
  session.messages[0].text = '雨棚下';
  p.save(session);
  const result = await p.run({ files: story(3, p.layout) });
  assert.equal(result.event, 'done');
  assert.deepEqual(p.rows().find(row => row.newVersion === 3).coveredTurnRefs, ['prefix', 'next']);
});

test('missing or duplicate message IDs cannot produce an ambiguous durable range', async t => {
  const p = fixture(t, 'legacy_v1', [msg('dup', '早一条'), msg('dup', '晚一条', 'assistant')]);
  for (const messages of [p.session().messages, [msg(undefined, '缺少消息编号')]]) {
    p.save({ ...p.session(), messages });
    const result = await p.run({ files: story(2, p.layout) });
    assert.equal(result.event, 'error');
    assert.match(result.error, /消息.*标识|消息.*编号/);
    assert.ok(!fs.existsSync(p.started));
    assert.deepEqual(p.rows(), []);
  }
});

test('optional layered index can be absent, a required near file cannot', async t => {
  const p = fixture(t, 'layered_v2');
  fs.unlinkSync(path.join(p.projectDir, names['chronicle_index.md']));
  const endpoint = 'sync/bundle?bookId=' + p.bookId;
  const clean = jsonResult(await p.call(endpoint));
  assert.equal(clean.archiveLayout, 'layered_v2');
  assert.equal(clean.archive.rev, canonicalRevForLayout(p.disk(), p.layout));
  assert.ok(!Object.hasOwn(clean.archive.files, 'chronicle_index.md'));
  fs.unlinkSync(path.join(p.projectDir, names['near.md']));
  jsonResult(await p.call(endpoint), 422);
});

test('a short candidate prefill cannot count as an edit by the CLI', async t => {
  const p = fixture(t, 'layered_v2'), before = p.disk(), write = fs.writeFileSync;
  let injected = false;
  t.mock.method(fs, 'writeFileSync', (file, value, options) => {
    if (value === p.files['record.md']) {
      injected = true;
      return write(file, value.slice(0, -1), options);
    }
    return write(file, value, options);
  });
  const result = await p.run();
  assert.equal(injected, true);
  failed(p, result);
  assert.equal(fs.existsSync(p.started), false);
  assert.deepEqual(p.disk(), before);
  assert.equal(entries(p.stage).length, 1);
});

test('a short temporary mirror write cannot replace the previous classic mirror', t => {
  const p = fixture(t, 'classic_dual'), write = fs.writeFileSync;
  const before = read(p.projectDir, 'AGENTS.md'), body = story(2, p.layout)['record.md'];
  put(p.projectDir, 'record.md', body);
  t.mock.method(fs, 'writeFileSync', (file, value, options) =>
    write(file, value === header + body ? value.slice(0, -1) : value, options));
  assert.throws(() => syncAgentsArchiveMirror(p.projectDir, '雨夜'), /回读/);
  assert.equal(read(p.projectDir, 'AGENTS.md'), before);
  assert.deepEqual(entries(p.projectDir).filter(name => name.endsWith('.tmp')), []);
});

test('a failed directory sync after classic receipt publication does not advance coverage', async t => {
  const p = fixture(t, 'classic_dual'), rename = fs.renameSync, sync = fs.fsyncSync;
  let published = false, injected = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (path.dirname(to) === p.history) published = true;
  });
  t.mock.method(fs, 'fsyncSync', fd => {
    if (published && !injected && fs.fstatSync(fd).isDirectory()) {
      injected = true;
      throw Error('模拟回执发布后刷盘失败');
    }
    return sync(fd);
  });
  const requestId = 'req_classic_receipt';
  const result = await p.run({ classic: story(2, p.layout)['record.md'] }, { requestId });
  assert.equal(injected, true);
  failed(p, result);
  await assertUnconfirmedClassic(p, requestId);
  assert.deepEqual(archiveHistory(p.stateDir, p.projectDir, p.bookId), []);
  assert.equal((await p.run({ classic: story(3, p.layout)['record.md'] })).archiveUpdated, true);
  assert.deepEqual(p.rows().find(row => row.newVersion === 3).coveredTurnRefs, original.map(m => m.id));
});
