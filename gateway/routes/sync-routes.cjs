'use strict';

const { SyncError } = require('../services/sync-files.cjs');
const { SessionCapacityError } = require('../storage/app-sessions-store.cjs');

function createSyncRoutes(deps) {
  function route(action, claim = false, cancellable = false) {
    return async ({ res, u, current, body }) => {
      let status = 200, result;
      const controller = cancellable ? new AbortController() : null;
      const cancel = () => controller.abort();
      if (controller) {
        res.once?.('close', cancel);
        if (res.destroyed) cancel();
      }
      try { result = await action(current, u.searchParams, body, controller?.signal); }
      catch (err) {
        status = err instanceof SyncError ? err.status : 502;
        result = err instanceof SyncError
          ? { ok: false, error: err.message, ...(err.code ? { errorCode: err.code } : {}) }
          : { ok: false, error: '同步读取失败' };
        if (err instanceof SessionCapacityError) {
          result = { ok: false, error: err.code, errorCode: err.code, capacityCode: err.capacityCode, hint: err.message };
        }
      } finally { if (controller) res.off?.('close', cancel); }
      if (!claim) return deps.sendJson(res, status, result);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate', Pragma: 'no-cache' });
      res.end(JSON.stringify(result));
    };
  }
  return { 'GET /__app_api/sync/manifest': route(deps.syncManifest),
    'POST /__app_api/sync/push': route(async (current, params, body, signal) => {
      const result = await deps.syncPush(current, params, body, signal);
      if (result?.sessions?.length) deps.broadcastAppEvent?.('session_updated', { projectId: result.legacyProjectId, bookId: result.bookId, action: 'sync_push' });
      if (result?.archive?.status === 'DIVERGED') deps.broadcastAppEvent?.('fork_created', { projectId: result.legacyProjectId, bookId: result.bookId, forkId: result.archive.forkId });
      return result;
    }, false, true),
    'GET /__app_api/sync/bundle': route(deps.syncBundle),
    'POST /__app_api/sync/relay-export/prepare': route((_current, _params, body) => deps.prepareRelayExport(body)),
    'POST /__app_api/sync/relay-export/claim': route((_current, _params, body) => deps.claimRelayExport(body), true) };
}

module.exports = { createSyncRoutes };
