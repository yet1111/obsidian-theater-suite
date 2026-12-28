import { createApiClient, takeLaunchToken } from './api-client.mjs';
import { createTheaterState } from './theater-state.mjs';
import { MAX_RETRIES, streamStatus } from './stream-status-logic.mjs';
import { createMergeDesk } from './merge-desk.mjs';
import { createDirector } from './director-and-archive.mjs';
import { createInspector } from './right-inspector.mjs';
import { byId as $, operationId } from './desktop-dom.mjs';
import { renderReader, renderModels, renderNavigation, installAppearance } from './reader-view.mjs';
import { renderSafeProseInto } from './prose-format.mjs';

const theater = createTheaterState(), { state } = theater;
const api = createApiClient(undefined, lock);
let bus, controller, unlocked = false, shelfEpoch = 0, viewEpoch = 0, paint = 0;
let selection = null, revision = 0, lastStarted;
let statusTimer = null;
let switchingVariant = null, reconnectTimer = null, reconnectAttempt = 0, authProbe;
const localSwipes = new Set();
const report = msg => { $('composer-mode-hint').textContent = msg; };
const guard = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(e => {
  if (unlocked && e.name !== 'AbortError') report(e.message);
});
const desk = createMergeDesk(api, refresh);
const inspector = createInspector(api, refresh, report);
const director = createDirector(api, context, writeDraft, refresh, report);

function context() {
  const v = state.view;
  return v && { key: theater.chapterKey(), project: v.project.id, sessionId: v.activeSessionId,
    canSend: v.canSend, busy: !!state.stream || v.isGenerating || !!switchingVariant, text: theater.draft().text, model: $('model-select').value };
}
function writeDraft(text) {
  theater.setDraft({ ...theater.draft(), text });
  $('composer-input').value = text;
}
function controls() {
  const c = context(), editable = c?.canSend && !c.busy;
  for (const id of ['btn-send', 'model-select', 'btn-suggest', 'btn-rehearse', 'btn-propose-archive']) $(id).disabled = !editable;
  for (const el of document.querySelectorAll('.turn-toolbar button')) el.disabled = !editable;
  $('composer-input').disabled = !c?.canSend;
  $('btn-new-chapter').disabled = !c || !!switchingVariant;
  $('btn-cancel-edit').hidden = !theater.draft().editId;
  $('btn-send').textContent = theater.draft().editId ? '提交改写' : '续写';
  $('live-relay-banner').hidden = $('streaming-turn-box').hidden = !state.stream;
  $('live-relay-label').textContent = state.stream?.origin === 'remote' ? '正在实时同步手机端续写…' : '本机正在续写…';
  $('streaming-status').title = $('live-relay-label').textContent;
}
async function selectVariant(msgId, variantId, expectedActiveVariantId) {
  const ctx = context();
  if (!ctx?.canSend || ctx.busy || variantId === expectedActiveVariantId) return;
  const id = operationId();
  switchingVariant = id;
  localSwipes.add(id);
  if (localSwipes.size > 32) localSwipes.delete(localSwipes.values().next().value);
  controls();
  try {
    await api.post('chat/swipe/select', { sessionId: ctx.sessionId, msgId, variantId, expectedActiveVariantId, operationId: id });
  } finally {
    try {
      // Reconcile even on a conflict or lost response. The matching SSE echo can arrive on either side.
      if (switchingVariant === id && ctx.key === context()?.key) await refresh();
    } finally {
      if (switchingVariant === id) { switchingVariant = null; controls(); }
    }
  }
}
function render() {
  renderNavigation(state, guard(navigate));
  renderReader(state.view, {
    swipe: guard(id => send('swipe', id)),
    edit: m => {
      if (context()?.busy) return;
      const draft = theater.draft();
      theater.setDraft({ text: m.text, editId: m.id, original: draft.editId ? draft.original : draft.text });
      $('composer-input').value = m.text; $('composer-input').focus(); controls();
    },
    selectVariant: guard(selectVariant)
  });
  renderModels(state.groups, state.view?.activeModel);
  $('composer-input').value = theater.draft().text;
  controls();
}
function renderStatus() {
  const stream = state.stream;
  if (!stream || stream.terminal) return;
  const { health, label, time } = streamStatus(stream, performance.now());
  const bar = $('streaming-status');
  const note = $('streaming-status-note');
  const timer = $('streaming-elapsed');
  if (bar.dataset.health !== health) bar.dataset.health = health;
  if (note.textContent !== label) note.textContent = label;
  if (timer.textContent !== time) timer.textContent = time;
}
function stopStatus() {
  if (statusTimer !== null) clearInterval(statusTimer);
  statusTimer = null;
  $('streaming-status').hidden = true;
  $('streaming-status-note').textContent = '';
  $('streaming-elapsed').textContent = '';
}
function disconnectTurn() {
  stopStatus();
  controller?.abort(); controller = null;
  cancelAnimationFrame(paint); paint = 0; state.stream = null;
  $('streaming-prose').replaceChildren();
}
function lock() {
  unlocked = false; ++shelfEpoch; ++viewEpoch; selection = lastStarted = null;
  stopEvents(); switchingVariant = null; localSwipes.clear(); disconnectTurn(); theater.reset();
  director.clear(); inspector.clear(); desk.close(); render();
  $('app-shell').hidden = true; $('auth-overlay').hidden = false;
  $('auth-key-input').value = ''; $('auth-key-input').focus();
}
async function navigate(project, sessionId = '', source = '', previousTask = '') {
  const epoch = ++viewEpoch;
  const old = context();
  const switching = !old || old.project !== project || old.sessionId !== sessionId || state.view.activeSource !== source;
  selection = { project, sessionId, source };
  if (switching) {
    disconnectTurn(); director.clear(); inspector.clear(); theater.loadView(null); render(); report('正在读取章节…');
  }
  const startedAt = revision;
  const view = await api.get('theater', { ...selection, limit: 120 });
  if (epoch !== viewEpoch || !unlocked) return;
  if (state.stream && theater.chapterKey(view) !== theater.chapterKey()) disconnectTurn();
  theater.loadView(view);
  selection = { project, sessionId: view.activeSessionId, source: view.activeSource };
  render();
  if (switching) {
    report(view.canSend ? 'Cmd+Enter 发送' : '旧桌面章节 · 只读');
    $('reader-timeline').scrollTop = $('reader-timeline').scrollHeight;
  }
  void inspector.update(view).catch(e => report(e.message));
  const announced = startedAt !== revision && lastStarted?.sessionId === view.activeSessionId && lastStarted.projectId === project;
  const task = announced ? lastStarted.taskId : view.isGenerating && view.activeTaskId;
  if (task && task !== previousTask && !state.stream) follow(task);
}
function refresh(previousTask = '') {
  if (unlocked && selection) return navigate(selection.project, selection.sessionId, selection.source, previousTask);
}
async function bookshelf() {
  const epoch = ++shelfEpoch, before = viewEpoch;
  const boot = await api.get('bootstrap');
  if (!unlocked || epoch !== shelfEpoch) return;
  theater.loadShelf(boot);
  renderNavigation(state, guard(navigate));
  if (before !== viewEpoch) return;
  if (selection && state.novels.some(n => n.id === selection.project)) await refresh();
  else if (state.novels.length) await navigate(state.novels[0].id);
  else { disconnectTurn(); inspector.clear(); director.clear(); selection = null; theater.loadView(null); render(); report('书架暂无项目'); }
}
function schedulePaint() {
  if (paint) return;
  paint = requestAnimationFrame(() => {
    paint = 0;
    if (!state.stream) return;
    const timeline = $('reader-timeline');
    const atEnd = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 96;
    renderSafeProseInto($('streaming-prose'), state.stream.text);
    if (atEnd) timeline.scrollTop = timeline.scrollHeight;
  });
}
async function receive(stream, body, draft) {
  controller = new AbortController();
  const signal = controller.signal;
  const accept = frame => {
    if (!theater.applyFrame(stream, frame)) return;
    if (frame.event === 'session' && frame.data.userMsgId &&
      !state.view.messages.some(m => m.id === frame.data.userMsgId)) guard(refresh)();
    if (draft && frame.event === 'done' && theater.draft().text === draft.text && theater.draft().editId === draft.editId) {
      theater.setDraft({ text: draft.editId ? draft.original : '', editId: '', original: '' });
    }
    if (stream.terminal) stopStatus();
    else renderStatus();
    if (stream.terminal || frame.event === 'delta' || frame.event === 'snapshot') schedulePaint();
  };
  controls();
  schedulePaint();
  $('streaming-status').hidden = false;
  renderStatus();
  statusTimer = setInterval(renderStatus, 1000);
  let notice = '';
  try {
    for (let attempt = 0; !signal.aborted && !stream.terminal; attempt++) {
      try {
        if (!attempt && body) await api.stream('chat/stream', { body, signal }, accept);
        else {
          const identity = turnIdentity(stream);
          await api.stream('chat/resume', { query: { ...identity, afterSeq: Math.max(0, stream.seq) }, signal }, accept);
        }
        if (!stream.terminal && !signal.aborted) throw Error('续写连接已中断');
      } catch (e) {
        if (signal.aborted) return;
        if (stream.terminal) break;
        if ((e.status && e.status < 500) || attempt >= MAX_RETRIES) throw e;
        stream.retryAttempt = attempt + 1;
        renderStatus();
        await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt));
      }
    }
    notice = stream.label;
  } catch (e) { notice = e.message; }
  finally {
    if (stream === state.stream) {
      disconnectTurn(); controls(); report(notice);
      // Re-read the durable turn, including rollback and variants, after either transport ends.
      await refresh(stream.taskId);
    }
  }
}
function follow(taskId) {
  if (!state.view || state.stream || !taskId) return;
  const stream = theater.startStream('remote', taskId);
  void receive(stream).catch(e => report(e.message));
}
async function send(mode, targetMsgId) {
  const ctx = context(), draft = theater.draft();
  if (!ctx?.canSend || ctx.busy) return;
  if (mode !== 'swipe' && !draft.text.trim()) { $('composer-input').focus(); return; }
  if (mode === 'normal' && !draft.editId && /^\(\(\s*存档\s*\)\)$/.test(draft.text.trim())) return director.propose();
  const requestId = operationId();
  const body = { project: ctx.project, sessionId: ctx.sessionId, model: ctx.model, requestId,
    mode: mode === 'normal' && draft.editId ? 'edit_last' : mode, message: mode === 'swipe' ? '' : draft.text };
  if (body.mode === 'edit_last') body.targetUserMsgId = draft.editId;
  if (targetMsgId) body.targetMsgId = targetMsgId;
  await receive(theater.startStream('local', '', requestId), body, mode !== 'swipe' && draft);
}
function turnIdentity({ taskId, sessionId, requestId }) {
  return { ...(taskId ? { taskId } : {}), sessionId, ...(requestId ? { requestId } : {}) };
}
function stopEvents() {
  clearTimeout(reconnectTimer); reconnectTimer = null; reconnectAttempt = 0;
  authProbe?.abort(); authProbe = null;
  const old = bus; bus = null; old?.close();
}
function reconnect(channel) {
  if (channel !== bus || !unlocked || reconnectTimer !== null || authProbe) return;
  bus = null;
  channel.close();
  $('sse-status-text').textContent = '事件连接中断，正在重连…';
  const delay = Math.min(30000, 1000 * 2 ** reconnectAttempt++);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    const probe = authProbe = new AbortController();
    try {
      const session = await api.get('desktop/auth/session', undefined, probe.signal);
      if (probe === authProbe && !session.authenticated) lock();
    } catch { /* A transient outage must not lock out an authenticated user. */ }
    if (probe !== authProbe || !unlocked) return;
    authProbe = null;
    connectEvents();
  }, delay);
}
function connectEvents() {
  bus?.close();
  const channel = new EventSource('/__app_api/events');
  bus = channel;
  const active = () => bus === channel && unlocked;
  channel.onerror = () => reconnect(channel);
  channel.addEventListener('connected', () => {
    if (!active()) return;
    reconnectAttempt = 0;
    $('sse-status-text').textContent = '手机 ↔ Mac 已连接';
    if (state.view) { guard(refresh)(); guard(() => desk.refresh())(); }
  });
  channel.addEventListener('heartbeat', () => { if (active()) $('sse-status-text').textContent = '手机 ↔ Mac 已连接'; });
  const events = ['chat_started', 'chat_done', 'chat_cancelled', 'chat_error', 'archive_synced', 'session_updated',
    'fork_created', 'fork_resolved', 'mac_status', 'novels_updated'];
  for (const type of events) channel.addEventListener(type, guard(async e => {
    if (!active()) return;
    const info = JSON.parse(e.data), ctx = context();
    if (type === 'session_updated' && info.action === 'swipe_select' && localSwipes.has(info.operationId)) return;
    if (type === 'novels_updated') { await bookshelf(); return; }
    if (type.startsWith('fork_')) { await desk.refresh(); return; }
    if (type === 'mac_status') { $('sse-status-text').textContent = info.label || 'Mac 在线'; return; }
    if (type === 'chat_started') {
      lastStarted = info; ++revision;
      if (ctx?.project === info.projectId && ctx.sessionId === info.sessionId && !state.stream) {
        follow(info.taskId);
        await refresh();
      }
    } else if (ctx && (!info.projectId || ctx.project === info.projectId)
      && (type === 'session_updated' || type === 'archive_synced' || info.sessionId === ctx.sessionId && !state.stream)) await refresh();
  }));
}
async function unlock(session) {
  $('auth-gateway-id').textContent = session.gatewayId || '';
  if (!session.authenticated) { lock(); return; }
  unlocked = true;
  $('auth-overlay').hidden = true; $('app-shell').hidden = false;
  $('auth-error-msg').hidden = true;
  stopEvents(); connectEvents();
  await Promise.all([guard(bookshelf)(), guard(() => desk.refresh())()]);
}
function authError(e) {
  $('auth-error-msg').hidden = false; $('auth-error-msg').textContent = e.message;
}
function install() {
  installAppearance();
  $('auth-form').onsubmit = async e => {
    e.preventDefault();
    const input = $('auth-key-input'), accessKey = input.value.trim();
    input.value = ''; $('btn-auth-submit').disabled = true;
    try { await unlock(await api.post('desktop/auth/login', { accessKey })); }
    catch (err) { authError(err); }
    finally { $('btn-auth-submit').disabled = false; }
  };
  $('btn-logout').onclick = guard(async () => { await api.post('desktop/auth/logout', {}); lock(); });
  $('btn-refresh-all').onclick = guard(bookshelf);
  $('btn-new-chapter').onclick = guard(async () => {
    const ctx = context(); if (!ctx) return;
    const title = window.prompt('新章节标题（可留空）'); if (title === null) return;
    const r = await api.post('sessions/create', { project: ctx.project, title, model: ctx.model });
    if (context()?.key === ctx.key) await navigate(ctx.project, r.session.id, 'app');
  });
  $('model-select').onchange = guard(async () => {
    const ctx = context();
    if (ctx?.canSend) {
      try { await api.post('sessions/update', { sessionId: ctx.sessionId, source: 'app', model: ctx.model }); }
      finally { if (ctx.key === context()?.key) await refresh(); }
    }
  });
  for (const el of document.querySelectorAll('[data-chapter-filter]')) el.onclick = () => {
    state.filter = el.dataset.chapterFilter; renderNavigation(state, guard(navigate));
  };
  $('composer-input').oninput = e => theater.setDraft({ ...theater.draft(), text: e.target.value });
  $('composer-form').onsubmit = e => { e.preventDefault(); guard(() => send('normal'))(); };
  $('btn-cancel-edit').onclick = () => {
    theater.setDraft({ text: theater.draft().original, editId: '', original: '' }); render();
  };
  $('btn-cancel-stream').onclick = () => {
    const stream = state.stream;
    if (stream && !stream.terminal) return guard(() => api.post('chat/cancel', turnIdentity(stream)))();
  };
  document.addEventListener('keydown', e => {
    if (!unlocked || e.isComposing) return;
    if (e.key === 'Escape') {
      if (!$('lightbox-overlay').hidden) inspector.closeLightbox();
      else if (!$('archive-modal-overlay').hidden) $('btn-archive-cancel').click();
      else if (!$('merge-desk-overlay').hidden) $('btn-close-merge-desk').click();
      else $('director-drawer').hidden = true;
    }
    if (!e.metaKey && !e.ctrlKey || document.querySelector('.overlay-backdrop:not([hidden])')) return;
    if (e.key === 'Enter') { e.preventDefault(); $('composer-form').requestSubmit(); }
    if (e.key === '\\') { e.preventDefault(); $('btn-toggle-left').click(); }
  });
}
async function authenticate(launchToken) {
  $('btn-auth-submit').disabled = true;
  try { await unlock(launchToken ? await api.post('desktop/auth/login', { launchToken }) : await api.get('desktop/auth/session')); }
  catch (e) { authError(e); }
  finally { $('btn-auth-submit').disabled = false; }
}
function boot() {
  const launchToken = takeLaunchToken(location, history);
  install(); lock();
  let authentication = authenticate(launchToken);
  window.addEventListener?.('hashchange', () => {
    const token = takeLaunchToken(location, history);
    if (token) authentication = authentication.then(() => authenticate(token));
  });
}
boot();
