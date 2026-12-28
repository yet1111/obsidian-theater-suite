'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveCanonicalDir } = require('../storage/safe-fs.cjs');
const { SyncError } = require('./sync-files.cjs');
const { writeLorebookHookScaffold, syncAgentsArchiveMirror } = require('./rp-project-scaffold.cjs');

const MAX_GEMINI_BYTES = 512 * 1024;
const MAX_GREETING_BYTES = 64 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_LORE_ENTRIES = 200;
const MAX_LORE_CONTENT_BYTES = 64 * 1024;

function defaultScratchRoot() {
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), '.gemini');
  return path.join(geminiDir, 'antigravity', 'scratch');
}

function shortProjectId(realAbs) {
  return crypto.createHash('sha256').update(String(realAbs)).digest('hex').slice(0, 12);
}

function sanitizeFolderBase(rawTitle, rawHeroine) {
  const cleanPart = (v) => String(v || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\.+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  const title = cleanPart(rawTitle);
  const heroine = cleanPart(rawHeroine);
  const combined = title && heroine && !title.includes(heroine) ? `${title}-${heroine}` : (title || heroine || '导入角色卡');
  return combined.slice(0, 48).replace(/[-\s.]+$/g, '') || '导入角色卡';
}

function sanitizeFileStem(raw, fallback) {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f.]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  return cleaned || fallback;
}

function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: '.png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

function decodeCardImage(rawB64, label) {
  if (rawB64 === undefined || rawB64 === null || rawB64 === '') return null;
  if (typeof rawB64 !== 'string') throw new SyncError(400, `${label}数据格式无效`, 'INVALID_IMAGE');
  const cleaned = rawB64
    .trim()
    .replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '')
    .replace(/\s+/g, '');
  if (!cleaned) return null;
  const maxChars = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 64;
  if (cleaned.length > maxChars) throw new SyncError(400, `${label}体积超过 4MB 上限`, 'IMAGE_TOO_LARGE');
  const buf = Buffer.from(cleaned, 'base64');
  const det = detectImageType(buf);
  if (!det || buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
    throw new SyncError(400, `${label}不是有效的 PNG/JPG/WebP 图片`, 'INVALID_IMAGE');
  }
  return { buf, ext: det.ext };
}

function normalizeLoreEntries(rawLore) {
  if (!Array.isArray(rawLore) || rawLore.length === 0) return [];
  const out = [];
  for (let i = 0; i < Math.min(rawLore.length, MAX_LORE_ENTRIES); i++) {
    const item = rawLore[i];
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content || '').trim();
    if (!content) continue;
    if (Buffer.byteLength(content, 'utf8') > MAX_LORE_CONTENT_BYTES) {
      throw new SyncError(400, '单条世界书内容超出体积限制', 'LORE_TOO_LARGE');
    }
    const title = String(item.title || `条目_${i + 1}`).trim().slice(0, 80) || `条目_${i + 1}`;
    const rawKeywords = Array.isArray(item.keywords) ? item.keywords : [];
    const keywords = rawKeywords
      .map((k) => String(typeof k === 'string' ? k : k?.text || '').trim())
      .filter(Boolean)
      .slice(0, 32)
      .map((text) => ({ text: text.slice(0, 40), weight: 2 }));
    const id = sanitizeFileStem(item.id || `entry_${i + 1}`, `entry_${i + 1}`);
    const prefix = String(i + 1).padStart(2, '0');
    const file = `${prefix}_${sanitizeFileStem(title, `lore_${prefix}`)}.md`;
    const rawMinStage = item.minStage !== undefined && item.minStage !== null && item.minStage !== '' ? Number(item.minStage) : NaN;
    const rawMaxStage = item.maxStage !== undefined && item.maxStage !== null && item.maxStage !== '' ? Number(item.maxStage) : NaN;
    out.push({
      id: `${id}_${prefix}`,
      file,
      title,
      category: item.alwaysActive ? 'guard' : (typeof item.category === 'string' && item.category.trim() ? item.category.trim().slice(0, 24) : 'background'),
      priority: Number.isFinite(Number(item.priority)) ? Number(item.priority) : 50,
      min_stage: Number.isFinite(rawMinStage) ? rawMinStage : 0,
      max_stage: Number.isFinite(rawMaxStage) ? rawMaxStage : 99,
      min_score: 2,
      keyword_weight: 2,
      keywords,
      always_active: Boolean(item.alwaysActive),
      content,
    });
  }
  return out;
}

function allocateNovelDirectory(rootReal, baseName) {
  for (let attempt = 0; attempt < 99; attempt++) {
    const folderName = attempt === 0 ? baseName : `${baseName}-${attempt + 1}`;
    const candidate = path.join(rootReal, folderName);
    if (path.dirname(candidate) !== rootReal) throw new SyncError(400, '非法书目目录名', 'INVALID_FOLDER');
    try {
      fs.mkdirSync(candidate, { mode: 0o755 });
      const real = fs.realpathSync(candidate);
      if (path.dirname(real) !== rootReal) {
        fs.rmSync(candidate, { recursive: true, force: true });
        throw new SyncError(400, '非法书目目录路径', 'INVALID_FOLDER');
      }
      return { projectDir: real, folderName };
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      if (err instanceof SyncError) throw err;
      throw new SyncError(500, '创建小说目录失败，请检查磁盘权限', 'CREATE_DIR_FAILED');
    }
  }
  throw new SyncError(409, '同名书目过多，请先清理后再导入', 'FOLDER_CONFLICT');
}

function writeNovelFiles({ projectDir, title, heroineName, playerName, geminiMd, openingGreeting, lore, cover, avatar }) {
  fs.writeFileSync(path.join(projectDir, 'GEMINI.md'), geminiMd, { encoding: 'utf8', mode: 0o644 });
  const excerpt = openingGreeting ? openingGreeting.replace(/\s+/g, ' ').trim().slice(0, 220) : '尚未行动。';
  const recordMd = `# ${title} 剧情记录\n状态版本：v1\n\n## 开场\n${excerpt}\n`;
  fs.writeFileSync(path.join(projectDir, '剧情记录.md'), recordMd, { encoding: 'utf8', mode: 0o644 });
  const stateJson = {
    state_version: 1,
    stage: 1,
    stage_label: '开场',
    story_date: '',
    heroine_name: heroineName,
    player_name: playerName,
    recent_summary: '',
  };
  fs.writeFileSync(path.join(projectDir, '关系状态.json'), JSON.stringify(stateJson, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o644,
  });

  if (lore.length > 0) {
    const loreDir = path.join(projectDir, '世界书');
    fs.mkdirSync(loreDir, { mode: 0o755 });
    const indexEntries = lore.map(({ content, ...meta }) => {
      fs.writeFileSync(path.join(loreDir, meta.file), content + '\n', { encoding: 'utf8', mode: 0o644 });
      return meta;
    });
    const indexPayload = {
      version: 2,
      max_cards_per_turn: 3,
      max_injection_bytes: 12288,
      session_dedup_cooldown_turns: 12,
      default_min_score: 2,
      max_stage: 99,
      scan_recent_messages: 1,
      entries: indexEntries,
    };
    fs.writeFileSync(path.join(loreDir, 'index.json'), JSON.stringify(indexPayload, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o644,
    });
  }

  writeLorebookHookScaffold(projectDir);
  syncAgentsArchiveMirror(projectDir, title, { forceCreate: true });

  let coverFile = '';
  let avatarFile = '';
  if (cover || avatar) {
    const galleryDir = path.join(projectDir, '人设图');
    fs.mkdirSync(galleryDir, { mode: 0o755 });
    const heroStem = sanitizeFileStem(heroineName, '女主');
    if (avatar) {
      avatarFile = `${heroStem}_01_头像${avatar.ext}`;
      fs.writeFileSync(path.join(galleryDir, avatarFile), avatar.buf, { mode: 0o644 });
    }
    if (cover) {
      coverFile = `${heroStem}_02_封面${cover.ext}`;
      fs.writeFileSync(path.join(galleryDir, coverFile), cover.buf, { mode: 0o644 });
    }
  }
  return { coverFile, avatarFile };
}

function createCardImportService(deps) {
  const { ctx, upsertAppSession, loadSceneModules, broadcastAppEvent, log } = deps;
  const allowedRoots = Array.isArray(ctx?.allowedNovelRoots) && ctx.allowedNovelRoots.length > 0
    ? ctx.allowedNovelRoots
    : [defaultScratchRoot()];

  async function importCharacterCard({ body }) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new SyncError(400, '角色卡参数无效', 'INVALID_PAYLOAD');
    }
    const heroineName = String(body.heroineName || body.name || '').trim().slice(0, 48);
    const title = String(body.title || body.bookTitle || heroineName || '').trim().slice(0, 64);
    const playerName = String(body.playerName || body.player || '我').trim().slice(0, 32) || '我';
    const geminiMd = String(body.geminiMd || '').trim();
    const openingGreeting = String(body.openingGreeting || '').trim();
    if (!title) throw new SyncError(400, '角色卡缺少角色名或书名', 'MISSING_TITLE');
    if (!geminiMd) throw new SyncError(400, '角色卡缺少核心设定内容', 'MISSING_GEMINI');
    if (Buffer.byteLength(geminiMd, 'utf8') > MAX_GEMINI_BYTES) {
      throw new SyncError(400, '角色卡设定超出 512KB 上限', 'GEMINI_TOO_LARGE');
    }
    if (Buffer.byteLength(openingGreeting, 'utf8') > MAX_GREETING_BYTES) {
      throw new SyncError(400, '开场白超出体积限制', 'GREETING_TOO_LARGE');
    }
    const lore = normalizeLoreEntries(body.lore);
    const cover = decodeCardImage(body.coverBase64, '封面图');
    const avatar = decodeCardImage(body.avatarBase64, '头像图');

    const rootTarget = allowedRoots[0];
    fs.mkdirSync(rootTarget, { recursive: true, mode: 0o755 });
    const rootReal = resolveCanonicalDir(rootTarget);
    if (!rootReal) throw new SyncError(500, 'Mac 书架根目录不可用', 'ROOT_UNAVAILABLE');

    const baseName = sanitizeFolderBase(title, heroineName);
    const { projectDir, folderName } = allocateNovelDirectory(rootReal, baseName);
    let committed = false;
    try {
      const { coverFile, avatarFile } = writeNovelFiles({
        projectDir,
        title,
        heroineName: heroineName || title,
        playerName,
        geminiMd,
        openingGreeting,
        lore,
        cover,
        avatar,
      });
      const projectId = shortProjectId(projectDir);
      const allowedFiles = [avatarFile, coverFile].filter(Boolean);
      if (loadSceneModules) {
        try {
          const { store } = await loadSceneModules();
          const prefPatch = {
            layoutMode: 'bubble',
            bubbleStyle: 'crystal',
            bgEnabled: Boolean(coverFile || avatarFile),
            bgOpacity: 0.52,
            bgFit: 'cover',
            bgImage: coverFile || avatarFile || '',
            mobileBgImage: coverFile || avatarFile || '',
            heroineAvatar: avatarFile || coverFile || '',
          };
          store.updateProjectSharedPrefs(projectId, prefPatch, allowedFiles, [{ path: projectDir }]);
        } catch (prefErr) {
          log?.(`[app-api] import_card_prefs_warn project=${projectId} err=${prefErr?.message || 'unknown'}`);
        }
      }

      let sessionId = '';
      if (upsertAppSession) {
        const now = Date.now();
        sessionId = `app_${crypto.randomBytes(6).toString('hex')}`;
        const d = new Date(now);
        const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        const messages = openingGreeting
          ? [{
            id: `a_${now}_${crypto.randomBytes(3).toString('hex')}`,
            role: 'assistant',
            text: openingGreeting,
            time: hhmm,
            tsMs: now,
            kind: 'card_greeting',
            model: '',
          }]
          : [];
        upsertAppSession({
          id: sessionId,
          projectId,
          projectName: folderName,
          projectPath: projectDir,
          title: '开场',
          model: '',
          cliConvId: '',
          messages,
          createdAt: now,
          updatedAt: now,
        });
      }

      committed = true;
      log?.(`[app-api] import_card_ok project=${projectId} folder=${folderName} lore=${lore.length}`);
      broadcastAppEvent?.('novels_updated', { action: 'imported', projectId, folderName, title });
      return { ok: true, projectId, sessionId, title, folderName };
    } finally {
      if (!committed) {
        try { fs.rmSync(projectDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }

  return { importCharacterCard };
}

module.exports = { createCardImportService };
