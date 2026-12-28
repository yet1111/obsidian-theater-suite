'use strict';

function createToolsRoutes(deps) {
  const { fetchAgyModels, sendJson, fetchAgyQuota, readMacClipboard, setCaffeinate, broadcastAppEvent } = deps;
  async function handleModels({ req, res, u, current, body }) {
    const pathname = u.pathname;

    const models = await fetchAgyModels(u.searchParams.get('force') === '1');
    return sendJson(res, 200, { ok: true, models });

  }

  async function handleQuota({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const force = u.searchParams.get('force') === '1';
      const data = await fetchAgyQuota(force);
      return sendJson(res, 200, data);
    } catch (err) {
      return sendJson(res, 502, { ok: false, error: err?.message || '读取模型额度失败' });
    }

  }

  async function handleClipboard({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const clip = await readMacClipboard();
      return sendJson(res, 200, { ok: true, ...clip });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || '读取剪贴板失败' });
    }

  }

  async function handleCaffeinate({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const result = setCaffeinate(Number(body.minutes));
      broadcastAppEvent('mac_status', { caffeinate: result });
      return sendJson(res, 200, { ok: true, caffeinate: result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '防休眠设置失败' });
    }

  }

  return { "GET /__app_api/models": handleModels,
    "GET /__app_api/quota": handleQuota,
    "GET /__app_api/clipboard": handleClipboard,
    "POST /__app_api/caffeinate": handleCaffeinate };
}

module.exports = { createToolsRoutes };
