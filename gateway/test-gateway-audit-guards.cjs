'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');

const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
const { bindArchive, prepareOfficialArchive } = require('./services/chat-official-archive.cjs');
const { createChatTurnPersistence } = require('./services/chat-turn-persistence.cjs');
const { createChatTurnHelpers } = require('./services/chat-turn-helpers.cjs');
const { createCardImportService } = require('./services/card-import-service.cjs');
const { createEventBus } = require('./services/event-bus.cjs');
const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');
const { createStreamJobStore } = require('./stream-jobs.cjs');
const { createChatRoutes } = require('./routes/chat-routes.cjs');
const { redactSecretFromText, createRelayManager } = require('./relay-engine.cjs');
const { createDesktopBridge } = require('./gateway/desktop-bridge.cjs');

test('P0-1: non-archive official story and OOC turns deny run_command/write_file/edit_file without wildcard write allow', () => {
  const { buildOfficialPrompt } = createChatOfficialPrompt({ DEFAULT_APP_MODEL: 'gemini-4-neon-medium' });
  const dir = path.join(os.tmpdir(), 'novel-guard-p01');

  for (const [label, overrides] of [
    ['story', { isArchiveCmd: false, isOoc: false, message: '推开门走进书房。' }],
    ['ooc', { isArchiveCmd: false, isOoc: true, message: '【OOC】现在第几阶段？' }],
  ]) {
    const { cliArgs } = buildOfficialPrompt({
      canonicalProjectDir: dir,
      sessionId: 'app_123456',
      sess: {},
      mode: 'normal',
      model: 'gemini-4-carbon-medium',
      rp: { heroineName: '沈知晚' },
      priorMessagesBeforeSend: [],
      ...overrides,
    });
    const settings = JSON.parse(cliArgs[cliArgs.indexOf('--settings') + 1]);
    assert.deepEqual(settings.permissions.allow || [], [], `${label} turn must not grant write_file allow rules`);
    for (const tool of ['run_command', 'write_file', 'edit_file']) {
      assert.ok(settings.permissions.deny?.includes(tool), `${label} turn must deny ${tool}`);
    }
  }
});

test('Archive Speed (Plan A): archive lowers heavy thinking model to -low and inlines disk baseline + byte budget', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'archive-fast-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'book');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(projectDir, '存档', '编年史'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, '角色智能体'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, '世界书'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  fs.writeFileSync(path.join(projectDir, '剧情记录.md'), '# 晚风书屋｜剧情记录\n状态版本：v3\n当前停点：檐下避雨。\n');
  fs.writeFileSync(
    path.join(projectDir, '关系状态.json'),
    JSON.stringify({ state_version: 3, stage: 2, archive_layout: 'layered_v2', recent_summary: '雨夜重逢。' }, null, 2),
  );
  fs.writeFileSync(path.join(projectDir, '存档', '近场.md'), '状态版本：v3\n\n## 新场｜2026-12-20 夜｜书屋檐下\n雨水顺着瓦当滴落。\n');
  fs.writeFileSync(path.join(projectDir, '存档', '编年史', 'INDEX.md'), '# 编年史\n- 第一卷\n');
  fs.writeFileSync(path.join(projectDir, '角色智能体', '配角记忆.json'), JSON.stringify({ state_version: 3, actors: {} }));
  fs.writeFileSync(path.join(projectDir, '世界书', '00_存档协议.md'), '# 存档协议\n严守时间线与物件归属。\n');

  const deps = { DEFAULT_APP_MODEL: 'gemini-4-neon-medium' };
  const turn = {
    projectId: 'proj_fast01',
    sessionId: 'app_fast01',
    canonicalProjectDir: projectDir,
    model: 'gemini-4-carbon-medium',
    relaySpec: null,
    isArchiveCmd: true,
    isOoc: true,
    mode: 'normal',
    sess: {},
    rp: { heroineName: '沈知晚' },
    message: '((存档))',
    priorMessagesBeforeSend: [
      { id: 'u1', role: 'user', isOoc: false, text: '把伞收起来靠在门边。' },
      { id: 'a1', role: 'assistant', isOoc: false, text: '她递来一块干毛巾。' },
    ],
  };

  const ctx = bindArchive(turn, stateDir);
  turn.archive = await prepareOfficialArchive(turn, ctx, { aborted: false }, deps);
  const { buildOfficialPrompt } = createChatOfficialPrompt(deps);
  const built = buildOfficialPrompt(turn);

  assert.equal(built.agyModel, 'gemini-4-carbon-low', 'heavy carbon-medium chat model should drop to carbon-low for archive');
  assert.ok(built.effectivePrompt.includes('檐下避雨'), 'prompt should inline current record.md');
  assert.ok(built.effectivePrompt.includes('"state_version": 3'), 'prompt should inline current state.json');
  assert.ok(built.effectivePrompt.includes('严守时间线与物件归属'), 'prompt should inline 00_存档协议.md');
  assert.match(built.effectivePrompt, /\d+\s*B\s*\/\s*(?:控量\s*17,000\s*B.*)?硬限\s*21,500\s*B/, 'prompt should report live UTF-8 byte budget');
  assert.doesNotMatch(built.effectivePrompt, /逐一回读/);
});

test('P0-2: persistAssistantTurn refuses to resurrect a purged/deleted session instead of falling back to stale snapshot', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p02-ghost-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const STATE = path.join(root, 'state');
  fs.mkdirSync(STATE);
  const store = createAppSessionsStore({ STATE, MAX_MSGS_PER_SESSION: 400 });
  const staleSnap = store.upsertAppSession({
    id: 'app_deleted_1',
    projectId: 'book_trashed',
    title: '第一章',
    messages: [{ id: 'u1', role: 'user', text: '在吗' }],
  });

  store.mutateAppSessions(({ sessions }) => {
    delete sessions.app_deleted_1;
    return true;
  });
  assert.equal(store.getAppSession('app_deleted_1'), null);

  const deps = {
    ...store,
    ...require('./services/app-limits.cjs'),
    redactSecretFromText: (s) => s,
    broadcastAppEvent() {},
  };
  Object.assign(deps, createChatTurnHelpers(deps));
  const { createTurnPersistence } = createChatTurnPersistence(deps);
  const tp = createTurnPersistence({
    mode: 'normal',
    sessionId: 'app_deleted_1',
    projectId: 'book_trashed',
    userMsg: staleSnap.messages[0],
    sess: staleSnap,
    model: 'gemini-4-neon-low',
    message: '在吗',
    requestId: 'req_ghost_1',
    emit() {},
    res: { writableEnded: true, end() {} },
  });

  const res = tp.persistAssistantTurn({ textToSave: '迟到的回复', engineName: 'relay' });
  assert.equal(res.ok, false, 'must fail cleanly when target session was deleted');
  assert.equal(store.getAppSession('app_deleted_1'), null, 'must NOT resurrect deleted session into app-sessions.json');
});

test('P0-3: importCharacterCard emits valid novels_updated SSE frame through real event-bus', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p03-sse-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scratch = path.join(root, 'scratch');
  const bus = createEventBus({ ctx: {}, activeStreams: new Map(), PROXY_REV: 'rev1', gatewayId: 'gw_test' });
  t.after(() => bus.shutdownEvents());

  const frames = [];
  const fakeReq = { on() {} };
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    writeHead() {},
    write(chunk) {
      frames.push(String(chunk));
      return true;
    },
    end() { this.writableEnded = true; },
    on() {},
  };
  bus.connectEvents({ req: fakeReq, res: fakeRes });

  const svc = createCardImportService({
    ctx: { allowedNovelRoots: [scratch] },
    upsertAppSession() {},
    loadSceneModules: async () => ({ store: { updateProjectSharedPrefs() {} } }),
    broadcastAppEvent: bus.broadcastAppEvent,
    log() {},
  });
  const imported = await svc.importCharacterCard({
    body: { title: '测试书目', heroineName: '苏晚', geminiMd: '# 苏晚' },
  });

  const novelFrames = frames.filter((f) => !f.startsWith('event: connected') && !f.startsWith(':'));
  assert.equal(novelFrames.length, 1);
  assert.equal(novelFrames[0].includes('[object Object]'), false, `unexpected malformed SSE frame: ${novelFrames[0]}`);
  assert.match(novelFrames[0], /^event: novels_updated\ndata: /);
  const dataLine = novelFrames[0].split('\n').find((l) => l.startsWith('data: '));
  const parsed = JSON.parse(dataLine.slice('data: '.length));
  assert.equal(parsed.projectId, imported.projectId);
  assert.equal(parsed.action, 'imported');
});

test('P1-8a: gateway restart interrupted job rolls back tail orphan user message on request-status instead of hanging in accepted_incomplete', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p18-restart-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const STATE = path.join(root, 'state');
  fs.mkdirSync(STATE);

  const jobStore1 = createStreamJobStore(STATE);
  const created = jobStore1.createJob({
    projectId: 'proj_1',
    sessionId: 'app_restart_1',
    requestId: 'req_interrupted_1',
    model: 'gemini-4-neon-medium',
    mode: 'normal',
  });
  jobStore1.flushToDiskNow();

  const streamJobs = createStreamJobStore(STATE);
  t.after(() => streamJobs.shutdown());
  assert.equal(streamJobs.findJob({ taskId: created.taskId })?.status, 'interrupted');

  const store = createAppSessionsStore({ STATE, MAX_MSGS_PER_SESSION: 400 });
  store.upsertAppSession({
    id: 'app_restart_1',
    projectId: 'proj_1',
    messages: [
      { id: 'u0', role: 'user', text: '第一句', requestId: 'req_0' },
      { id: 'a0', role: 'assistant', text: '第一答', replyToRequestId: 'req_0' },
      { id: 'u_orphan', role: 'user', text: '重启前刚发出的孤儿消息', requestId: 'req_interrupted_1' },
    ],
  });

  const deps = {
    ...store,
    ...require('./storage/safe-fs.cjs'),
    activeStreams: new Map(),
    streamJobs,
    terminateChildProcess() {},
    executeChatTurn() {},
    sendJson: (_res, status, json) => ({ status, json }),
  };
  const routes = createChatRoutes(deps);
  const out = await routes['GET /__app_api/chat/request-status']({
    u: new URL('http://127.0.0.1/__app_api/chat/request-status?sessionId=app_restart_1&requestId=req_interrupted_1'),
  });

  assert.equal(out.status, 200);
  assert.equal(out.json.status, 'rolled_back', `expected rolled_back after restart, got ${out.json.status}`);
  assert.equal(store.getAppSession('app_restart_1').messages.length, 2, 'orphan tail user message must be rolled back');
});

test('P1-8b: stream-jobs compactEvents preserves contiguous text without gap when output exceeds MAX_TEXT_CHARS (300k)', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p18-compact-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const streamJobs = createStreamJobStore(root);
  t.after(() => streamJobs.shutdown());

  const job = streamJobs.createJob({ projectId: 'p1', sessionId: 'app_1', requestId: 'req_1' });
  for (let i = 0; i < 30; i++) {
    streamJobs.appendEvent(job.taskId, 'delta', { text: String(i % 10).repeat(10_000) }, { skipFlush: true });
  }
  const full300k = streamJobs.findJob({ taskId: job.taskId }).accText;
  assert.equal(full300k.length, 300_000);

  for (let i = 0; i < 370; i++) {
    streamJobs.appendEvent(job.taskId, 'delta', { text: 'OVERFLOW_CHUNK_100_CHARS_'.repeat(4) }, { skipFlush: true });
  }

  const after = streamJobs.findJob({ taskId: job.taskId });
  const reconstructed = after.events
    .map((e) => (e.event === 'snapshot' || e.event === 'delta' ? e.payload.text || '' : ''))
    .join('');
  assert.equal(reconstructed.length, 300_000, 'reconstructed snapshot + tail deltas must equal exact 300,000 capped chars');
  assert.equal(reconstructed, full300k, 'reconstructed text must have zero middle gap or corruption');
});

test('P1-9: image_engine withSceneLock finally never tears down a replacement lock when its own owner file is missing', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p19-scenelock-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'rp-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'scenes_index.json'),
    JSON.stringify({
      version: 1,
      revision: 1,
      projects: { proj_a: [{ id: 'sc_test01_abcdef', projectId: 'proj_a', filename: 'sc_test01_abcdef.png', caption: '旧' }] },
    }),
  );

  const prevEnv = process.env.RP_COMPANION_DATA_DIR;
  process.env.RP_COMPANION_DATA_DIR = dataDir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.RP_COMPANION_DATA_DIR;
    else process.env.RP_COMPANION_DATA_DIR = prevEnv;
  });

  const imgMod = await import(pathToFileURL(path.join(__dirname, 'rp-core', 'image_engine.mjs')).href);
  const lockDir = path.join(dataDir, '.scenes.lock');
  // Seed a foreign active lock directory containing a fresh owner_<pid>_<hex> marker (different inode/owner)
  fs.mkdirSync(lockDir, { mode: 0o700 });
  const foreignMarker = path.join(lockDir, `owner_99999_${'a'.repeat(32)}`);
  fs.writeFileSync(foreignMarker, `99999_${'a'.repeat(32)}`, { mode: 0o600 });
  // Backdate directory mtime > 10s while keeping the replacement owner file brand-new (simulating TOCTOU replacement!)
  const oldTime = new Date(Date.now() - 20_000);
  fs.utimesSync(lockDir, oldTime, oldTime);

  const res = imgMod.updateProjectSceneCaption('proj_a', 'sc_test01_abcdef', '新标题');
  assert.equal(res.ok, false, 'must NOT forcibly rmSync a lock directory holding a fresh replacement owner marker');
  assert.equal(fs.existsSync(foreignMarker), true, 'foreign fresh owner marker must remain intact');
});

test('P1-10: redactSecretFromText strips short custom secrets & URL query keys, and relay saveStore cleans up failed .tmp', (t) => {
  assert.equal(
    redactSecretFromText('Upstream failed at https://api.example.com/v1?api_key=myCustomKey99&foo=1', ''),
    'Upstream failed at https://api.example.com/v1?api_key=[REDACTED]&foo=1',
  );
  assert.equal(
    redactSecretFromText('Auth error: token pin42 rejected', 'pin42'),
    'Auth error: token [REDACTED] rejected',
  );

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p110-relay-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mgr = createRelayManager(root);
  t.mock.method(fs, 'renameSync', () => {
    throw new Error('ENOSPC simulated rename failure');
  });
  assert.throws(() => {
    mgr.upsertProfile({ name: 'TestRelay', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-super-secret-plaintext-key-123456' });
  }, /ENOSPC/);
  const leftovers = fs.readdirSync(root).filter((n) => n.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'failed saveStore must unlink temporary plaintext key file');
});

test('P2-9: desktop-bridge lsPostJson decodes multi-byte UTF-8 characters split across TCP chunks without U+FFFD', async (t) => {
  const chinesePayload = JSON.stringify({ title: '指尖剧场·跨包多字节汉字完整性测试' });
  const rawBytes = Buffer.from(chinesePayload, 'utf8');
  const idx = rawBytes.indexOf(Buffer.from('指', 'utf8'));
  assert.ok(idx > 0);
  const chunk1 = rawBytes.subarray(0, idx + 1);
  const chunk2 = rawBytes.subarray(idx + 1);

  t.mock.method(https, 'request', (_opts, cb) => {
    const req = new EventEmitter();
    req.destroy = (err) => { if (err) req.emit('error', err); };
    req.end = () => {
      const incoming = new EventEmitter();
      incoming.statusCode = 200;
      incoming.destroy = (err) => { if (err) incoming.emit('error', err); };
      cb(incoming);
      incoming.emit('data', chunk1);
      incoming.emit('data', chunk2);
      incoming.emit('end');
    };
    return req;
  });

  const bridge = createDesktopBridge({
    STATE: os.tmpdir(),
    PROJECTS_DIR: os.tmpdir(),
    APP: '/nonexistent',
    CDP_PORT: 9222,
    lifecycle: { shuttingDown: false },
    log() {},
  });
  const parsed = await bridge.lsPostJson({ port: 12345, token: 'tok' }, '/test', {});
  assert.equal(parsed.title, '指尖剧场·跨包多字节汉字完整性测试');
  assert.equal(parsed.title.includes('\uFFFD'), false);
});

test('Review #1 & #2: request-status never rolls back orphan user message when session has active edit_last stream or when turn was an archive/OOC command', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rev-12-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const STATE = path.join(root, 'state');
  fs.mkdirSync(STATE);

  const jobStore1 = createStreamJobStore(STATE);
  jobStore1.createJob({
    projectId: 'proj_1',
    sessionId: 'app_edit_race',
    requestId: 'req_old_interrupted',
    model: 'gemini-4-neon-medium',
    mode: 'normal',
  });
  jobStore1.createJob({
    projectId: 'proj_1',
    sessionId: 'app_save_race',
    requestId: 'req_save_interrupted',
    model: 'gemini-4-neon-medium',
    mode: 'normal',
  });
  jobStore1.flushToDiskNow();

  const streamJobs = createStreamJobStore(STATE);
  t.after(() => streamJobs.shutdown());

  const store = createAppSessionsStore({ STATE, MAX_MSGS_PER_SESSION: 400 });
  store.upsertAppSession({
    id: 'app_edit_race',
    projectId: 'proj_1',
    messages: [{ id: 'u_being_edited', role: 'user', text: '旧发言', requestId: 'req_old_interrupted' }],
  });
  store.upsertAppSession({
    id: 'app_save_race',
    projectId: 'proj_1',
    messages: [{ id: 'u_save_cmd', role: 'user', text: '((存档))', isOoc: true, requestId: 'req_save_interrupted' }],
  });

  // Active stream on app_edit_race belongs to a NEW edit_last requestId
  const activeStreams = new Map([
    ['app_edit_race', { requestId: 'req_new_edit_last', taskId: 'tsk_new_edit' }],
  ]);

  const deps = {
    ...store,
    ...require('./storage/safe-fs.cjs'),
    ...createChatTurnHelpers({
      ...require('./services/app-limits.cjs'),
      redactSecretFromText: (s) => s,
    }),
    activeStreams,
    streamJobs,
    terminateChildProcess() {},
    executeChatTurn() {},
    sendJson: (_res, status, json) => ({ status, json }),
  };
  const routes = createChatRoutes(deps);

  // #1: Active edit_last on same session must prevent rolling back u_being_edited
  const res1 = await routes['GET /__app_api/chat/request-status']({
    u: new URL('http://127.0.0.1/__app_api/chat/request-status?sessionId=app_edit_race&requestId=req_old_interrupted'),
  });
  assert.equal(res1.json.status, 'accepted_incomplete');
  assert.equal(store.getAppSession('app_edit_race').messages.length, 1, 'must NOT delete userMsg under active edit_last');

  // #2: Interrupted archive/OOC turn must NOT auto-rollback because classic archive may have mutated disk
  const res2 = await routes['GET /__app_api/chat/request-status']({
    u: new URL('http://127.0.0.1/__app_api/chat/request-status?sessionId=app_save_race&requestId=req_save_interrupted'),
  });
  assert.equal(res2.json.status, 'accepted_incomplete');
  assert.equal(store.getAppSession('app_save_race').messages.length, 1, 'must NOT auto-rollback archive command after restart');
});

test('Review #3, #4, #5: >28KiB protocol or rich_tri_v2 state falls back to per-file read_file without throwing', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rev-345-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'book_rich');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(projectDir, '角色智能体'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, '世界书'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // 28,673 B (> 28 KiB inline cap, <= 256 KiB archive read cap) for both protocol and cast_memory.json
  const bigProtocol = '# 存档协议\n' + '规'.repeat(10_000); // > 30,000 UTF-8 bytes
  const bigCast = JSON.stringify({ state_version: 2, actors: { npc: { bio: '忆'.repeat(10_000) } } });
  assert.ok(Buffer.byteLength(bigProtocol, 'utf8') > 28 * 1024);
  assert.ok(Buffer.byteLength(bigCast, 'utf8') > 28 * 1024);

  fs.writeFileSync(path.join(projectDir, '世界书', '00_存档协议.md'), bigProtocol);
  fs.writeFileSync(path.join(projectDir, '剧情记录.md'), '# 书名｜剧情记录\n状态版本：v2\n停点：窗边。\n');
  fs.writeFileSync(path.join(projectDir, '关系状态.json'), JSON.stringify({ state_version: 2, stage: 1 }));
  fs.writeFileSync(path.join(projectDir, '角色智能体', '配角记忆.json'), bigCast);

  const deps = { DEFAULT_APP_MODEL: 'gemini-4-neon-medium' };
  const turn = {
    projectId: 'proj_rich01',
    sessionId: 'app_rich01',
    canonicalProjectDir: projectDir,
    model: 'gemini-4-neon-medium',
    relaySpec: null,
    isArchiveCmd: true,
    isOoc: true,
    mode: 'normal',
    sess: {},
    rp: { heroineName: '林雾' },
    message: '((存档))',
    priorMessagesBeforeSend: [{ id: 'u1', role: 'user', isOoc: false, text: '你好。' }],
  };

  const ctx = bindArchive(turn, stateDir);
  turn.archive = await prepareOfficialArchive(turn, ctx, { aborted: false }, deps);
  const { buildOfficialPrompt } = createChatOfficialPrompt(deps);
  const { effectivePrompt } = buildOfficialPrompt(turn);

  // Small files inlined, oversized >28KiB files NOT inlined AND explicitly listed for read_file!
  assert.ok(effectivePrompt.includes('停点：窗边。'), 'small record.md should still be inlined');
  assert.ok(!effectivePrompt.includes('忆'.repeat(200)), 'oversized cast_memory.json must not bloat prompt');
  assert.match(effectivePrompt, /read_file[^。]*00_存档协议\.md/, 'must instruct read_file for non-inlined protocol');
  assert.match(effectivePrompt, /read_file[^。]*配角记忆\.json/, 'must instruct read_file for non-inlined cast_memory.json');
});

test('Review #6 & #9: truncated stale scene owner lock is reclaimable, and 0-session deleteNovel skips session store rewrite', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rev-69-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'rp-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'scenes_index.json'),
    JSON.stringify({
      version: 1,
      revision: 1,
      projects: { proj_a: [{ id: 'sc_test01_abcdef', projectId: 'proj_a', filename: 'sc_test01_abcdef.png', caption: '旧' }] },
    }),
  );

  const prevEnv = process.env.RP_COMPANION_DATA_DIR;
  process.env.RP_COMPANION_DATA_DIR = dataDir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.RP_COMPANION_DATA_DIR;
    else process.env.RP_COMPANION_DATA_DIR = prevEnv;
  });

  const imgMod = await import(pathToFileURL(path.join(__dirname, 'rp-core', 'image_engine.mjs')).href);
  const lockDir = path.join(dataDir, '.scenes.lock');
  fs.mkdirSync(lockDir, { mode: 0o700 });
  const truncatedMarker = path.join(lockDir, `owner_88888_${'b'.repeat(32)}`);
  // 0-byte truncated owner file from a hard crash right after open(O_CREAT|O_EXCL), both >10s stale
  fs.writeFileSync(truncatedMarker, '', { mode: 0o600 });
  const oldTime = new Date(Date.now() - 20_000);
  fs.utimesSync(truncatedMarker, oldTime, oldTime);
  fs.utimesSync(lockDir, oldTime, oldTime);

  const res = imgMod.updateProjectSceneCaption('proj_a', 'sc_test01_abcdef', '恢复成功');
  assert.equal(res.ok, true, `stale 0-byte crashed owner marker must be reclaimable: ${res.error}`);

  // #9: deleteDesktopNovel with 0 sessions for target project does not rewrite app-sessions.json
  const { createDesktopNovelService } = require('./services/desktop-novel-service.cjs');
  const scratch = path.join(root, 'scratch');
  const trash = path.join(root, 'trash');
  const stateDir = path.join(root, 'state');
  const bookDir = path.join(scratch, '无会话书');
  fs.mkdirSync(bookDir, { recursive: true });
  fs.mkdirSync(trash, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(bookDir, 'GEMINI.md'), '# test\n');

  const store = createAppSessionsStore({ STATE: stateDir, MAX_MSGS_PER_SESSION: 400 });
  store.upsertAppSession({ id: 'app_other', projectId: 'book_other', messages: [] });
  const sessionsFile = path.join(stateDir, 'app-sessions.json');
  const beforeMtime = fs.statSync(sessionsFile).mtimeMs;
  await new Promise((r) => setTimeout(r, 15));

  const svc = createDesktopNovelService({
    ctx: { allowedNovelRoots: [scratch], trashDir: trash },
    SAFE_ID_RE: /^[a-zA-Z0-9_-]{4,64}$/,
    activeStreams: new Map(),
    acquireProjectArchiveLock: async () => () => {},
    findRpSidecar: async () => ({}),
    resolveProjectInfo: async () => ({ found: true, project: { id: 'book_empty', name: '无会话书', path: bookDir } }),
    ...store,
  });
  const del = await svc.deleteDesktopNovel({
    req: { socket: { remoteAddress: '127.0.0.1' } },
    body: { project: 'book_empty', expectedName: '无会话书' },
  });
  assert.equal(del.ok, true);
  assert.equal(del.removedSessions, 0);
  assert.equal(fs.statSync(sessionsFile).mtimeMs, beforeMtime, '0-removal purge must not rewrite app-sessions.json');
});
