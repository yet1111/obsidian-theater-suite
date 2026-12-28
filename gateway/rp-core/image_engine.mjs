/**
 * Face-Locked Scene Image Generator & Plugin-Private Scene Gallery Store
 * for RP Companion (`gpt-image-2.6-exact` via user-authorized relay).
 *
 * Hardened post dual-core review (v1.8.0):
 * - Cross-process atomic generation lock (`.scene_gen.lock`) prevents concurrent
 *   double-billing across MCP Server and Sidecar processes.
 * - Relay URLs require HTTPS (with explicit localhost/127.0.0.1 exception); short keys
 *   (< 16 chars) are fully masked as `****`; error redaction strips the active key verbatim.
 * - Streaming bounded reads enforce byte caps BEFORE full allocation (32 MiB JSON / 16 MiB image).
 * - Physical deletion unlinks BEFORE index commit (only ENOENT counts as gone; real I/O errors
 *   fail loudly), indexed lookup refuses orphaned/deleted files, and LRU eviction skips pinned refs.
 * - Explicit target `msgId` / `regenerateOfSceneId` fails fast when missing (never silently bills
 *   for a different scene).
 */

import { planSceneCast, readPortrait } from './scene_cast.mjs';
import { createSceneTransfer, SCENE_LOCK_STALE_MS } from './scene_transfer.mjs';
import { buildRelayImageRequest, formatRelayHttpError } from './image_relay_protocol.mjs';
export { discoverSupportingPortraits } from './scene_cast.mjs';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, sep } from 'node:path';
import { ensureSafeDataDir, updateProjectSharedPrefs } from './theater_store.mjs';
import {
  DEFAULT_DIRECTOR_MAX_TURNS,
  DEFAULT_DIRECTOR_TIMEOUT_MS,
  directSceneVisualBriefAsync,
  extractRecentVisualContinuity,
  normalizeRecentStoryTurns,
} from './scene_director.mjs';

export const SCENE_ID_PREFIX = 'scene:';
export const SCENE_ID_RE = /^sc_[a-z0-9]{4,16}_[a-z0-9]{4,10}$/;
export const SCENE_REF_RE = /^scene:(sc_[a-z0-9]{4,16}_[a-z0-9]{4,10})$/;

export const SCENE_STYLES = Object.freeze(['cinematic', 'illustration', 'film']);
export const SCENE_FRAMINGS = Object.freeze(['duo', 'heroine', 'scenery']);
export const SCENE_ASPECTS = Object.freeze(['landscape', 'portrait', 'square']);

export const SCENE_STYLE_LABELS = Object.freeze({
  cinematic: '电影写实',
  illustration: '温暖插画',
  film: '胶片质感',
});

export const SCENE_FRAMING_LABELS = Object.freeze({
  duo: '同框场景',
  heroine: '单人特写',
  scenery: '场景空镜',
});

export const SCENE_ASPECT_SIZES = Object.freeze({
  landscape: '1536x1024',
  portrait: '1440x3200',
  square: '1024x1024',
});

const MAX_SCENES_PER_PROJECT = 60;
const MAX_SCENE_INDEX_BYTES = 256 * 1024;
const MAX_IMAGE_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MAX_API_JSON_BYTES = 32 * 1024 * 1024;
const MAX_REF_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_CUSTOM_NOTE_CHARS = 240;
const MAX_ERROR_CHARS = 220;
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 2500;
const ALLOWED_HTTPS_RE = /^https:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[^\s]*)?$/;
const ALLOWED_LOCAL_HTTP_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:\/[^\s]*)?$/;

let generationInFlight = false;

export function isAllowedRelayUrl(url) {
  if (typeof url !== 'string') return false;
  const u = url.trim();
  return ALLOWED_HTTPS_RE.test(u) || ALLOWED_LOCAL_HTTP_RE.test(u);
}

export function normalizeSceneStyle(v) {
  return SCENE_STYLES.includes(v) ? v : 'cinematic';
}

export function normalizeSceneFraming(v) {
  return SCENE_FRAMINGS.includes(v) ? v : 'duo';
}

export function normalizeSceneAspect(v) {
  return SCENE_ASPECTS.includes(v) ? v : 'landscape';
}

export function isValidSceneId(id) {
  return typeof id === 'string' && SCENE_ID_RE.test(id);
}

export function parseSceneRef(val) {
  if (typeof val !== 'string') return '';
  const m = val.match(SCENE_REF_RE);
  return m ? m[1] : '';
}

function isSameOrInside(parentReal, childReal) {
  if (!parentReal || !childReal) return false;
  if (parentReal === childReal) return true;
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return childReal.startsWith(prefix);
}

function assertNoSymlinks(baseReal, segments) {
  let cur = baseReal;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) return null;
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

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
function syncSleepMs(ms) {
  try {
    Atomics.wait(SLEEP_ARR, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* spin */
    }
  }
}

function withSceneLock(dataRoot, fn) {
  const lockDir = assertNoSymlinks(dataRoot, ['.scenes.lock']);
  if (!lockDir) throw new Error('Unsafe scenes lock path');
  const token = process.pid + '_' + randomBytes(16).toString('hex');
  const name = 'owner_' + token;
  const ownerFile = join(lockDir, name);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let release = null;
  while (Date.now() < deadline) {
    let created = false;
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      created = true;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        if (reclaimGenerationLock(lockDir, LOCK_STALE_MS)) continue;
        syncSleepMs(20);
        continue;
      }
      throw err;
    }
    if (created) {
      let identity;
      try {
        identity = lstatSync(lockDir);
        if (identity.isDirectory() && !identity.isSymbolicLink()) {
          writeFileSync(ownerFile, token, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          const entries = readdirSync(lockDir);
          if (sameGenerationDir(lockDir, identity) && entries.length === 1 && entries[0] === name) {
            release = () => releaseGenerationOwner(lockDir, identity, ownerFile, token);
            break;
          }
        }
        if (identity) releaseGenerationOwner(lockDir, identity, ownerFile, token);
      } catch (err) {
        if (identity && err?.code !== 'EEXIST') releaseGenerationOwner(lockDir, identity, ownerFile, null);
      }
      syncSleepMs(20);
    }
  }
  if (!release) throw new Error('Timed out waiting for scenes lock');
  try {
    return fn();
  } finally {
    release();
  }
}

function sameGenerationDir(dir, expected) {
  const st = lstatSync(dir);
  return st.isDirectory() && !st.isSymbolicLink() && st.dev === expected.dev && st.ino === expected.ino;
}

function staleGenerationEntry(st, staleMs = SCENE_LOCK_STALE_MS) {
  return !st.isSymbolicLink() && Date.now() - st.mtimeMs > staleMs;
}

function readGenerationOwner(file) {
  const st = lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 128) return null;
  const token = readFileSync(file, {encoding:'utf8', flag:constants.O_RDONLY | constants.O_NOFOLLOW}).trim();
  return {st, token};
}

function reclaimGenerationLock(dir, staleMs = SCENE_LOCK_STALE_MS) {
  try {
    const old = lstatSync(dir);
    if (!old.isDirectory() || !staleGenerationEntry(old, staleMs)) return false;
    const names = readdirSync(dir);
    if (names.length > 1) return false;
    const name = names[0];
    if (name && name !== 'owner' && !/^owner_\d+_[a-f0-9]{16,64}$/.test(name)) return false;
    const file = name && join(dir, name);
    const entry = file && readGenerationOwner(file);
    if (file) {
      if (!entry || !staleGenerationEntry(entry.st, staleMs)) return false;
      const valid = name === 'owner'
        ? (entry.token === '' || /^\d+:\d+:[a-f0-9]{8}$/.test(entry.token))
        : name.startsWith('owner_' + entry.token);
      if (!valid) return false;
    }
    if (!sameGenerationDir(dir, old) || !staleGenerationEntry(lstatSync(dir), staleMs)) return false;
    if (file) {
      const current = readGenerationOwner(file);
      if (!current || !staleGenerationEntry(current.st, staleMs) || current.token !== entry.token ||
          current.st.dev !== entry.st.dev || current.st.ino !== entry.st.ino) return false;
      // A second reaper can only remove the observed name, never a replacement owner's marker.
      unlinkSync(file);
    }
    if (!sameGenerationDir(dir, old)) return false;
    rmdirSync(dir);
    return true;
  } catch {
    return false; // Changed owner or a nonempty directory. Leave it for the current writer.
  }
}

function releaseGenerationOwner(dir, identity, file, token) {
  try {
    if (!sameGenerationDir(dir, identity)) return;
    if (token && readGenerationOwner(file)?.token !== token) return;
    try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') return; }
    if (sameGenerationDir(dir, identity)) rmdirSync(dir);
  } catch { /* Already reclaimed or replaced. Never remove a nonempty directory. */ }
}

function acquireCrossProcessGenLock(dataRoot) {
  const dir = assertNoSymlinks(dataRoot, ['.scene_gen.lock']);
  if (!dir) return null;
  const token = process.pid + '_' + randomBytes(16).toString('hex');
  const name = 'owner_' + token;
  const file = join(dir, name);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(dir, {mode:0o700});
    } catch (err) {
      if (err.code === 'EEXIST' && attempt === 0 && reclaimGenerationLock(dir)) continue;
      return null;
    }
    let identity;
    try {
      identity = lstatSync(dir);
      if (!identity.isDirectory() || identity.isSymbolicLink()) return null;
      writeFileSync(file, token, {encoding:'utf8', mode:0o600, flag:'wx'});
      const names = readdirSync(dir);
      if (!sameGenerationDir(dir, identity) || names.length !== 1 || names[0] !== name) {
        releaseGenerationOwner(dir, identity, file, token);
        return null;
      }
      return () => releaseGenerationOwner(dir, identity, file, token);
    } catch (err) {
      // A failed exclusive create can leave a partial file. Roll back only our own random name.
      if (identity && err.code !== 'EEXIST') releaseGenerationOwner(dir, identity, file, null);
      return null;
    }
  }
  return null;
}

function safeShortError(raw, fallback = '生图失败，请稍后重试', secretToStrip = '') {
  let s = typeof raw === 'string' ? raw : raw && typeof raw.message === 'string' ? raw.message : '';
  if (secretToStrip && typeof secretToStrip === 'string' && secretToStrip.length >= 6) {
    s = s.split(secretToStrip).join('***');
  }
  const cleaned = s
    .replace(/https?:(?:\\?\/){2}\S+/gi, '[链接已隐藏]')
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .replace(/\bark-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-[A-Za-z0-9]+)?/gi, 'ark-***')
    .replace(/Bearer\s+[A-Za-z0-9._-]{6,}/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_ERROR_CHARS ? `${cleaned.slice(0, MAX_ERROR_CHARS - 1)}…` : cleaned;
}

function maskKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length < 16) return '****';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

async function readBoundedBytesAsync(res, maxBytes, label, transfer) {
  const cl = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`${label}超出安全大小上限`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) {
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              /* ignore */
            }
            throw new Error(`${label}超出安全大小上限`);
          }
          transfer.received(total);
          chunks.push(Buffer.from(value));
        }
      }
    } finally {
      reader.releaseLock?.();
    }
    transfer.bodyComplete();
    return Buffer.concat(chunks, total);
  }
  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error(`${label}超出安全大小上限`);
    transfer.received(ab.byteLength);
    return Buffer.from(ab);
  }
  const txt = await res.text();
  const buf = Buffer.from(String(txt || ''), 'utf-8');
  if (buf.byteLength > maxBytes) throw new Error(`${label}超出安全大小上限`);
  transfer.received(buf.length);
  return buf;
}

/* --------------------------------------------------------------------------
 * Relay credential store (`rp-data/image_relay.json`, 0600)
 * -------------------------------------------------------------------------- */

export function readImageRelayConfig(forbiddenProjectRoots = []) {
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, false);
    const fp = assertNoSymlinks(dataRoot, ['image_relay.json']);
    if (!fp) return null;
    let lst;
    try {
      lst = lstatSync(fp);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > 16 * 1024) return null;
    const raw = JSON.parse(readFileSync(fp, 'utf-8'));
    if (!raw || typeof raw !== 'object') return null;
    const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim().replace(/\/+$/, '') : '';
    const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
    const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim().slice(0, 80) : 'gpt-image-2.6-exact';
    if (!baseUrl || !isAllowedRelayUrl(baseUrl) || !apiKey) return null;
    return { baseUrl, apiKey, model };
  } catch {
    return null;
  }
}

export function getImageRelayPublicStatus(forbiddenProjectRoots = []) {
  const cfg = readImageRelayConfig(forbiddenProjectRoots);
  if (!cfg) {
    return { configured: false, baseUrl: '', model: 'gpt-image-2.6-exact', keyMask: '' };
  }
  return {
    configured: true,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    keyMask: maskKey(cfg.apiKey),
  };
}

export function saveImageRelayConfig({ baseUrl, apiKey, model = 'gpt-image-2.6-exact' }, forbiddenProjectRoots = []) {
  const cleanUrl = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  const rawKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  const cleanModel = typeof model === 'string' && model.trim() ? model.trim().slice(0, 80) : 'gpt-image-2.6-exact';
  if (!cleanUrl || !isAllowedRelayUrl(cleanUrl)) {
    throw new Error('无效的中转接口地址（必须使用 HTTPS）');
  }
  const existing = readImageRelayConfig(forbiddenProjectRoots);
  let cleanKey = rawKey;
  if (!cleanKey && existing && existing.apiKey) {
    let sameOrigin = false;
    try {
      sameOrigin = new URL(existing.baseUrl).origin === new URL(cleanUrl).origin;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin) {
      throw new Error('生图接口域名已变更，为防密钥误发请重新填写 API Key');
    }
    cleanKey = existing.apiKey;
  }
  if (!cleanKey || cleanKey.length < 8 || cleanKey.length > 300) {
    throw new Error('无效的 API Key');
  }
  const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);
  const fp = assertNoSymlinks(dataRoot, ['image_relay.json']);
  if (!fp) throw new Error('Unsafe relay config path');
  const tmp = assertNoSymlinks(dataRoot, [`.image_relay.tmp.${process.pid}.${Date.now()}.${randomBytes(8).toString('hex')}`]);
  const body = JSON.stringify({ version: 1, baseUrl: cleanUrl, apiKey: cleanKey, model: cleanModel }, null, 2);
  try {
    writeFileSync(tmp, body, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, fp);
  } finally {
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }
  return getImageRelayPublicStatus(forbiddenProjectRoots);
}

/* --------------------------------------------------------------------------
 * Plugin-private Scene Gallery index & file helpers
 * -------------------------------------------------------------------------- */

function normalizeSceneRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = isValidSceneId(raw.id) ? raw.id : '';
  const projectId = typeof raw.projectId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(raw.projectId) ? raw.projectId : '';
  const filename =
    typeof raw.filename === 'string' && /^sc_[a-z0-9]{4,16}_[a-z0-9]{4,10}\.(?:png|jpg|jpeg|webp)$/i.test(raw.filename)
      ? raw.filename
      : '';
  if (!id || !projectId || !filename) return null;
  return {
    id,
    projectId,
    sessionId: typeof raw.sessionId === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(raw.sessionId) ? raw.sessionId : '',
    msgId: typeof raw.msgId === 'string' ? raw.msgId.trim().slice(0, 64) : '',
    filename,
    style: normalizeSceneStyle(raw.style),
    framing: normalizeSceneFraming(raw.framing),
    aspect: normalizeSceneAspect(raw.aspect),
    ...(Array.isArray(raw.subjects) ? {
      subjects: raw.subjects.slice(0,4).map(s => ({
        role: s?.role === 'player' || s?.role === 'heroine' ? s.role : 'supporting',
        name: String(s?.name || '').slice(0,32), refFile: basename(String(s?.refFile || '')).slice(0,255),
      })),
      castMode: raw.castMode === 'manual' ? 'manual' : 'auto',
    } : {}),
    customNote: typeof raw.customNote === 'string' ? raw.customNote.trim().slice(0, MAX_CUSTOM_NOTE_CHARS) : '',
    caption: typeof raw.caption === 'string' ? raw.caption.trim().slice(0, 120) : '',
    model: typeof raw.model === 'string' ? raw.model.trim().slice(0, 64) : 'gpt-image-2.6-exact',
    usedRefs: Array.isArray(raw.usedRefs) ? raw.usedRefs.filter((x) => typeof x === 'string').slice(0, 4) : [],
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
    savedToProject: typeof raw.savedToProject === 'string' ? raw.savedToProject.trim().slice(0, 180) : '',
  };
}

function readScenesIndexRaw(dataRoot) {
  const fp = assertNoSymlinks(dataRoot, ['scenes_index.json']);
  if (!fp) return { status: 'error', error: 'unsafe_scenes_index' };
  let lst;
  try {
    lst = lstatSync(fp);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'missing', version: 1, revision: 0, projects: {}, hash: 'empty' };
    }
    return { status: 'error', error: 'unreadable_scenes_index' };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return { status: 'error', error: 'unsafe_scenes_index' };
  if (lst.size > MAX_SCENE_INDEX_BYTES) return { status: 'error', error: 'scenes_index_oversized' };
  try {
    const rawText = readFileSync(fp, 'utf-8');
    const raw = JSON.parse(rawText);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 'error', error: 'scenes_index_corrupted' };
    }
    const projects = {};
    if (raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects)) {
      for (const [pid, arr] of Object.entries(raw.projects)) {
        if (!/^[a-zA-Z0-9_-]{4,64}$/.test(pid) || !Array.isArray(arr)) continue;
        const clean = [];
        const seen = new Set();
        for (const item of arr) {
          const rec = normalizeSceneRecord(item);
          if (!rec || rec.projectId !== pid || seen.has(rec.id)) continue;
          seen.add(rec.id);
          clean.push(rec);
          if (clean.length >= MAX_SCENES_PER_PROJECT) break;
        }
        projects[pid] = clean;
      }
    }
    const revision = Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
    const hash = createHash('sha256').update(rawText).digest('hex').slice(0, 12);
    return { status: 'ok', version: 1, revision, projects, hash };
  } catch {
    return { status: 'error', error: 'scenes_index_corrupted' };
  }
}

function writeScenesIndexAtomic(dataRoot, projects, nextRevision) {
  const payload = JSON.stringify({ version: 1, revision: nextRevision, projects }, null, 2);
  if (Buffer.byteLength(payload, 'utf-8') > MAX_SCENE_INDEX_BYTES) {
    throw new Error('剧照索引体积超出安全上限');
  }
  const fp = assertNoSymlinks(dataRoot, ['scenes_index.json']);
  const tmp = assertNoSymlinks(dataRoot, [`.scenes_index.tmp.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}`]);
  if (!fp || !tmp) throw new Error('Unsafe scenes index path');
  try {
    writeFileSync(tmp, payload, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, fp);
  } finally {
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }
}

function getReferencedSceneIdsInPrefs(dataRoot, projectId) {
  const refs = new Set();
  try {
    const prefsPath = assertNoSymlinks(dataRoot, ['theater_prefs.json']);
    if (!prefsPath || !existsSync(prefsPath)) return refs;
    const raw = JSON.parse(readFileSync(prefsPath, 'utf-8'));
    const cur = raw?.projects?.[projectId];
    if (cur && typeof cur === 'object') {
      for (const field of ['bgImage', 'mobileBgImage', 'heroineAvatar', 'playerAvatar']) {
        const sid = parseSceneRef(cur[field]);
        if (sid) refs.add(sid);
      }
    }
  } catch {
    /* ignore */
  }
  return refs;
}

function resolveRawSceneFileOnDisk(dataRoot, projectId, sid) {
  try {
    const projDir = assertNoSymlinks(dataRoot, ['scenes', projectId]);
    if (!projDir || !existsSync(projDir)) return null;
    const projDirReal = realpathSync(projDir);
    if (!isSameOrInside(dataRoot, projDirReal)) return null;
    for (const ext of ['.png', '.jpg', '.webp']) {
      const candidate = join(projDirReal, `${sid}${ext}`);
      try {
        const lst = lstatSync(candidate);
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > MAX_IMAGE_DOWNLOAD_BYTES) continue;
        const real = realpathSync(candidate);
        if (isSameOrInside(projDirReal, real)) return real;
      } catch {
        /* try next ext */
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function listProjectScenes(projectId, forbiddenProjectRoots = []) {
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(projectId)) {
    return { scenes: [], revision: 0, hash: 'empty' };
  }
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, false);
    const idx = readScenesIndexRaw(dataRoot);
    if (idx.status === 'error') return { scenes: [], revision: 0, hash: 'err' };
    const list = Array.isArray(idx.projects[projectId]) ? idx.projects[projectId] : [];
    const existing = list.filter((rec) => Boolean(resolveRawSceneFileOnDisk(dataRoot, projectId, rec.id)));
    return { scenes: existing, revision: idx.revision || 0, hash: idx.hash || 'empty' };
  } catch {
    return { scenes: [], revision: 0, hash: 'err' };
  }
}

export function resolveSafeSceneImagePath(projectId, sceneIdOrRef, forbiddenProjectRoots = [], opts = {}) {
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(projectId)) return null;
  const sid = parseSceneRef(sceneIdOrRef) || (isValidSceneId(sceneIdOrRef) ? sceneIdOrRef : '');
  if (!sid) return null;
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, false);
    // Enforce index membership unless explicitly bypassed (prevents serving deleted/orphaned files)
    if (!opts?.allowUnindexed) {
      const idx = readScenesIndexRaw(dataRoot);
      if (idx.status === 'ok') {
        const list = Array.isArray(idx.projects[projectId]) ? idx.projects[projectId] : [];
        if (!list.some((x) => x.id === sid)) return null;
      }
    }
    return resolveRawSceneFileOnDisk(dataRoot, projectId, sid);
  } catch {
    return null;
  }
}

export function deleteProjectScene(projectId, sceneId, forbiddenProjectRoots = []) {
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(projectId)) {
    return { ok: false, error: '无效项目 ID' };
  }
  const sid = parseSceneRef(sceneId) || (isValidSceneId(sceneId) ? sceneId : '');
  if (!sid) return { ok: false, error: '无效剧照 ID' };

  const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);
  let removedRecord = null;
  let removedFilePath = '';
  let nextRevision = 0;

  try {
    withSceneLock(dataRoot, () => {
      const idx = readScenesIndexRaw(dataRoot);
      if (idx.status === 'error') {
        throw new Error(`无法更新剧照索引：${idx.error}`);
      }
      const projects = { ...idx.projects };
      const curList = Array.isArray(projects[projectId]) ? projects[projectId] : [];
      const target = curList.find((x) => x.id === sid);
      const filePath = resolveRawSceneFileOnDisk(dataRoot, projectId, sid);
      if (!target && !filePath) {
        throw new Error('剧照不存在或已被删除');
      }
      // Unlink physical file FIRST; only ENOENT counts as gone — real I/O errors fail loudly!
      if (filePath) {
        try {
          unlinkSync(filePath);
          removedFilePath = filePath;
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw new Error(`删除剧照文件失败：${err?.code || 'IO_ERROR'}`);
          }
        }
      }
      removedRecord = target || { id: sid };
      projects[projectId] = curList.filter((x) => x.id !== sid);
      nextRevision = (idx.revision || 0) + 1;
      writeScenesIndexAtomic(dataRoot, projects, nextRevision);
    });
  } catch (err) {
    return { ok: false, error: safeShortError(err, '删除剧照失败') };
  }

  // Clean up any dangling `scene:<sid>` references in shared preferences (bg/avatars)
  const sceneRef = `${SCENE_ID_PREFIX}${sid}`;
  let updatedPrefs = null;
  try {
    const prefsPath = assertNoSymlinks(dataRoot, ['theater_prefs.json']);
    if (prefsPath && existsSync(prefsPath)) {
      const raw = JSON.parse(readFileSync(prefsPath, 'utf-8'));
      const cur = raw?.projects?.[projectId];
      if (cur && typeof cur === 'object') {
        const patch = {};
        if (cur.bgImage === sceneRef) {
          patch.bgImage = '';
          if (!cur.mobileBgImage || cur.mobileBgImage === sceneRef) patch.bgEnabled = false;
        }
        if (cur.mobileBgImage === sceneRef) {
          patch.mobileBgImage = '';
        }
        if (cur.heroineAvatar === sceneRef) patch.heroineAvatar = '';
        if (cur.playerAvatar === sceneRef) patch.playerAvatar = '';
        if (Object.keys(patch).length > 0) {
          const saved = updateProjectSharedPrefs(projectId, patch, null, forbiddenProjectRoots);
          updatedPrefs = saved.pref;
        }
      }
    }
  } catch {
    // non-fatal preference hygiene
  }

  return {
    ok: true,
    projectId,
    deletedId: sid,
    revision: nextRevision,
    hadFile: Boolean(removedFilePath),
    record: removedRecord,
    prefs: updatedPrefs,
  };
}

export function exportSceneToProjectGallery(project, sceneId, forbiddenProjectRoots = []) {
  if (!project?.id || !project?.path) return { ok: false, error: '项目不存在' };
  const sid = parseSceneRef(sceneId) || (isValidSceneId(sceneId) ? sceneId : '');
  if (!sid) return { ok: false, error: '无效剧照 ID' };

  const srcReal = resolveSafeSceneImagePath(project.id, sid, forbiddenProjectRoots);
  if (!srcReal) return { ok: false, error: '剧照原图不存在' };

  let projectReal;
  try {
    projectReal = realpathSync(project.path);
  } catch {
    return { ok: false, error: '项目目录不可访问' };
  }

  const galleryDir = join(projectReal, '人设图');
  let outName = '';
  try {
    if (existsSync(galleryDir)) {
      const lst = lstatSync(galleryDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return { ok: false, error: '项目 人设图/ 目录异常（拒绝软链）' };
      }
    } else {
      mkdirSync(galleryDir, { recursive: true });
    }
    const galReal = realpathSync(galleryDir);
    if (!isSameOrInside(projectReal, galReal)) {
      return { ok: false, error: '目标目录越界，已拒绝导出' };
    }
    const ext = extname(srcReal).toLowerCase() || '.png';
    const d = new Date();
    const stamp = `${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
    const shortTag = sid.slice(-6);
    outName = `剧照_${stamp}_${shortTag}${ext}`;
    const outPath = join(galReal, outName);
    const buf = readFileSync(srcReal);
    const fd = openSync(outPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    try {
      writeFileSync(fd, buf);
    } catch (writeErr) {
      try {
        unlinkSync(outPath);
      } catch {
        /* ignore partial cleanup */
      }
      throw writeErr;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return { ok: false, error: safeShortError(err, '另存到项目人设图失败') };
  }

  // File is safely written; record metadata best-effort so we never misreport an exported file as failed
  let indexWarn = false;
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);
    withSceneLock(dataRoot, () => {
      const idx = readScenesIndexRaw(dataRoot);
      if (idx.status === 'error') return;
      const projects = { ...idx.projects };
      const list = Array.isArray(projects[project.id]) ? projects[project.id].slice() : [];
      const hit = list.find((x) => x.id === sid);
      if (hit) {
        hit.savedToProject = outName;
        projects[project.id] = list;
        writeScenesIndexAtomic(dataRoot, projects, (idx.revision || 0) + 1);
      }
    });
  } catch {
    indexWarn = true;
  }

  return { ok: true, filename: outName, projectId: project.id, sceneId: sid, indexWarn };
}

/* --------------------------------------------------------------------------
 * Reference portrait selection, prompt builder & gpt-image-2.6-exact caller
 * -------------------------------------------------------------------------- */

function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

export function pickReferencePortraits({ framing = 'duo', heroineRefPath = '', playerRefPath = '', extraRefs = [] } = {}) {
  const cleanFraming = normalizeSceneFraming(framing);
  if (cleanFraming === 'scenery') return [];
  const refs = [];
  const tryPush = (role, p, name = '') => {
    if (!p || typeof p !== 'string') return;
    try {
      const lst = lstatSync(p);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > MAX_REF_IMAGE_BYTES) return;
      const real = realpathSync(p);
      if (refs.some((r) => r.path === real)) return;
      const cleanName = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 32) : '';
      refs.push(cleanName ? { role, name: cleanName, path: real, filename: basename(real) } : { role, path: real, filename: basename(real) });
    } catch {
      /* skip unreadable ref */
    }
  };
  tryPush('heroine', heroineRefPath);
  if (cleanFraming === 'duo') {
    tryPush('player', playerRefPath);
    if (Array.isArray(extraRefs)) {
      let supCount = 0;
      for (const item of extraRefs) {
        if (supCount >= 2) break;
        if (!item || typeof item !== 'object') continue;
        const prevLen = refs.length;
        tryPush('supporting', item.path, item.name || '');
        if (refs.length > prevLen) supCount++;
      }
    }
  }
  return refs;
}

function cleanProseExcerpt(text, maxLen = 700) {
  const clean = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^>\s*/gm, '')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

export function buildSceneImagePrompt({
  heroineName = '她',
  playerName = '他',
  projectTitle = '',
  moment = null,
  targetText = '',
  prevText = '',
  recentMessages = [],
  directorBrief = null,
  style = 'cinematic',
  framing = 'duo',
  aspect = 'landscape',
  customNote = '',
  refs = [],
  subjects = null,
  variation = false,
} = {}) {
  const cleanStyle = normalizeSceneStyle(style);
  const cleanFraming = normalizeSceneFraming(framing);
  const cleanAspect = normalizeSceneAspect(aspect);
  const cleanNote = String(customNote || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CUSTOM_NOTE_CHARS);
  const names = subjects?.map(s => s.name) ?? (cleanFraming === 'scenery' ? [] :
    cleanFraming === 'heroine' ? [heroineName] : [heroineName,playerName,...refs.filter(r => r.role === 'supporting').map(r => r.name)]);
  const [hName,pName] = names;

  const hasRefs = Array.isArray(refs) && refs.length > 0;
  const styleDirective =
    cleanStyle === 'illustration'
      ? 'High-aesthetic modern 2D refined semi-painterly visual novel / Makoto Shinkai inspired contemporary Asian slice-of-life anime film still illustration. Clean delicate linework, luminous atmospheric lighting, rich tactile everyday details, strictly 2D illustration, zero 3D render.'
      : cleanStyle === 'film'
      ? 'Contemporary Chinese realist indie cinema 35mm Kodak Portra film still photography. Subtle organic film grain, soft natural window/ambient lighting, authentic everyday lived-in textures, shallow depth of field, quiet emotional warmth, zero AI plastic gloss.'
      : hasRefs
      ? 'High-aesthetic contemporary East Asian realist cinema atmosphere & lighting (Wong Kar-wai / Kore-eda naturalism), rendered in the EXACT visual medium and brushwork of Reference image 1 (when Reference image 1 is refined semi-realistic painterly CG illustration, keep EVERY character and the entire frame in that same luminous semi-realistic painterly style — NEVER convert into live-action real-person camera photography). Authentic lived-in contemporary everyday atmosphere, crisp natural lighting, delicate skin & fabric textures, unposed candid emotional framing, zero glossy cliché.'
      : 'High-aesthetic contemporary East Asian realist cinema film still (Wong Kar-wai / Kore-eda naturalism). Authentic lived-in contemporary everyday atmosphere, crisp natural lighting, delicate skin & fabric textures, unposed candid emotional framing, zero glossy cliché.';

  const hasOtherChars = names.length > 2;
  const framingDirective = !names.length
    ? 'Pure environmental still. No people, faces, reflections or silhouettes. Focus on the tangible setting.'
    : names.length === 1
    ? 'Strictly SOLO single-person candid portrait of ' + hName + ' alone. No part of another person may enter the frame.'
    : 'Candid cinematic group portrait. Exactly ' + names.length + ' people in frame, in this order: ' + names.join(', ') +
      '. Separate identities, distinct positions and natural interactions. No extra people.';

  const aspectDirective =
    cleanAspect === 'portrait'
      ? 'Vertical 9:20 portrait composition tailored for mobile fullscreen viewing, with generous ambient headroom above and balanced left/right breathing margins so subjects never get clipped at the edges.'
      : cleanAspect === 'square'
      ? 'Balanced 1:1 square editorial composition.'
      : 'Widescreen 3:2 cinematic still composition.';

  const antiCloningRule = names.length > 1
    ? 'STRICT ANTI-CLONING RULE: Give each person a distinct face. Never copy, swap or blend their features. ' +
      'Any supplied portrait belongs only to its named character, including when others have no portrait.'
    : '';

  const refDirective = refs.length
    ? refs
        .map((r, i) => 'Reference image ' + (i+1) + ' is ' + (r.name || (r.role === 'player' ? pName : hName)) +
          ' — FACE IDENTITY ONLY: preserve exact distinct facial structure, eyes, skin tone and natural hair color.')
        .join(' ') +
      " MANDATORY REFERENCE OVERRIDE: Use the reference image(s) STRICTLY for facial identity, natural hair color, and (from Reference image 1) unified rendering medium/art style ONLY. COMPLETELY IGNORE and DISCARD the reference photo's clothing, outerwear, accessories, hairstyle styling (updo/claw-clip/loose/damp), pose, lighting, and background — dress and style the subject(s) 100% according to the CURRENT SCENE WARDROBE & HAIRSTYLE below." +
      (cleanStyle !== 'film'
        ? ' UNIFIED ART-STYLE LOCK: Keep ALL characters in frame (including those without portraits) strictly in the EXACT same rendering medium as Reference image 1 — NEVER drift into live-action photography when Reference image 1 is refined semi-realistic illustration.'
        : '')
    : '';

  const turns = normalizeRecentStoryTurns({ recentMessages, prevText, maxTurns: DEFAULT_DIRECTOR_MAX_TURNS });
  const hasLiveHistory = Array.isArray(recentMessages) && turns.length >= 2;
  const rawMain = targetText || moment?.lastTurnRaw || moment?.stopPoint || '';
  const hasBrief = Boolean(directorBrief && typeof directorBrief === 'object');

  const visualSheetLines = [];
  if (hasBrief) {
    if (cleanFraming !== 'scenery' && directorBrief.heroineOutfitAndHair) {
      visualSheetLines.push(`- ${hName} CURRENT outfit, makeup & hairstyle: ${directorBrief.heroineOutfitAndHair}`);
    }
    if (pName && directorBrief.playerOutfitAndHair) {
      visualSheetLines.push(`- ${pName} CURRENT outfit & appearance: ${directorBrief.playerOutfitAndHair}`);
    }
    if (hasOtherChars && directorBrief.otherCharacters) {
      visualSheetLines.push(`- ${names.slice(2).join(', ')} (outfit, hair & position): ${directorBrief.otherCharacters}`);
    }
    if (directorBrief.actionAndExpression) {
      visualSheetLines.push(`- Pose, proximity & expression: ${directorBrief.actionAndExpression}`);
    }
    if (directorBrief.settingAndLighting) {
      visualSheetLines.push(`- Setting, time & lighting: ${directorBrief.settingAndLighting}`);
    }
    if (directorBrief.propsAndDetails) {
      visualSheetLines.push(`- Visible props & tactile details: ${directorBrief.propsAndDetails}`);
    }
    if (directorBrief.cameraAndComposition) {
      visualSheetLines.push(`- Camera & composition: ${directorBrief.cameraAndComposition}`);
    }
  }

  const continuityClues = !hasBrief
    ? extractRecentVisualContinuity({
        recentMessages,
        prevText,
        targetText: rawMain,
      })
    : '';

  const sceneContext = [];
  if (projectTitle) sceneContext.push(`Story: ${projectTitle}`);
  if (moment?.storyDate && !hasLiveHistory) sceneContext.push(`Time/Date: ${moment.storyDate}`);
  if (moment?.stopPoint && !hasBrief) {
    if (hasLiveHistory) {
      sceneContext.push(
        `Earlier save baseline (ONLY use if NOT superseded by newer turns below): ${cleanProseExcerpt(moment.stopPoint, 160)}`
      );
    } else {
      sceneContext.push(`Setting/Stop point: ${cleanProseExcerpt(moment.stopPoint, 220)}`);
    }
  }
  if (!hasBrief && prevText) sceneContext.push(`Preceding beat: ${cleanProseExcerpt(prevText, 240)}`);

  const mainExcerpt = cleanProseExcerpt(rawMain, hasBrief ? 420 : 720);

  const parts = [
    styleDirective,
    framingDirective,
    aspectDirective,
    refDirective,
    antiCloningRule,
    visualSheetLines.length
      ? `CURRENT SCENE VISUAL SHEET (MANDATORY — STRICTLY OVERRIDES REFERENCE PHOTO OUTFIT, HAIRSTYLE STYLING & BACKGROUND):\n${visualSheetLines.join('\n')}`
      : '',
    continuityClues
      ? `CURRENT OUTFIT, HAIRSTYLE & SETTING CLUES (chronological — newest [NOW]/[T-1] lines strictly override earlier outfits & reference photos):\n${continuityClues}`
      : '',
    sceneContext.length ? `Scene context:\n${sceneContext.join('\n')}` : '',
    mainExcerpt
      ? `${hasBrief ? 'Key story moment (prose reference — follow the visual sheet above for wardrobe/hair/setting)' : 'Key story moment to visualize faithfully'}:\n${mainExcerpt}`
      : '',
    cleanNote ? `Visual details (never alter the selected cast): ${cleanNote}` : '',
    variation
      ? 'Create a fresh, distinct alternative camera angle, subtle lighting variation, and natural candid pose compared to previous takes.'
      : '',
    names.length ? 'Strict cast rule: ONLY ' + names.join(', ') + '. No extras even if mentioned in dialogue or notes.'
      : 'Strict empty-scene rule: ZERO people, ZERO faces, ZERO hands, and ZERO silhouettes anywhere in the frame.',
    'Strict constraints: NO text, NO subtitles, NO speech bubbles, NO watermarks, NO UI elements, NO distorted hands or extra fingers.',
  ].filter(Boolean);

  return parts.join('\n\n');
}

function buildCaption(targetText, customNote, framing, style) {
  if (customNote && customNote.trim()) {
    const s = customNote.trim().replace(/[*_`]+/g, '');
    return s.length > 36 ? `${s.slice(0, 35)}…` : s;
  }
  const clean = cleanProseExcerpt(targetText, 80).replace(/[*_`>#]+/g, '').replace(/\s+/g, ' ').trim();
  if (clean) return clean.length > 36 ? `${clean.slice(0, 35)}…` : clean;
  return `${SCENE_FRAMING_LABELS[framing] || '剧照'} · ${SCENE_STYLE_LABELS[style] || ''}`;
}

export function clearSavedToProjectRef(projectId, exportedFilename, forbiddenProjectRoots = []) {
  if (!projectId || !/^[a-zA-Z0-9_-]{4,64}$/.test(projectId)) return;
  const cleanName = typeof exportedFilename === 'string' ? exportedFilename.trim() : '';
  if (!cleanName) return;
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, false);
    withSceneLock(dataRoot, () => {
      const idx = readScenesIndexRaw(dataRoot);
      if (idx.status !== 'ok') return;
      const list = Array.isArray(idx.projects[projectId]) ? idx.projects[projectId] : [];
      let changed = false;
      const next = list.map((rec) => {
        if (rec && rec.savedToProject === cleanName) {
          changed = true;
          return { ...rec, savedToProject: '' };
        }
        return rec;
      });
      if (changed) {
        idx.projects[projectId] = next;
        writeScenesIndexAtomic(dataRoot, idx.projects, (idx.revision || 0) + 1);
      }
    });
  } catch {
    // non-fatal metadata sync
  }
}

export function resetImageEngineStateForTest() {
  generationInFlight = false;
  try {
    const dataRoot = ensureSafeDataDir([], false);
    const lockDir = assertNoSymlinks(dataRoot, ['.scene_gen.lock']);
    if (lockDir && existsSync(lockDir)) reclaimGenerationLock(lockDir);
  } catch {
    /* ignore */
  }
}

export function resolveTargetMessageForScene(th, requestedMsgId = '', regenerateOfSceneId = '') {
  const msgs = (Array.isArray(th?.messages) ? th.messages : []).filter(m =>
    m && !m.tombstone && !m.isOoc && m.kind !== 'save' && !m.saveSummary &&
    typeof m.text === 'string' && m.text.trim()
  );
  const scenes = Array.isArray(th?.scenes) ? th.scenes : [];
  const explicitRegen = typeof regenerateOfSceneId === 'string' ? regenerateOfSceneId.trim() : '';
  const explicitMsg = typeof requestedMsgId === 'string' ? requestedMsgId.trim() : '';

  const collectPrecedingTurns = (endExclusiveIdx) => {
    const out = [];
    for (let i = endExclusiveIdx - 1; i >= 0 && out.length < DEFAULT_DIRECTOR_MAX_TURNS; i--) {
      const m = msgs[i];
      out.unshift({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text.trim() });
    }
    return out;
  };

  let prevScene = null;
  if (explicitRegen) {
    prevScene = scenes.find((s) => s && s.id === explicitRegen) || null;
    if (!prevScene) {
      return {
        effectiveMsgId: '',
        targetText: '',
        prevText: '',
        recentMessages: [],
        prevScene: null,
        notFoundError: '原剧照已不存在，无法重画',
      };
    }
  }

  let effectiveMsgId = prevScene ? prevScene.msgId : explicitMsg;
  const isExplicitTarget = Boolean(explicitMsg || explicitRegen);

  let targetText = '';
  let prevText = '';
  let recentMessages = [];

  if (effectiveMsgId === '__recap__') {
    targetText = String(th?.recap?.text || th?.moment?.lastTurnRaw || th?.moment?.stopPoint || '').trim();
  } else if (effectiveMsgId) {
    const idx = msgs.findIndex(m => String(m.id) === effectiveMsgId);
    if (idx >= 0) {
      targetText = String(msgs[idx].text || '').trim();
      recentMessages = collectPrecedingTurns(idx);
      prevText = recentMessages.length ? recentMessages[recentMessages.length - 1].text : '';
    }
  }

  // Never silently bill for a different scene when caller explicitly named a target!
  if (isExplicitTarget && !targetText) {
    return {
      effectiveMsgId,
      targetText: '',
      prevText: '',
      recentMessages: [],
      prevScene,
      notFoundError: '未找到指定剧情段（可能已超出最近 120 条或会话已切换），已取消绘制以避免画错幕',
    };
  }

  if (!targetText) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === 'assistant') {
        effectiveMsgId = String(m.id);
        targetText = m.text.trim();
        recentMessages = collectPrecedingTurns(i);
        prevText = recentMessages.length ? recentMessages[recentMessages.length - 1].text : '';
        break;
      }
    }
  }

  if (!targetText) {
    effectiveMsgId = effectiveMsgId || '__recap__';
    targetText = String(th?.recap?.text || th?.moment?.lastTurnRaw || th?.moment?.stopPoint || '').trim();
  }

  return { effectiveMsgId, targetText, prevText, recentMessages, prevScene, notFoundError: '' };
}

function decodeBase64ImageField(rawValue) {
  const cleaned = String(rawValue || '')
    .trim()
    .replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '')
    .replace(/\s+/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  if (!cleaned) return { ok: false, error: '中转生图接口未返回有效图片数据' };
  const maxB64Chars = Math.ceil((MAX_IMAGE_DOWNLOAD_BYTES * 4) / 3) + 128;
  if (cleaned.length > maxB64Chars) {
    return { ok: false, error: '生成的图片体积超出 16MB 上限，已拒绝落盘' };
  }
  const padLen = cleaned.length % 4;
  const padded = padLen === 0 ? cleaned : `${cleaned}${'='.repeat(4 - padLen)}`;
  return { ok: true, buffer: Buffer.from(padded, 'base64') };
}

async function resolveRelayImageBufferAsync(json, fetchImpl, transfer) {
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.images) ? json.images : null;
  const item = list && list.length > 0 ? list[0] : null;
  if (!item || typeof item !== 'object') {
    return { ok: false, error: '中转生图接口未返回有效图片数据' };
  }
  const rawB64 = [item.b64_json, item.image_base64, item.base64].find((v) => typeof v === 'string' && v.trim());
  if (rawB64) {
    return decodeBase64ImageField(rawB64);
  }
  const rawUrl = [item.url, item.image_url].find((v) => typeof v === 'string' && v.trim());
  if (rawUrl) {
    const trimmedUrl = rawUrl.trim();
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(trimmedUrl)) {
      return decodeBase64ImageField(trimmedUrl);
    }
    if (/^https:\/\//i.test(trimmedUrl)) {
      transfer.downloading();
      const dlRes = await fetchImpl(trimmedUrl, {
        method: 'GET',
        redirect: 'error',
        signal: transfer.signal,
      });
      if (!dlRes.ok) {
        return { ok: false, error: `下载生成图片失败 (HTTP ${dlRes.status})` };
      }
      const imgBuf = await readBoundedBytesAsync(dlRes, MAX_IMAGE_DOWNLOAD_BYTES, '下载图片', transfer);
      return { ok: true, buffer: imgBuf };
    }
  }
  return { ok: false, error: '中转接口返回的图片字段格式不受支持' };
}

function prepareCast({
  projectDir, projectId, projectTitle, forbiddenProjectRoots, sharedPrefs, heroineAvatar, playerAvatar,
  heroineName, playerName, moment, targetText, heroineRefPath, playerRefPath, extraRefs, framing, customNote,
  subjects: requested, castMode,
}, deps) {
  const plan = projectDir || requested != null || castMode === 'manual'
    ? planSceneCast({
        projectDir, projectTitle, sharedPrefs, heroineAvatar, playerAvatar, heroineName, playerName, moment,
        heroineRefPath, playerRefPath, framing, customNote, targetText, subjects:requested, castMode,
        resolveScene: file => {
          const id = parseSceneRef(file);
          if (!id) return null;
          const old = listProjectScenes(projectId, forbiddenProjectRoots).scenes.find(item => item.id === id);
          if (!old) return null;
          return {
            path: resolveSafeSceneImagePath(projectId, id, forbiddenProjectRoots),
            subjects: old.subjects,
            framing: old.framing,
          };
        },
      })
    : {subjects:null,refs:pickReferencePortraits({framing,heroineRefPath,playerRefPath,extraRefs})};
  const subjects = plan.subjects;
  const refs = (framing === 'scenery' ? [] : deps.refsOverride || plan.refs)
    .map(r => readPortrait(r,detectImageType,deps.readRefBytesImpl));
  return { subjects, refs };
}

async function sceneBrief({
  heroineName, playerName, projectTitle, moment, recentMessages, prevText, targetText, framing, customNote,
  subjects, refs, enableVisualDirector, directorTimeoutMs,
}, deps) {
  const shouldRunDirector =
    typeof deps.directSceneImpl === 'function'
      ? enableVisualDirector !== false
      : enableVisualDirector === true || (enableVisualDirector === undefined && !deps.fetchImpl);
  let directorBrief = null;
  let directorBackend = '';
  let directorMs = 0;
  const supportingNames = refs.filter(r => r.role === 'supporting' && r.name).map(r => r.name);
  if (shouldRunDirector) {
    const directorFn = deps.directSceneImpl || directSceneVisualBriefAsync;
    try {
      const dirRes = await directorFn(
        {
          heroineName,
          playerName,
          supportingNames,
          subjects,
          projectTitle,
          moment,
          recentMessages,
          prevText,
          targetText,
          framing,
          customNote,
          timeoutMs: directorTimeoutMs,
        },
        deps.directorDeps || {}
      );
      directorMs = Number(dirRes?.elapsedMs) || 0;
      if (dirRes?.ok && dirRes?.brief) {
        directorBrief = dirRes.brief;
        directorBackend = dirRes.backend || '';
      }
    } catch {
      // Non-fatal: fall back seamlessly to deterministic continuity prompt
    }
  }
  return { directorBrief, directorBackend, directorMs };
}

async function renderSceneImage({ relay, prompt, refs, model, aspect, fetchImpl, transfer }) {
  const reqSpec = buildRelayImageRequest({
    relay,
    prompt,
    refs,
    model,
    aspect,
    defaultSizes: SCENE_ASPECT_SIZES,
  });
  const res = await fetchImpl(reqSpec.url, {
    method: 'POST',
    headers: reqSpec.headers,
    body: reqSpec.body,
    redirect: 'error',
    signal: transfer.signal,
  });

  const rawBuf = await readBoundedBytesAsync(res, MAX_API_JSON_BYTES, '生图接口响应', transfer);
  const rawText = rawBuf.toString('utf-8');
  let json = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const apiMsg = formatRelayHttpError({
      status: res.status,
      json,
      rawText,
      isUrlPreferred: reqSpec.isUrlPreferred,
    });
    return { ok: false, error: safeShortError(apiMsg, `中转生图接口返回 HTTP ${res.status}`, relay.apiKey) };
  }

  const resolvedImg = await resolveRelayImageBufferAsync(json, fetchImpl, transfer);
  if (!resolvedImg.ok) {
    return { ok: false, error: resolvedImg.error };
  }
  const imgBuf = resolvedImg.buffer;

  if (!imgBuf || imgBuf.length === 0 || imgBuf.length > MAX_IMAGE_DOWNLOAD_BYTES) {
    return { ok: false, error: '生成的图片体积异常，已拒绝落盘' };
  }
  const imgType = detectImageType(imgBuf);
  if (!imgType) {
    return { ok: false, error: '返回的数据不是有效的 PNG/JPG/WebP 图片' };
  }
  return { ok: true, imgBuf, imgType };
}

function storeGeneratedScene({
  dataRoot, projectId, sessionId, msgId, nowFn, imgBuf, imgType, model, subjects, castMode,
  cleanStyle, cleanFraming, cleanAspect, cleanNote, targetText, refs,
}) {
  // Persist strictly into the configured RP data root under scenes/<projectId>/.
  const scenesProjDir = assertNoSymlinks(dataRoot, ['scenes', projectId]);
  if (!scenesProjDir) {
    return { ok: false, error: '插件剧照目录校验失败' };
  }
  mkdirSync(scenesProjDir, { recursive: true, mode: 0o700 });
  const scenesProjReal = realpathSync(scenesProjDir);
  if (!isSameOrInside(dataRoot, scenesProjReal)) {
    return { ok: false, error: '插件剧照目录路径越界' };
  }

  const sceneId = `sc_${nowFn().toString(36)}_${randomBytes(3).toString('hex')}`;
  const filename = `${sceneId}${imgType.ext}`;
  const finalPath = join(scenesProjReal, filename);
  const tmpPath = join(scenesProjReal, `.${filename}.tmp.${process.pid}`);
  try {
    writeFileSync(tmpPath, imgBuf, { mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, finalPath);
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
    }
  }

  const record = normalizeSceneRecord({
    id: sceneId,
    projectId,
    sessionId,
    msgId,
    filename,
    style: cleanStyle,
    framing: cleanFraming,
    aspect: cleanAspect,
    customNote: cleanNote,
    caption: buildCaption(targetText, cleanNote, cleanFraming, cleanStyle),
    model,
    usedRefs: refs.map((r) => r.filename),
    subjects, castMode,
    createdAt: nowFn(),
    savedToProject: '',
  });

  const evictedPaths = [];
  const pinnedRefs = getReferencedSceneIdsInPrefs(dataRoot, projectId);
  withSceneLock(dataRoot, () => {
    const idx = readScenesIndexRaw(dataRoot);
    if (idx.status === 'error') {
      throw new Error(`剧照索引损坏：${idx.error}`);
    }
    const projects = { ...idx.projects };
    const curList = Array.isArray(projects[projectId]) ? projects[projectId].slice() : [];
    curList.unshift(record);
    // Evict oldest UNPINNED scenes first so active bg/avatar scenes are never silently dropped
    while (curList.length > MAX_SCENES_PER_PROJECT) {
      let dropIdx = -1;
      for (let i = curList.length - 1; i >= 1; i--) {
        if (!pinnedRefs.has(curList[i].id)) {
          dropIdx = i;
          break;
        }
      }
      if (dropIdx < 0) dropIdx = curList.length - 1;
      const [evicted] = curList.splice(dropIdx, 1);
      if (evicted) {
        const p = resolveRawSceneFileOnDisk(dataRoot, projectId, evicted.id);
        if (p) evictedPaths.push(p);
      }
    }
    projects[projectId] = curList;
    writeScenesIndexAtomic(dataRoot, projects, (idx.revision || 0) + 1);
  });

  for (const p of evictedPaths) {
    try {
      unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
  return { ok: true, scene: record, filePath: finalPath };
}

export async function generateSceneImageAsync(
  {
    projectId = '',
    projectTitle = '',
    sessionId = '',
    msgId = '',
    heroineName = '她',
    playerName = '他',
    moment = null,
    targetText = '',
    prevText = '',
    recentMessages = [],
    style = 'cinematic',
    framing = 'duo',
    aspect = 'landscape',
    customNote = '',
    heroineRefPath = '',
    playerRefPath = '',
    extraRefs = [],
    projectDir = '',
    sharedPrefs = {},
    heroineAvatar, playerAvatar, castMode, subjects:requested,
    variation = false,
    enableVisualDirector = undefined,
    directorTimeoutMs = DEFAULT_DIRECTOR_TIMEOUT_MS,
    forbiddenProjectRoots = [],
    timeoutMs,
  } = {},
  deps = {}
) {
  if (!projectId || !/^[a-zA-Z0-9_-]{4,64}$/.test(projectId)) {
    return { ok: false, error: '无效小说项目 ID' };
  }
  if (generationInFlight) {
    return { ok: false, busy: true, error: '上一张剧照正在绘制中，请稍候片刻再试' };
  }

  const relay = deps.relayConfig !== undefined ? deps.relayConfig : readImageRelayConfig(forbiddenProjectRoots);
  if (!relay || !relay.baseUrl || !relay.apiKey || !isAllowedRelayUrl(relay.baseUrl)) {
    return {
      ok: false,
      needsConfig: true,
      error: '尚未配置有效的中转生图接口（需 HTTPS 地址与 API Key），请在剧照画廊设置中填入',
    };
  }

  const fetchImpl = deps.fetchImpl || fetch;
  const nowFn = deps.now || (() => Date.now());
  const cleanStyle = normalizeSceneStyle(style);
  const cleanFraming = normalizeSceneFraming(framing);
  const cleanAspect = normalizeSceneAspect(aspect);
  const cleanNote = String(customNote || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CUSTOM_NOTE_CHARS);
  const model = relay.model || 'gpt-image-2.6-exact';

  // Ensure data dir and acquire cross-process generation lock BEFORE spending relay quota
  let dataRoot;
  try {
    dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);
  } catch (err) {
    return { ok: false, error: safeShortError(err, '插件剧照存储目录不可用') };
  }
  const releaseCrossLock = acquireCrossProcessGenLock(dataRoot);
  if (!releaseCrossLock) {
    return { ok: false, busy: true, error: '另一端正在绘制剧照，请稍候完成后再试' };
  }

  generationInFlight = true;
  const startedAt = nowFn();
  const transfer = createSceneTransfer({timeoutMs, onProgress:deps.onProgress, now:nowFn});
  try {
    transfer.prepare();
    const context = {
      heroineName, playerName, projectTitle, moment, recentMessages, prevText, targetText,
      style: cleanStyle, framing: cleanFraming, aspect: cleanAspect, customNote: cleanNote,
    };
    const { subjects, refs } = prepareCast({
      ...context, projectDir, projectId, forbiddenProjectRoots, sharedPrefs, heroineAvatar, playerAvatar,
      heroineRefPath, playerRefPath, extraRefs, subjects: requested, castMode,
    }, deps);
    const { directorBrief, directorBackend, directorMs } = await sceneBrief({
      ...context, subjects, refs, enableVisualDirector, directorTimeoutMs,
    }, deps);
    const prompt = buildSceneImagePrompt({
      ...context, subjects, refs, directorBrief, variation: Boolean(variation),
    });
    transfer.start();
    const image = await renderSceneImage({ relay, prompt, refs, model, aspect: cleanAspect, fetchImpl, transfer });
    if (!image.ok) return image;

    transfer.saving();
    const saved = storeGeneratedScene({
      dataRoot, projectId, sessionId, msgId, nowFn, imgBuf: image.imgBuf, imgType: image.imgType, model,
      subjects, castMode, cleanStyle, cleanFraming, cleanAspect, cleanNote, targetText, refs,
    });
    if (!saved.ok) return saved;
    return {
      ...saved,
      projectId,
      sessionId,
      directorUsed: Boolean(directorBrief),
      directorBackend,
      directorMs,
      elapsedMs: Math.max(0, nowFn() - startedAt),
    };
  } catch (err) {
    if (transfer.error) {
      return { ok: false, error: transfer.error, transfer:transfer.snapshot() };
    }
    return { ok: false, error: safeShortError(err, '中转生图失败，请稍后重试', relay.apiKey) };
  } finally {
    transfer.stop();
    generationInFlight = false;
    releaseCrossLock();
  }
}

const MAX_IMPORT_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMPORT_B64_CHARS = Math.ceil((MAX_IMPORT_IMAGE_BYTES * 4) / 3) + 128;

export function importProjectSceneImage({
  projectId,
  imageBase64,
  caption = '',
  forbiddenProjectRoots = [],
  nowFn = () => Date.now(),
}) {
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(projectId)) {
    return { ok: false, error: '无效项目 ID' };
  }
  const rawB64 = typeof imageBase64 === 'string'
    ? imageBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '')
    : '';
  if (!rawB64 || rawB64.length > MAX_IMPORT_B64_CHARS || !/^[A-Za-z0-9+/=]+$/.test(rawB64)) {
    return { ok: false, error: '图片数据格式无效或超出 4MB 上限' };
  }
  const imgBuf = Buffer.from(rawB64, 'base64');
  if (!imgBuf.length || imgBuf.length > MAX_IMPORT_IMAGE_BYTES) {
    return { ok: false, error: '图片体积超出 4MB 上限' };
  }
  const imgType = detectImageType(imgBuf);
  if (!imgType) {
    return { ok: false, error: '仅支持有效的 PNG / JPG / WebP 图片' };
  }

  let dataRoot;
  try {
    dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);
  } catch (err) {
    return { ok: false, error: safeShortError(err, '插件数据目录校验失败') };
  }
  const scenesProjDir = assertNoSymlinks(dataRoot, ['scenes', projectId]);
  if (!scenesProjDir) return { ok: false, error: '插件剧照目录校验失败' };
  mkdirSync(scenesProjDir, { recursive: true, mode: 0o700 });
  const scenesProjReal = realpathSync(scenesProjDir);
  if (!isSameOrInside(dataRoot, scenesProjReal)) {
    return { ok: false, error: '插件剧照目录路径越界' };
  }

  const sceneId = `sc_${nowFn().toString(36)}_${randomBytes(3).toString('hex')}`;
  const filename = `${sceneId}${imgType.ext}`;
  const finalPath = join(scenesProjReal, filename);
  const tmpPath = join(scenesProjReal, `.${filename}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`);
  try {
    writeFileSync(tmpPath, imgBuf, { mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, finalPath);
  } catch (err) {
    return { ok: false, error: safeShortError(err, '导入图片写入失败') };
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
    }
  }

  const cleanCaption = typeof caption === 'string'
    ? caption.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 60)
    : '';
  const record = normalizeSceneRecord({
    id: sceneId,
    projectId,
    sessionId: '',
    msgId: '',
    filename,
    style: 'cinematic',
    framing: 'duo',
    aspect: 'landscape',
    customNote: '',
    caption: cleanCaption || '自定义图片',
    model: 'local_import',
    usedRefs: [],
    createdAt: nowFn(),
    savedToProject: '',
  });

  const evictedPaths = [];
  const pinnedRefs = getReferencedSceneIdsInPrefs(dataRoot, projectId);
  try {
    withSceneLock(dataRoot, () => {
      const idx = readScenesIndexRaw(dataRoot);
      if (idx.status === 'error') throw new Error(`剧照索引损坏：${idx.error}`);
      const projects = { ...idx.projects };
      const curList = Array.isArray(projects[projectId]) ? projects[projectId].slice() : [];
      curList.unshift(record);
      while (curList.length > MAX_SCENES_PER_PROJECT) {
        let dropIdx = -1;
        for (let i = curList.length - 1; i >= 1; i--) {
          if (!pinnedRefs.has(curList[i].id)) {
            dropIdx = i;
            break;
          }
        }
        if (dropIdx < 0) dropIdx = curList.length - 1;
        const [evicted] = curList.splice(dropIdx, 1);
        if (evicted) {
          const p = resolveRawSceneFileOnDisk(dataRoot, projectId, evicted.id);
          if (p) evictedPaths.push(p);
        }
      }
      projects[projectId] = curList;
      writeScenesIndexAtomic(dataRoot, projects, (idx.revision || 0) + 1);
    });
  } catch (err) {
    try {
      unlinkSync(finalPath);
    } catch {
      /* ignore */
    }
    return { ok: false, error: safeShortError(err, '导入图片索引保存失败') };
  }

  for (const p of evictedPaths) {
    try {
      unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
  return { ok: true, projectId, scene: record };
}

export function updateProjectSceneCaption(projectId, sceneId, caption, forbiddenProjectRoots = []) {
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(projectId)) {
    return { ok: false, error: '无效项目 ID' };
  }
  const sid = parseSceneRef(sceneId) || (isValidSceneId(sceneId) ? sceneId : '');
  if (!sid) return { ok: false, error: '无效剧照 ID' };
  const cleanCaption = typeof caption === 'string'
    ? caption.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 60)
    : '';
  if (!cleanCaption) return { ok: false, error: '标题不能为空' };

  let updated = null;
  try {
    const dataRoot = ensureSafeDataDir(forbiddenProjectRoots, true);
    withSceneLock(dataRoot, () => {
      const idx = readScenesIndexRaw(dataRoot);
      if (idx.status === 'error') throw new Error(`剧照索引损坏：${idx.error}`);
      const projects = { ...idx.projects };
      const curList = Array.isArray(projects[projectId]) ? projects[projectId].slice() : [];
      const pos = curList.findIndex((x) => x.id === sid);
      if (pos < 0) throw new Error('未找到目标剧照');
      updated = normalizeSceneRecord({ ...curList[pos], caption: cleanCaption });
      curList[pos] = updated;
      projects[projectId] = curList;
      writeScenesIndexAtomic(dataRoot, projects, (idx.revision || 0) + 1);
    });
  } catch (err) {
    return { ok: false, error: safeShortError(err, '重命名剧照失败') };
  }
  return { ok: true, projectId, scene: updated };
}
