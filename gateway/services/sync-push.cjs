'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { sessionSizes, checkSessionGrowth, SessionCapacityError } = require('../storage/app-sessions-store.cjs');
const { readJson, stateDirectory, writeAtomicJson } = require('../storage/book-registry.cjs');
const { recoverPendingTransactions, commitArchiveProposal } = require('../storage/archive-tx-store.cjs');
const { canonicalRev, applySaveProposal, extractJsonEnvelope, validateEnvelope, classicVersion } = require('./save-core.cjs');
const { withArchiveFileLock } = require('../storage/cross-process-lock.cjs');
const { layoutOf, supportsLegacyRequest, supportsLegacyArchive } = require('../storage/archive-files.cjs');
const { SyncError, pick, archiveSnapshot, archiveHistory } = require('./sync-files.cjs');

const hash = str => crypto.createHash('sha256').update(str).digest('hex');
const object = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const matches = (pattern, v) => typeof v === 'string' && pattern.test(v);
const nonempty = v => typeof v === 'string' && v.trim() !== '';
const list = (v, min, max) => Array.isArray(v) && v.length >= min && v.length <= max;
const role = v => v === 'user' || v === 'assistant';
const idPattern = /^[A-Za-z0-9._:-]{1,96}$/;
const revPattern = /^sha256:[0-9a-f]{64}$/;
const fail = (status, code) => { throw new SyncError(status, code, code); };
const invalid = () => fail(400, 'INVALID_PUSH_REQUEST');
function numeric(v) {
  try { return Number(v); } catch { return NaN; }
}
const story = node => node && !node.tombstone && !node.isOoc && node.kind !== 'save' && role(node.role);

function validateRequest(body) {
  if (!supportsLegacyRequest(body)) fail(409, 'UNSUPPORTED_ARCHIVE_LAYOUT');
  if (!object(body) || body.schemaVersion !== 1 || !matches(/^bk_[0-9a-f]{16}$/, body.bookId) ||
      !list(body.sessions, 0, 32) || (body.archive != null && !object(body.archive))) invalid();
}

function incomingNode(n) {
  if (!object(n) || !matches(idPattern, n.id) || !(n.parentId === '' || matches(idPattern, n.parentId)) ||
      n.parentId === n.id || !role(n.role) || typeof n.text !== 'string' || Buffer.byteLength(n.text) > 64 * 1024 ||
      !Number.isFinite(numeric(n.orderIndex))) invalid();
  for (const key of ['kind', 'turnId', 'model', 'time', 'sourceDevice', 'requestId', 'saveSummary']) {
    if (n[key] != null && typeof n[key] !== 'string') invalid();
  }
  return { ...pick(n, ['id', 'parentId', 'role', 'text', 'time', 'model', 'usage', 'requestId', 'saveSummary']),
    orderIndex: numeric(n.orderIndex), tsMs: Number.isFinite(numeric(n.tsMs)) ? numeric(n.tsMs) : 0, sourceDevice: n.sourceDevice || 'android',
    turnId: n.turnId || n.id, kind: n.kind || '', isOoc: !!n.isOoc, tombstone: !!n.tombstone };
}

function mergeNode(nodes, n) {
  const prior = nodes.get(n.id);
  if (!prior) return nodes.set(n.id, n);
  if (prior.parentId !== n.parentId || prior.role !== n.role || prior.text !== n.text ||
      Boolean(prior.isOoc) !== n.isOoc || (prior.kind || '') !== n.kind || (prior.turnId || prior.id) !== n.turnId ||
      (prior.tombstone && !n.tombstone)) fail(409, 'NODE_CONFLICT');
  if (!prior.tombstone && n.tombstone) nodes.set(n.id, { ...prior, tombstone: true });
}

function validateForest(nodes) {
  const checked = new Set();
  for (const node of nodes.values()) {
    const chain = new Set();
    for (let id = node.id; id !== '' && !checked.has(id); id = nodes.get(id).parentId) {
      if (!nodes.has(id) || chain.has(id)) invalid();
      chain.add(id);
    }
    for (const id of chain) checked.add(id);
  }
}

function parentChain(nodes, head) {
  const chain = [];
  for (let id = head; id; id = nodes.get(id).parentId) chain.push(nodes.get(id));
  return chain.reverse();
}

function projectMessages(nodes, chain) {
  const slot = user => JSON.stringify([user.parentId, user.turnId || user.id]);
  const replies = new Map();
  for (const n of nodes.values()) {
    const user = nodes.get(n.parentId);
    if (!story(n) || n.role !== 'assistant' || !story(user) || user.role !== 'user') continue;
    const key = slot(user);
    if (!replies.has(key)) replies.set(key, []);
    replies.get(key).push(n);
  }
  const compare = (a, b) => a.orderIndex - b.orderIndex || a.tsMs - b.tsMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const variant = n => ({ id: n.id, text: n.text, model: n.model || '', engine: 'relay', tsMs: n.tsMs || 0,
    usage: n.usage || null, userText: nodes.get(n.parentId)?.text || '' });
  return chain.filter(n => !n.tombstone).map(n => {
    if (!story(n) || n.role !== 'assistant') return { ...n };
    const user = nodes.get(n.parentId);
    const siblings = story(user) && user.role === 'user' ? replies.get(slot(user)) : [n];
    return { ...n, activeVariantId: n.id, variants: siblings.sort(compare).map(variant),
      replyToRequestId: n.requestId || n.replyToRequestId || undefined };
  });
}

function onlineChanges(session) {
  const storedById = new Map((session?.immutableNodes || []).map(n => [n.id, n]));
  const messages = session?.messages || [];
  const inPlaceMutated = messages.some(m => storedById.has(m.id) && (
    m.text !== storedById.get(m.id).text || (m.activeVariantId && m.activeVariantId !== m.id) ||
    (Array.isArray(m.variants) && m.variants.some(v => v?.id && !storedById.has(v.id)))));
  const onlineAppended = messages.some(m => !storedById.has(m.id));
  return { storedById, messages, inPlaceMutated, onlineAppended };
}

function forkTitle(title) {
  return title.endsWith('（手机分支）') ? title : title + '（手机分支）';
}

// The receipt acknowledges the original push, never the later Mac head.
function verifyForkRetry(existing, changes, incoming, head, metadata) {
  const { storedById, messages, inPlaceMutated } = changes;
  if (inPlaceMutated || !storedById.has(head) || incoming.length > storedById.size ||
      incoming.some(n => !isDeepStrictEqual(n, storedById.get(n.id)))) fail(409, 'SESSION_CONFLICT');
  const prefix = parentChain(storedById, head).filter(n => !n.tombstone);
  if (!prefix.length || prefix.some((n, i) => messages[i]?.id !== n.id) ||
      messages.slice(prefix.length).some(m => storedById.has(m.id))) fail(409, 'SESSION_CONFLICT');

  // Android marks the submitted metadata as acknowledged. Mac continuation changes
  // the session model, so the immutable phone reply can also attest to its old value.
  for (const [key, value] of Object.entries(metadata)) {
    if (key === 'model' && value === prefix.findLast(n => n.role === 'assistant')?.model) continue;
    const expected = key === 'title' && value != null ? forkTitle(value) : value;
    if (expected !== existing[key]) fail(409, 'SESSION_CONFLICT');
  }
}

function sessionRecord(deps, book, s, sessions, checkPublicContent) {
  if (!object(s) || !matches(/^local_[0-9a-f]{12}$/, s.localSessionId) || !list(s.nodes, 0, 500)) invalid();
  const identity = book.bookId + '\n' + s.localSessionId;
  const baseId = 'app_' + hash(identity).slice(0, 12);
  const baseExisting = sessions[baseId];
  if (baseExisting && (baseExisting.projectId !== book.legacyProjectId ||
      (baseExisting.originLocalSessionId && baseExisting.originLocalSessionId !== s.localSessionId))) fail(409, 'SESSION_CONFLICT');

  const { storedById, messages, inPlaceMutated, onlineAppended } = onlineChanges(baseExisting);
  const privatePaths = [book.dir, book.det.project.path];
  const incoming = s.nodes.map(raw => {
    const node = incomingNode(raw);
    checkPublicContent(node, privatePaths);
    return node;
  });
  // An empty metadata-only retry keeps the visible online tail.
  const emptyHead = !incoming.length && (s.headMsgId == null || s.headMsgId === '');
  const keepOnline = !inPlaceMutated && onlineAppended && incoming.every(n => storedById.has(n.id)) &&
    (emptyHead || messages.some(m => m.id === s.headMsgId));
  const fork = inPlaceMutated || (onlineAppended && !keepOnline);
  const id = fork ? 'app_f_' + hash(identity + '\n' + (s.headMsgId || '')).slice(0, 10) : baseId;
  const existing = sessions[id];
  if (fork && existing && (existing.projectId !== book.legacyProjectId ||
      existing.originLocalSessionId !== s.localSessionId)) fail(409, 'SESSION_CONFLICT');

  const forkState = fork && existing ? onlineChanges(existing) : null;
  const nodes = forkState ? new Map(forkState.storedById) : storedById;
  for (const n of incoming) mergeNode(nodes, n);
  if (nodes.size > 2048 && nodes.size > (existing?.immutableNodes?.length || 0)) {
    throw new SessionCapacityError(413, '章节不可变节点将超过 2048 个，请开新章', 'SESSION_TOO_LARGE');
  }
  validateForest(nodes);
  const updatedAt = numeric(s.updatedAtMs) || 0;
  const stale = existing && updatedAt < (Number(existing.updatedAt) || 0);
  const metadata = pick(s, ['title', 'model', 'archived', 'recapSnapshot', 'recapVersion', 'recapStoryDate']);
  for (const key of ['title', 'model', 'recapSnapshot', 'recapStoryDate']) {
    if (metadata[key] != null && typeof metadata[key] !== 'string') invalid();
  }
  checkPublicContent(metadata, privatePaths);
  if (forkState && (forkState.inPlaceMutated || forkState.onlineAppended)) {
    verifyForkRetry(existing, forkState, incoming, s.headMsgId, metadata);
    return { record: existing, acknowledgedHead: s.headMsgId };
  }
  if (keepOnline) {
    const record = { ...baseExisting, ...(stale ? {} : pick(metadata, ['title', 'archived'])),
      updatedAt: Math.max(updatedAt, baseExisting.updatedAt || 0), headMsgId: messages.at(-1)?.id || baseExisting.headMsgId };
    return { record };
  }
  const head = emptyHead ? (existing?.headMsgId || baseExisting?.headMsgId || '') : s.headMsgId;
  if (nodes.size ? !nodes.has(head) : head !== '') invalid();
  const record = { title: book.det.project.name || '', model: deps.DEFAULT_APP_MODEL || '', archived: false,
    recapSnapshot: '', recapVersion: null, recapStoryDate: '', ...existing, ...(stale ? {} : metadata),
    id, originLocalSessionId: s.localSessionId, projectId: book.legacyProjectId,
    projectName: book.det.project.name || book.project.name || '', projectPath: book.dir, needsOfficialBridge: true,
    createdAt: existing?.createdAt ?? (numeric(s.createdAtMs) || updatedAt), updatedAt: Math.max(updatedAt, existing?.updatedAt || 0),
    headMsgId: head, immutableNodes: Array.from(nodes.values()), messages: projectMessages(nodes, parentChain(nodes, head)) };
  if (fork) {
    if (head !== s.headMsgId) fail(409, 'SESSION_CONFLICT');
    const rawTitle = record.title ?? baseExisting.title ?? '';
    record.title = forkTitle(rawTitle);
  }
  return { record };
}

function validateArchive(archive, book, checkPublicContent) {
  const { commits, tipFiles } = archive;
  if (!list(commits, 1, 16)) invalid();
  const hashes = new Map();
  for (const [i, c] of commits.entries()) {
    if (!object(c) || !matches(/^sv_[0-9a-f]{16}$/, c.saveId) || !nonempty(c.opId) ||
        !matches(revPattern, c.baseRev) || !matches(revPattern, c.expectedNewRev) ||
        !list(c.coveredTurnRefs, 1, 500) || !list(c.coveredTurns, c.coveredTurnRefs.length, c.coveredTurnRefs.length) ||
        c.coversUpToMsgId !== c.coveredTurnRefs.at(-1) || !nonempty(c.rawEnvelope) ||
        (i && c.baseRev !== commits[i - 1].expectedNewRev)) invalid();
    for (const [j, t] of c.coveredTurns.entries()) {
      if (!object(t) || !nonempty(t.id) || t.id !== c.coveredTurnRefs[j] || !role(t.role) || typeof t.text !== 'string') invalid();
    }
    checkPublicContent([c.opId, c.coveredTurnRefs], [book.dir, book.det.project.path]);
    const parsed = extractJsonEnvelope(c.rawEnvelope);
    if (!parsed.ok) fail(422, 'MALFORMED_ENVELOPE');
    const error = validateEnvelope(parsed.envelope, book.archetype);
    if (error) fail(422, error);
    if (parsed.envelope.opId !== c.opId || parsed.envelope.baseRev !== c.baseRev) invalid();
    if (hashes.has(c.opId) && hashes.get(c.opId) !== parsed.proposalHash) fail(409, 'OP_ID_CONFLICT');
    hashes.set(c.opId, parsed.proposalHash);
  }
  if (tipFiles != null) {
    const rich = book.archetype === 'rich_tri_v2';
    const allowed = rich ? ['record.md', 'state.json', 'cast_memory.json'] : ['record.md'];
    if (!object(tipFiles) || !Object.hasOwn(tipFiles, 'record.md') || (rich && !Object.hasOwn(tipFiles, 'state.json')) ||
        Object.entries(tipFiles).some(([key, v]) => !allowed.includes(key) || typeof v !== 'string' || Buffer.byteLength(v) > 512 * 1024) ||
        canonicalRev(tipFiles) !== commits.at(-1).expectedNewRev) invalid();
  }
  return hashes;
}

function replay(args, files, commits) {
  for (const c of commits) {
    const sim = applySaveProposal({ ...args, files, coveredTurns: c.coveredTurns, rawModelOutput: c.rawEnvelope });
    if (!sim.ok) fail(422, sim.errorCode);
    if (sim.newRev !== c.expectedNewRev || sim.saveId !== c.saveId) fail(422, 'REV_MISMATCH');
    files = sim.files;
  }
  return files;
}

function readLedgers(args, hashes) {
  const dir = stateDirectory(args.stateDir, args.projectDir, ['archive-tx', args.bookId, 'operations'], false);
  const receipts = new Map();
  if (dir) for (const [opId, proposalHash] of hashes) {
    const prior = readJson(path.join(dir, hash(opId) + '.json'));
    if (prior === undefined) continue;
    if (prior.proposalHash !== proposalHash) fail(409, 'OP_ID_CONFLICT');
    receipts.set(opId, prior);
  }
  return receipts;
}

function historicalBase(args, rev) {
  const dir = stateDirectory(args.stateDir, args.projectDir, ['archive-tx', args.bookId, 'history'], false);
  if (dir) for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const row = readJson(path.join(dir, name));
    for (const files of [row.afterFiles, row.beforeFiles]) {
      if (object(files) && canonicalRev(files) === rev) return files;
    }
  }
  fail(422, 'FORK_BASE_UNAVAILABLE');
}

function diskVersion(disk, history, book) {
  if (book.archetype === 'classic_dual') return classicVersion(disk.files['record.md']);
  try {
    const version = JSON.parse(disk.files['state.json']).state_version;
    if (Number.isSafeInteger(version)) return version;
  } catch { /* A manually edited state file can still be preserved as a fork. */ }
  return history.find(h => h.newRev === disk.rev)?.newVersion ?? book.det.version ?? book.det.project.version ?? null;
}

async function syncArchive(deps, book, archive, hashes, runState) {
  const { dir, bookId, legacyProjectId, archetype, det } = book;
  const { commits, tipFiles } = archive;
  const args = { stateDir: deps.STATE, projectDir: dir, projectId: legacyProjectId, bookId, archetype,
    playerName: det.playerName || '我', heroineName: det.heroineName || book.project.name || '',
    sourceDevice: 'android', runState, acquireProjectArchiveLock: async (_id, rs) => rs.aborted ? null : () => {} };
  await recoverPendingTransactions(args);
  if (!supportsLegacyArchive(dir)) fail(409, 'UNSUPPORTED_ARCHIVE_LAYOUT');
  const disk = archiveSnapshot(dir, archetype);
  const history = archiveHistory(deps.STATE, dir, bookId, Infinity);
  const receipts = readLedgers(args, hashes);
  const phoneHeadRev = commits.at(-1).expectedNewRev, baseRev = commits[0].baseRev;
  const result = { baseRev, phoneHeadRev, headRev: disk.rev, version: diskVersion(disk, history, book),
    appliedCount: 0, forkId: '', macFiles: {} };
  const start = commits.findIndex(c => disk.rev === c.baseRev);
  if (disk.rev === phoneHeadRev || (start < 0 && history.some(h => h.newRev === phoneHeadRev))) {
    return { ...result, status: 'ALREADY_SYNCED' };
  }
  function storeFork(forkFiles) {
    const forkId = 'fk_' + hash([bookId, baseRev, phoneHeadRev].join('\n')).slice(0, 16);
    const forks = stateDirectory(deps.STATE, dir, ['archive-tx', bookId, 'forks']);
    const file = path.join(forks, forkId + '.json');
    const resolution = readJson(file)?.resolution;
    writeAtomicJson(file, { ...(resolution ? { resolution } : {}), forkId, bookId, legacyProjectId, archetype, baseRev,
      phoneHeadRev, macHeadRevAtPush: disk.rev, commits, forkFiles, createdAtMs: Date.now() });
    return { ...result, status: 'DIVERGED', forkId, macFiles: disk.files };
  }
  if (start < 0) return storeFork(tipFiles ?? replay(args, historicalBase(args, baseRev), commits));

  const suffix = commits.slice(start);
  try {
    replay(args, disk.files, suffix);
  } catch (err) {
    if (tipFiles != null && err instanceof SyncError && ['REV_MISMATCH', 'OLD_VALUE_MISMATCH', 'BASE_REV_MISMATCH'].includes(err.code)) {
      return storeFork(tipFiles);
    }
    throw err;
  }
  // WAL replay returns the old receipt even if an external editor restored its base.
  if (suffix.some(c => receipts.has(c.opId))) {
    if (tipFiles != null) return storeFork(tipFiles);
    fail(409, 'EXTERNAL_CONFLICT');
  }
  let lastCommitted = null;
  try {
    for (const c of suffix) {
      const last = await commitArchiveProposal({ ...args, coveredTurns: c.coveredTurns, rawModelOutput: c.rawEnvelope });
      if (!last.ok) fail(['OP_ID_CONFLICT', 'EXTERNAL_CONFLICT'].includes(last.errorCode) ? 409 : 422, last.errorCode);
      lastCommitted = last;
    }
  } finally {
    if (lastCommitted) deps.broadcastAppEvent?.('archive_synced', { projectId: legacyProjectId, bookId,
      newRev: lastCommitted.newRev, newVersion: lastCommitted.newVersion });
  }
  return { ...result, status: 'FAST_FORWARD', appliedCount: suffix.length, version: lastCommitted.newVersion, headRev: lastCommitted.newRev };
}

function checkLegacyLayout(book, body) {
  const tip = body.archive.tipFiles;
  if (!supportsLegacyArchive(book.dir)) fail(409, 'UNSUPPORTED_ARCHIVE_LAYOUT');
  if (object(tip)) {
    if (tip['state.json'] != null && typeof tip['state.json'] !== 'string') invalid();
    let layout;
    try { layout = layoutOf(tip); } catch (err) {
      if (err.code === 'UNSUPPORTED_ARCHIVE_LAYOUT') fail(409, err.code);
      invalid();
    }
    if (layout !== 'legacy_v1') fail(409, 'UNSUPPORTED_ARCHIVE_LAYOUT');
  }
}

function createSyncPush(deps, findBook, checkPublicContent) {
  const pending = new Set();
  async function handle(current, params, body, signal) {
    validateRequest(body);
    const runState = { aborted: false };
    const cancel = () => { runState.aborted = true; runState.cancelArchiveWait?.(); };
    pending.add(cancel);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    let release;
    try {
      const book = await findBook(deps, current, body.bookId);
      release = await deps.acquireProjectArchiveLock(book.legacyProjectId, runState, () => {});
      if (!release || runState.aborted) fail(503, 'PUSH_CANCELLED');
      function stageSessions(store) {
        const before = sessionSizes(store);
        const receipts = new Map();
        for (const s of body.sessions) {
          const { record, acknowledgedHead } = sessionRecord(deps, book, s, store.sessions, checkPublicContent);
          store.sessions[record.id] = record;
          receipts.set(record.id, { localSessionId: record.originLocalSessionId, remoteSessionId: record.id,
            headMsgId: acknowledgedHead ?? record.headMsgId, nodeCount: record.immutableNodes?.length || 0 });
        }
        try {
          checkSessionGrowth(store, before, deps);
        } catch (err) {
          // Preserve the existing fork conflict code for older clients.
          if (err.code === 'SESSION_LIMIT_REACHED' && [...receipts.keys()].some(id => id.startsWith('app_f_') && !before.has(id))) {
            throw new SessionCapacityError(409, err.message, 'SESSION_CONFLICT', err.code);
          }
          throw err;
        }
        return [...receipts.values()];
      }
      let archive = null;
      if (body.archive != null) {
        const ctx = { stateDir: deps.STATE, project: book.dir, bookId: book.bookId };
        archive = await withArchiveFileLock(ctx, runState, () => {
          // This endpoint accepts only v1 envelopes, even if a caller advertises a newer layout.
          checkLegacyLayout(book, body);
          if (body.sessions.length) stageSessions(deps.loadAppSessionsStore());
          const hashes = validateArchive(body.archive, book, checkPublicContent);
          return syncArchive(deps, book, body.archive, hashes, runState);
        });
      }
      function response(sessions) {
        const result = { ok: true, schemaVersion: 1, gatewayId: deps.gatewayId, bookId: book.bookId,
          legacyProjectId: book.legacyProjectId, sessions, archive };
        checkPublicContent(result, [book.dir, book.det.project.path]);
        return result;
      }
      // Online chat bypasses the archive lock. Re-stage from the latest file and commit once without yielding.
      if (!body.sessions.length) return response([]);
      return deps.mutateAppSessions(store => response(stageSessions(store)));
    } finally {
      release?.();
      signal?.removeEventListener('abort', cancel);
      pending.delete(cancel);
    }
  }
  return { handle, shutdown() { for (const cancel of pending) cancel(); } };
}

module.exports = { createSyncPush };
