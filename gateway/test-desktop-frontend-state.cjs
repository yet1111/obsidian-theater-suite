'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = __dirname;
const assets = path.join(root, 'desktop/assets');
const mod = name => import(pathToFileURL(path.join(assets, name + '.mjs')));
const chapter = (id = 'app_a', project = 'book') => ({
  project: { id: project, title: project }, activeSource: 'app', activeSessionId: id, activeModel: 'official',
  sessions: ['app_a', 'app_f_b'].map(id => ({ id, source: 'app', title: id, turns: 1 })),
  canSend: true, messages: [], moment: {}, prefs: {}
});

test('SSE 分片、多行 JSON、注释、CR/LF、截断和缓冲上限', async () => {
  const { createSseFrameParser } = await mod('api-client');
  const frames = [], parser = createSseFrameParser(f => frames.push(f));
  for (const ch of ': ping\r\n\r\nid: 2\revent: delta\rdata: {"text":\rdata: "春天"}\r\revent: unfinished\n') parser.push(ch);
  assert.deepEqual(frames, [{ id: '2', event: 'delta', data: { text: '春天' } }]);
  assert.throws(() => createSseFrameParser(() => {}, 5).push('春天'), /大小/);
  assert.throws(() => createSseFrameParser(() => {}, 100, 2).push(':p\n:p\n:p\n'), /行数/);
  assert.throws(() => parser.push('data: {\n\n'), SyntaxError);
});

test('launch 只读一次，CSRF 随会话清除；GET/POST 流均支持跨字节 UTF-8', async () => {
  const { takeLaunchToken, createApiClient } = await mod('api-client');
  const loc = new URL('http://localhost/desktop/?x=1#launch=once&tab=book');
  const history = { state: {}, replaceState(_state, _title, url) { loc.href = new URL(url, loc).href; } };
  assert.equal(takeLaunchToken(loc, history), 'once');
  assert.equal(loc.search + loc.hash, '?x=1#tab=book');
  assert.equal(takeLaunchToken(loc, history), '');
  const calls = [];
  const api = createApiClient(async (url, opts) => {
    calls.push({ url, ...opts });
    if (url.endsWith('/login')) return Response.json({ csrfToken: 'volatile' });
    if (url.endsWith('/logout')) return Response.json({ loggedOut: true });
    const bytes = new TextEncoder().encode('event: delta\ndata: {"text":"春"}\n\n');
    return new Response(new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); } }),
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await api.post('desktop/auth/login', { launchToken: 'once' });
  const out = [];
  await api.stream('chat/stream', { body: { message: '我' } }, f => out.push(f.data.text));
  await api.stream('chat/resume', { query: { taskId: 'a b', afterSeq: 0 } }, f => out.push(f.data.text));
  await api.post('desktop/auth/logout', {});
  await api.stream('chat/stream', { body: {} }, () => {});
  assert.deepEqual(out, ['春', '春']);
  assert.equal(calls[1].headers['X-ZJ-CSRF-Token'], 'volatile');
  assert.equal(calls[2].url, '/__app_api/chat/resume?taskId=a+b&afterSeq=0');
  assert.equal(calls[2].body, undefined);
  assert.equal(calls[3].headers['X-ZJ-CSRF-Token'], 'volatile');
  assert.equal(calls[4].headers['X-ZJ-CSRF-Token'], undefined);
});

test('章节筛选、模型分组、跨书同名章节及未发草稿隔离', async () => {
  const { createTheaterState, visibleChapters } = await mod('theater-state');
  const t = createTheaterState();
  t.loadShelf({ novels: [{ id: 'book' }], models: [{ id: 'official' }],
    relays: [{ id: 'p', name: '中转', defaultModel: 'm', models: ['m', 'n'] }, { id: 'off', enabled: false }] });
  assert.deepEqual(t.state.novels, [{ id: 'book' }]);
  assert.deepEqual(t.state.groups.map(g => g.models.map(m => m.id)), [['official'], ['relay:p:m', 'relay:p:n']]);
  const sessions = [...chapter().sessions, { id: 'desk', source: 'desktop' }, { id: 'old', source: 'app', archived: true }];
  for (const [filter, ids] of Object.entries({ all: ['app_a', 'app_f_b', 'desk'], app: ['app_a'], fork: ['app_f_b'], desktop: ['desk'] })) {
    assert.deepEqual(visibleChapters(sessions, filter).map(s => s.id), ids);
  }
  t.loadView(chapter()); t.setDraft({ text: '修改', editId: 'u1', original: '未发' });
  t.loadView(chapter('app_a', 'other')); assert.equal(t.draft().text, '');
  t.loadView(chapter()); assert.equal(t.draft().original, '未发');
  t.reset(); t.loadView(chapter()); assert.equal(t.draft().text, '');
});

test('剧本分词、差异、可选档案 JSON、关系记忆、原图和结构化预演', async () => {
  const prose = await mod('prose-format'), { computeLineDiff } = await mod('line-diff');
  assert.deepEqual(prose.splitProseParagraphs('春\r\n\r\n夏'), ['春', '夏']);
  assert.deepEqual(prose.tokenizeProseParagraph('她“春”（想）').map(t => t.kind), ['plain', 'dialogue', 'thought']);
  assert.deepEqual(prose.tokenizeProseParagraph('> *留白*'), [{ kind: 'thought', text: '留白' }]);
  assert.deepEqual(prose.tokenizeProseParagraph('**"开门"**'), [{ kind: 'dialogue', text: '"开门"' }]);
  const diff = computeLineDiff('春\n秋', '春\n夏');
  assert.deepEqual(diff.stats, { added: 1, removed: 1, unchanged: 1 });
  assert.deepEqual(diff.hunks.map(h => h.type), ['eq', 'del', 'add']);
  const { checkMergedFiles } = await mod('merge-desk');
  assert.throws(() => checkMergedFiles({ 'record.md': '', 'state.json': '{' }), /语法/);
  assert.throws(() => checkMergedFiles({ 'record.md': '', 'cast_memory.json': '[]' }), /对象/);
  assert.deepEqual(checkMergedFiles({ 'record.md': '旧书' }), { 'record.md': '旧书' });
  const { relationOverview, galleryItems } = await mod('right-inspector');
  const view = chapter();
  view.moment = { arrangements: ['周三'], stopPoint: '门口' };
  const r = relationOverview(view, { 'state.json': '{"cooldown_active":false,"unlocked_facts":["朋友"]}',
    'cast_memory.json': '{"actors":{"npc":{"memory":["会面"]}}}' });
  assert.deepEqual(r.facts, ['周三', '朋友']); assert.deepEqual(r.actors[0][1].memory, ['会面']);
  assert.ok(r.fields.some(([k, v]) => k === '冷静期' && v === '未开启'));
  view.scenes = [{ id: 's', fullUrl: 'full', thumbUrl: 'thumb' }];
  assert.equal(galleryItems(view)[0].fullUrl, 'full');
  const { archivePreview } = await mod('director-and-archive');
  const preview = archivePreview({ newVersion: 2, coveredTurns: [{ id: 'u' }], preview: { recordBytes: 50, recordBudgetBytes: 12000 } });
  assert.ok(preview.some(([, v]) => v === '50 / 12000 字节'));
});

// Drive real controller bindings with the IDs and data attributes from the shipped HTML.
function documentFixture() {
  const ids = new Map(), groups = new Map();
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.value = ''; this.ownerDocument = doc; }
    append(...nodes) { this.children.push(...nodes); }
    insertBefore(n, before) {
      this.children = this.children.filter(x => x !== n);
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, n);
    }
    removeChild(n) { this.children.splice(this.children.indexOf(n), 1); }
    getBoundingClientRect() { return { top: this.top || 0, bottom: this.bottom || 0 }; }
    appendChild(n) { this.append(n); }
    replaceChildren(...nodes) { this.children = nodes; this.textContent = ''; }
    setAttribute(k, v) { this.attributes[k] = v; }
    removeAttribute(k) { delete this[k]; }
    get options() { return this.children.flatMap(c => c.tag === 'optgroup' ? c.children : [c]); }
    focus() {}
    click() { if (!this.disabled) return this.onclick?.({ target: this }); }
  }
  const doc = { createElement: tag => new Element(tag), createTextNode: t => ({ textContent: t }),
    getElementById: id => { assert.ok(ids.has(id), id); return ids.get(id); },
    querySelectorAll: selector => groups.get(selector) || [], addEventListener() {}, documentElement: { dataset: {} } };
  const html = fs.readFileSync(path.join(root, 'desktop/index.html'), 'utf8');
  for (const match of html.matchAll(/<([\w-]+)([^>]*?)>/gs)) {
    const el = new Element(match[1]), attrs = match[2], id = attrs.match(/\bid="([^"]+)"/);
    if (id) ids.set(id[1], el);
    el.hidden = /\bhidden\b/.test(attrs);
    for (const [, key, value] of attrs.matchAll(/\bdata-([\w-]+)="([^"]+)"/g)) {
      el.dataset[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
      const selector = '[data-' + key + ']';
      if (!groups.has(selector)) groups.set(selector, []);
      groups.get(selector).push(el);
    }
  }
  return doc;
}

test('坏档案独立降级，保留另一侧信息及关系摘要', async () => {
  const { relationOverview } = await mod('right-inspector');
  const v = chapter();
  const r = relationOverview(v, { 'state.json': '{', 'cast_memory.json': '{"actors":{"npc":{"name":"同学"}}}' });
  assert.equal(r.actors.length, 1);
  assert.match(JSON.stringify(r.fields), /state.json/);
  const s = relationOverview(v, { 'state.json': '{"stage":3}', 'cast_memory.json': 'null' });
  assert.ok(s.fields.some(([, value]) => value === 3));
  assert.match(JSON.stringify(s.fields), /cast_memory.json/);
});

test('切版本复用消息节点，内容上方高度变化时保持可见锚点', async t => {
  globalThis.document = documentFixture(); t.after(() => delete globalThis.document);
  const { renderReader } = await mod('reader-view');
  const $ = document.getElementById, v = chapter(), list = $('messages-container');
  const timeline = $('reader-timeline');
  Object.assign(timeline, { scrollTop: 250, scrollHeight: 1200, clientHeight: 400, top: 0, bottom: 400 });
  v.messages = ['首段', '旧版', '锚点'].map((text, i) => ({ text, id: String(i), role: 'assistant' }));
  renderReader(v, {});
  const [first, second, anchor] = list.children;
  const paragraph = first.children[1].children[0];
  anchor.getBoundingClientRect = () => {
    const text = list.children[1].children[1].children[0].children[0].textContent;
    return { top: text === '旧版' ? 10 : 90, bottom: 200 };
  };
  v.messages[1].text = '新版本';
  renderReader(v, {});
  assert.ok(first === list.children[0] && second === list.children[1] && anchor === list.children[2]);
  assert.equal(first.children[1].children[0], paragraph);
  assert.equal(timeline.scrollTop, 330);
  v.messages.shift();
  v.messages.push({ id: '3', role: 'user', text: '新消息' });
  renderReader(v, {});
  assert.ok(list.children[0] === second && list.children[1] === anchor);
  v.messages.push({ id: '3', role: 'assistant', text: '重复 ID 的旧消息' });
  renderReader(v, {});
  assert.equal(list.children.length, 4);
});

async function openDesktop(t, activeTask = '') {
  const doc = documentFixture(), $ = doc.getElementById;
  let channel, wire;
  const resumes = [], posts = [], variants = [], launches = [], stops = [];
  let reads = 0, auth = 0, gate;
  const timers = new Map(); let now = 0;
  t.mock.method(performance, 'now', () => now);
  class Events extends EventTarget { constructor() { super(); channel = this; } close() { this.closed = true; } }
  const emit = (type, taskId) => channel.dispatchEvent(new MessageEvent(type,
    { data: JSON.stringify({ taskId, projectId: 'book', sessionId: 'app_a' }) }));
  const fetcher = async (url, options) => {
    const u = new URL(url, 'http://localhost'), route = u.pathname.replace('/__app_api/', '');
    if (route === 'desktop/auth/login') {
      launches.push(JSON.parse(options.body));
      return Response.json({ authenticated: true, csrfToken: 'memory' });
    }
    if (route === 'desktop/auth/session') { auth++; return Response.json({ authenticated: true, csrfToken: 'memory' }); }
    if (route === 'chat/cancel') { stops.push(JSON.parse(options.body)); return Response.json({ cancelled: true }); }
    if (route === 'theater') reads++;
    if (route === 'bootstrap') return Response.json({ novels: [{ id: 'book', title: '书' }], models: [{ id: 'official' }] });
    if (route === 'desktop/forks') return Response.json({ totalPendingCount: 0, forks: [] });
    if (route === 'theater') return Response.json({ ...chapter(u.searchParams.get('sessionId') || 'app_a'),
      messages: [{ id: 'u1', role: 'user', text: '上一句' }, { id: 'a1', role: 'assistant', text: '回答',
        activeVariantId: 'v1', variants: [{ id: 'v1' }, { id: 'v2' }] }],
      activeTaskId: activeTask, isGenerating: !!activeTask });
    if (route === 'chat/swipe/select') { variants.push(JSON.parse(options.body)); await gate; return Response.json({ ok: true }); }
    if (route === 'sync/bundle') return Response.json({ archive: { files: {} } });
    if (route === 'desktop/auth/logout') return Response.json({ loggedOut: true });
    if (route === 'chat/resume' || route === 'chat/stream') {
      if (route === 'chat/resume') resumes.push(u.searchParams.toString());
      else { posts.push(JSON.parse(options.body)); activeTask = 'local'; emit('chat_started', activeTask); }
      return new Response(new ReadableStream({ start(c) { wire = c; } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    throw Error('未知接口 ' + route);
  };
  function install(name, value) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  for (const [name, value] of Object.entries({ document: doc, window: new EventTarget(), location: new URL('http://localhost/desktop/'),
    history: { replaceState(_state, _title, url) { location.href = new URL(url, location).href; } },
    localStorage: {}, EventSource: Events, fetch: fetcher, requestAnimationFrame: fn => setTimeout(fn, 0),
    setInterval(fn, ms) {
      const timer = { fn };
      timers.set(timer, ms);
      return timer;
    },
    clearInterval: timer => timers.delete(timer), cancelAnimationFrame: clearTimeout })) install(name, value);
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));
  const sendFrame = (event, data) => wire.enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
  const end = async () => {
    activeTask = '';
    sendFrame('done', { seq: 10 });
    await tick();
    assert.equal(timers.size, 0);
    wire.close();
    await tick();
  };
  await import('./desktop/assets/app.mjs?case=' + encodeURIComponent(t.name)); await tick();
  const toolbar = index => $('messages-container').children[index].children.at(-1).children;
  return { $, toolbar, tick, install, emit, sendFrame, end, resumes, posts, variants, launches, stops, timers,
    get channel() { return channel; }, get wire() { return wire; }, get reads() { return reads; }, get auth() { return auth; },
    set gate(value) { gate = value; }, set now(value) { now = value; } };
}
test('事件总线断线退避', async t => {
  const app = await openDesktop(t), { $, install } = app;
  const scheduled = new Map(), attempts = app.auth;
  install('setTimeout', (fn, ms) => { scheduled.set(fn, ms); return fn; });
  install('clearTimeout', fn => scheduled.delete(fn));
  for (const [i, delay] of [1000, 2000, 4000].entries()) {
    const old = app.channel;
    old.onerror(); old.onerror(); old.onerror();
    assert.equal(old.closed, true);
    assert.deepEqual([...scheduled.values()], [delay]);
    assert.equal(app.auth, attempts + i);
    const [retry] = scheduled.keys();
    scheduled.delete(retry); await retry(); await new Promise(setImmediate);
    assert.notEqual(app.channel, old);
    assert.equal(app.auth, attempts + i + 1);
  }
  app.channel.dispatchEvent(new Event('connected')); await new Promise(setImmediate);
  app.channel.onerror();
  assert.deepEqual([...scheduled.values()], [1000]);
  await $('btn-logout').click();
  assert.equal(scheduled.size, 0);
});
test('切版本单飞和刷新合并', async t => {
  const app = await openDesktop(t), { $, toolbar, tick, variants, emit, channel } = app;
  const before = app.reads;
  let release;
  app.gate = new Promise(resolve => { release = resolve; });
  const button = toolbar(1)[2];
  const pending = button.click();
  button.click(); await tick();
  assert.equal($('btn-send').disabled, true);
  $('composer-input').oninput({ target: { value: '切换中' } });
  $('composer-form').onsubmit({ preventDefault() {} }); await tick();
  assert.equal(app.posts.length, 0);
  assert.equal(variants.length, 1);
  const { operationId, ...body } = variants[0];
  assert.ok(operationId);
  assert.deepEqual(body, { sessionId: 'app_a', msgId: 'a1', variantId: 'v2', expectedActiveVariantId: 'v1' });
  const echo = () => channel.dispatchEvent(new MessageEvent('session_updated',
    { data: JSON.stringify({ sessionId: 'app_a', action: 'swipe_select', operationId }) }));
  echo(); await tick(); release(); await pending; echo(); await tick();
  assert.equal(app.reads, before + 1);
  assert.equal($('btn-send').disabled, false);
  emit('session_updated'); await tick();
  assert.equal(app.reads, before + 2);
});
test('入口接入手机在途任务、本机广播去重、终态刷新、切章及锁定', async t => {
  const app = await openDesktop(t, 'phone'), { $, toolbar, tick, emit, sendFrame, end, resumes, posts, launches, stops, timers } = app;
  assert.deepEqual(resumes, ['taskId=phone&sessionId=app_a&afterSeq=0']); assert.equal($('live-relay-banner').hidden, false);
  await $('btn-cancel-stream').click(); assert.deepEqual(stops[0], { sessionId: 'app_a', taskId: 'phone' });
  assert.deepEqual([...timers.values()], [1000]);
  const status = $('streaming-status'), note = $('streaming-status-note'), clock = $('streaming-elapsed');
  sendFrame('ping', { taskId: 'phone', elapsedMs: 18000, stage: 'thinking', label: '构思中' });
  await tick();
  assert.equal(note.textContent, '构思中');
  assert.equal(clock.textContent, '0:18');
  sendFrame('snapshot', { seq: 4, text: '前缀' }); sendFrame('delta', { seq: 5, text: '后缀' });
  await tick(); assert.equal($('streaming-prose').children[0].children[0].textContent, '前缀后缀');
  assert.equal(note.textContent, '');
  const paragraph = $('streaming-prose').children[0];
  app.now = 12000;
  for (const timer of timers.keys()) timer.fn();
  assert.equal(clock.textContent, '0:30');
  assert.equal(status.dataset.health, 'delayed');
  assert.equal($('streaming-prose').children[0], paragraph);
  app.wire.close();
  for (let i = 0; resumes.length < 2 && i < 200; i++) await tick();
  assert.equal(resumes[1], 'taskId=phone&sessionId=app_a&afterSeq=5');
  assert.equal(status.dataset.health, 'reconnecting');
  assert.equal(note.textContent, '连接中断，正在重连 (1/3)…');
  sendFrame('ping', { taskId: 'phone', elapsedMs: 29000 });
  await tick();
  assert.equal(status.dataset.health, 'live');
  assert.equal(note.textContent, '');
  assert.equal(clock.textContent, '0:30');
  sendFrame('delta', { seq: 5, text: '重复' }); sendFrame('delta', { seq: 6, text: '！' });
  await tick(); assert.equal($('streaming-prose').children[0].children[0].textContent, '前缀后缀！');
  await end();
  $('composer-input').oninput({ target: { value: '草稿' } });
  await $('chapters-list').children[1].children[0].click();
  assert.equal($('composer-input').value, '');
  await $('chapters-list').children[0].children[0].click();
  assert.equal($('composer-input').value, '草稿');
  $('composer-input').oninput({ target: { value: '继续' } });
  $('composer-form').onsubmit({ preventDefault() {} }); await tick();
  assert.equal(posts.length, 1); assert.equal(posts[0].message, '继续'); assert.equal(resumes.length, 2);
  await $('btn-cancel-stream').click();
  assert.deepEqual(stops[1], { sessionId: 'app_a', requestId: posts[0].requestId });
  await end(); assert.equal($('composer-input').value, '');
  $('composer-input').oninput({ target: { value: '下一轮草稿' } });
  const swipe = toolbar(1)[0].click(); await tick();
  assert.equal(posts[1].mode, 'swipe'); assert.equal(posts[1].targetMsgId, 'a1');
  await end(); await swipe; assert.equal($('composer-input').value, '下一轮草稿');
  toolbar(0)[0].click(); assert.equal($('composer-input').value, '上一句');
  $('composer-input').oninput({ target: { value: '新末句' } });
  $('composer-form').onsubmit({ preventDefault() {} }); await tick();
  assert.equal(posts[2].mode, 'edit_last'); assert.equal(posts[2].message, '新末句'); assert.equal(posts[2].targetUserMsgId, 'u1');
  await end(); assert.equal($('composer-input').value, '下一轮草稿');
  emit('chat_started', 'phone2'); emit('chat_started', 'phone2'); await tick();
  assert.deepEqual(resumes.map(q => new URLSearchParams(q).get('taskId')), ['phone', 'phone', 'phone2']);
  assert.equal(timers.size, 1);
  await $('chapters-list').children[1].children[0].click();
  assert.equal(timers.size, 0);
  assert.equal(clock.textContent, '');
  await $('chapters-list').children[0].children[0].click();
  emit('chat_started', 'phone3');
  await tick();
  assert.equal(timers.size, 1);
  await $('btn-logout').click();
  assert.equal(timers.size, 0);
  assert.equal($('auth-overlay').hidden, false); assert.equal($('app-shell').hidden, true);
  location.hash = '#launch=fixture';
  window.dispatchEvent(new Event('hashchange'));
  window.dispatchEvent(new Event('hashchange'));
  await tick();
  assert.deepEqual(launches, [{ launchToken: 'fixture' }]);
  assert.equal(location.hash, '');
  assert.equal($('app-shell').hidden, false);
});

test('409 刷新 Mac 头、保留手工稿、JSON 预检与成功重试', async t => {
  const doc = documentFixture(), $ = doc.getElementById;
  globalThis.document = doc; t.after(() => delete globalThis.document);
  const { createMergeDesk } = await mod('merge-desk');
  const row = { bookId: 'b', forkId: 'f', bookTitle: '书', commitCount: 1 };
  const files = { 'record.md': '故事', 'state.json': '{}' };
  let rev = 'original', resolved = false;
  const writes = [];
  const api = { get: async path => {
    if (path.endsWith('detail') && writes.length === 1) throw Error('网络中断');
    return path.endsWith('detail') ? { bookTitle: '书',
    fork: { ...row, commits: [], forkFiles: files }, currentMac: { rev, files } }
    : { totalPendingCount: resolved ? 0 : 1, forks: resolved ? [] : [row] }; },
    post: async (_path, body) => {
      writes.push(body);
      if (writes.length <= 2) { rev = 'changed'; throw Object.assign(Error('冲突'), { status: 409, code: 'EXTERNAL_CONFLICT' }); }
      resolved = true;
    } };
  createMergeDesk(api, () => {});
  await $('btn-open-merge-footer').click();
  doc.querySelectorAll('[data-merge-mode]')[1].click(); doc.querySelectorAll('[data-merge-file]')[1].click();
  $('merge-editor-textarea').oninput({ target: { value: '{' } });
  await $('btn-fork-save-manual').click(); assert.equal(writes.length, 0);
  $('merge-editor-textarea').oninput({ target: { value: '{"stage":3}' } });
  await $('btn-fork-save-manual').click();
  assert.equal($('merge-editor-textarea').value, '{"stage":3}');
  assert.equal($('btn-fork-save-manual').disabled, false);
  assert.match($('merge-status-msg').textContent, /网络中断/);
  await $('btn-fork-save-manual').click();
  assert.equal(writes[1].expectedMacRev, 'original');
  assert.equal($('merge-editor-textarea').value, '{"stage":3}');
  assert.equal($('merge-status-msg').textContent, '检测到外部新改动，已刷新对比基线，请核对差异后再次提交');
  await $('btn-fork-save-manual').click();
  assert.equal(writes[2].expectedMacRev, 'changed'); assert.equal(writes[2].mergedFiles['state.json'], '{"stage":3}');
  assert.equal($('btn-fork-save-manual').disabled, true);
  assert.doesNotThrow(() => $('merge-editor-textarea').oninput({ target: { value: '迟到输入' } }));
});

test('存档取消不落盘，确认与重试沿用预演原文，切章淘汰迟到提案', async t => {
  const doc = documentFixture(), $ = doc.getElementById;
  globalThis.document = doc; t.after(() => delete globalThis.document);
  const { createDirector } = await mod('director-and-archive');
  const ctx = { key: 'book/a', project: 'book', sessionId: 'a', model: 'official', canSend: true, text: '你好' };
  const writes = [], turns = [{ id: 'u' }], raw = '{"opId":"test"}';
  const proposal = { projectId: 'book', sessionId: 'a', newVersion: 3, coveredTurns: turns, rawEnvelope: raw, preview: { ops: [] } };
  let next = Promise.resolve(proposal), refreshed = 0, draft;
  const api = { post: async (path, body) => {
    if (path === 'suggest') { assert.equal(body.draftHint, '你好'); return { items: [{ label: '留白', text: '等一等' }] }; }
    if (path === 'rehearse') { assert.equal(body.draftAction, '你好'); return { reaction: '她停下来' }; }
    if (path.endsWith('propose')) return next;
    assert.equal(path, 'desktop/archive/commit'); writes.push(body);
    if (writes.length === 1) throw Error('回执连接中断');
    return { receipt: { newVersion: 3 } };
  } };
  const director = createDirector(api, () => ctx, text => { draft = text; }, () => refreshed++, () => {});
  await $('btn-suggest').click(); $('director-drawer').children[0].click(); assert.equal(draft, '等一等');
  await $('btn-rehearse').click(); assert.equal($('director-drawer').children[0].textContent, '她停下来');
  await director.propose(); $('btn-archive-cancel').click(); assert.equal(writes.length, 0);
  await director.propose(); await $('btn-archive-commit').click();
  assert.match($('archive-modal-error').textContent, /回执/);
  await $('btn-archive-commit').click(); assert.equal(refreshed, 1);
  assert.deepEqual(writes, Array(2).fill({ project: 'book', sessionId: 'a', coveredTurns: turns, rawEnvelope: raw }));
  let resolve; next = new Promise(r => { resolve = r; });
  const pending = director.propose();
  director.clear(); ctx.key = 'book/b'; resolve(proposal); await pending;
  assert.equal($('archive-modal-overlay').hidden, true); assert.equal($('btn-archive-commit').disabled, true);
});

test('右栏按需读取档案与条目、灯箱原图及设底图、剧照请求', async t => {
  const doc = documentFixture(), $ = doc.getElementById;
  globalThis.document = doc; t.after(() => delete globalThis.document);
  const { createInspector } = await mod('right-inspector');
  const calls = [];
  const api = { get: async (p, q) => {
    calls.push([p, q]);
    return p === 'sync/bundle' ? { archive: { files: {} } } : { content: '<img onerror="bad">' };
  }, post: async (p, body) => { calls.push([p, body]); } };
  const inspector = createInspector(api, () => {}, assert.fail), view = chapter();
  view.gallery = [{ filename: 'hero.png', fullUrl: 'full', thumbUrl: 'thumb' }];
  view.lore = { cards: [{ id: 'npc', title: '朋友' }] };
  await inspector.update(view);
  assert.deepEqual(calls[0], ['sync/bundle', { project: 'book', sessionIds: '', loreIds: '', skipAssets: 1 }]);
  await $('lore-cards-list').children[0].children[0].click();
  assert.equal($('lore-viewer-content').children[0].children[0].textContent, '<img onerror="bad">');
  $('gallery-grid').children[0].click(); assert.equal($('lightbox-img').src, 'full');
  await $('btn-lightbox-set-bg').click(); assert.equal($('backdrop-photo').src, 'full');
  assert.deepEqual(calls[2], ['prefs', { project: 'book', bgEnabled: true, bgImage: 'hero.png', mobileBgImage: 'hero.png' }]);
  $('scene-style-select').value = 'film'; $('scene-framing-select').value = 'duo'; $('scene-aspect-select').value = 'square';
  await $('btn-generate-scene').click();
  assert.deepEqual(calls[3], ['scene/generate', { project: 'book', sessionId: 'app_a', style: 'film', framing: 'duo', aspect: 'square' }]);
});

function filesUnder(dir, accepts) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(p, accepts) : e.isFile() && accepts(p) ? [p] : [];
  });
}
test('源码体积、DOM、持久化和密钥棘轮', () => {
  const front = filesUnder(assets, p => p.endsWith('.mjs'));
  const layers = ['gateway', 'routes', 'storage', 'services'].flatMap(d => filesUnder(path.join(root, d), p => p.endsWith('.cjs')));
  for (const file of [...front, ...layers, __filename]) {
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    const limit = front.includes(file) ? 400 : 500;
    assert.ok(lines.length <= limit, path.basename(file) + ' 超出 ' + limit + ' 行');
    if (front.includes(file)) for (let i = 0; i < lines.length; i++) {
      const decl = lines[i].match(/^(\s*)(?:export )?(?:async )?function \w+\(.*\) \{$/);
      if (decl) {
        const end = lines.findIndex((line, j) => j > i && line === decl[1] + '}');
        assert.ok(end > i && end - i + 1 <= 110, path.basename(file) + ' 函数行 ' + (i + 1));
      }
    }
  }
  for (const file of [...front, path.join(root, 'desktop/index.html')]) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\bstyle\s*=|setAttribute\(\s*['"]style['"]|\.style\s*[.[]/i);
    assert.doesNotMatch(src, /sessionStorage|console\.(?:log|debug|info|warn|error)\s*\(/);
    if (src.includes('localStorage')) {
      assert.equal(path.basename(file), 'reader-view.mjs');
      assert.deepEqual([...src.matchAll(/^\s*choice\([^\n]+?, '[^']+', '([^']+)'/gm)].map(m => m[1]), ['atmosphere', 'readerFont']);
      assert.deepEqual(src.match(/localStorage\.[^;\n]+/g), ['localStorage.getItem(pref)', 'localStorage.setItem(pref, el.dataset[key])']);
    }
    assert.ok(!/(?:sk-[\w-]{20,}|(?:csrfToken|launchToken|accessKey|apiKey)\s*[:=]\s*['"][^'"]{12,}['"])/.test(src), path.basename(file));
  }
  const secrets = [];
  if (fs.existsSync(path.join(root, 'access-key'))) secrets.push(fs.readFileSync(path.join(root, 'access-key'), 'utf8').trim());
  const profiles = path.join(root, 'relay-profiles.json');
  if (fs.existsSync(profiles)) secrets.push(...(JSON.parse(fs.readFileSync(profiles)).profiles || []).map(p => p.apiKey));
  const accepts = p => /\.(cjs|js|mjs|html|css)$/.test(p);
  const sources = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isFile() && accepts(e.name)).map(e => path.join(root, e.name));
  for (const dir of ['desktop', 'legacy', 'kit', 'services', 'gateway', 'storage', 'routes']) {
    if (fs.existsSync(path.join(root, dir))) sources.push(...filesUnder(path.join(root, dir), accepts));
  }
  for (const p of sources) {
    const source = fs.readFileSync(p, 'utf8');
    assert.ok(!secrets.some(s => typeof s === 'string' && s.length && source.includes(s)), '发现凭据 · ' + path.relative(root, p));
  }
});
