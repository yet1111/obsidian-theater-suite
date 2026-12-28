'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createLegacyStatus } = require('./pwa-status.cjs');

function createLegacyApi(ctx) {
  const {
    sendJson, requireSameOriginPost, readMacClipboard, writeMacClipboard, readRawBody, MAX_JSON_BODY,
    setCaffeinate, getSameGenSidecars, readUserProjects, lsPostJson, mirrorTrustedSessionToRpPlugin,
    checkProtectedSidecarConversation, restartSidecarRpc, invalidateSidecars, MAX_UPLOAD_BYTES,
    detectImageType, UPLOAD_ROOT, safeDecodeURIComponent
  } = ctx;
  const { handleLegacyStatus } = createLegacyStatus(ctx);
  async function createConversation(req, res, current) {
    try {
      const body = JSON.parse((await readRawBody(req, MAX_JSON_BODY)).toString('utf8') || '{}');
      const sc = await getSameGenSidecars(current);
      const sidecarProjectIds = sc?.sidecarProjectIds || new Set();
      const projects = readUserProjects(sidecarProjectIds);
      const reqPid = typeof body.projectId === 'string' ? body.projectId.trim() : '';
      const reqName = typeof body.projectName === 'string' ? body.projectName.trim() : '';
      const reqPath = typeof body.projectPath === 'string' ? body.projectPath.trim() : '';

      let matched = null;
      if (reqPid && reqPid !== 'outside-of-project') {
        matched = projects.find((p) => p.id === reqPid) || null;
      }
      if (!matched && reqPath) {
        let cleanReqPath = reqPath;
        try { cleanReqPath = fs.realpathSync(reqPath); } catch { /* ignore */ }
        matched = projects.find((p) =>
          (p.localDirs || []).some((d) => {
            let rd = d;
            try { rd = fs.realpathSync(d); } catch { /* ignore */ }
            return rd === cleanReqPath || d === reqPath;
          })
        ) || null;
      }
      if (!matched && reqName) {
        matched = projects.find((p) => p.name === reqName) ||
          projects.find((p) => (p.localDirs || []).some((d) => path.basename(d) === reqName)) ||
          null;
      }
      if (!matched) {
        return sendJson(res, 400, { ok: false, error: '未能定位该小说对应的 Antigravity 工作区项目' });
      }
      const cleanTitle = typeof body.title === 'string' ? body.title.trim().slice(0, 100) : '';
      const cleanPrompt = typeof body.promptText === 'string' ? body.promptText.trim().slice(0, 2000) : '';
      const rpcBody = { projectId: matched.id };
      if (cleanTitle) rpcBody.title = cleanTitle;
      if (cleanPrompt) rpcBody.prompt = [{ text: cleanPrompt }];
      const created = await lsPostJson(
        current,
        '/product.v1.ConversationService/CreateConversation',
        rpcBody,
        { 'Connect-Protocol-Version': '1' },
        10000,
      );
      const conv = created?.conversation || created;
      const conversationId = typeof conv?.id === 'string' ? conv.id : '';
      if (!/^[a-zA-Z0-9_-]{4,80}$/.test(conversationId)) {
        return sendJson(res, 502, { ok: false, error: '宿主未返回有效的新会话 ID' });
      }
      const finalTitle = cleanTitle || conv?.annotations?.title || '';
      const wsResolved = (matched.localDirs || []).map((d) => {
        try { return fs.realpathSync(d); } catch { return d; }
      });
      mirrorTrustedSessionToRpPlugin(conversationId, {
        workspaces: wsResolved,
        projectId: matched.id,
        title: finalTitle,
        archived: false,
        summary: finalTitle,
        status: cleanPrompt ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedMs: Date.now(),
      });
      return sendJson(res, 200, {
        ok: true,
        conversationId,
        projectId: matched.id,
        title: finalTitle,
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || '新开会话失败' });
    }
  }

  async function handleLegacyApi(req, res, u, current) {
    if (req.method === 'GET' && u.pathname === '/__lan_api/status') return handleLegacyStatus(req, res, u, current);
    if (req.method === 'GET' && u.pathname === '/__lan_api/clipboard') {
      if (!requireSameOriginPost(req)) {
        return sendJson(res, 403, { ok: false, error: 'Missing required header or invalid origin' });
      }
      try {
        const clip = await readMacClipboard();
        return sendJson(res, 200, { ok: true, ...clip });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    }
    if (!requireSameOriginPost(req)) {
      return sendJson(res, 403, { ok: false, error: 'Invalid request origin or missing header' });
    }

    if (u.pathname === '/__lan_api/clipboard') {
      try {
        const body = JSON.parse((await readRawBody(req, MAX_JSON_BODY)).toString('utf8') || '{}');
        if (typeof body.text !== 'string') {
          return sendJson(res, 400, { ok: false, error: '文本参数无效' });
        }
        const r = await writeMacClipboard(body.text);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (err) {
        const status = err.message.includes('上限') || err.message === 'Body too large' ? 413 : 400;
        return sendJson(res, status, { ok: false, error: err.message });
      }
    }

    if (u.pathname === '/__lan_api/caffeinate') {
      try {
        const body = JSON.parse((await readRawBody(req, MAX_JSON_BODY)).toString('utf8') || '{}');
        const result = setCaffeinate(Number(body.minutes));
        return sendJson(res, 200, { ok: true, caffeinate: result });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (u.pathname === '/__lan_api/conv/create') return createConversation(req, res, current);

    if (u.pathname === '/__lan_api/conv/update') {
      try {
        const body = JSON.parse((await readRawBody(req, MAX_JSON_BODY)).toString('utf8') || '{}');
        const cid = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        if (!/^[a-zA-Z0-9_-]{4,80}$/.test(cid)) {
          return sendJson(res, 400, { ok: false, error: '无效会话 ID' });
        }
        const annotations = {};
        if (typeof body.title === 'string') {
          const t = body.title.trim().slice(0, 100);
          if (!t) return sendJson(res, 400, { ok: false, error: '章节标题不能为空' });
          annotations.title = t;
        }
        if (typeof body.archived === 'boolean') {
          annotations.archived = body.archived;
        }
        if (!Object.keys(annotations).length) {
          return sendJson(res, 400, { ok: false, error: '未提供要更新的字段' });
        }
        const protection = await checkProtectedSidecarConversation(current, cid);
        if (protection.blocked) {
          return sendJson(res, 403, { ok: false, error: protection.error });
        }
        const updated = await lsPostJson(
          current,
          '/product.v1.ConversationService/UpdateConversation',
          { conversationId: cid, annotations },
          { 'Connect-Protocol-Version': '1' },
          8000,
        );
        const mirrorPatch = { lastModifiedMs: Date.now() };
        if (typeof annotations.title === 'string') mirrorPatch.title = annotations.title;
        if (typeof annotations.archived === 'boolean') mirrorPatch.archived = annotations.archived;
        mirrorTrustedSessionToRpPlugin(cid, mirrorPatch);
        return sendJson(res, 200, {
          ok: true,
          conversationId: cid,
          title: annotations.title,
          archived: annotations.archived,
          conversation: updated?.conversation || updated,
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err?.message || '更新会话失败' });
      }
    }

    if (u.pathname === '/__lan_api/restart-sidecar') {
      try {
        const body = JSON.parse((await readRawBody(req, MAX_JSON_BODY)).toString('utf8') || '{}');
        const targetId = String(body.sidecarId || '');
        const sc = await getSameGenSidecars(current);
        if (!sc || !sc.list.some((s) => s.sidecarId === targetId)) {
          return sendJson(res, 404, { ok: false, error: '未找到指定插件' });
        }
        await restartSidecarRpc(current, targetId);
        invalidateSidecars();
        return sendJson(res, 200, { ok: true, sidecarId: targetId });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    if (u.pathname === '/__lan_api/upload') {
      try {
        const raw = await readRawBody(req, MAX_UPLOAD_BYTES);
        const detected = detectImageType(raw);
        if (!detected) {
          return sendJson(res, 415, { ok: false, error: '仅支持 JPEG / PNG / WebP / GIF 图片文件' });
        }
        const now = new Date();
        const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const ts = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
        const dir = path.join(UPLOAD_ROOT, day);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const rawHeaderName = safeDecodeURIComponent(String(req.headers['x-filename'] || '')) || '';
        const origRaw = rawHeaderName.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '').slice(0, 24);
        const base = origRaw ? `${ts}_${origRaw}_${crypto.randomBytes(3).toString('hex')}` : `img_${ts}_${crypto.randomBytes(4).toString('hex')}`;
        const filename = `${base}.${detected.ext}`;
        const fullPath = path.join(dir, filename);
        fs.writeFileSync(fullPath, raw, { mode: 0o600, flag: 'wx' });
        return sendJson(res, 200, { ok: true, path: fullPath, filename, size: raw.length, mime: detected.mime });
      } catch (err) {
        const status = err.message === 'Body too large' ? 413 : 400;
        return sendJson(res, status, { ok: false, error: status === 413 ? '图片超过 12 MB 上限' : err.message });
      }
    }

    return sendJson(res, 404, { ok: false, error: 'Unknown API endpoint' });
  }

  return { handleLegacyApi };
}

module.exports = { createLegacyApi };
