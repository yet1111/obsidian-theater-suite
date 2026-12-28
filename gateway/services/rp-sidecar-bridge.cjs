'use strict';

const { isFreshStartVersion } = require('./chat-turn-helpers.cjs');

function createRpSidecarBridge(deps) {
  const { extractFilename, handleLocalRpRequest, STATE } = deps;
  // RP requests never use host Sidecar discovery. Tests can supply their own transport.
  const request = deps.rpRequest;

  async function findRpSidecar() {
    return { local: true, sidecarId: 'zhijian/rp-core' };
  }

  function sidecarRequest(_entry, method, reqPath, bodyObj = null, options) {
    if (request) return request(method, reqPath, bodyObj);
    return handleLocalRpRequest(method, reqPath, bodyObj, STATE, options);
  }

  function cleanNovelDisplayTitle(name, rawTitle) {
    const cleanName = String(name || '').trim().replace(/-/g, ' · ');
    if (cleanName) return cleanName;
    return String(rawTitle || '').replace(/[｜|].*$/, '').trim() || '未命名剧场';
  }

  function cleanStageShort(det, p) {
    const raw = String(det?.moment?.stageShort || det?.stageShort || det?.stageLabel || '').trim();
    if (!raw) return p?.stage != null ? `Stage ${p.stage}` : '互动剧场';
    return raw.replace(/[（(][^）)]*[）)]/g, '').trim();
  }

  function cleanRelationSnippet(raw) {
    return String(raw || '')
    .replace(/^[\s\-*]+/, '')
    .replace(/\*\*/g, '')
    .replace(/^关系阶段[：:]\s*/, '')
    .trim();
  }

  function rewriteImageUrl(projectId, filename, thumb = false) {
    const fn = extractFilename(filename);
    if (!fn) return '';
    return `/__app_api/image?project=${encodeURIComponent(projectId)}&file=${encodeURIComponent(fn)}${thumb ? '&thumb=1' : ''}`;
  }
  async function resolveProjectInfo(entry, projectId) {
    const r = await sidecarRequest(entry, 'GET', `/api/rp?project=${encodeURIComponent(projectId)}`);
    if (!r.json?.found || !r.json?.project) return null;
    return r.json;
  }

  function extractRecapTail(th) {
    if (isFreshStartVersion(th?.project?.version) && (th?.recap?.version == null || isFreshStartVersion(th?.recap?.version))) {
      return null;
    }
    if (th?.recap?.text && String(th.recap.text).trim()) {
      const txt = String(th.recap.text).trim();
      return {
        text: txt.length > 2600 ? txt.slice(-2600) : txt,
        version: th.recap.version ?? th.project?.version ?? null,
        storyDate: th.recap.storyDate || th.project?.storyDate || '',
      };
    }
    const desktopMsgs = Array.isArray(th?.messages) ? th.messages : [];
    const isSaveAck = (txt) => txt.length < 220 && /(已更新存档|存档已更新|存档完成|已写入.*archive|已同步存档|已落盘)/.test(txt);
    const lastHeroine = [...desktopMsgs]
    .reverse()
    .find((m) => {
      if (!m || m.role !== 'assistant' || m.isOoc || m.kind === 'save') return false;
      const txt = String(m.text || '').trim();
      return txt.length > 10 && !isSaveAck(txt);
    });
    if (lastHeroine) {
      const raw = String(lastHeroine.text).trim();
      return {
        text: raw.length > 2600 ? raw.slice(-2600) : raw,
        version: th?.project?.version ?? null,
        storyDate: th?.project?.storyDate || '',
      };
    }
    const lastTurnRaw = String(th?.moment?.lastTurnRaw || '').trim();
    if (lastTurnRaw.length > 10) {
      return {
        text: lastTurnRaw.length > 2600 ? lastTurnRaw.slice(-2600) : lastTurnRaw,
        version: th?.project?.version ?? null,
        storyDate: th?.project?.storyDate || '',
      };
    }
    return null;
  }
  function formatTimeHHMM(ms) {
    const d = new Date(ms || Date.now());
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function cleanDisplayTitle(raw) {
    return String(raw || '').trim().slice(0, 100);
  }

  return {
    findRpSidecar, sidecarRequest, extractFilename, cleanNovelDisplayTitle, cleanStageShort,
    cleanRelationSnippet, rewriteImageUrl, resolveProjectInfo, extractRecapTail, formatTimeHHMM,
    cleanDisplayTitle
  };
}

module.exports = { createRpSidecarBridge };
