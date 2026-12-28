'use strict';

const { hash, layeredKeys, fileLimit, volumeLimit, nearVersion } = require('../storage/archive-files.cjs');
const { prepareCandidate, checkDuplicates } = require('./archive-duplicate-guard.cjs');

const nearKey = 'near.md', indexKey = 'chronicle_index.md';
const rotateAt = 8000, hardLimit = 10000;
const introduction = '# 编年史\n\n';
const metadata = /状态版本|<!--|ZJ_SCENE|sceneMap|sourceSha256|batchSha256|nearSha256|indexPrefix|state_version|\uFEFF/iu;
const header = /^状态版本[ \t]*[：:][ \t]*v(0|[1-9]\d*)[ \t]*\r?\n/u;
const digest = value => hash(JSON.stringify(value));
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const bytes = text => Buffer.byteLength(text, 'utf8');
const gap = text => text && !text.endsWith('\n') ? '\n' : '';
const isVersion = value => Number.isSafeInteger(value) && value >= 0;

function versionOf(files) {
  let n;
  try { n = JSON.parse(files['state.json'])?.state_version; }
  catch { /* Do not expose JSON excerpts. */ }
  if (!isVersion(n)) throw Error('关系状态版本无效');
  return n;
}

function checkedText(text, key) {
  if (typeof text !== 'string' || text.startsWith('\uFEFF') || text.includes('\0') ||
      Buffer.from(text).toString('utf8') !== text) throw Error('近场或编年史须为无 BOM 的 UTF-8 文本');
  if (bytes(text) > fileLimit(key)) throw Error('近场或编年史超过 256 KiB 上限');
  return text;
}

function batchSource(range) {
  const bad = () => { throw Error('近场来源范围或消息指纹无效'); };
  const { sessionId, coveredTurnRefs: ids, coveredTurnFingerprints: fps } = range ?? {};
  if (typeof sessionId !== 'string' || !sessionId.trim() || !Array.isArray(ids) || !ids.length ||
      ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) bad();
  if (fps === undefined) return digest([sessionId, ids]);
  if (!Array.isArray(fps) || fps.length !== ids.length) bad();
  return digest([sessionId, fps.map((fp, i) => {
    if (fp?.id !== ids[i] || !isHash(fp.sha256) || typeof fp.variantId !== 'string' ||
        !['user', 'assistant'].includes(fp.role)) bad();
    return [fp.id, fp.role, fp.variantId, fp.sha256];
  })]);
}

// Existing heading groups are opaque. Strip only a unique version token that the
// shared archive reader recognizes in the preamble, leaving all other bytes intact.
function oldBody(text, version) {
  const invalid = () => { throw Error('旧近场版本头不明确，请先在桌面整理'); };
  const preamble = text.split(/(?:^|[\r\n\u2028\u2029]) {0,3}##[ \t]/u, 1)[0];
  const labels = [...preamble.matchAll(/状态版本(?:[ \t]*[：:][ \t]*v(\d+))?/gu)];
  if (labels.length) {
    let known;
    try { known = nearVersion(text); } catch { invalid(); }
    const [label] = labels;
    if (labels.length !== 1 || known !== version || Number(label[1]) !== version) invalid();
    const lineStart = text.lastIndexOf('\n', label.index - 1) + 1;
    const linePrefix = text.slice(lineStart, label.index);
    const stripStart = /^[ \t]*(?:>[ \t]*|-[ \t]+)$/u.test(linePrefix) ? lineStart : label.index;
    const before = text.slice(0, stripStart), after = text.slice(label.index + label[0].length);
    const standalone = /(?:^|[\r\n])[ \t]*$/u.test(before) && /^[ \t]*(?:\r?\n|\r|$)/u.test(after);
    const fieldStart = /(?:^|[\r\n])[ \t]*(?:>[ \t]*|-[ \t]+)?$/u.test(before) ||
      /(?:^|[\r\n|｜·【（(\[])[ \t]*$/u.test(before) || /(?:^|[\r\n])[ \t]*#[ \t][^\r\n]*[ \t]$/u.test(before);
    if (!fieldStart || !/^[ \t\u00a0\u3000]*(?:[|｜·，,；;。】）)\]\r\n\u2028\u2029]|$)/u.test(after)) invalid();
    text = standalone ? before.replace(/[ \t]+$/u, '') + after.replace(/^[ \t]*(?:\r?\n|\r|$)/u, '') : before + after;
  }
  const value = text.trim();
  if (version === 0 && (!value || /^(?:##[ \t]+场次[ \t]*(?:\r?\n|$))?[ \t]*(?:[（(][ \t]*)?尚无已完成场次[。.]?[ \t]*(?:[）)][ \t]*)?$/u.test(value))) return '';
  if (!text.trim()) throw Error('旧近场缺少正文，请先在桌面整理');
  return text;
}

function initialRows(files, version, map) {
  const text = checkedText(files[nearKey] ?? (version === 0 ? '' : undefined), nearKey);
  if (map !== undefined) {
    validateSceneMap(files, map);
    const raw = Buffer.from(text);
    return map.near.map(({ id, version, sourceSha256, start, end }) =>
      ({ id, version, sourceSha256, text: raw.subarray(start, end).toString('utf8') }));
  }
  const body = oldBody(text, version);
  if (!body) return [];
  const sourceSha256 = digest(['legacy', version, hash(text)]);
  return [{ id: digest([sourceSha256, 0]), version, sourceSha256, text: body }];
}

function placeholder(text) {
  const value = text.trim();
  return !/[\p{L}\p{N}]/u.test(value) || /^(?:[（(][^()（）]*[）)]|[【\[].*?[】\]])$/u.test(value) ||
    /^(?:具体标题|标题|自拟标题|场次标题|新场|续场|待填|待补|占位|原文|正文|本批正文|正文内容|非空正文|暂无|无|TODO)[。.…]*$/iu.test(value);
}

function parseDelta(text, version, history) {
  const match = header.exec(text);
  if (!match || Number(match[1]) !== version) throw Error('近场增量首行须为与关系状态同号的状态版本：vN');
  const body = text.slice(match[0].length).replace(/^(?:[ \t]*\r?\n)*/u, '');
  if (metadata.test(body)) {
    throw Error('近场增量不得夹带版本头、注释或场次元数据');
  }
  const titles = [...body.matchAll(/^[ \t]*##(?!#)(?:[ \t]+|$)[^\r\n]*/gmu)];
  const malformed = () => { throw Error('近场增量请用独占行「## 新场｜具体标题」或「## 续场｜具体标题」，并写本批正文。正文可用三级小节或 #标签#，不要用独占一级/二级 Markdown 标题'); };
  if (titles[0]?.index !== 0) malformed();
  const items = [], parts = titles.map((title, i) => {
    const info = /^## (新场|续场)｜(.+)$/u.exec(title[0]);
    const titleBody = info?.[2]?.trim();
    if (!info || placeholder(titleBody) || /^(?:新场|续场)[ \t]*[|｜]/u.test(titleBody) ||
        (i && body[title.index - 1] !== '\n')) malformed();
    const raw = body.slice(title.index, titles[i + 1]?.index);
    const prose = raw.slice(title[0].length);
    if (!/^\r?\n/u.test(prose) || placeholder(prose) || /^[ \t]{0,3}#{1,2}(?:[ \t]+|$)/mu.test(prose)) malformed();
    const continues = info[1] === '续场';
    items.push(prepareCandidate(prose, continues));
    return { text: '## ' + info[2] + prose, continues };
  });
  checkDuplicates(items, history);
  return { head: '状态版本：v' + version + '\n', parts };
}

function appendParts(rows, parts, version, source) {
  for (const [i, part] of parts.entries()) {
    if (part.continues) {
      const last = rows.at(-1);
      if (!last) throw Error('近场没有上一场，不能续场，请从新场开始');
      last.text += gap(last.text) + part.text;
      last.sourceSha256 = digest([last.sourceSha256, source, i]);
    } else {
      rows.push({ id: digest([version, source, i]), version, sourceSha256: source, text: part.text });
    }
  }
}

// A separator belongs to neither scene. In particular a prior scene without a
// final newline keeps exactly the same byte length and hash after a later append.
function pack(prefix, rows, sealed) {
  let offset = bytes(prefix), previous = prefix;
  const chunks = [prefix], entries = [];
  for (const [i, { id, version, sourceSha256, text }] of rows.entries()) {
    const separator = gap(previous);
    const start = offset + separator.length, end = start + bytes(text);
    const status = sealed ? 'sealed' : i === rows.length - 1 ? 'open' : 'closed';
    entries.push({ id, version, sourceSha256, start, end, sha256: hash(text), status });
    chunks.push(separator, text);
    offset = end;
    previous = text;
  }
  return { text: chunks.join(''), entries };
}

function rotate(rows, head, changedFrom) {
  let size = bytes(head), count = 0;
  for (const [i, row] of rows.entries()) {
    const length = bytes(row.text);
    // Check the complete extended scene before moving any prefix, even if a later
    // heading closes it in this batch. Untouched old blocks can still rotate intact.
    if (i >= changedFrom && length + bytes(head) > hardLimit) {
      throw Error('单场超过 10,000 B，存量和续场整块受保护。仅真正换场才用「## 新场｜」，否则请先在桌面按整场轮转');
    }
    size += length + (i ? gap(rows[i - 1].text).length : 0);
  }
  while (size >= rotateAt && count + 1 < rows.length) {
    const row = rows[count++];
    size -= bytes(row.text) + gap(row.text).length;
  }
  return count;
}

// Compute the shortest closed prefix independently of the current INDEX. A new
// volume has no inherited prefix, just like an INDEX created for the first time.
function packIndex(index, closed) {
  const append = pack(index ?? introduction, closed, true);
  const turned = closed.length > 0 && !!index && bytes(append.text) > volumeLimit;
  const volume = turned ? pack(introduction, closed, true) : append;
  if (bytes(volume.text) > fileLimit(indexKey)) throw Error('编年史新卷超过 256 KiB，请先在桌面整理');
  const prefix = turned ? undefined : index;
  const indexPrefix = { bytes: bytes(prefix ?? ''), sha256: prefix === undefined ? null : hash(prefix) };
  return { ...volume, indexPrefix, turned };
}

function composeScenes({ baseFiles, candidateFiles, coveredRange, baseSceneMap, frozenIndexes = [] }) {
  const previous = versionOf(baseFiles), version = versionOf(candidateFiles);
  if (version <= previous) throw Error('近场增量版本必须递增');
  const source = batchSource(coveredRange);
  const rows = initialRows(baseFiles, previous, baseSceneMap);
  if (source === baseSceneMap?.batchSha256 || [...rows, ...(baseSceneMap?.moved ?? [])].some(row => row.sourceSha256 === source)) {
    throw Error('本批来源与已存场次重复');
  }
  const index = baseFiles[indexKey];
  if (index !== candidateFiles[indexKey]) throw Error('编年史只读，须由网关按整场追加');
  const prefix = checkedText(index ?? '', indexKey);
  const { head, parts } = parseDelta(checkedText(candidateFiles[nearKey], nearKey), version,
    { frozenIndexes, index: prefix, nearRows: rows });
  const changedFrom = rows.length - (parts[0].continues ? 1 : 0);
  appendParts(rows, parts, version, source);
  const moved = rotate(rows, head, changedFrom);
  const near = pack(head, rows.slice(moved), false);
  const volume = packIndex(index, rows.slice(0, moved));
  const files = Object.fromEntries(layeredKeys.filter(k => Object.hasOwn(candidateFiles, k)).map(k => [k, candidateFiles[k]]));
  files[nearKey] = near.text;
  if (moved) files[indexKey] = volume.text;
  const sceneMap = { schemaVersion: 1, storyVersion: version, batchSha256: source, nearSha256: hash(near.text),
    indexPrefix: volume.indexPrefix,
    near: near.entries, moved: volume.entries };
  sceneMap.sha256 = digest(sceneMap);
  validateSceneMap(files, sceneMap);
  return { files, sceneMap, moved, turned: volume.turned, nearBytes: bytes(near.text) };
}

function requireMap(ok) {
  if (!ok) throw Error('场次清单与存档不一致，请先在桌面核对');
}

function checkRows(raw, cursor, rows, sealed, version, ids) {
  for (const [i, row] of rows.entries()) {
    const status = sealed ? 'sealed' : i === rows.length - 1 ? 'open' : 'closed';
    requireMap(row?.status === status && isHash(row.id) && !ids.has(row.id) && isHash(row.sourceSha256) &&
      isVersion(row.version) && row.version <= version && Object.keys(row).length === 7);
    ids.add(row.id);
    if (cursor > 0 && raw[cursor - 1] !== 10) requireMap(raw[cursor++] === 10);
    requireMap(row.start === cursor && Number.isSafeInteger(row.end) && row.end > cursor && row.end <= raw.length);
    const block = raw.subarray(cursor, row.end);
    requireMap(hash(block) === row.sha256 && block.toString('utf8').trim() && Buffer.from(block.toString('utf8')).equals(block));
    cursor = row.end;
  }
  requireMap(cursor === raw.length);
}

// Only an absent map denotes a legacy snapshot. Never downgrade a damaged map.
function validateSceneMap(files, map) {
  if (map === undefined) return;
  requireMap(map?.schemaVersion === 1 && Object.keys(map).length === 8 && isVersion(map.storyVersion) &&
    isHash(map.batchSha256) && Array.isArray(map.near) && map.near.length && Array.isArray(map.moved));
  const { sha256, ...contents } = map;
  requireMap(digest(contents) === sha256);
  const prefix = map.indexPrefix;
  requireMap(isVersion(prefix?.bytes) && Object.keys(prefix).length === 2);
  let near, index, version;
  try {
    version = versionOf(files);
    near = checkedText(files[nearKey], nearKey);
    index = checkedText(files[indexKey] ?? '', indexKey);
    requireMap(nearVersion(near) === version);
  } catch { requireMap(false); }
  const match = header.exec(near), raw = Buffer.from(index);
  requireMap(version === map.storyVersion && match && Number(match[1]) === version &&
    bytes(near) <= hardLimit && map.nearSha256 === hash(near) && prefix.bytes <= raw.length);
  requireMap((files[indexKey] !== undefined) === (prefix.sha256 !== null || map.moved.length > 0));
  requireMap(prefix.sha256 === null ? prefix.bytes === 0 : hash(raw.subarray(0, prefix.bytes)) === prefix.sha256);
  const ids = new Set();
  const created = prefix.sha256 === null && map.moved.length > 0;
  if (created) requireMap(index.startsWith(introduction));
  checkRows(raw, created ? bytes(introduction) : prefix.bytes, map.moved, true, version, ids);
  checkRows(Buffer.from(near), bytes(match[0]), map.near, false, version, ids);
}

function assertSceneCorrection(baseFiles, candidateFiles, baseSceneMap) {
  if (baseFiles[indexKey] !== candidateFiles[indexKey]) throw Error('补正不能改写编年史');
  const version = versionOf(baseFiles);
  if (versionOf(candidateFiles) !== version) throw Error('无新增剧情时，补正不能变更版本');
  if (baseSceneMap !== undefined) {
    validateSceneMap(baseFiles, baseSceneMap);
    if (baseFiles[nearKey] !== candidateFiles[nearKey]) throw Error('补正不能改写已托管的近场');
    return;
  }
  const before = checkedText(baseFiles[nearKey], nearKey), after = checkedText(candidateFiles[nearKey], nearKey);
  if (!after.startsWith(before)) throw Error('补正必须逐字节保留旧近场原文');
  const addition = after.slice(before.length);
  if (metadata.test(addition) || /^[ \t]*#|(?:新场|续场)[ \t]*[|｜]/mu.test(addition)) {
    throw Error('补正只能追加普通文字，不能夹带场次、版本头或元数据');
  }
  const n = nearVersion(after);
  if (n !== undefined && n !== version) throw Error('补正的近场版本不一致');
}

module.exports = { introduction, composeScenes, validateSceneMap, assertSceneCorrection };
