'use strict';

const fs = require('fs');
const path = require('path');
const MODEL_ID_RE = /^[a-zA-Z0-9._:-]{2,80}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
function isSafeImageFileParam(file) {
  if (typeof file !== 'string' || !file || file.length > 260) return false;
  if (file.includes('\0') || file.includes('..') || file.startsWith('/') || file.startsWith('\\')) return false;
  return true;
}

function resolveCanonicalDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return '';
  try {
    const real = fs.realpathSync(dirPath.trim());
    const st = fs.statSync(real);
    return st.isDirectory() ? real : '';
  } catch {
    return '';
  }
}
function readBoundedFileNoFollow(filePath, maxBytes = 128 * 1024) {
  let fd = -1;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, status: 403, error: '拒绝读取非普通文件或符号链接' };
    if (st.size > maxBytes) return { ok: false, status: 413, error: '文件体积超过限制' };
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(32 * 1024, Math.max(4096, st.size || 4096)));
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, status: 413, error: '文件体积超过限制' };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, content: Buffer.concat(chunks, total).toString('utf8'), sizeBytes: total };
  } catch (err) {
    if (err?.code === 'ELOOP') return { ok: false, status: 403, error: '拒绝读取符号链接' };
    return { ok: false, status: 404, error: '文件不存在' };
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}
function safeResolveInside(rootReal, relPath) {
  try {
    const target = fs.realpathSync(path.join(rootReal, relPath));
    if (!target.startsWith(rootReal + path.sep)) return '';
    return target;
  } catch {
    return '';
  }
}

function extractFilename(v) {
  if (!v) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'object' && typeof v.filename === 'string') return v.filename.trim();
  return '';
}

module.exports = {
  extractFilename, MODEL_ID_RE, SAFE_ID_RE, REQUEST_ID_RE, isSafeImageFileParam,
  resolveCanonicalDir, readBoundedFileNoFollow, safeResolveInside
};
