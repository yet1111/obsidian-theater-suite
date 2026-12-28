'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildRelayMountReceipt,
  buildOfficialMountReceipt,
  markMountReceiptPartial,
} = require('./services/chat-mount-receipt.cjs');
const { createTheaterViewService } = require('./services/theater-view-service.cjs');

test('relay receipt exposes only safe added lore and explicit notes', () => {
  const receipt = buildRelayMountReceipt({
    lore: [{ id: 'lore_cafe', title: '雨夜书店', delivery: 'added' }],
    directorNotes: ['把光线写柔和些'],
    privateSuffix: '[PRIVATE_PROMPT]',
    relayLoreIds: ['PRIVATE_LORE'],
  });
  assert.deepEqual(receipt, {
    version: 1,
    channel: 'relay',
    coverage: 'complete',
    lore: [{ id: 'lore_cafe', title: '雨夜书店', delivery: 'added' }],
    episodes: [],
    core: 'none',
    directorNotes: {
      count: 1,
      items: [{ kind: 'director_note', summary: '把光线写柔和些' }],
    },
    guards: ['assistant_only', 'no_model_use_claim'],
    unobservedReasons: [],
  });
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE/);
});

test('relay receipt marks reused lore without crossing private context fields', () => {
  const receipt = buildRelayMountReceipt({
    lore: [{ id: 'lore_cafe', title: '雨夜书店' }],
    delivery: 'reused',
    privateSuffix: 'PRIVATE_PROMPT',
  });
  assert.deepEqual(receipt.lore, [{ id: 'lore_cafe', title: '雨夜书店', delivery: 'reused' }]);
  assert.doesNotMatch(JSON.stringify(receipt), /relayContextSuffix|relayLoreIds|PRIVATE/);
});

test('official receipt always reports CLI worldbook as unobserved', () => {
  const empty = buildOfficialMountReceipt();
  assert.deepEqual(empty, {
    version: 1,
    channel: 'official',
    coverage: 'unavailable',
    lore: [],
    episodes: [],
    core: 'none',
    directorNotes: null,
    guards: ['assistant_only', 'no_model_use_claim'],
    unobservedReasons: ['official_cli_worldbook_unobserved'],
  });
  const withNotes = buildOfficialMountReceipt({ directorNotes: ['慢一点'], appliedDirectorNotesCount: 1 });
  assert.equal(withNotes.coverage, 'partial');
  assert.deepEqual(withNotes.directorNotes, {
    count: 1,
    items: [{ kind: 'director_note', summary: '慢一点' }],
  });
  assert.deepEqual(withNotes.unobservedReasons, ['official_cli_worldbook_unobserved']);
});

test('reuse rebuilds lore delivery and cancellation downgrades coverage', () => {
  const reused = buildRelayMountReceipt({
    lore: [{ id: 'lore1', title: '旧', delivery: 'added' }],
    delivery: 'reused', directorNotes: ['保持慢节奏'],
  });
  assert.equal(reused.coverage, 'complete');
  assert.equal(reused.lore[0].delivery, 'reused');
  assert.deepEqual(reused.directorNotes?.items.map(item => item.summary), ['保持慢节奏']);
  const partial = markMountReceiptPartial(reused, 'turn_cancelled_partial');
  assert.equal(partial.coverage, 'partial');
  assert.ok(partial.unobservedReasons.includes('turn_cancelled_partial'));
});

test('theater view projects only the active story variant receipt', () => {
  const view = createTheaterViewService({
    DEFAULT_APP_MODEL: 'test-model', activeStreams: new Map(), extractRecapTail: () => null,
    upsertAppSession: value => value, resolveCanonicalDir: value => value,
    readLocalLorebookIndex: () => null, extractIndexKeywords: () => [], extractFilename: value => value,
    rewriteImageUrl: (_project, file) => file, formatTimeHHMM: () => '12:00',
    toPublicVariants: () => [], computeAppSessionHealth: () => null,
    streamJobs: { getActiveTaskIdForSession: () => '' },
  });
  const old = buildRelayMountReceipt({ lore: [{ id: 'old', title: '旧' }] });
  const current = buildRelayMountReceipt({ lore: [{ id: 'current', title: '新' }] });
  const activeSession = {
    id: 'app_1', messages: [
      { id: 'u1', role: 'user', text: '问' },
      {
        id: 'a1', role: 'assistant', text: '答', activeVariantId: 'v2', mountReceipt: old,
        variants: [{ id: 'v1', mountReceipt: old }, { id: 'v2', mountReceipt: current }],
      },
      { id: 'ooc', role: 'assistant', text: '备注', isOoc: true, mountReceipt: current },
      { id: 'save', role: 'assistant', text: '存档', kind: 'save', mountReceipt: current },
      { id: 'u2', role: 'user', text: '用户', mountReceipt: current },
    ],
  };
  const result = view.buildTheaterView({
    rp: { project: { id: 'p1' } },
    th: { project: { name: '测试书', title: '测试书' } },
    pid: 'p1', activeSource: 'app', activeSession,
    unifiedSessions: [{ id: 'app_1', source: 'app', model: 'test-model' }],
    desktopSessions: [], limit: 50, lore: null,
  });
  assert.deepEqual(result.messages.find(message => message.id === 'a1').mountReceipt.lore,
    [{ id: 'current', title: '新', delivery: 'added' }]);
  assert.equal(result.messages.find(message => message.id === 'ooc').mountReceipt, null);
  assert.equal(result.messages.find(message => message.id === 'save').mountReceipt, null);
  assert.equal(result.messages.find(message => message.id === 'u2').mountReceipt, null);
  assert.doesNotMatch(JSON.stringify(result), /relayContextSuffix|relayLoreIds/);
});

test('active variant without receipt never falls back to stale assistant receipt', () => {
  const view = createTheaterViewService({
    DEFAULT_APP_MODEL: 'test-model', activeStreams: new Map(), extractRecapTail: () => null,
    upsertAppSession: value => value, resolveCanonicalDir: value => value,
    readLocalLorebookIndex: () => null, extractIndexKeywords: () => [], extractFilename: value => value,
    rewriteImageUrl: (_project, file) => file, formatTimeHHMM: () => '12:00',
    toPublicVariants: () => [], computeAppSessionHealth: () => null,
    streamJobs: { getActiveTaskIdForSession: () => '' },
  });
  const stale = buildRelayMountReceipt({ lore: [{ id: 'stale' }] });
  const result = view.buildTheaterView({
    rp: { project: { id: 'p1' } }, th: { project: { name: '测试书' } }, pid: 'p1', activeSource: 'app',
    activeSession: { id: 'app_1', messages: [{ id: 'a1', role: 'assistant', text: '答', activeVariantId: 'v2',
      mountReceipt: stale, variants: [{ id: 'v1', mountReceipt: stale }, { id: 'v2' }] }] },
    unifiedSessions: [{ id: 'app_1', source: 'app' }], desktopSessions: [], limit: 50, lore: null,
  });
  assert.equal(result.messages[0].mountReceipt, null);
});
