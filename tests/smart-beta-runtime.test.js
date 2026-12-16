import test from 'node:test';
import assert from 'node:assert/strict';
import {createSmartBetaRuntime} from '../src/smart-beta-runtime.js';
import {createSmartBetaWriter} from '../src/smart-beta-writer.js';
import {buildChromeProxyConfig} from '../src/core.js';
import {INTERVAL_MS} from '../src/smart-beta-policy.js';

const settings={mode:'proxy',scheme:'http',host:'127.0.0.1',port:'7890',whitelist:[{host:'direct.example',includeSubdomains:false}],blacklist:[{host:'force.example',includeSubdomains:false}]};
const event={url:'https://media.example/image?private=secret',method:'GET',tabId:1,type:'image',requestId:'x',timeStamp:100};
function setup(probe,learningStore,configuredSettings=settings,sessionStore){
  const baseline=buildChromeProxyConfig(configuredSettings);let config=structuredClone(baseline),journal=null,clock=1000,permission=true,activeSettings=configuredSettings;const writes=[];
  const io={readProxy:async()=>({levelOfControl:'controlled_by_this_extension',value:structuredClone(config)}),
    writeProxy:async value=>{config=structuredClone(value);writes.push(config);},readJournal:async()=>structuredClone(journal),
    writeJournal:async value=>{journal=structuredClone(value);},clearJournal:async()=>{journal=null;}};
  // A restart builds a fresh writer and runtime over the same storage and
  // browser state: exactly what an MV3 background-worker wake loses and keeps.
  function boot(){
    return createSmartBetaRuntime({writer:createSmartBetaWriter(io),readSettings:async()=>activeSettings,hasPermissions:async()=>permission,isRegularTab:async id=>id===1,now:()=>clock,...(probe?{probe}:{}),...(learningStore?{learningStore}:{}),...(sessionStore?{sessionStore}:{})});
  }
  let runtime=boot();
  return {get runtime(){return runtime;},baseline,writes,restart(nextSettings){if(nextSettings)activeSettings=nextSettings;runtime=boot();return runtime;},dropJournal(){journal=null;},get config(){return config;},set config(value){config=value;},get journal(){return journal;},tick(){clock++;},advance(ms){clock+=ms;},deny(){permission=false;},get clock(){return clock;}};
}
function makeSession(){
  let saved=null;
  const session={
    failWrites:false,failClear:false,
    get(){return saved===null?null:structuredClone(saved);},
    store:{
      read:async()=>structuredClone(saved),
      write:async value=>{if(session.failWrites)throw Error('session write failed');saved=structuredClone(value);},
      clear:async()=>{if(session.failClear)throw Error('session clear failed');saved=null;}
    }
  };
  return session;
}
function route(config,host,now) {return new Function('Date',`${config.pacScript.data}\nreturn FindProxyForURL` )({now:()=>now})(`https://${host}/`,host);}
async function sample(f,n,tabId=1) {
  const d={...event,requestId:String(n),tabId}; f.runtime.before(d);
  f.runtime.headers({...d,responseHeaders:[{name:'Content-Length',value:'1024'}]});f.tick();
  return f.runtime.complete({...d,timeStamp:600,statusCode:200,fromCache:false});
}
async function fail(f,n,tabId=1) {
  const d={...event,requestId:String(n),tabId}; f.runtime.before(d);
  f.tick();
  return f.runtime.error({...d,timeStamp:600});
}

test('start requires consent and permission and does not touch settings on denial',async()=>{
  const f=setup();assert.equal((await f.runtime.init()).status,'off');
  assert.equal((await f.runtime.start()).status,'consent-required');f.deny();
  assert.equal((await f.runtime.start({consent:true,directTrialConsent:true})).status,'permission-required');
  assert.equal(f.writes.length,0);assert.deepEqual(f.config,f.baseline);assert.equal(f.journal,null);
});

test('beta mode applies proxy-first PAC, learns on independent events and restores conventional rules',async()=>{
  const f=setup();await f.runtime.init();
  assert.equal((await f.runtime.start({consent:true,directTrialConsent:true})).status,'started');
  assert.equal(route(f.config,'direct.example',f.clock),'DIRECT');
  assert.equal(route(f.config,'force.example',f.clock),'PROXY 127.0.0.1:7890');
  assert.equal(await sample(f,1),true);assert.equal(await sample(f,2),true);assert.equal(await sample(f,3),true);
  assert.equal(route(f.config,'media.example',f.clock),'DIRECT');
  assert.equal(await sample(f,4),true);assert.equal(route(f.config,'media.example',f.clock),'PROXY 127.0.0.1:7890');
  const stopped=await f.runtime.stop(); assert.equal(stopped.status,'off');assert.deepEqual(f.config,f.baseline);assert.equal(f.journal,null);
  assert.equal(route(f.config,'direct.example',f.clock),'DIRECT');
});

test('one PAC mixes independent resource hosts, without bleeding evidence across groups',async()=>{
  const f=setup(); await f.runtime.init();
  await f.runtime.start({consent:true,directTrialConsent:true,proxyFailureTrialConsent:true});
  let id=0;
  const send=async(host,type,ms,bytes=1024)=>{
    const d={...event,url:`https://${host}/resource`,requestId:String(++id),type};
    f.runtime.before(d); f.tick();
    if(!ms) return f.runtime.error({...d,timeStamp:600,error:'net::ERR_TIMED_OUT'});
    f.runtime.headers({...d,responseHeaders:[{name:'Content-Length',value:String(bytes)}]});
    return f.runtime.complete({...d,timeStamp:100+ms,statusCode:200,fromCache:false});
  };
  const cdn='cdn.example', api='api.example';
  const direct=host=>route(f.config,host,f.clock)==='DIRECT';
  await send('www.example','main_frame',200);
  await send(api,'script',0); await send(api,'image',0);
  assert.equal(direct(api),false);
  for(let i=0;i<3;i++) await send(cdn,'font',800);
  assert.ok(direct(cdn));
  await send(cdn,'font',80);
  for(let i=0;i<2;i++) {
    f.advance(INTERVAL_MS);
    await send(cdn,'script',500); await send(cdn,'font',600,64000);
    assert.equal(direct(cdn),false);
    await send(cdn,'font',800); await send(cdn,'font',80);
  }
  assert.equal(f.runtime.getStatus().progress.decisions,1);
  await send(api,'script',0);
  assert.ok(direct(api) && direct(cdn));
  await send(api,'script',0);
  assert.ok(!direct(api) && direct(cdn));
  for(const host of ['www.example','child.cdn.example','unknown.example']) assert.equal(direct(host),false);
  assert.ok(direct('localhost'));
});

test('private samples do not learn and manual mode supersedes the beta',async()=>{
  const f=setup();await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  for(let n=0;n<4;n++) assert.equal(await sample(f,n,2),false);
  assert.equal(route(f.config,'media.example',f.clock),'PROXY 127.0.0.1:7890');
  assert.equal((await f.runtime.manual({mode:'direct'})).status,'applied');
  assert.deepEqual(f.config,{mode:'direct'});assert.equal(f.runtime.getStatus().status,'off');assert.equal(f.journal,null);
});

test('foreign configuration at stop produces conflict without overwriting it',async()=>{
  const f=setup();await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const foreign={mode:'pac_script',pacScript:{data:'foreign PAC',mandatory:true}};f.config=foreign;
  const result=await f.runtime.stop();assert.equal(result.status,'recovery-required');assert.equal(result.recovery,'conflict');assert.deepEqual(f.config,foreign);
  assert.equal((await f.runtime.stop()).status,'recovery-required');assert.deepEqual(f.config,foreign);
});

test('startup recovers session journal only if owned and never resumes learning',async()=>{
  const f=setup();await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  for(let n=0;n<3;n++) await sample(f,n);
  assert.equal(route(f.config,'media.example',f.clock),'DIRECT');
  assert.equal((await f.runtime.init()).status,'off');assert.deepEqual(f.config,f.baseline);assert.equal(f.journal,null);
  assert.equal(f.runtime.getStatus().recoveryNotice,'worker-restored');
  assert.equal(await sample(f,99),false);
  await f.runtime.start({consent:true,directTrialConsent:true});assert.equal(f.runtime.getStatus().recoveryNotice,undefined);
});

test('stopping during delayed permission check prevents start and writes nothing',async()=>{
  const f=setup();let release;const wait=new Promise(resolve=>{release=resolve;});
  const writer={recover:async()=>({status:'nothing'}),stop:async()=>({status:'nothing'}),start:async()=>{throw new Error('unexpected start');}};
  const runtime=createSmartBetaRuntime({writer,readSettings:async()=>settings,hasPermissions:()=>wait,isRegularTab:async()=>true});
  await runtime.init();const starting=runtime.start({consent:true,directTrialConsent:true});await runtime.stop();release(true);
  assert.equal((await starting).status,'cancelled');assert.equal(runtime.getStatus().status,'off');assert.equal(f.writes.length,0);
});

test('superseded initialization cannot change the status of a later operation',async()=>{
  let release, entered;const waiting=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  const writer={recover:async()=>{entered();await waiting;return {status:'restored'};},manual:async()=>({status:'unconfirmed'})};
  const runtime=createSmartBetaRuntime({writer,readSettings:async()=>settings,hasPermissions:async()=>true,isRegularTab:async()=>true});
  const init=runtime.init();await started;
  assert.equal((await runtime.manual({mode:'direct'})).status,'unconfirmed');
  release();assert.equal((await init).status,'cancelled');
  assert.equal(runtime.getStatus().status,'recovery-required');
});

test('automatic plan detects a foreign proxy configuration and stops without overwriting it',async()=>{
  const f=setup();await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);await sample(f,2);
  const foreign={mode:'pac_script',pacScript:{data:'external',mandatory:true}};f.config=foreign;
  await sample(f,3);
  assert.deepEqual(f.config,foreign);assert.equal(f.runtime.getStatus().status,'recovery-required');
});

test('control change is detected without waiting for another sample',async()=>{
  const f=setup();await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const foreign={mode:'pac_script',pacScript:{data:'external',mandatory:true}};f.config=foreign;
  assert.equal((await f.runtime.checkControl()).status,'recovery-required');assert.deepEqual(f.config,foreign);
});


test('paired comparison alternates configurations, pauses learning and restores smart PAC',async()=>{
  let f, calls=[];
  f=setup(async url=>{calls.push({url,config:structuredClone(f.config)});return {ok:true,ms:25};});
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});const smart=structuredClone(f.config);
  const before=f.writes.length;
  assert.equal((await f.runtime.compare({targets:['https://site.example/'],consent:false})).status,'consent-required');
  assert.equal((await f.runtime.compare({targets:['https://site.example/?secret=1'],consent:true})).status,'invalid-targets');
  assert.equal(f.writes.length,before);
  const result=await f.runtime.compare({targets:['https://site.example/'],consent:true});
  assert.equal(result.status,'completed');assert.equal(calls.length,6);
  assert.deepEqual(calls.map(c=>c.config.mode==='direct'?'direct':route(c.config,'direct.example',f.clock)),['PROXY 127.0.0.1:7890','direct','direct','PROXY 127.0.0.1:7890','PROXY 127.0.0.1:7890','direct']);
  assert.deepEqual(f.config,smart);assert.equal(f.runtime.getStatus().status,'active');assert.equal(f.runtime.getStatus().comparing,false);
  assert.equal(result.results[0].proxy.successes,3);assert.equal(result.results[0].direct.successes,3);
  assert.equal(result.results[0].recommendation,'proxy');
  assert.equal(JSON.stringify(result).includes('site.example'),false);
});

test('stop during comparison aborts and restores baseline without late writes',async()=>{
  let begin;const entered=new Promise(resolve=>{begin=resolve;});
  const f=setup((_url,signal)=>new Promise(resolve=>{begin();signal.addEventListener('abort',()=>resolve({ok:false}),{once:true});}));
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const comparing=f.runtime.compare({targets:['https://site.example/'],consent:true});await entered;
  assert.equal(f.runtime.getStatus().comparing,true);
  assert.equal((await f.runtime.stop()).status,'off');
  await comparing;assert.deepEqual(f.config,f.baseline);assert.equal(f.runtime.getStatus().status,'off');assert.equal(f.journal,null);
});

test('foreign proxy during comparison invalidates results and is not overwritten',async()=>{
  let f;const foreign={mode:'pac_script',pacScript:{data:'foreign',mandatory:true}};
  f=setup(async()=>{f.config=foreign;return {ok:true,ms:10};});
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const result=await f.runtime.compare({targets:['https://site.example/'],consent:true});
  assert.equal(result.status,'recovery-required');assert.deepEqual(f.config,foreign);assert.equal(f.runtime.getStatus().status,'recovery-required');
});

test('cancel during comparison restores the smart PAC and produces no partial report',async()=>{
  let begin;const entered=new Promise(resolve=>{begin=resolve;});
  const f=setup((_url,signal)=>new Promise(resolve=>{begin();signal.addEventListener('abort',()=>resolve({ok:false}),{once:true});}));
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});const smart=structuredClone(f.config);
  const comparing=f.runtime.compare({targets:['https://site.example/'],consent:true});await entered;
  assert.equal(f.runtime.cancelComparison().status,'cancelling');
  const result=await comparing;assert.deepEqual(result,{status:'cancelled'});assert.deepEqual(f.config,smart);
  assert.equal(f.runtime.getStatus().comparing,false);assert.equal(f.runtime.getStatus().status,'active');
});


test('explicit opt-in saves local learning and reconstructs it without resuming direct',async()=>{
  let saved=null,writes=0;const store={read:async()=>structuredClone(saved),write:async value=>{saved=structuredClone(value);writes++;},clear:async()=>{saved=null;}};
  const f=setup(null,store);await f.runtime.init();
  await f.runtime.start({consent:true,directTrialConsent:true});await sample(f,1);await f.runtime.stop();
  assert.equal(writes,0,'default is not to save');
  await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  await sample(f,2);await sample(f,3);await sample(f,4);
  assert.equal(route(f.config,'media.example',f.clock),'DIRECT');
  await f.runtime.stop();assert.ok(saved);assert.equal(JSON.stringify(saved).includes('private=secret'),false);
  assert.equal(saved.learning.domains[0].host,'media.example');
  await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  assert.equal(f.runtime.getStatus().memoryLoaded,1);
  assert.equal(route(f.config,'media.example',f.clock),'PROXY 127.0.0.1:7890');
  assert.equal(f.runtime.getStatus().progress.cooldowns,1);
  assert.equal((await f.runtime.clearSavedLearning()).status,'not-ready');
  await f.runtime.stop();assert.equal((await f.runtime.clearSavedLearning()).status,'cleared');assert.equal(saved,null);
});

test('saved learning from a different proxy config is not imported',async()=>{
  let saved=null;const store={read:async()=>saved,write:async x=>{saved=structuredClone(x)},clear:async()=>{saved=null}};
  const f=setup(null,store);await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  await sample(f,1);await f.runtime.stop();saved.baselineHash='foreign';
  await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});assert.equal(f.runtime.getStatus().memoryLoaded,0);assert.equal(f.runtime.getStatus().memoryRejected,true);
  const old=structuredClone(saved);await f.runtime.stop();assert.deepEqual(saved,old,'empty session must not erase unmatched learning');
});

test('failed local read prevents opting into persistence and performs no proxy writes',async()=>{
  const store={read:async()=>{throw Error('blocked');},write:async()=>{},clear:async()=>{}};
  const f=setup(null,store);await f.runtime.init();
  assert.equal((await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true})).status,'memory-unavailable');
  assert.equal(f.runtime.getStatus().status,'off');assert.equal(f.writes.length,0);
});


test('local data survives worker reinitialization after a completed checkpoint write',async()=>{
  let saved=null;const store={read:async()=>structuredClone(saved),write:async value=>{saved=structuredClone(value)},clear:async()=>{saved=null;}};
  const f=setup(null,store);await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  await sample(f,1);await new Promise(resolve=>setTimeout(resolve,1200));assert.ok(saved);
  assert.equal((await f.runtime.init()).status,'off');
  await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  assert.equal(f.runtime.getStatus().memoryLoaded,1);assert.equal(f.runtime.getStatus().progress.proxySamples,1);
  await f.runtime.stop();
});

test('user can apply a fresh comparison to its tested domain only; stop restores ordinary configuration',async()=>{
  let f;f=setup(async()=>({ok:true,ms:f.config.mode==='direct'?100:300}));
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const smart=structuredClone(f.config),result=await f.runtime.compare({targets:['https://site.example/path'],consent:true});
  assert.equal(result.results[0].recommendation,'direct');assert.deepEqual(f.config,smart);
  assert.equal((await f.runtime.applyRecommendation({target:1})).status,'consent-required');
  assert.equal((await f.runtime.applyRecommendation({target:1,consent:true,comparisonId:result.comparisonId})).status,'applied');
  assert.equal(route(f.config,'site.example',f.clock),'DIRECT');
  assert.equal(route(f.config,'other.example',f.clock),'PROXY 127.0.0.1:7890');
  assert.equal((await f.runtime.applyRecommendation({target:1,consent:true,comparisonId:result.comparisonId})).status,'expired');
  await f.runtime.stop();assert.deepEqual(f.config,f.baseline);
});

test('comparison recommendation expires and cannot override foreign control',async()=>{
  const f=setup(async()=>({ok:true,ms:100}));await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  let result=await f.runtime.compare({targets:['https://site.example/'],consent:true});f.advance(300001);
  assert.equal((await f.runtime.applyRecommendation({target:1,consent:true,comparisonId:result.comparisonId})).status,'expired');
  result=await f.runtime.compare({targets:['https://site.example/'],consent:true});
  const foreign={mode:'direct'};f.config=foreign;
  assert.equal((await f.runtime.applyRecommendation({target:1,consent:true,comparisonId:result.comparisonId})).status,'recovery-required');assert.deepEqual(f.config,foreign);
});


test('proxy comparison ignores bypass rules and disables direct fallback',async()=>{
  let f;const observed=[];const configured={...settings,failoverDirect:true,whitelist:[{host:'site.example',includeSubdomains:false}]};
  f=setup(async()=>{observed.push(f.config.mode==='direct'?'DIRECT':route(f.config,'site.example',f.clock));return {ok:true,ms:100};},null,configured);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const result=await f.runtime.compare({targets:['https://site.example/'],consent:true});
  assert.equal(result.status,'completed');
  assert.deepEqual(observed,['PROXY 127.0.0.1:7890','DIRECT','DIRECT','PROXY 127.0.0.1:7890','PROXY 127.0.0.1:7890','DIRECT']);
  await f.runtime.stop();
});

test('save failure warning clears after a later successful local write',async()=>{
  let writes=0,saved=null,firstWrite;
  const firstDone=new Promise(resolve=>{firstWrite=resolve;});
  const store={read:async()=>null,write:async value=>{
    writes++;
    if(writes===1){firstWrite();throw new Error('temporary storage error');}
    saved=structuredClone(value);
  },clear:async()=>{saved=null;}};
  const f=setup(null,store);await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  await sample(f,1);await firstDone;
  // Let the write rejection settle through the serialized save queue.
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.runtime.getStatus().memoryFailed,true);
  const result=await f.runtime.stop();
  assert.equal(result.status,'off');assert.ok(saved);assert.equal(result.memoryFailed,false);
});


test('old comparison cannot apply a newer panel result',async()=>{
  const f=setup(async()=>({ok:true,ms:100}));await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const first=await f.runtime.compare({targets:['https://first.example/'],consent:true});
  const second=await f.runtime.compare({targets:['https://second.example/'],consent:true});
  assert.notEqual(first.comparisonId,second.comparisonId);
  const before=structuredClone(f.config);
  assert.equal((await f.runtime.applyRecommendation({target:1,consent:true,comparisonId:first.comparisonId})).status,'expired');
  assert.equal((await f.runtime.applyRecommendation({target:1,consent:true})).status,'expired');
  assert.deepEqual(f.config,before);
  assert.equal((await f.runtime.applyRecommendation({target:1,consent:true,comparisonId:second.comparisonId})).status,'applied');
  await f.runtime.stop();
});

test('manual write response loss after beta restore stays recovery-required',async()=>{
  let proxy=buildChromeProxyConfig(settings), journal=null, loseResponse=false;
  const io={readProxy:async()=>({levelOfControl:'controlled_by_this_extension',value:structuredClone(proxy)}),
    writeProxy:async value=>{proxy=structuredClone(value);if(loseResponse && value.mode==='direct')throw Error('response lost');},
    readJournal:async()=>structuredClone(journal),writeJournal:async value=>{journal=structuredClone(value)},clearJournal:async()=>{journal=null}};
  const create=()=>createSmartBetaRuntime({writer:createSmartBetaWriter(io),readSettings:async()=>settings,hasPermissions:async()=>true,isRegularTab:async()=>true});
  const runtime=create();await runtime.init();await runtime.start({consent:true,directTrialConsent:true});loseResponse=true;
  assert.equal((await runtime.manual({mode:'direct'})).status,'failed');assert.equal(proxy.mode,'direct');
  assert.equal((await runtime.stop()).status,'recovery-required');assert.equal((await create().init()).status,'recovery-required');
  assert.equal(proxy.mode,'direct');loseResponse=false;
  assert.equal((await runtime.manual({mode:'direct'})).status,'unchanged');assert.equal(journal,null);
});

test('background worker restart resumes the trial and keeps session learning',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();
  await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);await sample(f,2);await sample(f,3);
  assert.equal(route(f.config,'media.example',f.clock),'DIRECT');
  // The debounced session snapshot may lose the newest events; older progress survives.
  await new Promise(resolve=>setTimeout(resolve,1200));
  const snapshot=session.get();assert.ok(snapshot);assert.equal(snapshot.state,'active');
  assert.equal(snapshot.learning.domains[0].host,'media.example');
  const restarted=f.restart();
  const result=await restarted.init();
  assert.equal(result.status,'active');assert.equal(result.recovery,'restored');
  assert.equal(restarted.getStatus().recoveryNotice,'worker-resumed');
  assert.equal(restarted.getStatus().status,'active');
  // Historical evidence only: the interrupted direct trial becomes a cooldown,
  // while the proxy samples survive as comparison statistics.
  assert.equal(route(f.config,'media.example',f.clock),'PROXY 127.0.0.1:7890');
  assert.equal(restarted.getStatus().progress.cooldowns,1);
  assert.equal(restarted.getStatus().progress.proxySamples,3);
  assert.equal((await restarted.stop()).status,'off');
  assert.equal(session.get(),null);
});

test('the proxy-failure risk option is opt-in, persisted and switchable while running',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();
  assert.deepEqual(await f.runtime.setProxyFailureTrialConsent(true),{status:'not-ready'});
  assert.equal((await f.runtime.start({consent:true,directTrialConsent:true})).status,'started');
  assert.equal(f.runtime.getStatus().proxyFailureTrialConsent,false);
  assert.equal(session.get().proxyFailureTrialConsent,false);
  // Mid-session toggle flips the flag and re-saves the session snapshot.
  assert.deepEqual(await f.runtime.setProxyFailureTrialConsent(true),{status:'set',proxyFailureTrialConsent:true});
  assert.equal(f.runtime.getStatus().proxyFailureTrialConsent,true);
  assert.equal(session.get().proxyFailureTrialConsent,true);
  // Started with the option, a worker restart resumes with it.
  const restarted=f.restart();
  const result=await restarted.init();
  assert.equal(result.status,'active');
  assert.equal(restarted.getStatus().proxyFailureTrialConsent,true);
  // Turning it back off persists too; the toggle never rewrites routes.
  assert.deepEqual(await restarted.setProxyFailureTrialConsent(false),{status:'set',proxyFailureTrialConsent:false});
  assert.equal(session.get().proxyFailureTrialConsent,false);
  assert.equal(route(f.config,'media.example',f.clock),'PROXY 127.0.0.1:7890');
  assert.equal((await restarted.stop()).status,'off');
});

test('dead proxy end-to-end: failures stay stuck by default, the risk option recovers through measured trials',async()=>{
  const f=setup();await f.runtime.init();
  assert.equal((await f.runtime.start({consent:true,directTrialConsent:true})).status,'started');
  // The proxy is dead: every attempt fails. Default behaviour never opens a
  // direct trial, the host is stuck, and the summary only reports a count.
  for(let n=1;n<=3;n++) assert.equal(await fail(f,n),true);
  assert.equal(route(f.config,'media.example',f.clock),'PROXY 127.0.0.1:7890');
  const stuck=f.runtime.getStatus().progress;
  assert.equal(stuck.stuckDomains,1);assert.equal(stuck.trials,0);assert.equal(stuck.proxySamples,0);
  assert.equal(JSON.stringify(stuck).includes('media.example'),false);
  // Enabling the risk option mid-session lets the next failure start a trial.
  assert.deepEqual(await f.runtime.setProxyFailureTrialConsent(true),{status:'set',proxyFailureTrialConsent:true});
  assert.equal(await fail(f,4),true);
  assert.equal(route(f.config,'media.example',f.clock),'DIRECT');
  // One successful direct page load per trial, then back to the proxy.
  assert.equal(await sample(f,5),true);
  assert.equal(route(f.config,'media.example',f.clock),'PROXY 127.0.0.1:7890');
  for(let trial=2;trial<=3;trial++){
    f.advance(INTERVAL_MS+1000);
    assert.equal(await fail(f,5+trial),true,'the next failure retriggers after the interval');
    assert.equal(route(f.config,'media.example',f.clock),'DIRECT');
    assert.equal(await sample(f,20+trial),true);
    assert.equal(route(f.config,'media.example',f.clock),trial<3?'PROXY 127.0.0.1:7890':'DIRECT');
  }
  // Three completed trials with only direct successes settle into a measured
  // direct decision: the proxy path for this host never once worked.
  const decided=f.runtime.getStatus().progress;
  assert.equal(decided.decisions,1);assert.equal(decided.trials,0);
  // The decision outlives any trial window and is not an active trial.
  f.advance(5*60*1000);
  assert.equal(route(f.config,'media.example',f.clock),'DIRECT');
  assert.equal((await f.runtime.stop()).status,'off');
});

test('a user stop is never resumed by a stale session snapshot',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);
  assert.equal((await f.runtime.stop()).status,'off');
  assert.equal(session.get(),null);
  const restarted=f.restart();
  const result=await restarted.init();
  assert.equal(result.status,'off');assert.equal(restarted.getStatus().recoveryNotice,undefined);
  assert.equal(session.get(),null);
});

test('a stale snapshot without the writer journal cannot resume',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);
  // The writer session ended (a completed stop) but the snapshot clear was lost.
  f.dropJournal();
  assert.ok(session.get());
  const restarted=f.restart();
  assert.equal((await restarted.init()).status,'off');
  assert.equal(session.get(),null);
});

test('a wake after permission revocation does not resume',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);
  f.deny();
  const restarted=f.restart();
  assert.equal((await restarted.init()).status,'off');
  assert.equal(session.get(),null);
});

test('a wake after settings changes does not resume the old session',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);
  const restarted=f.restart({...settings,port:'7891'});
  assert.equal((await restarted.init()).status,'off');
  assert.equal(session.get(),null);
});

test('a control conflict blocks resume and keeps the snapshot as evidence',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);
  const foreign={mode:'pac_script',pacScript:{data:'foreign',mandatory:true}};f.config=foreign;
  const restarted=f.restart();
  assert.equal((await restarted.init()).status,'recovery-required');
  assert.deepEqual(f.config,foreign);
  assert.ok(session.get());assert.equal(session.get().state,'active');
});

test('a session snapshot write failure is surfaced and clears after a later write',async()=>{
  const session=makeSession();session.failWrites=true;
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();
  assert.equal((await f.runtime.start({consent:true,directTrialConsent:true})).status,'started');
  assert.equal(f.runtime.getStatus().status,'active');
  assert.equal(f.runtime.getStatus().sessionFailed,true);
  session.failWrites=false;
  await sample(f,1);await new Promise(resolve=>setTimeout(resolve,1200));
  assert.equal(f.runtime.getStatus().sessionFailed,false);
  assert.ok(session.get());
  assert.equal((await f.runtime.stop()).status,'off');
});

test('a failed snapshot clear falls back to a stopping marker that never resumes',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);
  session.failClear=true;
  assert.equal((await f.runtime.stop()).status,'off');
  assert.equal(session.get().state,'stopping');
  assert.equal(f.runtime.getStatus().sessionFailed,false);
  session.failClear=false;
  const restarted=f.restart();
  assert.equal((await restarted.init()).status,'off');
  assert.equal(session.get(),null);
});

test('the session snapshot works without local opt-in while local storage stays untouched',async()=>{
  let writes=0;const store={read:async()=>null,write:async()=>{writes++;},clear:async()=>{}};
  const session=makeSession();
  const f=setup(null,store,settings,session.store);
  await f.runtime.init();
  assert.equal((await f.runtime.start({consent:true,directTrialConsent:true})).status,'started');
  assert.ok(session.get());assert.equal(session.get().saveLearning,false);
  assert.equal(writes,0,'local persistence stays behind the explicit checkbox');
  await f.runtime.stop();assert.equal(session.get(),null);assert.equal(writes,0);
});

test('a manual proxy takeover ends the session and never resumes',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);
  assert.equal((await f.runtime.manual({mode:'direct'})).status,'applied');
  assert.equal(session.get(),null);
  assert.deepEqual(f.config,{mode:'direct'});
  const restarted=f.restart();
  assert.equal((await restarted.init()).status,'off');
  assert.equal(session.get(),null);
});

test('an expired session snapshot is discarded at wake',async()=>{
  const session=makeSession();
  const f=setup(null,null,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  await sample(f,1);
  f.advance(25*60*60*1000);
  const restarted=f.restart();
  assert.equal((await restarted.init()).status,'off');
  assert.equal(session.get(),null);
});

test('evaluation window restores smart configuration and never creates a route recommendation',async()=>{
  let f,calls=0;
  f=setup(async()=>{calls++;return {ok:true,ms:50};});
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});const smart=structuredClone(f.config);
  const epoch=f.runtime.getStatus().evaluationEpoch;
  assert.equal((await f.runtime.compare({targets:['https://evaluation.example/path'],consent:true,evaluationOnly:true,epoch:'stale'})).status,'not-ready');
  const result=await f.runtime.compare({targets:['https://evaluation.example/path'],consent:true,evaluationOnly:true,epoch});
  assert.equal(result.status,'completed');assert.equal(calls,6);assert.deepEqual(f.config,smart);
  assert.deepEqual(result.results,[{target:1,proxy:[50,50,50],direct:[50,50,50]}]);
  assert.equal(result.comparisonId,undefined);assert.doesNotMatch(JSON.stringify(result),/evaluation\.example|path/);
  assert.equal((await f.runtime.applyRecommendation({target:1,consent:true,comparisonId:'anything'})).status,'not-ready');
});

test('manual rules stay consistent across PAC, currentRoute and recommendations',async()=>{
  let f;f=setup(async()=>({ok:true,ms:f.config.mode==='direct'?100:300}));await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  assert.equal(route(f.config,'direct.example',f.clock),'DIRECT');
  assert.equal(route(f.config,'force.example',f.clock),'PROXY 127.0.0.1:7890');
  assert.equal((await f.runtime.currentRoute('direct.example')).route,'direct');
  assert.equal((await f.runtime.currentRoute('force.example')).route,'proxy');
  const result=await f.runtime.compare({targets:['https://direct.example/','https://force.example/','https://free.example/'],consent:true});
  assert.equal(result.status,'completed');
  assert.equal(result.results[0].recommendation,'direct');
  assert.deepEqual(result.results.map(row=>!!row.manualRule),[true,true,false]);
  const before=f.writes.length;
  for(const target of [1,2]){
    assert.equal((await f.runtime.applyRecommendation({target,consent:true,comparisonId:result.comparisonId})).status,'unavailable');
  }
  assert.equal(f.writes.length,before);
  assert.equal((await f.runtime.applyRecommendation({target:3,consent:true,comparisonId:result.comparisonId})).status,'applied');
  assert.equal(route(f.config,'free.example',f.clock),'DIRECT');
  await f.runtime.stop();
});

test('current smart route is a verified configuration snapshot, not an asserted physical exit',async()=>{
  const f=setup();await f.runtime.init();
  assert.equal((await f.runtime.currentRoute('media.example')).route,'unknown');
  await f.runtime.start({consent:true,directTrialConsent:true});
  assert.equal((await f.runtime.currentRoute('media.example')).route,'proxy');
  assert.equal((await f.runtime.currentRoute('localhost')).route,'direct');
  assert.equal((await f.runtime.currentRoute('https://media.example/private')).route,'unknown');
  await sample(f,1);await sample(f,2);await sample(f,3);
  assert.equal((await f.runtime.currentRoute('media.example')).route,'direct');
  f.config={mode:'pac_script',pacScript:{data:'foreign',mandatory:true}};
  assert.equal((await f.runtime.currentRoute('media.example')).route,'unknown');
});

test('saved samples survive stopping and restarting both the extension and browser session',async()=>{
  let stored=null;const local={read:async()=>structuredClone(stored),write:async value=>{stored=structuredClone(value)},clear:async()=>{stored=null}};
  const session=makeSession(),f=setup(null,local,settings,session.store);
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  await sample(f,1);await sample(f,2);await f.runtime.stop();
  assert.equal(stored.learning.domains.length,1);assert.equal(session.get(),null);
  await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  assert.equal(f.runtime.getStatus().memoryLoaded,1);assert.equal(f.runtime.getStatus().progress.proxySamples,2);
  await f.runtime.stop();f.restart();await f.runtime.init();
  await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});
  assert.equal(f.runtime.getStatus().memoryLoaded,1);assert.equal(f.runtime.getStatus().progress.proxySamples,2);
  await f.runtime.stop();
});


test('expiry is evaluated against the installed PAC for each host without rewriting it',async()=>{
  const f=setup();await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  for(let n=0;n<3;n++)await sample(f,n);
  const writes=f.writes.length;
  f.advance(120001);
  f.runtime.getStatus();
  for(const host of ['media.example','direct.example','force.example','other.example']) {
    const want=route(f.config,host,f.clock)==='DIRECT'?'direct':'proxy';
    assert.equal((await f.runtime.currentRoute(host)).route,want);
  }
  assert.equal(f.writes.length,writes);
});

test('closing another window cannot abort an evaluation in progress',async()=>{
  let enter;const started=new Promise(resolve=>{enter=resolve;});
  const f=setup((_url,signal)=>new Promise(resolve=>{enter();signal.addEventListener('abort',()=>resolve({ok:false}),{once:true});}));
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const epoch=f.runtime.getStatus().evaluationEpoch;
  const task=f.runtime.compare({targets:['https://sample.example/'],owner:'owner',evaluationOnly:true,consent:true,epoch});
  await started;
  assert.equal(f.runtime.cancelComparison('unrelated').status,'not-running');
  assert.equal(f.runtime.cancelComparison().status,'not-running');
  assert.equal(f.runtime.getStatus().comparing,true);
  assert.equal(f.runtime.cancelComparison('owner').status,'cancelling');
  assert.equal((await task).status,'cancelled');
});
