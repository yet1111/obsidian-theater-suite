'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hash, validateArchive } = require('./storage/archive-files.cjs');
const { composeScenes, validateSceneMap } = require('./services/archive-scenes.cjs');
const { createLineCursor } = (() => {
  try { return require('./services/archive-duplicate-guard.cjs'); } catch { return {}; }
})();

const near = 'near.md', index = 'chronicle_index.md';
const head = n => '状态版本：v' + n + '\n';
const scene = (title, body, kind = '新场') => '## ' + kind + '｜' + title + '\n' + body;

function book(n, body, volume) {
  return {
    'record.md': '# 小站 剧情记录\n' + head(n) + '站台仍在下雨。\n',
    'state.json': JSON.stringify({ state_version: n, stage: 1, archive_layout: 'layered_v2' }),
    [near]: head(n) + body, ...(volume !== undefined && { [index]: volume }),
  };
}

function range(id) {
  return { sessionId: '私有会话', coveredTurnRefs: [id],
    coveredTurnFingerprints: [{ id, role: 'assistant', variantId: '', sha256: hash('消息 ' + id) }] };
}

function save(base, n, body, frozenIndexes = []) {
  const baseFiles = base.files ?? base;
  const out = composeScenes({ baseFiles, baseSceneMap: base.sceneMap,
    candidateFiles: book(n, body, baseFiles[index]), coveredRange: range('口令' + n), frozenIndexes });
  validateSceneMap(out.files, JSON.parse(JSON.stringify(out.sceneMap)));
  assert.equal(validateArchive(out.files, 'layered_v2').storyVersion, out.sceneMap.storyVersion);
  return out;
}

test('historical fake table headers or trailing alignment lines cannot hide prose or real data rows (P1-1)', () => {
  const longProse = '站台尽头的旧挂钟停在七点十五分，检票口外只有卖报老人还在收拾湿透的油布。';
  const header5 = '| 时间与班次 | 碰头地点与出口 | 参与人物 | 关键事件与物件交接状态变更记录 | 后续核验备注 |';
  const align5 = '| :--- | :--- | :--- | :--- | :--- |';
  const data56 = '| 周三傍晚 | 市桥站C口 | 两人 | 把备用钥匙交接完毕并约定下周三复查水电表读数与门禁卡 | 已结清 |';

  // Case 1: Legal single-column fake table enters managed near, then rotates to INDEX / frozen volume
  const step1 = save(book(0, ''), 1, scene('前日伪表', `| ${longProse} |\n| --- |`));
  for (const kind of ['新场', '续场']) {
    assert.throws(() => save(step1, 2, scene('还原复贴', longProse + '\n她转身离开。', kind)), /重复/);
  }
  assert.throws(() => save(book(0, ''), 1,
    scene('同批前场', `| ${longProse} |\n| --- |\n| 数据行 |`) + '\n' +
    scene('同批后场', longProse + '\n她转身离开。')), /重复/);

  // Case 2: Multi-column fake header packing long prose cell or real data row followed by extra alignment line
  const poisoned = [
    '## 旧表记录',
    `| 备注 | ${longProse} |`,
    '| --- | --- |',
    '| 甲 | 乙 |',
    '',
    header5,
    align5,
    data56,
    align5,
    '',
    data56,
    '| --- |',
  ].join('\n');

  const carriers = [
    [book(3, '## 近场\n灯亮着。\n', '# 编年史\n\n## 本卷\n风停了。\n'), ['# 编年史\n\n' + poisoned]],
    [book(3, '## 近场\n灯亮着。\n', '# 编年史\n\n' + poisoned), []],
    [book(3, poisoned, '# 编年史\n\n## 本卷\n风停了。\n'), []],
  ];
  for (const [baseFiles, frozenIndexes] of carriers) {
    // Legitimate reuse of real 5-column schema header with brand new data must still pass
    save(baseFiles, 4, scene('合法新表',
      `${header5}\n${align5}\n| 周六清晨 | 广州南站H口 | 两人 | 核对改签车票并把牛皮纸档案袋交还前台保管 | 已归档 |`), frozenIndexes);
    for (const kind of ['新场', '续场']) {
      assert.throws(() => save(baseFiles, 4, scene('复贴长格', longProse + '\n补充一句。', kind), frozenIndexes), /重复/);
      assert.throws(() => save(baseFiles, 4, scene('复贴数据行', data56 + '\n补充一句。', kind), frozenIndexes), /重复/);
    }
  }
});

test('inserting level-three subheadings inside a copied multi-line short-line block remains blocked (P1-2)', () => {
  const lines = [
    '走廊尽头的窗户没关严，冷风吹得百叶窗轻轻晃动。',
    '她把装着热茶的保温杯塞进他手里，指尖还有点凉。',
    '楼下便利店的灯牌在雨雾里亮着橘色，没有行人经过。',
    '两人在台阶下站了半分钟，谁也没有先提明天的行程。',
    '直到远处传来末班地铁进站的轰鸣，她才把围巾往上拉了拉。',
  ];
  assert.ok(lines.every(l => l.length < 32));
  const splitWithHeading = [lines[0], lines[1], '### 楼梯间', lines[2], lines[3], lines[4]].join('\n');
  const splitPlusExtra = splitWithHeading + '\n她低头看了一眼手机。';

  for (const eol of ['\n', '\r\n', '\r']) {
    const rawBlock = lines.join(eol);
    const histDoc = `# 编年史${eol}${eol}## 旧雨夜${eol}### 楼梯间${eol}${rawBlock}${eol}`;
    const carriers = [
      [book(2, '## 近场\n灯亮着。\n', '# 编年史\n\n## 本卷\n风停了。\n'), [histDoc]],
      [book(2, '## 近场\n灯亮着。\n', histDoc), []],
      [book(2, `## 旧雨夜${eol}### 楼梯间${eol}${rawBlock}${eol}`, '# 编年史\n\n## 本卷\n风停了。\n'), []],
    ];
    for (const [baseFiles, frozenIndexes] of carriers) {
      // Repeating the short subheading "### 楼梯间" with genuinely new prose must pass
      save(baseFiles, 3, scene('新楼梯间', '### 楼梯间\n声控灯亮了一下又灭了，他把钥匙插进锁孔。'), frozenIndexes);
      for (const candidate of [splitWithHeading, splitPlusExtra]) {
        assert.throws(() => save(baseFiles, 3, scene('插小标题复贴', candidate), frozenIndexes), /重复/);
      }
    }
  }
  assert.throws(() => save(book(0, ''), 1,
    scene('前场短块', lines.join('\n')) + '\n' + scene('后场插标题', splitPlusExtra)), /重复/);
});

test('bare CR and single-CR-in-LF mixed line endings scan linearly without missing duplicates (P1-3)', () => {
  const mkVol = (n, sep, leadSep = sep) => {
    const body = Array.from({ length: n }, (_, i) => `第${i}行短记录：站台风声很紧。`);
    return '# 编年史' + leadSep + '## 换行压测' + sep + body.join(sep) + sep;
  };
  const baseFiles = book(4, '## 近场\n灯亮着。\n', '# 编年史\n\n## 本卷\n风停了。\n');
  const cand = scene('正常提交', '她在自动售货机前停下，买了一罐热咖啡。\n走廊尽头有人推门出来。');

  const lfVol = mkVol(4096, '\n');
  const crlfVol = mkVol(4096, '\r\n');
  const mixedCrVol = mkVol(4096, '\n', '\r');
  const allCrVol = mkVol(4096, '\r');

  const measure = vol => {
    save(baseFiles, 5, cand, [vol]);
    const times = [];
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      save(baseFiles, 5, cand, [vol]);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    return times[3];
  };

  const tLf = measure(lfVol), tCrlf = measure(crlfVol), tMixed = measure(mixedCrVol), tCr = measure(allCrVol);
  assert.ok(tMixed < 2.5 && tCr < 2.5,
    `expected mixed-CR (${tMixed.toFixed(2)}ms) and all-CR (${tCr.toFixed(2)}ms) < 2.5ms (LF=${tLf.toFixed(2)}ms, CRLF=${tCrlf.toFixed(2)}ms)`);
  assert.ok(tCr <= Math.max(tLf * 3.5, 1.5),
    `all-CR (${tCr.toFixed(2)}ms) regressed vs LF (${tLf.toFixed(2)}ms)`);

  // Functional duplicate check across single bare CR mixed into LF
  const secret = '站台尽头的旧挂钟停在七点十五分，检票口外只有卖报老人还在收拾湿透的油布。';
  const mixedWithSecret = '# 编年史\r## 首场裸回车\n前一句短话。\r' + secret + '\n后一句短话。\n';
  assert.throws(() => save(baseFiles, 5, scene('裸回车检出', secret), [mixedWithSecret]), /重复/);
});

test('whole-table matching enforces full line boundaries so terminal cell edits pass while verbatim tables block (P2-1)', () => {
  const oldTbl = '| 班次 | 旅客到达车站全称 |\n| --- | --- |\n| G109 | 北京';
  const editedTbl = '| 班次 | 旅客到达车站全称 |\n| --- | --- |\n| G109 | 北京南';
  const carriers = [
    [book(2, '## 近场\n' + oldTbl + '\n'), []],
    [book(2, '## 近场\n灯亮着。\n', '# 编年史\n\n## 旧场\n' + oldTbl + '\n'), []],
    [book(2, '## 近场\n灯亮着。\n', '# 编年史\n\n## 本卷\n风停了。\n'), ['# 编年史\n\n## 冷场\n' + oldTbl + '\n']],
  ];
  for (const [baseFiles, frozenIndexes] of carriers) {
    for (const kind of ['新场', '续场']) {
      save(baseFiles, 3, scene('末格改名', editedTbl, kind), frozenIndexes);
      save(baseFiles, 3, scene('末格改名加句', editedTbl + '\n列车准点进站。', kind), frozenIndexes);
      assert.throws(() => save(baseFiles, 3, scene('原表照搬加句', oldTbl + '\n列车准点进站。', kind), frozenIndexes), /重复/);
    }
  }
  save(book(0, ''), 1, scene('同批表一', oldTbl) + '\n' + scene('同批表二', editedTbl + '\n列车准点进站。'));
  assert.throws(() => save(book(0, ''), 1,
    scene('同批表一', oldTbl) + '\n' + scene('同批表二', oldTbl + '\n列车准点进站。')), /重复/);
});

test('bidirectional schema headers, unpiped GFM tables, adjacent tables and extended tables stay sound', () => {
  const shortCellData = '| 周三傍晚七点半 | 市桥地铁站C出口 | 林夏与周沉两人 | 交接备用钥匙与门禁卡 |';
  const align4 = '| --- | --- | --- | --- |';
  const header5 = '| 时间与班次 | 碰头地点与出口 | 参与人物 | 关键事件与物件交接状态变更记录 | 后续核验备注 |';
  const align5NoOuter = ':--- | :--- | :--- | :--- | :---';
  const longProse = '站台尽头的旧挂钟停在七点十五分，检票口外只有卖报老人还在收拾湿透的油布。';
  const t2 = '| 班次 | 车站 |\n| --- | --- |\n| G109 | 北京 |\n| G111 | 上海 |';
  const t3 = t2 + '\n| G113 | 广州 |';

  // 1. Short-cell real data row + alignment row in history (with or without dummy row) cannot leak as plain prose/row
  const histSpoof = `## 旧记录\n${shortCellData}\n${align4}\n| 甲 | 乙 | 丙 | 丁 |\n\n备注 | ${longProse}\n--- | ---\n值1 | 值2\n`;
  const baseSpoof = book(2, '## 近场\n灯亮着。\n', '# 编年史\n\n' + histSpoof);
  assert.throws(() => save(baseSpoof, 3, scene('抽短格数据行', shortCellData + '\n她合上账本。')), /重复/);
  assert.throws(() => save(baseSpoof, 3, scene('抽无首竖线长格', longProse + '\n她合上账本。')), /重复/);

  // Reverse direction: plain short-cell data row in history disguised with fake alignment row in candidate
  const basePlain = book(2, '## 近场\n' + shortCellData + '\n');
  assert.throws(() => save(basePlain, 3, scene('候选伪表头', `${shortCellData}\n${align4}\n| 新格1 | 新格2 | 新格3 | 新格4 |`)), /重复/);

  // Orphan fake table (header + align with 0 data rows) copied as fake table
  const baseOrphan = book(2, `## 近场\n${shortCellData}\n${align4}\n`);
  assert.throws(() => save(baseOrphan, 3, scene('孤立伪表复贴', `${shortCellData}\n${align4}\n她合上账本。`)), /重复/);

  // 2. Back-to-back tables without blank line, unpiped alignment line, empty top-left matrix header, and appending a new row to T2
  const matrixHdr = '| | 周一排班 | 周二排班 | 周三排班 | 周四排班 | 周五排班 |';
  const matrixAlign = '| --- | --- | --- | --- | --- | --- |';
  const histTables = [
    '## 排班记录',
    t2,
    header5,
    align5NoOuter,
    '| 周五深夜 | 珠江新城B口 | 三人 | 重新签定补充协议并归还临时访客出入证 | 待归档 |',
    matrixHdr,
    matrixAlign,
    '| 早班 | 阿明 | 可盈 | 晓雯 | 阿明 | 可盈 |',
  ].join('\n');
  const baseTables = book(2, '## 近场\n灯亮着。\n', '# 编年史\n\n' + histTables);
  save(baseTables, 3, scene('紧邻表头复用',
    `${header5}\n${align5NoOuter}\n| 周日午后 | 体育西路G口 | 两人 | 取回送修机械表并顺路买下周出差高铁票 | 已完成 |\n` +
    `${matrixHdr}\n${matrixAlign}\n| 晚班 | 晓雯 | 阿明 | 可盈 | 晓雯 | 阿明 |\n\n` + t3));
});

test('multi-line subheading wrappers, intra-batch order symmetry, trailing CR cursor and NUL guard hold', () => {
  const lines = [
    '走廊尽头的窗户没关严，冷风吹得百叶窗轻轻晃动。',
    '她把装着热茶的保温杯塞进他手里，指尖还有点凉。',
    '楼下便利店的灯牌在雨雾里亮着橘色，没有行人经过。',
    '两人在台阶下站了半分钟，谁也没有先提明天的行程。',
    '直到远处传来末班地铁进站的轰鸣，她才把围巾往上拉了拉。',
  ];
  const wrappedAsHeadings = lines.map(l => '### ' + l).join('\n');
  const baseProse = book(2, '## 近场\n' + lines.join('\n') + '\n');
  const baseHeaded = book(2, '## 近场\n' + wrappedAsHeadings + '\n');
  assert.throws(() => save(baseProse, 3, scene('全转小标题', wrappedAsHeadings + '\n她低头看手机。')), /重复/);
  assert.throws(() => save(baseHeaded, 3, scene('小标题还原正文', lines.join('\n') + '\n她低头看手机。')), /重复/);
  assert.throws(() => save(baseHeaded, 3, scene('小标题块照搬', wrappedAsHeadings + '\n她低头看手机。')), /重复/);

  // Intra-batch symmetry: [long, short] and [short, long] must both reject
  const s1 = '茶水间的咖啡机刚跑完清洗程序，玻璃壶底还剩半指深的热水，蒸汽顺着杯壁往上爬。';
  assert.throws(() => save(book(0, ''), 1,
    scene('先长', s1 + '她顺手关了电源。') + '\n' + scene('后短', s1 + '\n她转身离开。')), /重复/);

  // Frozen volume containing NUL cannot cause cross-scene delimiter false positive; must fail closed cleanly
  assert.throws(() => composeScenes({
    baseFiles: book(1, '## 近场\n灯亮着。\n'),
    candidateFiles: book(2, scene('场甲', '甲'.repeat(32)) + '\n' + scene('场乙', '乙'.repeat(32))),
    coveredRange: range('nul'),
    frozenIndexes: ['# 编年史\n\n## 损坏卷\n' + '甲'.repeat(20) + '\0' + '乙'.repeat(20)],
  }), /UTF-8/);

  // Exhaustive cursor check across all 4^1..4^6 combinations of ['a', '|', '\r', '\n'] with interleaved lookahead
  assert.equal(typeof createLineCursor, 'function');
  const alphabet = ['a', '|', '\r', '\n'];
  const checkSource = src => {
    const cur = createLineCursor(src), got = [];
    for (let pos = 0; pos < src.length;) {
      const step = cur(pos);
      assert.ok(step.next > pos && step.next <= src.length, `cursor out of bounds on ${JSON.stringify(src)}: ${step.next}`);
      if (step.next < src.length) cur(step.next);
      got.push(step.raw);
      pos = step.next;
    }
    const expected = src.split(/\r\n|\r|\n/u);
    if (/(?:\r\n|\r|\n)$/u.test(src)) expected.pop();
    assert.deepEqual(got, expected);
  };
  const gen = (prefix, depth) => {
    if (prefix.length) checkSource(prefix);
    if (!depth) return;
    for (const ch of alphabet) gen(prefix + ch, depth - 1);
  };
  gen('', 6);
});

function checkCarriers(old, next, reject = true) {
  const prior = save(book(0, ''), 1, scene('旧场', old));
  const indexText = '# 编年史\n\n## 旧场\n' + old + '\n';
  const live = '## 站前\n售票窗还没开。\n';
  const check = fn => reject ? assert.throws(fn, /近场正文与已有场次或本批内容重复/) : fn();
  for (const [base, frozen] of [[prior, []], [book(1, live, indexText), []],
    [book(1, live, '# 编年史\n\n## 暮色\n门外传来脚步声。\n'), [indexText]]]) {
    for (const kind of ['新场', '续场']) check(() => save(base, 2, scene('新记录', next, kind), frozen));
  }
  for (const [a, b] of [[old, next], [next, old]]) {
    check(() => save(book(0, ''), 1, scene('甲', a) + '\n' + scene('乙', b)));
  }
}

const shortTable = '| 时间 | 地点 | 摘要 |\n| :--- | :--- | :--- |\n| 周三 | 市桥 | 交接备用钥匙并拍照留档 |';
const alignment = '\n| --- | --- | --- |', comment = '\n她收起了票夹。';
const narrow = '| 物件交接状态 |\n| --- |\n| 备用钥匙交给值班员保管 |';
const wide = '| 班次 | 旅客原定到达车站及改签后实际下车站 |\n| --- | --- |\n| G109 | 北京 |';
const header = '| 日期 | 班次 | 始发站 | 乘车人 | 目的地 |\n| --- | --- | --- | --- | --- |\n';
const train = '| 2026年12月26日 | G109 | 上海虹桥 | 陈小雨 | 北京';
const unpipe = text => text.replace(/^\| ?| ?\|$/gmu, '');
const addRow = '\n| 周四 | 海珠 | 退还门禁卡 |';

for (const [name, old, candidate] of [
  ['single column', narrow, narrow + comment],
  ['17-unit field', wide, wide + comment],
  ['adjacent narrow table', shortTable, shortTable + '\n' + narrow],
  ['adjacent wide table', shortTable, shortTable + '\n' + wide],
  ['trailing alignment', shortTable, shortTable + alignment + comment],
  ['alignment then extra data', shortTable, shortTable + alignment + addRow],
  ['historical alignment', shortTable + alignment, shortTable + comment],
  ['historical alignment then data', shortTable + alignment + addRow, shortTable + comment],
  ['unpiped alignment', unpipe(shortTable), unpipe(shortTable + alignment + comment)],
  ['second adjacent table reused', wide + '\n' + shortTable, narrow + '\n' + shortTable + comment],
]) test('whole-table copy remains protected: ' + name, () => checkCarriers(old, candidate));

test('a real last-cell edit can extend a long row without weakening literal lines or long cells', () => {
  assert.equal(train.length, 38);
  assert.equal(train.match(/[\p{L}\p{N}]/gu).length, 24);
  for (const table of [header + train, unpipe(header + train)]) {
    checkCarriers(table, table + '南', false);
    checkCarriers(table, table + '南' + comment, false);
    checkCarriers(table, table + comment);
  }
  checkCarriers(train, train + '南');
  checkCarriers(header + train, train + '南');
  checkCarriers(header + train, header.replace('日期', '日期记录') + train + '南');
  checkCarriers(header + train, header + train + '南\n' + train + comment);
  const literal = '站台尽头的旧挂钟停在七点十五分，检票口外只有卖报老人还在收拾湿透的油布。';
  const cell = '| 车次 | 说明 |\n| --- | --- |\n| G109 | ' + literal;
  checkCarriers(cell, cell + '她回头。');
  checkCarriers(cell, literal + comment);
  checkCarriers(literal, cell + comment);
});

test('legitimate adjacent schemas and real changes stay eligible', () => {
  checkCarriers(shortTable, shortTable + addRow, false);
  checkCarriers(narrow, narrow.replace('值班员', '站长'), false);
  checkCarriers(wide, wide.replace('北京', '南京'), false);
  checkCarriers(shortTable + '\n' + narrow, shortTable.replace('周三', '周四') + '\n' + narrow.replace('值班员', '站长'), false);
  checkCarriers(header + train, header + train.replace('北京', '南京'), false);
});

const rainLines = [
  '走廊尽头的窗户没关严，冷风吹得百叶窗轻轻晃动。',
  '她把装着热茶的保温杯塞进他手里，指尖还有点凉。',
  '楼下便利店的灯牌在雨雾里亮着橘色，没有行人经过。',
  '两人在台阶下站了半分钟，谁也没有先提明天的行程。',
  '直到远处传来末班地铁进站的轰鸣，她才把围巾往上拉了拉。',
];
test('mixed promoted sentences and inserted subheadings are blocked in both directions', () => {
  const plain = rainLines.join('\n');
  for (const mark of ['###', '####', '#####', '######']) {
    const mixed = [rainLines[0], mark + ' ' + rainLines[1], rainLines[2], mark + ' 楼梯间', ...rainLines.slice(3)].join('\n');
    checkCarriers(plain, mixed + comment);
    checkCarriers(mixed, plain + comment);
    checkCarriers(mixed, mark + ' 楼梯间\n小店的玻璃窗上贴了张新海报。', false);
  }
});

test('raw subheading blocks keep their own length threshold and real scene boundaries', () => {
  const block = ['### 门', ...rainLines.slice(0, 3), '两人都在台阶上站着，谁也没提明天的行程。'].join('\n');
  assert.equal(block.length, 99);
  assert.equal(block.match(/[\p{L}\p{N}]/gu).length, 83);
  checkCarriers(block, block + comment);
  const split = '## 第一场\n' + rainLines.slice(0, 2).join('\n') + '\n## 第二场\n' + rainLines.slice(2).join('\n');
  save(book(1, '## 当前\n车站开门了。\n', '# 编年史\n\n' + split), 2, scene('旅行', rainLines.join('\n') + comment));
  save(book(1, '## 当前\n车站开门了。\n'), 2, scene('回想', '雨停了。', '续场'), ['## 多年前\n雨停了。']);
});

test('candidate formatting cannot split one copied block, but changed prose and real scene breaks can', () => {
  const plain = rainLines.join('\n');
  for (const divider of ['', '---']) {
    const variant = [...rainLines.slice(0, 2), divider, ...rainLines.slice(2)].join('\n');
    checkCarriers(plain, variant + comment);
    checkCarriers(plain, variant.replace(rainLines[1], '他向楼道里的邻居点头致意。') + comment, false);
  }
  for (const boundary of ['# 另卷', '## 另一场']) {
    const old = [...rainLines.slice(0, 2), boundary, ...rainLines.slice(2)].join('\n');
    save(book(1, '## 正门\n她向前台点头。\n'), 2, scene('站台', plain + comment), ['## 往事\n' + old]);
  }
});

test('mixed line cursor searches each input at most three times, including lookahead', () => {
  for (const sep of ['\n', '\r', '\r\n', '\n\r']) {
    const text = '起点\r' + ('甲乙' + sep).repeat(4096) + '终点';
    let searched = 0;
    const source = {
      length: text.length, charCodeAt: i => text.charCodeAt(i), slice: (a, b) => text.slice(a, b),
      indexOf(c, from = 0) {
        const pos = text.indexOf(c, from);
        searched += (pos === -1 ? text.length : pos + 1) - from;
        return pos;
      },
    };
    const peek = createLineCursor(source);
    for (let i = 0; i < text.length;) {
      const next = peek(i).next;
      assert.ok(next > i);
      if (next < text.length) peek(next);
      i = next;
    }
    assert.ok(searched <= 3 * text.length, 'cursor rescanned a suffix');
  }
});

test('multi-row same-schema last-cell extensions match single-row behavior without weakening prose or copied rows', () => {
  const rowA = '| 20261225 | G107 | 上海虹桥 | 王玥 | 南京';
  const rowB = '| 20261224 | G108 | 南京南站 | 李明 | 天津';
  const rows3 = [rowA, rowB, train].join('\n');
  assert.equal(rows3.length, 108);
  assert.equal(rows3.match(/[\p{L}\p{N}]/gu).length, 64);

  for (const wrap of [s => s, unpipe]) {
    const tbl = wrap(header + rows3);
    for (const ext of ['南', '西', '北站']) {
      checkCarriers(tbl, tbl + ext, false);
      checkCarriers(tbl, tbl + ext + comment, false);
    }
    checkCarriers(tbl, tbl + comment);
    checkCarriers(tbl, tbl + '（南）');
    checkCarriers(tbl, tbl + '。她回头。');
  }
  checkCarriers('### 出发清单\n' + header + rows3, '### 出发清单\n' + header + rows3 + '南' + comment, false);
  const longHeader5 = '| 乘车日期与星期栏 | 列车车次编号栏 | 始发站点名称栏 | 乘车旅客姓名栏 | 到达目的站点栏 |\n| --- | --- | --- | --- | --- |\n';
  checkCarriers(longHeader5 + rows3, longHeader5 + rows3 + '南' + comment, false);
  // Plain lines without schema header, dropped header, mismatched header, or extra copied block must still reject
  checkCarriers(rows3, rows3 + '南');
  checkCarriers(header + rows3, rows3 + '南');
  checkCarriers(header + rows3, header.replace('日期', '日期记录') + rows3 + '南');
  checkCarriers(header + rows3, header + rows3 + '南\n\n' + rows3);
  checkCarriers(header + rows3, header + rows3 + '南\n' + train + comment);
});

test('spurious intra-table or bilateral alignments cannot split copied multi-row tables while adjacent schemas pass', () => {
  const twoRow = shortTable + addRow;
  const midAlign = shortTable + alignment + addRow;
  const bothAlign = midAlign + alignment;
  const thirdRow = '\n| 周五 | 天河 | 归还访客出入证 |';

  checkCarriers(twoRow, midAlign + comment);
  checkCarriers(midAlign, twoRow + comment);
  checkCarriers(midAlign, midAlign + comment);
  checkCarriers(twoRow, bothAlign + comment);
  checkCarriers(bothAlign, twoRow + comment);
  checkCarriers(bothAlign, bothAlign + comment);
  checkCarriers(shortTable + alignment, shortTable + alignment + comment);
  checkCarriers(unpipe(twoRow), unpipe(midAlign) + comment);
  checkCarriers(twoRow + thirdRow, shortTable + alignment + addRow + alignment + thirdRow + comment);

  // Appending real data and reusing equal-width adjacent table headers with new data must still pass
  checkCarriers(twoRow, twoRow + thirdRow, false);
  const adjOld = shortTable + '\n' +
    '| 姓名 | 部门 | 状态 |\n| --- | --- | --- |\n| 林夏 | 交互设计组 | 在岗值班 |';
  const adjNew = shortTable.replace('周三', '周五').replace('市桥', '天河').replace('交接备用钥匙并拍照留档', '签收物业水电单') + '\n' +
    '| 姓名 | 部门 | 状态 |\n| --- | --- | --- |\n| 周沉 | 后端工程组 | 外勤出差 |';
  checkCarriers(adjOld, adjNew, false);
  checkCarriers(adjOld, adjNew.split('\n').slice(0, 3).join('\n') + '\n| 姓名 | 部门 | 状态 |\n| --- | --- | --- |\n| 林夏 | 交互设计组 | 在岗值班 |');

  const sameHdrOld = shortTable + '\n' + shortTable.replace('周三', '周四').replace('市桥', '海珠').replace('交接备用钥匙并拍照留档', '退还访客门禁卡');
  const sameHdrNew = shortTable.replace('周三', '周五').replace('市桥', '天河').replace('交接备用钥匙并拍照留档', '签收物业水电单') + '\n' +
    shortTable.replace('周三', '周六').replace('市桥', '越秀').replace('交接备用钥匙并拍照留档', '归还会议室钥匙');
  checkCarriers(sameHdrOld, sameHdrNew, false);

  // Bilateral dataless forged short-cell headers before a real table, sub-32 row align chains, and mid-table align + changed tail row
  const stolenShortCells = '林晚把那封信折好塞进旧木匣里 | 窗外雨声忽然急促起来了 | 她转身吹灭了桌上的残烛';
  checkCarriers(
    [stolenShortCells, '--- | --- | ---', '姓名 | 地点 | 状态', '--- | --- | ---', '沈舟 | 临安 | 潜伏'].join('\n'),
    [stolenShortCells, '--- | --- | ---', '器物 | 归属 | 备注', '--- | --- | ---', '木匣 | 林晚 | 封存'].join('\n')
  );
  const a2 = '| --- | --- |';
  const shortRows = [
    '| 沈舟夜探城南旧宅 | 查获三封密信 |',
    '| 林晚拆开火漆信封 | 认出父亲笔迹 |',
    '| 顾行舟封锁南码头 | 盘查过往货船 |',
    '| 陆知微翻阅旧卷宗 | 核对军械账目 |',
    '| 裴渡潜伏钟楼暗处 | 观察巡夜换防 |',
  ];
  checkCarriers(
    [...shortRows.flatMap(r => [r, a2]), '| 旧尾 | 归档 |'].join('\n'),
    [...shortRows.flatMap(r => [r, a2]), '| 新尾 | 推进 |'].join('\n')
  );
  const h2 = '| 角色姓名栏 | 夜行动作记录栏 |';
  const midRows = [
    '| 沈舟夜探城 | 潜入城南旧宅院 |',
    '| 林晚拆密信 | 认出父亲旧笔迹 |',
    '| 顾行舟查船 | 封锁南门古码头 |',
    '| 陆知微核账 | 翻阅军械库旧账 |',
    '| 裴渡潜钟楼 | 观察巡夜司换防 |',
    '| 苏枕河掩护 | 销毁伪造旧路引 |',
  ];
  checkCarriers(
    [h2, a2, ...midRows.slice(0, 3), a2, ...midRows.slice(3), '| 旧尾部记录 | 历史独立收束行 |'].join('\n'),
    [h2, a2, ...midRows, '| 新尾部记录 | 候选独立推进句 |'].join('\n')
  );
});
