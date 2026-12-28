'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

test('shared file reader rejects symlinks, size overflow, and escaping worldbook paths', () => {
  const safe = require('./storage/safe-fs.cjs');
  const lore = require('./services/worldbook-service.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-worldbook-'));
  try {
    const project = path.join(dir, 'project');
    const book = path.join(project, '世界书');
    fs.mkdirSync(book, {recursive:true});
    const realProject = fs.realpathSync(project);
    fs.writeFileSync(path.join(book, 'entry.md'), '中文设定');
    fs.writeFileSync(path.join(dir, 'outside.md'), 'outside');
    fs.symlinkSync(path.join(dir, 'outside.md'), path.join(book, 'escape.md'));
    fs.writeFileSync(path.join(book, 'index.json'), JSON.stringify({entries:[
      {id:'entry',file:'entry.md',title:'设定'}, {id:'escape',file:'escape.md'},
    ]}));
    assert.equal(safe.readBoundedFileNoFollow(path.join(book,'entry.md'),3).status,413);
    assert.equal(safe.readBoundedFileNoFollow(path.join(book,'escape.md'),100).status,403);
    assert.equal(safe.readBoundedFileNoFollow(book,100).status,403);
    assert.equal(safe.safeResolveInside(realProject,'../outside.md'),'');
    const entry = lore.readLocalLoreEntryFallback(realProject,'proj_test','entry');
    assert.equal(entry.content,'中文设定');
    assert.equal(entry.sizeBytes,Buffer.byteLength('中文设定'));
    assert.equal(lore.readLocalLoreEntryFallback(realProject,'proj_test','escape').status,403);
    assert.equal(lore.readWorldbookFile(fs.realpathSync(book),'escape.md',100).status,403);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('concurrent prepared turns reserve four slots before another request resumes', async () => {
  const { createChatTurnPrepare } = require('./services/chat-turn-prepare.cjs');
  const activeStreams = new Map();
  const sessions = new Map();
  const deps = {
    ...require('./services/app-limits.cjs'), ...require('./storage/safe-fs.cjs'),
    lifecycle:{shuttingDown:false}, activeStreams,
    sendJson:(res,status,payload)=>Object.assign(res,{status,payload}),
    findRpSidecar:async()=>({}),
    sanitizeDirectorNotes:()=>[],
    resolveProjectInfo:async()=>({project:{name:'test',path:'/test'}}),
    resolveCanonicalDir:x=>x,
    getAppSession:id=>sessions.get(id),
    upsertAppSession:session=>{sessions.set(session.id,session);return session;},
    parseRelayModelId:()=>null, isArchiveLikeOoc:()=>false,
    streamJobs:{createJob:()=>({taskId:'task_test'})},
  };
  const { prepareChatTurn } = createChatTurnPrepare(deps);
  const responses = Array.from({length:5},()=>({}));
  let admitted = 0;
  await Promise.all(responses.map(res=>prepareChatTurn({res,body:{project:'proj_test',message:'继续'}},turn=>{
    admitted++;
    activeStreams.set(turn.sessionId,{});
  })));
  assert.equal(admitted,4);
  assert.equal(activeStreams.size,4);
  assert.equal(responses.filter(res=>res.status===429).length,1);
});

test('shared scene loader, data directory, app scene selection and safe portraits', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-bridge-'));
  const oldHome = os.homedir;
  const oldData = process.env.RP_COMPANION_DATA_DIR;
  const oldCore = process.env.ZHIJIAN_RP_CORE_DIR;
  const preferredData = process.env.ZHIJIAN_RP_DATA_DIR;
  delete process.env.ZHIJIAN_RP_DATA_DIR;
  os.homedir = () => home;
  process.env.RP_COMPANION_DATA_DIR = path.join(home, 'data');
  try {
    const dir = path.join(home, 'rp-core');
    process.env.ZHIJIAN_RP_CORE_DIR = dir;
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, 'theater_store.mjs'), 'export let configured; export const setConfiguredDataDir = p => { configured = p; };');
    fs.writeFileSync(path.join(dir, 'rp_loader.mjs'), 'export const discoverProjects = () => [];');
    fs.writeFileSync(path.join(dir, 'suggest_engine.mjs'), 'export const marker = 1;');
    const realEngine = require('node:url').pathToFileURL(path.join(__dirname, 'rp-core/image_engine.mjs')).href;
    fs.writeFileSync(path.join(dir, 'image_engine.mjs'), `export let captured;
      export {resolveTargetMessageForScene} from ${JSON.stringify(realEngine)};
      export const normalizeSceneStyle = x => x;
      export const normalizeSceneFraming = x => x;
      export const normalizeSceneAspect = x => x;
      export const generateSceneImageAsync = async x => { captured=x; return {ok:true,scene:{id:'scene_test',usedRefs:['hero.png']},elapsedMs:3}; };
      export const saveImageRelayConfig = x => x;`);
    const bridge = require('./services/scene-bridge.cjs');
    const [a,b,all] = await Promise.all([bridge.loadSceneModules(),bridge.loadSceneModules(),bridge.loadRpModules()]);
    assert.equal(a,b);
    assert.equal(a.image,all.image);
    assert.equal(a.store,all.store);
    assert.equal(a.store.configured,process.env.RP_COMPANION_DATA_DIR);
    const project = path.join(fs.realpathSync(home),'project');
    fs.mkdirSync(path.join(project,'人设图'),{recursive:true});
    fs.writeFileSync(path.join(project,'人设图','hero.png'),'portrait');
    fs.writeFileSync(path.join(home,'outside.png'),'outside');
    fs.symlinkSync(path.join(home,'outside.png'),path.join(project,'人设图','escape.png'));
    const rp={project:{id:'proj_test',name:'novel',path:project},heroineName:'角色',sharedPrefs:{heroineAvatar:'hero.png',playerAvatar:'escape.png'},scenes:[{id:'old_scene',msgId:'reply_1',style:'old_style'}]};
    const app={id:'app_test',projectId:'proj_test',messages:[{id:'user_0',role:'user',text:'更早前换上针织开衫'},{id:'ooc_1',role:'user',isOoc:true,text:'场外'},{id:'user_1',role:'user',text:'前文'},{id:'reply_1',role:'assistant',text:'第一稿'},{id:'reply_2',role:'assistant',text:'最新稿'}]};
    const service=bridge.createSceneBridge({SAFE_ID_RE:/^[a-z_]+$/,getAppSession:()=>app,findRpSidecar:async()=>({}),resolveProjectInfo:async()=>rp,resolveCanonicalDir:x=>x,rewriteImageUrl:(p,f)=>p+'/'+f});
    const result=await service.generateAppScene({body:{sessionId:'app_test',regenerateOfSceneId:'old_scene'},current:null});
    assert.equal(result.status,200);
    assert.equal(result.payload.scene.fullUrl,'proj_test/scene:scene_test');
    assert.equal(a.image.captured.targetText,'第一稿');
    assert.equal(a.image.captured.prevText,'前文');
    assert.deepEqual(a.image.captured.recentMessages,[{role:'user',text:'更早前换上针织开衫'},{role:'user',text:'前文'}]);
    assert.equal(a.image.captured.enableVisualDirector,true);
    assert.equal(a.image.captured.style,'old_style');
    assert.equal(a.image.captured.projectDir,project);
    assert.equal(a.image.captured.sharedPrefs.heroineAvatar,'hero.png');
    assert.equal(a.image.captured.playerRefPath,undefined);
    const image = await import('./rp-core/scene_cast.mjs');
    assert.equal(image.planSceneCast(a.image.captured).refs.some(r => r.path.endsWith('escape.png')),false);
    const old = rp.scenes[0];
    old.sessionId='app_original';
    old.customNote='窗边';
    old.subjects=[{name:'陈小冬',role:'supporting',refFile:''}];
    const other = {...app,id:old.sessionId,messages:[{id:'reply_1',role:'assistant',text:'原章'}]};
    const retry = bridge.createSceneBridge({SAFE_ID_RE:/^[a-z_]+$/,getAppSession:id=>id===app.id?app:other,
      findRpSidecar:async()=>({}),resolveProjectInfo:async()=>rp,resolveCanonicalDir:x=>x,rewriteImageUrl:(p,f)=>p+'/'+f});
    await retry.generateAppScene({body:{sessionId:app.id,regenerateOfSceneId:old.id},current:null});
    assert.equal(a.image.captured.targetText,'原章');
    assert.equal(a.image.captured.customNote,'窗边');
    assert.deepEqual(a.image.captured.subjects,old.subjects);
    assert.equal((await retry.generateAppScene({body:{sessionId:app.id,project:'proj_other'}})).status,400);
    assert.equal(a.image.captured.variation,true);
    for (const msgId of ['missing', 'ooc_1']) {
      const missing = await service.generateAppScene({body:{sessionId:'app_test', msgId}});
      assert.equal(missing.status,400);
    }
    const absent = bridge.createSceneBridge({SAFE_ID_RE:/^[a-z_]+$/,getAppSession:id=>id===app.id?app:null,
      findRpSidecar:async()=>({}),resolveProjectInfo:async()=>rp,resolveCanonicalDir:x=>x});
    assert.equal((await absent.generateAppScene({body:{sessionId:app.id,regenerateOfSceneId:old.id}})).status,400);
    assert.equal(a.image.captured.targetText,'原章');
    const emptyRecapApp={id:'app_empty',projectId:'proj_test',messages:[],recapSnapshot:'她刚卸完妆换上燕麦色居家针织衫，小邓也在门外敲门。'};
    const recapService=bridge.createSceneBridge({SAFE_ID_RE:/^[a-z_]+$/,getAppSession:()=>emptyRecapApp,findRpSidecar:async()=>({}),resolveProjectInfo:async()=>rp,resolveCanonicalDir:x=>x,rewriteImageUrl:(p,f)=>p+'/'+f});
    const recapRes=await recapService.generateAppScene({body:{sessionId:'app_empty',msgId:'__recap__'},current:null});
    assert.equal(recapRes.status,200);
    assert.equal(a.image.captured.targetText,'她刚卸完妆换上燕麦色居家针织衫，小邓也在门外敲门。');
    assert.deepEqual(a.image.captured.recentMessages,[]);
    assert.equal(a.image.captured.projectDir,project);
    assert.equal(a.image.captured.subjects,undefined);
  } finally {
    os.homedir=oldHome;
    if (oldCore === undefined) delete process.env.ZHIJIAN_RP_CORE_DIR; else process.env.ZHIJIAN_RP_CORE_DIR = oldCore;
    if (preferredData === undefined) delete process.env.ZHIJIAN_RP_DATA_DIR; else process.env.ZHIJIAN_RP_DATA_DIR = preferredData;
    if(oldData===undefined)delete process.env.RP_COMPANION_DATA_DIR;else process.env.RP_COMPANION_DATA_DIR=oldData;
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('atomic session saves survive same-millisecond writes without tmp collision', () => {
  const { createAppSessionsStore } = require('./storage/app-sessions-store.cjs');
  const { createNetworkAuth } = require('./gateway/network-auth.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-same-ms-'));
  const realNow = Date.now;
  Date.now = () => 1760000000000;
  try {
    const store = createAppSessionsStore({ STATE: dir, MAX_SESSIONS_TOTAL: 50, MAX_MSGS_PER_SESSION: 100 });
    store.upsertAppSession({ id: 's1', projectId: 'p1', messages: [{ id: 'm1', role: 'user', text: 'a' }] });
    store.upsertAppSession({ id: 's2', projectId: 'p1', messages: [{ id: 'm2', role: 'user', text: 'b' }] });
    assert.equal(Object.keys(store.loadAppSessionsStore().sessions).length, 2);
    assert.equal(fs.readdirSync(dir).filter(f => f.includes('.tmp')).length, 0);

    const auth = createNetworkAuth({
      STATE: dir, key: 'a'.repeat(32), HTTP_PORT: 8788, HTTPS_PORT: 8789,
      EXTRA_ALLOWED_HOSTS: new Set(), SESSION_TTL_SEC: 3600, SESSION_TTL_MS: 3600000, MAX_SESSIONS: 16,
    });
    const sid1 = auth.mintSession();
    const sid2 = auth.mintSession();
    assert.notEqual(sid1, sid2);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8'));
    assert.ok(saved[sid1] && saved[sid2]);
    assert.equal(fs.readdirSync(dir).filter(f => f.includes('.tmp')).length, 0);
  } finally {
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('aborted archive waiter skips grant and hands lock directly to next waiter', async () => {
  const { createProjectArchiveLock } = require('./storage/project-archive-lock.cjs');
  const lifecycle = { shuttingDown: false };
  const { acquireProjectArchiveLock } = createProjectArchiveLock({
    lifecycle,
    readBoundedFileNoFollow: () => ({ ok: false }),
  });
  const s1 = { aborted: false };
  const s2 = { aborted: false };
  const s3 = { aborted: false };
  const release1 = await acquireProjectArchiveLock('proj_lock', s1, () => {});
  assert.equal(typeof release1, 'function');
  const p2 = acquireProjectArchiveLock('proj_lock', s2, () => {});
  const p3 = acquireProjectArchiveLock('proj_lock', s3, () => {});
  // Simulate aborting s2 before grant without calling cancelArchiveWait
  s2.aborted = true;
  release1();
  const [release2, release3] = await Promise.all([p2, p3]);
  assert.equal(release2, null);
  assert.equal(typeof release3, 'function');
  release3();
});

test('app-api returns 413 on Body too large and 400 on malformed JSON', async () => {
  const { createAppApi } = require('./app-api.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-api-413-'));
  let appApi;
  try {
    const responses = [];
    const ctx = {
      STATE: dir,
      MAX_JSON_BODY: 16,
      PROXY_REV: 'test',
      sendJson: (res, status, payload) => { responses.push({ status, payload }); },
      readRawBody: async (req) => {
        if (req.tooLarge) throw new Error('Body too large');
        return Buffer.from('{bad-json', 'utf8');
      },
      readMacPower: async () => ({}),
      getLanIPv4: () => '127.0.0.1',
      HTTP_PORT: 8788,
      HTTPS_PORT: 8789,
    };
    appApi = createAppApi(ctx);
    const u = new URL('http://127.0.0.1:8788/__app_api/chat/cancel');
    await appApi.handleAppApi({ method: 'POST', tooLarge: true }, {}, u, null, { isAuthenticated: true });
    await appApi.handleAppApi({ method: 'POST', tooLarge: false }, {}, u, null, { isAuthenticated: true });
    assert.equal(responses[0].status, 413);
    assert.equal(responses[1].status, 400);
  } finally {
    appApi?.shutdown?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
