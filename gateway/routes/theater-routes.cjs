'use strict';

const { SessionCapacityError } = require('../storage/app-sessions-store.cjs');

function createTheaterRoutes(deps) {
  const {
    findRpSidecar, sendJson, listAppSessionsForProject, SAFE_ID_RE, sidecarRequest,
    resolveTheaterSession, buildLoreView, buildTheaterView
  } = deps;
  async function handleTheater({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const entry = await findRpSidecar(current);
      const projectId = String(u.searchParams.get('project') || '').trim();
      const reqSid = String(u.searchParams.get('sessionId') || '').trim();
      const reqSource = String(u.searchParams.get('source') || '').trim(); // 'app' | 'desktop' | ''
      const rawLimit = Number(u.searchParams.get('limit') || 80);
      const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(20, Math.floor(rawLimit))) : 80;

      if (reqSource && reqSource !== 'app' && reqSource !== 'desktop') {
        return sendJson(res, 400, { ok: false, error: '无效会话来源参数' });
      }

      // Resolve active CLI conversation ID early so `/api/rp` inspects the EXACT mobile hook cache!
      let hintConvId = '';
      if (projectId && reqSource !== 'desktop') {
        const preApp = listAppSessionsForProject(projectId);
        const preHit = reqSid ? preApp.find((s) => s.id === reqSid) : preApp.find((s) => !s.archived);
        if (preHit?.cliConvId && SAFE_ID_RE.test(preHit.cliConvId)) {
          hintConvId = preHit.cliConvId;
        }
      } else if (reqSid && reqSource === 'desktop' && SAFE_ID_RE.test(reqSid)) {
        hintConvId = reqSid;
      }

      const rpQs = new URLSearchParams();
      if (projectId) rpQs.set('project', projectId);
      if (hintConvId) rpQs.set('conversationId', hintConvId);
      const rpPath = rpQs.toString() ? `/api/rp?${rpQs.toString()}` : '/api/rp';

      const thBody = { limit };
      if (projectId) thBody.project = projectId;
      if (reqSid && (reqSource === 'desktop' || (!reqSource && !reqSid.startsWith('app_')))) {
        thBody.sessionId = reqSid;
      }

      const [rpRes, thRes] = await Promise.all([
        sidecarRequest(entry, 'GET', rpPath),
        sidecarRequest(entry, 'POST', '/api/theater', thBody),
      ]);
      let rp = rpRes.json || {};
      let th = thRes.json || {};
      if (!th.found || !th.project?.id) {
        return sendJson(res, 404, { ok: false, error: '未找到目标小说项目' });
      }
      const pid = th.project.id;
      const appSessions = listAppSessionsForProject(pid);
      const desktopSessions = (Array.isArray(th.sessions) ? th.sessions : []).filter(
      (s) => s && !s.isMobileApp && s.source !== 'mobile_app',
      );

      const selected = resolveTheaterSession({appSessions,desktopSessions,th,rp,reqSource,reqSid,pid});
      if (selected.error) return sendJson(res, 404, { ok: false, error: selected.error });
      const { unifiedSessions, activeSource, activeSession } = selected;
      // Guarantee desktop transcript & lorebook radar both align to the final resolved {pid, source, sessionId}
      const targetDesktopSid =
      activeSource === 'desktop' ? (reqSid || desktopSessions[0]?.convId || '') : '';
      if (
      activeSource === 'desktop' &&
      targetDesktopSid &&
      th.activeSessionId !== targetDesktopSid
      ) {
        const deskRes = await sidecarRequest(entry, 'POST', '/api/theater', {
          project: pid,
          sessionId: targetDesktopSid,
          limit,
        }).catch(() => null);
        if (deskRes?.json?.found) th = deskRes.json;
      }

      const expectedConvId =
      activeSource === 'app'
      ? (activeSession?.cliConvId && SAFE_ID_RE.test(activeSession.cliConvId) ? activeSession.cliConvId : '')
      : (targetDesktopSid && SAFE_ID_RE.test(targetDesktopSid) ? targetDesktopSid : '');
      const rpProjectMismatch = rp.project?.id !== pid;
      const rpConvMismatch = Boolean(expectedConvId && expectedConvId !== hintConvId);
      if (rpProjectMismatch || rpConvMismatch) {
        const syncQs = new URLSearchParams({ project: pid });
        if (expectedConvId) syncQs.set('conversationId', expectedConvId);
        const syncRp = await sidecarRequest(entry, 'GET', `/api/rp?${syncQs.toString()}`).catch(() => null);
        if (syncRp?.json?.found && syncRp.json.project?.id === pid) {
          rp = syncRp.json;
        }
      }

      const hasSessionRadar = activeSource === 'desktop' ? Boolean(targetDesktopSid) : Boolean(expectedConvId);
      const lore = buildLoreView(rp,pid,hasSessionRadar);
      return sendJson(res, 200, buildTheaterView({rp,th,pid,activeSource,activeSession,unifiedSessions,desktopSessions,limit,lore}));

    } catch (err) {
      if (err instanceof SessionCapacityError) return err.send(res, sendJson);
      return sendJson(res, 502, { ok: false, error: err?.message || '读取剧场失败' });
    }

  }

  return { "GET /__app_api/theater": handleTheater };
}

module.exports = { createTheaterRoutes };
