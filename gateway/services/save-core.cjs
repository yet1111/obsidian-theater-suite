'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const { legacyKeys, layeredKeys, detectArchiveLayout } = require('../storage/archive-files.cjs');
const malformed = 'MALFORMED_ENVELOPE';
const disallowed = 'DISALLOWED_OP_OR_FIELD';
const invalid = 'INVALID_STATE_TRANSITION';
const text = value => typeof value === 'string' && value.trim().length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const failure = errorCode => ({ ok: false, errorCode });

function sanitizeSurrogates(str) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str[i] + str[++i];
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += str[i];
    }
  }
  return out;
}

function normalizeLineEndings(str) {
  return sanitizeSurrogates(String(str)).replace(/\r\n?/g, '\n');
}

function canonicalRev(files) {
  return canonicalRevForLayout(files, 'legacy_v1');
}

function canonicalRevForLayout(files, layout) {
  if (layout !== 'legacy_v1' && layout !== 'layered_v2') throw Error('未知存档布局');
  const keys = layout === 'layered_v2' ? layeredKeys : legacyKeys;
  const hash = crypto.createHash('sha256');
  for (const key of keys) {
    if (typeof files[key] !== 'string') continue;
    const norm = normalizeLineEndings(files[key]);
    hash.update(key + '\n' + Buffer.byteLength(norm) + '\n' + norm + '\n');
  }
  return 'sha256:' + hash.digest('hex');
}

function computeSaveId(bookId, baseRev, coveredMsgIds) {
  return 'sv_' + sha([bookId, baseRev, coveredMsgIds.join(',')].join('\n')).slice(0, 16);
}

// Object key order, JSON whitespace and the Markdown wrapper carry no proposal semantics.
function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (!object(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function extractJsonEnvelope(rawText) {
  if (!text(rawText)) return failure(malformed);
  const source = rawText.trim();
  const fenced = /^```json\s+([\s\S]*?)\s*```$/i.exec(source);
  try {
    const envelope = JSON.parse(fenced ? fenced[1] : source);
    if (!object(envelope)) return failure(malformed);
    return { ok: true, envelope, proposalHash: 'sha256:' + sha(canonicalJson(envelope)) };
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof RangeError) return failure(malformed);
    throw err;
  }
}

const PORTABLE_ESCAPES = new Set(['n', 'r', 't', 'f', '^', '$', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/']);

function regexReason(pattern) {
  if (typeof pattern !== 'string' || !pattern.length || pattern.length > 320) return 'length';
  const groups = [];
  let inClass = false;
  let classStart = false;
  let closed = null;
  let wildcardLoopEnd = -1;
  let previousRepeat = false;
  let consecutiveOpt = 0;
  let totalQuantifiers = 0;
  let unboundedQuantifiers = 0;

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      const esc = pattern[++i];
      if (!esc) return 'syntax';
      if (/[1-9k]/.test(esc)) return 'backref';
      if (esc === 'p' || esc === 'P') return 'unicode_property_non_portable';
      if (esc === 'u') {
        if (!/^[0-9a-fA-F]{4}/.test(pattern.slice(i + 1))) return 'non_portable_escape';
        i += 4;
      } else if (esc === 'x') {
        if (!/^[0-9a-fA-F]{2}/.test(pattern.slice(i + 1))) return 'non_portable_escape';
        i += 2;
      } else if (!PORTABLE_ESCAPES.has(esc) && !(inClass && esc === '-')) {
        return 'non_portable_escape';
      }
      if (inClass) { classStart = false; continue; }
      closed = null;
      if (i + 1 >= pattern.length || !'*+?{'.includes(pattern[i + 1])) {
        previousRepeat = false;
        consecutiveOpt = 0;
      }
      continue;
    }
    if (inClass) {
      if (c === ']') {
        if (classStart) return 'syntax';
        inClass = false;
        if (i + 1 >= pattern.length || !'*+?{'.includes(pattern[i + 1])) {
          previousRepeat = false;
          consecutiveOpt = 0;
        }
        continue;
      }
      if (c === '^' && classStart && pattern[i - 1] === '[') continue;
      if (c === '[' || (c === '&' && pattern[i + 1] === '&')) return 'non_portable_class';
      classStart = false;
      continue;
    }
    if (c === '[') { inClass = true; classStart = true; closed = null; continue; }
    if (c === ']' || c === '}') return 'syntax';
    const tail = pattern.slice(i);
    if (c === '(') {
      if (/^\(\?<([=!])/.test(tail)) return 'lookbehind';
      if (/^\(\?[=!]/.test(tail)) return 'lookahead';
      if (tail.startsWith('(?') && !tail.startsWith('(?:')) return 'group_type';
      if (groups.length >= 4) return 'depth';
      groups.push({ quantified: false, alt: false, hadRepeatBefore: previousRepeat });
      if (tail.startsWith('(?:')) i += 2;
    } else if (c === ')') {
      closed = groups.pop();
      if (!closed) return 'syntax';
      if (groups.length) {
        groups.at(-1).quantified ||= closed.quantified;
        groups.at(-1).alt ||= closed.alt;
      }
      if (pattern[i + 1] === '?' || pattern.startsWith('{0,1}', i + 1)) previousRepeat ||= closed.hadRepeatBefore;
      if (i + 1 >= pattern.length || !'*+?{'.includes(pattern[i + 1])) {
        previousRepeat = false;
        consecutiveOpt = 0;
      }
      continue;
    } else if (c === '|') {
      if (groups.length) groups.at(-1).alt = true;
      previousRepeat = false;
      consecutiveOpt = 0;
    } else if (c === '.' && /^[.][*+]/.test(tail)) {
      if (i === wildcardLoopEnd) return 'double_wildcard_loop';
      wildcardLoopEnd = i + (tail[2] === '?' ? 3 : 2);
    } else if ('*+?{'.includes(c)) {
      let isRepeat = c === '*' || c === '+';
      if (c === '*' || c === '+') unboundedQuantifiers++;
      if (c === '{') {
        const bound = /^\{(\d+)(?:,(\d*))?\}/.exec(tail);
        if (!bound) return 'syntax';
        const min = Number(bound[1]);
        const upper = bound[2] === undefined ? min : Number(bound[2]);
        if (min > 64 || bound[2] === '' || upper > 128) return 'quantifier_range';
        if (upper < min) return 'syntax';
        isRepeat = upper > 1;
        i += bound[0].length - 1;
      }
      if (isRepeat && closed?.quantified) return 'nested_quantifier';
      if (isRepeat && closed?.alt) return 'alt_quantifier';
      totalQuantifiers++;
      if (totalQuantifiers > 12 || unboundedQuantifiers > 2) return 'too_many_quantifiers';
      if (isRepeat) {
        if (previousRepeat) return 'adjacent_quantifier';
        previousRepeat = true;
        consecutiveOpt = 0;
      } else {
        consecutiveOpt++;
        if (consecutiveOpt > 2) return 'adjacent_quantifier';
      }
      if (groups.length) groups.at(-1).quantified = true;
      if (pattern[i + 1] === '?') i++;
      if (i + 1 < pattern.length && '*+?{'.includes(pattern[i + 1])) return 'syntax';
    } else {
      if (i + 1 >= pattern.length || !'*+?{'.includes(pattern[i + 1])) {
        previousRepeat = false;
        consecutiveOpt = 0;
      }
    }
    closed = null;
  }
  if (inClass || groups.length) return 'syntax';
  try { new RegExp(pattern, 'u'); } catch { return 'syntax'; }
  return null;
}

function isPortableSafeRegex(pattern) {
  const reason = regexReason(pattern);
  return { ok: reason === null, reason };
}

const HEADING_INJECTION_RE = /(?:^|\n)[ \t]*## (?:[1-5] |增量存档)/;

function validateEnvelope(env, archetype, currentRev) {
  const patch = env.recordPatch;
  if (env.schemaVersion !== 1 || !text(env.opId) || !text(env.baseRev) || !text(env.storyDate) ||
      typeof env.finishReason !== 'string' || !Number.isInteger(env.opsCount) || !Array.isArray(env.ops) ||
      !object(patch) || !text(patch.stopPoint) || !text(patch.historyEntry)) return malformed;
  if (Object.hasOwn(patch, 'relationsAppend') && typeof patch.relationsAppend !== 'string') return malformed;
  if (Object.hasOwn(patch, 'arrangementsUpdate')) {
    const a = patch.arrangementsUpdate;
    if (!object(a) || typeof a.oldValue !== 'string' || !text(a.newValue)) return malformed;
  }
  if (env.finishReason !== 'stop') return 'TRUNCATED_OUTPUT';
  if (env.opsCount !== env.ops.length) return 'OPS_COUNT_MISMATCH';
  if (currentRev !== undefined && env.baseRev !== currentRev) return 'BASE_REV_MISMATCH';
  if (archetype === 'classic_dual' && env.ops.length) return 'UNSUPPORTED_OPS_FOR_CLASSIC';
  for (const field of [patch.stopPoint, patch.historyEntry, patch.relationsAppend, patch.arrangementsUpdate?.newValue]) {
    if (typeof field === 'string' && HEADING_INJECTION_RE.test(normalizeLineEndings(field))) return disallowed;
  }
  return null;
}

const stateFields = {
  story_date: text, stage_label: text,
  stage: (v, prev) => Number.isInteger(v) && Number.isInteger(prev) && v >= 0 && v <= 7 && prev <= v && v <= prev + 1,
  cooldown_active: v => typeof v === 'boolean',
  cooldown_retracted: v => typeof v === 'boolean',
  cooldown_reason: v => typeof v === 'string',
  cooldown_since_date: v => typeof v === 'string',
  cooldown_reset_date: v => typeof v === 'string',
  cooldown_clean_visits: v => Number.isSafeInteger(v) && v >= 0,
  wechat_added: (v, prev) => typeof v === 'boolean' && (prev !== true || v),
  recent_summary: v => text(v) && Array.from(v).length <= 160,
  family_planning_status: v => ['undiscussed', 'discussing', 'agreed', 'deferred', 'pregnant'].includes(v)
};

function checkedSet(target, op, allowed) {
  if (!Object.hasOwn(op, 'oldValue') || !Object.hasOwn(target, op.field) ||
      !isDeepStrictEqual(target[op.field], op.oldValue)) return 'OLD_VALUE_MISMATCH';
  if (!allowed(op.value, target[op.field])) return invalid;
  target[op.field] = op.value;
  return null;
}

function append(target, field, op) {
  if (!Array.isArray(target[field]) || !text(op.value)) return invalid;
  if (!target[field].includes(op.value)) target[field].push(op.value);
  return null;
}

function stateOp(state, op, refs) {
  const f = op.field;
  if (op.op === 'set' && Object.hasOwn(stateFields, f)) return checkedSet(state, op, stateFields[f]);
  if (op.op === 'incr' && ['cooldown_clean_visits', 'not_same_world_count'].includes(f)) {
    if (!Number.isInteger(op.delta) || op.delta < 1 || op.delta > 5 ||
        !Number.isSafeInteger(state[f]) || !Number.isSafeInteger(state[f] + op.delta)) return invalid;
    state[f] += op.delta;
    return null;
  }
  if (op.op === 'append' && ['unlocked_facts', 'triggered_traps'].includes(f)) {
    if (!refs.has(op.sourceMsgId)) return 'INVALID_SOURCE_MSG_ID';
    return append(state, f, op);
  }
  return disallowed;
}

function castOp(cast, op, refs) {
  if (!cast) return disallowed;
  if (op.op === 'merge_pending') return append(cast, 'merged_pending_ids', op);
  if (!text(op.actorId) || !object(cast.actors) || !Object.hasOwn(cast.actors, op.actorId)) return disallowed;
  const actor = cast.actors[op.actorId];
  if (!object(actor) || !text(op.field)) return disallowed;
  if (op.op === 'actor_append' && op.field === 'known_facts') {
    if (!refs.has(op.sourceMsgId)) return 'INVALID_SOURCE_MSG_ID';
    return append(actor, op.field, op);
  }
  if (op.op !== 'actor_set' || !Object.hasOwn(actor, op.field)) return disallowed;
  const type = typeof actor[op.field];
  if ((op.field === 'last_interaction' || op.field.startsWith('impression_')) && type === 'string') {
    return checkedSet(actor, op, v => typeof v === 'string');
  }
  if (op.field.startsWith('knows_') && type === 'boolean') return checkedSet(actor, op, v => typeof v === 'boolean');
  return disallowed;
}

const headings = ['## 1 停点', '## 2 关系与知情', '## 3 有效安排', '## 4 历史', '## 5 末条（勿重演）'];

function splitRichSections(doc) {
  const parts = [];
  let from = 0;
  for (const m of doc.matchAll(/\n\n?(?=## [1-5] (?:停点|关系与知情|有效安排|历史|末条（勿重演）)(?:\n|$))/g)) {
    parts.push(doc.slice(from, m.index));
    from = m.index + m[0].length;
    if (parts.length === headings.length) break;
  }
  parts.push(doc.slice(from));
  return parts;
}

function richRecord(old, version, env, lastTurn) {
  const parts = splitRichSections(old);
  const header = parts.shift().replace(/^(# [^\n]*｜存档v)\d+/m, '$1' + version)
    .replace(/^状态版本[：:]\s*v\d+/m, '状态版本：v' + version);
  const seen = new Set();
  const output = [header];
  const expectedBodies = new Map();
  const patch = env.recordPatch;
  for (const section of parts) {
    const line = section.indexOf('\n');
    const heading = line < 0 ? section : section.slice(0, line);
    const body = line < 0 ? '' : section.slice(line + 1);
    if (seen.has(heading) || !headings.includes(heading)) return failure(malformed);
    seen.add(heading);
    let next = body;
    switch (heading) {
      case headings[0]: next = normalizeLineEndings(patch.stopPoint).trim(); break;
      case headings[1]:
        if (text(patch.relationsAppend)) next += '\n' + normalizeLineEndings(patch.relationsAppend).trim();
        break;
      case headings[2]:
        if (patch.arrangementsUpdate) {
          const { oldValue, newValue } = patch.arrangementsUpdate;
          if (body !== normalizeLineEndings(oldValue)) return failure('OLD_VALUE_MISMATCH');
          next = normalizeLineEndings(newValue).trim();
        }
        break;
      case headings[3]:
        next = body + '\n- ' + normalizeLineEndings(patch.historyEntry).trim().replace(/^-\s*/, '');
        if (!next.startsWith(body)) return failure(invalid);
        break;
      case headings[4]: next = lastTurn; break;
    }
    expectedBodies.set(heading, next);
    output.push(heading + '\n' + next);
  }
  if (seen.size !== headings.length) return failure(malformed);
  const record = output.join('\n\n');
  // Post-render round-trip verification guarantees sections 1-4 cannot be hijacked.
  const verify = splitRichSections(record).slice(1);
  if (verify.length !== headings.length) return failure(disallowed);
  for (let i = 0; i < 4; i++) {
    const idx = verify[i].indexOf('\n');
    const h = idx < 0 ? verify[i] : verify[i].slice(0, idx);
    const b = idx < 0 ? '' : verify[i].slice(idx + 1);
    if (h !== headings[i] || b !== expectedBodies.get(headings[i])) return failure(disallowed);
  }
  return { record };
}

function escapeClassicField(str) {
  return normalizeLineEndings(str).replace(/\n/g, '\n  ');
}

function classicVersion(old) {
  let prev = 0;
  const firstHeading = old.search(/^## /m);
  const headerSlice = firstHeading < 0 ? old : old.slice(0, firstHeading);
  for (const m of headerSlice.matchAll(/^状态版本[：:][ \t]*v(\d{1,15})\b/gm)) prev = Math.max(prev, Number(m[1]));
  for (const m of old.matchAll(/^## 增量存档 · v(\d{1,15})（/gm)) prev = Math.max(prev, Number(m[1]));
  return prev;
}

function classicRecord(old, env, user, assistant, args) {
  const prev = classicVersion(old);
  if (!Number.isSafeInteger(prev + 1)) return failure(invalid);
  const p = env.recordPatch;
  const lines = [
    '## 增量存档 · v' + (prev + 1) + '（' + normalizeLineEndings(env.storyDate) + '）',
    '- **停点**：' + escapeClassicField(p.stopPoint),
    '- **进展**：' + escapeClassicField(p.historyEntry),
    '- **末轮（' + args.playerName + '）**：' + escapeClassicField(user),
    '- **末轮（' + args.heroineName + '）**：' + escapeClassicField(assistant),
  ];
  const record = old + '\n\n' + lines.join('\n');
  if (!record.startsWith(old)) return failure(invalid);
  return { newVersion: prev + 1, files: { 'record.md': record } };
}

function richFiles(old, env, args, ids, lastTurn) {
  let state, cast;
  try {
    state = JSON.parse(args.files['state.json']);
    if (Object.hasOwn(args.files, 'cast_memory.json')) cast = JSON.parse(args.files['cast_memory.json']);
  } catch { return failure(malformed); }
  if (!object(state) || (cast !== undefined && !object(cast))) return failure(malformed);
  const version = state.state_version + 1;
  if (!Number.isSafeInteger(state.state_version) || !Number.isSafeInteger(version) || version < 1) return failure(invalid);
  const refs = new Set(ids);
  for (const op of env.ops) {
    if (!object(op)) return failure(malformed);
    if (Object.hasOwn(op, 'field') && typeof op.field !== 'string') return failure(disallowed);
    let error = disallowed;
    if (op.target === 'state') error = stateOp(state, op, refs);
    if (op.target === 'cast') error = castOp(cast, op, refs);
    if (error) return failure(error);
  }
  const merged = richRecord(old, version, env, lastTurn);
  if (merged.errorCode) return merged;
  state.state_version = version;
  const files = { 'record.md': merged.record, 'state.json': JSON.stringify(state, null, 2) };
  if (cast) {
    cast.state_version = version;
    files['cast_memory.json'] = JSON.stringify(cast, null, 2);
  }
  return { files, newVersion: version };
}

function applySaveProposal(args) {
  const { archetype, files, bookId, coveredTurns } = args;
  const parsed = extractJsonEnvelope(args.rawModelOutput);
  if (!parsed.ok) return parsed;
  const env = parsed.envelope;
  if (!object(files) || typeof files['record.md'] !== 'string' ||
      !['rich_tri_v2', 'classic_dual'].includes(archetype)) return failure(malformed);
  const error = validateEnvelope(env, archetype, canonicalRev(files));
  if (error) return failure(error);
  if (!Array.isArray(coveredTurns) || !coveredTurns.every(t => object(t) && text(t.id) && typeof t.text === 'string')) return failure(malformed);
  const user = coveredTurns.findLast(t => t.role === 'user');
  const assistant = coveredTurns.findLast(t => t.role === 'assistant');
  if (!user || !assistant) return failure(malformed);
  const ids = coveredTurns.map(t => t.id);
  const old = normalizeLineEndings(files['record.md']);
  const userText = normalizeLineEndings(user.text);
  const assistantText = normalizeLineEndings(assistant.text);
  const isClassic = archetype === 'classic_dual';
  const lastTurn = args.playerName + '原文：\n' + userText + '\n' + args.heroineName +
    '末轮原文切片（' + normalizeLineEndings(env.storyDate) + '停点）：\n' + assistantText;
  const result = isClassic ? classicRecord(old, env, userText, assistantText, args) : richFiles(old, env, args, ids, lastTurn);
  if (result.errorCode) return result;
  const budget = args.maxRecordBytes ?? (isClassic ? 48000 : 18000);
  if (!Number.isSafeInteger(budget) || Buffer.byteLength(result.files['record.md']) > budget) return failure('RECORD_BUDGET_EXCEEDED');
  return { ok: true, ...result, opId: env.opId, baseRev: env.baseRev, newRev: canonicalRev(result.files),
    saveId: computeSaveId(bookId, env.baseRev, ids), proposalHash: parsed.proposalHash, envelope: env };
}

module.exports = { normalizeLineEndings, canonicalRev, canonicalRevForLayout, detectArchiveLayout, computeSaveId,
  isPortableSafeRegex, extractJsonEnvelope, validateEnvelope, classicVersion, applySaveProposal };
