'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createAppApi } = require('./app-api.cjs');
const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');

function makeFixture(t, extra = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'novel-del-')));
  const STATE = path.join(root, 'state');
  const scratch = path.join(root, 'scratch');
  const trash = path.join(root, 'trash');
  const external = path.join(root, 'external');
  fs.mkdirSync(STATE);
  fs.mkdirSync(scratch);
  fs.mkdirSync(trash);
  fs.mkdirSync(external);

  const books = new Map();
  function addBook(id, name, dir = path.join(scratch, name), withMarker = true) {
    fs.mkdirSync(dir, { recursive: true });
    if (withMarker) fs.writeFileSync(path.join(dir, 'GEMINI.md'), '# test\n');
    books.set(id, { id, name, path: dir, title: name });
    return dir;
  }

  t.mock.method(require('./local-rp-adapter.cjs'), 'handleLocalRpRequest', async (_method, reqPath) => {
    const u = new URL(reqPath, 'http://127.0.0.1');
    const reqProj = u.searchParams.get('project') || '';
    const list = Array.from(books.values()).filter((b) => fs.existsSync(b.path));
    if (!list.length) return { status: 200, json: { found: false, projects: [] } };
    // Intentionally mirror real local-rp-adapter fallback to projects[0] when unknown ID requested!
    const picked = list.find((b) => b.id === reqProj) || list[0];
    return { status: 200, json: { found: true, project: picked, projects: list } };
  });

  const api = createAppApi({
    STATE,
    allowedNovelRoots: [scratch],
    trashDir: trash,
    readRawBody: async (req) => Buffer.from(req.raw),
    sendJson(res, status, json) {
      Object.assign(res, { status, json });
    },
    ...extra,
  });
  t.after(() => {
    api.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const store = createAppSessionsStore({ STATE, MAX_MSGS_PER_SESSION: 400 });

  async function call(method, suffix, body, { remoteAddress = '127.0.0.1', authenticated = true } = {}) {
    const u = new URL('/__app_api/' + suffix, 'http://localhost');
    const req = new EventEmitter();
    const res = new EventEmitter();
    Object.assign(req, { method, raw: JSON.stringify(body ?? {}), socket: { remoteAddress } });
    res.frames = [];
    res.writeHead = (status) => { res.status = status; };
    res.write = (frame) => { res.frames.push(frame); return true; };
    res.end = () => {};
    await api.handleAppApi(req, res, u, null, { isAuthenticated: authenticated });
    return res;
  }

  return { root, STATE, scratch, trash, external, books, addBook, store, call };
}

test('移至废纸篓：成功移动受管小说目录、清理关联会话并广播 novels_updated（废纸篓重名防覆盖）', async (t) => {
  const f = makeFixture(t);
  const dirA = f.addBook('book_aaaa', '秋窗-苏明玥');
  const dirB = f.addBook('book_bbbb', '静海-林雾');
  // Pre-seed a colliding directory inside Trash to test collision-safe naming
  fs.mkdirSync(path.join(f.trash, '秋窗-苏明玥'), { recursive: true });
  fs.writeFileSync(path.join(f.trash, '秋窗-苏明玥', 'older.txt'), 'keep');

  f.store.upsertAppSession({ id: 'app_111111', projectId: 'book_aaaa', title: '第一章', messages: [] });
  f.store.upsertAppSession({ id: 'app_222222', projectId: 'book_bbbb', title: '第一章', messages: [] });

  const sse = await f.call('GET', 'events');
  const res = await f.call('POST', 'desktop/novels/delete', {
    project: 'book_aaaa',
    expectedName: '秋窗-苏明玥',
  });

  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, true);
  assert.equal(res.json.projectId, 'book_aaaa');
  assert.equal(res.json.name, '秋窗-苏明玥');
  assert.equal(res.json.removedSessions, 1);
  assert.ok(res.json.trashedName.startsWith('秋窗-苏明玥-'));
  assert.equal(fs.existsSync(dirA), false);
  assert.equal(fs.existsSync(path.join(f.trash, res.json.trashedName, 'GEMINI.md')), true);
  // Pre-existing Trash item untouched
  assert.equal(fs.readFileSync(path.join(f.trash, '秋窗-苏明玥', 'older.txt'), 'utf8'), 'keep');
  // Unrelated book & its session untouched
  assert.equal(fs.existsSync(dirB), true);
  assert.equal(f.store.listAppSessionsForProject('book_aaaa').length, 0);
  assert.equal(f.store.listAppSessionsForProject('book_bbbb').length, 1);
  assert.ok(sse.frames.some((frame) => frame.includes('event: novels_updated') && frame.includes('book_aaaa')));
});

test('安全防线：拒接非回环 IP、未认证请求、未知 ID 回落错删、书名不匹配、越界目录与符号链接', async (t) => {
  const f = makeFixture(t);
  const keepDir = f.addBook('book_keep', '保留小说');
  const extDir = f.addBook('book_ext1', '外部目录', path.join(f.external, '外部目录'));
  const realInside = path.join(f.external, 'symlink_target');
  fs.mkdirSync(realInside, { recursive: true });
  fs.writeFileSync(path.join(realInside, 'GEMINI.md'), '# target\n');
  const linkDir = path.join(f.scratch, '符号链接书');
  fs.symlinkSync(realInside, linkDir);
  f.books.set('book_link', { id: 'book_link', name: '符号链接书', path: linkDir, title: '符号链接书' });

  // 1. Unauthenticated -> 401
  const unauth = await f.call('POST', 'desktop/novels/delete', { project: 'book_keep' }, { authenticated: false });
  assert.equal(unauth.status, 401);

  // 2. Non-loopback LAN peer -> 403 LOOPBACK_ONLY
  const lan = await f.call('POST', 'desktop/novels/delete', { project: 'book_keep' }, { remoteAddress: '192.168.1.50' });
  assert.equal(lan.status, 403);
  assert.equal(lan.json.errorCode, 'LOOPBACK_ONLY');

  // 3. Unknown project ID must NOT fall back to projects[0] and delete book_keep!
  const missing = await f.call('POST', 'desktop/novels/delete', { project: 'book_does_not_exist' });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.errorCode, 'PROJECT_NOT_FOUND');
  assert.equal(fs.existsSync(keepDir), true);

  // 4. expectedName mismatch -> 409 PROJECT_MISMATCH
  const mismatch = await f.call('POST', 'desktop/novels/delete', { project: 'book_keep', expectedName: '另一本书' });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.errorCode, 'PROJECT_MISMATCH');
  assert.equal(fs.existsSync(keepDir), true);

  // 5. External directory outside scratch -> 403 PROJECT_OUTSIDE_MANAGED_ROOT
  const extRes = await f.call('POST', 'desktop/novels/delete', { project: 'book_ext1' });
  assert.equal(extRes.status, 403);
  assert.equal(extRes.json.errorCode, 'PROJECT_OUTSIDE_MANAGED_ROOT');
  assert.equal(fs.existsSync(extDir), true);

  // 6. Symlink inside scratch -> 403 PROJECT_OUTSIDE_MANAGED_ROOT
  const linkRes = await f.call('POST', 'desktop/novels/delete', { project: 'book_link' });
  assert.equal(linkRes.status, 403);
  assert.equal(linkRes.json.errorCode, 'PROJECT_OUTSIDE_MANAGED_ROOT');
  assert.equal(fs.existsSync(realInside), true);
});

test('并发防线：当目标小说正在生成时拒绝删除并返回 409 PROJECT_BUSY', async (t) => {
  const { createDesktopNovelService } = require('./services/desktop-novel-service.cjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'novel-busy-')));
  const scratch = path.join(root, 'scratch');
  const trash = path.join(root, 'trash');
  const bookDir = path.join(scratch, '生成中小说');
  fs.mkdirSync(bookDir, { recursive: true });
  fs.writeFileSync(path.join(bookDir, 'GEMINI.md'), '# busy\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const activeStreams = new Map([['app_live1', { running: true }]]);
  const svc = createDesktopNovelService({
    ctx: { allowedNovelRoots: [scratch], trashDir: trash },
    findRpSidecar: async () => ({ local: true }),
    resolveProjectInfo: async () => ({ found: true, project: { id: 'book_busy', name: '生成中小说', path: bookDir } }),
    acquireProjectArchiveLock: async () => () => {},
    listAppSessionsForProject: () => [{ id: 'app_live1', projectId: 'book_busy' }],
    loadAppSessionsStore: () => ({ version: 1, sessions: {} }),
    saveAppSessionsStore: () => {},
    activeStreams,
    broadcastAppEvent: () => {},
    lifecycle: { shuttingDown: false },
  });

  await assert.rejects(
    () => svc.deleteDesktopNovel({ req: { socket: { remoteAddress: '127.0.0.1' } }, current: null, body: { project: 'book_busy' } }),
    (err) => err.status === 409 && err.code === 'PROJECT_BUSY',
  );
  assert.equal(fs.existsSync(bookDir), true);
});
