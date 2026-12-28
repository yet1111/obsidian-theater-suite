'use strict';

const crypto = require('crypto');

function createBootstrapRoutes(deps) {
  const {
    sendJson, PROXY_REV, gatewayId, getLanIPv4, HTTP_PORT, HTTPS_PORT, connectEvents, findRpSidecar,
    sidecarRequest, fetchAgyModels, getMacPowerInfo, extractFilename, listAppSessionsForProject,
    cleanRelationSnippet, cleanNovelDisplayTitle, cleanStageShort, rewriteImageUrl, activeStreams,
    caffeinateStatus, relayManager, SAFE_ID_RE, isSafeImageFileParam
  } = deps;
  async function handlePing({ req, res, u, current, body }) {
    const pathname = u.pathname;

    return sendJson(res, 200, {
      ok: true,
      app: 'zhijian-theater',
      name: '指尖剧场',
      rev: PROXY_REV,
      gatewayId,
      lanIp: getLanIPv4(),
      httpPort: HTTP_PORT,
      httpsPort: HTTPS_PORT,
      ts: Date.now(),
    });

  }

  async function handleEvents({ req, res, u, current, body }) {
    const pathname = u.pathname;
    return connectEvents({req, res});
  }

  async function handleBootstrap({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const entry = await findRpSidecar(current);
      const [rpRes, models, macPower] = await Promise.all([
        sidecarRequest(entry, 'GET', '/api/rp'),
        fetchAgyModels(u.searchParams.get('refreshModels') === '1'),
        getMacPowerInfo().catch(() => ({ known: false })),
      ]);
      const projectsMeta = Array.isArray(rpRes.json?.projects) ? rpRes.json.projects : [];
      const novels = await Promise.all(
      projectsMeta.map(async (p) => {
        try {
          const det = p.id === rpRes.json?.project?.id ? rpRes.json : (await sidecarRequest(entry, 'GET', `/api/rp?project=${encodeURIComponent(p.id)}`)).json;
          const pref = det?.sharedPrefs || {};
          const heroAv = extractFilename(det?.heroineAvatar || det?.defaultHeroineAvatar || det?.avatar);
          const bgFile = extractFilename(pref.mobileBgImage || det?.mobileBgImage || pref.bgImage || det?.bgImage || det?.gallery?.[0]);
          const appSess = listAppSessionsForProject(p.id).filter((s) => !s.archived);
          const desktopSess = Array.isArray(det?.sessions)
          ? det.sessions.filter((s) => !s.archived && !s.isMobileApp && s.source !== 'mobile_app')
          : [];
          const stopText = String(det?.stopPoint || det?.moment?.stopPoint || '').trim() || cleanRelationSnippet(det?.moment?.relationSummary);
          return {
            id: p.id,
            name: p.name,
            title: cleanNovelDisplayTitle(p.name, det?.project?.title),
            heroineName: det?.heroineName || p.name,
            playerName: det?.playerName || '我',
            stage: det?.stage ?? p.stage ?? null,
            stageLabel: cleanStageShort(det, p),
            storyDate: det?.storyDate || p.storyDate || '',
            version: det?.version ?? det?.project?.version ?? p.version ?? null,
            stopPoint: stopText,
            suggestedChapterTitle: det?.project?.suggestedChapterTitle || p.name,
            heroineAvatarUrl: heroAv ? rewriteImageUrl(p.id, heroAv, true) : '',
            coverBgUrl: bgFile ? rewriteImageUrl(p.id, bgFile, false) : '',
            appSessionCount: appSess.length,
            desktopSessionCount: desktopSess.length,
            isGenerating: appSess.some((s) => activeStreams.has(s.id)),
            lastUpdatedMs: Math.max(
            appSess[0]?.updatedAt || 0,
            desktopSess[0]?.mtimeMs || desktopSess[0]?.lastModifiedMs || 0,
            ),
          };
        } catch {
          return {
            id: p.id,
            name: p.name,
            title: p.name,
            heroineName: p.name,
            playerName: '我',
            stage: p.stage ?? null,
            stageLabel: '',
            storyDate: p.storyDate || '',
            version: p.version ?? null,
            stopPoint: '',
            suggestedChapterTitle: p.name,
            heroineAvatarUrl: '',
            coverBgUrl: '',
            appSessionCount: 0,
            desktopSessionCount: 0,
            isGenerating: false,
            lastUpdatedMs: 0,
          };
        }
      }),
      );
      novels.sort((a, b) => (b.lastUpdatedMs || 0) - (a.lastUpdatedMs || 0));
      return sendJson(res, 200, {
        ok: true,
        rev: PROXY_REV,
        gatewayId,
        lanIp: getLanIPv4(),
        httpPort: HTTP_PORT,
        httpsPort: HTTPS_PORT,
        macPower,
        caffeinate: caffeinateStatus(),
        models,
        relays: relayManager.listPublicProfiles(),
        novels,
      });
    } catch (err) {
      return sendJson(res, 502, { ok: false, error: err?.message || '初始化失败' });
    }

  }

  async function handleImage({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const entry = await findRpSidecar(current);
      const proj = u.searchParams.get('project') || '';
      const file = u.searchParams.get('file') || '';
      if (!SAFE_ID_RE.test(proj) || !isSafeImageFileParam(file)) {
        return sendJson(res, 400, { ok: false, error: '图片参数无效' });
      }
      const qs = new URLSearchParams({ project: proj, file });
      if (u.searchParams.get('thumb') === '1') qs.set('thumb', '1');
      if (u.searchParams.get('maxW')) qs.set('maxW', u.searchParams.get('maxW'));
      const imgRes = await sidecarRequest(entry, 'GET', `/api/image?${qs.toString()}`, null, 15000);
      if (imgRes.status !== 200) {
        res.writeHead(imgRes.status, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Image not found');
      }
      const etag = `"appimg-${crypto.createHash('sha1').update(imgRes.buffer).digest('hex').slice(0, 16)}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, max-age=3600' });
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': imgRes.headers['content-type'] || 'image/png',
        'Content-Length': imgRes.buffer.length,
        ETag: etag,
        'Cache-Control': 'private, max-age=3600',
      });
      return res.end(imgRes.buffer);
    } catch (err) {
      return sendJson(res, 502, { ok: false, error: err?.message || '读取图片失败' });
    }

  }

  return { "GET /__app_api/ping": handlePing,
    "GET /__app_api/events": handleEvents,
    "GET /__app_api/bootstrap": handleBootstrap,
    "GET /__app_api/image": handleImage };
}

module.exports = { createBootstrapRoutes };
