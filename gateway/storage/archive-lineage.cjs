'use strict';

const { sameHashes, layeredKeys } = require('./archive-files.cjs');
const { vaultContext, branchPattern, readHead, bindHead, inspectSnapshot, preservedRoot,
  assertNoLostHead, assertGeneration } = require('./archive-snapshots.cjs');
const { inspectLineage, sourceIdentity } = require('./archive-volumes.cjs');

// The caller owns recovery and both locks for an automatic save. Sync supplies the five files it will
// actually export and suppresses stale coverage for a manual edit. A child's signed-off parent receipt
// avoids opening large history rows. Only old unproven confirmations need their exact history record.
function visitActive(args, disk, visit, sync = false) {
  const ctx = vaultContext(args), branch = args.branchId ?? 'main';
  if (typeof branch !== 'string' || !branchPattern.test(branch)) throw Error('底本分支无效');
  const head = readHead(ctx);
  const empty = { snapshot: null, generation: 0, sceneMap: undefined, pendingReceipt: null };
  if (!head) {
    if (args.captureSource) {
      const root = preservedRoot(ctx, branch, disk);
      return { ...empty, sceneSource: sourceIdentity(null, root) };
    }
    if (disk.files['near.md'] !== undefined) assertNoLostHead(ctx);
    return empty;
  }
  if (!head.snapshot.startsWith(branch + '/')) {
    if (args.requireActiveBranch) throw Error('当前底本属于其他分支，请先在桌面还原目标分支');
    return empty;
  }
  const snapshot = inspectSnapshot(ctx, head.snapshot);
  if (sync) {
    // Sync hashes normalize line endings. Compare the actual exported bytes,
    // including optional file presence, before opening any ledger.
    if (!layeredKeys.every(key => disk.files[key] === snapshot.files[key])) return empty;
  } else if (!disk.utf8 || !sameHashes(disk.hashes, snapshot.hashes)) throw Error('正式档案与当前底本字节不一致，请先核对盘面');
  if (sync || (args.requireActiveBranch || args.captureSource) && !args.tipOnly) assertGeneration(ctx, head);
  const tip = bindHead(ctx, head, snapshot);
  const pendingReceipt = inspectLineage(ctx, tip, { visit, tipOnly: args.tipOnly, sync });
  return { snapshot: head.snapshot, generation: head.generation, sceneMap: tip.manifest.sceneMap, pendingReceipt,
    ...(tip.manifest.chronicleVolume && { chronicleVolume: tip.manifest.chronicleVolume }),
    ...(args.captureSource && { sceneSource: sourceIdentity(head, tip) }) };
}

function activeArchiveContext(args, disk) {
  const ranges = [];
  const context = visitActive(args, disk, receipt => {
    if (receipt.coveredRange) ranges.push(receipt.coveredRange);
  });
  return { ...context, ranges: ranges.reverse() };
}

function activeArchiveHistory(args, disk, limit, project) {
  const rows = [];
  if (limit > 0) visitActive(args, disk, receipt => {
    rows.push(project(receipt));
    return rows.length < limit;
  }, true);
  return rows;
}

module.exports = { activeArchiveContext, activeArchiveHistory };
