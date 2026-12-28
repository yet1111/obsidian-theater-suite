/**
 * Pure read-only local loader for Antigravity interactive fiction (RP) projects.
 * Zero network calls, zero file mutations, zero token cost.
 */

import { createHash } from 'node:crypto';
import { portraitName } from './scene_cast.mjs';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getPluginDataDir,
  getProjectSharedPrefs,
  loadTrustedSessions,
  syncTrustedSessions,
  updateProjectSharedPrefs,
} from './theater_store.mjs';
import {
  clearSavedToProjectRef,
  getImageRelayPublicStatus,
  listProjectScenes,
  parseSceneRef,
  resolveSafeSceneImagePath,
} from './image_engine.mjs';
import worldbookService from '../services/worldbook-service.cjs';

const { indexMaxStage, parseStageInt } = worldbookService;

const GEMINI_DIR = process.env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini');
const DEFAULT_SCRATCH = join(GEMINI_DIR, 'antigravity', 'scratch');
const BRAIN_DIR = join(GEMINI_DIR, 'antigravity', 'brain');
const MOBILE_APP_SID_RE = /^app_[a-f0-9]{6,32}$/i;
const MOBILE_FORK_SID_RE = /^app_f_[0-9a-f]{10}$/;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB safety cap for local portrait reads
const MAX_TRANSCRIPT_HEALTH_BYTES = 8 * 1024 * 1024;
const MAX_TRANSCRIPT_STORY_BYTES = 16 * 1024 * 1024;
const CONV_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

const STAGE_META = [
  { stage: 0, short: '初见', name: '初见生客期' },
  { stage: 1, short: '脸熟', name: '认得脸熟客期' },
  { stage: 2, short: '破冰', name: '破冰熟客期' },
  { stage: 3, short: '拉扯', name: '卸客套拉扯期' },
  { stage: 4, short: '交心', name: '慎重交心期' },
  { stage: 5, short: '融圈', name: '融圈见家长期' },
  { stage: 6, short: '启盒', name: '启盒谈婚论嫁期' },
  { stage: 7, short: '成家', name: '领证细水长流期' },
];

// Cap auto-expanded timeline stages so card-import sentinel max_stage=99 does not render 100 steps.
const MAX_AUTO_STAGE_TIMELINE = 24;

function stageMetaFor(stage) {
  return STAGE_META[stage] || { stage, short: `S${stage}`, name: `Stage ${stage}` };
}

const FP_LABELS = {
  undiscussed: '未讨论',
  discussing: '讨论中',
  agreed: '双方已同意备孕',
  deferred: '暂缓 / 顺其自然',
  pregnant: '已确认怀孕',
};

function shortHash(text, len = 12) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, len);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function safeStat(filePath) {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

function safeRealpath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return '';
  }
}

function isInsideDir(parentReal, targetReal, allowEqual = false) {
  if (!parentReal || !targetReal) return false;
  const rel = relative(parentReal, targetReal);
  if (rel === '') return allowEqual;
  return (
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

function toPosixRel(parentReal, targetReal) {
  return relative(parentReal, targetReal).split(sep).join('/');
}

function safeReadText(filePath, maxBytes = 512 * 1024) {
  let fd = -1;
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK || 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return '';
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(64 * 1024, Math.max(4096, st.size || 4096)));
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return '';
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf-8');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function safeReadJson(filePath, fallback = null) {
  const raw = safeReadText(filePath);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function uriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  try {
    if (uri.startsWith('file://')) return fileURLToPath(uri);
    return resolve(uri);
  } catch {
    return '';
  }
}

function isRpProjectDir(dirPath) {
  if (!dirPath) return false;
  const st = safeStat(dirPath);
  if (!st || !st.isDirectory()) return false;
  const hasGemini = Boolean(safeStat(join(dirPath, 'GEMINI.md'))?.isFile());
  const hasRecord = Boolean(safeStat(join(dirPath, '剧情记录.md'))?.isFile());
  const hasState = Boolean(safeStat(join(dirPath, '关系状态.json'))?.isFile());
  return hasGemini && (hasRecord || hasState);
}

export function discoverProjects(workspaceUris = [], extraRoots = null) {
  const seen = new Set();
  const projects = [];

  const addCandidate = (dirPath, isWorkspace = false) => {
    const realAbs = safeRealpath(resolve(dirPath));
    if (!realAbs || seen.has(realAbs) || !isRpProjectDir(realAbs)) return;
    seen.add(realAbs);
    const stRec = safeStat(join(realAbs, '剧情记录.md'));
    const stState = safeStat(join(realAbs, '关系状态.json'));
    const rawState = safeReadJson(join(realAbs, '关系状态.json'), null);
    const state = isPlainObject(rawState) ? rawState : null;
    const mtime = Math.max(stRec?.mtimeMs || 0, stState?.mtimeMs || 0);
    projects.push({
      id: shortHash(realAbs, 12),
      name: basename(realAbs),
      path: realAbs,
      isWorkspace,
      hasRichState: Boolean(state),
      stage: state && typeof state.stage === 'number' && Number.isFinite(state.stage) ? state.stage : null,
      version: state?.state_version ?? null,
      storyDate: typeof state?.story_date === 'string' ? state.story_date : '',
      mtime,
    });
  };

  for (const uri of Array.isArray(workspaceUris) ? workspaceUris : []) {
    const p = uriToPath(uri);
    if (p) addCandidate(p, true);
  }

  const scanRoots = Array.isArray(extraRoots) ? extraRoots : [DEFAULT_SCRATCH];
  for (const rootDir of scanRoots) {
    if (!rootDir || !existsSync(rootDir)) continue;
    try {
      for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          addCandidate(join(rootDir, entry.name), false);
        }
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  projects.sort((a, b) => {
    if (a.isWorkspace !== b.isWorkspace) return a.isWorkspace ? -1 : 1;
    if (a.hasRichState !== b.hasRichState) return a.hasRichState ? -1 : 1;
    return b.mtime - a.mtime;
  });

  return projects;
}

function parseMarkdownSections(mdText) {
  const lines = mdText.split(/\r?\n/);
  const meta = { title: '', version: null, headerNote: '' };
  const sections = {};
  let currentKey = '_top';
  sections[currentKey] = [];

  for (const line of lines) {
    if (!meta.title && line.startsWith('# ')) {
      meta.title = line.slice(2).trim();
      continue;
    }
    const vm = line.match(/状态版本[：:]\s*v(\d+)/i);
    if (vm && meta.version === null) {
      meta.version = Number(vm[1]);
      meta.headerNote = line.trim();
      continue;
    }
    const hm = line.match(/^##\s+(.+)$/);
    if (hm) {
      currentKey = hm[1].trim();
      sections[currentKey] = [];
      continue;
    }
    sections[currentKey].push(line);
  }

  const joined = {};
  for (const [k, arr] of Object.entries(sections)) {
    joined[k] = arr.join('\n').trim();
  }
  return { meta, sections: joined };
}

function pickSection(sections, keywords) {
  for (const [k, v] of Object.entries(sections)) {
    if (keywords.some((kw) => k.includes(kw))) return v;
  }
  return '';
}

function parseBulletItems(text) {
  if (!text) return [];
  return text
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter(Boolean)
    .map((ln) => ln.replace(/^(?:[-*•]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean);
}

function parseLastTurn(sectionText) {
  if (!sectionText) return { playerLine: '', heroineExcerpt: '', rawHeroineExcerpt: '' };
  const lines = sectionText.split(/\r?\n/);
  let playerLine = '';
  const excerptLines = [];
  const rawExcerptLines = [];
  for (const raw of lines) {
    const ln = raw.trim();
    if (!ln) {
      if (rawExcerptLines.length > 0 && rawExcerptLines[rawExcerptLines.length - 1] !== '') {
        rawExcerptLines.push('');
      }
      continue;
    }
    if (!playerLine && /原文(?:[（(][^）)]*[）)])?[：:]/.test(ln)) {
      playerLine = ln.replace(/^.*?原文(?:[（(][^）)]*[）)])?[：:]\s*/, '').trim();
      continue;
    }
    if (/末轮.*切片/.test(ln) || (/^女主/.test(ln) && /切片/.test(ln))) continue;
    rawExcerptLines.push(ln);
    excerptLines.push(ln.replace(/^>\s*/, '').replace(/^\*+|\*+$/g, ''));
  }
  return {
    playerLine,
    heroineExcerpt: excerptLines.join('\n').trim(),
    rawHeroineExcerpt: rawExcerptLines.filter(Boolean).join('\n\n').trim(),
  };
}

export function classifyPortrait(filename) {
  const base = basename(filename, extname(filename));
  const group = base.startsWith('剧照') ? '剧情剧照'
    : /双人|合影|合照|多人|群像|全家福/.test(base) ? '双人合影' : portraitName(filename) || '其他';

  const parts = base.split('_');
  const title = parts.length >= 3 ? parts.slice(2).join(' · ') : base;
  return { group, title };
}

function scanGallery(projectReal, projectId, registerGalleryFile) {
  const galleryReal = safeRealpath(join(projectReal, '人设图'));
  if (!galleryReal || !isInsideDir(projectReal, galleryReal)) return [];
  const dirStat = safeStat(galleryReal);
  if (!dirStat || !dirStat.isDirectory()) return [];

  const items = [];
  try {
    for (const entry of readdirSync(galleryReal, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name.includes('/') || entry.name.includes('\\')) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!IMAGE_EXTS.has(ext)) continue;
      const targetReal = safeRealpath(join(galleryReal, entry.name));
      if (!targetReal || !isInsideDir(galleryReal, targetReal)) continue;
      const st = safeStat(targetReal);
      if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) continue;

      const relPath = toPosixRel(projectReal, targetReal);
      const uri = pathToFileURL(targetReal).href;
      if (registerGalleryFile) registerGalleryFile(relPath, uri);

      const { group, title } = classifyPortrait(entry.name);
      const ver = `${Math.round(st.mtimeMs)}-${st.size}`;
      items.push({
        filename: entry.name,
        relPath,
        group,
        title,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        url: `/api/image?project=${encodeURIComponent(projectId)}&file=${encodeURIComponent(entry.name)}&v=${encodeURIComponent(ver)}`,
        fileUri: uri,
      });
    }
  } catch {
    return [];
  }

  const order = { '双人合影': 0, '其他': 2, '剧情剧照': 3 };
  items.sort((a, b) => {
    const oa = order[a.group] ?? 1;
    const ob = order[b.group] ?? 1;
    if (oa !== ob) return oa - ob;
    return a.filename.localeCompare(b.filename, 'zh-CN');
  });
  return items;
}

function loadHookCache(projectReal, conversationId) {
  const cacheDir = safeRealpath(join(projectReal, '.agents', '.cache'));
  if (!cacheDir || !isInsideDir(projectReal, cacheDir)) {
    return { activeConv: null, isExactConv: false, turnCount: 0, injectedTurns: {}, cacheFileMtime: 0 };
  }

  const candidates = [];
  const exactKeys = new Set();
  if (conversationId && /^[a-zA-Z0-9_-]{4,80}$/.test(conversationId)) {
    const convHash = createHash('sha256').update(conversationId).digest('hex');
    for (const key of [convHash, conversationId]) {
      const exact = safeRealpath(join(cacheDir, `${key}.json`));
      if (exact && isInsideDir(cacheDir, exact)) {
        const st = safeStat(exact);
        if (st?.isFile()) {
          exactKeys.add(key);
          candidates.push({ id: conversationId, path: exact, mtime: st.mtimeMs || 0, exact: true });
          break;
        }
      }
    }
  }

  try {
    for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.json')) continue;
      const fp = safeRealpath(join(cacheDir, entry.name));
      if (!fp || !isInsideDir(cacheDir, fp)) continue;
      const st = safeStat(fp);
      if (!st?.isFile()) continue;
      const cid = entry.name.slice(0, -5);
      if (exactKeys.has(cid)) continue;
      candidates.push({ id: cid, path: fp, mtime: st.mtimeMs || 0, exact: false });
    }
  } catch {
    // ignore
  }

  candidates.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    return b.mtime - a.mtime;
  });

  const picked = candidates[0];
  if (!picked) {
    return { activeConv: null, isExactConv: false, turnCount: 0, injectedTurns: {}, cacheFileMtime: 0 };
  }
  const raw = safeReadJson(picked.path, {});
  const data = isPlainObject(raw) ? raw : {};
  return {
    activeConv: picked.id,
    isExactConv: picked.exact,
    turnCount: Number(data.turn_counter ?? data.turn_count ?? data.turns ?? 0),
    injectedTurns: isPlainObject(data.injected_turns) ? data.injected_turns : {},
    cacheFileMtime: picked.mtime,
  };
}

function readProjectSafeFile(projectReal, relPath, maxBytes = 512 * 1024) {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0') || isAbsolute(relPath)) {
    return '';
  }
  const targetReal = safeRealpath(resolve(projectReal, relPath));
  if (!targetReal || !isInsideDir(projectReal, targetReal)) return '';
  return safeReadText(targetReal, maxBytes);
}

function readProjectSafeJson(projectReal, relPath, fallback = null) {
  const raw = readProjectSafeFile(projectReal, relPath);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function isValidConvId(id) {
  return typeof id === 'string' && CONV_ID_RE.test(id);
}

function isValidMobileAppSessionId(id) {
  return typeof id === 'string' && (MOBILE_APP_SID_RE.test(id) || MOBILE_FORK_SID_RE.test(id));
}

function formatMobileHHMM(ms) {
  const d = new Date(Number(ms) || Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Pure read-only bridge to "指尖剧场" Android app sessions stored in AntigravityPhone/app-sessions.json.
 * Lets Desktop RP Companion view mobile streaming chapters and lets suggest/rehearse/scene use live mobile context.
 */
export function loadMobileAppSessions(projectId, projectReal, state = process.env.AGY_STATE_DIR || resolve(import.meta.dirname, '..')) {
  const file = process.env.ZHIJIAN_APP_SESSIONS_FILE || join(state, 'app-sessions.json');
  const failed = error => ({ list: [], byId: new Map(), complete: false, error });
  let fd;
  try {
    const lst = lstatSync(file, { throwIfNoEntry: false });
    if (!lst) return failed('missing');
    if (!lst.isFile()) return failed('invalid_file');
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) return failed('invalid_file');
    if (st.size > 16 * 1024 * 1024) return failed('oversize');
    const raw = JSON.parse(readFileSync(fd, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) {
      return failed('invalid_store');
    }
    const list = [];
    const byId = new Map();
    let error = '';
    for (const [id, s] of Object.entries(raw.sessions)) {
      if (!s || s.id !== id || !isValidMobileAppSessionId(id) || !Array.isArray(s.messages)) {
        error = 'invalid_entry';
        continue;
      }
      const matchId = projectId && s.projectId === projectId;
      const matchPath = projectReal && s.projectPath && safeRealpath(s.projectPath) === projectReal;
      if (!matchId && !matchPath) continue;
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      const mtimeMs = Number(s.updatedAt || s.createdAt || 0);
      const turns = Math.floor(msgs.length / 2);
      const entry = {
        convId: s.id,
        source: 'mobile_app',
        isMobileApp: true,
        isExactConv: false,
        mtimeMs,
        sizeBytes: msgs.reduce((sum, m) => sum + String(m?.text || '').length, 0),
        isFull: true,
        hasTranscript: msgs.length > 0,
        isRunning: false,
        archived: Boolean(s.archived),
        title: typeof s.title === 'string' ? s.title.trim() : '',
        antigravityProjectId: '',
        turns,
        label: mtimeMs ? formatSessionLabel(mtimeMs) : '手机新局',
      };
      list.push(entry);
      byId.set(s.id, { entry, raw: s, messages: msgs });
    }
    list.sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      return (b.mtimeMs || 0) - (a.mtimeMs || 0);
    });
    return { list: list.slice(0, 12), byId, complete: !error, error, truncated: list.length > 12 };
  } catch (err) {
    return failed(err instanceof SyntaxError ? 'invalid_json' : 'read_failed');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function resolveSafeTranscriptPath(conversationId, preferFull = false) {
  if (!isValidConvId(conversationId)) return null;
  const brainReal = safeRealpath(BRAIN_DIR);
  if (!brainReal) return null;

  // Bind logs strictly to THIS specific conversation directory (block cross-session symlink escapes)
  const convCandidate = join(brainReal, conversationId);
  let convLst;
  try {
    convLst = lstatSync(convCandidate);
  } catch {
    return null;
  }
  if (convLst.isSymbolicLink() || !convLst.isDirectory()) return null;
  const convDirReal = safeRealpath(convCandidate);
  if (!convDirReal || !isInsideDir(brainReal, convDirReal)) return null;

  const logsReal = safeRealpath(join(convDirReal, '.system_generated', 'logs'));
  if (!logsReal || !isInsideDir(convDirReal, logsReal)) return null;

  const candidates = preferFull ? ['transcript_full.jsonl', 'transcript.jsonl'] : ['transcript.jsonl'];
  for (const name of candidates) {
    const fileCandidate = join(logsReal, name);
    try {
      const fLst = lstatSync(fileCandidate);
      if (fLst.isSymbolicLink() || !fLst.isFile()) continue;
    } catch {
      continue;
    }
    const targetReal = safeRealpath(fileCandidate);
    if (!targetReal || !isInsideDir(logsReal, targetReal)) continue;
    const st = safeStat(targetReal);
    if (st?.isFile()) {
      return { path: targetReal, size: st.size, mtimeMs: st.mtimeMs, isFull: name === 'transcript_full.jsonl' };
    }
  }
  return null;
}

function parseIsoMs(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

function formatLocalHm(raw) {
  const ms = parseIsoMs(raw);
  if (ms === null) return '';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function extractUserRequestText(raw) {
  if (typeof raw !== 'string') return '';
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  let text = m ? m[1] : raw;
  text = text
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .trim();
  return text;
}

function isOocUserInput(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/^(?:\(\(|（（|【OOC】|\[ooc\]|OOC\b|\/)/i.test(t)) return true;
  if (/^(?:同步)?(?:存档|归档|读档)$/i.test(t)) return true;
  return false;
}

function isSaveCommandInput(text) {
  const t = String(text || '').trim();
  return /^(?:(?:\(\(|（（)\s*(?:同步)?(?:存档|归档)\s*(?:\)\)|））)|(?:同步)?(?:存档|归档))$/i.test(t);
}

function isSaveReportChunk(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 2400) return false;
  // Never fold genuine narrative quote blocks or bold quoted dialogue
  if (/^>\s*\S/m.test(t) || /\*\*["“「][^*\n]{2,}["”」]\*\*/.test(t)) return false;
  const hasArchiveFileLink = /file:\/\/\/[^\s)]*(?:剧情记录\.md|关系状态\.json|配角记忆\.json)/.test(t);
  if (hasArchiveFileLink) return true;
  const hasSaveHead = /^(?:已存档至|刚刚已完成最新进度归档|当前存档已是最新|已完成.*(?:存档|归档)|同步存档完成)/i.test(t);
  const hasSaveStructure = /三份(?:存档|文件)|状态版本|校验通过|无缝继续|剧情记录\.md|关系状态\.json|\bv\d+\b/i.test(t);
  return hasSaveHead && hasSaveStructure;
}

function isAssistantStoryProse(text) {
  const t = String(text || '').trim();
  if (t.length < 60) return false;
  if (isSaveReportChunk(t)) return false;
  // Narrative quote blocks (`> *...*` / `> ...`) or bold quoted dialogue (`**"..."**`)
  const hasNarBlock = /^>\s*\S/m.test(t);
  const hasBoldDlg = /\*\*["“「][^*\n]{2,}["”」]\*\*/.test(t);
  return hasNarBlock || hasBoldDlg;
}

function extractSaveSummary(text) {
  const t = String(text || '').trim();
  const vm = t.match(/`?v(\d+)`?/i);
  const ver = vm ? `v${vm[1]}` : '';
  if (/暂无新增剧情|已是最新|保持在最新/.test(t)) {
    return ver ? `存档已是最新 · ${ver}` : '存档已是最新';
  }
  if (/失败|错误|未能/.test(t)) {
    return '存档提醒（点开查看）';
  }
  return ver ? `已同步存档 · ${ver}` : '已同步最新存档';
}

// Host Language Server authoritative trajectory + ConversationService cache (4s TTL)
let hostTrajCache = { ts: 0, fileMtime: 0, sessions: null };
const HOST_TRAJ_TTL_MS = 4000;

export function invalidateHostTrajCache() {
  hostTrajCache = { ts: 0, fileMtime: 0, sessions: null };
}

function getTrustedMirrorMtime() {
  try {
    return statSync(join(getPluginDataDir(), 'trusted_sessions.json')).mtimeMs || 0;
  } catch {
    return 0;
  }
}

function getLsEnv() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  return addr && csrf ? { addr, csrf } : null;
}

export async function queryHostTrajectoriesAsync(forbiddenProjectRoots = [], force = false) {
  const now = Date.now();
  const ls = getLsEnv();
  const mirrorMtime = ls ? 0 : getTrustedMirrorMtime();
  if (
    !force &&
    hostTrajCache.sessions &&
    now - hostTrajCache.ts < HOST_TRAJ_TTL_MS &&
    (ls || mirrorMtime === hostTrajCache.fileMtime)
  ) {
    return hostTrajCache.sessions;
  }
  if (ls) {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 1800);
    try {
      const [trajRes, listRes] = await Promise.all([
        fetch(`http://${ls.addr}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': ls.csrf },
          body: '{}',
          signal: ctrl.signal,
        }),
        fetch(`http://${ls.addr}/product.v1.ConversationService/ListConversations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': ls.csrf,
          },
          body: JSON.stringify({ pageSize: 100, includeArchived: true }),
          signal: ctrl.signal,
        }).catch(() => null),
      ]);

      const convById = new Map();
      if (listRes && listRes.ok) {
        try {
          const listJson = await listRes.json();
          for (const c of Array.isArray(listJson?.conversations) ? listJson.conversations : []) {
            if (!c || !isValidConvId(c.id)) continue;
            const cTags = Array.isArray(c?.metadata?.tags) ? c.metadata.tags : [];
            if (cTags.includes('rp-companion-suggest-ephemeral')) continue;
            convById.set(c.id, c);
          }
        } catch {
          // ignore list parse failure
        }
      }

      if (trajRes.ok) {
        const json = await trajRes.json();
        const summaries = json?.trajectorySummaries;
        if (isPlainObject(summaries)) {
          const map = {};
          const entries = [];
          const projectIdToWorkspaces = new Map();
          for (const [cid, info] of Object.entries(summaries)) {
            if (!isValidConvId(cid) || !isPlainObject(info)) continue;
            const rawWs = Array.isArray(info.workspaces) ? info.workspaces : [];
            const wsPaths = [];
            for (const w of rawWs) {
              const u =
                typeof w === 'string'
                  ? w
                  : w?.workspaceFolderAbsoluteUri || w?.gitRootAbsoluteUri || w?.uri || w?.path || '';
              const p = uriToPath(u);
              const real = p ? safeRealpath(p) : null;
              if (real) wsPaths.push(real);
            }
            if (!wsPaths.length) continue;
            const uniqueWs = Array.from(new Set(wsPaths));
            const conv = convById.get(cid);
            const rawProjId = typeof conv?.metadata?.projectId === 'string' ? conv.metadata.projectId.trim() : '';
            const agyProjectId = rawProjId && rawProjId !== 'outside-of-project' ? rawProjId : '';
            if (agyProjectId && !projectIdToWorkspaces.has(agyProjectId)) {
              projectIdToWorkspaces.set(agyProjectId, uniqueWs);
            }
            const title = typeof conv?.annotations?.title === 'string' ? conv.annotations.title.trim().slice(0, 120) : '';
            const archived = Boolean(conv?.annotations?.archived);
            const runState = typeof conv?.state?.runState === 'string' ? conv.state.runState : '';
            const rec = {
              convId: cid,
              workspaces: uniqueWs,
              projectId: agyProjectId,
              title,
              archived,
              summary: typeof info.summary === 'string' ? info.summary.slice(0, 120) : '',
              status:
                runState === 'RUN_STATE_RUNNING'
                  ? 'CASCADE_RUN_STATUS_RUNNING'
                  : typeof info.status === 'string'
                  ? info.status
                  : '',
              lastModifiedMs: Math.max(
                parseIsoMs(info.lastModifiedTime) || 0,
                parseIsoMs(info.createdTime) || 0,
                parseIsoMs(conv?.state?.updateTime) || 0,
                parseIsoMs(conv?.metadata?.createTime) || 0,
                parseIsoMs(conv?.createTime) || 0
              ),
            };
            map[cid] = rec;
            entries.push(rec);
          }
          // Also include brand-new blank conversations from ListConversations (0 turns -> not yet in trajectorySummaries)
          for (const [cid, conv] of convById.entries()) {
            if (map[cid]) continue;
            const rawProjId = typeof conv?.metadata?.projectId === 'string' ? conv.metadata.projectId.trim() : '';
            const agyProjectId = rawProjId && rawProjId !== 'outside-of-project' ? rawProjId : '';
            const wsPaths = agyProjectId ? projectIdToWorkspaces.get(agyProjectId) : null;
            if (!wsPaths || !wsPaths.length) continue;
            const title = typeof conv?.annotations?.title === 'string' ? conv.annotations.title.trim().slice(0, 120) : '';
            const archived = Boolean(conv?.annotations?.archived);
            const runState = typeof conv?.state?.runState === 'string' ? conv.state.runState : '';
            const ts = Math.max(
              parseIsoMs(conv?.state?.updateTime) || 0,
              parseIsoMs(conv?.metadata?.createTime) || 0,
              parseIsoMs(conv?.createTime) || 0
            );
            const rec = {
              convId: cid,
              workspaces: wsPaths,
              projectId: agyProjectId,
              title,
              archived,
              summary: '',
              status: runState === 'RUN_STATE_RUNNING' ? 'CASCADE_RUN_STATUS_RUNNING' : '',
              lastModifiedMs: ts || now,
            };
            map[cid] = rec;
            entries.push(rec);
          }
          syncTrustedSessions(entries, forbiddenProjectRoots);
          hostTrajCache = { ts: now, fileMtime: getTrustedMirrorMtime(), sessions: map };
          return map;
        }
      }
    } catch {
      // fallback to plugin-owned trusted_sessions.json mirror
    } finally {
      clearTimeout(tid);
    }
  }

  const mirrored = loadTrustedSessions(forbiddenProjectRoots);
  hostTrajCache = { ts: now, fileMtime: getTrustedMirrorMtime(), sessions: mirrored };
  return mirrored;
}

export async function verifyLiveHostOwnershipAsync(projectPath, targetConvId = '') {
  const ls = getLsEnv();
  if (!ls) return { ok: false, error: '当前未连接到 Antigravity 本地服务，无法实时核验会话归属' };
  const projectReal = safeRealpath(projectPath);
  if (!projectReal) return { ok: false, error: '无效项目路径' };

  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 3000);
  try {
    const [trajRes, listRes] = await Promise.all([
      fetch(`http://${ls.addr}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': ls.csrf },
        body: '{}',
        signal: ctrl.signal,
      }),
      fetch(`http://${ls.addr}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': ls.csrf,
        },
        body: JSON.stringify({ pageSize: 100, includeArchived: true }),
        signal: ctrl.signal,
      }),
    ]);
    if (!trajRes.ok || !listRes.ok) {
      return { ok: false, error: '宿主实时会话验证接口暂时不可用，已拒绝写操作' };
    }
    const trajJson = await trajRes.json();
    const listJson = await listRes.json();
    const summaries = trajJson?.trajectorySummaries;
    if (!isPlainObject(summaries)) {
      return { ok: false, error: '宿主返回轨迹结构异常，已拒绝写操作' };
    }
    const convById = new Map();
    const ingestConvPage = (pageJson) => {
      for (const c of Array.isArray(pageJson?.conversations) ? pageJson.conversations : []) {
        if (c && isValidConvId(c.id)) convById.set(c.id, c);
      }
    };
    ingestConvPage(listJson);
    let nextPageToken = typeof listJson?.nextPageToken === 'string' ? listJson.nextPageToken : '';
    for (let page = 1; page < 5 && nextPageToken && (!targetConvId || !convById.has(targetConvId)); page += 1) {
      const moreRes = await fetch(`http://${ls.addr}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': ls.csrf,
        },
        body: JSON.stringify({ pageSize: 100, includeArchived: true, pageToken: nextPageToken }),
        signal: ctrl.signal,
      }).catch(() => null);
      if (!moreRes || !moreRes.ok) break;
      const moreJson = await moreRes.json().catch(() => null);
      ingestConvPage(moreJson);
      nextPageToken = typeof moreJson?.nextPageToken === 'string' ? moreJson.nextPageToken : '';
    }

    let agyProjectId = '';
    let ownsTarget = false;
    for (const [cid, info] of Object.entries(summaries)) {
      if (!isValidConvId(cid) || !isPlainObject(info)) continue;
      const rawWs = Array.isArray(info.workspaces) ? info.workspaces : [];
      const matches = rawWs.some((w) => {
        const u =
          typeof w === 'string'
            ? w
            : w?.workspaceFolderAbsoluteUri || w?.gitRootAbsoluteUri || w?.uri || w?.path || '';
        const p = uriToPath(u);
        const real = p ? safeRealpath(p) : null;
        return Boolean(real && real === projectReal);
      });
      if (!matches) continue;
      const conv = convById.get(cid);
      const rawPid = typeof conv?.metadata?.projectId === 'string' ? conv.metadata.projectId.trim() : '';
      if (!agyProjectId && rawPid && rawPid !== 'outside-of-project') {
        agyProjectId = rawPid;
      }
      if (targetConvId && cid === targetConvId) {
        ownsTarget = true;
      }
    }

    // Also allow matching by ConversationService projectId when trajectory was older/archived
    if (targetConvId && !ownsTarget && agyProjectId) {
      const targetConv = convById.get(targetConvId);
      const tPid = typeof targetConv?.metadata?.projectId === 'string' ? targetConv.metadata.projectId.trim() : '';
      if (tPid && tPid === agyProjectId) ownsTarget = true;
    }

    if (targetConvId && !ownsTarget) {
      return { ok: false, error: '实时核验失败：该会话不属于当前小说项目' };
    }
    return { ok: true, agyProjectId, ownsTarget };
  } catch {
    return { ok: false, error: '实时核验超时或失败，为防误改已拒绝操作' };
  } finally {
    clearTimeout(tid);
  }
}

export async function createHostConversationAsync({ projectId, title = '', promptText = '', model = '' } = {}) {
  const ls = getLsEnv();
  if (!ls) return { ok: false, error: '当前未连接到 Antigravity 本地服务' };
  const pid = typeof projectId === 'string' ? projectId.trim() : '';
  if (!pid || pid === 'outside-of-project' || !/^[a-zA-Z0-9_-]{6,80}$/.test(pid)) {
    return { ok: false, error: '未能定位该小说对应的 Antigravity 项目 ID，请先在工作区打开一次该项目对话' };
  }
  const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 100) : '';
  const cleanPrompt = typeof promptText === 'string' ? promptText.trim().slice(0, 2000) : '';
  const cleanModel = typeof model === 'string' ? model.trim().slice(0, 80) : '';

  const body = { projectId: pid };
  if (cleanTitle) body.title = cleanTitle;
  if (cleanModel) body.model = cleanModel;
  if (cleanPrompt) body.prompt = [{ text: cleanPrompt }];

  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`http://${ls.addr}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': ls.csrf,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      return { ok: false, error: json?.message || text.slice(0, 120) || `HTTP ${res.status}` };
    }
    const conv = json?.conversation || json;
    const convId = typeof conv?.id === 'string' ? conv.id : '';
    if (!isValidConvId(convId)) {
      return { ok: false, error: '宿主未返回有效的新会话 ID' };
    }
    invalidateHostTrajCache();
    return { ok: true, conversationId: convId, title: cleanTitle || conv?.annotations?.title || '', projectId: pid };
  } catch (err) {
    return { ok: false, error: err?.message || '新建会话失败' };
  } finally {
    clearTimeout(tid);
  }
}

export async function updateHostConversationAsync({ conversationId, title, archived } = {}) {
  const ls = getLsEnv();
  if (!ls) return { ok: false, error: '当前未连接到 Antigravity 本地服务' };
  if (!isValidConvId(conversationId)) return { ok: false, error: '无效会话 ID' };

  const annotations = {};
  if (typeof title === 'string') {
    const t = title.trim().slice(0, 100);
    if (!t) return { ok: false, error: '章节标题不能为空' };
    annotations.title = t;
  }
  if (typeof archived === 'boolean') {
    annotations.archived = archived;
  }
  if (!Object.keys(annotations).length) {
    return { ok: false, error: '未提供要更新的字段' };
  }

  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(`http://${ls.addr}/product.v1.ConversationService/UpdateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': ls.csrf,
      },
      body: JSON.stringify({ conversationId, annotations }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      return { ok: false, error: json?.message || text.slice(0, 120) || `HTTP ${res.status}` };
    }
    invalidateHostTrajCache();
    return { ok: true, conversation: json?.conversation || json };
  } catch (err) {
    return { ok: false, error: err?.message || '更新会话失败' };
  } finally {
    clearTimeout(tid);
  }
}

function formatSessionLabel(mtimeMs) {
  if (!mtimeMs) return '';
  const d = new Date(mtimeMs);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

/**
 * Discovers ONLY host-verified conversations belonging to `projectReal`.
 * Verification sources (NEVER trusts project-directory `.agents/.cache` filenames
 * or client-supplied `workspaces`):
 *   1. Host-verified `hostVerifiedWorkspaces` for `conversationId` (from LS `getConversationMetadata`)
 *   2. Host-verified `trustedSessionsMap` (from LS `GetAllCascadeTrajectories` / plugin-owned mirror)
 */
export function discoverProjectSessions(...args) {
  return desktopInventory(...args).sessions;
}

function desktopInventory(
  projectReal,
  conversationId = '',
  hostVerifiedWorkspaces = null,
  trustedSessionsMap = null,
  requestedSessionId = ''
) {
  const reqCid = isValidConvId(conversationId) ? conversationId : '';
  const keepSid = isValidConvId(requestedSessionId) ? requestedSessionId : '';
  const byId = new Map();

  const hostMatchesProject = Boolean(
    reqCid &&
      Array.isArray(hostVerifiedWorkspaces) &&
      hostVerifiedWorkspaces.some((wsPath) => {
        const wsReal = safeRealpath(wsPath);
        return Boolean(wsReal && wsReal === projectReal);
      })
  );

  if (reqCid && hostMatchesProject) {
    const info = resolveSafeTranscriptPath(reqCid, true);
    byId.set(reqCid, {
      convId: reqCid,
      isExactConv: true,
      mtimeMs: info?.mtimeMs || Date.now(),
      sizeBytes: info?.size || 0,
      isFull: Boolean(info?.isFull),
      hasTranscript: Boolean(info),
      isRunning: false,
      archived: false,
      title: '',
      antigravityProjectId: '',
      label: info ? formatSessionLabel(info.mtimeMs) : '当前会话',
    });
  }

  const trusted =
    trustedSessionsMap && typeof trustedSessionsMap === 'object'
      ? trustedSessionsMap
      : loadTrustedSessions([projectReal]);

  for (const [cid, meta] of Object.entries(trusted)) {
    if (!isValidConvId(cid) || !meta || typeof meta !== 'object') continue;
    const wsList = Array.isArray(meta.workspaces) ? meta.workspaces : [];
    const matches = wsList.some((wsPath) => {
      const wsReal = safeRealpath(wsPath);
      return Boolean(wsReal && wsReal === projectReal);
    });
    if (!matches) continue;
    const info = resolveSafeTranscriptPath(cid, true);
    const isArchived = Boolean(meta.archived);
    // Keep brand-new blank unarchived sessions (and explicitly requested sessions) even before their first turn creates transcript.jsonl.
    if (!info && cid !== reqCid && cid !== keepSid) {
      if (isArchived) continue;
      const brainDirStat = safeStat(join(BRAIN_DIR, cid));
      const hasMetaIdentity = Boolean((typeof meta.projectId === 'string' && meta.projectId.trim()) || (typeof meta.title === 'string' && meta.title.trim()));
      if (!brainDirStat?.isDirectory() && !hasMetaIdentity) continue;
    }
    const existing = byId.get(cid);
    const brainDirMtime = !info ? safeStat(join(BRAIN_DIR, cid))?.mtimeMs || 0 : 0;
    const mtimeMs = Math.max(info?.mtimeMs || 0, Number(meta.lastModifiedMs || 0), brainDirMtime);
    byId.set(cid, {
      convId: cid,
      isExactConv: Boolean(existing?.isExactConv || (reqCid && cid === reqCid)),
      mtimeMs,
      sizeBytes: info?.size || 0,
      isFull: Boolean(info?.isFull),
      hasTranscript: Boolean(info),
      isRunning: meta.status === 'CASCADE_RUN_STATUS_RUNNING',
      archived: isArchived,
      title: typeof meta.title === 'string' ? meta.title.trim() : '',
      antigravityProjectId: typeof meta.projectId === 'string' ? meta.projectId.trim() : '',
      label: mtimeMs ? formatSessionLabel(mtimeMs) : existing?.label || '空白新窗',
    });
  }

  const list = Array.from(byId.values());
  list.sort((a, b) => {
    if (a.isExactConv !== b.isExactConv) return a.isExactConv ? -1 : 1;
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    return (b.mtimeMs || 0) - (a.mtimeMs || 0);
  });
  const sessions = list.slice(0, 20);
  if (keepSid && byId.has(keepSid) && !sessions.includes(byId.get(keepSid))) sessions[sessions.length - 1] = byId.get(keepSid);
  return { sessions, totalDesktopSessions: list.length, sessionsTruncated: list.length > sessions.length };
}

/**
 * Strictly authorizes which conversation ID a project may inspect.
 * NEVER trusts client-supplied `workspaces` or untrusted project cache filenames.
 */
function resolveProjectConv(
  projectReal,
  conversationId,
  hostVerifiedWorkspaces = null,
  sessions = null,
  trustedSessionsMap = null
) {
  const reqCid = isValidConvId(conversationId) ? conversationId : '';
  const verifiedList = Array.isArray(sessions)
    ? sessions
    : discoverProjectSessions(projectReal, conversationId, hostVerifiedWorkspaces, trustedSessionsMap);

  if (reqCid) {
    const exact = verifiedList.find((s) => s.convId === reqCid);
    if (exact) return { convId: exact.convId, isExactConv: true };
  }
  if (verifiedList.length > 0) {
    return { convId: verifiedList[0].convId, isExactConv: verifiedList[0].isExactConv };
  }
  return { convId: '', isExactConv: false };
}

function detectRolesAndAvatars(project, projectReal, gallery, sharedPref, scenes) {
  const parts = String(project?.name || '').split(/[-－_·]/).map((s) => s.trim()).filter(Boolean);
  const guessedHeroine = parts.length >= 2 ? parts[parts.length - 1] : '';

  const portraits = gallery.filter(g => /\.(png|jpe?g|webp)$/i.test(g.filename) &&
    g.group !== '双人合影' && g.group !== '剧情剧照');
  const owner = image => image
    ? portraitName(image.filename, sharedPref?.imageLabels?.[image.filename], project.title || project.name)
    : '';
  const namedPortrait = name => name && portraits.find(g => owner(g) === name);
  const selectedName = file => {
    const id = parseSceneRef(file);
    if (!id) return owner(portraits.find(g => g.filename === file));
    const subjects = scenes.find(scene => scene.id === id)?.subjects;
    if (!Array.isArray(subjects) || subjects.length !== 1) return '';
    const name = subjects[0]?.name;
    return typeof name === 'string' && name.length <= 32 ? name.trim() : '';
  };
  // 已确认的主角身份优先。头像仍按用户选择显示，只在身份未知时才用它推断姓名。
  let nativePlayer = '';
  try {
    const entries = readdirSync(projectReal);
    for (const fname of entries) {
      const m = fname.match(/^([^/\\_·\s]{1,16})_人设\.md$/);
      if (!m) continue;
      const cand = m[1].trim();
      if (!cand || cand === '男主' || cand === '女主' || cand === '玩家' || cand === guessedHeroine) continue;
      if (safeStat(join(projectReal, fname))?.isFile()) { nativePlayer = cand; break; }
    }
  } catch {}
  const playerName = nativePlayer || selectedName(sharedPref?.playerAvatar) || '我';
  const defaultPlayerAvatar = namedPortrait(playerName) || null;
  const solo = portraits.filter(g => owner(g) && owner(g) !== playerName);
  const singleOwner = new Set(solo.map(owner)).size === 1 ? owner(solo[0]) : '';
  const titleLead = guessedHeroine !== playerName && namedPortrait(guessedHeroine) ? guessedHeroine : '';
  const heroineName = titleLead || selectedName(sharedPref?.heroineAvatar) ||
    singleOwner || guessedHeroine || '她';
  const defaultHeroineAvatar = namedPortrait(heroineName) || null;

  const pickByName = (fname, fallback) => {
    if (fname) {
      const hit = gallery.find((g) => g.filename === fname);
      if (hit) return hit;
      const sid = parseSceneRef(fname);
      if (sid && project?.id && resolveSafeSceneImagePath(project.id, sid, [projectReal])) {
        return { filename: fname, group: '剧情剧照', title: '剧情剧照', isScene: true, sceneId: sid };
      }
    }
    return fallback;
  };

  const heroineAvatar = pickByName(sharedPref?.heroineAvatar, defaultHeroineAvatar);
  const playerAvatar = pickByName(sharedPref?.playerAvatar, defaultPlayerAvatar);
  const bgImage = pickByName(sharedPref?.bgImage, gallery.find((g) => g.group === '双人合影') || heroineAvatar);
  const mobileBgImage = sharedPref?.mobileBgImage ? pickByName(sharedPref.mobileBgImage, null) : null;

  return {
    heroineName,
    playerName,
    defaultHeroineAvatar,
    defaultPlayerAvatar,
    heroineAvatar,
    playerAvatar,
    bgImage,
    mobileBgImage,
  };
}

// Bounded LRU cache of parsed theater transcripts (avoids re-parsing unchanged multi-MB JSONL every poll)
const PARSED_THEATER_CACHE = new Map();
const MAX_PARSED_THEATER_CACHE = 4;

function parseTheaterTranscriptCached(fileInfo) {
  const cacheKey = `${fileInfo.path}|${Math.round(fileInfo.mtimeMs)}|${fileInfo.size}`;
  if (PARSED_THEATER_CACHE.has(cacheKey)) {
    const hit = PARSED_THEATER_CACHE.get(cacheKey);
    // Refresh LRU order
    PARSED_THEATER_CACHE.delete(cacheKey);
    PARSED_THEATER_CACHE.set(cacheKey, hit);
    return hit;
  }

  const messages = [];
  let totalTurns = 0;
  let lastPendingStartMs = null;

  const raw = safeReadText(fileInfo.path, MAX_TRANSCRIPT_STORY_BYTES);
  if (raw) {
    let curTurn = null;
    const flushTurn = () => {
      if (!curTurn) return;
      if (curTurn.userText) {
        messages.push({
          id: `u-${curTurn.turn}`,
          turn: curTurn.turn,
          role: 'user',
          isOoc: curTurn.isOoc,
          time: curTurn.time,
          tsMs: curTurn.startMs,
          text: curTurn.userText,
        });
      }
      if (curTurn.proseParts.length > 0) {
        const isSaveCmd = isSaveCommandInput(curTurn.userText);
        if (isSaveCmd) {
          const prose = curTurn.proseParts.join('\n\n').trim();
          if (prose) {
            messages.push({
              id: `a-${curTurn.turn}`,
              turn: curTurn.turn,
              role: 'assistant',
              isOoc: true,
              kind: 'save',
              saveSummary: extractSaveSummary(prose),
              time: curTurn.replyTime || curTurn.time,
              tsMs: curTurn.replyMs ?? curTurn.startMs,
              text: prose,
            });
          }
        } else {
          // Separate any trailing archive-confirmation chunk from story prose in the same turn
          const storyChunks = [];
          const saveChunks = [];
          for (const part of curTurn.proseParts) {
            if (isSaveReportChunk(part)) saveChunks.push(part);
            else storyChunks.push(part);
          }
          const storyText = storyChunks.join('\n\n').trim();
          if (storyText) {
            const replyIsOoc = curTurn.isOoc && !isAssistantStoryProse(storyText);
            messages.push({
              id: `a-${curTurn.turn}`,
              turn: curTurn.turn,
              role: 'assistant',
              isOoc: replyIsOoc,
              time: curTurn.replyTime || curTurn.time,
              tsMs: curTurn.replyMs ?? curTurn.startMs,
              text: storyText,
            });
          }
          const saveText = saveChunks.join('\n\n').trim();
          if (saveText) {
            messages.push({
              id: storyText ? `a-${curTurn.turn}-save` : `a-${curTurn.turn}`,
              turn: curTurn.turn,
              role: 'assistant',
              isOoc: true,
              kind: 'save',
              saveSummary: extractSaveSummary(saveText),
              time: curTurn.replyTime || curTurn.time,
              tsMs: curTurn.replyMs ?? curTurn.startMs,
              text: saveText,
            });
          }
        }
      }
    };

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isPlainObject(obj)) continue;

      if (obj.type === 'USER_INPUT') {
        flushTurn();
        totalTurns += 1;
        const uText = extractUserRequestText(typeof obj.content === 'string' ? obj.content : '');
        curTurn = {
          turn: totalTurns,
          time: formatLocalHm(obj.created_at),
          replyTime: '',
          startMs: parseIsoMs(obj.created_at),
          replyMs: null,
          userText: uText,
          isOoc: isOocUserInput(uText),
          proseParts: [],
          completed: false,
        };
      } else if (obj.type === 'PLANNER_RESPONSE' && curTurn) {
        const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
        if (hasTools) continue;
        if (typeof obj.content === 'string') {
          const cleaned = obj.content
            .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
            .trim();
          if (cleaned) {
            curTurn.proseParts.push(cleaned);
            curTurn.replyTime = formatLocalHm(obj.created_at) || curTurn.time;
            curTurn.replyMs = parseIsoMs(obj.created_at) ?? curTurn.replyMs;
            curTurn.completed = true;
          }
        }
      }
    }

    if (curTurn && !curTurn.completed && curTurn.startMs !== null) {
      lastPendingStartMs = curTurn.startMs;
    }
    flushTurn();
  }

  const parsed = { messages, totalTurns, lastPendingStartMs };
  PARSED_THEATER_CACHE.set(cacheKey, parsed);
  while (PARSED_THEATER_CACHE.size > MAX_PARSED_THEATER_CACHE) {
    const oldest = PARSED_THEATER_CACHE.keys().next().value;
    PARSED_THEATER_CACHE.delete(oldest);
  }
  return parsed;
}

const BLIND_SPOT_RE = /(不知|不清楚|尚未|没告诉|未见过|不认识|隐瞒|还没说|未公开|保密)/;

export function extractStoryEchoes({ arrangements = [], stopPoint = '', unlockedFacts = [], messages = [], resolvedEchoIds = [] } = {}) {
  const resolvedSet = new Set(Array.isArray(resolvedEchoIds) ? resolvedEchoIds : []);
  const out = [];
  const seenKeys = new Set();

  const makeEchoId = (source, text) =>
    `echo_${shortHash(`${source}:${String(text || '').replace(/\s+/g, '')}`, 10)}`;

  const cleanSnippet = (s, maxLen = 96) => {
    const t = String(s || '')
      .replace(/^#+\s*/gm, '')
      .replace(/^[>\-*•]+\s*/gm, '')
      .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    return t.length > maxLen ? `${t.slice(0, maxLen - 1)}…` : t;
  };

  const addItem = ({ kind, sourceLabel, text, promptHint }) => {
    const detail = cleanSnippet(text, 110);
    if (detail.length < 4) return;
    const normKey = detail.replace(/[，。！？、；：“”‘’（）()\s]/g, '').slice(0, 26);
    if (!normKey || seenKeys.has(normKey)) return;
    seenKeys.add(normKey);
    const id = makeEchoId(sourceLabel, normKey);
    const title = detail.length > 26 ? `${detail.slice(0, 25)}…` : detail;
    out.push({
      id,
      kind,
      title,
      detail,
      sourceLabel,
      promptHint: cleanSnippet(promptHint || `提起「${title.replace(/…$/, '')}」`, 80),
      resolved: resolvedSet.has(id),
    });
  };

  // 1. Explicit active arrangements from 剧情记录.md
  for (const item of Array.isArray(arrangements) ? arrangements.slice(0, 6) : []) {
    addItem({
      kind: 'arrangement',
      sourceLabel: '有效安排',
      text: item,
      promptHint: `顺口提起「${cleanSnippet(item, 22)}」的安排`,
    });
  }

  // 2. Promise / milestone / open-thread cues in recent unlocked facts (strictly skip blind spots to prevent spoilers)
  const PROMISE_RE = /(约定|约好|答应|回程|回来后|再约|见面|求婚|戒指|机票|请假|吃饭|认脸|欠款|待|准备|补齐|收拾|行李)/;
  const facts = Array.isArray(unlockedFacts) ? unlockedFacts.slice(-5) : [];
  for (const fact of facts) {
    if (typeof fact !== 'string') continue;
    for (const seg of fact.split(/[；;。！？\n]+/)) {
      const s = seg.trim();
      if (s.length < 8 || BLIND_SPOT_RE.test(s) || !PROMISE_RE.test(s)) continue;
      const isItem = /(戒指|香水|棉拖|铁皮|船票|铅笔|冲锋衣|避孕套|行李)/.test(s);
      addItem({
        kind: isItem ? 'item' : 'promise',
        sourceLabel: isItem ? '关键物件' : '约定伏笔',
        text: s,
        promptHint: isItem ? `自然带出「${cleanSnippet(s, 20)}」` : `顺势接上「${cleanSnippet(s, 22)}」`,
      });
      if (out.length >= 10) break;
    }
    if (out.length >= 10) break;
  }

  // 3. Unresolved questions or promises from the most recent story turns
  const recentStory = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && !m.isOoc && m.kind !== 'save' && typeof m.text === 'string')
    .slice(-6);
  const THREAD_RE = /(回头|下周|明天|晚上|改天|记得|别忘|到时候|说好了|问你|要不要|什么馅)/;
  for (const m of recentStory.reverse()) {
    for (const seg of m.text.split(/[。！？\n]+/)) {
      const s = cleanSnippet(seg, 88);
      if (s.length < 8 || !THREAD_RE.test(s)) continue;
      addItem({
        kind: 'open_thread',
        sourceLabel: m.role === 'user' ? '你的话头' : '她的话头',
        text: s,
        promptHint: `回应刚才那句「${cleanSnippet(s, 20)}」`,
      });
      if (out.length >= 12) break;
    }
    if (out.length >= 12) break;
  }

  if (!out.length && stopPoint) {
    addItem({
      kind: 'open_thread',
      sourceLabel: '当前停点',
      text: stopPoint,
      promptHint: `承接「${cleanSnippet(stopPoint, 22)}」`,
    });
  }

  out.sort((a, b) => Number(a.resolved) - Number(b.resolved));
  return out.slice(0, 12);
}

export function extractKnowledgeBoundaries({
  state = null,
  actorsMem = null,
  heroineName = '她',
  playerName = '我',
  relationSummary = '',
} = {}) {
  const cleanLine = (s, maxLen = 120) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > maxLen ? `${t.slice(0, maxLen - 1)}…` : t;
  };

  const heroineKnown = [];
  const heroineBlindSpots = [];
  const rawFacts = Array.isArray(state?.unlocked_facts) ? state.unlocked_facts : [];
  for (const f of rawFacts.slice(-6)) {
    if (typeof f !== 'string' || !f.trim()) continue;
    const parts = f.split(/[；;。]+/).map((x) => x.trim()).filter(Boolean);
    const knownParts = [];
    for (const p of parts) {
      if (BLIND_SPOT_RE.test(p)) {
        heroineBlindSpots.push(cleanLine(p, 110));
      } else {
        knownParts.push(p);
      }
    }
    if (knownParts.length) {
      heroineKnown.push(cleanLine(knownParts.join('；'), 130));
    }
  }

  const actors = [];
  if (isPlainObject(actorsMem?.actors)) {
    for (const [roster, info] of Object.entries(actorsMem.actors)) {
      if (!isPlainObject(info)) continue;
      const name = typeof info.name === 'string' && info.name.trim() ? info.name.trim().slice(0, 24) : String(roster).slice(0, 24);
      let knowsPartner = null;
      let knowsLabel = '已知情';
      for (const [k, v] of Object.entries(info)) {
        if (k.startsWith('knows_') && typeof v === 'boolean') {
          knowsPartner = v;
          knowsLabel = v ? '已知晓/认识' : '尚未正式认识';
          break;
        }
      }
      const knownFacts = [];
      const blindSpots = [];
      for (const kf of Array.isArray(info.known_facts) ? info.known_facts : []) {
        if (typeof kf !== 'string' || !kf.trim()) continue;
        if (BLIND_SPOT_RE.test(kf)) {
          blindSpots.push(cleanLine(kf, 120));
        } else {
          knownFacts.push(cleanLine(kf, 110));
        }
      }
      const impKey = Object.keys(info).find((k) => k.startsWith('impression_'));
      const impression = impKey && typeof info[impKey] === 'string' ? cleanLine(info[impKey], 110) : '';
      const lastInteraction =
        typeof info.last_interaction === 'string' ? cleanLine(info.last_interaction, 96) : '';
      actors.push({
        roster: String(roster).slice(0, 40),
        name,
        knowsPartner,
        knowsLabel,
        knownSummary: knownFacts.slice(-3),
        blindSpots: blindSpots.slice(0, 3),
        impression,
        lastInteraction,
      });
      if (actors.length >= 8) break;
    }
  }

  return {
    heroineName: String(heroineName || '她').slice(0, 24),
    playerName: String(playerName || '我').slice(0, 24),
    heroineKnown: heroineKnown.slice(-4),
    heroineBlindSpots: Array.from(new Set(heroineBlindSpots)).slice(0, 4),
    actors,
    sharedSummary: cleanLine(relationSummary, 240),
  };
}

function buildSuggestedChapterTitle(projectName, storyDate, stageNum, stageLabel) {
  const parts = [];
  if (storyDate) parts.push(storyDate);
  if (stageNum !== null && stageNum !== undefined) {
    const shortLabel = String(stageLabel || STAGE_META[stageNum]?.name || '')
      .replace(/[（(][\s\S]*$/, '')
      .replace(/^(?:Stage\s*\d+|S\d+)\s*[·\-:：]?\s*/i, '')
      .trim();
    parts.push(shortLabel ? `S${stageNum} ${shortLabel}` : `S${stageNum}`);
  }
  if (!parts.length) {
    const now = new Date();
    parts.push(
      `${projectName || '互动小说'} ${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`
    );
  }
  return parts.join(' · ').slice(0, 60);
}

// Bounded LRU cache for lightweight session health analytics (zero reparsing when transcript unchanged)
const HEALTH_CACHE = new Map();
const MAX_HEALTH_CACHE = 4;

function getSessionHealthCached(convId, isExactConv) {
  if (!isValidConvId(convId)) return null;
  const fi = resolveSafeTranscriptPath(convId, false);
  if (!fi) return null;
  const key = `${fi.path}|${Math.round(fi.mtimeMs)}|${fi.size}|${isExactConv ? 1 : 0}`;
  if (HEALTH_CACHE.has(key)) {
    const hit = HEALTH_CACHE.get(key);
    HEALTH_CACHE.delete(key);
    HEALTH_CACHE.set(key, hit);
    return hit;
  }
  const analyzed = analyzeSessionTranscript(convId, isExactConv);
  const h = analyzed?.health
    ? {
        turns: analyzed.health.turns,
        storyTurns: analyzed.health.storyTurns,
        totalContextTokens: analyzed.health.totalContextTokens,
        cacheHitRatePct: analyzed.health.cacheHitRatePct,
        cacheDrops: analyzed.health.cacheDrops,
        hasCheckpoint: analyzed.health.hasCheckpoint,
        advice: analyzed.health.advice,
      }
    : null;
  HEALTH_CACHE.set(key, h);
  while (HEALTH_CACHE.size > MAX_HEALTH_CACHE) {
    const oldest = HEALTH_CACHE.keys().next().value;
    HEALTH_CACHE.delete(oldest);
  }
  return h;
}

export function loadTheaterState(project, conversationId = '', hostVerifiedWorkspaces = null, opts = {}) {
  const projectReal = safeRealpath(project.path) || resolve(project.path);
  const gallery = scanGallery(projectReal, project.id, null);
  const galleryRev = shortHash(
    gallery.map((g) => `${g.filename}:${g.sizeBytes}:${Math.round(g.mtimeMs)}`).join('|'),
    12
  );
  const {
    pref: sharedPref,
    revision: sharedPrefsRevision,
    sig: sharedPrefsSig,
    visualSig: sharedPrefsVisualSig,
  } = getProjectSharedPrefs(project.id, [projectReal]);
  const scenesState = listProjectScenes(project.id, [projectReal]);
  const roles = detectRolesAndAvatars(project, projectReal, gallery, sharedPref, scenesState.scenes);

  const recordText = readProjectSafeFile(projectReal, '剧情记录.md');
  const parsedRec = parseMarkdownSections(recordText);
  const rawState = readProjectSafeJson(projectReal, '关系状态.json', null);
  const state = isPlainObject(rawState) ? rawState : null;
  const rawActors = readProjectSafeJson(projectReal, '角色智能体/配角记忆.json', null);
  const actorsMem = isPlainObject(rawActors) ? rawActors : null;

  const trustedMap = opts?.trustedSessions || null;
  const rawReqSid = typeof opts?.sessionId === 'string' ? opts.sessionId.trim() : '';
  const reqSid = isValidConvId(rawReqSid) || isValidMobileAppSessionId(rawReqSid) ? rawReqSid : '';
  const desktop = desktopInventory(projectReal, conversationId, hostVerifiedWorkspaces, trustedMap, reqSid);
  const desktopSessions = desktop.sessions;
  const mobileBridge = loadMobileAppSessions(project.id, projectReal, opts?.state);
  const allSessions = [...desktopSessions, ...mobileBridge.list]
    .sort((a, b) => {
      if (a.isExactConv !== b.isExactConv) return a.isExactConv ? -1 : 1;
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      return (b.mtimeMs || 0) - (a.mtimeMs || 0);
    });
  const antigravityProjectId = desktopSessions.find((s) => s.antigravityProjectId)?.antigravityProjectId || '';

  // Resolve explicit sessionId against the full un-truncated project-verified set (never silently fall back!)
  let picked = null;
  if (rawReqSid) {
    picked = reqSid
      ? allSessions.find((s) => s.convId === reqSid) || mobileBridge.byId.get(reqSid)?.entry || null
      : null;
  } else {
    // 1. Honor exact active desktop conversation when user is inside that project workspace
    const exactDesktop = desktopSessions.find((s) => s.isExactConv);
    if (exactDesktop) {
      picked = allSessions.find((s) => s.convId === exactDesktop.convId) || exactDesktop;
    }
    // 2. Otherwise prefer the top-ranked unarchived session (running > newest mtime) that has messages
    //    across BOTH mobile & desktop so "指尖剧场" chapters auto-sync without manual dropdown switching.
    if (!picked) {
      const unarchivedWithMsgs = allSessions.find((s) => !s.archived && s.hasTranscript);
      if (unarchivedWithMsgs) {
        picked = unarchivedWithMsgs;
      } else if (allSessions.length > 0) {
        picked = allSessions[0];
      } else {
        const resolved = resolveProjectConv(projectReal, conversationId, hostVerifiedWorkspaces, desktopSessions, trustedMap);
        if (resolved.convId) {
          picked = allSessions.find((s) => s.convId === resolved.convId) || null;
        } else if (mobileBridge.list.length > 0) {
          picked = mobileBridge.list[0];
        }
      }
    }
  }
  const sessions = allSessions.slice(0, 26);
  if (picked && !sessions.some((s) => s.convId === picked.convId)) {
    sessions.push(picked);
  }

  const limit = Math.max(10, Math.min(500, Math.round(Number(opts?.limit) || 80)));
  let allMessages = [];
  let totalTurns = 0;
  let isGenerating = false;
  let fileSig = 'none';
  let tooLarge = false;

  if (picked?.isMobileApp) {
    const mobileRec = mobileBridge.byId.get(picked.convId);
    const rawMsgs = mobileRec?.messages || [];
    allMessages = rawMsgs
      .filter((m) => m && typeof m.text === 'string' && m.text.trim())
      .map((m, idx) => ({
        id: typeof m.id === 'string' && m.id ? m.id : `mob_${idx}`,
        role: m.role === 'user' ? 'user' : 'assistant',
        text: m.text,
        time: formatMobileHHMM(m.tsMs),
        tsMs: Number(m.tsMs) || 0,
        isOoc: Boolean(m.isOoc),
        kind: typeof m.kind === 'string' ? m.kind : '',
        saveSummary: '',
      }));
    totalTurns = Math.floor(allMessages.length / 2);
    fileSig = `mobile:${picked.convId}:${Math.round(picked.mtimeMs || 0)}:${allMessages.length}`;
  } else if (picked?.convId) {
    const fileInfo = resolveSafeTranscriptPath(picked.convId, true);
    if (fileInfo) {
      fileSig = `${picked.convId}:${fileInfo.isFull ? 1 : 0}:${Math.round(fileInfo.mtimeMs)}:${fileInfo.size}`;
      if (fileInfo.size > MAX_TRANSCRIPT_STORY_BYTES) {
        tooLarge = true;
      } else {
        const parsed = parseTheaterTranscriptCached(fileInfo);
        allMessages = parsed.messages;
        totalTurns = parsed.totalTurns;
        if (picked.isRunning) {
          isGenerating = true;
        } else if (parsed.lastPendingStartMs !== null) {
          const ageMs = Date.now() - parsed.lastPendingStartMs;
          if (ageMs >= -5000 && ageMs <= 180000) isGenerating = true;
        }
      }
    }
  }

  const totalMessages = allMessages.length;
  const windowStart = Math.max(0, totalMessages - limit);
  const messages = windowStart > 0 ? allMessages.slice(windowStart) : allMessages;
  const hasMore = windowStart > 0;

  const versionVal =
    state && typeof state.state_version === 'number' && Number.isFinite(state.state_version)
      ? state.state_version
      : parsedRec.meta.version ?? null;
  const stageVal = state && typeof state.stage === 'number' ? state.stage : null;
  const storyDateVal = typeof state?.story_date === 'string' ? state.story_date : '';
  const stageLabelVal = typeof state?.stage_label === 'string' ? state.stage_label : '';

  const rawStop =
    pickSection(parsedRec.sections, ['停点', '当前进度', '现状']) ||
    (typeof state?.recent_summary === 'string' ? state.recent_summary : '');
  const cleanStop = String(rawStop || '')
    .replace(/^#+\s*/gm, '')
    .replace(/^[>\-*•]+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 520);
  const nextArrangements = parseBulletItems(pickSection(parsedRec.sections, ['安排', '待办', '约定']))
    .slice(0, 6)
    .map((ln) => ln.replace(/\s+/g, ' ').trim().slice(0, 180))
    .filter(Boolean);
  const relationSummary = String(pickSection(parsedRec.sections, ['关系', '知情']) || '')
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 700);
  const historyLines = parseBulletItems(pickSection(parsedRec.sections, ['历史', '里程碑', '回顾']))
    .slice(-8)
    .map((ln) => ln.replace(/\s+/g, ' ').trim().slice(0, 240))
    .filter(Boolean);
  const parsedLastTurn = parseLastTurn(pickSection(parsedRec.sections, ['末条', '最后']));
  const lastTurnRaw = (parsedLastTurn.rawHeroineExcerpt || '').slice(0, 2400);
  const lastTurnPlayer = (parsedLastTurn.playerLine || '').slice(0, 240);
  const cast = [];
  if (isPlainObject(actorsMem?.actors)) {
    for (const [roster, info] of Object.entries(actorsMem.actors)) {
      if (!isPlainObject(info)) continue;
      const name = typeof info.name === 'string' && info.name.trim() ? info.name.trim().slice(0, 24) : String(roster).slice(0, 24);
      const note =
        typeof info.last_interaction === 'string'
          ? info.last_interaction.replace(/\s+/g, ' ').trim().slice(0, 64)
          : '';
      cast.push({ roster: String(roster).slice(0, 40), name, note });
      if (cast.length >= 8) break;
    }
  }
  const cleanStageName =
    (stageLabelVal || (stageVal !== null ? STAGE_META[stageVal]?.name || '' : ''))
      .replace(/^Stage\s*\d+\s*[·:：\-—]?\s*/i, '')
      .replace(/[（(][\s\S]*$/, '')
      .trim();
  const stageShort =
    stageVal !== null
      ? cleanStageName
        ? `Stage ${stageVal} · ${cleanStageName}`
        : `Stage ${stageVal}`
      : '自由模式';
  const echoes = extractStoryEchoes({
    arrangements: nextArrangements,
    stopPoint: cleanStop,
    unlockedFacts: Array.isArray(state?.unlocked_facts) ? state.unlocked_facts : [],
    messages,
    resolvedEchoIds: sharedPref.resolvedEchoIds || [],
  });
  const knowledge = extractKnowledgeBoundaries({
    state,
    actorsMem,
    heroineName: roles.heroineName,
    playerName: roles.playerName,
    relationSummary,
  });
  const moment = {
    version: versionVal,
    storyDate: storyDateVal,
    stage: stageVal,
    stageShort,
    stageLabel: stageLabelVal || stageShort,
    stopPoint: cleanStop,
    arrangements: nextArrangements,
    relationSummary,
    historyLines,
    lastTurnRaw,
    lastTurnPlayer,
    cast,
    echoes,
    knowledge,
  };

  const projMeta = {
    id: project.id,
    name: project.name,
    title: parsedRec.meta.title || project.name,
    version: versionVal,
    storyDate: storyDateVal,
    stage: stageVal,
    stageLabel: stageLabelVal,
    antigravityProjectId,
    suggestedChapterTitle: buildSuggestedChapterTitle(project.name, storyDateVal, stageVal, stageLabelVal),
  };

  const sessionHealth = picked?.convId && !picked?.isMobileApp ? getSessionHealthCached(picked.convId, Boolean(picked.isExactConv)) : null;
  const scenesRev = `${scenesState.revision}:${scenesState.hash}:${scenesState.scenes.length}`;
  const imageRelay = getImageRelayPublicStatus([projectReal]);

  const etag = shortHash(
    [
      projMeta.id,
      projMeta.name,
      projMeta.title,
      projMeta.storyDate,
      String(projMeta.stage ?? ''),
      projMeta.stageLabel,
      shortHash(JSON.stringify(moment), 10),
      sessionHealth ? `${sessionHealth.turns}:${sessionHealth.totalContextTokens}:${sessionHealth.cacheDrops}:${sessionHealth.hasCheckpoint ? 1 : 0}:${sessionHealth.advice?.level || ''}` : '',
      antigravityProjectId,
      String(opts?.projectsSig || ''),
      galleryRev,
      scenesRev,
      imageRelay.configured ? `1:${imageRelay.model}` : '0',
      roles.heroineName,
      roles.playerName,
      fileSig,
      String(limit),
      isGenerating ? '1' : '0',
      sharedPrefsVisualSig || sharedPrefsSig,
      mobileBridge.error,
      desktop.totalDesktopSessions,
      sessions
        .map((s) => `${s.convId}:${Math.round(s.mtimeMs)}:${s.sizeBytes}:${s.isRunning ? 1 : 0}:${s.archived ? 1 : 0}:${s.title || ''}`)
        .join(','),
    ].join('\n'),
    20
  );

  return {
    found: true,
    project: projMeta,
    moment,
    health: sessionHealth,
    heroineName: roles.heroineName,
    playerName: roles.playerName,
    heroineAvatar: roles.heroineAvatar,
    playerAvatar: roles.playerAvatar,
    defaultHeroineAvatar: roles.defaultHeroineAvatar,
    defaultPlayerAvatar: roles.defaultPlayerAvatar,
    bgImage: roles.bgImage,
    mobileBgImage: roles.mobileBgImage,
    bgEnabled: Boolean(sharedPref.bgEnabled),
    bgOpacity: sharedPref.bgOpacity ?? 0.22,
    bgFit: sharedPref.bgFit || 'auto',
    bgFocusX: Number.isFinite(Number(sharedPref.bgFocusX)) ? Number(sharedPref.bgFocusX) : 50,
    fontSize: sharedPref.fontSize || 'md',
    fontFamily: sharedPref.fontFamily || 'sans',
    dialogueAccent: sharedPref.dialogueAccent !== false,
    nightDim: sharedPref.nightDim !== false,
    layoutMode: sharedPref.layoutMode || 'bubble',
    bubbleStyle: sharedPref.bubbleStyle || 'crystal',
    focusMode: Boolean(sharedPref.focusMode),
    showOoc: Boolean(sharedPref.showOoc),
    draft: typeof sharedPref.draft === 'string' ? sharedPref.draft : '',
    readingAnchor: sharedPref.readingAnchor || null,
    suggestFormat: sharedPref.suggestFormat || 'first',
    suggestModel: sharedPref.suggestModel || 'fast',
    sceneStyle: sharedPref.sceneStyle || 'cinematic',
    sceneFraming: sharedPref.sceneFraming || 'duo',
    sceneAspect: sharedPref.sceneAspect || 'landscape',
    scenes: scenesState.scenes,
    scenesRev,
    imageRelay,
    highlights: Array.isArray(sharedPref.highlights) ? sharedPref.highlights : [],
    resolvedEchoIds: Array.isArray(sharedPref.resolvedEchoIds) ? sharedPref.resolvedEchoIds : [],
    sharedPrefs: sharedPref,
    sharedPrefsRevision,
    galleryRev,
    sessions,
    sessionsTruncated: desktop.sessionsTruncated,
    totalDesktopSessions: desktop.totalDesktopSessions,
    mobileSessionsComplete: mobileBridge.complete,
    mobileSessionsError: mobileBridge.error,
    mobileSessionsTruncated: Boolean(mobileBridge.truncated),
    activeSessionId: picked?.convId || '',
    activeSessionTitle: picked?.title || '',
    activeSessionArchived: Boolean(picked?.archived),
    isExactConv: Boolean(picked?.isExactConv),
    isGenerating,
    tooLarge,
    totalTurns,
    totalMessages,
    windowStart,
    hasMore,
    messages,
    etag,
  };
}

function inspectStoryMeta(conversationId, isExactConv = false) {
  if (!isValidConvId(conversationId)) {
    return { available: false, tooLarge: false, convId: '', isExactConv: false, isFullTranscript: false, sig: '' };
  }
  const fileInfo = resolveSafeTranscriptPath(conversationId, true);
  if (!fileInfo) {
    return { available: false, tooLarge: false, convId: conversationId, isExactConv, isFullTranscript: false, sig: '' };
  }
  const tooLarge = fileInfo.size > MAX_TRANSCRIPT_STORY_BYTES;
  return {
    available: !tooLarge && fileInfo.size > 0,
    tooLarge,
    convId: conversationId,
    isExactConv,
    isFullTranscript: fileInfo.isFull,
    sizeBytes: fileInfo.size,
    sig: `story:${conversationId}:${fileInfo.isFull ? 1 : 0}:${Math.round(fileInfo.mtimeMs)}:${fileInfo.size}`,
  };
}

function analyzeSessionTranscript(conversationId, isExactConv = false) {
  const empty = { hits: [], sig: '', health: null };
  const fileInfo = resolveSafeTranscriptPath(conversationId, false);
  if (!fileInfo) return empty;
  const sig = `health:${conversationId}:${Math.round(fileInfo.mtimeMs)}:${fileInfo.size}`;
  const raw = safeReadText(fileInfo.path, MAX_TRANSCRIPT_HEALTH_BYTES);
  if (!raw) return { hits: [], sig, health: null };

  const hits = [];
  let turn = 0;
  let storyTurns = 0;
  let curTurn = null;
  const completedTurns = [];

  let totalUncachedIn = 0;
  let totalCacheRead = 0;
  let totalContextTokens = 0;
  let calls = 0;
  let seenCacheHit = false;
  let prevTotalIn = 0;
  let prevCacheRead = 0;
  let cacheDrops = 0;
  let hasCheckpoint = false;
  let model = '';

  const finalizeTurn = (t) => {
    if (!t || !t.completed) return;
    let latencySec = null;
    let latencyOverLimit = false;
    if (t.startMs !== null && t.endMs !== null && t.endMs >= t.startMs) {
      const sec = (t.endMs - t.startMs) / 1000;
      if (sec > 600) latencyOverLimit = true;
      else latencySec = Math.round(sec * 10) / 10;
    }
    completedTurns.push({
      turn: t.turn,
      modelHops: t.modelHops,
      latencySec,
      latencyOverLimit,
      outputChars: t.outputChars,
    });
  };

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(obj)) continue;

    const rtype = obj.type;
    const tsMs = parseIsoMs(obj.created_at);

    if (rtype === 'CHECKPOINT') {
      hasCheckpoint = true;
    }

    if (rtype === 'USER_INPUT') {
      finalizeTurn(curTurn);
      turn += 1;
      const uText = extractUserRequestText(typeof obj.content === 'string' ? obj.content : '');
      const isOoc = isOocUserInput(uText);
      if (!isOoc) storyTurns += 1;
      curTurn = {
        turn,
        startMs: tsMs,
        endMs: null,
        modelHops: 0,
        completed: false,
        outputChars: 0,
      };
    } else if (rtype === 'PLANNER_RESPONSE') {
      if (typeof obj.model === 'string' && obj.model.trim()) model = obj.model.trim();
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      if (curTurn) {
        curTurn.modelHops += 1;
        if (!hasTools) {
          curTurn.completed = true;
          if (tsMs !== null) curTurn.endMs = tsMs;
          if (typeof obj.content === 'string') curTurn.outputChars += obj.content.trim().length;
        }
      }
      const inp = Number(obj.input_tokens || 0);
      const cr = Number(obj.cache_read_tokens || 0);
      const out = Number(obj.output_tokens || 0);
      if (inp > 0 || cr > 0 || out > 0) {
        if (calls > 0 && seenCacheHit) {
          if (prevTotalIn >= 4096 && cr === 0) cacheDrops += 1;
          else if (prevCacheRead >= 10000 && cr < prevCacheRead * 0.5) cacheDrops += 1;
        }
        if (cr > 0) seenCacheHit = true;
        calls += 1;
        totalUncachedIn += inp;
        totalCacheRead += cr;
        totalContextTokens = inp + cr;
        prevTotalIn = inp + cr;
        prevCacheRead = cr;
      }
    }

    const text = typeof obj.content === 'string' ? obj.content : '';
    if (text && (text.includes('世界书补充设定') || text.includes('阶段防线校验') || text.includes('防线复检'))) {
      const titles = [...text.matchAll(/世界书补充设定\s*·\s*([^·\n]+)/g)].map((m) => m[1].trim());
      for (const t of titles) {
        hits.push({ turn, title: t });
      }
    }
  }

  const lastTurnInProgress = Boolean(curTurn && !curTurn.completed);
  if (curTurn && curTurn.completed) finalizeTurn(curTurn);

  const lastCompleted = completedTurns.length ? completedTurns[completedTurns.length - 1] : null;
  const validLatencies = completedTurns.map((t) => t.latencySec).filter((v) => typeof v === 'number');
  const avgLatencySec = validLatencies.length
    ? Math.round((validLatencies.reduce((a, b) => a + b, 0) / validLatencies.length) * 10) / 10
    : null;

  const denom = totalCacheRead + totalUncachedIn;
  const cacheHitRatePct = denom > 0 ? Math.round((totalCacheRead / denom) * 1000) / 10 : null;

  let advice = { level: 'ok', text: turn > 0 ? '缓存与窗口状态良好' : '新会话刚起步' };
  if (hasCheckpoint) {
    advice = { level: 'alert', text: '本局已触发上下文压缩，建议顺手点「同步存档」换新窗口保文笔' };
  } else if (cacheDrops > 0) {
    advice = { level: 'alert', text: `检测到命中后掉缓存 ${cacheDrops} 次，留意额度或找个停点换新窗口` };
  } else if (calls >= 2 && !seenCacheHit && totalUncachedIn >= 8192) {
    advice = { level: 'warn', text: '本局连续请求尚未命中提示词缓存，建议留意上下文前缀变化' };
  } else if (turn >= 30 || totalContextTokens >= 120000) {
    const k = Math.round(totalContextTokens / 1000);
    advice = { level: 'warn', text: `本局已聊 ${turn} 轮${k ? `（约 ${k}k 上下文）` : ''}，建议适时「同步存档」换新窗` };
  }

  return {
    hits,
    sig,
    health: {
      convId: conversationId,
      isExactConv,
      turns: turn,
      storyTurns,
      calls,
      lastTurnStatus: lastTurnInProgress ? 'in_progress' : lastCompleted ? 'done' : 'none',
      lastTurnHops: lastTurnInProgress ? curTurn.modelHops : lastCompleted?.modelHops ?? null,
      lastTurnOutputChars: lastCompleted?.outputChars ?? 0,
      lastLatencySec: lastTurnInProgress ? null : lastCompleted?.latencySec ?? null,
      lastLatencyOverLimit: lastTurnInProgress ? false : Boolean(lastCompleted?.latencyOverLimit),
      avgLatencySec,
      cacheHitRatePct,
      seenCacheHit,
      totalContextTokens,
      cacheDrops,
      hasCheckpoint,
      model,
      advice,
      hasStory: storyTurns > 0,
    },
  };
}

export function extractCleanStory(
  project,
  conversationId = '',
  hostVerifiedWorkspaces = null,
  trustedSessionsMap = null
) {
  const projectReal = safeRealpath(project.path) || resolve(project.path);
  const resolved = resolveProjectConv(
    projectReal,
    conversationId,
    hostVerifiedWorkspaces,
    null,
    trustedSessionsMap
  );
  if (!resolved.convId) {
    return { found: false, reason: 'no_session', entries: [] };
  }

  const fileInfo = resolveSafeTranscriptPath(resolved.convId, true);
  if (!fileInfo) {
    return { found: false, reason: 'no_transcript', convId: resolved.convId, entries: [] };
  }

  const raw = safeReadText(fileInfo.path, MAX_TRANSCRIPT_STORY_BYTES);
  if (!raw) {
    return {
      found: false,
      reason: fileInfo.size > MAX_TRANSCRIPT_STORY_BYTES ? 'too_large' : 'unreadable',
      convId: resolved.convId,
      entries: [],
    };
  }

  const recordText = readProjectSafeFile(projectReal, '剧情记录.md');
  const parsedRec = parseMarkdownSections(recordText);
  const rawState = readProjectSafeJson(projectReal, '关系状态.json', null);
  const state = isPlainObject(rawState) ? rawState : null;

  const entries = [];
  let totalTurns = 0;
  let cur = null;

  const flushTurn = () => {
    if (!cur) return;
    if (cur.proseParts.length > 0 && !isSaveCommandInput(cur.user)) {
      const assistant = cur.proseParts.filter((p) => !isSaveReportChunk(p)).join('\n\n').trim();
      if (assistant && (!cur.isOoc || isAssistantStoryProse(assistant))) {
        entries.push({
          turn: cur.turn,
          time: cur.time,
          user: cur.isOoc ? '' : cur.user,
          assistant,
        });
      }
    }
    cur = null;
  };

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(obj)) continue;

    if (obj.type === 'USER_INPUT') {
      flushTurn();
      totalTurns += 1;
      const userText = extractUserRequestText(typeof obj.content === 'string' ? obj.content : '');
      cur = {
        turn: totalTurns,
        time: formatLocalHm(obj.created_at),
        user: userText,
        isOoc: isOocUserInput(userText),
        proseParts: [],
      };
    } else if (obj.type === 'PLANNER_RESPONSE' && cur && !isSaveCommandInput(cur.user)) {
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      if (hasTools) continue;
      if (typeof obj.content !== 'string') continue;
      const cleaned = obj.content
        .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
        .trim();
      if (cleaned) cur.proseParts.push(cleaned);
    }
  }
  flushTurn();

  const totalChars = entries.reduce((sum, e) => sum + e.assistant.length, 0);
  return {
    found: true,
    convId: resolved.convId,
    isExactConv: resolved.isExactConv,
    isFullTranscript: fileInfo.isFull,
    projectName: project.name,
    projectTitle: parsedRec.meta.title || project.name,
    storyDate: typeof state?.story_date === 'string' ? state.story_date : '',
    totalTurns,
    chapterTurns: entries.length,
    totalChars,
    entries,
  };
}

export function loadProjectSnapshot(
  project,
  conversationId = '',
  hostVerifiedWorkspaces = null,
  trustedSessionsMap = null
) {
  const projectReal = safeRealpath(project.path) || resolve(project.path);
  const allowedFiles = Object.create(null);
  const depSigs = [];

  const recordDep = (key, info) => {
    depSigs.push(info ? `${key}:1:${info.size}:${Math.round(info.mtimeMs)}` : `${key}:0`);
  };

  /**
   * Registers a project file strictly inside `projectReal` (and optional `subDir`).
   * Blocks symlink escapes, `..` traversal, absolute paths, and non-regular files.
   */
  const registerFile = (relInput, { subDir = '' } = {}) => {
    if (typeof relInput !== 'string') return null;
    const trimmed = relInput.trim();
    if (!trimmed || trimmed.includes('\0') || isAbsolute(trimmed)) return null;

    let baseReal = projectReal;
    if (subDir) {
      baseReal = safeRealpath(join(projectReal, subDir));
      if (!baseReal || !isInsideDir(projectReal, baseReal)) return null;
    }

    const candidate = resolve(baseReal, trimmed);
    const targetReal = safeRealpath(candidate);
    if (!targetReal || !isInsideDir(baseReal, targetReal)) return null;

    const st = safeStat(targetReal);
    if (!st || !st.isFile()) return null;

    const canonicalRel = toPosixRel(projectReal, targetReal);
    const uri = pathToFileURL(targetReal).href;
    allowedFiles[canonicalRel] = uri;
    return { relPath: canonicalRel, abs: targetReal, uri, size: st.size, mtimeMs: st.mtimeMs };
  };

  const geminiInfo = registerFile('GEMINI.md');
  const agentsInfo = registerFile('AGENTS.md');
  const recordInfo = registerFile('剧情记录.md');
  const stateInfo = registerFile('关系状态.json');
  const actorsInfo = registerFile('角色智能体/配角记忆.json');
  const indexInfo = registerFile('世界书/index.json');

  recordDep('GEMINI.md', geminiInfo);
  recordDep('AGENTS.md', agentsInfo);
  recordDep('剧情记录.md', recordInfo);
  recordDep('关系状态.json', stateInfo);
  recordDep('角色智能体/配角记忆.json', actorsInfo);
  recordDep('世界书/index.json', indexInfo);

  const geminiText = geminiInfo ? safeReadText(geminiInfo.abs) : '';
  const agentsText = agentsInfo ? safeReadText(agentsInfo.abs) : '';
  const recordText = recordInfo ? safeReadText(recordInfo.abs) : '';
  const rawState = stateInfo ? safeReadJson(stateInfo.abs, null) : null;
  const state = isPlainObject(rawState) ? rawState : null;
  const rawActors = actorsInfo ? safeReadJson(actorsInfo.abs, null) : null;
  const actorsMem = isPlainObject(rawActors) ? rawActors : null;
  const rawLoreIndex = indexInfo ? safeReadJson(indexInfo.abs, null) : null;
  const loreIndex = isPlainObject(rawLoreIndex) ? rawLoreIndex : null;

  const splitMount = Boolean(agentsInfo && agentsText.includes('@[剧情记录]') && !geminiText.includes('@[剧情记录]'));
  const gBytes = geminiInfo?.size || 0;
  const aBytes = agentsInfo?.size || 0;
  const rBytes = recordInfo?.size || 0;

  const budget = splitMount
    ? {
        mode: 'split',
        geminiBytes: gBytes,
        geminiLimit: 24000,
        saveBytes: rBytes,
        saveExpandedBytes: aBytes + rBytes,
        saveSweetCap: 12000,
        saveHardLimit: 24000,
      }
    : {
        mode: 'single',
        geminiBytes: gBytes,
        geminiLimit: 24000,
        saveBytes: rBytes,
        saveExpandedBytes: gBytes + rBytes,
        saveSweetCap: 5500,
        saveHardLimit: 24000,
      };

  const parsedRec = parseMarkdownSections(recordText);
  const stopPoint =
    pickSection(parsedRec.sections, ['停点', '当前进度', '现状']) ||
    (typeof state?.recent_summary === 'string' ? state.recent_summary : '');
  const relationSummary = pickSection(parsedRec.sections, ['关系', '知情']);
  const arrangements = parseBulletItems(pickSection(parsedRec.sections, ['安排', '待办', '约定']));
  const historyLines = parseBulletItems(pickSection(parsedRec.sections, ['历史', '里程碑', '回顾']));
  const lastTurn = parseLastTurn(pickSection(parsedRec.sections, ['末条', '最后']));

  // Stage info (0..N; supports layered_v2 multi-season stages beyond 7)
  const stageNum = state && typeof state.stage === 'number' && Number.isFinite(state.stage) ? state.stage : null;
  const activeStage = stageNum !== null ? Math.trunc(stageNum) : null;
  const stageRules = isPlainObject(state?.stage_rules) ? state.stage_rules : {};
  const loreIndexMaxStage = indexMaxStage(loreIndex, null);
  const maxStage = Math.min(
    99,
    Math.max(
      4,
      activeStage !== null && activeStage >= 0 ? activeStage : 0,
      loreIndexMaxStage !== null && loreIndexMaxStage <= MAX_AUTO_STAGE_TIMELINE ? loreIndexMaxStage : 0,
      ...Object.keys(stageRules)
        .filter((k) => /^(?:0|[1-9]\d?)$/.test(k))
        .map((k) => Number(k))
    )
  );
  const entryDefaultMaxStage = loreIndexMaxStage ?? 7;
  const stages =
    activeStage === null
      ? []
      : Array.from({ length: maxStage + 1 }, (_, stage) => ({
          ...stageMetaFor(stage),
          rule: typeof stageRules[String(stage)] === 'string' ? stageRules[String(stage)] : '',
          status: stage < activeStage ? 'done' : stage === activeStage ? 'current' : 'upcoming',
        }));

  // Lorebook cards + live cache hit radar + session health + story availability
  const hookCache = loadHookCache(projectReal, conversationId);
  const desktop = desktopInventory(
    projectReal,
    conversationId,
    hostVerifiedWorkspaces,
    trustedSessionsMap
  );
  const verifiedSessions = desktop.sessions;
  const resolvedConv = resolveProjectConv(
    projectReal,
    conversationId,
    hostVerifiedWorkspaces,
    verifiedSessions,
    trustedSessionsMap
  );
  const transcriptScan = analyzeSessionTranscript(resolvedConv.convId, resolvedConv.isExactConv);
  const storyMeta = inspectStoryMeta(resolvedConv.convId, resolvedConv.isExactConv);
  const cooldownTurns = Number(loreIndex?.session_dedup_cooldown_turns || 18);
  const loreCards = [];
  if (Array.isArray(loreIndex?.entries)) {
    for (const entry of loreIndex.entries) {
      if (!isPlainObject(entry) || typeof entry.file !== 'string' || !entry.file.trim()) continue;
      const entryFile = entry.file.trim();
      const entryId = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : entryFile;
      const fi = registerFile(entryFile, { subDir: '世界书' });
      const rel = fi ? fi.relPath : `世界书/${entryFile}`;
      recordDep(`lore:${entryId}:${rel}`, fi);

      const minS = parseStageInt(entry.min_stage, 0);
      const maxS = parseStageInt(entry.max_stage, entryDefaultMaxStage);
      const inStage = stageNum === null ? true : stageNum >= minS && stageNum <= maxS;
      const lastHitTurn = Object.hasOwn(hookCache.injectedTurns, entryId) ? hookCache.injectedTurns[entryId] : undefined;
      const hitRecently = lastHitTurn !== undefined && Number.isFinite(Number(lastHitTurn));
      const cooldownLeft =
        hitRecently && entry.category !== 'guard' && hookCache.turnCount >= Number(lastHitTurn)
          ? Math.max(0, cooldownTurns - (hookCache.turnCount - Number(lastHitTurn)))
          : 0;
      const rawKeywords = Array.isArray(entry.keywords) ? entry.keywords : [];
      const keywords = [];
      const seenKw = new Set();
      for (const kw of rawKeywords) {
        const text = typeof kw === 'string' ? kw.trim() : typeof kw?.text === 'string' ? kw.text.trim() : '';
        if (!text || seenKw.has(text)) continue;
        seenKw.add(text);
        keywords.push(text.slice(0, 32));
        if (keywords.length >= 16) break;
      }
      const regexCount = Array.isArray(entry.regex_patterns) ? entry.regex_patterns.length : 0;
      const reminder = typeof entry.reminder === 'string' ? entry.reminder.trim().slice(0, 240) : '';
      loreCards.push({
        id: entryId,
        file: entryFile,
        relPath: rel,
        title: typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : entryId,
        category: typeof entry.category === 'string' && entry.category.trim() ? entry.category.trim() : 'background',
        priority: Number.isFinite(Number(entry.priority)) ? Number(entry.priority) : 0,
        minStage: minS,
        maxStage: maxS,
        inStage,
        sizeBytes: fi?.size || 0,
        lastHitTurn: hitRecently ? Number(lastHitTurn) : null,
        cooldownLeft,
        keywords,
        regexCount,
        reminder,
      });
    }
  }
  loreCards.sort((a, b) => {
    const ah = a.lastHitTurn !== null ? 1 : 0;
    const bh = b.lastHitTurn !== null ? 1 : 0;
    if (ah !== bh) return bh - ah;
    if (a.inStage !== b.inStage) return a.inStage ? -1 : 1;
    return b.priority - a.priority;
  });

  // Control files
  for (const ctrl of ['世界书/00_存档协议.md', '世界书/00_备用开场白.md', '男主_人设.md', '玩家_人设.md']) {
    const fi = registerFile(ctrl);
    recordDep(`ctrl:${ctrl}`, fi);
  }

  // Supporting cast memories
  const actors = [];
  if (isPlainObject(actorsMem?.actors)) {
    for (const [roster, info] of Object.entries(actorsMem.actors)) {
      if (!isPlainObject(info)) continue;
      let safeProfileRel = '';
      if (typeof info.profile === 'string' && info.profile.trim()) {
        const fi = registerFile(info.profile.trim());
        recordDep(`actor:${roster}:${info.profile.trim()}`, fi);
        if (fi) safeProfileRel = fi.relPath;
      }
      actors.push({
        roster,
        name: typeof info.name === 'string' && info.name.trim() ? info.name.trim() : roster,
        profile: safeProfileRel,
        impression: typeof info.impression_of_chen === 'string' ? info.impression_of_chen : '',
        lastInteraction: typeof info.last_interaction === 'string' ? info.last_interaction : '',
        facts: Array.isArray(info.known_facts) ? info.known_facts : [],
      });
    }
  }

  // Gallery portraits (registered in allowedFiles with strict realpath containment)
  const gallery = scanGallery(projectReal, project.id, (relPath, uri) => {
    allowedFiles[relPath] = uri;
  });
  for (const g of gallery) {
    depSigs.push(`img:${g.filename}:${g.sizeBytes}:${Math.round(g.mtimeMs)}`);
  }

  // Plugin-private generated scenes (surfaced inside Sidecar Gallery without touching user project dir)
  const scenesState = listProjectScenes(project.id, [projectReal]);
  const scenes = scenesState.scenes.map((sc) => {
    const p = resolveSafeSceneImagePath(project.id, sc.id, [projectReal]);
    const st = p ? safeStat(p) : null;
    return { ...sc, sizeBytes: st?.size || 0 };
  });
  depSigs.push(`scenes:${scenesState.revision}:${scenesState.hash}:${scenes.length}`);

  const {
    pref: sharedPrefs,
    revision: sharedPrefsRevision,
    mtimeMs: sharedPrefsMtimeMs,
    sig: sharedPrefsSig,
  } = getProjectSharedPrefs(project.id, [projectReal]);
  const roles = detectRolesAndAvatars(project, projectReal, gallery, sharedPrefs, scenes);
  const avatar = roles.heroineAvatar;
  const playerAvatar = roles.playerAvatar;

  // Version sync check
  const vRec = parsedRec.meta.version;
  const vSt = state?.state_version ?? null;
  const vAct = actorsMem?.state_version ?? null;
  const vers = [vRec, vSt, vAct].filter((v) => v !== null && v !== undefined);
  const versionSynced = vers.length > 0 && new Set(vers).size === 1;

  // Quick files list
  const quickFiles = [
    { label: '核心规则 GEMINI.md', relPath: 'GEMINI.md', tag: '常驻' },
    ...(agentsInfo ? [{ label: '存档挂载 AGENTS.md', relPath: 'AGENTS.md', tag: '常驻' }] : []),
    { label: '剧情存档 剧情记录.md', relPath: '剧情记录.md', tag: vRec ? `v${vRec}` : '存档' },
    ...(stateInfo ? [{ label: '关系状态.json', relPath: '关系状态.json', tag: vSt ? `v${vSt}` : '状态' }] : []),
    ...(actorsInfo ? [{ label: '配角记忆.json', relPath: '角色智能体/配角记忆.json', tag: '群像' }] : []),
    ...(allowedFiles['世界书/00_存档协议.md'] ? [{ label: '00 存档协议', relPath: '世界书/00_存档协议.md', tag: '协议' }] : []),
    ...(allowedFiles['男主_人设.md'] ? [{ label: '男主 人设档案', relPath: '男主_人设.md', tag: '主角' }] : []),
    ...(allowedFiles['玩家_人设.md'] ? [{ label: '玩家 人设档案', relPath: '玩家_人设.md', tag: '主角' }] : []),
  ].filter((f) => Boolean(allowedFiles[f.relPath]));

  const fpKey = typeof state?.family_planning_status === 'string' ? state.family_planning_status : 'undiscussed';
  const snapEtag = shortHash(
    [
      project.id,
      projectReal,
      conversationId,
      hookCache.activeConv || '',
      hookCache.isExactConv ? '1' : '0',
      hookCache.turnCount,
      Math.round(hookCache.cacheFileMtime || 0),
      transcriptScan.sig,
      storyMeta.sig,
      sharedPrefsSig,
      desktop.totalDesktopSessions,
      verifiedSessions
        .map((s) => `${s.convId}:${Math.round(s.mtimeMs)}:${s.isRunning ? 1 : 0}:${s.archived ? 1 : 0}:${s.title || ''}`)
        .join(','),
      ...depSigs,
    ].join('\n'),
    16
  );

  const hasRich = Boolean(state);
  const quickCommands = {
    primary: [
      {
        id: 'save',
        label: '同步存档',
        icon: 'save',
        desc: hasRich ? '按 00 存档协议同步三文件' : '更新剧情记录并同步云盘',
        message: '((存档))',
        tone: 'primary',
      },
      {
        id: 'continue',
        label: '无缝续写',
        icon: 'play',
        desc: '顺延停点自然写下一段，不重演上轮',
        message: hasRich
          ? '继续'
          : '((读档继续)) 请承接最新剧情记录的停点自然往下续写一段，不要重演上一轮。',
        tone: 'default',
      },
      {
        id: 'rewrite',
        label: '重写本轮',
        icon: 'repeat',
        desc: '保持事实不变换种节奏重写上一轮',
        message: '((换一种写法重来)) 保持当前停点与既定事实不变，换一种更自然有呼吸感的节奏重写上一轮。',
        tone: 'default',
      },
    ],
    actorSummons: actors.map((a) => ({
      id: `summon:${a.roster}`,
      roster: a.roster,
      name: a.name,
      message: `((唤醒${a.name}))`,
    })),
    presets: [
      {
        id: 'ff_next_day',
        label: '快进到次日',
        text: '快进到第二天，先用一小段贴合双方节奏的日常交集过渡，再自然落笔开演',
      },
      {
        id: 'cut_scene',
        label: '自然转场',
        text: '这一幕收个干净自然的尾，顺势切到下一个约定节点继续',
      },
      {
        id: 'slow_detail',
        label: '放慢写细节',
        text: '这段放慢一点节奏，多写当下环境细节和两个人之间真实的拉扯互动',
      },
    ],
  };

  // Convert allowedFiles to a plain JSON-serializable object
  const allowedFilesPlain = { ...allowedFiles };

  const agyProjectId = verifiedSessions.find((s) => s.antigravityProjectId)?.antigravityProjectId || '';
  const storyDateVal = typeof state?.story_date === 'string' ? state.story_date : '';
  const stageLabelVal =
    (typeof state?.stage_label === 'string' && state.stage_label) ||
    (stageNum !== null ? STAGE_META[stageNum]?.name || `Stage ${stageNum}` : '自由模式');

  return {
    project: {
      id: project.id,
      name: project.name,
      title: parsedRec.meta.title || project.name,
      path: projectReal,
      hasRichState: hasRich,
      antigravityProjectId: agyProjectId,
      suggestedChapterTitle: buildSuggestedChapterTitle(project.name, storyDateVal, stageNum, stageLabelVal),
    },
    avatar,
    playerAvatar,
    heroineName: roles.heroineName,
    playerName: roles.playerName,
    sharedPrefs,
    sharedPrefsRevision,
    sharedPrefsMtimeMs,
    highlights: sharedPrefs.highlights,
    sessionsTruncated: desktop.sessionsTruncated,
    totalDesktopSessions: desktop.totalDesktopSessions,
    sessions: verifiedSessions,
    version: vSt ?? vRec ?? null,
    versionSynced,
    versions: { record: vRec, state: vSt, actors: vAct },
    storyDate: typeof state?.story_date === 'string' ? state.story_date : '',
    headerNote: parsedRec.meta.headerNote,
    stage: stageNum,
    stageLabel:
      (typeof state?.stage_label === 'string' && state.stage_label) ||
      (stageNum !== null ? STAGE_META[stageNum]?.name || `Stage ${stageNum}` : '自由模式'),
    stages,
    cooldown: {
      active: Boolean(state?.cooldown_active),
      reason: typeof state?.cooldown_reason === 'string' ? state.cooldown_reason : '',
      retracted: Boolean(state?.cooldown_retracted),
      cleanVisits: Number(state?.cooldown_clean_visits || 0),
    },
    familyPlanning: {
      status: fpKey,
      label: FP_LABELS[fpKey] || fpKey,
    },
    notSameWorldCount: Number(state?.not_same_world_count || 0),
    stopPoint,
    recentSummary: typeof state?.recent_summary === 'string' ? state.recent_summary : '',
    relationSummary,
    arrangements,
    historyLines,
    unlockedFacts: Array.isArray(state?.unlocked_facts) ? state.unlocked_facts : [],
    lastTurn,
    budget,
    lore: {
      totalCount: loreCards.length,
      inStageCount: loreCards.filter((c) => c.inStage).length,
      hitCount: loreCards.filter((c) => c.lastHitTurn !== null).length,
      activeConv: hookCache.activeConv,
      isExactConv: hookCache.isExactConv,
      turnCount: hookCache.turnCount,
      cooldownTurns,
      cards: loreCards,
      transcriptHits: transcriptScan.hits,
    },
    actors,
    gallery,
    scenes,
    quickFiles,
    quickCommands,
    sessionHealth: transcriptScan.health,
    storyMeta,
    allowedFiles: allowedFilesPlain,
    etag: snapEtag,
  };
}

export function readProjectLoreEntry(projects, projectId, entryIdOrFile) {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    return { ok: false, status: 400, error: '无效项目 ID' };
  }
  const needle = typeof entryIdOrFile === 'string' ? entryIdOrFile.trim() : '';
  if (!needle || needle.length > 140 || needle.includes('\0') || needle.includes('..') || needle.includes('/') || needle.includes('\\')) {
    return { ok: false, status: 400, error: '无效世界书条目参数' };
  }
  const proj = Array.isArray(projects) ? projects.find((x) => x.id === projectId) : null;
  if (!proj) {
    return { ok: false, status: 404, error: '未找到目标小说项目' };
  }
  const projectReal = safeRealpath(proj.path);
  const loreDirReal = projectReal ? safeRealpath(join(projectReal, '世界书')) : '';
  if (!projectReal || !loreDirReal || !isInsideDir(projectReal, loreDirReal)) {
    return { ok: false, status: 404, error: '当前小说尚未配置世界书目录' };
  }

  const rawIndex = readProjectSafeJson(projectReal, '世界书/index.json', null);
  const entries = Array.isArray(rawIndex?.entries) ? rawIndex.entries : [];
  const matched = entries.find(
    (e) =>
      isPlainObject(e) &&
      typeof e.file === 'string' &&
      ((typeof e.id === 'string' && e.id.trim() === needle) || e.file.trim() === needle)
  );
  if (!matched) {
    return { ok: false, status: 404, error: '未找到对应的世界书条目' };
  }

  const fileName = matched.file.trim();
  if (!fileName || fileName.includes('\0') || fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
    return { ok: false, status: 400, error: '世界书文件路径无效' };
  }
  if (extname(fileName).toLowerCase() !== '.md') {
    return { ok: false, status: 400, error: '仅支持读取 Markdown 世界书条目' };
  }

  const MAX_LORE_BYTES = 128 * 1024;
  const fileCandidate = join(loreDirReal, fileName);
  const targetReal = safeRealpath(fileCandidate);
  if (!targetReal || !isInsideDir(loreDirReal, targetReal)) {
    return { ok: false, status: 403, error: '世界书路径越界' };
  }
  let fd = -1;
  let content = '';
  let sizeBytes = 0;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    fd = openSync(targetReal, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, status: 403, error: '拒绝读取非普通文件或符号链接' };
    }
    if (st.size > MAX_LORE_BYTES) {
      return { ok: false, status: 413, error: '世界书条目体积超过限制' };
    }
    const chunks = [];
    const buf = Buffer.alloc(Math.min(32 * 1024, Math.max(4096, st.size || 4096)));
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      sizeBytes += n;
      if (sizeBytes > MAX_LORE_BYTES) {
        return { ok: false, status: 413, error: '世界书条目体积超过限制' };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    content = Buffer.concat(chunks, sizeBytes).toString('utf-8');
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ok: false, status: 403, error: '拒绝读取符号链接' };
    }
    return { ok: false, status: 404, error: '世界书文件不存在' };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  const rawKeywords = Array.isArray(matched.keywords) ? matched.keywords : [];
  const keywords = [];
  const seenKw = new Set();
  for (const kw of rawKeywords) {
    const t = typeof kw === 'string' ? kw.trim() : typeof kw?.text === 'string' ? kw.text.trim() : '';
    if (!t || seenKw.has(t)) continue;
    seenKw.add(t);
    keywords.push(t.slice(0, 32));
    if (keywords.length >= 24) break;
  }

  return {
    ok: true,
    status: 200,
    projectId: proj.id,
    id: typeof matched.id === 'string' && matched.id.trim() ? matched.id.trim() : fileName,
    file: fileName,
    title: typeof matched.title === 'string' && matched.title.trim() ? matched.title.trim() : fileName,
    category: typeof matched.category === 'string' && matched.category.trim() ? matched.category.trim() : 'background',
    priority: Number.isFinite(Number(matched.priority)) ? Number(matched.priority) : 0,
    minStage: parseStageInt(matched.min_stage, 0),
    maxStage: parseStageInt(matched.max_stage, indexMaxStage(rawIndex, 7)),
    keywords,
    regexCount: Array.isArray(matched.regex_patterns) ? matched.regex_patterns.length : 0,
    reminder: typeof matched.reminder === 'string' ? matched.reminder.trim().slice(0, 320) : '',
    content,
    sizeBytes,
  };
}

export function resolveSafeImage(projects, projectId, filename) {
  if (typeof projectId !== 'string' || !projectId.trim()) return null;
  if (
    typeof filename !== 'string' ||
    !filename ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    filename.includes('\0')
  ) {
    return null;
  }

  const proj = Array.isArray(projects) ? projects.find((x) => x.id === projectId) : null;
  if (!proj) return null;

  // Generated scene images (`scene:sc_xxx`) live strictly in the configured RP data directory.
  const sceneId = parseSceneRef(filename);
  if (sceneId) {
    const sceneReal = resolveSafeSceneImagePath(projectId, sceneId, projects);
    if (!sceneReal) return null;
    const st = safeStat(sceneReal);
    if (!st || !st.isFile() || st.size <= 0) return null;
    const sExt = extname(sceneReal).toLowerCase();
    const sMime = sExt === '.png' ? 'image/png' : sExt === '.webp' ? 'image/webp' : 'image/jpeg';
    return { full: sceneReal, mime: sMime, size: st.size, mtimeMs: st.mtimeMs, isScene: true, sceneId };
  }

  const ext = extname(filename).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return null;

  const projectReal = safeRealpath(proj.path);
  const galleryReal = safeRealpath(join(projectReal, '人设图'));
  if (!projectReal || !galleryReal || !isInsideDir(projectReal, galleryReal)) return null;

  const targetReal = safeRealpath(join(galleryReal, filename));
  if (!targetReal || !isInsideDir(galleryReal, targetReal)) return null;

  const st = safeStat(targetReal);
  if (!st || !st.isFile() || st.size <= 0) return null;

  const mime =
    ext === '.png'
      ? 'image/png'
      : ext === '.webp'
      ? 'image/webp'
      : ext === '.gif'
      ? 'image/gif'
      : 'image/jpeg';

  return { full: targetReal, mime, size: st.size, mtimeMs: st.mtimeMs };
}

export function deleteProjectPortrait(projects, projectId, filename, opts = {}) {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    return { ok: false, error: '无效项目 ID' };
  }
  if (
    typeof filename !== 'string' ||
    !filename ||
    filename.startsWith('scene:') ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    filename.includes('\0')
  ) {
    return { ok: false, error: '无效的人设图文件名' };
  }
  const img = resolveSafeImage(projects, projectId, filename);
  if (!img || img.isScene) {
    return { ok: false, error: '图片不存在或不允许删除' };
  }
  try {
    const lst = lstatSync(img.full);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, error: '拒绝删除非普通文件或符号链接' };
    }
  } catch {
    return { ok: false, error: '图片不存在' };
  }

  // On macOS, prefer moving to ~/.Trash so accidental deletion remains recoverable.
  let trashed = false;
  const trashDir = typeof opts.trashDir === 'string' ? opts.trashDir : join(homedir(), '.Trash');
  if (trashDir) {
    try {
      const tStat = lstatSync(trashDir);
      if (!tStat.isSymbolicLink() && tStat.isDirectory()) {
        const ext = extname(filename);
        const stem = basename(filename, ext).slice(0, 80) || 'image';
        let dest = join(trashDir, `${stem}${ext}`);
        if (existsSync(dest)) {
          dest = join(trashDir, `${stem}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`);
        }
        try {
          renameSync(img.full, dest);
          trashed = true;
        } catch (err) {
          if (err?.code === 'EXDEV') {
            copyFileSync(img.full, dest, constants.COPYFILE_EXCL);
            unlinkSync(img.full);
            trashed = true;
          }
        }
      }
    } catch {
      // Fallback to direct unlink below
    }
  }

  if (!trashed) {
    try {
      unlinkSync(img.full);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, error: `删除失败：${err?.message || '无法移除文件'}` };
      }
    }
  }

  // Clear dangling avatar / bg / fav references in shared prefs
  let prefs = null;
  try {
    const cur = getProjectSharedPrefs(projectId, projects).pref;
    const patch = {};
    if (cur.heroineAvatar === filename) patch.heroineAvatar = '';
    if (cur.playerAvatar === filename) patch.playerAvatar = '';
    if (cur.bgImage === filename) {
      patch.bgImage = '';
      if (!cur.mobileBgImage || cur.mobileBgImage === filename) patch.bgEnabled = false;
    }
    if (cur.mobileBgImage === filename) {
      patch.mobileBgImage = '';
    }
    if (Array.isArray(cur.favs) && cur.favs.includes(filename)) {
      patch.favs = cur.favs.filter((f) => f !== filename);
    }
    if (Object.keys(patch).length > 0) {
      prefs = updateProjectSharedPrefs(projectId, patch, null, projects).pref;
    }
  } catch {
    // non-fatal
  }

  // If this file was exported from a generated scene, allow re-exporting later
  clearSavedToProjectRef(projectId, filename, projects);

  return { ok: true, projectId, filename, trashed, prefs };
}

export function readSafeImage(projects, projectId, filename, maxBytes = MAX_IMAGE_BYTES) {
  const img = resolveSafeImage(projects, projectId, filename);
  if (!img) return null;
  if (img.size > maxBytes) return { errorStatus: 413 };

  let fd = -1;
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK || 0);
    fd = openSync(img.full, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    if (st.size > maxBytes) return { errorStatus: 413 };

    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(256 * 1024, Math.max(8192, st.size));
    const buf = Buffer.alloc(chunkSize);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return { errorStatus: 413 };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total === 0) return null;
    return {
      full: img.full,
      mime: img.mime,
      size: total,
      mtimeMs: st.mtimeMs,
      buffer: Buffer.concat(chunks, total),
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}
