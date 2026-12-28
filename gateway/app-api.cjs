'use strict';

// Assembly and HTTP boundary for the native 指尖剧场 API.
const path = require('path');
const { createRelayManager } = require('./relay-engine.cjs');
const { ensureGatewayId, createStreamJobStore } = require('./stream-jobs.cjs');
const { terminateChildProcess } = require('./services/chat-turn-helpers.cjs');
const { createSceneBridge } = require('./services/scene-bridge.cjs');
const { createRpSidecarBridge } = require('./services/rp-sidecar-bridge.cjs');
const { createChatTurnHelpers } = require('./services/chat-turn-helpers.cjs');
const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');
const { createProjectArchiveLock } = require('./storage/project-archive-lock.cjs');
const { createEventBus } = require('./services/event-bus.cjs');
const { createAgyModelsQuota } = require('./services/agy-models-quota.cjs');
const { createSessionHealth } = require('./services/session-health.cjs');
const { createChatTurnPrepare } = require('./services/chat-turn-prepare.cjs');
const { createChatTurnStream } = require('./services/chat-turn-stream.cjs');
const { createChatTurnPersistence } = require('./services/chat-turn-persistence.cjs');
const { createChatRelayRunner } = require('./services/chat-relay-runner.cjs');
const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
const { createChatOfficialEvents } = require('./services/chat-official-events.cjs');
const { createChatOfficialRunner } = require('./services/chat-official-runner.cjs');
const { createAgyHotProcessPool } = require('./services/agy-hot-process-pool.cjs');
const { createChatTurnService } = require('./services/chat-turn-service.cjs');
const { createBootstrapRoutes } = require('./routes/bootstrap-routes.cjs');
const { createTheaterViewService } = require('./services/theater-view-service.cjs');
const { createTheaterRoutes } = require('./routes/theater-routes.cjs');
const { createSessionRoutes } = require('./routes/session-routes.cjs');
const { createChatRoutes } = require('./routes/chat-routes.cjs');
const { createRelayRoutes } = require('./routes/relay-routes.cjs');
const { createLoreRoutes } = require('./routes/lore-routes.cjs');
const { createToolsRoutes } = require('./routes/tools-routes.cjs');
const { createDirectorSceneRoutes } = require('./routes/director-scene-routes.cjs');

const { createSyncService } = require('./services/sync-service.cjs');
const { AUTH } = require('./gateway/desktop-auth.cjs');
const { createDesktopRoutes } = require('./routes/desktop-routes.cjs');
const { createForkMergeService } = require('./services/fork-merge-service.cjs');
const { createDesktopArchiveService } = require('./services/desktop-archive-service.cjs');
const { createDesktopNovelService } = require('./services/desktop-novel-service.cjs');
const { createCardImportService } = require('./services/card-import-service.cjs');
const { createForkRoutes } = require('./routes/fork-routes.cjs');
const { createDesktopNovelRoutes } = require('./routes/desktop-novel-routes.cjs');
const { createSyncRoutes } = require('./routes/sync-routes.cjs');

function createAppApi(ctx) {
  const lifecycle = { shuttingDown: false };
  const activeStreams = new Map();
  const gatewayId = ensureGatewayId(ctx.STATE);
  const streamJobs = createStreamJobStore(ctx.STATE);
  const agyHotPoolIdleMs = ctx.agyHotPoolIdleMs ?? (Number(process.env.AGY_HOT_POOL_IDLE_MS) || 10 * 60 * 1000);
  const agyHotPool = createAgyHotProcessPool({ idleMs: agyHotPoolIdleMs });
  const deps = {
    ...ctx, ctx, lifecycle, activeStreams, streamJobs,
    agyHotPool,
    gatewayId,
    relayManager: ctx.relayManager ?? createRelayManager(ctx.STATE),
    AGY_BIN: ctx.agyBin || process.env.AGY_CLI_BIN || path.join(require('os').homedir(), '.local/bin/agy'),
    ...require('./storage/safe-fs.cjs'),
    ...require('./services/app-limits.cjs'),
    ...require('./services/worldbook-service.cjs'),
    ...require('./services/scene-bridge.cjs'),
    ...require('./relay-engine.cjs'),
    ...require('./ccs-bridge.cjs'),
    ...require('./local-rp-adapter.cjs'),
    terminateChildProcess,
  };
  Object.assign(deps, createRpSidecarBridge(deps));
  Object.assign(deps, createChatTurnHelpers(deps));
  Object.assign(deps, createAppSessionsStore(deps));
  Object.assign(deps, createProjectArchiveLock(deps));
  Object.assign(deps, createEventBus(deps));
  Object.assign(deps, createAgyModelsQuota(deps));
  Object.assign(deps, createSessionHealth(deps));
  Object.assign(deps, createChatTurnPrepare(deps));
  Object.assign(deps, createChatTurnStream(deps));
  Object.assign(deps, createChatTurnPersistence(deps));
  Object.assign(deps, createChatRelayRunner(deps));
  Object.assign(deps, createChatOfficialPrompt(deps));
  Object.assign(deps, createChatOfficialEvents(deps));
  Object.assign(deps, createChatOfficialRunner(deps));
  Object.assign(deps, createChatTurnService(deps));
  Object.assign(deps, createSceneBridge(deps));
  Object.assign(deps, createTheaterViewService(deps));
  Object.assign(deps, createSyncService(deps));
  Object.assign(deps, createForkMergeService(deps), createDesktopArchiveService(deps), createDesktopNovelService(deps), createCardImportService(deps));
  const desktopForks = createForkRoutes(deps);
  const desktopNovels = createDesktopNovelRoutes(deps);
  const routes = {
    ...desktopForks.routes,
    ...desktopNovels.routes,
    ...createDesktopRoutes(deps),
    ...createSyncRoutes(deps),
    ...createBootstrapRoutes(deps),
    ...createTheaterRoutes(deps),
    ...createSessionRoutes(deps),
    ...createChatRoutes(deps),
    ...createRelayRoutes(deps),
    ...createLoreRoutes(deps),
    ...createToolsRoutes(deps),
    ...createDirectorSceneRoutes(deps),
  };
  async function handleAppApi(req, res, u, current, opts = {}) {
    const request = { req, res, u, current, desktopSession: opts.desktopSession, appAuthed: opts.appAuthed };
    if (req.method === 'GET' && u.pathname === '/__app_api/ping') return routes['GET /__app_api/ping'](request);
    if (req.method === 'GET' && u.pathname === AUTH + 'session') return routes['GET ' + u.pathname](request);
    const publicLogin = req.method === 'POST' && u.pathname === AUTH + 'login' && opts.allowPublicAuthRoute;
    if (!publicLogin && opts.isAuthenticated !== true) return ctx.sendJson(res, 401, { ok: false, error: '未认证的 App 接口请求' });
    const getRoute = routes['GET ' + u.pathname];
    if (req.method === 'GET' && getRoute) return getRoute(request);
    if (req.method !== 'POST') return ctx.sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    let body = {};
    try {
      const maxBody = u.pathname === '/__app_api/novels/import-card'
        ? Math.max(ctx.MAX_JSON_BODY || 0, 8 * 1024 * 1024) :
        u.pathname === '/__app_api/scene/import'
        ? Math.max(ctx.MAX_JSON_BODY || 0, 6 * 1024 * 1024) :
        u.pathname === '/__app_api/sync/push'
        ? (ctx.MAX_SYNC_PUSH_BODY || Math.max(ctx.MAX_JSON_BODY || 0, 2 * 1024 * 1024)) :
        ['/__app_api/desktop/forks/resolve', '/__app_api/desktop/archive/commit'].includes(u.pathname)
          ? Math.max(ctx.MAX_JSON_BODY || 0, 2 * 1024 * 1024) : ctx.MAX_JSON_BODY;
      const raw = (await ctx.readRawBody(req, maxBody)).toString('utf8');
      body = raw ? JSON.parse(raw) : {};
    } catch (err) {
      if (err && /Body too large/i.test(String(err.message || ''))) {
        return ctx.sendJson(res, 413, { ok: false, error: '请求体过大' });
      }
      return ctx.sendJson(res, 400, { ok: false, error: '请求 JSON 格式错误' });
    }
    if (res.destroyed) return;
    const route = routes['POST ' + u.pathname];
    if (route) return route({ ...request, body });
    return ctx.sendJson(res, 404, { ok: false, error: 'Unknown app API endpoint' });
  }
  function shutdown() {
    lifecycle.shuttingDown = true;
    desktopForks.shutdown();
    desktopNovels.shutdown();
    deps.shutdownSync?.();
    deps.shutdownEvents();
    deps.shutdownChatTurns();
    streamJobs.shutdown?.();
  }
  return { handleAppApi, broadcastAppEvent: deps.broadcastAppEvent, shutdown };
}

module.exports = { createAppApi, terminateChildProcess };
