'use strict';

function createLegacyStatus(ctx) {
  const {
    trajectories, listConversations, getSameGenSidecars, readMacPower, readUserProjects, getLanIPv4,
    LOCAL_HOST_NAME, HTTP_PORT, HTTPS_PORT, caffeinateStatus, sendJson
  } = ctx;
  async function handleLegacyStatus(req, res, u, current) {
    if (req.method === 'GET' && u.pathname === '/__lan_api/status') {
      const [traj, convRes, sc, macPower] = await Promise.all([
        trajectories(current).catch(() => ({ trajectorySummaries: {} })),
        listConversations(current),
        getSameGenSidecars(current),
        readMacPower(),
      ]);
      const sidecarProjectIds = sc?.sidecarProjectIds || new Set();
      const projects = readUserProjects(sidecarProjectIds);
      const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
      const rpProjectIds = new Set(projects.filter((p) => p.isRpProject).map((p) => p.id));

      const summaries = traj?.trajectorySummaries || {};
      const convById = new Map();
      for (const c of Array.isArray(convRes?.conversations) ? convRes.conversations : []) {
        if (c && c.id) convById.set(c.id, c);
      }

      const convs = [];
      const seenConvIds = new Set();
      for (const [id, info] of Object.entries(summaries)) {
        const c = convById.get(id);
        if (c?.annotations?.archived) continue;
        const pid = c?.metadata?.projectId || info?.trajectoryMetadata?.projectId || 'outside-of-project';
        if (sidecarProjectIds.has(pid)) continue;
        seenConvIds.add(id);
        const title =
          (typeof c?.annotations?.title === 'string' && c.annotations.title.trim()) ||
          (typeof info?.summary === 'string' && info.summary.trim()) ||
          id.slice(0, 8);
        const runState = String(c?.state?.runState || '');
        const isRunning =
          /\b(RUNNING|EXECUTING|IN_PROGRESS)\b/i.test(runState) ||
          (/RUNNING|EXECUTING|IN_PROGRESS/i.test(runState) && !/IDLE|COMPLETED|WAITING|DONE|FAILED|ERROR|CANCELLED|INACTIVE/i.test(runState));
        const isDone = /IDLE|COMPLETED|DONE/i.test(runState) && !isRunning;
        convs.push({
          id,
          title: title.slice(0, 60),
          projectId: pid,
          projectName: projectNameById.get(pid) || (pid === 'outside-of-project' ? '独立对话' : pid.slice(0, 8)),
          isRpProject: rpProjectIds.has(pid),
          runState,
          isRunning,
          isDone,
          lastModifiedTime: String(info?.lastModifiedTime || c?.state?.updateTime || ''),
        });
      }
      // Include brand-new blank conversations not yet present in GetAllCascadeTrajectories
      for (const [id, c] of convById.entries()) {
        if (seenConvIds.has(id) || c?.annotations?.archived) continue;
        const pid = c?.metadata?.projectId || 'outside-of-project';
        if (sidecarProjectIds.has(pid)) continue;
        const title =
          (typeof c?.annotations?.title === 'string' && c.annotations.title.trim()) || id.slice(0, 8);
        convs.push({
          id,
          title: title.slice(0, 60),
          projectId: pid,
          projectName: projectNameById.get(pid) || (pid === 'outside-of-project' ? '独立对话' : pid.slice(0, 8)),
          isRpProject: rpProjectIds.has(pid),
          runState: String(c?.state?.runState || ''),
          isRunning: false,
          isDone: false,
          lastModifiedTime: String(c?.state?.updateTime || c?.metadata?.createTime || c?.createTime || new Date().toISOString()),
        });
      }
      convs.sort((a, b) => b.lastModifiedTime.localeCompare(a.lastModifiedTime));

      return sendJson(res, 200, {
        ok: true,
        generation: current.generation,
        upstreamPort: current.port,
        lanIp: getLanIPv4(),
        localHost: LOCAL_HOST_NAME,
        httpPort: HTTP_PORT,
        httpsPort: HTTPS_PORT,
        caffeinate: caffeinateStatus(),
        macPower,
        projects: projects.map(({ id, name, isRpProject }) => ({ id, name, isRpProject })),
        conversations: convs.slice(0, 40),
        sidecars: (sc?.list || []).map((s) => ({
          sidecarId: s.sidecarId,
          displayName: s.displayName,
          slug: s.slug,
          port: s.port,
          status: s.status,
        })),
      });
    }
  }

  return { handleLegacyStatus };
}

module.exports = { createLegacyStatus };
