'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { matchNativeWorldbook } = require('./relay-engine.cjs');
const { loreSnapshot } = require('./services/sync-files.cjs');
const { readLocalLoreEntryFallback } = require('./services/worldbook-service.cjs');

// Mirrored by the author JVM fixture lore-rules.json (wire entries and ordered hits).
const rows = [
  {"id":"rank","priority":99,"keywords":["钟声"]},
  {"id":"steady","always_active":true,"min_stage":3,"max_stage":4,"priority":-1},
  {"id":"guard","category":"guard","priority":-10,"keywords":["钟声"]},
  {"id":"score","min_score":2,"keywords":[{"text":"星河","weight":2},"微光","流萤"],"patterns":["微光"]},
  {"id":"range","min_score":2,"keywords":[{"text":"拂晓","min_stage":1,"max_stage":2,"weight":2},{"text":"拂晓","minStage":5,"maxStage":6,"weight":3}],"patterns":[{"text":"午后","minStage":3,"maxStage":4,"weight":2}],"regex_patterns":[{"pattern":"雨.天","min_stage":4,"max_stage":5,"weight":2},{"pattern":"雪.天","maxStage":2,"weight":2}]},
  {"id":"mask","keywords":["风铃"],"exclude_patterns":["风铃草"]},
  {"id":"alias","keywords":["红茶"],"exclude_regex":[{"pattern":"红茶杯"}]},
  {"id":"old","keywords":["山谷"],"regex_patterns":["深.林"]},
  {"id":"z","keywords":["齐名"]},
  {"id":"a","keywords":["齐名"]},
  {"id":"mix","min_score":2.5,"keyword_weight":1.5,"keywords":[{"text":"石阶","weight":0},"流水"],"regex_patterns":[{"pattern":"桥.边","weight":1}]}
];
const cases = [
  [3,"",["steady"]],
  [2,"",[]],
  [5,"",[]],
  [4,"钟声",["guard","steady","rank"]],
  [2,"钟声",["guard","rank"]],
  [1,"星河",["score"]],
  [1,"微光",[]],
  [1,"微光流萤",["score"]],
  [2,"拂晓",["range"]],
  [3,"拂晓",["steady"]],
  [5,"拂晓",["range"]],
  [7,"拂晓",[]],
  [3,"午后",["steady","range"]],
  [2,"午后",[]],
  [3,"雨连天",["steady"]],
  [4,"雨连天",["steady","range"]],
  [6,"雨连天",[]],
  [2,"雪满天",["range"]],
  [5,"雪满天",[]],
  [null,"雪满天",["steady","range"]],
  [2,"风铃草红茶杯",[]],
  [2,"风铃草与风铃",["mask"]],
  [2,"山谷",["old"]],
  [2,"深山林",["old"]],
  [2,"齐名",["a","z"]],
  [2,"流水石阶",["mix"]],
  [2,"流水桥那边",["mix"]],
  [2,"石阶桥那边",[]]
];

function fixture(t, entries) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-rules-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, '世界书');
  fs.mkdirSync(folder);
  const write = items => {
    const data = items.map(e => ({ ...e, file: e.id + '.md' }));
    for (const row of data) fs.writeFileSync(path.join(folder, row.file), '正文');
    fs.writeFileSync(path.join(folder, 'index.json'), JSON.stringify({ entries: data }));
  };
  write(entries);
  return { dir, write };
}

test('worldbook ordered matches agree with the Android golden matrix', t => {
  const { dir } = fixture(t, rows);
  const hits = cases.map(([stage, query]) => matchNativeWorldbook(dir, [query], stage).map(h => h.id));
  assert.deepEqual(hits, cases.map(c => c[2]));
});

test('sync keeps legacy lists and includes distinct, stage-aware rules in metadata', t => {
  const { dir } = fixture(t, rows);
  const find = id => loreSnapshot(dir).entries.find(e => e.entryId === id);
  const range = find('range');
  assert.deepEqual(range.keywords, ['拂晓', '午后']);
  assert.deepEqual(range.regexPatterns, ['雨.天', '雪.天']);
  assert.deepEqual(find('alias').excludeRegex, ['红茶杯']);
  assert.equal(find('steady').alwaysActive, true);
  assert.equal(range.alwaysActive, false);
  assert.deepEqual(range.keywordRules, [
    { text: '拂晓', weight: 2, minStage: 1, maxStage: 2 },
    { text: '拂晓', weight: 3, minStage: 5, maxStage: 6 },
    { text: '午后', weight: 2, minStage: 3, maxStage: 4 },
  ]);
  assert.deepEqual(range.regexRules, [
    { pattern: '雨.天', weight: 2, minStage: 4, maxStage: 5 }, { pattern: '雪.天', weight: 2, maxStage: 2 },
  ]);
  assert.deepEqual(find('score').keywordRules, [{ text: '星河', weight: 2 }, { text: '微光' }, { text: '流萤' }]);
});

test('early hits and stage misses leave the shared regex budget for later entries', t => {
  const unused = Array.from({ length: 96 }, (_, i) => ({ pattern: '空' + i }));
  const { dir } = fixture(t, [
    { id: 'early', keywords: ['cat'], regex_patterns: unused },
    { id: 'first', regex_patterns: unused.map(rule => ({ ...rule, min_stage: 3 })) },
    { id: 'later', regex_patterns: ['cat'] },
  ]);
  assert.deepEqual(matchNativeWorldbook(dir, ['CAT'], 2).map(e => e.id), ['early', 'later']);
});

test('metadata-only changes invalidate lore hashes even for a partial bundle', t => {
  const { dir, write } = fixture(t, []);
  const snapshots = [{}, { always_active: true }, { weight: 2 }, { min_stage: 2 }, { maxStage: 3 }].map(opts => {
    write([{ id: 'single', always_active: opts.always_active, keywords: [{ text: '星', ...opts }] }]);
    return loreSnapshot(dir, new Set());
  });
  assert.ok(snapshots.every(s => s.entries.length === 0));
  assert.equal(new Set(snapshots.map(s => s.summaries[0].contentSha256)).size, 1);
  assert.equal(new Set(snapshots.map(s => s.summaries[0].metaSha256)).size, snapshots.length);
  assert.equal(new Set(snapshots.map(s => s.manifestHash)).size, snapshots.length);
});

test('invalid metadata is omitted and plain aliases cannot bypass stage gates', t => {
  const { dir } = fixture(t, [{ id: 'single', keywords: [' ', '夜', { text: '夜', weight: 'x', min_stage: 3, maxStage: 4.5 },
    { text: '昼', minStage: 2147483648, weight: false }, null], patterns: ['夜'] }]);
  const [entry] = loreSnapshot(dir).entries;
  assert.deepEqual(entry.keywords, [' ', '夜', '昼']);
  assert.deepEqual(entry.keywordRules, [{ text: '夜', minStage: 3 }, { text: '昼' }]);
  assert.deepEqual(matchNativeWorldbook(dir, ['夜'], 2), []);
});

test('entries omitting max_stage inherit index.max_stage across relay, sync and fallback lookup while keeping 7 default', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-max-stage-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, '世界书');
  fs.mkdirSync(folder);
  for (const name of ['open.md', 'capped.md', 'blank.md', 'dirty.md']) fs.writeFileSync(path.join(folder, name), '设定正文');
  const writeIndex = (extra, dirtyMax = null) => fs.writeFileSync(path.join(folder, 'index.json'), JSON.stringify({
    ...extra,
    entries: [
      { id: 'open', file: 'open.md', keywords: ['晚风'] },
      { id: 'capped', file: 'capped.md', keywords: ['晚风'], max_stage: 5 },
      { id: 'blank', file: 'blank.md', keywords: ['晨雾'], max_stage: null },
      { id: 'dirty', file: 'dirty.md', keywords: ['星灯'], max_stage: dirtyMax },
    ],
  }));

  writeIndex({ max_stage: 12 });
  assert.deepEqual(matchNativeWorldbook(dir, ['晚风'], 11).map(e => e.id), ['open']);
  assert.deepEqual(matchNativeWorldbook(dir, ['晚风'], 12).map(e => e.id), ['open']);
  assert.deepEqual(matchNativeWorldbook(dir, ['晚风'], 13).map(e => e.id), []);
  assert.deepEqual(matchNativeWorldbook(dir, ['晨雾'], 12).map(e => e.id), ['blank']);
  const snap12 = loreSnapshot(dir);
  assert.equal(snap12.entries.find(e => e.entryId === 'open').maxStage, 12);
  assert.equal(snap12.entries.find(e => e.entryId === 'capped').maxStage, 5);
  assert.equal(snap12.entries.find(e => e.entryId === 'blank').maxStage, 12);
  assert.equal(readLocalLoreEntryFallback(dir, 'p1', 'open').maxStage, 12);
  assert.equal(readLocalLoreEntryFallback(dir, 'p1', 'capped').maxStage, 5);
  assert.equal(readLocalLoreEntryFallback(dir, 'p1', 'blank').maxStage, 12);

  for (const dirtyMax of [true, false, [], [12], 12.7, 2147483648, 1e20, '']) {
    writeIndex({ max_stage: 12 }, dirtyMax);
    assert.deepEqual(matchNativeWorldbook(dir, ['星灯'], 12).map(e => e.id), ['dirty']);
    assert.equal(loreSnapshot(dir).entries.find(e => e.entryId === 'dirty').maxStage, 12);
    assert.equal(readLocalLoreEntryFallback(dir, 'p1', 'dirty').maxStage, 12);
  }

  writeIndex({ max_stage: 0 });
  assert.deepEqual(matchNativeWorldbook(dir, ['晚风'], 0).map(e => e.id), ['capped', 'open']);
  assert.deepEqual(matchNativeWorldbook(dir, ['晚风'], 1).map(e => e.id), ['capped']);
  assert.equal(loreSnapshot(dir).entries.find(e => e.entryId === 'open').maxStage, 0);
  assert.equal(readLocalLoreEntryFallback(dir, 'p1', 'open').maxStage, 0);

  for (const extra of [{}, { max_stage: null }, { max_stage: '' }, { max_stage: -1 }, { max_stage: 1.5 },
    { max_stage: true }, { max_stage: false }, { max_stage: [] }, { max_stage: [12] }, { max_stage: 2147483648 }]) {
    writeIndex(extra);
    assert.deepEqual(matchNativeWorldbook(dir, ['晚风'], 8), []);
    assert.deepEqual(matchNativeWorldbook(dir, ['晚风'], 7).map(e => e.id), ['open']);
    const snap = loreSnapshot(dir);
    assert.equal(snap.entries.find(e => e.entryId === 'open').maxStage, 7);
    assert.equal(readLocalLoreEntryFallback(dir, 'p1', 'blank').maxStage, 7);
    if (Object.keys(extra).length === 0) {
      assert.notEqual(snap.manifestHash, snap12.manifestHash);
      assert.notEqual(snap.summaries.find(e => e.entryId === 'open').metaSha256,
        snap12.summaries.find(e => e.entryId === 'open').metaSha256);
      assert.equal(snap.summaries.find(e => e.entryId === 'capped').metaSha256,
        snap12.summaries.find(e => e.entryId === 'capped').metaSha256);
    }
  }
});
