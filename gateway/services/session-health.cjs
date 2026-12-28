'use strict';

const path = require('path');
const fs = require('fs');

function createSessionHealth(deps) {
  const { SAFE_ID_RE, resolveCanonicalDir, readBoundedFileNoFollow, activeStreams, DEFAULT_APP_MODEL } = deps;
  function toSafeNonNegInt(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  const cliHealthCache = new Map(); // key = path|mtime|size -> parsed stats
  const CLI_BRAIN_DIR = path.join(require('os').homedir(), '.gemini', 'antigravity-cli', 'brain');

  function readCliTranscriptHealth(cliConvId) {
    if (!cliConvId || !SAFE_ID_RE.test(cliConvId)) return null;
    try {
      const brainReal = resolveCanonicalDir(CLI_BRAIN_DIR);
      if (!brainReal) return null;
      const logPath = path.join(brainReal, cliConvId, '.system_generated', 'logs', 'transcript.jsonl');
      const realLog = fs.realpathSync(logPath);
      if (!realLog.startsWith(brainReal + path.sep)) return null;
      const st = fs.statSync(realLog);
      if (!st.isFile() || st.size <= 0 || st.size > 16 * 1024 * 1024) return null;
      const cacheKey = `${realLog}|${Math.round(st.mtimeMs)}|${st.size}`;
      if (cliHealthCache.has(cacheKey)) return cliHealthCache.get(cacheKey);

      const readRes = readBoundedFileNoFollow(realLog, 16 * 1024 * 1024);
      if (!readRes.ok) return null;

      let sumInput = 0;
      let sumCacheRead = 0;
      let lastContextTokens = 0;
      let calls = 0;
      let seenCacheHit = false;
      let hasCheckpoint = false;
      let lastModel = '';
      for (const line of readRes.content.split('\n')) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!obj || typeof obj !== 'object') continue;
        if (obj.type === 'CHECKPOINT') hasCheckpoint = true;
        if (obj.type === 'PLANNER_RESPONSE') {
          if (typeof obj.model === 'string' && obj.model.trim()) lastModel = obj.model.trim();
          const inp = toSafeNonNegInt(obj.input_tokens);
          const cr = toSafeNonNegInt(obj.cache_read_tokens);
          if (inp > 0 || cr > 0) {
            calls += 1;
            sumInput += inp;
            sumCacheRead += cr;
            lastContextTokens = inp + cr;
            if (cr > 0) seenCacheHit = true;
          }
        }
      }
      const res = calls > 0 ? { calls, sumInput, sumCacheRead, lastContextTokens, seenCacheHit, hasCheckpoint, lastModel } : null;
      cliHealthCache.set(cacheKey, res);
      if (cliHealthCache.size > 24) {
        const oldest = cliHealthCache.keys().next().value;
        cliHealthCache.delete(oldest);
      }
      return res;
    } catch {
      return null;
    }
  }

  function computeAppSessionHealth(sess) {
    if (!sess) return null;
    const msgs = Array.isArray(sess.messages) ? sess.messages : [];
    const userMsgs = msgs.filter((m) => m && m.role === 'user');
    const storyUserMsgs = userMsgs.filter((m) => !m.isOoc);
    const asstMsgs = msgs.filter((m) => m && m.role === 'assistant');
    const turns = userMsgs.length;
    const storyTurns = storyUserMsgs.length;

    let totalContextTokens = 0;
    let cacheHitRatePct = null;
    let seenCacheHit = false;
    let hasCheckpoint = false;
    let calls = asstMsgs.length;

    // Primary truth: per-call token telemetry from the official `agy` CLI transcript
    // unless the session has third-party relay turns (which store exact per-turn usage directly on messages).
    const hasRelayMsgs = asstMsgs.some((m) => m && m.engine === 'relay');
    const cliStats = !hasRelayMsgs ? readCliTranscriptHealth(sess.cliConvId) : null;
    if (cliStats) {
      totalContextTokens = cliStats.lastContextTokens;
      seenCacheHit = cliStats.seenCacheHit;
      hasCheckpoint = cliStats.hasCheckpoint;
      calls = cliStats.calls;
      const denom = cliStats.sumInput + cliStats.sumCacheRead;
      if (denom > 0 && (cliStats.seenCacheHit || cliStats.calls > 1 || turns > 1)) {
        cacheHitRatePct = Math.min(100, Math.max(0, Math.round((cliStats.sumCacheRead / denom) * 100)));
      }
    } else {
      // Per-turn usage (relay turns are already per-turn; legacy agy usage is cumulative so compute delta)
      const usageMsgs = asstMsgs.filter((m) => m && m.usage && typeof m.usage === 'object');
      let sumPrompt = 0;
      let sumCacheRead = 0;
      let prevInp = 0;
      let prevCache = 0;
      for (const m of usageMsgs) {
        const rawInp = toSafeNonNegInt(m.usage.input_tokens);
        const rawCache = toSafeNonNegInt(m.usage.cache_read_tokens);
        const isPerTurn = m.engine === 'relay';
        const isCumulative = !isPerTurn && rawInp >= prevInp && rawCache >= prevCache && (prevInp > 0 || prevCache > 0);
        const dInp = isCumulative ? rawInp - prevInp : rawInp;
        const dCache = isCumulative ? rawCache - prevCache : rawCache;
        if (!isPerTurn) {
          prevInp = rawInp;
          prevCache = rawCache;
        }
        const turnTotal = dInp + dCache;
        if (turnTotal > 0) {
          sumPrompt += turnTotal;
          sumCacheRead += dCache;
          totalContextTokens = turnTotal;
          if (dCache > 0) seenCacheHit = true;
        }
      }
      if (sumPrompt > 0 && (seenCacheHit || usageMsgs.length > 1 || turns > 1)) {
        cacheHitRatePct = Math.min(100, Math.max(0, Math.round((sumCacheRead / sumPrompt) * 100)));
      }
    }
    const lastOutputChars = asstMsgs.length ? String(asstMsgs[asstMsgs.length - 1]?.text || '').length : 0;

    // 用户偏好：关闭 30+/40+ 轮底部换窗建议横幅，保留完整健康指标供按需查看
    const advice = null;

    return {
      convId: sess.id,
      turns,
      storyTurns,
      calls,
      lastTurnStatus: activeStreams.has(sess.id) ? 'in_progress' : asstMsgs.length ? 'done' : 'none',
      lastTurnOutputChars: lastOutputChars,
      cacheHitRatePct,
      seenCacheHit,
      totalContextTokens,
      model: sess.model || DEFAULT_APP_MODEL,
      advice,
      hasStory: storyTurns > 0,
    };
  }

  return { computeAppSessionHealth };
}

module.exports = { createSessionHealth };
