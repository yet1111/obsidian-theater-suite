'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { SAFE_ID_RE, resolveCanonicalDir } = require('../storage/safe-fs.cjs');
const { SyncError } = require('./sync-files.cjs');
const { UNCHANGED } = require('../storage/app-sessions-store.cjs');

const RP_MARKERS = ['GEMINI.md', '剧情记录.md', '关系状态.json', '世界书', '女主_人设档案.md', '角色设定.md'];

function defaultScratchRoot() {
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), '.gemini');
  return path.join(geminiDir, 'antigravity', 'scratch');
}

function defaultTrashDir() {
  return path.join(os.homedir(), '.Trash');
}

function fallbackIsLoopback(address) {
  const raw = String(address || '').split('%')[0].toLowerCase();
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
}

function hasRpMarker(dirPath) {
  return RP_MARKERS.some((name) => {
    const st = fs.lstatSync(path.join(dirPath, name), { throwIfNoEntry: false });
    return Boolean(st && !st.isSymbolicLink() && (st.isFile() || st.isDirectory()));
  });
}

function validateManagedNovelPath(rawPath, allowedRoots) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new SyncError(404, '未找到有效的小说项目目录', 'PROJECT_NOT_FOUND');
  }
  const trimmed = rawPath.trim();
  const lstat = fs.lstatSync(trimmed, { throwIfNoEntry: false });
  if (!lstat) throw new SyncError(404, '目标小说目录不存在', 'PROJECT_NOT_FOUND');
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new SyncError(403, '仅允许移除受管书架内的真实小说目录', 'PROJECT_OUTSIDE_MANAGED_ROOT');
  }
  const realTarget = resolveCanonicalDir(trimmed);
  if (!realTarget) throw new SyncError(404, '目标小说目录不存在', 'PROJECT_NOT_FOUND');

  const roots = allowedRoots.map(resolveCanonicalDir).filter(Boolean);
  const parentDir = path.dirname(realTarget);
  const baseName = path.basename(realTarget);
  const isDirectManagedChild = Boolean(baseName && baseName !== '.' && baseName !== '..' &&
    roots.some((rootReal) => realTarget !== rootReal && parentDir === rootReal));
  if (!isDirectManagedChild || !hasRpMarker(realTarget)) {
    throw new SyncError(403, '该书位于受管书架目录之外，请在访达中手动移除', 'PROJECT_OUTSIDE_MANAGED_ROOT');
  }
  return realTarget;
}

function trashStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function moveDirectoryToTrash(realTarget, trashDir) {
  fs.mkdirSync(trashDir, { recursive: true, mode: 0o700 });
  const trashStat = fs.lstatSync(trashDir, { throwIfNoEntry: false });
  if (!trashStat || trashStat.isSymbolicLink() || !trashStat.isDirectory()) {
    throw new SyncError(500, '无法访问系统废纸篓目录', 'TRASH_UNAVAILABLE');
  }
  const realTrash = resolveCanonicalDir(trashDir);
  if (!realTrash || realTrash === realTarget || realTrash.startsWith(realTarget + path.sep)) {
    throw new SyncError(500, '废纸篓路径异常，已中止移除', 'TRASH_UNAVAILABLE');
  }

  const baseName = path.basename(realTarget);
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidateName = attempt === 0
      ? baseName
      : `${baseName}-${trashStamp()}-${crypto.randomBytes(2).toString('hex')}`;
    const dest = path.join(realTrash, candidateName);
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
    try {
      fs.renameSync(realTarget, dest);
      return { trashedName: candidateName, trashedPath: dest };
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'ENOTEMPTY')) continue;
      throw new SyncError(500, '移入废纸篓失败，请在访达中手动移除', 'TRASH_MOVE_FAILED');
    }
  }
  throw new SyncError(500, '废纸篓存在过多重名目录，请清理后重试', 'TRASH_MOVE_FAILED');
}

function createDesktopNovelService(deps) {
  const {
    ctx,
    findRpSidecar,
    resolveProjectInfo,
    acquireProjectArchiveLock,
    listAppSessionsForProject,
    loadAppSessionsStore,
    saveAppSessionsStore,
    activeStreams,
    agyHotPool,
    broadcastAppEvent,
    lifecycle,
  } = deps;

  const isLoopback = typeof ctx?.isLoopbackPeer === 'function' ? ctx.isLoopbackPeer : fallbackIsLoopback;
  const allowedRoots = Array.isArray(ctx?.allowedNovelRoots) && ctx.allowedNovelRoots.length > 0
    ? ctx.allowedNovelRoots
    : [defaultScratchRoot()];
  const trashDir = typeof ctx?.trashDir === 'string' && ctx.trashDir.trim()
    ? ctx.trashDir.trim()
    : defaultTrashDir();

  function purgeProjectSessions(projectId) {
    if (typeof deps.mutateAppSessions === 'function') {
      const res = deps.mutateAppSessions(({ sessions }) => {
        let removed = 0;
        for (const [sid, session] of Object.entries(sessions || {})) {
          if (session && session.projectId === projectId) {
            delete sessions[sid];
            removed += 1;
          }
        }
        return removed > 0 ? removed : UNCHANGED;
      });
      return res === false ? 0 : res;
    }
    const store = loadAppSessionsStore();
    let removed = 0;
    for (const [sid, session] of Object.entries(store.sessions || {})) {
      if (session && session.projectId === projectId) {
        delete store.sessions[sid];
        removed += 1;
      }
    }
    if (removed > 0) saveAppSessionsStore(store);
    return removed;
  }

  async function deleteDesktopNovel({ req, current, body, signal }) {
    const peer = req?.socket?.remoteAddress;
    if (!isLoopback(peer)) {
      throw new SyncError(403, '仅允许在本机 Mac 上删除书目', 'LOOPBACK_ONLY');
    }
    const projectId = String(body?.project || '').trim();
    if (!SAFE_ID_RE.test(projectId)) {
      throw new SyncError(400, '无效项目 ID', 'INVALID_PROJECT_ID');
    }
    const expectedName = typeof body?.expectedName === 'string' ? body.expectedName.trim() : '';
    const runState = { aborted: Boolean(signal?.aborted), cancelArchiveWait: null };
    const onAbort = () => {
      runState.aborted = true;
      runState.cancelArchiveWait?.();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let release = null;
    try {
      release = await acquireProjectArchiveLock(projectId, runState, () => {});
      if (!release || runState.aborted || lifecycle?.shuttingDown) {
        throw new SyncError(503, '请求已取消');
      }

      const projectSessions = listAppSessionsForProject(projectId);
      if (projectSessions.some((s) => activeStreams.has(s.id))) {
        throw new SyncError(409, '该书正在生成中，请先停止生成后再删除', 'PROJECT_BUSY');
      }

      const entry = await findRpSidecar(current);
      const rp = await resolveProjectInfo(entry, projectId);
      if (!rp?.found || !rp?.project || rp.project.id !== projectId) {
        throw new SyncError(404, '未找到目标小说项目', 'PROJECT_NOT_FOUND');
      }
      if (expectedName && rp.project.name !== expectedName) {
        throw new SyncError(409, '书目信息已变化，请刷新书架后重试', 'PROJECT_MISMATCH');
      }

      const realTarget = validateManagedNovelPath(rp.project.path, allowedRoots);
      await agyHotPool?.evictProject(realTarget);
      if (listAppSessionsForProject(projectId).some((s) => activeStreams.has(s.id))) {
        throw new SyncError(409, '该书正在生成中，请先停止生成后再删除', 'PROJECT_BUSY');
      }
      const { trashedName } = moveDirectoryToTrash(realTarget, trashDir);
      const removedSessions = purgeProjectSessions(projectId);
      broadcastAppEvent?.('novels_updated', {
        action: 'deleted',
        projectId,
        name: rp.project.name,
      });

      return {
        ok: true,
        projectId,
        name: rp.project.name,
        trashedName,
        removedSessions,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      release?.();
    }
  }

  return { deleteDesktopNovel };
}

module.exports = {
  createDesktopNovelService,
  validateManagedNovelPath,
  moveDirectoryToTrash,
};
