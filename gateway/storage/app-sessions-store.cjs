'use strict';

const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const limits = require('../services/app-limits.cjs');
const { SyncError } = require('../services/sync-files.cjs');
const { isStoryMessage } = require('../services/chat-turn-helpers.cjs');

const UNCHANGED = Symbol('unchanged');

class SessionCapacityError extends SyncError {
  constructor(status, message, code, capacityCode = code) {
    super(status, message, code);
    this.capacityCode = capacityCode;
  }

  send(res, sendJson) {
    return sendJson(res, this.status, { ok: false, error: this.message, errorCode: this.code });
  }
}

function sessionSizes(store) {
  return new Map(Object.entries(store.sessions).map(([id, s]) => [id, s?.messages?.length || 0]));
}

function checkMessageGrowth(session, before, after, ordinaryLimit = limits.MAX_MSGS_PER_SESSION) {
  const promoted = Array.isArray(session?.immutableNodes) && session.immutableNodes.length > 0;
  const cap = promoted ? 2048 : ordinaryLimit;
  if (after > before && after > cap) {
    throw new SessionCapacityError(413, `本次写入会超过章节 ${cap} 条消息上限，请开新章`, 'SESSION_MESSAGE_LIMIT');
  }
}

function checkSessionGrowth(store, before, deps) {
  const entries = Object.entries(store.sessions);
  const cap = deps.MAX_SESSIONS_TOTAL ?? limits.MAX_SESSIONS_TOTAL;
  if (entries.length > cap && entries.some(([id]) => !before.has(id))) {
    throw new SessionCapacityError(409, `已达 ${cap} 个会话上限，请先归档备份并移除旧会话`, 'SESSION_LIMIT_REACHED');
  }
  for (const [id, session] of entries) {
    checkMessageGrowth(session, before.get(id) || 0, session?.messages?.length || 0, deps.MAX_MSGS_PER_SESSION);
  }
}

function createSessionMutations(loadAppSessionsStore, saveAppSessionsStore) {
  let writing = false;
  // The whole file is the commit unit. Never yield or publish a snapshot inside the callback.
  function mutateAppSessions(mutator) {
    if (writing) throw new Error('会话写入禁止嵌套');
    writing = true;
    try {
      const store = loadAppSessionsStore();
      const before = sessionSizes(store);
      const result = mutator(store);
      if (typeof result?.then === 'function') {
        // Observe a rejected async callback without letting it commit or become an unhandled rejection.
        Promise.resolve(result).catch(() => {});
        throw new TypeError('会话修改回调必须同步完成');
      }
      if (result === UNCHANGED) return false;
      saveAppSessionsStore(store, before);
      return result;
    } finally {
      writing = false;
    }
  }

  function mutateAppSession(sessionId, mutator) {
    return mutateAppSessions(({ sessions }) => mutator(sessions[sessionId]));
  }

  return { mutateAppSession, mutateAppSessions };
}

function findPairedUserIndex(msgs, asstIdx) {
  const assistant = msgs[asstIdx];
  if (assistant?.role !== 'assistant' || assistant.tombstone) return -1;
  if (assistant.isOoc) {
    // An aside (including a save receipt) can only answer its own adjacent input.
    const user = msgs[asstIdx - 1];
    if (user?.role !== 'user' || !user.isOoc || user.tombstone) return -1;
    if (assistant.replyToRequestId && user.requestId && assistant.replyToRequestId !== user.requestId) return -1;
    return asstIdx - 1;
  }
  if (!isStoryMessage(assistant)) return -1;
  for (let i = asstIdx - 1; i >= 0; i--) {
    const m = msgs[i];
    if (isStoryMessage(m)) return m.role === 'user' ? i : -1;
  }
  return -1;
}

function findLastStoryIndex(msgs, role) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role === role && isStoryMessage(m)) return i;
  }
  return -1;
}

function createAppSessionsStore(deps) {
  const { STATE } = deps;
  const SESSIONS_FILE = path.join(STATE, 'app-sessions.json');
  function toPublicVariants(msg) {
    if (!Array.isArray(msg?.variants) || msg.variants.length === 0) return [];
    return msg.variants
    .filter((v) => v && typeof v.id === 'string' && typeof v.text === 'string')
    .map((v) => ({
      id: v.id,
      text: v.text,
      model: v.model || '',
      engine: v.engine || '',
      tsMs: Number(v.tsMs) || 0,
      usage: v.usage || null,
      userText: v.userText || '',
    }));
  }

  function ensureVariantsInitialized(asstMsg, fallbackUserText = '', previousContext = null) {
    if (!Array.isArray(asstMsg.variants) || asstMsg.variants.length === 0) {
      const v1Id = `v_${crypto.randomBytes(4).toString('hex')}`;
      asstMsg.turnId = asstMsg.turnId || asstMsg.id;
      asstMsg.variants = [
        {
          id: v1Id,
          text: String(asstMsg.text || ''),
          model: asstMsg.model || '',
          engine: asstMsg.engine || '',
          tsMs: Number(asstMsg.tsMs) || Date.now(),
          usage: asstMsg.usage || null,
          userText: String(fallbackUserText || ''),
          ...(asstMsg.replyToRequestId ? { requestId: asstMsg.replyToRequestId } : {}),
          cliConvId: asstMsg.cliConvId || '',
          ...(asstMsg.mountReceipt ? { mountReceipt: asstMsg.mountReceipt } : {}),
        },
      ];
      asstMsg.activeVariantId = v1Id;
    }
    // A pre-existing single version may still need its original relay context.
    const active = asstMsg.variants.find(v => v?.id === asstMsg.activeVariantId);
    if (asstMsg.variants.length === 1 && active && previousContext && !Object.hasOwn(active, 'relayContextSuffix')) {
      Object.assign(active, previousContext);
    }
    return asstMsg;
  }

  // ---------- App Session Store (0600 inside AntigravityPhone STATE dir) ----------
  function loadAppSessionsStore({ requireFile = false } = {}) {
    const st = fs.lstatSync(SESSIONS_FILE, { throwIfNoEntry: false });
    if (!st) {
      if (requireFile) throw Object.assign(new Error('会话库不存在'), { code: 'SESSION_STORE_MISSING' });
      return { version: 1, sessions: {} };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('会话存储文件类型异常，已中止读写以防数据损坏');
    }
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) {
      throw new Error('会话存储文件格式损坏，已保留原文件未覆盖');
    }
    return { version: 1, sessions: raw.sessions };
  }

  function loadAppSessionsStoreSafe() {
    try {
      return loadAppSessionsStore();
    } catch {
      return { version: 1, sessions: {} };
    }
  }

  function saveAppSessionsStore(store, before = sessionSizes(loadAppSessionsStore())) {
    checkSessionGrowth(store, before, deps);
    const tmp = `${SESSIONS_FILE}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), sessions: store.sessions }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      fs.renameSync(tmp, SESSIONS_FILE);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }

  function listAppSessionsForProject(projectId) {
    const store = loadAppSessionsStoreSafe();
    return Object.values(store.sessions || {})
    .filter((s) => s && s.projectId === projectId)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function getAppSession(sessionId) {
    const store = loadAppSessionsStoreSafe();
    return store.sessions?.[sessionId] || null;
  }

  const { mutateAppSession, mutateAppSessions } = createSessionMutations(loadAppSessionsStore, saveAppSessionsStore);

  function upsertAppSession(sessionObj) {
    return mutateAppSessions(({ sessions }) => {
      sessions[sessionObj.id] = sessionObj;
      return sessionObj;
    });
  }
  function rollbackOrphanUserMessage(sessionId, userMsgId) {
    if (!sessionId || !userMsgId) return false;
    try {
      return mutateAppSession(sessionId, curS => {
        const tail = Array.isArray(curS?.messages) && curS.messages.at(-1);
        if (!tail || tail.role !== 'user' || tail.id !== userMsgId) return UNCHANGED;
        curS.messages.pop();
        curS.updatedAt = curS.messages.at(-1)?.tsMs || curS.createdAt || Date.now();
        return true;
      });
    } catch {
      return false;
    }
  }

  return {
    toPublicVariants, findPairedUserIndex, findLastStoryIndex, ensureVariantsInitialized,
    loadAppSessionsStore, loadAppSessionsStoreSafe, saveAppSessionsStore: store => saveAppSessionsStore(store), listAppSessionsForProject,
    getAppSession, upsertAppSession, rollbackOrphanUserMessage, mutateAppSession, mutateAppSessions
  };
}

module.exports = { createAppSessionsStore, SessionCapacityError, checkMessageGrowth, sessionSizes, checkSessionGrowth, UNCHANGED };
