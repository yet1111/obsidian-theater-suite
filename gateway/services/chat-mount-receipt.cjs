'use strict';

const DEFAULT_GUARDS = ['assistant_only', 'no_model_use_claim'];
const MAX_DIRECTOR_NOTE_CHARS = 240;
const MAX_LORE_ID_CHARS = 160;
const MAX_LORE_TITLE_CHARS = 240;
const MAX_REASON_CHARS = 160;

function cleanText(value, maxChars) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim().slice(0, maxChars);
}

function normalizeDirectorNotes(raw) {
  if (!Array.isArray(raw)) return null;
  const items = raw.map((item) => {
    const summary = cleanText(item?.summary ?? item, MAX_DIRECTOR_NOTE_CHARS);
    if (!summary) return null;
    return {
      kind: cleanText(item?.kind || 'director_note', 64) || 'director_note',
      summary,
    };
  }).filter(Boolean).slice(0, 12);
  return items.length ? { count: items.length, items } : null;
}

function normalizeLore(raw, fallbackDelivery = 'added') {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const allowed = new Set(['added', 'reused', 'injected', 'unknown']);
  return raw.map((item) => {
    const id = cleanText(item?.id ?? item, MAX_LORE_ID_CHARS);
    if (!id || seen.has(id)) return null;
    seen.add(id);
    const title = cleanText(item?.title || id, MAX_LORE_TITLE_CHARS) || id;
    const delivery = fallbackDelivery === 'reused' ? 'reused' : allowed.has(item?.delivery) ? item.delivery
      : allowed.has(fallbackDelivery) ? fallbackDelivery : 'unknown';
    return { id, title, delivery };
  }).filter(Boolean);
}

function baseReceipt(channel, coverage, lore, directorNotes, unobservedReasons) {
  return {
    version: 1,
    channel,
    coverage,
    lore,
    episodes: [],
    core: 'none',
    directorNotes,
    guards: [...DEFAULT_GUARDS],
    unobservedReasons: [...new Set(unobservedReasons.filter(Boolean))],
  };
}

function buildRelayMountReceipt({
  lore = [], delivery = 'added', directorNotes = [], coverage = 'complete', unobservedReasons = [],
} = {}) {
  return baseReceipt(
    'relay',
    coverage,
    normalizeLore(lore, delivery),
    normalizeDirectorNotes(directorNotes),
    unobservedReasons,
  );
}

function buildOfficialMountReceipt({ directorNotes = [], appliedDirectorNotesCount = 0 } = {}) {
  const notes = normalizeDirectorNotes(directorNotes);
  const applied = Boolean(notes);
  return baseReceipt(
    'official',
    applied ? 'partial' : 'unavailable',
    [],
    notes,
    ['official_cli_worldbook_unobserved'],
  );
}

function markMountReceiptPartial(receipt, reason) {
  if (!receipt || typeof receipt !== 'object') return null;
  return {
    ...receipt,
    coverage: 'partial',
    unobservedReasons: [...new Set([
      ...(Array.isArray(receipt.unobservedReasons) ? receipt.unobservedReasons : []),
      cleanText(reason, MAX_REASON_CHARS),
    ].filter(Boolean))],
  };
}

function sanitizeMountReceipt(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const channel = raw.channel === 'relay' || raw.channel === 'official' ? raw.channel : '';
  if (!channel) return null;
  const coverage = ['complete', 'partial', 'unavailable'].includes(raw.coverage)
    ? raw.coverage : 'unavailable';
  const guards = Array.from(new Set([
    ...DEFAULT_GUARDS,
    ...(Array.isArray(raw.guards) ? raw.guards : []).map(item => cleanText(item, 64)).filter(Boolean),
  ]));
  const reasons = Array.from(new Set(
    (Array.isArray(raw.unobservedReasons) ? raw.unobservedReasons : [])
      .map(item => cleanText(item, MAX_REASON_CHARS)).filter(Boolean),
  ));
  return {
    version: 1,
    channel,
    coverage,
    lore: normalizeLore(raw.lore, 'unknown'),
    episodes: [],
    core: ['none', 'injected', 'cleared', 'unknown'].includes(raw.core) ? raw.core : 'none',
    directorNotes: normalizeDirectorNotes(raw.directorNotes?.items),
    guards,
    unobservedReasons: reasons,
  };
}

module.exports = {
  buildRelayMountReceipt,
  buildOfficialMountReceipt,
  markMountReceiptPartial,
  sanitizeMountReceipt,
  normalizeDirectorNotes,
  normalizeLore,
};
