export function chapterKind(session) {
  if (session.source === 'desktop') return 'desktop';
  return session.id.startsWith('app_f_') ? 'fork' : 'app';
}

export function visibleChapters(sessions, filter) {
  return sessions.filter(s => !s.archived && (filter === 'all' || chapterKind(s) === filter));
}

export function modelGroups(models = [], relays = []) {
  const groups = [{ label: '官方 agy', models: models.map(m => ({ id: m.id, label: m.label || m.id })) }];
  for (const profile of relays.filter(p => p.enabled !== false)) {
    const ids = [...new Set([profile.defaultModel, ...(profile.models || [])].filter(Boolean))];
    groups.push({ label: profile.name || profile.id, models: ids.map(id => ({
      id: 'relay:' + profile.id + ':' + id, label: id
    })) });
  }
  return groups.filter(g => g.models.length);
}

function updateStage(stream, event, data) {
  const stage = data.stage || (event === 'ping' ? stream.stage : '');
  const sameStage = event === 'ping' && stage === stream.stage;
  stream.toolName = data.toolName || (sameStage && stage === 'tool' ? stream.toolName : '');
  stream.stage = stage;
  stream.label = data.label ?? (sameStage ? stream.label : '');
  stream.hotPool = data.hotPool ?? stream.hotPool;
}

function recordPulse(stream, now) {
  stream.lastPulseAt = now;
  stream.retryAttempt = 0;
}

export function createTheaterState(now = () => performance.now()) {
  const drafts = new Map();
  const state = { novels: [], groups: [], view: null, filter: 'all', stream: null };
  function loadShelf(bootstrap) {
    state.novels = bootstrap.novels;
    state.groups = modelGroups(bootstrap.models, bootstrap.relays);
  }
  function chapterKey(view = state.view) {
    return view ? JSON.stringify([view.project.id, view.activeSource, view.activeSessionId]) : '';
  }
  function draft() {
    return drafts.get(chapterKey()) || { text: '', editId: '', original: '' };
  }
  function setDraft(value, key = chapterKey()) {
    if (!key) return;
    if (value.text || value.editId) drafts.set(key, { ...value });
    else drafts.delete(key);
  }
  function loadView(view) {
    if (chapterKey(view) !== chapterKey()) state.stream = null;
    state.view = view;
  }
  function startStream(origin, taskId = '', requestId = '') {
    const started = now();
    state.stream = {
      origin, taskId, requestId, sessionId: state.view.activeSessionId,
      seq: -1, text: '', terminal: '', stage: 'starting', label: '', toolName: '', hotPool: false,
      lastPulseAt: started, elapsedOrigin: started, serverElapsedMs: 0, retryAttempt: 0
    };
    return state.stream;
  }
  function applyFrame(stream, { event, data, id }) {
    if (!stream || stream !== state.stream || stream.terminal || !data) return false;
    if (data.taskId && stream.taskId && data.taskId !== stream.taskId) return false;
    if (data.sessionId && data.sessionId !== stream.sessionId) return false;
    if (event === 'ping') {
      if (!data.taskId) return false;
      stream.taskId ||= data.taskId;
      recordPulse(stream, now());
      updateStage(stream, event, data);
      if (Number.isFinite(data.elapsedMs) && data.elapsedMs >= 0) {
        stream.serverElapsedMs = data.elapsedMs;
        // An older sample must never move the local stopwatch's origin forward.
        stream.elapsedOrigin = Math.min(stream.elapsedOrigin, stream.lastPulseAt - stream.serverElapsedMs);
      }
      return true;
    }
    const cursor = data.seq ?? id;
    if (cursor == null || cursor === '') return false;
    const seq = Number(cursor);
    if (!Number.isSafeInteger(seq) || seq <= stream.seq) return false;
    stream.seq = seq;
    if (data.taskId) stream.taskId = data.taskId;
    if (['snapshot', 'delta', 'status'].includes(event)) recordPulse(stream, now());
    if (event === 'snapshot') {
      stream.text = data.text || '';
      stream.label = data.statusLabel || '';
      stream.toolName = '';
    }
    if (event === 'delta') stream.text += data.text || '';
    if (event === 'status') updateStage(stream, event, data);
    if (['done', 'cancelled', 'error'].includes(event)) {
      stream.terminal = event;
      stream.text = data.text ?? data.partialText ?? stream.text;
      stream.label = data.error || (event === 'cancelled' ? '生成已停止' : '续写完成');
    }
    return true;
  }
  function reset() {
    drafts.clear();
    Object.assign(state, { novels: [], groups: [], view: null, stream: null, filter: 'all' });
  }
  return { state, loadShelf, loadView, draft, setDraft, chapterKey, startStream, applyFrame, reset };
}
