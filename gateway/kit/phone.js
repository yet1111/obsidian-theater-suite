'use strict';
(() => {
  if (window.__AGY_PHONE_KIT_BOOTED__) return;
  window.__AGY_PHONE_KIT_BOOTED__ = true;

  const META = window.__AGY_PHONE_META__ || {};
  if (META.kitEnabled === false || new URLSearchParams(location.search).get('kit') === '0') return;

  const PREF_KEY = 'agy_phone_kit_prefs_v1';
  const DRAFT_PREFIX = 'agy_phone_draft_v1:';
  const SCROLL_KEY = 'agy_phone_scroll_v1';
  const LAST_CONV_KEY = 'agy_phone_last_conv_v1';
  const PHRASES_KEY = 'agy_phone_phrases_v1';
  const BOOKMARKS_KEY = 'agy_phone_bookmarks_v1';
  const MAX_EDGE = 2048;
  const MAX_RAW_FILE_BYTES = 25 * 1024 * 1024;
  const MAX_BOOKMARKS = 60;
  const MAX_PHRASES_PER_GROUP = 30;

  const THEMES = {
    morning: { name: '晨雾宣纸', sub: '柔米纸页', bg: '#F6F1E7', card: '#FFFCF5', accent: '#B5643C', dark: false },
    sunset: { name: '暮橘茶歇', sub: '暖光低对比', bg: '#EDE3D3', card: '#F7EFE2', accent: '#C0703A', dark: false },
    hearth: { name: '炉火墨夜', sub: '关灯躺床', bg: '#16130F', card: '#211C17', accent: '#D08A4E', dark: true },
    bamboo: { name: '竹青书页', sub: '长文护眼', bg: '#E3EBDD', card: '#EEF3E8', accent: '#5E8A63', dark: false },
    native: { name: '跟随原版', sub: '默认黑白', bg: '', card: '', accent: '', dark: null },
  };

  const DEFAULT_PHRASES = {
    novel: [
      '继续',
      '慢下来写写细节',
      '推进到下一个节点',
      '（继续这段独处，别跳过）',
      '给我一个自然破冰动作提示',
      '总结一下目前剧情进度',
    ],
    assist: [
      '简短总结要点',
      '查一下今天缓存命中',
      '展开详细说说',
      '帮我记到苹果备忘录',
    ],
    custom: [],
  };

  const PHRASE_TABS = [
    { key: 'novel', label: '小说常用' },
    { key: 'assist', label: '日常助手' },
    { key: 'custom', label: '自定义' },
  ];

  const isMobileWidth = () => window.innerWidth <= 720;

  const state = {
    prefs: {
      collapsed: true,
      theme: isMobileWidth() ? 'auto' : 'native',
      eyecare: 0,
      readSize: 16,
      readLh: 1.85,
      readFont: 'sans',
      immersive: false,
      wakeLock: false,
      vibrateDone: true,
      autoMaximize: true,
      autoOpenTheater: true,
      earTopPct: 56,
      pinnedConvs: [],
      phraseTab: 'novel',
    },
    disguiseOpen: false,
    theaterGeneratingBySource: new Map(),
    phrases: cloneDefaultPhrases(),
    bookmarks: [],
    lastConv: null,
    resumeDismissed: false,
    sheetOpen: false,
    phraseOpen: false,
    clipMode: '', // '' | 'read' | 'write'
    clipText: '',
    clipTruncated: false,
    searchQuery: '',
    selectedText: '',
    lockedSelectionText: '',
    lastJumpFrom: null,
    userRestored: false,
    autoOpenedConvId: '',
    manualChatConvId: '',
    lastAuxConvId: '',
    lastOpenConvReqId: 0,
    autoOpenRetryTimer: null,
    wakeSentinel: null,
    statusData: null,
    uploads: [],
    prevRunStateByConv: new Map(),
    bannerTimer: null,
    toastTimer: null,
    scrollIdleTimer: null,
    selTimer: null,
    healthBusy: false,
    pollTimer: null,
    pendingDraft: null,
    lastScrollTop: 0,
    themeSyncing: false,
    origHostState: null,
    touchedIframes: new WeakMap(),
  };

  function cloneDefaultPhrases() {
    return {
      novel: [...DEFAULT_PHRASES.novel],
      assist: [...DEFAULT_PHRASES.assist],
      custom: [...DEFAULT_PHRASES.custom],
    };
  }

  function loadStoredState() {
    try {
      const saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      if (saved && typeof saved === 'object') {
        state.prefs = { ...state.prefs, ...saved };
        if (!Array.isArray(state.prefs.pinnedConvs)) state.prefs.pinnedConvs = [];
        if (!['auto', 'morning', 'sunset', 'hearth', 'bamboo', 'native'].includes(state.prefs.theme)) {
          state.prefs.theme = isMobileWidth() ? 'auto' : 'native';
        }
        if (!['novel', 'assist', 'custom'].includes(state.prefs.phraseTab)) state.prefs.phraseTab = 'novel';
        state.prefs.readSize = Math.max(15, Math.min(21, Number(state.prefs.readSize) || 16));
        if (![1.6, 1.85, 2.05].includes(Number(state.prefs.readLh))) state.prefs.readLh = 1.85;
        if (!['sans', 'serif'].includes(state.prefs.readFont)) state.prefs.readFont = 'sans';
        const rawEar = Number(state.prefs.earTopPct);
        state.prefs.earTopPct = Number.isFinite(rawEar) ? Math.max(16, Math.min(76, Math.round(rawEar))) : 56;
      }
    } catch {
      /* ignore */
    }
    try {
      const sp = JSON.parse(localStorage.getItem(PHRASES_KEY) || 'null');
      if (sp && typeof sp === 'object') {
        state.phrases = {
          novel: Array.isArray(sp.novel) ? sp.novel.filter((x) => typeof x === 'string' && x.trim()).slice(0, MAX_PHRASES_PER_GROUP) : [...DEFAULT_PHRASES.novel],
          assist: Array.isArray(sp.assist) ? sp.assist.filter((x) => typeof x === 'string' && x.trim()).slice(0, MAX_PHRASES_PER_GROUP) : [...DEFAULT_PHRASES.assist],
          custom: Array.isArray(sp.custom) ? sp.custom.filter((x) => typeof x === 'string' && x.trim()).slice(0, MAX_PHRASES_PER_GROUP) : [],
        };
      }
    } catch {
      /* ignore */
    }
    try {
      const bm = JSON.parse(localStorage.getItem(BOOKMARKS_KEY) || '[]');
      if (Array.isArray(bm)) {
        state.bookmarks = bm.filter((b) => b && typeof b.text === 'string' && b.text.trim()).slice(0, MAX_BOOKMARKS);
      }
    } catch {
      /* ignore */
    }
    try {
      const lc = JSON.parse(localStorage.getItem(LAST_CONV_KEY) || 'null');
      if (lc && typeof lc.id === 'string' && lc.id) state.lastConv = lc;
    } catch {
      /* ignore */
    }
  }

  loadStoredState();

  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(state.prefs));
    } catch {
      /* ignore */
    }
  }

  function savePhrases() {
    try {
      localStorage.setItem(PHRASES_KEY, JSON.stringify(state.phrases));
    } catch {
      /* ignore */
    }
  }

  function saveBookmarks() {
    try {
      localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(state.bookmarks.slice(0, MAX_BOOKMARKS)));
    } catch {
      /* ignore */
    }
  }

  function saveLastConv(info) {
    if (!info || !info.id || info.id === 'home') return;
    state.lastConv = {
      id: String(info.id),
      title: String(info.title || info.id.slice(0, 8)),
      projectId: String(info.projectId || 'outside-of-project'),
      projectName: String(info.projectName || '独立对话'),
      at: Date.now(),
    };
    try {
      localStorage.setItem(LAST_CONV_KEY, JSON.stringify(state.lastConv));
    } catch {
      /* ignore */
    }
  }

  function currentConvId() {
    const m = location.pathname.match(/\/c\/([^/?#]+)/);
    return m ? m[1] : 'home';
  }

  function isInConversation() {
    return currentConvId() !== 'home';
  }

  function esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildEscapeKitUrl() {
    try {
      const u = new URL(location.href);
      u.searchParams.set('kit', '0');
      return u.pathname + u.search + u.hash;
    } catch {
      return '/?kit=0';
    }
  }

  async function fetchJsonWithTimeout(url, opts, timeoutMs = 5000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, signal: ctl.signal });
      const data = await res.json().catch(() => null);
      return { res, data };
    } finally {
      clearTimeout(timer);
    }
  }

  async function copyTextSafe(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* fallback below */
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  /* --------------------------------------------------------------------------
     Toast & Top Reconnect Banner
     -------------------------------------------------------------------------- */
  let els = {};

  function toast(msg, ms = 2200) {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.classList.add('is-visible');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => els.toast?.classList.remove('is-visible'), ms);
  }

  function setBanner(kind, text) {
    if (!els.banner) return;
    clearTimeout(state.bannerTimer);
    if (!text) {
      els.banner.classList.remove('is-visible', 'is-ok', 'is-warn', 'is-err');
      return;
    }
    els.banner.textContent = text;
    els.banner.classList.remove('is-ok', 'is-warn', 'is-err');
    els.banner.classList.add('is-visible', kind === 'ok' ? 'is-ok' : kind === 'err' ? 'is-err' : 'is-warn');
    if (kind === 'ok') {
      state.bannerTimer = setTimeout(() => els.banner?.classList.remove('is-visible'), 2200);
    }
  }

  /* --------------------------------------------------------------------------
     Full-Site Theme Engine, Dynamic Status Bar & Reading Typography
     -------------------------------------------------------------------------- */
  function resolveThemeKey(mode) {
    const m = mode || state.prefs.theme || (isMobileWidth() ? 'auto' : 'native');
    if (m === 'auto') {
      const h = new Date().getHours();
      if (h >= 7 && h < 17) return 'morning';
      if (h >= 17 && h < 21) return 'sunset';
      return 'hearth';
    }
    return Object.prototype.hasOwnProperty.call(THEMES, m) ? m : 'morning';
  }

  function blendMultiplyHex(hex, opacity, isDark) {
    if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return hex;
    const op = Math.max(0, Math.min(0.45, Number(opacity) || 0));
    if (op <= 0) return hex;
    const tr = 255;
    const tg = isDark ? 150 : 172;
    const tb = isDark ? 62 : 88;
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const mr = Math.round(r * (1 - op) + ((r * tr) / 255) * op);
    const mg = Math.round(g * (1 - op) + ((g * tg) / 255) * op);
    const mb = Math.round(b * (1 - op) + ((b * tb) / 255) * op);
    return `#${[mr, mg, mb].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')}`;
  }

  function captureOrigHostState() {
    if (state.origHostState) return;
    const boot = window.__AGY_ORIG_HOST_STATE__;
    const meta = document.querySelector('meta[name="theme-color"]');
    const body = document.body;
    const origThemeColor =
      meta?.getAttribute('data-agy-orig-theme-color') ||
      boot?.themeColor ||
      '#ffffff';
    state.origHostState = {
      hadDark: typeof boot?.hadDark === 'boolean' ? boot.hadDark : document.documentElement.classList.contains('dark'),
      colorScheme: typeof boot?.colorScheme === 'string' ? boot.colorScheme : document.documentElement.style.colorScheme || '',
      bodyDark: Boolean(body?.classList.contains('theme-dark')),
      bodyLight: Boolean(body?.classList.contains('theme-light')),
      themeColor: origThemeColor,
    };
  }

  function updateThemeColorMeta(hex) {
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head?.appendChild(meta);
    }
    captureOrigHostState();
    meta.setAttribute('content', hex || state.origHostState.themeColor || '#ffffff');
  }

  function writeThemeCookie(resolved) {
    const sec = location.protocol === 'https:' ? '; Secure' : '';
    try {
      if (!resolved || resolved === 'native') {
        document.cookie = `agy_lan_theme=; Path=/; SameSite=Lax; Max-Age=0${sec}`;
      } else {
        document.cookie = `agy_lan_theme=${encodeURIComponent(resolved)}; Path=/; SameSite=Lax; Max-Age=2592000${sec}`;
      }
    } catch {
      /* ignore */
    }
  }

  const SIDECAR_THEME_VARS = [
    '--background',
    '--foreground',
    '--primary',
    '--primary-foreground',
    '--secondary',
    '--secondary-foreground',
    '--muted',
    '--muted-foreground',
    '--placeholder',
    '--sidebar',
    '--sidebar-secondary',
    '--sidebar-muted',
    '--content',
    '--card',
    '--card-border',
    '--border',
    '--accent',
    '--code-foreground',
    '--error',
    '--warning',
    '--success',
    '--link',
    '--editor-font-family',
  ];

  const SIDECAR_VSCODE_MAP = {
    '--vscode-foreground': '--foreground',
    '--vscode-editor-background': '--background',
    '--vscode-descriptionForeground': '--muted-foreground',
    '--vscode-disabledForeground': '--muted-foreground',
    '--vscode-errorForeground': '--error',
    '--vscode-icon-foreground': '--foreground',
    '--vscode-widget-border': '--border',
    '--vscode-focusBorder': '--primary',
    '--vscode-textLink-foreground': '--primary',
    '--vscode-button-background': '--primary',
    '--vscode-button-foreground': '--primary-foreground',
    '--vscode-button-secondaryBackground': '--secondary',
    '--vscode-input-background': '--secondary',
    '--vscode-input-foreground': '--foreground',
    '--vscode-input-border': '--border',
    '--vscode-editorWidget-background': '--card',
    '--vscode-textCodeBlock-background': '--card',
    '--vscode-editorGroupHeader-tabsBackground': '--sidebar',
    '--vscode-editor-font-family': '--editor-font-family',
  };

  function collectLiveThemePayload() {
    const resolved = resolveThemeKey(state.prefs.theme);
    const info = THEMES[resolved] || THEMES.native;
    const cs = getComputedStyle(document.documentElement);
    const cssVariables = {};
    for (const k of SIDECAR_THEME_VARS) {
      const v = cs.getPropertyValue(k).trim();
      if (v) cssVariables[k] = v;
    }
    if (!cssVariables['--accent'] && cssVariables['--primary']) {
      cssVariables['--accent'] = cssVariables['--primary'];
    }
    for (const [alias, src] of Object.entries(SIDECAR_VSCODE_MAP)) {
      if (cssVariables[src]) cssVariables[alias] = cssVariables[src];
    }
    const isDark =
      resolved === 'native'
        ? document.documentElement.classList.contains('dark') || Boolean(document.body?.classList.contains('theme-dark'))
        : Boolean(info.dark);
    const mcpVars = {};
    if (cssVariables['--background']) mcpVars['--color-background-primary'] = cssVariables['--background'];
    if (cssVariables['--card']) mcpVars['--color-background-secondary'] = cssVariables['--card'];
    if (cssVariables['--secondary']) mcpVars['--color-background-tertiary'] = cssVariables['--secondary'];
    if (cssVariables['--foreground']) mcpVars['--color-text-primary'] = cssVariables['--foreground'];
    if (cssVariables['--secondary-foreground']) mcpVars['--color-text-secondary'] = cssVariables['--secondary-foreground'];
    if (cssVariables['--muted-foreground']) mcpVars['--color-text-tertiary'] = cssVariables['--muted-foreground'];
    if (cssVariables['--border']) mcpVars['--color-border-primary'] = cssVariables['--border'];
    return {
      resolved,
      label: info.name || 'Antigravity',
      isDark,
      cssVariables,
      mcpVars,
    };
  }

  function pushThemeToFrame(frame, payload, restore = false) {
    if (!frame || !frame.isConnected) return;
    const isMcp = frame.getAttribute('data-testid') === 'mcp-app-view';
    if (isMcp) {
      try {
        frame.contentWindow?.postMessage(
          {
            jsonrpc: '2.0',
            method: 'ui/notifications/host-context-changed',
            params: {
              theme: payload.isDark ? 'dark' : 'light',
              styles: { variables: payload.mcpVars },
            },
          },
          '*',
        );
      } catch {
        /* ignore */
      }
      return;
    }
    try {
      frame.contentWindow?.postMessage(
        {
          type: 'theme-change',
          payload: {
            theme: payload.label,
            themeType: payload.isDark ? 'dark' : 'light',
            cssVariables: payload.cssVariables,
          },
        },
        location.origin,
      );
    } catch {
      /* ignore */
    }
    try {
      const doc = frame.contentDocument;
      if (!doc || !doc.documentElement) return;
      if (restore) {
        if (state.touchedIframes.has(frame)) {
          const orig = state.touchedIframes.get(frame);
          if (orig === null) doc.documentElement.removeAttribute('data-theme');
          else doc.documentElement.setAttribute('data-theme', orig);
          state.touchedIframes.delete(frame);
        }
        return;
      }
      if (!state.touchedIframes.has(frame)) {
        state.touchedIframes.set(frame, doc.documentElement.getAttribute('data-theme'));
      }
      doc.documentElement.setAttribute('data-theme', payload.isDark ? 'dark' : 'light');
    } catch {
      /* ignore cross-origin or loading iframe */
    }
  }

  function syncSameOriginSidecars(_isDark, restore = false) {
    const payload = collectLiveThemePayload();
    document
      .querySelectorAll('iframe[data-testid="sidecar-iframe"], iframe[data-testid="mcp-app-view"], iframe[src*="/__sidecar/"]')
      .forEach((frame) => pushThemeToFrame(frame, payload, restore));
  }

  function schedulePluginThemeSync(frame = null) {
    const run = () => {
      const restore = resolveThemeKey(state.prefs.theme) === 'native';
      if (frame) {
        pushThemeToFrame(frame, collectLiveThemePayload(), restore);
      } else {
        syncSameOriginSidecars(null, restore);
      }
    };
    run();
    setTimeout(run, 250);
    setTimeout(run, 800);
    setTimeout(run, 1800);
  }

  function verifyThemeStillAligned() {
    const resolved = resolveThemeKey(state.prefs.theme);
    if (resolved === 'native') return;
    const info = THEMES[resolved];
    if (!info) return;
    const needDark = Boolean(info.dark);
    const rootWrong =
      document.documentElement.dataset.agyTheme !== resolved ||
      document.documentElement.classList.contains('dark') !== needDark;
    const bodyWrong =
      document.body &&
      (document.body.classList.contains('theme-dark') !== needDark ||
        document.body.classList.contains('theme-light') === needDark);
    if (rootWrong || bodyWrong) applyTheme(true);
  }

  function applyTheme(fromVerify = false) {
    captureOrigHostState();
    const root = document.documentElement;
    const body = document.body;
    const resolved = resolveThemeKey(state.prefs.theme);
    const info = THEMES[resolved] || THEMES.native;
    const ecOpacity = Math.max(0, Math.min(45, Number(state.prefs.eyecare) || 0)) / 100;

    state.themeSyncing = true;
    try {
      // Clear boot script inline background once CSS is loaded
      root.style.removeProperty('background-color');
      if (resolved === 'native') {
        delete root.dataset.agyTheme;
        if (state.origHostState.colorScheme) root.style.colorScheme = state.origHostState.colorScheme;
        else root.style.removeProperty('color-scheme');
        root.classList.toggle('dark', Boolean(state.origHostState.hadDark));
        if (body) {
          body.classList.toggle('theme-dark', Boolean(state.origHostState.bodyDark));
          body.classList.toggle('theme-light', Boolean(state.origHostState.bodyLight));
        }
        updateThemeColorMeta(state.origHostState.themeColor);
        writeThemeCookie('native');
        syncSameOriginSidecars(null, true);
      } else {
        root.dataset.agyTheme = resolved;
        root.style.colorScheme = info.dark ? 'dark' : 'light';
        root.classList.toggle('dark', Boolean(info.dark));
        if (body) {
          body.classList.toggle('theme-dark', Boolean(info.dark));
          body.classList.toggle('theme-light', !info.dark);
        }
        updateThemeColorMeta(blendMultiplyHex(info.bg, ecOpacity, info.dark));
        writeThemeCookie(resolved);
        syncSameOriginSidecars(Boolean(info.dark), false);
      }
    } finally {
      queueMicrotask(() => {
        state.themeSyncing = false;
        if (!fromVerify) verifyThemeStillAligned();
      });
    }
  }

  function watchHostThemeDrift() {
    let scheduled = false;
    const observer = new MutationObserver(() => {
      if (state.themeSyncing || scheduled) return;
      const resolved = resolveThemeKey(state.prefs.theme);
      if (resolved === 'native') return;
      const info = THEMES[resolved];
      if (!info) return;
      const needDark = Boolean(info.dark);
      const rootWrong =
        document.documentElement.dataset.agyTheme !== resolved ||
        document.documentElement.classList.contains('dark') !== needDark;
      const bodyWrong =
        document.body &&
        (document.body.classList.contains('theme-dark') !== needDark ||
          document.body.classList.contains('theme-light') === needDark);
      if (!rootWrong && !bodyWrong) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        applyTheme();
      });
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-agy-theme'] });
    if (document.body) {
      observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
  }

  function applyEyecare() {
    const v = Math.max(0, Math.min(45, Number(state.prefs.eyecare) || 0));
    document.documentElement.style.setProperty('--agy-pk-eyecare-opacity', (v / 100).toFixed(2));
    applyTheme();
  }

  function applyTypography() {
    const root = document.documentElement;
    const size = Math.max(15, Math.min(21, Number(state.prefs.readSize) || 16));
    const lh = Number(state.prefs.readLh) || 1.85;
    const font = state.prefs.readFont === 'serif' ? 'serif' : 'sans';
    root.style.setProperty('--agy-pk-read-size', `${size}px`);
    root.style.setProperty('--agy-pk-read-lh', String(lh));
    root.dataset.agyReadFont = font;
    const active = isMobileWidth() || size !== 16 || lh !== 1.85 || font !== 'sans';
    if (active) root.dataset.agyReadActive = '1';
    else delete root.dataset.agyReadActive;
  }

  function applyImmersive() {
    const active = Boolean(state.prefs.immersive) && isMobileWidth() && isInConversation();
    document.body?.classList.toggle('agy-pk-immersive', active);
    els.immersiveExit?.classList.toggle('is-visible', active);
  }

  async function syncWakeLock() {
    if (!('wakeLock' in navigator) || !window.isSecureContext) return;
    if (!state.prefs.wakeLock || document.hidden) {
      if (state.wakeSentinel) {
        try {
          await state.wakeSentinel.release();
        } catch {
          /* ignore */
        }
        state.wakeSentinel = null;
      }
      return;
    }
    if (state.wakeSentinel) return;
    try {
      state.wakeSentinel = await navigator.wakeLock.request('screen');
      state.wakeSentinel.addEventListener('release', () => {
        state.wakeSentinel = null;
      });
    } catch {
      /* declined */
    }
  }

  /* --------------------------------------------------------------------------
     Keyboard Anti-Occlusion (visualViewport) + Mobile Class
     -------------------------------------------------------------------------- */
  let lastHostViewportSig = '';
  let hostBaselineHeight = 0;
  let hostBaselineWidth = 0;

  function computeHostViewportState() {
    const vv = window.visualViewport;
    const innerW = Math.round(window.innerWidth || 0);
    const innerH = Math.round(window.innerHeight || 0);
    const vvH = Math.round(vv?.height || innerH);
    const curVisH = Math.min(innerH || vvH, vvH || innerH);
    const orientationChanged = hostBaselineWidth > 0 && innerW > 0 && Math.abs(innerW - hostBaselineWidth) > 80;
    if (!hostBaselineHeight || orientationChanged) {
      hostBaselineWidth = innerW;
      hostBaselineHeight = curVisH;
    } else if (curVisH > hostBaselineHeight) {
      hostBaselineHeight = curVisH;
    }
    const kbHeight = Math.max(0, Math.round(window.innerHeight - (vv?.height ?? window.innerHeight) - (vv?.offsetTop ?? 0)));
    const dropFromBase = Math.max(0, hostBaselineHeight - curVisH);
    const kbOpen = kbHeight > 110 || dropFromBase > 140;
    return {
      innerHeight: innerH,
      visualHeight: curVisH,
      baselineHeight: hostBaselineHeight,
      kbHeight: Math.max(kbHeight, kbOpen ? dropFromBase : 0),
      kbOpen,
      rawKb: kbHeight,
    };
  }

  function broadcastHostViewport(force = false, precomputed = null) {
    const m = precomputed || computeHostViewportState();
    const sig = `${m.innerHeight}|${m.visualHeight}|${m.kbHeight}|${m.kbOpen ? 1 : 0}`;
    if (!force && sig === lastHostViewportSig) return;
    lastHostViewportSig = sig;
    const msg = {
      type: 'rp-theater-host-viewport',
      innerHeight: m.innerHeight,
      visualHeight: m.visualHeight,
      baselineHeight: m.baselineHeight,
      kbHeight: m.kbHeight,
      kbOpen: m.kbOpen,
    };
    for (const src of Array.from(theaterSources)) {
      try {
        if (src.closed || !isFromTheaterWindow(src)) {
          theaterSources.delete(src);
          continue;
        }
        src.postMessage(msg, '*');
      } catch {
        theaterSources.delete(src);
      }
    }
    for (const f of document.querySelectorAll('iframe[data-testid="mcp-app-view"]')) {
      if (!isRpTheaterIframe(f)) continue;
      try {
        f.contentWindow?.postMessage(msg, '*');
      } catch {
        /* ignore */
      }
    }
  }

  function updateViewportMetrics() {
    document.body?.classList.toggle('agy-pk-mobile', isMobileWidth());
    applyImmersive();
    const m = computeHostViewportState();
    document.documentElement.style.setProperty('--agy-pk-kb', `${m.rawKb}px`);
    document.body?.classList.toggle('agy-pk-kb-open', m.kbOpen);
    if (m.kbOpen) {
      const inPhrase = Boolean(document.activeElement?.closest?.('#agy-pk-phrase-tray'));
      if (!inPhrase) setPhraseOpen(false);
      hideSelBar();
    }
    broadcastHostViewport(false, m);
  }

  /* --------------------------------------------------------------------------
     Composer Adapter & Draft Persistence
     -------------------------------------------------------------------------- */
  function findComposer() {
    const candidates = [
      'textarea[data-testid*="input"]',
      'textarea[placeholder]',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"]',
      'textarea',
    ];
    let best = null;
    let bestBottom = -1;
    for (const sel of candidates) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.closest('#agy-pk-sheet, #agy-pk-dock, #agy-pk-phrase-tray, #agy-pk-selbar')) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 60 && r.height > 18 && r.bottom > bestBottom) {
          best = el;
          bestBottom = r.bottom;
        }
      }
    }
    return best;
  }

  function readComposerValue(el) {
    if (!el) return '';
    return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value || '' : el.innerText || '';
  }

  function writeComposerValue(el, text) {
    if (!el) return false;
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return readComposerValue(el).includes(text.trim().slice(0, 16));
    }
    if (el.isContentEditable) {
      let ok = false;
      try {
        document.execCommand('selectAll', false, null);
        ok = Boolean(document.execCommand('insertText', false, text));
      } catch {
        ok = false;
      }
      if (!ok || !readComposerValue(el).includes(text.trim().slice(0, 16))) {
        el.innerText = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      return readComposerValue(el).includes(text.trim().slice(0, 16));
    }
    return false;
  }

  function appendToComposer(snippet, addSpace = true) {
    const el = findComposer();
    if (!el) return false;
    const cur = readComposerValue(el);
    const sep = cur ? (addSpace ? (cur.endsWith('\n') || cur.endsWith(' ') ? '' : ' ') : '\n') : '';
    const next = `${cur}${sep}${snippet}${addSpace ? ' ' : ''}`;
    return writeComposerValue(el, next);
  }

  let draftSaveTimer = null;
  let restoredConv = '';

  function flushDraftNow() {
    clearTimeout(draftSaveTimer);
    if (!state.pendingDraft) return;
    const { cid, val } = state.pendingDraft;
    state.pendingDraft = null;
    try {
      if (val) localStorage.setItem(DRAFT_PREFIX + cid, val);
      else localStorage.removeItem(DRAFT_PREFIX + cid);
    } catch {
      /* ignore */
    }
  }

  function attachDraftProtection() {
    document.addEventListener(
      'input',
      (ev) => {
        const target = ev.target;
        if (!target || target.closest?.('#agy-pk-sheet, #agy-pk-dock, #agy-pk-phrase-tray')) return;
        const composer = findComposer();
        if (!composer || (target !== composer && !composer.contains(target))) return;
        const cid = currentConvId();
        const val = readComposerValue(composer).trim();
        state.pendingDraft = { cid, val };
        clearTimeout(draftSaveTimer);
        draftSaveTimer = setTimeout(flushDraftNow, 250);
      },
      true,
    );

    document.addEventListener(
      'keydown',
      (ev) => {
        if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
        const composer = findComposer();
        if (!composer || (ev.target !== composer && !composer.contains(ev.target))) return;
        const cid = currentConvId();
        setTimeout(() => {
          if (!readComposerValue(composer).trim()) {
            state.pendingDraft = null;
            try {
              localStorage.removeItem(DRAFT_PREFIX + cid);
            } catch {
              /* ignore */
            }
          }
        }, 400);
      },
      true,
    );

    window.addEventListener('pagehide', flushDraftNow);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushDraftNow();
    });

    const tryRestore = () => {
      const cid = currentConvId();
      if (cid === restoredConv) return;
      const saved = localStorage.getItem(DRAFT_PREFIX + cid);
      if (!saved) {
        restoredConv = cid;
        return;
      }
      const composer = findComposer();
      if (!composer) return;
      if (!readComposerValue(composer).trim()) {
        if (writeComposerValue(composer, saved)) {
          toast('已自动恢复未发送草稿');
        }
      }
      restoredConv = cid;
    };

    setInterval(tryRestore, 1500);
  }

  /* --------------------------------------------------------------------------
     Scroll Detection, Auto-Dim Dock & Reading Position Navigation
     -------------------------------------------------------------------------- */
  function findPrimaryScroller() {
    const vp = document.querySelector('[data-testid="autoscroll-viewport"]');
    if (vp && vp.clientHeight > 120) return vp;
    const candidates = [...document.querySelectorAll('main, [class*="overflow-y-auto"], [style*="overflow"]')].filter(
      (el) => !el.closest('#agy-pk-sheet, #agy-pk-dock, #agy-pk-phrase-tray') && el.scrollHeight > el.clientHeight + 80 && el.clientHeight > 160,
    );
    candidates.sort((a, b) => b.clientHeight - a.clientHeight);
    return candidates[0] || null;
  }

  function saveScrollBeforeReload() {
    try {
      const scroller = findPrimaryScroller();
      const top = scroller?.scrollTop || window.scrollY || 0;
      sessionStorage.setItem(SCROLL_KEY, JSON.stringify({ path: location.pathname, top, at: Date.now() }));
    } catch {
      /* ignore */
    }
  }

  function restoreScrollIfFresh() {
    try {
      const raw = JSON.parse(sessionStorage.getItem(SCROLL_KEY) || 'null');
      if (!raw || raw.path !== location.pathname || Date.now() - raw.at > 15000) return;
      sessionStorage.removeItem(SCROLL_KEY);
      setTimeout(() => {
        const scroller = findPrimaryScroller();
        if (scroller && raw.top > 0) scroller.scrollTop = raw.top;
      }, 1200);
    } catch {
      /* ignore */
    }
  }

  function setReadingDim(dim) {
    if (state.sheetOpen || state.phraseOpen) dim = false;
    els.dock?.classList.toggle('is-reading-dim', dim);
    els.readnav?.classList.toggle('is-reading-dim', dim);
  }

  function updateReadNavState() {
    if (!els.readnav) return;
    const scroller = findPrimaryScroller();
    const visible = isMobileWidth() && isInConversation() && !isAuxOpen() && Boolean(scroller && scroller.scrollHeight > scroller.clientHeight + 120);
    els.readnav.classList.toggle('is-visible', visible);
    const backBtn = els.readnav.querySelector('[data-act="nav-back"]');
    if (backBtn) backBtn.classList.toggle('is-disabled', state.lastJumpFrom === null);
  }

  function attachScrollHelpers() {
    document.addEventListener(
      'scroll',
      (ev) => {
        if (!isMobileWidth()) return;
        const target = ev.target;
        if (target?.closest?.('#agy-pk-sheet, #agy-pk-dock, #agy-pk-phrase-tray')) return;
        const scroller = findPrimaryScroller();
        if (!scroller || (target !== scroller && target !== document)) return;
        const cur = scroller.scrollTop;
        const delta = cur - state.lastScrollTop;
        state.lastScrollTop = cur;
        if (delta > 16) {
          setReadingDim(true);
          clearTimeout(state.scrollIdleTimer);
          state.scrollIdleTimer = setTimeout(() => setReadingDim(false), 1600);
        } else if (delta < -14) {
          clearTimeout(state.scrollIdleTimer);
          setReadingDim(false);
        }
        updateReadNavState();
      },
      true,
    );
  }

  function jumpToBottom() {
    const scroller = findPrimaryScroller();
    if (!scroller) return toast('当前页面无可滚动对话');
    state.lastJumpFrom = scroller.scrollTop;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
    updateReadNavState();
    toast('已回到底部');
  }

  function jumpToPrevBlock() {
    const scroller = findPrimaryScroller();
    if (!scroller) return toast('当前页面无可滚动对话');
    const scRect = scroller.getBoundingClientRect();
    const curTop = scroller.scrollTop;
    const blocks = [...scroller.querySelectorAll('.select-text')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 28 && (el.innerText || '').trim().length > 10;
      })
      .map((el) => Math.max(0, Math.round(el.getBoundingClientRect().top - scRect.top + curTop - 14)));
    const uniqueTops = [...new Set(blocks)].sort((a, b) => a - b);
    let targetTop = null;
    for (let i = uniqueTops.length - 1; i >= 0; i--) {
      if (uniqueTops[i] < curTop - 36) {
        targetTop = uniqueTops[i];
        break;
      }
    }
    state.lastJumpFrom = curTop;
    if (targetTop !== null) {
      scroller.scrollTo({ top: targetTop, behavior: 'smooth' });
      toast('已跳到上一条回复');
    } else if (curTop > 20) {
      scroller.scrollTo({ top: Math.max(0, curTop - Math.round(scroller.clientHeight * 0.78)), behavior: 'smooth' });
      toast('已向上翻页');
    } else {
      toast('已经到最上方了');
    }
    updateReadNavState();
  }

  function jumpBackPosition() {
    if (state.lastJumpFrom === null) return;
    const scroller = findPrimaryScroller();
    if (!scroller) return;
    const prev = scroller.scrollTop;
    const dest = state.lastJumpFrom;
    state.lastJumpFrom = prev;
    scroller.scrollTo({ top: dest, behavior: 'smooth' });
    updateReadNavState();
    toast('已返回刚才阅读位置');
  }

  /* --------------------------------------------------------------------------
     Text Selection Quick Bar (Quote / Copy / Bookmark)
     -------------------------------------------------------------------------- */
  function hideSelBar() {
    state.selectedText = '';
    els.selbar?.classList.remove('is-visible');
  }

  function checkSelection() {
    if (!isMobileWidth() || state.sheetOpen || document.body?.classList.contains('agy-pk-kb-open')) {
      return hideSelBar();
    }
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed) return hideSelBar();
    const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
    if (!anchorEl) return hideSelBar();
    if (anchorEl.closest('#agy-pk-sheet, #agy-pk-dock, #agy-pk-phrase-tray, #agy-pk-selbar, textarea, input, [contenteditable="true"]')) {
      return hideSelBar();
    }
    const txt = String(sel.toString() || '').trim();
    if (txt.length < 2 || txt.length > 2000) return hideSelBar();
    state.selectedText = txt;
    setPhraseOpen(false);
    els.selbar?.classList.add('is-visible');
  }

  function attachSelectionHelper() {
    document.addEventListener('selectionchange', () => {
      clearTimeout(state.selTimer);
      state.selTimer = setTimeout(checkSelection, 240);
    });
  }

  function addBookmark(text) {
    const clean = String(text || '').trim().slice(0, 600);
    if (!clean) return;
    const cid = currentConvId();
    const conv = (state.statusData?.conversations || []).find((c) => c.id === cid);
    const convTitle = conv?.title || document.title.replace(/\s*[-–|·].*$/, '').trim() || '当前对话';
    state.bookmarks = state.bookmarks.filter((b) => b.text !== clean);
    state.bookmarks.unshift({
      id: `bm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      text: clean,
      convId: cid,
      convTitle: convTitle.slice(0, 40),
      at: Date.now(),
    });
    state.bookmarks = state.bookmarks.slice(0, MAX_BOOKMARKS);
    saveBookmarks();
    renderBookmarks();
  }

  function quoteIntoComposer(text) {
    const clean = String(text || '').trim().slice(0, 500);
    if (!clean) return false;
    const quoted = clean
      .split(/\r?\n/)
      .map((l) => `> ${l}`)
      .join('\n');
    return appendToComposer(`${quoted}\n\n`, false);
  }

  /* --------------------------------------------------------------------------
     Scoped Mobile Auto-Maximize (ResizeObserver, respects manual Restore Pane)
     -------------------------------------------------------------------------- */
  function isMaximizeState(btn) {
    const label = (btn?.getAttribute('aria-label') || '').toLowerCase();
    return label.includes('maximize') || label.includes('全屏') || label.includes('最大化');
  }

  function isRestoreState(btn) {
    const label = (btn?.getAttribute('aria-label') || '').toLowerCase();
    return label.includes('restore') || label.includes('还原') || label.includes('退出');
  }

  function checkAutoMaximize() {
    if (!state.prefs.autoMaximize || !isMobileWidth()) return;
    const maxBtn = document.querySelector('[data-testid="toggle-maximize-pane"]');
    if (!maxBtn) {
      state.userRestored = false;
      return;
    }
    if (state.userRestored || !isMaximizeState(maxBtn)) return;
    const frames = document.querySelectorAll('iframe[data-testid="sidecar-iframe"], iframe[data-testid="mcp-app-view"]');
    for (const f of frames) {
      const r = f.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.width < 280) {
        maxBtn.click();
        return;
      }
    }
  }

  function getVisibleAuxDrawer() {
    for (const el of document.querySelectorAll('.aux-drawer-popup[data-testid="bottom-sheet"]')) {
      if (!isElementVisiblyMounted(el)) continue;
      if (!el.querySelector('iframe, [data-testid="new-tab-card-extensions"], [data-testid="side-panel-new-tab-button"]')) {
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width > 100 && r.height > 100) return el;
    }
    return null;
  }

  let lastHostModelSig = '';
  const theaterSources = new Set();

  function isRpTheaterIframe(f) {
    if (!f || !f.isConnected) return false;
    const title = String(f.getAttribute('title') || f.getAttribute('aria-label') || '').trim();
    if (/RP\s*剧场/i.test(title)) return true;
    const params = new URLSearchParams(location.search);
    const activeTab = params.get('tab') || '';
    if (/rp-companion.*theater|open_rp_theater/i.test(activeTab)) {
      const box = f.closest('[role="dialog"], [data-testid*="aux"], [data-testid*="panel"]') || document;
      if (box.querySelectorAll('iframe[data-testid="mcp-app-view"]').length === 1) return true;
    }
    const container = f.closest('[role="dialog"], [data-testid*="aux"], [data-testid*="panel"]');
    if (container) {
      const hasTheaterTab = Array.from(container.querySelectorAll('button, [role="tab"]')).some(
        (b) => /RP\s*剧场/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())
      );
      if (hasTheaterTab && container.querySelectorAll('iframe[data-testid="mcp-app-view"]').length === 1) {
        return true;
      }
    }
    if (isCurrentConvRpProject() && document.querySelectorAll('iframe[data-testid="mcp-app-view"]').length === 1) {
      return true;
    }
    return false;
  }

  function isFromTheaterWindow(src) {
    if (!src) return false;
    for (const f of document.querySelectorAll('iframe[data-testid="mcp-app-view"]')) {
      if (!isRpTheaterIframe(f)) continue;
      let cur = src;
      for (let depth = 0; depth < 4 && cur; depth += 1) {
        if (cur === f.contentWindow) return true;
        if (cur === window) break;
        try {
          cur = cur.parent;
        } catch {
          break;
        }
      }
    }
    return false;
  }

  function getHostModelInfo() {
    const trigger = document.querySelector('[data-testid="model-selector-trigger"]');
    const rawCid = currentConvId();
    const hostConvId = rawCid && rawCid !== 'home' ? rawCid : '';
    let hostTitle = '';
    if (hostConvId) {
      const conv = (state.statusData?.conversations || []).find((c) => c.id === hostConvId);
      hostTitle = String(conv?.title || '').trim();
      if (!hostTitle) {
        const dt = String(document.title || '').replace(/\s*[-–|·]\s*Antigravity.*$/i, '').trim();
        if (dt && !/^Antigravity$/i.test(dt)) hostTitle = dt;
      }
      hostTitle = hostTitle.slice(0, 60);
    }
    if (!trigger) return { model: '', canSwitch: false, hostConvId, hostTitle };
    const rawText = (trigger.innerText || '').trim().replace(/\s+/g, ' ');
    const aria = trigger.getAttribute('aria-label') || '';
    const m = aria.match(/current:\s*(.+)$/i);
    const model = rawText || (m ? m[1].trim() : '');
    return { model, canSwitch: !trigger.disabled, hostConvId, hostTitle };
  }

  function broadcastHostModel(force = false) {
    const info = getHostModelInfo();
    const sig = `${info.canSwitch ? '1' : '0'}|${info.model}|${info.hostConvId}|${info.hostTitle}`;
    if (!force && sig === lastHostModelSig) return;
    lastHostModelSig = sig;
    const msg = {
      type: 'rp-theater-host-model',
      model: info.model,
      canSwitch: info.canSwitch,
      hostConvId: info.hostConvId,
      hostTitle: info.hostTitle,
    };
    for (const src of Array.from(theaterSources)) {
      try {
        if (src.closed || !isFromTheaterWindow(src)) {
          theaterSources.delete(src);
          continue;
        }
        src.postMessage(msg, '*');
      } catch {
        theaterSources.delete(src);
      }
    }
    for (const f of document.querySelectorAll('iframe[data-testid="mcp-app-view"]')) {
      if (!isRpTheaterIframe(f)) continue;
      try {
        f.contentWindow?.postMessage(msg, '*');
      } catch {
        /* ignore */
      }
    }
  }

  function openHostModelPicker() {
    const trigger = document.querySelector('[data-testid="model-selector-trigger"]');
    if (!trigger || trigger.disabled) return false;
    trigger.click();
    setTimeout(() => broadcastHostModel(true), 450);
    return true;
  }

  function hasVisiblePluginIframe() {
    const frames = document.querySelectorAll(
      'iframe[data-testid="sidecar-iframe"], iframe[data-testid="mcp-app-view"]',
    );
    for (const f of frames) {
      if (!isElementVisiblyMounted(f)) continue;
      const r = f.getBoundingClientRect();
      if (r.width > 120 && r.height > 120) return true;
    }
    return false;
  }

  function isAuxFullEligible() {
    if (!isMobileWidth() || !state.prefs.autoMaximize) return false;
    if (!hasVisiblePluginIframe()) return false;
    if (getVisibleAuxDrawer()) return true;
    const maxBtn = document.querySelector('[data-testid="toggle-maximize-pane"]');
    if (maxBtn && state.userRestored) return false;
    return true;
  }

  function syncAuxOpenClass() {
    const auxOpen = isMobileWidth() && isAuxOpen();
    const auxFull = auxOpen && isAuxFullEligible();
    const cid = currentConvId();
    const prevOpen = document.body?.classList.contains('agy-pk-aux-open') || false;
    // Detect ANY manual dismissal of the Aux Pane drawer on the same conversation (swipe, backdrop tap, header toggle)
    // so autoOpenTheater never fights the user and re-opens it behind their back.
    if (prevOpen && !auxOpen && cid && cid !== 'home' && state.lastAuxConvId === cid) {
      state.manualChatConvId = cid;
    }
    if (auxOpen && cid && cid !== 'home') {
      state.lastAuxConvId = cid;
    }
    document.body?.classList.toggle('agy-pk-aux-open', auxOpen);
    document.body?.classList.toggle('agy-pk-aux-full', auxFull);
    if (prevOpen !== auxOpen) {
      updateReadNavState();
      renderEarCard();
    } else if (auxOpen && els.dock && !els.dock.classList.contains('is-collapsed')) {
      renderEarCard();
    }
    if (auxOpen) broadcastHostModel(false);
  }

  let roInstalled = false;
  function setupAutoMaximize() {
    if (roInstalled) return;
    roInstalled = true;
    document.addEventListener(
      'click',
      (ev) => {
        const btn = ev.target?.closest?.('[data-testid="toggle-maximize-pane"]');
        if (!btn) return;
        state.userRestored = isRestoreState(btn);
        requestAnimationFrame(syncAuxOpenClass);
      },
      true,
    );
    const run = () => {
      requestAnimationFrame(() => {
        syncAuxOpenClass();
        checkAutoMaximize();
      });
    };
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(run);
      const observed = new Set();
      const syncObserved = () => {
        for (const el of Array.from(observed)) {
          if (!el.isConnected) {
            ro.unobserve(el);
            observed.delete(el);
          }
        }
        document.querySelectorAll('iframe[data-testid="sidecar-iframe"], iframe[data-testid="mcp-app-view"]').forEach((f) => {
          if (!observed.has(f)) {
            observed.add(f);
            ro.observe(f);
            f.addEventListener('load', () => {
              syncAuxOpenClass();
              schedulePluginThemeSync(f);
            });
            schedulePluginThemeSync(f);
          }
        });
        run();
      };
      setInterval(syncObserved, 450);
      syncObserved();
    } else {
      setInterval(run, 450);
    }
  }

  /* --------------------------------------------------------------------------
     Native Panel Switching (对话 / RP 伴侣 / RP 剧场)
     -------------------------------------------------------------------------- */
  function isElementVisiblyMounted(el) {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.01) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
  }

  function isAuxOpen() {
    if (hasVisiblePluginIframe()) return true;
    if (getVisibleAuxDrawer()) return true;
    const maxBtn = document.querySelector('[data-testid="toggle-maximize-pane"]');
    if (isElementVisiblyMounted(maxBtn)) return true;
    const extCard = document.querySelector('[data-testid="new-tab-card-extensions"]');
    if (isElementVisiblyMounted(extCard)) return true;
    return false;
  }

  function findAuxToggleButton() {
    return (
      document.querySelector('[data-testid="mobile-toggle-aux-sidebar"]') ||
      document.querySelector('[data-testid="toggle-aux-sidebar"]')
    );
  }

  async function switchToChat() {
    closeSheet();
    setPhraseOpen(false);
    const cid = currentConvId();
    if (cid && cid !== 'home') state.manualChatConvId = cid;
    const toggleBtn = findAuxToggleButton();
    if (isAuxOpen() && toggleBtn) toggleBtn.click();
    setTimeout(() => {
      syncAuxOpenClass();
      updateDockActive(isAuxOpen() ? '' : 'chat');
      updateReadNavState();
    }, 280);
    setTimeout(() => {
      syncAuxOpenClass();
      updateDockActive(isAuxOpen() ? '' : 'chat');
      updateReadNavState();
    }, 600);
  }

  function isCurrentConvRpProject() {
    const cid = currentConvId();
    if (!cid || cid === 'home') return false;
    const d = state.statusData;
    if (!d) return false;
    const conv = (d.conversations || []).find((c) => c.id === cid);
    if (conv && typeof conv.isRpProject === 'boolean') return conv.isRpProject;
    const qPid = new URLSearchParams(location.search).get('project') || '';
    if (qPid) {
      const proj = (d.projects || []).find((p) => p.id === qPid);
      if (proj && typeof proj.isRpProject === 'boolean') return proj.isRpProject;
    }
    return false;
  }

  function hasVisibleTheaterIframe() {
    for (const f of document.querySelectorAll('iframe[data-testid="mcp-app-view"]')) {
      if (!isElementVisiblyMounted(f)) continue;
      const r = f.getBoundingClientRect();
      if (r.width > 120 && r.height > 120) return true;
    }
    return false;
  }

  function waitForCondition(fn, timeoutMs = 1800, stepMs = 80) {
    return new Promise((resolve) => {
      const start = Date.now();
      const tick = () => {
        const res = fn();
        if (res) return resolve(res);
        if (Date.now() - start >= timeoutMs) return resolve(null);
        setTimeout(tick, stepMs);
      };
      tick();
    });
  }

  function maybeAutoOpenTheater(attempt = 0) {
    clearTimeout(state.autoOpenRetryTimer);
    if (!isMobileWidth() || !state.prefs.autoOpenTheater || !isInConversation()) return;
    const cid = currentConvId();
    if (!cid || cid === state.autoOpenedConvId || cid === state.manualChatConvId) return;
    if (!isCurrentConvRpProject()) return;
    if (hasVisibleTheaterIframe()) {
      state.autoOpenedConvId = cid;
      return;
    }
    const toggleBtn = findAuxToggleButton();
    if (!toggleBtn) {
      if (attempt < 12) {
        state.autoOpenRetryTimer = setTimeout(() => maybeAutoOpenTheater(attempt + 1), 350);
      }
      return;
    }
    // Wait briefly so Antigravity's native ?tab= restoration settles before we open RP 剧场
    if (attempt === 0) {
      state.autoOpenRetryTimer = setTimeout(() => maybeAutoOpenTheater(1), 600);
      return;
    }
    if (hasVisibleTheaterIframe()) {
      state.autoOpenedConvId = cid;
      return;
    }
    state.autoOpenedConvId = cid;
    openPluginByLabel('RP 剧场', 'theater');
  }

  async function openPluginByLabel(label, kind) {
    closeSheet();
    setPhraseOpen(false);
    if (kind === 'theater' && hasVisibleTheaterIframe()) {
      setCollapsed(true);
      syncAuxOpenClass();
      updateDockActive(kind);
      return;
    }
    const toggleBtn = findAuxToggleButton();
    if (!isAuxOpen() && toggleBtn) {
      toggleBtn.click();
      await waitForCondition(
        () =>
          getVisibleAuxDrawer() ||
          document.querySelector('[data-testid="side-panel-new-tab-button"]') ||
          document.querySelector('[data-testid="new-tab-card-extensions"]'),
        1800,
      );
      await new Promise((r) => setTimeout(r, 140));
    }

    const auxRoot = getVisibleAuxDrawer() || document;
    const existingTab = [...auxRoot.querySelectorAll('.agy-aux-tab button, [role="tab"]')].find((el) => {
      const aria = (el.getAttribute('aria-label') || '').toLowerCase();
      if (aria.startsWith('close')) return false;
      const txt = `${el.getAttribute('title') || ''} ${el.innerText || ''}`;
      return txt.includes(label);
    });
    if (existingTab) {
      existingTab.click();
      setCollapsed(true);
      setTimeout(() => {
        syncAuxOpenClass();
        checkAutoMaximize();
      }, 250);
      setTimeout(() => {
        syncAuxOpenClass();
        schedulePluginThemeSync();
      }, 500);
      updateDockActive(kind);
      updateReadNavState();
      return;
    }

    if (!document.querySelector('[data-testid="new-tab-card-extensions"]')) {
      const addBtn = await waitForCondition(
        () =>
          (getVisibleAuxDrawer() || document).querySelector('[data-testid="side-panel-new-tab-button"]') ||
          [...(getVisibleAuxDrawer() || document).querySelectorAll('button')].find((b) => {
            const aria = (b.getAttribute('aria-label') || '').toLowerCase();
            return aria.includes('new tab') || aria.includes('add tab');
          }),
        1400,
      );
      if (addBtn) {
        addBtn.click();
      }
    }

    const extCard = await waitForCondition(() => document.querySelector('[data-testid="new-tab-card-extensions"]'), 1600);
    if (extCard) {
      extCard.click();
    }

    const selector = kind === 'theater' ? '[data-testid="plugins-submenu-mcp-app-item"]' : '[data-testid="plugins-submenu-item"]';
    const target = await waitForCondition(
      () => [...document.querySelectorAll(selector)].find((el) => (el.innerText || '').includes(label)),
      1600,
    );
    if (target) {
      target.click();
      setCollapsed(true);
      setTimeout(() => {
        syncAuxOpenClass();
        checkAutoMaximize();
      }, 400);
      setTimeout(() => {
        syncAuxOpenClass();
        schedulePluginThemeSync();
      }, 700);
      updateDockActive(kind);
      updateReadNavState();
    } else if (kind === 'companion') {
      location.href = `/__lan_go/sidecar/rp-companion?conversationId=${encodeURIComponent(currentConvId())}`;
    } else {
      toast(`未找到「${label}」，请从右上角侧边栏打开`);
    }
  }

  function updateDockActive(mode) {
    if (!els.dock) return;
    els.dock.querySelectorAll('.agy-pk-btn[data-mode]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.mode === mode);
    });
  }

  /* --------------------------------------------------------------------------
     Client-Side Image Compression & Upload
     -------------------------------------------------------------------------- */
  function loadImageViaElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => {} });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('图片解码失败'));
      };
      img.src = url;
    });
  }

  async function decodeImageSource(file) {
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(file);
        return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close?.() };
      } catch {
        /* fallback */
      }
    }
    return loadImageViaElement(file);
  }

  async function compressImage(file) {
    if (!file.type || !file.type.startsWith('image/')) throw new Error('请选择图片文件');
    if (file.size > MAX_RAW_FILE_BYTES) throw new Error('原图超过 25 MB 上限');
    if (file.type === 'image/gif' && file.size <= 10 * 1024 * 1024) {
      return { blob: file, mime: 'image/gif', name: file.name || 'image.gif' };
    }
    const img = await decodeImageSource(file);
    try {
      const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img.source, 0, 0, w, h);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
      if (!blob) throw new Error('图片压缩失败');
      return { blob, mime: 'image/jpeg', name: (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg' };
    } finally {
      img.close();
    }
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const originConvId = currentConvId();
    const statusEl = els.sheet?.querySelector('.agy-pk-upload-status');
    if (statusEl) statusEl.textContent = `正在压缩并上传 ${files.length} 张图片…`;
    toast(`正在上传 ${files.length} 张图片…`);

    let uploaded = 0;
    let inserted = 0;
    let switchedAway = false;
    for (const f of files.slice(0, 6)) {
      try {
        const { blob, mime, name } = await compressImage(f);
        const { res, data } = await fetchJsonWithTimeout(
          '/__lan_api/upload',
          {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'Content-Type': mime,
              'X-Agy-Lan-Request': '1',
              'X-Filename': encodeURIComponent(name).slice(0, 60),
            },
            body: blob,
          },
          30000,
        );
        if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        uploaded++;
        state.uploads.unshift(data);
        state.uploads = state.uploads.slice(0, 6);
        if (currentConvId() === originConvId) {
          if (appendToComposer(`@${data.path}`)) inserted++;
        } else {
          switchedAway = true;
        }
      } catch (err) {
        toast(`上传失败：${err.message || '未知错误'}`, 3000);
      }
    }

    renderUploads();
    if (statusEl) {
      statusEl.textContent = switchedAway
        ? `已上传 ${uploaded} 张（因已切换对话未自动填入，请点下方按钮填入或复制）`
        : inserted
          ? `已上传并自动填入输入框（${inserted} 张）`
          : uploaded
            ? '上传完成，可点下方按钮填入或复制路径'
            : '上传未完成，请重试';
    }
    if (inserted) toast(`已上传并填入 @路径（${inserted} 张）`);
    else if (switchedAway && uploaded) toast('已传好图片，请在控制中心手动填入');
  }

  /* --------------------------------------------------------------------------
     Health, Per-Conversation RunState, Mac Power & Clipboard API
     -------------------------------------------------------------------------- */
  async function apiGet(apiPath) {
    const { res, data } = await fetchJsonWithTimeout(
      apiPath,
      {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'X-Agy-Lan-Request': '1' },
      },
      6000,
    );
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }

  async function apiPost(apiPath, payload) {
    const { res, data } = await fetchJsonWithTimeout(
      apiPath,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Agy-Lan-Request': '1' },
        body: JSON.stringify(payload || {}),
      },
      8000,
    );
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }

  async function pollHealthAndStatus(includeStatus) {
    if (state.healthBusy) return;
    state.healthBusy = true;
    try {
      const { res: r, data: h } = await fetchJsonWithTimeout(
        '/__lan_health',
        { cache: 'no-store', credentials: 'same-origin' },
        5000,
      );
      if (!r.ok || !h) {
        setBanner('warn', '正在重新连接电脑端反重力…');
        return;
      }
      if (h.ready && META.generation && h.generation !== META.generation) {
        flushDraftNow();
        saveScrollBeforeReload();
        setBanner('ok', '电脑端已更新，正在刷新页面…');
        setTimeout(() => location.reload(), 450);
        return;
      }
      if (els.banner?.classList.contains('is-warn') || els.banner?.classList.contains('is-err')) {
        setBanner('ok', '已重新连接电脑');
      }

      if (includeStatus || state.sheetOpen || state.prefs.vibrateDone) {
        const { res: sr, data } = await fetchJsonWithTimeout(
          '/__lan_api/status',
          { cache: 'no-store', credentials: 'same-origin' },
          6000,
        );
        if (sr.ok && data?.ok) {
          state.statusData = data;
          recordCurrentConversation(data);
          handleRunStateTransition(data);
          renderResumeCard();
          maybeAutoOpenTheater();
          if (state.sheetOpen) renderSheetBody();
          renderEarCard();
        }
      }
    } catch {
      setBanner('warn', '与电脑连接中断，正在自动重连…');
    } finally {
      state.healthBusy = false;
    }
  }

  function recordCurrentConversation(data) {
    const cid = currentConvId();
    if (cid === 'home') return;
    const cur = (data?.conversations || []).find((c) => c.id === cid);
    if (cur) saveLastConv(cur);
  }

  function handleRunStateTransition(data) {
    const cid = currentConvId();
    const cur = (data?.conversations || []).find((c) => c.id === cid);
    if (!cur) return;
    const prev = state.prevRunStateByConv.get(cid);
    const nextState = cur.isRunning ? 'running' : cur.isDone ? 'done' : 'unknown';
    const isBusy = nextState === 'running' || hasActiveTheaterGenerating();
    els.dock?.querySelectorAll('.agy-pk-dot').forEach((dot) => {
      dot.classList.toggle('is-busy', isBusy);
      dot.classList.toggle('is-done', !isBusy && Boolean(state.statusData));
    });
    els.dock?.classList.toggle('is-busy', isBusy);
    if (prev === 'running' && nextState === 'done' && state.prefs.vibrateDone) {
      try {
        navigator.vibrate?.([70, 50, 110]);
      } catch {
        /* ignore */
      }
      toast('AI 已回复完成');
      const oldTitle = document.title;
      document.title = `✓ 已回复 · ${oldTitle.replace(/^✓ 已回复 · /, '')}`;
      setTimeout(() => {
        document.title = oldTitle.replace(/^✓ 已回复 · /, '');
      }, 4500);
    }
    if (nextState !== 'unknown') {
      state.prevRunStateByConv.set(cid, nextState);
    }
  }

  /* --------------------------------------------------------------------------
     UI Rendering Helpers
     -------------------------------------------------------------------------- */
  function fmtRem(sec) {
    if (!sec || sec <= 0) return '未开启（跟随 Mac 默认休眠）';
    const m = Math.ceil(sec / 60);
    return m >= 60 ? `防休眠生效中：约剩 ${Math.floor(m / 60)} 小时 ${m % 60} 分` : `防休眠生效中：约剩 ${m} 分钟`;
  }

  function spineColorForProject(name) {
    const n = String(name || '');
    if (n === '独立对话') return 'var(--pk-fg-3)';
    return 'var(--pk-accent)';
  }

  function fmtTimeShort(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function renderResumeCard() {
    if (!els.resume) return;
    const show = isMobileWidth() && !isInConversation() && !state.resumeDismissed && Boolean(state.lastConv?.id);
    els.resume.classList.toggle('is-visible', show);
    if (!show) return;
    const titleEl = els.resume.querySelector('.agy-pk-resume-title');
    const tagEl = els.resume.querySelector('.agy-pk-resume-tag');
    if (titleEl) titleEl.textContent = state.lastConv.title || '继续上次对话';
    if (tagEl) tagEl.textContent = `续读 · ${state.lastConv.projectName || '上次剧情'}`;
  }

  function renderPhraseTray() {
    if (!els.phraseTray) return;
    const tab = state.prefs.phraseTab || 'novel';
    els.phraseTray.querySelectorAll('.agy-pk-pt-tab').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.tab === tab);
    });
    const list = state.phrases[tab] || [];
    const wrap = els.phraseTray.querySelector('.agy-pk-pt-chips');
    if (!wrap) return;
    if (!list.length) {
      wrap.innerHTML = '<div class="agy-pk-hint">暂无短语，可在下方输入框添加</div>';
      return;
    }
    wrap.innerHTML = list
      .map(
        (txt, idx) => `<div class="agy-pk-phrase-chip" data-act="use-phrase" data-idx="${idx}">
          <span>${esc(txt)}</span>
          <button type="button" class="agy-pk-phrase-del" data-act="del-phrase" data-idx="${idx}" aria-label="删除短语">×</button>
        </div>`,
      )
      .join('');
  }

  function setPhraseOpen(open) {
    state.phraseOpen = Boolean(open);
    if (state.phraseOpen) {
      closeSheet();
      hideSelBar();
      setReadingDim(false);
      renderPhraseTray();
    }
    els.phraseTray?.classList.toggle('is-open', state.phraseOpen);
    els.dock?.querySelector('[data-act="toggle-phrases"]')?.classList.toggle('is-active', state.phraseOpen);
  }

  function renderBookmarks() {
    const list = els.sheet?.querySelector('.agy-pk-bookmark-list');
    if (!list) return;
    if (!state.bookmarks.length) {
      list.innerHTML = '<div class="agy-pk-hint">在对话里长按选中精彩对白，点浮条「存书摘」即可收进这里</div>';
      return;
    }
    list.innerHTML = state.bookmarks
      .slice(0, 20)
      .map(
        (bm, idx) => `<div class="agy-pk-bm-item">
          <div class="agy-pk-bm-text">${esc(bm.text)}</div>
          <div class="agy-pk-bm-meta">${esc(bm.convTitle)} · ${esc(fmtTimeShort(bm.at))}</div>
          <div class="agy-pk-bm-acts">
            <button type="button" class="agy-pk-mini-btn" data-act="bm-quote" data-idx="${idx}">引用</button>
            <button type="button" class="agy-pk-mini-btn" data-act="bm-copy" data-idx="${idx}">复制</button>
            <button type="button" class="agy-pk-mini-btn" data-act="bm-del" data-idx="${idx}">删除</button>
          </div>
        </div>`,
      )
      .join('');
  }

  function renderClipBox() {
    const box = els.sheet?.querySelector('.agy-pk-clip-box');
    if (!box) return;
    box.classList.toggle('is-open', Boolean(state.clipMode));
    if (!state.clipMode) return;
    const ta = box.querySelector('.agy-pk-clip-ta');
    const hint = box.querySelector('[data-clip-hint]');
    const confirmBtn = box.querySelector('[data-act="clip-confirm-write"]');
    const insertBtn = box.querySelector('[data-act="clip-insert"]');
    const copyBtn = box.querySelector('[data-act="clip-copy-phone"]');
    if (ta && ta.value !== state.clipText) ta.value = state.clipText;
    if (state.clipMode === 'read') {
      if (hint) {
        hint.textContent = state.clipText
          ? state.clipTruncated
            ? '已读取 Mac 剪贴板（超长已截断至 32 KB），可预览后填入或复制'
            : '已读取 Mac 剪贴板，可编辑后填入输入框'
          : 'Mac 剪贴板当前为空';
      }
      if (confirmBtn) confirmBtn.hidden = true;
      if (insertBtn) insertBtn.hidden = false;
      if (copyBtn) copyBtn.hidden = false;
    } else {
      if (hint) hint.textContent = '先在上方预览或粘贴文本，点击「确认写入 Mac」才会覆盖电脑剪贴板';
      if (confirmBtn) confirmBtn.hidden = false;
      if (insertBtn) insertBtn.hidden = true;
      if (copyBtn) copyBtn.hidden = true;
    }
  }

  function renderUploads() {
    const list = els.sheet?.querySelector('.agy-pk-upload-list');
    if (!list) return;
    if (!state.uploads.length) {
      list.innerHTML = '';
      return;
    }
    list.innerHTML = state.uploads
      .map(
        (u, idx) => `<div class="agy-pk-upload-item">
          <span title="${esc(u.path)}">${esc(u.filename)} · ${Math.round(u.size / 1024)} KB</span>
          <button type="button" class="agy-pk-mini-btn" data-act="insert-upload" data-idx="${idx}">填入</button>
          <button type="button" class="agy-pk-mini-btn" data-act="copy-upload" data-idx="${idx}">复制</button>
        </div>`,
      )
      .join('');
  }

  function renderConversationsGrouped() {
    const convEl = els.sheet?.querySelector('.agy-pk-conv-list');
    if (!convEl) return;
    const d = state.statusData;
    if (!d) {
      convEl.innerHTML = '<div class="agy-pk-hint">正在加载对话列表…</div>';
      return;
    }

    const cid = currentConvId();
    const q = state.searchQuery.trim().toLowerCase();
    const pinnedSet = new Set(state.prefs.pinnedConvs || []);
    const all = (d.conversations || []).filter((c) => {
      if (!q) return true;
      return (c.title || '').toLowerCase().includes(q) || (c.projectName || '').toLowerCase().includes(q);
    });

    if (!all.length) {
      convEl.innerHTML = `<div class="agy-pk-hint">${q ? '没有匹配的对话' : '暂无活跃对话'}</div>`;
      return;
    }

    const renderRow = (c) => {
      const pinned = pinnedSet.has(c.id);
      return `<div class="agy-pk-conv-row">
        <button type="button" class="agy-pk-conv-item ${c.id === cid ? 'is-current' : ''}" data-act="go-conv" data-cid="${esc(c.id)}" data-pid="${esc(c.projectId)}">
          <div class="agy-pk-conv-title">${esc(c.title)}</div>
          <div class="agy-pk-conv-meta">${esc(c.projectName)}</div>
          ${c.isRunning ? '<span class="agy-pk-run-pill is-running">运行中</span>' : ''}
        </button>
        <button type="button" class="agy-pk-pin-btn ${pinned ? 'is-pinned' : ''}" data-act="toggle-pin" data-cid="${esc(c.id)}" aria-label="${pinned ? '取消置顶' : '置顶对话'}">${pinned ? '★' : '☆'}</button>
      </div>`;
    };

    const pinnedList = all.filter((c) => pinnedSet.has(c.id));
    const rest = all.filter((c) => !pinnedSet.has(c.id));

    const groups = new Map();
    for (const c of rest) {
      const key = c.projectName || '独立对话';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }

    // Prioritize named story/project groups above "独立对话"
    const sortedGroups = [...groups.entries()].sort((a, b) => {
      if (a[0] === '独立对话' && b[0] !== '独立对话') return 1;
      if (b[0] === '独立对话' && a[0] !== '独立对话') return -1;
      return (b[1][0]?.lastModifiedTime || '').localeCompare(a[1][0]?.lastModifiedTime || '');
    });

    let html = '';
    if (pinnedList.length) {
      html += `<div class="agy-pk-proj-group">
        <div class="agy-pk-proj-hd"><span class="agy-pk-spine" style="background:var(--pk-accent)"></span><span>置顶对话</span><small>${pinnedList.length}</small></div>
        ${pinnedList.map(renderRow).join('')}
      </div>`;
    }

    for (const [projName, rows] of sortedGroups) {
      const spine = spineColorForProject(projName);
      html += `<div class="agy-pk-proj-group">
        <div class="agy-pk-proj-hd"><span class="agy-pk-spine" style="background:${spine}"></span><span>${esc(projName)}</span><small>${rows.length}</small></div>
        ${rows.slice(0, q ? 12 : 6).map(renderRow).join('')}
      </div>`;
    }

    convEl.innerHTML = html;
  }

  function renderSheetBody() {
    if (!els.sheet) return;
    const d = state.statusData;
    const badge = els.sheet.querySelector('.agy-pk-badge');
    if (badge) {
      badge.textContent = d ? `在线 · ${d.sidecars?.length || 0} 插件` : '同步中…';
      badge.classList.toggle('is-ok', Boolean(d));
      badge.classList.toggle('is-warn', !d);
    }

    // Theme cards & auto switch
    const resolvedTheme = resolveThemeKey(state.prefs.theme);
    const isAutoTheme = state.prefs.theme === 'auto';
    els.sheet.querySelectorAll('.agy-pk-theme-card').forEach((card) => {
      card.classList.toggle('is-active', card.dataset.theme === resolvedTheme);
    });
    els.sheet.querySelector('[data-act="toggle-auto-theme"]')?.classList.toggle('is-on', isAutoTheme);
    const themeHint = els.sheet.querySelector('[data-theme-hint]');
    if (themeHint) {
      themeHint.textContent = isAutoTheme
        ? `自动昼夜生效中（当前：${THEMES[resolvedTheme]?.name || resolvedTheme}；21 点后自动切炉火墨夜）`
        : `当前主题：${THEMES[resolvedTheme]?.name || resolvedTheme}`;
    }

    // Eyecare & typography & toggles
    const ecRange = els.sheet.querySelector('[data-act="eyecare"]');
    const ecVal = els.sheet.querySelector('[data-eyecare-val]');
    if (ecRange) {
      const ev = state.prefs.eyecare || 0;
      ecRange.value = String(ev);
      ecRange.style.setProperty('--agy-pk-fill', `${Math.round((ev / 45) * 100)}%`);
    }
    if (ecVal) ecVal.textContent = `${state.prefs.eyecare || 0}%`;

    const sizeRange = els.sheet.querySelector('[data-act="read-size"]');
    const sizeVal = els.sheet.querySelector('[data-size-val]');
    if (sizeRange) {
      const sz = state.prefs.readSize || 16;
      sizeRange.value = String(sz);
      sizeRange.style.setProperty('--agy-pk-fill', `${Math.round(((sz - 15) / 6) * 100)}%`);
    }
    if (sizeVal) sizeVal.textContent = `${state.prefs.readSize || 16}px`;

    els.sheet.querySelectorAll('[data-act="read-lh"]').forEach((b) => {
      b.classList.toggle('is-active', Number(b.dataset.lh) === Number(state.prefs.readLh));
    });
    els.sheet.querySelectorAll('[data-act="read-font"]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.font === state.prefs.readFont);
    });

    els.sheet.querySelector('[data-act="toggle-immersive"]')?.classList.toggle('is-on', Boolean(state.prefs.immersive));
    els.sheet.querySelector('[data-act="toggle-wakelock"]')?.classList.toggle('is-on', Boolean(state.prefs.wakeLock));
    els.sheet.querySelector('[data-act="toggle-vibrate"]')?.classList.toggle('is-on', Boolean(state.prefs.vibrateDone));
    els.sheet.querySelector('[data-act="toggle-automax"]')?.classList.toggle('is-on', Boolean(state.prefs.autoMaximize));
    els.sheet.querySelector('[data-act="toggle-auto-theater"]')?.classList.toggle('is-on', Boolean(state.prefs.autoOpenTheater));

    // Resume row inside sheet
    const resumeRow = els.sheet.querySelector('.agy-pk-resume-row');
    if (resumeRow) {
      const lc = state.lastConv;
      const showRow = Boolean(lc && lc.id && lc.id !== currentConvId());
      resumeRow.hidden = !showRow;
      if (showRow) {
        resumeRow.dataset.cid = lc.id;
        resumeRow.dataset.pid = lc.projectId || 'outside-of-project';
        const t = resumeRow.querySelector('strong');
        const m = resumeRow.querySelector('small');
        if (t) t.textContent = lc.title;
        if (m) m.textContent = lc.projectName;
      }
    }

    renderConversationsGrouped();
    renderBookmarks();

    // Mac Power Pill
    const powerPill = els.sheet.querySelector('.agy-pk-power-pill');
    if (powerPill) {
      const p = d?.macPower;
      powerPill.classList.remove('is-charging', 'is-low');
      if (p && p.known) {
        const icon = p.charging ? '⚡' : p.ac ? '🔌' : '🔋';
        const suffix = p.charging ? ' 充电中' : p.charged ? ' 已充满' : '';
        powerPill.textContent = `${icon} Mac ${p.percent}%${suffix}`;
        if (p.charging || p.ac) powerPill.classList.add('is-charging');
        else if (p.percent <= 20) powerPill.classList.add('is-low');
      } else {
        powerPill.textContent = '🔋 Mac 电量未知';
      }
    }

    // Caffeinate
    const cafHint = els.sheet.querySelector('[data-caf-hint]');
    if (cafHint && d) cafHint.textContent = fmtRem(d.caffeinate?.remainingSec || 0);
    const cafActive = Boolean(d?.caffeinate?.active);
    els.sheet.querySelectorAll('[data-act="caf"]').forEach((btn) => {
      const m = Number(btn.dataset.min);
      btn.classList.toggle('is-active', (!cafActive && m === 0) || (cafActive && m > 0 && Math.abs((d.caffeinate.remainingSec || 0) - m * 60) < 1800));
    });

    renderClipBox();
    renderUploads();

    // Plugins
    const plugEl = els.sheet.querySelector('.agy-pk-plugin-list');
    if (plugEl && d) {
      plugEl.innerHTML = (d.sidecars || [])
        .map(
          (s) => `<div class="agy-pk-plugin-item">
            <div>
              <div class="agy-pk-plugin-name">${esc(s.displayName)}</div>
              <div class="agy-pk-plugin-meta">端口 ${s.port} · ${s.status === 'SIDECAR_STATUS_RUNNING' ? '运行正常' : esc(s.status)}</div>
            </div>
            <button type="button" class="agy-pk-mini-btn" data-act="open-sidecar-full" data-slug="${esc(s.slug)}">全屏</button>
            <button type="button" class="agy-pk-mini-btn" data-act="restart-sidecar" data-id="${esc(s.sidecarId)}">重启</button>
          </div>`,
        )
        .join('');
    }

    const escLink = els.sheet.querySelector('[data-act="escape-kit"]');
    if (escLink) escLink.setAttribute('href', buildEscapeKitUrl());
  }

  function openSheet(focusUpload = false) {
    state.sheetOpen = true;
    setPhraseOpen(false);
    hideSelBar();
    setReadingDim(false);
    els.sheet?.classList.add('is-open');
    pollHealthAndStatus(true);
    renderSheetBody();
    if (focusUpload) {
      setTimeout(() => {
        els.sheet?.querySelector('.agy-pk-upload-box')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
    }
  }

  function closeSheet() {
    state.sheetOpen = false;
    els.sheet?.classList.remove('is-open');
  }

  function hasActiveTheaterGenerating() {
    let busy = false;
    for (const [src, gen] of Array.from(state.theaterGeneratingBySource.entries())) {
      try {
        if (!src || src.closed || !isFromTheaterWindow(src)) {
          state.theaterGeneratingBySource.delete(src);
          continue;
        }
        if (gen) busy = true;
      } catch {
        state.theaterGeneratingBySource.delete(src);
      }
    }
    return busy;
  }

  function findVisibleTheaterSource() {
    for (const fr of document.querySelectorAll('iframe')) {
      try {
        if (!fr.isConnected || !fr.contentWindow) continue;
        const r = fr.getBoundingClientRect();
        if (r.width < 40 || r.height < 40) continue;
        if (theaterSources.has(fr.contentWindow)) return fr.contentWindow;
      } catch {}
    }
    for (const src of Array.from(theaterSources)) {
      try {
        if (src && !src.closed && isFromTheaterWindow(src)) return src;
      } catch {}
    }
    return null;
  }

  function applyEarPosition() {
    const pct = Math.max(16, Math.min(76, Number(state.prefs.earTopPct) || 56));
    document.documentElement.style.setProperty('--agy-pk-ear-top', `${pct}vh`);
  }

  function syncEarDots() {
    const busy = Boolean(hasActiveTheaterGenerating() || els.dock?.classList.contains('is-busy'));
    const ok = Boolean(state.statusData);
    els.dock?.querySelectorAll('.agy-pk-dot').forEach((dot) => {
      dot.classList.toggle('is-busy', busy);
      dot.classList.toggle('is-done', !busy && ok);
    });
  }

  function renderEarCard() {
    const card = els.dock?.querySelector('.agy-pk-ear-card');
    if (!card) return;
    const d = state.statusData;
    const powerEl = card.querySelector('[data-ec-power]');
    if (powerEl) {
      const p = d?.macPower;
      powerEl.classList.remove('is-charging', 'is-low');
      if (p && p.known) {
        const icon = p.charging ? '⚡' : p.ac ? '🔌' : '🔋';
        powerEl.textContent = `${icon} Mac ${p.percent}%${p.charging ? ' 充电' : ''}`;
        if (p.charging || p.ac) powerEl.classList.add('is-charging');
        else if (p.percent <= 20) powerEl.classList.add('is-low');
      } else {
        powerEl.textContent = d ? '● 已连接电脑' : '○ 同步中…';
      }
    }
    const ec = Number(state.prefs.eyecare) || 0;
    const ecTile = card.querySelector('[data-act="ear-eyecare"]');
    if (ecTile) {
      ecTile.classList.toggle('is-on', ec > 0);
      const sub = ecTile.querySelector('.agy-pk-ec-sub');
      if (sub) sub.textContent = ec >= 30 ? `深夜 ${ec}%` : ec > 0 ? `柔暖 ${ec}%` : '已关闭';
    }
    const wlTile = card.querySelector('[data-act="ear-wakelock"]');
    if (wlTile) {
      const on = Boolean(state.prefs.wakeLock);
      wlTile.classList.toggle('is-on', on);
      const sub = wlTile.querySelector('.agy-pk-ec-sub');
      if (sub) sub.textContent = on ? '已常亮' : '防熄屏';
    }
    const cafTile = card.querySelector('[data-act="ear-caf"]');
    if (cafTile) {
      const active = Boolean(d?.caffeinate?.active);
      const mins = Math.ceil((d?.caffeinate?.remainingSec || 0) / 60);
      cafTile.classList.toggle('is-on', active);
      const sub = cafTile.querySelector('.agy-pk-ec-sub');
      if (sub) sub.textContent = active ? `剩 ${mins} 分` : '点开 1h';
    }
    const vibTile = card.querySelector('[data-act="ear-vibrate"]');
    if (vibTile) {
      const on = Boolean(state.prefs.vibrateDone);
      vibTile.classList.toggle('is-on', on);
      const sub = vibTile.querySelector('.agy-pk-ec-sub');
      if (sub) sub.textContent = on ? '已开启' : '已关闭';
    }
    const inTheater = hasVisibleTheaterIframe();
    const navPrimary = card.querySelector('[data-ec-nav="primary"]');
    const navSecondary = card.querySelector('[data-ec-nav="secondary"]');
    if (navPrimary) {
      if (inTheater) {
        navPrimary.dataset.act = 'go-chat';
        navPrimary.textContent = '原对话';
        navPrimary.title = '退回反重力原生对话界面';
        navPrimary.classList.remove('is-active');
      } else {
        navPrimary.dataset.act = 'go-theater';
        navPrimary.textContent = '回剧场';
        navPrimary.title = '一键切回 RP 剧场';
        navPrimary.classList.add('is-active');
      }
    }
    if (navSecondary) {
      if (inTheater) {
        navSecondary.dataset.act = 'go-companion';
        navSecondary.textContent = '伴侣';
        navSecondary.title = '打开 RP 伴侣信息面板';
      } else {
        navSecondary.dataset.act = 'go-chat';
        navSecondary.textContent = '原对话';
        navSecondary.title = '退回反重力原生对话界面';
      }
    }
    syncEarDots();
  }

  function setDisguise(open) {
    state.disguiseOpen = Boolean(open);
    if (state.disguiseOpen) {
      setCollapsed(true);
      closeSheet();
      setPhraseOpen(false);
    }
    els.disguise?.classList.toggle('is-open', state.disguiseOpen);
    if (state.disguiseOpen) {
      const dateEl = els.disguise?.querySelector('.agy-pk-dg-date');
      if (dateEl) {
        const now = new Date();
        dateEl.textContent = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      }
    }
  }

  function setCollapsed(collapsed) {
    state.prefs.collapsed = Boolean(collapsed);
    savePrefs();
    els.dock?.classList.toggle('is-collapsed', state.prefs.collapsed);
    if (state.prefs.collapsed) setPhraseOpen(false);
    else {
      renderEarCard();
      pollHealthAndStatus(true);
    }
  }

  /* --------------------------------------------------------------------------
     Mount All Floating UI Elements
     -------------------------------------------------------------------------- */
  function mountUi() {
    if (document.getElementById('agy-pk-dock')) return;

    const banner = document.createElement('div');
    banner.id = 'agy-pk-banner';
    banner.setAttribute('role', 'status');

    const eyecare = document.createElement('div');
    eyecare.id = 'agy-pk-eyecare';
    eyecare.setAttribute('aria-hidden', 'true');

    const toastEl = document.createElement('div');
    toastEl.id = 'agy-pk-toast';
    toastEl.setAttribute('role', 'status');

    const immersiveExit = document.createElement('button');
    immersiveExit.id = 'agy-pk-immersive-exit';
    immersiveExit.type = 'button';
    immersiveExit.textContent = '退出沉浸';
    immersiveExit.addEventListener('click', () => {
      state.prefs.immersive = false;
      savePrefs();
      applyImmersive();
      renderSheetBody();
      toast('已退出沉浸阅读');
    });

    const resume = document.createElement('div');
    resume.id = 'agy-pk-resume';
    resume.innerHTML = `
      <button type="button" class="agy-pk-resume-btn" data-act="resume-last">
        <span class="agy-pk-resume-tag">继续上次</span>
        <span class="agy-pk-resume-title">读取中…</span>
      </button>
      <button type="button" class="agy-pk-resume-x" data-act="dismiss-resume" aria-label="收起">×</button>
    `;

    const readnav = document.createElement('div');
    readnav.id = 'agy-pk-readnav';
    readnav.setAttribute('aria-label', '阅读位置导航');
    readnav.innerHTML = `
      <button type="button" class="agy-pk-nav-btn" data-act="nav-prev" aria-label="上一条回复" title="上一条回复">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg>
      </button>
      <button type="button" class="agy-pk-nav-btn" data-act="nav-bottom" aria-label="回到底部" title="回到底部">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/><path d="M6 19h12"/></svg>
      </button>
      <button type="button" class="agy-pk-nav-btn is-disabled" data-act="nav-back" aria-label="返回刚才位置" title="返回刚才位置">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>
      </button>
    `;

    const phraseTray = document.createElement('div');
    phraseTray.id = 'agy-pk-phrase-tray';
    phraseTray.innerHTML = `
      <div class="agy-pk-pt-hd">
        <div class="agy-pk-pt-tabs">
          ${PHRASE_TABS.map((t) => `<button type="button" class="agy-pk-pt-tab" data-act="phrase-tab" data-tab="${t.key}">${t.label}</button>`).join('')}
        </div>
        <button type="button" class="agy-pk-icon-btn" data-act="close-phrases" aria-label="关闭短语">×</button>
      </div>
      <div class="agy-pk-pt-chips"></div>
      <form class="agy-pk-pt-add" data-act="add-phrase-form">
        <input type="text" maxlength="160" placeholder="添加自定义常用短语（点一下填入，不自动发送）" autocomplete="off">
        <button type="submit" class="agy-pk-mini-btn">添加</button>
      </form>
    `;

    const selbar = document.createElement('div');
    selbar.id = 'agy-pk-selbar';
    selbar.setAttribute('role', 'toolbar');
    selbar.innerHTML = `
      <button type="button" class="agy-pk-sel-btn" data-act="sel-quote">引用回复</button>
      <button type="button" class="agy-pk-sel-btn" data-act="sel-copy">复制</button>
      <button type="button" class="agy-pk-sel-btn" data-act="sel-bookmark">存书摘</button>
      <button type="button" class="agy-pk-sel-btn" data-act="sel-close" aria-label="关闭">×</button>
    `;

    const dock = document.createElement('div');
    dock.id = 'agy-pk-dock';
    if (state.prefs.collapsed) dock.classList.add('is-collapsed');
    dock.innerHTML = `
      <button type="button" class="agy-pk-fab" data-act="expand-dock" aria-label="展开手机快捷栏">
        <span class="agy-pk-dot"></span>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/></svg>
        <span class="agy-pk-ear-pill" aria-hidden="true">
          <span class="agy-pk-dot"></span>
          <span class="agy-pk-ear-chev"><svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg></span>
        </span>
      </button>
      <div class="agy-pk-ear-backdrop" data-act="collapse-dock" aria-hidden="true"></div>
      <div class="agy-pk-ear-card" role="dialog" aria-label="剧场跨端快捷卡">
        <div class="agy-pk-ec-hd">
          <span class="agy-pk-ec-power" data-ec-power>● 同步中…</span>
          <div class="agy-pk-ec-hd-ops">
            <button type="button" class="agy-pk-ec-mini" data-act="ear-reload" aria-label="刷新页面" title="刷新重连">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 4v5h-5"/></svg>
            </button>
            <button type="button" class="agy-pk-ec-mini" data-act="collapse-dock" aria-label="收起快捷卡">×</button>
          </div>
        </div>
        <div class="agy-pk-ec-grid">
          <button type="button" class="agy-pk-ec-tile" data-act="ear-disguise" title="一键切换为工作备忘录伪装页（长按小耳翼也可秒切）">
            <span class="agy-pk-ec-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 7v6c0 5 3.4 7.7 8 9 4.6-1.3 8-4 8-9V7z"/><path d="M9.5 12.2 11.2 14l3.8-4"/></svg></span>
            <span class="agy-pk-ec-lbl">防社死</span>
            <span class="agy-pk-ec-sub">一键伪装</span>
          </button>
          <button type="button" class="agy-pk-ec-tile" data-act="ear-mac-clip" title="读取 Mac 剪贴板并直接填入剧场输入框">
            <span class="agy-pk-ec-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11v6m-3-3h6"/></svg></span>
            <span class="agy-pk-ec-lbl">Mac剪贴板</span>
            <span class="agy-pk-ec-sub">直填剧场</span>
          </button>
          <button type="button" class="agy-pk-ec-tile" data-act="ear-eyecare" title="循环切换暖色护眼滤镜：关闭 / 柔暖20% / 深夜35%">
            <span class="agy-pk-ec-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/></svg></span>
            <span class="agy-pk-ec-lbl">暖色护眼</span>
            <span class="agy-pk-ec-sub">已关闭</span>
          </button>
          <button type="button" class="agy-pk-ec-tile" data-act="ear-wakelock" title="切换手机阅读常亮防自动熄屏">
            <span class="agy-pk-ec-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"/></svg></span>
            <span class="agy-pk-ec-lbl">屏幕常亮</span>
            <span class="agy-pk-ec-sub">防熄屏</span>
          </button>
          <button type="button" class="agy-pk-ec-tile" data-act="ear-caf" title="一键开/关 Mac 防休眠 1 小时，防远程断连">
            <span class="agy-pk-ec-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg></span>
            <span class="agy-pk-ec-lbl">Mac防休眠</span>
            <span class="agy-pk-ec-sub">点开 1h</span>
          </button>
          <button type="button" class="agy-pk-ec-tile" data-act="ear-vibrate" title="切换 AI 生成完成短震提醒">
            <span class="agy-pk-ec-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg></span>
            <span class="agy-pk-ec-lbl">写完轻震</span>
            <span class="agy-pk-ec-sub">已开启</span>
          </button>
        </div>
        <div class="agy-pk-ec-nav">
          <button type="button" class="agy-pk-ec-nbtn" data-ec-nav="primary" data-act="go-chat">原对话</button>
          <button type="button" class="agy-pk-ec-nbtn" data-ec-nav="secondary" data-act="go-companion">伴侣</button>
          <button type="button" class="agy-pk-ec-nbtn" data-act="ear-bookshelf">换局</button>
          <button type="button" class="agy-pk-ec-nbtn" data-act="open-sheet">控制</button>
        </div>
      </div>
      <div class="agy-pk-pill" role="toolbar" aria-label="手机快捷导航">
        <button type="button" class="agy-pk-btn" data-mode="chat" data-act="go-chat">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          <span>原对话</span>
        </button>
        <button type="button" class="agy-pk-btn" data-mode="companion" data-act="go-companion">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
          <span>伴侣</span>
        </button>
        <button type="button" class="agy-pk-btn" data-mode="theater" data-act="go-theater">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10h.01M16 10h.01M9 15c1.5 1 4.5 1 6 0"/></svg>
          <span>剧场</span>
        </button>
        <button type="button" class="agy-pk-btn" data-act="toggle-phrases">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>
          <span>短语</span>
        </button>
        <button type="button" class="agy-pk-btn" data-act="pick-photo">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m21 15-5-5L5 19"/></svg>
          <span>传图</span>
        </button>
        <button type="button" class="agy-pk-btn" data-act="open-sheet">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2" fill="currentColor"/><circle cx="15" cy="12" r="2" fill="currentColor"/><circle cx="10" cy="18" r="2" fill="currentColor"/></svg>
          <span>控制</span>
        </button>
        <button type="button" class="agy-pk-close-pill" data-act="collapse-dock" aria-label="收起快捷栏">×</button>
      </div>
    `;

    const themeCardsHtml = [
      { key: 'morning', label: '晨雾宣纸' },
      { key: 'sunset', label: '暮橘茶歇' },
      { key: 'hearth', label: '炉火墨夜' },
      { key: 'bamboo', label: '竹青书页' },
      { key: 'native', label: '原版' },
    ]
      .map(
        (t) => `<button type="button" class="agy-pk-theme-card" data-act="set-theme" data-theme="${t.key}">
          <span class="agy-pk-swatch"></span>
          <span class="agy-pk-theme-name">${t.label}</span>
        </button>`,
      )
      .join('');

    const sheet = document.createElement('div');
    sheet.id = 'agy-pk-sheet';
    sheet.innerHTML = `
      <div class="agy-pk-backdrop" data-act="close-sheet"></div>
      <div class="agy-pk-panel" role="dialog" aria-modal="true" aria-label="反重力手机控制台">
        <div class="agy-pk-handle"></div>
        <div class="agy-pk-sheet-hd">
          <div style="display:flex;align-items:center;gap:8px;min-width:0">
            <span class="agy-pk-sheet-title">反重力 · 手机控制中心</span>
            <span class="agy-pk-badge is-warn">同步中…</span>
          </div>
          <button type="button" class="agy-pk-icon-btn" data-act="close-sheet" aria-label="关闭">×</button>
        </div>

        <div class="agy-pk-card">
          <div class="agy-pk-card-hd"><span>主题皮肤与护眼</span></div>
          <div class="agy-pk-theme-grid">${themeCardsHtml}</div>
          <div class="agy-pk-hint" data-theme-hint></div>
          <div class="agy-pk-row" style="margin-top:6px">
            <span class="agy-pk-label">按时段自动昼夜（21点切墨夜）</span>
            <button type="button" class="agy-pk-switch" data-act="toggle-auto-theme" aria-label="切换自动昼夜"></button>
          </div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">夜间暖色护眼滤镜</span>
            <input type="range" class="agy-pk-range" min="0" max="45" step="5" value="0" data-act="eyecare">
            <span class="agy-pk-val" data-eyecare-val>0%</span>
          </div>
        </div>

        <div class="agy-pk-card">
          <div class="agy-pk-card-hd"><span>沉浸阅读与排版（仅作用于正文）</span></div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">正文字号</span>
            <input type="range" class="agy-pk-range" min="15" max="21" step="1" value="16" data-act="read-size">
            <span class="agy-pk-val" data-size-val>16px</span>
          </div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">正文行距</span>
            <div class="agy-pk-seg">
              <button type="button" class="agy-pk-seg-btn" data-act="read-lh" data-lh="1.6">紧凑</button>
              <button type="button" class="agy-pk-seg-btn" data-act="read-lh" data-lh="1.85">舒适</button>
              <button type="button" class="agy-pk-seg-btn" data-act="read-lh" data-lh="2.05">宽松</button>
            </div>
          </div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">正文字体</span>
            <div class="agy-pk-seg">
              <button type="button" class="agy-pk-seg-btn" data-act="read-font" data-font="sans">清朗</button>
              <button type="button" class="agy-pk-seg-btn" data-act="read-font" data-font="serif">书卷宋体</button>
            </div>
          </div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">沉浸阅读（隐藏顶部栏）</span>
            <button type="button" class="agy-pk-switch" data-act="toggle-immersive" aria-label="切换沉浸阅读"></button>
          </div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">阅读防自动熄屏</span>
            <button type="button" class="agy-pk-switch" data-act="toggle-wakelock" aria-label="切换防熄屏"></button>
          </div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">AI 回复完成轻震提醒</span>
            <button type="button" class="agy-pk-switch" data-act="toggle-vibrate" aria-label="切换震动提醒"></button>
          </div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">插件铺满全屏（隐藏外层顶栏）</span>
            <button type="button" class="agy-pk-switch" data-act="toggle-automax" aria-label="切换插件铺满全屏"></button>
          </div>
          <div class="agy-pk-row">
            <span class="agy-pk-label">进入小说对话自动打开 RP 剧场</span>
            <button type="button" class="agy-pk-switch" data-act="toggle-auto-theater" aria-label="切换进小说自动开剧场"></button>
          </div>
        </div>

        <div class="agy-pk-card">
          <div class="agy-pk-card-hd"><span>项目书架与快速切换</span></div>
          <button type="button" class="agy-pk-resume-row" data-act="go-conv" hidden>
            <span>继续上次：</span><strong></strong><small></small>
          </button>
          <input type="search" class="agy-pk-search" data-act="search-conv" placeholder="搜索项目或对话标题…" autocomplete="off">
          <div class="agy-pk-conv-list"><div class="agy-pk-hint">正在加载对话列表…</div></div>
        </div>

        <div class="agy-pk-card">
          <div class="agy-pk-card-hd"><span>书摘本（长按选文收藏）</span></div>
          <div class="agy-pk-bookmark-list"></div>
        </div>

        <div class="agy-pk-card">
          <div class="agy-pk-card-hd">
            <span>Mac 互联（防休眠 & 双向剪贴板）</span>
            <span class="agy-pk-power-pill">🔋 读取中…</span>
          </div>
          <div class="agy-pk-seg">
            <button type="button" class="agy-pk-seg-btn" data-act="caf" data-min="0">关闭</button>
            <button type="button" class="agy-pk-seg-btn" data-act="caf" data-min="30">30分</button>
            <button type="button" class="agy-pk-seg-btn" data-act="caf" data-min="60">1小时</button>
            <button type="button" class="agy-pk-seg-btn" data-act="caf" data-min="120">2小时</button>
          </div>
          <div class="agy-pk-hint" data-caf-hint>未开启</div>
          <div class="agy-pk-clip-bar">
            <button type="button" class="agy-pk-mini-btn" data-act="clip-read-mac">读取 Mac 剪贴板</button>
            <button type="button" class="agy-pk-mini-btn" data-act="clip-open-write">发送文字到 Mac</button>
          </div>
          <div class="agy-pk-clip-box">
            <textarea class="agy-pk-clip-ta" rows="3" placeholder="在这里预览、编辑或粘贴要互传的纯文本…"></textarea>
            <div class="agy-pk-hint" data-clip-hint></div>
            <div class="agy-pk-clip-acts">
              <button type="button" class="agy-pk-mini-btn is-primary" data-act="clip-insert">填入输入框</button>
              <button type="button" class="agy-pk-mini-btn" data-act="clip-copy-phone">复制到手机</button>
              <button type="button" class="agy-pk-mini-btn is-primary" data-act="clip-confirm-write" hidden>确认写入 Mac</button>
              <button type="button" class="agy-pk-mini-btn" data-act="clip-close">收起</button>
            </div>
          </div>
        </div>

        <div class="agy-pk-card">
          <div class="agy-pk-card-hd"><span>手机相册压缩直传电脑 AI</span></div>
          <button type="button" class="agy-pk-upload-box" data-act="pick-photo">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            <div>点击拍照或选相册图片（自动压缩至 2048px）</div>
            <div class="agy-pk-upload-status">传完自动往输入框填入 @文件路径</div>
          </button>
          <div class="agy-pk-upload-list"></div>
        </div>

        <div class="agy-pk-card">
          <div class="agy-pk-card-hd"><span>侧边栏插件状态</span></div>
          <div class="agy-pk-plugin-list"><div class="agy-pk-hint">正在加载…</div></div>
        </div>

        <div class="agy-pk-footer-actions">
          <button type="button" class="agy-pk-mini-btn" data-act="reload-page">刷新页面</button>
          <a class="agy-pk-link" data-act="escape-kit" href="${esc(buildEscapeKitUrl())}">临时关闭手机增强（?kit=0）</a>
        </div>
      </div>
    `;

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.multiple = true;
    fileInput.style.display = 'none';
    fileInput.addEventListener('change', () => {
      handleFiles(fileInput.files);
      fileInput.value = '';
    });

    const disguise = document.createElement('div');
    disguise.id = 'agy-pk-disguise';
    disguise.setAttribute('role', 'dialog');
    disguise.setAttribute('aria-modal', 'true');
    disguise.setAttribute('aria-label', '工作备忘录');
    disguise.innerHTML = `
      <div class="agy-pk-dg-hd">
        <h1 class="agy-pk-dg-title">Q4 网关延迟与缓存命中排查</h1>
        <time class="agy-pk-dg-date"></time>
        <small class="agy-pk-dg-hint">双击顶栏恢复</small>
      </div>
      <ul class="agy-pk-dg-list">
        <li class="agy-pk-dg-sec">高优跟进项</li>
        <li class="is-done"><strong>确认连接池 Keep-Alive 复用率</strong><p>压测显示上游 <code>keepAliveTimeout=60s</code> 下建连耗时已收敛到 12ms 内。</p></li>
        <li><strong>核对长文本分段缓存边界</strong><p>检查 <code>cache_control</code> 断点是否被动态系统时间戳击穿，预计下周二前合入单测。</p></li>
        <li><strong>移动端弱网重连退避策略</strong><ul><li>首轮断连 1.2s 内快速重试，避免切换 Wi-Fi / 5G 时误报离线。</li><li>静态资源继续走 ETag 强校验，缩略图按视口宽度按需下发。</li></ul></li>
        <li class="agy-pk-dg-sec">本周例会备忘</li>
        <li class="is-done">同步数据归档脚本的跨进程文件锁超时阈值（调整为 2500ms）。</li>
        <li>整理灰度放量观测指标：P95 延迟、首包耗时与内存常驻水位。</li>
      </ul>
    `;

    document.body.append(banner, eyecare, immersiveExit, resume, readnav, phraseTray, selbar, dock, sheet, disguise, toastEl, fileInput);
    els = { banner, eyecare, immersiveExit, resume, readnav, phraseTray, selbar, dock, sheet, disguise, toast: toastEl, fileInput };
    applyEarPosition();
    renderEarCard();

    let lastDgTap = 0;
    disguise.querySelector('.agy-pk-dg-hd')?.addEventListener('click', () => {
      const now = Date.now();
      if (now - lastDgTap < 480) {
        lastDgTap = 0;
        setDisguise(false);
      } else {
        lastDgTap = now;
      }
    });

    // Draggable vertical docking + inward swipe + 360ms long-press disguise on Side Ear Tab
    const fabBtn = dock.querySelector('.agy-pk-fab');
    let earSuppressClickUntil = 0;
    if (fabBtn) {
      let drag = null;
      let holdTimer = 0;
      const clearHold = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; } };
      fabBtn.addEventListener('pointerdown', (ev) => {
        if (!document.body?.classList.contains('agy-pk-aux-open') || !dock.classList.contains('is-collapsed')) return;
        if (ev.button && ev.button !== 0) return;
        drag = { id: ev.pointerId, startX: ev.clientX, startY: ev.clientY, dragging: false, swiped: false, pct: state.prefs.earTopPct || 56 };
        try { fabBtn.setPointerCapture(ev.pointerId); } catch {}
        clearHold();
        holdTimer = setTimeout(() => {
          if (drag && !drag.dragging && !drag.swiped) {
            earSuppressClickUntil = Date.now() + 500;
            drag = null;
            try { navigator.vibrate?.(25); } catch {}
            setDisguise(true);
          }
        }, 380);
      });
      fabBtn.addEventListener('pointermove', (ev) => {
        if (!drag || ev.pointerId !== drag.id) return;
        const dx = ev.clientX - drag.startX;
        const dy = ev.clientY - drag.startY;
        if (!drag.dragging && !drag.swiped) {
          if (dx < -22 && Math.abs(dx) > Math.abs(dy) * 1.15) {
            clearHold();
            drag.swiped = true;
            earSuppressClickUntil = Date.now() + 450;
            setCollapsed(false);
            return;
          }
          if (Math.abs(dy) > 10) {
            clearHold();
            drag.dragging = true;
            dock.classList.add('is-dragging');
          }
        }
        if (drag.dragging) {
          const vh = Math.max(320, window.innerHeight || 780);
          drag.pct = Math.max(16, Math.min(76, Math.round((ev.clientY / vh) * 100)));
          document.documentElement.style.setProperty('--agy-pk-ear-top', `${drag.pct}vh`);
        }
      });
      const finishEarGesture = (ev) => {
        clearHold();
        if (!drag || (ev && ev.pointerId !== undefined && ev.pointerId !== drag.id)) return;
        const wasDragging = drag.dragging;
        const finalPct = drag.pct;
        drag = null;
        dock.classList.remove('is-dragging');
        if (wasDragging) {
          earSuppressClickUntil = Date.now() + 400;
          state.prefs.earTopPct = finalPct;
          savePrefs();
          toast(`小耳翼已停靠在 ${finalPct}% 高度`, 1600);
        }
      };
      fabBtn.addEventListener('pointerup', finishEarGesture);
      fabBtn.addEventListener('pointercancel', finishEarGesture);
    }

    /* --- Event Listeners --- */
    resume.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      if (btn.dataset.act === 'dismiss-resume') {
        state.resumeDismissed = true;
        renderResumeCard();
      } else if (btn.dataset.act === 'resume-last' && state.lastConv?.id) {
        flushDraftNow();
        const pid = state.lastConv.projectId || 'outside-of-project';
        location.href = `/c/${encodeURIComponent(state.lastConv.id)}?project=${encodeURIComponent(pid)}&useWebSocket=true`;
      }
    });

    readnav.addEventListener('click', (ev) => {
      setReadingDim(false);
      const btn = ev.target.closest('[data-act]');
      if (!btn || btn.classList.contains('is-disabled')) return;
      if (btn.dataset.act === 'nav-prev') jumpToPrevBlock();
      else if (btn.dataset.act === 'nav-bottom') jumpToBottom();
      else if (btn.dataset.act === 'nav-back') jumpBackPosition();
    });

    phraseTray.addEventListener('click', async (ev) => {
      const del = ev.target.closest('[data-act="del-phrase"]');
      if (del) {
        ev.stopPropagation();
        const tab = state.prefs.phraseTab || 'novel';
        const idx = Number(del.dataset.idx);
        if (Array.isArray(state.phrases[tab]) && idx >= 0 && idx < state.phrases[tab].length) {
          state.phrases[tab].splice(idx, 1);
          savePhrases();
          renderPhraseTray();
          toast('已删除短语');
        }
        return;
      }
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'close-phrases') return setPhraseOpen(false);
      if (act === 'phrase-tab') {
        state.prefs.phraseTab = btn.dataset.tab;
        savePrefs();
        renderPhraseTray();
        return;
      }
      if (act === 'use-phrase') {
        const tab = state.prefs.phraseTab || 'novel';
        const txt = state.phrases[tab]?.[Number(btn.dataset.idx)];
        if (!txt) return;
        const ok = appendToComposer(txt, true);
        if (ok) {
          setPhraseOpen(false);
          toast('已填入输入框');
        } else {
          const copied = await copyTextSafe(txt);
          setPhraseOpen(false);
          toast(copied ? '当前页无输入框，已复制到剪贴板' : '未找到输入框');
        }
      }
    });

    phraseTray.querySelector('form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const inp = ev.target.querySelector('input');
      const val = String(inp?.value || '').trim();
      if (!val) return;
      const tab = state.prefs.phraseTab || 'novel';
      if (!Array.isArray(state.phrases[tab])) state.phrases[tab] = [];
      if (state.phrases[tab].length >= MAX_PHRASES_PER_GROUP) {
        return toast(`该分组最多存 ${MAX_PHRASES_PER_GROUP} 条短语`);
      }
      if (!state.phrases[tab].includes(val)) {
        state.phrases[tab].push(val);
        savePhrases();
      }
      inp.value = '';
      renderPhraseTray();
      toast('已添加常用短语');
    });

    selbar.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('[data-act]')) {
        state.lockedSelectionText = state.selectedText || String(window.getSelection?.()?.toString() || '').trim();
        ev.preventDefault();
      }
    });

    selbar.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const txt = state.lockedSelectionText || state.selectedText;
      state.lockedSelectionText = '';
      if (act === 'sel-close') {
        window.getSelection?.()?.removeAllRanges?.();
        return hideSelBar();
      }
      if (!txt) return hideSelBar();
      if (act === 'sel-quote') {
        const ok = quoteIntoComposer(txt);
        window.getSelection?.()?.removeAllRanges?.();
        hideSelBar();
        toast(ok ? '已引用到输入框' : '未找到输入框，请切回对话');
      } else if (act === 'sel-copy') {
        const ok = await copyTextSafe(txt);
        window.getSelection?.()?.removeAllRanges?.();
        hideSelBar();
        toast(ok ? '已复制选中文本' : '复制失败');
      } else if (act === 'sel-bookmark') {
        addBookmark(txt);
        window.getSelection?.()?.removeAllRanges?.();
        hideSelBar();
        toast('已收进「书摘本」');
      }
    });

    dock.addEventListener('click', async (ev) => {
      setReadingDim(false);
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'expand-dock') {
        if (Date.now() < earSuppressClickUntil) return;
        setCollapsed(false);
      } else if (act === 'collapse-dock') setCollapsed(true);
      else if (act === 'go-chat') { setCollapsed(true); switchToChat(); }
      else if (act === 'go-companion') { setCollapsed(true); openPluginByLabel('RP 伴侣', 'companion'); }
      else if (act === 'go-theater') { setCollapsed(true); openPluginByLabel('RP 剧场', 'theater'); }
      else if (act === 'toggle-phrases') setPhraseOpen(!state.phraseOpen);
      else if (act === 'pick-photo') fileInput.click();
      else if (act === 'open-sheet') { setCollapsed(true); openSheet(false); }
      else if (act === 'ear-disguise') setDisguise(true);
      else if (act === 'ear-reload') {
        btn.classList.add('is-spinning');
        flushDraftNow();
        saveScrollBeforeReload();
        location.reload();
      } else if (act === 'ear-bookshelf') {
        setCollapsed(true);
        openSheet(false);
        setTimeout(() => {
          els.sheet?.querySelector('.agy-pk-search')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 120);
      } else if (act === 'ear-eyecare') {
        const cur = Number(state.prefs.eyecare) || 0;
        const next = cur === 0 ? 20 : cur < 30 ? 35 : 0;
        state.prefs.eyecare = next;
        savePrefs();
        applyEyecare();
        renderEarCard();
        renderSheetBody();
        toast(next > 0 ? `暖色护眼已调至 ${next}%` : '已关闭暖色护眼滤镜');
      } else if (act === 'ear-wakelock') {
        state.prefs.wakeLock = !state.prefs.wakeLock;
        savePrefs();
        await syncWakeLock();
        renderEarCard();
        renderSheetBody();
        toast(state.prefs.wakeLock ? '已开启阅读常亮防熄屏' : '已关闭屏幕常亮');
      } else if (act === 'ear-vibrate') {
        state.prefs.vibrateDone = !state.prefs.vibrateDone;
        savePrefs();
        renderEarCard();
        renderSheetBody();
        toast(state.prefs.vibrateDone ? '已开启写完轻震提醒' : '已关闭写完轻震提醒');
      } else if (act === 'ear-caf') {
        const active = Boolean(state.statusData?.caffeinate?.active);
        const mins = active ? 0 : 60;
        btn.disabled = true;
        try {
          const r = await apiPost('/__lan_api/caffeinate', { minutes: mins });
          if (state.statusData) state.statusData.caffeinate = r.caffeinate;
          renderEarCard();
          renderSheetBody();
          toast(mins > 0 ? '已开启 Mac 防休眠 1 小时' : '已关闭 Mac 防休眠');
        } catch (err) {
          toast(`设置失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      } else if (act === 'ear-mac-clip') {
        btn.disabled = true;
        try {
          const r = await apiGet('/__lan_api/clipboard');
          const txt = String(r?.text || '').trim();
          if (!txt) {
            toast('Mac 剪贴板当前为空');
          } else {
            const targetSrc = findVisibleTheaterSource();
            if (targetSrc) {
              try {
                targetSrc.postMessage({ type: 'rp-theater-insert-text', text: txt, source: 'mac-clip', reqId: Date.now() }, '*');
                setCollapsed(true);
              } catch {
                const copied = await copyTextSafe(txt);
                setCollapsed(true);
                toast(copied ? '已复制到手机剪贴板' : '读取 Mac 剪贴板成功');
              }
            } else {
              const copied = await copyTextSafe(txt);
              setCollapsed(true);
              toast(copied ? '未找到剧场输入框，已复制到手机剪贴板' : '读取 Mac 剪贴板成功');
            }
          }
        } catch (err) {
          toast(`读取 Mac 剪贴板失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      }
    });

    sheet.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'close-sheet') return closeSheet();
      if (act === 'pick-photo') return fileInput.click();
      if (act === 'reload-page') {
        flushDraftNow();
        saveScrollBeforeReload();
        return location.reload();
      }
      if (act === 'set-theme') {
        const next = btn.dataset.theme;
        if (next && Object.prototype.hasOwnProperty.call(THEMES, next)) {
          state.prefs.theme = next;
          savePrefs();
          applyTheme();
          renderSheetBody();
          toast(`已切换主题：${THEMES[next].name}`);
        }
        return;
      }
      if (act === 'toggle-auto-theme') {
        state.prefs.theme = state.prefs.theme === 'auto' ? resolveThemeKey('auto') : 'auto';
        savePrefs();
        applyTheme();
        renderSheetBody();
        toast(state.prefs.theme === 'auto' ? '已开启按时段自动昼夜换肤' : '已固定当前手动主题');
        return;
      }
      if (act === 'read-lh') {
        state.prefs.readLh = Number(btn.dataset.lh) || 1.85;
        savePrefs();
        applyTypography();
        renderSheetBody();
        return;
      }
      if (act === 'read-font') {
        state.prefs.readFont = btn.dataset.font === 'serif' ? 'serif' : 'sans';
        savePrefs();
        applyTypography();
        renderSheetBody();
        toast(state.prefs.readFont === 'serif' ? '正文已切换书卷宋体' : '正文已切换清朗无衬线');
        return;
      }
      if (act === 'toggle-immersive') {
        state.prefs.immersive = !state.prefs.immersive;
        savePrefs();
        applyImmersive();
        renderSheetBody();
        toast(state.prefs.immersive ? '已开启沉浸阅读（右上角可退出）' : '已恢复标准顶部栏');
        return;
      }
      if (act === 'toggle-pin') {
        const cid = btn.dataset.cid;
        if (!cid) return;
        const set = new Set(state.prefs.pinnedConvs || []);
        if (set.has(cid)) set.delete(cid);
        else set.add(cid);
        state.prefs.pinnedConvs = [...set];
        savePrefs();
        renderConversationsGrouped();
        toast(set.has(cid) ? '已置顶该对话' : '已取消置顶');
        return;
      }
      if (act === 'go-conv') {
        const cid = btn.dataset.cid;
        if (!cid) return;
        const pid = btn.dataset.pid || 'outside-of-project';
        flushDraftNow();
        closeSheet();
        location.href = `/c/${encodeURIComponent(cid)}?project=${encodeURIComponent(pid)}&useWebSocket=true`;
        return;
      }
      if (act === 'bm-quote') {
        const bm = state.bookmarks[Number(btn.dataset.idx)];
        if (bm) {
          const ok = quoteIntoComposer(bm.text);
          toast(ok ? '已引用书摘到输入框' : '未找到输入框，请先进入对话');
          if (ok) closeSheet();
        }
        return;
      }
      if (act === 'bm-copy') {
        const bm = state.bookmarks[Number(btn.dataset.idx)];
        if (bm) toast((await copyTextSafe(bm.text)) ? '已复制书摘' : '复制失败');
        return;
      }
      if (act === 'bm-del') {
        const idx = Number(btn.dataset.idx);
        if (idx >= 0 && idx < state.bookmarks.length) {
          state.bookmarks.splice(idx, 1);
          saveBookmarks();
          renderBookmarks();
          toast('已删除书摘');
        }
        return;
      }
      if (act === 'clip-read-mac') {
        btn.disabled = true;
        try {
          const r = await apiGet('/__lan_api/clipboard');
          state.clipMode = 'read';
          state.clipText = r.text || '';
          state.clipTruncated = Boolean(r.truncated);
          renderClipBox();
          toast(state.clipText ? '已读取 Mac 剪贴板' : 'Mac 剪贴板目前为空');
        } catch (err) {
          toast(`读取失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
        return;
      }
      if (act === 'clip-open-write') {
        state.clipMode = 'write';
        state.clipTruncated = false;
        let prefill = '';
        try {
          if (navigator.clipboard?.readText && window.isSecureContext) {
            prefill = String((await navigator.clipboard.readText()) || '').slice(0, 8000);
          }
        } catch {
          /* user can paste manually */
        }
        state.clipText = prefill;
        renderClipBox();
        sheet.querySelector('.agy-pk-clip-ta')?.focus();
        return;
      }
      if (act === 'clip-insert') {
        const val = sheet.querySelector('.agy-pk-clip-ta')?.value || '';
        if (!val.trim()) return toast('内容为空');
        const ok = appendToComposer(val.trim(), true);
        toast(ok ? '已填入输入框' : '未找到输入框，请先切回对话');
        if (ok) closeSheet();
        return;
      }
      if (act === 'clip-copy-phone') {
        const val = sheet.querySelector('.agy-pk-clip-ta')?.value || '';
        if (!val) return toast('内容为空');
        toast((await copyTextSafe(val)) ? '已复制到手机剪贴板' : '复制失败');
        return;
      }
      if (act === 'clip-confirm-write') {
        const val = sheet.querySelector('.agy-pk-clip-ta')?.value || '';
        if (!val.trim()) return toast('请先输入或粘贴要发给 Mac 的文字');
        btn.disabled = true;
        try {
          await apiPost('/__lan_api/clipboard', { text: val });
          toast('已写入 Mac 剪贴板');
          state.clipMode = '';
          state.clipText = '';
          renderClipBox();
        } catch (err) {
          toast(`写入失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
        return;
      }
      if (act === 'clip-close') {
        state.clipMode = '';
        state.clipText = '';
        renderClipBox();
        return;
      }
      if (act === 'open-sidecar-full') {
        const slug = btn.dataset.slug;
        flushDraftNow();
        closeSheet();
        location.href = `/__lan_go/sidecar/${encodeURIComponent(slug)}?conversationId=${encodeURIComponent(currentConvId())}`;
        return;
      }
      if (act === 'restart-sidecar') {
        const id = btn.dataset.id;
        btn.disabled = true;
        try {
          await apiPost('/__lan_api/restart-sidecar', { sidecarId: id });
          toast('已触发插件重启，稍候片刻即可生效');
          setTimeout(() => pollHealthAndStatus(true), 2500);
        } catch (err) {
          toast(`重启失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
        return;
      }
      if (act === 'caf') {
        const min = Number(btn.dataset.min);
        try {
          const r = await apiPost('/__lan_api/caffeinate', { minutes: min });
          if (state.statusData) state.statusData.caffeinate = r.caffeinate;
          renderSheetBody();
          toast(min > 0 ? `已开启电脑防休眠 ${min} 分钟` : '已关闭电脑防休眠');
        } catch (err) {
          toast(`设置失败：${err.message}`);
        }
        return;
      }
      if (act === 'toggle-wakelock') {
        state.prefs.wakeLock = !state.prefs.wakeLock;
        savePrefs();
        await syncWakeLock();
        renderSheetBody();
        if (state.prefs.wakeLock && !window.isSecureContext) {
          toast('防熄屏需通过 HTTPS（8789）或 USB 访问生效', 2800);
        } else {
          toast(state.prefs.wakeLock ? '已开启阅读防自动熄屏' : '已关闭防自动熄屏');
        }
        return;
      }
      if (act === 'toggle-vibrate') {
        state.prefs.vibrateDone = !state.prefs.vibrateDone;
        savePrefs();
        renderSheetBody();
        toast(state.prefs.vibrateDone ? '已开启回复完成提醒' : '已关闭回复完成提醒');
        return;
      }
      if (act === 'toggle-automax') {
        state.prefs.autoMaximize = !state.prefs.autoMaximize;
        savePrefs();
        syncAuxOpenClass();
        checkAutoMaximize();
        renderSheetBody();
        toast(state.prefs.autoMaximize ? '已开启插件铺满全屏（隐藏顶栏）' : '已恢复外层顶栏与标签页');
        return;
      }
      if (act === 'toggle-auto-theater') {
        state.prefs.autoOpenTheater = !state.prefs.autoOpenTheater;
        savePrefs();
        renderSheetBody();
        toast(state.prefs.autoOpenTheater ? '进入小说对话将自动弹出 RP 剧场' : '已关闭自动弹出 RP 剧场');
        return;
      }
      if (act === 'insert-upload') {
        const item = state.uploads[Number(btn.dataset.idx)];
        if (item) {
          const ok = appendToComposer(`@${item.path}`);
          toast(ok ? '已填入输入框' : '未找到输入框，请先切回对话页');
          if (ok) closeSheet();
        }
        return;
      }
      if (act === 'copy-upload') {
        const item = state.uploads[Number(btn.dataset.idx)];
        if (item) toast((await copyTextSafe(`@${item.path}`)) ? '已复制 @路径' : `路径：@${item.path}`);
      }
    });

    sheet.addEventListener('input', (ev) => {
      const act = ev.target?.dataset?.act;
      if (act === 'eyecare') {
        state.prefs.eyecare = Number(ev.target.value) || 0;
        savePrefs();
        applyEyecare();
        ev.target.style.setProperty('--agy-pk-fill', `${Math.round((state.prefs.eyecare / 45) * 100)}%`);
        const valEl = sheet.querySelector('[data-eyecare-val]');
        if (valEl) valEl.textContent = `${state.prefs.eyecare}%`;
      } else if (act === 'read-size') {
        state.prefs.readSize = Math.max(15, Math.min(21, Number(ev.target.value) || 16));
        savePrefs();
        applyTypography();
        ev.target.style.setProperty('--agy-pk-fill', `${Math.round(((state.prefs.readSize - 15) / 6) * 100)}%`);
        const valEl = sheet.querySelector('[data-size-val]');
        if (valEl) valEl.textContent = `${state.prefs.readSize}px`;
      } else if (act === 'search-conv') {
        state.searchQuery = String(ev.target.value || '');
        renderConversationsGrouped();
      } else if (ev.target?.classList?.contains('agy-pk-clip-ta')) {
        state.clipText = ev.target.value;
      }
    });

    applyTheme();
    applyEyecare();
    applyTypography();
    applyImmersive();
    syncWakeLock();
    updateViewportMetrics();
    renderResumeCard();
    setTimeout(updateReadNavState, 800);
  }

  /* --------------------------------------------------------------------------
     Route Change Watch (SPA navigation between Home & /c/<id>)
     -------------------------------------------------------------------------- */
  function attachRouteWatch() {
    let lastPath = location.pathname;
    const onRouteChange = () => {
      if (location.pathname === lastPath) return;
      lastPath = location.pathname;
      state.lastJumpFrom = null;
      state.manualChatConvId = '';
      state.autoOpenedConvId = '';
      state.theaterGeneratingBySource.clear();
      els.dock?.classList.remove('is-busy');
      syncEarDots();
      renderEarCard();
      hideSelBar();
      applyImmersive();
      renderResumeCard();
      setTimeout(updateReadNavState, 500);
      maybeAutoOpenTheater();
      if (state.statusData) recordCurrentConversation(state.statusData);
      broadcastHostModel(true);
    };
    setInterval(onRouteChange, 700);
    window.addEventListener('popstate', onRouteChange);
  }

  function boot() {
    mountUi();
    watchHostThemeDrift();
    attachDraftProtection();
    attachScrollHelpers();
    attachSelectionHelper();
    setupAutoMaximize();
    attachRouteWatch();
    restoreScrollIfFresh();

    // Allow RP 剧场 MCP App to request smooth same-origin jump or native host model picker
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || typeof d.type !== 'string') return;
      if (!isFromTheaterWindow(ev.source)) return;
      if (ev.source) theaterSources.add(ev.source);

      if (d.type === 'rp-theater-run-state') {
        if (ev.source) state.theaterGeneratingBySource.set(ev.source, Boolean(d.generating));
        const busy = hasActiveTheaterGenerating();
        els.dock?.classList.toggle('is-busy', busy);
        syncEarDots();
        if (d.finished && state.prefs.vibrateDone) {
          try { navigator.vibrate?.([45, 55, 65]); } catch {}
        }
        return;
      }

      if (d.type === 'rp-theater-query-model') {
        const info = getHostModelInfo();
        try {
          ev.source?.postMessage(
            {
              type: 'rp-theater-host-model',
              model: info.model,
              canSwitch: info.canSwitch,
              hostConvId: info.hostConvId,
              hostTitle: info.hostTitle,
            },
            '*'
          );
        } catch {
          /* ignore */
        }
        broadcastHostViewport(true);
        return;
      }

      if (d.type === 'rp-theater-open-model-picker') {
        if (!openHostModelPicker()) {
          toast('当前页面未找到模型切换按钮（已归档会话请先恢复或开新窗）', 2600);
        }
        return;
      }

      if (d.type === 'rp-theater-create-conv') {
        const replySrc = ev.source;
        const reqId = Number(d.reqId || 0);
        try {
          replySrc?.postMessage({ type: 'rp-theater-conv-ack', reqId, action: 'create' }, '*');
        } catch {
          /* ignore */
        }
        const urlPid = new URLSearchParams(location.search).get('project') || '';
        const curCid = currentConvId();
        const curConv = (state.statusData?.conversations || []).find((c) => c.id === curCid);
        const reqPid =
          (typeof d.projectId === 'string' && d.projectId.trim() && d.projectId.trim() !== 'outside-of-project'
            ? d.projectId.trim()
            : '') ||
          (curConv?.projectId && curConv.projectId !== 'outside-of-project' ? curConv.projectId : '') ||
          (urlPid && urlPid !== 'outside-of-project' ? urlPid : '');
        fetch('/__lan_api/conv/create', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Agy-Lan-Request': '1' },
          body: JSON.stringify({
            projectId: reqPid,
            projectName: typeof d.projectName === 'string' ? d.projectName.trim() : '',
            projectPath: typeof d.projectPath === 'string' ? d.projectPath.trim() : '',
            title: typeof d.title === 'string' ? d.title.trim().slice(0, 100) : '',
            promptText: typeof d.promptText === 'string' ? d.promptText.trim().slice(0, 2000) : '',
          }),
        })
          .then(async (r) => {
            const raw = await r.text();
            let json = null;
            try {
              json = raw ? JSON.parse(raw) : null;
            } catch {
              json = null;
            }
            if (!r.ok || !json?.ok || !json.conversationId) {
              throw new Error(json?.error || `宿主拒绝新建对话（HTTP ${r.status}）`);
            }
            return json;
          })
          .then((json) => {
            const newCid = json.conversationId;
            const safePid = json.projectId || reqPid || 'outside-of-project';
            try {
              replySrc?.postMessage(
                { type: 'rp-theater-conv-result', reqId, action: 'create', ok: true, conversationId: newCid, projectId: safePid, title: json.title || '' },
                '*'
              );
            } catch {
              /* ignore */
            }
            flushDraftNow();
            toast(d.mode === 'continue' ? '已开新窗并让 AI 续写…' : '已开空白新窗，正在进入…', 2400);
            setTimeout(() => {
              location.href = `/c/${encodeURIComponent(newCid)}?project=${encodeURIComponent(safePid)}&useWebSocket=true`;
            }, 180);
          })
          .catch((err) => {
            try {
              replySrc?.postMessage(
                { type: 'rp-theater-conv-result', reqId, action: 'create', ok: false, error: err?.message || '新开会话失败' },
                '*'
              );
            } catch {
              /* ignore */
            }
          });
        return;
      }

      if (d.type === 'rp-theater-manage-conv') {
        const replySrc = ev.source;
        const reqId = Number(d.reqId || 0);
        try {
          replySrc?.postMessage({ type: 'rp-theater-conv-ack', reqId, action: 'manage' }, '*');
        } catch {
          /* ignore */
        }
        const cid = typeof d.conversationId === 'string' ? d.conversationId.trim() : '';
        const payload = { conversationId: cid };
        if (typeof d.title === 'string') payload.title = d.title;
        if (typeof d.archived === 'boolean') payload.archived = d.archived;
        fetch('/__lan_api/conv/update', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Agy-Lan-Request': '1' },
          body: JSON.stringify(payload),
        })
          .then(async (r) => {
            const raw = await r.text();
            let json = null;
            try {
              json = raw ? JSON.parse(raw) : null;
            } catch {
              json = null;
            }
            if (!r.ok || !json?.ok) {
              throw new Error(json?.error || `更新会话失败（HTTP ${r.status}）`);
            }
            return json;
          })
          .then((json) => {
            pollHealthAndStatus(true);
            try {
              replySrc?.postMessage(
                { type: 'rp-theater-conv-result', reqId, action: 'manage', ok: true, conversationId: cid, title: json.title, archived: json.archived },
                '*'
              );
            } catch {
              /* ignore */
            }
          })
          .catch((err) => {
            try {
              replySrc?.postMessage(
                { type: 'rp-theater-conv-result', reqId, action: 'manage', ok: false, error: err?.message || '操作失败' },
                '*'
              );
            } catch {
              /* ignore */
            }
          });
        return;
      }

      if (d.type !== 'rp-theater-open-conv') return;
      const reqId = Number(d.reqId || 0);
      if (Number.isFinite(reqId) && reqId > 0) {
        if (reqId <= state.lastOpenConvReqId) return;
        state.lastOpenConvReqId = reqId;
      }
      const cid = typeof d.convId === 'string' ? d.convId.trim() : '';
      const pid = typeof d.projectId === 'string' ? d.projectId.trim() : '';
      if (!/^[a-zA-Z0-9_-]{4,80}$/.test(cid)) return;
      const safePid = /^[a-zA-Z0-9_-]{4,80}$/.test(pid) ? pid : 'outside-of-project';
      if (cid === currentConvId()) return;
      flushDraftNow();
      const reason = typeof d.reason === 'string' && d.reason.trim() ? d.reason.trim().slice(0, 40) : '正在进入目标对话…';
      toast(reason);
      location.href = `/c/${encodeURIComponent(cid)}?project=${encodeURIComponent(safePid)}&useWebSocket=true`;
    });

    window.visualViewport?.addEventListener('resize', updateViewportMetrics);
    window.addEventListener('resize', () => {
      updateViewportMetrics();
      syncAuxOpenClass();
      updateReadNavState();
    });
    window.addEventListener('online', () => pollHealthAndStatus(true));
    window.addEventListener('pageshow', () => pollHealthAndStatus(true));
    document.addEventListener('visibilitychange', () => {
      syncWakeLock();
      if (!document.hidden) {
        if (state.prefs.theme === 'auto') applyTheme();
        pollHealthAndStatus(true);
      }
    });

    pollHealthAndStatus(true);
    state.pollTimer = setInterval(() => {
      if (!document.hidden) {
        if (state.prefs.theme === 'auto') applyTheme();
        pollHealthAndStatus(state.sheetOpen || state.prefs.vibrateDone);
      }
    }, 10000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
