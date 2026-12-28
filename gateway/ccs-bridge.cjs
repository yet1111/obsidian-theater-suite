'use strict';

/**
 * Read-Only CC-Switch Channel Bridge & Usage/Cost Ledger for "指尖剧场" v2.0.0.
 *
 * Security invariants:
 *  - Opens `~/.cc-switch/cc-switch.db` strictly `{ readOnly: true }`; NEVER mutates CC-Switch DB.
 *  - Public channel listing NEVER returns raw API keys or hashes — only masked previews & opaque `ccsRef`.
 *  - Importing copies credentials purely inside Mac memory into `AntigravityPhone/relay-profiles.json` (0600),
 *    deduplicating cleanly by `ccsRef`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeBaseUrl, maskApiKey } = require('./relay-engine.cjs');

const DEFAULT_CCS_DB_PATH = path.join(os.homedir(), '.cc-switch', 'cc-switch.db');
const UPSTREAM_MODEL_RE = /^[a-zA-Z0-9._:@/+=-]{1,120}$/;
const ALLOWED_EFFORTS = new Set(['auto', 'off', 'low', 'medium', 'high', 'xhigh']);

const APP_TYPE_LABELS = {
  claude: 'Claude',
  codex: 'Codex',
  dsh: 'DSH 中转',
  'claude-desktop': 'Claude 桌面',
  gemini: 'Gemini',
};

// Transparent USD-per-1M-token reference pricing table for ledger estimation
// (input, cacheRead, output). Actual billing follows each upstream relay's own rates.
const PRICE_TABLE_USD_PER_1M = [
  { re: /claude.*opus/i, input: 15.0, cacheRead: 1.5, output: 75.0 },
  { re: /claude.*sonnet/i, input: 3.0, cacheRead: 0.3, output: 15.0 },
  { re: /claude.*haiku/i, input: 0.8, cacheRead: 0.08, output: 4.0 },
  { re: /claude.*fable/i, input: 3.0, cacheRead: 0.3, output: 15.0 },
  { re: /gemini.*(pro|neon|argon|carbon|hydrogen)/i, input: 1.25, cacheRead: 0.125, output: 10.0 },
  { re: /gemini.*flash/i, input: 0.15, cacheRead: 0.015, output: 0.6 },
  { re: /gpt-6|gpt-5|codex/i, input: 2.5, cacheRead: 0.25, output: 10.0 },
  { re: /deepseek/i, input: 0.27, cacheRead: 0.07, output: 1.1 },
  { re: /grok/i, input: 3.0, cacheRead: 0.3, output: 15.0 },
  { re: /kimi|glm/i, input: 0.6, cacheRead: 0.1, output: 2.4 },
];
const FALLBACK_PRICE = { input: 2.0, cacheRead: 0.2, output: 8.0 };
const USD_TO_CNY = 7.2;

function sanitizeModels(list, defaultModel = '') {
  const out = [];
  const seen = new Set();
  const push = (m) => {
    const s = String(m || '').trim();
    if (!s || !UPSTREAM_MODEL_RE.test(s) || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  if (defaultModel) push(defaultModel);
  for (const m of Array.isArray(list) ? list : []) {
    push(m);
    if (out.length >= 40) break;
  }
  return out;
}

function normalizeEffort(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (ALLOWED_EFFORTS.has(s)) return s;
  if (s === 'none' || s === 'disabled') return 'off';
  return 'auto';
}

function parseCodexToml(tomlStr) {
  const src = String(tomlStr || '');
  const baseMatch = src.match(/^\s*base_url\s*=\s*"([^"]+)"/m);
  const modelMatch = src.match(/^\s*model\s*=\s*"([^"]+)"/m);
  const effortMatch = src.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
  return {
    baseUrl: baseMatch ? baseMatch[1].trim() : '',
    model: modelMatch ? modelMatch[1].trim() : '',
    effort: effortMatch ? effortMatch[1].trim() : '',
  };
}

function extractCcsChannel(row) {
  const appType = String(row.app_type || '').trim();
  const id = String(row.id || '').trim();
  const name = String(row.name || id).trim().slice(0, 48);
  if (!appType || !id || !APP_TYPE_LABELS[appType]) return null;

  let cfg = {};
  try {
    cfg = JSON.parse(row.settings_config || '{}');
  } catch {
    return null;
  }

  let protocol = 'openai';
  let baseUrl = '';
  let apiKey = '';
  let defaultModel = '';
  let models = [];
  let reasoningEffort = 'auto';

  if (appType === 'claude' || appType === 'claude-desktop') {
    protocol = 'anthropic';
    const env = cfg.env && typeof cfg.env === 'object' ? cfg.env : {};
    baseUrl = String(env.ANTHROPIC_BASE_URL || '').trim();
    apiKey = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
    defaultModel = String(env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_OPUS_MODEL || '').trim();
    models = sanitizeModels(
      [
        env.ANTHROPIC_MODEL,
        env.ANTHROPIC_DEFAULT_OPUS_MODEL,
        env.ANTHROPIC_DEFAULT_SONNET_MODEL,
        env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
      ],
      defaultModel,
    );
    reasoningEffort = normalizeEffort(cfg.effortLevel || env.CLAUDE_CODE_EFFORT_LEVEL);
  } else if (appType === 'codex') {
    protocol = 'openai';
    const parsed = parseCodexToml(cfg.config);
    baseUrl = parsed.baseUrl;
    apiKey = String(cfg.auth?.OPENAI_API_KEY || '').trim();
    defaultModel = parsed.model;
    const cat = Array.isArray(cfg.modelCatalog)
      ? cfg.modelCatalog.map((m) => (typeof m === 'string' ? m : m?.id || m?.slug || ''))
      : [];
    models = sanitizeModels([defaultModel, ...cat], defaultModel);
    reasoningEffort = normalizeEffort(parsed.effort);
  } else if (appType === 'gemini') {
    protocol = 'gemini';
    const env = cfg.env && typeof cfg.env === 'object' ? cfg.env : {};
    baseUrl = String(env.GOOGLE_GEMINI_BASE_URL || '').trim();
    apiKey = String(env.GEMINI_API_KEY || '').trim();
    defaultModel = String(env.GEMINI_MODEL || '').trim();
    models = sanitizeModels([defaultModel], defaultModel);
  } else if (appType === 'dsh') {
    const api = String(cfg.api || '').toLowerCase();
    if (api.includes('anthropic')) protocol = 'anthropic';
    else if (api.includes('google') || api.includes('gemini')) protocol = 'gemini';
    else protocol = 'openai';
    baseUrl = String(cfg.baseURL || cfg.baseUrl || '').trim();
    apiKey = String(cfg.options?.apiKey || cfg.apiKey || '').trim();
    const rawModels = Array.isArray(cfg.models)
      ? cfg.models.map((m) => (typeof m === 'string' ? m : m?.id || ''))
      : cfg.models && typeof cfg.models === 'object'
        ? Object.keys(cfg.models)
        : [];
    models = sanitizeModels(rawModels, rawModels[0] || '');
    defaultModel = models[0] || '';
  }

  const normalizedUrl = normalizeBaseUrl(baseUrl);
  if (!normalizedUrl || !apiKey) return null;

  const ccsRef = `ccs:${appType}:${id}`;
  return {
    ccsRef,
    appType,
    appLabel: APP_TYPE_LABELS[appType] || appType,
    rawId: id,
    name,
    isCurrent: Boolean(row.is_current),
    protocol,
    baseUrl: normalizedUrl,
    apiKey, // Stripped before sending to client!
    apiKeyMasked: maskApiKey(apiKey),
    defaultModel,
    models,
    reasoningEffort,
  };
}

function readCcsRawChannels(dbPath = DEFAULT_CCS_DB_PATH) {
  if (!fs.existsSync(dbPath)) {
    return { available: false, dbPath, channels: [], error: '未检测到本机 CC-Switch 数据库' };
  }
  let db = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT id, app_type, name, is_current, sort_index, settings_config FROM providers WHERE app_type IN ('claude', 'codex', 'dsh', 'claude-desktop', 'gemini') ORDER BY CASE app_type WHEN 'claude' THEN 1 WHEN 'codex' THEN 2 WHEN 'dsh' THEN 3 WHEN 'gemini' THEN 4 ELSE 5 END, is_current DESC, COALESCE(sort_index, 9999) ASC",
      )
      .all();
    const channels = [];
    for (const r of rows) {
      const ch = extractCcsChannel(r);
      if (ch) channels.push(ch);
    }
    return { available: true, dbPath, channels, error: null };
  } catch (err) {
    return { available: false, dbPath, channels: [], error: err?.message || '只读打开 CC-Switch 数据库失败' };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

function listPublicCcsChannels(relayManager, dbPath = DEFAULT_CCS_DB_PATH) {
  const res = readCcsRawChannels(dbPath);
  const existingRelays = relayManager ? relayManager.listPublicProfiles() : [];
  const byRef = new Map();
  for (const r of existingRelays) {
    if (r.ccsRef) byRef.set(r.ccsRef, r);
  }
  return {
    ok: true,
    available: res.available,
    error: res.error,
    channels: res.channels.map((c) => {
      const existing = byRef.get(c.ccsRef) || null;
      let host = '';
      try {
        host = new URL(c.baseUrl).host;
      } catch {
        host = c.baseUrl;
      }
      return {
        ccsRef: c.ccsRef,
        appType: c.appType,
        appLabel: c.appLabel,
        name: c.name,
        isCurrent: c.isCurrent,
        protocol: c.protocol,
        baseUrl: c.baseUrl,
        host,
        apiKeyMasked: c.apiKeyMasked,
        defaultModel: c.defaultModel,
        models: c.models,
        reasoningEffort: c.reasoningEffort,
        alreadyImported: Boolean(existing),
        importedProfileId: existing?.id || '',
      };
    }),
  };
}

function importCcsChannels(relayManager, ccsRefs = [], dbPath = DEFAULT_CCS_DB_PATH) {
  const res = readCcsRawChannels(dbPath);
  if (!res.available) {
    throw new Error(res.error || '未检测到 CC-Switch 数据库');
  }
  const refSet = new Set(
    (Array.isArray(ccsRefs) ? ccsRefs : [])
      .map((s) => String(s || '').trim())
      .filter((s) => s.startsWith('ccs:')),
  );
  if (refSet.size === 0) {
    throw new Error('请至少选择一条要同步的 CC-Switch 通道');
  }
  const existingRelays = relayManager.listPublicProfiles();
  const byRef = new Map();
  for (const r of existingRelays) {
    if (r.ccsRef) byRef.set(r.ccsRef, r);
  }

  let importedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  const syncedNames = [];

  for (const ch of res.channels) {
    if (!refSet.has(ch.ccsRef)) continue;
    const existing = byRef.get(ch.ccsRef) || null;
    try {
      const displayName = existing?.name || (ch.appType === 'dsh' ? ch.name : `${ch.name} (${ch.appLabel})`).slice(0, 48);
      const mergedModels = sanitizeModels([...(existing?.models || []), ...ch.models], ch.defaultModel || existing?.defaultModel || '');
      relayManager.upsertProfile({
        id: existing?.id || '',
        ccsRef: ch.ccsRef,
        name: displayName,
        protocol: existing?.protocol || ch.protocol,
        baseUrl: ch.baseUrl,
        apiKey: ch.apiKey,
        defaultModel: ch.defaultModel || existing?.defaultModel || mergedModels[0] || '',
        models: mergedModels,
        reasoningEffort: existing?.reasoningEffort || ch.reasoningEffort || 'auto',
        enabled: true,
      });
      if (existing) updatedCount += 1;
      else importedCount += 1;
      syncedNames.push(displayName);
    } catch {
      skippedCount += 1;
    }
  }

  return {
    ok: true,
    importedCount,
    updatedCount,
    skippedCount,
    syncedNames,
    relays: relayManager.listPublicProfiles(),
  };
}

function estimateCostUsd(modelId, usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const cleanModel = String(modelId || '').replace(/^relay:[^:]+:/, '');
  const tier = PRICE_TABLE_USD_PER_1M.find((p) => p.re.test(cleanModel)) || FALLBACK_PRICE;
  const inp = Math.max(0, Number(usage.input_tokens) || 0);
  const cr = Math.max(0, Number(usage.cache_read_tokens) || 0);
  const out = Math.max(0, Number(usage.output_tokens) || 0) + Math.max(0, Number(usage.thinking_tokens) || 0);
  return (inp * tier.input + cr * tier.cacheRead + out * tier.output) / 1_000_000;
}

function localDayStartMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function createEmptyBucket() {
  return {
    turns: 0,
    officialTurns: 0,
    relayTurns: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    cacheHitRatePct: null,
    estimatedCostUsd: 0,
    estimatedCostCny: 0,
  };
}

function finalizeBucket(b) {
  const denom = b.inputTokens + b.cacheReadTokens;
  b.cacheHitRatePct = denom > 0 ? Math.round((b.cacheReadTokens / denom) * 100) : null;
  b.estimatedCostUsd = Math.round(b.estimatedCostUsd * 10000) / 10000;
  b.estimatedCostCny = Math.round(b.estimatedCostUsd * USD_TO_CNY * 100) / 100;
  return b;
}

function addMsgUsageToBucket(bucket, modelId, usage) {
  if (!usage || typeof usage !== 'object') return;
  const inp = Math.max(0, Number(usage.input_tokens) || 0);
  const cr = Math.max(0, Number(usage.cache_read_tokens) || 0);
  const out = Math.max(0, Number(usage.output_tokens) || 0);
  const th = Math.max(0, Number(usage.thinking_tokens) || 0);
  const tot = Math.max(0, Number(usage.total_tokens) || (inp + cr + out + th));
  if (tot <= 0 && inp <= 0 && cr <= 0 && out <= 0) return;
  const isRelay = String(modelId || '').startsWith('relay:');
  bucket.turns += 1;
  if (isRelay) bucket.relayTurns += 1;
  else bucket.officialTurns += 1;
  bucket.inputTokens += inp;
  bucket.cacheReadTokens += cr;
  bucket.outputTokens += out;
  bucket.thinkingTokens += th;
  bucket.totalTokens += tot;
  // Only estimate cash API spend for third-party relay models; official models consume Antigravity quota.
  if (isRelay) {
    bucket.estimatedCostUsd += estimateCostUsd(modelId, usage);
  }
}

/**
 * Computes transparent session + today token/cache/cost ledger across `app-sessions.json`.
 */
function computeUsageLedger(sessionsObj, { projectId = '', sessionId = '', nowMs = Date.now() } = {}) {
  const dayStart = localDayStartMs(nowMs);
  const sessionBucket = createEmptyBucket();
  const todayBucket = createEmptyBucket();
  const byModelMap = new Map();

  const allSessions = Object.values(sessionsObj || {}).filter((s) => s && typeof s === 'object');
  for (const s of allSessions) {
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    const isTargetSession = sessionId && s.id === sessionId && (!projectId || s.projectId === projectId);

    for (const m of msgs) {
      if (!m || m.role !== 'assistant') continue;
      // Count every generated variant so swipe cost is transparently reflected!
      const items = Array.isArray(m.variants) && m.variants.length > 0 ? m.variants : [m];
      for (const v of items) {
        if (!v || !v.usage) continue;
        const mId = v.model || m.model || s.model || '';
        const ts = Number(v.tsMs || m.tsMs || 0);
        if (isTargetSession) {
          addMsgUsageToBucket(sessionBucket, mId, v.usage);
        }
        if (ts >= dayStart) {
          addMsgUsageToBucket(todayBucket, mId, v.usage);
          const shortKey = String(mId || 'unknown').replace(/^relay:[^:]+:/, '') || 'unknown';
          let mb = byModelMap.get(shortKey);
          if (!mb) {
            mb = { model: shortKey, isRelay: String(mId).startsWith('relay:'), ...createEmptyBucket() };
            byModelMap.set(shortKey, mb);
          }
          addMsgUsageToBucket(mb, mId, v.usage);
        }
      }
    }
  }

  const byModelToday = Array.from(byModelMap.values())
    .map(finalizeBucket)
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 6);

  return {
    ok: true,
    sessionId,
    projectId,
    session: finalizeBucket(sessionBucket),
    today: finalizeBucket(todayBucket),
    byModelToday,
    note: '费用按公开标准费率估算，实际扣费以对应中转站账单为准',
  };
}

module.exports = {
  DEFAULT_CCS_DB_PATH,
  readCcsRawChannels,
  listPublicCcsChannels,
  importCcsChannels,
  computeUsageLedger,
  estimateCostUsd,
};
