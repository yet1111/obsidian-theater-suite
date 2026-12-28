'use strict';

const path = require('path');
const { pathToFileURL } = require('url');

function resolveRpDataDir(state = process.env.AGY_STATE_DIR || path.resolve(__dirname, '..')) {
  return process.env.ZHIJIAN_RP_DATA_DIR || process.env.RP_COMPANION_DATA_DIR || path.join(state, 'rp-data');
}

function loadCore(name) {
  const core = process.env.ZHIJIAN_RP_CORE_DIR || path.join(__dirname, '..', 'rp-core');
  return import(pathToFileURL(path.join(core, name)).href);
}

let scenePromise = null;
let modulesPromise = null;
function loadSceneModules(state) {
  if (!scenePromise) scenePromise = Promise.all([
    loadCore('image_engine.mjs'), loadCore('theater_store.mjs'),
  ]).then(([image, store]) => {
    store.setConfiguredDataDir(resolveRpDataDir(state));
    return { image, store };
  }).catch(err => { scenePromise = null; throw err; });
  return scenePromise;
}
function loadRpModules(state) {
  if (!modulesPromise) modulesPromise = Promise.all([
    loadCore('rp_loader.mjs'), loadCore('suggest_engine.mjs'), loadSceneModules(state),
  ]).then(([loader, suggest, { image, store }]) => ({ loader, suggest, image, store }))
  .catch(err => { modulesPromise = null; throw err; });
  return modulesPromise;
}

function sceneOptions(image, body, rp, projectDir, oldScene) {
  const prefs = rp.sharedPrefs || {};
  const edited = Array.isArray(body.subjects);
  const original = oldScene && !edited ? oldScene : {};
  const note = typeof body.customNote === 'string' ? body.customNote.slice(0, 240) : oldScene?.customNote || '';
  return {
    projectDir,
    sharedPrefs: prefs,
    heroineAvatar: rp.heroineAvatar || rp.avatar || rp.defaultHeroineAvatar,
    playerAvatar: rp.playerAvatar || rp.defaultPlayerAvatar,
    subjects: edited ? body.subjects : oldScene?.subjects,
    castMode: edited ? body.castMode : oldScene?.castMode,
    style: image.normalizeSceneStyle(original.style || body.style || oldScene?.style || prefs.sceneStyle || rp.sceneStyle),
    framing: image.normalizeSceneFraming(original.framing || body.framing || oldScene?.framing || prefs.sceneFraming || rp.sceneFraming),
    aspect: image.normalizeSceneAspect(original.aspect || body.aspect || oldScene?.aspect || prefs.sceneAspect || rp.sceneAspect),
    customNote: original.customNote ?? note,
  };
}

function createSceneBridge(deps) {
  const loadScenes = () => loadSceneModules(deps.STATE);
  const { SAFE_ID_RE, getAppSession, findRpSidecar, resolveProjectInfo, resolveCanonicalDir, rewriteImageUrl, log } = deps;
  const sceneResult = (status, payload) => ({ status, payload });
  const invalid = error => sceneResult(400, { ok: false, error });

  async function generateAppScene({ body, current, onProgress }) {
    const sessionId = String(body.sessionId || '').trim();
    const regen = String(body.regenerateOfSceneId || '').trim();
    const requestedMessage = String(body.msgId || '').trim();
    let session = sessionId && SAFE_ID_RE.test(sessionId) ? getAppSession(sessionId) : null;
    if (!session && !regen) return null;
    try {
      const entry = await findRpSidecar(current);
      const projectId = String(body.project || session?.projectId || '').trim();
      const rp = projectId ? await resolveProjectInfo(entry, projectId) : null;
      if (!rp || rp.project?.id !== projectId) {
        return sceneResult(rp ? 400 : 404, { ok: false, error: '未找到对应书目，已取消绘制' });
      }
      const old = regen && Array.isArray(rp.scenes) ? rp.scenes.find(s => s?.id === regen) : null;
      if (regen && !old) return invalid('原剧照已不存在，无法重画');
      if (old?.sessionId && old.sessionId !== session?.id) {
        session = SAFE_ID_RE.test(old.sessionId) ? getAppSession(old.sessionId) : null;
        if (old.sessionId.startsWith('app_') && session?.id !== old.sessionId) {
          return invalid('原剧照对应的章节已不可用，已取消重画');
        }
      }
      if (!session) return null; // Desktop transcripts are resolved in the local RP adapter.
      if (session.projectId !== projectId) return invalid('剧照和当前书目不一致');
      const dir = resolveCanonicalDir(rp.project.path || session.projectPath || '');
      if (!dir) return invalid('未找到书目目录，已取消绘制');
      const { image } = await loadScenes();
      const source = {
        messages: session.messages,
        scenes: rp.scenes,
        recap: { text: session.recapSnapshot },
        moment: rp.moment,
      };
      const target = image.resolveTargetMessageForScene(source, requestedMessage, regen);
      if (target.notFoundError) return invalid(target.notFoundError);
      if (!target.targetText && !String(body.customNote || '').trim()) return invalid('当前没有可供绘制的剧情段');
      const result = await image.generateSceneImageAsync({
        projectId,
        projectTitle: rp.project.title || rp.project.name || session.projectName || '互动小说',
        sessionId: session.id,
        msgId: target.effectiveMsgId,
        heroineName: rp.heroineName || '她',
        playerName: rp.playerName || '我',
        moment: rp.moment || null,
        targetText: target.targetText,
        prevText: target.prevText,
        recentMessages: target.recentMessages,
        enableVisualDirector: true,
        ...sceneOptions(image, body, rp, dir, old),
        variation: Boolean(regen),
        forbiddenProjectRoots: [{ path: dir }],
      }, {onProgress});
      if (!result.ok) {
        const detail = result.transfer ? ' transfer=' + JSON.stringify(result.transfer) : '';
        log?.(`[app-api] scene_error project=${projectId} busy=${Boolean(result.busy)}${detail}`);
        return sceneResult(result.busy ? 429 : 400, {
          ok: false,
          busy: Boolean(result.busy),
          needsConfig: Boolean(result.needsConfig),
          projectId,
          error: result.error || '剧照生成失败',
        });
      }
      const scene = {
        ...result.scene,
        thumbUrl: rewriteImageUrl(projectId, `scene:${result.scene.id}`, true),
        fullUrl: rewriteImageUrl(projectId, `scene:${result.scene.id}`, false),
      };
      const refCount = scene.usedRefs?.length || 0;
      log?.(`[app-api] scene_ok project=${projectId} scene=${scene.id} refs=${refCount} ms=${result.elapsedMs}`);
      return sceneResult(200, { ok: true, projectId, sessionId: session.id, scene, elapsedMs: result.elapsedMs });
    } catch {
      log?.('[app-api] scene_exception');
      return sceneResult(502, { ok: false, error: '剧照生成失败，请检查书目和通道后重试' });
    }
  }

  async function saveImageChannel(body) {
    const { image } = await loadScenes();
    return image.saveImageRelayConfig({
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
      model: typeof body.model === 'string' ? body.model : 'gpt-image-2.6-exact',
    });
  }
  return { generateAppScene, saveImageChannel, loadSceneModules: loadScenes };
}

module.exports = { createSceneBridge, loadSceneModules, loadRpModules, resolveRpDataDir, sceneOptions };
