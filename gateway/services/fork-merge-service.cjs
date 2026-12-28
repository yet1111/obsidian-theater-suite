'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensureBookBinding, readJson, stateDirectory, writeAtomicJson } = require('../storage/book-registry.cjs');
const { commitDirectArchiveFiles, recoverPendingTransactions, readRecoveredArchive } = require('../storage/archive-tx-store.cjs');
const { canonicalRev, classicVersion } = require('./save-core.cjs');
const { projectDirectory, archiveSnapshot, SyncError, pick } = require('./sync-files.cjs');
const { SAFE_ID_RE } = require('../storage/safe-fs.cjs');

const bookIdPattern = /^bk_[0-9a-f]{16}$/;
const forkIdPattern = /^fk_[0-9a-f]{16}$/;
const commitFields = ['opId', 'saveId', 'baseRev', 'expectedNewRev', 'coversUpToMsgId'];
const forkFields = ['forkId', 'bookId', 'legacyProjectId', 'archetype', 'baseRev', 'phoneHeadRev', 'macHeadRevAtPush', 'createdAtMs'];

function badRequest() { throw new SyncError(400, '请求参数无效'); }
function validateIds(bookId, forkId) {
  if (typeof bookId !== 'string' || !bookIdPattern.test(bookId) ||
      typeof forkId !== 'string' || !forkIdPattern.test(forkId)) badRequest();
}

async function desktopBooks(deps, current, { bookId, project }) {
  if (bookId != null && !bookIdPattern.test(bookId) || project != null && !SAFE_ID_RE.test(project)) badRequest();
  const entry = await deps.findRpSidecar(current);
  const list = await deps.sidecarRequest(entry, 'GET', '/api/rp');
  if (list.status !== 200 || !Array.isArray(list.json?.projects)) throw new SyncError(502, '书目读取失败');
  const books = [];
  for (const item of list.json.projects) {
    if (!SAFE_ID_RE.test(item?.id) || project && project !== item.id) continue;
    const detail = await deps.sidecarRequest(entry, 'GET', '/api/rp?project=' + encodeURIComponent(item.id));
    if (detail.status === 404 || detail.json?.found === false) continue;
    if (detail.status !== 200 || !detail.json?.project) throw new SyncError(502, '书目详情读取失败');
    const { project: p, heroineName, playerName } = detail.json;
    const dir = projectDirectory(p.path);
    if (!dir || p.id !== item.id) continue;
    const archetype = fs.lstatSync(path.join(dir, '关系状态.json'), { throwIfNoEntry: false })?.isFile() ? 'rich_tri_v2' : 'classic_dual';
    const binding = ensureBookBinding({ stateDir: deps.STATE, projectDir: dir, legacyProjectId: p.id, archetype });
    if (bookId && bookId !== binding.bookId) continue;
    books.push({ bookId: binding.bookId, legacyProjectId: p.id, dir, archetype, bookTitle: p.title || p.name || '',
      heroineName: heroineName || p.name || '', playerName: playerName || '我' });
    if (project || bookId) break;
  }
  return books;
}

async function desktopBook(deps, current, selector) {
  const [book] = await desktopBooks(deps, current, selector);
  if (!book) throw new SyncError(404, '书目不存在');
  return book;
}

function publicResult(value, book, state) {
  function check(v) {
    if (typeof v === 'string' && (v.includes(book.dir) || v.includes(state))) throw new SyncError(422, '档案含私有目录');
    if (!v || typeof v !== 'object') return;
    for (const [k, child] of Object.entries(v)) {
      if (/^(dir|path|canonicalDir|projectPath|api[-_]?key|access[-_]?key|exportToken)$/i.test(k)) throw new SyncError(422, '档案含私有字段');
      if (['rawEnvelope', 'state.json', 'cast_memory.json'].includes(k) && typeof child === 'string') {
        let parsed;
        try { parsed = JSON.parse(child); } catch { /* raw prose remains available for manual repair */ }
        check(parsed);
      }
      check(child);
    }
  }
  check(value);
  return value;
}

function bookTransaction(deps, book, signal) {
  return { stateDir: deps.STATE, projectDir: book.dir, projectId: book.legacyProjectId, bookId: book.bookId,
    archetype: book.archetype, signal, acquireProjectArchiveLock: deps.acquireProjectArchiveLock };
}

function* bookHistory(state, book) {
  const dir = stateDirectory(state, book.dir, ['archive-tx', book.bookId, 'history'], false);
  if (dir) for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.json')) yield readJson(path.join(dir, entry.name));
  }
}

function committedResolutions(state, book) {
  const resolutions = new Map();
  for (const record of bookHistory(state, book)) {
    if (!record?.ok || !record.resolvedForkId) continue;
    resolutions.set(record.resolvedForkId, pick(record, ['opId', 'createdAtMs', 'newRev', 'parentRev', 'newVersion', 'resolutionAction']));
  }
  return resolutions;
}

function readFork(file, book, forkId, getResolutions) {
  const row = file && readJson(file);
  if (!row || row.forkId !== forkId || row.bookId !== book.bookId) throw new SyncError(404, '分叉不存在');
  if (!row.resolution) {
    const saved = getResolutions().get(forkId);
    if (saved) {
      // Older receipts only recorded the resulting revision.
      const legacyAction = ['manual_merge', 'adopt_phone'].find(action => saved.opId === 'op_fork_' + forkId + '_' + action);
      const action = saved.resolutionAction || legacyAction || (saved.newRev === row.phoneHeadRev ? 'adopt_phone' : 'manual_merge');
      row.resolution = { status: 'merged', action, opId: saved.opId, resolvedAtMs: saved.createdAtMs,
        macRevAtResolve: saved.parentRev, headRev: saved.newRev, version: saved.newVersion };
      writeAtomicJson(file, row);
    }
  }
  return row;
}

function historyBase(state, book, baseRev) {
  for (const snapshot of bookHistory(state, book)) {
    for (const files of [snapshot?.beforeFiles, snapshot?.afterFiles]) {
      if (files && canonicalRev(files) === baseRev) return files;
    }
  }
  return null;
}

function archiveError(receipt) {
  const status = ['EXTERNAL_CONFLICT', 'OP_ID_CONFLICT', 'UNSUPPORTED_ARCHIVE_LAYOUT'].includes(receipt.errorCode) ? 409 : 422;
  throw new SyncError(status, receipt.error || receipt.errorCode, receipt.errorCode);
}

function createForkMergeService(deps) {
  const forkDir = book => stateDirectory(deps.STATE, book.dir, ['archive-tx', book.bookId, 'forks'], false);
  async function list(current, query, signal) {
    const books = await desktopBooks(deps, current, { project: query.get('project'), bookId: query.get('bookId') });
    const forks = [];
    let totalPendingCount = 0;
    for (const book of books) {
      await readRecoveredArchive(bookTransaction(deps, book, signal), () => {
        const dir = forkDir(book);
        if (!dir) return;
        let resolutions;
        const getResolutions = () => resolutions ??= committedResolutions(deps.STATE, book);
        let disk;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !/^fk_[0-9a-f]{16}\.json$/.test(entry.name)) continue;
          const row = readFork(path.join(dir, entry.name), book, entry.name.slice(0, -5), getResolutions);
          if (!row.resolution) totalPendingCount++;
          else if (query.get('includeResolved') !== '1') continue;
          disk ??= archiveSnapshot(book.dir, book.archetype);
          forks.push(publicResult({ ...pick(row, forkFields), bookTitle: book.bookTitle, heroineName: book.heroineName,
            currentMacRev: disk.rev, commitCount: row.commits.length, commitsSummary: row.commits.map(c => pick(c, commitFields)),
            resolution: row.resolution || null }, book, deps.STATE));
        }
      });
    }
    return { ok: true, forks: forks.sort((a, b) => b.createdAtMs - a.createdAtMs), totalPendingCount };
  }

  async function detail(current, query, signal) {
    const bookId = query.get('bookId'), forkId = query.get('forkId');
    validateIds(bookId, forkId);
    const book = await desktopBook(deps, current, { bookId });
    return readRecoveredArchive(bookTransaction(deps, book, signal), () => {
      const dir = forkDir(book), row = readFork(dir && path.join(dir, forkId + '.json'), book, forkId,
        () => committedResolutions(deps.STATE, book));
      const { rev, files } = archiveSnapshot(book.dir, book.archetype);
      let version = null;
      if (book.archetype === 'classic_dual') version = classicVersion(files['record.md']);
      else { try { version = JSON.parse(files['state.json']).state_version ?? null; } catch { /* external edit */ } }
      const commits = row.commits.map(c => ({ ...pick(c, [...commitFields, 'coveredTurnRefs', 'rawEnvelope']),
        coveredTurns: c.coveredTurns.map(t => pick(t, ['id', 'role', 'text'])) }));
      return publicResult({ ok: true, bookTitle: book.bookTitle, heroineName: book.heroineName,
        fork: { ...pick(row, forkFields), commits, forkFiles: row.forkFiles, resolution: row.resolution || null },
        currentMac: { rev, version, files }, baseFiles: historyBase(deps.STATE, book, row.baseRev) }, book, deps.STATE);
    });
  }

  async function resolve(current, body, signal) {
    const { bookId, forkId, action, opId } = body;
    validateIds(bookId, forkId);
    if (!['adopt_phone', 'manual_merge', 'ignore'].includes(action) || opId != null && typeof opId !== 'string') badRequest();
    const book = await desktopBook(deps, current, { bookId });
    publicResult(opId, book, deps.STATE);
    const projectId = book.legacyProjectId, runState = { aborted: false };
    const cancel = () => { runState.aborted = true; runState.cancelArchiveWait?.(); };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    let release, result;
    try {
      release = await deps.acquireProjectArchiveLock(projectId, runState, () => {});
      if (!release || runState.aborted) throw new SyncError(503, '分叉处理已取消');
      const args = { stateDir: deps.STATE, projectDir: book.dir, projectId, bookId, archetype: book.archetype, runState,
        acquireProjectArchiveLock: async (_id, rs) => rs.aborted ? null : () => {} };
      const recovered = await recoverPendingTransactions(args);
      const dir = forkDir(book), file = dir && path.join(dir, forkId + '.json');
      const row = readFork(file, book, forkId, () => committedResolutions(deps.STATE, book));
      const prior = row.resolution;
      const operation = opId || (action === 'ignore' ? '' : 'op_fork_' + forkId + '_' + action);
      if (prior) {
        if (!operation || prior.opId !== operation) throw new SyncError(409, '该分叉已处理完成', 'FORK_ALREADY_RESOLVED');
        return { ok: true, action: prior.action, forkId, headRev: prior.headRev ?? prior.macRevAtResolve,
          ...(prior.action === 'ignore' ? {} : { version: prior.version, replayed: true }) };
      }
      let resolution;
      if (action === 'ignore') {
        const headRev = archiveSnapshot(book.dir, book.archetype).rev;
        resolution = { status: 'ignored', action, opId: operation, resolvedAtMs: Date.now(), macRevAtResolve: headRev };
        result = { ok: true, action, forkId, headRev };
      } else {
        if (recovered.some(r => r.status === 'conflict_preserved')) archiveError({ errorCode: 'EXTERNAL_CONFLICT' });
        const targetFiles = action === 'adopt_phone' ? row.forkFiles : body.mergedFiles;
        const receipt = await commitDirectArchiveFiles({ ...args, opId: operation, expectedBaseRev: body.expectedMacRev,
          targetFiles, metadata: { forkId, action } });
        if (!receipt.ok) archiveError(receipt);
        resolution = { status: 'merged', action, opId: operation, resolvedAtMs: receipt.createdAtMs, macRevAtResolve: receipt.parentRev,
          headRev: receipt.newRev, version: receipt.newVersion };
        result = { ok: true, action, forkId, headRev: receipt.newRev, version: receipt.newVersion, replayed: !!receipt.replayed };
      }
      writeAtomicJson(file, { ...row, resolution });
    } finally { release?.(); signal?.removeEventListener('abort', cancel); }
    if (action !== 'ignore') deps.broadcastAppEvent('archive_synced', { projectId, bookId, newRev: result.headRev,
      newVersion: result.version, resolvedForkId: forkId });
    deps.broadcastAppEvent('fork_resolved', { projectId, bookId, forkId, action, headRev: result.headRev });
    return result;
  }

  return { desktopForks: list, desktopForkDetail: detail, resolveDesktopFork: resolve };
}

module.exports = { createForkMergeService, desktopBook, bookTransaction, archiveError };
