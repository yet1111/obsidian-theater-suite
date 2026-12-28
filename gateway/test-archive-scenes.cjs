'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hash, validateArchive, fileLimit, marker, mirrorHeader } = require('./storage/archive-files.cjs');
const { composeScenes, validateSceneMap, assertSceneCorrection } = require('./services/archive-scenes.cjs');

const near = 'near.md', index = 'chronicle_index.md';
const head = n => '状态版本：v' + n + '\n';
const scene = (title, body, kind = '新场') => '## ' + kind + '｜' + title + '\n' + body;
const printed = s => s.replace(/^## (?:新场|续场)｜/gmu, '## ');

function book(n, body, volume) {
  return {
    'record.md': '# 小站 剧情记录\n' + head(n) + '站台仍在下雨。\n',
    'state.json': JSON.stringify({ state_version: n, stage: 1, archive_layout: 'layered_v2' }),
    [near]: head(n) + body, ...(volume !== undefined && { [index]: volume }),
  };
}

function range(id, variant = '') {
  return { sessionId: '私有会话', coveredTurnRefs: [id],
    coveredTurnFingerprints: [{ id, role: 'assistant', variantId: variant, sha256: hash('消息 ' + id) }] };
}

function save(base, n, body, coveredRange = range('口令' + n)) {
  const baseFiles = base.files ?? base;
  return composeScenes({ baseFiles, baseSceneMap: base.sceneMap, candidateFiles: book(n, body, baseFiles[index]), coveredRange });
}

function slice(files, key, row) {
  const bytes = Buffer.from(files[key]).subarray(row.start, row.end);
  assert.equal(hash(bytes), row.sha256);
  return bytes.toString('utf8');
}

function verify(out) {
  assert.doesNotThrow(() => validateSceneMap(out.files, JSON.parse(JSON.stringify(out.sceneMap))));
  assert.equal(validateArchive(out.files, 'layered_v2').storyVersion, out.sceneMap.storyVersion);
  assert.equal(out.nearBytes, Buffer.byteLength(out.files[near]));
  assert.equal(out.moved, out.sceneMap.moved.length);
  assert.equal(out.sceneMap.near.at(-1).status, 'open');
  assert.ok(out.sceneMap.near.slice(0, -1).every(row => row.status === 'closed'));
  assert.ok(out.sceneMap.moved.every(row => row.status === 'sealed'));
  assert.doesNotMatch(JSON.stringify(out.sceneMap), /口令|私有会话|站台|新场|续场|消息/);
  assert.doesNotMatch(out.files[near] + (out.files[index] ?? ''), /ZJ_SCENE|sceneMap|sourceSha256|<!--/);
}

const ordinary = scene('站台', '她接住了飞来的帽子。');
test('pure merge preserves raw UTF-8, CRLF, spacing, indexing and old unlabeled heading groups', () => {
  const old = '## 一节  \r\n雨声🌧️\r\n## 二节\r\n  她没有答话。  ';
  const baseFiles = Object.freeze({ ...book(7, '', '旧卷  \r\n尾注'), [near]: '状态版本: v7\r\n' + old, 'AGENTS.md': '镜像' });
  const delta = '## 续场｜门外  \r\n  她回过头。  \r\n## 新场｜清晨\r\n天亮了。\r\n';
  const candidateFiles = Object.freeze({ ...book(8, '', baseFiles[index]), [near]: '状态版本：v8\r\n\r\n' + delta });
  const args = { baseFiles, candidateFiles, coveredRange: range('口令8') };
  const snapshot = structuredClone(args), out = composeScenes(args);
  assert.deepEqual(args, snapshot);
  assert.deepEqual(out, composeScenes(args));
  assert.ok(!Object.hasOwn(out.files, 'AGENTS.md'));
  assert.equal(out.files[index], baseFiles[index]);
  assert.ok(out.files[near].includes(old + '\n' + printed(delta)));
  assert.equal(out.sceneMap.near.length, 2);
  assert.equal(slice(out.files, near, out.sceneMap.near[0]), old + '\n' + printed(delta.split('## 新场')[0]));
  assert.equal(slice(out.files, near, out.sceneMap.near[1]), '## 清晨\r\n天亮了。\r\n');
  verify(out);
});

test('v0 empty and exact placeholders permit first scene, substantive legacy prose stays opaque', () => {
  for (const body of ['', '（尚无已完成场次）\n', '尚无已完成场次。',
    '## 场次\n尚无已完成场次。\n', '## 场次\r\n尚无已完成场次.\r\n']) {
    const out = save(book(0, body), 1, ordinary);
    assert.equal(out.files[near], head(1) + printed(ordinary));
    assert.equal(out.sceneMap.near.length, 1);
    assert.ok(!Object.hasOwn(out.files, index));
    verify(out);
  }
  const v0 = book(0, '尚无已完成场次。\n客人已到了。');
  assert.ok(save(v0, 1, ordinary).files[near].includes('客人已到了。'));
  const bare = { ...book(1, ''), [near]: '# 旧近场\n## 已发生\n纸上写着状态版本：v0。\n' };
  const out = save(bare, 2, ordinary);
  assert.ok(out.files[near].includes(bare[near]));
  verify(out);
});

test('scene titles may contain vertical bars after the required action prefix', () => {
  const bars = scene('周六晚｜市桥看房回程', '她把钥匙收进帆布袋。') +
    scene('周六晚 | 市桥看房', '她抬头看了一眼时间。');
  assert.doesNotThrow(() => save(book(0, ''), 1, bars));
  for (const duplicate of ['续场｜周六晚', '新场｜市桥']) {
    assert.throws(() => save(book(0, ''), 1, scene(duplicate, '她停了一下。')), /场次|标题/);
  }
});

test('legacy four-section block rotates as one only after an explicit new scene, old INDEX is an exact prefix', () => {
  const old = '## 甲\r\n## 乙\r\n## 丙\r\n## 丁\r\n' + '雾'.repeat(2270) + '等她。\r\n';
  const recent = scene('渡口', '灯'.repeat(620) + '\n') + scene('车厢', '雨'.repeat(625));
  for (const prefix of [undefined, '', '旧卷末行  ', '旧卷\r\n']) {
    const out = save(book(2, old, prefix), 3, recent);
    assert.equal(out.moved, 1);
    assert.equal(out.files[near], head(3) + printed(recent));
    if (prefix === undefined) assert.ok(out.files[index].startsWith('# 编年史\n\n'));
    assert.ok(out.files[index].startsWith(prefix ?? ''));
    assert.equal(slice(out.files, index, out.sceneMap.moved[0]), old);
    assert.equal(out.sceneMap.indexPrefix.sha256, prefix === undefined ? null : hash(prefix));
    verify(out);
  }
  assert.throws(() => save(book(2, old), 3, scene('渡口', '等'.repeat(1250), '续场')), /保护.*新场.*桌面/);
});

test('exactly 8000 B rotates the shortest closed prefix, 7999 stays, 10000 B open is permitted', () => {
  for (const size of [7999, 8000]) {
    const old = '甲\n', next = scene('夜路', '乙\n'), last = scene('雨夜', '丙');
    const pad = size - Buffer.byteLength(head(2) + old + printed(next) + printed(last));
    const out = save(book(1, old), 2, next + last + 'a'.repeat(pad));
    assert.equal(out.moved, size === 8000 ? 1 : 0);
    assert.equal(out.nearBytes, size - (out.moved ? Buffer.byteLength(old) : 0));
    verify(out);
  }
  const body = ordinary + 'x'.repeat(10000 - Buffer.byteLength(head(1) + printed(ordinary)));
  verify(save(book(0, ''), 1, body));
  assert.throws(() => save(book(0, ''), 1, body + 'a'), /10,000|10000/);
});

test('continuations keep identity, oldest whole scenes move in order, sealed rows do not accumulate', () => {
  const a = save(book(0, ''), 1, scene('卖花人', '甲'.repeat(300)));
  const b = save(a, 2, scene('回头', '乙'.repeat(100) + '\n', '续场') + scene('上车', '丙'.repeat(330)));
  const c = save(b, 3, scene('海边', '丁'.repeat(2500) + '\n') + scene('车站', '戊'.repeat(135)));
  assert.equal(a.sceneMap.near[0].id, b.sceneMap.near[0].id);
  assert.notEqual(a.sceneMap.near[0].sourceSha256, b.sceneMap.near[0].sourceSha256);
  assert.equal(c.moved, 2);
  assert.deepEqual(c.sceneMap.moved.map(r => r.id), b.sceneMap.near.map(r => r.id));
  assert.equal(slice(c.files, index, c.sceneMap.moved[0]), slice(b.files, near, b.sceneMap.near[0]));
  const d = save(c, 4, scene('集市', '己'.repeat(400)));
  assert.equal(d.moved, 1);
  assert.equal(d.sceneMap.moved[0].id, c.sceneMap.near[0].id);
  assert.equal(d.sceneMap.indexPrefix.sha256, hash(c.files[index]));
  assert.ok(d.files[index].startsWith(c.files[index]));
  for (const out of [a, b, c, d]) verify(out);
});

test('pack counts the actual UTF-8 separator at 128 KiB and turns the entire batch only above it', () => {
  const old = '橙'.repeat(2600), body = scene('赶车', '车'.repeat(120));
  const soft = 128 * 1024;
  for (const ending of ['末', '末\r\n']) {
    const gap = ending.endsWith('\n') ? '' : '\n';
    const exact = 'a'.repeat(soft - Buffer.byteLength(ending + gap + old)) + ending;
    const fit = save(book(1, old, exact), 2, body);
    assert.equal(Buffer.byteLength(fit.files[index]), soft);
    assert.equal(fit.files[index], exact + gap + old);
    verify(fit);
    for (const prefix of [exact + (gap ? 'b' : '\n'), 'a'.repeat(fileLimit(index))]) {
      const out = save(book(1, old, prefix), 2, body);
      assert.equal(out.files[index], '# 编年史\n\n' + old);
      assert.deepEqual(out.sceneMap.indexPrefix, { bytes: 0, sha256: null });
      assert.equal(slice(out.files, index, out.sceneMap.moved[0]), old);
      assert.equal(out.moved, 1);
      assert.equal(out.files[near], head(2) + printed(body));
      verify(out);
      verify(save(book(1, old, prefix), 2, scene('赶车', '车'.repeat(800))));
    }
  }
  const full = 'v'.repeat(fileLimit(index));
  const single = save(book(0, '', full), 1, scene('赶车', '车'.repeat(2800)));
  assert.equal(single.moved, 0);
  assert.equal(single.files[index], full);
  assert.ok(validateArchive(single.files, 'layered_v2').warnings.some(w => w.includes('8,000')));
  verify(single);
});

test('one full migration fits up to 256 KiB including the new title and every LF, with or without a prior volume', () => {
  const old = '早'.repeat(3100), last = scene('开场', '晚风'.repeat(350));
  const blocks = Array.from({ length: 26 }, (_, i) => scene('合成' + i, 'row' + i + 'x'.repeat(9460) + '\n')).join('');
  const size = fileLimit(index), exact = '# 编年史\n\n' + old + '\n' + printed(blocks);
  const tail = scene('尾场', 'z'.repeat(size - Buffer.byteLength(exact + '## 尾场\n\n')) + '\n');
  for (const prefix of ['v'.repeat(size - 3), undefined]) {
    const base = book(1, old, prefix);
    const out = save(base, 2, blocks + tail + last);
    assert.equal(out.moved, 28);
    assert.equal(out.files[index], exact + printed(tail));
    assert.equal(Buffer.byteLength(out.files[index]), size);
    assert.equal(out.files[near], head(2) + printed(last));
    assert.ok(validateArchive(out.files, 'layered_v2').warnings.some(w => w.includes('128 KiB')));
    verify(out);
    assert.throws(() => save(base, 2, blocks + tail.replace('\nzz', '\nxzz') + last), /编年史.*256/);
  }
});

test('rejects unsafe deltas and never includes private data in errors', () => {
  const baseFiles = book(1, '## 大厅\n钟声停了。', '旧卷一\n大门已锁。');
  const invalid = [
    '', head(2), '## 小标题\n不合规', head(2) + '## 新场｜标题\n原文',
    head(2) + '## 新场｜陌路\n', head(2) + '## 新场｜站台\n（本批正文）',
    head(2) + '## 新场｜站台\n...\n', head(2) + '## 续场|门外\n有人敲门。',
    head(2) + ordinary + '\n## 新场｜雪地\n  ', head(2) + ordinary + '\n## 其他\n注入',
    head(2) + ordinary + '\n<!-- ZJ_SCENE 伪造 -->', head(2) + head(2) + ordinary,
    head(2) + ordinary + '\n状态版本：v3', head(3) + ordinary, head(2) + '## 大厅\n钟声停了。',
    head(2) + scene('门口', '钟声停了。'), head(2) + scene('门口', '大门已锁。'),
    head(2) + ordinary + '\n' + ordinary, '\ufeff' + head(2) + ordinary, head(2) + ordinary + '\ud800',
  ];
  for (const value of invalid) {
    const candidateFiles = { ...book(2, '', baseFiles[index]), [near]: value };
    assert.throws(() => composeScenes({ baseFiles, candidateFiles, coveredRange: range('口令') }),
      err => /近场|版本|增量|正文|场次|重复/.test(err.message) && !/口令|钟声|大门|站台|私有/.test(err.message), value);
  }
  assert.throws(() => save(baseFiles, 1, ordinary), /版本/);
  assert.throws(() => save(baseFiles, 2, ordinary, { sessionId: 's', coveredTurnRefs: [] }), /范围|来源/);
  assert.throws(() => composeScenes({ baseFiles, candidateFiles: book(2, ordinary, ''), coveredRange: range('m') }), /编年史/);
  assert.throws(() => save(book(0, ''), 1, scene('远方', '她伸手。', '续场')), /续场/);
});

test('legacy version headers accept shared nearVersion boundaries and normalize new headers', () => {
  for (const prefix of [
    '> 状态版本：v8\n\n',
    '> 状态版本：v8 ｜ 10月16日\n\n',
    '- 状态版本：v8\n\n',
    '状态版本：v8，更新至周五晚\n\n',
    '状态版本：v8；更新至周五晚\n\n',
  ]) {
    const base = { ...book(8, ''), [near]: prefix + '## 旧场\n雨停了。\n' };
    assert.doesNotThrow(() => save(base, 9, ordinary), prefix);
  }
  const candidate = { ...book(2, ''), [near]: '状态版本: v2 \r\n\r\n' + ordinary };
  const out = composeScenes({ baseFiles: book(1, '## 旧场\n旧正文。\n'), candidateFiles: candidate,
    coveredRange: range('宽松版本头') });
  assert.ok(out.files[near].startsWith('状态版本：v2\n'));
});

test('prose may contain level-three sections and social hashtags, while level-one/two headings remain blocked', () => {
  for (const prose of ['### 席间闲聊\n她把杯子推远了一点。', '#广州探店#\n她把照片发进群里。', '##标签\n她把话题岔开。']) {
    assert.doesNotThrow(() => save(book(0, ''), 1, scene('散场', prose)), prose);
  }
  for (const prose of ['# 一级标题\n她没有说话。', '## 二级标题\n她没有说话。']) {
    assert.throws(() => save(book(0, ''), 1, scene('散场', prose)), /场次|标题|正文/);
  }
});

test('a short quoted line from the chronicle is allowed, while a long literal fragment remains blocked', () => {
  const short = '这是一句二十五字的旧停点原话，今天仍然有人记得它。';
  const base = book(1, '## 旧场\n' + short + '\n');
  assert.doesNotThrow(() => save(base, 2, scene('复述旧停点', '她复述了“' + short + '”，又把话题岔开。')));
  const paragraph = '行李架上有一本旧书，封面压着折起来的车票，售票员刚走过车门，抬手叫她赶紧跟上。';
  assert.throws(() => save(book(1, '## 旧场\n' + paragraph + '\n'), 2,
    scene('复述长段', paragraph + '她又补了一句。')), /重复/);
  const wrapped = ['门口的雨声压过了电梯提示音。', '她把手机扣在桌面上，等那条消息自己沉下去。',
    '玻璃门外有人撑伞经过，鞋底带进来一圈水。', '她没有追出去，只把灯又调亮了一格。'].join('\n');
  const longWrapped = [wrapped, '桌上的杯沿还留着刚才碰过的水痕。',
    '她看见那把伞停在楼下，却没有再发消息。'].join('\n');
  assert.ok(longWrapped.length >= 96 && longWrapped.split('\n').every(line => line.length < 32));
  assert.throws(() => save(book(1, '## 旧场\n' + longWrapped + '\n'), 2,
    scene('复述分行长段', longWrapped + '\n她又补了一句。')), /重复/);
});

test('batch source is stable across irrelevant counters and different for an actual variant switch', () => {
  const first = save(book(0, ''), 1, ordinary, range('同一条', '原选项'));
  const next = scene('车门', '门合上了。');
  assert.throws(() => save(first, 2, next, { ...range('同一条', '原选项'), remainingUnarchivedCount: 1 }), /重复|已存/);
  verify(save(first, 2, next, range('同一条', '另一选项')));
});

test('map binds all rows, offsets, source digests, prefix and exact bytes', () => {
  const out = save(book(1, '甲'.repeat(2300), '卷尾。'), 2, scene('码头', '乙'.repeat(450) + '\n') + ordinary);
  verify(out);
  for (const mutate of [
    m => m.near.reverse(), m => m.near[0].start++, m => m.near[0].end--, m => m.near.pop(),
    m => { m.near[0].status = 'open'; }, m => { m.near[0].sourceSha256 = hash('改'); },
    m => { m.moved[0].id = m.near[0].id; }, m => m.moved.splice(0), m => m.indexPrefix.bytes++,
    m => { m.indexPrefix.sha256 = hash('改'); }, m => m.storyVersion++, m => { m.sha256 = ''; },
  ]) {
    const map = structuredClone(out.sceneMap);
    mutate(map);
    // Recompute the envelope to exercise structural checks independently of the digest.
    if (map.sha256 && map.near[0].sourceSha256 !== hash('改')) {
      const { sha256, ...unsigned } = map;
      map.sha256 = hash(JSON.stringify(unsigned));
    }
    assert.throws(() => validateSceneMap(out.files, map), /场次|清单/);
    assert.throws(() => save({ ...out, sceneMap: map }, 3, scene('假日', '新一日。')), /场次|清单/);
  }
  for (const [key, text] of [[near, out.files[near].replace('乙', '丙')], [index, out.files[index].replace('卷', '改')],
    [index, out.files[index].replace('甲', '丙')], [index, out.files[index] + ' '], ['state.json', '{"state_version":7}']]) {
    assert.throws(() => validateSceneMap({ ...out.files, [key]: text }, out.sceneMap), /场次|清单/);
  }
  for (const map of [null, {}, [], 'bad']) assert.throws(() => validateSceneMap(out.files, map), /场次|清单/);
  assert.doesNotThrow(() => validateSceneMap(out.files, undefined));
});

test('untracked corrections remain compatible, a tracked scene cannot be erased during an empty batch', () => {
  const base = book(1, '旧档。');
  assert.doesNotThrow(() => assertSceneCorrection(base, book(1, '旧档。\n补正。')));
  const { files, sceneMap } = save(base, 2, ordinary);
  assert.doesNotThrow(() => assertSceneCorrection(files, { ...files, 'record.md': files['record.md'] + '补正' }, sceneMap));
  for (const changes of [{ [near]: files[near] + '补正' }, { [near]: ordinary }, { [index]: '' },
    { 'state.json': '{"state_version":3}' }]) {
    assert.throws(() => assertSceneCorrection(files, { ...files, ...changes }, sceneMap), /场次|补正|编年史/);
  }
});

test('a fresh oversized scene cannot bypass the hard limit by opening a second scene', () => {
  const tooLong = scene('一整天', '窗'.repeat(3334) + '\n');
  assert.throws(() => save(book(0, ''), 1, tooLong + ordinary), /10,000|10000/);
  const tooMany = scene('车里', '星'.repeat(2500) + '\n') + scene('车窗', '夜'.repeat(850) + '\n', '续场');
  assert.throws(() => save(book(0, ''), 1, tooMany + ordinary), /10,000|10000/);
  const old = book(1, '风'.repeat(3000));
  const continued = scene('等人', '雪'.repeat(510) + '\n', '续场');
  assert.throws(() => save(old, 2, continued + ordinary), /10,000.*保护.*桌面/);
  const tracked = save(book(0, ''), 1, scene('走廊', '风'.repeat(3000)));
  assert.throws(() => save(tracked, 2, continued + ordinary), /10,000.*保护.*桌面/);
  const lead = scene('灯亮', '雪落在石阶上。', '续场');
  const room = 10000 - Buffer.byteLength(head(2) + old[near].slice(head(1).length) + '\n' + printed(lead) + '\n');
  const exact = lead + 'x'.repeat(room) + '\n';
  const completed = save(old, 2, exact + ordinary);
  assert.equal(completed.moved, 1);
  assert.equal(completed.files[near], head(2) + printed(ordinary));
  assert.ok(completed.files[index].endsWith(printed(exact)));
  assert.equal(Buffer.byteLength(head(2) + slice(completed.files, index, completed.sceneMap.moved[0])), 10000);
  assert.throws(() => save(old, 2, exact + 'x\n' + ordinary), /10,000/);
  verify(completed);
});

test('re-pasting existing prose with an extra sentence is rejected even after a title change', () => {
  const paragraph = '行李架上有一本旧书，封面压着折起来的车票，售票员刚走过车门，抬手叫她赶紧跟上。';
  const old = book(1, '## 候车室\r\n  ' + paragraph + '  \r\n');
  for (const prose of [paragraph, paragraph + '走吧。', paragraph + '\n她走了。', '刚才的事。\n' + paragraph + '\n继续。']) {
    assert.throws(() => save(old, 2, scene('车厢', prose)), /重复/);
  }
  verify(save(old, 2, scene('车厢', '行李架上有一本旧书，可她没敢拿。')));
});

test('legacy headings may contain an unambiguous inline version, unsafe preambles fail closed', () => {
  const body = '# 近场｜状态版本：v8｜记要\r\n## 旧标题\r\n雨停。  \r\n';
  const out = save({ ...book(8, ''), [near]: body }, 9, ordinary);
  assert.equal(slice(out.files, near, out.sceneMap.near[0]), body.replace('状态版本：v8', ''));
  verify(out);
  for (const old of ['她写下状态版本：v8。', head(8) + head(8) + '门开了', head(7) + '门开了', '状态版本：v8.2\n旧正文', '状态版本不明']) {
    assert.throws(() => save({ ...book(8, ''), [near]: old }, 9, ordinary), /版本.*桌面/);
  }
});

test('6881 B untracked v2 plus one LF and two new scenes make 10688 B and round-trip losslessly', () => {
  const pad = (n, text) => text + 'x'.repeat(n - Buffer.byteLength(text));
  const original = pad(6863, ['甲', '乙', '丙', '丁'].map(s => '## 日历' + s + '\r\n' + s.repeat(550)).join('\r\n'));
  const next = scene('码头', '船'.repeat(600) + '\r\n') + scene('甲板', '浪'.repeat(600));
  const recent = next + 'y'.repeat(3806 - Buffer.byteLength(printed(next)));
  const base = book(2, original), mirror = marker + '\n# 说明\n\n';
  base['AGENTS.md'] = mirror + base['record.md'];
  const combined = head(3) + original + '\n' + printed(recent);
  assert.equal(Buffer.byteLength(head(2)), 18);
  assert.equal(Buffer.byteLength(base[near]), 6881);
  assert.equal(Buffer.byteLength(combined), 10688);
  const out = save(base, 3, recent);
  assert.equal(out.moved, 1);
  assert.equal(out.sceneMap.near.length, 2);
  assert.equal(out.nearBytes, 3824);
  const old = slice(out.files, index, out.sceneMap.moved[0]);
  const fresh = out.sceneMap.near.map(row => slice(out.files, near, row)).join('');
  assert.equal(head(2) + old, base[near]);
  assert.equal(head(3) + old + '\n' + fresh, combined);
  assert.equal(out.files[near], head(3) + printed(recent));
  assert.ok(!Object.hasOwn(out.files, 'AGENTS.md'));
  const agents = mirrorHeader(base['AGENTS.md']) + out.files['record.md'];
  assert.equal(validateArchive({ ...out.files, 'AGENTS.md': agents }, 'layered_v2').mirrorSha256,
    hash(mirror + out.files['record.md']));
  verify(out);
});

test('empty legacy batches preserve exact bytes, layout and version, allowing plain appended corrections only', () => {
  const base = book(2, '## 檐下\r\n她举起伞。  \r\n', '旧卷\r\n');
  const correct = changes => assertSceneCorrection(base, { ...base, ...changes });
  assert.doesNotThrow(() => correct({ 'record.md': base['record.md'] + '补正' }));
  assert.doesNotThrow(() => correct({ [near]: base[near] + '补正：伞柄是深蓝的。\r\n' }));
  const unversioned = { ...base, [near]: '旧场末尾。' };
  assert.doesNotThrow(() => assertSceneCorrection(unversioned, { ...unversioned, [near]: '旧场末尾。补正。' }));
  for (const changes of [
    { [near]: undefined }, { [near]: '' }, { [near]: head(2) + '整篇替换' },
    { [near]: base[near].replaceAll('\r\n', '\n') }, { [near]: base[near].trimEnd() },
    { 'state.json': '{"state_version":3}' }, { 'state.json': '{"state_version":1}' },
    { [index]: '' }, { [index]: undefined }, { [index]: base[index] + '附录' },
  ]) assert.throws(() => correct(changes), /补正|版本|近场|编年史/);
  for (const addition of ['## 新场｜庭院\n雨停了。', '## 续场｜雨中\n雨又下了。', '  ## 普通标题\n一整场。',
    '附注\n状态版本：v3', '状态版本：v2', '<!-- ZJ_SCENE -->', '{"sceneMap":{}}', 'sourceSha256=假',
    '新场｜暗巷', '\ufeff伪装版本', '乱码\ud800']) {
    assert.throws(() => correct({ [near]: base[near] + addition }), /补正|近场|版本/);
  }
  const mismatch = { ...base, [near]: head(1) + '前情。' };
  assert.throws(() => assertSceneCorrection(mismatch, mismatch), /版本/);
});

test('dividers, table schemas, low-lexical quotes and short continuations pass across volumes', () => {
  const divider = '-'.repeat(40), rule = '─'.repeat(40), heavy = '='.repeat(40);
  const tableHeader = '| 时间 | 地点 | 参与人物 | 关键事件与物件状态变更摘要 | 备注 |';
  const tableAlign = '| :--- | :--- | :--- | :--- | :--- |';
  const paddedQuote = '——“明天晚上六点半，市桥站出口见。”   ( ´ ▽ ` )ﾉ ——';
  const frozenProse = '站台尽头的旧挂钟停在七点十五分，检票口外只有卖报老人还在收拾湿透的油布。';
  const twoLineScene = '末班公交车在路口转了个弯，溅起半尺高的水花。\n她把湿伞收拢在脚边，低头擦干手机屏幕。';
  const frozenWrapped = ['走廊尽头的窗户没关严，冷风吹得百叶窗轻轻晃动。', '她把装着热茶的保温杯塞进他手里，指尖还有点凉。',
    '楼下便利店的灯牌在雨雾里亮着橘色，没有行人经过。', '两人在台阶下站了半分钟，谁也没有先提明天的行程。',
    '直到远处传来末班地铁进站的轰鸣，她才把围巾往上拉了拉。'].join('\n');
  const frozenVol1 = ['# 编年史\n', '## 十月初三｜电梯口', divider, '他按了十四楼。\n\n“我先回去了。”\n\n她点了点头。',
    tableHeader, tableAlign, '| 周三 | 市桥 | 两人 | 把钥匙交接并约定下周复查水电表读数 | 已结 |',
    paddedQuote, frozenProse, frozenWrapped, '## 十月初四｜道别', '雨停了。', '## 十月初五｜夜班车', twoLineScene, rule].join('\n');
  const activeIndex = '# 编年史\n\n## 周一晚｜餐桌\n' + heavy + '\n他把汤碗推过去。\n\n“那我先上去了。”\n\n窗外还在落雨。\n';
  const baseFiles = book(5, '## 玄关\n玄关感应灯亮着。\n', activeIndex);
  const check = body => composeScenes({ baseFiles, candidateFiles: book(6, body, activeIndex),
    coveredRange: range('跨卷校验'), frozenIndexes: [frozenVol1] });
  verify(check(scene('新章分隔', divider + '\n' + rule + '\n' + heavy + '\n' + tableHeader + '\n' + tableAlign + '\n她在日历上画了个圈。')));
  verify(check(scene('赴约前', paddedQuote + '\n他确认完时间就收起了手机。')));
  for (const [t, s] of [['楼下道别', '“我先回去了。”'], ['窗边', '雨停了。'], ['楼梯口', '“那我先上去了。”']]) {
    verify(check(scene(t, s, '续场')));
  }
  for (const [t, s] of [['复贴长句', frozenProse + '她转身进了候车厅。'], ['复贴长块', frozenWrapped + '\n她又补了一句。'], ['整场照搬', twoLineScene]]) {
    assert.throws(() => check(scene(t, s)), /重复/);
  }
  const freshLong = '茶水间的咖啡机刚跑完清洗程序，玻璃壶底还剩半指深的热水，蒸汽顺着杯壁往上爬。';
  assert.throws(() => check(scene('甲', freshLong) + '\n' + scene('乙', freshLong + '她顺手关了电源。')), /重复/);
});

test('adjacent long-line scenes never leak state to hide a subsequent multi-line scene (P1-A)', () => {
  const frozenProse = '站台尽头的旧挂钟停在七点十五分，检票口外只有卖报老人还在收拾湿透的油布。';
  const twoLineScene = '末班公交车在路口转了个弯，溅起半尺高的水花。\n她把湿伞收拢在脚边，低头擦干手机屏幕。';
  for (const first of ['## 第一场\n' + frozenProse + '\n', '', '## 第一场\n他看了一眼手表。\n' + frozenProse + '\n',
    '## 第一场\n' + frozenProse + '\n他看了一眼手表。\n']) {
    const historyVol = '# 编年史\n\n' + first + '## 第二场\n' + twoLineScene + '\n';
    const baseFrozen = book(2, '## 玄关\n玄关感应灯亮着。\n', '# 编年史\n\n## 当前卷\n窗外有风。\n');
    const baseActive = book(2, '## 玄关\n玄关感应灯亮着。\n', historyVol);
    for (const kind of ['新场', '续场']) {
      assert.throws(() => composeScenes({ baseFiles: baseFrozen, candidateFiles: book(3, scene('换标题', twoLineScene, kind), baseFrozen[index]),
        coveredRange: range('P1A冷卷'), frozenIndexes: [historyVol] }), /重复/);
      assert.throws(() => composeScenes({ baseFiles: baseActive, candidateFiles: book(3, scene('换标题', twoLineScene, kind), historyVol),
        coveredRange: range('P1A当卷') }), /重复/);
    }
  }
});

test('table data rows, full old tables, pipe or heading wrappers are blocked while repeated schemas pass (P1-B)', () => {
  const headerRow = '| 时间与班次 | 碰头地点与出口 | 参与人物 | 关键事件与物件交接状态变更记录 | 后续核验备注 |';
  const alignRow = '| :--- | :--- | :--- | :--- | :--- |';
  const data56 = '| 周三傍晚 | 市桥站C口 | 两人 | 把备用钥匙交接完毕并约定下周三复查水电表读数与门禁卡 | 已结清 |';
  const shortTable = '| 时间 | 地点 | 摘要 |\n| :--- | :--- | :--- |\n| 周三 | 市桥 | 交接备用钥匙并拍照留档 |';
  const prose = '站台尽头的旧挂钟停在七点十五分，检票口外只有卖报老人还在收拾湿透的油布。';
  const cellLong = '茶水间角落的烘手机嗡嗡响了半分钟，玻璃窗上映出走廊尽头电梯门合拢的影子。';
  const headLong = '便利店冰柜里的柠檬茶只剩最后一排，收银员正低头核对零钱盒里的硬币数目。';
  const payload = `## 旧记录\n他推门进去。\n${headerRow}\n${alignRow}\n${data56}\n\n${shortTable}\n\n${prose}\n| 周四 | ${cellLong} |\n### ${headLong}\n`;
  for (const [baseFiles, frozenIndexes] of [
    [book(3, '## 近场\n灯亮着。\n', '# 编年史\n\n## 本卷\n风停了。\n'), ['# 编年史\n\n' + payload]],
    [book(3, '## 近场\n灯亮着。\n', '# 编年史\n\n' + payload), []],
    [book(3, payload, '# 编年史\n\n## 本卷\n风停了。\n'), []],
  ]) {
    const run = body => composeScenes({ baseFiles, candidateFiles: book(4, body, baseFiles[index]), coveredRange: range('P1B校验'), frozenIndexes });
    verify(run(scene('新表一', `${headerRow}\n${alignRow}\n| 周五深夜 | 珠江新城B口 | 三人 | 重新签定补充协议并归还临时访客出入证 | 待归档 |`) + '\n' +
      scene('新表二', `${headerRow}\n${alignRow}\n| 周日午后 | 体育西路G口 | 两人 | 取回送修机械表并顺路买下周出差高铁票 | 已完成 |`)));
    for (const bad of [data56, `${headerRow}\n${alignRow}\n${data56}`, shortTable, `| ${prose} |`, `| ${prose} |\n| --- |\n新加一句。`, `### ${prose}`, cellLong, headLong]) {
      assert.throws(() => run(scene('伪装复贴', bad + '\n她顺手合上记事本。')), /重复/);
    }
  }
  const cleanBase = book(1, '## 近场\n灯亮着。\n');
  assert.throws(() => composeScenes({ baseFiles: cleanBase, candidateFiles: book(2, scene('表甲', data56) + '\n' + scene('表乙', data56 + '\n她又补记了一笔。')),
    coveredRange: range('同批表格') }), /重复/);
});

test('short continuations pass across cold volumes while short new-scene copies are blocked (P2-A)', () => {
  const frozen = '# 编年史\n\n## 十月初四｜道别\n雨停了。\n', active = '# 编年史\n\n## 周一晚｜楼梯\n“那我先上去了。”\n';
  const baseFiles = book(4, '## 玄关\n他站在门口。\n', active);
  const run = body => composeScenes({ baseFiles, candidateFiles: book(5, body, active), coveredRange: range('P2A校验'), frozenIndexes: [frozen] });
  verify(run(scene('窗边', '雨停了。', '续场')));
  verify(run(scene('楼梯口', '“那我先上去了。”', '续场')));
  for (const [t, s] of [['窗边新场', '雨停了。'], ['楼梯新场', '“那我先上去了。”']]) assert.throws(() => run(scene(t, s, '新场')), /重复/);
  assert.throws(() => save(book(4, '## 玄关\n雨停了。\n'), 5, scene('近场短续', '雨停了。', '续场')), /重复/);
});

test('twenty frozen volumes, shared prefixes and zero-lexical ellipsis blocks scale linearly (P1-C)', () => {
  const shared = '每到周五傍晚六点半地铁站换乘通道都会排起长队，广播里反复播报末班车提示';
  const ellipses = Array.from({ length: 64 }, () => '……').join('\n');
  const tailWrapped = ['走廊尽头的窗户没关严，冷风吹得百叶窗轻轻晃动。', '她把装着热茶的保温杯塞进他手里，指尖还有点凉。',
    '楼下便利店的灯牌在雨雾里亮着橘色，没有行人经过。', '两人在台阶下站了半分钟，谁也没有先提明天的行程。',
    '直到远处传来末班地铁进站的轰鸣，她才把围巾往上拉了拉。'].join('\n');
  const frozenIndexes = Array.from({ length: 20 }, (_, v) => '# 编年史\n\n' + Array.from({ length: 60 }, (__, s) => {
    const lines = Array.from({ length: 18 }, (___, k) =>
      `第${v}卷第${s}场第${k}段：她在候车室第${v * 100 + s}排长椅旁停下脚步，把湿雨伞放进桶里。`).join('\n');
    const patho = s < 3 ? '\n' + shared + '，' + '雨'.repeat(320) + `（卷${v}场${s}）` : '';
    const dots = v === 0 && s === 0 ? `\n## 省略场\n${ellipses}\n${tailWrapped}` : '';
    return `## 卷${v}场${s}\n${lines}${patho}${dots}\n`;
  }).join('\n'));
  const baseFiles = book(20, '## 当前近场\n夜风吹过天桥。\n', '# 编年史\n\n## 本卷首场\n路灯刚亮起来。\n');
  const candidateBody = Array.from({ length: 4 }, (_, i) =>
    scene('新批次' + i, (i === 0 ? ellipses + '\n' : '') + shared + '，但今天因为台风预警大家都提前下班，通道里反而空荡荡的（段' + i + '）。\n' +
      `他走出C出口第${i + 1}级台阶，抬头看了一眼天色，顺手给家里发了条报平安的消息。`)).join('\n');
  const t0 = performance.now();
  const out = composeScenes({ baseFiles, candidateFiles: book(21, candidateBody, baseFiles[index]),
    coveredRange: range('二十卷基准'), frozenIndexes });
  const elapsedMs = performance.now() - t0;
  verify(out);
  assert.ok(elapsedMs < 200, `expected 20-volume duplicateGuard < 200ms, got ${elapsedMs.toFixed(1)}ms`);
  for (const leak of [tailWrapped + '\n她又补了一句。',
    '第10卷第30场第9段：她在候车室第1030排长椅旁停下脚步，把湿雨伞放进桶里。',
    shared + '，' + '雨'.repeat(320) + '（卷19场2）尾缀。']) {
    assert.throws(() => composeScenes({ baseFiles, candidateFiles: book(21, scene('漏检探测', leak), baseFiles[index]),
      coveredRange: range('二十卷拦截'), frozenIndexes }), /重复/);
  }
});
