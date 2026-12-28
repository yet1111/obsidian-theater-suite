'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatTurnHelpers } = require('./services/chat-turn-helpers.cjs');
const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
const { isArchiveLikeOoc } = createChatTurnHelpers({});

test('archive commands accept bare OOC boundaries and existing bracket forms', () => {
  for (const message of [
    'Ooc，可以可以，帮我蒙太奇一下吧。。然后存档',
    'OOC: 帮我归档', 'ooc 存档', '  OoC\t归档  ',
    ...[',', '，', ':', '：', '!', '！', '?', '？', '、', '.'].map(p => `ooc${p}帮我存档`),
    '((存档))', '（（同步归档））', '【OOC】存档', '[ooc] 帮我归档',
    '((蒙太奇后存档))', '（（然后归档））', '存档', '归档',
    'Ooc，先别存档，等我说完，然后归档', 'Ooc，帮我存档好吗？',
  ]) {
    assert.equal(isArchiveLikeOoc(message), true, message);
  }
});

test('archive detection rejects ordinary words, pure questions and negated requests', () => {
  for (const message of [
    '', null, 'ooc', 'OOC，继续剧情', 'oocytes 存档', 'oocclusion 归档',
    '帮我存档', '剧情里提到了归档',
    'Ooc，刚才存档成功了吗？', 'Ooc，存档了吗？', 'Ooc，是否已经归档？',
    'Ooc，刚才帮我存档成功了吗？', 'Ooc，你有没有帮我存档？',
    'Ooc，你刚才是否已经帮我归档？',
    'Ooc，不存档', 'Ooc，存档在哪里',
    'Ooc，怎么存档？', 'Ooc，存档？', 'Ooc，先别存档', 'Ooc，不要归档',
    'Ooc，暂时不用帮我存档', 'Ooc，取消归档', 'Ooc，先不存档',
    '((先别存档))', '【OOC】不要归档', '[ooc] 刚才归档成功了吗？',
  ]) {
    assert.equal(isArchiveLikeOoc(message), false, String(message));
  }
});

test('official prompts share OOC prefix semantics with archive detection', () => {
  const { buildOfficialPrompt } = createChatOfficialPrompt({ DEFAULT_APP_MODEL: 'test-model' });
  for (const [message, expectedOoc] of [
    ['ooc', true], ['OOC: 继续', true], ['ooc，继续', true],
    ['【OOC】继续', true], ['[ooc]继续', true], ['((继续))', true],
    ['（（继续））', true], ['oocytes 继续', false], ['继续', false],
  ]) {
    const { effectivePrompt } = buildOfficialPrompt({
      model: 'test-model', mode: 'normal', sess: { recapSnapshot: 'recap-test' },
      rp: {}, priorMessagesBeforeSend: [], message, canonicalProjectDir: '/test',
    });
    assert.equal(effectivePrompt.includes('[手机端无头模式约束'), expectedOoc, message);
    assert.equal(effectivePrompt.includes('recap-test'), !expectedOoc, message);
  }
});

test('fresh v0 projects and opening commands never inherit stale recap snapshots', async () => {
  const { createRpSidecarBridge } = require('./services/rp-sidecar-bridge.cjs');
  const { createSessionRoutes } = require('./routes/session-routes.cjs');
  const { createTheaterViewService } = require('./services/theater-view-service.cjs');
  const { buildOfficialPrompt } = createChatOfficialPrompt({ DEFAULT_APP_MODEL: 'test-model' });

  // 1) Official prompt suppresses recap on v0 (recapVersion=0 or project.version=0)
  for (const [sess, rp] of [
    [{ recapSnapshot: '旧局黄芷晴停车场', recapVersion: 0 }, { project: { version: 5 } }],
    [{ recapSnapshot: '旧局黄芷晴停车场', recapVersion: 3 }, { project: { version: 0 } }],
    [{ recapSnapshot: '旧局黄芷晴停车场', recapVersion: '0' }, {}],
  ]) {
    const out = buildOfficialPrompt({
      model: 'test-model', mode: 'normal', sess, rp,
      priorMessagesBeforeSend: [], message: '继续', canonicalProjectDir: '/test',
    }).effectivePrompt;
    assert.equal(out.includes('旧局黄芷晴停车场'), false, JSON.stringify({ sess, rp }));
    assert.equal(out.includes('[上回剧情末段衔接参考'), false);
  }

  // 2) v1+ suppresses recap for bare opening commands, keeps it for normal continuation & legacy null version
  for (const cmd of ['开始', '默认开场', '初见', '开场二', '停车场开场', '梁嘉敏开场', '开始！']) {
    const out = buildOfficialPrompt({
      model: 'test-model', mode: 'normal',
      sess: { recapSnapshot: '上回停点', recapVersion: 5 }, rp: { project: { version: 5 } },
      priorMessagesBeforeSend: [], message: cmd, canonicalProjectDir: '/test',
    }).effectivePrompt;
    assert.equal(out.includes('上回停点'), false, `opening cmd leaked recap: ${cmd}`);
  }
  for (const [msg, ver] of [['早安', 5], ['继续', 5], ['开始吃饭了', 5], ['继续', null]]) {
    const out = buildOfficialPrompt({
      model: 'test-model', mode: 'normal',
      sess: { recapSnapshot: '上回停点', recapVersion: ver }, rp: { project: { version: ver } },
      priorMessagesBeforeSend: [], message: msg, canonicalProjectDir: '/test',
    }).effectivePrompt;
    assert.equal(out.includes('上回停点'), true, `expected recap for ${msg} v=${ver}`);
  }

  // 3) extractRecapTail returns null on v0, normal on v1+
  const bridge = createRpSidecarBridge({
    extractFilename: x => x, handleLocalRpRequest: async () => ({}), STATE: '',
  });
  assert.equal(bridge.extractRecapTail({
    project: { version: 0, storyDate: '2026-12-14' },
    messages: [{ role: 'assistant', text: '旧局超过十个字的一段正文内容。' }],
  }), null);
  assert.equal(bridge.extractRecapTail({
    project: { version: 1, storyDate: '2026-12-15' },
    messages: [{ role: 'assistant', text: '有效的一段v1正文内容。' }],
  })?.text, '有效的一段v1正文内容。');

  // 4) POST /__app_api/sessions/create drops custom recapText & extractRecapTail on v0, keeps on v3
  const savedSessions = [];
  const makeRoutes = (version) => createSessionRoutes({
    findRpSidecar: async () => ({}),
    SAFE_ID_RE: /^[a-zA-Z0-9_]+$/,
    sendJson: (_res, status, payload) => ({ status, payload }),
    resolveProjectInfo: async () => ({ project: { id: 'p1', name: '测试书', path: '/tmp/book', version, storyDate: '2026-12-14' } }),
    sidecarRequest: async () => ({ json: { project: { version }, recap: { text: '旧局残影', version } } }),
    resolveCanonicalDir: x => x,
    cleanDisplayTitle: x => String(x || '').trim(),
    isValidModelId: () => true,
    DEFAULT_APP_MODEL: 'test-model',
    extractRecapTail: () => ({ text: '提取出的残影', version, storyDate: '2026-12-14' }),
    upsertAppSession: s => { savedSessions.push(s); return s; },
    getAppSession: () => null,
    ctx: {},
    getSameGenSidecars: async () => ({}),
    lsPostJson: async () => ({}),
    mirrorTrustedSessionToRpPlugin: () => {},
  });
  const r0 = await makeRoutes(0)['POST /__app_api/sessions/create']({
    req: {}, res: {}, u: { pathname: '/__app_api/sessions/create' }, current: {},
    body: { project: 'p1', title: '重开新局', recapText: '旧局黄芷晴停车场残影' },
  });
  assert.equal(r0.status, 200);
  assert.equal(savedSessions[0].recapSnapshot, '');
  assert.equal(savedSessions[0].recapVersion, 0);

  const r3 = await makeRoutes(3)['POST /__app_api/sessions/create']({
    req: {}, res: {}, u: { pathname: '/__app_api/sessions/create' }, current: {},
    body: { project: 'p1', title: '续局', recapText: '正常v3停点' },
  });
  assert.equal(r3.status, 200);
  assert.equal(savedSessions[1].recapSnapshot, '正常v3停点');
  assert.equal(savedSessions[1].recapVersion, 3);

  // 5) buildTheaterView suppresses resolvedRecap on v0 empty session even if dirty snapshot stored
  const viewSvc = createTheaterViewService({
    DEFAULT_APP_MODEL: 'test-model', activeStreams: new Map(),
    extractRecapTail: () => ({ text: '提取残影', version: 0, storyDate: '' }),
    upsertAppSession: s => s, resolveCanonicalDir: x => x,
    readLocalLorebookIndex: () => null, extractIndexKeywords: () => [],
    extractFilename: x => x, rewriteImageUrl: (_p, f) => f, formatTimeHHMM: () => '19:10',
    toPublicVariants: () => [], computeAppSessionHealth: () => null,
    streamJobs: { getActiveTaskIdForSession: () => '' },
  });
  const v0View = viewSvc.buildTheaterView({
    rp: { project: { id: 'p1' } },
    th: { project: { name: '测试书', version: 0, storyDate: '2026-12-14' }, recap: { text: '脏recap', version: 0 } },
    pid: 'p1', activeSource: 'app',
    activeSession: { id: 'app_1', messages: [], recapSnapshot: '脏recap', recapVersion: 0, recapStoryDate: '' },
    unifiedSessions: [], desktopSessions: [], limit: 50, lore: null,
  });
  assert.equal(v0View.recap, null);
});
