'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveCanonicalDir, readBoundedFileNoFollow, isSafeImageFileParam } = require('../storage/safe-fs.cjs');
const { stateDirectory } = require('../storage/book-registry.cjs');
const { canonicalRevForLayout, normalizeLineEndings } = require('./save-core.cjs');
const { detectArchiveLayout, filePath, fileLimit, readSource, layeredKeys } = require('../storage/archive-files.cjs');
const { activeArchiveHistory } = require('../storage/archive-lineage.cjs');
const { loreMetadata } = require('./lore-rules.cjs');
const { readLocalLorebookIndex, readWorldbookFile, indexMaxStage } = require('./worldbook-service.cjs');

class SyncError extends Error {
  constructor(status, message, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const textHash = value => 'sha256:' + digest(normalizeLineEndings(value));
const jsonHash = value => textHash(JSON.stringify(value));
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const pick = (value, fields) => Object.fromEntries(fields.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
const safeName = file => isSafeImageFileParam(file) && !/[/\\:\x00-\x1f]/.test(file) && file !== '.';

function projectDirectory(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || input.split(path.sep).includes('..')) return '';
  let dir = path.resolve(input);
  // Darwin exposes its temporary directories through these system aliases.
  if (process.platform === 'darwin' && /^\/(?:var|tmp)(?:\/|$)/.test(dir)) dir = '/private' + dir;
  const canonical = resolveCanonicalDir(dir);
  return canonical === dir ? canonical : '';
}

function checkedText(file, limit, optional = false) {
  if (optional && !stat(file)) return null;
  const read = readBoundedFileNoFollow(file, limit);
  if (!read.ok) throw new SyncError(read.status === 403 ? 422 : read.status, '无法安全读取同步文件');
  return read.content;
}

function legacyFiles(dir, archetype) {
  const files = { 'record.md': checkedText(path.join(dir, '剧情记录.md'), 512 * 1024) };
  if (archetype === 'rich_tri_v2') {
    files['state.json'] = checkedText(path.join(dir, '关系状态.json'), 256 * 1024);
    const castDir = path.join(dir, '角色智能体');
    const parent = stat(castDir);
    if (parent && !parent.isDirectory()) throw new SyncError(422, '角色智能体目录类型无效');
    const cast = parent && checkedText(path.join(castDir, '配角记忆.json'), 256 * 1024, true);
    if (cast != null) files['cast_memory.json'] = cast;
  }
  return files;
}

function layeredFiles(dir) {
  const files = {};
  for (const key of layeredKeys) {
    const bytes = readSource(filePath(dir, key), key === 'near.md' ? 10000 : fileLimit(key));
    if (bytes === null && ['cast_memory.json', 'chronicle_index.md'].includes(key)) continue;
    if (!bytes) throw new SyncError(422, '分舱存档缺少必需文件');
    files[key] = bytes.toString('utf8');
    if (!Buffer.from(files[key]).equals(bytes)) throw new SyncError(422, '分舱存档含非 UTF-8 内容');
  }
  return files;
}

function archiveSnapshot(dir, archetype) {
  let archiveLayout, files;
  try {
    archiveLayout = detectArchiveLayout(dir);
    files = archiveLayout === 'layered_v2' ? layeredFiles(dir) : legacyFiles(dir, archetype);
  } catch (err) {
    if (err instanceof SyncError) throw err;
    if (err.code === 'UNSUPPORTED_ARCHIVE_LAYOUT') throw new SyncError(409, '存档布局不受支持', err.code);
    throw new SyncError(422, '无法安全读取存档布局');
  }
  return { files, archiveLayout, rev: canonicalRevForLayout(files, archiveLayout),
    hashes: Object.fromEntries(Object.entries(files).map(([key, value]) => [key, textHash(value)])) };
}

function documentSnapshot(dir, name, limit, optional, since) {
  const content = checkedText(path.join(dir, name), limit, optional);
  const sha256 = content === null ? '' : textHash(content);
  const unchanged = content === null || sha256 === since;
  return { bytes: content === null ? 0 : Buffer.byteLength(content),
    document: { sha256, unchanged, content: unchanged ? null : content } };
}

function loreSnapshot(dir, ids) {
  const loreDir = path.join(dir, '世界书');
  const summaries = [], entries = [];
  const seenIds = new Set();
  const folder = stat(loreDir);
  if (folder && !folder.isDirectory()) throw new SyncError(422, '世界书目录类型无效');
  const index = folder && stat(path.join(loreDir, 'index.json'));
  if (index) {
    if (!index.isFile()) throw new SyncError(422, '世界书索引类型无效');
    const info = readLocalLorebookIndex(dir);
    if (!info || !Array.isArray(info.index.entries)) throw new SyncError(422, '无法读取世界书索引');
    const defaultMaxStage = indexMaxStage(info.index);
    for (const row of info.index.entries) {
      if (!safeName(row?.file) || !/\.md$/i.test(row.file)) continue;
      const entryId = String(row.id || row.file || '').trim();
      if (!entryId || /[,\r\n\0]/.test(entryId) || seenIds.has(entryId)) continue;
      const file = stat(path.join(loreDir, row.file));
      if (!file?.isFile()) continue;
      const read = readWorldbookFile(info.loreDirReal, row.file, 128 * 1024);
      if (!read.ok) throw new SyncError(read.status === 403 ? 422 : read.status, '无法安全读取世界书条目');
      seenIds.add(entryId);
      const fields = loreMetadata(row, defaultMaxStage);
      const { category, priority, minStage, maxStage } = fields;
      const base = { entryId, file: row.file, title: String(row.title || row.file), category, priority, minStage, maxStage };
      const meta = { ...base, ...fields };
      const hashes = { contentSha256: textHash(read.content), metaSha256: jsonHash(meta), sizeBytes: read.sizeBytes };
      summaries.push({ ...base, ...hashes });
      if (!ids || ids.has(base.entryId)) entries.push({ ...meta, ...hashes, content: read.content });
    }
  }
  return { summaries, entries, manifestHash: jsonHash(summaries) };
}

const historyFields = ['saveId', 'opId', 'parentRev', 'newRev', 'newVersion', 'coversUpToMsgId',
  'coveredTurnRefs', 'sourceDevice', 'createdAtMs'];

function* committedHistory(state, dir, bookId) {
  const history = stateDirectory(state, dir, ['archive-tx', bookId, 'history'], false);
  if (!history) return;
  // A restore can return the book to its legacy layout. Later layered receipts stay in the audit log.
  const legacy = detectArchiveLayout(dir) === 'legacy_v1';
  for (const entry of fs.readdirSync(history, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const row = JSON.parse(checkedText(path.join(history, entry.name), 16 * 1024 * 1024));
    if (!row.coveragePending && !(legacy && row.archiveLayout === 'layered_v2')) yield row;
  }
}

function archiveHistory(state, dir, bookId, limit = 50, archive) {
  if ((archive?.archiveLayout ?? detectArchiveLayout(dir)) === 'layered_v2') {
    return activeArchiveHistory({ stateDir: state, projectDir: dir, bookId }, archive ?? { files: layeredFiles(dir) },
      limit, row => pick(row, historyFields));
  }
  const rows = Array.from(committedHistory(state, dir, bookId), row => pick(row, historyFields));
  return rows.sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, limit);
}

const imageLimit = 25 * 1024 * 1024;
const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.avif': 'image/avif', '.heic': 'image/heic' };

function localImage(cache, file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > imageLimit) return null;
    const key = JSON.stringify([file, st.ino, st.size, st.mtimeMs]);
    let result = cache.get(key);
    if (!result) {
      const hash = crypto.createHash('sha256');
      const buf = Buffer.alloc(64 * 1024);
      let sizeBytes = 0, n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        sizeBytes += n;
        if (sizeBytes > imageLimit) return null;
        hash.update(buf.subarray(0, n));
      }
      if (sizeBytes !== st.size || fs.fstatSync(fd).mtimeMs !== st.mtimeMs) throw new SyncError(409, '图片正在变更');
      result = { sha256: hash.digest('hex'), sizeBytes, mime: imageTypes[path.extname(file).toLowerCase()] || 'application/octet-stream' };
    }
    cache.delete(key);
    cache.set(key, result);
    if (cache.size > 4096) cache.delete(cache.keys().next().value);
    return result;
  } finally { fs.closeSync(fd); }
}

async function imageManifest(deps, cache, entry, pid, dir, det) {
  const images = [];
  const galleryDir = path.join(dir, '人设图');
  const folder = stat(galleryDir);
  async function remote(fileParam) {
    const query = new URLSearchParams({ project: pid, file: fileParam });
    const res = await deps.sidecarRequest(entry, 'GET', '/api/image?' + query);
    if (res.status === 404) return null;
    if (res.status !== 200 || !Buffer.isBuffer(res.buffer)) throw new SyncError(502, '图片服务异常');
    if (res.buffer.length > imageLimit) return null;
    const mime = res.headers?.['content-type']?.split(';')[0] || imageTypes[path.extname(fileParam)] || 'image/png';
    return { sha256: digest(res.buffer), sizeBytes: res.buffer.length, mime };
  }
  for (const g of det.gallery || []) {
    if (!safeName(g?.filename) || (folder && !folder.isDirectory())) continue;
    const file = path.join(galleryDir, g.filename);
    const st = folder && stat(file);
    if (st && !st.isFile()) continue;
    const data = st ? localImage(cache, file) : await remote(g.filename);
    if (data) images.push({ assetKey: 'gallery:' + g.filename, kind: 'gallery', fileParam: g.filename,
      label: g.label || g.filename, group: g.group || 'other', ...data,
      downloadPath: deps.rewriteImageUrl(pid, g.filename, false), sceneId: '', msgId: '', caption: '' });
  }
  for (const sc of det.scenes || []) {
    if (!safeName(sc?.id)) continue;
    const fileParam = 'scene:' + sc.id;
    const hasVersion = Boolean(sc.updatedAt || sc.createdAt || sc.sizeBytes);
    const scKey = JSON.stringify(['scene', pid, sc.id, sc.updatedAt || sc.createdAt || 0, sc.sizeBytes || 0]);
    const cached = cache.get(scKey);
    const now = Date.now();
    let data = cached && (!cached.expiresAtMs || cached.expiresAtMs > now) ? cached.data : null;
    if (!data) {
      data = await remote(fileParam);
      if (data) {
        cache.set(scKey, { data, expiresAtMs: hasVersion ? 0 : now + 300_000 });
        if (cache.size > 4096) cache.delete(cache.keys().next().value);
      }
    } else {
      cache.delete(scKey);
      cache.set(scKey, cached);
    }
    if (data) images.push({ assetKey: fileParam, kind: 'scene', fileParam, label: sc.label || sc.caption || sc.id,
      group: 'scene', ...data, downloadPath: deps.rewriteImageUrl(pid, fileParam, false),
      sceneId: sc.id, msgId: sc.msgId || '', caption: sc.caption || '' });
  }
  return images;
}

module.exports = { SyncError, stat, pick, safeName, projectDirectory, jsonHash, archiveSnapshot,
  documentSnapshot, loreSnapshot, archiveHistory, committedHistory, imageManifest };
