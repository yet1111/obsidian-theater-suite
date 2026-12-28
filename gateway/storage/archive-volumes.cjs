'use strict';

const { isDeepStrictEqual } = require('node:util');
const { introduction } = require('../services/archive-scenes.cjs');
const { hash, filePath, readSource, fileLimit, volumeLimit } = require('./archive-files.cjs');
const { snapshotPath, readManifest, manifestHash, snapshotReceipt, confirmationPending, inspectSnapshot } =
  require('./archive-snapshots.cjs');

const key = 'chronicle_index.md';
const headerBytes = Buffer.byteLength(introduction);
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const invalid = () => { throw Error('编年史卷链、父底本或原文校验失败'); };

function sourceIdentity(head, parent) {
  return { snapshot: parent?.snapshot ?? null, generation: head?.generation ?? 0, txId: head?.txId ?? null,
    manifestSha256: parent ? manifestHash(parent.manifest) : null,
    chronicleVolume: parent?.manifest.chronicleVolume ?? null };
}

function baselineRequired() {
  return Object.assign(Error('编年史翻卷需要已验真的直接父底本，请先运行 preserve-baseline'), { code: 'BASELINE_REQUIRED' });
}

function nextVolume(parent) {
  if (!parent) throw baselineRequired();
  const index = parent.manifest.files[key];
  const volumeNumber = (parent.manifest.chronicleVolume?.volumeNumber ?? 1) + 1;
  if (!Number.isSafeInteger(volumeNumber) || !index?.bytes) invalid();
  return { schemaVersion: 1, volumeNumber, prevVolumeSnapshot: parent.snapshot,
    prevVolumeIndexSha256: index.sha256, prevVolumeBytes: index.bytes };
}

function validateVolume(manifest) {
  const v = manifest.chronicleVolume;
  if (v === undefined) return;
  if (v?.schemaVersion !== 1 || Object.keys(v).length !== 5 || !Number.isSafeInteger(v.volumeNumber) ||
      v.volumeNumber < 2 || !Number.isSafeInteger(v.prevVolumeBytes) || v.prevVolumeBytes < 1 ||
      v.prevVolumeBytes > fileLimit(key) || !sha(v.prevVolumeIndexSha256) || typeof v.prevVolumeSnapshot !== 'string' ||
      !v.prevVolumeSnapshot.startsWith(manifest.branchId + '/') || !manifest.parentSnapshot ||
      manifest.archiveLayout !== 'layered_v2' || !manifest.files[key]?.bytes || !sha(manifest.files[key].sha256)) invalid();
}

// The first transition freezes exactly the parent's INDEX. Within a volume an
// INDEX can only grow by a gateway-packed suffix; desktop near edits may drop the map.
function validateVolumeEdge(child, parent, priorText) {
  validateVolume(child);
  const volume = child.chronicleVolume, before = parent?.manifest.chronicleVolume;
  if (!volume && !before) return false;
  if (!volume || !parent || child.parentSnapshot !== parent.snapshot || child.branchId !== parent.manifest.branchId) invalid();
  const old = parent.manifest.files[key], current = child.files[key], map = child.sceneMap;
  if (!old?.bytes || old.bytes > fileLimit(key) || !sha(old.sha256)) invalid();
  if (isDeepStrictEqual(volume, before)) {
    if (!isDeepStrictEqual(old, current) && (!map?.moved?.length || current.bytes <= old.bytes ||
        current.bytes > volumeLimit || map.indexPrefix?.bytes !== old.bytes || map.indexPrefix.sha256 !== old.sha256)) invalid();
    return false;
  }
  if (!isDeepStrictEqual(volume, nextVolume(parent)) || !map?.moved?.length ||
      map.indexPrefix?.bytes !== 0 || map.indexPrefix.sha256 !== null || current.bytes <= headerBytes) invalid();
  if (priorText !== undefined) {
    const separator = priorText.endsWith('\n') ? 0 : 1;
    if (Buffer.byteLength(priorText) !== old.bytes || hash(priorText) !== old.sha256 ||
        old.bytes + separator + current.bytes - headerBytes <= volumeLimit) invalid();
  }
  return true;
}

function frozenText(ctx, parent, tipOnly) {
  const dir = snapshotPath(ctx, parent.snapshot);
  if (!dir) invalid();
  const file = filePath(dir, key);
  // The full verifier already read this INDEX before acknowledgement.
  // A standalone tip projection checks metadata only, never loads old prose.
  if (tipOnly) return ctx.reads.recheck(file, manifestHash(parent.manifest));
  return ctx.reads.read(file, () => readFrozen(ctx, parent, dir, file), manifestHash(parent.manifest));
}

function inspectRoot(ctx, parent, dir = snapshotPath(ctx, parent.snapshot)) {
  if (!dir) invalid();
  ctx.reads.pinRoot(dir);
  const root = inspectSnapshot(ctx, parent.snapshot, dir);
  ctx.reads.pinRoot(dir);
  if (!isDeepStrictEqual(root.manifest, parent.manifest)) invalid();
  return root;
}

// Only a preservation lacks a commit receipt and needs a full root check.
function readFrozen(ctx, parent, dir, file) {
  if (!parent.receipt) return inspectRoot(ctx, parent, dir).files[key] ?? invalid();
  const bytes = readSource(file, fileLimit(key));
  if (!bytes?.length) invalid();
  const text = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(text)) || text.startsWith('\uFEFF') || text.includes('\0')) invalid();
  return text;
}

function checkedParent(ctx, id, child, seen) {
  if (typeof id !== 'string' || !id.startsWith(child.manifest.branchId + '/') || seen.has(id)) {
    throw Error('底本祖先链存在跨分支或环路');
  }
  const manifest = readManifest(ctx, id);
  const receipt = snapshotReceipt(ctx, id, manifest);
  if (!child.receipt || child.receipt.parentRev !== manifest.canonicalRev) throw Error('底本与上级修订不一致');
  const proof = child.receipt.manifestSha256 && child.manifest.parentReceiptSha256;
  if (proof && (receipt?.coveragePending !== false || hash(JSON.stringify(receipt)) !== proof)) {
    throw Error('上级确认回执与底本清单不一致');
  }
  return { manifest, receipt, snapshot: id, proof, volumeParent: !!child.manifest.chronicleVolume };
}

// Coverage and volume validation share one direct-parent walk. A proof on a
// sealed child avoids reading every historical phone confirmation with its files.
function inspectLineage(ctx, tip, { visit, tipOnly = false, sync = false, frozenIndexes } = {}) {
  if (!tip) return null;
  ctx.reads.recheckRoots();
  const seen = new Set();
  let item = tip, pendingReceipt = null;
  while (item) {
    const { manifest, receipt, snapshot, proof } = item;
    seen.add(snapshot);
    validateVolume(manifest);
    if (receipt) {
      const pending = !proof && confirmationPending(ctx, receipt);
      if (pending && item === tip) pendingReceipt = receipt;
      if (pending && item.volumeParent) throw Error('编年史父底本尚未确认');
      if (!pending && (!tipOnly || item === tip) && visit?.(receipt) === false && sync) break;
    }
    // Acknowledgement follows session persistence. Revalidate the direct edge
    // even when HEAD is unchanged, without projecting the parent's coverage.
    if ((tipOnly && item !== tip) || manifest.parentSnapshot === null) break;
    const parent = checkedParent(ctx, manifest.parentSnapshot, item, seen);
    const turned = !isDeepStrictEqual(manifest.chronicleVolume, parent.manifest.chronicleVolume);
    // Frozen roots are inspected by readFrozen. Ordinary chains also need
    // real bytes on a full walk, even when no INDEX has ever been turned.
    if (!parent.receipt && !turned && !sync && !tipOnly) inspectRoot(ctx, parent);
    const text = !sync && turned && manifest.chronicleVolume ? frozenText(ctx, parent, tipOnly) : undefined;
    if (validateVolumeEdge(manifest, parent, text)) frozenIndexes?.push(text);
    item = parent;
  }
  return pendingReceipt;
}

module.exports = { sourceIdentity, baselineRequired, nextVolume, validateVolumeEdge, inspectLineage };
