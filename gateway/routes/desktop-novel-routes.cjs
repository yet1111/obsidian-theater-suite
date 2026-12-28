'use strict';

const { SyncError } = require('../services/sync-files.cjs');

function createDesktopNovelRoutes(deps) {
  const pending = new Set();

  async function handleDeleteNovel({ req, res, current, body }) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once?.('close', cancel);
    pending.add(cancel);
    try {
      if (res.destroyed || deps.lifecycle.shuttingDown) throw new SyncError(503, '请求已取消');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new SyncError(400, '请求参数无效');
      }
      const result = await deps.deleteDesktopNovel({ req, current, body, signal: controller.signal });
      if (!res.destroyed) return deps.sendJson(res, 200, result);
    } catch (err) {
      if (res.destroyed) return;
      if (err instanceof SyncError) {
        return deps.sendJson(res, err.status, {
          ok: false,
          error: err.message,
          ...(err.code ? { errorCode: err.code } : {}),
        });
      }
      return deps.sendJson(res, 500, { ok: false, error: '移除书目失败，请稍后重试' });
    } finally {
      pending.delete(cancel);
      res.off?.('close', cancel);
    }
  }

  async function handleImportCard({ res, body }) {
    try {
      if (res.destroyed || deps.lifecycle.shuttingDown) throw new SyncError(503, '请求已取消');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new SyncError(400, '请求参数无效');
      }
      const result = await deps.importCharacterCard({ body });
      if (!res.destroyed) return deps.sendJson(res, 200, result);
    } catch (err) {
      if (res.destroyed) return;
      if (err instanceof SyncError) {
        return deps.sendJson(res, err.status, {
          ok: false,
          error: err.message,
          ...(err.code ? { errorCode: err.code } : {}),
        });
      }
      return deps.sendJson(res, 500, { ok: false, error: '导入角色卡到 Mac 书架失败，请稍后重试' });
    }
  }

  return {
    routes: {
      'POST /__app_api/desktop/novels/delete': handleDeleteNovel,
      'POST /__app_api/novels/import-card': handleImportCard,
    },
    shutdown() {
      for (const cancel of pending) cancel();
    },
  };
}

module.exports = { createDesktopNovelRoutes };
