'use strict';
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {syncBuiltinESMExports} = require('node:module');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const inline = Buffer.from(JSON.stringify({data:[{b64_json:png.toString('base64')}]}));
const flush = () => new Promise(resolve => setImmediate(resolve));
let root, image;
before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scene-transfer-')));
  process.env.AGY_STATE_DIR = root;
  const store = await import('./rp-core/theater_store.mjs');
  store.setConfiguredDataDir(root);
  image = await import('./rp-core/image_engine.mjs');
});
after(() => { if (root) fs.rmSync(root, {recursive:true,force:true}); });

function start(t, {url = false, noHeaders = false, refs = false, observer, override, relay, aspect} = {}) {
  t.mock.timers.enable({apis:['setTimeout','Date'], now:Date.now()});
  const progress = [], calls = [];
  let stream, signal;
  const relayConfig = {baseUrl:'https://relay.invalid',apiKey:'offline-test-only',model:'fake',...relay};
  const projectId = 'scene_test';
  const options = {projectId, targetText:'雨夜', framing:refs ? 'duo' : 'scenery', aspect, enableVisualDirector:false};
  const deps = {
    relayConfig, onProgress:update => { progress.push(update); observer?.(update); },
    refsOverride:refs ? [{path:'portrait.png',role:'heroine',name:'A'}] : undefined,
    readRefBytesImpl:() => png,
    fetchImpl:async (uri, init) => {
      calls.push({uri,method:init.method,redirect:init.redirect});
      signal = init.signal;
      if (override) return override(uri, init);
      if (noHeaders) return new Promise((_,reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once:true});
      });
      if (url && init.method === 'POST') return Response.json({data:[{url:'https://image.invalid/asset'}]});
      if (init.method === 'GET') assert.equal(init.headers?.Authorization, undefined);
      return new Response(new ReadableStream({start(ctrl) {
        stream = ctrl;
        signal.addEventListener('abort', () => ctrl.error(signal.reason), {once:true});
      }}));
    },
  };
  const result = image.generateSceneImageAsync(options, deps);
  const tick = async ms => { t.mock.timers.tick(ms); await flush(); };
  return {
    result, calls, progress, tick, options, deps,
    aborted:() => Boolean(signal?.aborted),
    write:async chunk => { stream.enqueue(chunk); await flush(); },
    end:async chunk => { stream.enqueue(chunk); stream.close(); return result; },
  };
}

test('a progressing two-stage reply crosses 165s, persists exactly once and reports real bytes', async t => {
  const x = start(t, {refs:true});
  await x.tick(0);
  assert.equal(x.calls.length, 1);
  await x.tick(155000);
  await x.write(inline.subarray(0, 10));
  await x.tick(9900);
  await x.write(inline.subarray(10, 50));
  await x.tick(25100);
  assert.equal(x.aborted(), false, 'active receive was cut off by the old 165s timer');
  await x.write(inline.subarray(50, 75));
  await x.tick(24000);
  const r = await x.end(inline.subarray(75));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(fs.readFileSync(r.filePath), png);
  assert.equal(x.calls.length, 1);
  assert.match(x.calls[0].uri, /\/images\/edits$/);
  assert.equal(x.calls[0].redirect, 'error');
  assert.deepEqual([...new Set(x.progress.map(p=>p.stage))], ['preparing','drawing','receiving','saving']);
  assert.equal(x.progress.filter(p=>p.stage==='receiving').at(-1).bytes, inline.length);
  assert.equal(fs.existsSync(path.join(root,'.scene_gen.lock')), false);
});

test('no response and empty body after headers both expire at the first-byte deadline', async t => {
  for (const noHeaders of [true,false]) {
    await t.test(noHeaders ? 'no headers' : 'headers only', async sub => {
      const x = start(sub, {noHeaders});
      await x.tick(0);
      await x.tick(209999);
      assert.equal(x.aborted(), false);
      await x.tick(1);
      assert.equal(x.aborted(), true);
      const r = await x.result;
      assert.match(r.error, /等待.*210/);
      assert.equal(x.calls.length, 1);
      assert.equal(fs.existsSync(path.join(root,'.scene_gen.lock')), false);
    });
  }
});

test('only nonempty chunks extend a 45s idle window; stall does not reissue a POST', async t => {
  const x = start(t);
  await x.tick(0);
  await x.write(inline.subarray(0, 12));
  await x.tick(44000);
  await x.write(new Uint8Array());
  await x.tick(1000);
  assert.equal(x.aborted(), true);
  assert.match((await x.result).error, /接收.*45/);
  assert.equal(x.calls.length, 1);
  assert.equal(fs.existsSync(path.join(root,'.scene_gen.lock')), false);
});

test('constant progress cannot extend the absolute five-minute cap', async t => {
  const x = start(t);
  await x.tick(0);
  for (let i=0; i<7; i++) {
    await x.tick(40000);
    assert.equal(x.aborted(), false);
    await x.write(inline.subarray(i,i+1));
  }
  await x.tick(20000);
  assert.equal(x.aborted(), true);
  assert.match((await x.result).error, /总时限.*300/);
  assert.equal(x.calls.length, 1);
});

const tsRelay = {baseUrl:'https://relay.example.invalid/v1',model:'gpt-image-2.6-sunburst',preferUrlResponse:true};
const tsPortrait = {refs:true,aspect:'portrait',relay:tsRelay};

test('TS portrait edit requests a URL once and saves the image without retaining its link', async t => {
  const link = 'https://image.invalid/private-picture.png';
  let form, downloadHeaders;
  const x = start(t,{...tsPortrait,override:async (_uri,init) => {
    if (init.method === 'POST') {
      form = init.body;
      return Response.json({data:[{url:link}]});
    }
    downloadHeaders = new Headers(init.headers);
    return new Response(png);
  }});
  const r = await x.result;
  assert.equal(r.ok,true,r.error);
  assert.deepEqual(form.getAll('response_format'),['url']);
  assert.equal(form.get('size'),'1440x3200');
  assert.equal(form.get('n'),'1');
  assert.equal(form.getAll('image[]').length,1);
  assert.equal(downloadHeaders.has('authorization'),false);
  assert.deepEqual(x.calls,[
    {method:'POST',uri:tsRelay.baseUrl+'/images/edits',redirect:'error'},
    {method:'GET',uri:link,redirect:'error'},
  ]);
  assert.deepEqual(fs.readFileSync(r.filePath),png);
  assert.equal(JSON.stringify([r,x.progress]).includes(link),false);
  assert.equal(fs.readFileSync(path.join(root,'scenes_index.json'),'utf8').includes(link),false);
});

test('TS URL preference stays scoped and inline responses still work without a second POST', async t => {
  const cases = [
    ['base without /v1',{relay:{...tsRelay,baseUrl:'https://relay.example.invalid/'}},'url'],
    ['opt-in disabled',{relay:{...tsRelay,preferUrlResponse:false}}],
    ['another model with opt-in',{relay:{...tsRelay,model:'gpt-image-2.6-exact'}},'url'],
    ['other size',{aspect:'landscape'}],
    ['no reference',{refs:false}],
  ];
  for (const [name,options,expected] of cases) await t.test(name,async sub => {
    let format;
    const x = start(sub,{...tsPortrait,...options,override:async (_uri,{body}) => {
      format = body instanceof FormData ? body.get('response_format') ?? undefined : JSON.parse(body).response_format;
      return new Response(inline);
    }});
    const r = await x.result;
    assert.equal(r.ok,true,r.error);
    assert.equal(format,expected);
    assert.deepEqual(x.calls.map(c=>c.method),['POST']);
    assert.deepEqual(fs.readFileSync(r.filePath),png);
  });
});

test('TS download failure hides the image link and never submits another paid edit', async t => {
  const link = 'https://image.invalid/private-picture.png';
  const x = start(t,{...tsPortrait,override:async (uri,init) => {
    if (init.method === 'POST') return Response.json({data:[{url:link}]});
    throw new TypeError('Download failed for '+uri);
  }});
  const r = await x.result;
  assert.equal(r.ok,false);
  assert.doesNotMatch(r.error,/private-picture/);
  assert.deepEqual(x.calls.map(c=>c.method),['POST','GET']);
  assert.equal(x.progress.some(p=>p.stage==='saving'),false);
});

test('TS HTTP errors never echo an escaped image link from a response without a message', async t => {
  const body = JSON.stringify({data:[{url:'https://image.invalid/private-picture.png'}]}).replaceAll('/','\\/');
  const x = start(t,{...tsPortrait,override:async () => new Response(body,{status:502})});
  const r = await x.result;
  assert.equal(r.ok,false);
  assert.equal(r.error,'中转生图接口返回 HTTP 502');
  assert.deepEqual(x.calls.map(c=>c.method),['POST']);
});

test('URL image download gets its own progress and idle timer, without replaying the original POST', async t => {
  const x = start(t, {url:true});
  await x.tick(0);
  assert.deepEqual(x.calls.map(c=>c.method), ['POST','GET']);
  await x.tick(40000);
  await x.write(png.subarray(0, 18));
  await x.tick(40000);
  assert.equal(x.aborted(), false);
  const r = await x.end(png.subarray(18));
  assert.equal(r.ok, true, r.error);
  assert.equal(x.calls[1].redirect, 'error');
  assert.equal(x.progress.filter(p=>p.stage==='downloading').at(-1).bytes, png.length);
  assert.equal(x.calls.length, 2);
});

test('slow URL download is bounded and is never restarted', async t => {
  const x = start(t,{url:true});
  await x.tick(0);
  await x.tick(45000);
  assert.equal(x.aborted(), true);
  assert.match((await x.result).error, /下载.*45/);
  assert.deepEqual(x.calls.map(c=>c.method), ['POST','GET']);
});

test('redirected download fails once without saving or following the next location', async t => {
  const x = start(t,{override:async (_url, init) => {
    if (init.method === 'POST') return Response.json({data:[{url:'https://image.invalid/image'}]});
    if (init.redirect !== 'error') return new Response(png);
    throw new TypeError('redirect refused');
  }});
  const result = await x.result;
  assert.equal(result.ok,false);
  assert.deepEqual(x.calls.map(c=>c.method),['POST','GET']);
  assert.equal(x.progress.some(p=>p.stage==='saving'),false);
});

test('a 205s generation lock is live; genuinely stale locks are reclaimed', async t => {
  const lock = path.join(root, '.scene_gen.lock');
  fs.mkdirSync(lock);
  const setAge = age => fs.utimesSync(lock, new Date(Date.now()-age), new Date(Date.now()-age));
  try {
    setAge(205000);
    const x = start(t,{override:async()=>Response.json({data:[{b64_json:png.toString('base64')}]})});
    assert.equal((await x.result).busy, true);
    assert.equal(x.calls.length, 0);
    setAge(361000);
    const r = await image.generateSceneImageAsync(x.options,x.deps);
    assert.equal(r.ok, true, r.error);
    assert.equal(x.calls.length, 1);
  } finally { fs.rmSync(lock,{recursive:true,force:true}); }
});

test('progress callback failures cannot swallow a successful image; byte limits still apply', async t => {
  const x = start(t,{observer:()=>{throw Error('client gone');}});
  await x.tick(0);
  const r = await x.end(inline);
  assert.equal(r.ok,true,r.error);
  assert.ok(x.progress.length>0);
  x.deps.fetchImpl = async()=>new Response('',{headers:{'content-length':String(33*1024*1024)}});
  const bad = await image.generateSceneImageAsync(x.options,x.deps);
  assert.equal(bad.ok,false);
  assert.match(bad.error,/上限/);
  assert.equal(fs.existsSync(path.join(root,'.scene_gen.lock')),false);
});

const lockInput = {projectId:'lock_demo',targetText:'test',framing:'scenery',enableVisualDirector:false};
const fakeChannel = {baseUrl:'https://relay.invalid',apiKey:'test-only',model:'mock'};
const okImage = () => Response.json({data:[{b64_json:png.toString('base64')}]});

function oldLock(dir, name, value) {
  const lock = path.join(dir,'.scene_gen.lock');
  fs.mkdirSync(lock);
  const old = new Date(Date.now()-370000);
  const entry = path.join(lock,name);
  fs.writeFileSync(entry,value);
  fs.utimesSync(entry,old,old);
  fs.utimesSync(lock,old,old);
  return lock;
}

test('generation owner is unique and exclusive; a partial owner write rolls back before any POST', async t => {
  const lock = path.join(root,'.scene_gen.lock');
  const write = fs.writeFileSync;
  let calls = 0, written;
  const injected = t.mock.method(fs,'writeFileSync',(file,body,options) => {
    if (!/^owner(?:_|$)/.test(path.basename(file))) return write(file,body,options);
    written = {name:path.basename(file), flag:options.flag};
    write(file,'partial',options);
    throw Object.assign(Error('test disk full'),{code:'ENOSPC'});
  });
  syncBuiltinESMExports();
  try {
    const result = await image.generateSceneImageAsync(lockInput,{
      relayConfig:fakeChannel, fetchImpl:async()=>{ calls++; return okImage(); },
    });
    assert.equal(result.ok,false);
    assert.equal(calls,0);
    assert.equal(fs.existsSync(lock),false,'failed owner write stranded a generation lock');
    assert.match(written.name,/^owner_\d+_[a-f0-9]{16,}$/);
    assert.equal(written.flag,'wx');
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(lock,{recursive:true,force:true});
  }
});

test('stale cleanup accepts old owner format but never removes unknown or fresh entries', async () => {
  const deps = {relayConfig:fakeChannel,fetchImpl:async()=>okImage()};
  for (const name of ['unrelated','owner','owner_99999_0123456789abcdef']) {
    const lock = oldLock(root,name,name === 'owner' ? '99999:1234567890000:f0ee1234' : '99999_0123456789abcdef');
    try {
      if (name.startsWith('owner_')) fs.utimesSync(path.join(lock,name),new Date(),new Date());
      const r = await image.generateSceneImageAsync(lockInput,deps);
      if (name === 'owner') {
        assert.equal(r.ok,true,r.error);
        assert.equal(fs.existsSync(lock),false);
      } else {
        assert.equal(r.busy,true,name);
        assert.equal(fs.existsSync(path.join(lock,name)),true);
      }
    } finally { fs.rmSync(lock,{recursive:true,force:true}); }
  }
});

// Pause a real second process immediately before its stale deletion. The parent must
// be able to replace the stale lock and hold a simulated paid request throughout.
async function slowReaper() {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = process.argv[1];
  const lock = path.join(root,'.scene_gen.lock');
  const gate = path.join(root,'resume');
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  let paused = false;
  for (const method of ['rmSync','unlinkSync','rmdirSync']) {
    const real = fs[method];
    fs[method] = (file,...rest) => {
      if (!paused && (file === lock || path.dirname(file) === lock)) {
        paused = true;
        fs.writeFileSync(path.join(root,'paused'),'1');
        const until = Date.now()+6000;
        while (!fs.existsSync(gate) && Date.now()<until) Atomics.wait(sleep,0,0,10);
        if (!fs.existsSync(gate)) throw Error('barrier timeout');
      }
      return real(file,...rest);
    };
  }
  require('node:module').syncBuiltinESMExports();
  (await import('./rp-core/theater_store.mjs')).setConfiguredDataDir(root);
  const image = await import('./rp-core/image_engine.mjs');
  let sent = 0;
  const result = await image.generateSceneImageAsync(JSON.parse(process.argv[2]),{
    relayConfig:JSON.parse(process.argv[3]),
    fetchImpl:async()=>{ sent++; return Response.json({}); },
  });
  process.exitCode = sent ? 23 : result.busy && paused ? 0 : 24;
}

test('two processes reclaim one stale lock without deleting the live replacement or billing twice', async () => {
  const lock = oldLock(root,'owner_99999_0123456789abcdef','99999_0123456789abcdef');
  const gate = path.join(root,'resume');
  const child = spawn(process.execPath,['-e','(' + slowReaper.toString() + ')()',root,
    JSON.stringify(lockInput),JSON.stringify(fakeChannel)],{cwd:__dirname,timeout:9000,stdio:'ignore'});
  const exited = once(child,'exit');
  let sent = 0, done;
  const release = new Promise(resolve => { done = resolve; });
  let owner;
  try {
    const until = Date.now()+5000;
    while (!fs.existsSync(path.join(root,'paused')) && Date.now()<until && child.exitCode == null) await delay(10);
    assert.equal(fs.existsSync(path.join(root,'paused')),true,'second process never reached stale deletion');
    owner = image.generateSceneImageAsync(lockInput,{
      relayConfig:fakeChannel, fetchImpl:async()=>{ sent++; await release; return okImage(); },
    });
    await flush();
    assert.equal(sent,1);
    const files = fs.readdirSync(lock);
    fs.writeFileSync(gate,'1');
    const [code] = await exited;
    assert.equal(code,0,'a stale reaper issued a second request or failed to observe the new owner');
    assert.deepEqual(fs.readdirSync(lock),files);
  } finally {
    fs.writeFileSync(gate,'1');
    done();
    await exited;
    if (owner) assert.equal((await owner).ok,true);
    fs.rmSync(lock,{recursive:true,force:true});
    fs.rmSync(gate,{force:true});
    fs.rmSync(path.join(root,'paused'),{force:true});
  }
});

test('BytePlus Ark Seedream preserves /api/v3, uses JSON image[] refs, 2K sizing and watermark=false', async t => {
  const arkRelay = {
    baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
    apiKey: ['ark', '00000000', '0000', '0000', '0000', '000000000000', 'test1'].join('-'),
    model: 'seedream-5-0-260128',
  };
  const cases = [
    ['landscape duo', { aspect: 'landscape', refs: true }, '2496x1664', 1],
    ['square duo', { aspect: 'square', refs: true }, '2048x2048', 1],
    ['portrait duo', { aspect: 'portrait', refs: true }, '1440x3200', 1],
    ['landscape scenery', { aspect: 'landscape', refs: false }, '2496x1664', 0],
    ['seedream 4.5 square', { aspect: 'square', refs: true, relay: { ...arkRelay, model: 'seedream-4-5-251128' } }, '2048x2048', 1],
    ['seedream 3 keeps default size', { aspect: 'landscape', refs: false, relay: { ...arkRelay, model: 'seedream-3-0-t2i-250415' } }, '1536x1024', 0],
  ];
  for (const [label, opts, expectedSize, expectedRefs] of cases) {
    await t.test(label, async sub => {
      let sentBody = null;
      let dlAuth = null;
      const x = start(sub, {
        relay: arkRelay,
        ...opts,
        override: async (_uri, init) => {
          if (init.method === 'POST') {
            assert.equal(typeof init.body, 'string', 'Ark must send JSON string body, never FormData');
            sentBody = JSON.parse(init.body);
            return Response.json({ data: [{ url: 'https://tos.example.invalid/out.png' }] });
          }
          dlAuth = new Headers(init.headers).get('authorization');
          return new Response(png);
        },
      });
      const r = await x.result;
      assert.equal(r.ok, true, r.error);
      assert.equal(x.calls[0].uri, 'https://ark.ap-southeast.bytepluses.com/api/v3/images/generations');
      assert.equal(x.calls.length, 2);
      assert.equal(dlAuth, null);
      assert.equal(sentBody.size, expectedSize);
      assert.equal(sentBody.watermark, false);
      assert.equal(sentBody.sequential_image_generation, 'disabled');
      assert.equal(sentBody.response_format, 'url');
      assert.equal('n' in sentBody, false, 'Ark rejects/ignores OpenAI n field');
      assert.equal('output_format' in sentBody, false, '4.5/4.0 reject output_format');
      if (expectedRefs > 0) {
        assert.equal(Array.isArray(sentBody.image), true);
        assert.equal(sentBody.image.length, expectedRefs);
        assert.match(sentBody.image[0], /^data:image\/png;base64,/);
      } else {
        assert.equal('image' in sentBody, false);
      }
    });
  }
});

test('Generic Seedream relays send JSON image[] to /v1/images/generations without affecting non-Seedream models', async t => {
  await t.test('seedream model uses JSON image[] on /images/generations', async sub => {
    let sbBody = null;
    const x1 = start(sub, {
      refs: true,
      aspect: 'portrait',
      relay: { baseUrl: 'https://relay.example.invalid/v1', model: '[即梦]seedream-5.5' },
      override: async (_uri, init) => {
        if (init.method === 'POST') {
          assert.equal(typeof init.body, 'string');
          sbBody = JSON.parse(init.body);
          return Response.json({ data: [{ url: 'https://img.example.invalid/sb.png' }] });
        }
        return new Response(png);
      },
    });
    const r1 = await x1.result;
    assert.equal(r1.ok, true, r1.error);
    assert.equal(x1.calls[0].uri, 'https://relay.example.invalid/v1/images/generations');
    assert.equal(sbBody.size, '1440x3200');
    assert.equal(sbBody.n, 1);
    assert.equal(Array.isArray(sbBody.image), true);
    assert.equal(sbBody.image.length, 1);
  });

  await t.test('non-seedream model on generic relay keeps /images/edits multipart', async sub => {
    const x2 = start(sub, {
      refs: true,
      aspect: 'landscape',
      relay: { baseUrl: 'https://relay.example.invalid/v1', model: '[GPT]gpt-image-2.6-sunburst' },
      override: async (_uri, init) => {
        assert.equal(init.body instanceof FormData, true);
        return new Response(inline);
      },
    });
    const r2 = await x2.result;
    assert.equal(r2.ok, true, r2.error);
    assert.equal(x2.calls[0].uri, 'https://relay.example.invalid/v1/images/edits');
  });

  await t.test('Volcengine Ark, bare Ark host, /api and trailing /images/generations normalize cleanly', async sub => {
    const cases = [
      ['https://ark.cn-beijing.volces.com/api/v3/images/generations/', 'https://ark.cn-beijing.volces.com/api/v3/images/generations'],
      ['https://ark.ap-southeast.bytepluses.com', 'https://ark.ap-southeast.bytepluses.com/api/v3/images/generations'],
      ['https://ark.ap-southeast.bytepluses.com/', 'https://ark.ap-southeast.bytepluses.com/api/v3/images/generations'],
      ['https://ark.ap-southeast.bytepluses.com/api', 'https://ark.ap-southeast.bytepluses.com/api/v3/images/generations'],
    ];
    for (const [baseUrl, expectedUrl] of cases) {
      await sub.test(baseUrl, async leaf => {
        let body = null;
        const x3 = start(leaf, {
          refs: true,
          aspect: 'landscape',
          relay: { baseUrl, model: 'doubao-seedream-5-0' },
          override: async (_uri, init) => {
            if (init.method === 'POST') {
              body = JSON.parse(init.body);
              return Response.json({ data: [{ url: 'https://tos.example.invalid/cn.png' }] });
            }
            return new Response(png);
          },
        });
        const r3 = await x3.result;
        assert.equal(r3.ok, true, r3.error);
        assert.equal(x3.calls[0].uri, expectedUrl);
        assert.equal(body.size, '2496x1664');
        assert.equal(body.watermark, false);
      });
    }
  });

  await t.test('spoofed Ark hostnames never receive Ark /api/v3 or Ark-only payload fields', async sub => {
    for (const badHost of [
      'https://evilbytepluses.com',
      'https://bytepluses.com.evil.com',
      'https://volces.com.evil.com',
    ]) {
      await sub.test(badHost, async leaf => {
        let sentBody = null;
        const x = start(leaf, {
          refs: true,
          aspect: 'landscape',
          relay: { baseUrl: badHost, model: 'seedream-5-0-260128' },
          override: async (_uri, init) => {
            sentBody = JSON.parse(init.body);
            return new Response(inline);
          },
        });
        const r = await x.result;
        assert.equal(r.ok, true, r.error);
        assert.equal(x.calls[0].uri, `${badHost}/v1/images/generations`);
        assert.equal('watermark' in sentBody, false);
        assert.equal('sequential_image_generation' in sentBody, false);
        assert.equal(sentBody.n, 1);
      });
    }
  });
});

test('HTML gateway error pages (524/502), string json.error, and cross-boundary ark-* keys are sanitized cleanly', async t => {
  await t.test('Cloudflare 524 HTML', async sub => {
    const cf524 = '<!DOCTYPE html><html><head><title>relay.example.invalid | 524: A timeout occurred</title></head><body>cf</body></html>';
    const x524 = start(sub, {
      relay: { baseUrl: 'https://relay.example.invalid/v1', model: '[即梦]seedream-5.5' },
      override: async () => new Response(cf524, { status: 524, headers: { 'content-type': 'text/html' } }),
    });
    const r524 = await x524.result;
    assert.equal(r524.ok, false);
    assert.match(r524.error, /524/);
    assert.match(r524.error, /未自动重试/);
    assert.doesNotMatch(r524.error, /<!DOCTYPE|<html/i);
  });

  await t.test('Cloudflare 502 HTML', async sub => {
    const cf502 = '<!doctype html><html><title>502 Bad gateway</title></html>';
    const x502 = start(sub, {
      relay: { baseUrl: 'https://relay.example.invalid/v1', model: '[即梦]seedream-5.5' },
      override: async () => new Response(cf502, { status: 502, headers: { 'content-type': 'text/html' } }),
    });
    const r502 = await x502.result;
    assert.equal(r502.ok, false);
    assert.match(r502.error, /502/);
    assert.doesNotMatch(r502.error, /<!doctype|<html/i);
  });

  await t.test('ark-* key redaction and string json.error extraction', async sub => {
    const leaked = ['ark', '12345678', 'aaaa', 'bbbb', 'cccc', '1234567890ab', '99999'].join('-');
    const xArk = start(sub, {
      relay: { baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3', model: 'seedream-5-0-260128' },
      override: async () => Response.json({ error: `Quota exceeded for ${leaked}` }, { status: 401 }),
    });
    const rArk = await xArk.result;
    assert.equal(rArk.ok, false);
    assert.match(rArk.error, /Quota exceeded/);
    assert.equal(rArk.error.includes('12345678'), false);
    assert.match(rArk.error, /ark-\*\*\*/);
  });

  await t.test('plain-text error crossing 180-char boundary redacts secret before truncation', async sub => {
    const customSecret = 'custom_secret_crossing_180_boundary_999888';
    const leakedArk = ['ark', '87654321', 'aaaa', 'bbbb', 'cccc', '1234567890ab', '55555'].join('-');
    const body = `${'x'.repeat(160)}${customSecret} ${leakedArk} tail`;
    const x = start(sub, {
      relay: { baseUrl: 'https://relay.invalid/v1', apiKey: customSecret, model: 'mock' },
      override: async () => new Response(body, { status: 500, headers: { 'content-type': 'text/plain' } }),
    });
    const r = await x.result;
    assert.equal(r.ok, false);
    assert.equal(r.error.includes('custom_secret'), false);
    assert.equal(r.error.includes('87654321'), false);
  });
});
