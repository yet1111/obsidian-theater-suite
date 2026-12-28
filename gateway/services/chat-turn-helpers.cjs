'use strict';

const OOC_PREFIX_RE = /^(?:ooc(?:\s|[,，:：!！?？、.]|$)|【ooc】|\[ooc\]|\(\(|（（)/i;
const OPENING_CMD_RE = /^(?:开始|默认开场|初见|备用开场|开场[一二三四五1-5]|[\u4e00-\u9fff]{1,6}开场)[。！!？?]*$/;

function isFreshStartVersion(version) {
  if (version === 0) return true;
  if (typeof version === 'string' && version.trim() === '0') return true;
  return false;
}

function isOpeningCommandText(message) {
  const t = String(message || '').trim();
  return Boolean(t) && OPENING_CMD_RE.test(t);
}

function shouldInjectRecap({ recapSnapshot, recapVersion, projectVersion, stateVersion, firstStoryMessage } = {}) {
  if (typeof recapSnapshot !== 'string' || !recapSnapshot.trim()) return false;
  if (isFreshStartVersion(recapVersion) || isFreshStartVersion(projectVersion) || isFreshStartVersion(stateVersion)) {
    return false;
  }
  if (isOpeningCommandText(firstStoryMessage)) return false;
  return true;
}

function isArchiveCommandText(message) {
  const t = String(message || '').trim();
  return /^(?:(?:\(\(|（（)\s*(?:同步)?(?:存档|归档)\s*(?:\)\)|））)|【OOC】\s*(?:同步)?(?:存档|归档)|(?:存档|归档))$/.test(t);
}

function isOocInput(message) {
  return OOC_PREFIX_RE.test(String(message || '').trimStart()) || isArchiveCommandText(message);
}

// A leading parenthetical in prose can be a stage direction. Only accept a whole aside.
function isOocReply(message) {
  const text = String(message || '').trim();
  if (!OOC_PREFIX_RE.test(text)) return false;
  const close = text.startsWith('((') ? '))' : text.startsWith('（（') ? '））' : '';
  return !close || text.indexOf(close, 2) === text.length - close.length;
}

// Also guard the initial version when a legacy pair first acquires variants.
function isOocVariant(version) {
  return !!version && (version.isOoc || version.kind === 'save' ||
    isOocInput(version.userText) || isOocReply(version.text));
}

// History reads trust the stored flag. Never reclassify old text under a new prefix rule.
function isChatMessage(m) {
  return !!m && !m.tombstone && m.kind !== 'save' && (m.role === 'user' || m.role === 'assistant') &&
    typeof m.text === 'string' && !!m.text.trim();
}

function isStoryMessage(m) {
  return isChatMessage(m) && !m.isOoc;
}

function terminateChildProcess(runState, graceMs = 3000) {
  const child = runState.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch { /* already exiting */ }
  if (!runState.killTimer) {
    runState.killTimer = setTimeout(() => {
      runState.killTimer = null;
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already exiting */ }
      }
    }, graceMs);
    runState.killTimer.unref?.();
    child.once('close', () => {
      clearTimeout(runState.killTimer);
      runState.killTimer = null;
    });
  }
}

function createChatTurnHelpers(deps) {
  const { redactSecretFromText, MAX_DIRECTOR_NOTE_CHARS, MAX_DIRECTOR_NOTES_TOTAL, MAX_DIRECTOR_NOTES } = deps;
  function sanitizeLogError(raw, exactSecret = '') {
    return redactSecretFromText(String(raw || 'unknown').replace(/[\r\n]+/g, ' '), exactSecret)
    .trim()
    .slice(0, 240);
  }
  function logChatError(engine, sessionId, model, durationMs, rolledBack, errText, exactSecret = '') {
    console.log(
    `${new Date().toISOString()} [app-api] chat_error engine=${engine} session=${sessionId} model=${model} ms=${Math.max(0, Math.round(durationMs || 0))} rolledBack=${rolledBack ? '1' : '0'} err=${sanitizeLogError(errText, exactSecret)}`,
    );
  }
  function isArchiveLikeOoc(message) {
    const t = String(message || '').trim();
    if (isArchiveCommandText(t)) return true;
    if (!OOC_PREFIX_RE.test(t)) return false;
    return t.replace(OOC_PREFIX_RE, '').split(/[，,。.!！;；\n]/).some((clause) => {
      if (!/(?:存档|归档)/.test(clause)) return false;
      if (/(?:别|不要|不用|无需|不必|暂不|先不|不再|不想|禁止|取消|停止|暂停|不(?=\s*(?:存档|归档))).*(?:存档|归档)/.test(clause)) return false;
      const isQuestion = /(?:是否|有没有|是不是|能否|可否|能不能|可不可以|要不要|何时|什么时候|如何|怎么|为什么|为何|哪里|哪儿|在哪)|(?:吗|么|了没|没有|[?？])[\s)）\]】]*$/.test(clause);
      // Explicit requests can end with a polite question, e.g. “帮我存档好吗？”。
      return !isQuestion || /^\s*(?:帮我|替我|给我|请|麻烦|劳驾)\s*(?:同步)?(?:存档|归档)(?:好吗|好么|可以吗|行吗|吧)?[?？\s)）\]】]*$/.test(clause);
    });
  }
  function sanitizeDirectorNotes(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    let total = 0;
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const t = item.replace(/\r/g, '').trim().slice(0, MAX_DIRECTOR_NOTE_CHARS);
      if (!t) continue;
      if (total + t.length > MAX_DIRECTOR_NOTES_TOTAL) break;
      out.push(t);
      total += t.length;
      if (out.length >= MAX_DIRECTOR_NOTES) break;
    }
    return out;
  }

  return { sanitizeLogError, logChatError, isArchiveCommandText, isArchiveLikeOoc, sanitizeDirectorNotes };
}

module.exports = { createChatTurnHelpers, terminateChildProcess, OOC_PREFIX_RE,
  isOocInput, isOocReply, isOocVariant, isChatMessage, isStoryMessage,
  isFreshStartVersion, isOpeningCommandText, shouldInjectRecap };
