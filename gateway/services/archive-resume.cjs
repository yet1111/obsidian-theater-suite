'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { names, layeredKeys, hash, readDisk, readSource, sameHashes } = require('../storage/archive-files.cjs');

// The project queue and book lease are both held by the caller. A process exit revokes
// uncommitted retry rights. Only the durable WAL can authorize a receipt after restart.
const tickets = new Map();
const lifetime = 24 * 60 * 60 * 1000;
const maxTickets = 128;
const digest = value => hash(JSON.stringify(value));
const archiveCommands = new Set([hash('归档'), hash('((存档))')]);
const sameArchiveCommand = (left, right) => left?.command === right?.command ||
  (!left?.reason && archiveCommands.has(left?.command) && archiveCommands.has(right?.command));

function checkStage({ dir, dev, ino }) {
  for (const folder of [path.dirname(path.dirname(dir)), path.dirname(dir), dir]) {
    if (!fs.lstatSync(folder).isDirectory()) throw Error('拒绝使用链接或异常候选目录');
  }
  const current = fs.lstatSync(dir, { bigint: true });
  if (fs.realpathSync(dir) !== dir || current.dev !== dev || current.ino !== ino) throw Error('候选目录已被替换');
}

function checkEntries(dir, prefix = '') {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + item.name;
    if (item.isDirectory() && layeredKeys.some(k => names[k].startsWith(rel + '/'))) {
      checkEntries(path.join(dir, item.name), rel + '/');
    } else if (!item.isFile() || !layeredKeys.some(k => names[k] === rel) ||
        fs.lstatSync(path.join(dir, item.name)).nlink !== 1) {
      throw Error('候选目录禁止包含 AGENTS.md、链接或其他非候选文件');
    }
  }
}

function readStage(stage) {
  checkStage(stage);
  checkEntries(stage.dir);
  const disk = readDisk(stage.dir, 'layered_v2');
  checkStage(stage);
  return disk;
}

function readArchiveProtocolSnapshot(projectDir) {
  const parent = path.join(projectDir, '世界书');
  const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (!stat) return { hash: null, bytes: null };
  if (!stat.isDirectory()) throw Error('存档协议目录不是普通目录，请先核对');
  const bytes = readSource(path.join(parent, '00_存档协议.md'), 256 * 1024);
  return bytes === null ? { hash: null, bytes: null } : { hash: hash(bytes), bytes };
}

function archiveProtocol(projectDir) {
  return readArchiveProtocolSnapshot(projectDir).hash;
}

function retryIdentity(turn, archive, storyHash, officialModel, preReadProtocolHash = undefined) {
  const { args: { projectDir, stateDir, bookId }, beforeHashes, baseRev, lineage, batch } = archive;
  const { dev, ino } = fs.lstatSync(projectDir, { bigint: true });
  const scope = digest([stateDir, projectDir, bookId, String(dev), String(ino)]);
  const session = digest([scope, turn.projectId, turn.sessionId]);
  const protocol = archive.pendingReceipt ? null
    : (preReadProtocolHash !== undefined ? preReadProtocolHash : archiveProtocol(projectDir));
  const key = digest(['phone-scene-delta-1', session, lineage.snapshot, lineage.generation, lineage.sceneSource, baseRev,
    beforeHashes, protocol, turn.model, officialModel, turn.rp?.heroineName, storyHash, batch.coveredRange]);
  return { scope, session, key, command: hash(turn.message), protocol };
}

function stillOwned(ticket) {
  try {
    // An older ticket may match a prefilled INDEX. It confers no reuse or deletion rights.
    return ticket.hashes['chronicle_index.md'] === null && sameHashes(readStage(ticket.stage).hashes, ticket.hashes);
  } catch {
    // An unknown entry, hard link, symlink, replacement or unreadable file revokes deletion rights.
    return false;
  }
}

function removeOwned(ticket) {
  if (stillOwned(ticket)) fs.rmSync(ticket.stage.dir, { recursive: true });
  tickets.delete(ticket.opId);
}

function reusableCandidate(identity) {
  let found;
  for (const ticket of tickets.values()) {
    if (ticket.scope !== identity.scope) continue;
    if (Date.now() - ticket.createdAt >= lifetime) {
      // Never sweep unrelated staging directories, even ones named like an operation.
      removeOwned(ticket);
      continue;
    }
    if (!ticket.active || ticket.session !== identity.session) continue;
    if (ticket.key !== identity.key || !sameArchiveCommand(ticket, identity)) {
      ticket.active = false;
      continue;
    }
    found = ticket;
  }
  if (!found) return null;
  if (!stillOwned(found)) {
    tickets.delete(found.opId);
    throw Error('上次候选已变化，无法安全复用。请核对候选后再次发送存档命令以重新生成。');
  }
  if (found.reason) throw Error(found.reason);
  return found;
}

function rememberCandidate(archive, hashes, reason) {
  const { identity, opId, stage } = archive;
  if (!identity) return;
  const prior = tickets.get(opId);
  const createdAt = prior?.createdAt ?? Date.now();
  tickets.set(opId, { ...identity, opId, stage, hashes, reason, createdAt, active: true });
  // Eviction drops authority only. Deleting an unexpired stage (possibly another book)
  // would require its own lease and could erase evidence.
  if (tickets.size > maxTickets) tickets.delete(tickets.keys().next().value);
}

function rejectCandidate(archive, hashes, message) {
  const alternate = archive.identity.command === hash('归档') ? '((存档))' : '归档';
  const reason = message + '。已保留候选，本批未入档。核对后可发送「' + alternate + '」重新生成。';
  rememberCandidate(archive, hashes, reason);
  throw Error(reason);
}

function cleanupCandidate(archive) {
  const { stage, opId, identity, pendingReceipt } = archive;
  const ticket = tickets.get(opId);
  if (pendingReceipt) {
    // Confirmation is independent of any transient model workspace. Lost or modified
    // candidates cannot veto a verified WAL and must never be deleted on its behalf.
    if (ticket && ticket.session === identity.session) removeOwned(ticket);
    return;
  }
  if (!stage) return;
  if (!stillOwned(ticket ?? { stage, hashes: archive.stageHashes })) {
    throw Error('候选目录或内容已变化，未清理，请核对后重试');
  }
  checkStage(stage);
  fs.rmSync(stage.dir, { recursive: true });
  tickets.delete(opId);
}

// The WAL already owns its original range. A newly appended tail is pending, never
// folded into this receipt. Reordered, edited or removed covered messages are conflicts.
function pendingConfirmation(receipt, turn, pending, legacy, fingerprint) {
  const range = receipt.coveredRange;
  if (turn.sessionId !== receipt.archiveSessionId || range?.sessionId !== turn.sessionId) {
    throw Error('本书另一个会话的存档已落盘但尚未确认，请回到原会话再次存档。');
  }
  const ids = range.coveredTurnRefs;
  if (!Array.isArray(ids) || !Array.isArray(range.coveredTurnFingerprints) ||
      range.legacyAnchorId !== legacy?.legacyAnchorId || range.legacyPrefixHash !== legacy?.legacyPrefixHash ||
      !isDeepStrictEqual(ids, pending.slice(0, ids.length).map(m => m.id)) ||
      !isDeepStrictEqual(range.coveredTurnFingerprints, pending.slice(0, ids.length).map(fingerprint))) {
    throw Error('已落盘而未确认的存档与当前剧情发生冲突，请恢复原消息和变体，或从存档前的底本建立分支。');
  }
  return pending.length - ids.length;
}

module.exports = { readStage, checkStage, readArchiveProtocolSnapshot, retryIdentity, reusableCandidate, rememberCandidate, rejectCandidate,
  cleanupCandidate, pendingConfirmation };
