import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Exercise only the disposable worker with fake Chrome APIs. This does not
// establish actual browser route attribution or concurrent PAC semantics.
test('experimental worker discards requests starting during PAC write/readback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alaxee-worker-test-'));
  const oldChrome = globalThis.chrome;
  try {
    await mkdir(join(dir, 'scripts')); await mkdir(join(dir, 'src'));
    for (const [source, dest] of [
      ['tests/fixtures/browser-lab/alternating-worker.js', 'worker.js'],
      ['scripts/smart-alternating-lab.mjs', 'scripts/smart-alternating-lab.mjs'],
      ['src/core.js', 'src/core.js'], ['src/smart-proxy-identity.js', 'src/smart-proxy-identity.js']
    ]) await copyFile(source, join(dir, dest));
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    const listeners = {};
    const event = name => ({addListener(fn) { listeners[name] = fn; }});
    let current, blockNext = false, releaseWrite, reachedWrite, setCalls = 0;
    const tabs = new Map([[1,{id:1,incognito:false}],[2,{id:2,incognito:true}]]);
    const writing = new Promise(resolve => { reachedWrite = resolve; });
    globalThis.chrome = {
      webRequest: {onBeforeRequest:event('start'), onBeforeRedirect:event('redirect'),
        onHeadersReceived:event('headers'), onCompleted:event('complete'), onErrorOccurred:event('error')},
      runtime: {id:'fixture', onMessage:event('message')},
      tabs: {async get(id) { if (!tabs.has(id)) throw new Error('tab unavailable'); return tabs.get(id); }},
      proxy: {settings: {
        async set({value}) {
          setCalls++;
          if (blockNext) { blockNext = false; reachedWrite(); await new Promise(resolve => { releaseWrite = resolve; }); }
          current = value;
        },
        async get() { return {levelOfControl:'controlled_by_this_extension', value:current}; }
      }}
    };
    await import(pathToFileURL(join(dir, 'worker.js')).href);
    const message = (type, host, options={}) => new Promise(resolve => listeners.message({type, host, ...options, settings:{mode:'proxy',scheme:'http',host:'127.0.0.1',port:'7890',localBypass:true}}, {id:'fixture'}, resolve));
    assert.equal((await message('LAB_ALTERNATING_INIT')).ok, true);
    const common = {url:'http://route.alaxee.test/lab-alternating',method:'GET',tabId:1,type:'xmlhttprequest'};
    const start = (id, at=100) => listeners.start({...common, requestId:id, timeStamp:at});
    const finish = (id, at=600) => {
      listeners.headers({...common,requestId:id,responseHeaders:[{name:'Content-Length',value:'1024'}]});
      listeners.complete({...common,requestId:id,timeStamp:at,statusCode:200,fromCache:false});
    };
    // Negative tab IDs are ignored by default. The explicit opt-in below is
    // limited to this fake worker's loopback initiator and exact fixture URL.
    const workerRequest = { ...common, url:common.url+'?sw-network=1', tabId:-1, initiator:'http://127.0.0.1:8080' };
    const emitWorker = (id, details=workerRequest) => {
      listeners.start({...details,requestId:id,timeStamp:100});
      listeners.headers({...details,requestId:id,responseHeaders:[{name:'Content-Length',value:'1024'}]});
      listeners.complete({...details,requestId:id,timeStamp:600,statusCode:200,fromCache:false});
    };
    emitWorker('default-denied');
    assert.equal((await message('LAB_ALTERNATING_STATE')).handled,0);
    await message('LAB_ALTERNATING_INIT',undefined,{includeFixtureWorker:true});
    for (const [id, changes] of [
      ['foreign',{initiator:'https://other.alaxee.test'}],
      ['missing',{initiator:undefined}], ['different-id',{tabId:-2}],
      ['not-opted-url',{url:common.url}], ['post',{method:'POST'}],
      ['wrong-type',{type:'script'}]
    ]) emitWorker(id,{...workerRequest,...changes});
    assert.equal((await message('LAB_ALTERNATING_STATE')).handled,0);
    emitWorker('allowed');
    assert.equal((await message('LAB_ALTERNATING_STATE')).handled,1);
    await message('LAB_ALTERNATING_INIT');
    tabs.set(3,{id:3}); // Missing privacy information must fail closed.
    for (const [id, tabId] of [['private-1',2],['private-2',2],['private-3',2],['closed',99],['unknown',3]]) {
      emitWorker(id,{...common,tabId});
    }
    const privateState=await message('LAB_ALTERNATING_STATE');
    assert.equal(privateState.handled,0);
    assert.equal(privateState.route,'proxy');
    // Redirects reuse the same request id; their destination must not turn
    // into a fresh independent observation, even after a global PAC write.
    start('redirected');
    listeners.redirect({...common,requestId:'redirected'});
    for (const id of ['one','two']) { start(id); finish(id); assert.equal((await message('LAB_ALTERNATING_STATE')).ok,true); }
    blockNext = true;
    start('three'); finish('three');
    await writing;
    start('during-write');
    releaseWrite();
    assert.equal((await message('LAB_ALTERNATING_STATE')).handled, 3);
    start('redirected'); finish('redirected',200);
    assert.equal((await message('LAB_ALTERNATING_STATE')).handled,3);
    finish('during-write',200);
    const state = await message('LAB_ALTERNATING_STATE');
    assert.equal(state.handled,3);
    assert.equal(state.route,'direct');
    start('after-write'); finish('after-write',200);
    assert.equal((await message('LAB_ALTERNATING_STATE')).handled,4);
    // The second fixed resource host must not consume the first host's proxy
    // baseline or inherit its route. No live sites or real requests are used.
    const other = {...common,url:'http://other.alaxee.test/lab-alternating'};
    for (let i=0;i<3;i++) {
      const requestId = `other-${i}`;
      listeners.start({...other,requestId,timeStamp:100});
      listeners.headers({...other,requestId,responseHeaders:[{name:'Content-Length',value:'1024'}]});
      listeners.complete({...other,requestId,timeStamp:600,statusCode:200,fromCache:false});
      assert.equal((await message('LAB_ALTERNATING_STATE','other.alaxee.test')).handled,5+i);
    }
    assert.equal((await message('LAB_ALTERNATING_STATE','other.alaxee.test')).route,'direct');
    assert.equal((await message('LAB_ALTERNATING_STATE','route.alaxee.test')).route,'proxy');

    // One domain's unchanged direct trial must not be reinstalled merely
    // because another domain produced a proxy observation. Force wall time to
    // advance so a regenerated snapshot timestamp would cause a real rewrite.
    await message('LAB_ALTERNATING_INIT');
    for (let i=0;i<3;i++) {
      const requestId=`fresh-other-${i}`;
      listeners.start({...other,requestId,timeStamp:100});
      listeners.headers({...other,requestId,responseHeaders:[{name:'Content-Length',value:'1024'}]});
      listeners.complete({...other,requestId,timeStamp:600,statusCode:200,fromCache:false});
      assert.equal((await message('LAB_ALTERNATING_STATE','other.alaxee.test')).handled,i+1);
    }
    assert.equal((await message('LAB_ALTERNATING_STATE','other.alaxee.test')).route,'direct');
    const beforeOtherObservation=setCalls;
    await new Promise(resolve=>setTimeout(resolve,15));
    start('unrelated-proxy'); finish('unrelated-proxy');
    assert.equal((await message('LAB_ALTERNATING_STATE')).handled,4);
    assert.equal(setCalls,beforeOtherObservation);
    assert.equal((await message('LAB_ALTERNATING_STATE','other.alaxee.test')).route,'direct');
  } finally {
    globalThis.chrome = oldChrome;
    await rm(dir, {recursive:true,force:true});
  }
});
