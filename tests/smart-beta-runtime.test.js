import test from 'node:test';
import assert from 'node:assert/strict';
import {createSmartBetaRuntime} from '../src/smart-beta-runtime.js';
import {createSmartBetaWriter} from '../src/smart-beta-writer.js';
import {buildChromeProxyConfig} from '../src/core.js';

const settings={mode:'proxy',scheme:'http',host:'127.0.0.1',port:'7890',whitelist:[{host:'direct.example',includeSubdomains:false}],blacklist:[{host:'force.example',includeSubdomains:false}]};
const event={url:'https://media.example/image?private=secret',method:'GET',tabId:1,type:'image',requestId:'x',timeStamp:100};
function setup(probe,learningStore){
  const baseline=buildChromeProxyConfig(settings);let config=structuredClone(baseline),journal=null,clock=1000,permission=true;const writes=[];
  const io={readProxy:async()=>({levelOfControl:'controlled_by_this_extension',value:structuredClone(config)}),
    writeProxy:async value=>{config=structuredClone(value);writes.push(config);},readJournal:async()=>structuredClone(journal),
    writeJournal:async value=>{journal=structuredClone(value);},clearJournal:async()=>{journal=null;}};
  const writer=createSmartBetaWriter(io);
  const runtime=createSmartBetaRuntime({writer,readSettings:async()=>settings,hasPermissions:async()=>permission,isRegularTab:async id=>id===1,now:()=>clock,...(probe?{probe}:{}),...(learningStore?{learningStore}:{})});
  return {runtime,baseline,writes,get config(){return config;},set config(value){config=value;},get journal(){return journal;},tick(){clock++;},advance(ms){clock+=ms;},deny(){permission=false;},get clock(){return clock;}};
}
function route(config,host,now) {return new Function('Date',`${config.pacScript.data}\nreturn FindProxyForURL` )({now:()=>now})(`https://${host}/`,host);}
async function sample(f,n,tabId=1) {
  const d={...event,requestId:String(n),tabId}; f.runtime.before(d);
  f.runtime.headers({...d,responseHeaders:[{name:'Content-Length',value:'1024'}]});f.tick();
  return f.runtime.complete({...d,timeStamp:600,statusCode:200,fromCache:false});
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
  assert.equal(route(f.config,'direct.example',f.clock),'PROXY 127.0.0.1:7890');
  assert.equal(await sample(f,1),true);assert.equal(await sample(f,2),true);assert.equal(await sample(f,3),true);
  assert.equal(route(f.config,'media.example',f.clock),'DIRECT');
  assert.equal(await sample(f,4),true);assert.equal(route(f.config,'media.example',f.clock),'PROXY 127.0.0.1:7890');
  const stopped=await f.runtime.stop(); assert.equal(stopped.status,'off');assert.deepEqual(f.config,f.baseline);assert.equal(f.journal,null);
  assert.equal(route(f.config,'direct.example',f.clock),'DIRECT');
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
  assert.equal(result.status,'completed');assert.equal(calls.length,8);
  assert.deepEqual(calls.map(c=>JSON.stringify(c.config)===JSON.stringify(f.baseline)),[true,false,false,true,true,false,false,true]);
  assert.deepEqual(f.config,smart);assert.equal(f.runtime.getStatus().status,'active');assert.equal(f.runtime.getStatus().comparing,false);
  assert.equal(result.results[0].baseline.successes,4);assert.equal(result.results[0].smart.successes,4);
  assert.deepEqual(result.planned,['proxy']);assert.deepEqual(result.baselinePlanned,['proxy']);assert.deepEqual(result.planExpired,[false]);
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


test('comparison reports configured baseline and smart plans separately',async()=>{
  const f=setup(async()=>({ok:true,ms:5}));await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const report=await f.runtime.compare({targets:['https://direct.example/'],consent:true});
  assert.equal(report.status,'completed');assert.deepEqual(report.baselinePlanned,['direct']);assert.deepEqual(report.planned,['proxy']);
});


test('comparison marks a direct trial expiring during measurement as uninterpretable',async()=>{
  let f,probes=0;f=setup(async()=>{if(++probes===1)f.advance(121000);return {ok:true,ms:10};});
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  for(let n=0;n<3;n++)await sample(f,n);
  const result=await f.runtime.compare({targets:['https://media.example/'],consent:true});
  assert.equal(result.status,'completed');assert.deepEqual(result.planned,['direct']);assert.deepEqual(result.planExpired,[true]);
  assert.equal(JSON.stringify(result).includes('media.example'),false);
});

test('comparison reports clock rollback as uncertain instead of claiming a route difference',async()=>{
  let f,probes=0;f=setup(async()=>{if(++probes===1)f.advance(-100);return {ok:true,ms:10};});
  await f.runtime.init();await f.runtime.start({consent:true,directTrialConsent:true});
  const result=await f.runtime.compare({targets:['https://direct.example/'],consent:true});
  assert.equal(result.status,'completed');assert.deepEqual(result.planExpired,[true]);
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
  await f.runtime.start({consent:true,directTrialConsent:true,saveLearning:true});assert.equal(f.runtime.getStatus().memoryLoaded,0);
  await f.runtime.stop();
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
