'use strict';

const { readBoundedFileNoFollow, safeResolveInside } = require('./storage/safe-fs.cjs');
const { filePath, readSource, nearVersion } = require('./storage/archive-files.cjs');
const { matchWorldbook } = require('./services/lore-rules.cjs');
const { isStoryMessage, shouldInjectRecap } = require('./services/chat-turn-helpers.cjs');

/**
 * Third-Party Relay API Engine for "指尖剧场" (AntigravityPhone Gateway).
 *
 * Supports:
 *  - OpenAI-compatible (`/v1/chat/completions`, `/v1/models`)
 *  - Anthropic-native (`/v1/messages`, `/v1/models`, automatic ephemeral prompt caching)
 *  - Gemini-native (`/v1beta/models/<id>:streamGenerateContent?alt=sse`, `/v1beta/models`)
 *
 * Security invariants:
 *  - Profiles & API keys stored exclusively in `STATE/relay-profiles.json` (0600, atomic rename),
 *    NEVER inside any RP novel workspace directory and NEVER returned unmasked by list/get APIs.
 *  - Strict `http:` / `https:` URL validation (no embedded credentials, no non-HTTP schemes).
 *  - Zero cross-origin redirect credential forwarding (redirects rejected safely on upstream API calls).
 *  - Bounded `O_NOFOLLOW` reads when assembling RP project `GEMINI.md`, `剧情记录.md`, `关系状态.json`,
 *    and matched `世界书/*.md` entries.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const RELAY_ID_RE = /^rp_[a-f0-9]{8,16}$/;
const UPSTREAM_MODEL_RE = /^[a-zA-Z0-9._:@/+=-]{1,120}$/;
const ALLOWED_PROTOCOLS = new Set(['openai', 'anthropic', 'gemini']);
const ALLOWED_EFFORTS = new Set(['auto', 'off', 'low', 'medium', 'high', 'xhigh']);
const ALLOWED_SYSTEM_PROMPT_MODES = new Set(['system', 'user_turn']);
const USER_TURN_SYSTEM_HEADER = '[系统指令与长期设定（最高优先级，请严格遵守，勿在回复中复述或提及本提示）]\n\n';
const USER_TURN_SYSTEM_ACK = '明白，我已完整读取并严格遵守上述全部指令与设定。';
const MAX_PROFILES = 24;
const MAX_SAVED_MODELS_PER_PROFILE = 40;
const MAX_HISTORY_TURNS = 44;
const MAX_HISTORY_CHARS = 70_000;
const HISTORY_TRIM_BATCH_TURNS = 12;
const HISTORY_TRIM_TARGET_CHARS = 50_000;
const MAX_OUTPUT_CHARS = 300_000;
const MAX_HTTP_JSON_BYTES = 4 * 1024 * 1024;
const MAX_SSE_EVENT_LINES = 2048;
const MAX_SSE_EVENT_BYTES = 1024 * 1024;
const MAX_SSE_LINE_BYTES = 2 * 1024 * 1024;

function parseRelayModelId(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s.startsWith('relay:')) return null;
  const secondColon = s.indexOf(':', 6);
  if (secondColon <= 6) return null;
  const profileId = s.slice(6, secondColon);
  const modelId = s.slice(secondColon + 1);
  if (!RELAY_ID_RE.test(profileId) || !UPSTREAM_MODEL_RE.test(modelId)) return null;
  return { profileId, modelId };
}

function makeRelayModelId(profileId, modelId) {
  return `relay:${profileId}:${modelId}`;
}

function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}••••`;
  const prefix = s.startsWith('sk-') ? 'sk-' : s.slice(0, 3);
  return `${prefix}••••${s.slice(-4)}`;
}

function redactSecretFromText(rawText, exactSecret = '') {
  let s = String(rawText || '');
  if (!s) return '';
  const sec = String(exactSecret || '').trim();
  if (sec && sec.length >= 4) {
    s = s.split(sec).join('[REDACTED]');
    const encoded = encodeURIComponent(sec);
    if (encoded !== sec) s = s.split(encoded).join('[REDACTED]');
  }
  s = s.replace(/([?&](?:api[_-]?key|key|access[_-]?token|token)=)[^&\s"']+/gi, '$1[REDACTED]');
  s = s.replace(/((?:x-api-key|x-goog-api-key|api-key)\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED]');
  s = s.replace(/\b(Bearer\s+|sk-[a-zA-Z0-9_-]*|AIza)[A-Za-z0-9._-]{4,}/gi, '$1[REDACTED]');
  return s;
}

function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 500 || /[\r\n\0]/.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || u.username || u.password) return null;
  if (u.search || u.hash) return null;
  // Normalize trailing slashes while preserving custom path prefixes (e.g. /v1 or /proxy/v1)
  const cleanPath = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${cleanPath}`;
}

/** Rejects regex patterns prone to catastrophic backtracking (nested quantifiers, backrefs, lookarounds). */
function isSafeLinearRegex(pat) {
  if (typeof pat !== 'string') return false;
  const s = pat.trim();
  if (!s || s.length > 320) return false;
  const groups = [];
  let atom = null;
  let wildcardLoops = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      const escaped = s[++i];
      if (!escaped || /[1-9k]/.test(escaped)) return false;
      atom = { quant: false };
      wildcardLoops = 0;
    } else if (ch === '[') {
      let closed = false;
      for (++i; i < s.length; i++) {
        if (s[i] === '\\') { i++; continue; }
        if (s[i] === ']') { closed = true; break; }
      }
      if (!closed) return false;
      atom = { quant: false };
      wildcardLoops = 0;
    } else if (ch === '(') {
      if (s[i + 1] === '?') {
        if (s.slice(i + 1, i + 3) !== '?:') return false;
        i += 2;
      }
      if (groups.length >= 4) return false;
      groups.push({ hadQuant: false, hadAlt: false });
      atom = null;
    } else if (ch === ')') {
      if (!groups.length) return false;
      const group = groups.pop();
      if (groups.length) {
        groups[groups.length - 1].hadQuant ||= group.hadQuant;
        groups[groups.length - 1].hadAlt ||= group.hadAlt;
      }
      atom = { ...group, quant: false };
    } else if (ch === '|') {
      if (groups.length) groups[groups.length - 1].hadAlt = true;
      atom = null;
      wildcardLoops = 0;
    } else if (ch === '+' || ch === '*' || ch === '?' || ch === '{') {
      if (!atom || atom.quant) return false;
      let repeat = ch === '+' || ch === '*';
      let unbounded = repeat;
      if (ch === '{') {
        const match = /^\{(\d+)(?:,(\d*))?\}/.exec(s.slice(i));
        if (!match) return false;
        const min = Number(match[1]);
        const max = match[2] === undefined ? min : match[2] === '' ? Infinity : Number(match[2]);
        if (min > 64 || (max !== Infinity && max > 128) || max < min) return false;
        repeat = max > 1;
        unbounded = max === Infinity;
        i += match[0].length - 1;
      }
      if (repeat && (atom.hadQuant || atom.hadAlt)) return false;
      if (atom.dot && unbounded && ++wildcardLoops > 1) return false;
      if (groups.length) groups[groups.length - 1].hadQuant = true;
      atom.quant = true;
      // A single lazy suffix is valid JS regex syntax; further quantifiers are not.
      if (s[i + 1] === '?') i++;
    } else if (ch === '^' || ch === '$') {
      atom = null;
    } else {
      atom = { dot: ch === '.', quant: false };
      if (ch !== '.') wildcardLoops = 0;
    }
  }
  return groups.length === 0;
}

function buildEndpointUrl(protocol, baseUrl, action, modelId = '') {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('无效的接口地址（仅支持 http:// 或 https://）');
  const u = new URL(base);
  let p = u.pathname.replace(/\/+$/, '');

  if (protocol === 'anthropic') {
    p = p.replace(/\/messages$/i, '').replace(/\/models$/i, '');
    const suffix = action === 'models' ? '/models' : '/messages';
    const prefix = /\/v\d+(?:alpha|beta)?$/i.test(p) ? p : `${p}/v1`;
    return `${u.protocol}//${u.host}${prefix}${suffix}`;
  }

  if (protocol === 'gemini') {
    p = p.replace(/\/models(?:\/.*)?$/i, '');
    const prefix = /\/v\d+(?:alpha|beta)?$/i.test(p) ? p : `${p}/v1beta`;
    if (action === 'models') {
      return `${u.protocol}//${u.host}${prefix}/models`;
    }
    const cleanModel = String(modelId || '').replace(/^models\//i, '');
    return `${u.protocol}//${u.host}${prefix}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;
  }

  // Default: OpenAI-compatible
  p = p.replace(/\/chat\/completions$/i, '').replace(/\/models$/i, '');
  const suffix = action === 'models' ? '/models' : '/chat/completions';
  const prefix = /\/(?:v\d+(?:alpha|beta)?|openai)$/i.test(p) ? p : `${p}/v1`;
  return `${u.protocol}//${u.host}${prefix}${suffix}`;
}

function matchNativeWorldbook(canonicalProjectDir, queryTexts, currentStage) {
  return matchWorldbook(canonicalProjectDir, queryTexts, currentStage, isSafeLinearRegex);
}

/**
 * Selects a prompt-cache-stable slice of prior conversation history using hysteresis batch trimming.
 * Anchors at `existingAnchorId` until the soft limit is exceeded, then advances in one batch so
 * subsequent turns preserve a byte-identical prefix instead of sliding by 1 turn every request.
 */
function selectStableHistoryWindow(priorRaw, existingAnchorId = '') {
  const valid = priorRaw.filter(
    (m) => m && (m.role === 'user' || m.role === 'assistant') && !m.isOoc && String(m.text || '').trim(),
  );
  let startIdx = 0;
  if (existingAnchorId) {
    const found = valid.findIndex((m) => m && m.id === existingAnchorId);
    if (found > 0) startIdx = found;
  }

  const merged = [];
  for (const m of valid.slice(startIdx)) {
    const baseText = String(m.text || '').trim();
    if (!baseText) continue;
    const suffix = m.role === 'user' && typeof m.relayContextSuffix === 'string' ? m.relayContextSuffix : '';
    const fullText = suffix ? `${baseText}${suffix}` : baseText;
    const loreIds = m.role === 'user' && Array.isArray(m.relayLoreIds) ? m.relayLoreIds.filter(Boolean) : [];
    if (merged.length > 0 && merged[merged.length - 1].role === m.role) {
      merged[merged.length - 1].content += `\n\n${fullText}`;
      merged[merged.length - 1].loreIds.push(...loreIds);
    } else {
      merged.push({
        role: m.role,
        content: fullText,
        anchorMsgId: typeof m.id === 'string' ? m.id : '',
        loreIds: [...loreIds],
      });
    }
  }
  // Ensure history starts with a user turn (required by Anthropic & Gemini)
  while (merged.length > 0 && merged[0].role !== 'user') {
    merged.shift();
  }

  let totalChars = merged.reduce((s, m) => s + m.content.length, 0);
  const exceedsLimit = merged.length > MAX_HISTORY_TURNS || totalChars > MAX_HISTORY_CHARS;
  if (exceedsLimit) {
    const targetTurns = Math.max(4, MAX_HISTORY_TURNS - HISTORY_TRIM_BATCH_TURNS);
    while (merged.length > 2 && (merged.length > targetTurns || totalChars > HISTORY_TRIM_TARGET_CHARS)) {
      const dropped = merged.shift();
      totalChars -= dropped.content.length;
      while (merged.length > 2 && merged[0].role !== 'user') {
        const d2 = merged.shift();
        totalChars -= d2.content.length;
      }
    }
    while (merged.length > 1 && merged[0].role !== 'user') {
      const d3 = merged.shift();
      totalChars -= d3.content.length;
    }
  }

  const activeLoreIds = new Set();
  for (const item of merged) {
    for (const id of item.loreIds) activeLoreIds.add(id);
  }
  const nextTrimAnchorId = merged.length > 0 ? merged[0].anchorMsgId : '';
  return {
    merged: merged.map(({ role, content }) => ({ role, content })),
    activeLoreIds,
    nextTrimAnchorId,
  };
}

function relayNearScene(dir, state) {
  try {
    const bytes = readSource(filePath(dir, 'near.md'), 10000);
    if (bytes === null) return '';
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const version = nearVersion(text);
    if (!text.trim() || !fs.lstatSync(filePath(dir, 'state.json')).isFile() ||
        !Number.isSafeInteger(state?.state_version) || state.state_version < 0 ||
        (version !== undefined && version !== state.state_version)) {
      return '【近场警告】内容为空或版本与关系状态不符，已跳过近场，请先核对存档。';
    }
    return '### 已发生的近场详记（按角色知情范围承接，勿重演）\n' + text;
  } catch {
    return '【近场警告】文件不可安全读取、超过 10,000 B 或版本头异常，已跳过近场，请先核对存档。';
  }
}

/**
 * Builds a prompt-cache-friendly system prompt + append-only message history for third-party APIs.
 * Fixed prefix (GEMINI.md + 剧情记录.md + optional near scene + state + recapSnapshot) stays byte-identical
 * across turns; newly triggered worldbook entries & persistent director notes attach to the latest
 * user message and are replayed verbatim on subsequent turns while deduplicating active lore IDs.
 */
function buildRelayPromptPayload({
  canonicalProjectDir,
  session,
  message,
  directorNotes = [],
  playerPersona = null,
  ephemeralTurnHint = '',
  reuseUserContextSuffix = null,
  currentUserMsgId = '',
}) {
  const geminiPath = safeResolveInside(canonicalProjectDir, 'GEMINI.md');
  const recordPath = safeResolveInside(canonicalProjectDir, '剧情记录.md');
  const statePath = safeResolveInside(canonicalProjectDir, '关系状态.json');

  let geminiMd = geminiPath ? (readBoundedFileNoFollow(geminiPath, 96 * 1024).content || '') : '';
  const recordMd = recordPath ? (readBoundedFileNoFollow(recordPath, 48 * 1024).content || '') : '';
  let stateObj = null;
  if (statePath) {
    const sr = readBoundedFileNoFollow(statePath, 64 * 1024);
    if (sr.ok) {
      try {
        stateObj = JSON.parse(sr.content);
      } catch {
        /* ignore */
      }
    }
  }

  // Expand `@[剧情记录](...)` macro if present in GEMINI.md; otherwise append cleanly
  const macroRe = /@\[剧情记录\]\([^)]+\)/;
  const near = relayNearScene(canonicalProjectDir, stateObj);
  if (recordMd) {
    const archive = near ? recordMd + '\n\n' + near : recordMd;
    if (macroRe.test(geminiMd)) {
      geminiMd = geminiMd.replace(macroRe, near ? () => archive : recordMd);
    } else {
      geminiMd = `${geminiMd.trim()}\n\n### 当前自动挂载的剧情存档\n${archive}`;
    }
  } else if (near) {
    geminiMd += '\n\n【近场警告】缺少剧情记录，请核对存档后再续写。';
  }

  const sysParts = [geminiMd.trim()];
  if (playerPersona && (playerPersona.displayName || playerPersona.personaText)) {
    const pLines = [];
    if (playerPersona.displayName) pLines.push(`- 玩家称呼：${playerPersona.displayName}`);
    if (playerPersona.pronouns) pLines.push(`- 玩家人称：${playerPersona.pronouns}`);
    pLines.push(`- 玩家人设：${playerPersona.personaText || '客观留白，以玩家在对话中的自述为准。'}`);
    pLines.push('- 互动边界：尊重玩家自选称呼与人称，禁止替玩家说话、编造内心或越权做决定。');
    sysParts.push(`### 玩家设定（用户自选）\n${pLines.join('\n')}`);
  }
  if (stateObj && typeof stateObj === 'object') {
    const snap = [
      `状态版本：v${stateObj.state_version ?? '?'}`,
      stateObj.story_date ? `当前故事时间：${stateObj.story_date}` : '',
      stateObj.stage_label ? `当前阶段：${stateObj.stage_label}` : (typeof stateObj.stage === 'number' ? `当前阶段：Stage ${stateObj.stage}` : ''),
      stateObj.cooldown_active ? `冷却状态：开启（${stateObj.cooldown_reason || ''}）` : '',
      stateObj.recent_summary ? `近况摘要：${stateObj.recent_summary}` : '',
    ].filter(Boolean);
    if (snap.length) {
      sysParts.push(`### 关系状态快照\n${snap.join('\n')}`);
    }
  }
  sysParts.push(
    '### 运行时约束\n你正在通过第三方对话接口直接演绎互动小说正文，请完全沉浸在上方人设与最新停点中直接输出文学正文；严禁输出任何工具调用标签、思维链标签或复述系统/世界书/导演注入提示。',
  );
  // Gather prior non-OOC conversation history (excluding the just-appended latest user message)
  const rawMsgs = Array.isArray(session?.messages) ? session.messages : [];
  const tailMsg = rawMsgs.length > 0 ? rawMsgs[rawMsgs.length - 1] : null;
  const shouldStripTail = currentUserMsgId
    ? Boolean(tailMsg && tailMsg.role === 'user' && tailMsg.id === currentUserMsgId)
    : Boolean(tailMsg && tailMsg.role === 'user' && tailMsg.text === message);
  const priorRaw = shouldStripTail ? rawMsgs.slice(0, -1) : rawMsgs;

  const recapText = typeof session?.recapSnapshot === 'string' ? session.recapSnapshot.trim() : '';
  const firstStoryUser = priorRaw.find((m) => isStoryMessage(m) && m.role === 'user')?.text ?? message;
  if (shouldInjectRecap({
    recapSnapshot: recapText,
    recapVersion: session?.recapVersion,
    stateVersion: stateObj?.state_version,
    firstStoryMessage: firstStoryUser,
  })) {
    sysParts.push(
      `### 上回剧情末段衔接参考\n请自然承接以下上回停点与上方最新存档，勿复述本提示：\n${recapText}`,
    );
  }
  const systemPrompt = sysParts.filter(Boolean).join('\n\n');

  const { merged, activeLoreIds, nextTrimAnchorId } = selectStableHistoryWindow(
    priorRaw,
    typeof session?.relayTrimAnchorId === 'string' ? session.relayTrimAnchorId : '',
  );

  let currentContextSuffix = '';
  let newLoreIds = [];
  let matchedLoreCount = 0;

  if (typeof reuseUserContextSuffix === 'string') {
    currentContextSuffix = reuseUserContextSuffix;
  } else {
    // Match native worldbook against latest user turn + previous heroine turn, skipping already-active window entries
    const prevAsst = [...merged].reverse().find((m) => m.role === 'assistant')?.content || '';
    const currentStage = typeof stateObj?.stage === 'number' ? stateObj.stage : null;
    const allMatchedLore = matchNativeWorldbook(canonicalProjectDir, [message, prevAsst.slice(-500)], currentStage);
    const freshLore = allMatchedLore.filter((l) => !activeLoreIds.has(l.id));
    matchedLoreCount = freshLore.length;
    newLoreIds = freshLore.map((l) => l.id);

    if (freshLore.length > 0) {
      const loreBlock = freshLore
        .map((l) => `【世界书：${l.title}】${l.reminder ? `（提示：${l.reminder}）\n` : '\n'}${l.content}`)
        .join('\n\n');
      currentContextSuffix += `\n\n[本轮触发世界书设定参考，请自然融入剧情，严禁复述或照背本提示]\n${loreBlock}`;
    }
    if (Array.isArray(directorNotes) && directorNotes.length > 0) {
      currentContextSuffix += `\n\n[场外导演备忘与记忆钉，请自然融入并严格记住，勿在正文中复述或提及本提示]\n${directorNotes.map((n) => `- ${n}`).join('\n')}`;
    }
  }

  let latestUser = `${message}${currentContextSuffix}`;
  const cleanHint = typeof ephemeralTurnHint === 'string' ? ephemeralTurnHint.trim() : '';
  if (cleanHint) {
    latestUser += `\n\n[场外导演临时提示，勿在正文中复述]\n- ${cleanHint}`;
  }

  const turns = [...merged];
  if (turns.length > 0 && turns[turns.length - 1].role === 'user') {
    turns[turns.length - 1] = { role: 'user', content: `${turns[turns.length - 1].content}\n\n${latestUser}` };
  } else {
    turns.push({ role: 'user', content: latestUser });
  }

  return {
    systemPrompt,
    turns,
    matchedLoreCount,
    newLoreIds,
    currentContextSuffix,
    nextTrimAnchorId,
  };
}

function applyReasoningEffortToBody(protocol, body, rawEffort, explicitMaxTokens = null, modelId = '') {
  const effort = ALLOWED_EFFORTS.has(String(rawEffort || '').trim().toLowerCase())
    ? String(rawEffort).trim().toLowerCase()
    : 'auto';
  if (effort === 'auto') return body;

  if (protocol === 'anthropic') {
    if (effort === 'off') {
      body.thinking = { type: 'disabled' };
    } else {
      const budgetMap = { low: 2048, medium: 6144, high: 12288, xhigh: 24576 };
      const budget = budgetMap[effort] || 6144;
      body.thinking = { type: 'enabled', budget_tokens: budget };
      // Anthropic requires max_tokens > budget_tokens and disallows custom temperature when thinking is enabled
      const baseMax = typeof explicitMaxTokens === 'number' && explicitMaxTokens > 0 ? explicitMaxTokens : (body.max_tokens || 4096);
      body.max_tokens = Math.max(baseMax, budget + 4096);
      delete body.temperature;
    }
    return body;
  }

  if (protocol === 'gemini') {
    // Gemini 3 & Gemini 4 models use native `thinkingLevel`; Gemini 2.5 and earlier use `thinkingBudget`.
    const usesThinkingLevel = /\bgemini-(?:[3-9]|\d{2,})\b/i.test(String(modelId || ''));
    if (usesThinkingLevel) {
      const levelMap = { off: 'MINIMAL', low: 'LOW', medium: 'MEDIUM', high: 'HIGH', xhigh: 'HIGH' };
      const level = levelMap[effort];
      if (level) {
        const tc = { thinkingLevel: level };
        if (effort !== 'off') tc.includeThoughts = true;
        body.generationConfig = {
          ...(body.generationConfig || {}),
          thinkingConfig: tc,
        };
      }
      return body;
    }
    const budgetMap = { off: 0, low: 2048, medium: 8192, high: 16384, xhigh: 24576 };
    const budget = budgetMap[effort];
    if (budget !== undefined) {
      const tc = { thinkingBudget: budget };
      if (budget > 0) tc.includeThoughts = true;
      body.generationConfig = {
        ...(body.generationConfig || {}),
        thinkingConfig: tc,
      };
    }
    return body;
  }

  // OpenAI-compatible (`/v1/chat/completions`)
  const map = { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' };
  if (map[effort]) {
    body.reasoning_effort = map[effort];
  }
  return body;
}

/**
 * Strips inline `<think>...</think>` blocks emitted by reasoning models (e.g. DeepSeek-R1)
 * while streaming chunk-by-chunk, routing thoughts to status updates and only prose to `onDelta`.
 */
function createThinkTagFilter(onDelta, onThinking) {
  let inThink = false;
  let hold = '';

  function push(chunk) {
    if (!chunk) return;
    hold += chunk;
    while (hold.length > 0) {
      if (inThink) {
        const endIdx = hold.indexOf('</think>');
        if (endIdx >= 0) {
          inThink = false;
          hold = hold.slice(endIdx + 8);
          continue;
        }
        // Keep trailing partial `</think` safely buffered
        const keep = Math.min(hold.length, 7);
        hold = hold.slice(hold.length - keep);
        onThinking();
        return;
      } else {
        const startIdx = hold.indexOf('<think>');
        if (startIdx >= 0) {
          const before = hold.slice(0, startIdx);
          if (before) onDelta(before);
          inThink = true;
          hold = hold.slice(startIdx + 7);
          onThinking();
          continue;
        }
        // Buffer only if trailing chars could start `<think>`
        let safeCut = hold.length;
        for (let k = Math.min(6, hold.length); k >= 1; k--) {
          if ('<think>'.startsWith(hold.slice(hold.length - k))) {
            safeCut = hold.length - k;
            break;
          }
        }
        if (safeCut > 0) {
          onDelta(hold.slice(0, safeCut));
          hold = hold.slice(safeCut);
        }
        return;
      }
    }
  }

  function flush() {
    if (!inThink && hold) {
      onDelta(hold);
    }
    hold = '';
  }

  return { push, flush };
}

function createRelayManager(stateDir) {
  const RELAYS_FILE = path.join(stateDir, 'relay-profiles.json');

  function loadStore() {
    if (!fs.existsSync(RELAYS_FILE)) return { version: 1, profiles: [] };
    const st = fs.lstatSync(RELAYS_FILE);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('中转站配置文件类型异常');
    }
    const raw = JSON.parse(fs.readFileSync(RELAYS_FILE, 'utf8'));
    const list = Array.isArray(raw?.profiles) ? raw.profiles : [];
    return { version: 1, profiles: list };
  }

  function loadStoreSafe() {
    try {
      return loadStore();
    } catch {
      return { version: 1, profiles: [] };
    }
  }

  function saveStore(store) {
    const list = Array.isArray(store.profiles) ? store.profiles.slice(0, MAX_PROFILES) : [];
    const tmp = `${RELAYS_FILE}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), profiles: list }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      fs.renameSync(tmp, RELAYS_FILE);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }

  function toPublicProfile(p) {
    const safeDeepTest = p.lastDeepTest && typeof p.lastDeepTest === 'object'
      ? {
          ...p.lastDeepTest,
          detail: redactSecretFromText(p.lastDeepTest.detail, p.apiKey),
        }
      : null;
    return {
      id: p.id,
      ccsRef: p.ccsRef || '',
      name: p.name,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      apiKeyMasked: maskApiKey(p.apiKey),
      hasApiKey: Boolean(p.apiKey),
      defaultModel: p.defaultModel || '',
      models: Array.isArray(p.models) ? p.models : [],
      reasoningEffort: ALLOWED_EFFORTS.has(p.reasoningEffort) ? p.reasoningEffort : 'auto',
      systemPromptMode: ALLOWED_SYSTEM_PROMPT_MODES.has(p.systemPromptMode) ? p.systemPromptMode : 'system',
      temperature: typeof p.temperature === 'number' ? p.temperature : null,
      maxTokens: typeof p.maxTokens === 'number' ? p.maxTokens : null,
      enabled: p.enabled !== false,
      lastLatencyMs: typeof p.lastLatencyMs === 'number' ? p.lastLatencyMs : null,
      lastTestedAtMs: Number(p.lastTestedAtMs) || 0,
      lastDeepTest: safeDeepTest,
    };
  }

  function listPublicProfiles() {
    return loadStoreSafe().profiles.map(toPublicProfile);
  }

  function getProfileById(profileId) {
    if (!RELAY_ID_RE.test(String(profileId || ''))) return null;
    return loadStoreSafe().profiles.find((p) => p && p.id === profileId) || null;
  }

  function sanitizeModelList(rawModels, defaultModel) {
    const out = [];
    const seen = new Set();
    const pushOne = (m) => {
      const s = String(m || '').trim();
      if (!s || !UPSTREAM_MODEL_RE.test(s) || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };
    if (defaultModel) pushOne(defaultModel);
    for (const m of Array.isArray(rawModels) ? rawModels : []) {
      pushOne(m);
      if (out.length >= MAX_SAVED_MODELS_PER_PROFILE) break;
    }
    return out;
  }

  function upsertProfile(input) {
    const store = loadStore();
    const incomingId = typeof input?.id === 'string' ? input.id.trim() : '';
    const existing = incomingId && RELAY_ID_RE.test(incomingId)
      ? store.profiles.find((p) => p.id === incomingId)
      : null;

    const name = String(input?.name ?? existing?.name ?? '').trim().slice(0, 48);
    if (!name) throw new Error('请填写中转站名称');

    const protocol = String(input?.protocol ?? existing?.protocol ?? 'openai').trim().toLowerCase();
    if (!ALLOWED_PROTOCOLS.has(protocol)) throw new Error('不支持的协议类型（仅支持 openai / anthropic / gemini）');

    const effortRaw = String(input?.reasoningEffort ?? existing?.reasoningEffort ?? 'auto').trim().toLowerCase();
    if (!ALLOWED_EFFORTS.has(effortRaw)) {
      throw new Error('不支持的思考强度（仅支持 auto / off / low / medium / high / xhigh）');
    }

    const sysModeRaw = String(input?.systemPromptMode ?? existing?.systemPromptMode ?? 'system').trim().toLowerCase();
    if (!ALLOWED_SYSTEM_PROMPT_MODES.has(sysModeRaw)) {
      throw new Error('不支持的系统提示词模式（仅支持 system / user_turn）');
    }

    const baseUrl = normalizeBaseUrl(input?.baseUrl ?? existing?.baseUrl ?? '');
    if (!baseUrl) throw new Error('请填写有效的 http:// 或 https:// 接口地址（无需附带 ? 查询参数）');

    const rawKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
    if (existing && !rawKey) {
      const prevOrigin = new URL(existing.baseUrl).origin;
      const nextOrigin = new URL(baseUrl).origin;
      if (prevOrigin !== nextOrigin) {
        throw new Error('接口域名已变更，为防密钥误发请重新填写 API Key');
      }
    }
    const apiKey = rawKey || existing?.apiKey || '';
    if (!apiKey) throw new Error('请填写 API Key');
    if (apiKey.length > 512 || /[\r\n\0]/.test(apiKey)) throw new Error('API Key 格式无效');

    const defaultModelRaw = typeof input?.defaultModel === 'string' ? input.defaultModel.trim() : (existing?.defaultModel || '');
    if (defaultModelRaw && !UPSTREAM_MODEL_RE.test(defaultModelRaw)) {
      throw new Error('默认模型 ID 包含非法字符');
    }
    const models = sanitizeModelList(
      input?.models !== undefined ? input.models : existing?.models || [],
      defaultModelRaw,
    );
    const defaultModel = defaultModelRaw || models[0] || '';

    let temperature = existing?.temperature ?? null;
    if (input?.temperature === null || input?.temperature === '') {
      temperature = null;
    } else if (input?.temperature !== undefined) {
      const t = Number(input.temperature);
      if (!Number.isFinite(t) || t < 0 || t > 2) throw new Error('温度参数须在 0.0 ~ 2.0 之间');
      temperature = Math.round(t * 100) / 100;
    }

    let maxTokens = existing?.maxTokens ?? null;
    if (input?.maxTokens === null || input?.maxTokens === '') {
      maxTokens = null;
    } else if (input?.maxTokens !== undefined) {
      const mt = Math.floor(Number(input.maxTokens));
      if (!Number.isFinite(mt) || mt < 256 || mt > 65536) throw new Error('最大输出 Token 须在 256 ~ 65536 之间');
      maxTokens = mt;
    }

    const now = Date.now();
    const ccsRef = typeof input?.ccsRef === 'string'
      ? input.ccsRef.trim().slice(0, 120)
      : (existing?.ccsRef || '');
    const record = {
      id: existing ? existing.id : `rp_${crypto.randomBytes(5).toString('hex')}`,
      ccsRef,
      name,
      protocol,
      baseUrl,
      apiKey,
      defaultModel,
      models,
      reasoningEffort: effortRaw,
      systemPromptMode: sysModeRaw,
      temperature,
      maxTokens,
      enabled: typeof input?.enabled === 'boolean' ? input.enabled : (existing ? existing.enabled !== false : true),
      lastLatencyMs: existing?.lastLatencyMs ?? null,
      lastTestedAtMs: existing?.lastTestedAtMs ?? 0,
      lastDeepTest: existing?.lastDeepTest || null,
      createdAtMs: existing?.createdAtMs || now,
      updatedAtMs: now,
    };

    if (!existing && store.profiles.length >= MAX_PROFILES) {
      throw new Error(`最多保存 ${MAX_PROFILES} 个中转站配置`);
    }
    const nextProfiles = existing
      ? store.profiles.map((p) => (p.id === record.id ? record : p))
      : [record, ...store.profiles];
    saveStore({ version: 1, profiles: nextProfiles });
    return toPublicProfile(record);
  }

  function deleteProfile(profileId) {
    if (!RELAY_ID_RE.test(String(profileId || ''))) throw new Error('无效中转站 ID');
    const store = loadStore();
    const before = store.profiles.length;
    const next = store.profiles.filter((p) => p.id !== profileId);
    if (next.length === before) return false;
    saveStore({ version: 1, profiles: next });
    return true;
  }

  function recordTestResult(profileId, testedProtocol, testedBaseUrl, latencyMs) {
    if (!RELAY_ID_RE.test(String(profileId || ''))) return;
    try {
      const store = loadStore();
      let changed = false;
      for (const p of store.profiles) {
        if (p.id === profileId && p.protocol === testedProtocol && p.baseUrl === testedBaseUrl) {
          p.lastLatencyMs = latencyMs;
          p.lastTestedAtMs = Date.now();
          changed = true;
          break;
        }
      }
      if (changed) saveStore(store);
    } catch {
      /* non-fatal */
    }
  }

  function buildAuthHeaders(protocol, apiKey) {
    if (protocol === 'anthropic') {
      return {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      };
    }
    if (protocol === 'gemini') {
      return {
        'x-goog-api-key': apiKey,
        'content-type': 'application/json',
      };
    }
    return {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    };
  }

  function httpJsonRequest(urlStr, method, headers, bodyObj = null, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr);
      const transport = u.protocol === 'https:' ? https : http;
      const payload = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
      const reqHeaders = { Accept: 'application/json', 'Accept-Encoding': 'identity', ...headers };
      if (payload !== null) reqHeaders['Content-Length'] = payload.length;

      let settled = false;
      let activeRes = null;
      const startedAt = Date.now();
      const doneResolve = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(absTimer);
        resolve(val);
      };
      const doneReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(absTimer);
        try {
          activeRes?.destroy();
        } catch { /* ignore */ }
        try {
          req.destroy();
        } catch { /* ignore */ }
        reject(err);
      };

      const req = transport.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method,
          headers: reqHeaders,
          timeout: timeoutMs,
        },
        (res) => {
          activeRes = res;
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total > MAX_HTTP_JSON_BYTES) {
              doneReject(new Error('响应体积过大'));
              return;
            }
            chunks.push(c);
          });
          res.on('error', doneReject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
            doneResolve({
              status: res.statusCode || 0,
              latencyMs: Date.now() - startedAt,
              text,
              json,
            });
          });
        },
      );
      const absTimer = setTimeout(() => doneReject(new Error('连接中转站总耗时超时')), timeoutMs);
      absTimer.unref?.();
      req.on('timeout', () => doneReject(new Error('连接中转站超时')));
      req.on('error', doneReject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async function testAndFetchModels(input) {
    const id = typeof input?.id === 'string' ? input.id.trim() : '';
    const saved = id ? getProfileById(id) : null;
    const protocol = String(input?.protocol || saved?.protocol || 'openai').trim().toLowerCase();
    if (!ALLOWED_PROTOCOLS.has(protocol)) throw new Error('不支持的协议类型');
    const baseUrl = normalizeBaseUrl(input?.baseUrl || saved?.baseUrl || '');
    if (!baseUrl) throw new Error('请填写有效的 http:// 或 https:// 接口地址（无需附带 ? 查询参数）');
    const rawKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
    if (saved && !rawKey && new URL(saved.baseUrl).origin !== new URL(baseUrl).origin) {
      throw new Error('测速地址域名已变更，为防密钥误发请重新填写 API Key');
    }
    const apiKey = rawKey || saved?.apiKey || '';
    if (!apiKey) throw new Error('请填写 API Key 后再测试');

    const url = buildEndpointUrl(protocol, baseUrl, 'models');
    const headers = buildAuthHeaders(protocol, apiKey);
    delete headers['content-type'];

    const r = await httpJsonRequest(url, 'GET', headers, null, 12000);
    if (r.status >= 300 && r.status < 400) {
      throw new Error(`中转站返回重定向（HTTP ${r.status}），请填写最终真实地址`);
    }
    if (r.status === 401 || r.status === 403) {
      throw new Error(`鉴权失败（HTTP ${r.status}），请核对 API Key 或渠道分组权限`);
    }
    if (r.status === 404 || r.status === 405) {
      if (saved) recordTestResult(saved.id, protocol, baseUrl, r.latencyMs);
      return {
        ok: true,
        latencyMs: r.latencyMs,
        models: saved?.models || [],
        totalModels: (saved?.models || []).length,
        note: `连通成功（${r.latencyMs}ms），但该站未开放 /models 列表，请手动填写模型 ID`,
      };
    }
    if (r.status < 200 || r.status >= 300) {
      const msg = redactSecretFromText(r.json?.error?.message || r.json?.message || r.text.slice(0, 160) || `HTTP ${r.status}`, apiKey);
      throw new Error(`中转站返回错误（HTTP ${r.status}）：${msg}`);
    }

    const rawList = Array.isArray(r.json?.data)
      ? r.json.data
      : Array.isArray(r.json?.models)
        ? r.json.models
        : [];
    const extracted = [];
    const seen = new Set();
    for (const item of rawList) {
      let mid = '';
      if (typeof item === 'string') mid = item.trim();
      else if (typeof item?.id === 'string') mid = item.id.trim();
      else if (typeof item?.name === 'string') mid = item.name.replace(/^models\//i, '').trim();
      if (!mid || !UPSTREAM_MODEL_RE.test(mid) || seen.has(mid)) continue;
      seen.add(mid);
      extracted.push(mid);
    }
    extracted.sort((a, b) => a.localeCompare(b));
    if (saved) recordTestResult(saved.id, protocol, baseUrl, r.latencyMs);

    return {
      ok: true,
      latencyMs: r.latencyMs,
      models: extracted.slice(0, 200),
      totalModels: extracted.length,
      note: extracted.length ? `测速 ${r.latencyMs}ms · 共发现 ${extracted.length} 个模型` : `测速 ${r.latencyMs}ms · 站点返回空模型列表`,
    };
  }

  function recordDeepTestResult(profileId, summary) {
    if (!RELAY_ID_RE.test(String(profileId || ''))) return;
    try {
      const store = loadStore();
      let changed = false;
      for (const p of store.profiles) {
        if (p.id === profileId) {
          p.lastDeepTest = summary;
          if (summary.ok && typeof summary.latencyMs === 'number') {
            p.lastLatencyMs = summary.latencyMs;
            p.lastTestedAtMs = summary.testedAtMs;
          }
          changed = true;
          break;
        }
      }
      if (changed) saveStore(store);
    } catch {
      /* non-fatal */
    }
  }

  function classifyDeepTestError(errMsg) {
    const s = String(errMsg || '');
    if (/HTTP\s*(401|403)\b|鉴权|invalid.*api.*key|unauthorized|forbidden/i.test(s)) {
      return { status: 'auth_error', label: '鉴权失败', detail: s.slice(0, 160) };
    }
    if (/HTTP\s*404\b|model.*not.*found|does not exist|不支持该模型|无可用渠道/i.test(s)) {
      return { status: 'model_not_found', label: '模型未开放', detail: s.slice(0, 160) };
    }
    if (/HTTP\s*429\b|rate.?limit|quota|insufficient|余额不足/i.test(s)) {
      return { status: 'rate_limited', label: '限流/额度不足', detail: s.slice(0, 160) };
    }
    if (/HTTP\s*400\b|bad request|invalid.*payload|解析.*JSON|重定向|protocol/i.test(s)) {
      return { status: 'protocol_mismatch', label: '协议不匹配', detail: s.slice(0, 160) };
    }
    if (/超时|timeout|ETIMEDOUT/i.test(s)) {
      return { status: 'timeout', label: '上游超时', detail: s.slice(0, 160) };
    }
    return { status: 'network_error', label: '连接异常', detail: s.slice(0, 160) || '上游调用失败' };
  }

  /**
   * Isolated single-channel ≈1-token real completion probe (does NOT probe all channels).
   */
  async function deepTestProfile(input) {
    const id = typeof input?.id === 'string' ? input.id.trim() : '';
    const saved = id ? getProfileById(id) : null;
    const protocol = String(input?.protocol || saved?.protocol || 'openai').trim().toLowerCase();
    if (!ALLOWED_PROTOCOLS.has(protocol)) throw new Error('不支持的协议类型');
    const baseUrl = normalizeBaseUrl(input?.baseUrl || saved?.baseUrl || '');
    if (!baseUrl) throw new Error('请填写有效的 http:// 或 https:// 接口地址');
    const rawKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
    if (saved && !rawKey && new URL(saved.baseUrl).origin !== new URL(baseUrl).origin) {
      throw new Error('接口域名已变更，请重新填写 API Key 后再试跑');
    }
    const apiKey = rawKey || saved?.apiKey || '';
    if (!apiKey) throw new Error('请先配置 API Key');
    const modelId = String(input?.model || saved?.defaultModel || saved?.models?.[0] || '').trim();
    if (!modelId || !UPSTREAM_MODEL_RE.test(modelId)) {
      throw new Error('请先为该中转站指定至少一个模型 ID');
    }

    const probeProfile = {
      id: saved?.id || 'probe',
      protocol,
      baseUrl,
      apiKey,
      reasoningEffort: 'off',
      maxTokens: 16,
      temperature: 0,
    };

    const startedAt = Date.now();
    let ttftMs = 0;
    const result = await new Promise((resolve) => {
      streamRelayChat({
        profile: probeProfile,
        modelId,
        systemPrompt: 'Reply with OK only.',
        turns: [{ role: 'user', content: 'OK' }],
        reasoningEffortOverride: 'off',
        timeoutMs: 15000,
        onDelta: (piece) => {
          if (!ttftMs && piece) ttftMs = Date.now() - startedAt;
        },
        onDone: (text) => {
          const latencyMs = Date.now() - startedAt;
          const clean = String(text || '').trim();
          if (!clean) {
            resolve({
              ok: false,
              status: 'protocol_mismatch',
              label: '返回空正文',
              detail: '上游返回 200 但正文为空，可尝试切换接入协议',
              model: modelId,
              latencyMs,
              ttftMs: ttftMs || latencyMs,
              preview: '',
              testedAtMs: Date.now(),
            });
            return;
          }
          resolve({
            ok: true,
            status: 'ok',
            label: '真通可用',
            detail: `首字 ${ttftMs || latencyMs}ms · 模型实测返回正常`,
            model: modelId,
            latencyMs,
            ttftMs: ttftMs || latencyMs,
            preview: clean.slice(0, 32),
            testedAtMs: Date.now(),
          });
        },
        onError: (errMsg) => {
          const latencyMs = Date.now() - startedAt;
          const safeErr = redactSecretFromText(errMsg, apiKey);
          const cls = classifyDeepTestError(safeErr);
          resolve({
            ok: false,
            status: cls.status,
            label: cls.label,
            detail: redactSecretFromText(cls.detail, apiKey),
            model: modelId,
            latencyMs,
            ttftMs: 0,
            preview: '',
            testedAtMs: Date.now(),
          });
        },
      });
    });

    if (saved) {
      recordDeepTestResult(saved.id, {
        ok: result.ok,
        status: result.status,
        label: result.label,
        detail: result.detail,
        model: result.model,
        latencyMs: result.latencyMs,
        ttftMs: result.ttftMs,
        testedAtMs: result.testedAtMs,
      });
    }
    return result;
  }

  /**
   * Streams a single turn against a saved third-party relay profile.
   * Returns `{ abort() }` for clean cancellation via `/__app_api/chat/cancel`.
   */
  function streamRelayChat({
    profile,
    modelId,
    systemPrompt,
    turns,
    sessionId = '',
    heroineName = '她',
    reasoningEffortOverride = null,
    timeoutMs = 10 * 60 * 1000,
    onStatus,
    onDelta,
    onDone,
    onError,
  }) {
    const protocol = profile.protocol || 'openai';
    const urlStr = buildEndpointUrl(protocol, profile.baseUrl, 'chat', modelId);
    const u = new URL(urlStr);
    const transport = u.protocol === 'https:' ? https : http;
    const headers = buildAuthHeaders(protocol, profile.apiKey);
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim().slice(0, 128) : '';
    const opaqueSessionKey = cleanSessionId
      ? `zj_${crypto.createHash('sha256').update(cleanSessionId).digest('hex').slice(0, 28)}`
      : '';

    const cleanSystemPrompt = String(systemPrompt || '').trim();
    const useUserTurnSystem = profile.systemPromptMode === 'user_turn' && Boolean(cleanSystemPrompt);

    let body;
    if (protocol === 'anthropic') {
      // Apply Anthropic prompt-cache breakpoints on fixed system prefix + last history turn
      const antMsgs = turns.map((t, idx) => {
        const isCachePoint = turns.length >= 3 && idx === turns.length - 2;
        if (isCachePoint) {
          return {
            role: t.role,
            content: [{ type: 'text', text: t.content, cache_control: { type: 'ephemeral' } }],
          };
        }
        return { role: t.role, content: t.content };
      });
      if (useUserTurnSystem) {
        const bootMsgs = [
          {
            role: 'user',
            content: [{
              type: 'text',
              text: `${USER_TURN_SYSTEM_HEADER}${cleanSystemPrompt}`,
              cache_control: { type: 'ephemeral' },
            }],
          },
          { role: 'assistant', content: USER_TURN_SYSTEM_ACK },
        ];
        body = {
          model: modelId,
          max_tokens: profile.maxTokens || 4096,
          stream: true,
          messages: [...bootMsgs, ...antMsgs],
        };
      } else {
        body = {
          model: modelId,
          max_tokens: profile.maxTokens || 4096,
          stream: true,
          system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
          messages: antMsgs,
        };
      }
      if (opaqueSessionKey) body.metadata = { user_id: opaqueSessionKey };
      if (typeof profile.temperature === 'number') body.temperature = profile.temperature;
    } else if (protocol === 'gemini') {
      const turnContents = turns.map((t) => ({
        role: t.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: t.content }],
      }));
      if (useUserTurnSystem) {
        body = {
          contents: [
            { role: 'user', parts: [{ text: `${USER_TURN_SYSTEM_HEADER}${cleanSystemPrompt}` }] },
            { role: 'model', parts: [{ text: USER_TURN_SYSTEM_ACK }] },
            ...turnContents,
          ],
        };
      } else {
        body = {
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: turnContents,
        };
      }
      const gc = {};
      if (typeof profile.temperature === 'number') gc.temperature = profile.temperature;
      if (typeof profile.maxTokens === 'number') gc.maxOutputTokens = profile.maxTokens;
      if (Object.keys(gc).length) body.generationConfig = gc;
    } else {
      const openAiMessages = useUserTurnSystem
        ? [
            { role: 'user', content: `${USER_TURN_SYSTEM_HEADER}${cleanSystemPrompt}` },
            { role: 'assistant', content: USER_TURN_SYSTEM_ACK },
            ...turns,
          ]
        : [{ role: 'system', content: systemPrompt }, ...turns];
      body = {
        model: modelId,
        stream: true,
        stream_options: { include_usage: true },
        messages: openAiMessages,
      };
      if (opaqueSessionKey) body.user = opaqueSessionKey;
      if (typeof profile.temperature === 'number') body.temperature = profile.temperature;
      if (typeof profile.maxTokens === 'number') body.max_tokens = profile.maxTokens;
    }

    const effectiveEffort = reasoningEffortOverride !== null && reasoningEffortOverride !== undefined
      ? reasoningEffortOverride
      : profile.reasoningEffort;
    applyReasoningEffortToBody(protocol, body, effectiveEffort, profile.maxTokens, modelId);

    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    headers['Content-Length'] = payload.length;
    headers.Accept = 'text/event-stream, application/json';
    headers['Accept-Encoding'] = 'identity';

    let finished = false;
    let aborted = false;
    let activeRes = null;
    let accText = '';
    let thinkingNotified = false;
    const usage = { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 };

    const safeEmitDelta = (piece) => {
      if (!piece || finished || accText.length >= MAX_OUTPUT_CHARS) return;
      const slice = piece.slice(0, MAX_OUTPUT_CHARS - accText.length);
      accText += slice;
      onDelta?.(slice);
    };
    const notifyThinking = () => {
      if (!thinkingNotified && !accText && !finished) {
        thinkingNotified = true;
        onStatus?.('thinking', `${heroineName}正在深度构思…`);
      }
    };
    const thinkFilter = createThinkTagFilter(safeEmitDelta, notifyThinking);

    const destroyUpstream = () => {
      try {
        activeRes?.destroy();
      } catch { /* ignore */ }
      try {
        req.destroy();
      } catch { /* ignore */ }
    };

    const finishOnce = (errMsg = null, closeUpstream = false) => {
      if (finished) return;
      if (!errMsg) {
        // Flush buffered trailing chars (e.g. literal '<') BEFORE flipping `finished`!
        thinkFilter.flush();
      }
      finished = true;
      clearTimeout(timer);
      if (errMsg || closeUpstream) {
        destroyUpstream();
      }
      if (aborted) return;
      if (errMsg) {
        onError?.(redactSecretFromText(errMsg, profile.apiKey));
        return;
      }
      const computedTotal = protocol === 'openai'
        ? usage.input_tokens + usage.cache_read_tokens + usage.output_tokens
        : usage.input_tokens + usage.cache_read_tokens + usage.output_tokens + usage.thinking_tokens;
      if (computedTotal > 0 && usage.total_tokens <= 0) usage.total_tokens = computedTotal;
      onDone?.(accText.trim(), usage.total_tokens > 0 ? usage : null);
    };

    const req = transport.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers,
      },
      (res) => {
        activeRes = res;
        if (res.statusCode >= 300 && res.statusCode < 400) {
          finishOnce(`中转站返回重定向（HTTP ${res.statusCode}），已拒绝转发密钥，请核对最终地址`, true);
          return;
        }
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let errBody = '';
          let errBodyBytes = 0;
          res.setEncoding('utf8');
          res.on('data', (c) => {
            errBodyBytes += Buffer.byteLength(c);
            if (errBodyBytes > MAX_HTTP_JSON_BYTES) {
              finishOnce('中转站错误响应体积过大', true);
              return;
            }
            if (errBody.length < 4000) errBody += c.slice(0, 4000 - errBody.length);
          });
          res.on('end', () => {
            let detail = errBody.trim().slice(0, 220);
            try {
              const j = JSON.parse(errBody);
              detail = j?.error?.message || j?.message || detail;
            } catch {
              /* raw text */
            }
            finishOnce(`中转站报错（HTTP ${res.statusCode}）：${detail || '请求失败'}`, true);
          });
          res.on('error', (e) => finishOnce(e?.message || '上游读取失败', true));
          return;
        }

        // Non-SSE JSON fallback (some relays return plain JSON even when stream: true)
        if (!ct.includes('text/event-stream') && ct.includes('application/json')) {
          let rawJson = '';
          let rawJsonBytes = 0;
          res.setEncoding('utf8');
          res.on('data', (c) => {
            rawJsonBytes += Buffer.byteLength(c);
            if (rawJsonBytes > MAX_HTTP_JSON_BYTES) {
              finishOnce('中转站 JSON 响应体积过大', true);
              return;
            }
            rawJson += c;
          });
          res.on('end', () => {
            try {
              const j = JSON.parse(rawJson);
              if (j?.error) {
                finishOnce(`中转站报错：${j.error.message || JSON.stringify(j.error).slice(0, 180)}`, true);
                return;
              }
              if (protocol === 'anthropic') {
                for (const b of Array.isArray(j.content) ? j.content : []) {
                  if (b?.type === 'text' && b.text) thinkFilter.push(b.text);
                }
                if (j.usage) {
                  usage.input_tokens = (Number(j.usage.input_tokens) || 0) + (Number(j.usage.cache_creation_input_tokens) || 0);
                  usage.cache_read_tokens = Number(j.usage.cache_read_input_tokens) || 0;
                  usage.output_tokens = Number(j.usage.output_tokens) || 0;
                }
              } else if (protocol === 'gemini') {
                for (const part of j?.candidates?.[0]?.content?.parts || []) {
                  if (part?.thought) notifyThinking();
                  else if (typeof part?.text === 'string') thinkFilter.push(part.text);
                }
                if (j.usageMetadata) {
                  const pt = Number(j.usageMetadata.promptTokenCount) || 0;
                  const cr = Number(j.usageMetadata.cachedContentTokenCount) || 0;
                  usage.cache_read_tokens = cr;
                  usage.input_tokens = Math.max(0, pt - cr);
                  usage.output_tokens = Number(j.usageMetadata.candidatesTokenCount) || 0;
                  usage.thinking_tokens = Number(j.usageMetadata.thoughtsTokenCount) || 0;
                  if (Number(j.usageMetadata.totalTokenCount) > 0) {
                    usage.total_tokens = Number(j.usageMetadata.totalTokenCount);
                  }
                }
              } else {
                const msg = j?.choices?.[0]?.message?.content;
                if (typeof msg === 'string') thinkFilter.push(msg);
                if (j.usage) {
                  const pt = Number(j.usage.prompt_tokens) || 0;
                  const oaiCached = Number(
                    j.usage.prompt_tokens_details?.cached_tokens ||
                    j.usage.input_tokens_details?.cached_tokens ||
                    j.usage.prompt_cache_hit_tokens,
                  ) || 0;
                  const antCached = oaiCached > 0 ? 0 : (Number(j.usage.cache_read_input_tokens) || 0);
                  const cr = oaiCached || antCached;
                  const rt = Number(
                    j.usage.completion_tokens_details?.reasoning_tokens ||
                    j.usage.output_tokens_details?.reasoning_tokens ||
                    j.usage.reasoning_tokens,
                  ) || 0;
                  usage.cache_read_tokens = Math.max(usage.cache_read_tokens, cr);
                  if (pt > 0) usage.input_tokens = antCached > 0 ? pt : Math.max(0, pt - usage.cache_read_tokens);
                  usage.output_tokens = Number(j.usage.completion_tokens) || 0;
                  if (rt > 0) usage.thinking_tokens = rt;
                  if (Number(j.usage.total_tokens) > 0) usage.total_tokens = Number(j.usage.total_tokens);
                }
              }
              finishOnce(null);
            } catch (e) {
              finishOnce(`解析中转站 JSON 失败：${e?.message || ''}`, true);
            }
          });
          res.on('error', (e) => finishOnce(e?.message || '上游连接中断', true));
          return;
        }

        // Standard spec-compliant SSE event-block parser (supports multiline `data:` frames & explicit stop signals)
        res.setEncoding('utf8');
        let buf = '';
        let eventDataLines = [];
        let eventDataBytes = 0;
        let sawFinishReason = false;
        const oversizedEvent = () => {
          eventDataLines = [];
          eventDataBytes = 0;
          buf = '';
          finishOnce('中转站返回了异常过大的流式事件，已中止连接', true);
        };

        const processEventPayload = (dataStr) => {
          const s = dataStr.trim();
          if (!s || finished) return;
          if (s === '[DONE]') {
            finishOnce(null, true);
            return;
          }
          let obj;
          try {
            obj = JSON.parse(s);
          } catch {
            return;
          }
          if (obj?.error) {
            finishOnce(`中转站流式报错：${obj.error.message || JSON.stringify(obj.error).slice(0, 180)}`, true);
            return;
          }
          if (protocol === 'anthropic') {
            if (obj.type === 'message_start' && obj.message?.usage) {
              const u0 = obj.message.usage;
              usage.input_tokens = (Number(u0.input_tokens) || 0) + (Number(u0.cache_creation_input_tokens) || 0);
              usage.cache_read_tokens = Math.max(usage.cache_read_tokens, Number(u0.cache_read_input_tokens) || 0);
            } else if (obj.type === 'content_block_delta' && obj.delta) {
              if (obj.delta.type === 'thinking_delta') notifyThinking();
              else if (obj.delta.type === 'text_delta' && typeof obj.delta.text === 'string') {
                thinkFilter.push(obj.delta.text);
              }
            } else if (obj.type === 'message_delta' && obj.usage) {
              usage.output_tokens = Number(obj.usage.output_tokens) || usage.output_tokens;
              if (Number(obj.usage.input_tokens) > 0 || Number(obj.usage.cache_creation_input_tokens) > 0) {
                usage.input_tokens = (Number(obj.usage.input_tokens) || 0) + (Number(obj.usage.cache_creation_input_tokens) || 0);
              }
              if (Number(obj.usage.cache_read_input_tokens) > 0) {
                usage.cache_read_tokens = Math.max(usage.cache_read_tokens, Number(obj.usage.cache_read_input_tokens));
              }
            } else if (obj.type === 'message_stop') {
              finishOnce(null, true);
            }
            return;
          }
          if (protocol === 'gemini') {
            for (const part of obj?.candidates?.[0]?.content?.parts || []) {
              if (part?.thought) notifyThinking();
              else if (typeof part?.text === 'string' && part.text) thinkFilter.push(part.text);
            }
            if (typeof obj?.candidates?.[0]?.finishReason === 'string' && obj.candidates[0].finishReason) {
              sawFinishReason = true;
            }
            if (obj.usageMetadata) {
              const pt = Number(obj.usageMetadata.promptTokenCount) || 0;
              const cr = Math.max(
                usage.cache_read_tokens,
                Number(obj.usageMetadata.cachedContentTokenCount) || 0,
              );
              usage.cache_read_tokens = cr;
              if (pt > 0) usage.input_tokens = Math.max(0, pt - cr);
              usage.output_tokens = Number(obj.usageMetadata.candidatesTokenCount) || usage.output_tokens;
              usage.thinking_tokens = Number(obj.usageMetadata.thoughtsTokenCount) || usage.thinking_tokens;
              if (Number(obj.usageMetadata.totalTokenCount) > 0) {
                usage.total_tokens = Number(obj.usageMetadata.totalTokenCount);
              }
            }
            return;
          }
          // OpenAI-compatible
          const choice0 = obj?.choices?.[0];
          if (typeof choice0?.finish_reason === 'string' && choice0.finish_reason) {
            sawFinishReason = true;
          }
          const delta = choice0?.delta;
          if (delta) {
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
              notifyThinking();
            }
            if (typeof delta.content === 'string' && delta.content) {
              thinkFilter.push(delta.content);
            }
          }
          if (obj.usage) {
            const pt = Number(obj.usage.prompt_tokens) || 0;
            const oaiCached = Number(
              obj.usage.prompt_tokens_details?.cached_tokens ||
              obj.usage.input_tokens_details?.cached_tokens ||
              obj.usage.prompt_cache_hit_tokens,
            ) || 0;
            const antCached = oaiCached > 0 ? 0 : (Number(obj.usage.cache_read_input_tokens) || 0);
            const cr = Math.max(usage.cache_read_tokens, oaiCached || antCached);
            const rt = Number(
              obj.usage.completion_tokens_details?.reasoning_tokens ||
              obj.usage.output_tokens_details?.reasoning_tokens ||
              obj.usage.reasoning_tokens,
            ) || 0;
            usage.cache_read_tokens = cr;
            if (pt > 0) usage.input_tokens = antCached > 0 ? pt : Math.max(0, pt - cr);
            usage.output_tokens = Number(obj.usage.completion_tokens) || usage.output_tokens;
            if (rt > 0) usage.thinking_tokens = rt;
            if (Number(obj.usage.total_tokens) > 0) usage.total_tokens = Number(obj.usage.total_tokens);
          }
        };

        const dispatchBufferedEvent = () => {
          if (eventDataLines.length === 0) return;
          const joined = eventDataLines.join('\n');
          eventDataLines = [];
          eventDataBytes = 0;
          processEventPayload(joined);
        };

        const consumeLine = (rawLine) => {
          if (finished) return;
          if (Buffer.byteLength(rawLine) > MAX_SSE_LINE_BYTES) return oversizedEvent();
          const clean = rawLine.replace(/\r$/, '');
          if (clean === '') {
            dispatchBufferedEvent();
          } else if (clean.startsWith('data:')) {
            const val = clean.slice(5);
            const lineVal = val.startsWith(' ') ? val.slice(1) : val;
            const lineBytes = Buffer.byteLength(lineVal);
            if (eventDataLines.length >= MAX_SSE_EVENT_LINES || eventDataBytes + lineBytes > MAX_SSE_EVENT_BYTES) {
              oversizedEvent();
              return;
            }
            eventDataBytes += lineBytes;
            eventDataLines.push(lineVal);
          }
        };

        res.on('data', (chunk) => {
          if (finished) return;
          buf += chunk;
          if (!buf.includes('\n') && Buffer.byteLength(buf) > MAX_SSE_LINE_BYTES) return oversizedEvent();
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          if (Buffer.byteLength(buf) > MAX_SSE_LINE_BYTES) return oversizedEvent();
          for (const ln of lines) {
            consumeLine(ln);
            if (finished) break;
          }
        });
        res.on('end', () => {
          if (!finished) {
            if (buf) consumeLine(buf);
            dispatchBufferedEvent();
            if (!finished) {
              if (sawFinishReason) {
                finishOnce(null);
              } else {
                finishOnce('中转站流式响应提前中断（未收到完成标志）', true);
              }
            }
          }
        });
        res.on('error', (e) => finishOnce(e?.message || '中转站流式连接中断', true));
      },
    );

    const timer = setTimeout(() => {
      finishOnce('中转站续写超时，已自动终止', true);
    }, timeoutMs);
    timer.unref?.();

    req.on('socket', (sock) => {
      try {
        sock.setNoDelay?.(true);
      } catch {
        /* ignore */
      }
    });
    req.on('error', (err) => {
      if (!aborted) finishOnce(err?.message || '无法连接中转站接口', true);
    });
    req.write(payload);
    req.end();

    return {
      abort() {
        aborted = true;
        finished = true;
        clearTimeout(timer);
        destroyUpstream();
      },
      getPartialText() {
        thinkFilter.flush();
        return accText.trim();
      },
    };
  }

  function capAuxiliaryEffort(rawEffort) {
    const e = ALLOWED_EFFORTS.has(String(rawEffort || '').trim().toLowerCase())
      ? String(rawEffort).trim().toLowerCase()
      : 'auto';
    if (e === 'auto' || e === 'off' || e === 'low') return e;
    return 'low';
  }

  function runRelayCompletion({ profile, modelId, systemPrompt, userPrompt, timeoutMs = 45000 }) {
    return new Promise((resolve, reject) => {
      streamRelayChat({
        profile,
        modelId,
        systemPrompt,
        turns: [{ role: 'user', content: userPrompt }],
        reasoningEffortOverride: capAuxiliaryEffort(profile.reasoningEffort),
        timeoutMs,
        onDone: (text, usage) => resolve({ text, usage }),
        onError: (err) => reject(new Error(err || '中转站调用失败')),
      });
    });
  }

  async function runRelaySuggest({
    profile,
    modelId,
    canonicalProjectDir = '',
    projectTitle = '互动小说',
    heroineName = '她',
    playerName = '我',
    moment = null,
    recentMessages = [],
    mode = 'options',
    format = 'first',
    draftHint = '',
    avoidTexts = [],
    timeoutMs = 45000,
  }) {
    const startedAt = Date.now();
    const cleanMode = mode === 'single' ? 'single' : 'options';
    const playerProfile = readPlayerProfileExcerpt(canonicalProjectDir, playerName);
    const { systemPrompt, userPrompt } = buildRelaySuggestPrompt({
      heroineName,
      playerName,
      projectTitle,
      moment,
      recentMessages,
      playerProfile,
      mode: cleanMode,
      format,
      draftHint,
      avoidTexts,
    });
    const { text, usage } = await runRelayCompletion({
      profile,
      modelId,
      systemPrompt,
      userPrompt,
      timeoutMs,
    });
    const items = parseRelaySuggestResponse(text, cleanMode);
    if (!items.length) {
      throw new Error('中转站返回的建议格式异常，请重试');
    }
    const shortModel = String(modelId || '').split('/').pop() || modelId;
    return {
      ok: true,
      backend: 'relay',
      modelId: makeRelayModelId(profile.id, modelId),
      modelLabel: `中转 · ${shortModel}`,
      items,
      suggestions: items,
      usage,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  }

  async function runRelayRehearse({
    profile,
    modelId,
    projectTitle = '互动小说',
    heroineName = '她',
    playerName = '我',
    moment = null,
    recentMessages = [],
    draftAction = '',
    timeoutMs = 45000,
  }) {
    const startedAt = Date.now();
    const cleanDraft = stripNoise(draftAction, 1200);
    if (!cleanDraft) {
      return { ok: false, error: '请先写一句你想试探的话或动作' };
    }
    const { systemPrompt, userPrompt } = buildRelayRehearsePrompt({
      heroineName,
      playerName,
      projectTitle,
      moment,
      recentMessages,
      draftAction: cleanDraft,
    });
    const { text, usage } = await runRelayCompletion({
      profile,
      modelId,
      systemPrompt,
      userPrompt,
      timeoutMs,
    });
    const parsed = parseRelayRehearseResponse(text);
    if (!parsed) {
      throw new Error('中转站返回的推演格式异常，请重试');
    }
    const shortModel = String(modelId || '').split('/').pop() || modelId;
    return {
      ok: true,
      backend: 'relay',
      modelId: makeRelayModelId(profile.id, modelId),
      modelLabel: `中转 · ${shortModel}`,
      draftAction: cleanDraft,
      usage,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      ...parsed,
    };
  }

  return {
    listPublicProfiles,
    getProfileById,
    upsertProfile,
    deleteProfile,
    testAndFetchModels,
    deepTestProfile,
    streamRelayChat,
    runRelaySuggest,
    runRelayRehearse,
  };
}

function stripNoise(s, maxLen) {
  const clean = String(s || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function readPlayerProfileExcerpt(canonicalProjectDir, playerName = '') {
  if (!canonicalProjectDir) return '';
  const candidates = [];
  const cleanName = String(playerName || '').trim();
  if (cleanName && cleanName !== '我' && !/[\\/]/.test(cleanName)) {
    candidates.push(`${cleanName}_人设.md`, `${cleanName}人设.md`);
  }
  candidates.push('男主_人设.md', '玩家_人设.md');
  const seen = new Set();
  for (const fname of candidates) {
    if (seen.has(fname)) continue;
    seen.add(fname);
    const resolved = safeResolveInside(canonicalProjectDir, fname);
    if (!resolved) continue;
    const f = readBoundedFileNoFollow(resolved, 64 * 1024);
    if (f.ok && f.content.trim()) {
      return stripNoise(f.content, 1800);
    }
  }
  return '';
}

function formatSuggestStyleBlock(format, playerName) {
  const pName = playerName && playerName !== '我' ? playerName : '男主';
  if (format === 'paren') {
    return (
      '- 输出格式要求（严格遵守）：【括号动作＋直接对白】。\n' +
      '  用中文全角括号“（）”写简洁动作/神态，括号外直接接玩家开口说的话（不需要再套双引号，也可纯括号动作）。\n' +
      '  例：（把杯子放回茶几，起身去拿了条干毛巾）那我先去冲个澡，水给你留着热乎的。'
    );
  }
  if (format === 'third') {
    return (
      `- 输出格式要求（严格遵守）：【第三人称男主视角（使用姓名「${pName}」）】。\n` +
      `  用贴近现实主义小说的自然第三人称写出${pName}的动作、神态与带中文双引号“”的对白。\n` +
      `  例：${pName}把杯子放回茶几，起身去衣柜拿了条干毛巾，回头问她：“那我先去冲个澡？”`
    );
  }
  return (
    '- 输出格式要求（严格遵守）：【第一人称「我」＋自然动作与对白】。\n' +
    '  像真人玩家在沉浸聊天一样，用“我”自然写出具体动作、停顿与带中文双引号“”的口语对白。\n' +
    '  例：我把杯子放回茶几，起身去衣柜拿了条干毛巾，回头看她一眼：“那我先去冲个澡？”'
  );
}

function buildRelaySuggestPrompt({
  heroineName = '她',
  playerName = '我',
  projectTitle = '互动小说',
  moment = null,
  recentMessages = [],
  playerProfile = '',
  mode = 'options',
  format = 'first',
  draftHint = '',
  avoidTexts = [],
} = {}) {
  const hName = String(heroineName || '她').trim() || '她';
  const pName = String(playerName || '我').trim() || '我';
  const cleanDraft = stripNoise(draftHint, 400);
  const cleanAvoid = Array.isArray(avoidTexts)
    ? avoidTexts.map((t) => stripNoise(t, 120)).filter(Boolean).slice(0, 6)
    : [];

  const sceneLines = [];
  if (moment?.storyDate) sceneLines.push(`时间：${stripNoise(moment.storyDate, 80)}`);
  if (moment?.stageShort) sceneLines.push(`关系阶段：${stripNoise(moment.stageShort, 80)}`);
  if (moment?.stopPoint) sceneLines.push(`当前停点：${stripNoise(moment.stopPoint, 260)}`);
  if (Array.isArray(moment?.arrangements) && moment.arrangements.length) {
    sceneLines.push(`有效约定：${moment.arrangements.slice(0, 4).map((x) => stripNoise(x, 120)).join('；')}`);
  }

  const storyMsgs = (Array.isArray(recentMessages) ? recentMessages : [])
    .filter((m) => m && !m.isOoc && m.kind !== 'save' && typeof m.text === 'string' && m.text.trim())
    .slice(-6);
  const historyLines = storyMsgs.map((m) => {
    const spk = m.role === 'user' ? `${pName}（玩家）` : `${hName}（女主）`;
    return `【${spk}】${stripNoise(m.text, 850)}`;
  });
  if (!historyLines.length && moment?.lastTurnRaw) {
    historyLines.push(`【${hName}（上回末轮原文）】${stripNoise(moment.lastTurnRaw, 1200)}`);
  }

  const taskBlock =
    mode === 'single'
      ? cleanDraft
        ? '任务：请严格围绕玩家给出的简短意图，替玩家扩写并润色成 1 条最自然贴戏的下一轮回复（动作＋对白）。\n返回严格 JSON（不要 markdown 围栏、不要多余说明）：\n{"items":[{"tone":"best","label":"直接续写","hint":"贴合原意顺承","text":"..."}]}'
        : '任务：请紧接上面的最新对话，替玩家生成 1 条最自然贴戏、有真实生活感与动作细节的下一轮回复。\n返回严格 JSON（不要 markdown 围栏、不要多余说明）：\n{"items":[{"tone":"best","label":"直接续写","hint":"自然接住话头","text":"..."}]}'
      : cleanDraft
      ? '任务：请严格围绕玩家给出的简短意图，替玩家扩写并润色出 3 个不同口风与戏剧温差的候选版本（都不偏离玩家原意，每条附一句 6 字以内意图短标 hint）：\n1. tone="steady", label="克制留白"：收敛有分寸、给对方留出呼吸与接话余地；\n2. tone="advance", label="顺势靠近"：自然前进一步、带具体动作或升温推进；\n3. tone="playful", label="轻逗试探"：松弛带一点温和打趣或试探口吻（绝不油腻）。\n返回严格 JSON（不要 markdown 围栏、不要多余说明）：\n{"items":[{"tone":"steady","label":"克制留白","hint":"给台阶留余地","text":"..."},{"tone":"advance","label":"顺势靠近","hint":"趁热拉近一步","text":"..."},{"tone":"playful","label":"轻逗试探","hint":"松弛抛个话头","text":"..."}]}'
      : '任务：请紧接上面的最新对话，替玩家生成 3 个不同语气轨道的下一轮回复候选（3 条方向明显区分、不要雷同，每条附一句 6 字以内意图短标 hint）：\n1. tone="steady", label="克制留白"：平实有分寸、顺着女主话头稳稳接住并留白；\n2. tone="advance", label="顺势靠近"：带一个更主动的具体动作或顺势拉近距离的提议；\n3. tone="playful", label="轻逗试探"：松弛自然带一点温和打趣或生活气试探（绝不油腻）。\n返回严格 JSON（不要 markdown 围栏、不要多余说明）：\n{"items":[{"tone":"steady","label":"克制留白","hint":"稳住当下节奏","text":"..."},{"tone":"advance","label":"顺势靠近","hint":"主动向前一步","text":"..."},{"tone":"playful","label":"轻逗试探","hint":"轻松抛球试探","text":"..."}]}';

  const systemPrompt =
    '你是现代现实主义互动小说的「玩家台词与动作代拟助手」。严禁输出思考过程、解释说明或 markdown 代码围栏，只输出严格 JSON。';
  const userPrompt = [
    `【作品与角色】作品《${stripNoise(projectTitle, 60)}》；女主：${hName}；玩家扮演的男主：${pName}。`,
    sceneLines.length ? `【当前场景与阶段】\n${sceneLines.join('\n')}` : '',
    playerProfile ? `【男主客观背景摘录（保持一致，勿违背现实设定）】\n${playerProfile}` : '',
    historyLines.length ? `【最近剧情对话（按时间顺序）】\n${historyLines.join('\n\n')}` : '【最近剧情对话】当前为新开场景，请自然起头。',
    cleanDraft ? `【玩家草稿/意图（必须以此为核心扩写，不要篡改核心决定）】\n${cleanDraft}` : '',
    cleanAvoid.length ? `【换一批避重参考（请换新的动作细节与表达，勿重复下列开头）】\n- ${cleanAvoid.join('\n- ')}` : '',
    `【写作硬要求】\n${formatSuggestStyleBlock(format, pName)}\n- 只写玩家（${pName}）自己的动作、神态、停顿与话语，严禁替女主（${hName}）开口说话、严禁替女主做表情反应或心理描写，把下一轮接球空间留给她。\n- 现代现实主义自然口吻，有具体手边小物或环境细节，严禁霸总油腻套话、廉价土味情话、舞台腔。\n- 篇幅精炼顺手，每条约 30～110 汉字，像真人玩家自然打出来的回复。`,
    taskBlock,
  ].filter(Boolean).join('\n\n');

  return { systemPrompt, userPrompt };
}

function tryExtractJsonObj(rawText) {
  const cleaned = String(rawText || '').trim();
  if (!cleaned) return null;
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const src = fenced ? fenced[1].trim() : cleaned;
  try {
    return JSON.parse(src);
  } catch {
    const start = src.indexOf('{');
    const end = src.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(src.slice(start, end + 1));
      } catch {
        /* ignore */
      }
    }
    const aStart = src.indexOf('[');
    const aEnd = src.lastIndexOf(']');
    if (aStart >= 0 && aEnd > aStart) {
      try {
        return JSON.parse(src.slice(aStart, aEnd + 1));
      } catch {
        /* ignore */
      }
    }
    return null;
  }
}

function parseRelaySuggestResponse(rawText, mode = 'options') {
  const wantCount = mode === 'single' ? 1 : 3;
  const defaults = [
    { tone: 'steady', label: '克制留白' },
    { tone: 'advance', label: '顺势靠近' },
    { tone: 'playful', label: '轻逗试探' },
  ];
  const validTones = new Set(['steady', 'advance', 'playful', 'best']);
  const parsed = tryExtractJsonObj(rawText);
  const out = [];
  const seen = new Set();

  if (parsed && typeof parsed === 'object') {
    const rawList = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.items)
      ? parsed.items
      : Array.isArray(parsed.suggestions)
      ? parsed.suggestions
      : typeof parsed.text === 'string'
      ? [{ tone: 'best', label: '直接续写', text: parsed.text }]
      : [];
    for (let i = 0; i < rawList.length && out.length < wantCount; i++) {
      const it = rawList[i];
      const rawCand =
        typeof it === 'string'
          ? it
          : it && typeof it === 'object'
          ? String(it.text || it.content || it.reply || '')
          : '';
      const text = rawCand.replace(/\r\n/g, '\n').replace(/^\s*[-*•\d+.)、]+\s*/, '').trim().slice(0, 500);
      if (!text || seen.has(text) || text.startsWith('{') || text.startsWith('[')) continue;
      seen.add(text);
      const fb = mode === 'single' ? { tone: 'best', label: '直接续写' } : defaults[out.length] || defaults[0];
      const tone = it && typeof it === 'object' && validTones.has(it.tone) ? it.tone : fb.tone;
      const label = it && typeof it === 'object' && typeof it.label === 'string' && it.label.trim()
        ? it.label.trim().slice(0, 12)
        : fb.label;
      const reason = it && typeof it === 'object' && typeof (it.hint || it.reason) === 'string'
        ? String(it.hint || it.reason).replace(/\s+/g, ' ').trim().slice(0, 18)
        : '';
      out.push({ tone, label, text, ...(reason ? { reason } : {}) });
    }
    return out;
  }

  // Natural-language fallback when a relay model omits JSON wrapper
  const plain = String(rawText || '').replace(/^```[\w-]*\s*|\s*```$/g, '').trim();
  if (!plain || plain.startsWith('{') || plain.startsWith('[')) return [];
  const parts = mode === 'single'
    ? [plain]
    : plain.split(/\n(?=\s*(?:\d+[.、)）]|[-*•])\s*)/).map((s) => s.trim()).filter(Boolean);
  const chunks = parts.length > 1 ? parts : plain.split(/\n{2,}/).filter((s) => s.trim());
  for (let i = 0; i < chunks.length && out.length < wantCount; i++) {
    const text = chunks[i].replace(/^\s*[-*•\d+.)、]+\s*/, '').trim().slice(0, 500);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const fb = mode === 'single' ? { tone: 'best', label: '直接续写' } : defaults[out.length] || defaults[0];
    out.push({ tone: fb.tone, label: fb.label, text });
  }
  return out;
}

function buildRelayRehearsePrompt({
  heroineName = '她',
  playerName = '我',
  projectTitle = '互动小说',
  moment = null,
  recentMessages = [],
  draftAction = '',
} = {}) {
  const hName = String(heroineName || '她').trim() || '她';
  const pName = String(playerName || '我').trim() || '我';
  const cleanDraft = stripNoise(draftAction, 1200);

  const sceneLines = [];
  if (moment?.storyDate) sceneLines.push(`时间：${stripNoise(moment.storyDate, 80)}`);
  if (moment?.stageShort) sceneLines.push(`当前关系阶段：${stripNoise(moment.stageShort, 80)}`);
  if (moment?.stopPoint) sceneLines.push(`当前停点：${stripNoise(moment.stopPoint, 260)}`);
  if (Array.isArray(moment?.arrangements) && moment.arrangements.length) {
    sceneLines.push(`有效约定：${moment.arrangements.slice(0, 4).map((x) => stripNoise(x, 120)).join('；')}`);
  }
  const heroineKnown = Array.isArray(moment?.knowledge?.heroineKnown) ? moment.knowledge.heroineKnown.slice(-3) : [];
  if (heroineKnown.length) {
    sceneLines.push(`女主已确知的近况：${heroineKnown.map((x) => stripNoise(x, 120)).join('；')}`);
  }

  const storyMsgs = (Array.isArray(recentMessages) ? recentMessages : [])
    .filter((m) => m && !m.isOoc && m.kind !== 'save' && typeof m.text === 'string' && m.text.trim())
    .slice(-6);
  const historyLines = storyMsgs.map((m) => {
    const spk = m.role === 'user' ? `${pName}（玩家）` : `${hName}（女主）`;
    return `【${spk}】${stripNoise(m.text, 850)}`;
  });
  if (!historyLines.length && moment?.lastTurnRaw) {
    historyLines.push(`【${hName}（上回末轮原文）】${stripNoise(moment.lastTurnRaw, 1200)}`);
  }

  const systemPrompt =
    '你是现代现实主义互动小说的「演前试走 / 平行推演助手」。严禁输出思考过程、解释说明或 markdown 代码围栏，只输出严格 JSON。';
  const userPrompt = [
    `【作品与角色】作品《${stripNoise(projectTitle, 60)}》；女主：${hName}；玩家男主：${pName}。`,
    sceneLines.length ? `【当前场景与女主认知边界】\n${sceneLines.join('\n')}` : '',
    historyLines.length ? `【最近剧情对话】\n${historyLines.join('\n\n')}` : '【最近剧情对话】当前为新开场景。',
    `【玩家准备发出的试走草稿】\n${cleanDraft}`,
    `【推演要求】\n- 这只是一次“如果玩家这样说/这样做，她大概率会怎么接”的短回合试演，不会写入正剧。\n- 严格基于女主真实性格、当前关系阶段与已知信息推演，绝不泄露她不可能知道的隐藏秘密，绝不迎合或降智。\n- reaction：写出 ${hName} 最可能的一个自然神态动作 + 一句口语回应（约 55～140 字，不要替玩家续写）。\n- moodShift：她的情绪微动（≤ 14 字，如「微顿一下，随后松快下来」）。\n- riskLevel：只能是 "safe"（稳妥顺滑）、"caution"（略有试探/需留分寸）或 "spicy"（明显升温/高张力）。\n- riskNote：一句克制的节奏提示（≤ 42 字）。\n- direction：如果真的这样发，剧情接下来最可能往哪走（≤ 56 字）。\n返回严格 JSON：\n{"reaction":"...","moodShift":"...","riskLevel":"safe","riskNote":"...","direction":"..."}`,
  ].filter(Boolean).join('\n\n');

  return { systemPrompt, userPrompt };
}

function parseRelayRehearseResponse(rawText) {
  const obj = tryExtractJsonObj(rawText);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const reaction = stripNoise(obj.reaction || obj.reply || obj.preview || '', 420);
  if (!reaction || reaction.startsWith('{') || reaction.startsWith('[')) return null;
  const validRisks = new Set(['safe', 'caution', 'spicy']);
  return {
    reaction,
    moodShift: stripNoise(obj.moodShift || obj.mood || '自然承接', 24),
    riskLevel: validRisks.has(obj.riskLevel) ? obj.riskLevel : 'safe',
    riskNote: stripNoise(obj.riskNote || obj.note || '属于推演预览，实际回复以主对话为准。', 80),
    direction: stripNoise(obj.direction || obj.next || '', 110),
  };
}

module.exports = {
  RELAY_ID_RE,
  UPSTREAM_MODEL_RE,
  parseRelayModelId,
  makeRelayModelId,
  maskApiKey,
  redactSecretFromText,
  normalizeBaseUrl,
  isSafeLinearRegex,
  buildEndpointUrl,
  applyReasoningEffortToBody,
  matchNativeWorldbook,
  selectStableHistoryWindow,
  buildRelayPromptPayload,
  buildRelaySuggestPrompt,
  parseRelaySuggestResponse,
  buildRelayRehearsePrompt,
  parseRelayRehearseResponse,
  createThinkTagFilter,
  createRelayManager,
};
