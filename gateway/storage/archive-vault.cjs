'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { syncDir, writeAtomicJson, readJson } = require('./book-registry.cjs');
const { names, readDisk, sameHashes, hash, layeredKeys, marker, mirrorHeader, layoutOf,
  filePath, validateArchive, validateStoredArchive, cleanDirs } = require('./archive-files.cjs');
const { canonicalRevForLayout } = require('../services/save-core.cjs');
const { validateSceneMap, composeScenes, assertSceneCorrection } = require('../services/archive-scenes.cjs');
const { manifestName, branchPattern, versionName, revisionName, baselineId, preservationOp, manifestHash, context, vaultContext,
  assertBinding, assertGeneration, readHead, snapshotPath, cleanStaging, describe, readManifest, snapshotReceipt, confirmationPending,
  inspectSnapshot, committedSnapshot, inspectHead, versions, preservedRoot, assertNoLostHead } = require('./archive-snapshots.cjs');
const { inspectLineage, sourceIdentity, validateVolumeEdge, nextVolume } = require('./archive-volumes.cjs');

function planSnapshot(ctx, files, branchId, meta) {
  const { identity, warnings } = describe(files, validateArchive);
  const last = versions(ctx, branchId, identity.storyVersion)[0]?.number ?? 0;
  const layoutRevision = last + 1;
  if (!Number.isSafeInteger(layoutRevision)) throw Error('底本修订序号异常');
  const snapshot = [branchId, versionName(identity.storyVersion),
    revisionName(layoutRevision, identity.files['record.md'].sha256)].join('/');
  const manifest = { schemaVersion: 1, bookId: ctx.bookId, branchId, layoutRevision, ...identity,
    parentSnapshot: meta.parentSnapshot, opId: meta.opId, saveId: null,
    coveredRange: meta.coveredRange ?? null, createdAtMs: Date.now(),
    ...(meta.chronicleVolume && { chronicleVolume: meta.chronicleVolume }),
    ...(meta.parentReceiptSha256 && { parentReceiptSha256: meta.parentReceiptSha256 }),
    ...(meta.sceneMap !== undefined ? { sceneMap: meta.sceneMap } : {}) };
  if (meta.saveId) finalizeManifest(manifest, meta.saveId);
  validateSceneMap(files, meta.sceneMap);
  return { snapshot, manifest, warnings, stagingId: crypto.randomBytes(16).toString('hex') };
}

// saveId depends on the effective proposal. Check the final combined bytes,
// including volume metadata, scene map and coverage, before any WAL write.
function finalizeManifest(manifest, saveId, phone = false) {
  manifest.saveId = saveId;
  if (Buffer.byteLength(JSON.stringify(manifest)) > 256 * 1024) {
    throw Object.assign(Error('底本清单过大'), { invalidCandidate: phone });
  }
}

// Publish the directory only after every source and the manifest have round-tripped.
// A recovered WAL may recognize the very same publication, never replace another one.
function publishSnapshot(ctx, plan, files) {
  const { snapshot, manifest } = plan;
  if (snapshotPath(ctx, snapshot)) {
    if (isDeepStrictEqual(inspectSnapshot(ctx, snapshot).manifest, manifest)) return;
    throw Error('不可覆盖既有底本');
  }
  const folder = snapshotPath(ctx, snapshot.split('/').slice(0, 2).join('/'), true);
  if (!/^[a-f0-9]{32}$/.test(plan.stagingId)) throw Error('底本暂存标识无效');
  const pending = path.join(folder, '.snapshot-' + plan.stagingId);
  // If a process died halfway through sealing, rebuild only its private WAL staging directory.
  fs.rmSync(pending, { recursive: true, force: true });
  fs.mkdirSync(pending, { mode: 0o700 });
  try {
    for (const [key, value] of Object.entries(files)) {
      const file = filePath(pending, key, true);
      const fd = fs.openSync(file, 'wx', 0o400);
      try {
        fs.writeFileSync(fd, value, 'utf8');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      syncDir(path.dirname(file));
    }
    const file = path.join(pending, manifestName);
    writeAtomicJson(file, manifest);
    fs.chmodSync(file, 0o400);
    syncDir(pending);
    const staged = inspectSnapshot(ctx, snapshot, pending);
    if (!isDeepStrictEqual(staged.manifest, manifest) || !isDeepStrictEqual(staged.files, files)) {
      throw Error('底本回读内容不一致');
    }
    if (snapshotPath(ctx, snapshot)) throw Error('不可覆盖既有底本');
    fs.renameSync(pending, path.join(folder, path.basename(snapshot)));
    syncDir(folder);
  } finally {
    fs.rmSync(pending, { recursive: true, force: true });
  }
}

function result(item) {
  const { manifest, snapshot } = item;
  return { ok: true, snapshot, newVersion: manifest.storyVersion, layoutRevision: manifest.layoutRevision,
    newRev: manifest.canonicalRev, archiveLayout: manifest.archiveLayout, warnings: item.warnings ?? [] };
}

function preserve(ctx, args) {
  const branch = args.branchId ?? 'main';
  const disk = readDisk(ctx.project, 'layered_v2');
  if (!disk.utf8) throw Error('现行档案编码无效');
  if (args.expectedHashes && !Object.entries(args.expectedHashes).every(([key, sha]) => disk.hashes[key] === sha)) {
    throw Error('正式基线已变化，停止保全');
  }
  if (typeof branch !== 'string' || !branchPattern.test(branch)) throw Error('保全分支无效');
  const head = readHead(ctx);
  if (head) assertGeneration(ctx, head);
  const existing = head ? currentSnapshot(ctx, branch, disk, head, true) : preservedRoot(ctx, branch, disk, { allowNew: true });
  if (args.coveredRange != null) throw Error('保全底本不能授予剧情覆盖范围');
  if (existing) {
    if (args.expectedSnapshot && existing.snapshot !== args.expectedSnapshot) throw Error('已保全底本与预期不符');
    return { ...result(existing), replayed: true };
  }
  if (head) throw Error('有 HEAD 时禁止另建无回执保全底本');
  const defaultOp = preservationOp(disk.hashes), opId = args.opId ?? defaultOp;
  const saveId = baselineId(ctx, branch, opId);
  const plan = planSnapshot(ctx, disk.files, branch, { opId, saveId, parentSnapshot: null, coveredRange: args.coveredRange });
  if (plan.manifest.layoutRevision > 1 && opId !== defaultOp) throw Error('再次保全须使用原始字节对应的默认操作标识');
  if (snapshotReceipt(ctx, plan.snapshot, plan.manifest)) throw Error('保全底本不能使用已有事务回执');
  if (args.expectedSnapshot && plan.snapshot !== args.expectedSnapshot) throw Error('底本目标与预期不符');
  if (!sameHashes(readDisk(ctx.project, 'layered_v2').hashes, disk.hashes)) throw Error('采集期间档案发生变化');
  publishSnapshot(ctx, plan, disk.files);
  return { ...result(plan), replayed: false };
}

// An explicit target may differ from the current disk during restore. With no
// HEAD, validate its siblings against the target's bytes, not the live files.
function explicitTarget(ctx, snapshot, head, inFlight) {
  const item = committedSnapshot(ctx, snapshot);
  if (!head && preservedRoot(ctx, item.manifest.branchId, item, { inFlight })?.snapshot !== snapshot) {
    throw Error('无 HEAD 时无法确认目标保全底本');
  }
  return item;
}

function verify(ctx, args) {
  const head = readHead(ctx);
  const disk = readDisk(ctx.project, 'layered_v2');
  if (!disk.utf8) throw Error('现行档案编码无效');
  const { identity, warnings } = describe(disk.files, validateStoredArchive);
  assertGeneration(ctx, head);
  if (args.snapshot) {
    const current = head?.snapshot === args.snapshot;
    const saved = current ? inspectHead(ctx, head) : explicitTarget(ctx, args.snapshot, head);
    // Equal five-key revisions can belong to different volume chains after a restore.
    if (!current && (saved.manifest.chronicleVolume || head && inspectHead(ctx, head).manifest.chronicleVolume)) {
      throw Error('指定分卷底本不属于当前 HEAD，请先显式恢复目标底本');
    }
    if (args.branchId && saved.manifest.branchId !== args.branchId) throw Error('指定底本分支不符');
    inspectLineage(ctx, saved);
    if (!sameHashes(saved.hashes, disk.hashes)) throw Error('磁盘与指定底本字节不一致');
  }
  if (!sameHashes(disk.hashes, readDisk(ctx.project, 'layered_v2').hashes)) throw Error('校验时存档已变化');
  if (!isDeepStrictEqual(head, readHead(ctx))) throw Error('校验期间 HEAD 指针已变化');
  return { ok: true, ...identity, snapshot: args.snapshot ?? null, newRev: identity.canonicalRev, warnings };
}

function requestIdentity(ctx, args, restore) {
  const { opId, baseRev, branchId = 'main', layout = 'layered_v2', coveredRange = null } = args;
  if (typeof opId !== 'string' || !opId.trim() || opId.length > 256 ||
      typeof baseRev !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(baseRev) ||
      typeof branchId !== 'string' || !branchPattern.test(branchId)) throw Error('操作 ID、分支或基线修订无效');
  if (args.chronicleVolume !== undefined) throw Error('卷信息只能由网关推导');
  let input;
  if (restore) {
    if (typeof args.snapshot !== 'string' || !args.snapshot.startsWith(branchId + '/')) throw Error('恢复底本与分支不符');
    input = ['restore', args.snapshot];
  } else {
    const files = args.files;
    if (!files || typeof files !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(files)) ||
        Reflect.ownKeys(files).some(key => !layeredKeys.includes(key) || typeof files[key] !== 'string') ||
        !Object.hasOwn(files, 'record.md') || !Object.hasOwn(files, 'state.json')) throw Error('候选文件集合无效');
    input = ['seal', layout, layeredKeys.map(key => files[key] ?? null), coveredRange];
    if (args.sceneMap !== undefined) input.push(args.sceneMap);
    if (args.sceneSource !== undefined) {
      if (layout !== 'layered_v2' || args.sceneMap !== undefined || !args.beforeHashes ||
          args.sourceDevice !== 'phone_official' || !Array.isArray(coveredRange?.coveredTurnRefs)) {
        throw Error('手机增量缺少可信来源或原盘字节');
      }
      input.push(['scene', args.sceneSource, args.beforeHashes]);
    }
  }
  const requestHash = 'sha256:' + hash(JSON.stringify([ctx.bookId, branchId, baseRev, input]));
  return { opId, baseRev, requestHash, branchId, coveredRange };
}

// A detached legacy/desktop revision is still allowed before the first turn.
// A volume or phone request can never silently detach or move across branches.
function currentSnapshot(ctx, branch, disk, head, strict, frozenIndexes, layout) {
  if (!head) return preservedRoot(ctx, branch, disk);
  const item = inspectHead(ctx, head);
  const pending = inspectLineage(ctx, item, { frozenIndexes });
  if (strict || item.manifest.chronicleVolume) {
    if (!head.snapshot.startsWith(branch + '/')) throw Error('当前底本属于其他分支');
    if (!sameHashes(item.hashes, disk.hashes)) throw Error('正式盘面字节与当前底本不一致');
  }
  if (!head.snapshot.startsWith(branch + '/') || !sameHashes(item.hashes, disk.hashes)) return null;
  if (pending && layout === 'layered_v2') throw Error('当前底本尚未确认，请先在原会话确认或还原已确认底本');
  return item;
}

// Keep request identity independent of the live HEAD. The effective proposal
// also binds the actual source, generation, raw hashes and complete destination.
function sealedIdentity(bookId, opId, requestHash, beforeHashes, vault) {
  const { previousHead, source, snapshot, generation, plan, manifestSha256 } = vault;
  const destination = plan ? { ...plan.manifest, saveId: null } : manifestSha256;
  const proposalHash = 'sha256:' + hash(JSON.stringify([
    requestHash, previousHead, source, beforeHashes, snapshot, generation, destination
  ]));
  const saveId = 'sv_' + hash(JSON.stringify([bookId, opId, proposalHash])).slice(0, 16);
  return { proposalHash, saveId };
}

function sealFiles(args, disk, parent, frozenIndexes) {
  const agents = disk.files['AGENTS.md'], header = mirrorHeader(agents);
  const baseSceneMap = parent?.manifest.sceneMap;
  const layout = args.layout ?? 'layered_v2';
  let files = { ...args.files }, sceneMap = args.sceneMap, turned = false;
  if (args.sceneSource !== undefined) {
    if (args.coveredRange.coveredTurnRefs.length) {
      ({ files, sceneMap, turned } = composeScenes({ baseFiles: disk.files, candidateFiles: files,
        coveredRange: args.coveredRange, baseSceneMap, frozenIndexes }));
    } else {
      assertSceneCorrection(disk.files, files, baseSceneMap);
      sceneMap = baseSceneMap;
    }
  } else {
    for (const key of ['cast_memory.json', 'chronicle_index.md']) {
      if (Object.hasOwn(disk.files, key) && !Object.hasOwn(files, key)) files[key] = disk.files[key];
    }
    if (parent?.manifest.chronicleVolume && files['chronicle_index.md'] !== disk.files['chronicle_index.md']) {
      throw Error('分卷后不能手动改写编年史 INDEX，请使用底本恢复');
    }
    const unchanged = ['near.md', 'chronicle_index.md'].every(key => files[key] === disk.files[key]);
    if (sceneMap === undefined && unchanged) sceneMap = baseSceneMap;
  }
  if (agents !== undefined) files['AGENTS.md'] = header === null ? agents : header + files['record.md'];
  const { storyVersion } = validateArchive(files, layout);
  if (storyVersion < JSON.parse(disk.files['state.json']).state_version) throw Error('版本回退须使用底本恢复');
  const chronicleVolume = turned ? nextVolume(parent) : parent?.manifest.chronicleVolume;
  return { files, sceneMap, chronicleVolume };
}

function makeProposal(ctx, request, args, disk, restore) {
  const { branchId, baseRev } = request;
  // Reject an ID collision while examining the source, before a WAL or a
  // receipt with that ID could make the selected preservation unreadable.
  ctx = { ...ctx, proposedOpId: request.opId };
  const oldLayout = layoutOf(disk.files);
  if (!disk.utf8 || canonicalRevForLayout(disk.files, oldLayout) !== baseRev) {
    return { ok: false, errorCode: 'EXTERNAL_CONFLICT' };
  }
  const previousHead = readHead(ctx);
  if (previousHead || restore) assertGeneration(ctx, previousHead);
  const generation = (previousHead?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation)) throw Error('底本代次异常');
  let files, plan, snapshot, manifest, source;
  if (restore) {
    snapshot = args.snapshot;
    const target = explicitTarget(ctx, snapshot, previousHead);
    inspectLineage(ctx, target);
    ({ files, manifest } = target);
    const agents = disk.files['AGENTS.md'];
    if (agents !== undefined && !agents.includes(marker) && files['AGENTS.md'] !== agents) {
      throw Error('禁止覆盖自定义 AGENTS.md');
    }
  } else {
    if (oldLayout === 'layered_v2' && args.layout === 'legacy_v1') throw Error('仅可通过底本还原原布局');
    const phone = args.sceneSource !== undefined, frozenIndexes = [];
    const parent = currentSnapshot(ctx, branchId, disk, previousHead, phone, phone ? frozenIndexes : undefined, args.layout ?? 'layered_v2');
    source = sourceIdentity(previousHead, parent);
    if (phone && !isDeepStrictEqual(source, args.sceneSource)) throw Error('手机存档来源底本或代次已变化，已保留候选');
    const parentReceiptSha256 = args.layout !== 'legacy_v1' && parent?.receipt?.coveragePending === false
      ? hash(JSON.stringify(parent.receipt)) : undefined;
    try {
      const sealed = sealFiles(args, disk, parent, frozenIndexes);
      files = sealed.files;
      plan = planSnapshot(ctx, files, branchId, { ...request,
        parentSnapshot: source.snapshot, parentReceiptSha256, sceneMap: sealed.sceneMap, chronicleVolume: sealed.chronicleVolume });
      snapshot = plan.snapshot;
      manifest = plan.manifest;
      validateVolumeEdge(manifest, parent, disk.files['chronicle_index.md']);
    } catch (err) {
      if (!phone || err.code === 'BASELINE_REQUIRED') throw err;
      const message = err instanceof SyntaxError ? '候选 JSON 格式无效' : err.message;
      throw Object.assign(Error(message), { invalidCandidate: true });
    }
  }
  const warnings = plan ? plan.warnings : validateStoredArchive(files, manifest.archiveLayout).warnings;
  const vault = { snapshot, generation, previousHead, ...(plan ? { source, plan } : { manifestSha256: manifestHash(manifest) }) };
  const ids = sealedIdentity(ctx.bookId, request.opId, request.requestHash, disk.hashes, vault);
  if (plan) {
    finalizeManifest(manifest, ids.saveId, args.sceneSource !== undefined);
    vault.manifestSha256 = manifestHash(manifest);
  }
  return { ...request, ...ids, ok: true, files, vault, envelope: null, newVersion: manifest.storyVersion,
    newRev: manifest.canonicalRev, details: { snapshot, warnings, archiveLayout: manifest.archiveLayout,
      requestHash: request.requestHash, generation,
      ...(manifest.chronicleVolume && { volumeSha256: manifestHash(manifest.chronicleVolume) }),
      ...(plan && { parentSnapshot: source.snapshot }) } };
}

function checkSnapshotPlan(tx) {
  const { plan, snapshot, generation, manifestSha256, source, previousHead } = tx.vault;
  const { receipt, bookId, opId, saveId, proposalHash } = tx;
  const invalid = () => { throw Error('底本计划与事务不一致'); };
  if (manifestSha256 !== receipt.manifestSha256 || snapshot !== receipt.snapshot || receipt.bookId !== bookId ||
      receipt.opId !== opId || receipt.saveId !== saveId || receipt.proposalHash !== proposalHash ||
      !Number.isSafeInteger(generation) || generation < 1) invalid();
  if (plan) {
    const m = plan.manifest;
    if (plan.snapshot !== snapshot || m.bookId !== bookId || m.opId !== opId || m.saveId !== saveId ||
        m.chronicleVolume !== undefined && receipt.volumeSha256 !== manifestHash(m.chronicleVolume) ||
        m.canonicalRev !== receipt.newRev || m.storyVersion !== receipt.newVersion ||
        !isDeepStrictEqual(m.coveredRange ?? null, receipt.coveredRange ?? null) ||
        (manifestSha256 !== undefined || m.sceneMap !== undefined || m.chronicleVolume !== undefined) &&
          manifestHash(m) !== manifestSha256 || Buffer.byteLength(JSON.stringify(m)) > 256 * 1024) invalid();
    validateSceneMap(tx.afterFiles, m.sceneMap);
  }
  if (previousHead === undefined && !source && !receipt.requestHash && !plan?.manifest.chronicleVolume) return;
  if (previousHead === undefined || generation !== (previousHead?.generation ?? 0) + 1 ||
      receipt.generation !== generation || receipt.txId !== tx.txId || !/^sha256:[0-9a-f]{64}$/.test(receipt.requestHash) ||
      !/^[0-9a-f]{64}$/.test(manifestSha256) ||
      plan && (!source || source.snapshot !== plan.manifest.parentSnapshot || source.snapshot !== receipt.parentSnapshot) ||
      !plan && source !== undefined) invalid();
  const ids = sealedIdentity(bookId, opId, receipt.requestHash, tx.beforeHashes, tx.vault);
  if (ids.proposalHash !== proposalHash || ids.saveId !== saveId) invalid();
  for (const [files, hashes] of [[tx.beforeFiles, tx.beforeHashes], [tx.afterFiles, tx.afterHashes]]) {
    if (Object.keys(hashes).length !== Object.keys(names).length || Object.keys(files).some(k => !Object.hasOwn(names, k))) invalid();
    for (const k of Object.keys(names)) {
      if ((Object.hasOwn(files, k) ? hash(files[k]) : null) !== hashes[k]) invalid();
    }
  }
}

function assertHead(ctx, tx) {
  const current = readHead(ctx), { snapshot, generation, manifestSha256, previousHead } = tx.vault;
  if (current?.txId === tx.txId && current.snapshot === snapshot && current.generation === generation &&
      current.manifestSha256 === manifestSha256 && (previousHead === undefined || current.opId === tx.opId)) return true;
  // With older WALs the only available fence is the immediately preceding generation.
  if (previousHead === undefined ? generation !== (current?.generation ?? 0) + 1 : !isDeepStrictEqual(current, previousHead)) {
    throw Error('事务来源与当前 HEAD 指针或代次不符');
  }
  return false;
}

function checkParent(ctx, tx, recovery) {
  ctx = { ...ctx, proposedOpId: tx.opId };
  const { plan, previousHead, source } = tx.vault;
  if (!plan) {
    const target = previousHead === null ? explicitTarget(ctx, tx.vault.snapshot, previousHead, tx.opId) :
      committedSnapshot(ctx, tx.vault.snapshot);
    inspectLineage(ctx, target);
    if (!sameHashes(target.hashes, tx.afterHashes) ||
        tx.vault.manifestSha256 !== undefined && manifestHash(target.manifest) !== tx.vault.manifestSha256) {
      throw Error('恢复底本与事务不一致');
    }
    return;
  }
  const m = plan.manifest;
  let parent = null;
  if (m.parentSnapshot !== null) {
    parent = previousHead ? inspectHead(ctx, previousHead) : committedSnapshot(ctx, m.parentSnapshot);
    if (parent.snapshot !== m.parentSnapshot || parent.manifest.branchId !== m.branchId ||
        parent.manifest.canonicalRev !== tx.receipt.parentRev || !sameHashes(parent.hashes, tx.beforeHashes) ||
        previousHead === null && parent.receipt) throw Error('事务原盘与直接父底本字节不符');
    const pending = recovery ? inspectLineage(ctx, parent) : parent.receipt && confirmationPending(ctx, parent.receipt);
    if ((pending && m.archiveLayout === 'layered_v2') || (m.parentReceiptSha256 && hash(JSON.stringify(parent.receipt)) !== m.parentReceiptSha256)) {
      throw Error('父底本确认回执与事务不符');
    }
  }
  if (source && !isDeepStrictEqual(sourceIdentity(previousHead, parent), source)) throw Error('父底本卷信息已变更');
  validateVolumeEdge(m, parent, tx.beforeFiles['chronicle_index.md']);
}

function checkPrepared(ctx, tx) {
  checkSnapshotPlan(tx);
  assertHead(ctx, tx);
}

function finishSnapshot(ctx, tx, recovery = false) {
  checkPrepared(ctx, tx);
  const { plan, snapshot } = tx.vault;
  checkParent(ctx, tx, recovery);
  if (plan) publishSnapshot(ctx, plan, tx.afterFiles);
  const saved = inspectSnapshot(ctx, snapshot);
  if (!sameHashes(saved.hashes, tx.afterHashes) ||
      tx.vault.manifestSha256 !== undefined && manifestHash(saved.manifest) !== tx.vault.manifestSha256) {
    throw Error('底本与事务不一致');
  }
  if (!plan) {
    // Restore (including WAL roll-forward) can remove optional files. Only prune their empty ancestors.
    const parents = [];
    for (const key of layeredKeys) {
      if (!tx.beforeHashes[key] || tx.afterHashes[key] !== null) continue;
      for (let dir = path.dirname(names[key]); dir !== '.'; dir = path.dirname(dir)) parents.push(dir);
    }
    cleanDirs(ctx.project, parents);
  }
}

// History is written last. Once present, its WAL has no authority to publish
// HEAD again, even if that pointer goes missing or is restored to older bytes.
function checkDelivery(ctx, tx, delivered) {
  const current = readHead(ctx);
  if (current && current.generation > tx.vault.generation) return false;
  if (delivered) {
    if (!current || current.generation !== tx.vault.generation || !assertHead(ctx, tx)) {
      throw Error('HEAD 指针缺失或落后于已完成的事务代次');
    }
    return false;
  }
  checkSnapshotPlan(tx);
  const inFlight = assertHead(ctx, tx) ? undefined : tx.opId;
  assertGeneration(ctx, current, inFlight);
  checkParent(inFlight ? { ...ctx, inFlight } : ctx, tx, true);
  const saved = inspectSnapshot(ctx, tx.vault.snapshot);
  if (!sameHashes(saved.hashes, tx.afterHashes) ||
      tx.vault.manifestSha256 !== undefined && manifestHash(saved.manifest) !== tx.vault.manifestSha256) {
    throw Error('已提交底本与事务不一致');
  }
  return true;
}

function publishHead(ctx, tx) {
  const { snapshot, generation, manifestSha256, previousHead } = tx.vault;
  if (assertHead(ctx, tx)) return;
  writeAtomicJson(path.join(ctx.dir, 'vault-head.json'), { snapshot, generation, txId: tx.txId, manifestSha256,
    ...(previousHead !== undefined && { opId: tx.opId }) });
}

// A retry is evidence of an earlier operation, never a new save or a
// request to re-select that branch. Validate its own immutable destination.
function replay(ctx, request, prior) {
  if ((prior.requestHash ?? prior.proposalHash) !== request.requestHash) return { ok: false, errorCode: 'OP_ID_CONFLICT' };
  if (prior.requestHash !== undefined) {
    if (!/^[a-f0-9]{32}$/.test(prior.txId)) throw Error('重放事务身份无效');
    const tx = readJson(path.join(ctx.dir, prior.txId + '.json'));
    if (tx?.status !== 'committed' || tx.bookId !== ctx.bookId || tx.opId !== request.opId || tx.txId !== prior.txId) {
      throw Error('重放回执与事务不符');
    }
    checkSnapshotPlan(tx);
    checkReceipt(tx, prior);
    const item = committedSnapshot(ctx, prior.snapshot);
    if (manifestHash(item.manifest) !== prior.manifestSha256 || !sameHashes(item.hashes, tx.afterHashes)) {
      throw Error('重放底本与事务不符');
    }
    inspectLineage(ctx, item);
  }
  return { ...prior, replayed: true };
}

function checkReceipt(tx, saved) {
  const expected = tx.receipt.coveragePending && saved.coveragePending === false
    ? { ...tx.receipt, coveragePending: false } : tx.receipt;
  if (!isDeepStrictEqual(expected, saved)) throw Error('提交回执与 WAL 不一致');
}

function recoverHead(ctx) {
  const head = readHead(ctx);
  if (!head) return assertNoLostHead(ctx);
  inspectLineage(ctx, inspectHead(ctx, head));
}

module.exports = { context, vaultContext, preserve, verify, requestIdentity, makeProposal, finishSnapshot, publishHead,
  cleanStaging, branchPattern, readHead, inspectHead, readManifest, snapshotReceipt, checkSnapshotPlan, confirmationPending,
  assertBinding, recoverHead, checkPrepared, checkDelivery, checkReceipt, replay };
