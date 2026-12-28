'use strict';

function createLoreRoutes(deps) {
  const {
    findRpSidecar, SAFE_ID_RE, isSafeImageFileParam, sendJson, sidecarRequest, resolveProjectInfo,
    resolveCanonicalDir, readLocalLoreEntryFallback
  } = deps;
  async function handleLoreEntry({ req, res, u, current, body }) {
    const pathname = u.pathname;

    try {
      const entry = await findRpSidecar(current);
      const proj = String(u.searchParams.get('project') || '').trim();
      const loreEntry = String(u.searchParams.get('entry') || '').trim();
      if (!SAFE_ID_RE.test(proj) || !isSafeImageFileParam(loreEntry)) {
        return sendJson(res, 400, { ok: false, error: '世界书查询参数无效' });
      }
      const qs = new URLSearchParams({ project: proj, entry: loreEntry });
      const r = await sidecarRequest(entry, 'GET', `/api/lore?${qs.toString()}`, null, 15000);
      if (r.status === 200 && r.json?.ok) {
        return sendJson(res, 200, r.json);
      }
      // Only fall back when an older running Sidecar has not yet mounted `/api/lore` (non-JSON 404).
      // Never mask explicit JSON errors (400/403/404/413/500) returned by the new Sidecar!
      if (r.status === 404 && r.json === null) {
        const rpInfo = await resolveProjectInfo(entry, proj);
        const canonicalDir = resolveCanonicalDir(rpInfo?.project?.path || '');
        if (canonicalDir) {
          const fb = readLocalLoreEntryFallback(canonicalDir, proj, loreEntry);
          const { status, ...payload } = fb;
          return sendJson(res, status || (fb.ok ? 200 : 404), payload);
        }
      }
      return sendJson(res, r.status, r.json || { ok: false, error: '读取世界书失败' });
    } catch (err) {
      return sendJson(res, 502, { ok: false, error: err?.message || '读取世界书失败' });
    }

  }

  return { "GET /__app_api/lore/entry": handleLoreEntry };
}

module.exports = { createLoreRoutes };
