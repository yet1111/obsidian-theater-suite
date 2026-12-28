'use strict';

const fs = require('fs');
const path = require('path');
const { resolveCanonicalDir, readBoundedFileNoFollow, isSafeImageFileParam } = require('../storage/safe-fs.cjs');

const MIN_STAGE_INT = -2147483648;
const MAX_STAGE_INT = 2147483647;

function parseStageInt(raw, fallback) {
  if (typeof raw !== 'number' && typeof raw !== 'string') return fallback;
  if (typeof raw === 'string' && !raw.trim()) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= MIN_STAGE_INT && n <= MAX_STAGE_INT ? n : fallback;
}

function indexMaxStage(index, fallback = 7) {
  const n = parseStageInt(index?.max_stage, null);
  return n !== null && n >= 0 ? n : fallback;
}
function readLocalLorebookIndex(canonicalProjectDir) {
  if (!canonicalProjectDir) return null;
  try {
    const loreDirReal = resolveCanonicalDir(path.join(canonicalProjectDir, '世界书'));
    if (!loreDirReal || !loreDirReal.startsWith(canonicalProjectDir + path.sep)) return null;
    const readRes = readWorldbookFile(loreDirReal, 'index.json', 256 * 1024);
    if (!readRes.ok) return null;
    const parsed = JSON.parse(readRes.content);
    return parsed && typeof parsed === 'object' ? { loreDirReal, index: parsed } : null;
  } catch {
    return null;
  }
}

function extractIndexKeywords(rawKeywords, limit = 16) {
  const out = [];
  const seen = new Set();
  for (const kw of Array.isArray(rawKeywords) ? rawKeywords : []) {
    const t = typeof kw === 'string' ? kw.trim() : typeof kw?.text === 'string' ? kw.text.trim() : '';
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t.slice(0, 32));
    if (out.length >= limit) break;
  }
  return out;
}

function readLocalLoreEntryFallback(canonicalProjectDir, projectId, entryNeedle) {
  const info = readLocalLorebookIndex(canonicalProjectDir);
  if (!info) return { ok: false, status: 404, error: '当前小说尚未配置世界书目录' };
  const entries = Array.isArray(info.index.entries) ? info.index.entries : [];
  const matched = entries.find(
  (e) =>
  e &&
  typeof e === 'object' &&
  typeof e.file === 'string' &&
  ((typeof e.id === 'string' && e.id.trim() === entryNeedle) || e.file.trim() === entryNeedle),
  );
  if (!matched) return { ok: false, status: 404, error: '未找到对应的世界书条目' };
  const fileName = matched.file.trim();
  if (!isSafeImageFileParam(fileName) || path.extname(fileName).toLowerCase() !== '.md') {
    return { ok: false, status: 400, error: '无效的世界书文件格式' };
  }
  try {
    const readRes = readWorldbookFile(info.loreDirReal, fileName, 128 * 1024);
    if (!readRes.ok) return readRes;
    const defaultMaxStage = indexMaxStage(info.index);
    return {
      ok: true,
      status: 200,
      projectId,
      id: typeof matched.id === 'string' && matched.id.trim() ? matched.id.trim() : fileName,
      file: fileName,
      title: typeof matched.title === 'string' && matched.title.trim() ? matched.title.trim() : fileName,
      category: typeof matched.category === 'string' && matched.category.trim() ? matched.category.trim() : 'background',
      priority: Number.isFinite(Number(matched.priority)) ? Number(matched.priority) : 0,
      minStage: parseStageInt(matched.min_stage, 0),
      maxStage: parseStageInt(matched.max_stage, defaultMaxStage),
      keywords: extractIndexKeywords(matched.keywords, 24),
      regexCount: Array.isArray(matched.regex_patterns) ? matched.regex_patterns.length : 0,
      reminder: typeof matched.reminder === 'string' ? matched.reminder.trim().slice(0, 320) : '',
      content: readRes.content,
      sizeBytes: readRes.sizeBytes,
    };
  } catch {
    return { ok: false, status: 404, error: '世界书文件不存在' };
  }
}
function readWorldbookFile(loreDirReal, fileName, maxBytes) {
  try {
    const target = fs.realpathSync(path.join(loreDirReal, fileName));
    if (!target.startsWith(loreDirReal + path.sep)) return { ok: false, status: 403, error: '世界书路径越界' };
    return readBoundedFileNoFollow(target, maxBytes);
  } catch {
    return { ok: false, status: 404, error: '世界书文件不存在' };
  }
}

module.exports = { readLocalLorebookIndex, extractIndexKeywords, readLocalLoreEntryFallback, readWorldbookFile, indexMaxStage, parseStageInt };
