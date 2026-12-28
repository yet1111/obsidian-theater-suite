'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { ensureBookBinding, readJson } = require('../storage/book-registry.cjs');
const { SAFE_ID_RE, extractFilename } = require('../storage/safe-fs.cjs');
const { SyncError, stat, pick, safeName, projectDirectory, jsonHash, archiveSnapshot,
  documentSnapshot, loreSnapshot, archiveHistory, imageManifest } = require('./sync-files.cjs');

const bookPattern = /^bk_[0-9a-f]{16}$/;
const { createSyncPush } = require('./sync-push.cjs');
const phrase = 'EXPORT_RELAY_KEYS_ONCE';
const profileFields = ['id', 'name', 'protocol', 'baseUrl', 'defaultModel', 'models', 'reasoningEffort', 'enabled',
  'systemPromptMode', 'temperature', 'maxTokens'];
const tokenHash = token => crypto.createHash('sha256').update(Buffer.from(token, 'hex')).digest();
const badRequest = () => new SyncError(400, '同步请求参数无效');
const gone = () => new SyncError(410, '导出授权已失效');

function parseQuery(params, bundle) {
  const project = params.get('project'), bookId = params.get('bookId');
  if ((project !== null && !SAFE_ID_RE.test(project)) || (bookId !== null && !bookPattern.test(bookId)) ||
      (bundle && !project && !bookId)) throw badRequest();
  function selection(name, max) {
    if (!bundle || !params.has(name)) return null;
    const raw = params.get(name);
    const ids = raw === '' ? [] : raw.split(',');
    if (ids.length > max || ids.some(id => !id.trim())) throw badRequest();
    return new Set(ids.map(id => id.trim()));
  }
  return { project, bookId, loreIds: selection('loreIds', 200), sessionIds: selection('sessionIds', 100),
    archiveRev: params.get('sinceArchiveRev'), gemini: params.get('sinceGeminiSha256'),
    agents: params.get('sinceAgentsSha256'), lore: params.get('sinceLoreManifestHash'),
    skipAssets: bundle && params.get('skipAssets') === '1' };
}

function syncProfile(p) {
  return { ...pick(p, profileFields), systemPromptMode: p.systemPromptMode === 'user_turn' ? 'user_turn' : 'system',
    temperature: p.temperature ?? null, maxTokens: p.maxTokens ?? null };
}

function publicProfiles(manager) {
  return manager.listPublicProfiles().map(p => ({ ...syncProfile(p), ...pick(p, ['apiKeyMasked', 'hasApiKey']) }));
}

function validKey(profile) {
  const key = profile?.apiKey;
  return typeof key === 'string' && !!key.trim() && key.length <= 512 && !/[\r\n\0]/.test(key);
}

function createRelayExport(manager, gatewayId) {
  const pending = new Map();
  function discard(hash) {
    clearTimeout(pending.get(hash)?.timer);
    pending.delete(hash);
  }
  function prepare(body) {
    if (body?.confirmExplicitExport !== true) throw badRequest();
    const ids = body.profileIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))) throw badRequest();
    const profiles = publicProfiles(manager).filter(p => (ids ? ids.includes(p.id) : p.enabled) && validKey(manager.getProfileById(p.id)));
    if (!profiles.length) throw new SyncError(404, '没有可导出的配置');
    const exportToken = crypto.randomBytes(24).toString('hex');
    const hash = tokenHash(exportToken), now = Date.now(), expiresAtMs = now + 60000;
    for (const [key, grant] of pending) if (grant.expiresAtMs <= now) discard(key);
    if (pending.size >= 4) discard(pending.keys().next().value);
    pending.set(hash, { ids: profiles.map(p => p.id), expiresAtMs,
      timer: setTimeout(() => discard(hash), 60000).unref() });
    return { ok: true, gatewayId, exportToken, expiresAtMs, ttlSec: 60, confirmPhrase: phrase, profiles };
  }
  function claim(body) {
    if (body?.confirmPhrase !== phrase || typeof body.exportToken !== 'string' || !/^[a-f0-9]{48}$/i.test(body.exportToken)) throw badRequest();
    const needle = tokenHash(body.exportToken), exportedAtMs = Date.now();
    for (const [hash, grant] of pending) {
      if (!crypto.timingSafeEqual(hash, needle)) continue;
      discard(hash);
      if (exportedAtMs >= grant.expiresAtMs) throw gone();
      const profiles = grant.ids.map(id => manager.getProfileById(id));
      if (!profiles.every(validKey)) throw gone();
      const credentials = profiles.map(p => ({ ...syncProfile(p), apiKey: p.apiKey }));
      return { ok: true, gatewayId, oneTime: true, exportedAtMs, credentials };
    }
    throw gone();
  }
  return { prepare, claim, clear: () => { for (const hash of pending.keys()) discard(hash); } };
}

function syncVariants(variants) {
  if (!Array.isArray(variants)) return [];
  return variants.filter(v => v && typeof v.id === 'string' && typeof v.text === 'string')
    .map(v => pick(v, ['id', 'text', 'model', 'engine', 'tsMs', 'usage', 'userText', 'cliConvId', 'requestId']));
}

function messagesFor(deps, messages) {
  return messages.map((m, i) => ({
    id: m.id, parentId: m.parentId ?? messages[i - 1]?.id ?? '', role: m.role, text: m.text || '',
    time: m.time || (m.tsMs ? deps.formatTimeHHMM(m.tsMs) : ''), tsMs: m.tsMs || 0,
    sourceDevice: m.sourceDevice || 'mac', isOoc: !!m.isOoc, kind: m.kind || '', tombstone: !!m.tombstone,
    model: m.model || '', requestId: m.requestId || '', turnId: m.turnId || m.id,
    activeVariantId: m.activeVariantId || '', variants: syncVariants(m.variants), usage: m.usage || null,
    saveSummary: m.saveSummary || '',
  }));
}

function readAppInventory(deps) {
  try {
    const store = deps.loadAppSessionsStore({ requireFile: true });
    const rows = Object.entries(store.sessions);
    if (rows.some(([id, s]) => !id.trim() || s?.id !== id || typeof s.projectId !== 'string' ||
        !SAFE_ID_RE.test(s.projectId) || !Array.isArray(s.messages))) {
      throw new Error('invalid session');
    }
    return { complete: true, rows: rows.map(([, s]) => s).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)) };
  } catch (err) {
    // First use and a missing former store are indistinguishable. Never authorize pruning in either case.
    if (err.code === 'SESSION_STORE_MISSING') return { complete: false, rows: [] };
    throw new SyncError(502, '会话库读取失败，已跳过同步', 'SESSION_STORE_UNAVAILABLE');
  }
}

async function sessionsFor(deps, entry, pid, det, bundle, ids, inventory) {
  const summaries = [], items = [];
  const wanted = id => bundle && (!ids || ids.has(id));
  for (const s of inventory.rows) {
    if (s.projectId !== pid) continue;
    const messages = messagesFor(deps, s.messages || []);
    const header = { sessionId: s.id, source: 'app', title: s.title || '', model: s.model || '',
      archived: !!s.archived, turns: Math.floor(messages.length / 2), updatedAtMs: s.updatedAt || s.createdAt || 0 };
    const recap = { createdAtMs: s.createdAt || 0, recapSnapshot: s.recapSnapshot || '',
      recapVersion: s.recapVersion ?? null, recapStoryDate: s.recapStoryDate || '' };
    const headMsgId = messages.at(-1)?.id || s.headMsgId || '';
    const contentSha256 = jsonHash({ ...header, ...recap, headMsgId, messages });
    summaries.push({ ...header, contentSha256, messageCount: messages.length, headMsgId });
    if (wanted(s.id)) items.push({ ...header, ...recap, headMsgId, contentSha256, messages });
  }
  const listed = Array.isArray(det.sessions) ? det.sessions : [];
  let complete = inventory.complete && det.ok !== false && Array.isArray(det.sessions) &&
    det.sessionsComplete !== false && !det.sessionsTruncated && !det.hasMoreSessions && !(det.totalSessions > listed.length);
  const seen = new Set(summaries.map(s => s.sessionId));
  const desktops = listed.filter(s => {
    if (s?.isMobileApp || s?.source === 'mobile_app') return false;
    const id = s?.convId || s?.id;
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) {
      complete = false;
      return false;
    }
    seen.add(id);
    return true;
  })
    .sort((a, b) => (b.lastModifiedMs || b.mtimeMs || 0) - (a.lastModifiedMs || a.mtimeMs || 0));
  let fetched = 0;
  if (det.totalDesktopSessions > desktops.length) complete = false;
  for (const s of desktops) {
    const sessionId = s.convId || s.id;
    const header = { sessionId, source: 'desktop', title: s.title || s.summary || '', model: s.model || '',
      archived: !!s.archived, turns: s.turns || 0, updatedAtMs: s.lastModifiedMs || s.mtimeMs || 0 };
    const summary = { ...header, messageCount: s.messageCount ?? header.turns * 2, headMsgId: s.headMsgId || '' };
    const contentSha256 = s.contentSha256 || jsonHash(summary);
    summaries.push({ ...summary, contentSha256 });
    if (!wanted(sessionId)) continue;
    if (fetched >= 8) { complete = false; continue; }
    fetched++;
    try {
      const response = await deps.sidecarRequest(entry, 'POST', '/api/theater', { project: pid, sessionId, limit: 500 });
      const th = response.json;
      if (response.status !== 200 || !Array.isArray(th?.messages) || th.ok === false || th.found === false ||
          (th.project?.id && th.project.id !== pid) || (th.activeSessionId && th.activeSessionId !== sessionId)) {
        complete = false;
        continue;
      }
      if (th.hasMore || th.messages.length > 500 || th.totalMessages > th.messages.length) complete = false;
      items.push({ ...header, contentSha256, createdAtMs: s.createdAtMs || 0,
        recapSnapshot: th.recap?.text || '', recapVersion: th.recap?.version ?? null,
        recapStoryDate: th.recap?.storyDate || '', messages: messagesFor(deps, th.messages.slice(-500)) });
    } catch {
      complete = false;
      continue;
    }
  }
  if (ids && [...ids].some(id => !seen.has(id))) complete = false;
  return { summaries, items, complete };
}

function galleryKey(value) {
  const name = extractFilename(value);
  return safeName(name) ? 'gallery:' + name : '';
}

function novelMetadata(det, p, sessions) {
  const pref = det.sharedPrefs || {}, project = det.project;
  return { name: project.name || p.name || '', title: project.title || project.name || p.name || '',
    heroineName: det.heroineName || p.name || '', playerName: det.playerName || '我', stage: det.stage ?? project.stage ?? p.stage ?? null,
    stageLabel: det.stageLabel || project.stageLabel || '', storyDate: det.storyDate || project.storyDate || p.storyDate || '',
    version: det.version ?? project.version ?? p.version ?? null, stopPoint: det.stopPoint || det.moment?.stopPoint || '',
    suggestedChapterTitle: project.suggestedChapterTitle || p.name || '',
    heroineAvatarAssetKey: galleryKey(det.heroineAvatar || det.defaultHeroineAvatar || det.avatar),
    playerAvatarAssetKey: galleryKey(det.playerAvatar || det.defaultPlayerAvatar),
    coverBgAssetKey: galleryKey(pref.mobileBgImage || det.mobileBgImage || pref.bgImage || det.bgImage || det.gallery?.[0]),
    bgEnabled: !!(pref.bgEnabled ?? det.bgEnabled),
    lastUpdatedMs: Math.trunc(sessions.reduce((ms, s) => Math.max(ms, s.updatedAtMs), det.lastUpdatedMs || project.lastUpdatedMs || 0)) };
}

// The prefs file revision covers every book, drafts and reading positions. Only changes to this
// book's exported preferences should invalidate the lastUpdatedMs compared by existing clients.
function syncPreferenceTime(cache, bookId, det, novel, { prefs, highlights }) {
  const key = 'prefs:' + bookId;
  const digest = jsonHash({ prefs, highlights });
  const previous = cache.get(key);
  if (previous?.digest === digest) return Math.max(novel.lastUpdatedMs, previous.time);
  // Existing clients may already hold the latest chat timestamp without the previously omitted highlights.
  const needsRefresh = previous || highlights.length || prefs.favs?.length;
  const floor = needsRefresh ? Math.max(previous?.time || 0, novel.lastUpdatedMs) + 1 : 0;
  const time = Math.max(Math.trunc(det.sharedPrefsMtimeMs || 0), floor);
  cache.set(key, { digest, time });
  if (cache.size > 4096) cache.delete(cache.keys().next().value);
  return Math.max(novel.lastUpdatedMs, time);
}

function novelExtras(det) {
  const prefs = pick(det.sharedPrefs || {}, ['bgEnabled', 'bgOpacity', 'bgFit', 'bgFocusX', 'fontSize', 'fontFamily',
    'dialogueAccent', 'nightDim', 'layoutMode', 'bubbleStyle', 'showOoc', 'suggestFormat', 'suggestModel',
    'sceneStyle', 'sceneFraming', 'sceneAspect']);
  if (Array.isArray(det.sharedPrefs?.favs)) {
    const scenes = new Set((det.scenes || []).filter(s => safeName(s?.id)).map(s => 'scene:' + s.id));
    prefs.favs = det.sharedPrefs.favs.filter(name => safeName(name) || scenes.has(name));
  }
  for (const field of ['bgImage', 'mobileBgImage']) {
    const name = extractFilename(det.sharedPrefs?.[field]);
    if (safeName(name)) prefs[field] = name;
  }
  const moment = det.moment ? pick(det.moment, ['storyDate', 'stage', 'stageShort', 'stageLabel', 'stopPoint',
    'relationSummary', 'lastTurnRaw', 'arrangements', 'pending', 'cast', 'echoes', 'knowledge']) : null;
  const saved = Array.isArray(det.sharedPrefs?.highlights) ? det.sharedPrefs.highlights : det.highlights;
  const highlights = (Array.isArray(saved) ? saved : []).map(h => pick(h, ['id', 'sessionId', 'msgId', 'role', 'speaker', 'text',
    'time', 'savedAt', 'tsMs']));
  return { prefs, moment, highlights };
}

async function bookSnapshot(deps, cache, entry, p, det, identity, dir, query, bundle, inventory) {
  const archive = archiveSnapshot(dir, identity.archetype);
  const history = bundle ? archiveHistory(deps.STATE, dir, identity.bookId, 50, archive) : undefined;
  identity = { ...identity, archiveLayout: archive.archiveLayout };
  const gemini = documentSnapshot(dir, 'GEMINI.md', 512 * 1024, false, query.gemini);
  const agents = documentSnapshot(dir, 'AGENTS.md', 256 * 1024, true, query.agents);
  const lore = loreSnapshot(dir, bundle ? query.loreIds : new Set());
  const sessions = await sessionsFor(deps, entry, p.id, det, bundle, query.sessionIds, inventory);
  const novel = novelMetadata(det, p, sessions.summaries);
  const extras = novelExtras(det);
  novel.lastUpdatedMs = syncPreferenceTime(cache, identity.bookId, det, novel, extras);
  const assets = bundle && query.skipAssets ? [] : await imageManifest(deps, cache, entry, p.id, dir, det);
  if (!bundle) return { ...identity, ...novel, sessionsComplete: sessions.complete, archiveRev: archive.rev, archiveFileHashes: archive.hashes,
    geminiSha256: gemini.document.sha256, geminiBytes: gemini.bytes, agentsSha256: agents.document.sha256,
    loreManifestHash: lore.manifestHash, loreEntries: lore.summaries, sessions: sessions.summaries, assets };
  const unchanged = archive.rev === query.archiveRev, loreUnchanged = lore.manifestHash === query.lore;
  return { ...identity, sessionsComplete: sessions.complete, novel: { ...novel, ...extras },
    gemini: gemini.document, agents: agents.document,
    archive: { rev: archive.rev, unchanged, files: unchanged ? {} : archive.files, version: novel.version,
      history },
    lore: { manifestHash: lore.manifestHash, unchanged: loreUnchanged, incremental: query.loreIds !== null,
      entries: loreUnchanged ? [] : lore.entries },
    sessions: { incremental: query.sessionIds !== null, items: sessions.items }, assets };
}

const PROSE_TEXT_KEYS = new Set(['content', 'files', 'macFiles', 'forkFiles', 'tipFiles', 'text', 'userText', 'recapSnapshot', 'saveSummary']);

function checkPublicContent(value, privatePaths, allowUserProse = false) {
  if (typeof value === 'string') {
    if (!allowUserProse && privatePaths.some(dir => dir && value.includes(dir))) {
      throw new SyncError(422, '同步内容包含本机目录');
    }
  } else if (Array.isArray(value)) {
    for (const child of value) checkPublicContent(child, privatePaths, allowUserProse);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (/^(apiKey|access[-_]?key|exportToken|canonicalDir|projectPath)$/i.test(key)) {
        throw new SyncError(422, '同步内容包含私有字段');
      }
      checkPublicContent(child, privatePaths, allowUserProse || PROSE_TEXT_KEYS.has(key));
    }
  }
}

function prioritizeProjectForBookId(stateDir, projects, bookId) {
  if (!bookId) return projects;
  try {
    const books = readJson(path.join(stateDir, 'sync-state', 'books.json'));
    const legacyId = books?.[bookId]?.legacyProjectId;
    if (!legacyId) return projects;
    const hit = projects.find(p => p?.id === legacyId);
    return hit ? [hit, ...projects.filter(p => p !== hit)] : projects;
  } catch {
    return projects;
  }
}

async function listProjects(deps, current) {
  const entry = await deps.findRpSidecar(current);
  const list = await deps.sidecarRequest(entry, 'GET', '/api/rp');
  if (list.status !== 200 || !Array.isArray(list.json?.projects)) throw new SyncError(502, '书目服务异常');
  return { entry, projects: list.json.projects };
}

async function resolveProject(deps, entry, p) {
  const detail = await deps.sidecarRequest(entry, 'GET', '/api/rp?project=' + encodeURIComponent(p.id));
  if (detail.status === 404 || detail.json?.found === false) return null;
  if (detail.status !== 200 || !detail.json?.project) throw new SyncError(502, '书目详情读取失败');
  const det = detail.json;
  if (det.project.id !== p.id) return null;
  const dir = projectDirectory(det.project.path);
  if (!dir) return null;
  const archetype = stat(path.join(dir, '关系状态.json'))?.isFile() ? 'rich_tri_v2' : 'classic_dual';
  const { bookId } = ensureBookBinding({ stateDir: deps.STATE, projectDir: dir, legacyProjectId: p.id, archetype });
  return { dir, det, archetype, bookId, legacyProjectId: p.id, project: p };
}

async function findPushBook(deps, current, bookId) {
  const { entry, projects } = await listProjects(deps, current);
  for (const project of prioritizeProjectForBookId(deps.STATE, projects, bookId)) {
    if (!SAFE_ID_RE.test(project?.id)) continue;
    const book = await resolveProject(deps, entry, project);
    if (book?.bookId === bookId) return book;
  }
  throw new SyncError(404, 'BOOK_NOT_FOUND', 'BOOK_NOT_FOUND');
}

function createSyncService(deps) {
  const push = createSyncPush(deps, findPushBook, checkPublicContent);
  const cache = new Map(), grants = createRelayExport(deps.relayManager, deps.gatewayId);
  async function discover(current, params, bundle) {
    const query = parseQuery(params, bundle);
    const { entry, projects } = await listProjects(deps, current);
    const books = [], skippedBooks = [];
    let inventory;
    const header = { ok: true, schemaVersion: 1, gatewayId: deps.gatewayId, generatedAtMs: Date.now() };
    const candidates = bundle ? prioritizeProjectForBookId(deps.STATE, projects, query.bookId) : projects;
    for (const p of candidates) {
      if (!SAFE_ID_RE.test(p?.id) || (query.project && query.project !== p.id)) continue;
      let resolvedBookId = '';
      try {
        const resolved = await resolveProject(deps, entry, p);
        if (!resolved) continue;
        const { dir, det, archetype, bookId } = resolved;
        resolvedBookId = bookId;
        if (query.bookId && bookId !== query.bookId) continue;
        inventory ??= readAppInventory(deps);
        const book = await bookSnapshot(deps, cache, entry, p, det, { bookId, legacyProjectId: p.id, archetype },
          dir, query, bundle, inventory);
        // Fail closed if structural metadata embeds private paths or secret keys (user prose fields stay verbatim).
        checkPublicContent(book, [dir, det.project.path]);
        if (bundle) return { ...header, ...book };
        books.push(book);
      } catch (err) {
        if (bundle || (err.code === 'UNSUPPORTED_ARCHIVE_LAYOUT' && (query.bookId || query.project || candidates.length === 1))) throw err;
        skippedBooks.push({ legacyProjectId: p.id, bookId: resolvedBookId,
          ...(err instanceof SyncError && err.code ? { errorCode: err.code } : {}),
          error: err instanceof SyncError ? err.message : '书目读取异常' });
      }
    }
    if (bundle) throw new SyncError(404, '未找到书目');
    return { ...header, books, skippedBooks, relayProfiles: publicProfiles(deps.relayManager) };
  }
  return { syncPush: push.handle, syncManifest: (current, params) => discover(current, params, false),
    syncBundle: (current, params) => discover(current, params, true),
    prepareRelayExport: grants.prepare, claimRelayExport: grants.claim,
    shutdownSync() { push.shutdown(); grants.clear(); cache.clear(); } };
}

module.exports = { createSyncService };
