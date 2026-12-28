'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-core-')));
const state = path.join(root, 'gateway');
const data = path.join(state, 'rp-data');
const file = path.join(state, 'app-sessions.json');
const projectDir = path.join(root, 'gemini', 'antigravity', 'scratch', '雨夜');
const project = { path: projectDir, id: 'proj_test', name: '雨夜' };
const original = { ...process.env };
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  fs.rmSync(root, { recursive: true, force: true });
});
Object.assign(process.env, { HOME: root, AGY_STATE_DIR: state, ANTIGRAVITY_GEMINI_DIR: path.join(root, 'gemini'),
  ZHIJIAN_APP_SESSIONS_FILE: file });
for (const key of ['ZHIJIAN_RP_DATA_DIR', 'ZHIJIAN_RP_CORE_DIR', 'RP_COMPANION_DATA_DIR',
  'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN']) delete process.env[key];
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(data, { recursive: true });
fs.writeFileSync(path.join(projectDir, 'GEMINI.md'), '# 设定');
fs.writeFileSync(path.join(projectDir, '剧情记录.md'), '# 剧情｜存档v1\n状态版本：v1\n');
const scene = require('./services/scene-bridge.cjs');
const { createRpSidecarBridge } = require('./services/rp-sidecar-bridge.cjs');
const { mirrorTrustedSessionToRpPlugin } = require('./gateway/trusted-sessions.cjs');
const { handleLocalRpRequest } = require('./local-rp-adapter.cjs');

test('no external plugin code or data path in production sources', () => {
  const files = ['app-api.cjs', 'local-rp-adapter.cjs'];
  for (const dir of ['routes', 'services', 'gateway', 'storage', 'rp-core']) {
    for (const name of fs.readdirSync(path.join(__dirname, dir), { recursive: true })) {
      if (/\.[cm]?js$/.test(name)) files.push(path.join(dir, name));
    }
  }
  const bad = files.filter(name => {
    const code = fs.readFileSync(path.join(__dirname, name), 'utf8').replace(/['"\x60\s,\\]+/g, '/');
    return /(?:\.gemini\/+config\/+plugins|plugin_data)\/+rp-companion/i.test(code);
  });
  assert.deepEqual(bad, []);
});

test('RP dispatch never discovers or contacts a host Sidecar even with a live desktop', async t => {
  let discovered = 0;
  const bridge = createRpSidecarBridge({
    getSameGenSidecars: async () => { discovered++; return { list: [{ sidecarId: 'rp-companion/rp_panel', port: 1 }] }; },
    handleLocalRpRequest: async (method, uri) => ({ method, uri }),
  });
  t.mock.method(http, 'request', () => { throw new Error('unexpected HTTP'); });
  for (const current of [null, {}]) {
    const entry = await bridge.findRpSidecar(current);
    assert.deepEqual(entry, { local: true, sidecarId: 'zhijian/rp-core' });
    assert.deepEqual(await bridge.sidecarRequest(entry, 'GET', '/api/rp'), { method: 'GET', uri: '/api/rp' });
  }
  assert.equal(discovered, 0);
  assert.deepEqual(await bridge.sidecarRequest({ port: 1 }, 'GET', '/api/rp'), { method: 'GET', uri: '/api/rp' });
});

test('scene loader and standalone store resolve explicit, preferred, legacy and gateway data roots', async () => {
  const store = await import('./rp-core/theater_store.mjs?root-test');
  const preferred = path.join(root, 'preferred'), legacy = path.join(root, 'legacy');
  try {
    delete process.env.AGY_STATE_DIR;
    assert.equal(scene.resolveRpDataDir(), path.join(__dirname, 'rp-data'));
    assert.equal(store.getPluginDataDir(), path.join(__dirname, 'rp-data'));
    process.env.AGY_STATE_DIR = state;
    assert.equal(scene.resolveRpDataDir(), data);
    assert.equal(scene.resolveRpDataDir(root), path.join(root, 'rp-data'));
    assert.equal(store.getPluginDataDir(), data);
    process.env.RP_COMPANION_DATA_DIR = legacy;
    assert.equal(scene.resolveRpDataDir(), legacy);
    assert.equal(store.getPluginDataDir(), legacy);
    process.env.ZHIJIAN_RP_DATA_DIR = preferred;
    assert.equal(scene.resolveRpDataDir(), preferred);
    assert.equal(store.getPluginDataDir(), preferred);
    store.setConfiguredDataDir(data);
    assert.equal(store.getPluginDataDir(), data);
  } finally {
    process.env.AGY_STATE_DIR = state;
    delete process.env.ZHIJIAN_RP_DATA_DIR;
    delete process.env.RP_COMPANION_DATA_DIR;
  }
});

test('trusted mirror follows the same priority and leaves no temp or lock', () => {
  const preferred = path.join(root, 'preferred'), legacy = path.join(root, 'legacy');
  function check(dir, opts) {
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, 'trusted_sessions.json');
    fs.writeFileSync(fp, '{"sessions":{}}');
    mirrorTrustedSessionToRpPlugin('desk_test', { title: '镜像', lastModifiedMs: 1 }, opts);
    assert.equal(JSON.parse(fs.readFileSync(fp)).sessions.desk_test?.title, '镜像');
    assert.deepEqual(fs.readdirSync(dir), ['trusted_sessions.json']);
  }
  try {
    check(data);
    process.env.RP_COMPANION_DATA_DIR = legacy;
    check(legacy);
    process.env.ZHIJIAN_RP_DATA_DIR = preferred;
    check(preferred);
    check(data, { dataDir: data });
    check(data, { configuredDataDir: data });
  } finally {
    delete process.env.ZHIJIAN_RP_DATA_DIR;
    delete process.env.RP_COMPANION_DATA_DIR;
  }
});

test('built-in modules discover a synthetic book, save preferences and sync highlights without a plugin', async t => {
  t.mock.method(http, 'request', () => { throw new Error('unexpected HTTP'); });
  const modules = await scene.loadRpModules(state);
  assert.equal(modules.loader, await import('./rp-core/rp_loader.mjs'));
  assert.equal(modules.store.getPluginDataDir(), data);
  const bridge = createRpSidecarBridge({ STATE: state, handleLocalRpRequest });
  const entry = await bridge.findRpSidecar({});
  const request = (method, uri, body) => bridge.sidecarRequest(entry, method, uri, body);
  const snap = (await request('GET', '/api/rp')).json;
  assert.equal(snap.project.path, projectDir);
  const id = snap.project.id;
  const saved = await request('POST', '/api/prefs', { project: id, patch: { addHighlight: { id: 'mark1', text: '收藏' } } });
  assert.equal(saved.status, 200);
  assert.ok(fs.existsSync(path.join(data, 'theater_prefs.json')));
  const next = (await request('GET', '/api/rp?project=' + id)).json;
  assert.notEqual(snap.etag, next.etag);
  assert.equal(next.highlights[0].text, '收藏');
  assert.equal(next.sharedPrefsRevision, saved.json.revision);
  const { createSyncService } = require('./services/sync-service.cjs');
  const sync = createSyncService({ ...bridge, STATE: state, gatewayId: 'test', relayManager: { listPublicProfiles: () => [] },
    ...require('./storage/app-sessions-store.cjs').createAppSessionsStore({ STATE: state }) });
  t.after(sync.shutdownSync);
  const query = new URLSearchParams({ project: id });
  const book = (await sync.syncManifest({}, query)).books[0];
  const bundle = await sync.syncBundle({}, query);
  assert.equal(bundle.novel.highlights[0].text, '收藏');
  assert.equal(bundle.novel.lastUpdatedMs, book.lastUpdatedMs);
  modules.store.updateProjectSharedPrefs('other_book', { addHighlight: { id: 'elsewhere', text: '另一本书' } }, [], [projectDir]);
  assert.equal((await sync.syncManifest({}, query)).books[0].lastUpdatedMs, book.lastUpdatedMs);
  await request('POST', '/api/prefs', { project: id, patch: { draft: '仅本机草稿' } });
  assert.equal((await sync.syncManifest({}, query)).books[0].lastUpdatedMs, book.lastUpdatedMs);
  await request('POST', '/api/prefs', { project: id, patch: { highlights: [] } });
  const updated = (await sync.syncManifest({}, query)).books[0];
  assert.notEqual(updated.lastUpdatedMs, book.lastUpdatedMs);
  assert.deepEqual((await sync.syncBundle({}, query)).novel.highlights, []);
  await request('POST', '/api/prefs', { project: id, patch: { fontSize: 'lg' } });
  const restyled = await sync.syncBundle({}, query);
  assert.equal(restyled.novel.prefs.fontSize, 'lg');
  assert.notEqual(restyled.novel.lastUpdatedMs, updated.lastUpdatedMs);
  const flat = await request('POST', '/api/prefs', { project: id, nightDim: false });
  assert.equal(flat.json.prefs.nightDim, false);
  assert.equal((await sync.syncBundle({}, query)).novel.prefs.nightDim, false);
});

function localApi(t) {
  const { createAppApi } = require('./app-api.cjs');
  const api = createAppApi({
    STATE: state, readRawBody: async req => Buffer.from(JSON.stringify(req.body)),
    sendJson(res, status, json) { Object.assign(res, { status, json }); },
    getSameGenSidecars() { throw new Error('unexpected discovery'); },
  });
  t.after(() => api.shutdown());
  return async (uri, body) => {
    const req = { method: body ? 'POST' : 'GET', headers: {}, body };
    const res = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(bytes) { this.bytes = bytes; } };
    await api.handleAppApi(req, res, new URL(uri, 'http://localhost'), {}, { isAuthenticated: true });
    return res;
  };
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('local gateway imports, renames, reads and deletes a scene without a Sidecar', async t => {
  const call = localApi(t);
  const id = (await handleLocalRpRequest('GET', '/api/rp')).json.project.id;
  const post = (action, body) => call('/__app_api/scene/' + action, { project: id, ...body });
  const result = await post('import', { imageBase64: png.toString('base64'), caption: '原名' });
  assert.equal(result.status, 200);
  const sceneId = result.json.scene.id;
  assert.match(result.json.scene.thumbUrl, /thumb=1/);
  assert.deepEqual((await call(result.json.scene.fullUrl)).bytes, png);
  const renamed = await post('rename', { sceneId, caption: '新标题' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.scene.caption, '新标题');
  assert.equal(renamed.json.scene.fullUrl, result.json.scene.fullUrl);
  assert.equal((await post('rename', { sceneId, caption: '' })).status, 400);
  assert.equal((await post('delete', { sceneId })).status, 200);
  assert.equal((await call(result.json.scene.fullUrl)).status, 404);
});

test('local gateway honors thumb and maxW using the built-in store cache', async t => {
  const call = localApi(t);
  const id = (await handleLocalRpRequest('GET', '/api/rp')).json.project.id;
  const imageDir = path.join(projectDir, '人设图');
  fs.mkdirSync(imageDir, { recursive: true });
  const src = path.join(imageDir, 'portrait.png');
  fs.writeFileSync(src, png);
  const key = require('node:crypto').createHash('sha256').update([src, Math.round(fs.statSync(src).mtimeMs), png.length, 320]
    .join('|')).digest('hex').slice(0, 20);
  const thumb = Buffer.from([255, 216, 255, 217]);
  fs.mkdirSync(path.join(data, 'thumbs'), { recursive: true });
  fs.writeFileSync(path.join(data, 'thumbs', key + '.jpg'), thumb);
  const url = '/__app_api/image?project=' + id + '&file=portrait.png';
  assert.deepEqual((await call(url)).bytes, png);
  const preview = await call(url + '&thumb=1&maxW=320');
  assert.equal(preview.headers['Content-Type'], 'image/jpeg');
  assert.deepEqual(preview.bytes, thumb);
});

test('project snapshot publishes saved highlights and changes its etag', async () => {
  const store = await import('./rp-core/theater_store.mjs');
  const loader = await import('./rp-core/rp_loader.mjs');
  store.setConfiguredDataDir(data);
  const before = loader.loadProjectSnapshot(project, '', null, {});
  const saved = store.updateProjectSharedPrefs(project.id, { addHighlight: { id: 'new', text: '高亮' } }, [], [projectDir]);
  const after = loader.loadProjectSnapshot(project, '', null, {});
  assert.notEqual(before.etag, after.etag);
  assert.deepEqual(after.highlights, saved.pref.highlights);
  assert.equal(after.sharedPrefsRevision, saved.revision);
});

test('mobile branch IDs are exact and a requested branch yields its own story', async () => {
  const loader = await import('./rp-core/rp_loader.mjs');
  const fork = 'app_f_0123456789';
  const ids = [fork, 'app_aabbcc112233', fork + '0', fork.slice(0, -1), 'app_f_012345678A', 'app_f_012345678g'];
  const sessions = Object.fromEntries(ids.map(id => [id, { id, projectId: project.id,
    messages: [{ id: 'msg1', role: 'assistant', text: id }] }]));
  fs.writeFileSync(file, JSON.stringify({ sessions }));
  const result = loader.loadMobileAppSessions(project.id, projectDir);
  assert.deepEqual([...result.byId.keys()], ids.slice(0, 2));
  const th = loader.loadTheaterState(project, '', null, { trustedSessions: {}, sessionId: fork });
  assert.equal(th.activeSessionId, fork);
  assert.equal(th.messages[0].text, fork);
});

for (const kind of ['oversize', 'invalid_json', 'invalid_store', 'invalid_entry']) {
  test('mobile source reports ' + kind + ' instead of a clean empty list', async () => {
    const loader = await import('./rp-core/rp_loader.mjs');
    fs.writeFileSync(file, ({ invalid_json: '{', invalid_store: '{"sessions":[]}',
      invalid_entry: '{"sessions":{"app_123456":null}}' })[kind] || '');
    if (kind === 'oversize') fs.truncateSync(file, 16 * 1024 * 1024 + 1);
    const result = loader.loadMobileAppSessions(project.id, projectDir);
    assert.equal(result.error, kind);
    assert.equal(result.complete, false);
    const th = loader.loadTheaterState(project, '', null, { trustedSessions: {} });
    assert.equal(th.mobileSessionsError, kind);
    assert.equal(th.mobileSessionsComplete, false);
    fs.writeFileSync(file, '{"sessions":{}}');
    assert.equal(loader.loadMobileAppSessions(project.id, projectDir).complete, true);
  });
}

test('desktop snapshot distinguishes 20 exact sessions from a truncated inventory', async () => {
  const loader = await import('./rp-core/rp_loader.mjs');
  const trusted = {};
  for (let i = 0; i < 21; i++) {
    trusted['desk_' + i] = { workspaces: [projectDir], title: '桌面', lastModifiedMs: 100 - i };
    if (i < 19) continue;
    const snap = loader.loadProjectSnapshot(project, '', null, trusted);
    assert.equal(snap.sessions.length, 20);
    assert.equal(snap.totalDesktopSessions, i + 1);
    assert.equal(snap.sessionsTruncated, i === 20);
    assert.equal(loader.discoverProjectSessions(projectDir, '', null, trusted).length, 20);
  }
});

test('rp_loader renders dynamic stages beyond 7 and aligns omitted max_stage defaults with sync and detail endpoints', async t => {
  const loader = await import('./rp-core/rp_loader.mjs');
  const stageDir = path.join(root, 'gemini', 'antigravity', 'scratch', '十二卷');
  fs.mkdirSync(path.join(stageDir, '世界书'), { recursive: true });
  t.after(() => fs.rmSync(stageDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(stageDir, 'GEMINI.md'), '# 设定');
  fs.writeFileSync(path.join(stageDir, '剧情记录.md'), '# 十二卷 剧情记录\n状态版本：v1\n');
  fs.writeFileSync(path.join(stageDir, '世界书', 'open.md'), '设定正文');
  fs.writeFileSync(path.join(stageDir, '世界书', 'early.md'), '前期正文');
  const stageProj = { path: stageDir, id: 'proj_s12', name: '十二卷' };

  fs.writeFileSync(path.join(stageDir, '关系状态.json'), JSON.stringify({
    state_version: 1, stage: 11, stage_label: 'Stage 11 · 再坐二十分钟',
    stage_rules: { '1': '起手', '11': '十一段规则', '12': '十二段规则', ' 15 ': '忽略', '016': '忽略' },
  }));
  fs.writeFileSync(path.join(stageDir, '世界书', 'index.json'), JSON.stringify({
    max_stage: 12,
    entries: [
      { id: 'open', file: 'open.md', keywords: ['风'], max_stage: null },
      { id: 'early', file: 'early.md', keywords: ['雨'], max_stage: 7 },
    ],
  }));

  const snap = loader.loadProjectSnapshot(stageProj, '', null, {});
  assert.equal(snap.stages.length, 13);
  assert.equal(snap.stages[8].short, 'S8');
  assert.equal(snap.stages[8].name, 'Stage 8');
  assert.equal(snap.stages[11].stage, 11);
  assert.equal(snap.stages[11].status, 'current');
  assert.equal(snap.stages[11].rule, '十一段规则');
  assert.equal(snap.stages[12].stage, 12);
  assert.equal(snap.stages[12].short, 'S12');
  assert.equal(snap.stages[12].name, 'Stage 12');
  assert.equal(snap.stages[12].status, 'upcoming');
  assert.equal(snap.stages[12].rule, '十二段规则');
  const openCard = snap.lore.cards.find(c => c.id === 'open');
  const earlyCard = snap.lore.cards.find(c => c.id === 'early');
  assert.equal(openCard.maxStage, 12);
  assert.equal(openCard.inStage, true);
  assert.equal(earlyCard.maxStage, 7);
  assert.equal(earlyCard.inStage, false);
  assert.equal(loader.readProjectLoreEntry([stageProj], stageProj.id, 'open').maxStage, 12);
  assert.equal(loader.readProjectLoreEntry([stageProj], stageProj.id, 'early').maxStage, 7);

  // Without index.max_stage, list view must still default to 7 (never diverge from detail/relay/sync).
  fs.writeFileSync(path.join(stageDir, '关系状态.json'), JSON.stringify({
    state_version: 1, stage: 12, stage_label: 'Stage 12', stage_rules: { '0': '起', '4': '四' },
  }));
  fs.writeFileSync(path.join(stageDir, '世界书', 'index.json'), JSON.stringify({
    entries: [{ id: 'open', file: 'open.md', keywords: ['风'] }],
  }));
  const noMaxHighStage = loader.loadProjectSnapshot(stageProj, '', null, {});
  assert.equal(noMaxHighStage.stages.length, 13);
  assert.equal(noMaxHighStage.stages[12].status, 'current');
  assert.equal(noMaxHighStage.lore.cards[0].maxStage, 7);
  assert.equal(noMaxHighStage.lore.cards[0].inStage, false);
  assert.equal(loader.readProjectLoreEntry([stageProj], stageProj.id, 'open').maxStage, 7);

  // Legacy empty rules still align omitted max_stage to 7, and boundary index.max_stage 0 / 24 / 25 / 99 / [] behave cleanly.
  fs.writeFileSync(path.join(stageDir, '关系状态.json'), JSON.stringify({
    state_version: 1, stage: 1, stage_label: '开场', stage_rules: {},
  }));
  for (const [rawMax, expectStages, expectCardMax] of [[undefined, 5, 7], [[], 5, 7], [0, 5, 0], [24, 25, 24], [25, 5, 25], [99, 5, 99]]) {
    const idx = { entries: [{ id: 'open', file: 'open.md', keywords: ['风'] }] };
    if (rawMax !== undefined) idx.max_stage = rawMax;
    fs.writeFileSync(path.join(stageDir, '世界书', 'index.json'), JSON.stringify(idx));
    const res = loader.loadProjectSnapshot(stageProj, '', null, {});
    assert.equal(res.stages.length, expectStages);
    assert.equal(res.lore.cards[0].maxStage, expectCardMax);
    assert.equal(loader.readProjectLoreEntry([stageProj], stageProj.id, 'open').maxStage, expectCardMax);
  }
});
