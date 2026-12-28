'use strict';

const { SyncError } = require('../services/sync-files.cjs');

function createForkRoutes(deps) {
  const pending = new Set();
  function route(action) {
    return async ({ res, u, current, body }) => {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once?.('close', cancel);
      pending.add(cancel);
      try {
        if (res.destroyed || deps.lifecycle.shuttingDown) throw new SyncError(503, '请求已取消');
        if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body))) throw new SyncError(400, '请求参数无效');
        const result = await action(current, body ?? u.searchParams, controller.signal);
        if (!res.destroyed) return deps.sendJson(res, 200, result);
      } catch (err) {
        if (res.destroyed) return;
        if (err instanceof SyncError) return deps.sendJson(res, err.status, { ok: false, error: err.message, ...(err.code ? { errorCode: err.code } : {}) });
        return deps.sendJson(res, 502, { ok: false, error: '桌面档案处理失败' });
      } finally {
        pending.delete(cancel);
        res.off?.('close', cancel);
      }
    };
  }
  return { routes: {
    'GET /__app_api/desktop/forks': route(deps.desktopForks),
    'GET /__app_api/desktop/forks/detail': route(deps.desktopForkDetail),
    'POST /__app_api/desktop/forks/resolve': route(deps.resolveDesktopFork),
    'POST /__app_api/desktop/archive/propose': route(deps.proposeDesktopArchive),
    'POST /__app_api/desktop/archive/commit': route(deps.commitDesktopArchive),
  }, shutdown() { for (const cancel of pending) cancel(); } };
}

module.exports = { createForkRoutes };
