import test from 'node:test';
import assert from 'node:assert/strict';
import {setupSmartBeta} from '../src/smart-beta-integration.js';
import {buildChromeProxyConfig} from '../src/core.js';

function setup({granted=false,mode='proxy',saveFails=false}={}) {
  let settings={mode,scheme:'http',host:'127.0.0.1',port:'7890',whitelist:[],blacklist:[]};
  let proxy=buildChromeProxyConfig(settings), session={},permission=granted, integration, control='controlled_by_this_extension', writeFails=false, permissionCallback=null, permissionRequests=0;
  const events={},local={},changes=new Set();
  for(const name of ['onBeforeRequest','onHeadersReceived','onBeforeRedirect','onCompleted','onErrorOccurred']) {
    const listeners=new Set();events[name]={addListener(fn){listeners.add(fn);},removeListener(fn){listeners.delete(fn);},emit(d){for(const fn of listeners)fn(d);},get size(){return listeners.size;}};
  }
  const api={webRequest:events,proxy:{settings:{async get(){return {levelOfControl:control,value:structuredClone(proxy)};},
    async set({value}){if(writeFails)throw Error('proxy write blocked');proxy=structuredClone(value);integration?.proxyChanged();}}},
    storage:{onChanged:{addListener(fn){changes.add(fn);}},local:{
      async get(key){return key==='settings'?{settings}:{[key]:structuredClone(local[key])};},
      async set(value){
        if(saveFails)throw Error('storage failed');
        if(value.settings)settings=structuredClone(value.settings);
        for(const [k,v] of Object.entries(value)) {
          if(k!=='settings')local[k]=structuredClone(v);
          for(const fn of changes)fn({[k]:{newValue:v}},'local');
        }
      },
      async remove(key){delete local[key];}
    },session:{async get(key){return {[key]:structuredClone(session[key])};},async set(value){session={...session,...structuredClone(value)};},async remove(key){delete session[key];}}},
    permissions:{async contains(){return permission;},request(_spec,callback){permissionRequests++;permissionCallback=callback;}},tabs:{async get(id){return {id,incognito:id!==1};}}};
  integration=setupSmartBeta(api);
  // A reboot builds a fresh adapter over the same fake storage and proxy: the
  // runtime memory of an MV3 worker restart is lost, the stores survive.
  return {api,events,local,get integration(){return integration;},reboot(){integration=setupSmartBeta(api);return integration;},get settings(){return settings;},set control(v){control=v;},set writeFails(v){writeFails=v;},get proxy(){return proxy;},set proxy(v){proxy=v;},grant(){permission=true;},deny(){permission=false;},decidePermission(granted){permission=granted;const callback=permissionCallback;permissionCallback=null;callback(granted);},get permissionRequests(){return permissionRequests;},get session(){return session;}};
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


test('a click requests permission synchronously and continues without the popup',async()=>{
  const f=setup();await f.integration.handle({type:'SMART_BETA_STATUS'});
  const request=f.integration.requestStart({consent:true,directTrialConsent:true});
  assert.equal(f.permissionRequests,1,'must request during the message listener gesture');
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'starting');
  assert.equal((await f.integration.requestStart({consent:true,directTrialConsent:true})).status,'not-ready');
  f.decidePermission(true);
  assert.equal((await request).status,'started');
  const state=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(state.status,'active');assert.equal(state.proxyFailureTrialConsent,false);
  await f.integration.handle({type:'SMART_BETA_STOP'});
});

test('denial does not start and remains visible when the popup reopens',async()=>{
  const f=setup();await f.integration.handle({type:'SMART_BETA_STATUS'});const before=structuredClone(f.proxy);
  const request=f.integration.requestStart({consent:true,directTrialConsent:true});f.decidePermission(false);
  assert.equal((await request).status,'permission-denied');
  const state=await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal(state.status,'off');assert.equal(state.startError,'permission-denied');assert.deepEqual(f.proxy,before);
});

test('stop or changed settings cancel an open permission request even if granted later',async()=>{
  for(const action of ['stop','settings','remove','manual','proxy']){
    const f=setup();await f.integration.handle({type:'SMART_BETA_STATUS'});const before=structuredClone(f.proxy);
    const request=f.integration.requestStart({consent:true,directTrialConsent:true});
    if(action==='stop')await f.integration.handle({type:'SMART_BETA_STOP'});
    if(action==='settings')f.integration.settingsChanged();
    if(action==='remove')f.integration.permissionsRemoved();
    if(action==='proxy')f.integration.proxyChanged();
    if(action==='manual')await f.integration.handle({type:'MANUAL_PROXY_WRITE'});
    f.decidePermission(true);assert.equal((await request).status,'cancelled',action);
    assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off',action);assert.deepEqual(f.proxy,before,action);
  }
});

test('permission request rejects missing consent and fails safely when browser API throws',async()=>{
  const f=setup();await f.integration.handle({type:'SMART_BETA_STATUS'});
  assert.equal((await f.integration.requestStart({consent:true})).status,'consent-required');assert.equal(f.permissionRequests,0);
  f.api.permissions.request=()=>{throw Error('no gesture');};
  assert.equal((await f.integration.requestStart({consent:true,directTrialConsent:true})).status,'permission-request-failed');
  const state=await f.integration.handle({type:'SMART_BETA_STATUS'});assert.equal(state.status,'off');assert.equal(state.startError,'permission-request-failed');
});

test('successful permission cannot bypass proxy mode or persist a pending intent',async()=>{
  const f=setup({mode:'direct'});await f.integration.handle({type:'SMART_BETA_STATUS'});const before=structuredClone(f.proxy);
  const request=f.integration.requestStart({consent:true,directTrialConsent:true,proxyFailureTrialConsent:false});
  assert.deepEqual(f.session,{});f.decidePermission(true);
  assert.equal((await request).status,'proxy-mode-required');
  const state=await f.integration.handle({type:'SMART_BETA_STATUS'});assert.equal(state.status,'off');assert.equal(state.startError,'proxy-mode-required');assert.deepEqual(f.proxy,before);
});

test('worker restart does not retain a pending permission intent',async()=>{
  const f=setup();await f.integration.handle({type:'SMART_BETA_STATUS'});
  void f.integration.requestStart({consent:true,directTrialConsent:true});
  assert.deepEqual(f.session,{});
  f.reboot();f.grant();f.integration.permissionsAdded();
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');
});

test('callback API errors fail closed without starting the proxy',async()=>{
  const f=setup();await f.integration.handle({type:'SMART_BETA_STATUS'});const before=structuredClone(f.proxy);
  f.api.runtime={lastError:{message:'gesture unavailable'}};
  const request=f.integration.requestStart({consent:true,directTrialConsent:true});f.decidePermission(true);
  assert.equal((await request).status,'permission-denied');
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).status,'off');assert.deepEqual(f.proxy,before);
});


test('browser restart after a comparison restores only the matching extension-owned value',async()=>{
  const key='smartBetaComparisonRecovery';
  for (const mode of ['interrupted','different-owner','different-config','clean']) {
    const f=setup({granted:true});
    const baseline=structuredClone(f.proxy);
    await f.integration.handle({type:'SMART_BETA_START',consent:true,directTrialConsent:true});
    const original=globalThis.fetch;
    let marker,temporary;
    try {
      globalThis.fetch=async()=>{
        if(f.proxy.mode==='direct'){
          marker=structuredClone(f.local[key]);temporary=structuredClone(f.proxy);
        }
        return new Response('ok');
      };
      const result=await f.integration.handle({type:'SMART_BETA_COMPARE',owner:'tab',targets:['https://sample.example/'],consent:true});
      assert.equal(result.status,'completed');
    } finally {globalThis.fetch=original;}
    assert.ok(marker && temporary);
    assert.deepEqual(Object.keys(marker).sort(),['base','from','to','version']);
    assert.doesNotMatch(JSON.stringify(marker),/sample|PAC|127[.]0/);
    assert.equal(f.local[key],undefined);
    for(const k of Object.keys(f.session))delete f.session[k];
    if(mode!=='clean')f.local[key]=marker;
    f.proxy=mode==='different-config'?{mode:'pac_script',pacScript:{data:'other',mandatory:true}}:temporary;
    if(mode==='different-owner')f.control='controlled_by_other_extensions';
    const before=structuredClone(f.proxy);
    f.reboot();
    const state=await f.integration.handle({type:'SMART_BETA_STATUS'});
    if(mode==='interrupted') {
      assert.equal(state.status,'off');assert.deepEqual(f.proxy,baseline);assert.equal(f.local[key],undefined);
    } else {
      assert.deepEqual(f.proxy,before);
      assert.equal(state.status,mode==='clean'?'off':'recovery-required');
    }
  }
});

test('a stale popup cannot opt another window back into local learning or sync',async()=>{
  const f=setup({granted:true});
  const key='smartBetaSaveLearningPreference';
  await f.api.storage.local.set({[key]:false});
  const start={type:'SMART_BETA_START',consent:true,directTrialConsent:true,saveLearning:true};
  assert.equal((await f.integration.handle(start)).status,'started');
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).memoryEnabled,false);
  await f.integration.handle({type:'SMART_BETA_STOP'});
  await f.api.storage.local.set({[key]:true});
  await f.integration.handle(start);
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).memoryEnabled,true);
  await f.api.storage.local.set({[key]:false});
  assert.equal((await f.integration.handle({type:'SMART_BETA_STATUS'})).memoryEnabled,false);
  await f.integration.handle({type:'SMART_BETA_STOP'});
  const change={type:'MANUAL_PROXY_WRITE',settings:{...f.settings,syncEnabled:true,mode:'direct'},value:{mode:'direct'}};
  const before=structuredClone(f.proxy);
  assert.equal((await f.integration.handle({...change,fromSync:true})).status,'cancelled');
  assert.deepEqual(f.proxy,before);
  assert.equal((await f.integration.handle(change)).status,'applied');
  assert.equal(f.settings.syncEnabled,false);
});
