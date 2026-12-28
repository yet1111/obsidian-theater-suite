'use strict';

const { openChatResponse } = require('./chat-sse.cjs');

function snapshotRecord(job, seq) {
  const payload = {
    taskId: job.taskId, sessionId: job.sessionId, requestId: job.requestId, model: job.model,
    mode: job.mode, text: job.accText, statusLabel: job.lastStatusLabel, seq,
  };
  return { seq, event: 'snapshot', payload };
}

function replay(job, connection, afterSeq, resolveRolledBack) {
  const cursor = Number.isFinite(Number(afterSeq)) ? Math.max(0, Math.floor(Number(afterSeq))) : 0;
  let snapshot;
  if (job.status === 'interrupted') {
    if (job.accText && cursor < job.seq) snapshot = snapshotRecord(job, job.seq);
  } else {
    const earliest = job.events[0]?.seq ?? job.seq + 1;
    if (cursor < earliest - 1 || (cursor === 0 && job.events.length > 16)) {
      const seq = job.terminalEvent ? Math.max(0, job.terminalEvent.seq - 1) : job.seq;
      snapshot = snapshotRecord(job, seq);
      if (job.terminalEvent) connection.sendRecords(snapshot, job.terminalEvent);
    } else {
      for (const record of job.events) {
        if (record.seq > cursor && !connection.sendRecords(record)) return false;
      }
      if (job.terminalEvent && job.terminalEvent.seq <= cursor) connection.sendRecords(job.terminalEvent);
    }
    if (job.status === 'running') return !snapshot || connection.sendRecords(snapshot);
  }
  if (job.status === 'interrupted' || !job.terminalEvent) {
    const seq = Math.max(job.seq, cursor) + 1;
    const error = job.status === 'interrupted' ? '网关刚重启，本轮续写已中断' : '任务已结束，请刷新最新进度';
    const resolved = typeof resolveRolledBack === 'function' ? resolveRolledBack(job) : null;
    const rolledBack = typeof resolved === 'boolean'
      ? resolved
      : job.rolledBack === true ||
        job.terminalEvent?.payload?.rolledBack === true ||
        (job.status === 'interrupted' && (job.mode === 'edit_last' || job.mode === 'swipe'));
    const terminal = { event: 'error', seq, payload: { taskId: job.taskId, sessionId: job.sessionId, error, rolledBack, seq } };
    if (snapshot) connection.sendRecords(snapshot, terminal);
    else connection.sendRecords(terminal);
  }
  connection.end();
  return false;
}

function createResumeStreams(findJob) {
  // Set insertion order also breaks ties between subscriptions opened in the same millisecond.
  const subscribers = new Set();
  function evictAllSubscribers(taskId) {
    for (const sub of subscribers) if (sub.taskId === taskId) sub.connection.end();
  }
  function publish(taskId, record, isTerminal) {
    for (const sub of subscribers) {
      if (sub.taskId !== taskId) continue;
      sub.connection.sendRecords(record);
      if (isTerminal) sub.connection.end();
    }
  }
  function attachResumeStream(req, res, { taskId = '', sessionId = '', requestId = '', afterSeq = 0, resolveRolledBack = null }) {
    const job = findJob({ taskId, sessionId, requestId });
    if (!job) return { ok: false, code: 'JOB_NOT_FOUND' };
    const sub = { taskId: job.taskId };
    sub.connection = openChatResponse(req, res, () => subscribers.delete(sub));
    if (!replay(job, sub.connection, afterSeq, resolveRolledBack) || !sub.connection.startPulse(job)) {
      sub.connection.end();
      return { ok: true, attached: false, job };
    }
    const sameTask = Array.from(subscribers).filter(other => other.taskId === job.taskId);
    if (sameTask.length >= 4) sameTask[0].connection.end();
    if (subscribers.size >= 16) subscribers.values().next().value.connection.end();
    subscribers.add(sub);
    return { ok: true, attached: true, job };
  }
  function closeAll() {
    for (const sub of subscribers) sub.connection.end();
  }
  return { publish, closeAll, evictAllSubscribers, attachResumeStream };
}

module.exports = { createResumeStreams };
