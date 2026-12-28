'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { resolveCanonicalDir } = require('./safe-fs.cjs');
const { stateDirectory, syncDir, readJson } = require('./book-registry.cjs');
const { names, filePath, readSource, readDisk, sameHashes, hash, layoutOf, validateStoredArchive } = require('./archive-files.cjs');
const { canonicalRevForLayout } = require('../services/save-core.cjs');
const { validateSceneMap } = require('../services/archive-scenes.cjs');

const manifestName = 'manifest.json';
const branchPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const revisionPattern = /^rev_(\d{2,})_([0-9a-f]{8})$/;
const stagingGraceMs = 24 * 60 * 60 * 1000;
const versionName = n => 'v' + String(n).padStart(6, '0');
const revisionName = (n, sha) => 'rev_' + String(n).padStart(2, '0') + '_' + sha.slice(0, 8);
const manifestHash = manifest => hash(JSON.stringify(manifest));
const baselineId = (ctx, branch, opId) => 'sv_' + hash(ctx.bookId + '\n' + branch + '\n' + opId).slice(0, 16);
const preservationOp = hashes => 'preserve_' + hash(JSON.stringify(hashes));
const contentAddressed = opId => /^preserve_[0-9a-f]{64}$/.test(opId);

// One synchronous read or one phone lease. The closure keeps historical prose
// out of the turn, retry ticket and WAL. Live project files and HEAD stay fresh.
function createArchiveReads() {
  const entries = new Map();
  const roots = new Map();
  let generation;
  function stamp(file, directory) {
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!st) return null;
    if (directory ? !st.isDirectory() : !st.isFile()) throw Error('底本或回执路径类型无效');
    return [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join('/');
  }
  function read(file, load, identity, directory = false) {
    const before = stamp(file, directory), saved = entries.get(file);
    if (saved && saved.stamp === before && saved.identity === identity) return saved.value;
    const value = load();
    if (before !== stamp(file, directory)) throw Error('底本或回执在读取期间发生变化');
    entries.set(file, { stamp: before, identity, value });
    return value;
  }
  function recheck(file, identity) {
    const saved = entries.get(file), current = stamp(file);
    if (!current || saved && (saved.stamp !== current || saved.identity !== identity)) {
      throw Error('已校验的底本文件或清单发生变化');
    }
  }
  // A cached frozen INDEX also stands for a full preservation check. Keep
  // evidence for every input, including absent optional files, across the CLI.
  function pinRoot(dir) {
    const now = [stamp(path.join(dir, manifestName)), ...Object.keys(names).map(k => stamp(filePath(dir, k)))];
    if (roots.has(dir) && !isDeepStrictEqual(roots.get(dir), now)) throw Error('已校验的保全底本发生变化');
    roots.set(dir, now);
  }
  function recheckRoots() {
    for (const dir of roots.keys()) pinRoot(dir);
  }
  function checkGeneration(head, inFlight, rows, check) {
    if (generation && generation.inFlight === inFlight && isDeepStrictEqual(generation.head, head) &&
        rows.length === generation.rows.length && rows.every((r, i) => r === generation.rows[i])) return generation.ids;
    const ids = check();
    generation = { head, inFlight, rows, ids };
    return ids;
  }
  // Directory stamps cover membership only. Each receipt still checks its own
  // inode and change time, including an in-place rewrite across the CLI.
  const directoryNames = dir => read(dir, () => fs.readdirSync(dir), 'directory', true);
  return { read, recheck, names: directoryNames, checkGeneration, pinRoot, recheckRoots };
}

function context(args) {
  const project = resolveCanonicalDir(args.projectDir);
  if (!project || typeof args.bookId !== 'string' || !/^bk_[0-9a-f]{16}$/.test(args.bookId)) throw Error('无效小说目录或 bookId');
  return { project, bookId: args.bookId, stateDir: args.stateDir, reads: args.archiveReads ?? createArchiveReads() };
}

function vaultContext(args) {
  const ctx = context(args);
  assertBinding(ctx);
  return ctx;
}

function assertBinding(ctx) {
  const registry = stateDirectory(ctx.stateDir, ctx.project, ['sync-state'], false);
  const books = registry && readJson(path.join(registry, 'books.json'));
  if (books && (books[ctx.bookId]?.canonicalDir !== ctx.project ||
      Object.values(books).some(b => b.canonicalDir === ctx.project && b.bookId !== ctx.bookId))) {
    throw Error('bookId 与小说目录绑定不符');
  }
}

function readHead(ctx) {
  const dir = ctx.dir ?? stateDirectory(ctx.stateDir, ctx.project, ['archive-tx', ctx.bookId], false);
  const raw = dir && readSource(path.join(dir, 'vault-head.json'), 4096);
  if (!raw) return null;
  const head = JSON.parse(raw.toString('utf8'));
  if (typeof head?.snapshot !== 'string' || !Number.isSafeInteger(head.generation) || head.generation < 1 ||
      !/^[a-f0-9]{32}$/.test(head.txId)) throw Error('底本指针无效');
  return head;
}

function snapshotPath(ctx, id, create = false) {
  const parts = id.split('/');
  if (parts.length > 3 || !branchPattern.test(parts[0]) ||
      (parts.length > 1 && !/^v\d{6,}$/.test(parts[1])) ||
      (parts.length > 2 && !revisionPattern.test(parts[2]))) throw Error('底本路径无效');
  return stateDirectory(ctx.stateDir, ctx.project, ['archive-vault', ctx.bookId, ...parts], create);
}

// Called with the book lock held, after all prepared WAL entries have been resolved.
// Staging is private to a single publisher. Final revisions and other branches are out of scope.
function cleanStaging(ctx, branchId) {
  const branch = snapshotPath(ctx, branchId);
  if (!branch) return 0;
  const cutoff = Date.now() - stagingGraceMs;
  let cleaned = 0;
  for (const version of fs.readdirSync(branch, { withFileTypes: true })) {
    if (!version.isDirectory() || !/^v\d{6,}$/.test(version.name)) continue;
    const dir = snapshotPath(ctx, branchId + '/' + version.name);
    if (!dir) continue;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!item.isDirectory() || !/^\.snapshot-[a-f0-9]{32}$/.test(item.name)) continue;
      const pending = path.join(dir, item.name);
      const st = fs.lstatSync(pending, { throwIfNoEntry: false });
      if (!st?.isDirectory() || st.mtimeMs > cutoff) continue;
      fs.rmSync(pending, { recursive: true });
      syncDir(dir);
      cleaned++;
    }
  }
  return cleaned;
}

function describe(files, validate) {
  const archiveLayout = layoutOf(files);
  const { warnings, ...info } = validate(files, archiveLayout);
  const entries = Object.entries(files).map(([key, data]) =>
    [key, { path: names[key], bytes: Buffer.byteLength(data), sha256: hash(data) }]);
  const canonicalRev = canonicalRevForLayout(files, archiveLayout);
  return { warnings, identity: { ...info, archiveLayout, canonicalRev, files: Object.fromEntries(entries) } };
}

function readManifest(ctx, id, dir = snapshotPath(ctx, id)) {
  if (!dir) throw Error('找不到指定底本');
  const file = path.join(dir, manifestName);
  return ctx.reads.read(file, () => parseManifest(ctx, id, file), id);
}

function parseManifest(ctx, id, file) {
  const raw = readSource(file, 256 * 1024);
  if (!raw) throw Error('底本清单缺失');
  const manifest = JSON.parse(raw.toString('utf8'));
  const { branchId, layoutRevision, bookId, schemaVersion, storyVersion, opId, files } = manifest;
  const sha = files?.['record.md']?.sha256;
  if (schemaVersion !== 1 || typeof branchId !== 'string' || !branchPattern.test(branchId) || bookId !== ctx.bookId ||
      !Number.isSafeInteger(layoutRevision) || layoutRevision < 1 ||
      (manifest.chronicleVolume !== undefined && !Buffer.from(JSON.stringify(manifest)).equals(raw)) ||
      !Number.isSafeInteger(storyVersion) || storyVersion < 0 || typeof opId !== 'string' || !opId ||
      typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha) ||
      id !== [branchId, versionName(storyVersion), revisionName(layoutRevision, sha)].join('/')) {
    throw Error('底本清单身份不一致');
  }
  return manifest;
}

function readOperation(ctx, file) {
  return ctx.reads.read(file, () => {
    const bytes = readSource(file, 1024 * 1024);
    if (!bytes) return null;
    const row = JSON.parse(bytes.toString('utf8'));
    if (row?.snapshot && (row.ok !== true || row.bookId !== ctx.bookId || typeof row.opId !== 'string' ||
        hash(row.opId) + '.json' !== path.basename(file) ||
        row.requestHash !== undefined && (!Number.isSafeInteger(row.generation) || row.generation < 1 ||
          !/^[a-f0-9]{32}$/.test(row.txId)) || row.requiresConfirmation && typeof row.coveragePending !== 'boolean')) {
      throw Error('底本提交回执身份、代次或确认状态不完整');
    }
    return row;
  });
}

function operation(ctx, opId) {
  const dir = stateDirectory(ctx.stateDir, ctx.project, ['archive-tx', ctx.bookId, 'operations'], false);
  return dir ? readOperation(ctx, path.join(dir, hash(opId) + '.json')) : null;
}

// A pre-HEAD preservation has no coverage or transaction. Later revisions need
// the content-bound ID, including every absent key in readDisk's original order.
function isPreserved(ctx, manifest) {
  const { saveId, branchId, opId } = manifest;
  if (saveId !== baselineId(ctx, branchId, opId) || manifest.parentSnapshot !== null ||
      manifest.coveredRange != null || manifest.parentReceiptSha256 !== undefined ||
      manifest.sceneMap !== undefined || manifest.chronicleVolume !== undefined) return false;
  // Older callers could supply a custom --op-id for the initial baseline.
  if (!contentAddressed(opId)) return manifest.layoutRevision === 1;
  const hashes = Object.fromEntries(Object.keys(names).map(key => [key, manifest.files[key]?.sha256 ?? null]));
  return opId === preservationOp(hashes);
}

function snapshotReceipt(ctx, id, manifest) {
  const { opId } = manifest;
  const op = operation(ctx, opId);
  if (isPreserved(ctx, manifest)) {
    if (ctx.proposedOpId === opId || op && !otherPublication(ctx, op, id, opId)) {
      throw Error('保全底本与事务操作标识冲突');
    }
    return null;
  }
  return checkReceipt(ctx, id, manifest, op);
}

// An old preservation did not reserve an operation in the ledger. An unrelated
// publication can share its ID, but only its own target and evidence can prove it.
function otherPublication(ctx, op, id, opId) {
  if (!op.snapshot || op.snapshot === id || op.opId !== opId) return false;
  const target = readManifest(ctx, op.snapshot);
  if (target.opId === opId) {
    return !isPreserved(ctx, target) && !!checkReceipt(ctx, op.snapshot, target, op);
  }
  // A restore publishes a separate owner. Require its exact delivered history
  // rather than treating any row naming another snapshot as a restore.
  if (op.parentSnapshot !== undefined || op.manifestSha256 !== manifestHash(target) ||
      op.newRev !== target.canonicalRev || op.newVersion !== target.storyVersion ||
      !/^sha256:[a-f0-9]{64}$/.test(op.parentRev)) return false;
  const request = 'sha256:' + hash(JSON.stringify([ctx.bookId, target.branchId, op.parentRev, ['restore', op.snapshot]]));
  if ((op.requestHash ?? op.proposalHash) !== request ||
      op.saveId !== 'sv_' + hash(JSON.stringify([ctx.bookId, opId, op.proposalHash])).slice(0, 16)) return false;
  const dir = stateDirectory(ctx.stateDir, ctx.project, ['archive-tx', ctx.bookId, 'history'], false);
  if (!dir) return false;
  // Only a collision with a pre-volume desktop restore lacks a txId. Use
  // the same unpaired history records already checked by assertGeneration.
  if (op.txId === undefined) return assertGeneration(ctx, readHead(ctx), ctx.inFlight, op);
  if (!/^[a-f0-9]{32}$/.test(op.txId)) return false;
  const file = path.join(dir, op.txId + '.json');
  return ctx.reads.read(file, () => {
    const bytes = readSource(file, 16 * 1024 * 1024), row = bytes && JSON.parse(bytes.toString('utf8'));
    return !!row && Object.keys(op).every(k => isDeepStrictEqual(row[k], op[k]));
  }, 'restore:' + manifestHash(op));
}

function checkReceipt(ctx, id, manifest, op) {
  const { opId, saveId, coveredRange, chronicleVolume } = manifest;
  if (!op) throw Error('底本缺少提交回执，请先恢复事务');
  if (op.ok !== true || op.bookId !== ctx.bookId || op.opId !== opId || op.snapshot !== id || op.saveId !== saveId ||
      op.newRev !== manifest.canonicalRev || op.newVersion !== manifest.storyVersion ||
      (op.requestHash !== undefined || op.parentSnapshot !== undefined) && op.parentSnapshot !== manifest.parentSnapshot ||
      (chronicleVolume !== undefined || op.volumeSha256 !== undefined) &&
        (!chronicleVolume || op.volumeSha256 !== manifestHash(chronicleVolume)) ||
      !isDeepStrictEqual(op.coveredRange ?? null, coveredRange ?? null) ||
      (op.manifestSha256 !== undefined || manifest.sceneMap !== undefined || chronicleVolume !== undefined) &&
        op.manifestSha256 !== manifestHash(manifest)) {
    throw Error('底本清单与提交回执不一致');
  }
  return op;
}

// Confirmation updates operations first and history last. A crash between them still needs acknowledgement.
function confirmationPending(ctx, receipt) {
  if (receipt.coveragePending === undefined) {
    if (receipt.requiresConfirmation) throw Error('底本缺少确认回执状态');
    return false;
  }
  if (typeof receipt.coveragePending !== 'boolean' || !/^[a-f0-9]{32}$/.test(receipt.txId)) throw Error('底本确认回执无效');
  const dir = stateDirectory(ctx.stateDir, ctx.project, ['archive-tx', ctx.bookId, 'history'], false);
  if (!dir) throw Error('底本缺少确认记录，请先恢复事务');
  const file = path.join(dir, receipt.txId + '.json');
  return ctx.reads.read(file, () => checkConfirmation(file, receipt), receipt);
}

function checkConfirmation(file, receipt) {
  const bytes = readSource(file, 16 * 1024 * 1024);
  if (!bytes) throw Error('底本缺少确认记录，请先恢复事务');
  const row = JSON.parse(bytes.toString('utf8'));
  if (typeof row.coveragePending !== 'boolean' || receipt.coveragePending && !row.coveragePending ||
      Object.keys(receipt).some(key => key !== 'coveragePending' && !isDeepStrictEqual(row[key], receipt[key]))) {
    throw Error('底本历史与确认回执不一致');
  }
  return row.coveragePending;
}

function inspectSnapshot(ctx, id, dir = snapshotPath(ctx, id)) {
  const manifest = readManifest(ctx, id, dir);
  const disk = readDisk(dir, 'layered_v2');
  if (!disk.utf8) throw Error('底本含非 UTF-8 文件');
  const { identity } = describe(disk.files, validateStoredArchive);
  if (!Object.entries(identity).every(([k, v]) => isDeepStrictEqual(v, manifest[k]))) {
    throw Error('底本身份、SHA-256 或字节数不一致');
  }
  if (contentAddressed(manifest.opId) && manifest.saveId === baselineId(ctx, manifest.branchId, manifest.opId) &&
      manifest.opId !== preservationOp(disk.hashes)) throw Error('保全底本原始字节不一致');
  validateSceneMap(disk.files, manifest.sceneMap);
  return { ...disk, manifest, snapshot: id };
}

function committedSnapshot(ctx, id) {
  const item = inspectSnapshot(ctx, id);
  return { ...item, receipt: snapshotReceipt(ctx, id, item.manifest) };
}

function inspectHead(ctx, head = readHead(ctx)) {
  if (!head) return null;
  return bindHead(ctx, head, inspectSnapshot(ctx, head.snapshot));
}

function bindHead(ctx, head, snapshot) {
  const item = { ...snapshot, receipt: snapshotReceipt(ctx, head.snapshot, snapshot.manifest) };
  if ((head.manifestSha256 !== undefined || item.receipt?.manifestSha256 !== undefined) &&
      head.manifestSha256 !== manifestHash(item.manifest)) throw Error('底本指针与清单不一致');
  // A restore publishes its own generation while retaining the target's original receipt.
  if (head.opId !== undefined || item.receipt?.generation !== undefined || item.manifest.chronicleVolume !== undefined) {
    if (typeof head.opId !== 'string') throw Error('底本指针缺少提交操作');
    const owner = head.opId === item.receipt?.opId ? item.receipt : operation(ctx, head.opId);
    if (!owner?.ok || owner.bookId !== ctx.bookId || owner.opId !== head.opId || owner.snapshot !== head.snapshot ||
        owner.txId !== head.txId || owner.generation !== head.generation || owner.manifestSha256 !== head.manifestSha256) {
      throw Error('底本指针与提交代次不一致');
    }
  }
  return item;
}

function versions(ctx, branchId, storyVersion) {
  const parent = branchId + '/' + versionName(storyVersion);
  const dir = snapshotPath(ctx, parent);
  const rows = [];
  if (dir) {
    for (const name of fs.readdirSync(dir)) {
      const match = revisionPattern.exec(name);
      if (match) rows.push({ number: Number(match[1]), id: parent + '/' + name, prefix: match[2] });
    }
  }
  return rows.sort((a, b) => b.number - a.number);
}

// History is published last. Even if a newer operation was subsequently
// deleted, its history must prevent reusing the generation of a reverted HEAD.
function assertGeneration(ctx, head, inFlight, legacyRestore) {
  const dir = stateDirectory(ctx.stateDir, ctx.project, ['archive-tx', ctx.bookId, 'operations'], false);
  const rows = [];
  if (dir) for (const name of ctx.reads.names(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const row = readOperation(ctx, path.join(dir, name));
    if (!row) throw Error('校验 HEAD 时提交回执发生变化');
    if (row.snapshot) rows.push(row);
  }
  const paired = ctx.reads.checkGeneration(head, inFlight, rows, () => publishedIds(rows, head, inFlight));
  const history = stateDirectory(ctx.stateDir, ctx.project, ['archive-tx', ctx.bookId, 'history'], false);
  if (!history) return false;
  let found = false;
  for (const name of ctx.reads.names(history)) {
    if (!/^[a-f0-9]{32}\.json$/.test(name) || paired.has(name)) continue;
    const row = checkUnpaired(ctx, path.join(history, name), name);
    if (legacyRestore && row?.opId === legacyRestore.opId &&
        ['parentRev', 'manifestSha256', 'proposalHash'].every(k => row[k] === legacyRestore[k])) found = true;
  }
  return found;
}

function publishedIds(rows, head, inFlight) {
  const ids = new Set();
  let published = 0;
  for (const row of rows) {
    if (row.txId !== undefined) {
      const name = row.txId + '.json';
      if (!/^[a-f0-9]{32}\.json$/.test(name) || ids.has(name)) throw Error('底本事务回执标识冲突');
      ids.add(name);
    }
    if (inFlight && row.opId === inFlight) continue;
    if (!head) throw Error('已有底本回执但缺少 HEAD 指针，请先核对事务');
    // Older receipts have no generation. Each vault operation nevertheless
    // consumes one generation, including restores with byte-identical content.
    if (++published > head.generation || row.generation > head.generation ||
        row.generation === head.generation && row.txId !== head.txId) {
      throw Error('HEAD 指针与已提交的底本代次冲突，请先核对事务');
    }
  }
  return ids;
}

// Only an unmatched filename needs a body read. Classic saves have no vault
// operation. Older vault receipts may lack txId, so match their original opId.
function checkUnpaired(ctx, file, name) {
  const row = ctx.reads.read(file, () => {
    const bytes = readSource(file, 16 * 1024 * 1024);
    if (!bytes) throw Error('校验 HEAD 时历史回执发生变化');
    const { bookId, opId, snapshot, txId, saveId, newRev, newVersion, generation, parentRev, manifestSha256, proposalHash }
      = JSON.parse(bytes.toString('utf8'));
    return { bookId, opId, snapshot, txId, saveId, newRev, newVersion, generation, parentRev, manifestSha256, proposalHash };
  }, 'unpaired');
  if (!row.snapshot) return;
  const op = typeof row.opId === 'string' && operation(ctx, row.opId);
  if (!op || op.txId !== undefined || row.txId !== undefined && row.txId + '.json' !== name ||
      ['bookId', 'opId', 'snapshot', 'saveId', 'newRev', 'newVersion', 'generation'].some(k => row[k] !== op[k])) {
    throw Error('底本历史缺少匹配的提交回执，无法确认 HEAD 代次，请先恢复事务');
  }
  return row;
}

function preflightHead(ctx) {
  const head = readHead(ctx);
  assertGeneration(ctx, head);
  if (!head) return;
  const tip = bindHead(ctx, head, { snapshot: head.snapshot, manifest: readManifest(ctx, head.snapshot) });
  if (tip.receipt) confirmationPending(ctx, tip.receipt);
}

function assertNoLostHead(ctx, inFlight) {
  assertGeneration(ctx, null, inFlight);
}

function preservedRoot(ctx, branchId, disk, { allowNew = false, inFlight } = {}) {
  assertNoLostHead(ctx, inFlight);
  if (!disk.files['state.json'] || !disk.hashes['record.md']) return null;
  const version = JSON.parse(disk.files['state.json']).state_version;
  if (!Number.isSafeInteger(version) || version < 0) return null;
  const rows = versions(ctx, branchId, version);
  // Validate the entire revision set before returning a match. A good sibling
  // must not conceal a lost transaction, a gap, or two byte-identical roots.
  const identities = new Set();
  let match = null;
  for (const [i, row] of rows.entries()) {
    if (row.number !== rows.length - i) throw Error('无 HEAD 时保全底本修订序号不连续或重复');
    const item = committedSnapshot(ctx, row.id);
    if (item.receipt) throw Error('无 HEAD 时只接受保全底本');
    const bytes = JSON.stringify(item.hashes);
    if (identities.has(bytes)) throw Error('无 HEAD 时存在原始字节相同的多个保全底本');
    identities.add(bytes);
    if (disk.utf8 && sameHashes(item.hashes, disk.hashes)) match = item;
  }
  if (rows.length && !match && !allowNew) throw Error('原盘字节与保全底本不一致，请先显式保全');
  return match;
}

module.exports = { manifestName, branchPattern, versionName, revisionName, baselineId, preservationOp, manifestHash, createArchiveReads, preflightHead, bindHead,
  context, vaultContext, assertBinding, assertGeneration, readHead, snapshotPath, cleanStaging, describe, readManifest, snapshotReceipt,
  confirmationPending, inspectSnapshot, committedSnapshot, inspectHead, versions, preservedRoot, assertNoLostHead };
