'use strict';
const crypto = require('crypto');
const { isFreshStartVersion } = require('./chat-turn-helpers.cjs');
const { sanitizeMountReceipt } = require('./chat-mount-receipt.cjs');
function createTheaterViewService(deps) {
  const {
    DEFAULT_APP_MODEL, activeStreams, extractRecapTail, upsertAppSession, resolveCanonicalDir,
    readLocalLorebookIndex, extractIndexKeywords, extractFilename, rewriteImageUrl, formatTimeHHMM,
    toPublicVariants, computeAppSessionHealth, streamJobs
  } = deps;
  function resolveTheaterSession({appSessions,desktopSessions,th,rp,reqSource,reqSid,pid}) {
    const unifiedSessions = [
      ...appSessions.map((s) => ({
        id: s.id,
        source: 'app',
        cliConvId: s.cliConvId || '',
        title: s.title || th.project.suggestedChapterTitle || th.project.name,
        model: s.model || DEFAULT_APP_MODEL,
        archived: Boolean(s.archived),
        turns: Math.floor((s.messages || []).length / 2),
        lastModifiedMs: s.updatedAt || s.createdAt || 0,
        isGenerating: activeStreams.has(s.id),
        canSend: true,
      })),
      ...desktopSessions.map((s) => ({
        id: s.convId,
        source: 'desktop',
        cliConvId: '',
        title: s.title || s.summary || s.convId.slice(0, 8),
        model: '',
        archived: Boolean(s.archived),
        turns: s.turns || 0,
        lastModifiedMs: s.lastModifiedMs || 0,
        isGenerating: Boolean(s.isRunning),
        canSend: false,
      })),
    ];

    // Strict session resolution (never silently fall through when explicit source='app' is missing)
    let activeSource = reqSource;
    let activeSession = null;
    if (reqSid) {
      if (reqSource === 'app') {
        const hitApp = appSessions.find((s) => s.id === reqSid);
        if (!hitApp) return { error: '目标 App 会话不存在或不属于当前小说' };
        activeSource = 'app';
        activeSession = hitApp;
      } else if (reqSource === 'desktop') {
        activeSource = 'desktop';
      } else {
        const hitApp = appSessions.find((s) => s.id === reqSid);
        if (hitApp) {
          activeSource = 'app';
          activeSession = hitApp;
        } else {
          activeSource = 'desktop';
        }
      }
    } else if (appSessions.some((s) => !s.archived)) {
      activeSource = 'app';
      activeSession = appSessions.find((s) => !s.archived);
    } else if (desktopSessions.length) {
      activeSource = 'desktop';
    } else {
      const initialRecap = extractRecapTail(th);
      activeSource = 'app';
      activeSession = upsertAppSession({
        id: `app_${crypto.randomBytes(6).toString('hex')}`,
        projectId: pid,
        projectName: th.project.name,
        projectPath: resolveCanonicalDir(rp.project?.path || ''),
        cliConvId: '',
        title: th.project.suggestedChapterTitle || th.project.name,
        model: DEFAULT_APP_MODEL,
        recapSnapshot: initialRecap?.text || '',
        recapVersion: initialRecap?.version ?? null,
        recapStoryDate: initialRecap?.storyDate || '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archived: false,
        messages: [],
      });
      unifiedSessions.unshift({
        id: activeSession.id,
        source: 'app',
        cliConvId: '',
        title: activeSession.title,
        model: activeSession.model,
        archived: false,
        turns: 0,
        lastModifiedMs: activeSession.updatedAt,
        isGenerating: false,
        canSend: true,
      });
    }

    return { unifiedSessions, activeSource, activeSession };
  }
  function buildLoreView(rp,pid,hasSessionRadar) {
    const loreRaw = rp.project?.id === pid && rp.lore && typeof rp.lore === 'object' ? rp.lore : null;
    // Brand-new blank mobile sessions (no cliConvId yet) must not borrow another session's hook hit radar!

    const localLoreIndex =
    loreRaw && Array.isArray(loreRaw.cards) && loreRaw.cards.some((c) => !Array.isArray(c.keywords))
    ? readLocalLorebookIndex(resolveCanonicalDir(rp.project?.path || ''))?.index
    : null;
    const localEntryById = new Map();
    if (Array.isArray(localLoreIndex?.entries)) {
      for (const e of localLoreIndex.entries) {
        if (e && typeof e === 'object') {
          if (typeof e.id === 'string' && e.id.trim()) localEntryById.set(e.id.trim(), e);
          if (typeof e.file === 'string' && e.file.trim()) localEntryById.set(e.file.trim(), e);
        }
      }
    }
    const lore = loreRaw
    ? {
      totalCount: Number(loreRaw.totalCount || 0),
      inStageCount: Number(loreRaw.inStageCount || 0),
      hitCount: hasSessionRadar ? Number(loreRaw.hitCount || 0) : 0,
      turnCount: hasSessionRadar ? Number(loreRaw.turnCount || 0) : 0,
      cooldownTurns: Number(loreRaw.cooldownTurns || 18),
      cards: (Array.isArray(loreRaw.cards) ? loreRaw.cards : []).map((c) => {
        const rawMeta = localEntryById.get(String(c.id || '')) || localEntryById.get(String(c.file || '')) || null;
        const keywords = Array.isArray(c.keywords)
        ? c.keywords.map((k) => String(k || '')).filter(Boolean).slice(0, 16)
        : rawMeta
        ? extractIndexKeywords(rawMeta.keywords, 16)
        : [];
        const regexCount =
        c.regexCount != null && Number.isFinite(Number(c.regexCount))
        ? Number(c.regexCount)
        : Array.isArray(rawMeta?.regex_patterns)
        ? rawMeta.regex_patterns.length
        : 0;
        const reminder =
        typeof c.reminder === 'string' && c.reminder
        ? c.reminder
        : typeof rawMeta?.reminder === 'string'
        ? rawMeta.reminder.trim().slice(0, 240)
        : '';
        return {
          id: String(c.id || ''),
          file: String(c.file || ''),
          title: String(c.title || c.id || ''),
          category: String(c.category || 'background'),
          priority: Number(c.priority || 0),
          minStage: Number(c.minStage ?? 0),
          maxStage: Number(c.maxStage ?? 7),
          inStage: Boolean(c.inStage),
          sizeBytes: Number(c.sizeBytes || 0),
          lastHitTurn:
          hasSessionRadar && c.lastHitTurn != null && Number.isFinite(Number(c.lastHitTurn))
          ? Number(c.lastHitTurn)
          : null,
          cooldownLeft: hasSessionRadar ? Number(c.cooldownLeft || 0) : 0,
          keywords,
          regexCount,
          reminder,
        };
      }),
    }
    : null;

    return lore;
  }
  function activeMountReceipt(message) {
    if (!message || message.role !== 'assistant' || message.isOoc || message.kind === 'save' ||
      message.saveSummary || message.tombstone) return null;
    if (Array.isArray(message.variants) && message.variants.length) {
      const active = message.variants.find(v => v?.id === message.activeVariantId);
      return sanitizeMountReceipt(active?.mountReceipt);
    }
    return sanitizeMountReceipt(message.mountReceipt);
  }
  function buildTheaterView({rp,th,pid,activeSource,activeSession,unifiedSessions,desktopSessions,limit,lore}) {
    const pref = th.sharedPrefs || rp.sharedPrefs || {};
    const resolvedBgEnabled = Boolean(pref.bgEnabled ?? th.bgEnabled);
    const activeBgFile = extractFilename(pref.mobileBgImage || th.mobileBgImage || pref.bgImage || th.bgImage);
    const heroAvFile = extractFilename(th.heroineAvatar || th.defaultHeroineAvatar || rp.heroineAvatar);
    const playerAvFile = extractFilename(th.playerAvatar || th.defaultPlayerAvatar || rp.playerAvatar);
    const imageLabels = pref.imageLabels && typeof pref.imageLabels === 'object' ? pref.imageLabels : {};
    const gallery = (Array.isArray(rp.gallery) ? rp.gallery : []).map((g) => ({
      filename: g.filename,
      label: imageLabels[g.filename] || g.label || g.title || g.filename,
      group: g.group || 'other',
      sizeBytes: g.sizeBytes || 0,
      thumbUrl: rewriteImageUrl(pid, g.filename, true),
      fullUrl: rewriteImageUrl(pid, g.filename, false),
    }));
    const scenes = (Array.isArray(th.scenes) ? th.scenes : []).map((sc) => ({
      ...sc,
      thumbUrl: rewriteImageUrl(pid, `scene:${sc.id}`, true),
      fullUrl: rewriteImageUrl(pid, `scene:${sc.id}`, false),
    }));

    const allAppMessages =
    activeSource === 'app'
    ? (activeSession?.messages || []).map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      time: formatTimeHHMM(m.tsMs),
      tsMs: m.tsMs || 0,
      isOoc: Boolean(m.isOoc),
      kind: m.kind || '',
      tombstone: Boolean(m.tombstone),
      model: m.model || '',
      requestId: m.requestId || '',
      usage: m.usage || null,
      turnId: m.turnId || m.id || '',
      activeVariantId: m.activeVariantId || '',
      variants: toPublicVariants(m),
      mountReceipt: activeMountReceipt(m),
    }))
    : [];
    const totalMessages =
    activeSource === 'app'
    ? allAppMessages.length
    : Number(th.totalMessages ?? (Array.isArray(th.messages) ? th.messages.length : 0));
    const appWindowStart = activeSource === 'app' ? Math.max(0, allAppMessages.length - limit) : 0;
    const hasMore = activeSource === 'app' ? appWindowStart > 0 : Boolean(th.hasMore);

    const messages =
    activeSource === 'app'
    ? appWindowStart > 0
    ? allAppMessages.slice(appWindowStart)
    : allAppMessages
    : (Array.isArray(th.messages) ? th.messages : []).map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      time: m.time || '',
      tsMs: m.tsMs || 0,
      isOoc: Boolean(m.isOoc),
      kind: m.kind || '',
      saveSummary: m.saveSummary || '',
      model: '',
      requestId: '',
      usage: null,
    }));

    const activeSessionId = activeSource === 'app' ? activeSession.id : th.activeSessionId || desktopSessions[0]?.convId || '';
    const activeSessionObj = unifiedSessions.find((s) => s.id === activeSessionId) || unifiedSessions[0] || null;
    const resolvedHealth = activeSource === 'app' ? computeAppSessionHealth(activeSession) : th.health || null;

    let resolvedRecap = isFreshStartVersion(th?.project?.version) ? null : (th.recap || null);
    if (activeSource === 'app' && messages.length === 0) {
      if (isFreshStartVersion(th?.project?.version) || isFreshStartVersion(activeSession?.recapVersion)) {
        resolvedRecap = null;
      } else if (activeSession?.recapSnapshot) {
        resolvedRecap = {
          text: activeSession.recapSnapshot,
          version: activeSession.recapVersion ?? th.project.version ?? null,
          storyDate: activeSession.recapStoryDate || th.project.storyDate || '',
        };
      } else {
        resolvedRecap = extractRecapTail(th);
      }
    }

    return {
      ok: true,
      project: {
        id: pid,
        name: th.project.name,
        title: th.project.title || th.project.name,
        version: th.project.version,
        storyDate: th.project.storyDate || '',
        stage: th.project.stage,
        stageLabel: th.project.stageLabel || '',
        suggestedChapterTitle: th.project.suggestedChapterTitle || th.project.name,
      },
      heroineName: th.heroineName || th.project.name,
      playerName: th.playerName || '我',
      heroineAvatarUrl: heroAvFile ? rewriteImageUrl(pid, heroAvFile, true) : '',
      heroineAvatarFile: heroAvFile,
      playerAvatarUrl: playerAvFile ? rewriteImageUrl(pid, playerAvFile, true) : '',
      playerAvatarFile: playerAvFile,
      bgEnabled: resolvedBgEnabled,
      bgImageFile: activeBgFile,
      bgImageUrl: activeBgFile ? rewriteImageUrl(pid, activeBgFile, false) : '',
      prefs: {
        bgEnabled: resolvedBgEnabled,
        bgOpacity: Number(pref.bgOpacity ?? 0.22),
        bgFit: pref.bgFit || 'auto',
        bgFocusX: Number(pref.bgFocusX ?? 50),
        bgImage: pref.bgImage || '',
        mobileBgImage: pref.mobileBgImage || '',
        fontSize: pref.fontSize || 'md',
        fontFamily: pref.fontFamily || 'sans',
        dialogueAccent: pref.dialogueAccent !== false,
        nightDim: pref.nightDim !== false,
        layoutMode: pref.layoutMode || 'bubble',
        bubbleStyle: pref.bubbleStyle || 'crystal',
        showOoc: Boolean(pref.showOoc),
        suggestFormat: pref.suggestFormat || 'first',
        suggestModel: pref.suggestModel || 'fast',
        sceneStyle: pref.sceneStyle || 'cinematic',
        sceneFraming: pref.sceneFraming || 'duo',
        sceneAspect: pref.sceneAspect || 'landscape',
      },
      moment: th.moment || null,
      lore,
      health: resolvedHealth,
      recap: resolvedRecap,
      highlights: Array.isArray(th.highlights) ? th.highlights : [],
      supportsSceneCast: true,
      imageRelay: th.imageRelay || { configured: false },
      scenes,
      gallery,
      activeSessionId,
      activeSource,
      activeModel: activeSessionObj?.model || DEFAULT_APP_MODEL,
      canSend: activeSource === 'app',
      isGenerating: activeSource === 'app' ? activeStreams.has(activeSessionId) : Boolean(th.isGenerating),
      activeTaskId: activeSource === 'app' ? streamJobs.getActiveTaskIdForSession(activeSessionId) : '',
      totalMessages,
      hasMore,
      sessions: unifiedSessions,
      messages,
    };
  }
  return { resolveTheaterSession, buildLoreView, buildTheaterView };
}
module.exports = { createTheaterViewService };
