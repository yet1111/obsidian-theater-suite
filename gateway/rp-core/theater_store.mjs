/**
 * Hardened shared local preference, trusted-session mirror & thumbnail store
 * for the gateway's built-in theater.
 *
 * Security & correctness invariants:
 * - Writes ONLY inside the configured RP data directory (default: gateway rp-data/),
 *   explicitly verifying canonical paths, rejecting symlinks, and refusing ANY path inside
 *   or overlapping with user RP project directories.
 * - Cross-process mutex lock (atomic `mkdirSync` lock dir) wraps full read-merge-write-rename
 *   so concurrent Sidecar + MCP App saves never clobber each other.
 * - Enforces identical limits on read & write (max 100 projects, 200 favs, 512 KiB UTF-8);
 *   refuses to overwrite corrupted/oversized files with an empty object.
 * - Non-blocking async thumbnail worker with bounded concurrency (max 3), bounded fd reads,
 *   and automatic LRU pruning of `thumbs/`.
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';

const MAX_PROJECTS = 100;
const MAX_FAVS = 200;
const MAX_IMAGE_LABELS = 200;
const MAX_IMAGE_LABEL_CHARS = 60;
const MAX_HIGHLIGHTS = 80;
const MAX_HIGHLIGHT_TEXT = 1200;
const MAX_RESOLVED_ECHOES = 60;
const ECHO_ID_RE = /^echo_[a-z0-9_-]{4,32}$/i;
const MAX_DRAFT_LEN = 2000;
const MAX_PREFS_BYTES = 512 * 1024;
const MAX_TRUSTED_SESSIONS = 120;
const MAX_SOURCE_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_FALLBACK_IMAGE_BYTES = 180 * 1024;
const MAX_THUMB_BYTES = 300 * 1024;
const MAX_PREVIEW_THUMB_BYTES = 520 * 1024;
const MAX_THUMBS_FILES = 140;
const MAX_THUMBS_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_THUMB_CONCURRENCY = 3;
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 2500;

let configuredDataDir = '';

export function setConfiguredDataDir(dir) {
  if (typeof dir === 'string' && dir.trim()) {
    configuredDataDir = dir.trim();
  }
}

function getGeminiDir() {
  return process.env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini');
}

export function getPluginDataDir() {
  return (
    configuredDataDir ||
    process.env.ZHIJIAN_RP_DATA_DIR ||
    process.env.RP_COMPANION_DATA_DIR ||
    join(process.env.AGY_STATE_DIR || dirname(import.meta.dirname), 'rp-data')
  );
}

function isSameOrInside(parentReal, childReal) {
  if (!parentReal || !childReal) return false;
  if (parentReal === childReal) return true;
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return childReal.startsWith(prefix);
}

function resolveCanonicalOrPlanned(targetPath) {
  const abs = resolve(targetPath);
  const missing = [];
  let cur = abs;
  while (true) {
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) return null; // Reject symlinks anywhere on the owned path
      const real = realpathSync(cur);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = dirname(cur);
        if (parent === cur) return null;
        missing.push(cur.slice(parent.length).replace(/^[/\\]+/, ''));
        cur = parent;
        continue;
      }
      return null;
    }
  }
}

function assertNoSymlinkSegments(baseReal, relSegments) {
  let cur = baseReal;
  for (const seg of relSegments) {
    cur = join(cur, seg);
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) return null;
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      return null;
    }
  }
  return cur;
}

/**
 * Ensures the plugin data root is canonical, symlink-free, and NEVER overlaps
 * any RP project directory or scratch root.
 */
export function ensureSafeDataDir(forbiddenProjectRoots = [], createIfMissing = false) {
  const rawRoot = getPluginDataDir();
  const planned = resolveCanonicalOrPlanned(rawRoot);
  if (!planned) {
    throw new Error('Unsafe plugin data directory (symlink or unreadable ancestor)');
  }

  const geminiScratch = resolveCanonicalOrPlanned(join(getGeminiDir(), 'antigravity', 'scratch'));
  if (geminiScratch && (isSameOrInside(geminiScratch, planned) || isSameOrInside(planned, geminiScratch))) {
    throw new Error('Plugin data directory MUST NOT overlap RP scratch directory');
  }

  for (const proj of Array.isArray(forbiddenProjectRoots) ? forbiddenProjectRoots : []) {
    const pReal = resolveCanonicalOrPlanned(typeof proj === 'string' ? proj : proj?.path || '');
    if (pReal && (isSameOrInside(pReal, planned) || isSameOrInside(planned, pReal))) {
      throw new Error('Plugin data directory MUST NOT overlap any RP project directory');
    }
  }

  if (createIfMissing) {
    mkdirSync(planned, { recursive: true, mode: 0o700 });
    const lst = lstatSync(planned);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('Plugin data directory is not a regular directory');
    }
    const confirmed = realpathSync(planned);
    if (confirmed !== planned) {
      throw new Error('Plugin data directory canonical mismatch');
    }
    return confirmed;
  }
  return planned;
}

function safeSubPath(dataRoot, relSegments, createParentDir = false) {
  const checked = assertNoSymlinkSegments(dataRoot, relSegments);
  if (!checked) throw new Error('Unsafe symlink inside plugin data directory');
  if (createParentDir) {
    const parent = dirname(checked);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const pLst = lstatSync(parent);
    if (pLst.isSymbolicLink() || !pLst.isDirectory()) {
      throw new Error('Unsafe parent directory inside plugin data dir');
    }
    const pReal = realpathSync(parent);
    if (!isSameOrInside(dataRoot, pReal)) {
      throw new Error('Parent directory escaped plugin data dir');
    }
  }
  return checked;
}

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
function syncSleepMs(ms) {
  try {
    Atomics.wait(SLEEP_ARR, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* fallback spin */
    }
  }
}

function tryCleanStaleLock(lockDir, now) {
  try {
    const st = lstatSync(lockDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    if (now - st.mtimeMs <= LOCK_STALE_MS) return;

    const entries = readdirSync(lockDir);
    if (entries.length === 0) {
      rmdirSync(lockDir);
      return;
    }
    for (const name of entries) {
      if (name !== 'owner' && !/^owner_[a-zA-Z0-9_-]{8,96}$/.test(name)) return;
      const entPath = join(lockDir, name);
      const est = lstatSync(entPath);
      if (est.isSymbolicLink() || !est.isFile()) return;
      if (now - est.mtimeMs <= LOCK_STALE_MS) return;
    }

    const st2 = lstatSync(lockDir);
    if (
      st2.isSymbolicLink() || !st2.isDirectory() || st2.ino !== st.ino ||
      now - st2.mtimeMs <= LOCK_STALE_MS
    ) return;

    // Only unlink validated old names; a new holder's unique token stays intact.
    for (const name of entries) unlinkSync(join(lockDir, name));
    rmdirSync(lockDir);
  } catch {
    // A competing holder may have removed or replaced the lock; retry acquisition.
  }
}

function withFileLock(dataRoot, lockName, fn) {
  const lockDir = safeSubPath(dataRoot, [lockName], true);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  let token;
  let ownerFile;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        tryCleanStaleLock(lockDir, Date.now());
        syncSleepMs(20);
        continue;
      }
      throw err;
    }
    try {
      token = `${process.pid}_${randomBytes(8).toString('hex')}`;
      ownerFile = join(lockDir, `owner_${token}`);
      writeFileSync(ownerFile, token, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    } catch (err) {
      try {
        rmdirSync(lockDir);
      } catch {
        // Best effort: do not remove files that another holder may have created.
      }
      if (err && err.code === 'ENOENT') {
        syncSleepMs(20);
        continue;
      }
      throw err;
    }
    acquired = true;
    break;
  }
  if (!acquired) throw new Error('Timed out waiting for shared prefs lock');
  try {
    return fn();
  } finally {
    try {
      const ownerStat = lstatSync(ownerFile);
      if (!ownerStat.isSymbolicLink() && ownerStat.isFile() && readFileSync(ownerFile, 'utf-8') === token) {
        unlinkSync(ownerFile);
        // Only release the directory after successfully removing our own token.
        rmdirSync(lockDir);
      }
    } catch {
      // ignore
    }
  }
}

function isSafeFilename(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 240 &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    !name.includes('\0')
  );
}

const VALID_FONT_SIZES = new Set(['sm', 'md', 'lg']);
const VALID_LAYOUT_MODES = new Set(['bubble', 'page']);
const VALID_FONT_FAMILIES = new Set(['sans', 'serif']);
const VALID_SUGGEST_FORMATS = new Set(['first', 'paren', 'third']);
const VALID_SUGGEST_MODELS = new Set(['fast', 'fine', 'deep']);
const VALID_SCENE_STYLES = new Set(['cinematic', 'illustration', 'film']);
const VALID_SCENE_FRAMINGS = new Set(['duo', 'heroine', 'scenery']);
const VALID_SCENE_ASPECTS = new Set(['landscape', 'portrait', 'square']);
const VALID_BG_FITS = new Set(['auto', 'frame', 'cover']);
const VALID_BUBBLE_STYLES = new Set(['crystal', 'frosted', 'solid']);
const SCENE_REF_RE = /^scene:sc_[a-z0-9]{4,16}_[a-z0-9]{4,10}$/;

function normalizeReadingAnchor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sessionId =
    typeof raw.sessionId === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(raw.sessionId) ? raw.sessionId : '';
  const msgId = typeof raw.msgId === 'string' ? raw.msgId.trim().slice(0, 64) : '';
  if (!sessionId || !msgId) return null;
  const off = Number(raw.offset);
  const offset = Number.isFinite(off) ? Math.max(0, Math.min(20000, Math.round(off))) : 0;
  return { sessionId, msgId, offset };
}

function normalizeHighlights(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 120) : '';
    const text = typeof item.text === 'string' ? item.text.trim().slice(0, MAX_HIGHLIGHT_TEXT) : '';
    if (!id || !text || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      sessionId: typeof item.sessionId === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(item.sessionId) ? item.sessionId : '',
      msgId: typeof item.msgId === 'string' ? item.msgId.trim().slice(0, 64) : '',
      role: item.role === 'user' ? 'user' : 'assistant',
      speaker: typeof item.speaker === 'string' ? item.speaker.trim().slice(0, 40) : '',
      time: typeof item.time === 'string' ? item.time.trim().slice(0, 32) : '',
      text,
      savedAt: Number.isFinite(Number(item.savedAt)) ? Number(item.savedAt) : Date.now(),
    });
    if (out.length >= MAX_HIGHLIGHTS) break;
  }
  return out;
}

function normalizeResolvedEchoIds(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!ECHO_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_RESOLVED_ECHOES) break;
  }
  return out;
}

function normalizeImageLabels(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw)) {
    if (count >= MAX_IMAGE_LABELS) break;
    if (!isSafeFilename(key) || typeof val !== 'string') continue;
    const clean = val.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, MAX_IMAGE_LABEL_CHARS);
    if (!clean) continue;
    out[key] = clean;
    count += 1;
  }
  return out;
}

function normalizeProjectPref(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      heroineAvatar: '',
      playerAvatar: '',
      bgImage: '',
      mobileBgImage: '',
      bgEnabled: false,
      bgOpacity: 0.22,
      bgFit: 'auto',
      bgFocusX: 50,
      fontSize: 'md',
      fontFamily: 'sans',
      dialogueAccent: true,
      nightDim: true,
      layoutMode: 'bubble',
      bubbleStyle: 'crystal',
      focusMode: false,
      favs: [],
      imageLabels: {},
      highlights: [],
      resolvedEchoIds: [],
      showOoc: false,
      draft: '',
      readingAnchor: null,
      suggestFormat: 'first',
      suggestModel: 'fast',
      sceneStyle: 'cinematic',
      sceneFraming: 'duo',
      sceneAspect: 'landscape',
    };
  }
  const heroineAvatar = isSafeFilename(raw.heroineAvatar) ? raw.heroineAvatar : '';
  const playerAvatar = isSafeFilename(raw.playerAvatar) ? raw.playerAvatar : '';
  const bgImage = isSafeFilename(raw.bgImage) ? raw.bgImage : '';
  const mobileBgImage = isSafeFilename(raw.mobileBgImage) ? raw.mobileBgImage : '';
  const bgEnabled = Boolean(raw.bgEnabled);
  const rawOpacity = Number(raw.bgOpacity);
  const bgOpacity = Number.isFinite(rawOpacity)
    ? Math.round(Math.max(0.08, Math.min(0.85, rawOpacity)) * 100) / 100
    : 0.22;
  const bgFit = VALID_BG_FITS.has(raw.bgFit) ? raw.bgFit : 'auto';
  const rawFocusX = Number(raw.bgFocusX);
  const bgFocusX = Number.isFinite(rawFocusX) ? Math.max(0, Math.min(100, Math.round(rawFocusX))) : 50;
  const fontSize = VALID_FONT_SIZES.has(raw.fontSize) ? raw.fontSize : 'md';
  const fontFamily = VALID_FONT_FAMILIES.has(raw.fontFamily) ? raw.fontFamily : 'sans';
  const dialogueAccent = raw.dialogueAccent === undefined ? true : Boolean(raw.dialogueAccent);
  const nightDim = raw.nightDim === undefined ? true : Boolean(raw.nightDim);
  const layoutMode = VALID_LAYOUT_MODES.has(raw.layoutMode) ? raw.layoutMode : 'bubble';
  const bubbleStyle = VALID_BUBBLE_STYLES.has(raw.bubbleStyle) ? raw.bubbleStyle : 'crystal';
  const focusMode = Boolean(raw.focusMode);
  const showOoc = Boolean(raw.showOoc);
  const favs = Array.isArray(raw.favs)
    ? Array.from(new Set(raw.favs.filter((f) => isSafeFilename(f)))).slice(0, MAX_FAVS)
    : [];
  const imageLabels = normalizeImageLabels(raw.imageLabels);
  const highlights = normalizeHighlights(raw.highlights);
  const resolvedEchoIds = normalizeResolvedEchoIds(raw.resolvedEchoIds);
  const draft = typeof raw.draft === 'string' ? raw.draft.slice(0, MAX_DRAFT_LEN) : '';
  const readingAnchor = normalizeReadingAnchor(raw.readingAnchor);
  const suggestFormat = VALID_SUGGEST_FORMATS.has(raw.suggestFormat) ? raw.suggestFormat : 'first';
  const suggestModel = VALID_SUGGEST_MODELS.has(raw.suggestModel) ? raw.suggestModel : 'fast';
  const sceneStyle = VALID_SCENE_STYLES.has(raw.sceneStyle) ? raw.sceneStyle : 'cinematic';
  const sceneFraming = VALID_SCENE_FRAMINGS.has(raw.sceneFraming) ? raw.sceneFraming : 'duo';
  const sceneAspect = VALID_SCENE_ASPECTS.has(raw.sceneAspect) ? raw.sceneAspect : 'landscape';
  return {
    heroineAvatar,
    playerAvatar,
    bgImage,
    mobileBgImage,
    bgEnabled,
    bgOpacity,
    bgFit,
    bgFocusX,
    fontSize,
    fontFamily,
    dialogueAccent,
    nightDim,
    layoutMode,
    bubbleStyle,
    focusMode,
    favs,
    imageLabels,
    highlights,
    resolvedEchoIds,
    showOoc,
    draft,
    readingAnchor,
    suggestFormat,
    suggestModel,
    sceneStyle,
    sceneFraming,
    sceneAspect,
  };
}

function readPrefsStoreRaw(dataRoot) {
  const fp = safeSubPath(dataRoot, ['theater_prefs.json'], false);
  let lst;
  try {
    lst = lstatSync(fp);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'missing', version: 1, revision: 0, projects: {}, mtimeMs: 0, hash: 'empty' };
    }
    return { status: 'error', error: 'unreadable_prefs_file' };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { status: 'error', error: 'unsafe_prefs_file' };
  }
  if (lst.size > MAX_PREFS_BYTES) {
    return { status: 'error', error: 'prefs_file_oversized' };
  }
  try {
    const rawText = readFileSync(fp, 'utf-8');
    const raw = JSON.parse(rawText);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 'error', error: 'prefs_file_corrupted' };
    }
    const projects = {};
    if (raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects)) {
      let count = 0;
      for (const [pid, pval] of Object.entries(raw.projects)) {
        if (count >= MAX_PROJECTS) break;
        if (typeof pid !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(pid)) continue;
        projects[pid] = normalizeProjectPref(pval);
        count += 1;
      }
    }
    const revision = Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
    const hash = createHash('sha256').update(rawText).digest('hex').slice(0, 12);
    return { status: 'ok', version: 1, revision, projects, mtimeMs: lst.mtimeMs || 0, hash };
  } catch {
    return { status: 'error', error: 'prefs_file_corrupted' };
  }
}

export function loadAllPrefs(forbiddenProjectRoots = []) {
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, false);
    const res = readPrefsStoreRaw(dataRoot);
    if (res.status === 'error') {
      return { ok: false, error: res.error, version: 1, revision: 0, projects: {}, mtimeMs: 0, hash: 'err' };
    }
    return { ok: true, version: 1, revision: res.revision, projects: res.projects, mtimeMs: res.mtimeMs, hash: res.hash };
  } catch (err) {
    return { ok: false, error: err?.message || 'unsafe_data_dir', version: 1, revision: 0, projects: {}, mtimeMs: 0, hash: 'err' };
  }
}

export function getProjectSharedPrefs(projectId, forbiddenProjectRoots = []) {
  const all = loadAllPrefs(forbiddenProjectRoots);
  const pref =
    typeof projectId === 'string' && Object.hasOwn(all.projects, projectId)
      ? all.projects[projectId]
      : normalizeProjectPref(null);
  const { draft: _omitDraft, readingAnchor: _omitAnchor, ...visualPref } = pref;
  const visualSig = createHash('sha256').update(JSON.stringify(visualPref)).digest('hex').slice(0, 12);
  return {
    pref,
    revision: all.revision,
    mtimeMs: all.mtimeMs,
    sig: `${all.revision}:${all.hash}`,
    visualSig,
    ok: all.ok,
  };
}

export function updateProjectSharedPrefs(projectId, patch, validGalleryFilenames = null, forbiddenProjectRoots = []) {
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(projectId)) {
    throw new Error('Invalid projectId');
  }
  const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);

  return withFileLock(dataRoot, '.prefs.lock', () => {
    const existing = readPrefsStoreRaw(dataRoot);
    if (existing.status === 'error') {
      throw new Error(`Refusing to overwrite preferences: ${existing.error}`);
    }
    const projects = { ...existing.projects };
    if (!Object.hasOwn(projects, projectId) && Object.keys(projects).length >= MAX_PROJECTS) {
      throw new Error(`Preferences project limit reached (${MAX_PROJECTS})`);
    }
    const cur = Object.hasOwn(projects, projectId) ? projects[projectId] : normalizeProjectPref(null);
    const next = { ...cur };
    const allowedSet = validGalleryFilenames ? new Set(validGalleryFilenames) : null;

    const checkGalleryFile = (v) => {
      if (v === '') return '';
      if (typeof v === 'string' && SCENE_REF_RE.test(v)) return v;
      if (!isSafeFilename(v)) return null;
      if (allowedSet && !allowedSet.has(v)) return null;
      return v;
    };

    if (patch && typeof patch === 'object') {
      if (Object.hasOwn(patch, 'heroineAvatar')) {
        const checked = checkGalleryFile(patch.heroineAvatar);
        if (checked !== null) next.heroineAvatar = checked;
      }
      if (Object.hasOwn(patch, 'playerAvatar')) {
        const checked = checkGalleryFile(patch.playerAvatar);
        if (checked !== null) next.playerAvatar = checked;
      }
      if (Object.hasOwn(patch, 'bgImage')) {
        const checked = checkGalleryFile(patch.bgImage);
        if (checked !== null) next.bgImage = checked;
      }
      if (Object.hasOwn(patch, 'mobileBgImage')) {
        const checked = checkGalleryFile(patch.mobileBgImage);
        if (checked !== null) next.mobileBgImage = checked;
      }
      if (Object.hasOwn(patch, 'bgEnabled')) {
        next.bgEnabled = Boolean(patch.bgEnabled);
      }
      if (Object.hasOwn(patch, 'bgOpacity')) {
        const op = Number(patch.bgOpacity);
        if (Number.isFinite(op)) {
          next.bgOpacity = Math.round(Math.max(0.08, Math.min(0.85, op)) * 100) / 100;
        }
      }
      if (Object.hasOwn(patch, 'bgFit') && VALID_BG_FITS.has(patch.bgFit)) {
        next.bgFit = patch.bgFit;
      }
      if (Object.hasOwn(patch, 'bgFocusX')) {
        const fx = Number(patch.bgFocusX);
        if (Number.isFinite(fx)) {
          next.bgFocusX = Math.max(0, Math.min(100, Math.round(fx)));
        }
      }
      if (Object.hasOwn(patch, 'fontSize') && VALID_FONT_SIZES.has(patch.fontSize)) {
        next.fontSize = patch.fontSize;
      }
      if (Object.hasOwn(patch, 'fontFamily') && VALID_FONT_FAMILIES.has(patch.fontFamily)) {
        next.fontFamily = patch.fontFamily;
      }
      if (Object.hasOwn(patch, 'dialogueAccent')) {
        next.dialogueAccent = Boolean(patch.dialogueAccent);
      }
      if (Object.hasOwn(patch, 'nightDim')) {
        next.nightDim = Boolean(patch.nightDim);
      }
      if (Object.hasOwn(patch, 'layoutMode') && VALID_LAYOUT_MODES.has(patch.layoutMode)) {
        next.layoutMode = patch.layoutMode;
      }
      if (Object.hasOwn(patch, 'bubbleStyle') && VALID_BUBBLE_STYLES.has(patch.bubbleStyle)) {
        next.bubbleStyle = patch.bubbleStyle;
      }
      if (Object.hasOwn(patch, 'focusMode')) {
        next.focusMode = Boolean(patch.focusMode);
      }
      if (Object.hasOwn(patch, 'showOoc')) {
        next.showOoc = Boolean(patch.showOoc);
      }
      if (Object.hasOwn(patch, 'draft') && typeof patch.draft === 'string') {
        next.draft = patch.draft.slice(0, MAX_DRAFT_LEN);
      }
      if (Object.hasOwn(patch, 'readingAnchor')) {
        next.readingAnchor = patch.readingAnchor === null ? null : normalizeReadingAnchor(patch.readingAnchor);
      }
      if (Object.hasOwn(patch, 'suggestFormat') && VALID_SUGGEST_FORMATS.has(patch.suggestFormat)) {
        next.suggestFormat = patch.suggestFormat;
      }
      if (Object.hasOwn(patch, 'suggestModel') && VALID_SUGGEST_MODELS.has(patch.suggestModel)) {
        next.suggestModel = patch.suggestModel;
      }
      if (Object.hasOwn(patch, 'sceneStyle') && VALID_SCENE_STYLES.has(patch.sceneStyle)) {
        next.sceneStyle = patch.sceneStyle;
      }
      if (Object.hasOwn(patch, 'sceneFraming') && VALID_SCENE_FRAMINGS.has(patch.sceneFraming)) {
        next.sceneFraming = patch.sceneFraming;
      }
      if (Object.hasOwn(patch, 'sceneAspect') && VALID_SCENE_ASPECTS.has(patch.sceneAspect)) {
        next.sceneAspect = patch.sceneAspect;
      }
      if (Object.hasOwn(patch, 'favs') && Array.isArray(patch.favs)) {
        next.favs = Array.from(
          new Set(
            patch.favs.filter((f) => {
              const c = checkGalleryFile(f);
              return Boolean(c);
            })
          )
        ).slice(0, MAX_FAVS);
      }
      if (Object.hasOwn(patch, 'highlights') && Array.isArray(patch.highlights)) {
        next.highlights = normalizeHighlights(patch.highlights);
      }
      if (Object.hasOwn(patch, 'addHighlight') && patch.addHighlight && typeof patch.addHighlight === 'object') {
        const added = normalizeHighlights([patch.addHighlight]);
        if (added.length) {
          const filtered = normalizeHighlights(next.highlights).filter((h) => h.id !== added[0].id);
          next.highlights = [added[0], ...filtered].slice(0, MAX_HIGHLIGHTS);
        }
      }
      if (Object.hasOwn(patch, 'removeHighlightId') && typeof patch.removeHighlightId === 'string') {
        const rid = patch.removeHighlightId.trim();
        if (rid) {
          next.highlights = normalizeHighlights(next.highlights).filter((h) => h.id !== rid);
        }
      }
      if (Object.hasOwn(patch, 'resolvedEchoIds') && Array.isArray(patch.resolvedEchoIds)) {
        next.resolvedEchoIds = normalizeResolvedEchoIds(patch.resolvedEchoIds);
      }
      if (Object.hasOwn(patch, 'resolveEchoId') && typeof patch.resolveEchoId === 'string') {
        const eid = patch.resolveEchoId.trim();
        if (ECHO_ID_RE.test(eid)) {
          const curList = normalizeResolvedEchoIds(next.resolvedEchoIds).filter((x) => x !== eid);
          next.resolvedEchoIds = [eid, ...curList].slice(0, MAX_RESOLVED_ECHOES);
        }
      }
      if (Object.hasOwn(patch, 'setImageLabel') && patch.setImageLabel && typeof patch.setImageLabel === 'object') {
        const fname = checkGalleryFile(patch.setImageLabel.filename);
        if (fname) {
          const labels = { ...normalizeImageLabels(next.imageLabels) };
          const rawLabel = typeof patch.setImageLabel.label === 'string' ? patch.setImageLabel.label : '';
          const clean = rawLabel.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, MAX_IMAGE_LABEL_CHARS);
          if (clean) labels[fname] = clean;
          else delete labels[fname];
          next.imageLabels = normalizeImageLabels(labels);
        }
      }
      if (Object.hasOwn(patch, 'unresolveEchoId') && typeof patch.unresolveEchoId === 'string') {
        const eid = patch.unresolveEchoId.trim();
        if (eid) {
          next.resolvedEchoIds = normalizeResolvedEchoIds(next.resolvedEchoIds).filter((x) => x !== eid);
        }
      }
    }

    projects[projectId] = normalizeProjectPref(next);
    const nextRevision = (existing.revision || 0) + 1;
    const payload = JSON.stringify({ version: 1, revision: nextRevision, projects }, null, 2);
    if (Buffer.byteLength(payload, 'utf-8') > MAX_PREFS_BYTES) {
      throw new Error('Preferences payload exceeds 512 KiB size limit');
    }

    const fp = safeSubPath(dataRoot, ['theater_prefs.json'], true);
    const tmp = safeSubPath(
      dataRoot,
      [`theater_prefs.tmp.${process.pid}.${Date.now()}.${randomBytes(8).toString('hex')}`],
      true
    );
    try {
      writeFileSync(tmp, payload, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
      renameSync(tmp, fp);
    } finally {
      if (existsSync(tmp)) {
        try {
          unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    }
    return { pref: projects[projectId], revision: nextRevision };
  });
}

/* --------------------------------------------------------------------------
 * Plugin-owned host-verified session registry (`trusted_sessions.json`)
 * Populated ONLY from Antigravity Language Server host APIs (never from files
 * inside RP project directories).
 * -------------------------------------------------------------------------- */
const CONV_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

export function syncTrustedSessions(entries, forbiddenProjectRoots = []) {
  if (!Array.isArray(entries)) return;
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);
    withFileLock(dataRoot, '.sessions.lock', () => {
      const fp = safeSubPath(dataRoot, ['trusted_sessions.json'], true);
      let existingSessions = {};
      try {
        if (existsSync(fp)) {
          const st = lstatSync(fp);
          if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_PREFS_BYTES) {
            const parsed = JSON.parse(readFileSync(fp, 'utf-8'));
            if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
              existingSessions = parsed.sessions;
            }
          }
        }
      } catch {
        existingSessions = {};
      }
      const map = {};
      for (const item of entries.slice(0, MAX_TRUSTED_SESSIONS)) {
        if (!item || typeof item.convId !== 'string' || !CONV_ID_RE.test(item.convId)) continue;
        const ws = Array.isArray(item.workspaces)
          ? Array.from(new Set(item.workspaces.filter((w) => typeof w === 'string' && w.startsWith('/')))).slice(0, 8)
          : [];
        if (!ws.length) continue;
        const incomingMs = Number.isFinite(Number(item.lastModifiedMs)) ? Number(item.lastModifiedMs) : 0;
        const prev = existingSessions[item.convId];
        const prevMs = prev && Number.isFinite(Number(prev.lastModifiedMs)) ? Number(prev.lastModifiedMs) : 0;
        const keepNewerMirror = Boolean(prev && typeof prev === 'object' && prevMs > incomingMs);
        map[item.convId] = {
          workspaces: ws,
          projectId: typeof item.projectId === 'string' ? item.projectId.slice(0, 80) : '',
          title:
            keepNewerMirror && typeof prev.title === 'string' && prev.title.trim()
              ? prev.title.slice(0, 120)
              : typeof item.title === 'string'
                ? item.title.slice(0, 120)
                : '',
          archived:
            keepNewerMirror && typeof prev.archived === 'boolean'
              ? prev.archived
              : Boolean(item.archived),
          summary: typeof item.summary === 'string' ? item.summary.slice(0, 120) : '',
          status: typeof item.status === 'string' ? item.status.slice(0, 64) : '',
          lastModifiedMs: keepNewerMirror ? prevMs : incomingMs,
        };
      }
      const payload = JSON.stringify({ version: 1, updatedAt: Date.now(), sessions: map }, null, 2);
      const tmp = safeSubPath(
        dataRoot,
        [`trusted_sessions.tmp.${process.pid}.${Date.now()}.${randomBytes(8).toString('hex')}`],
        true
      );
      try {
        writeFileSync(tmp, payload, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
        renameSync(tmp, fp);
      } finally {
        if (existsSync(tmp)) {
          try {
            unlinkSync(tmp);
          } catch {
            // ignore
          }
        }
      }
    });
  } catch {
    // non-fatal mirror failure
  }
}

export function loadTrustedSessions(forbiddenProjectRoots = []) {
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, false);
    const fp = safeSubPath(dataRoot, ['trusted_sessions.json'], false);
    const lst = lstatSync(fp);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_PREFS_BYTES) return {};
    const parsed = JSON.parse(readFileSync(fp, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.sessions || typeof parsed.sessions !== 'object') {
      return {};
    }
    return parsed.sessions;
  } catch {
    return {};
  }
}

/* --------------------------------------------------------------------------
 * Async non-blocking thumbnail worker with bounded concurrency & LRU pruning
 * -------------------------------------------------------------------------- */
let activeThumbJobs = 0;
const thumbWaitQueue = [];
const inflightThumbs = new Map();

function acquireThumbSlot() {
  if (activeThumbJobs < MAX_THUMB_CONCURRENCY) {
    activeThumbJobs += 1;
    return Promise.resolve();
  }
  return new Promise((resolveSlot) => {
    thumbWaitQueue.push(resolveSlot);
  });
}

function releaseThumbSlot() {
  activeThumbJobs = Math.max(0, activeThumbJobs - 1);
  if (thumbWaitQueue.length > 0 && activeThumbJobs < MAX_THUMB_CONCURRENCY) {
    activeThumbJobs += 1;
    const next = thumbWaitQueue.shift();
    next();
  }
}

function readBoundedRegularFileWithStat(filePath, maxBytes) {
  let fd = -1;
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > maxBytes) return null;
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    if (st.ino !== lst.ino || st.dev !== lst.dev) return null;
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(65536, st.size));
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return total > 0 ? { buffer: Buffer.concat(chunks, total), stat: st } : null;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function readBoundedRegularFile(filePath, maxBytes) {
  const res = readBoundedRegularFileWithStat(filePath, maxBytes);
  return res ? res.buffer : null;
}

function pruneThumbsLru(thumbsDir) {
  try {
    const entries = [];
    let totalBytes = 0;
    for (const ent of readdirSync(thumbsDir, { withFileTypes: true })) {
      if (!ent.name.endsWith('.jpg') || ent.isSymbolicLink()) continue;
      const fp = join(thumbsDir, ent.name);
      try {
        const st = lstatSync(fp);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        totalBytes += st.size;
        entries.push({ fp, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // ignore
      }
    }
    let remainingFiles = entries.length;
    if (remainingFiles <= MAX_THUMBS_FILES && totalBytes <= MAX_THUMBS_TOTAL_BYTES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of entries) {
      if (remainingFiles <= MAX_THUMBS_FILES && totalBytes <= MAX_THUMBS_TOTAL_BYTES) break;
      try {
        unlinkSync(item.fp);
        totalBytes -= item.size;
        remainingFiles -= 1;
      } catch {
        // continue pruning remaining older entries
      }
    }
  } catch {
    // ignore prune errors
  }
}

function runSipsAsync(srcPath, outPath, dim, quality = 78) {
  return new Promise((resolveOk) => {
    execFile(
      '/usr/bin/sips',
      ['-Z', String(dim), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), srcPath, '--out', outPath],
      { timeout: 6000, windowsHide: true },
      (err) => resolveOk(!err)
    );
  });
}

export async function getThumbnailDataUrlAsync(safeImageInfo, maxDim = 192, forbiddenProjectRoots = []) {
  if (!safeImageInfo || !safeImageInfo.full) return '';
  const dim = Math.max(64, Math.min(1080, Math.round(Number(maxDim) || 192)));
  const maxBytes = dim > 640 ? MAX_PREVIEW_THUMB_BYTES : MAX_THUMB_BYTES;
  const quality = dim >= 640 ? 85 : 80;

  // Snapshot source metadata + bounded bytes up front via O_NOFOLLOW + fstat identity check
  // so sips NEVER re-opens the project path after async slot queuing (eliminates TOCTOU symlink window).
  let srcStat;
  try {
    srcStat = lstatSync(safeImageInfo.full);
    if (srcStat.isSymbolicLink() || !srcStat.isFile() || srcStat.size <= 0 || srcStat.size > MAX_SOURCE_IMAGE_BYTES) {
      return '';
    }
  } catch {
    return '';
  }

  let dataRoot;
  let thumbsDir;
  let cachedPath;
  try {
    dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);
    thumbsDir = safeSubPath(dataRoot, ['thumbs'], true);
    mkdirSync(thumbsDir, { recursive: true, mode: 0o700 });
    const key = createHash('sha256')
      .update(`${safeImageInfo.full}|${Math.round(srcStat.mtimeMs)}|${srcStat.size}|${dim}`)
      .digest('hex')
      .slice(0, 20);
    cachedPath = safeSubPath(dataRoot, ['thumbs', `${key}.jpg`], false);
  } catch {
    return '';
  }

  const hit = readBoundedRegularFile(cachedPath, maxBytes);
  if (hit) return `data:image/jpeg;base64,${hit.toString('base64')}`;

  if (inflightThumbs.has(cachedPath)) {
    return inflightThumbs.get(cachedPath);
  }

  // Read verified regular source bytes BEFORE releasing to async sips queue
  const verifiedSrc = readBoundedRegularFileWithStat(safeImageInfo.full, MAX_SOURCE_IMAGE_BYTES);
  if (!verifiedSrc) return '';
  const srcExt = extname(safeImageInfo.full).toLowerCase();
  const safeSrcExt = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(srcExt) ? srcExt : '.img';

  const job = (async () => {
    await acquireThumbSlot();
    const uniq = `${process.pid}.${Date.now()}.${randomBytes(8).toString('hex')}`;
    const tmpSrc = `${cachedPath}.${uniq}.src${safeSrcExt}`;
    const tmpOut = `${cachedPath}.${uniq}.tmp.jpg`;
    try {
      writeFileSync(tmpSrc, verifiedSrc.buffer, { mode: 0o600, flag: 'wx' });
      const ok = await runSipsAsync(tmpSrc, tmpOut, dim, quality);
      if (ok) {
        const tmpBuf = readBoundedRegularFile(tmpOut, maxBytes);
        if (tmpBuf) {
          try {
            renameSync(tmpOut, cachedPath);
          } catch {
            // another worker beat us
          }
          pruneThumbsLru(thumbsDir);
          return `data:image/jpeg;base64,${tmpBuf.toString('base64')}`;
        }
      }
      // If HD preview (>640) exceeded cap, retry cleanly at 640px using the same private temp source
      if (dim > 640) {
        const okMid = await runSipsAsync(tmpSrc, tmpOut, 640, 76);
        if (okMid) {
          const midBuf = readBoundedRegularFile(tmpOut, MAX_THUMB_BYTES);
          if (midBuf) {
            try {
              renameSync(tmpOut, cachedPath);
            } catch {
              // ignore
            }
            pruneThumbsLru(thumbsDir);
            return `data:image/jpeg;base64,${midBuf.toString('base64')}`;
          }
        }
      }
      // Bounded fallback using already-verified source buffer (never re-opens project path)
      if (verifiedSrc.buffer.length <= MAX_FALLBACK_IMAGE_BYTES) {
        const mime =
          srcExt === '.png' ? 'image/png' : srcExt === '.webp' ? 'image/webp' : srcExt === '.gif' ? 'image/gif' : 'image/jpeg';
        return `data:${mime};base64,${verifiedSrc.buffer.toString('base64')}`;
      }
      return '';
    } finally {
      for (const f of [tmpSrc, tmpOut]) {
        if (existsSync(f)) {
          try {
            unlinkSync(f);
          } catch {
            // ignore
          }
        }
      }
      releaseThumbSlot();
      inflightThumbs.delete(cachedPath);
    }
  })();

  inflightThumbs.set(cachedPath, job);
  return job;
}
