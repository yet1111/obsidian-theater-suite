'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createProjectArchiveLock } = require('./project-archive-lock.cjs');
const { stateDirectory, createDir, writeAtomicJson, readJson, syncDir } = require('./book-registry.cjs');
const { applySaveProposal, extractJsonEnvelope, canonicalRev, classicVersion, normalizeLineEndings } = require('../services/save-core.cjs');

const { fileLimit, hash, filePath, readDisk, readSource, sameHashes, targetKeys, supportsLegacyArchive,
  missingDirs, cleanDirs, layoutOf } = require('./archive-files.cjs');
const { withArchiveFileLock } = require('./cross-process-lock.cjs');
const vault = require('./archive-vault.cjs');
const { preflightHead } = require('./archive-snapshots.cjs');
const { context, vaultContext } = vault;
const external = () => ({ ok: false, errorCode: 'EXTERNAL_CONFLICT' });
const unsupported = () => ({ ok: false, errorCode: 'UNSUPPORTED_ARCHIVE_LAYOUT' });
const locks = createProjectArchiveLock({ lifecycle: { shuttingDown: false } });

async function underLock(ctx, args, action) {
  const runState = args.runState ?? { aborted: false };
  const acquire = args.acquireProjectArchiveLock ?? locks.acquireProjectArchiveLock;
  const cancel = () => {
    runState.aborted = true;
    runState.cancelArchiveWait?.();
  };
  args.signal?.addEventListener('abort', cancel, { once: true });
  if (args.signal?.aborted) cancel();
  let release;
  try {
    release = await acquire(args.projectId ?? ctx.project, runState, () => {});
    if (!release || runState.aborted) throw Error('存档操作已取消');
    return await withArchiveFileLock(ctx, runState, action);
  } finally {
    release?.();
    args.signal?.removeEventListener('abort', cancel);
  }
}

function stageAndRename(stage, target, contents, mode) {
  const fd = fs.openSync(stage, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, contents);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const expected = Buffer.from(contents);
    if (!readSource(stage, expected.length)?.equals(expected)) throw Error('档案暂存回读不一致');
    fs.renameSync(stage, target);
    syncDir(path.dirname(target));
    syncDir(path.dirname(stage));
  } finally { fs.rmSync(stage, { force: true }); }
}

function fallbackDir(project, tx) {
  return path.join(path.dirname(project), '.archive-stage-' + tx.txId);
}

function cleanFallback(project, tx) {
  const dir = fallbackDir(project, tx);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw Error('仓外暂存目录无效');
  fs.rmSync(path.join(dir, 'archive.tmp'), { force: true });
  fs.rmdirSync(dir);
  syncDir(path.dirname(dir));
}

function replaceFile(ctx, tx, key, contents) {
  const target = filePath(ctx.project, key, true);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error('拒绝替换非普通档案');
  const stage = path.join(ctx.dir, '.stage-' + tx.txId + '-' + crypto.randomBytes(8).toString('hex') + '.tmp');
  const mode = stat ? stat.mode & 0o777 : 0o600;
  try { stageAndRename(stage, target, contents, mode); } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    // On another volume use a private sibling. A volume mounted at the book root has no such sibling.
    const dir = fallbackDir(ctx.project, tx);
    if (path.dirname(dir) === ctx.project || fs.statSync(path.dirname(dir)).dev !== fs.statSync(path.dirname(target)).dev) {
      throw Error('目标卷缺少仓外同卷暂存目录', { cause: err });
    }
    fs.mkdirSync(dir, { mode: 0o700 });
    try { stageAndRename(path.join(dir, 'archive.tmp'), target, contents, mode); }
    finally { cleanFallback(ctx.project, tx); }
  }
}

function ledgerPath(ctx, opId) {
  return path.join(ctx.dir, 'operations', hash(opId) + '.json');
}

function completeCommitted(ctx, tx, recovery = false) {
  createDir(path.join(ctx.dir, 'operations'));
  createDir(path.join(ctx.dir, 'history'));
  const receiptFile = ledgerPath(ctx, tx.opId);
  const snapshotFile = path.join(ctx.dir, 'history', tx.txId + '.json');
  const delivered = fs.existsSync(snapshotFile);
  const publish = tx.vault && (recovery ? vault.checkDelivery(ctx, tx, delivered) : !delivered);
  const saved = readJson(receiptFile);
  if (saved === undefined) {
    const history = tx.receipt.coveragePending && readJson(snapshotFile);
    const confirmed = history?.opId === tx.opId && history.proposalHash === tx.proposalHash && history.coveragePending === false;
    writeAtomicJson(receiptFile, confirmed ? { ...tx.receipt, coveragePending: false } : tx.receipt);
  } else if (tx.vault?.previousHead !== undefined) vault.checkReceipt(tx, saved);
  else if (saved.opId !== tx.opId || saved.proposalHash !== tx.proposalHash || saved.newRev !== tx.receipt.newRev ||
      saved.manifestSha256 !== tx.receipt.manifestSha256) {
    throw Error('提交回执与 WAL 不一致');
  }
  if (publish) vault.publishHead(ctx, tx);
  if (!delivered) writeAtomicJson(snapshotFile, {
    ...tx.receipt, envelope: tx.envelope, coveredTurns: tx.coveredTurns,
    ...(tx.receipt.coveragePending && saved?.coveragePending === false ? { coveragePending: false } : {}),
    beforeFiles: tx.beforeFiles, afterFiles: tx.afterFiles
  });
}

function mark(ctx, tx, status) {
  tx.status = status;
  writeAtomicJson(path.join(ctx.dir, tx.txId + '.json'), tx);
  if (status === 'committed') completeCommitted(ctx, tx);
  return status === 'conflict_preserved' ? { ...external(), txId: tx.txId, status } : { txId: tx.txId, status };
}

function writeOrRemove(ctx, tx, key, files) {
  if (Object.hasOwn(files, key)) return replaceFile(ctx, tx, key, files[key]);
  const target = filePath(ctx.project, key);
  fs.rmSync(target, { force: true });
  syncDir(path.dirname(target));
}

function rollbackOwnWrites(ctx, tx, keys = targetKeys(tx.archetype)) {
  const failures = [];
  for (const k of keys) {
    if (tx.afterHashes[k] === tx.beforeHashes[k]) continue;
    // An inaccessible mirror must not block rollback of the other files.
    try {
      const bytes = readSource(filePath(ctx.project, k), fileLimit(k));
      const current = bytes === null ? null : hash(bytes);
      if (current === tx.afterHashes[k]) writeOrRemove(ctx, tx, k, tx.beforeFiles);
    } catch (err) { failures.push(err); }
  }
  cleanDirs(ctx.project, tx.missingDirs);
  if (failures.length) throw new AggregateError(failures, '部分档案待恢复');
}

function recoverPrepared(ctx, tx) {
  if (tx.vault) vault.checkPrepared(ctx, tx);
  const disk = readDisk(ctx.project, tx.archetype);
  const keys = targetKeys(tx.archetype);
  if (sameHashes(disk.hashes, tx.afterHashes)) {
    if (tx.vault) vault.finishSnapshot(ctx, tx, true);
    return mark(ctx, tx, 'committed');
  }
  if (keys.some(k => disk.hashes[k] !== tx.beforeHashes[k] && disk.hashes[k] !== tx.afterHashes[k])) {
    rollbackOwnWrites(ctx, tx);
    return mark(ctx, tx, 'conflict_preserved');
  }
  for (const k of keys) {
    if (disk.hashes[k] === tx.beforeHashes[k]) continue;
    const current = readDisk(ctx.project, tx.archetype).hashes[k];
    if (current === tx.beforeHashes[k]) continue;
    if (current !== tx.afterHashes[k]) {
      rollbackOwnWrites(ctx, tx);
      return mark(ctx, tx, 'conflict_preserved');
    }
    writeOrRemove(ctx, tx, k, tx.beforeFiles);
  }
  cleanDirs(ctx.project, tx.missingDirs);
  if (!sameHashes(readDisk(ctx.project, tx.archetype).hashes, tx.beforeHashes)) throw Error('回滚回读校验失败');
  return mark(ctx, tx, 'rolled_back');
}

function scanWal(ctx, fullRecovery = false, rejectPriorConflicts = false) {
  const results = [];
  for (const name of fs.readdirSync(ctx.dir).sort()) {
    // SIGKILL may leave an unpublished JSON or stage in the private state directory.
    if (/^(?:\.stage-[a-f0-9]{32}-[a-f0-9]{16}|[a-f0-9]{32}\.json\.[a-f0-9]{32})\.tmp$/.test(name)) {
      fs.unlinkSync(path.join(ctx.dir, name));
      continue;
    }
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    // History is published last, after both the committed WAL and the durable receipt.
    if (!fullRecovery && fs.existsSync(path.join(ctx.dir, 'history', name))) continue;
    const tx = readJson(path.join(ctx.dir, name));
    if (tx.txId + '.json' !== name || tx.bookId !== ctx.bookId) throw Error('WAL 身份不一致');
    if (rejectPriorConflicts && tx.status === 'conflict_preserved') results.push({ ...external(), txId: tx.txId, status: tx.status });
    if (tx.status === 'committed') {
      if (tx.vault) vault.checkSnapshotPlan(tx);
      completeCommitted(ctx, tx, true);
    }
    if (tx.status !== 'prepared') continue;
    cleanFallback(ctx.project, tx);
    results.push(recoverPrepared(ctx, tx));
  }
  preflightHead(ctx);
  return results;
}

function openStore(ctx, create = false) {
  ctx.dir = stateDirectory(ctx.stateDir, ctx.project, ['archive-tx', ctx.bookId], create);
}

async function recoverArchive(args) {
  const ctx = vaultContext(args);
  const branch = args.branchId ?? 'main';
  if (args.checkOnly) throw Error('恢复需要写入，若要只读检查请使用 verify');
  if (typeof branch !== 'string' || !vault.branchPattern.test(branch)) throw Error('底本分支无效');
  return underLock(ctx, args, () => {
    vault.assertBinding(ctx);
    openStore(ctx);
    const recovered = ctx.dir ? scanWal(ctx, !args.pendingOnly, args.rejectPriorConflicts) : [];
    if (recovered.some(r => r.status === 'conflict_preserved')) return { ...external(), recovered, cleaned: 0 };
    if (ctx.dir && !args.pendingOnly) vault.recoverHead(ctx);
    return { ok: true, recovered, cleaned: vault.cleanStaging(ctx, branch) };
  });
}

async function recoverPendingTransactions(args) {
  return (await recoverArchive(args)).recovered;
}

// Recovery, history repair and the caller's synchronous read share one project lock.
async function readRecoveredArchive(args, read) {
  const ctx = context(args);
  return underLock(ctx, args, () => {
    openStore(ctx);
    if (ctx.dir) scanWal(ctx);
    return read();
  });
}

function prepare(ctx, args, proposal, disk, turns, directReceipt) {
  const project = fs.statSync(ctx.project, { bigint: true });
  const afterHashes = {};
  for (const key of targetKeys(args.archetype)) {
    afterHashes[key] = Object.hasOwn(proposal.files, key) ? hash(proposal.files[key]) : null;
  }
  const { opId, saveId, proposalHash, baseRev, newRev, newVersion, envelope } = proposal;
  const coveredTurnRefs = directReceipt ? [] : turns.map(t => t.id);
  const receipt = { ok: true, replayed: false, opId, saveId, proposalHash, bookId: ctx.bookId,
    parentRev: baseRev, newRev, newVersion, coveredTurnRefs, coversUpToMsgId: coveredTurnRefs.at(-1),
    ...(args.archiveSessionId ? { archiveSessionId: args.archiveSessionId } : {}),
    sourceDevice: args.sourceDevice ?? turns.at(-1)?.sourceDevice ?? 'mac', createdAtMs: Date.now(), ...directReceipt };
  const tx = { status: 'prepared', txId: crypto.randomBytes(16).toString('hex'), bookId: ctx.bookId,
    projectDevice: String(project.dev), projectInode: String(project.ino), archetype: args.archetype,
    opId, saveId, proposalHash, beforeFiles: disk.files, beforeHashes: disk.hashes,
    afterFiles: proposal.files, afterHashes, coveredTurns: turns, envelope, receipt,
    ...(proposal.vault ? { vault: proposal.vault, missingDirs: missingDirs(ctx.project) } : {}) };
  // The phone must verify the published snapshot before its history can advance a bridge.
  if (tx.vault) receipt.txId = tx.txId;
  if (args.deferCoverage) { receipt.requiresConfirmation = true; receipt.coveragePending = true; receipt.txId = tx.txId; }
  writeAtomicJson(path.join(ctx.dir, tx.txId + '.json'), tx);
  return tx;
}

async function commitArchiveProposal(args) {
  const ctx = context(args);
  const parsed = extractJsonEnvelope(args.rawModelOutput);
  if (!parsed.ok) return parsed;
  const initial = readDisk(ctx.project, args.archetype);
  const turns = structuredClone(args.coveredTurns);
  const proposal = applySaveProposal({ ...args, files: initial.files, coveredTurns: turns });
  return underLock(ctx, args, () => {
    openStore(ctx);
    const recovered = ctx.dir ? scanWal(ctx) : [];
    if (!supportsLegacyArchive(ctx.project)) return unsupported();
    if (ctx.dir && typeof parsed.envelope.opId === 'string') {
      const prior = readJson(ledgerPath(ctx, parsed.envelope.opId));
      if (prior !== undefined) {
        if (prior.proposalHash !== parsed.proposalHash ||
            args.archiveSessionId && prior.archiveSessionId && args.archiveSessionId !== prior.archiveSessionId) return { ok: false, errorCode: 'OP_ID_CONFLICT' };
        return { ...prior, replayed: true };
      }
    }
    if (recovered.some(r => r.status === 'conflict_preserved')) return external();
    args.validateCoveredTurns?.(turns);
    let activeProposal = proposal;
    if (!activeProposal.ok && activeProposal.errorCode !== 'BASE_REV_MISMATCH') return activeProposal;
    const disk = readDisk(ctx.project, args.archetype);
    if (!disk.utf8 || canonicalRev(disk.files) !== parsed.envelope.baseRev) return external();
    if (!activeProposal.ok) {
      activeProposal = applySaveProposal({ ...args, files: disk.files, coveredTurns: turns });
      if (!activeProposal.ok) return activeProposal;
    }
    if (Object.entries(activeProposal.files).some(([key, value]) => Buffer.byteLength(value) > fileLimit(key))) {
      return { ok: false, errorCode: 'ARCHIVE_FILE_TOO_LARGE', error: '档案超过读取上限' };
    }
    if (!ctx.dir) openStore(ctx, true);
    const tx = prepare(ctx, args, activeProposal, disk, turns);
    return publish(ctx, tx, args.beforeRenameHook);
  });
}

function undo(ctx, tx, touched, conflict = false) {
  rollbackOwnWrites(ctx, tx, touched);
  const restored = sameHashes(readDisk(ctx.project, tx.archetype).hashes, tx.beforeHashes);
  mark(ctx, tx, restored && !conflict ? 'rolled_back' : 'conflict_preserved');
  return external();
}

function publish(ctx, tx, beforeRenameHook) {
  const expectedHashes = { ...tx.beforeHashes };
  const touched = [];
  const keys = tx.vault ? targetKeys(tx.archetype).filter(k => tx.beforeHashes[k] !== tx.afterHashes[k]) :
    Object.keys(tx.afterFiles);
  try {
    for (const [i, key] of keys.entries()) {
      beforeRenameHook?.(key, i);
      if (!sameHashes(readDisk(ctx.project, tx.archetype).hashes, expectedHashes)) return undo(ctx, tx, touched, true);
      touched.push(key);
      writeOrRemove(ctx, tx, key, tx.afterFiles);
      expectedHashes[key] = tx.afterHashes[key];
    }
    const after = readDisk(ctx.project, tx.archetype);
    if (!sameHashes(after.hashes, tx.afterHashes)) return undo(ctx, tx, touched, true);
    if (tx.vault) {
      if (!after.utf8 || after.files['AGENTS.md'] !== tx.afterFiles['AGENTS.md']) throw Error('镜像回读失败');
      vault.finishSnapshot(ctx, tx);
    }
  } catch (err) {
    if (tx.vault || typeof err?.code === 'string') {
      try { undo(ctx, tx, touched); } catch (rollbackError) {
        throw new AggregateError([err, rollbackError], '回滚未完成，已保留 WAL 供恢复');
      }
    }
    throw err;
  }
  // The commit decision precedes receipt delivery. A failed delivery is replayed, never re-applied.
  mark(ctx, tx, 'committed');
  return tx.receipt;
}

const plainObject = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

function normalizeArchiveFiles(files, archetype) {
  const rich = archetype === 'rich_tri_v2', record = files?.['record.md'];
  if (!plainObject(files) || (!rich && archetype !== 'classic_dual') ||
      Reflect.ownKeys(files).some(k => !targetKeys(archetype).includes(k)) ||
      !Object.hasOwn(files, 'record.md') || typeof record !== 'string' || !record.trim() ||
      Buffer.from(record).toString('utf8') !== record) throw Error('档案文件集合或剧情记录无效');
  const normalized = { 'record.md': normalizeLineEndings(record) };
  if (Buffer.byteLength(normalized['record.md']) > fileLimit('record.md')) throw Error('剧情记录超过读取上限');
  let version = classicVersion(normalized['record.md']);
  if (rich) {
    for (const key of ['state.json', 'cast_memory.json']) {
      if (key === 'cast_memory.json' && !Object.hasOwn(files, key)) continue;
      if (typeof files[key] !== 'string') throw Error('档案 JSON 缺失');
      let data;
      try { data = JSON.parse(files[key]); } catch { throw Error('档案 JSON 格式错误'); }
      if (!plainObject(data)) throw Error('档案 JSON 必须为对象');
      if (key === 'state.json') {
        version = data.state_version;
        if (!Number.isSafeInteger(data.stage) || data.stage < 0 || data.stage > 7) throw Error('关系阶段无效');
      } else if (!plainObject(data.actors)) throw Error('配角记忆缺少 actors 对象');
      const json = JSON.stringify(data, null, 2);
      normalized[key] = normalizeLineEndings(files[key]) === json + '\n' ? json + '\n' : json;
      if (Buffer.byteLength(normalized[key]) > fileLimit(key)) throw Error('档案 JSON 超过读取上限');
    }
  }
  if (!Number.isSafeInteger(version) || version < 0) throw Error('档案版本无效');
  return { files: normalized, newVersion: version };
}

async function commitDirectArchiveFiles(args) {
  const ctx = context(args);
  const { opId, expectedBaseRev, metadata = {}, sourceDevice = 'mac_merge' } = args;
  let normalized;
  try {
    if (typeof opId !== 'string' || !opId.trim() || typeof expectedBaseRev !== 'string' ||
        !/^sha256:[0-9a-f]{64}$/.test(expectedBaseRev)) throw Error('操作 ID 或基线版本无效');
    if (plainObject(args.targetFiles) && layoutOf(args.targetFiles) !== 'legacy_v1') return unsupported();
    normalized = normalizeArchiveFiles(args.targetFiles, args.archetype);
  } catch (err) {
    if (err.code === 'UNSUPPORTED_ARCHIVE_LAYOUT') return unsupported();
    return { ok: false, errorCode: 'MALFORMED_ARCHIVE_FILES', error: err.message };
  }
  const newRev = canonicalRev(normalized.files);
  const proposalHash = 'sha256:' + hash(JSON.stringify(['direct', expectedBaseRev, newRev, metadata.forkId ?? '']));
  const proposal = { ...normalized, baseRev: expectedBaseRev, newRev, opId, proposalHash,
    saveId: 'sv_' + hash(JSON.stringify([ctx.bookId, opId, proposalHash])).slice(0, 16), envelope: metadata.envelope || null };
  return underLock(ctx, args, () => {
    openStore(ctx);
    if (ctx.dir) {
      const replay = prior => prior.proposalHash === proposalHash ? { ...prior, replayed: true } : { ok: false, errorCode: 'OP_ID_CONFLICT' };
      const prior = readJson(ledgerPath(ctx, opId));
      if (prior) return replay(prior);
      const recovered = scanWal(ctx);
      const restored = readJson(ledgerPath(ctx, opId));
      if (restored) return replay(restored);
      if (recovered.some(r => r.status === 'conflict_preserved')) return external();
    }
    if (!supportsLegacyArchive(ctx.project)) return unsupported();
    const disk = readDisk(ctx.project, args.archetype);
    if (!disk.utf8 || canonicalRev(disk.files) !== expectedBaseRev) return external();
    if (disk.hashes['cast_memory.json'] != null && !Object.hasOwn(normalized.files, 'cast_memory.json')) {
      return { ok: false, errorCode: 'DISALLOWED_OP_OR_FIELD', error: '禁止在合并中移除既有的配角记忆文件' };
    }
    if (!ctx.dir) openStore(ctx, true);
    const directReceipt = { coversUpToMsgId: metadata.coversUpToMsgId || '', sourceDevice,
      ...(metadata.forkId ? { resolvedForkId: metadata.forkId, resolutionAction: metadata.action } : {}) };
    const tx = prepare(ctx, args, proposal, disk, metadata.coveredTurns || [], directReceipt);
    return publish(ctx, tx, args.beforeRenameHook);
  });
}

function checkPending(ctx) {
  openStore(ctx);
  if (!ctx.dir) return;
  for (const name of fs.readdirSync(ctx.dir)) {
    if (!/^[0-9a-f]{32}\.json$/.test(name) || fs.existsSync(path.join(ctx.dir, 'history', name))) continue;
    const wal = readJson(path.join(ctx.dir, name));
    if (['prepared', 'committed'].includes(wal?.status)) throw Error('请先恢复未完成的事务');
  }
}

async function preserveBaseline(args) {
  const ctx = vaultContext(args);
  const hadLocks = stateDirectory(ctx.stateDir, ctx.project, ['archive-locks'], false);
  try {
    return await underLock(ctx, args, () => {
      vault.assertBinding(ctx);
      checkPending(ctx);
      return vault.preserve(ctx, args);
    });
  } finally {
    if (!hadLocks) {
      const dir = stateDirectory(ctx.stateDir, ctx.project, ['archive-locks'], false);
      if (dir) {
        try { fs.rmdirSync(dir); } catch (err) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
        }
      }
    }
  }
}

// Read-only checks never repair a WAL, acquire a writing lease, or create a state directory.
function verifyArchive(args) {
  const ctx = vaultContext(args);
  checkPending(ctx);
  const result = vault.verify(ctx, args);
  checkPending(ctx);
  return result;
}

async function transactArchive(args, restore) {
  args = { ...args, files: structuredClone(args.files), coveredRange: structuredClone(args.coveredRange),
    beforeHashes: structuredClone(args.beforeHashes), sceneMap: structuredClone(args.sceneMap),
    sceneSource: structuredClone(args.sceneSource) };
  const ctx = vaultContext(args);
  const request = vault.requestIdentity(ctx, args, restore);
  function apply() {
    vault.assertBinding(ctx);
    if (args.checkOnly) checkPending(ctx);
    else {
      openStore(ctx);
      if (ctx.dir) {
        const recovered = scanWal(ctx);
        const prior = readJson(ledgerPath(ctx, request.opId));
        if (prior) return vault.replay(ctx, request, prior);
        if (recovered.some(r => r.status === 'conflict_preserved')) return external();
      }
    }
    const disk = readDisk(ctx.project, 'layered_v2');
    if (args.beforeHashes && !sameHashes(disk.hashes, args.beforeHashes)) return external();
    const proposal = vault.makeProposal(ctx, request, args, disk, restore);
    if (!proposal.ok) return proposal;
    if (args.checkOnly) {
      const { snapshot, warnings, archiveLayout } = proposal.details;
      return { ok: true, checkOnly: true, newRev: proposal.newRev, snapshot, warnings, archiveLayout };
    }
    if (!ctx.dir) openStore(ctx, true);
    const { coveredRange } = request;
    const tx = prepare(ctx, { ...args, archetype: 'layered_v2' }, proposal, disk, [], {
      ...proposal.details, manifestSha256: proposal.vault.manifestSha256, coversUpToMsgId: coveredRange?.coversUpToMsgId ?? '',
      ...(coveredRange ? { coveredRange, coveredTurnRefs: coveredRange.coveredTurnRefs ?? [] } : {})
    });
    return publish(ctx, tx, args.beforeRenameHook);
  }
  return args.checkOnly ? apply() : underLock(ctx, args, apply);
}

const commitLayeredArchive = args => transactArchive(args, false);
const restoreVaultSnapshot = args => transactArchive(args, true);

module.exports = { commitArchiveProposal, commitDirectArchiveFiles, recoverPendingTransactions, readRecoveredArchive,
  preserveBaseline, verifyArchive, commitLayeredArchive, restoreVaultSnapshot, recoverArchive };
