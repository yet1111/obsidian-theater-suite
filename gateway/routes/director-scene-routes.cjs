'use strict';
const {createSceneResponse, sceneTransferSnapshot} = require('../services/scene-response.cjs');

function validSelection({ subjects, castMode, framing }) {
  if (castMode != null && !['manual', 'auto'].includes(castMode)) return false;
  if (subjects == null) return castMode == null;
  const max = framing === 'heroine' || framing === 'solo' ? 1 : 4;
  if (!Array.isArray(subjects) || subjects.length > max) return false;
  if (!subjects.length) return framing === 'scenery' || framing === 'ambient';
  const names = new Set();
  const files = new Set();
  for (const subject of subjects) {
    if (!subject || !['heroine', 'player', 'supporting'].includes(subject.role)) return false;
    const name = typeof subject.name === 'string' && subject.name.trim();
    if (!name || name.length > 32 || names.has(name)) return false;
    names.add(name);
    const file = subject.refFile ?? '';
    if (typeof file !== 'string' || file.length > 255 || /[/\\\0]/.test(file) || file.startsWith('@persona:')) return false;
    if (file && files.has(file)) return false;
    if (file) files.add(file);
  }
  return true;
}

function createDirectorSceneRoutes(deps) {
  const {
    SAFE_ID_RE, getAppSession, parseRelayModelId, relayManager, sendJson, findRpSidecar,
    resolveProjectInfo, resolveCanonicalDir, generateAppScene, saveImageChannel, rewriteImageUrl,
    sidecarRequest, log
  } = deps;
  async function handleDirectorScene({req,res,u,current,body}) {
    const pathname = u.pathname;
    if (pathname === '/__app_api/suggest' || pathname === '/__app_api/rehearse') {
      const reqSessId = String(body.sessionId || '').trim();
      const appSess = reqSessId && SAFE_ID_RE.test(reqSessId) ? getAppSession(reqSessId) : null;
      const effectiveModel = String(body.model || '').trim() || appSess?.model || '';
      const relaySpec = parseRelayModelId(effectiveModel);
      if (relaySpec) {
        try {
          const relayProfile = relayManager.getProfileById(relaySpec.profileId);
          if (!relayProfile || relayProfile.enabled === false) {
            return sendJson(res, 400, { ok: false, error: '所选第三方中转站不存在或已停用，请在模型面板重新选择' });
          }
          const projectId = String(body.project || appSess?.projectId || '').trim();
          const entry = await findRpSidecar(current);
          const rp = projectId ? await resolveProjectInfo(entry, projectId) : null;
          const canonicalProjectDir = resolveCanonicalDir(rp?.project?.path || appSess?.projectPath || '');
          const recentMessages = Array.isArray(appSess?.messages) && appSess.messages.length > 0
          ? appSess.messages
          : (Array.isArray(rp?.messages) ? rp.messages : []);
          const momentObj = rp?.moment
          ? { ...rp.moment, lastTurnRaw: rp.moment.lastTurnRaw || rp?.recap?.text || appSess?.recapSnapshot || '' }
          : (rp?.recap?.text || appSess?.recapSnapshot ? { lastTurnRaw: rp?.recap?.text || appSess?.recapSnapshot } : null);
          const baseCtx = {
            profile: relayProfile,
            modelId: relaySpec.modelId,
            canonicalProjectDir,
            projectTitle: rp?.project?.title || rp?.project?.name || appSess?.projectName || '互动小说',
            heroineName: rp?.heroineName || '她',
            playerName: rp?.playerName || '我',
            moment: momentObj,
            recentMessages,
            timeoutMs: 45000,
          };
          if (pathname === '/__app_api/suggest') {
            const result = await relayManager.runRelaySuggest({
              ...baseCtx,
              mode: body.mode === 'single' ? 'single' : 'options',
              format: String(body.format || 'first'),
              draftHint: String(body.draftHint || ''),
              avoidTexts: Array.isArray(body.avoidTexts) ? body.avoidTexts : [],
            });
            return sendJson(res, 200, result);
          } else {
            const result = await relayManager.runRelayRehearse({
              ...baseCtx,
              draftAction: String(body.draftAction || ''),
            });
            return sendJson(res, result.ok ? 200 : 400, result);
          }
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: err?.message || '第三方中转生成失败' });
        }
      }
    }

    // 12c. Direct Scene Studio bridge for mobile App / third-party relay sessions & partial Image Relay updates
    if (pathname === '/__app_api/scene/relay') {
      try {
        const status = await saveImageChannel(body);
        return sendJson(res, 200, { ok: true, imageRelay: status });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || '保存生图渠道失败' });
      }
    }

    const sceneReply = pathname === '/__app_api/scene/generate' ? createSceneResponse(req, res, sendJson) : null;
    if (sceneReply) {
      if (!validSelection(body)) {
        return sendJson(res, 400, { ok: false, error: '请确认出镜人物与参考图' });
      }
      try {
        const result = await generateAppScene({body,current,onProgress:sceneReply.onProgress});
        if (result) return sceneReply.finish(result.status, result.payload);
      } catch {
        return sceneReply.finish(502, {ok:false, error:'剧照生成失败，请检查书目和通道后重试'});
      }
    }

    // 13. Clean pass-through POST routes to rp-companion Sidecar
    const SIDECAR_POST_MAP = {
      '/__app_api/prefs': '/api/prefs',
      '/__app_api/suggest': '/api/suggest',
      '/__app_api/rehearse': '/api/rehearse',
      '/__app_api/scene/generate': '/api/scene/generate',
      '/__app_api/scene/import': '/api/scene/import',
      '/__app_api/scene/rename': '/api/scene/rename',
      '/__app_api/scene/delete': '/api/scene/delete',
      '/__app_api/scene/export': '/api/scene/export',
      '/__app_api/scene/relay': '/api/scene/relay',
      '/__app_api/gallery/delete': '/api/gallery/delete',
    };
    if (Object.hasOwn(SIDECAR_POST_MAP, pathname)) {
      try {
        const entry = await findRpSidecar(current);
        const options = sceneReply ? {onSceneProgress:sceneReply.onProgress} : undefined;
        const r = await sidecarRequest(entry, 'POST', SIDECAR_POST_MAP[pathname], body, options);
        const payload = r.json ? { ...r.json } : { ok: r.status === 200 };
        if (pathname === '/__app_api/scene/generate') {
          delete payload.transfer;
          if (r.status === 200 && payload.scene?.id) {
            log?.(`[app-api] scene_sidecar_ok project=${body.project || ''} scene=${payload.scene.id}`);
          } else {
            const transfer = sceneTransferSnapshot(r.transfer);
            const detail = transfer ? ' transfer=' + JSON.stringify(transfer) : '';
            const project = typeof body.project === 'string' && /^[\w-]{1,64}$/.test(body.project) ? body.project : '';
            log?.(`[app-api] scene_sidecar_error project=${project} status=${r.status}${detail}`);
          }
        }
        if (
          (pathname === '/__app_api/scene/generate' || pathname === '/__app_api/scene/import' || pathname === '/__app_api/scene/rename') &&
          payload.scene && payload.scene.id && body.project
        ) {
          payload.scene = {
            ...payload.scene,
            thumbUrl: rewriteImageUrl(body.project, `scene:${payload.scene.id}`, true),
            fullUrl: rewriteImageUrl(body.project, `scene:${payload.scene.id}`, false),
          };
        }
        if (sceneReply) return sceneReply.finish(r.status, payload);
        return sendJson(res, r.status, payload);
      } catch (err) {
        if (sceneReply) return sceneReply.finish(502, {ok:false,error:'剧照生成失败，请检查书目和通道后重试'});
        return sendJson(res, 502, { ok: false, error: err?.message || '伴侣服务调用失败' });
      }
    }
  }
  return Object.fromEntries(['prefs','suggest','rehearse','scene/generate','scene/import','scene/rename','scene/delete','scene/export','scene/relay','gallery/delete'].map(p=>['POST /__app_api/'+p, handleDirectorScene]));
}

module.exports = { createDirectorSceneRoutes };
