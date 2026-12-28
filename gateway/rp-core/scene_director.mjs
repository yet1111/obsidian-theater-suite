/**
 * Scene Visual Director & Real-Time Wardrobe Continuity Extractor
 * for RP Companion Scene Studio.
 *
 * Solves the 4 root causes of outfit/scene drift in image-edit models:
 * 1. Tracks clothing, hairstyle, makeup, and location changes chronologically across the
 *    recent 8-10 story turns so earlier wardrobe changes are never lost.
 * 2. Lets live session turns strictly supersede stale pre-save `moment.stopPoint` recaps.
 * 3. Uses a fast ephemeral zero-cost Antigravity Pro model (`gemini-4-hydrogen-low`) to distill
 *    verbose Chinese dialogue prose into a clean English visual continuity sheet.
 * 4. Always provides a deterministic zero-latency fallback extractor if the LLM pass is skipped,
 *    unavailable, or times out — scene generation is never blocked by the director pass.
 */

import { runEphemeralFastPromptAsync } from './suggest_engine.mjs';

export const DEFAULT_DIRECTOR_MAX_TURNS = 10;
export const DEFAULT_DIRECTOR_TIMEOUT_MS = 18000;

const MAX_TURN_EXCERPT_CHARS = 520;
const MAX_HISTORY_TOTAL_CHARS = 3800;
const MAX_FIELD_CHARS = 260;

const VISUAL_CONTINUITY_RE =
  /(?:穿(?:着|了|上|得)?|换(?:上|了|回|成|下)|脱(?:下|掉|了|去)|褪下|披(?:着|上|了)|裹(?:着|紧)|系(?:着|上)|套(?:着|上)|挽(?:起|着)|卷(?:起|着)|松开|解开|拎(?:着|起)|戴(?:着|上)|摘(?:下|掉)|西装|外套|大衣|风衣|羽绒服|夹克|马甲|衬衫|衬衣|真丝|针织|毛衣|开衫|卫衣|T恤|背心|吊带|连衣裙|半身裙|长裙|短裙|裙子|牛仔裤|西裤|长裤|短裤|休闲裤|运动裤|睡衣|睡裙|家居服|居家服|浴袍|浴巾|围裙|围巾|丝巾|领带|拖鞋|棉拖|高跟鞋|单鞋|运动鞋|皮鞋|靴子|袜子|丝袜|赤脚|光脚|燕麦色|米白|深灰|浅灰|藏蓝|酒红|墨绿|卡其|黑色|白色|杏色|卸妆|素颜|淡妆|口红|唇色|耳钉|耳环|项链|手表|腕表|手链|眼镜|黑框|头发|长发|短发|湿发|披发|散着|散落|盘起|盘发|马尾|丸子头|抓夹|玳瑁|发圈|发卡|刘海|碎发|半干|吹头发|擦头发|洗完澡|冲完澡|刚洗完|客厅|阳台|厨房|餐厅|卧室|玄关|沙发|餐桌|茶几|书桌|床边|窗边|窗台|办公室|会议室|电梯|车里|副驾|后座|大堂|楼下|街边|路灯|台灯|落地灯|暖光|冷光|夕阳|夜色|雨夜|下雨|霓虹|月光|晨光|微光|灯光|昏暗|昏黄)/;

const DIALOGUE_ONLY_RE = /^[「『"“][^「『"”]+[」』"”]$/;

function cleanInlineText(text, maxLen = MAX_FIELD_CHARS) {
  const s = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^>\s*/gm, '')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const safeCut = lastSpace > Math.floor(maxLen * 0.7) ? cut.slice(0, lastSpace).replace(/[,;:\s]+$/, '') : cut;
  return `${safeCut}…`;
}

function cleanBlockText(text, maxLen = MAX_TURN_EXCERPT_CHARS) {
  const s = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^>\s*/gm, '')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

/**
 * Normalize preceding story turns (oldest -> newest) for both LLM visual direction
 * and deterministic wardrobe/setting continuity extraction.
 */
export function normalizeRecentStoryTurns({
  recentMessages = [],
  prevText = '',
  maxTurns = DEFAULT_DIRECTOR_MAX_TURNS,
} = {}) {
  const cleanMax = Math.max(1, Math.min(16, Number(maxTurns) || DEFAULT_DIRECTOR_MAX_TURNS));
  const rawList = Array.isArray(recentMessages) ? recentMessages : [];
  const filtered = [];
  for (const m of rawList) {
    if (!m || typeof m !== 'object') continue;
    if (m.isOoc || m.kind === 'save') continue;
    const text = cleanBlockText(m.text || '', MAX_TURN_EXCERPT_CHARS);
    if (!text) continue;
    const role = m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : 'context';
    filtered.push({ role, text });
  }
  if (!filtered.length && typeof prevText === 'string' && prevText.trim()) {
    filtered.push({ role: 'context', text: cleanBlockText(prevText, MAX_TURN_EXCERPT_CHARS) });
  }
  const sliced = filtered.slice(-cleanMax);

  // Enforce total char budget favoring the most recent turns
  const kept = [];
  let total = 0;
  for (let i = sliced.length - 1; i >= 0; i--) {
    const item = sliced[i];
    const len = item.text.length;
    if (kept.length > 0 && total + len > MAX_HISTORY_TOTAL_CHARS) {
      const remain = MAX_HISTORY_TOTAL_CHARS - total;
      if (remain >= 160) {
        kept.unshift({ role: item.role, text: `…${item.text.slice(-remain)}` });
      }
      break;
    }
    kept.unshift(item);
    total += len;
  }
  return kept;
}

/**
 * Deterministic zero-latency wardrobe, hairstyle, and setting continuity extractor.
 * Scans recent turns + target text chronologically (oldest -> newest) so the newest
 * clothing/hair changes appear last and take precedence even without an LLM pass.
 */
export function extractRecentVisualContinuity({
  recentMessages = [],
  prevText = '',
  targetText = '',
  maxChars = 420,
} = {}) {
  const turns = normalizeRecentStoryTurns({ recentMessages, prevText, maxTurns: DEFAULT_DIRECTOR_MAX_TURNS });
  const sources = turns.map((t, idx) => ({
    label: `T-${turns.length - idx}`,
    text: t.text,
  }));
  const cleanTarget = cleanBlockText(targetText, 900);
  if (cleanTarget) {
    sources.push({ label: 'NOW', text: cleanTarget });
  }

  const hits = [];
  const seen = new Set();
  for (const src of sources) {
    const clauses = src.text
      .split(/(?<=[。！？!?；;\n])/)
      .map((c) => c.replace(/\s+/g, ' ').trim())
      .filter((c) => c.length >= 4);
    for (const clause of clauses) {
      if (DIALOGUE_ONLY_RE.test(clause)) continue;
      if (!VISUAL_CONTINUITY_RE.test(clause)) continue;
      const trimmed = clause.length > 92 ? `${clause.slice(0, 91)}…` : clause;
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      hits.push({ label: src.label, text: trimmed });
    }
  }

  if (!hits.length) return '';

  // Keep the most recent clues chronologically within maxChars
  const selected = [];
  let used = 0;
  for (let i = hits.length - 1; i >= 0; i--) {
    const line = `[${hits[i].label}] ${hits[i].text}`;
    if (selected.length > 0 && used + line.length + 1 > maxChars) break;
    selected.unshift(line);
    used += line.length + 1;
  }
  return selected.join('\n');
}

export function buildVisualDirectorPrompt({
  heroineName = '女主',
  playerName = '男主',
  supportingNames = [],
  subjects = null,
  projectTitle = '',
  moment = null,
  recentMessages = [],
  prevText = '',
  targetText = '',
  framing = 'duo',
  customNote = '',
} = {}) {
  const pName = subjects ? subjects.find(person => person.role === 'player')?.name || 'User'
    : String(playerName || '玩家').trim();
  const cast = subjects?.map(s => s.name) ?? (framing === 'scenery' ? [] :
    framing === 'heroine' ? [heroineName] : [heroineName,pName,...supportingNames]);
  const turns = normalizeRecentStoryTurns({ recentMessages, prevText, maxTurns: DEFAULT_DIRECTOR_MAX_TURNS });
  const hasLiveHistory = turns.length >= 2;
  const cleanTarget = cleanBlockText(targetText || moment?.lastTurnRaw || moment?.stopPoint || '', 1100);
  const cleanNote = cleanInlineText(customNote, 240);

  const lines = [
    'You are a strict Continuity Supervisor & Film Cinematography Director.',
    'Task: Read the Chinese interactive-novel transcript chronologically and output ONE compact JSON object describing ONLY what the camera lens sees at the exact TARGET MOMENT, for an image-edit model whose reference portrait(s) only provide facial identity.',
    '',
    'CRITICAL CONTINUITY RULES:',
    '1. REAL-TIME WARDROBE & HAIRSTYLE (HIGHEST PRIORITY): Track every outfit change, removed blazer/coat, slippers/barefoot swap, makeup removal, or hairstyle change (e.g., hair clipped up with a claw clip, damp hair after shower, loose strands) from oldest turn to TARGET MOMENT. Output ONLY the FINAL active outfit/hair/makeup at the exact TARGET MOMENT. Discard superseded earlier clothes completely.',
    '2. LIVE TURNS BEAT STALE SAVE RECAP: If the background save recap describes an older time/location/outfit (e.g., earlier at the office) that conflicts with newer chat turns (e.g., back at home in loungewear), IGNORE the stale recap clothing/location completely.',
    '3. REALISTIC FALLBACK ONLY IF UNSTATED: If clothing is not literally mentioned in any turn, infer ONLY minimal, realistic everyday attire strictly matching the current location, time of day, and season (e.g., cozy knitwear/homewear at home at night; NEVER assume a formal office suit unless currently at work).',
    '4. NO SPOKEN-ONLY HALLUCINATIONS: Do NOT depict objects or places merely mentioned in spoken dialogue if they are not physically visible in this room/moment.',
    !cast.length ? '5. Empty scenery. No people, all clothing and other character fields must be empty.'
      : '5. Show ONLY these people in this order: ' + cast.join(', ') + '. No one else, even if mentioned. ' +
        'JSON slots indicate order, never gender. heroineOutfitAndHair = ' + cast[0] +
        ', playerOutfitAndHair = ' + (cast[1] || 'empty') + ', otherCharacters = ' + (cast.slice(2).join(', ') || 'empty') + '.',
    cleanNote ? '6. Visual details (do not change the cast): ' + cleanNote : '',
    '',
    'OUTPUT FORMAT:',
    'Return ONLY a single raw JSON object (no markdown code fence, no explanation) with concise, vivid visual English values (<= 220 chars each):',
    '{"heroineOutfitAndHair":"...","playerOutfitAndHair":"...","otherCharacters":"...","actionAndExpression":"...","settingAndLighting":"...","propsAndDetails":"...","cameraAndComposition":"..."}',
    '',
    '--- STORY CONTEXT ---',
    projectTitle ? `Story: ${cleanInlineText(projectTitle, 80)}` : '',
    moment?.storyDate ? `Baseline date/time (may be superseded by newer turns): ${cleanInlineText(moment.storyDate, 80)}` : '',
    moment?.stopPoint
      ? `${hasLiveHistory ? 'Earlier save recap (LOWER priority than live turns below)' : 'Current recap/setting'}: ${cleanInlineText(moment.stopPoint, 240)}`
      : '',
  ].filter((x) => x !== '');

  if (turns.length) {
    lines.push('', '--- CHRONOLOGICAL PRECEDING TURNS (oldest -> newest) ---');
    turns.forEach((t, i) => {
      const speaker = t.role === 'user' ? pName : t.role === 'assistant' ? 'Narrator/Scene' : 'Context';
      lines.push(`[Turn ${i + 1} · ${speaker}] ${t.text}`);
    });
  }

  lines.push('', '--- TARGET MOMENT TO VISUALIZE (EXACT NOW) ---', cleanTarget || '(none)');
  return lines.join('\n');
}

export function parseVisualDirectorResponse(rawText, framing = 'duo') {
  const txt = String(rawText || '').trim();
  if (!txt) return null;

  const stripped = txt
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let obj = null;
  try {
    obj = JSON.parse(stripped);
  } catch {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        obj = JSON.parse(stripped.slice(start, end + 1));
      } catch {
        obj = null;
      }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const pick = (keys, maxLen = MAX_FIELD_CHARS) => {
    for (const k of keys) {
      if (typeof obj[k] === 'string' && obj[k].trim()) {
        return cleanInlineText(obj[k], maxLen);
      }
    }
    return '';
  };

  const heroineOutfitAndHair =
    framing === 'scenery' ? '' : pick(['heroineOutfitAndHair', 'heroineOutfit', 'femaleOutfit']);
  const playerOutfitAndHair =
    framing === 'duo' ? pick(['playerOutfitAndHair', 'playerOutfit', 'maleOutfit']) : '';
  const otherCharacters =
    framing === 'duo' ? pick(['otherCharacters', 'supportingCharacters', 'otherPeople', 'thirdPerson']) : '';
  const actionAndExpression = pick(['actionAndExpression', 'poseAndExpression', 'action', 'pose']);
  const settingAndLighting = pick(['settingAndLighting', 'setting', 'environmentAndLighting']);
  const propsAndDetails = pick(['propsAndDetails', 'props', 'details'], 220);
  const cameraAndComposition = pick(['cameraAndComposition', 'camera', 'composition'], 220);

  const signalCount = [heroineOutfitAndHair, actionAndExpression, settingAndLighting].filter(Boolean).length;
  if (signalCount === 0) return null;

  return {
    heroineOutfitAndHair,
    playerOutfitAndHair,
    otherCharacters,
    actionAndExpression,
    settingAndLighting,
    propsAndDetails,
    cameraAndComposition,
  };
}

/**
 * Run the fast ephemeral Visual Director pass. Never throws; returns `{ ok: false }`
 * cleanly on timeout or error so image generation always degrades gracefully.
 */
export async function directSceneVisualBriefAsync(
  {
    heroineName = '女主',
    playerName = '男主',
    supportingNames = [],
    subjects = null,
    projectTitle = '',
    moment = null,
    recentMessages = [],
    prevText = '',
    targetText = '',
    framing = 'duo',
    customNote = '',
    timeoutMs = DEFAULT_DIRECTOR_TIMEOUT_MS,
    signal = null,
  } = {},
  deps = {}
) {
  const cleanTarget = String(targetText || moment?.lastTurnRaw || moment?.stopPoint || '').trim();
  if (!cleanTarget && !String(customNote || '').trim()) {
    return { ok: false, brief: null, backend: '', elapsedMs: 0, error: '无剧情内容' };
  }

  const prompt = buildVisualDirectorPrompt({
    heroineName,
    playerName,
    supportingNames,
    subjects,
    projectTitle,
    moment,
    recentMessages,
    prevText,
    targetText: cleanTarget,
    framing,
    customNote,
  });

  const runPromptImpl = deps.runPromptImpl || runEphemeralFastPromptAsync;
  try {
    const res = await runPromptImpl(
      {
        prompt,
        title: '[RP剧照视觉导演]',
        modelTier: 'fast',
        timeoutMs: Math.max(6000, Math.min(30000, Number(timeoutMs) || DEFAULT_DIRECTOR_TIMEOUT_MS)),
        signal,
      },
      deps.runnerDeps || {}
    );
    if (!res?.ok || !res?.text) {
      return {
        ok: false,
        brief: null,
        backend: res?.backend || '',
        elapsedMs: Number(res?.elapsedMs) || 0,
        error: res?.error || '视觉导演未返回结果',
      };
    }
    const brief = parseVisualDirectorResponse(res.text, framing);
    if (!brief) {
      return {
        ok: false,
        brief: null,
        backend: res.backend || '',
        elapsedMs: Number(res.elapsedMs) || 0,
        error: '视觉导演输出解析失败',
      };
    }
    return {
      ok: true,
      brief,
      backend: res.backend || '',
      elapsedMs: Number(res.elapsedMs) || 0,
    };
  } catch (err) {
    return {
      ok: false,
      brief: null,
      backend: '',
      elapsedMs: 0,
      error: err?.message || '视觉导演异常',
    };
  }
}
