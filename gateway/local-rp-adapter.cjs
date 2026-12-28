'use strict';

/**
 * In-process adapter for the gateway's built-in RP modules.
 *
 * Allows ZhijianTheater native Android App (`/__app_api/*`) to stay 100% online
 * even when Antigravity Desktop was opened normally (without CDP 19222) or closed,
 * by invoking the exact local ESM modules (`rp_loader.mjs`, `theater_store.mjs`,
 * `suggest_engine.mjs`, `image_engine.mjs`) directly in-process.
 */

const crypto = require('crypto');
const { loadRpModules, sceneOptions } = require('./services/scene-bridge.cjs');
const { sceneTransferSnapshot } = require('./services/scene-response.cjs');

function buildProjectsSig(projects) {
  return projects
    .map(
      (x) =>
        `${x.id}:${x.name}:${x.isWorkspace ? 1 : 0}:${x.hasRichState ? 1 : 0}:${x.stage ?? ''}:${x.version ?? ''}:${x.storyDate || ''}:${Math.round(x.mtime || 0)}`,
    )
    .join('|');
}

function buildFullEtag(snapEtag, projects) {
  return crypto.createHash('sha256').update(`${snapEtag}\n${buildProjectsSig(projects)}`).digest('hex').slice(0, 20);
}

function jsonResp(status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    buffer: buf,
    json: obj,
  };
}

async function readPreview(loader, store, projects, data) {
  const info = loader.resolveSafeImage(projects, data.project, data.file);
  if (!info) return null;
  const url = await store.getThumbnailDataUrlAsync(info, data.maxW || 192, projects);
  const match = /^data:(image\/(?:jpeg|png|webp|gif));base64,/.exec(url);
  return match ? { mime: match[1], buffer: Buffer.from(url.slice(match[0].length), 'base64') } : null;
}

function textResp(status, text, contentType = 'text/plain; charset=utf-8') {
  return {
    status,
    headers: { 'content-type': contentType, 'cache-control': 'no-store' },
    buffer: Buffer.from(String(text || ''), 'utf8'),
    json: null,
  };
}

async function handleLocalRpRequest(method, reqPath, bodyObj = null, state, options) {
  const { loader, store, suggest, image } = await loadRpModules(state);
  const u = new URL(reqPath, 'http://127.0.0.1');
  const pathname = u.pathname;
  const data =
    method === 'GET'
      ? Object.fromEntries(u.searchParams.entries())
      : (bodyObj && typeof bodyObj === 'object' ? bodyObj : {});

  const projects = loader.discoverProjects([]);

  if (method === 'GET' && pathname === '/api/rp') {
    if (!projects.length) return jsonResp(200, { found: false, projects: [] });
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = projects.find((p) => p.id === requested) || projects[0];
    const convId = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    const trustedSessions = await loader.queryHostTrajectoriesAsync(projects);
    const snap = loader.loadProjectSnapshot(picked, convId, null, trustedSessions);
    const fullEtag = buildFullEtag(snap.etag, projects);
    if (typeof data.etag === 'string' && data.etag && data.etag === fullEtag) {
      return jsonResp(200, { found: true, unchanged: true, etag: fullEtag });
    }
    return jsonResp(200, {
      ...snap,
      found: true,
      projects: projects.map((x) => ({
        id: x.id,
        name: x.name,
        isWorkspace: x.isWorkspace,
        hasRichState: x.hasRichState,
        stage: x.stage,
        version: x.version,
        storyDate: x.storyDate,
      })),
      etag: fullEtag,
    });
  }

  if (method === 'POST' && pathname === '/api/theater') {
    if (!projects.length) return jsonResp(200, { found: false, messages: [] });
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = projects.find((p) => p.id === requested) || projects[0];
    const convId = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
    const limit = Number.isFinite(Number(data.limit)) ? Math.max(10, Math.min(500, Math.round(Number(data.limit)))) : 80;
    const trustedSessions = await loader.queryHostTrajectoriesAsync(projects);
    const projectsSig = buildProjectsSig(projects);
    const theater = loader.loadTheaterState(picked, convId, null, {
      state,
      sessionId,
      limit,
      projectsSig,
      trustedSessions,
    });
    if (typeof data.etag === 'string' && data.etag && data.etag === theater.etag) {
      return jsonResp(200, { found: true, unchanged: true, etag: theater.etag });
    }
    return jsonResp(200, theater);
  }

  if (method === 'GET' && pathname === '/api/image') {
    const preview = data.thumb === '1' || Number(data.maxW) > 0;
    const thumb = preview ? await readPreview(loader, store, projects, data) : null;
    const img = thumb || loader.readSafeImage(projects, data.project, data.file);
    if (!img) return textResp(404, 'Image not found');
    if (img.errorStatus === 413) return textResp(413, 'Image too large');
    return {
      status: 200,
      headers: { 'content-type': img.mime, 'cache-control': 'private, max-age=3600' },
      buffer: img.buffer,
      json: null,
    };
  }

  if (method === 'GET' && pathname === '/api/lore') {
    if (!projects.length) return jsonResp(404, { ok: false, error: '未找到小说项目' });
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = requested ? projects.find((p) => p.id === requested) : projects[0];
    if (!picked) return jsonResp(404, { ok: false, error: '未找到目标小说项目' });
    const entryParam = typeof data.entry === 'string' ? data.entry.trim() : '';
    if (entryParam) {
      const res = loader.readProjectLoreEntry(projects, picked.id, entryParam);
      const { status, ...payload } = res;
      return jsonResp(status || (res.ok ? 200 : 400), payload);
    }
    const convId = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    const trustedSessions = await loader.queryHostTrajectoriesAsync(projects);
    const snap = loader.loadProjectSnapshot(picked, convId, null, trustedSessions);
    return jsonResp(200, { ok: true, projectId: picked.id, lore: snap.lore });
  }

  if (method === 'POST' && pathname === '/api/prefs') {
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = projects.find((p) => p.id === requested);
    if (!picked) return jsonResp(404, { ok: false, error: 'Project not found' });
    try {
      const snap = loader.loadProjectSnapshot(picked);
      const validFiles = snap.gallery.map((g) => g.filename);
      const patch = Object.hasOwn(data, 'patch') ? data.patch : data;
      const saved = store.updateProjectSharedPrefs(picked.id, patch, validFiles, projects);
      return jsonResp(200, { ok: true, prefs: saved.pref, revision: saved.revision });
    } catch (err) {
      return jsonResp(400, { ok: false, error: err?.message || 'Failed to persist preferences' });
    }
  }

  if (method === 'POST' && pathname === '/api/suggest') {
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = requested ? projects.find((p) => p.id === requested) : projects[0];
    if (!picked) return jsonResp(404, { ok: false, error: '未找到目标小说项目' });
    const convId = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
    const trustedSessions = await loader.queryHostTrajectoriesAsync(projects);
    const th = loader.loadTheaterState(picked, convId, null, { state, sessionId, limit: 24, trustedSessions });
    const format = suggest.normalizeSuggestFormat(data.format || th.suggestFormat || 'first');
    const modelTier = suggest.normalizeSuggestModelTier(data.modelTier || th.suggestModel || 'fast');
    const avoidTexts = Array.isArray(data.avoidTexts) ? data.avoidTexts.filter((x) => typeof x === 'string').slice(0, 6) : [];
    const result = await suggest.generatePlayerSuggestionsAsync({
      projectPath: picked.path,
      projectTitle: th.project?.title || picked.name,
      heroineName: th.heroineName || '她',
      playerName: th.playerName || '我',
      moment: th.moment || null,
      recentMessages: Array.isArray(th.messages) ? th.messages : [],
      mode: data.mode === 'single' ? 'single' : 'options',
      format,
      modelTier,
      draftHint: typeof data.draftHint === 'string' ? data.draftHint.slice(0, 400) : '',
      avoidTexts,
    });
    return jsonResp(result.ok ? 200 : result.cancelled ? 499 : 400, {
      ...result,
      projectId: picked.id,
      sessionId: th.activeSessionId || '',
    });
  }

  if (method === 'POST' && pathname === '/api/rehearse') {
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = requested ? projects.find((p) => p.id === requested) : projects[0];
    if (!picked) return jsonResp(404, { ok: false, error: '未找到目标小说项目' });
    const convId = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
    const trustedSessions = await loader.queryHostTrajectoriesAsync(projects);
    const th = loader.loadTheaterState(picked, convId, null, { state, sessionId, limit: 24, trustedSessions });
    const modelTier = suggest.normalizeSuggestModelTier(data.modelTier || th.suggestModel || 'fast');
    const result = await suggest.rehearsePlayerActionAsync({
      projectTitle: th.project?.title || picked.name,
      heroineName: th.heroineName || '她',
      playerName: th.playerName || '我',
      moment: th.moment || null,
      recentMessages: Array.isArray(th.messages) ? th.messages : [],
      draftAction: typeof data.draftAction === 'string' ? data.draftAction.slice(0, 1200) : '',
      modelTier,
    });
    return jsonResp(result.ok ? 200 : result.cancelled ? 499 : 400, {
      ...result,
      projectId: picked.id,
      sessionId: th.activeSessionId || '',
    });
  }

  if (method === 'POST' && pathname === '/api/scene/generate') {
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = requested ? projects.find((p) => p.id === requested) : projects[0];
    if (!picked) return jsonResp(404, { ok: false, error: '未找到目标小说项目' });
    const convId = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
    const trustedSessions = await loader.queryHostTrajectoriesAsync(projects);
    const old = data.regenerateOfSceneId
      ? image.listProjectScenes(picked.id, projects).scenes.find(s => s.id === data.regenerateOfSceneId) : null;
    const sourceSession = old?.sessionId || sessionId;
    const th = loader.loadTheaterState(picked, convId, null, { state, sessionId: sourceSession, limit: 120, trustedSessions });
    if (sourceSession && th.activeSessionId !== sourceSession) {
      return jsonResp(400, { ok: false, error: '指定章节已不可用，已取消绘制' });
    }
    const resolved = image.resolveTargetMessageForScene(
      th,
      old?.msgId || (typeof data.msgId === 'string' ? data.msgId : ''),
      typeof data.regenerateOfSceneId === 'string' ? data.regenerateOfSceneId : '',
    );
    if (resolved.notFoundError) {
      return jsonResp(400, { ok: false, projectId: picked.id, sessionId: th.activeSessionId || '', error: resolved.notFoundError });
    }
    const prevScene = resolved.prevScene;
    const res = await image.generateSceneImageAsync({
      projectId: picked.id,
      projectTitle: th.project?.title || picked.name,
      sessionId: th.activeSessionId || '',
      msgId: resolved.effectiveMsgId,
      heroineName: th.heroineName || '她',
      playerName: th.playerName || '他',
      moment: th.moment || null,
      targetText: resolved.targetText,
      prevText: resolved.prevText,
      recentMessages: Array.isArray(resolved.recentMessages) ? resolved.recentMessages : [],
      enableVisualDirector: true,
      ...sceneOptions(image, data, th, picked.path, prevScene),
      variation: Boolean(data.regenerateOfSceneId),
      forbiddenProjectRoots: projects,
    }, {onProgress:options?.onSceneProgress});
    const out = res.ok
      ? { ok: true, projectId: picked.id, sessionId: th.activeSessionId || '', scene: res.scene, elapsedMs: res.elapsedMs }
      : { ok: false, busy: Boolean(res.busy), needsConfig: Boolean(res.needsConfig), projectId: picked.id, error: res.error };
    const response = jsonResp(res.ok ? 200 : res.busy ? 429 : 400, out);
    if (!res.ok && res.transfer) response.transfer = sceneTransferSnapshot(res.transfer);
    return response;
  }

  if (method === 'POST' && (pathname === '/api/scene/import' || pathname === '/api/scene/rename')) {
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = projects.find(p => p.id === requested);
    if (!picked) return jsonResp(404, { ok: false, error: '未找到目标小说项目' });
    const res = pathname === '/api/scene/import'
      ? image.importProjectSceneImage({ projectId: picked.id, imageBase64: data.imageBase64,
        caption: data.caption, forbiddenProjectRoots: projects })
      : image.updateProjectSceneCaption(picked.id, data.sceneId, data.caption, projects);
    return jsonResp(res.ok ? 200 : 400, res);
  }

  if (method === 'POST' && pathname === '/api/scene/delete') {
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = requested ? projects.find((p) => p.id === requested) : null;
    if (!picked) return jsonResp(404, { ok: false, error: '未找到目标小说项目' });
    const res = image.deleteProjectScene(picked.id, typeof data.sceneId === 'string' ? data.sceneId : '', projects);
    return jsonResp(res.ok ? 200 : 400, res);
  }

  if (method === 'POST' && pathname === '/api/scene/export') {
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = requested ? projects.find((p) => p.id === requested) : null;
    if (!picked) return jsonResp(404, { ok: false, error: '未找到目标小说项目' });
    const res = image.exportSceneToProjectGallery(picked, typeof data.sceneId === 'string' ? data.sceneId : '', projects);
    return jsonResp(res.ok ? 200 : 400, res);
  }

  if (method === 'POST' && pathname === '/api/scene/relay') {
    try {
      const status = image.saveImageRelayConfig(
        {
          baseUrl: typeof data.baseUrl === 'string' ? data.baseUrl : '',
          apiKey: typeof data.apiKey === 'string' ? data.apiKey : '',
          model: typeof data.model === 'string' ? data.model : 'gpt-image-2.6-exact',
        },
        projects,
      );
      return jsonResp(200, { ok: true, imageRelay: status });
    } catch (err) {
      return jsonResp(400, { ok: false, error: err?.message || '保存配置失败' });
    }
  }

  if (method === 'POST' && pathname === '/api/gallery/delete') {
    const requested = typeof data.project === 'string' ? data.project.trim() : '';
    const picked = projects.find((p) => p.id === requested);
    if (!picked) return jsonResp(404, { ok: false, error: 'Project not found' });
    const filename = typeof data.filename === 'string' ? data.filename.trim() : '';
    const res = loader.deleteProjectPortrait(projects, picked.id, filename);
    return jsonResp(res.ok ? 200 : 400, res);
  }

  return jsonResp(404, { ok: false, error: `Local RP adapter: unknown endpoint ${pathname}` });
}

module.exports = { handleLocalRpRequest };
