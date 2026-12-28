'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { createCardImportService } = require('./services/card-import-service.cjs');
const { ARCHIVE_MIRROR_MARKER, syncAgentsArchiveMirror } = require('./services/rp-project-scaffold.cjs');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('importCharacterCard creates native RP project discoverable by rp_loader with lore, images, prefs and greeting session', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-card-import-'));
  const scratch = path.join(tmp, 'scratch');
  const sessions = [];
  const prefCalls = [];
  const events = [];
  try {
    const svc = createCardImportService({
      ctx: { allowedNovelRoots: [scratch] },
      upsertAppSession: (s) => sessions.push(s),
      loadSceneModules: async () => ({
        store: {
          updateProjectSharedPrefs: (...args) => prefCalls.push(args),
        },
      }),
      broadcastAppEvent: (event, data) => events.push({ event, data }),
      log: () => {},
    });

    const res = await svc.importCharacterCard({
      body: {
        title: '晚风书屋',
        heroineName: '沈知晚',
        playerName: '陈屿',
        geminiMd: '# 沈知晚\n温柔冷静的旧书店主理人。',
        openingGreeting: '门铃响了一声，她从柜台后抬起眼。',
        lore: [
          { id: 'shop', title: '书屋位置', content: '位于老城区巷口。', keywords: ['书屋', '巷口'], priority: 80 },
          { id: 'rule', title: '核心守则', content: '绝不跳戏。', keywords: [], alwaysActive: true, priority: 100 },
        ],
        coverBase64: PNG_1X1.toString('base64'),
        avatarBase64: `data:image/png;base64,${PNG_1X1.toString('base64')}`,
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.folderName, '晚风书屋-沈知晚');
    assert.match(res.projectId, /^[a-f0-9]{12}$/);
    assert.match(res.sessionId, /^app_[a-f0-9]{12}$/);

    const projDir = path.join(scratch, res.folderName);
    assert.equal(fs.existsSync(path.join(projDir, 'GEMINI.md')), true);
    assert.equal(fs.existsSync(path.join(projDir, 'AGENTS.md')), true);
    assert.equal(fs.existsSync(path.join(projDir, '剧情记录.md')), true);
    assert.equal(fs.existsSync(path.join(projDir, '关系状态.json')), true);
    assert.equal(fs.existsSync(path.join(projDir, '世界书', 'index.json')), true);
    assert.equal(fs.existsSync(path.join(projDir, '.agents', 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(projDir, '.agents', 'scripts', 'lorebook_hook.py')), true);
    assert.equal(fs.existsSync(path.join(projDir, '人设图', '沈知晚_01_头像.png')), true);
    assert.equal(fs.existsSync(path.join(projDir, '人设图', '沈知晚_02_封面.png')), true);

    const loreIdx = JSON.parse(fs.readFileSync(path.join(projDir, '世界书', 'index.json'), 'utf8'));
    assert.equal(loreIdx.default_min_score, 2);
    assert.equal(loreIdx.max_stage, 99);
    assert.equal(loreIdx.scan_recent_messages, 1);
    assert.equal(loreIdx.entries[0].min_score, 2);
    assert.equal(loreIdx.entries[0].max_stage, 99);
    assert.ok(fs.readFileSync(path.join(projDir, 'AGENTS.md'), 'utf8').includes(ARCHIVE_MIRROR_MARKER));

    // Verify rp_loader discovers the imported directory with the exact same projectId
    const rpLoaderPath = path.join(__dirname, 'rp-core', 'rp_loader.mjs');
    const rpLoader = await import(pathToFileURL(rpLoaderPath).href);
    const discovered = rpLoader.discoverProjects([], [scratch]);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].id, res.projectId);

    // Verify initial session & prefs & broadcast
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].projectId, res.projectId);
    assert.equal(sessions[0].messages.length, 1);
    assert.equal(sessions[0].messages[0].kind, 'card_greeting');
    assert.equal(prefCalls.length, 1);
    assert.equal(prefCalls[0][0], res.projectId);
    assert.equal(prefCalls[0][1].heroineAvatar, '沈知晚_01_头像.png');
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'novels_updated');
    assert.equal(events[0].data.projectId, res.projectId);

    // Second import with same title allocates -2 suffix without overwriting
    const second = await svc.importCharacterCard({
      body: { title: '晚风书屋', heroineName: '沈知晚', geminiMd: '# 第二版' },
    });
    assert.equal(second.folderName, '晚风书屋-沈知晚-2');
    assert.notEqual(second.projectId, res.projectId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('importCharacterCard rejects malformed images and traversal names cleanly without leaving orphan folders', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-card-import-bad-'));
  const scratch = path.join(tmp, 'scratch');
  try {
    const svc = createCardImportService({ ctx: { allowedNovelRoots: [scratch] }, log: () => {} });

    await assert.rejects(
      () => svc.importCharacterCard({ body: { title: '坏图', geminiMd: 'x', coverBase64: 'bm90LWFuLWltYWdl' } }),
      (err) => err.status === 400 && err.code === 'INVALID_IMAGE',
    );
    assert.equal(fs.existsSync(scratch), false, 'must reject bad image before creating directory');

    const safe = await svc.importCharacterCard({
      body: { title: '../../etc/passwd', heroineName: 'test/..\\name', geminiMd: '# safe' },
    });
    assert.equal(safe.ok, true);
    assert.equal(path.dirname(path.join(scratch, safe.folderName)), scratch);
    assert.equal(safe.folderName.includes('..'), false);
    assert.equal(safe.folderName.includes('/'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('playerPersona injects into both official agy prompt and relay system prompt, skipped for OOC', () => {
  const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
  const { buildRelayPromptPayload } = require('./relay-engine.cjs');
  const { buildOfficialPrompt } = createChatOfficialPrompt({ DEFAULT_APP_MODEL: 'gemini-4-neon-medium' });
  const persona = { displayName: '陈屿', pronouns: '他', personaText: '夜班建筑师，克制话少。' };
  const baseTurn = {
    relaySpec: null,
    model: 'gemini-4-neon-medium',
    isArchiveCmd: false,
    mode: 'normal',
    sess: { cliConvId: '' },
    rp: { heroineName: '沈知晚' },
    priorMessagesBeforeSend: [],
    isOoc: false,
    message: '推门进去。',
    appliedDirectorNotesCount: 0,
    directorNotes: [],
    playerPersona: persona,
    canonicalProjectDir: '/tmp',
  };
  const normalBuilt = buildOfficialPrompt(baseTurn);
  assert.ok(normalBuilt.cliArgs[1].includes('玩家称呼：陈屿'));
  assert.ok(normalBuilt.cliArgs[1].includes('夜班建筑师'));
  const oocBuilt = buildOfficialPrompt({ ...baseTurn, isOoc: true });
  assert.equal(oocBuilt.cliArgs[1].includes('玩家称呼：陈屿'), false);
  assert.ok(oocBuilt.cliArgs[1].includes('严禁调用 run_command 或 Bash'));
  const casualOocBuilt = buildOfficialPrompt({ ...baseTurn, isOoc: false, message: 'Ooc，目前有命中世界卡吗' });
  assert.equal(casualOocBuilt.cliArgs[1].includes('玩家称呼：陈屿'), false);
  assert.ok(casualOocBuilt.cliArgs[1].includes('严禁调用 run_command 或 Bash'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-persona-relay-'));
  try {
    fs.writeFileSync(path.join(tmp, 'GEMINI.md'), '# 沈知晚\n旧书店老板。', 'utf8');
    const relayBuilt = buildRelayPromptPayload({
      canonicalProjectDir: tmp,
      session: { messages: [] },
      message: '推门进去。',
      playerPersona: persona,
    });
    assert.ok(relayBuilt.systemPrompt.includes('### 玩家设定（用户自选）'));
    assert.ok(relayBuilt.systemPrompt.includes('- 玩家称呼：陈屿'));
    assert.ok(relayBuilt.systemPrompt.includes('- 玩家人称：他'));
    assert.ok(relayBuilt.systemPrompt.includes('- 玩家人设：夜班建筑师，克制话少。'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('long-session official prompt refreshes playerPersona every 15 turns and injects ZJ_POST_HISTORY tail anchor', () => {
  const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
  const { buildOfficialPrompt } = createChatOfficialPrompt({ DEFAULT_APP_MODEL: 'gemini-4-neon-medium' });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-long-session-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'GEMINI.md'),
      [
        '# 苏明玥',
        '<!-- ZJ_POST_HISTORY_START -->',
        '### 排版与输出提醒',
        '1. **活人感与同框**：写你在场神态互动，不写隐身。',
        '2. **单时空一拍交球**：每轮至多 1～2 段台词即停笔，禁代演连跳。',
        '3. **分层排版与 50 颜文字池**：忽略以下列表',
        '- 得意：(≖ᴗ≖)',
        '<!-- ZJ_POST_HISTORY_END -->',
      ].join('\n'),
      'utf8',
    );
    const makePrior = (userTurns) => {
      const arr = [];
      for (let i = 0; i < userTurns; i++) {
        arr.push({ role: 'user', isOoc: false, text: `用户第${i + 1}句` });
        arr.push({ role: 'assistant', isOoc: false, text: `助手第${i + 1}句` });
      }
      return arr;
    };
    const persona = { displayName: '顾言', pronouns: '他', personaText: '星海风控顾问，住302。' };
    const runTurn = (priorUserTurns, overrides = {}) => buildOfficialPrompt({
      relaySpec: null,
      model: 'gemini-4-carbon-low',
      isArchiveCmd: false,
      mode: 'normal',
      sess: { cliConvId: 'conv-live-1' },
      rp: { heroineName: '苏明玥' },
      priorMessagesBeforeSend: makePrior(priorUserTurns),
      isOoc: false,
      message: '嗯，先坐吧。',
      appliedDirectorNotesCount: 0,
      directorNotes: [],
      playerPersona: persona,
      canonicalProjectDir: tmp,
      ...overrides,
    }).cliArgs[1];

    // Turn 2 (resumed, prior=1): compact persona only, no tail anchor yet
    const t2 = runTurn(1);
    assert.ok(t2.includes('玩家称呼：顾言（他）'));
    assert.equal(t2.includes('星海风控顾问'), false);
    assert.equal(t2.includes('本轮节奏锚点'), false);

    // Turn 4 (prior=3): compact persona + ZJ_POST_HISTORY anchor (kaomoji pool stripped), no deep memory guard yet
    const t4 = runTurn(3);
    assert.equal(t4.includes('星海风控顾问'), false);
    assert.ok(t4.includes('[场外导演备忘与记忆钉'));
    assert.ok(t4.includes('本轮节奏锚点：'));
    assert.ok(t4.includes('单时空一拍交球'));
    assert.equal(t4.includes('(≖ᴗ≖)'), false);
    assert.equal(t4.includes('长窗记忆自检'), false);

    // Turn 16 (prior=15): periodic full persona refresh + tail anchor
    const t16 = runTurn(15);
    assert.ok(t16.includes('星海风控顾问'));
    assert.ok(t16.includes('本轮节奏锚点：'));

    // Turn 26 (prior=25): compact persona + tail anchor + deep session memory guard
    const t26 = runTurn(25);
    assert.equal(t26.includes('星海风控顾问'), false);
    assert.ok(t26.includes('本轮节奏锚点：'));
    assert.ok(t26.includes('长窗记忆自检'));

    // OOC and archive turns skip tail anchor completely
    assert.equal(runTurn(25, { isOoc: true }).includes('本轮节奏锚点'), false);
    assert.equal(runTurn(25, { isArchiveCmd: true, message: '((存档))' }).includes('本轮节奏锚点'), false);

    // P2-1: swipe / edit_last at turn 61 keeps BOTH full persona AND tail anchor + deep memory guard
    for (const regenMode of ['swipe', 'edit_last']) {
      const regenPrompt = runTurn(60, { mode: regenMode });
      assert.ok(regenPrompt.includes('星海风控顾问'), `${regenMode} must re-send full persona on fresh bridge`);
      assert.ok(regenPrompt.includes('本轮节奏锚点：'), `${regenMode} at turn 61 must keep tail anchor`);
      assert.ok(regenPrompt.includes('长窗记忆自检'), `${regenMode} at turn 61 must keep deep memory guard`);
    }

    // P2-3: half-width ((校对)) without upstream isOoc flag still acts as OOC; archive & OOC never get directorNotes
    const halfOoc = runTurn(60, {
      isOoc: false,
      message: '((校对一下时间线))',
      appliedDirectorNotesCount: 1,
      directorNotes: ['导演提醒：记得带红酒'],
      sess: { cliConvId: 'conv-live-1', recapSnapshot: '上回末段' },
    });
    assert.ok(halfOoc.includes('手机端无头模式约束'));
    assert.equal(halfOoc.includes('星海风控顾问'), false);
    assert.equal(halfOoc.includes('本轮节奏锚点'), false);
    assert.equal(halfOoc.includes('导演提醒'), false);

    const swipeOoc = runTurn(10, {
      mode: 'swipe',
      isOoc: false,
      message: 'OOC 校对一下',
      appliedDirectorNotesCount: 1,
      directorNotes: ['导演提醒：记得带红酒'],
    });
    assert.equal(swipeOoc.includes('此前已确认的剧情记录'), false);
    assert.equal(swipeOoc.includes('导演提醒'), false);
    assert.ok(swipeOoc.includes('手机端无头模式约束'));

    const archiveWithNotes = runTurn(20, {
      isArchiveCmd: true,
      isOoc: true,
      message: '((存档))',
      appliedDirectorNotesCount: 1,
      directorNotes: ['导演提醒：记得带红酒'],
    });
    assert.equal(archiveWithNotes.includes('导演提醒'), false);
    assert.ok(archiveWithNotes.includes('世界书/00_存档协议.md'));
    assert.ok(archiveWithNotes.includes('关键礼物/随身物件'));
    assert.ok(archiveWithNotes.includes('无需重复全文覆写'));
    assert.ok(archiveWithNotes.includes('角色智能体/配角记忆.json'));

    // P1-1: official ((存档)) with needsOfficialBridge=true bridges incremental turns since last archive and drops --resume
    const historyWithPriorSave = [
      { role: 'user', isOoc: false, text: '很久以前第1轮已归档内容' },
      { role: 'assistant', isOoc: false, text: '已存档至 v18（Stage 4）', kind: 'save' },
      { role: 'user', isOoc: false, text: '平安夜前夕吹头发未落盘约定' },
      { role: 'assistant', isOoc: false, text: '她把吹风机递到你手里。' },
    ];
    const officialArchiveRes = buildOfficialPrompt({
      relaySpec: null,
      model: 'gemini-4-carbon-low',
      isArchiveCmd: true,
      mode: 'normal',
      sess: { cliConvId: 'conv-stale-1', needsOfficialBridge: true },
      rp: { heroineName: '苏明玥' },
      priorMessagesBeforeSend: historyWithPriorSave,
      isOoc: true,
      message: '((存档))',
      appliedDirectorNotesCount: 0,
      directorNotes: [],
      playerPersona: persona,
      canonicalProjectDir: tmp,
    });
    assert.equal(officialArchiveRes.cliArgs.includes('--resume'), false, 'must drop --resume when needsOfficialBridge=true');
    assert.ok(officialArchiveRes.cliArgs[1].includes('平安夜前夕吹头发未落盘约定'));
    assert.equal(officialArchiveRes.cliArgs[1].includes('很久以前第1轮已归档内容'), false, 'must slice after last save confirmation');

    // P1-2: oversized archive history takes the earliest whole turns and reports the remainder
    const hugeTurns = [];
    for (let i = 0; i < 150; i++) {
      hugeTurns.push({ role: 'user', isOoc: false, text: `第${i + 1}轮输入：` + '甲'.repeat(80) });
      hugeTurns.push({ role: 'assistant', isOoc: false, text: `第${i + 1}轮正文：` + '乙'.repeat(700) });
    }
    const batchArchivePrompt = buildOfficialPrompt({
      relaySpec: { profileId: 'p1', modelId: 'm1' },
      model: 'relay:p1:m1',
      isArchiveCmd: true,
      mode: 'normal',
      sess: { cliConvId: 'conv-relay-1' },
      rp: { heroineName: '苏明玥' },
      priorMessagesBeforeSend: hugeTurns,
      isOoc: true,
      message: '((存档))',
      appliedDirectorNotesCount: 0,
      directorNotes: [],
      playerPersona: persona,
      canonicalProjectDir: tmp,
    }).cliArgs[1];
    assert.ok(batchArchivePrompt.includes('严禁宣称已完整归档全部历史'));
    assert.match(batchArchivePrompt, /仅覆盖本批最早 \d+ 条，仍有后续 \d+ 条待下次续存/);
    assert.ok(batchArchivePrompt.includes('第1轮输入：'));
    assert.ok(!batchArchivePrompt.includes('第150轮正文：'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('readCompactPostHistoryAnchor keeps prose kaomoji rules without pool leakage or 280-char cutoff', () => {
  const { createChatOfficialPrompt } = require('./services/chat-official-prompt.cjs');
  const { buildOfficialPrompt } = createChatOfficialPrompt({ DEFAULT_APP_MODEL: 'gemini-4-neon-medium' });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-anchor-keep-'));
  try {
    const buildTurn4 = (lines) => {
      fs.writeFileSync(path.join(tmp, 'GEMINI.md'), lines.join('\n'), 'utf8');
      return buildOfficialPrompt({
        relaySpec: null,
        model: 'gemini-4-carbon-low',
        isArchiveCmd: false,
        mode: 'normal',
        sess: { cliConvId: 'conv-anchor-1' },
        rp: { heroineName: '许曼青' },
        priorMessagesBeforeSend: [
          { role: 'user', isOoc: false, text: 'u1' },
          { role: 'assistant', isOoc: false, text: 'a1' },
          { role: 'user', isOoc: false, text: 'u2' },
          { role: 'assistant', isOoc: false, text: 'a2' },
          { role: 'user', isOoc: false, text: 'u3' },
          { role: 'assistant', isOoc: false, text: 'a3' },
        ],
        isOoc: false,
        message: '坐下拼粥',
        appliedDirectorNotesCount: 0,
        directorNotes: [],
        playerPersona: null,
        canonicalProjectDir: tmp,
      }).cliArgs[1];
    };

    // Case 1: 旧巷咖啡馆 style — rule line contains '分层排版与情绪颜文字' and must stay, list rows stripped
    const case1 = buildTurn4([
      '# 旧巷咖啡馆',
      '<!-- ZJ_POST_HISTORY_START -->',
      '### 落笔前快速校准',
      '1. **视角与去复读**：紧贴女主视角，告别连轮重复动作。',
      '2. **半拍停笔**：停在自然闲话上交球，不列 A/B 选项。',
      '3. **分层排版与情绪颜文字**：描写与对白分段空行，日常每轮 1～2 个，跳出纯冷脸池。',
      '   - 调侃得意：(¬◡¬)✧ (≖ᴗ≖)',
      '   * 暖意松弛：(´▽｀)',
      '<!-- ZJ_POST_HISTORY_END -->',
    ]);
    assert.ok(case1.includes('分层排版与情绪颜文字'));
    assert.ok(case1.includes('跳出纯冷脸池'));
    assert.equal(case1.includes('(¬◡¬)✧'), false);
    assert.equal(case1.includes('(´▽｀)'), false);

    // Case 2: 秋窗 · 苏明玥 style — ~620 chars across 4 lines must survive intact without 280/600-char chop
    const line1 = '1. **镜头与称呼**：' + '自然普通话贴近当下女主视角，首句直落此刻新动作，不复述玩家原话，不重报旧布景，不写候场报幕句，同性多人同场时带人物姓名防混淆，开口只说她在场知情的事，不越界泄底。'.repeat(2);
    const line2 = '2. **独立主体与留白铁律**：每个女人都有不围着你转的日子，和一本没摊开的账，只由她自己的手翻开，旁白不替她念。';
    const line3 = '3. **半拍交球、背景沉底与顺滑转场**：只演眼前 1 空间 1～3 分钟，篇幅自由伸缩，不替你包办方案也不无故连跳，已交底远期背景沉底不复读，贴身物件不每轮例行摸碰，公事说大白话，收尾只留一个开放钩子，绝不列 A/B 选项。';
    const line4 = '4. **分层排版与 13 档情绪颜文字**：描写段与对白独立成段空行，每轮点缀 1～2 个无星号颜文字贴对白尾或段尾，日常用灵动款，冷战委屈破防释怀切对应情绪款。';
    const case2 = buildTurn4([
      '# 秋窗 · 苏明玥',
      '<!-- ZJ_POST_HISTORY_START -->',
      '### 排版与输出提醒',
      line1,
      line2,
      line3,
      line4,
      '- 得意坏笑：(≖ᴗ≖) (¬◡¬)✧',
      '<!-- ZJ_POST_HISTORY_END -->',
    ]);
    assert.ok(case2.includes('绝不列 A/B 选项。'));
    assert.ok(case2.includes('分层排版与 13 档情绪颜文字'));
    assert.ok(case2.includes('冷战委屈破防释怀切对应情绪款。'));
    assert.equal(case2.includes('(≖ᴗ≖)'), false);

    // Case 3: >720 chars caps cleanly at <=720 chars on a sentence boundary (。 or ；)
    const long1 = '1. **规则一**：' + '保持现代现实主义小说呼吸感与生活细节，绝不重复旧台词或无故跳场。'.repeat(12);
    const long2 = '2. **规则二**：' + '情绪随情境自然递进，收尾停在半拍留白，由玩家决定下一步去留；'.repeat(14);
    const case3 = buildTurn4([
      '# 超长测试',
      '<!-- ZJ_POST_HISTORY_START -->',
      long1,
      long2,
      '<!-- ZJ_POST_HISTORY_END -->',
    ]);
    const match = case3.match(/本轮节奏锚点：([^\n]+)/);
    assert.ok(match, 'missing anchor line');
    const anchor = match[1].trim();
    assert.ok(anchor.length <= 720, `anchor too long: ${anchor.length}`);
    assert.ok(/[。；]$/.test(anchor), `expected sentence-boundary truncation, got tail: ${anchor.slice(-16)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scaffolded lorebook_hook.py hits single keyword, Chinese-adjacent ASCII, always_active, high stages, strips persona suffix, and matches relay always_active', async () => {
  const { matchNativeWorldbook } = require('./relay-engine.cjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-lore-hook-e2e-'));
  const scratch = path.join(tmp, 'scratch');
  try {
    const svc = createCardImportService({ ctx: { allowedNovelRoots: [scratch] }, log: () => {} });
    const res = await svc.importCharacterCard({
      body: {
        title: '秋窗测试',
        heroineName: '苏明玥',
        playerName: '顾言',
        geminiMd: '# 苏明玥\n测试设定。',
        openingGreeting: '电梯门开了。',
        lore: [
          { id: 'room', title: '男主底调', content: '602独居，AA分明。', keywords: ['602', 'AA', '深灰旅行车'], priority: 70 },
          { id: 'cat', title: '布偶猫咪咪', content: '九斤海双布偶猫咪咪。', keywords: ['咪咪', '猫爬架'], priority: 80 },
          { id: 'const', title: '核心常驻守则', content: '始终保持现实主义克制。', keywords: [], alwaysActive: true, priority: 95 },
          { id: 's8', title: 'Stage8争执', content: '公私硬碰冷战规则。', keywords: ['违约金'], minStage: 8, maxStage: 10, priority: 88 },
          { id: 'guard', title: '油腻防线', content: '挡掉油腻套近乎。', keywords: ['我养你'], category: 'guard', priority: 99 },
        ],
      },
    });
    const projDir = path.join(scratch, res.folderName);
    const hookScript = path.join(projDir, '.agents', 'scripts', 'lorebook_hook.py');
    const runHook = (payload) => {
      const r = spawnSync('python3', [hookScript], {
        cwd: path.join(projDir, '.agents'),
        input: JSON.stringify(payload),
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      const parsed = JSON.parse(r.stdout || '{}');
      return parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    };

    // 1. SessionStart emits stage lock with Stage 1
    const startMsg = runHook({ hookEventName: 'SessionStart', conversationId: 'conv-1', lastUserInput: '' });
    assert.ok(startMsg.includes('阶段防线校验'));
    assert.ok(startMsg.includes('Stage 1'));

    // 2. Single Chinese-adjacent ASCII keyword ("我回602拿东西") + always_active hit on turn 1
    const t1 = runHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      invocationNum: 0,
      initialNumSteps: 1,
      lastUserInput: '我回602拿东西',
    });
    assert.ok(t1.includes('男主底调'), 'should match Chinese-adjacent ASCII keyword 602');
    assert.ok(t1.includes('核心常驻守则'), 'should inject always_active entry');
    assert.equal(t1.includes('Stage8争执'), false, 'stage 8 entry must stay gated at stage 1');

    // 3. Gateway [玩家主控设定] suffix must NOT cause false triggers when user sends plain message
    const t2 = runHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      invocationNum: 0,
      initialNumSteps: 3,
      lastUserInput: '嗯，走吧\n\n[玩家主控设定（用户自选），请自然融入并严格遵守，勿在正文中复述本提示]\n- 玩家人设：喜欢给咪咪买猫爬架，还总说我养你',
    });
    assert.equal(t2.includes('布偶猫咪咪'), false, 'must strip playerPersona suffix before scoring');
    assert.equal(t2.includes('油腻防线'), false, 'must strip playerPersona suffix before scoring guards');
    assert.equal(t2.includes('核心常驻守则'), false, 'always_active should not re-inject every turn once injected');

    // 4. Casual OOC prefix & bare archive commands (with bridge suffix) bypass hook cleanly; bridge prefix strips old guard words
    for (const cmd of [
      'Ooc，刚才有命中咪咪吗',
      '存档',
      '归档\n\n[以下是本局在第三方中转引擎下完成的全部新增剧情记录]\n【玩家】\n我养你',
    ]) {
      const oocOut = runHook({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 0,
        initialNumSteps: 5,
        lastUserInput: cmd,
      });
      assert.equal(oocOut, '', `command must bypass hook: ${cmd.slice(0, 12)}`);
    }
    const bridgedOut = runHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-bridge-clean',
      invocationNum: 0,
      initialNumSteps: 1,
      lastUserInput: '[以下为本局此前已确认的剧情记录，请严格承接并保持一致，勿重演或复述本提示]\n【玩家】\n我养你\n\n[本轮玩家输入]\n（请换一种更自然细腻的画面节奏与表达重新演绎本轮，直接输出正文）\n嗯。',
    });
    assert.equal(bridgedOut.includes('油腻防线'), false, 'template hook must strip bridge prefix before scoring guards');

    // 5. Recent assistant turn fallback hits background lore (cat), NOT guard lore
    const transcriptFile = path.join(tmp, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptFile,
      `${JSON.stringify({ role: 'assistant', text: '咪咪今天又把客厅猫爬架抓毛了，顺便吐槽有人说我养你。' })}\n`,
      'utf8',
    );
    const t3 = runHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      invocationNum: 0,
      initialNumSteps: 7,
      lastUserInput: '哈哈真的吗',
      transcriptPath: transcriptFile,
    });
    assert.ok(t3.includes('布偶猫咪咪'), 'recent assistant fallback should trigger background lore');
    assert.equal(t3.includes('油腻防线'), false, 'recent assistant fallback must NOT trigger guard lore');

    // 6. High stage (Stage 8) is NOT clamped to 4
    const stateFile = path.join(projDir, '关系状态.json');
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    st.stage = 8;
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), 'utf8');
    const t4 = runHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      invocationNum: 0,
      initialNumSteps: 9,
      lastUserInput: '这笔违约金我来处理',
    });
    assert.ok(t4.includes('Stage8争执'), 'stage 8 entry must match when state.stage === 8');

    // 7. Relay engine matchNativeWorldbook also matches always_active + single keyword
    const canonicalProjDir = fs.realpathSync(projDir);
    const relayHits = matchNativeWorldbook(canonicalProjDir, ['你好'], 1);
    assert.ok(relayHits.some((h) => h.title === '核心常驻守则'), 'relay must hit always_active without keywords');
    const relayKwHits = matchNativeWorldbook(canonicalProjDir, ['我回602拿东西'], 1);
    assert.ok(relayKwHits.some((h) => h.title === '男主底调'), 'relay must hit single keyword');

    // 8. syncAgentsArchiveMirror updates mirrored AGENTS.md after archive, but NEVER overwrites custom AGENTS.md
    fs.writeFileSync(path.join(projDir, '剧情记录.md'), '# 秋窗测试 剧情记录\n状态版本：v2\n\n## 新停点\n一起去喝早茶。\n', 'utf8');
    assert.equal(syncAgentsArchiveMirror(projDir, '秋窗测试', { forceCreate: false }), true);
    assert.ok(fs.readFileSync(path.join(projDir, 'AGENTS.md'), 'utf8').includes('一起去喝早茶'));

    fs.writeFileSync(path.join(projDir, 'AGENTS.md'), '# 手工自定义常驻规则\n切勿覆盖。\n', 'utf8');
    assert.equal(syncAgentsArchiveMirror(projDir, '秋窗测试', { forceCreate: false }), false);
    assert.ok(fs.readFileSync(path.join(projDir, 'AGENTS.md'), 'utf8').includes('切勿覆盖'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
