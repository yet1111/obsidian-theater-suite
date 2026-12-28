'use strict';

// Compare only literal prose. These normalized copies are never written back or
// used as scene boundaries. Index only the bounded candidate delta and stream
// across unbounded frozen volumes without materializing historical buckets.
const minLiteralLength = 32, minLiteralUnits = 24;
const minBlockLength = 96, minBlockUnits = 64, minTableUnits = 16;
const maxSchemaCellLength = 20, maxSchemaCellUnits = 16;
const headingLine = /^#{1,6}(?:[ \t]+|$)/u, sceneHeading = /^#{1,2}(?:[ \t]+|$)/u;
const subHeadingPrefix = /^#{3,6}[ \t]*/u, pureDivider = /^[-_=*~─━—\s]+$/u;
const tableAlign = /^(?:\|[ \t]*:?-{2,}:?[ \t]*\|?|\|?[ \t]*:?-{2,}:?(?:[ \t]*\|[ \t]*:?-{2,}:?)+[ \t]*\|?)$/u;
const prosePattern = /[\p{L}\p{N}]+/gu;
const repeated = () => { throw Error('近场正文与已有场次或本批内容重复'); };
const isAlignLine = line => line.includes('|') && tableAlign.test(line);
const isDividerLine = line => isAlignLine(line) || (/^[-_=*~─━—]/u.test(line) && pureDivider.test(line));

function proseUnits(text, cap = minBlockUnits) {
  prosePattern.lastIndex = 0;
  let units = 0, match;
  while ((match = prosePattern.exec(text)) !== null) {
    if ((units += match[0].length) >= cap) return units;
  }
  return units;
}

function pipeCells(line) {
  const parts = line.split('|');
  if (line.startsWith('|')) parts.shift();
  if (line.endsWith('|')) parts.pop();
  return parts.map(cell => cell.trim());
}

// Table boundaries are structural. Only a header with short fields and real
// data may bypass line matching when another table reuses the same schema.
function tableHeader(line, next) {
  if (!isAlignLine(next)) return null;
  const cells = pipeCells(line);
  if (!cells.some(Boolean) || cells.length !== pipeCells(next).length) return null;
  const reusable = cells.length >= 2 && cells.every(cell => cell.length <= maxSchemaCellLength &&
    proseUnits(cell, maxSchemaCellUnits + 1) <= maxSchemaCellUnits);
  return { line, width: cells.length, reusable };
}

function tableReader(emit, headerDone, limit = Infinity) {
  let header = null, size = 0, count = 0, runSize = 0, runSegments = 0;
  const rows = [], runRows = [];
  function finishRun() {
    if (runSegments > 1 && runRows.length > 1 && runSize <= limit) emit(runRows.join('\n'), false);
    runSize = runSegments = 0;
    runRows.length = 0;
  }
  function finish(adjacent) {
    if (!header) return;
    const sameWidth = adjacent?.width === header.width;
    const edge = adjacent?.line;
    // A non-schema row immediately followed by alignment is still evidence
    // of data for the preceding short-field schema of the same width.
    const data = count > 0 || (sameWidth && !adjacent.reusable);
    header.role.schema = header.reusable && header.first && data;
    if (header.reusable) headerDone(header, data);
    if (size <= limit) {
      const text = rows.join('\n');
      if (count) emit(text, false);
      // An adjacent header can also be the preceding table's final record
      // followed by a spurious alignment. Compare this alternative only with
      // a complete table, never with a second ambiguous boundary.
      if (edge && size + 1 + edge.length <= limit) emit(text + '\n' + edge, true);
    }
    header = null; size = 0; count = 0; rows.length = 0;
    if (!sameWidth) finishRun();
  }
  function read(line, next, index) {
    if (!line.includes('|')) { finish(); return null; }
    const start = tableHeader(line, next);
    if (start) {
      finish(start);
      runSize = runSegments ? runSize + 1 + line.length : line.length;
      runSegments++;
      const role = { header: true, reusable: start.reusable, schema: false };
      header = { ...start, index, first: runSegments === 1, role };
      size = line.length;
      if (size <= limit) rows.push(line);
      if (runSize <= limit) runRows.push(line);
      return role;
    }
    if (!header) return null;
    count++; size += 1 + line.length; runSize += 1 + line.length;
    if (size <= limit) rows.push(line);
    if (runSize <= limit) runRows.push(line);
    if (header.width < 2) return null;
    const cells = pipeCells(line), terminal = cells.at(-1);
    if (cells.length !== header.width || !terminal || terminal.length > maxSchemaCellLength ||
        proseUnits(terminal, maxSchemaCellUnits + 1) > maxSchemaCellUnits) return null;
    return { rowOf: header.line };
  }
  return { read, finish: () => finish() };
}

function sameRowExtension(candidate, rowOf, prefixLength) {
  if (candidate?.rowOf !== rowOf) return false;
  const suffix = candidate.line.slice(prefixLength).replace(/\|$/u, '').trim();
  return /^[\p{L}\p{N}]+$/u.test(suffix);
}

// Keep literal, prose-only and de-marked blocks. The last view also permits
// a promoted sentence and a separate caption in the same block. Preserve all
// ordinary lines; never enumerate combinations of optional headings.
function blockViews() {
  const raw = [], prose = [], unmarked = [], sentences = [];
  let promoted = false, caption = false;
  function add(line, sub, role) {
    const entry = { text: line, rowOf: role?.rowOf, role };
    raw.push(entry);
    if (sub === undefined) {
      prose.push(entry); unmarked.push(entry); sentences.push(entry);
    } else {
      if (sub) unmarked.push({ text: sub });
      if (/[。！？!?…．.][”’」』）)]*$/u.test(sub)) { sentences.push({ text: sub }); promoted = true; }
      else caption = true;
    }
  }
  function flush(visit) {
    const keep = list => list.filter(item => !item.role?.schema);
    visit(keep(raw));
    if (promoted || caption) { visit(keep(prose)); visit(keep(unmarked)); }
    if (promoted && caption) visit(keep(sentences));
    raw.length = prose.length = unmarked.length = sentences.length = 0;
    promoted = caption = false;
  }
  return { add, flush };
}

function createAutomaton(text) {
  const next = [new Map()], link = [-1], len = [0];
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i), cur = len.length;
    next.push(new Map()); len.push(len[last] + 1); link.push(0);
    let p = last;
    while (p >= 0 && !next[p].has(ch)) { next[p].set(ch, cur); p = link[p]; }
    if (p >= 0) {
      const q = next[p].get(ch);
      if (len[p] + 1 === len[q]) link[cur] = q;
      else {
        const clone = len.length;
        next.push(new Map(next[q])); len.push(len[p] + 1); link.push(link[q]);
        while (p >= 0 && next[p].get(ch) === q) { next[p].set(ch, clone); p = link[p]; }
        link[q] = link[cur] = clone;
      }
    }
    last = cur;
  }
  return { next, link, len };
}

function exemptBlockTail(matcher, rows, lineOffset, unitPrefix, a, r, pos) {
  const last = rows[r];
  if (!last.rowOf || last.text.endsWith('|') || !matcher.blockRows.size) return false;
  while (a < r && pos - lineOffset[a + 1] >= minBlockLength &&
         unitPrefix[r + 1] - unitPrefix[a + 1] >= minBlockUnits) a++;
  const needle = rows.slice(a, r + 1).map(row => row.text).join('\n');
  const tailOffset = needle.length - last.text.length, joined = matcher.joinedBlocks;
  let hit = false;
  for (let at = joined.indexOf(needle); at >= 0; at = joined.indexOf(needle, at + 1)) {
    hit = true;
    if (!sameRowExtension(matcher.blockRows.get(at + tailOffset), last.rowOf, last.text.length)) return false;
  }
  return hit;
}

function checkBlockAutomaton(matcher, rows) {
  const { next, link, len } = matcher.getAutomaton();
  const lineOffset = new Array(rows.length), unitPrefix = new Array(rows.length + 1);
  unitPrefix[0] = 0;
  let state = 0, matchLen = 0, pos = 0, a = 0;
  const step = ch => {
    while (state > 0 && !next[state].has(ch)) { state = link[state]; matchLen = len[state]; }
    const to = next[state].get(ch);
    if (to !== undefined) { state = to; matchLen++; }
  };
  for (let r = 0; r < rows.length; r++) {
    if (r > 0) { step(10); pos++; }
    const line = rows[r].text;
    lineOffset[r] = pos;
    unitPrefix[r + 1] = unitPrefix[r] + proseUnits(line);
    for (let i = 0; i < line.length; i++) step(line.charCodeAt(i));
    pos += line.length;
    if (matchLen >= minBlockLength) {
      while (a <= r && lineOffset[a] < pos - matchLen) a++;
      if (a < r && pos - lineOffset[a] >= minBlockLength &&
          unitPrefix[r + 1] - unitPrefix[a] >= minBlockUnits &&
          !exemptBlockTail(matcher, rows, lineOffset, unitPrefix, a, r, pos)) repeated();
    }
  }
}

function createLineCursor(source) {
  const total = source.length;
  let nextLf = -1, nextCr = source.indexOf('\r') !== -1 ? -1 : total;
  return function peek(pos) {
    if (nextLf < pos) { const i = source.indexOf('\n', pos); nextLf = i === -1 ? total : i; }
    if (nextCr < pos) { const i = source.indexOf('\r', pos); nextCr = i === -1 ? total : i; }
    if (nextCr < nextLf) {
      const next = nextLf < total && nextCr + 1 === nextLf ? nextCr + 2 : nextCr + 1;
      return { raw: source.slice(pos, nextCr), next };
    }
    const end = nextLf, rawEnd = end > pos && source.charCodeAt(end - 1) === 13 ? end - 1 : end;
    return { raw: source.slice(pos, rawEnd), next: end < total ? end + 1 : total };
  };
}

function prepareCandidate(prose, continues) {
  const trimmed = prose.split(/\r\n?|\n/u).map(line => line.trim());
  const lines = [], cleanLines = [], tables = [], edges = [], blocks = [];
  const schemaHeaders = new Set(), rowOf = new Map(), views = blockViews();
  const table = tableReader((text, edge) => (edge ? edges : tables).push(text),
    (header, data) => { if (data) schemaHeaders.add(header.index); });
  function saveBlock(rows) {
    if (rows.length >= 3) {
      const len = rows.reduce((n, row, i) => n + (i ? 1 : 0) + row.text.length, 0);
      if (len >= minBlockLength) blocks.push([...rows]);
    }
  }
  for (let i = 0; i < trimmed.length; i++) {
    const line = trimmed[i];
    if (line) lines.push(line);
    if (!line || isDividerLine(line)) {
      if (!isAlignLine(line)) table.finish();
      continue;
    }
    if (line.charCodeAt(0) === 35 && headingLine.test(line)) {
      table.finish();
      views.add(line, line.replace(subHeadingPrefix, '').trim());
    } else {
      const role = table.read(line, trimmed[i + 1] ?? '', cleanLines.length);
      if (role?.rowOf) rowOf.set(cleanLines.length, role.rowOf);
      views.add(line, undefined, role);
    }
    cleanLines.push(line);
  }
  table.finish(); views.flush(saveBlock);
  return { rawProse: prose, text: lines.join('\n'), cleanScene: cleanLines.join('\n'),
    cleanLines, tables, edges, schemaHeaders, rowOf, blocks, continues };
}

function addSlices(targetSet, targetArr, text) {
  if (text.length < minLiteralLength) return;
  targetArr.push(text);
  for (let i = 0, end = text.length - minLiteralLength; i <= end; i++) targetSet.add(text.slice(i, i + minLiteralLength));
}

function createMatcher(items) {
  const exactAll = new Set(), exactNew = new Set(), exactLong = new Set(), tables = new Set(), edges = new Set();
  const firstLines = new Set(), allSub32 = new Set(), nonHeaderSub32 = new Set(), nonZeroLines = new Set();
  const allLong = [], nonHeaderLong = [], blockTexts = [], rowStarts = new Map(), blockRows = new Map();
  let maxSceneLen = 0, maxTableLen = 0, automaton = null, offset = 0, blockOffset = 0;
  function addLine(line, header, rowOf) {
    if (line.length < minLiteralLength) return;
    if (rowOf) rowStarts.set(offset, { rowOf, line });
    offset += line.length + 1;
    addSlices(allSub32, allLong, line);
    if (!header) addSlices(nonHeaderSub32, nonHeaderLong, line);
  }
  for (const item of items) {
    const { cleanScene, cleanLines, schemaHeaders, continues } = item;
    if (!cleanScene) continue;
    for (const group of [item.tables, item.edges]) for (const tbl of group) {
      (group === item.tables ? tables : edges).add(tbl);
      maxTableLen = Math.max(maxTableLen, tbl.length);
    }
    exactAll.add(cleanScene);
    if (!continues) exactNew.add(cleanScene);
    if (cleanScene.length >= minLiteralLength && proseUnits(cleanScene, minLiteralUnits) >= minLiteralUnits) exactLong.add(cleanScene);
    firstLines.add(cleanLines[0]);
    if (cleanScene.length > maxSceneLen) maxSceneLen = cleanScene.length;
    for (const rows of item.blocks) {
      const parts = [];
      for (const { text, rowOf } of rows) {
        if (rowOf) blockRows.set(blockOffset, { rowOf, line: text });
        if (proseUnits(text, 1) > 0) nonZeroLines.add(text);
        parts.push(text);
        blockOffset += text.length + 1;
      }
      blockTexts.push(parts.join('\n'));
    }
    for (let idx = 0; idx < cleanLines.length; idx++) {
      const line = cleanLines[idx];
      addLine(line, schemaHeaders.has(idx), item.rowOf.get(idx));
      if (line.charCodeAt(0) === 35 && subHeadingPrefix.test(line)) addLine(line.replace(subHeadingPrefix, '').trim());
      if (line.length >= minLiteralLength && line.includes('|')) {
        for (const cell of pipeCells(line)) addLine(cell);
      }
    }
  }
  const joinedBlocks = blockTexts.join('\0');
  return { exactAll, exactNew, exactLong, firstLines, maxSceneLen, tables, edges, maxTableLen, nonZeroLines, rowStarts,
    blockRows, joinedBlocks, allSub32, allJoined: allLong.join('\0'), nonHeaderSub32, nonHeaderJoined: nonHeaderLong.join('\0'),
    hasBlocks: joinedBlocks.length >= minBlockLength, getAutomaton: () => (automaton ??= createAutomaton(joinedBlocks)) };
}

function matchSingle(matcher, text, includeHeaders = true, rowOf) {
  if (text.length < minLiteralLength) return false;
  const sub = includeHeaders ? matcher.allSub32 : matcher.nonHeaderSub32;
  if (!sub.size || !sub.has(text.slice(0, minLiteralLength)) || !sub.has(text.slice(text.length - minLiteralLength))) return false;
  if (proseUnits(text, minLiteralUnits) < minLiteralUnits) return false;
  const joined = includeHeaders ? matcher.allJoined : matcher.nonHeaderJoined;
  if (!rowOf || text.endsWith('|') || !matcher.rowStarts.size) return joined.includes(text);
  // Exempt only a changed final value of an actual same-schema row. A second
  // occurrence in prose, a cell, or an unchanged record must still reject.
  for (let pos = joined.indexOf(text); pos >= 0; pos = joined.indexOf(text, pos + 1)) {
    if (!sameRowExtension(matcher.rowStarts.get(pos), rowOf, text.length)) return true;
  }
  return false;
}

function scanSource(matcher, source, mode) {
  if (!source) return;
  if (source.includes('\0')) throw Error('近场或编年史须为无 BOM 的 UTF-8 文本');
  const peekLine = createLineCursor(source);
  const sceneLines = [], views = blockViews();
  let headed = false, sceneLen = 0, sceneActive = true;
  const table = tableReader((text, edge) => {
    if ((matcher.tables.has(text) || (!edge && matcher.edges.has(text))) &&
        proseUnits(text, minTableUnits) >= minTableUnits) repeated();
  }, (header, data) => {
    if (matchSingle(matcher, header.line, !data)) repeated();
  }, matcher.maxTableLen);
  const checkBlock = rows => {
    if (rows.length >= 3 && rows.some(row => matcher.nonZeroLines.has(row.text))) {
      checkBlockAutomaton(matcher, rows);
    }
  };
  const flushBlock = () => { if (matcher.hasBlocks) views.flush(checkBlock); };
  const flushScene = () => {
    if (sceneActive && sceneLines.length) {
      const scene = sceneLines.join('\n');
      const hit = mode === 'near' || (mode === 'index' && !headed)
        ? matcher.exactAll.has(scene) && proseUnits(scene, 1) > 0
        : (matcher.exactNew.has(scene) && proseUnits(scene, 1) > 0) || matcher.exactLong.has(scene);
      if (hit) repeated();
    }
    sceneLines.length = 0; sceneLen = 0; sceneActive = true;
  };
  const pushSceneLine = line => {
    if (mode === 'index' && !headed && matcher.exactAll.has(line) && proseUnits(line, 1) > 0) repeated();
    if (!sceneActive) return;
    if (!sceneLines.length && !matcher.firstLines.has(line)) { sceneActive = false; return; }
    sceneLen += (sceneLines.length ? 1 : 0) + line.length;
    if (sceneLen > matcher.maxSceneLen) sceneActive = false; else sceneLines.push(line);
  };
  for (let pos = 0; pos < source.length;) {
    const step = peekLine(pos);
    pos = step.next;
    const line = step.raw.trim();
    if (!line || isDividerLine(line)) {
      if (!isAlignLine(line)) { table.finish(); flushBlock(); }
      continue;
    }
    if (line.charCodeAt(0) === 35 && headingLine.test(line)) {
      table.finish();
      if (sceneHeading.test(line)) { flushBlock(); flushScene(); headed = true; }
      else {
        const sub = line.replace(subHeadingPrefix, '').trim();
        pushSceneLine(line);
        if (matchSingle(matcher, line) || matchSingle(matcher, sub)) repeated();
        if (matcher.hasBlocks) views.add(line, sub);
      }
      continue;
    }
    pushSceneLine(line);
    const hasPipe = line.includes('|');
    if (hasPipe && line.length >= minLiteralLength) {
      for (const cell of pipeCells(line)) if (matchSingle(matcher, cell)) repeated();
    }
    const role = table.read(line, hasPipe && pos < source.length ? peekLine(pos).raw.trim() : '');
    if (!role?.reusable && matchSingle(matcher, line, true, role?.rowOf)) repeated();
    if (matcher.hasBlocks) views.add(line, undefined, role);
  }
  table.finish(); flushBlock(); flushScene();
}

function checkDuplicates(items, { frozenIndexes = [], index = '', nearRows = [] }) {
  const seenText = new Set(), seenClean = new Set();
  for (const { text, cleanScene } of items) {
    if (seenText.has(text) || (cleanScene && seenClean.has(cleanScene))) repeated();
    seenText.add(text); if (cleanScene) seenClean.add(cleanScene);
  }
  const checkIntra = (lo, hi) => {
    if (hi - lo < 2) return;
    const mid = (lo + hi) >> 1;
    checkIntra(lo, mid);
    const right = createMatcher(items.slice(mid, hi));
    for (let i = lo; i < mid; i++) scanSource(right, items[i].rawProse, 'near');
    const left = createMatcher(items.slice(lo, mid));
    for (let i = mid; i < hi; i++) scanSource(left, items[i].rawProse, 'near');
    checkIntra(mid, hi);
  };
  checkIntra(0, items.length);
  const matcher = createMatcher(items);
  for (const row of nearRows) scanSource(matcher, row.text, 'near');
  scanSource(matcher, index, 'index');
  for (const frozen of frozenIndexes) scanSource(matcher, frozen, 'cold');
}

module.exports = { prepareCandidate, checkDuplicates, createLineCursor };
