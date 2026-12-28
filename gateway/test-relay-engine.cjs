'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const {
  parseRelayModelId,
  makeRelayModelId,
  maskApiKey,
  normalizeBaseUrl,
  isSafeLinearRegex,
  buildEndpointUrl,
  applyReasoningEffortToBody,
  selectStableHistoryWindow,
  buildRelayPromptPayload,
  createThinkTagFilter,
  createRelayManager,
} = require('./relay-engine.cjs');

describe('relay-engine core helpers', () => {
  it('parses valid relay model IDs including slash namespaces and rejects invalid ones', () => {
    const p1 = parseRelayModelId('relay:rp_1a2b3c4d5e:deepseek/deepseek-chat-v3');
    assert.deepEqual(p1, { profileId: 'rp_1a2b3c4d5e', modelId: 'deepseek/deepseek-chat-v3' });
    assert.equal(makeRelayModelId('rp_1a2b3c4d5e', 'gpt-4o'), 'relay:rp_1a2b3c4d5e:gpt-4o');
    assert.equal(parseRelayModelId('gemini-4-neon-medium'), null);
    assert.equal(parseRelayModelId('relay:bad_id:gpt-4o'), null);
    assert.equal(parseRelayModelId('relay:rp_1a2b3c4d5e:bad model space'), null);
  });

  it('masks API keys safely without exposing raw secrets', () => {
    assert.equal(maskApiKey('sk-1234567890abcdef'), 'sk-••••cdef');
    assert.equal(maskApiKey('short'), 'sh••••');
    assert.equal(maskApiKey(''), '');
  });

  it('normalizes Base URLs and prevents /v1/v1 duplication across all 3 protocols', () => {
    assert.equal(normalizeBaseUrl('https://relay.example.com///'), 'https://relay.example.com');
    assert.equal(normalizeBaseUrl('file:///etc/passwd'), null);
    assert.equal(normalizeBaseUrl('https://user:pass@relay.example.com'), null);
    assert.equal(normalizeBaseUrl('https://relay.example.com/v1?tenant=a'), null);

    // ReDoS protection
    assert.equal(isSafeLinearRegex('买单|AA|转回'), true);
    assert.equal(isSafeLinearRegex('(a+)+$'), false);
    assert.equal(isSafeLinearRegex('(a*)*b'), false);
    assert.equal(isSafeLinearRegex('(?=foo)bar'), false);

    assert.equal(
      buildEndpointUrl('openai', 'https://relay.example.com', 'chat'),
      'https://relay.example.com/v1/chat/completions',
    );
    assert.equal(
      buildEndpointUrl('openai', 'https://relay.example.com/v1', 'chat'),
      'https://relay.example.com/v1/chat/completions',
    );
    assert.equal(
      buildEndpointUrl('openai', 'https://relay.example.com/v1/chat/completions', 'models'),
      'https://relay.example.com/v1/models',
    );
    assert.equal(
      buildEndpointUrl('anthropic', 'https://relay.example.com/v1', 'chat'),
      'https://relay.example.com/v1/messages',
    );
    assert.equal(
      buildEndpointUrl('gemini', 'https://relay.example.com', 'chat', 'gemini-2.5-pro'),
      'https://relay.example.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
  });

  it('filters inline <think> tags cleanly across split stream chunks', () => {
    let prose = '';
    let thoughtHits = 0;
    const f = createThinkTagFilter(
      (d) => { prose += d; },
      () => { thoughtHits += 1; },
    );
    f.push('先');
    f.push('<thi');
    f.push('nk>秘密思考');
    f.push('内容</thi');
    f.push('nk>后正文');
    f.flush();
    assert.equal(prose, '先后正文');
    assert.ok(thoughtHits >= 1);
  });

  it('maps reasoning effort accurately across OpenAI, Anthropic, and Gemini protocols', () => {
    const oai = applyReasoningEffortToBody('openai', { model: 'o3', messages: [] }, 'high');
    assert.equal(oai.reasoning_effort, 'high');
    const oaiAuto = applyReasoningEffortToBody('openai', { model: 'gpt-4o', messages: [] }, 'auto');
    assert.equal(oaiAuto.reasoning_effort, undefined);

    const ant = applyReasoningEffortToBody('anthropic', { model: 'claude', max_tokens: 4096, temperature: 0.8 }, 'high', 4096);
    assert.deepEqual(ant.thinking, { type: 'enabled', budget_tokens: 12288 });
    assert.ok(ant.max_tokens >= 16384);
    assert.equal(ant.temperature, undefined); // Anthropic forbids temperature when thinking enabled

    const antOff = applyReasoningEffortToBody('anthropic', { model: 'claude', max_tokens: 4096, temperature: 0.7 }, 'off');
    assert.deepEqual(antOff.thinking, { type: 'disabled' });
    assert.equal(antOff.temperature, 0.7);

    const gem25 = applyReasoningEffortToBody('gemini', { contents: [] }, 'medium', null, 'gemini-2.5-pro');
    assert.deepEqual(gem25.generationConfig.thinkingConfig, { thinkingBudget: 8192, includeThoughts: true });
    const gem25Off = applyReasoningEffortToBody('gemini', { contents: [] }, 'off', null, 'gemini-2.5-pro');
    assert.deepEqual(gem25Off.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    const gem4 = applyReasoningEffortToBody('gemini', { contents: [] }, 'medium', null, 'gemini-4-neon');
    assert.deepEqual(gem4.generationConfig.thinkingConfig, { thinkingLevel: 'MEDIUM', includeThoughts: true });
    const gem4Off = applyReasoningEffortToBody('gemini', { contents: [] }, 'off', null, 'gemini-4-neon');
    assert.deepEqual(gem4Off.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  });
});

describe('relay-engine CRUD, worldbook context & live mock SSE streaming', () => {
  it('stores profiles with 0600, masks keys in public view, and preserves saved key on partial edit', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-store-'));
    try {
      const mgr = createRelayManager(tmp);
      const created = mgr.upsertProfile({
        name: '测试中转',
        protocol: 'openai',
        baseUrl: 'https://relay.test/v1',
        apiKey: 'sk-secret-key-9876',
        defaultModel: 'deepseek-chat',
      });
      assert.equal(created.hasApiKey, true);
      assert.equal(created.apiKeyMasked, 'sk-••••9876');
      assert.equal(created.apiKey, undefined);

      const st = fs.statSync(path.join(tmp, 'relay-profiles.json'));
      assert.equal(st.mode & 0o777, 0o600);

      // Edit name without re-sending apiKey -> keeps saved key
      const updated = mgr.upsertProfile({ id: created.id, name: '改名中转' });
      assert.equal(updated.name, '改名中转');
      assert.equal(updated.apiKeyMasked, 'sk-••••9876');
      assert.equal(mgr.getProfileById(created.id).apiKey, 'sk-secret-key-9876');

      // Origin change without re-entering API key must be rejected to prevent accidental key export
      assert.throws(() => {
        mgr.upsertProfile({ id: created.id, name: '改名中转', baseUrl: 'https://evil.other/v1' });
      }, /域名已变更/);

      assert.equal(mgr.deleteProfile(created.id), true);
      assert.equal(mgr.listPublicProfiles().length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('assembles fixed system prefix + dynamic worldbook match + director notes cleanly', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-rp-'));
    try {
      fs.writeFileSync(path.join(proj, 'GEMINI.md'), '# 女主人设\n温柔独立\n@[剧情记录](/abs/剧情记录.md)');
      fs.writeFileSync(path.join(proj, '剧情记录.md'), '## 1 停点\n两人在书铺喝茶。');
      fs.writeFileSync(path.join(proj, '关系状态.json'), JSON.stringify({ state_version: 5, stage: 3, story_date: '周三 15:00', recent_summary: '喝茶聊天' }));
      fs.mkdirSync(path.join(proj, '世界书'));
      fs.writeFileSync(
        path.join(proj, '世界书/index.json'),
        JSON.stringify({ entries: [{ id: 'cat', title: '橘猫设定', file: 'cat.md', keywords: ['橘猫'], priority: 10, min_stage: 0, max_stage: 7 }] }),
      );
      fs.writeFileSync(path.join(proj, '世界书/cat.md'), '店门口常有一只三花橘猫来蹭火腿肠。');

      const built = buildRelayPromptPayload({
        canonicalProjectDir: fs.realpathSync(proj),
        session: { messages: [{ role: 'user', text: '刚才门口有猫吗', isOoc: false }] },
        message: '我摸了摸门口那只橘猫',
        directorNotes: ['这轮把光线写柔和些'],
      });
      assert.ok(built.systemPrompt.includes('两人在书铺喝茶'));
      assert.ok(!built.systemPrompt.includes('这轮把光线写柔和些')); // dynamic note must NOT pollute fixed prefix!
      assert.equal(built.matchedLoreCount, 1);
      const lastUser = built.turns[built.turns.length - 1].content;
      assert.ok(lastUser.includes('橘猫设定'));
      assert.ok(lastUser.includes('这轮把光线写柔和些'));
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('tests /v1/models and streams OpenAI SSE deltas + usage end-to-end against local mock server', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sse-'));
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models' && req.method === 'GET') {
        assert.equal(req.headers.authorization, 'Bearer sk-mock-12345678');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'claude-sonnet-4-6' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"choices":[{"delta":{"reasoning_content":"思考一下"}}]}\n\n');
        // Multiline SSE data frame + trailing '<' literal char test
        res.write('data: {"choices":[{"delta":\ndata: {"content":"她抬眼看了过来，"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"嘴角轻轻一弯<"}}]}\n\n');
        res.write('data: {"choices":[],"usage":{"prompt_tokens":1200,"prompt_tokens_details":{"cached_tokens":900},"completion_tokens":135,"completion_tokens_details":{"reasoning_tokens":100},"total_tokens":1335}}\n\n');
        res.write('data: [DONE]\n\n');
        // Keep response open slightly to verify [DONE] closes stream cleanly without hanging!
        setTimeout(() => { try { res.end(); } catch {} }, 200);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const mgr = createRelayManager(tmp);
      const prof = mgr.upsertProfile({
        name: '本地模拟站',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'sk-mock-12345678',
        defaultModel: 'deepseek-chat',
      });
      const tested = await mgr.testAndFetchModels({ id: prof.id });
      assert.equal(tested.ok, true);
      assert.deepEqual(tested.models, ['claude-sonnet-4-6', 'deepseek-chat']);

      const result = await new Promise((resolve, reject) => {
        const deltas = [];
        let sawThinking = false;
        mgr.streamRelayChat({
          profile: mgr.getProfileById(prof.id),
          modelId: 'deepseek-chat',
          systemPrompt: 'sys',
          turns: [{ role: 'user', content: '你好' }],
          onStatus: (stage) => { if (stage === 'thinking') sawThinking = true; },
          onDelta: (d) => deltas.push(d),
          onDone: (text, usage) => resolve({ text, usage, deltas, sawThinking }),
          onError: (err) => reject(new Error(err)),
        });
      });

      assert.equal(result.sawThinking, true);
      assert.equal(result.text, '她抬眼看了过来，嘴角轻轻一弯<');
      assert.equal(result.usage.cache_read_tokens, 900);
      assert.equal(result.usage.input_tokens, 300);
      assert.equal(result.usage.output_tokens, 135);
      assert.equal(result.usage.thinking_tokens, 100);
      assert.equal(result.usage.total_tokens, 1335);
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('matches v2 worldbook object regex_patterns with exclude_patterns & stage caps', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-lore-v2-'));
    try {
      fs.mkdirSync(path.join(proj, '世界书'));
      fs.writeFileSync(path.join(proj, 'GEMINI.md'), '# 规则');
      fs.writeFileSync(path.join(proj, '关系状态.json'), JSON.stringify({ state_version: 2, stage: 4 }));
      fs.writeFileSync(
        path.join(proj, '世界书/index.json'),
        JSON.stringify({
          entries: [
            {
              id: 'guard_traps',
              file: 'guard.md',
              title: '踩雷防线',
              category: 'guard',
              priority: 100,
              min_score: 3,
              keyword_weight: 3,
              keywords: [{ text: '贵重礼物', weight: 3 }],
              regex_patterns: [
                { pattern: '(?:转账|红包|塞钱).{0,12}(?:几百|一千|收下|生活费)', weight: 3 },
                { pattern: '牵手|表白', weight: 3, max_stage: 2 },
              ],
              exclude_patterns: ['(?:买书|书款).{0,10}(?:转账给你|转给你)'],
            },
          ],
        }),
      );
      fs.writeFileSync(path.join(proj, '世界书/guard.md'), '收到异常红包转账要守界拒绝。');

      // Stage 4 should skip max_stage=2 regex
      const pStageSkip = buildRelayPromptPayload({
        canonicalProjectDir: fs.realpathSync(proj),
        session: { messages: [] },
        message: '我想牵手表白',
      });
      assert.equal(pStageSkip.matchedLoreCount, 0);

      // Excluded benign phrase should NOT trigger
      const pExcluded = buildRelayPromptPayload({
        canonicalProjectDir: fs.realpathSync(proj),
        session: { messages: [] },
        message: '买书的书款我转账给你',
      });
      assert.equal(pExcluded.matchedLoreCount, 0);

      // Real v2 object regex should trigger!
      const pHit = buildRelayPromptPayload({
        canonicalProjectDir: fs.realpathSync(proj),
        session: { messages: [] },
        message: '给你发个红包一千收下吧',
      });
      assert.equal(pHit.matchedLoreCount, 1);
      assert.ok(pHit.turns[0].content.includes('踩雷防线'));
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('runs relay suggest & rehearse end-to-end against local mock server without AGY CLI', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-aux-'));
    let seenEffort = null;
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        let bodyStr = '';
        req.on('data', (c) => { bodyStr += c; });
        req.on('end', () => {
          const parsedBody = JSON.parse(bodyStr);
          seenEffort = parsedBody.reasoning_effort;
          const isRehearse = parsedBody.messages[0].content.includes('平行推演');
          const content = isRehearse
            ? JSON.stringify({
                reaction: '她动作顿了顿，把杯子放下轻声道：“行啊。”',
                moodShift: '略微放松',
                riskLevel: 'safe',
                riskNote: '顺着聊很稳妥',
                direction: '自然转入下一段日常',
              })
            : JSON.stringify({
                items: [
                  { tone: 'steady', label: '克制留白', hint: '稳住节奏', text: '我顺手去拿条干浴巾递过去：“你先靠会儿。”' },
                  { tone: 'advance', label: '顺势靠近', hint: '拉近一步', text: '我替她把被角掖好：“明天我早点叫你。”' },
                  { tone: 'playful', label: '轻逗试探', hint: '温和打趣', text: '我笑着晃了晃手机：“明天谁赖床谁拎箱子。”' },
                ],
              });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const mgr = createRelayManager(tmp);
      const pub = mgr.upsertProfile({
        name: 'Ts测试站',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'sk-aux-test-1234',
        defaultModel: 'gemini-4-neon',
        reasoningEffort: 'high',
      });
      const profile = mgr.getProfileById(pub.id);

      const sug = await mgr.runRelaySuggest({
        profile,
        modelId: 'gemini-4-neon',
        heroineName: '苏明玥',
        playerName: '顾言',
        mode: 'options',
      });
      assert.equal(sug.ok, true);
      assert.equal(sug.backend, 'relay');
      assert.equal(sug.modelLabel, '中转 · gemini-4-neon');
      assert.equal(sug.items.length, 3);
      assert.equal(seenEffort, 'low'); // high effort capped to snappy low for suggest!

      const reh = await mgr.runRelayRehearse({
        profile,
        modelId: 'gemini-4-neon',
        heroineName: '苏明玥',
        playerName: '顾言',
        draftAction: '我去拿条浴巾垫一下',
      });
      assert.equal(reh.ok, true);
      assert.equal(reh.backend, 'relay');
      assert.equal(reh.riskLevel, 'safe');
      assert.ok(reh.reaction.includes('杯子'));
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves byte-identical prefix across turns: fixed recapSnapshot, persistent worldbook replay & dedup, and hysteresis batch trim', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cache-prefix-'));
    try {
      fs.writeFileSync(path.join(proj, 'GEMINI.md'), '# 女主人设\n独立清醒');
      fs.writeFileSync(path.join(proj, '剧情记录.md'), '## 停点\n书铺夜谈。');
      fs.writeFileSync(path.join(proj, '关系状态.json'), JSON.stringify({ state_version: 9, stage: 4 }));
      fs.mkdirSync(path.join(proj, '世界书'));
      fs.writeFileSync(
        path.join(proj, '世界书/index.json'),
        JSON.stringify({ entries: [{ id: 'bookshop', title: '拾页书铺', file: 'shop.md', keywords: ['书铺', '茶杯'], priority: 10, min_stage: 0, max_stage: 7 }] }),
      );
      fs.writeFileSync(path.join(proj, '世界书/shop.md'), '拾页书铺在老巷尽头，吧台有手冲壶。');
      const dir = fs.realpathSync(proj);
      const recap = '上回末段：她放下茶杯轻声道晚安。';

      // Turn 1: recapSnapshot MUST live in systemPrompt, NOT user[0]
      const t1 = buildRelayPromptPayload({
        canonicalProjectDir: dir,
        session: { recapSnapshot: recap, messages: [] },
        message: '早安',
      });
      assert.ok(t1.systemPrompt.includes(recap));
      assert.equal(t1.turns.length, 1);
      assert.equal(t1.turns[0].content, '早安');

      // Turn 2: triggers worldbook once; Turn 1 prefix (systemPrompt + turns[0]) MUST be byte-identical
      const u1 = { id: 'u1', role: 'user', text: '早安', relayContextSuffix: t1.currentContextSuffix, relayLoreIds: t1.newLoreIds };
      const a1 = { id: 'a1', role: 'assistant', text: '她递来一杯热茶，站在书铺吧台后笑了笑。' };
      const t2 = buildRelayPromptPayload({
        canonicalProjectDir: dir,
        session: { recapSnapshot: recap, messages: [u1, a1] },
        message: '我走到书铺吧台边',
      });
      assert.equal(t2.systemPrompt, t1.systemPrompt);
      assert.equal(t2.turns[0].content, t1.turns[0].content);
      assert.equal(t2.matchedLoreCount, 1);
      assert.deepEqual(t2.newLoreIds, ['bookshop']);
      assert.ok(t2.currentContextSuffix.includes('拾页书铺'));

      // Turn 3: replays Turn 2's suffix verbatim AND deduplicates 'bookshop' so it is NOT re-injected!
      const u2 = { id: 'u2', role: 'user', text: '我走到书铺吧台边', relayContextSuffix: t2.currentContextSuffix, relayLoreIds: t2.newLoreIds };
      const a2 = { id: 'a2', role: 'assistant', text: '书铺里茶香四溢。' };
      const t3 = buildRelayPromptPayload({
        canonicalProjectDir: dir,
        session: { recapSnapshot: recap, messages: [u1, a1, u2, a2], relayTrimAnchorId: t2.nextTrimAnchorId },
        message: '继续看看书铺里的书',
      });
      assert.equal(t3.systemPrompt, t2.systemPrompt);
      assert.equal(t3.turns[0].content, t2.turns[0].content);
      assert.equal(t3.turns[1].content, t2.turns[1].content);
      assert.equal(t3.turns[2].content, t2.turns[2].content);
      assert.equal(t3.matchedLoreCount, 0);
      assert.equal(t3.turns[4].content, '继续看看书铺里的书');

      // Hysteresis batch trimming: once >44 messages, trims a batch and locks the new anchor across subsequent turns
      const longMsgs = [];
      for (let i = 0; i < 24; i++) {
        longMsgs.push({ id: `u_${i}`, role: 'user', text: `问${i}` });
        longMsgs.push({ id: `a_${i}`, role: 'assistant', text: `答${i}` });
      }
      const w1 = selectStableHistoryWindow(longMsgs, 'u_0');
      assert.ok(w1.merged.length <= 32, `expected batch trim <= 32, got ${w1.merged.length}`);
      assert.ok(w1.nextTrimAnchorId && w1.nextTrimAnchorId !== 'u_0');
      // Appending 2 more messages MUST preserve the exact same anchor and leading messages!
      const longMsgsNext = [...longMsgs, { id: 'u_24', role: 'user', text: '问24' }, { id: 'a_24', role: 'assistant', text: '答24' }];
      const w2 = selectStableHistoryWindow(longMsgsNext, w1.nextTrimAnchorId);
      assert.equal(w2.nextTrimAnchorId, w1.nextTrimAnchorId);
      assert.equal(w2.merged[0].content, w1.merged[0].content);

      // Oversized final user+assistant pair (>70k chars) must still retain the last pair instead of wiping history!
      const hugeMsgs = [
        { id: 'u_old', role: 'user', text: '旧问题' },
        { id: 'a_old', role: 'assistant', text: '旧回答' },
        { id: 'u_big', role: 'user', text: '大'.repeat(40_000) },
        { id: 'a_big', role: 'assistant', text: '长'.repeat(40_000) },
      ];
      const wHuge = selectStableHistoryWindow(hugeMsgs, 'u_old');
      assert.equal(wHuge.merged.length, 2);
      assert.equal(wHuge.nextTrimAnchorId, 'u_big');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('forwards sessionId sticky routing field and never zeroes cache_read_tokens on trailing SSE usage frame', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sticky-'));
    let seenOpenAiUser = null;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}');
        if (req.url === '/v1/chat/completions') {
          seenOpenAiUser = parsed.user;
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"choices":[{"delta":{"content":"你好"}}],"usage":{"prompt_tokens":1000,"prompt_tokens_details":{"cached_tokens":800},"completion_tokens":10}}\n\n');
          // Trailing summary chunk omits cached_tokens -> must NOT wipe cache_read_tokens back to 0!
          res.write('data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":12,"total_tokens":1012}}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const mgr = createRelayManager(tmp);
      const prof = mgr.upsertProfile({
        name: '粘性测试站',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'sk-sticky-test-1234',
        defaultModel: 'gemini-4-neon',
      });
      const res = await new Promise((resolve, reject) => {
        mgr.streamRelayChat({
          profile: mgr.getProfileById(prof.id),
          modelId: 'gemini-4-neon',
          systemPrompt: 'sys',
          turns: [{ role: 'user', content: 'hi' }],
          sessionId: 'app_sticky_001',
          onDone: (text, usage) => resolve({ text, usage }),
          onError: (e) => reject(new Error(e)),
        });
      });
      assert.ok(typeof seenOpenAiUser === 'string' && seenOpenAiUser.startsWith('zj_') && seenOpenAiUser !== 'app_sticky_001');
      assert.equal(res.usage.cache_read_tokens, 800);
      assert.equal(res.usage.input_tokens, 200);
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('systemPromptMode=user_turn embeds system prompt in fixed Turn-0 user/assistant across OpenAI, Gemini, and Anthropic', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-systurn-'));
    const seenBodies = {};
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (req.url.includes('/chat/completions')) {
          seenBodies.openai = parsed;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok-oai' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else if (req.url.includes(':streamGenerateContent')) {
          seenBodies.gemini = parsed;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok-gem' }] }, finishReason: 'STOP' }] })}\n\n`);
          res.end();
        } else if (req.url.includes('/messages')) {
          seenBodies.anthropic = parsed;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok-ant' } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
          res.end();
        } else {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const mgr = createRelayManager(tmp);
      const base = `http://127.0.0.1:${port}`;
      const pDefault = mgr.upsertProfile({ name: 'Default', protocol: 'openai', baseUrl: base, apiKey: 'sk-test-default', defaultModel: 'm1' });
      assert.equal(pDefault.systemPromptMode, 'system');
      assert.throws(() => mgr.upsertProfile({ id: pDefault.id, systemPromptMode: 'invalid' }), /系统提示词模式/);

      const pOai = mgr.upsertProfile({ name: 'OAI', protocol: 'openai', baseUrl: base, apiKey: 'sk-test-oai', defaultModel: 'm1', systemPromptMode: 'user_turn' });
      assert.equal(pOai.systemPromptMode, 'user_turn');
      // Partial update preserves systemPromptMode
      const pOaiUpdated = mgr.upsertProfile({ id: pOai.id, reasoningEffort: 'low' });
      assert.equal(pOaiUpdated.systemPromptMode, 'user_turn');

      const pGem = mgr.upsertProfile({ name: 'GEM', protocol: 'gemini', baseUrl: base, apiKey: 'sk-test-gem', defaultModel: 'gemini-4-neon', systemPromptMode: 'user_turn' });
      const pAnt = mgr.upsertProfile({ name: 'ANT', protocol: 'anthropic', baseUrl: base, apiKey: 'sk-test-ant', defaultModel: 'claude-test', systemPromptMode: 'user_turn' });

      const runOne = (prof, modelId, turns) => new Promise((resolve, reject) => {
        mgr.streamRelayChat({
          profile: mgr.getProfileById(prof.id),
          modelId,
          systemPrompt: '长海求婚设定正文',
          turns,
          onDone: (text) => resolve(text),
          onError: (e) => reject(new Error(e)),
        });
      });

      const turns3 = [
        { role: 'user', content: '第一句' },
        { role: 'assistant', content: '第一答' },
        { role: 'user', content: '第二句' },
      ];
      assert.equal(await runOne(pOai, 'm1', turns3), 'ok-oai');
      assert.equal(seenBodies.openai.messages.some((m) => m.role === 'system'), false);
      assert.equal(seenBodies.openai.messages[0].role, 'user');
      assert.ok(seenBodies.openai.messages[0].content.includes('长海求婚设定正文'));
      assert.equal(seenBodies.openai.messages[1].role, 'assistant');
      assert.equal(seenBodies.openai.messages[2].content, '第一句');

      assert.equal(await runOne(pGem, 'gemini-4-neon', turns3), 'ok-gem');
      assert.equal(seenBodies.gemini.systemInstruction, undefined);
      assert.equal(seenBodies.gemini.contents[0].role, 'user');
      assert.ok(seenBodies.gemini.contents[0].parts[0].text.includes('长海求婚设定正文'));
      assert.equal(seenBodies.gemini.contents[1].role, 'model');
      assert.equal(seenBodies.gemini.contents[2].parts[0].text, '第一句');

      assert.equal(await runOne(pAnt, 'claude-test', turns3), 'ok-ant');
      assert.equal(seenBodies.anthropic.system, undefined);
      assert.equal(seenBodies.anthropic.messages[0].role, 'user');
      assert.deepEqual(seenBodies.anthropic.messages[0].content[0].cache_control, { type: 'ephemeral' });
      assert.equal(seenBodies.anthropic.messages[1].role, 'assistant');
      // Second breakpoint remains on turns[length - 2] (index 2 + 1 = 3)
      assert.deepEqual(seenBodies.anthropic.messages[3].content[0].cache_control, { type: 'ephemeral' });
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('suppresses recapSnapshot on v0 state_version or opening command while keeping byte-identical prefix', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v0-recap-'));
    try {
      fs.writeFileSync(path.join(proj, 'GEMINI.md'), '# 测试书\n自然烟火');
      fs.writeFileSync(path.join(proj, '剧情记录.md'), '状态版本：v0\n## 停点\n待开局。');
      fs.writeFileSync(path.join(proj, '关系状态.json'), JSON.stringify({ state_version: 0, stage: 1 }));
      const dir = fs.realpathSync(proj);
      const stale = '旧局残影：黄芷晴在停车场举着手机';

      // Case 1: state_version=0 suppresses recapSnapshot even if session carries one
      const v0Turn = buildRelayPromptPayload({
        canonicalProjectDir: dir,
        session: { recapSnapshot: stale, recapVersion: 5, messages: [] },
        message: '坐下拼粥',
      });
      assert.equal(v0Turn.systemPrompt.includes(stale), false);

      // Case 2: state_version=5 with recapVersion=0 also suppresses recapSnapshot
      fs.writeFileSync(path.join(proj, '关系状态.json'), JSON.stringify({ state_version: 5, stage: 2 }));
      const rv0Turn = buildRelayPromptPayload({
        canonicalProjectDir: dir,
        session: { recapSnapshot: stale, recapVersion: 0, messages: [] },
        message: '继续',
      });
      assert.equal(rv0Turn.systemPrompt.includes(stale), false);

      // Case 3: state_version=5 but Turn 1 is bare opening command -> Turn 1 & Turn 2 both drop recap and stay byte-identical
      const t1 = buildRelayPromptPayload({
        canonicalProjectDir: dir,
        session: { recapSnapshot: stale, recapVersion: 5, messages: [] },
        message: '开始',
      });
      const t2 = buildRelayPromptPayload({
        canonicalProjectDir: dir,
        session: {
          recapSnapshot: stale,
          recapVersion: 5,
          messages: [
            { id: 'u1', role: 'user', text: '开始' },
            { id: 'a1', role: 'assistant', text: '陈记排档亮着暖黄灯。' },
          ],
        },
        message: '坐下拼粥',
      });
      assert.equal(t1.systemPrompt.includes(stale), false);
      assert.equal(t2.systemPrompt.includes(stale), false);
      assert.equal(t2.systemPrompt, t1.systemPrompt);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});
