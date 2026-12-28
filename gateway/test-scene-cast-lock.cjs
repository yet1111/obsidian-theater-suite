'use strict';
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomBytes} = require('node:crypto');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const config = {projectId:'book_demo', sessionId:'app_demo', msgId:'msg_1', heroineName:'许清', playerName:'林舟'};
const member = (name, refFile = name + '_01.png', role = 'supporting') => ({name, role, refFile});
const first = member('陈小冬');
const second = member('宋飞燕');
let image, director, root, dir, gallery;

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cast-suite-')));
  process.env.AGY_STATE_DIR = root;
  const store = await import('./rp-core/theater_store.mjs');
  image = await import('./rp-core/image_engine.mjs');
  director = await import('./rp-core/scene_director.mjs');
  dir = path.join(root,'book');
  gallery = path.join(dir,'人设图');
  fs.mkdirSync(gallery,{recursive:true});
  store.setConfiguredDataDir(path.join(root,'data'));
  Object.assign(config, {
    projectDir:dir, forbiddenProjectRoots:[{path:dir}],
    sharedPrefs:{heroineAvatar:'许清_02.png', playerAvatar:'林舟_01.png', imageLabels:{'img_9.png':'方晓'}},
  });
  for (const file of ['许清_01.png','许清_02.png','林舟_01.png',first.refFile, second.refFile,
      '周青_01.png','周星_02.png','双人_合影.png','img_9.png']) fs.writeFileSync(path.join(gallery,file),png);
  fs.symlinkSync(path.join(gallery, first.refFile), path.join(gallery,'跳转.png'));
  fs.writeFileSync(path.join(gallery,'坏图.png'), 'not-a-png');
  fs.writeFileSync(path.join(gallery,'假图.png'), 'GIF89a-not-a-png');
});
after(() => { if (root) fs.rmSync(root,{recursive:true,force:true}); });

async function capture(options) {
  const req = {};
  const result = await image.generateSceneImageAsync({...config, targetText:'灯亮了。', ...options}, {
    relayConfig:{baseUrl:'https://example.invalid', model:'fake', apiKey:randomBytes(12).toString('hex')},
    directSceneImpl:async input => {
      req.guide = director.buildVisualDirectorPrompt(input);
      return {ok:true,brief:{heroineOutfitAndHair:'sweater',playerOutfitAndHair:'shirt',otherCharacters:'others'}};
    },
    fetchImpl:async (url, init) => {
      req.url = url;
      const form = init.body;
      req.files = typeof form === 'string' ? [] : form.getAll('image[]').map(it => it.name);
      req.prompt = typeof form === 'string' ? JSON.parse(form).prompt : form.get('prompt');
      return Response.json({data:[{b64_json:png.toString('base64')}]});
    },
  });
  return {...req,...result};
}

test('specific solo and player-only shots send only the chosen identity across both prompts', async () => {
  for (const who of [first,member('林舟','林舟_01.png','player')]) {
    const r = await capture({subjects:[who],castMode:'manual',framing:'heroine'});
    assert.equal(r.ok,true,r.error);
    assert.deepEqual(r.files,[who.refFile]);
    assert.ok(r.guide.includes(who.name));
    assert.match(r.prompt,new RegExp('Reference image 1 is '+who.name));
    assert.doesNotMatch(r.guide+r.prompt,/许清|ZERO male presence|female lead/);
    assert.deepEqual(r.scene.subjects,[who]);
  }
});

test('two supporting leads and up to four people follow the chosen order, text-only people do not shift refs', async () => {
  const guests = [second,first,member('路人甲',''),member('方晓','img_9.png')];
  for (const count of [2,3,4]) {
    const subjects = guests.slice(0,count);
    const r = await capture({subjects,castMode:'manual'});
    assert.equal(r.ok,true,r.error);
    assert.deepEqual(r.files,subjects.map(s => s.refFile).filter(Boolean));
    assert.doesNotMatch(r.prompt+r.guide,/许清|林舟/);
    assert.match(r.prompt,/Reference image 1 is 宋飞燕/);
    assert.match(r.prompt,/Reference image 2 is 陈小冬/);
    if (count === 4) assert.match(r.prompt,/Reference image 3 is 方晓/);
    assert.match(r.prompt,/ANTI-CLONING/);
  }
});

test('text-only guests never inherit the single reference or the default player from dialogue history', async () => {
  const guest = member('谭秋','');
  const result = await capture({
    subjects:[guest,first],
    recentMessages:[{role:'user',text:'门关好了。'}],
    castMode:'manual',
  });
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(result.files,[first.refFile]);
  assert.match(result.prompt,/Reference image 1 is 陈小冬/);
  assert.match(result.prompt,/ANTI-CLONING/);
  assert.doesNotMatch(result.prompt + result.guide,/许清|林舟|Reference image 2/);
  const none = await capture({subjects:[guest,member('蓝月','')],castMode:'manual'});
  assert.equal(none.ok,true,none.error);
  assert.deepEqual(none.files,[]);
  assert.doesNotMatch(none.prompt,/Reference image/);
  assert.match(none.prompt,/ANTI-CLONING/);
});

test('empty shot never sends portraits, including residual selections',async () => {
  const r = await capture({framing:'scenery',subjects:[first,second]});
  assert.equal(r.ok,true,r.error);
  assert.deepEqual(r.files,[]);
  assert.doesNotMatch(r.prompt,/Reference image|陈小冬|许清/);
});

test('bad, ambiguous and out-of-book portrait paths fail before director or relay', async () => {
  for (const file of ['跳转.png','坏图.png','假图.png','双人_合影.png','../other.png','消失_01.png','scene:sc_abcd_1234']) {
    const r = await capture({framing:'heroine',castMode:'manual',subjects:[member('坏图',file)]});
    assert.equal(r.ok,false,file);
    assert.equal(r.guide,undefined);
    assert.equal(r.url,undefined);
  }
});

test('note overrides passage, departure, quoted mention, phone and past history do not add faces', async () => {
  const r = await capture({framing:'heroine',customNote:'只拍宋飞燕',targetText:'陈小冬和周青坐下。'});
  assert.deepEqual(r.files,[second.refFile]);
  for (const customNote of ['只拍“宋飞燕”', '只拍‘宋飞燕’', '特写「宋飞燕」']) {
    const named = await capture({framing:'heroine',customNote,targetText:'陈小冬走进来。'});
    assert.deepEqual(named.files,[second.refFile]);
  }
  const group = await capture({targetText:'周青走了。陈小冬笑道：“许清明天来吗？”宋飞燕发来微信。',
    recentMessages:[{role:'assistant',text:'周星敲门。'}]});
  assert.deepEqual(group.files,[first.refFile]);
  const ambiguous = await capture({targetText:'周姐点头。'});
  assert.equal(ambiguous.ok,false);
  assert.match(ambiguous.error,/确认|选择/);
  assert.equal(ambiguous.url,undefined);
});

test('active portraits and safe scene references work, legacy request retains defaults', async () => {
  const old = await capture({});
  assert.equal(old.ok,true,old.error);
  assert.deepEqual(old.files,['许清_02.png','林舟_01.png']);
  const who = member('许清','许清_02.png','heroine');
  const solo = await capture({framing:'heroine',subjects:[who],castMode:'manual'});
  const refFile = 'scene:' + solo.scene.id;
  const newer = await capture({framing:'heroine',sharedPrefs:{heroineAvatar:refFile}});
  assert.equal(newer.ok,true,newer.error);
  assert.deepEqual(newer.files,[solo.scene.filename]);
});

test('an explicit non-story turn cannot silently become a scene', () => {
  for (const mark of [{isOoc:true},{kind:'save'},{tombstone:true},{saveSummary:'已归档'}]) {
    const result = image.resolveTargetMessageForScene({messages:[{...mark,id:'ooc',text:'ignore'}]},'ooc');
    assert.ok(result.notFoundError);
  }
});

test('truncated headers and a different name in the same role cannot reach either caller', async () => {
  fs.writeFileSync(path.join(gallery,'截断.png'),png.subarray(0,28));
  const invalid = [member('截断','截断.png'), member('假图','假图.png'), member('坏图','坏图.png'),
    member('陈小冬','许清_02.png','heroine'), member('郑清','林舟_01.png','player')];
  for (const subject of invalid) {
    const r = await capture({subjects:[subject],castMode:'manual',framing:'heroine'});
    assert.equal(r.ok,false,subject.name);
    assert.equal(r.url,undefined);
    assert.equal(r.guide,undefined);
  }
});

test('negative instructions and phone calls do not request the other person', async () => {
  for (const options of [
    {customNote:'不要拍宋飞燕',targetText:'陈小冬和宋飞燕等车。'},
    {targetText:'陈小冬低头。电话里，宋飞燕笑道：“好。”'},
    {targetText:'宋飞燕走进来，陈小冬坐下，宋飞燕离开。'},
    {targetText:'陈小冬谈起宋飞燕。'},
    {targetText:'陈小冬坐在桌边，想起了宋飞燕。'},
    {targetText:'陈小冬点头，电话里传来宋飞燕的声音。'},
    {targetText:'周青和宋飞燕都已经离开，陈小冬推开门。'},
    {targetText:'陈小冬给宋飞燕打了个电话。'},
    {targetText:'陈小冬拿起手机，微信里的宋飞燕笑了。'},
  ]) {
    const r = await capture(options);
    assert.equal(r.ok,true,r.error);
    assert.deepEqual(r.files,[first.refFile]);
  }
  const quoted = await capture({targetText:'“宋飞燕呢？”'});
  assert.equal(quoted.ok,false);
  assert.equal(quoted.url,undefined);
});

test('new books use a real solo portrait, both entry points follow the chosen lead and player', async () => {
  const loader = await import('./rp-core/rp_loader.mjs');
  const store = await import('./rp-core/theater_store.mjs');
  const {sceneOptions} = require('./services/scene-bridge.cjs');
  const project = {id:'book_choices',name:'晚风 · 许清',path:dir};
  const th = () => loader.loadTheaterState(project,'',null,{trustedSessions:{},state:root});
  assert.equal(loader.classifyPortrait('许清_01.png').group,'许清');
  assert.equal(loader.classifyPortrait('合影_落日.png').group,'双人合影');
  assert.equal(th().heroineAvatar?.filename,'许清_01.png');
  store.updateProjectSharedPrefs(project.id,{heroineAvatar:'许清_02.png',playerAvatar:'林舟_01.png'},
    ['许清_02.png','林舟_01.png'],[dir]);
  const snapshot = loader.loadProjectSnapshot(project,'',null,{});
  for (const entry of [th(), snapshot]) {
    assert.equal(entry.heroineName,'许清');
    assert.equal(entry.playerName,'林舟');
    const options = sceneOptions(image,{},entry,dir,null);
    const r = await capture({...options,projectTitle:project.name,heroineName:entry.heroineName,playerName:entry.playerName});
    assert.equal(r.ok,true,r.error);
    assert.deepEqual(r.files,['许清_02.png','林舟_01.png']);
  }
});

test('book prefixes do not turn the book name into the selected lead or player', async () => {
  const loader = await import('./rp-core/rp_loader.mjs');
  const store = await import('./rp-core/theater_store.mjs');
  const project = {id:'book_prefix',name:'晚风 · 许清',path:path.join(root,'prefixed')};
  const folder = path.join(project.path,'人设图');
  fs.mkdirSync(folder,{recursive:true});
  const files = ['晚风_许清_01.png','晚风_林舟_01.png'];
  for (const file of files) fs.writeFileSync(path.join(folder,file),png);
  store.updateProjectSharedPrefs(project.id, {heroineAvatar:files[0],playerAvatar:files[1]}, files, [project.path]);
  const live = loader.loadTheaterState(project,'',null,{trustedSessions:{},state:root});
  const snapshot = loader.loadProjectSnapshot(project,'',null,{});
  for (const entry of [live, snapshot]) {
    assert.equal(entry.heroineName,'许清');
    assert.equal(entry.playerName,'林舟');
    const {sceneOptions} = require('./services/scene-bridge.cjs');
    const opts = sceneOptions(image,{},entry,project.path,null);
    const result = await capture({...opts,projectId:project.id,projectTitle:project.name,forbiddenProjectRoots:[project]});
    assert.equal(result.ok,true,result.error);
    assert.deepEqual(result.files,files);
  }
});

test('a chosen solo still keeps its identity even without a name in the book title', async () => {
  const loader = await import('./rp-core/rp_loader.mjs');
  const store = await import('./rp-core/theater_store.mjs');
  const project = {id:'book_solo_identity',name:'晚风',path:dir};
  const solo = await capture({projectId:project.id,subjects:[member('许清','许清_02.png','heroine')],
    framing:'heroine',castMode:'manual'});
  assert.equal(solo.ok,true,solo.error);
  const file = 'scene:' + solo.scene.id;
  store.updateProjectSharedPrefs(project.id,{heroineAvatar:file},[file],[dir]);
  const live = loader.loadTheaterState(project,'',null,{trustedSessions:{},state:root});
  const snapshot = loader.loadProjectSnapshot(project,'',null,{});
  for (const entry of [live, snapshot]) {
    assert.equal(entry.sharedPrefs.heroineAvatar,file);
    assert.equal(entry.heroineName,'许清');
  }
});

test('ordinary dialogue and decorative quotes keep the legacy defaults without admitting named mentions', async () => {
  for (const opts of [
    {targetText:'“今晚别加班了。”她把茶杯推过来。'},
    {targetText:'“你饿了吗？”她把茶杯推过来。'},
    {customNote:'窗外霓虹写着「深夜食堂」'},
  ]) {
    const result = await capture(opts);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.files, ['许清_02.png', '林舟_01.png']);
  }
  for (const targetText of ['“许清呢？”', '她问：“林舟还没来？”', '“许姐还没来。”']) {
    const result = await capture({targetText});
    assert.equal(result.ok, false);
    assert.equal(result.url, undefined);
  }
});

test('the viewpoint does not take a solo portrait or the first reference away from a named character', async () => {
  for (const [targetText, expected] of [
    ['许清看了你一眼。','许清_02.png'], ['她看着你笑了。','许清_02.png'], ['你推开门，看见陈小冬。',first.refFile],
  ]) {
    const result = await capture({targetText, framing:'heroine'});
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.files, [expected]);
  }
  const group = await capture({targetText:'你推开门，看见陈小冬和宋飞燕。'});
  assert.deepEqual(group.files, [first.refFile, second.refFile, '林舟_01.png']);
  assert.match(group.prompt, /Reference image 1 is 陈小冬/);
  assert.match(group.guide, /in this order: 陈小冬, 宋飞燕, 林舟/);
  const named = await capture({targetText:'林舟和陈小冬等车。'});
  assert.deepEqual(named.files, ['林舟_01.png', first.refFile]);
  const explicit = await capture({customNote:'你和陈小冬同框'});
  assert.deepEqual(explicit.files, ['林舟_01.png', first.refFile]);
  for (const who of ['我', '你', '玩家', '林舟']) {
    const result = await capture({framing:'heroine', customNote:'只拍' + who, targetText:'许清起身。'});
    assert.deepEqual(result.files, ['林舟_01.png']);
  }
  const departed = await capture({targetText:'你和宋飞燕离开。陈小冬坐下。'});
  assert.deepEqual(departed.files, [first.refFile]);
});

async function assertDefaultDuo(targetText) {
  const {planSceneCast} = await import('./rp-core/scene_cast.mjs');
  const duo = planSceneCast({heroineName:'许清', playerName:'林舟', framing:'duo', targetText});
  assert.deepEqual(duo.subjects.map(s => s.name), ['许清', '林舟'], targetText);
  // 桌面和旧客户端未传名单时沿用双主角，图库含配角也不能只发玩家。
  const result = await capture({targetText});
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.files, ['许清_02.png', '林舟_01.png'], targetText);
  assert.deepEqual(result.scene.subjects.map(s => s.name), ['许清', '林舟']);
  assert.match(result.guide, /in this order: 许清, 林舟/);
  assert.match(result.prompt, /Reference image 1 is 许清/);
  assert.match(result.prompt, /Reference image 2 is 林舟/);
}

test('unnamed viewpoint keeps both leads in the default duo', async () => {
  for (const text of ['她把热茶推给你，笑着点了点头。', '她看着你笑了。', '你低头，她又看了你一眼。']) {
    await assertDefaultDuo(text);
  }
});

test('possessives and plurals are neutral in an unnamed duo', async () => {
  for (const text of ['她轻轻握住你的手。', '她抬头看着你的眼睛笑了。', '你们在窗边坐下。']) {
    await assertDefaultDuo(text);
  }
  const {planSceneCast} = await import('./rp-core/scene_cast.mjs');
  const unnamed = planSceneCast({heroineName:'她', playerName:'我', framing:'duo', targetText:'她的伞落在我们的座位上。'});
  assert.deepEqual(unnamed.subjects.map(s => s.name), ['她', '我']);
});

test('placeholder names are not a named cast and a possessive phone is not a remote speaker', async () => {
  const {planSceneCast} = await import('./rp-core/scene_cast.mjs');
  const input = {heroineName:'她', playerName:'我', framing:'duo'};
  for (const targetText of ['她看着你笑了。', '她轻轻握住你的手。']) {
    const result = planSceneCast({...input, targetText});
    assert.deepEqual(result.subjects.map(s => s.role), ['heroine','player'], targetText);
  }
  await assertDefaultDuo('你的电话响了。');
});

test('duo fallback respects names, explicit player choices and real exclusions', async () => {
  for (const [targetText, expected] of [
    ['你们先走吧，陈小冬留了下来。', [first.refFile]],
    ['陈小冬握着你的手。', [first.refFile]],
    ['你推开门，看见陈小冬。', [first.refFile, '林舟_01.png']],
    ['林舟独自走进来。', ['林舟_01.png']],
  ]) {
    const result = await capture({targetText});
    assert.deepEqual(result.files, expected, targetText);
  }
  for (const customNote of ['只拍我', '只拍你', '只拍玩家']) {
    const result = await capture({targetText:'她看着你笑了。', customNote});
    assert.deepEqual(result.files, ['林舟_01.png'], customNote);
  }
  const ordered = await capture({targetText:'她握着你的手。', customNote:'你和陈小冬同框'});
  assert.deepEqual(ordered.files, ['林舟_01.png', first.refFile]);
  for (const targetText of ['你问：“许清呢？”', '许清已经离开，你看向窗外。', '你低下头，许清发来微信。']) {
    const blocked = await capture({targetText});
    assert.equal(blocked.ok, false, targetText);
    assert.equal(blocked.guide, undefined);
    assert.equal(blocked.url, undefined);
  }
});

test('coordinated exclusions, mentions and call recipients do not sneak a second name into frame', async () => {
  const crowd = '周青、陈小冬和宋飞燕在等车。';
  for (const options of [
    {targetText:crowd, customNote:'只拍周青，不要拍陈小冬和宋飞燕'},
    {targetText:crowd, customNote:'不要拍陈小冬、宋飞燕'},
    {targetText:crowd, customNote:'别画「陈小冬」与「宋飞燕」'},
    {targetText:'周青谈起了陈小冬和宋飞燕。'},
    {targetText:'周青给陈小冬和宋飞燕打电话。'},
  ]) {
    const result = await capture(options);
    assert.deepEqual(result.files, ['周青_01.png']);
  }
  const here = await capture({targetText:'陈小冬提到宋飞燕和周青。宋飞燕来了，陈小冬走了。'});
  assert.deepEqual(here.files, [second.refFile]);
});

test('old stills without a cast must exist and have solo framing to count as avatars', async () => {
  for (const framing of ['duo','scenery','heroine']) {
    const legacy = await capture({projectDir:'', framing});
    assert.equal(legacy.ok, true, legacy.error);
    assert.equal(legacy.scene.subjects, undefined);
    const refFile = 'scene:' + legacy.scene.id;
    const sharedPrefs = {heroineAvatar:refFile};
    const auto = await capture({framing:'heroine',sharedPrefs});
    assert.equal(auto.ok, true, auto.error);
    assert.deepEqual(auto.files, [framing === 'heroine' ? legacy.scene.filename : '许清_01.png']);
    const manual = await capture({
      framing:'heroine',sharedPrefs,castMode:'manual',subjects:[member('许清',refFile,'heroine')],
    });
    assert.equal(manual.ok, framing === 'heroine');
    if (!manual.ok) assert.equal(manual.url, undefined);
  }
  const absent = await capture({framing:'heroine',sharedPrefs:{heroineAvatar:'scene:sc_zzzz_zzzz'}});
  assert.deepEqual(absent.files, ['许清_01.png']);
});

test('changing display avatars cannot rename the lead named by the book or the native player', async () => {
  const loader = await import('./rp-core/rp_loader.mjs');
  const store = await import('./rp-core/theater_store.mjs');
  const {sceneOptions} = require('./services/scene-bridge.cjs');
  const project = {id:'book_roles', name:'晚风 · 许清', path:path.join(root,'stable-roles')};
  const folder = path.join(project.path,'人设图');
  fs.mkdirSync(folder, {recursive:true});
  const files = ['许清_01.png','顾言_01.png',first.refFile,second.refFile];
  for (const file of files) fs.writeFileSync(path.join(folder,file),png);
  fs.writeFileSync(path.join(project.path,'顾言_人设.md'),'');
  store.updateProjectSharedPrefs(project.id,{heroineAvatar:first.refFile,playerAvatar:second.refFile},files,[project.path]);
  const entries = [
    loader.loadTheaterState(project,'',null,{trustedSessions:{},state:root}),
    loader.loadProjectSnapshot(project,'',null,{}),
  ];
  for (const entry of entries) {
    assert.equal(entry.heroineName, '许清');
    assert.equal(entry.playerName, '顾言');
    assert.equal(entry.sharedPrefs.heroineAvatar, first.refFile);
    assert.equal(entry.sharedPrefs.playerAvatar, second.refFile);
    const opts = sceneOptions(image,{},entry,project.path,null);
    const result = await capture({...opts,projectId:project.id,projectTitle:project.name,forbiddenProjectRoots:[project],
      heroineName:entry.heroineName,playerName:entry.playerName});
    assert.deepEqual(result.files, files.slice(0,2));
  }
});

test('source chapter and selected cast survive the scene index and a preference change', async () => {
  const selected = member('许清','许清_02.png','heroine');
  const solo = await capture({subjects:[selected],castMode:'manual',framing:'heroine'});
  const refFile = 'scene:' + solo.scene.id;
  const person = member('许清',refFile,'heroine');
  const original = await capture({sharedPrefs:{heroineAvatar:refFile},subjects:[person,second],castMode:'manual',
    style:'film',aspect:'portrait',customNote:'窗边',targetText:'晚风吹动窗帘。'});
  assert.equal(original.ok,true,original.error);
  const scenes = image.listProjectScenes(config.projectId,config.forbiddenProjectRoots).scenes;
  const old = scenes.find(s => s.id === original.scene.id);
  const {sceneOptions} = require('./services/scene-bridge.cjs');
  const options = sceneOptions(image,{customNote:'残留笔记',style:'cinematic'},config,dir,old);
  assert.equal(old.sessionId,config.sessionId);
  assert.equal(old.msgId,config.msgId);
  assert.equal(options.customNote,'窗边');
  assert.equal(options.style,'film');
  assert.equal(options.aspect,'portrait');
  assert.deepEqual(options.subjects,[person,second]);
  const redraw = await capture(options);
  assert.equal(redraw.ok,true,redraw.error);
  assert.deepEqual(redraw.files,[solo.scene.filename,second.refFile]);
  const groupFile = 'scene:' + original.scene.id;
  const group = await capture({sharedPrefs:{heroineAvatar:groupFile},subjects:[member('许清',groupFile,'heroine')]});
  assert.equal(group.ok,false);
  assert.equal(group.guide,undefined);
});
