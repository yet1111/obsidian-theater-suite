'use strict';

/**
 * Resumable Stream Job Store & Stable Gateway Identity for "指尖剧场" v2.0.0.
 *
 * Responsibilities:
 *  - Persistent `gatewayId` (`STATE/gateway-id`, 0600) for verified LAN auto-rediscovery.
 *  - Bounded per-turn SSE event log (`STATE/stream-jobs.json`, 0600, atomic rename) with monotonic `seq`.
 *  - Live multi-subscriber fan-out + replay from `afterSeq` via `GET /__app_api/chat/resume`,
 *    so phone lock-screen / app switch / Wi-Fi↔USB handoff resumes smoothly without losing generated text.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_JOBS = 24;
const JOB_TTL_MS = 15 * 60 * 1000;
const RUNNING_STALE_MS = 10 * 60 * 1000;
const MAX_EVENTS_PER_JOB = 480;
const MAX_TEXT_CHARS = 300_000;
const DISK_FLUSH_DEBOUNCE_MS = 450;
const { createResumeStreams } = require('./services/chat-resume-stream.cjs');

function ensureGatewayId(stateDir) {
  const idPath = path.join(stateDir, 'gateway-id');
  try {
    if (fs.existsSync(idPath)) {
      const st = fs.lstatSync(idPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        const existing = fs.readFileSync(idPath, 'utf8').trim();
        if (/^gw_[a-f0-9]{16,32}$/.test(existing)) return existing;
      }
    }
  } catch {
    /* regenerate below */
  }
  const fresh = `gw_${crypto.randomBytes(12).toString('hex')}`;
  try {
    const tmp = `${idPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${fresh}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, idPath);
  } catch {
    /* non-fatal; keep in-memory id */
  }
  return fresh;
}

function loadInitial(jobs, jobsFile) {
  let orderSeq = 0;
  try {
    if (!fs.existsSync(jobsFile)) return orderSeq;
    const st = fs.lstatSync(jobsFile);
    if (!st.isFile() || st.isSymbolicLink()) return orderSeq;
    const raw = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
    const list = Array.isArray(raw?.jobs) ? raw.jobs : [];
    const now = Date.now();
    for (const j of list) {
      if (!j || typeof j.taskId !== 'string' || !/^tsk_[a-zA-Z0-9_-]{8,48}$/.test(j.taskId)) continue;
      if (now - Number(j.updatedAt || 0) > JOB_TTL_MS) continue;
      // Any job that was "running" prior to a gateway restart is now interrupted.
      const status = j.status === 'running' ? 'interrupted' : String(j.status || 'done');
      jobs.set(j.taskId, {
        taskId: j.taskId,
        projectId: String(j.projectId || ''),
        sessionId: String(j.sessionId || ''),
        requestId: String(j.requestId || ''),
        model: String(j.model || ''),
        mode: String(j.mode || 'normal'),
        status,
        seq: Number(j.seq || 0),
        accText: String(j.accText || '').slice(0, MAX_TEXT_CHARS),
        lastStatusLabel: String(j.lastStatusLabel || ''),
        events: Array.isArray(j.events) ? j.events.slice(-MAX_EVENTS_PER_JOB) : [],
        terminalEvent: j.terminalEvent || null,
        rolledBack: j.rolledBack === true,
        createdAt: Number(j.createdAt || now),
        updatedAt: Number(j.updatedAt || now),
        _orderSeq: ++orderSeq,
      });
    }
  } catch {
    /* ignore corrupt job log */
  }
  return orderSeq;
}

function newJob({ projectId, sessionId, requestId = '', model = '', mode = 'normal' }, orderSeq) {
  const taskId = `tsk_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const now = Date.now();
  return {
    taskId,
    projectId: String(projectId || ''),
    sessionId: String(sessionId || ''),
    requestId: String(requestId || ''),
    model: String(model || ''),
    mode: String(mode || 'normal'),
    status: 'running',
    stage: 'starting',
    hotPool: false,
    seq: 0,
    accText: '',
    lastStatusLabel: '',
    events: [],
    terminalEvent: null,
    rolledBack: false,
    createdAt: now,
    updatedAt: now,
    _orderSeq: orderSeq,
  };
}

function compactEvents(job) {
  if (job.events.length <= MAX_EVENTS_PER_JOB) return;
  const keepTail = job.events.slice(-Math.floor(MAX_EVENTS_PER_JOB / 2));
  const firstKeptSeq = keepTail[0]?.seq || job.seq;
  const tailDeltaLen = keepTail.reduce(
    (sum, e) => sum + (e.event === 'delta' && typeof e.payload?.text === 'string' ? e.payload.text.length : 0),
    0,
  );
  const prefixLen = Math.max(0, job.accText.length - tailDeltaLen);
  const snapshotRec = {
    seq: Math.max(1, firstKeptSeq - 1),
    event: 'snapshot',
    payload: {
      taskId: job.taskId,
      sessionId: job.sessionId,
      requestId: job.requestId,
      model: job.model,
      mode: job.mode,
      text: job.accText.slice(0, prefixLen),
      statusLabel: job.lastStatusLabel,
      seq: Math.max(1, firstKeptSeq - 1),
    },
  };
  job.events = [snapshotRec, ...keepTail];
}

function evictExpiredJobs(jobs, now, streams) {
  for (const [id, j] of jobs.entries()) {
    if (j.status !== 'running' && now - j.updatedAt > JOB_TTL_MS) {
      jobs.delete(id);
      streams.evictAllSubscribers(id);
    }
  }
  if (jobs.size > MAX_JOBS) {
    const sorted = Array.from(jobs.values()).sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (b.status === 'running' && a.status !== 'running') return 1;
      return b.updatedAt - a.updatedAt || (b._orderSeq || 0) - (a._orderSeq || 0);
    });
    const keep = new Set(sorted.slice(0, MAX_JOBS).map((j) => j.taskId));
    for (const id of Array.from(jobs.keys())) {
      if (!keep.has(id)) {
        jobs.delete(id);
        streams.evictAllSubscribers(id);
      }
    }
  }
}

function selectJob(jobs, { taskId = '', sessionId = '', requestId = '' }) {
  const matches = j => (!sessionId || j.sessionId === sessionId) && (!requestId || j.requestId === requestId);
  if (taskId) {
    const job = jobs.get(taskId);
    return job && matches(job) ? job : null;
  }
  if (!sessionId && !requestId) return null;
  let best = null;
  for (const j of jobs.values()) {
    if (!matches(j)) continue;
    const priority = Number(j.status === 'running') - Number(best?.status === 'running');
    if (!best || (priority || j.updatedAt - best.updatedAt || j._orderSeq - best._orderSeq) > 0) best = j;
  }
  return best;
}

function serializeJob(j) {
  return {
    taskId: j.taskId,
    projectId: j.projectId,
    sessionId: j.sessionId,
    requestId: j.requestId,
    model: j.model,
    mode: j.mode,
    status: j.status,
    seq: j.seq,
    accText: j.accText,
    lastStatusLabel: j.lastStatusLabel,
    // Persist compact metadata + terminal event + recent tail so disk footprint stays tiny (<512KB)
    events: j.status === 'running' ? j.events.slice(-120) : j.events.slice(-24),
    terminalEvent: j.terminalEvent,
    rolledBack: j.rolledBack === true,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
  };
}

function createStreamJobStore(stateDir) {
  const JOBS_FILE = path.join(stateDir, 'stream-jobs.json');
  const jobs = new Map(); // taskId -> jobObj
  const streams = createResumeStreams(findJob);
  let flushTimer = null;
  let closed = false;
  let pruning = false;
  let orderSeq = loadInitial(jobs, JOBS_FILE);

  function pruneJobs({ fromFlush = false } = {}) {
    if (pruning) return;
    pruning = true;
    let terminatedStaleJobs = false;
    try {
      const now = Date.now();
      const staleIds = Array.from(jobs.values())
        .filter((j) => j.status === 'running' && now - j.updatedAt > RUNNING_STALE_MS)
        .map((j) => j.taskId);
      for (const id of staleIds) {
        const j = jobs.get(id);
        appendEvent(id, 'error', {
          sessionId: j.sessionId,
          error: '后台生成任务超过 10 分钟无更新，已自动终止',
          rolledBack: false,
        }, { skipFlush: true });
        terminatedStaleJobs = true;
      }
      evictExpiredJobs(jobs, now, streams);
    } finally {
      pruning = false;
    }
    if (terminatedStaleJobs && !fromFlush) flushToDiskNow();
  }

  function flushToDiskNow() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pruneJobs({ fromFlush: true });
    let tmp = '';
    try {
      // loadInitial restores tie order from the array, including updates made out of creation order.
      const serialized = [...jobs.values()].sort((a, b) => a._orderSeq - b._orderSeq).map(serializeJob);
      tmp = `${JOBS_FILE}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), jobs: serialized }), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      fs.renameSync(tmp, JOBS_FILE);
      tmp = '';
      return true;
    } catch {
      if (tmp) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
      return false;
    }
  }

  function scheduleFlush() {
    if (closed) { flushToDiskNow(); return; }
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushToDiskNow();
    }, DISK_FLUSH_DEBOUNCE_MS);
    flushTimer.unref?.();
  }

  function createJob(options) {
    const job = newJob(options, ++orderSeq);
    jobs.set(job.taskId, job);
    pruneJobs();
    scheduleFlush();
    return job;
  }

  function appendEvent(taskId, eventName, payload, { skipFlush = false } = {}) {
    const job = jobs.get(taskId);
    if (!job || job.terminalEvent || eventName === 'ping') return null;
    job.seq += 1;
    const seq = job.seq;
    const enriched = payload && typeof payload === 'object' ? { ...payload, taskId, seq } : { taskId, seq };
    job.updatedAt = Date.now();
    job._orderSeq = ++orderSeq;

    if (eventName === 'delta' && typeof enriched.text === 'string' && enriched.text) {
      const remaining = Math.max(0, MAX_TEXT_CHARS - job.accText.length);
      const accepted = remaining > 0 ? enriched.text.slice(0, remaining) : '';
      job.accText += accepted;
      enriched.text = accepted;
      if (!accepted) return null;
    } else if (eventName === 'status' && typeof enriched.label === 'string') {
      job.stage = enriched.stage ?? job.stage;
      job.hotPool = enriched.hotPool ?? job.hotPool;
      job.lastStatusLabel = enriched.label;
    }

    const isTerminal = eventName === 'done' || eventName === 'cancelled' || eventName === 'error';
    const record = { seq, event: eventName, payload: enriched };
    job.events.push(record);

    compactEvents(job);

    if (isTerminal) {
      job.status = eventName;
      job.terminalEvent = record;
    }

    streams.publish(taskId, record, isTerminal);

    if (!skipFlush) {
      if (isTerminal) flushToDiskNow();
      else scheduleFlush();
    }
    return record;
  }

  function findJob(query) {
    pruneJobs();
    return selectJob(jobs, query);
  }

  function markRolledBack(taskId) {
    const job = jobs.get(taskId);
    if (!job || job.terminalEvent || job.status !== 'interrupted') return false;
    job.rolledBack = true;
    job.updatedAt = Date.now();
    if (flushToDiskNow()) return true;
    job.rolledBack = false;
    return false;
  }

  function getActiveTaskIdForSession(sessionId) {
    pruneJobs();
    for (const j of jobs.values()) {
      if (j.sessionId === sessionId && j.status === 'running') return j.taskId;
    }
    return '';
  }

  pruneJobs();

  return {
    createJob,
    appendEvent,
    findJob,
    markRolledBack,
    getActiveTaskIdForSession,
    attachResumeStream: streams.attachResumeStream,
    flushToDiskNow,
    shutdown() {
      closed = true;
      streams.closeAll();
      flushToDiskNow();
    },
  };
}

module.exports = {
  ensureGatewayId,
  createStreamJobStore,
};
