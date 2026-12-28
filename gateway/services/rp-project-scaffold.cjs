'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveCanonicalDir } = require('../storage/safe-fs.cjs');
const { syncDir } = require('../storage/book-registry.cjs');
const { marker: ARCHIVE_MIRROR_MARKER, mirrorHeader, readSource, filePath, fileLimit } = require('../storage/archive-files.cjs');

const HOOK_TEMPLATE_PATH = path.join(__dirname, '..', 'templates', 'lorebook_hook.py');
const HOOKS_JSON_PAYLOAD = JSON.stringify(
  {
    'rp-lorebook-guard': {
      enabled: true,
      SessionStart: [{ type: 'command', command: 'python3 ./scripts/lorebook_hook.py', timeout: 5 }],
      PreInvocation: [{ type: 'command', command: 'python3 ./scripts/lorebook_hook.py', timeout: 5 }],
    },
  },
  null,
  2,
) + '\n';

function writeFileAtomic(targetPath, content, mode = 0o644) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, content);
      if (mode !== 0o644) fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const bytes = Buffer.from(content);
    if (!readSource(tmpPath, bytes.length)?.equals(bytes)) throw Error('临时文件回读不一致');
    fs.renameSync(tmpPath, targetPath);
    syncDir(dir);
  } finally { fs.rmSync(tmpPath, { force: true }); }
}

function writeLorebookHookScaffold(projectDir) {
  const agentsDir = path.join(projectDir, '.agents');
  const scriptsDir = path.join(agentsDir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true, mode: 0o755 });

  const gitignorePath = path.join(projectDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    writeFileAtomic(gitignorePath, '.agents/.cache/\n.DS_Store\n__pycache__/\n', 0o644);
  }

  writeFileAtomic(path.join(agentsDir, 'hooks.json'), HOOKS_JSON_PAYLOAD, 0o644);
  const hookSrc = fs.readFileSync(HOOK_TEMPLATE_PATH, 'utf8');
  writeFileAtomic(path.join(scriptsDir, 'lorebook_hook.py'), hookSrc, 0o755);
}

function buildArchiveAgentsMd(title, recordContent) {
  const safeTitle = String(title || '当前小说').replace(/[\r\n]+/g, ' ').trim().slice(0, 64) || '当前小说';
  const header = [
    ARCHIVE_MIRROR_MARKER,
    `# 「${safeTitle}」当前自动挂载剧情存档`,
    '',
    '> 本文件作为独立常驻规则文件与 `GEMINI.md` 同步加载，专用于承载最新 `剧情记录.md` 存档（独立享有 `24,000 B` 预算）；请与 `GEMINI.md` 合并遵循，严禁重演停点已发生内容。',
    '',
  ].join('\n');
  return checkedMirror(header, recordContent);
}

function checkedMirror(header, record) {
  if (typeof record !== 'string' || !/\S/.test(record)) throw Error('剧情记录缺失或为空，无法同步镜像');
  const content = header + record;
  if (Buffer.byteLength(content, 'utf8') >= 24000) throw Error('AGENTS.md 必须小于 24,000 B');
  return content;
}

function mirrorText(project, key) {
  const bytes = readSource(filePath(project, key), fileLimit(key));
  if (bytes === null) return null;
  const text = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(text))) throw Error('镜像或剧情记录含非 UTF-8 内容');
  return text;
}

function syncAgentsArchiveMirror(projectDir, title, { forceCreate = false, previousRecord } = {}) {
  const project = resolveCanonicalDir(projectDir);
  if (!project) throw Error('找不到镜像所在的小说目录');
  const agentsPath = filePath(project, 'AGENTS.md');
  const existing = mirrorText(project, 'AGENTS.md');
  let header = mirrorHeader(existing);
  if (header === null && (existing !== null || !forceCreate)) return false;
  // Leading whitespace in the previous body also precedes the heading found by mirrorHeader.
  if (header && previousRecord && existing.endsWith(previousRecord)) {
    const prefix = existing.slice(0, -previousRecord.length);
    if (prefix.includes(ARCHIVE_MIRROR_MARKER) && header.startsWith(prefix) && !header.slice(prefix.length).trim()) header = prefix;
  }
  const record = mirrorText(project, 'record.md');
  const next = header === null ? buildArchiveAgentsMd(title, record) : checkedMirror(header, record);
  const mode = existing === null ? 0o644 : fs.lstatSync(agentsPath).mode & 0o777;
  writeFileAtomic(agentsPath, next, mode);
  if (!readSource(agentsPath, 23999)?.equals(Buffer.from(next))) throw Error('AGENTS.md 镜像回读不一致');
  return true;
}

module.exports = {
  ARCHIVE_MIRROR_MARKER,
  HOOK_TEMPLATE_PATH,
  writeFileAtomic,
  writeLorebookHookScaffold,
  buildArchiveAgentsMd,
  syncAgentsArchiveMirror,
};
