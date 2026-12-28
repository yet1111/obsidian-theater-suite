'use strict';

const { readLocalLorebookIndex, readWorldbookFile, indexMaxStage, parseStageInt } = require('./worldbook-service.cjs');

const MAX_LORE_MATCHES = 3;
const MAX_LORE_CHARS_TOTAL = 6000;
const list = values => Array.isArray(values) ? values : [];
const wordList = items => list(items)
  .map(v => typeof v === 'string' ? v : (v?.text ?? v?.pattern))
  .filter(v => typeof v === 'string' && v.length > 0);

const isBlankish = v => v == null || (typeof v === 'string' && !v.trim());
const numVal = (v, fallback) => !isBlankish(v) && Number.isFinite(Number(v)) ? Number(v) : fallback;
const intVal = (v, fallback) => Math.round(numVal(v, fallback));
const stageInt = v => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647 ? v : undefined;

function rules(items, key) {
  const unique = new Map(), detailed = new Set();
  for (const value of items) {
    const raw = typeof value === 'string' ? value : value?.[key] ?? value?.text ?? value?.pattern;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const text = key === 'text' ? raw.trim() : raw;
    const rule = { [key]: text };
    if (Number.isFinite(value.weight)) rule.weight = value.weight;
    const min = stageInt(value.min_stage) ?? stageInt(value.minStage);
    const max = stageInt(value.max_stage) ?? stageInt(value.maxStage);
    if (min !== undefined) rule.minStage = min;
    if (max !== undefined) rule.maxStage = max;
    if (Object.keys(rule).length > 1) detailed.add(text);
    unique.set(JSON.stringify(rule), rule);
  }
  // A flat alias must not turn a stage-limited rule into an unconditional hit.
  return [...unique.values()].filter(rule => !detailed.has(rule[key]) || Object.keys(rule).length > 1);
}

function loreMetadata(row, fallbackMaxStage = 7) {
  return {
    category: String(row.category || 'background'), priority: intVal(row.priority, 0),
    minStage: parseStageInt(row.min_stage, 0), maxStage: parseStageInt(row.max_stage, fallbackMaxStage),
    keywords: [...new Set([...wordList(row.keywords), ...wordList(row.patterns)])],
    regexPatterns: wordList(row.regex_patterns),
    excludeRegex: wordList(row.exclude_regex ?? row.exclude_patterns),
    minScore: numVal(row.min_score, 1), keywordWeight: numVal(row.keyword_weight, 1),
    reminder: typeof row.reminder === 'string' ? row.reminder : '',
    alwaysActive: row.always_active === true,
    keywordRules: rules([...list(row.keywords), ...list(row.patterns)], 'text'),
    regexRules: rules(list(row.regex_patterns), 'pattern'),
  };
}

function within(rule, stage) {
  return stage == null || ((rule.minStage == null || stage >= rule.minStage) &&
    (rule.maxStage == null || stage <= rule.maxStage));
}

function matches(entry, query, stage, compile) {
  if (entry.alwaysActive) return true;
  if (!query.trim()) return false;
  let masked = query;
  for (const pattern of entry.excludeRegex) {
    const regex = compile(pattern, 'gi');
    if (regex) masked = masked.replace(regex, ' ');
  }
  const lower = masked.toLowerCase();
  const threshold = entry.minScore > 0 ? entry.minScore : 1;
  let score = 0;
  for (const rule of entry.keywordRules) {
    if (!within(rule, stage) || !lower.includes(rule.text.toLowerCase())) continue;
    score += Math.max(1, rule.weight ?? entry.keywordWeight);
    if (score >= threshold) return true;
  }
  for (const rule of entry.regexRules) {
    if (!within(rule, stage) || !compile(rule.pattern, 'i')?.test(masked)) continue;
    score += Math.max(1, rule.weight ?? entry.keywordWeight);
    if (score >= threshold) return true;
  }
  return false;
}

function order(a, b) {
  return Number(b.category.toLowerCase() === 'guard') - Number(a.category.toLowerCase() === 'guard') ||
    Number(b.alwaysActive) - Number(a.alwaysActive) || b.priority - a.priority ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function matchWorldbook(dir, queryTexts, stage, isSafeLinearRegex) {
  const info = readLocalLorebookIndex(dir);
  if (!info) return [];
  const query = queryTexts.filter(Boolean).join('\n').slice(0, 2000);
  let regexBudget = 96;
  function compile(pattern, flags) {
    if (regexBudget <= 0) return null;
    regexBudget--;
    if (!isSafeLinearRegex(pattern)) return null;
    try { return new RegExp(pattern, flags); } catch { return null; }
  }
  const defaultMaxStage = indexMaxStage(info.index);
  const pool = list(info.index.entries)
    .filter(e => typeof e?.file === 'string' && e.file.trim())
    .map(e => ({ ...loreMetadata(e, defaultMaxStage), id: String(e.id || e.file).trim(), title: String(e.title || e.file), file: e.file.trim() }))
    .filter(e => within(e, stage)).sort(order).slice(0, 64);
  const selected = [];
  let budget = MAX_LORE_CHARS_TOTAL;
  for (const entry of pool) {
    if (!matches(entry, query, stage, compile)) continue;
    const { id, title, file, category, alwaysActive, priority, reminder } = entry;
    const f = readWorldbookFile(info.loreDirReal, file, 64 * 1024);
    if (!f.ok || !f.content.trim()) continue;
    const content = f.content.trim().slice(0, Math.min(2600, budget));
    selected.push({ id, title, file, category, alwaysActive, priority, reminder: reminder.trim(), content });
    budget -= content.length;
    if (budget < 300 || selected.length === MAX_LORE_MATCHES) break;
  }
  return selected;
}

module.exports = { loreMetadata, matchWorldbook };
