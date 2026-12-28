'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createDir, syncDir } = require('./book-registry.cjs');
const { resolveCanonicalDir } = require('./safe-fs.cjs');

const names = Object.freeze({ 'record.md': '剧情记录.md', 'near.md': '存档/近场.md',
  'state.json': '关系状态.json', 'cast_memory.json': '角色智能体/配角记忆.json',
  'chronicle_index.md': '存档/编年史/INDEX.md', 'AGENTS.md': 'AGENTS.md' });
const volumeLimit = 128 * 1024;
const legacyKeys = Object.freeze(['record.md', 'state.json', 'cast_memory.json']);
const layeredKeys = Object.freeze(Object.keys(names).filter(key => key !== 'AGENTS.md'));
const fileLimit = key => (key === 'record.md' ? 512 : 256) * 1024;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const marker = '<!-- ZJ_ARCHIVE_AGENTS_MIRROR -->';

function targetKeys(archetype) {
  if (archetype === 'classic_dual') return ['record.md'];
  if (archetype === 'rich_tri_v2') return legacyKeys;
  // Includes the mirror for WAL / byte integrity only, never for logical revisions.
  if (archetype === 'layered_v2') return Object.keys(names);
  throw Error('未知盘面类型');
}

function filePath(project, key, create = false) {
  if (!Object.hasOwn(names, key)) throw Error('未知档案文件');
  let parent = project;
  const parts = names[key].split('/');
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    const st = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw Error('拒绝跟随档案父目录链接');
    if (!st && create) createDir(parent);
  }
  return path.join(parent, parts.at(-1));
}

// Rollback and restore must nominate managed parents explicitly. Never remove their contents.
const managedDirs = ['存档', '存档/编年史', '角色智能体'];

function missingDirs(project) {
  return managedDirs.filter(dir => !fs.lstatSync(path.join(project, dir), { throwIfNoEntry: false }));
}

function cleanDirs(project, missing) {
  if (!missing?.length) return;
  for (const rel of [...managedDirs].reverse()) {
    if (!missing.includes(rel)) continue;
    const dir = path.join(project, rel);
    if (path.dirname(dir) !== project && !fs.lstatSync(path.dirname(dir), { throwIfNoEntry: false })?.isDirectory()) continue;
    try {
      fs.rmdirSync(dir);
      syncDir(path.dirname(dir));
    } catch (err) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
    }
  }
}

function readSource(target, limit) {
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Error('档案必须为普通文件');
    if (st.size > limit) throw Error('档案超过读取上限');
    const bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw Error('档案读取期间发生变更');
      offset += n;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) throw Error('档案读取期间发生变更');
    return bytes;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function readDisk(project, archetype) {
  const files = {}, hashes = {};
  let utf8 = true;
  for (const key of targetKeys(archetype)) {
    const bytes = readSource(filePath(project, key), fileLimit(key));
    hashes[key] = bytes === null ? null : hash(bytes);
    if (bytes !== null) {
      files[key] = bytes.toString('utf8');
      utf8 &&= bytes.equals(Buffer.from(files[key]));
    }
  }
  return { files, hashes, utf8 };
}

function sameHashes(a, b) {
  return Object.keys(a).every(k => a[k] === b[k]) && Object.keys(a).length === Object.keys(b).length;
}

function invalidLayout() {
  return Object.assign(Error('存档布局声明不可校验或不受支持'), { code: 'UNSUPPORTED_ARCHIVE_LAYOUT' });
}

function layoutOf(files) {
  let layout;
  if (files['state.json'] != null) {
    try {
      layout = JSON.parse(files['state.json'])?.archive_layout;
    } catch {
      // Legacy manual edits may be incomplete. Never downgrade a damaged layout declaration.
      if (files['state.json'].includes('archive_layout')) throw invalidLayout();
    }
  }
  if (layout != null && layout !== 'legacy_v1' && layout !== 'layered_v2') throw invalidLayout();
  if (Object.hasOwn(files, 'near.md') || Object.hasOwn(files, 'chronicle_index.md')) return 'layered_v2';
  return layout ?? 'legacy_v1';
}

function detectArchiveLayout(projectDir) {
  const project = resolveCanonicalDir(projectDir);
  if (!project) throw Error('小说目录不存在');
  const files = {};
  for (const key of ['near.md', 'chronicle_index.md']) {
    const entry = fs.lstatSync(filePath(project, key), { throwIfNoEntry: false });
    if (!entry) continue;
    if (!entry.isFile()) throw Error('拒绝跟随存档布局链接');
    files[key] = true;
  }
  const state = readSource(filePath(project, 'state.json'), fileLimit('state.json'));
  if (state !== null) files['state.json'] = state.toString('utf8');
  return layoutOf(files);
}

function supportsLegacyRequest(body) {
  const compatible = obj => [obj?.archiveLayout, obj?.archive_layout, obj?.layout]
    .every(value => value == null || value === '' || value === 'legacy_v1');
  const archive = body?.archive;
  return compatible(body) && compatible(archive) && compatible(archive?.tipFiles) &&
    (!Array.isArray(archive?.commits) || archive.commits.every(compatible));
}

function supportsLegacyArchive(project) {
  try { return detectArchiveLayout(project) === 'legacy_v1'; }
  catch (err) {
    if (err.code === 'UNSUPPORTED_ARCHIVE_LAYOUT') return false;
    throw err;
  }
}

function mirrorHeader(text) {
  if (!text?.includes(marker)) return null;
  const heading = /^#[ \t]+[^\r\n]*剧情记录[ \t]*\r?$/m.exec(text);
  if (!heading || heading.index <= text.indexOf(marker)) throw Error('AGENTS.md 镜像说明头不完整');
  return text.slice(0, heading.index);
}

function headerVersion(text) {
  const head = Buffer.from(text).subarray(0, 2048).toString('utf8');
  const versions = Array.from(head.matchAll(/状态版本[：:]\s*v(\d+)\b/g), m => Number(m[1]));
  if (new Set(versions).size > 1 || (head.includes('状态版本') && !versions.length)) throw Error('存档头部状态版本无效');
  return versions[0];
}

// Keep this preamble and version syntax in sync with lorebook_hook.py.
function nearVersion(text) {
  const prefix = new TextDecoder().decode(Buffer.from(text).subarray(0, 2048), { stream: true });
  const head = prefix.split(/(?:^|[\r\n\u2028\u2029]) {0,3}##[ \t]/, 1)[0];
  let version;
  // Match bare labels too, so a valid version cannot conceal a second malformed one.
  const label = /状态版本(?:[ \t]*[：:][ \t]*v([0-9]+)(?=$|[ \t\r\n\u00a0\u3000\u2028\u2029|｜·，,；;。】）)\]]))?/gu;
  for (const match of head.matchAll(label)) {
    const n = Number(match[1]);
    if (!Number.isSafeInteger(n) || (version !== undefined && version !== n)) throw Error('近场头部状态版本无效或冲突');
    version = n;
  }
  return version;
}

function validateArchive(files, layout) {
  return validateContents(files, layout, layout === 'legacy_v1');
}

// Older gateways sealed legacy snapshots under the layered limits. Only readers use this entry.
function validateStoredArchive(files, layout) {
  return validateContents(files, layout, false);
}

function validateContents(files, layout, legacyWrite) {
  const record = files['record.md'], near = files['near.md'];
  const warnings = [];
  for (const [key, value] of Object.entries(files)) {
    if (!Object.hasOwn(names, key) || typeof value !== 'string' || Buffer.from(value).toString('utf8') !== value ||
        Buffer.byteLength(value) > fileLimit(key)) throw Error('档案文件名、UTF-8 或长度无效');
  }
  if (!record?.trim() || !files['state.json']?.trim()) throw Error('缺少剧情记录或关系状态');
  const state = JSON.parse(files['state.json']);
  const storyVersion = state?.state_version;
  if (!Number.isSafeInteger(storyVersion) || storyVersion < 0 || headerVersion(record) !== storyVersion) {
    throw Error('剧情记录与关系状态版本不一致');
  }
  const maxStage = layout === 'layered_v2' ? 12 : 10;
  if (!Number.isInteger(state.stage) || state.stage < 0 || state.stage > maxStage) {
    throw Error(`阶段须为 0–${maxStage}`);
  }
  if (Object.hasOwn(state, 'recent_summary')) {
    const limit = legacyWrite ? 180 : 260;
    const points = typeof state.recent_summary === 'string' ? Array.from(state.recent_summary).length : Infinity;
    if (points > limit) throw Error(`recent_summary 须为 ${limit} 字以内的文本`);
    if (points > 180) warnings.push('recent_summary 超过 180 字建议长度');
  }
  if (layoutOf(files) !== layout || (state.archive_layout != null && state.archive_layout !== layout)) {
    throw Error('存档布局与声明不一致');
  }
  const recordBytes = Buffer.byteLength(record);
  if (legacyWrite && recordBytes > 18000) throw Error('剧情记录超过 18,000 B 硬限');
  if (recordBytes > 21500) throw Error('剧情记录超过 21,500 B 硬限');
  if (recordBytes > 17000) warnings.push('剧情记录超过 17,000 B 控量目标');
  if (layout === 'layered_v2') {
    if (!near?.trim()) throw Error('分舱存档缺少有效近场');
    if (Buffer.byteLength(files['chronicle_index.md'] ?? '') > volumeLimit) {
      warnings.push('当前编年史超过 128 KiB，下次迁入闭场时将整卷保留在父底本');
    }
    const size = Buffer.byteLength(near);
    if (size > 10000) throw Error('近场超过 10,000 B 硬限');
    if (size >= 8000) warnings.push('近场已达 8,000 B，建议按整场轮转');
    else if (size >= 6000) warnings.push('近场已达 6,000 B 预警线');
    const version = nearVersion(near);
    if (version !== undefined && version !== storyVersion) throw Error('近场版本不一致');
  }
  if (files['cast_memory.json'] !== undefined) {
    const cast = JSON.parse(files['cast_memory.json']);
    if (!cast || typeof cast !== 'object' || Array.isArray(cast) ||
        (Object.hasOwn(cast, 'state_version') && cast.state_version !== storyVersion)) throw Error('配角记忆或版本无效');
  }
  const agents = files['AGENTS.md'];
  const header = mirrorHeader(agents);
  if (header !== null) {
    if (Buffer.byteLength(agents) >= 24000) throw Error('AGENTS.md 必须小于 24,000 B');
    if (agents !== header + record) throw Error('AGENTS.md 镜像逐字节不一致');
  }
  return { storyVersion, warnings, agentsHeaderBytes: header === null ? null : Buffer.byteLength(header),
    mirrorSha256: header === null ? null : hash(agents) };
}

module.exports = { names, volumeLimit, legacyKeys, layeredKeys, fileLimit, hash, filePath, targetKeys, readSource, readDisk,
  supportsLegacyRequest, supportsLegacyArchive,
  sameHashes, layoutOf, detectArchiveLayout, marker, mirrorHeader, nearVersion, validateArchive, validateStoredArchive,
  missingDirs, cleanDirs };
