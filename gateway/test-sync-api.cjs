'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createAppApi } = require('./app-api.cjs');

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000000300015b8c2a650000000049454e44ae426082',
  'hex',
);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMockAgyScript(dir) {
  const scriptPath = path.join(dir, 'mock-agy.cjs');
  fs.writeFileSync(
    scriptPath,
    `#!${process.execPath}
'use strict';
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('gemini-4-neon-medium\\tGemini 4 Neon (Medium)');
  console.log('claude-opus-5-5-high\\tClaude Opus 5.5 (High)');
  process.exit(0);
}
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? String(args[pIdx + 1] || '') : '';
if (prompt === '/usage') {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini', description: 'Models within this group: Gemini 4 Neon', buckets: [{ id: 'g-5h', window: '5h', remaining_fraction: 0.92 }] },
        ],
      },
    },
  }));
  process.exit(0);
}
if (prompt === '/credits') {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 500 } } }));
  process.exit(0);
}
console.log(JSON.stringify({ event: 'init', conversation_id: 'cli_conv_contract_01' }));
const step = step_update => console.log(JSON.stringify({ event: 'step_update', step_update }));
step({ step_type: 'user_input', state: 'DONE' });
setTimeout(() => {
  step({ step_type: 'tool', state: 'ACTIVE', tool_info: { name: 'read_file', parameters: 'private-arguments' } });
  step({ step_type: 'tool', state: 'DONE' });
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '窗外雨声渐轻。' } }));
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'cli_conv_contract_01',
      response: '窗外雨声渐轻。',
      usage: { input_tokens: 120, output_tokens: 24, cache_read_tokens: 60 },
    },
  }));
}, 5300);
`,
    { encoding: 'utf8', mode: 0o755 },
  );
  return scriptPath;
}

function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        return reject(new Error('Body too large'));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function httpRequest(port, method, reqPath, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { ...extraHeaders };
    if (payload !== null) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* non-JSON */
        }
        resolve({ status: res.statusCode, headers: res.headers, buffer, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function closeServer(srv) {
  return new Promise((resolve) => srv.close(() => resolve()));
}

function makeProject() {
  const tmpRoot = makeTempDir('zj-contract-');
  const stateDir = path.join(tmpRoot, 'state');
  const projDir = path.join(tmpRoot, 'novel_proj');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(projDir, '世界书'), { recursive: true });
  fs.mkdirSync(path.join(projDir, '人设图'), { recursive: true });
  fs.writeFileSync(path.join(projDir, 'GEMINI.md'), '# 测试人设\n你是苏晚。', 'utf8');
  fs.writeFileSync(path.join(projDir, '剧情记录.md'), '# 剧情记录\n状态版本：v2\n\n## 当前停点\n雨夜书店重逢。\n', 'utf8');
  fs.writeFileSync(
    path.join(projDir, '关系状态.json'),
    JSON.stringify({ state_version: 2, stage: 2, story_date: '第5天·雨夜' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(projDir, '世界书', 'index.json'),
    JSON.stringify({
      entries: [{ id: 'lore_cafe', title: '雨夜书店', file: 'cafe.md', category: 'background', patterns: ['咖啡'] }],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(projDir, '世界书', 'cafe.md'), '角落靠窗位常点热美式。', 'utf8');
  fs.writeFileSync(path.join(projDir, '人设图', 'heroine.png'), PNG_1X1);
  return { tmpRoot, stateDir, projDir };
}

async function startSidecar(projDir, options = {}) {
  const sidecarPostLog = [];
  const sidecar = await startServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/rp') {
      return sendJson(res, 200, {
        found: true,
        project: { id: 'proj_1', name: '雨夜书店', title: '雨夜书店', path: projDir, stage: 2, version: 2, storyDate: '第5天·雨夜', suggestedChapterTitle: '雨夜重逢' },
        projects: [{ id: 'proj_1', name: '雨夜书店', stage: 2, version: 2, storyDate: '第5天·雨夜' }],
        heroineName: '苏晚',
        playerName: '我',
        stage: 2,
        stageLabel: '破冰',
        storyDate: '第5天·雨夜',
        version: 2,
        stopPoint: '雨夜书店重逢。',
        heroineAvatar: 'heroine.png',
        gallery: [{ filename: 'heroine.png', group: 'heroine' }],
        sharedPrefs: { bgImage: 'heroine.png' },
        sessions: [{ id: 'desk_conv_01', title: '桌面第一章', archived: false, lastModifiedMs: 1700000000000, turns: 3 }],
        lore: { totalCount: 1, entries: [{ id: 'lore_cafe', title: '雨夜书店', file: 'cafe.md' }] },
        scenes: [],
        ...options.detail,
        moment: { storyDate: '第5天·雨夜', stopPoint: '雨夜书店重逢。' },
      });
    }
    if (req.method === 'GET' && u.pathname === '/api/image') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG_1X1.length });
      return res.end(PNG_1X1);
    }
    if (req.method === 'GET' && u.pathname === '/api/lore') {
      if (options.loreFallbackMode) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      return sendJson(res, 200, { ok: true, entry: { id: 'lore_cafe', title: '雨夜书店', content: '来自 Sidecar 的世界书正文' } });
    }
    if (req.method === 'POST') {
      const raw = (await readRawBody(req)).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      sidecarPostLog.push({ path: u.pathname, body });
      if (u.pathname === '/api/theater') {
        return sendJson(res, 200, {
          ok: true,
          found: true,
          project: { id: 'proj_1', name: '雨夜书店', title: '雨夜书店', path: projDir, stage: 2, version: 2, storyDate: '第5天·雨夜' },
          messages: [{ id: 'd1', role: 'assistant', text: '桌面末轮对白。', tsMs: 1700000000000 }],
          recap: { text: '桌面末轮对白。', version: 2, storyDate: '第5天·雨夜' },
        });
      }
      if (u.pathname === '/api/scene/generate') {
        return sendJson(res, 200, { ok: true, scene: { id: 'sc_abcd_1234', caption: '雨夜剧照' } });
      }
      return sendJson(res, 200, { ok: true, forwarded: u.pathname, items: [{ text: '顺势递过伞' }], preview: '她微微一怔。' });
    }
    res.writeHead(404);
    res.end();
  });

  return { sidecar, sidecarPostLog };
}

function startRelayMock() {
  return startServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/v1/models') {
      return sendJson(res, 200, { data: [{ id: 'mock-story-model' }] });
    }
    if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
      const raw = (await readRawBody(req)).toString('utf8');
      const body = JSON.parse(raw || '{}');
      const sysContent = String(body.messages?.[0]?.content || '');
      const isRehearse = sysContent.includes('平行推演');
      const isSuggest = sysContent.includes('互动小说') && sysContent.includes('items');
      if (!body.stream || isRehearse || isSuggest) {
        const content = isRehearse
          ? JSON.stringify({
              reaction: '她抬眸接过热美式，嘴角微扬：“刚好有点冷。”',
              moodShift: '略微放松',
              riskLevel: 'safe',
              riskNote: '节奏稳妥',
              direction: '自然开启雨夜对谈',
            })
          : JSON.stringify({
              items: [{ tone: 'steady', label: '温柔', hint: '自然递伞', text: '递过一把黑伞' }],
            });
        return sendJson(res, 200, {
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 80, completion_tokens: 20 },
        });
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '她抬眼望来，' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '轻声笑道。' } }], usage: { prompt_tokens: 100, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 50 } } })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
}

module.exports = { httpRequest, makeProject, startSidecar, startServer, closeServer, startRelayMock,
  sendJson, readRawBody, writeMockAgyScript };

const crypto = require('node:crypto');
const { createSyncService } = require('./services/sync-service.cjs');
const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');
const { createRpSidecarBridge } = require('./services/rp-sidecar-bridge.cjs');
const { canonicalRev } = require('./services/save-core.cjs');
const { extractFilename } = require('./storage/safe-fs.cjs');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const { tmpRoot, stateDir, projDir } = makeProject();
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const detail = { project: { id: 'proj_1', path: projDir, name: '雨夜书店' },
    gallery: [{ filename: 'heroine.png' }, { filename: 'remote.jpg' }], scenes: [{ id: 's_1', msgId: 'm1', caption: '雨' }],
    sessions: Array.from({ length: 10 }, (_, i) => ({ convId: 'd' + i, lastModifiedMs: i, turns: 1 })) };
  detail.sessions.push({ id: 'mobile', isMobileApp: true }, { convId: 'mirror', source: 'mobile_app' });
  const remote = Buffer.from([255, 217, 0, 127]), calls = [];
  const deps = { STATE: stateDir, gatewayId: 'gw_test', relayManager: { listPublicProfiles: () => [] },
    ...createAppSessionsStore({ STATE: stateDir }), ...createRpSidecarBridge({ extractFilename }),
    findRpSidecar: async () => ({}),
    async sidecarRequest(entry, method, url, body) {
      const u = new URL(url, 'http://localhost');
      calls.push({ method, u, body });
      if (u.pathname === '/api/image') return { status: 200, buffer: remote, headers: { 'content-type': 'image/jpeg' } };
      if (u.pathname === '/api/theater') return { status: 200, json: { activeSessionId: body.sessionId,
        messages: [{ id: 'd1', text: '桌面' }] } };
      return { status: 200, json: u.searchParams.has('project') ? detail : { projects: [{ id: 'proj_1' }] } };
    } };
  const service = createSyncService(deps);
  t.after(service.shutdownSync);
  const params = extra => new URLSearchParams({ project: 'proj_1', ...extra });
  return { dir: projDir, stateDir, detail, calls, remote, service, deps,
    manifest: async () => (await service.syncManifest(null, params())).books[0],
    bundle: extra => service.syncBundle(null, params(extra)) };
}

if (require.main === module) for (const bad of ['syntax', 'shape', 'entry', 'io', 'projectType', 'projectWhitespace']) {
  test('strict sync isolates unreadable App sessions: ' + bad, async t => {
    const { stateDir, service, bundle, manifest } = fixture(t);
    const { bookId } = await manifest();
    const file = path.join(stateDir, 'app-sessions.json');
    if (bad === 'io') fs.mkdirSync(file);
    else if (bad.startsWith('project')) {
      const projectId = bad === 'projectType' ? ['proj_1'] : ' proj_1';
      fs.writeFileSync(file, JSON.stringify({ sessions: { app_test: { id: 'app_test', projectId, messages: [] } } }));
    }
    else fs.writeFileSync(file, { syntax: '{', shape: '{"sessions":[]}', entry: '{"sessions":{"broken":null}}' }[bad]);
    const result = await service.syncManifest(null, new URLSearchParams());
    assert.equal(result.books.length, 0);
    assert.equal(result.skippedBooks[0].bookId, bookId);
    assert.match(result.skippedBooks[0].error, /会话/);
    await assert.rejects(bundle({ bookId }), { status: 502, code: 'SESSION_STORE_UNAVAILABLE' });
  });
}

if (require.main === module) test('session inventory distinguishes a missing store, complete list and truncated desktop source', async t => {
  const { detail, deps, manifest, bundle } = fixture(t);
  assert.equal((await manifest()).sessionsComplete, false);
  deps.upsertAppSession({ id: 'app_test', projectId: 'proj_1', messages: [] });
  assert.equal((await manifest()).sessionsComplete, true);
  const item = { convId: 'desk', turns: 1 };
  detail.sessions = Array.from({ length: 20 }, (_, i) => ({ convId: 'desk' + i }));
  detail.sessionsTruncated = false;
  detail.totalDesktopSessions = 20;
  assert.equal((await manifest()).sessionsComplete, true);
  detail.totalDesktopSessions = 21;
  assert.equal((await manifest()).sessionsComplete, false);
  delete detail.totalDesktopSessions;
  detail.sessionsTruncated = true;
  assert.equal((await manifest()).sessionsComplete, false);
  delete detail.sessionsTruncated;
  detail.sessions = [item];
  detail.sessionsComplete = false;
  assert.equal((await manifest()).sessionsComplete, false);
  delete detail.sessionsComplete;
  assert.equal((await manifest()).sessionsComplete, true);
  const request = deps.sidecarRequest;
  deps.sidecarRequest = async (...args) => args[2] === '/api/theater' ? { status: 502 } : request(...args);
  assert.equal((await bundle({ sessionIds: 'desk' })).sessionsComplete, false);
  for (const sessions of [null, [null], [{}], [item, item]]) {
    detail.sessions = sessions;
    assert.equal((await manifest()).sessionsComplete, false);
  }
});

if (require.main === module) test('shared preferences drive incremental sync even with unchanged session times', async t => {
  const { detail, manifest, bundle } = fixture(t);
  const first = { id: 'first', text: '收藏', savedAt: 100, privateField: 'not public' };
  detail.sharedPrefs = { highlights: [first], favs: ['heroine.png', 'scene:s_1', '../outside'], fontSize: 'md', draft: 'local' };
  detail.sharedPrefsRevision = 7;
  detail.lastUpdatedMs = 1888888888888;
  const before = await manifest();
  const initial = await bundle({});
  assert.deepEqual(initial.novel.highlights, [{ id: 'first', text: '收藏', savedAt: 100 }]);
  assert.deepEqual(initial.novel.prefs.favs, ['heroine.png', 'scene:s_1']);
  assert.notEqual(before.lastUpdatedMs, detail.lastUpdatedMs, 'the first pull must invalidate pre-upgrade mirrors');
  assert.ok(!Object.hasOwn(initial.novel.prefs, 'draft'));
  assert.equal(before.lastUpdatedMs, initial.novel.lastUpdatedMs);
  assert.equal(before.lastUpdatedMs, (await manifest()).lastUpdatedMs);
  detail.highlights = [first];
  detail.sharedPrefs.highlights = [];
  detail.sharedPrefsRevision++;
  const removed = await manifest();
  assert.notEqual(removed.lastUpdatedMs, before.lastUpdatedMs);
  assert.deepEqual((await bundle({})).novel.highlights, []);
  detail.sharedPrefs.fontSize = 'lg';
  detail.sharedPrefsRevision++;
  const after = await manifest();
  assert.notEqual(after.lastUpdatedMs, removed.lastUpdatedMs);
  assert.equal(after.lastUpdatedMs, (await bundle({})).novel.lastUpdatedMs);
  delete detail.sharedPrefs;
  assert.equal((await bundle({})).novel.highlights[0].id, first.id);
});

if (require.main === module) test('desktop errors and short theater reads never authorize pruning', async t => {
  const { detail, deps, manifest, bundle } = fixture(t);
  deps.upsertAppSession({ id: 'app_test', projectId: 'proj_1', messages: [] });
  detail.sessions = [{ convId: 'desk' }];
  const request = deps.sidecarRequest;
  for (const partial of [{ totalMessages: 2 }, { ok: false }]) {
    deps.sidecarRequest = async (...args) => args[2] === '/api/theater'
      ? { status: 200, json: { ...partial, messages: [{ id: 'm', text: '末条' }] } } : request(...args);
    assert.equal((await bundle({ sessionIds: 'desk' })).sessionsComplete, false);
  }
  detail.ok = false;
  assert.equal((await manifest()).sessionsComplete, false);
});

if (require.main === module) test('relay sync three exits preserve user_turn, zero and nullable options without public keys', async t => {
  const { deps, service } = fixture(t);
  const key = crypto.randomBytes(16).toString('hex');
  const options = [
    { systemPromptMode: 'user_turn', temperature: 0, maxTokens: 4096 },
    { systemPromptMode: 'system', temperature: null, maxTokens: null },
  ];
  const profiles = options.map((fields, i) => ({ id: String(i), enabled: true, ...fields, apiKey: key }));
  deps.relayManager.listPublicProfiles = () => profiles;
  deps.relayManager.getProfileById = id => profiles[Number(id)];
  const manifest = await service.syncManifest(null, new URLSearchParams());
  const prepare = service.prepareRelayExport({ confirmExplicitExport: true });
  const claim = service.claimRelayExport(prepare);
  for (const response of [manifest, prepare]) assert.ok(!JSON.stringify(response).includes(key));
  for (const rows of [manifest.relayProfiles, prepare.profiles, claim.credentials]) {
    assert.deepEqual(rows.map(({ systemPromptMode, temperature, maxTokens }) => ({ systemPromptMode, temperature, maxTokens })), options);
    assert.ok(rows.every(row => rows === claim.credentials ? row.apiKey === key : !Object.hasOwn(row, 'apiKey')));
  }
});

if (require.main === module) test('真实盘面哈希、永久绑定、增量、索引元数据和历史白名单', async t => {
  const { dir, stateDir, manifest, bundle, detail, calls } = fixture(t);
  const write = (file, value) => fs.writeFileSync(path.join(dir, file), value);
  write('剧情记录.md', '初见\r\n续\r');
  write('AGENTS.md', '规则\r');
  fs.mkdirSync(path.join(dir, '角色智能体'));
  write('角色智能体/配角记忆.json', '{}');
  const meta = { id: 'one', file: 'cafe.md', patterns: ['咖啡'], regex_patterns: ['雨+'], exclude_regex: ['晴'],
    min_score: 2, keyword_weight: 3, reminder: '下雨了' };
  write('世界书/index.json', JSON.stringify({ entries: [meta] }));
  const book = await manifest();
  assert.equal(book.archetype, 'rich_tri_v2');
  assert.equal(book.archiveFileHashes['record.md'], 'sha256:' + hash('初见\n续\n'));
  assert.equal(book.agentsSha256, 'sha256:' + hash('规则\n'));
  assert.equal(book.geminiSha256, 'sha256:' + hash(fs.readFileSync(path.join(dir, 'GEMINI.md'))));
  assert.equal(calls.filter(c => c.u.pathname === '/api/theater').length, 0);
  const history = path.join(stateDir, 'archive-tx', book.bookId, 'history');
  fs.mkdirSync(history, { recursive: true });
  for (let i = 0; i < 52; i++) {
    const file = path.join(history, i + '.json');
    fs.writeFileSync(file, JSON.stringify({ saveId: 'sv_' + i, createdAtMs: i, beforeFiles: 'private', afterFiles: 'private' }));
    fs.utimesSync(file, 100 - i, 100 - i);
  }
  const full = await bundle({});
  assert.equal(full.archive.rev, canonicalRev(full.archive.files));
  assert.equal(full.archive.rev, book.archiveRev);
  assert.deepEqual(full.archive.history.map(h => h.createdAtMs), Array.from({ length: 50 }, (_, i) => 51 - i));
  assert.deepEqual(Object.keys(full.archive.history[0]).sort(), ['createdAtMs', 'saveId']);
  const lore = full.lore.entries[0];
  assert.deepEqual([lore.keywords, lore.regexPatterns, lore.excludeRegex, lore.minScore, lore.keywordWeight, lore.reminder],
    [['咖啡'], ['雨+'], ['晴'], 2, 3, '下雨了']);
  // Verify v2 object-form regex_patterns ({pattern, weight}) and exclude_patterns fallback sync losslessly
  write('世界书/index.json', JSON.stringify({ entries: [{
    id: 'one', file: 'cafe.md', keywords: [{ text: '咖啡', weight: 3 }],
    regex_patterns: [{ pattern: '雨+', weight: 3 }], exclude_patterns: ['晴'],
    min_score: 3, keyword_weight: 3, reminder: '下雨了'
  }] }));
  const v2Lore = (await bundle({})).lore.entries[0];
  assert.deepEqual([v2Lore.keywords, v2Lore.regexPatterns, v2Lore.excludeRegex], [['咖啡'], ['雨+'], ['晴']]);
  write('世界书/index.json', JSON.stringify({ entries: [meta] }));
  assert.equal(book.loreEntries[0].content, undefined);
  assert.equal(book.loreEntries[0].metaSha256, lore.metaSha256);
  assert.deepEqual(full.sessions.items.map(s => s.sessionId), ['d9','d8','d7','d6','d5','d4','d3','d2']);
  assert.ok(calls.filter(c => c.u.pathname === '/api/theater').every(c => c.body.limit === 500));
  assert.ok(!JSON.stringify(full).includes(dir));
  const delta = await bundle({ sinceArchiveRev: book.archiveRev, sinceGeminiSha256: book.geminiSha256,
    sinceAgentsSha256: book.agentsSha256, sinceLoreManifestHash: book.loreManifestHash, sessionIds: '' });
  assert.deepEqual(delta.archive.files, {});
  assert.ok(delta.archive.unchanged && delta.lore.unchanged && delta.agents.unchanged && delta.gemini.unchanged);
  assert.deepEqual([delta.agents.content, delta.gemini.content, delta.lore.entries, delta.sessions.items], [null, null, [], []]);
  meta.reminder = '雪';
  write('世界书/index.json', JSON.stringify({ entries: [meta] }));
  assert.notEqual((await manifest()).loreManifestHash, book.loreManifestHash);
  assert.deepEqual((await bundle({ loreIds: '', sessionIds: 'd0' })).sessions.items.map(s => s.sessionId), ['d0']);
  assert.deepEqual((await bundle({ loreIds: 'missing', sessionIds: '' })).lore.entries, []);
  fs.unlinkSync(path.join(dir, '关系状态.json'));
  const classic = await manifest();
  assert.equal(classic.bookId, book.bookId);
  assert.equal(classic.archetype, 'classic_dual');
  assert.deepEqual(Object.keys(classic.archiveFileHashes), ['record.md']);
  assert.ok(!fs.existsSync(path.join(dir, 'sync-state')));
  detail.project.id = 'wrong';
  await assert.rejects(bundle({}), { status: 404 });
});

if (require.main === module) test('variant privacy: only public variant fields affect bundle and manifest hash', async t => {
  const { deps, manifest, bundle } = fixture(t);
  const v = { id: 'v_1', text: '正文', userText: '提问', cliConvId: 'conv_1', requestId: 'request1' };
  const id = 'app_private';
  const mountReceipt = {
    version: 1, channel: 'relay', coverage: 'complete',
    lore: [{ id: 'lore_cafe', title: '雨夜书店', delivery: 'added' }],
    episodes: [], core: 'none', directorNotes: null,
    guards: ['assistant_only', 'no_model_use_claim'], unobservedReasons: [],
  };
  const save = extra => deps.upsertAppSession({ id, projectId: 'proj_1', messages: [
    { id: 'm1', role: 'user', text: '提问', ...extra },
    { id: 'm2', role: 'assistant', mountReceipt, variants: [{ ...v, ...extra, mountReceipt }], activeVariantId: v.id },
  ] });
  save({});
  const hash = (await manifest()).sessions[0].contentSha256;
  save({ relayContextSuffix: 'PRIVATE_PROMPT', relayLoreIds: ['PRIVATE_LORE'], relayContextSnapshot: { internal: 'PRIVATE' } });
  const exported = await bundle({ sessionIds: id });
  assert.doesNotMatch(JSON.stringify(exported), /relayContext|relayLoreIds|mountReceipt|PRIVATE/);
  assert.deepEqual(exported.sessions.items[0].messages[1].variants, [v]);
  assert.equal((await manifest()).sessions[0].contentSha256, hash);
});

if (require.main === module) test('资产内容、缓存失效、符号链接隔离和消息父链', async t => {
  const { dir, detail, calls, remote, deps, manifest, bundle } = fixture(t);
  fs.symlinkSync(path.join(dir, 'GEMINI.md'), path.join(dir, '人设图', 'linked.png'));
  detail.gallery.push({ filename: 'linked.png' }, { filename: '../bad' });
  fs.symlinkSync(path.join(dir, '世界书', 'cafe.md'), path.join(dir, '世界书', 'link.md'));
  fs.writeFileSync(path.join(dir, '世界书', 'index.json'), JSON.stringify({ entries: [{ id: 'link', file: 'link.md' }] }));
  const usage = { inputTokens: 12 };
  const variant = { id: 'v1', text: '备选', model: 'x', engine: 'relay', tsMs: 12, usage, userText: '问', cliConvId: 'conv_01' };
  deps.upsertAppSession({ id: 'app_1', projectId: 'proj_1', messages: [
    { id: 'm1', role: 'user' }, { id: 'm2', role: 'assistant', turnId: 'turn1', activeVariantId: 'v1', variants: [variant], usage },
    { id: 'm3', parentId: 'm1', role: 'user' }] });
  const book = await manifest();
  assert.deepEqual(book.loreEntries, []);
  assert.deepEqual(book.assets.map(a => a.sha256), [hash(PNG_1X1), hash(remote), hash(remote)]);
  assert.equal(book.assets[2].downloadPath, '/__app_api/image?project=proj_1&file=scene%3As_1');
  assert.ok(calls.filter(c => c.u.pathname === '/api/image').every(c => ['remote.jpg','scene:s_1'].includes(c.u.searchParams.get('file'))));
  fs.writeFileSync(path.join(dir, '人设图', 'heroine.png'), remote);
  assert.equal((await manifest()).assets[0].sha256, hash(remote));
  const session = (await bundle({ sessionIds: 'app_1' })).sessions.items[0];
  assert.deepEqual(session.messages.map(m => m.parentId), ['', 'm1', 'm1']);
  const m = session.messages[1];
  assert.deepEqual([m.variants, m.activeVariantId, m.turnId, m.usage], [[variant], 'v1', 'turn1', usage]);
  fs.writeFileSync(path.join(dir, 'GEMINI.md'), `# 设定\n@[剧情记录](${path.join(dir, '剧情记录.md')})\n`);
  assert.ok((await bundle({})).gemini.content.includes(dir));
  detail.sharedPrefs = { fontFamily: dir };
  await assert.rejects(bundle({}), { status: 422 });
  delete detail.sharedPrefs;
  detail.moment = { cast: [{ apiKey: 'fixture-only' }] };
  await assert.rejects(bundle({}), { status: 422 });
  delete detail.moment;
  fs.symlinkSync(path.join(dir, 'GEMINI.md'), path.join(dir, 'AGENTS.md'));
  await assert.rejects(bundle({}), { status: 422 });
  fs.unlinkSync(path.join(dir, 'AGENTS.md'));
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), Buffer.alloc(256 * 1024 + 1));
  await assert.rejects(bundle({}), { status: 413 });
  fs.unlinkSync(path.join(dir, 'AGENTS.md'));
  // Scene hash caching + skipAssets=1 avoid re-fetching scene bytes across bundle calls
  const beforeSceneCalls = calls.filter(c => c.u.pathname === '/api/image' && c.u.searchParams.get('file') === 'scene:s_1').length;
  await manifest();
  assert.equal(calls.filter(c => c.u.pathname === '/api/image' && c.u.searchParams.get('file') === 'scene:s_1').length, beforeSceneCalls);
  const skipped = await bundle({ skipAssets: '1' });
  assert.deepEqual(skipped.assets, []);
});

if (require.main === module) test('授权、容量、到期、关机与无效查询', async t => {
  const { deps, service } = fixture(t);
  const secret = crypto.randomBytes(16).toString('hex');
  const raw = id => ({ id, enabled: id !== 'off', apiKey: id === 'empty' ? '' : secret });
  deps.relayManager.listPublicProfiles = () => ['on','off','empty'].map(id => ({ id, enabled: raw(id).enabled, hasApiKey: !!raw(id).apiKey }));
  deps.relayManager.getProfileById = raw;
  const prepare = extra => service.prepareRelayExport({ confirmExplicitExport: true, ...extra });
  const claim = grant => service.claimRelayExport(grant);
  assert.throws(() => prepare({ confirmExplicitExport: 'true' }), { status: 400 });
  assert.throws(() => prepare({ profileIds: 'on' }), { status: 400 });
  assert.throws(() => prepare({ profileIds: ['empty'] }), { status: 404 });
  const grants = Array.from({ length: 5 }, () => prepare());
  assert.deepEqual(grants[0].profiles.map(p => p.id), ['on']);
  assert.ok(!JSON.stringify(grants).includes(secret));
  assert.throws(() => claim(grants[0]), { status: 410 });
  assert.throws(() => claim({ ...grants[1], confirmPhrase: 'wrong' }), { status: 400 });
  assert.throws(() => claim({ ...grants[1], exportToken: '0' }), { status: 400 });
  assert.ok(claim(grants[1]).credentials[0].apiKey === secret);
  assert.throws(() => claim(grants[1]), { status: 410 });
  const now = t.mock.method(Date, 'now', () => grants[2].expiresAtMs);
  assert.throws(() => claim(grants[2]), { status: 410 });
  now.mock.restore();
  const last = prepare();
  service.shutdownSync();
  assert.throws(() => claim(last), { status: 410 });
  for (const query of ['', 'project=', 'bookId=bk_bad', 'project=../bad', 'project=proj_1&loreIds=' + Array(201).fill('a').join(','),
    'project=proj_1&sessionIds=' + Array(101).fill('a').join(',')]) {
    await assert.rejects(service.syncBundle(null, new URLSearchParams(query)), { status: 400 });
  }
  await assert.rejects(service.syncManifest(null, new URLSearchParams('bookId=')), { status: 400 });
  await assert.rejects(service.syncBundle(null, new URLSearchParams('project=unknown')), { status: 404 });
});

if (require.main === module) test('HTTP 同步响应与请求体错误', async t => {
  const { stateDir, projDir, tmpRoot } = makeProject();
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const { sidecar } = await startSidecar(projDir);
  t.after(() => closeServer(sidecar.srv));
  const api = createAppApi({ STATE: stateDir, UPSTREAM: '127.0.0.1', MAX_JSON_BODY: 1000, sendJson, readRawBody,
    rpRequest: httpRequest.bind(null, sidecar.port) });
  t.after(api.shutdown);
  const server = await startServer((req, res) => api.handleAppApi(req, res, new URL(req.url, 'http://localhost'), {},
    { isAuthenticated: req.headers['x-test-auth'] !== '0' }));
  t.after(() => closeServer(server.srv));
  const get = suffix => httpRequest(server.port, 'GET', '/__app_api/sync/' + suffix);
  const book = (await get('manifest')).json.books[0];
  const res = await get('bundle?bookId=' + book.bookId);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.json.agents.content, null);
  assert.ok(!res.text.includes(projDir));
  assert.equal((await get('manifest?project=bad!')).status, 400);
  assert.equal((await get('bundle?bookId=bk_0000000000000000')).status, 404);
  assert.equal((await httpRequest(server.port, 'POST', '/__app_api/sync/relay-export/prepare', '{')).status, 400);
});

if (require.main === module) test('HTTP 分发入口的鉴权、解析上限与一次性领取响应头', async t => {
  const { stateDir, tmpRoot } = makeProject();
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const manager = require('./relay-engine.cjs').createRelayManager(stateDir);
  const apiKey = crypto.randomBytes(20).toString('hex');
  manager.upsertProfile({ name: 'fixture', baseUrl: 'https://example.invalid', apiKey, defaultModel: 'test' });
  const api = createAppApi({ STATE: stateDir, sendJson, MAX_JSON_BODY: 256,
    readRawBody(req, limit) {
      if (Buffer.byteLength(req.raw) > limit) throw new Error('Body too large');
      return Buffer.from(req.raw);
    } });
  t.after(api.shutdown);
  async function dispatch(method, suffix, raw = '', authenticated = true) {
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(data) { this.json = JSON.parse(data); } };
    await api.handleAppApi({ method, raw }, res, new URL('/__app_api/sync/' + suffix, 'http://localhost'), {},
      { isAuthenticated: authenticated });
    return res;
  }
  for (const suffix of ['bundle', 'manifest']) {
    assert.equal((await dispatch('GET', suffix, '', false)).status, 401);
    assert.equal((await dispatch('GET', suffix + '?project=bad!')).status, 400);
  }
  const prepare = 'relay-export/prepare', claim = 'relay-export/claim';
  for (const suffix of [prepare, claim]) {
    assert.equal((await dispatch('POST', suffix, '', false)).status, 401);
    assert.equal((await dispatch('POST', suffix, '{')).status, 400);
    assert.equal((await dispatch('POST', suffix, ' '.repeat(257))).status, 413);
  }
  const prepared = await dispatch('POST', prepare, JSON.stringify({ confirmExplicitExport: true }));
  assert.equal(prepared.status, 200);
  assert.ok(prepared.json.gatewayId);
  assert.ok(!JSON.stringify(prepared.json).includes(apiKey));
  const { exportToken, confirmPhrase } = prepared.json;
  const receive = () => dispatch('POST', claim, JSON.stringify({ exportToken, confirmPhrase }));
  const results = await Promise.all([receive(), receive()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 410]);
  const accepted = results.find(r => r.status === 200);
  assert.equal(accepted.json.gatewayId, prepared.json.gatewayId);
  assert.equal(accepted.headers['Cache-Control'], 'no-store, no-cache, must-revalidate');
  assert.equal(accepted.headers.Pragma, 'no-cache');
  assert.ok(accepted.json.credentials[0].apiKey === apiKey);
});

if (require.main === module) test('Fable52 回归：单书故障隔离、脏世界书类型归一、损坏桌面会话跳过与 bookId 优先定位', async t => {
  const { deps, dir, detail, service } = fixture(t);
  const brokenDir = fs.mkdtempSync(path.join(path.dirname(dir), 'broken-'));
  t.after(() => fs.rmSync(brokenDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(brokenDir, 'GEMINI.md'), '# bad');
  fs.symlinkSync(path.join(dir, '剧情记录.md'), path.join(brokenDir, '剧情记录.md'));
  const origSidecar = deps.sidecarRequest;
  const detailFetches = [];
  deps.sidecarRequest = async (entry, method, reqPath, body) => {
    const u = new URL(reqPath, 'http://localhost');
    if (u.pathname === '/api/rp' && !u.searchParams.has('project')) {
      return { status: 200, json: { projects: [{ id: 'proj_broken', name: '坏书' }, { id: 'proj_1', name: '雨夜书店' }] } };
    }
    if (u.pathname === '/api/rp' && u.searchParams.get('project') === 'proj_broken') {
      detailFetches.push('proj_broken');
      return { status: 200, json: { found: true, project: { id: 'proj_broken', name: '坏书', path: brokenDir } } };
    }
    if (u.pathname === '/api/rp' && u.searchParams.get('project') === 'proj_1') {
      detailFetches.push('proj_1');
    }
    if (method === 'POST' && u.pathname === '/api/theater' && body?.sessionId === 'desk_bad') {
      return { status: 500, json: { ok: false } };
    }
    return origSidecar(entry, method, reqPath, body);
  };
  fs.mkdirSync(path.join(dir, '世界书'), { recursive: true });
  fs.writeFileSync(path.join(dir, '世界书', 'a.md'), '正文A');
  fs.writeFileSync(path.join(dir, '世界书', 'b.md'), '正文B');
  fs.writeFileSync(path.join(dir, '世界书', 'index.json'), JSON.stringify({ entries: [
    { id: 101, file: 'a.md', title: 202, priority: 3.7, min_stage: '1', max_stage: null, min_score: null },
    { id: 'bad,comma', file: 'b.md', title: 'skip' },
    { id: 101, file: 'b.md', title: 'dup' },
  ] }));
  detail.sessions = [
    { convId: 'desk_ok', title: '好会话', turns: 1, lastModifiedMs: 20 },
    { convId: 'desk_bad', title: '坏会话', turns: 1, lastModifiedMs: 10 },
  ];
  const m = await service.syncManifest(null, new URLSearchParams());
  assert.equal(m.books.length, 1);
  assert.equal(m.skippedBooks.length, 1);
  assert.equal(m.skippedBooks[0].legacyProjectId, 'proj_broken');
  assert.equal(m.books[0].loreEntries.length, 1);
  assert.equal(m.books[0].loreEntries[0].entryId, '101');
  assert.equal(m.books[0].loreEntries[0].priority, 4);
  assert.equal(m.books[0].loreEntries[0].maxStage, 7);
  detailFetches.length = 0;
  const b = await service.syncBundle(null, new URLSearchParams({ bookId: m.books[0].bookId, skipAssets: '1' }));
  assert.deepEqual(detailFetches, ['proj_1']);
  assert.deepEqual(b.sessions.items.map(s => s.sessionId), ['desk_ok']);
});
