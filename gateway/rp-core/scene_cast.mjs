import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, sep } from 'node:path';

const MAX_BYTES = 12 * 1024 * 1024;
const excluded = /剧照|封面|背景|双人|合影|合照|多人|群像|壁纸|风景|空镜|全家福/;
const generic = /^(?:其他|角色|头像|立绘|人设|主角|女主|男主|玩家|全身|半身|场景|图库|插图|合集|相册|人物|女主头像|玩家头像|角色立绘|全身照|半身照|人设图|男主头像|人物立绘|角色头像|单人|单人照|定妆照)$/;
const cleanName = value => typeof value === 'string' && /^[\p{L}\p{N}· ._-]{1,32}$/u.test(value.trim()) ? value.trim() : '';
const fileName = value => (typeof value === 'string' ? value : value?.filename) || '';
const named = value => /^[\p{Script=Han}]{2,4}$/u.test(value) && !generic.test(value) && !excluded.test(value);

export function portraitName(file, label = '', title = '') {
  const stem = file.replace(/\.[^.]+$/, '');
  if (excluded.test(stem) || excluded.test(label)) return '';
  const parts = stem.split(/[_\-·\s]+/).filter(Boolean);
  const book = String(title || '').split(/[·－]/)[0].trim();
  if (parts.length > 1 && book === parts[0] && named(parts[1])) parts.shift();
  if (named(parts[0]) && book !== parts[0]) return parts[0];
  const owner = String(label).trim().split(/[_\-·\s]+/)[0];
  return named(owner) && book !== owner ? owner : '';
}

// Resolve leaf names only, inside this book and without following directory or portrait links.
function galleryFiles({projectDir,sharedPrefs,projectTitle}) {
  const files = new Map();
  if (!projectDir) return files;
  const root = realpathSync(projectDir);
  for (const sub of ['人设图','images']) {
    const dir = join(root,sub);
    if (!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory() || realpathSync(dir) !== dir) continue;
    for (const file of readdirSync(dir).sort()) {
      const label = sharedPrefs?.imageLabels?.[file] || '';
      if (files.has(file) || !/^[^./\\][^/\\]*\.(png|jpe?g|webp)$/i.test(file) || excluded.test(file + label)) continue;
      const path = join(dir,file);
      const st = lstatSync(path,{throwIfNoEntry:false});
      if (!st?.isFile() || st.size < 1 || st.size > MAX_BYTES || !realpathSync(path).startsWith(dir+sep)) continue;
      files.set(file,{name:portraitName(file,label,projectTitle),path,dev:st.dev,ino:st.ino});
    }
  }
  return files;
}

function fileForScene(input, filename) {
  const scene = input.resolveScene?.(filename);
  if (!scene?.path) return null;
  if (scene.subjects == null) {
    if (scene.framing !== 'heroine') return null;
  } else if (!Array.isArray(scene.subjects) || scene.subjects.length !== 1 || !cleanName(scene.subjects[0]?.name)) {
    return null;
  }
  const info = lstatSync(scene.path, { throwIfNoEntry: false });
  if (!info?.isFile()) return null;
  return { name: scene.subjects?.[0]?.name || '', path: scene.path, dev: info.dev, ino: info.ino };
}

function catalog(input) {
  const files = galleryFiles(input);
  const people = new Map();
  for (const role of ['heroine', 'player']) {
    const chosen = fileName(input.sharedPrefs?.[role + 'Avatar']) || fileName(input[role + 'Avatar']);
    const filename = chosen || basename(input[role + 'RefPath'] || '');
    const scene = filename.startsWith('scene:') ? fileForScene(input, filename) : null;
    const file = scene || files.get(filename);
    const declared = cleanName(input[role + 'Name']);
    const owner = file?.name;
    const name = (!declared || /^(她|他|我|你)$/.test(declared)) && owner
      ? owner : declared || (role === 'player' ? '我' : '她');
    const match = file && !file.slot && (!owner || owner === name);
    if (match) files.set(filename, { ...file, name, slot: role });
    if (!people.has(name)) people.set(name, { role, name, refFile: match ? filename : '' });
  }
  for (const [refFile,{name,slot}] of files) {
    if (!name || slot) continue;
    const existing = people.get(name);
    if (!existing?.refFile) people.set(name,{role:existing?.role || 'supporting',name,refFile});
  }
  for (const actor of Array.isArray(input.moment?.cast) ? input.moment.cast : []) {
    const name = cleanName(actor?.name);
    if (name && !people.has(name)) people.set(name,{name,role:'supporting',refFile:''});
  }
  return {files,people};
}

const speech = /“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|\x60[^\x60]*(?:\x60|$)/g;
const naming = /(?:拍|画|特写|选|让|去掉|排除|和|与|、|人物[：:]?)$/;
const mentioned = /(?:提到|提起|谈起|聊起|聊到|说起|听说|想起|谈到|问起|转述|来自|接到|致电|打给|联系|电话里|微信[上里]|手机里|电话那头|屏幕里)(?:的|了|过|传来了?|响起了?|显示)?$/;
const remoteContact = /^(?:的)?(?:微信|电话|消息|来电|语音|短信|照片|发来|打来|打电话来|在电话|在微信|在手机里|呢[?？])/;
const recipient = /^(?:打(?:了个?|个)?电话|通话|视频聊天|发(?:了条?|条)?(?:微信|短信|消息))/;

function nameGroups(text, pattern) {
  const groups = [];
  let previousEnd = 0;
  for (const match of text.matchAll(new RegExp(pattern, 'gu'))) {
    const separator = text.slice(previousEnd, match.index).trim();
    if (!groups.length || !/^(?:和|与|、|跟|及|还有)$/.test(separator)) groups.push([]);
    groups.at(-1).push(match);
    previousEnd = match.index + match[0].length;
  }
  return groups;
}

const personalPronoun = /^[你我他她]$/;

function isSingleCharacterModifier(alias, suffix) {
  return alias.length === 1 && /^(?:的|们)/.test(suffix);
}

function directMatches(text, people, explicit, framing = 'duo') {
  const aliases = new Map();
  for (const {name, role} of people.values()) {
    const forms = [name];
    if (name.length === 3) forms.push(name.slice(1));
    if (named(name)) forms.push(...['小','老','阿'].map(p => p+name[0]), ...['哥','姐','总','经理','老师'].map(p => name[0]+p));
    if (role === 'player') forms.push('你','玩家',...(explicit ? ['我'] : []));
    for (const alias of forms) {
      if (!aliases.has(alias)) aliases.set(alias, new Set());
      aliases.get(alias).add(name);
    }
  }
  const forms = [...aliases.keys()].sort((a,b) => b.length-a.length).map(n => n.replaceAll('.', '\\.'));
  const pattern = new RegExp(forms.join('|'), 'u');
  const namesInQuotes = forms.filter(name => !personalPronoun.test(name));
  const quotedName = namesInQuotes.length ? new RegExp(namesInQuotes.join('|'), 'u') : null;
  const raw = String(text || '');
  let excludedOnly = false;
  const clean = raw.replace(speech, (part, start) => {
    const inner = part.slice(1).replace(/[”’」』"\x60]$/, '').trim();
    if (explicit && aliases.has(inner) &&
        (part === raw.trim() || naming.test(raw.slice(0, start).trimEnd()))) return inner;
    // 普通对白里的“你”和装饰引号本身都不能作为人物缺席的证据。
    if (quotedName?.test(inner)) excludedOnly = true;
    return ' ';
  });
  const picked = new Set();
  const uncertain = new Set();
  const omitted = new Set();
  let viewpoint = '';
  for (const group of nameGroups(clean, pattern)) {
    const first = group[0], last = group.at(-1);
    const before = clean.slice(Math.max(0, first.index - 16), first.index).replace(/[\s，,：:]+$/, '');
    const after = clean.slice(last.index + last[0].length).trimStart();
    const negative = /(?:不拍|不要拍?|不想拍|不要画|不画|不要让|排除|去掉|除去|别拍|别画|不带)$/.test(before);
    const gone = /^(?:都|一起|也)?(?:已经|已|刚才|刚刚|早就|刚)?(?:离开|走了|走远|出门了|离场|不在|请假|下班了|回家了)/.test(after);
    const remote = mentioned.test(before) || remoteContact.test(after);
    const calling = recipient.test(after);
    for (const match of group) {
      const alias = match[0];
      const names = people.has(alias) ? [alias] : [...aliases.get(alias)];
      if (negative || gone) {
        for (const name of names) {
          picked.delete(name);
          if (name === viewpoint) viewpoint = '';
          if (explicit) omitted.add(name);
        }
        excludedOnly = true;
        continue;
      }
      if (!explicit && match === last && isSingleCharacterModifier(alias, after)) {
        if (!personalPronoun.test(alias)) excludedOnly = true;
        continue;
      }
      if (remote || (calling && (match !== first || /(?:给|跟|和|与|向)$/.test(before)))) {
        excludedOnly = true;
        continue;
      }
      if (!explicit && alias === '你' && framing === 'heroine') continue;
      if (names.length > 1) uncertain.add(alias);
      else if (!omitted.has(names[0])) {
        if (!explicit && framing === 'duo' && personalPronoun.test(alias)) {
          if (alias === '你') viewpoint = names[0];
        } else picked.add(names[0]);
      }
    }
  }
  if (uncertain.size) throw new Error('称呼有歧义，请确认出镜人物：' + [...uncertain].join('、'));
  // 没有具名人物时沿用默认名单，不能把叙事视角当作唯一出镜者。
  if (picked.size && viewpoint) picked.add(viewpoint);
  return { picks: [...picked].map(n => people.get(n)), excludedOnly, omitted };
}

function suggested(input, people) {
  const note = directMatches(input.customNote, people, true);
  if (note.picks.length) return note;
  const story = directMatches(input.targetText, people, false, input.framing);
  return {
    picks: story.picks.filter(p => !note.omitted.has(p.name)),
    excludedOnly: note.excludedOnly || story.excludedOnly,
  };
}

function select(input,people) {
  const max = input.framing === 'heroine' ? 1 : 4;
  if (input.subjects != null || input.castMode === 'manual') {
    if (!Array.isArray(input.subjects) || !input.subjects.length || input.subjects.length > max) {
      throw new Error('请确认出镜人数，特写限一人，同框最多四人');
    }
    return input.subjects.map(s => {
      const name = cleanName(s?.name);
      if (!name || !['heroine','player','supporting'].includes(s?.role) ||
          (s.refFile != null && typeof s.refFile !== 'string')) throw new Error('出镜人物无效，请重新选择');
      return {role:s.role,name,refFile:s.refFile || ''};
    });
  }
  const hits = suggested(input, people);
  if (hits.picks.length > max) throw new Error('有多位可能的人物，请确认出镜名单');
  if (hits.picks.length) return hits.picks;
  if (hits.excludedOnly) throw new Error('未确认在场人物，请选择出镜角色或空镜');
  return [...people.values()].filter(p => p.role !== 'supporting').slice(0,max);
}

export function discoverSupportingPortraits(input = {}) {
  const {people,files} = catalog(input);
  const omitted = new Set(input.excludePaths || []);
  const limit = Math.min(2, Math.max(0, input.maxRefs ?? 2));
  const hits = suggested(input, people);
  return hits.picks.filter(s => s.role === 'supporting' && s.refFile)
    .map(({name,refFile}) => ({role:'supporting',name,path:files.get(refFile).path}))
    .filter(r => !omitted.has(r.path)).slice(0,limit);
}

export function planSceneCast(input) {
  if (input.framing === 'scenery') return {subjects:[],refs:[]};
  const {files,people} = catalog(input);
  const subjects = select(input,people);
  if (new Set(subjects.map(p => p.name)).size !== subjects.length) throw new Error('请勿重复选择同一人物');
  const refs = [];
  for (const s of subjects) {
    if (!s.refFile) continue;
    const file = files.get(s.refFile) || (s.refFile.startsWith('scene:') && fileForScene(input, s.refFile));
    const duplicate = file && refs.some(r => r.path === file.path || (r.dev === file.dev && r.ino === file.ino));
    if (!file || file.name !== s.name || (file.slot && file.slot !== s.role) || duplicate) {
      throw new Error('参考图不可用或与人物不符，请重新选择立绘');
    }
    refs.push({...file,...s,filename:basename(file.path)});
  }
  return {subjects,refs};
}

function validSize(width, height) {
  return width > 0 && height > 0 && width <= 16384 && height <= 16384 && width * height <= 64000000;
}

function validPng(bytes) {
  if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return false;
  let data = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(pos);
    const tag = bytes.toString('ascii', pos + 4, pos + 8);
    const end = pos + 8 + size;
    if (end + 4 > bytes.length) return false;
    if (pos === 8 && (tag !== 'IHDR' || size !== 13 ||
        !validSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20)))) return false;
    if (tag === 'IDAT' && size > 0) data = true;
    if (tag === 'IEND') return size === 0 && data;
    pos = end + 4;
  }
  return false;
}

function validJpeg(bytes) {
  let dimensions = false;
  for (let pos = 2; pos + 4 < bytes.length;) {
    if (bytes[pos++] !== 0xff) return false;
    while (bytes[pos] === 0xff) pos++;
    const marker = bytes[pos++];
    if (pos + 2 > bytes.length) return false;
    const size = bytes.readUInt16BE(pos);
    if (size < 2 || pos + size > bytes.length) return false;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      dimensions = size >= 8 && validSize(bytes.readUInt16BE(pos + 3), bytes.readUInt16BE(pos + 5));
    }
    if (marker === 0xda) return dimensions && bytes.indexOf(Buffer.from([0xff, 0xd9]), pos + size) > pos + size;
    pos += size;
  }
  return false;
}

function validWebp(bytes) {
  const total = bytes.readUInt32LE(4) + 8;
  if (total > bytes.length) return false;
  for (let pos = 12; pos + 8 <= total;) {
    const tag = bytes.toString('ascii', pos, pos + 4);
    const size = bytes.readUInt32LE(pos + 4);
    const data = pos + 8;
    if (data + size > total) return false;
    if (tag === 'VP8 ' && size > 10 && bytes.readUIntBE(data + 3, 3) === 0x9d012a) {
      return validSize(bytes.readUInt16LE(data + 6) & 0x3fff, bytes.readUInt16LE(data + 8) & 0x3fff);
    }
    if (tag === 'VP8L' && size > 5 && bytes[data] === 0x2f) {
      const bits = bytes.readUInt32LE(data + 1);
      return validSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    pos = data + size + (size & 1);
  }
  return false;
}

const formats = { 'image/png': validPng, 'image/jpeg': validJpeg, 'image/webp': validWebp };

export function readPortrait(ref,detectType,readOverride) {
  let bytes;
  if (readOverride) bytes = readOverride(ref.path);
  else {
    const fd = openSync(ref.path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_BYTES ||
          (ref.ino != null && (st.ino !== ref.ino || st.dev !== ref.dev))) throw new Error('立绘文件已变更，请重新选择');
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  const type = detectType(bytes);
  if (!type || bytes.length > MAX_BYTES || !formats[type.mime]?.(bytes)) {
    throw new Error('参考图已损坏或格式不支持，请使用 PNG、JPEG 或 WebP');
  }
  return {...ref,bytes,...type};
}
