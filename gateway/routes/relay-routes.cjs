'use strict';

function createRelayRoutes(deps) {
  const { sendJson, relayManager, listPublicCcsChannels, loadAppSessionsStoreSafe, computeUsageLedger, importCcsChannels } = deps;
  async function handleRelays({ req, res, u, current, body }) {
    const pathname = u.pathname;

    return sendJson(res, 200, { ok: true, relays: relayManager.listPublicProfiles() });

  }

  async function handleCcsChannels({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      return sendJson(res, 200, listPublicCcsChannels(relayManager));
    } catch (err) {
      return sendJson(res, 500, { ok: false, available: false, channels: [], error: err?.message || '读取 CC-Switch 失败' });
    }

  }

  async function handleUsageLedger({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const projectId = String(u.searchParams.get('project') || '').trim();
      const sessionId = String(u.searchParams.get('sessionId') || '').trim();
      const store = loadAppSessionsStoreSafe();
      return sendJson(res, 200, computeUsageLedger(store.sessions, { projectId, sessionId }));
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || '计算用量账本失败' });
    }

  }

  async function handleRelaysUpsert({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const relay = relayManager.upsertProfile(body);
      return sendJson(res, 200, { ok: true, relay, relays: relayManager.listPublicProfiles() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '保存中转站配置失败' });
    }

  }

  async function handleRelaysDelete({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const deleted = relayManager.deleteProfile(body.id);
      return sendJson(res, 200, { ok: true, deleted, relays: relayManager.listPublicProfiles() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '删除中转站配置失败' });
    }

  }

  async function handleRelaysTest({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const result = await relayManager.testAndFetchModels(body);
      return sendJson(res, 200, { ...result, relays: relayManager.listPublicProfiles() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '中转站测试连接失败' });
    }

  }

  async function handleRelaysDeepTest({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const result = await relayManager.deepTestProfile(body);
      return sendJson(res, 200, { ...result, relays: relayManager.listPublicProfiles() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '中转站真通试跑失败' });
    }

  }

  async function handleCcsImport({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const result = importCcsChannels(relayManager, body.ccsRefs);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '从 CC-Switch 同步通道失败' });
    }

  }

  return { "GET /__app_api/relays": handleRelays,
    "GET /__app_api/ccs/channels": handleCcsChannels,
    "GET /__app_api/usage/ledger": handleUsageLedger,
    "POST /__app_api/relays/upsert": handleRelaysUpsert,
    "POST /__app_api/relays/delete": handleRelaysDelete,
    "POST /__app_api/relays/test": handleRelaysTest,
    "POST /__app_api/relays/deep-test": handleRelaysDeepTest,
    "POST /__app_api/ccs/import": handleCcsImport };
}

module.exports = { createRelayRoutes };
