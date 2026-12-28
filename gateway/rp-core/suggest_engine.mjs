/**
 * Ephemeral Player Reply Suggestion Engine (100% Antigravity Pro quota, zero relay keys).
 *
 * Design guarantees:
 * - Uses ONLY local Antigravity Language Server `ConversationService` (Create -> Poll -> Read -> Delete).
 * - Creates a workspace-free ephemeral conversation tagged with `SUGGEST_EPHEMERAL_TAG` + per-request
 *   reconciliation tag so it NEVER loads RP project rules/hooks, NEVER mutates user project files,
 *   NEVER pollutes the main RP session, and NEVER breaks the main session's Prompt Cache.
 * - Unconditionally deletes the ephemeral conversation in `finally` (with retry + pending-delete retry queue),
 *   reconciles aborted/timed-out creates by per-request tag, and performs paginated orphan sweeps.
 * - Dependency-injectable (`deps`) for deterministic unit tests without network or filesystem side effects.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';

export const SUGGEST_EPHEMERAL_TAG = 'rp-companion-suggest-ephemeral';
export const SUGGEST_REQ_TAG_PREFIX = 'rp-companion-suggest-req:';

export const SUGGEST_FORMATS = Object.freeze(['first', 'paren', 'third']);
export const SUGGEST_MODEL_TIERS = Object.freeze(['fast', 'fine', 'deep']);

// Only active Antigravity models (explicitly avoiding deprecated 2026-11-30 models)
export const SUGGEST_MODELS = Object.freeze({
  fast: 'gemini-4-hydrogen-low',
  fine: 'gemini-4-neon-low',
  deep: 'gemini-4-neon-medium',
});

export const SUGGEST_MODEL_LABELS = Object.freeze({
  fast: '极速',
  fine: '细腻',
  deep: '深度',
});

const CONV_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const POLL_INTERVAL_MS = 350;
const DEFAULT_TIMEOUT_MS = 45000;
const IDLE_GRACE_MS = 2800;
const ORPHAN_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const ORPHAN_AGE_MS = 120 * 1000;
const STALE_RUNNING_AGE_MS = 10 * 60 * 1000;
const MAX_ORPHAN_PAGES = 10;
const MAX_PROFILE_FILE_BYTES = 64 * 1024;
const MAX_PROFILE_CHARS = 1800;
const MAX_RECENT_MESSAGES = 6;
const MAX_MSG_EXCERPT_CHARS = 850;
const MAX_SUGGESTION_CHARS = 500;
const MAX_DRAFT_HINT_CHARS = 400;
const MAX_LS_TEXT_CHARS = 256 * 1024;
const MAX_ERROR_CHARS = 200;

let lastOrphanSweepMs = 0;
let activeController = null;
let activeRehearseController = null;
const pendingDeleteIds = new Set();
let retryDeleteTimer = null;
const MAX_REHEARSE_DRAFT_CHARS = 1200;
const VALID_RISK_LEVELS = new Set(['safe', 'caution', 'spicy']);

export function normalizeSuggestFormat(val) {
  return SUGGEST_FORMATS.includes(val) ? val : 'first';
}

export function normalizeSuggestModelTier(val) {
  return SUGGEST_MODEL_TIERS.includes(val) ? val : 'fast';
}

export function safeShortError(raw, fallback = '续写生成失败，请稍后重试') {
  const s = typeof raw === 'string' ? raw : raw && typeof raw.message === 'string' ? raw.message : '';
  const cleaned = s.replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_ERROR_CHARS ? `${cleaned.slice(0, MAX_ERROR_CHARS - 1)}…` : cleaned;
}

function getGeminiDir() {
  return process.env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini');
}

function getDefaultLsEnv() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  return addr && csrf ? { addr, csrf } : null;
}

export function resolveAgyCliPath() {
  const candidates = [
    process.env.ANTIGRAVITY_CLI_BIN || '',
    join(homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch {
      // try next candidate
    }
  }
  return 'agy';
}

function parseAgyCliJsonOutput(rawStdout) {
  const txt = String(rawStdout || '').trim();
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    const start = txt.lastIndexOf('\n{');
    const candidate = start >= 0 ? txt.slice(start + 1).trim() : txt.slice(Math.max(0, txt.indexOf('{')));
    try {
      return JSON.parse(candidate);
    } catch {
      return null;
    }
  }
}

function defaultExecAgyCli({ prompt, modelId, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const bin = resolveAgyCliPath();
    const sec = Math.max(10, Math.min(90, Math.ceil((Number(timeoutMs) || DEFAULT_TIMEOUT_MS) / 1000)));
    const env = { ...process.env };
    delete env.ANTIGRAVITY_PROJECT_ID;
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    const args = [
      '--model',
      modelId,
      '--output-format',
      'json',
      '--disable-slash-commands',
      '--print-timeout',
      `${sec}s`,
      `-p=${prompt}`,
    ];
    execFile(
      bin,
      args,
      {
        cwd: tmpdir(),
        env,
        maxBuffer: 2 * 1024 * 1024,
        timeout: Math.max(12000, sec * 1000 + 6000),
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

function isSameOrInside(parentReal, childReal) {
  if (!parentReal || !childReal) return false;
  if (parentReal === childReal) return true;
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return childReal.startsWith(prefix);
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const tid = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(tid);
      reject(new Error('ABORTED'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function safeReadRegularFileInside(rootDir, filename, maxBytes = MAX_PROFILE_FILE_BYTES) {
  if (!rootDir || !filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    return '';
  }
  try {
    const rootReal = realpathSync(rootDir);
    const target = join(rootReal, filename);
    const lst = lstatSync(target);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > maxBytes) return '';
    const targetReal = realpathSync(target);
    if (!isSameOrInside(rootReal, targetReal)) return '';
    return readFileSync(targetReal, 'utf-8');
  } catch {
    return '';
  }
}

export function readPlayerProfileExcerpt(projectPath, playerName = '') {
  if (!projectPath || typeof projectPath !== 'string') return '';
  const candidates = [];
  const cleanName = typeof playerName === 'string' ? playerName.trim() : '';
  if (cleanName && cleanName !== '我' && !/[\\/]/.test(cleanName)) {
    candidates.push(`${cleanName}_人设.md`, `${cleanName}人设.md`);
  }
  candidates.push('男主_人设.md', '玩家_人设.md');

  const seen = new Set();
  for (const fname of candidates) {
    if (seen.has(fname)) continue;
    seen.add(fname);
    const raw = safeReadRegularFileInside(projectPath, fname, MAX_PROFILE_FILE_BYTES);
    if (raw && raw.trim()) {
      const cleaned = raw.replace(/\r\n/g, '\n').trim();
      return cleaned.length > MAX_PROFILE_CHARS ? `${cleaned.slice(0, MAX_PROFILE_CHARS)}\n…` : cleaned;
    }
  }
  return '';
}

function defaultReadTempTranscript(convId) {
  if (!CONV_ID_RE.test(convId)) return '';
  try {
    const brainRoot = realpathSync(join(getGeminiDir(), 'antigravity', 'brain'));
    const convDir = join(brainRoot, convId);
    const convReal = realpathSync(convDir);
    if (!isSameOrInside(brainRoot, convReal)) return '';
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const fp = join(convReal, '.system_generated', 'logs', name);
      try {
        const lst = lstatSync(fp);
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > 4 * 1024 * 1024) continue;
        const fpReal = realpathSync(fp);
        if (!isSameOrInside(convReal, fpReal)) continue;
        return readFileSync(fpReal, 'utf-8');
      } catch {
        // try next candidate
      }
    }
  } catch {
    // brain dir not created yet
  }
  return '';
}

export function extractLastAssistantTextFromJsonl(rawJsonl) {
  if (!rawJsonl || typeof rawJsonl !== 'string') return '';
  let lastText = '';
  for (const line of rawJsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type !== 'PLANNER_RESPONSE') continue;
    if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) continue;
    if (typeof obj.content !== 'string') continue;
    const cleaned = obj.content.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '').trim();
    if (cleaned) lastText = cleaned;
  }
  return lastText;
}

function formatSpecBlock(format, playerName) {
  const pName = playerName && playerName !== '我' ? playerName : '男主';
  if (format === 'paren') {
    return (
      `- 输出格式要求（严格遵守）：【括号动作＋直接对白】。\n` +
      `  用中文全角括号“（）”写简洁动作/神态，括号外直接接玩家开口说的话（不需要再套双引号，也可纯括号动作）。\n` +
      `  例：（把杯子放回茶几，起身去拿了条干毛巾）那我先去冲个澡，水给你留着热乎的。`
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
    `- 输出格式要求（严格遵守）：【第一人称「我」＋自然动作与对白】。\n` +
    `  像真人玩家在沉浸聊天一样，用“我”自然写出具体动作、停顿与带中文双引号“”的口语对白。\n` +
    `  例：我把杯子放回茶几，起身去衣柜拿了条干毛巾，回头看她一眼：“那我先去冲个澡？”`
  );
}

function stripNoise(s, maxLen) {
  const clean = String(s || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

export function buildSuggestPrompt({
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
  const fmt = normalizeSuggestFormat(format);
  const cleanDraft = stripNoise(draftHint, MAX_DRAFT_HINT_CHARS);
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
  if (Array.isArray(moment?.cast) && moment.cast.length) {
    sceneLines.push(`相关人物：${moment.cast.slice(0, 6).map((c) => c?.name).filter(Boolean).join('、')}`);
  }

  const storyMsgs = (Array.isArray(recentMessages) ? recentMessages : [])
    .filter((m) => m && !m.isOoc && m.kind !== 'save' && typeof m.text === 'string' && m.text.trim())
    .slice(-MAX_RECENT_MESSAGES);

  const historyLines = storyMsgs.map((m) => {
    const spk = m.role === 'user' ? `${pName}（玩家）` : `${hName}（女主）`;
    return `【${spk}】${stripNoise(m.text, MAX_MSG_EXCERPT_CHARS)}`;
  });

  if (!historyLines.length && moment?.lastTurnRaw) {
    historyLines.push(`【${hName}（上回末轮原文）】${stripNoise(moment.lastTurnRaw, 1200)}`);
  }

  const taskBlock =
    mode === 'single'
      ? cleanDraft
        ? `任务：请严格围绕玩家给出的简短意图，替玩家扩写并润色成 1 条最自然贴戏的下一轮回复（动作＋对白）。\n返回严格 JSON（不要 markdown 围栏、不要多余说明）：\n{"items":[{"tone":"best","label":"直接续写","hint":"贴合原意顺承","text":"..."}]}`
        : `任务：请紧接上面的最新对话，替玩家生成 1 条最自然贴戏、有真实生活感与动作细节的下一轮回复。\n返回严格 JSON（不要 markdown 围栏、不要多余说明）：\n{"items":[{"tone":"best","label":"直接续写","hint":"自然接住话头","text":"..."}]}`
      : cleanDraft
      ? `任务：请严格围绕玩家给出的简短意图，替玩家扩写并润色出 3 个不同口风与戏剧温差的候选版本（都不偏离玩家原意，每条附一句 6 字以内意图短标 hint）：\n1. tone="steady", label="克制留白"：收敛有分寸、给对方留出呼吸与接话余地；\n2. tone="advance", label="顺势靠近"：自然前进一步、带具体动作或升温推进；\n3. tone="playful", label="轻逗试探"：松弛带一点温和打趣或试探口吻（绝不油腻）。\n返回严格 JSON（不要 markdown 围栏、不要多余说明）：\n{"items":[{"tone":"steady","label":"克制留白","hint":"给台阶留余地","text":"..."},{"tone":"advance","label":"顺势靠近","hint":"趁热拉近一步","text":"..."},{"tone":"playful","label":"轻逗试探","hint":"松弛抛个话头","text":"..."}]}`
      : `任务：请紧接上面的最新对话，替玩家生成 3 个不同语气轨道的下一轮回复候选（3 条方向明显区分、不要雷同，每条附一句 6 字以内意图短标 hint）：\n1. tone="steady", label="克制留白"：平实有分寸、顺着女主话头稳稳接住并留白；\n2. tone="advance", label="顺势靠近"：带一个更主动的具体动作或顺势拉近距离的提议；\n3. tone="playful", label="轻逗试探"：松弛自然带一点温和打趣或生活气试探（绝不油腻）。\n返回严格 JSON（不要 markdown 围栏、不要多余说明）：\n{"items":[{"tone":"steady","label":"克制留白","hint":"稳住当下节奏","text":"..."},{"tone":"advance","label":"顺势靠近","hint":"主动向前一步","text":"..."},{"tone":"playful","label":"轻逗试探","hint":"轻松抛球试探","text":"..."}]}`;

  const sections = [
    `【系统约束】你现在是现代现实主义互动小说的「玩家台词与动作代拟助手」。严禁调用任何工具、严禁读写文件、严禁输出思考过程或解释说明，只输出最终严格 JSON。`,
    `【作品与角色】作品《${stripNoise(projectTitle, 60)}》；女主：${hName}；玩家扮演的男主：${pName}。`,
    sceneLines.length ? `【当前场景与阶段】\n${sceneLines.join('\n')}` : '',
    playerProfile ? `【男主客观背景摘录（保持一致，勿违背现实设定）】\n${playerProfile}` : '',
    historyLines.length ? `【最近剧情对话（按时间顺序）】\n${historyLines.join('\n\n')}` : '【最近剧情对话】当前为新开场景，请自然起头。',
    cleanDraft ? `【玩家草稿/意图（必须以此为核心扩写，不要篡改核心决定）】\n${cleanDraft}` : '',
    cleanAvoid.length ? `【换一批避重参考（请换新的动作细节与表达，勿重复下列开头）】\n- ${cleanAvoid.join('\n- ')}` : '',
    `【写作硬要求】\n` +
      formatSpecBlock(fmt, pName) +
      `\n- 只写玩家（${pName}）自己的动作、神态、停顿与话语，严禁替女主（${hName}）开口说话、严禁替女主做表情反应或心理描写，把下一轮接球空间留给她。` +
      `\n- 现代现实主义自然口吻，有具体手边小物或环境细节，严禁霸总油腻套话、廉价土味情话、舞台腔和“淡淡一笑/眼神深邃”等套路词。` +
      `\n- 篇幅精炼顺手，每条约 30～110 汉字，像真人玩家自然打出来的回复。`,
    taskBlock,
  ].filter(Boolean);

  return sections.join('\n\n');
}

const DEFAULT_TONE_META = [
  { tone: 'steady', label: '克制留白' },
  { tone: 'advance', label: '顺势靠近' },
  { tone: 'playful', label: '轻逗试探' },
];
const VALID_TONES = new Set(['steady', 'advance', 'playful', 'best']);

function cleanCandidateText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*[-*•\d+.)、]+\s*/, '')
    .trim()
    .slice(0, MAX_SUGGESTION_CHARS);
}

function looksLikeStructuredJson(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  return (
    (t.startsWith('{') && /"[\w-]+"\s*:/.test(t)) ||
    (t.startsWith('[') && (t.includes('{') || t.endsWith(']')))
  );
}

export function parseSuggestResponse(rawText, mode = 'options') {
  const cleaned = String(rawText || '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim();
  if (!cleaned) return [];

  const wantCount = mode === 'single' ? 1 : 3;
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidateJson = fenced ? fenced[1].trim() : cleaned;

  const tryParseJson = (str) => {
    try {
      return JSON.parse(str);
    } catch {
      const start = str.indexOf('{');
      const end = str.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(str.slice(start, end + 1));
        } catch {
          return null;
        }
      }
      const aStart = str.indexOf('[');
      const aEnd = str.lastIndexOf(']');
      if (aStart >= 0 && aEnd > aStart) {
        try {
          return JSON.parse(str.slice(aStart, aEnd + 1));
        } catch {
          return null;
        }
      }
      return null;
    }
  };

  const parsed = tryParseJson(candidateJson);
  const out = [];
  const seen = new Set();

  if (parsed !== null && typeof parsed === 'object') {
    const rawList = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.items)
      ? parsed.items
      : Array.isArray(parsed?.suggestions)
      ? parsed.suggestions
      : typeof parsed?.text === 'string'
      ? [{ tone: 'best', label: '直接续写', text: parsed.text }]
      : null;

    if (rawList) {
      for (let i = 0; i < rawList.length && out.length < wantCount; i++) {
        const it = rawList[i];
        const rawCandidate =
          typeof it === 'string'
            ? it
            : it && typeof it === 'object'
            ? typeof it.text === 'string'
              ? it.text
              : typeof it.content === 'string'
              ? it.content
              : typeof it.reply === 'string'
              ? it.reply
              : ''
            : '';
        const text = cleanCandidateText(rawCandidate);
        if (!text || seen.has(text) || looksLikeStructuredJson(text)) continue;
        seen.add(text);
        const fallback =
          mode === 'single' ? { tone: 'best', label: '直接续写' } : DEFAULT_TONE_META[out.length] || DEFAULT_TONE_META[0];
        const tone = it && typeof it === 'object' && VALID_TONES.has(it.tone) ? it.tone : fallback.tone;
        const label =
          it && typeof it === 'object' && typeof it.label === 'string' && it.label.trim()
            ? it.label.trim().slice(0, 12)
            : fallback.label;
        const rawHint =
          it && typeof it === 'object' && typeof it.hint === 'string' ? it.hint.replace(/\s+/g, ' ').trim().slice(0, 16) : '';
        const entry = rawHint ? { tone, label, hint: rawHint, text } : { tone, label, text };
        out.push(entry);
      }
    }
    // Never fall back to emitting raw structured JSON (e.g. `{"items":[]}` or `{"error":"..."}`) as dialogue!
    return out;
  }

  // Fallback ONLY for natural-language prose or numbered list responses (never malformed JSON blobs)
  const plain = candidateJson.replace(/^```[\w-]*\s*|\s*```$/g, '').trim();
  if (!plain || looksLikeStructuredJson(plain)) return [];

  const parts =
    mode === 'single'
      ? [plain]
      : plain
          .split(/\n(?=\s*(?:\d+[.、)）]|[-*•])\s*)/)
          .map((s) => s.trim())
          .filter(Boolean);
  const chunks = parts.length > 1 ? parts : plain.split(/\n{2,}/).filter((s) => s.trim());
  for (let i = 0; i < chunks.length && out.length < wantCount; i++) {
    const text = cleanCandidateText(chunks[i]);
    if (!text || seen.has(text) || looksLikeStructuredJson(text)) continue;
    seen.add(text);
    const fallback =
      mode === 'single' ? { tone: 'best', label: '直接续写' } : DEFAULT_TONE_META[out.length] || DEFAULT_TONE_META[0];
    out.push({ tone: fallback.tone, label: fallback.label, text });
  }

  return out;
}

function lsHeaders(csrf) {
  return {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': csrf,
  };
}

async function readBoundedTextAsync(res, maxChars = MAX_LS_TEXT_CHARS) {
  const txt = await res.text();
  return typeof txt === 'string' && txt.length > maxChars ? txt.slice(0, maxChars) : txt || '';
}

function schedulePendingDeleteDrain(ls, fetchImpl, sleepImpl) {
  if (!pendingDeleteIds.size || retryDeleteTimer) return;
  retryDeleteTimer = setTimeout(async () => {
    retryDeleteTimer = null;
    const batch = Array.from(pendingDeleteIds);
    for (const cid of batch) {
      const ok = await deleteConversationSafeAsync(ls, cid, fetchImpl, sleepImpl, false);
      if (ok) pendingDeleteIds.delete(cid);
    }
  }, 15000);
  retryDeleteTimer.unref?.();
}

async function deleteConversationSafeAsync(ls, convId, fetchImpl, sleepImpl, queueOnFail = true) {
  if (!ls || !CONV_ID_RE.test(convId)) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetchImpl(`http://${ls.addr}/product.v1.ConversationService/DeleteConversation`, {
        method: 'POST',
        headers: lsHeaders(ls.csrf),
        body: JSON.stringify({ conversationId: convId }),
        signal: ctrl.signal,
      });
      if (res.ok || res.status === 404) {
        pendingDeleteIds.delete(convId);
        return true;
      }
    } catch {
      // retry once below
    } finally {
      clearTimeout(tid);
    }
    if (attempt === 0) {
      try {
        await sleepImpl(300);
      } catch {
        // ignore sleep error during cleanup
      }
    }
  }
  if (queueOnFail) {
    pendingDeleteIds.add(convId);
    schedulePendingDeleteDrain(ls, fetchImpl, sleepImpl);
  }
  return false;
}

export async function cleanupOrphanSuggestConversationsAsync(lsEnv = null, deps = {}) {
  const ls = lsEnv || getDefaultLsEnv();
  if (!ls) return 0;
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  const force = Boolean(deps.force);
  const reqTag = typeof deps.reqTag === 'string' && deps.reqTag.startsWith(SUGGEST_REQ_TAG_PREFIX) ? deps.reqTag : '';

  if (!reqTag && !force && now - lastOrphanSweepMs < ORPHAN_SWEEP_INTERVAL_MS) return 0;
  if (!reqTag) lastOrphanSweepMs = now;

  const fetchImpl = deps.fetchImpl || fetch;
  const sleepImpl = deps.sleepImpl || defaultSleep;
  let deleted = 0;

  // First retry any previously failed deletes queued in this process
  if (!reqTag && pendingDeleteIds.size) {
    for (const cid of Array.from(pendingDeleteIds)) {
      const ok = await deleteConversationSafeAsync(ls, cid, fetchImpl, sleepImpl, false);
      if (ok) {
        pendingDeleteIds.delete(cid);
        deleted += 1;
      }
    }
  }

  const queryTags = reqTag ? [SUGGEST_EPHEMERAL_TAG, reqTag] : [SUGGEST_EPHEMERAL_TAG];
  let pageToken = '';
  const seenTokens = new Set();

  for (let page = 0; page < MAX_ORPHAN_PAGES; page++) {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 3500);
    let json = null;
    try {
      const body = { pageSize: 50, includeArchived: true, tags: queryTags };
      if (pageToken) body.pageToken = pageToken;
      const res = await fetchImpl(`http://${ls.addr}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        headers: lsHeaders(ls.csrf),
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) break;
      const raw = await readBoundedTextAsync(res);
      json = raw ? JSON.parse(raw) : null;
    } catch {
      break;
    } finally {
      clearTimeout(tid);
    }

    const list = Array.isArray(json?.conversations) ? json.conversations : [];
    for (const c of list) {
      if (!c || !CONV_ID_RE.test(c.id)) continue;
      // Double-check exact tag ownership BEFORE ever deleting anything!
      const tags = Array.isArray(c?.metadata?.tags) ? c.metadata.tags : [];
      if (!tags.includes(SUGGEST_EPHEMERAL_TAG)) continue;
      if (reqTag) {
        if (!tags.includes(reqTag)) continue;
      } else {
        const createdMs = Date.parse(c?.metadata?.createTime || c?.createTime || c?.state?.updateTime || '');
        if (!Number.isFinite(createdMs)) continue;
        const ageMs = now - createdMs;
        if (c?.state?.runState === 'RUN_STATE_RUNNING') {
          if (ageMs < STALE_RUNNING_AGE_MS) continue;
        } else if (ageMs < ORPHAN_AGE_MS) {
          continue;
        }
      }
      const ok = await deleteConversationSafeAsync(ls, c.id, fetchImpl, sleepImpl);
      if (ok) deleted += 1;
    }

    const nextToken = typeof json?.nextPageToken === 'string' ? json.nextPageToken.trim() : '';
    if (!nextToken || seenTokens.has(nextToken)) break;
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  return deleted;
}

export function resetSuggestEngineStateForTest() {
  lastOrphanSweepMs = 0;
  pendingDeleteIds.clear();
  if (retryDeleteTimer) {
    clearTimeout(retryDeleteTimer);
    retryDeleteTimer = null;
  }
  for (const ctrl of [activeController, activeRehearseController]) {
    if (ctrl) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
  }
  activeController = null;
  activeRehearseController = null;
}

export function buildRehearsePrompt({
  heroineName = '她',
  playerName = '我',
  projectTitle = '互动小说',
  moment = null,
  recentMessages = [],
  draftAction = '',
} = {}) {
  const hName = String(heroineName || '她').trim() || '她';
  const pName = String(playerName || '我').trim() || '我';
  const cleanDraft = stripNoise(draftAction, MAX_REHEARSE_DRAFT_CHARS);

  // Strictly enforce character knowledge boundary: only feed facts known to the heroine + recent visible story.
  // Never inject hidden actor blind spots / undisclosed secrets so rehearsal never leaks spoilers!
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
    .slice(-MAX_RECENT_MESSAGES);
  const historyLines = storyMsgs.map((m) => {
    const spk = m.role === 'user' ? `${pName}（玩家）` : `${hName}（女主）`;
    return `【${spk}】${stripNoise(m.text, MAX_MSG_EXCERPT_CHARS)}`;
  });
  if (!historyLines.length && moment?.lastTurnRaw) {
    historyLines.push(`【${hName}（上回末轮原文）】${stripNoise(moment.lastTurnRaw, 1200)}`);
  }

  return [
    `【系统约束】你现在是现代现实主义互动小说的「演前试走 / 平行推演助手」。严禁调用任何工具、严禁读写文件、严禁输出思考过程或 markdown 围栏，只输出严格 JSON。`,
    `【作品与角色】作品《${stripNoise(projectTitle, 60)}》；女主：${hName}；玩家男主：${pName}。`,
    sceneLines.length ? `【当前场景与女主认知边界】\n${sceneLines.join('\n')}` : '',
    historyLines.length ? `【最近剧情对话】\n${historyLines.join('\n\n')}` : '【最近剧情对话】当前为新开场景。',
    `【玩家准备发出的试走草稿】\n${cleanDraft}`,
    `【推演要求】\n` +
      `- 这只是一次“如果玩家这样说/这样做，她大概率会怎么接”的短回合试演，不会写入正剧。\n` +
      `- 严格基于女主真实性格、当前关系阶段与已知信息推演，绝不泄露她不可能知道的隐藏秘密，绝不迎合或降智。\n` +
      `- reaction：写出 ${hName} 最可能的一个自然神态动作 + 一句口语回应（约 55～140 字，不要替玩家续写）。\n` +
      `- moodShift：她的情绪微动（≤ 14 字，如「微顿一下，随后松快下来」）。\n` +
      `- riskLevel：只能是 "safe"（稳妥顺滑）、"caution"（略有试探/需留分寸）或 "spicy"（明显升温/高张力）。\n` +
      `- riskNote：一句克制的节奏提示（≤ 42 字）。\n` +
      `- direction：如果真的这样发，剧情接下来最可能往哪走（≤ 56 字）。\n` +
      `返回严格 JSON：\n{"reaction":"...","moodShift":"...","riskLevel":"safe","riskNote":"...","direction":"..."}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function parseRehearseResponse(rawText) {
  const cleaned = String(rawText || '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim();
  if (!cleaned) return null;
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const src = fenced ? fenced[1].trim() : cleaned;
  let obj = null;
  try {
    obj = JSON.parse(src);
  } catch {
    const start = src.indexOf('{');
    const end = src.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        obj = JSON.parse(src.slice(start, end + 1));
      } catch {
        obj = null;
      }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const reaction = stripNoise(obj.reaction || obj.reply || obj.preview || '', 420);
  if (!reaction || looksLikeStructuredJson(reaction)) return null;
  const moodShift = stripNoise(obj.moodShift || obj.mood || '自然承接', 24);
  const riskLevel = VALID_RISK_LEVELS.has(obj.riskLevel) ? obj.riskLevel : 'safe';
  const riskNote = stripNoise(obj.riskNote || obj.note || '属于推演预览，实际回复以主对话为准。', 80);
  const direction = stripNoise(obj.direction || obj.next || '', 110);
  return { reaction, moodShift, riskLevel, riskNote, direction };
}

export async function rehearsePlayerActionAsync(
  {
    projectTitle = '',
    heroineName = '她',
    playerName = '我',
    moment = null,
    recentMessages = [],
    draftAction = '',
    modelTier = 'fast',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
  } = {},
  deps = {}
) {
  const cleanDraft = stripNoise(draftAction, MAX_REHEARSE_DRAFT_CHARS);
  if (!cleanDraft) {
    return { ok: false, error: '请先在输入框写一句想试探的话或动作' };
  }

  const ls = Object.hasOwn(deps, 'lsEnv') ? deps.lsEnv : getDefaultLsEnv();
  const fetchImpl = deps.fetchImpl || fetch;
  const sleepImpl = deps.sleepImpl || defaultSleep;
  const readTranscriptImpl = deps.readTranscriptImpl || defaultReadTempTranscript;
  const execAgyImpl = deps.execAgyImpl || defaultExecAgyCli;
  const nowFn = deps.now || (() => Date.now());
  const pollIntervalMs = Number.isFinite(deps.pollIntervalMs) ? deps.pollIntervalMs : POLL_INTERVAL_MS;
  const idleGraceMs = Number.isFinite(deps.idleGraceMs) ? deps.idleGraceMs : IDLE_GRACE_MS;

  const cleanTier = normalizeSuggestModelTier(modelTier);
  const modelId = SUGGEST_MODELS[cleanTier];
  const reqTag = `${SUGGEST_REQ_TAG_PREFIX}${randomUUID().slice(0, 12)}`;

  if (activeRehearseController) {
    try {
      activeRehearseController.abort();
    } catch {
      // ignore
    }
  }
  const localCtrl = new AbortController();
  activeRehearseController = localCtrl;
  const onExternalAbort = () => localCtrl.abort();
  if (signal) {
    if (signal.aborted) localCtrl.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const startedAt = nowFn();
  const prompt = buildRehearsePrompt({
    heroineName,
    playerName,
    projectTitle,
    moment,
    recentMessages,
    draftAction: cleanDraft,
  });

  if (!ls) {
    try {
      if (localCtrl.signal.aborted) return { ok: false, cancelled: true, error: '已取消本次试走' };
      const cliOut = await execAgyImpl({
        prompt,
        modelId,
        timeoutMs: Math.max(15000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
        signal: localCtrl.signal,
      });
      if (localCtrl.signal.aborted) return { ok: false, cancelled: true, error: '已取消本次试走' };
      const parsedCli = parseAgyCliJsonOutput(cliOut?.stdout || '');
      const status = typeof parsedCli?.status === 'string' ? parsedCli.status.toUpperCase() : '';
      const rawResp =
        typeof parsedCli?.response === 'string'
          ? parsedCli.response
          : typeof cliOut?.stdout === 'string' && !parsedCli
          ? cliOut.stdout
          : '';
      if (parsedCli && status && status !== 'SUCCESS') {
        return { ok: false, error: safeShortError(parsedCli?.error || parsedCli?.message, `演前试走失败 (${status})`) };
      }
      const parsed = parseRehearseResponse(rawResp);
      if (!parsed) return { ok: false, error: '推演返回格式异常，请重试' };
      return {
        ok: true,
        backend: 'agy-cli',
        modelTier: cleanTier,
        modelId,
        modelLabel: SUGGEST_MODEL_LABELS[cleanTier] || cleanTier,
        draftAction: cleanDraft,
        elapsedMs: Math.max(0, nowFn() - startedAt),
        ...parsed,
      };
    } catch (err) {
      if (localCtrl.signal.aborted || err?.message === 'ABORTED' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        return { ok: false, cancelled: true, error: '已取消本次试走' };
      }
      if (err?.code === 'ENOENT') {
        return { ok: false, error: '未连接到 Antigravity 本地服务，且未找到 agy 命令行，无法试走' };
      }
      if (err?.killed || err?.signal === 'SIGTERM' || /timed?\s*out/i.test(String(err?.message || ''))) {
        return { ok: false, error: '演前试走超时，请稍后重试' };
      }
      return { ok: false, error: safeShortError(err?.stderr || err?.message, '演前试走失败，请稍后重试') };
    } finally {
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      if (activeRehearseController === localCtrl) activeRehearseController = null;
    }
  }

  cleanupOrphanSuggestConversationsAsync(ls, { fetchImpl, sleepImpl, now: nowFn }).catch(() => {});

  let tempConvId = '';
  let createAttempted = false;
  try {
    if (localCtrl.signal.aborted) return { ok: false, cancelled: true, error: '已取消本次试走' };
    const createCtrl = new AbortController();
    const createTid = setTimeout(() => createCtrl.abort(), 10000);
    const linkAbort = () => createCtrl.abort();
    localCtrl.signal.addEventListener('abort', linkAbort, { once: true });
    let createRes;
    let createText = '';
    createAttempted = true;
    try {
      createRes = await fetchImpl(`http://${ls.addr}/product.v1.ConversationService/CreateConversation`, {
        method: 'POST',
        headers: lsHeaders(ls.csrf),
        body: JSON.stringify({
          title: '[RP试走临时]',
          model: modelId,
          tags: [SUGGEST_EPHEMERAL_TAG, reqTag],
          prompt: [{ text: prompt }],
        }),
        signal: createCtrl.signal,
      });
      createText = await readBoundedTextAsync(createRes);
    } finally {
      clearTimeout(createTid);
      localCtrl.signal.removeEventListener('abort', linkAbort);
    }

    let createJson = null;
    try {
      createJson = createText ? JSON.parse(createText) : null;
    } catch {
      createJson = null;
    }
    if (!createRes.ok) {
      return { ok: false, error: safeShortError(createJson?.message || createText, `创建试走会话失败 (HTTP ${createRes.status})`) };
    }
    const conv = createJson?.conversation || createJson;
    tempConvId = typeof conv?.id === 'string' ? conv.id : '';
    if (!CONV_ID_RE.test(tempConvId)) {
      return { ok: false, error: '宿主未返回有效的试走会话 ID' };
    }

    const deadline = startedAt + Math.max(5000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    let sawRunning = false;
    let firstIdleAt = 0;
    let assistantText = '';

    while (nowFn() < deadline) {
      await sleepImpl(pollIntervalMs, localCtrl.signal);
      if (localCtrl.signal.aborted) return { ok: false, cancelled: true, error: '已取消本次试走' };
      const pollCtrl = new AbortController();
      const pollTid = setTimeout(() => pollCtrl.abort(), 4000);
      const linkPollAbort = () => pollCtrl.abort();
      localCtrl.signal.addEventListener('abort', linkPollAbort, { once: true });
      let runState = '';
      try {
        const gRes = await fetchImpl(`http://${ls.addr}/product.v1.ConversationService/GetConversation`, {
          method: 'POST',
          headers: lsHeaders(ls.csrf),
          body: JSON.stringify({ conversationId: tempConvId }),
          signal: pollCtrl.signal,
        });
        if (gRes.ok) {
          const rawG = await readBoundedTextAsync(gRes);
          const gJson = rawG ? JSON.parse(rawG) : null;
          const gConv = gJson?.conversation || gJson;
          runState = typeof gConv?.state?.runState === 'string' ? gConv.state.runState : '';
        }
      } catch {
        if (localCtrl.signal.aborted) return { ok: false, cancelled: true, error: '已取消本次试走' };
      } finally {
        clearTimeout(pollTid);
        localCtrl.signal.removeEventListener('abort', linkPollAbort);
      }
      if (runState === 'RUN_STATE_RUNNING') {
        sawRunning = true;
        firstIdleAt = 0;
        continue;
      }
      if (runState === 'RUN_STATE_IDLE') {
        const rawLog = await readTranscriptImpl(tempConvId);
        const extracted = extractLastAssistantTextFromJsonl(rawLog);
        if (extracted) {
          assistantText = extracted;
          break;
        }
        const tNow = nowFn();
        if (!firstIdleAt) firstIdleAt = tNow;
        if (sawRunning && tNow - firstIdleAt >= 1200) break;
        if (!sawRunning && tNow - firstIdleAt >= idleGraceMs) break;
      }
    }

    if (!assistantText && tempConvId) {
      const rawLog = await readTranscriptImpl(tempConvId);
      assistantText = extractLastAssistantTextFromJsonl(rawLog);
    }
    if (!assistantText) {
      return { ok: false, error: nowFn() >= deadline ? '演前试走超时，请稍后重试' : '未能读取到推演结果，请重试' };
    }
    const parsed = parseRehearseResponse(assistantText);
    if (!parsed) return { ok: false, error: '推演返回格式异常，请重试' };
    return {
      ok: true,
      modelTier: cleanTier,
      modelId,
      modelLabel: SUGGEST_MODEL_LABELS[cleanTier] || cleanTier,
      draftAction: cleanDraft,
      elapsedMs: Math.max(0, nowFn() - startedAt),
      ...parsed,
    };
  } catch (err) {
    if (localCtrl.signal.aborted || err?.message === 'ABORTED' || err?.name === 'AbortError') {
      return { ok: false, cancelled: true, error: '已取消本次试走' };
    }
    return { ok: false, error: safeShortError(err, '演前试走失败，请稍后重试') };
  } finally {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    if (activeRehearseController === localCtrl) activeRehearseController = null;
    if (tempConvId) {
      await deleteConversationSafeAsync(ls, tempConvId, fetchImpl, sleepImpl);
    } else if (createAttempted) {
      cleanupOrphanSuggestConversationsAsync(ls, { fetchImpl, sleepImpl, now: nowFn, reqTag }).catch(() => {});
    }
  }
}

export async function generatePlayerSuggestionsAsync(
  {
    projectPath = '',
    projectTitle = '',
    heroineName = '她',
    playerName = '我',
    moment = null,
    recentMessages = [],
    mode = 'options',
    format = 'first',
    modelTier = 'fast',
    draftHint = '',
    avoidTexts = [],
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
  } = {},
  deps = {}
) {
  const ls = Object.hasOwn(deps, 'lsEnv') ? deps.lsEnv : getDefaultLsEnv();
  const fetchImpl = deps.fetchImpl || fetch;
  const sleepImpl = deps.sleepImpl || defaultSleep;
  const readTranscriptImpl = deps.readTranscriptImpl || defaultReadTempTranscript;
  const execAgyImpl = deps.execAgyImpl || defaultExecAgyCli;
  const nowFn = deps.now || (() => Date.now());
  const pollIntervalMs = Number.isFinite(deps.pollIntervalMs) ? deps.pollIntervalMs : POLL_INTERVAL_MS;
  const idleGraceMs = Number.isFinite(deps.idleGraceMs) ? deps.idleGraceMs : IDLE_GRACE_MS;

  const cleanMode = mode === 'single' ? 'single' : 'options';
  const cleanFormat = normalizeSuggestFormat(format);
  const cleanTier = normalizeSuggestModelTier(modelTier);
  const modelId = SUGGEST_MODELS[cleanTier];
  const cleanDraftHint = stripNoise(draftHint, MAX_DRAFT_HINT_CHARS);
  const reqTag = `${SUGGEST_REQ_TAG_PREFIX}${randomUUID().slice(0, 12)}`;

  // Cancel any superseded in-flight generation so rapid clicks never pile up ephemeral sessions
  if (activeController) {
    try {
      activeController.abort();
    } catch {
      // ignore
    }
  }
  const localCtrl = new AbortController();
  activeController = localCtrl;
  const onExternalAbort = () => localCtrl.abort();
  if (signal) {
    if (signal.aborted) localCtrl.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const startedAt = nowFn();
  const playerProfile =
    typeof deps.playerProfile === 'string'
      ? deps.playerProfile
      : readPlayerProfileExcerpt(projectPath, playerName);

  const prompt = buildSuggestPrompt({
    heroineName,
    playerName,
    projectTitle,
    moment,
    recentMessages,
    playerProfile,
    mode: cleanMode,
    format: cleanFormat,
    draftHint: cleanDraftHint,
    avoidTexts,
  });

  // Fallback path when running inside MCP server subprocess (no ANTIGRAVITY_LS_ADDRESS injected):
  // call official `agy` CLI in tmpdir (0 workspace rules, 0 sidebar/brain residue, 100% Pro quota).
  if (!ls) {
    try {
      if (localCtrl.signal.aborted) {
        return { ok: false, cancelled: true, error: '已取消本次生成' };
      }
      const cliOut = await execAgyImpl({
        prompt,
        modelId,
        timeoutMs: Math.max(15000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
        signal: localCtrl.signal,
      });
      if (localCtrl.signal.aborted) {
        return { ok: false, cancelled: true, error: '已取消本次生成' };
      }
      const parsedCli = parseAgyCliJsonOutput(cliOut?.stdout || '');
      const status = typeof parsedCli?.status === 'string' ? parsedCli.status.toUpperCase() : '';
      const rawResp =
        typeof parsedCli?.response === 'string'
          ? parsedCli.response
          : typeof cliOut?.stdout === 'string' && !parsedCli
          ? cliOut.stdout
          : '';
      if (parsedCli && status && status !== 'SUCCESS') {
        return {
          ok: false,
          error: safeShortError(parsedCli?.error || parsedCli?.message, `续写生成失败 (${status})`),
        };
      }
      const items = parseSuggestResponse(rawResp, cleanMode);
      if (!items.length) {
        return { ok: false, error: '模型返回格式异常，未能解析出可用动作草稿，请重试' };
      }
      return {
        ok: true,
        backend: 'agy-cli',
        mode: cleanMode,
        format: cleanFormat,
        modelTier: cleanTier,
        modelId,
        modelLabel: SUGGEST_MODEL_LABELS[cleanTier] || cleanTier,
        usedDraftHint: Boolean(cleanDraftHint),
        elapsedMs: Math.max(0, nowFn() - startedAt),
        items,
      };
    } catch (err) {
      if (localCtrl.signal.aborted || err?.message === 'ABORTED' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        return { ok: false, cancelled: true, error: '已取消本次生成' };
      }
      if (err?.code === 'ENOENT') {
        return { ok: false, error: '未连接到 Antigravity 本地服务，且未找到 agy 命令行，无法生成续写' };
      }
      if (err?.killed || err?.signal === 'SIGTERM' || /timed?\s*out/i.test(String(err?.message || ''))) {
        return { ok: false, error: '续写生成超时，请稍后重试或切回「极速」档' };
      }
      return { ok: false, error: safeShortError(err?.stderr || err?.message, '续写生成失败，请稍后重试') };
    } finally {
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      if (activeController === localCtrl) activeController = null;
    }
  }

  // Best-effort opportunistic sweep of any stale orphan ephemeral sessions (> 2 min old)
  cleanupOrphanSuggestConversationsAsync(ls, { fetchImpl, sleepImpl, now: nowFn }).catch(() => {});

  let tempConvId = '';
  let createAttempted = false;
  try {
    if (localCtrl.signal.aborted) {
      return { ok: false, cancelled: true, error: '已取消本次生成' };
    }

    const createCtrl = new AbortController();
    const createTid = setTimeout(() => createCtrl.abort(), 10000);
    const linkAbort = () => createCtrl.abort();
    localCtrl.signal.addEventListener('abort', linkAbort, { once: true });
    let createRes;
    let createText = '';
    createAttempted = true;
    try {
      // Intentionally omit `projectId` -> workspace-free ephemeral session:
      // 0 RP project rule/hook contamination, never appears in novel project session list.
      createRes = await fetchImpl(`http://${ls.addr}/product.v1.ConversationService/CreateConversation`, {
        method: 'POST',
        headers: lsHeaders(ls.csrf),
        body: JSON.stringify({
          title: '[RP续写临时]',
          model: modelId,
          tags: [SUGGEST_EPHEMERAL_TAG, reqTag],
          prompt: [{ text: prompt }],
        }),
        signal: createCtrl.signal,
      });
      createText = await readBoundedTextAsync(createRes);
    } finally {
      clearTimeout(createTid);
      localCtrl.signal.removeEventListener('abort', linkAbort);
    }

    let createJson = null;
    try {
      createJson = createText ? JSON.parse(createText) : null;
    } catch {
      createJson = null;
    }
    if (!createRes.ok) {
      return {
        ok: false,
        error: safeShortError(createJson?.message || createText, `创建临时会话失败 (HTTP ${createRes.status})`),
      };
    }

    const conv = createJson?.conversation || createJson;
    tempConvId = typeof conv?.id === 'string' ? conv.id : '';
    if (!CONV_ID_RE.test(tempConvId)) {
      return { ok: false, error: '宿主未返回有效的临时会话 ID' };
    }

    const deadline = startedAt + Math.max(5000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    let sawRunning = false;
    let firstIdleAt = 0;
    let assistantText = '';

    while (nowFn() < deadline) {
      await sleepImpl(pollIntervalMs, localCtrl.signal);
      if (localCtrl.signal.aborted) {
        return { ok: false, cancelled: true, error: '已取消本次生成' };
      }

      const pollCtrl = new AbortController();
      const pollTid = setTimeout(() => pollCtrl.abort(), 4000);
      const linkPollAbort = () => pollCtrl.abort();
      localCtrl.signal.addEventListener('abort', linkPollAbort, { once: true });
      let runState = '';
      try {
        const gRes = await fetchImpl(`http://${ls.addr}/product.v1.ConversationService/GetConversation`, {
          method: 'POST',
          headers: lsHeaders(ls.csrf),
          body: JSON.stringify({ conversationId: tempConvId }),
          signal: pollCtrl.signal,
        });
        if (gRes.ok) {
          const rawG = await readBoundedTextAsync(gRes);
          const gJson = rawG ? JSON.parse(rawG) : null;
          const gConv = gJson?.conversation || gJson;
          runState = typeof gConv?.state?.runState === 'string' ? gConv.state.runState : '';
        }
      } catch {
        if (localCtrl.signal.aborted) {
          return { ok: false, cancelled: true, error: '已取消本次生成' };
        }
      } finally {
        clearTimeout(pollTid);
        localCtrl.signal.removeEventListener('abort', linkPollAbort);
      }

      if (runState === 'RUN_STATE_RUNNING') {
        sawRunning = true;
        firstIdleAt = 0;
        continue;
      }

      if (runState === 'RUN_STATE_IDLE') {
        const rawLog = await readTranscriptImpl(tempConvId);
        const extracted = extractLastAssistantTextFromJsonl(rawLog);
        if (extracted) {
          assistantText = extracted;
          break;
        }
        const tNow = nowFn();
        if (!firstIdleAt) firstIdleAt = tNow;
        if (sawRunning && tNow - firstIdleAt >= 1200) break;
        if (!sawRunning && tNow - firstIdleAt >= idleGraceMs) break;
      }
    }

    if (!assistantText && tempConvId) {
      const rawLog = await readTranscriptImpl(tempConvId);
      assistantText = extractLastAssistantTextFromJsonl(rawLog);
    }

    if (!assistantText) {
      return {
        ok: false,
        error: nowFn() >= deadline ? '续写生成超时，请稍后重试或切回「极速」档' : '未能读取到模型生成的草稿内容，请重试',
      };
    }

    const items = parseSuggestResponse(assistantText, cleanMode);
    if (!items.length) {
      return { ok: false, error: '模型返回格式异常，未能解析出可用动作草稿，请重试' };
    }

    return {
      ok: true,
      mode: cleanMode,
      format: cleanFormat,
      modelTier: cleanTier,
      modelId,
      modelLabel: SUGGEST_MODEL_LABELS[cleanTier] || cleanTier,
      usedDraftHint: Boolean(cleanDraftHint),
      elapsedMs: Math.max(0, nowFn() - startedAt),
      items,
    };
  } catch (err) {
    if (localCtrl.signal.aborted || err?.message === 'ABORTED' || err?.name === 'AbortError') {
      return { ok: false, cancelled: true, error: '已取消本次生成' };
    }
    return { ok: false, error: safeShortError(err, '续写生成失败，请稍后重试') };
  } finally {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    if (activeController === localCtrl) activeController = null;
    if (tempConvId) {
      await deleteConversationSafeAsync(ls, tempConvId, fetchImpl, sleepImpl);
    } else if (createAttempted) {
      // Reconcile if CreateConversation succeeded server-side before timeout/abort dropped the response
      cleanupOrphanSuggestConversationsAsync(ls, { fetchImpl, sleepImpl, now: nowFn, reqTag }).catch(() => {});
    }
  }
}

/**
 * Lightweight, isolated ephemeral prompt runner for auxiliary helpers (e.g. Scene Visual Director).
 * Never interferes with active `/api/suggest` or `/api/rehearse` abort controllers, never pollutes
 * the main RP conversation cache, and automatically cleans up its temporary LS session.
 */
export async function runEphemeralFastPromptAsync(
  {
    prompt = '',
    title = '[RP视觉导演临时]',
    modelTier = 'fast',
    timeoutMs = 18000,
    signal = null,
  } = {},
  deps = {}
) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    return { ok: false, error: '空提示词', elapsedMs: 0 };
  }

  const ls = Object.hasOwn(deps, 'lsEnv') ? deps.lsEnv : getDefaultLsEnv();
  const fetchImpl = deps.fetchImpl || fetch;
  const sleepImpl = deps.sleepImpl || defaultSleep;
  const readTranscriptImpl = deps.readTranscriptImpl || defaultReadTempTranscript;
  const execAgyImpl = deps.execAgyImpl || defaultExecAgyCli;
  const nowFn = deps.now || (() => Date.now());
  const pollIntervalMs = Number.isFinite(deps.pollIntervalMs) ? deps.pollIntervalMs : POLL_INTERVAL_MS;
  const idleGraceMs = Number.isFinite(deps.idleGraceMs) ? deps.idleGraceMs : IDLE_GRACE_MS;

  const cleanTier = normalizeSuggestModelTier(modelTier);
  const modelId = SUGGEST_MODELS[cleanTier];
  const reqTag = `${SUGGEST_REQ_TAG_PREFIX}${randomUUID().slice(0, 12)}`;
  const boundedTimeoutMs = Math.max(6000, Math.min(45000, Number(timeoutMs) || 18000));

  const localCtrl = new AbortController();
  const onExternalAbort = () => localCtrl.abort();
  if (signal) {
    if (signal.aborted) localCtrl.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const startedAt = nowFn();
  if (!ls) {
    try {
      if (localCtrl.signal.aborted) {
        return { ok: false, cancelled: true, error: '已取消', elapsedMs: 0 };
      }
      const cliOut = await execAgyImpl({
        prompt: cleanPrompt,
        modelId,
        timeoutMs: boundedTimeoutMs,
        signal: localCtrl.signal,
      });
      if (localCtrl.signal.aborted) {
        return { ok: false, cancelled: true, error: '已取消', elapsedMs: Math.max(0, nowFn() - startedAt) };
      }
      const parsedCli = parseAgyCliJsonOutput(cliOut?.stdout || '');
      const status = typeof parsedCli?.status === 'string' ? parsedCli.status.toUpperCase() : '';
      const rawResp =
        typeof parsedCli?.response === 'string'
          ? parsedCli.response
          : typeof cliOut?.stdout === 'string' && !parsedCli
          ? cliOut.stdout
          : '';
      if (parsedCli && status && status !== 'SUCCESS') {
        return {
          ok: false,
          error: safeShortError(parsedCli?.error || parsedCli?.message, `临时推理失败 (${status})`),
          elapsedMs: Math.max(0, nowFn() - startedAt),
        };
      }
      const text = String(rawResp || '').trim();
      if (!text) {
        return { ok: false, error: '临时推理返回为空', elapsedMs: Math.max(0, nowFn() - startedAt) };
      }
      return {
        ok: true,
        backend: 'agy-cli',
        modelId,
        text,
        elapsedMs: Math.max(0, nowFn() - startedAt),
      };
    } catch (err) {
      return {
        ok: false,
        cancelled: Boolean(localCtrl.signal.aborted),
        error: safeShortError(err?.stderr || err?.message, '临时推理失败'),
        elapsedMs: Math.max(0, nowFn() - startedAt),
      };
    } finally {
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
  }

  cleanupOrphanSuggestConversationsAsync(ls, { fetchImpl, sleepImpl, now: nowFn }).catch(() => {});

  let tempConvId = '';
  let createAttempted = false;
  try {
    if (localCtrl.signal.aborted) {
      return { ok: false, cancelled: true, error: '已取消', elapsedMs: 0 };
    }
    const createCtrl = new AbortController();
    const createTid = setTimeout(() => createCtrl.abort(), Math.min(8000, boundedTimeoutMs));
    const linkAbort = () => createCtrl.abort();
    localCtrl.signal.addEventListener('abort', linkAbort, { once: true });
    let createRes;
    let createText = '';
    createAttempted = true;
    try {
      createRes = await fetchImpl(`http://${ls.addr}/product.v1.ConversationService/CreateConversation`, {
        method: 'POST',
        headers: lsHeaders(ls.csrf),
        body: JSON.stringify({
          title: String(title || '[RP视觉导演临时]').slice(0, 40),
          model: modelId,
          tags: [SUGGEST_EPHEMERAL_TAG, reqTag],
          prompt: [{ text: cleanPrompt }],
        }),
        signal: createCtrl.signal,
      });
      createText = await readBoundedTextAsync(createRes);
    } finally {
      clearTimeout(createTid);
      localCtrl.signal.removeEventListener('abort', linkAbort);
    }

    let createJson = null;
    try {
      createJson = createText ? JSON.parse(createText) : null;
    } catch {
      createJson = null;
    }
    if (!createRes.ok) {
      return {
        ok: false,
        error: safeShortError(createJson?.message || createText, `创建临时会话失败 (HTTP ${createRes.status})`),
        elapsedMs: Math.max(0, nowFn() - startedAt),
      };
    }

    const conv = createJson?.conversation || createJson;
    tempConvId = typeof conv?.id === 'string' ? conv.id : '';
    if (!CONV_ID_RE.test(tempConvId)) {
      return { ok: false, error: '宿主未返回有效的临时会话 ID', elapsedMs: Math.max(0, nowFn() - startedAt) };
    }

    const deadline = startedAt + boundedTimeoutMs;
    let sawRunning = false;
    let firstIdleAt = 0;
    let assistantText = '';

    while (nowFn() < deadline) {
      await sleepImpl(pollIntervalMs, localCtrl.signal);
      if (localCtrl.signal.aborted) {
        return { ok: false, cancelled: true, error: '已取消', elapsedMs: Math.max(0, nowFn() - startedAt) };
      }
      const pollCtrl = new AbortController();
      const pollTid = setTimeout(() => pollCtrl.abort(), 4000);
      const linkPollAbort = () => pollCtrl.abort();
      localCtrl.signal.addEventListener('abort', linkPollAbort, { once: true });
      let runState = '';
      try {
        const gRes = await fetchImpl(`http://${ls.addr}/product.v1.ConversationService/GetConversation`, {
          method: 'POST',
          headers: lsHeaders(ls.csrf),
          body: JSON.stringify({ conversationId: tempConvId }),
          signal: pollCtrl.signal,
        });
        if (gRes.ok) {
          const rawG = await readBoundedTextAsync(gRes);
          const gJson = rawG ? JSON.parse(rawG) : null;
          const gConv = gJson?.conversation || gJson;
          runState = typeof gConv?.state?.runState === 'string' ? gConv.state.runState : '';
        }
      } catch {
        if (localCtrl.signal.aborted) {
          return { ok: false, cancelled: true, error: '已取消', elapsedMs: Math.max(0, nowFn() - startedAt) };
        }
      } finally {
        clearTimeout(pollTid);
        localCtrl.signal.removeEventListener('abort', linkPollAbort);
      }

      if (runState === 'RUN_STATE_RUNNING') {
        sawRunning = true;
        firstIdleAt = 0;
        continue;
      }
      if (runState === 'RUN_STATE_IDLE') {
        const rawLog = await readTranscriptImpl(tempConvId);
        const extracted = extractLastAssistantTextFromJsonl(rawLog);
        if (extracted) {
          assistantText = extracted;
          break;
        }
        const tNow = nowFn();
        if (!firstIdleAt) firstIdleAt = tNow;
        if (sawRunning && tNow - firstIdleAt >= 1200) break;
        if (!sawRunning && tNow - firstIdleAt >= idleGraceMs) break;
      }
    }

    if (!assistantText && tempConvId) {
      const rawLog = await readTranscriptImpl(tempConvId);
      assistantText = extractLastAssistantTextFromJsonl(rawLog);
    }

    if (!assistantText) {
      return {
        ok: false,
        error: nowFn() >= deadline ? '临时推理超时' : '临时推理未返回内容',
        elapsedMs: Math.max(0, nowFn() - startedAt),
      };
    }

    return {
      ok: true,
      backend: 'ls',
      modelId,
      text: assistantText.trim(),
      elapsedMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    return {
      ok: false,
      cancelled: Boolean(localCtrl.signal.aborted),
      error: safeShortError(err, '临时推理失败'),
      elapsedMs: Math.max(0, nowFn() - startedAt),
    };
  } finally {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    if (tempConvId) {
      await deleteConversationSafeAsync(ls, tempConvId, fetchImpl, sleepImpl);
    } else if (createAttempted) {
      cleanupOrphanSuggestConversationsAsync(ls, { fetchImpl, sleepImpl, now: nowFn, reqTag }).catch(() => {});
    }
  }
}
