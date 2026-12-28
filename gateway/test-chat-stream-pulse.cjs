'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createStreamJobStore } = require('./stream-jobs.cjs');
const { createChatTurnStream } = require('./services/chat-turn-stream.cjs');

function connection() {
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), {
    frames: [], writeHead() {},
    write(frame) { this.frames.push(frame); return !this.needsDrain; },
    end() { this.writableEnded = true; this.emit('finish'); },
  });
  return { req, res };
}

test('primary and late resume pulse share task age and live status without history or flush', t => {
  const epoch = 1796982000000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: epoch });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-pulse-'));
  const store = createStreamJobStore(dir);
  t.after(() => { store.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const job = store.createJob({ sessionId: 'test' });
  const primary = connection(), resumed = connection();
  const { emit } = createChatTurnStream({ streamJobs: store }).openChatStream({ ...primary, taskId: job.taskId });
  emit('status', { stage: 'loading_world', label: '已就绪', hotPool: true });
  t.mock.timers.tick(2000);
  store.attachResumeStream(resumed.req, resumed.res, { taskId: job.taskId, afterSeq: job.seq });
  emit('status', { stage: 'thinking', label: '云端思考' });
  store.flushToDiskNow();
  const rename = t.mock.method(fs, 'renameSync');
  const timers = t.mock.method(global, 'setTimeout');
  const before = JSON.stringify(job);
  t.mock.timers.tick(2999);
  assert.ok(primary.res.frames.every(f => !f.startsWith('event: ping')));
  t.mock.timers.tick(1);
  function checkPulse(res, elapsedMs) {
    const frame = res.frames.at(-1);
    assert.match(frame, /^event: ping\ndata: [^\n]+\n\n$/);
    assert.deepEqual(JSON.parse(frame.split('\n')[1].slice(6)), {
      taskId: job.taskId, stage: 'thinking', label: '云端思考', elapsedMs, ts: epoch + elapsedMs, hotPool: true,
    });
  }
  checkPulse(primary.res, 5000);
  t.mock.timers.tick(2000);
  checkPulse(resumed.res, 7000);
  assert.equal(JSON.stringify(job), before);
  assert.equal(timers.mock.callCount(), 0);
  assert.equal(rename.mock.callCount(), 0);
  resumed.res.writableLength = 512 * 1024 + 1;
  t.mock.timers.tick(5000);
  assert.ok(resumed.res.writableEnded);
  primary.res.writableLength = 512 * 1024 + 1;
  t.mock.timers.tick(5000);
  assert.ok(primary.res.writableEnded);
  const counts = [primary.res.frames.length, resumed.res.frames.length];
  emit('delta', { text: '正文' });
  emit('done', {});
  emit('error', {});
  t.mock.timers.tick(15000);
  assert.deepEqual([primary.res.frames.length, resumed.res.frames.length], counts);
  assert.equal(job.terminalEvent.event, 'done');
  assert.equal(job.accText, '正文');
  assert.ok(job.events.every(rec => rec.event !== 'ping'));
});

test('status repeats coalesce and terminal, replay and disconnect leave no pulse timers', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1796982000000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-pulse-'));
  const store = createStreamJobStore(dir);
  t.after(() => { store.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const job = store.createJob({ sessionId: 'first' });
  const primary = connection(), resumed = connection(), disconnected = connection();
  const { emit } = createChatTurnStream({ streamJobs: store }).openChatStream({ ...primary, taskId: job.taskId });
  store.attachResumeStream(resumed.req, resumed.res, { taskId: job.taskId });
  store.attachResumeStream(disconnected.req, disconnected.res, { taskId: job.taskId });
  disconnected.res.emit('close');
  assert.equal(store.appendEvent(job.taskId, 'ping', {}), null);
  emit('status', { stage: 'starting' });
  emit('status', { stage: 'starting' });
  emit('delta', { text: '首' });
  emit('delta', { text: '尾' });
  t.mock.timers.tick(5000);
  const pulse = JSON.parse(primary.res.frames.at(-1).split('\n')[1].slice(6));
  assert.equal(pulse.stage, 'writing');
  assert.equal(pulse.hotPool, false);
  emit('cancelled', {});
  emit('done', {});
  const ended = connection();
  const before = primary.res.frames.length;
  assert.equal(store.attachResumeStream(ended.req, ended.res, { taskId: job.taskId, afterSeq: job.seq }).attached, false);
  t.mock.timers.tick(5000);
  assert.equal(primary.res.frames.length, before);
  assert.deepEqual(resumed.res.frames, primary.res.frames);
  assert.deepEqual(disconnected.res.frames, []);
  assert.deepEqual(ended.res.frames, [primary.res.frames.at(-1)]);
  assert.deepEqual(job.events.map(rec => rec.event), ['status', 'status', 'delta', 'delta', 'cancelled']);
});

test('accepted large replay snapshot is followed by the terminal frame', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-replay-'));
  const store = createStreamJobStore(dir);
  t.after(() => { store.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const job = store.createJob({ sessionId: 'large' });
  for (let i = 0; i < 17; ++i) store.appendEvent(job.taskId, 'delta', { text: '文'.repeat(2000) });
  store.appendEvent(job.taskId, 'done', { text: job.accText });
  const { req, res } = connection();
  res.needsDrain = true;
  store.attachResumeStream(req, res, { taskId: job.taskId });
  assert.deepEqual(Array.from(res.frames.join('').matchAll(/^event: (\w+)$/gm), match => match[1]), ['snapshot', 'done']);
  assert.ok(res.writableEnded);
});

test('primary delivers the store terminal once when pruning ends a quiet task', t => {
  const epoch = 1796982000000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: epoch });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-terminal-'));
  const store = createStreamJobStore(dir);
  t.after(() => { store.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const job = store.createJob({ sessionId: 'quiet' });
  const { req, res } = connection();
  const { emit } = createChatTurnStream({ streamJobs: store }).openChatStream({ req, res, taskId: job.taskId });
  store.flushToDiskNow();
  t.mock.timers.setTime(epoch + 600001);
  store.findJob({ taskId: job.taskId });
  t.mock.timers.tick(5000);
  emit('done', {});
  assert.ok(res.writableEnded);
  assert.equal(res.frames.length, 1);
  assert.match(res.frames[0], /^id: 1\nevent: error\n/);
});

// Exercise the desktop consumer against the same stream contract.
const mod = name => import('./desktop/assets/' + name + '.mjs');
const chapter = (activeSessionId = 'app_a', id = 'book') => ({ project: { id }, activeSessionId, activeSource: 'app' });
const frame = (event, seq, data = {}) => ({ event, data: { seq, ...data } });

test('主动流与跟读共用 seq，快照替换、终态单写、切章后丢弃迟到帧', async () => {
  const { createTheaterState } = await mod('theater-state');
  for (const origin of ['local', 'remote']) for (const terminal of ['done', 'cancelled', 'error']) {
    const t = createTheaterState(); t.loadView(chapter());
    const s = t.startStream(origin);
    t.applyFrame(s, frame('session', 1, { taskId: 'job' }));
    t.applyFrame(s, frame('delta', 2, { text: '早' }));
    t.applyFrame(s, frame('snapshot', 6, { text: '整个前缀', statusLabel: '正在入戏' }));
    assert.equal(t.applyFrame(s, frame('delta', 6, { text: '重复' })), false);
    assert.equal(t.applyFrame(s, frame('delta', 7, { taskId: 'other' })), false);
    t.applyFrame(s, frame('delta', 7, { text: '！' })); t.applyFrame(s, frame('status', 8, { label: '写入' }));
    assert.equal(s.label, '写入'); assert.equal(s.text, '整个前缀！');
    t.applyFrame(s, frame(terminal, 9)); assert.equal(s.terminal, terminal);
    assert.equal(t.applyFrame(s, { event: 'ping', data: { taskId: 'job' } }), false);
    assert.equal(t.applyFrame(s, frame('error', 10)), false);
    const next = t.startStream(origin); t.loadView(chapter('app_f_b'));
    assert.equal(t.applyFrame(next, { event: 'ping', data: { taskId: 'job' } }), false);
    assert.equal(t.applyFrame(next, frame('delta', 1, { text: '迟到' })), false);
  }
});

test('无 id 的 ping 认领任务并刷新活性，绝不移动续传游标或接纳跨任务帧', async () => {
  const { createSseFrameParser } = await mod('api-client');
  let now = 0;
  const t = (await mod('theater-state')).createTheaterState(() => now);
  t.loadView(chapter());
  const s = t.startStream('local');
  const data = { taskId: 'job', stage: 'thinking', label: '构思', elapsedMs: 18000, ts: 90000, hotPool: true };
  const parser = createSseFrameParser(f => assert.equal(t.applyFrame(s, f), true));
  const pulse = () => parser.push('event: ping\ndata: ' + JSON.stringify(data) + '\n\n');
  now = 5000;
  pulse();
  assert.equal(s.seq, -1);
  assert.equal(s.taskId, 'job');
  assert.deepEqual([s.stage, s.label, s.hotPool, s.serverElapsedMs], ['thinking', '构思', true, 18000]);
  t.applyFrame(s, frame('status', 7, { label: '旧协议' }));
  assert.equal(s.label, '旧协议');
  now = 10000;
  s.retryAttempt = 1;
  for (const foreign of [{ taskId: 'other' }, { sessionId: 'other' }]) {
    assert.equal(t.applyFrame(s, { event: 'ping', data: { ...data, ...foreign } }), false);
  }
  assert.equal(t.applyFrame(s, frame('delta', 7)), false);
  assert.deepEqual([s.lastPulseAt, s.retryAttempt], [5000, 1]);
  pulse();
  assert.deepEqual([s.seq, s.lastPulseAt, s.retryAttempt], [7, 10000, 0]);
  t.applyFrame(s, { event: 'ping', id: '99', data: { ...data, seq: 99 } });
  assert.equal(s.seq, 7);
});

test('手机接力旧快照、工具阶段和迟到的服务端计时，重连后秒表持续前进', async () => {
  const { streamStatus } = await mod('stream-status-logic');
  let now = 0;
  const t = (await mod('theater-state')).createTheaterState(() => now);
  t.loadView(chapter());
  const s = t.startStream('remote', 'job');
  const snapshot = { taskId: 'job', sessionId: 'app_a', requestId: 'req', model: 'm', mode: 'normal',
    text: '', statusLabel: '挂载中' };
  function receive(event, seq, data) {
    s.retryAttempt = 2;
    assert.equal(t.applyFrame(s, frame(event, seq, data)), true);
    assert.deepEqual([s.lastPulseAt, s.retryAttempt], [now, 0]);
    return streamStatus(s, now);
  }
  assert.equal(receive('snapshot', 8, snapshot).label, '挂载中');
  now = 5000;
  const ping = { taskId: 'job', stage: 'thinking', label: '云端思考', elapsedMs: 58000, hotPool: true };
  assert.deepEqual(receive('ping', undefined, ping), { health: 'live', label: '云端思考', time: '0:58' });
  now += 1000;
  const tool = { stage: 'tool', toolName: 'read_file', hotPool: false };
  assert.match(receive('status', 9, tool).label, /read_file/);
  assert.equal(s.hotPool, false);
  assert.equal(streamStatus(s, now).time, '0:59');
  now += 2000;
  assert.equal(receive('ping', undefined, { ...ping, elapsedMs: 59000 }).time, '1:01');
  now += 1000;
  assert.equal(receive('snapshot', 12, snapshot).time, '1:02');
  assert.equal(receive('status', 13, { stage: 'writing', label: '落笔中' }).label, '落笔中');
  assert.equal(receive('delta', 14, { text: '\n' }).label, '落笔中');
  assert.equal(receive('delta', 15, { text: '正文' }).label, '');
  assert.equal(streamStatus(s, now + 1000).time, '1:03');
});

test('五阶段兜底、出字收窄、静默 12s 黄和 25s 红，真实重试优先', async () => {
  const { streamStatus } = await mod('stream-status-logic');
  const s = { lastPulseAt: 0, elapsedOrigin: 0, text: '' };
  for (const [stage, pattern] of Object.entries({
    starting: /连接/, loading_world: /世界书/, thinking: /思考/, tool: /工具/, writing: /正文/
  })) assert.match(streamStatus({ ...s, stage }, 0).label, pattern);
  s.text = '正文';
  assert.deepEqual(streamStatus(s, 11999), { health: 'live', label: '', time: '0:11' });
  for (const [ms, health] of [[12000, 'delayed'], [24999, 'delayed'], [25000, 'reconnecting']]) {
    assert.equal(streamStatus(s, ms).health, health);
    assert.ok(streamStatus(s, ms).label);
  }
  s.retryAttempt = 3;
  assert.equal(streamStatus(s, 1).health, 'reconnecting');
  assert.equal(streamStatus(s, 26000).label, '连接中断，正在重连 (3/3)…');
});
