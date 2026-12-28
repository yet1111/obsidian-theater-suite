'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveCanonicalDir } = require('./safe-fs.cjs');

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function createDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    syncDir(path.dirname(dir));
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  if (!fs.lstatSync(dir).isDirectory()) throw Error('状态路径必须为真实目录');
  return dir;
}

function within(dir, root) {
  return dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

// Resolve even a not-yet-created state root before creating anything in it.
function stateDirectory(stateDir, projectDir, parts, create = true) {
  let ancestor = path.resolve(stateDir);
  const missing = [];
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
    missing.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  let dir = fs.realpathSync(ancestor);
  const destination = path.join(dir, ...missing, ...parts);
  if (within(destination, projectDir) || within(projectDir, destination)) throw Error('状态目录必须与小说目录隔离');
  for (const part of [...missing, ...parts]) {
    if (part === '..' || path.basename(part) !== part) throw Error('非法状态路径');
    const child = path.join(dir, part);
    const st = fs.lstatSync(child, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw Error('状态路径必须为真实目录');
    if (!st && !create) return undefined;
    dir = st ? fs.realpathSync(child) : createDir(child);
    if (within(dir, projectDir)) throw Error('状态目录必须与小说目录隔离');
  }
  return dir;
}

function writeAtomicJson(file, value) {
  const tmp = file + '.' + crypto.randomBytes(16).toString('hex') + '.tmp';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    syncDir(path.dirname(file));
  } finally { fs.rmSync(tmp, { force: true }); }
}

function readJson(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw Error('状态路径必须为普通文件');
      return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
}

function bindingContext(args) {
  const canonicalDir = resolveCanonicalDir(args.projectDir ?? args.canonicalDir);
  if (!canonicalDir) throw Error('小说目录不存在');
  const file = path.join(stateDirectory(args.stateDir, canonicalDir, ['sync-state']), 'books.json');
  const stored = readJson(file);
  if (stored !== undefined && (!stored || typeof stored !== 'object' || Array.isArray(stored))) throw Error('注册表损坏');
  return { canonicalDir, file, books: stored ?? {} };
}

function validateBinding(binding) {
  if (!['rich_tri_v2', 'classic_dual'].includes(binding.archetype) ||
      typeof binding.legacyProjectId !== 'string' || !binding.legacyProjectId.trim()) throw Error('书目绑定字段无效');
}

// All read/modify/write steps are synchronous in the gateway's single writer process.
function ensureBookBinding(args) {
  const { canonicalDir, books, file } = bindingContext(args);
  const current = Object.values(books).find(b => b.canonicalDir === canonicalDir);
  if (current) return current;
  let bookId;
  do { bookId = 'bk_' + crypto.randomBytes(8).toString('hex'); } while (Object.hasOwn(books, bookId));
  const now = Date.now();
  const binding = { bookId, legacyProjectId: args.legacyProjectId, canonicalDir, archetype: args.archetype,
    createdAtMs: now, updatedAtMs: now };
  validateBinding(binding);
  books[bookId] = binding;
  writeAtomicJson(file, books);
  return binding;
}

function rebindBookPath(args) {
  const { canonicalDir, books, file } = bindingContext(args);
  if (!/^bk_[0-9a-f]{16}$/.test(args.bookId) || !Object.hasOwn(books, args.bookId)) throw Error('未知 bookId');
  const occupied = Object.values(books).some(b => b.canonicalDir === canonicalDir && b.bookId !== args.bookId);
  if (occupied) throw Error('目标目录已绑定其他书目');
  const old = books[args.bookId];
  const binding = { ...old, canonicalDir, legacyProjectId: args.legacyProjectId ?? old.legacyProjectId,
    updatedAtMs: Math.max(old.updatedAtMs, Date.now()) };
  validateBinding(binding);
  books[args.bookId] = binding;
  writeAtomicJson(file, books);
  return binding;
}

module.exports = { ensureBookBinding, rebindBookPath, stateDirectory, writeAtomicJson, readJson, syncDir, createDir };
