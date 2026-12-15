import test from 'node:test';
import assert from 'node:assert/strict';
import { createSmartBetaObserver } from '../src/smart-beta-observer.js';

const context = () => ({enabled:true,consent:true,directTrialConsent:true,observationAuthorized:true,hostsAuthorized:true,epoch:'fixture'});
const common = {requestId:'1',url:'https://images.example.test/private?token=secret',method:'GET',tabId:1,type:'image',timeStamp:100};
function setup(options={}) {
  const samples=[], trials=[], updates=[];
  const policy={route:()=> 'proxy',observe(sample) {samples.push(sample);return !options.requireSize || sample.result==='failure' || Number.isSafeInteger(sample.bytes);},startTrial(host) {trials.push(host);}};
  const observer=createSmartBetaObserver({policy,getContext:options.getContext??context,isRegularTab:options.isRegularTab??(async()=>true),...(options.isLearningEligible ? {isLearningEligible:options.isLearningEligible} : {}),now:options.now??(()=>1000),onChange:async data=>updates.push(data)});
  return {observer,samples,trials,updates};
}
function headers(observer,details=common) {observer.headers({...details,responseHeaders:[{name:'Content-Length',value:'1024'}]});}
function complete(observer,details=common,extra={}) {return observer.complete({...details,timeStamp:300,statusCode:200,fromCache:false,...extra});}

test('only minimal host-level data reaches policy and no request is made', async () => {
  const {observer,samples,trials,updates}=setup();
  observer.before(common); headers(observer);
  assert.equal(await complete(observer),true);
  assert.deepEqual(samples,[{host:'images.example.test',route:'proxy',type:'image',result:'success',durationMs:200,bytes:1024,stable:true,redirected:false,fromCache:false}]);
  assert.deepEqual(trials,['images.example.test']); assert.equal(updates.length,1);
  assert.equal(observer.pendingCount,0);
});

test('private, unknown and removed tabs, POST and absent permissions are excluded', async () => {
  for (const tabResult of [false,undefined]) {
    const {observer,samples}=setup({isRegularTab:async()=>tabResult}); observer.before(common); headers(observer);
    assert.equal(await complete(observer),false); assert.equal(samples.length,0);
  }
  const {observer,samples}=setup({isRegularTab:async()=>{throw new Error('closed');}});
  observer.before(common); headers(observer); assert.equal(await complete(observer),false);
  observer.before({...common,method:'POST'}); observer.before({...common,tabId:-1});
  assert.equal(observer.pendingCount,0); assert.equal(samples.length,0);
  for (const key of ['enabled','consent','directTrialConsent','observationAuthorized','hostsAuthorized']) {
    const denied=setup({getContext:()=>({...context(),[key]:false})}); denied.observer.before(common);
    assert.equal(denied.observer.pendingCount,0,key);
  }
});

test('cache, HTTP errors, redirects and malformed data cannot produce observations', async () => {
  for (const extra of [{fromCache:true},{fromCache:undefined},{statusCode:500},{statusCode:undefined},{timeStamp:50}]) {
    const {observer,samples}=setup(); observer.before(common); headers(observer);
    assert.equal(await complete(observer,common,extra),false); assert.equal(samples.length,0);
  }
  const {observer,samples}=setup(); observer.before(common); observer.redirect(common);
  observer.before({...common,url:'https://other.example.test/'});
  assert.equal(await complete(observer,{...common,url:'https://other.example.test/'}),false);
  assert.equal(samples.length,0);
});

test('invalidating while tab privacy lookup is pending discards the old event', async () => {
  let resolveTab; const lookup=new Promise(resolve=>{resolveTab=resolve;});
  const {observer,samples}=setup({isRegularTab:()=>lookup});
  observer.before(common); headers(observer); const finished=complete(observer);
  observer.invalidate(); resolveTab(true);
  assert.equal(await finished,false); assert.equal(samples.length,0);
});

test('redirect tombstones survive configuration invalidation', async () => {
  const {observer,samples}=setup(); observer.before(common); observer.redirect(common); observer.invalidate();
  const destination={...common,url:'https://other.example.test/'};
  observer.before(destination); headers(observer,destination);
  assert.equal(await complete(observer,destination),false); assert.equal(samples.length,0);
});

test('pending events and redirect markers are bounded and overflow fails closed', async () => {
  const {observer,samples}=setup();
  for(let n=0;n<300;n++) observer.before({...common,requestId:String(n)});
  assert.equal(observer.pendingCount,256);
  for(let n=0;n<257;n++) observer.redirect({requestId:`r${n}`});
  assert.equal(observer.halted,true); assert.equal(observer.pendingCount,0);
  observer.invalidate(); observer.before(common); assert.equal(observer.pendingCount,0);
  assert.equal(await complete(observer),false); assert.equal(samples.length,0);
});

test('cancellations, browser blocks and cached errors cannot drive trials', async () => {
  const {observer,samples,trials}=setup({getContext:()=>({...context(),proxyFailureTrialConsent:true})});
  for (const extra of [{error:'net::ERR_ABORTED'},{error:'net::ERR_BLOCKED_BY_CLIENT'},{fromCache:true}]) {
    observer.before(common);
    assert.equal(await observer.error({...common,timeStamp:300,...extra}),false);
  }
  assert.deepEqual(samples,[]); assert.deepEqual(trials,[]);
});

test('error handling does not pass browser error text or replay requests', async () => {
  const {observer,samples}=setup(); observer.before(common);
  assert.equal(await observer.error({...common,timeStamp:300,error:'net::ERR_SENSITIVE_VALUE'}),true);
  assert.equal(samples[0].result,'failure'); assert.equal(JSON.stringify(samples).includes('ERR_SENSITIVE_VALUE'),false);
});

test('manual rule locks prevent observer learning and trials', async () => {
  const {observer,samples,trials}=setup({isLearningEligible:host=>host!=='locked.example.test'});
  const locked={...common,url:'https://locked.example.test/private'};
  observer.before(locked); headers(observer,locked);
  assert.equal(await complete(observer,locked),false);
  assert.deepEqual(samples,[]); assert.deepEqual(trials,[]);
});

test('learning eligibility errors fail closed', async () => {
  const {observer,samples,trials}=setup({isLearningEligible:()=>{throw new Error('rule lookup failed');}});
  observer.before(common); headers(observer);
  assert.equal(await complete(observer),false);
  assert.deepEqual(samples,[]); assert.deepEqual(trials,[]);
});

test('observer and beta policy coordinate bounded independent samples without retaining URLs', async () => {
  const {createSmartBetaPolicy} = await import('../src/smart-beta-policy.js');
  const policy=createSmartBetaPolicy({trialIntervalMs:1});
  let clock=1000, ctx=context(), notifications=0;
  const observer=createSmartBetaObserver({policy,getContext:()=>ctx,isRegularTab:async()=>true,now:()=>clock,onChange:async()=>{notifications++;}});
  async function sample(n) {
    const d={...common,requestId:`request-${n}`,timeStamp:100};
    observer.before(d); headers(observer,d); clock++;
    return complete(observer,d);
  }
  assert.equal(await sample(1),true); assert.equal(await sample(2),true); assert.equal(await sample(3),true);
  assert.equal(policy.route('images.example.test',ctx,clock),'direct');
  assert.equal(await sample(4),true);
  assert.equal(policy.route('images.example.test',ctx,clock),'proxy');
  assert.equal(notifications,4);
  ctx={...ctx,hostsAuthorized:false}; observer.invalidate();
  assert.equal(policy.route('images.example.test',ctx,clock),'proxy');
  assert.equal(policy.size,0);
});

test('changed tab, method or resource type cannot finish an existing sample', async () => {
  for (const extra of [{tabId:2},{method:'POST'},{type:'script'}]) {
    const {observer,samples}=setup(); observer.before(common); headers(observer);
    assert.equal(await complete(observer,common,extra),false); assert.deepEqual(samples,[]);
  }
});

test('diagnostics count only eligible aggregate outcomes, not identifiers or private tabs',async()=>{
  const {observer}=setup({requireSize:true});
  observer.before(common);headers(observer);await complete(observer);
  observer.before({...common,requestId:'f'});await observer.error({...common,requestId:'f',timeStamp:300,error:'private-error'});
  observer.before({...common,requestId:'c'});headers(observer,{...common,requestId:'c'});await complete(observer,{...common,requestId:'c'},{fromCache:true});
  observer.before({...common,requestId:'h'});headers(observer,{...common,requestId:'h'});await complete(observer,{...common,requestId:'h'},{statusCode:503});
  observer.before({...common,requestId:'s'});await complete(observer,{...common,requestId:'s'});
  assert.deepEqual(observer.diagnostics,{proxySuccess:1,proxyFailure:1,directSuccess:0,directFailure:0,excludedCache:1,excludedHttp:1,excludedSize:1,excludedOther:0});
  assert.doesNotMatch(JSON.stringify(observer.diagnostics),/example|secret|private/);
  observer.diagnostics.proxySuccess=900;assert.equal(observer.diagnostics.proxySuccess,1,'returned snapshot is detached');
  const privateTab=setup({isRegularTab:async()=>false});privateTab.observer.before(common);headers(privateTab.observer);await complete(privateTab.observer);
  assert.ok(Object.values(privateTab.observer.diagnostics).every(n=>n===0));
});


test('awaiting a tab while a later request starts does not erase unrelated decisions', async () => {
  const {createSmartBetaPolicy} = await import('../src/smart-beta-policy.js');
  let clock = 1000, resolveTab;
  const tab = new Promise(resolve => {resolveTab = resolve;});
  const policy = createSmartBetaPolicy();
  policy.setMeasuredRoute('stable.example.com','direct',context(),clock);
  const observer = createSmartBetaObserver({policy,getContext:context,isRegularTab:()=>tab,now:()=>clock});
  observer.before(common); headers(observer);
  clock++;
  const completion = complete(observer);
  clock += 15;
  observer.before({...common, requestId:'2'});
  policy.summary(context(),clock);
  resolveTab(true);
  assert.equal(await completion, true);
  assert.equal(policy.route('stable.example.com', context(),clock), 'direct');
  assert.equal(policy.exportLearning(context(),clock).domains.find(d => d.host==='images.example.test').outcomes[0].proxy[0].at, 1001);
});

test('an uncached 200 without length breaks a failure run without becoming a timed sample', async () => {
  const {createSmartBetaPolicy} = await import('../src/smart-beta-policy.js');
  const policy = createSmartBetaPolicy();
  const ctx = {...context(),proxyFailureTrialConsent:true};
  let clock = 1000;
  const observer = createSmartBetaObserver({policy,getContext:()=>ctx,isRegularTab:async()=>true,now:()=>++clock});
  const fail = async () => {
    observer.before(common);
    await observer.error({...common,timeStamp:300,error:'net::ERR_TIMED_OUT'});
  };
  await fail();
  observer.before(common);
  assert.equal(await complete(observer),false);
  await fail();
  assert.equal(policy.route('images.example.test',ctx,clock),'proxy');
  assert.equal(policy.summary(ctx,clock).proxySamples,0);
  assert.equal(observer.diagnostics.excludedSize,1);
  await fail();
  assert.equal(policy.route('images.example.test',ctx,clock),'direct');
});
