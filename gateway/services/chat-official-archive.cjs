'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { ensureBookBinding, stateDirectory, createDir, readJson, writeAtomicJson, syncDir } = require('../storage/book-registry.cjs');
const { layeredKeys, filePath, fileLimit, volumeLimit, hash, sameHashes, readDisk, readSource,
  detectArchiveLayout } = require('../storage/archive-files.cjs');
const tx = require('../storage/archive-tx-store.cjs');
const { activeArchiveContext } = require('../storage/archive-lineage.cjs');
const { createArchiveReads } = require('../storage/archive-snapshots.cjs');
const { baselineRequired } = require('../storage/archive-volumes.cjs');
const { readStage, checkStage, readArchiveProtocolSnapshot, retryIdentity, reusableCandidate, rememberCandidate, rejectCandidate,
  cleanupCandidate, pendingConfirmation } = require('./archive-resume.cjs');
const { canonicalRevForLayout, classicVersion, normalizeLineEndings } = require('./save-core.cjs');
const { committedHistory } = require('./sync-files.cjs');
const { syncAgentsArchiveMirror } = require('./rp-project-scaffold.cjs');
const { isStoryMessage: isStory } = require('./chat-turn-helpers.cjs');

const indexKey = 'chronicle_index.md';
const stageKeys = layeredKeys.filter(key => key !== indexKey);
const maxTranscript = 96000;
// The vault's 256 KiB manifest must also hold file digests, parent and operation metadata.
const maxFingerprints = 248 * 1024;
// Scene offsets, provenance and digests share the 256 KiB vault manifest.
const layeredFingerprints = 210 * 1024;

function fingerprint(m) {
  return { id: m.id, role: m.role, variantId: m.activeVariantId || '', sha256: hash(normalizeLineEndings(m.text)) };
}

function sessionRanges({ stateDir, projectDir, bookId }, sessionId) {
  const ranges = [];
  if (!stateDir) return ranges;
  for (const row of committedHistory(stateDir, projectDir, bookId)) {
    const range = row.coveredRange ?? row;
    if (!row.ok || (row.status && row.status !== 'committed') || (row.bookId && row.bookId !== bookId)) continue;
    if ((row.archiveSessionId ?? range.sessionId) !== sessionId || (range.sessionId && range.sessionId !== sessionId)) continue;
    ranges.push({ range, createdAtMs: row.createdAtMs || 0 });
  }
  return ranges.sort((a, b) => a.createdAtMs - b.createdAtMs).map(r => r.range);
}

// Only the first receipt can infer a boundary from an old marker. Reuse it while its prefix is intact.
function legacyBoundary(messages, previous) {
  const anchor = previous
    ? (previous.legacyAnchorId ? messages.findIndex(m => m?.id === previous.legacyAnchorId && m.kind === 'save') : -1)
    : messages.findLastIndex(m => m?.kind === 'save' && !m.archiveOpId && !m.archivePartial && !m.archivePartialBatch && !m.tombstone);
  if (anchor < 0) return { start: 0 };
  const legacyPrefixHash = hash(JSON.stringify(messages.slice(0, anchor).filter(isStory).map(fingerprint)));
  if (previous && previous.legacyPrefixHash !== legacyPrefixHash) return { start: 0 };
  const legacyAnchorId = messages[anchor].id;
  return { start: anchor + 1, legacy: legacyAnchorId ? { legacyAnchorId, legacyPrefixHash } : undefined };
}

function pendingTurns(messages, ranges, protectSources = false) {
  const covered = new Map();
  for (const range of ranges) {
    // Use the latest fingerprint per ID. Switching back to an older swipe is another change.
    if (Array.isArray(range.coveredTurnFingerprints)) {
      for (const fp of range.coveredTurnFingerprints) covered.set(fp.id, fp);
    } else {
      for (const id of range.coveredTurnRefs || []) covered.set(id, null);
    }
  }
  const { start, legacy } = legacyBoundary(messages, ranges.at(-1));
  const story = messages.slice(start).filter(isStory);
  const last = [...ranges].reverse().find(r => r.coversUpToMsgId);
  const end = last?.partialBatch ? story.findIndex(m => m.id === last.coversUpToMsgId) + 1 : story.length;
  let first = 0;
  while (first < end) {
    const m = story[first], known = covered.get(m.id);
    if (known === undefined || (known !== null && !isDeepStrictEqual(known, fingerprint(m)))) break;
    first++;
  }
  const pending = story.slice(first);
  // Map insertion order follows the active chain. Overlapping older receipts may
  // update a fingerprint but must not make the same message count twice.
  if (protectSources && (first !== covered.size || [...covered.keys()].some((id, i) => story[i]?.id !== id) ||
      (ranges.at(-1)?.legacyAnchorId && !legacy))) {
    throw Error('已存档剧情的消息、顺序或变体发生冲突。请恢复原剧情，或从修改前的底本建立分支后再存档。');
  }
  return { pending, legacy };
}

function archiveBatch(turn, ranges = []) {
  return buildBatch(turn, pendingTurns(turn.priorMessagesBeforeSend || [], ranges), maxFingerprints);
}

function buildBatch(turn, { pending, legacy }, fingerprintBudget) {
  const blocks = [], coveredTurnRefs = [], coveredTurnFingerprints = [];
  let chars = 0, bytes = 0;
  for (const m of pending) {
    const speaker = m.role === 'user' ? '玩家' : turn.rp?.heroineName || '女主';
    const block = '【' + speaker + '】\n' + m.text;
    if (block.length > maxTranscript) throw Error('单条剧情连同说话人超过 96,000 字符，请先分段再存档');
    const fp = fingerprint(m);
    const size = Buffer.byteLength(JSON.stringify([m.id, fp]));
    if (size > fingerprintBudget) throw Error('单条消息的标识过长，无法记录存档范围');
    chars += block.length + (blocks.length ? 2 : 0);
    bytes += size;
    if (chars > maxTranscript || bytes > fingerprintBudget) break;
    blocks.push(block);
    coveredTurnRefs.push(m.id);
    coveredTurnFingerprints.push(fp);
  }
  const remainingUnarchivedCount = pending.length - blocks.length;
  return { text: blocks.join('\n\n'), coveredRange: {
    sessionId: turn.sessionId, coveredTurnRefs, coveredTurnFingerprints,
    coversUpToMsgId: coveredTurnRefs.at(-1) || '', partialBatch: remainingUnarchivedCount > 0,
    remainingUnarchivedCount, ...legacy,
  } };
}

function bindArchive(turn, stateDir) {
  const project = turn.canonicalProjectDir;
  if (!project || fs.realpathSync(project) !== project) throw Error('小说目录已变化');
  const rich = fs.lstatSync(filePath(project, 'state.json'), { throwIfNoEntry: false });
  if (!stateDir) {
    if (rich) throw Error('缺少网关存档事务目录');
    return { project };
  }
  const { bookId } = ensureBookBinding({ projectDir: project, stateDir, legacyProjectId: turn.projectId,
    archetype: rich ? 'rich_tri_v2' : 'classic_dual' });
  return { project, bookId, stateDir };
}

function createStage(project, opId, files, incremental) {
  const agents = createDir(path.join(project, '.agents'));
  const parent = createDir(path.join(agents, '.archive_stage'));
  const dir = path.join(parent, opId);
  fs.mkdirSync(dir, { mode: 0o700 });
  const { dev, ino } = fs.lstatSync(dir, { bigint: true });
  for (const key of stageKeys) {
    const delta = incremental && key === 'near.md';
    if (!delta && !Object.hasOwn(files, key)) continue;
    const seed = delta ? '' : files[key];
    const file = filePath(dir, key, true);
    fs.writeFileSync(file, seed, { flag: 'wx', mode: 0o600 });
    if (!readSource(file, fileLimit(key))?.equals(Buffer.from(seed))) throw Error('存档候选预填回读不一致');
  }
  return { dir, dev, ino };
}

function candidateFiles(archive) {
  const { stage, beforeHashes } = archive;
  const { files, hashes, utf8 } = readStage(stage);
  if (hashes[indexKey] !== null) {
    throw Error('手机存档禁止新建或改动存档/编年史/INDEX.md，已保留候选，请核对后重试');
  }
  if (!utf8 || Object.hasOwn(files, 'AGENTS.md')) throw Error('候选必须是 UTF-8 且不含镜像');
  if (stageKeys.some(k => beforeHashes[k] !== null && hashes[k] === null)) throw Error('候选缺少原有存档文件');
  if (archive.reuse && !sameHashes(archive.reuse.hashes, hashes)) throw Error('上次候选内容已变化，拒绝复用');
  // A no-op has no retry ticket. Its stage still needs an exact ownership check at confirmation.
  archive.stageHashes = hashes;
  const changed = stageKeys.some(k => hashes[k] !== (archive.incremental && k === 'near.md' ? hash('') : beforeHashes[k]));
  return changed ? { files, hashes } : null;
}

function mirrorHash(dir) {
  const bytes = readSource(filePath(dir, 'AGENTS.md'), fileLimit('AGENTS.md'));
  return bytes === null ? null : hash(bytes);
}

// Called only inside the project queue and the book lease. The inner WAL calls reuse both.
async function prepareOfficialArchive(turn, ctx, runState, deps) {
  const { project: projectDir, stateDir, bookId } = ctx;
  const args = { stateDir, projectDir, bookId, runState, archiveReads: createArchiveReads(),
    acquireProjectArchiveLock: async () => runState.aborted ? null : () => {} };
  if (stateDir) {
    // Delivered WALs cannot publish HEAD again. The active chain is checked below.
    const result = await tx.recoverArchive({ ...args, rejectPriorConflicts: true, pendingOnly: true });
    if (!result.ok) throw Error('存档事务存在未解决的外部冲突，请先核对盘面');
  }
  if (runState.aborted) throw Error('存档操作已取消');
  const layout = detectArchiveLayout(projectDir);
  const rich = !!fs.lstatSync(filePath(projectDir, 'state.json'), { throwIfNoEntry: false });
  if (!rich && layout !== 'legacy_v1') throw Error('分舱存档缺少关系状态');
  if (rich && !stateDir) throw Error('缺少网关存档事务目录');
  const disk = readDisk(projectDir, rich ? 'layered_v2' : 'classic_dual');
  if (!disk.utf8) throw Error('现行档案含非 UTF-8 文件');
  const baseRev = canonicalRevForLayout(disk.files, layout);
  const messages = turn.priorMessagesBeforeSend || [];
  const ids = messages.filter(isStory).map(m => m.id);
  if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
    throw Error('剧情消息标识缺失或重复，请先核对会话');
  }
  const archive = { args, layout, baseRev, beforeHashes: disk.hashes };
  let protoSnap = null;
  if (layout === 'layered_v2') {
    args.requireActiveBranch = true;
    args.captureSource = true;
    const lineage = archive.lineage = activeArchiveContext(args, disk);
    const ranges = lineage.ranges.filter(range => range.sessionId === turn.sessionId);
    const source = pendingTurns(messages, ranges, true);
    const pending = lineage.pendingReceipt;
    if (pending) {
      archive.remaining = pendingConfirmation(pending, turn, source.pending, source.legacy, fingerprint);
      archive.pendingReceipt = pending;
      archive.batch = { coveredRange: pending.coveredRange };
      archive.identity = identityFor(turn, archive, messages, deps, null);
      return { ...archive, opId: pending.opId };
    }
    archive.batch = buildBatch(turn, source, layeredFingerprints);
    archive.incremental = archive.batch.coveredRange.coveredTurnRefs.length > 0;
    // The model has not chosen scene boundaries yet. A full, unrooted INDEX
    // must be preserved before any new batch, even if it might only continue.
    if (archive.incremental && !lineage.sceneSource.snapshot &&
        Buffer.byteLength(disk.files['chronicle_index.md'] ?? '') >= volumeLimit) throw baselineRequired();
    protoSnap = readArchiveProtocolSnapshot(projectDir);
    archive.identity = identityFor(turn, archive, messages, deps, protoSnap.hash);
    const reuse = reusableCandidate(archive.identity);
    if (reuse) return { ...archive, reuse, opId: reuse.opId, stage: reuse.stage };
  } else archive.batch = archiveBatch(turn, sessionRanges(args, turn.sessionId));
  protoSnap ??= readArchiveProtocolSnapshot(projectDir);
  archive.inlineContext = buildInlineArchiveContext(disk.files, protoSnap);
  const opId = 'op_phone_' + Date.now() + '_' + crypto.randomBytes(8).toString('hex');
  const stage = rich ? createStage(projectDir, opId, disk.files, archive.incremental) : null;
  return { ...archive, opId, stage,
    ...(!rich && { previousRecord: disk.files['record.md'], previousMirror: mirrorHash(projectDir) }) };
}

function resolveArchiveOfficialModel(rawModel, defaultModel) {
  const base = String(rawModel || defaultModel || '').trim();
  if (base === 'gemini-pro-orchestrator-neon') return 'gemini-4-neon-low';
  if (base === 'gemini-pro-orchestrator') return 'gemini-4-carbon-low';
  return base.replace(
    /^((?:gemini-4-(?:neon|carbon|hydrogen)|gemini-helium|claude-(?:opus|sonnet)-5-5))-(?:xhigh|high|medium)$/i,
    '$1-low',
  );
}

function buildInlineArchiveContext(diskFiles, protoSnap) {
  const MAX_INLINE_FILE_BYTES = 28 * 1024;
  const files = {};
  for (const [key, content] of Object.entries(diskFiles || {})) {
    if (key === 'chronicle_index.md' || key === 'AGENTS.md' || typeof content !== 'string') continue;
    if (Buffer.byteLength(content, 'utf8') <= MAX_INLINE_FILE_BYTES) files[key] = content;
  }
  let protocolText = null;
  if (protoSnap?.bytes && protoSnap.bytes.length <= MAX_INLINE_FILE_BYTES) {
    const decoded = protoSnap.bytes.toString('utf8');
    if (Buffer.from(decoded, 'utf8').equals(protoSnap.bytes)) protocolText = decoded;
  }
  const recordBytes = typeof diskFiles?.['record.md'] === 'string'
    ? Buffer.byteLength(diskFiles['record.md'], 'utf8')
    : 0;
  return { files, protocolText, protocolExists: Boolean(protoSnap?.hash), recordBytes };
}

function identityFor(turn, archive, messages, deps, preReadProtocolHash = undefined) {
  const storyHash = hash(JSON.stringify(messages.filter(isStory).map(fingerprint)));
  const officialModel = resolveArchiveOfficialModel(
    turn.relaySpec ? deps.DEFAULT_APP_MODEL : turn.model,
    deps.DEFAULT_APP_MODEL,
  );
  return retryIdentity(turn, archive, storyHash, officialModel, preReadProtocolHash);
}

function stateVersion(files, source) {
  const invalid = source + '关系状态.json 的 state_version 无效';
  let version;
  try { version = JSON.parse(files['state.json'])?.state_version; }
  catch { throw Error(invalid); }
  if (!Number.isSafeInteger(version) || version < 0) throw Error(invalid);
  return version;
}

function checkHotRecord(previous, files) {
  const body = record => normalizeLineEndings(record).replace(/状态版本\s*[：:]\s*v\d+\b/g, '')
    .replace(/(^# [^\n]*｜存档v)\d+/gm, '$1').replace(/\s+/gu, '');
  const record = files['record.md'];
  if (!record || !body(record) || body(previous) === body(record)) {
    throw Error('剧情记录热舱只有版本或格式变化，请更新本批有效结果、未结事项和停点');
  }
  // Reject only long, verbatim paragraphs. A brief shared quote at the stopping point is legitimate.
  const normalized = normalizeLineEndings(record);
  const paragraphs = normalizeLineEndings(files['near.md']).split(/^## (?:续场|新场)｜[^\n]*\n|\n[ \t]*\n/guim);
  if (paragraphs.some(part => part.trim().length >= 160 && normalized.includes(part.trim()))) {
    throw Error('剧情记录热舱整段照搬了本批近场，请只写仍有效的结果、未结事项和停点');
  }
}

// Tickets describe the stage. Only the transaction request inherits the verified
// INDEX, including an existing zero-byte file. The vault still composes scenes.
function prepareLayeredFiles(archive, base, { files, hashes }) {
  try {
    if (archive.incremental) {
      if (stateVersion(files, '候选') <= stateVersion(base, '正式')) {
        throw Error('本批有新增剧情，候选 state_version 必须高于正式档案版本');
      }
      checkHotRecord(base['record.md'], files);
    }
    rememberCandidate(archive, hashes);
    const proposalFiles = { ...files };
    if (Object.hasOwn(base, indexKey)) proposalFiles[indexKey] = base[indexKey];
    return { files: proposalFiles, sceneSource: archive.lineage.sceneSource };
  } catch (error) {
    rejectCandidate(archive, hashes, error.message);
  }
}

function pendingSource(archive, receipt) {
  const { args } = archive;
  const tip = activeArchiveContext({ ...args, tipOnly: true }, readDisk(args.projectDir, 'layered_v2'));
  const expected = archive.confirmationSource ?? (archive.pendingReceipt && archive.lineage.sceneSource);
  if (!isDeepStrictEqual(tip.pendingReceipt, receipt) || expected && !isDeepStrictEqual(expected, tip.sceneSource)) {
    throw Error('当前底本代次或待确认回执不一致');
  }
  archive.confirmationSource = tip.sceneSource;
  return tip;
}

function verifyReceipt(archive, receipt) {
  const { args, layout, batch: { coveredRange } } = archive;
  const verified = tx.verifyArchive({ ...args, snapshot: receipt.snapshot });
  if (!verified.ok || verified.newRev !== receipt.newRev || verified.archiveLayout !== layout ||
      verified.storyVersion !== receipt.newVersion || verified.snapshot !== receipt.snapshot ||
      !isDeepStrictEqual(coveredRange, receipt.coveredRange)) throw Error('底本二次校验失败');
  if (layout === 'layered_v2') {
    const { sceneMap } = pendingSource(archive, receipt);
    archive.report = { moved: coveredRange.coveredTurnRefs.length ? sceneMap?.moved.length ?? 0 : 0,
      nearBytes: verified.files['near.md'].bytes, hotBytes: verified.files['record.md'].bytes,
      warnings: verified.warnings, resumed: !!archive.pendingReceipt || !!archive.reuse };
  }
  return receipt;
}

async function sealCandidate(archive) {
  const { args, layout, baseRev, beforeHashes, opId, batch: { coveredRange } } = archive;
  const disk = readDisk(args.projectDir, 'layered_v2');
  if (!sameHashes(disk.hashes, beforeHashes) || canonicalRevForLayout(disk.files, layout) !== baseRev) {
    throw Error('正式档案被直接改写或外部变更，已保留候选，请核对后重试');
  }
  if (archive.pendingReceipt) return verifyReceipt(archive, archive.pendingReceipt);
  const candidate = candidateFiles(archive);
  if (!candidate) return null;
  let proposal = { files: candidate.files };
  if (layout === 'layered_v2') {
    proposal = prepareLayeredFiles(archive, disk.files, candidate);
  } else if (coveredRange.coveredTurnRefs.length > 0 && stateVersion(candidate.files, '候选') <= stateVersion(disk.files, '正式')) {
    throw Error('本批有新增剧情，候选 state_version 必须高于正式档案版本，已保留候选，请核对后重试');
  }
  let receipt;
  try {
    receipt = await tx.commitLayeredArchive({ ...args, opId, baseRev, beforeHashes, ...proposal, layout, coveredRange,
      archiveSessionId: coveredRange.sessionId, sourceDevice: 'phone_official', deferCoverage: true });
  } catch (error) {
    if (error.invalidCandidate) rejectCandidate(archive, candidate.hashes, error.message);
    throw error;
  }
  if (!receipt.ok) throw Error('存档提交失败：' + receipt.errorCode);
  return verifyReceipt(archive, receipt);
}

function sealClassic(turn) {
  const { args, baseRev, opId, previousRecord, previousMirror, batch: { coveredRange } } = turn.archive;
  if (detectArchiveLayout(args.projectDir) !== 'legacy_v1' || fs.existsSync(filePath(args.projectDir, 'state.json'))) {
    throw Error('经典档案的布局或关系状态发生变化，请先核对盘面');
  }
  if (mirrorHash(args.projectDir) !== previousMirror) throw Error('经典档案的 AGENTS.md 已被改动，请先核对镜像');
  const disk = readDisk(args.projectDir, 'classic_dual');
  if (disk.files['record.md'] === previousRecord) return null;
  if (!disk.utf8 || !disk.files['record.md']?.trim()) throw Error('经典存档的剧情记录缺失或编码无效');
  syncAgentsArchiveMirror(args.projectDir, turn.rp?.project?.name, { previousRecord });
  const rev = canonicalRevForLayout(disk.files, 'legacy_v1');
  return { ok: true, opId, txId: crypto.randomBytes(16).toString('hex'), saveId: 'sv_' + hash(opId).slice(0, 16),
    parentRev: baseRev, newRev: rev, newVersion: classicVersion(disk.files['record.md']) || null, createdAtMs: Date.now(),
    bookId: args.bookId, sourceDevice: 'phone_official', archiveSessionId: turn.sessionId,
    coveredRange, coveredTurnRefs: coveredRange.coveredTurnRefs, coversUpToMsgId: coveredRange.coversUpToMsgId };
}

// History is the visibility boundary. An interrupted/failed confirmation must never advance the next batch.
function confirmArchive(archive, receipt) {
  const { args, stage, pendingReceipt } = archive;
  if (stage) checkStage(stage);
  const cleanup = () => cleanupCandidate(archive);
  if (!receipt || !args.stateDir) return cleanup();
  const classic = !stage && !pendingReceipt;
  const folder = part => stateDirectory(args.stateDir, args.projectDir, ['archive-tx', args.bookId, part], classic);
  const history = path.join(folder('history'), receipt.txId + '.json');
  if (classic) {
    try { return writeAtomicJson(history, receipt); }
    catch (error) {
      // The final directory fsync can fail after the atomic rename has already made this row visible.
      if (readJson(history)?.opId === receipt.opId) {
        fs.unlinkSync(history);
        syncDir(path.dirname(history));
      }
      throw error;
    }
  }
  // Session persistence separates verification from acknowledgement.
  if (archive.layout === 'layered_v2') pendingSource(archive, receipt);
  const operation = path.join(folder('operations'), hash(receipt.opId) + '.json');
  const pending = readJson(history);
  if (!pending?.coveragePending || pending.opId !== receipt.opId || pending.newRev !== receipt.newRev ||
      !isDeepStrictEqual(pending.coveredRange, receipt.coveredRange) || !isDeepStrictEqual(readJson(operation), receipt)) {
    throw Error('待确认存档回执不一致');
  }
  try {
    writeAtomicJson(operation, { ...receipt, coveragePending: false });
    writeAtomicJson(history, { ...pending, coveragePending: false });
    cleanup();
  } catch (error) {
    // Revoke both copies so recovery cannot revive a failed acknowledgement from the ledger.
    if (readJson(history)?.coveragePending === false) writeAtomicJson(history, pending);
    if (readJson(operation)?.coveragePending === false) writeAtomicJson(operation, receipt);
    throw error;
  }
}

async function finishOfficialArchive(turn, deps) {
  const { archive } = turn, { coveredRange } = archive.batch;
  let existing;
  if (archive.identity) {
    const live = deps.getAppSession(turn.sessionId);
    if (!live || live.projectId !== turn.projectId || !Array.isArray(live.messages) ||
        identityFor(turn, archive, live.messages, deps).key !== archive.identity.key) {
      throw Error('会话、存档协议或项目在存档期间发生变化，未确认本批，请核对后重试');
    }
    const prior = archive.pendingReceipt;
    if (prior) existing = live.messages.find(m => m?.role === 'assistant' && m.isOoc && !m.tombstone &&
      m.id && m.archiveUpdated && m.archiveOpId === prior.opId && m.archiveSnapshot === prior.snapshot &&
      m.archiveRev === prior.newRev && m.archiveVersion === prior.newVersion && m.archiveLayout === archive.layout &&
      (m.kind === 'save' || m.archivePartialBatch));
  }
  const receipt = archive.stage || archive.pendingReceipt ? await sealCandidate(archive) : sealClassic(turn);
  const after = deps.readArchiveFingerprint(turn.canonicalProjectDir);
  const remaining = archive.remaining ?? coveredRange.remainingUnarchivedCount;
  const payload = { archiveUpdated: !!receipt, archiveVersion: receipt?.newVersion ?? after?.stateVersion ?? null,
    archiveStoryDate: after?.storyDate || '', archiveLayout: archive.layout,
    archivePartialBatch: !!receipt && remaining > 0,
    archiveRemainingTurns: remaining + (receipt ? 0 : coveredRange.coveredTurnRefs.length),
    ...(receipt ? { archiveRev: receipt.newRev, archiveOpId: receipt.opId, archiveSnapshot: receipt.snapshot || '' } : {}) };
  return { payload, report: archive.report, existing, confirm: () => confirmArchive(archive, receipt) };
}

module.exports = { archiveBatch, bindArchive, prepareOfficialArchive, finishOfficialArchive, resolveArchiveOfficialModel };
