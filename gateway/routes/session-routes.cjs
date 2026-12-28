'use strict';

const crypto = require('crypto');
const { SessionCapacityError } = require('../storage/app-sessions-store.cjs');
const { isFreshStartVersion } = require('../services/chat-turn-helpers.cjs');

function createSessionRoutes(deps) {
  const {
    findRpSidecar, SAFE_ID_RE, sendJson, resolveProjectInfo, sidecarRequest, resolveCanonicalDir,
    cleanDisplayTitle, isValidModelId, DEFAULT_APP_MODEL, extractRecapTail, upsertAppSession,
    getAppSession, ctx, getSameGenSidecars, lsPostJson, mirrorTrustedSessionToRpPlugin
  } = deps;
  async function handleSessionsCreate({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const entry = await findRpSidecar(current);
      const projectId = String(body.project || '').trim();
      if (!SAFE_ID_RE.test(projectId)) return sendJson(res, 400, { ok: false, error: '无效项目 ID' });
      const [rp, thRes] = await Promise.all([
        resolveProjectInfo(entry, projectId),
        sidecarRequest(entry, 'POST', '/api/theater', { project: projectId, limit: 30 }).catch(() => ({ json: null })),
      ]);
      const canonicalPath = resolveCanonicalDir(rp?.project?.path || '');
      if (!canonicalPath) return sendJson(res, 404, { ok: false, error: '未找到有效的小说项目目录' });
      const title = cleanDisplayTitle(body.title) || rp.project.suggestedChapterTitle || rp.project.name;
      const model = typeof body.model === 'string' && isValidModelId(body.model.trim()) ? body.model.trim() : DEFAULT_APP_MODEL;
      const projectVersion = rp.project?.version ?? rp.version ?? null;
      const customRecap = typeof body.recapText === 'string' ? body.recapText.trim() : '';
      const recap = isFreshStartVersion(projectVersion)
      ? {
        text: '',
        version: 0,
        storyDate: rp.project?.storyDate || rp.storyDate || '',
      }
      : customRecap
      ? {
        text: customRecap.length > 2600 ? customRecap.slice(-2600) : customRecap,
        version: projectVersion,
        storyDate: rp.project?.storyDate || rp.storyDate || '',
      }
      : extractRecapTail(thRes?.json);
      const sess = upsertAppSession({
        id: `app_${crypto.randomBytes(6).toString('hex')}`,
        projectId,
        projectName: rp.project.name,
        projectPath: canonicalPath,
        cliConvId: '',
        title,
        model,
        recapSnapshot: recap?.text || '',
        recapVersion: recap?.version ?? null,
        recapStoryDate: recap?.storyDate || '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archived: false,
        messages: [],
      });
      deps.broadcastAppEvent?.('session_updated', { projectId, sessionId: sess.id, action: 'created' });
      return sendJson(res, 200, {
        ok: true,
        session: {
          id: sess.id,
          source: 'app',
          cliConvId: '',
          title: sess.title,
          model: sess.model,
          archived: false,
          turns: 0,
          lastModifiedMs: sess.updatedAt,
          isGenerating: false,
          canSend: true,
        },
      });
    } catch (err) {
      if (err instanceof SessionCapacityError) return err.send(res, sendJson);
      return sendJson(res, 500, { ok: false, error: typeof err?.message === 'string' && err.message && !/[/\\]/.test(err.message) ? err.message : '创建新局失败' });
    }

  }

  async function handleSessionsUpdate({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const sessionId = String(body.sessionId || '').trim();
      const source = String(body.source || '').trim();
      if (!SAFE_ID_RE.test(sessionId)) return sendJson(res, 400, { ok: false, error: '无效会话 ID' });
      if (source && source !== 'app' && source !== 'desktop') {
        return sendJson(res, 400, { ok: false, error: '无效会话来源' });
      }

      const existingApp = getAppSession(sessionId);
      if (source === 'app' && !existingApp) {
        return sendJson(res, 404, { ok: false, error: '目标 App 会话不存在' });
      }
      if (existingApp && source !== 'desktop') {
        if (typeof body.title === 'string') {
          const t = cleanDisplayTitle(body.title);
          if (!t) return sendJson(res, 400, { ok: false, error: '章节标题不能为空' });
          existingApp.title = t;
        }
        if (typeof body.archived === 'boolean') existingApp.archived = body.archived;
        if (typeof body.model === 'string' && isValidModelId(body.model.trim())) {
          existingApp.model = body.model.trim();
        }
        existingApp.updatedAt = Date.now();
        upsertAppSession(existingApp);
        deps.broadcastAppEvent?.('session_updated', { projectId: existingApp.projectId, sessionId, action: 'updated' });
        return sendJson(res, 200, { ok: true, sessionId, title: existingApp.title, archived: existingApp.archived });
      }

      // Desktop session rename/archive via ConversationService
      const annotations = {};
      if (typeof body.title === 'string') {
        const t = cleanDisplayTitle(body.title);
        if (!t) return sendJson(res, 400, { ok: false, error: '章节标题不能为空' });
        annotations.title = t;
      }
      if (typeof body.archived === 'boolean') annotations.archived = body.archived;
      if (!Object.keys(annotations).length) return sendJson(res, 400, { ok: false, error: '未提供更新字段' });

      if (!current) {
        return sendJson(res, 503, { ok: false, error: '电脑端桌面桥接未开启，暂无法修改桌面会话标题；手机端会话可正常编辑' });
      }
      const protection = ctx.checkProtectedSidecarConversation
      ? await ctx.checkProtectedSidecarConversation(current, sessionId)
      : await (async () => {
        const [sc, got] = await Promise.all([
          getSameGenSidecars(current),
          lsPostJson(current, '/product.v1.ConversationService/GetConversation',
          { conversationId: sessionId }, { 'Connect-Protocol-Version': '1' }, 6000),
        ]);
        const convProjId = got?.metadata?.projectId || got?.conversation?.metadata?.projectId || '';
        return { blocked: Boolean(convProjId && sc?.sidecarProjectIds?.has(convProjId)) };
      })();
      if (protection.blocked) {
        return sendJson(res, 403, { ok: false, error: '拒绝修改系统插件内部会话' });
      }
      await lsPostJson(
      current,
      '/product.v1.ConversationService/UpdateConversation',
      { conversationId: sessionId, annotations },
      { 'Connect-Protocol-Version': '1' },
      8000,
      );
      const mirrorPatch = { lastModifiedMs: Date.now() };
      if (typeof annotations.title === 'string') mirrorPatch.title = annotations.title;
      if (typeof annotations.archived === 'boolean') mirrorPatch.archived = annotations.archived;
      mirrorTrustedSessionToRpPlugin(sessionId, mirrorPatch);
      deps.broadcastAppEvent?.('session_updated', { sessionId, action: 'updated' });
      return sendJson(res, 200, { ok: true, sessionId, ...annotations });
    } catch (err) {
      if (err instanceof SessionCapacityError) return err.send(res, sendJson);
      return sendJson(res, 500, { ok: false, error: typeof err?.message === 'string' && err.message && !/[/\\]/.test(err.message) ? err.message : '更新会话失败' });
    }

  }

  return { "POST /__app_api/sessions/create": handleSessionsCreate,
    "POST /__app_api/sessions/update": handleSessionsUpdate };
}

module.exports = { createSessionRoutes };
