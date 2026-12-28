'use strict';

const execFile = require('child_process').execFile;
const path = require('path');

function createAgyModelsQuota(deps) {
  const { AGY_BIN, MODEL_ID_RE } = deps;
  let modelsCache = { ts: 0, list: [] };
  let quotaCache = { ts: 0, data: null };
  let quotaInFlight = null;
  function runAgyJsonCommand(slashCmd, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      execFile(
      AGY_BIN,
      ['-p', slashCmd, '--output-format', 'json'],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, PATH: `${path.join(require('os').homedir(), '.local/bin')}:${process.env.PATH || ''}` },
      },
      (err, stdout) => {
        if (err) return reject(err);
        const raw = String(stdout || '').trim();
        const start = raw.indexOf('{');
        if (start < 0) return reject(new Error(`无法解析 ${slashCmd} 输出`));
        try {
          const parsed = JSON.parse(raw.slice(start));
          resolve(parsed);
        } catch (e) {
          reject(e);
        }
      },
      );
    });
  }

  function normalizeQuotaGroup(g) {
    const rawName = String(g?.name || '').trim();
    const lower = rawName.toLowerCase();
    const id = lower.includes('gemini') ? 'gemini' : lower.includes('claude') || lower.includes('gpt') ? 'claude_gpt' : lower.replace(/[^a-z0-9]+/g, '_') || 'other';
    const name = id === 'gemini' ? 'Gemini 系列' : id === 'claude_gpt' ? 'Claude / GPT' : rawName || '其他模型';
    const rawDesc = String(g?.description || '').trim();
    const modelsSummary = rawDesc.replace(/^Models within this group:\s*/i, '').trim();
    const rawBuckets = Array.isArray(g?.buckets) ? g.buckets : [];
    const buckets = rawBuckets
    .map((b) => {
      const win = String(b?.window || '').trim().toLowerCase();
      const fracRaw = Number(b?.remaining_fraction);
      const remainingFraction = Number.isFinite(fracRaw) ? Math.min(1, Math.max(0, fracRaw)) : 0;
      const remainingPct = Math.round(remainingFraction * 100);
      const rawReset = String(b?.reset_time || '').trim();
      const parsedMs = rawReset ? Date.parse(rawReset) : NaN;
      const validReset = Number.isFinite(parsedMs) && parsedMs > Date.UTC(2020, 0, 1);
      const label = win === '5h' ? '5 小时额度' : win === 'weekly' ? '每周额度' : String(b?.name || win || '周期额度').trim();
      return {
        id: String(b?.id || `${id}-${win || 'bucket'}`),
        window: win || 'other',
        label,
        remainingPct,
        remainingFraction,
        resetTime: validReset ? rawReset : '',
        resetTimeMs: validReset ? parsedMs : 0,
      };
    })
    .sort((a, b) => {
      const rank = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2);
      return rank(a.window) - rank(b.window);
    });
    return { id, name, rawName, modelsSummary, buckets };
  }

  async function fetchAgyQuota(force = false) {
    const now = Date.now();
    if (!force && quotaCache.data && now - quotaCache.ts < 60 * 1000) {
      return { ...quotaCache.data, stale: false };
    }
    if (quotaInFlight) return quotaInFlight;
    quotaInFlight = (async () => {
      try {
        const [usageRes, creditsRes] = await Promise.allSettled([
          runAgyJsonCommand('/usage', 15000),
          runAgyJsonCommand('/credits', 10000),
        ]);
        if (usageRes.status !== 'fulfilled') {
          throw usageRes.reason || new Error('查询模型额度失败');
        }
        const usagePayload = usageRes.value;
        if (!usagePayload || usagePayload.status !== 'SUCCESS' || usagePayload.command?.name !== 'usage') {
          throw new Error(usagePayload?.error || '模型额度接口返回异常状态');
        }
        const rawGroups = usagePayload.command?.data?.groups;
        if (!Array.isArray(rawGroups)) {
          throw new Error('模型额度数据结构缺失 groups');
        }
        const groups = rawGroups.map(normalizeQuotaGroup);
        const creditsPayload = creditsRes.status === 'fulfilled' ? creditsRes.value : null;
        const rawCreditVal =
        creditsPayload?.status === 'SUCCESS' && creditsPayload?.command?.name === 'credits'
        ? creditsPayload.command?.data?.remaining_credits
        : undefined;
        const hasValidCredit =
        typeof rawCreditVal === 'number' || (typeof rawCreditVal === 'string' && rawCreditVal.trim() !== '');
        const parsedCredit = hasValidCredit ? Number(rawCreditVal) : NaN;
        const remainingCredits = Number.isFinite(parsedCredit) && parsedCredit >= 0 ? Math.floor(parsedCredit) : null;
        const payload = {
          ok: true,
          fetchedAtMs: Date.now(),
          stale: false,
          remainingCredits,
          groups,
        };
        quotaCache = { ts: payload.fetchedAtMs, data: payload };
        return payload;
      } catch (err) {
        if (quotaCache.data) {
          return { ...quotaCache.data, stale: true, error: err?.message || '刷新失败，展示上次缓存额度' };
        }
        throw err;
      } finally {
        quotaInFlight = null;
      }
    })();
    return quotaInFlight;
  }

  // ---------- Models List (`agy models`) ----------
  function fetchAgyModels(force = false) {
    const now = Date.now();
    if (!force && modelsCache.list.length && now - modelsCache.ts < 5 * 60 * 1000) {
      return Promise.resolve(modelsCache.list);
    }
    return new Promise((resolve) => {
      execFile(AGY_BIN, ['models'], { timeout: 10000, maxBuffer: 512 * 1024 }, (err, stdout) => {
        if (err || !stdout) {
          resolve(
          modelsCache.list.length
          ? modelsCache.list
          : [
            { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
            { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
            { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
            { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
            { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
          ],
          );
          return;
        }
        const list = [];
        for (const ln of String(stdout).split('\n')) {
          const t = ln.trim();
          if (!t || t.startsWith('Fetching')) continue;
          const parts = t.split('\t');
          if (parts.length >= 2 && MODEL_ID_RE.test(parts[0].trim())) {
            list.push({ id: parts[0].trim(), label: parts.slice(1).join(' ').trim() });
          }
        }
        if (list.length) {
          modelsCache = { ts: now, list };
        }
        resolve(modelsCache.list);
      });
    });
  }

  return { fetchAgyModels, fetchAgyQuota };
}

module.exports = { createAgyModelsQuota };
