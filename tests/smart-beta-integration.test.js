import test from 'node:test';
import assert from 'node:assert/strict';
import {setupSmartBeta} from '../src/smart-beta-integration.js';
import {buildChromeProxyConfig} from '../src/core.js';

function setup({granted=false,mode='proxy',saveFails=false}={}) {
  let settings={mode,scheme:'http',host:'127.0.0.1',port:'7890',whitelist:[],blacklist:[]};
  let proxy=buildChromeProxyConfig(settings), session={},permission=granted, integration, control='controlled_by_this_extension', writeFails=false;
  const events={};
  for(const name of ['onBeforeRequest','onHeadersReceived','onBeforeRedirect','onCompleted','onErrorOccurred']) {
    const listeners=new Set();events[name]={addListener(fn){listeners.add(fn);},removeListener(fn){listeners.delete(fn);},emit(d){for(const fn of listeners)fn(d);},get size(){return listeners.size;}};
  }
  const api={webRequest:events,proxy:{settings:{async get(){return {levelOfControl:control,value:structuredClone(proxy)};},
    async set({value}){if(writeFails)throw Error('proxy write blocked');proxy=structuredClone(value);integration?.proxyChanged();}}},
    storage:{local:{async get(){return {settings};},async set(value){if(saveFails)throw Error('storage failed');settings=structuredClone(value.settings);}},session:{async get(key){return {[key]:structuredClone(session[key])};},async set(value){session={...session,...structuredClone(value)};},async remove(key){delete session[key];}}},
    permissions:{async contains(){return permission;}},tabs:{async get(id){return {id,incognito:id!==1};}}};
  integration=setupSmartBeta(api);
  // A reboot builds a fresh adapter over the same fake storage and proxy: the
  // runtime memory of an MV3 worker restart is lost, the stores survive.
  return {api,events,get integration(){return integration;},reboot(){integration=setupSmartBeta(api);return integration;},get settings(){return settings;},set control(v){control=v;},set writeFails(v){writeFails=v;},get proxy(){return proxy;},set proxy(v){proxy=v;},grant(){permission=true;},deny(){permission=false;},get session(){return session;}};
}
const event={url:'https://route.example/a?secret=1',method:'GET',tabId:1,type:'image',requestId:'1',timeStamp:100};
function delay(){return new Promise(resolve=>setImmediate(resolve));}

test('browser adapter requires explicit consent and optional permissions; starts off',async()=>{
  const f=setup();assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');
  assert.equal((await f.integration.handle({type:'SMART_BETA_START'})).status,'consent-required');
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'permission-required');
  assert.deepEqual(f.session,{});f.grant();f.integration.permissionsAdded();
  for(const ev of Object.values(f.events)) assert.equal(ev.size,1,'listeners are not duplicated');
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'started');
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'active');
  assert.equal((await f.integration.handle({type:'SMART_BETA_STOP'})).status,'off');assert.deepEqual(f.session,{});
});

test('browser permission removal stops and restores beta config',async()=>{
  const f=setup({granted:true});const baseline=structuredClone(f.proxy);
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'started');
  f.deny();f.integration.permissionsRemoved();
  for(let i=0;i<20 && (await f.integration.handle({type:'SMART_BETA_STATUS'})).status!=='off';i++) await delay();
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');assert.deepEqual(f.proxy,baseline);assert.deepEqual(f.session,{});
});

test('the failure-trial risk toggle round-trips through integration messages',async()=>{
  const f=setup({granted:true});
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).proxyFailureTrialConsent,false);
  assert.equal((await f.integration.handle({type:'SMART_BETA_FAILURE_TRIAL_CONSENT',enabled:true})).status,'not-ready');
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true,proxyFailureTrialConsent:true})).status,'started');
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).proxyFailureTrialConsent,true);
  const off=await f.integration.handle({type:'SMART_BETA_FAILURE_TRIAL_CONSENT',enabled:false});
  assert.equal(off.status,'set');assert.equal(off.proxyFailureTrialConsent,false);
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).proxyFailureTrialConsent,false);
  assert.equal((await f.integration.handle({type:'SMART_BETA_STOP'})).status,'off');
});

test('browser adapter detects foreign control and preserves it',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  const foreign={mode:'pac_script',pacScript:{data:'foreign',mandatory:true}};f.proxy=foreign;f.integration.proxyChanged();
  for(let i=0;i<20 && (await f.integration.handle({type:'SMART_BETA_STATUS'})).status!=='recovery-required';i++)await delay();
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'recovery-required');
  assert.deepEqual(f.proxy,foreign);
});

test('explicit manual changes use same queue, terminate beta and apply chosen configuration',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  assert.equal((await f.integration.handle({type:'MANUAL_PROXY_WRITE',value:{mode:'direct'},settings:{...f.settings,mode:'direct'}})).status,'applied');
  assert.deepEqual(f.proxy,{mode:'direct'});assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');
});

test('own change notifications do not stop an active beta',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  for(let n=0;n<3;n++) {
    const d={...event,requestId:String(n)};
    f.events.onBeforeRequest.emit(d);f.events.onHeadersReceived.emit({...d,responseHeaders:[{name:'Content-Length',value:'1024'}]});
    f.events.onCompleted.emit({...d,timeStamp:600,statusCode:200,fromCache:false});
    for(let i=0;i<8;i++)await delay();
  }
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'active');
  const script=f.proxy.pacScript.data;
  const route=new Function(`${script}\nreturn FindProxyForURL`)();
  assert.equal(route(event.url,'route.example'),'DIRECT');
});

test('route indicators are conservative while beta is active or control is uncertain',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(f.integration.uncertainRoute(),false);
  assert.equal(f.integration.iconOverride(),null,'off shows the plain route again');
  await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  assert.equal(f.integration.uncertainRoute(),true);
  assert.equal(f.integration.iconOverride(),'smart','a running trial shows the star, not "unknown"');
  f.proxy={mode:'pac_script',pacScript:{data:'external',mandatory:true}};f.integration.proxyChanged();
  for(let i=0;i<20 && (await f.integration.handle({type:'SMART_BETA_STATUS'})).status!=='recovery-required';i++)await delay();
  assert.equal(f.integration.uncertainRoute(),true);
  assert.equal(f.integration.iconOverride(),'unknown','an uncertain trial still shows unknown');
});

test('sample count contains no browsing details and resets when stopped',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  const d={...event,requestId:'sample'};f.events.onBeforeRequest.emit(d);f.events.onHeadersReceived.emit({...d,responseHeaders:[{name:'Content-Length',value:'1024'}]});f.events.onCompleted.emit({...d,timeStamp:600,statusCode:200,fromCache:false});
  for(let i=0;i<10;i++)await delay();
  const state=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(state.observations,1);assert.equal(JSON.stringify(state).includes('route.example'),false);
  await f.integration.handle({type:'SMART_BETA_STOP'});assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).observations,0);
});


test('beta cannot silently switch direct mode to proxy mode',async()=>{
  const f=setup({granted:true,mode:'direct'});const before=structuredClone(f.proxy);
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'proxy-mode-required');
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');
  assert.deepEqual(f.proxy,before);assert.deepEqual(f.session,{});
});

test('status reports aggregate phase without leaking host or URL and clears on stop',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  for(let n=0;n<3;n++){
    const d={...event,requestId:`phase${n}`};f.events.onBeforeRequest.emit(d);
    f.events.onHeadersReceived.emit({...d,responseHeaders:[{name:'Content-Length',value:'1024'}]});
    f.events.onCompleted.emit({...d,timeStamp:600,statusCode:200,fromCache:false});
    for(let i=0;i<10;i++)await delay();
  }
  const state=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.deepEqual(state.progress,{domains:1,proxySamples:3,directSamples:0,trials:1,decisions:0,cooldowns:0,stuckDomains:0,comparisonGroups:{total:0,directLower:0,proxyLower:0,similar:0}});
  assert.equal(JSON.stringify(state).includes('route.example'),false);
  assert.equal(JSON.stringify(state).includes('secret'),false);
  await f.integration.handle({type:'SMART_BETA_STOP'});
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).progress,undefined);
});

test('unusable HTTP response ends a direct trial without counting a sample or retrying',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  for(let n=0;n<3;n++){
    const d={...event,requestId:`success${n}`};f.events.onBeforeRequest.emit(d);
    f.events.onHeadersReceived.emit({...d,responseHeaders:[{name:'Content-Length',value:'1024'}]});
    f.events.onCompleted.emit({...d,timeStamp:600,statusCode:200,fromCache:false});
    for(let i=0;i<10;i++)await delay();
  }
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).progress.trials,1);
  const d={...event,requestId:'http-error'};f.events.onBeforeRequest.emit(d);
  f.events.onCompleted.emit({...d,timeStamp:600,statusCode:503,fromCache:false});
  for(let i=0;i<15;i++)await delay();
  const status=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(status.observations,3);assert.equal(status.progress.trials,0);assert.equal(status.progress.cooldowns,1);
  assert.equal(new Function(`${f.proxy.pacScript.data}\nreturn FindProxyForURL`)()(event.url,'route.example'),'PROXY 127.0.0.1:7890');
});

test('manual write validates the settings pair and persists it before journal clearance',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_STATUS'});
  const original=structuredClone(f.proxy);
  assert.equal((await f.integration.handle({type:'MANUAL_PROXY_WRITE',value:{mode:'direct'}})).status,'invalid-settings');
  assert.equal((await f.integration.handle({type:'MANUAL_PROXY_WRITE',value:{mode:'direct'},settings:f.settings})).status,'invalid-settings');
  assert.deepEqual(f.proxy,original);
  const changed={...f.settings,mode:'direct'};
  assert.equal((await f.integration.handle({type:'MANUAL_PROXY_WRITE',value:{mode:'direct'},settings:changed})).status,'applied');
  assert.deepEqual(f.proxy,{mode:'direct'});assert.equal(f.settings.mode,'direct');assert.deepEqual(f.session,{});
});

test('settings save failure leaves an uncertain journal even after proxy write succeeds',async()=>{
  const f=setup({granted:true,saveFails:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  const changed={...f.settings,mode:'direct'};
  assert.equal((await f.integration.handle({type:'MANUAL_PROXY_WRITE',value:{mode:'direct'},settings:changed})).status,'failed');
  assert.deepEqual(f.proxy,{mode:'direct'});assert.equal(f.settings.mode,'proxy');
  assert.equal(f.session.smartBetaSessionJournal.manualPending,true);
  assert.equal((await f.integration.handle({type:'SMART_BETA_STOP'})).status,'recovery-required');
});

test('a background worker restart resumes the trial with session learning intact',async()=>{
  const f=setup({granted:true});
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'started');
  // Three independent proxy samples start one direct trial for the domain.
  for(let n=0;n<3;n++){
    const d={...event,requestId:`restart${n}`};
    f.events.onBeforeRequest.emit(d);f.events.onHeadersReceived.emit({...d,responseHeaders:[{name:'Content-Length',value:'1024'}]});
    f.events.onCompleted.emit({...d,timeStamp:600,statusCode:200,fromCache:false});
    for(let i=0;i<10;i++)await delay();
  }
  // Let the debounced session snapshot land before the worker dies.
  await new Promise(resolve=>setTimeout(resolve,1200));
  const snapshot=f.session.smartBetaSession;
  assert.ok(snapshot);assert.equal(snapshot.state,'active');
  assert.equal(snapshot.learning.domains[0].host,'route.example');
  f.reboot();
  const status=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(status.status,'active');assert.equal(status.recoveryNotice,'worker-resumed');
  assert.equal(status.progress.domains,1);assert.equal(status.progress.proxySamples,3);
  // A direct decision is never revived: the interrupted trial cools down on proxy.
  assert.equal(status.progress.cooldowns,1);
  assert.equal((await f.integration.handle({type:'SMART_BETA_STOP'})).status,'off');
  assert.deepEqual(f.session,{});
});

test('a stopped trial stays stopped across a worker restart',async()=>{
  const f=setup({granted:true});
  await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  assert.equal((await f.integration.handle({type:'SMART_BETA_STOP'})).status,'off');
  f.reboot();
  const status=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(status.status,'off');
  assert.equal(Object.hasOwn(f.session,'smartBetaSession'),false);
});

test('permission removal ends the session so a restart cannot resume',async()=>{
  const f=setup({granted:true});
  await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  f.deny();f.integration.permissionsRemoved();
  for(let i=0;i<20 && (await f.integration.handle({type:'SMART_BETA_STATUS'})).status!=='off';i++) await delay();
  assert.deepEqual(f.session,{});
  f.reboot();
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');
  assert.equal(Object.hasOwn(f.session,'smartBetaSession'),false);
});


test('a conflicted restart requires explicit reapplication before the saved proxy is restored',async()=>{
  const f=setup({granted:true});
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'started');
  const foreign={mode:'pac_script',pacScript:{data:'foreign',mandatory:true}};
  f.proxy=foreign;f.reboot();
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'recovery-required');
  assert.deepEqual(f.proxy,foreign,'recovery never overwrites a foreign configuration');
  assert.equal((await f.integration.handle({type:'SMART_BETA_REAPPLY_NORMAL'})).status,'not-ready');
  assert.deepEqual(f.proxy,foreign,'no explicit consent means no write');
  assert.equal((await f.integration.handle({type:'SMART_BETA_REAPPLY_NORMAL',consent:true})).status,'applied');
  assert.deepEqual(f.proxy,buildChromeProxyConfig(f.settings));
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'started');
});

test('reapply is unavailable outside recovery and cannot turn direct mode into proxy',async()=>{
  const f=setup({granted:true,mode:'direct'});
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');
  assert.equal((await f.integration.handle({type:'SMART_BETA_REAPPLY_NORMAL',consent:true})).status,'not-ready');
  assert.deepEqual(f.proxy,{mode:'direct'});
});


test('no-journal mismatch requires explicit reapply and never changes proxy on start',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_STATUS'});
  const foreign={mode:'direct'};f.proxy=foreign;
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'conflict');
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'recovery-required');
  assert.deepEqual(f.proxy,foreign);assert.deepEqual(f.session,{});
  assert.equal((await f.integration.handle({type:'SMART_BETA_REAPPLY_NORMAL',consent:true})).status,'applied');
  assert.equal((await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true})).status,'started');
});

test('reapplication with blocked proxy control remains in recovery without claiming success',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  const foreign={mode:'direct'};f.proxy=foreign;f.control='not_controllable';f.reboot();
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'recovery-required');
  f.writeFails=true;
  assert.equal((await f.integration.handle({type:'SMART_BETA_REAPPLY_NORMAL',consent:true})).status,'failed');
  assert.deepEqual(f.proxy,foreign);
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'recovery-required');
  assert.equal(f.session.smartBetaSessionJournal.manualPending,true);
});

test('anonymous quality counters are session-only and reset after worker restart',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  const d={...event,requestId:'quality-private'};f.events.onBeforeRequest.emit(d);f.events.onHeadersReceived.emit({...d,responseHeaders:[{name:'Content-Length',value:'1024'}]});f.events.onCompleted.emit({...d,timeStamp:600,statusCode:200,fromCache:false});
  for(let i=0;i<10;i++)await delay();
  const before=await f.integration.handle({type:'SMART_BETA_STATUS'});assert.equal(before.diagnostics.proxySuccess,1);
  assert.doesNotMatch(JSON.stringify(before.diagnostics),/route\.example|secret|quality-private/);
  f.reboot();const after=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(after.status,'active');assert.equal(after.diagnostics.proxySuccess,0);
  await f.integration.handle({type:'SMART_BETA_STOP'});assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).diagnostics,undefined);
});

test('evaluation session token changes after restart and old windows cannot be submitted',async()=>{
  const f=setup({granted:true});await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
  const before=await f.integration.handle({type:'SMART_BETA_STATUS'});assert.equal(typeof before.evaluationEpoch,'string');
  f.reboot();const after=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(after.status,'active');assert.notEqual(after.evaluationEpoch,before.evaluationEpoch);
  const result=await f.integration.handle({type:'SMART_BETA_EVALUATE_WINDOW',targets:['https://example.com/'],consent:true,epoch:before.evaluationEpoch});
  assert.equal(result.status,'not-ready');
});
