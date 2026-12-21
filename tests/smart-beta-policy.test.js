import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSmartBetaPac, createSmartBetaPolicy, LIMIT, INTERVAL_MS, TRIAL_MS, COOLDOWN_MS, DECISION_MS } from '../src/smart-beta-policy.js';

const base = 1_000_000;
const host = 'images.example.com';
const context = {enabled:true, consent:true, directTrialConsent:true, observationAuthorized:true, hostsAuthorized:true, epoch:'test'};
const settings = {mode:'direct', scheme:'http', host:'127.0.0.1', port:'7890', localBypass:true,
  whitelist:[{host:'other.example.com',includeSubdomains:false}],
  blacklist:[{host:'forced.example.com',includeSubdomains:true}]};
const sample = (route, extra={}) => ({host, route, type:'image', result:'success', durationMs:route === 'direct' ? 100 : 500,
  bytes:1024, stable:true, redirected:false, fromCache:false, ...extra});
test('resource signals separate types and sizes, count hosts once and expire', () => {
  const lab=createSmartBetaPolicy();
  let now=base;
  const add=extra=>assert.ok(lab.observe(sample('proxy',extra),context,++now));
  const signals=()=>lab.summary(context,now).resources;
  for(const type of ['main_frame','main_frame','script','image']) add({type,result:'failure'});
  for(const bytes of [1024,2048,1024]) add({type:'font',bytes,durationMs:4000});
  assert.equal(signals(),undefined);
  for(const type of ['image','script']) add({type,result:'failure'});
  add({type:'font',durationMs:3000});
  assert.deepEqual(signals(),{failingDomains:1,slowDomains:1});
  add({type:'script'}); add({type:'image'});
  assert.equal(signals().failingDomains,0);
  now+=300000;
  assert.equal(signals(),undefined);
});

function baseline(lab) { for (let n=0; n<3; n++) assert.equal(lab.observe(sample('proxy'),context,base+n),true); }
function trial(lab, time, extra={}) {
  assert.equal(lab.startTrial(host,context,time),true);
  assert.equal(lab.route(host,context,time),'direct');
  assert.equal(lab.observe(sample('direct',extra),context,time+1),true);
}
test('a faster upstream interrupts trials and requires a fresh comparison after settling', () => {
  const lab = createSmartBetaPolicy();
  baseline(lab);
  trial(lab, base+10, {durationMs:150});
  const fast = sample('proxy', {durationMs:120});
  const second = base+10+INTERVAL_MS;
  lab.observe(fast, context, second);
  trial(lab, second, {durationMs:150});
  const changed = second+INTERVAL_MS;
  lab.observe(fast, context, changed);
  assert.equal(lab.startTrial(host, context, changed, fast), false);
  lab.observe(fast, context, changed+1);
  assert.equal(lab.startTrial(host, context, changed+INTERVAL_MS, fast), false);
  const fresh = changed+TRIAL_MS;
  for (let i=0; i<3; i++) trial(lab, fresh+i*INTERVAL_MS, {durationMs:150});
  assert.equal(lab.route(host, context, fresh+2*INTERVAL_MS+1), 'proxy');
});

test('a single fast proxy sample or an unrelated resource does not interrupt learning', () => {
  for (const extra of [{durationMs:500}, {type:'script'}, {bytes:1024*1024}]) {
    const lab = createSmartBetaPolicy();
    baseline(lab);
    lab.observe(sample('proxy',{durationMs:120}),context,base+3);
    lab.observe(sample('proxy',{durationMs:120,...extra}),context,base+4);
    for(let i=0;i<3;i++) trial(lab,base+10+i*INTERVAL_MS,{durationMs:150});
    assert.equal(lab.route(host,context,base+11+2*INTERVAL_MS),'direct');
  }
});

function evaluate(source, target, now) {
  return new Function('Date', `${source}\nreturn FindProxyForURL;`)({now:()=>now})(`https://${target}/`,target);
}

test('unknown host defaults to proxy; learned host takes distinct, timed trials', () => {
  const lab = createSmartBetaPolicy();
  assert.equal(lab.route(host,context,base),'proxy');
  assert.equal(lab.startTrial(host,context,base),false);
  baseline(lab);
  for (let n=0;n<3;n++) {
    const at = base + 100 + n * INTERVAL_MS;
    trial(lab,at);
    assert.equal(lab.route(host,context,at+1), n===2 ? 'direct' : 'proxy');
  }
  const end = base + 101 + 2 * INTERVAL_MS;
  assert.equal(lab.route(host,context,end + DECISION_MS),'proxy');
});

test('route snapshot is immutable and shared until the earliest expiry or route change', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  const at=base+100;
  lab.setMeasuredRoute('static.example.com','direct',context,at);
  lab.startTrial(host,context,at);
  const first=lab.directSnapshot(context,at);
  assert.equal(first.length,2);
  assert.ok(Object.isFrozen(first) && first.every(Object.isFrozen));
  for(let i=0;i<200;i++) {
    assert.ok(lab.observe(sample('proxy',{host:`h${i}.example.com`}),context,at+i));
    assert.equal(lab.directSnapshot(context,at+i),first);
  }
  const next=lab.directSnapshot(context,at+TRIAL_MS);
  assert.deepEqual(next.map(e=>e.host),['static.example.com']);
  lab.setMeasuredRoute('static.example.com','proxy',context,at+TRIAL_MS);
  assert.deepEqual(lab.directSnapshot(context,at+TRIAL_MS),[]);
  lab.setMeasuredRoute(host,'direct',context,at+TRIAL_MS);
  assert.equal(lab.directSnapshot(context,at+TRIAL_MS).length,1);
  assert.deepEqual(lab.directSnapshot(context,at),[]);
});

test('unchanged direct trial and decision keep a stable PAC identity', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  const at=base+100;
  assert.equal(lab.startTrial(host,context,at),true);
  const initial=lab.directSnapshot(context,at);
  const firstPac=buildSmartBetaPac(settings,lab,context,at);
  assert.deepEqual(lab.directSnapshot(context,at+20),initial);
  assert.equal(buildSmartBetaPac(settings,lab,context,at+20),firstPac);
  assert.equal(evaluate(firstPac,host,at-1),'PROXY 127.0.0.1:7890');
  assert.equal(lab.observe(sample('direct'),context,at+21),true);
  trial(lab,at+INTERVAL_MS);
  trial(lab,at+2*INTERVAL_MS);
  const decidedAt=at+2*INTERVAL_MS+1;
  const decision=lab.directSnapshot(context,decidedAt);
  assert.equal(decision[0].createdAt,decidedAt);
  const decisionPac=buildSmartBetaPac(settings,lab,context,decidedAt);
  assert.deepEqual(lab.directSnapshot(context,decidedAt+100),decision);
  assert.equal(buildSmartBetaPac(settings,lab,context,decidedAt+100),decisionPac);
  assert.equal(evaluate(decisionPac,host,decidedAt-1),'PROXY 127.0.0.1:7890');
  assert.equal(evaluate(decisionPac,host,decidedAt+DECISION_MS),'PROXY 127.0.0.1:7890');
});

test('direct failure immediately changes future policy decisions only and imposes cooldown', () => {
  const lab = createSmartBetaPolicy(); baseline(lab);
  const at = base+100;
  assert.equal(lab.startTrial(host,context,at),true);
  assert.equal(lab.observe(sample('direct',{result:'failure'}),context,at+1),true);
  assert.equal(lab.route(host,context,at+1),'proxy');
  assert.equal(lab.startTrial(host,context,at+COOLDOWN_MS),false);
  // The simulator does not issue requests and clears old samples after failure.
  assert.equal(lab.startTrial(host,context,at+COOLDOWN_MS+1),false);
});

test('trial times out to proxy even if no event arrives', () => {
  const lab = createSmartBetaPolicy(); baseline(lab);
  assert.equal(lab.startTrial(host,context,base+100),true);
  assert.equal(lab.route(host,context,base+100+TRIAL_MS),'proxy');
});

test('different resource types are not mixed into a speed comparison', () => {
  const lab = createSmartBetaPolicy(); baseline(lab);
  for (let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS,{type:'script'});
  assert.equal(lab.route(host,context,base+101+2*INTERVAL_MS),'proxy');
});

test('slow direct samples do not win over proxy', () => {
  const lab = createSmartBetaPolicy(); baseline(lab);
  for (let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS,{durationMs:700});
  const last = base+101+2*INTERVAL_MS;
  assert.equal(lab.route(host,context,last),'proxy');
  assert.equal(lab.startTrial(host,context,last+INTERVAL_MS),false, 'do not immediately retry a slower route');
  assert.equal(lab.startTrial(host,context,last+COOLDOWN_MS),true);
});

test('cache, redirects, uncertain routes and stale configuration are discarded', () => {
  const lab = createSmartBetaPolicy();
  for (const extra of [{stable:false},{redirected:true},{fromCache:true},{route:'direct'},{type:'unsupported'}]) {
    assert.equal(lab.observe(sample('proxy',extra),context,base),false);
  }
  assert.equal(lab.startTrial(host,context,base+1),false);
});

test('withdrawal, generation change and clock rollback clear the in-memory state', () => {
  for (const altered of [{...context,consent:false},{...context,directTrialConsent:false},{...context,observationAuthorized:false},{...context,hostsAuthorized:false},{...context,epoch:'other'}]) {
    const lab=createSmartBetaPolicy(); baseline(lab); assert.equal(lab.startTrial(host,context,base+100),true);
    assert.equal(lab.route(host,altered,base+101),'proxy');
    assert.equal(lab.route(host,context,base+102),'proxy');
  }
  const lab=createSmartBetaPolicy(); baseline(lab);
  assert.equal(lab.startTrial(host,context,base+100),true);
  assert.equal(lab.route(host,context,base),'proxy');
});

test('policy preserves manual rules while limiting automatic entries', () => {
  const lab=createSmartBetaPolicy(); baseline(lab); assert.equal(lab.startTrial(host,context,base+100),true);
  const pac=buildSmartBetaPac(settings,lab,context,base+100);
  assert.equal(evaluate(pac,host,base+100),'DIRECT');
  assert.equal(evaluate(pac,'child.images.example.com',base+100),'PROXY 127.0.0.1:7890');
  assert.equal(evaluate(pac,'other.example.com',base+100),'DIRECT');
  assert.equal(evaluate(pac,'forced.example.com',base+100),'PROXY 127.0.0.1:7890');
  assert.equal(evaluate(pac,'child.forced.example.com',base+100),'PROXY 127.0.0.1:7890');
  assert.equal(evaluate(pac,host,base+100+TRIAL_MS),'PROXY 127.0.0.1:7890');
  const overlap=buildSmartBetaPac({...settings,whitelist:[{host:'example.com',includeSubdomains:true}],blacklist:[{host:'api.example.com',includeSubdomains:true}]},lab,context,base+100);
  assert.equal(evaluate(overlap,'api.example.com',base+100),'PROXY 127.0.0.1:7890');
  assert.equal(evaluate(overlap,'www.example.com',base+100),'DIRECT');
  assert.equal(settings.mode,'direct'); assert.equal(settings.blacklist.length,1); assert.equal(settings.whitelist.length,1);
  for(let n=1;n<LIMIT;n++) assert.equal(lab.observe(sample('proxy',{host:`h${n}.example.com`}),context,base+101),true);
  assert.equal(lab.size,LIMIT);
  assert.equal(lab.observe(sample('proxy',{host:'overflow.example.com'}),context,base+101),true);
  assert.equal(lab.size,LIMIT);
  assert.equal(lab.route(host,context,base+101),'direct', 'active direct decision is not evicted');
});

test('local, IP, malformed hosts, URLs and unauthorised contexts cannot start trials', () => {
  const lab=createSmartBetaPolicy();
  for(const h of ['localhost','127.0.0.1','a.local','https://example.com/path','']) assert.equal(lab.observe(sample('proxy',{host:h}),context,base),false);
  assert.equal(lab.observe(sample('proxy'),{...context,observationAuthorized:false},base),false);
  assert.equal(lab.size,0);
});

test('a learned direct route returns to proxy when later direct observations become slow', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  for (let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS);
  const now = base+102+2*INTERVAL_MS;
  assert.equal(lab.route(host,context,now),'direct');
  for (let n=0; n<3 && lab.route(host,context,now+n)==='direct'; n++) {
    assert.equal(lab.observe(sample('direct',{durationMs:1000}),context,now+n),true);
  }
  assert.equal(lab.route(host,context,now+3),'proxy');
});

test('a sustained resource regression outweighs an old win, but an isolated spike does not', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  for (let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS);
  let at=base+102+2*INTERVAL_MS;
  function direct(durationMs,extra={}) {
    assert.ok(lab.observe(sample('direct',{durationMs,...extra}),context,++at));
    return lab.route(host,context,at);
  }
  for(let n=0;n<8;n++) assert.equal(direct(100),'direct');
  assert.equal(direct(1400),'direct');
  assert.equal(direct(1500,{type:'script'}),'direct');
  assert.equal(direct(100),'direct');
  assert.equal(direct(1400),'direct');
  assert.equal(direct(1400),'proxy');
  assert.equal(lab.startTrial(host,context,at+1),false);
  assert.equal(lab.summary(context,at+1).cooldowns,1);
  trial(lab,at+COOLDOWN_MS);
  assert.equal(lab.route(host,context,at+COOLDOWN_MS+1),'proxy');
  assert.equal(lab.summary(context,at+COOLDOWN_MS+1).directSamples,1);
});

test('expired direct decisions cannot be renewed with a single new success',()=>{
  const lab=createSmartBetaPolicy(); baseline(lab);
  for(let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS);
  const at=base+101+2*INTERVAL_MS+DECISION_MS;
  trial(lab,at);
  assert.equal(lab.route(host,context,at+1),'proxy');
  trial(lab,at+INTERVAL_MS); trial(lab,at+2*INTERVAL_MS);
  assert.equal(lab.route(host,context,at+2*INTERVAL_MS+1),'direct');
});

test('a late failure from an old route cannot change the current policy plan', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  const now=base+100;
  assert.equal(lab.startTrial(host,context,now),true);
  assert.equal(lab.observe(sample('proxy',{result:'failure'}),context,now+1),false);
  assert.equal(lab.route(host,context,now+1),'direct');
  assert.equal(lab.route(host,context,now+TRIAL_MS),'proxy');
  assert.equal(lab.observe(sample('direct',{result:'failure'}),context,now+TRIAL_MS+1),false);
});


test('responses of different sizes are not compared even for the same resource type', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  for(let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS,{bytes:1024*1024});
  assert.equal(lab.route(host,context,base+101+2*INTERVAL_MS),'proxy');
});

test('missing, zero, malformed or oversized content lengths do not create samples', () => {
  const lab=createSmartBetaPolicy();
  for(const bytes of [undefined,0,-1,NaN,1.5,32*1024*1024+1,'1024']) {
    assert.equal(lab.observe(sample('proxy',{bytes}),context,base),false);
  }
  assert.equal(lab.size,0);
});


test('the number of size groups per domain is bounded', () => {
  const lab=createSmartBetaPolicy();
  for(let i=0;i<12;i++) assert.equal(lab.observe(sample('proxy',{bytes:2**i}),context,base+i),true);
  assert.equal(lab.observe(sample('proxy',{bytes:2**12}),context,base+12),false);
  // Existing groups remain useful after the cap is reached.
  assert.equal(lab.observe(sample('proxy',{bytes:1}),context,base+13),true);
});

test('a much more reliable direct route may win despite moderate slowness', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  for(let n=0;n<2;n++) assert.equal(lab.observe(sample('proxy',{result:'failure'}),context,base+3+n),true);
  for(let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS,{durationMs:700});
  assert.equal(lab.route(host,context,base+101+2*INTERVAL_MS),'direct');
});

test('reliability evidence from a different type does not choose a slower route', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  for(let n=0;n<3;n++) assert.equal(lab.observe(sample('proxy',{type:'script',result:'failure'}),context,base+3+n),true);
  for(let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS,{durationMs:700});
  assert.equal(lab.route(host,context,base+101+2*INTERVAL_MS),'proxy');
});

test('recent direct failure makes later fast trials less reliable than a perfect proxy', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  assert.equal(lab.startTrial(host,context,base+100),true);
  assert.equal(lab.observe(sample('direct',{result:'failure'}),context,base+101),true);
  const restart=base+102+COOLDOWN_MS;
  for(let n=0;n<3;n++) assert.equal(lab.observe(sample('proxy'),context,restart+n),true);
  for(let n=0;n<3;n++) trial(lab,restart+100+n*INTERVAL_MS);
  assert.equal(lab.route(host,context,restart+101+2*INTERVAL_MS),'proxy');
});

test('old proxy failures fall out of the bounded reliability window', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  assert.equal(lab.observe(sample('proxy',{result:'failure'}),context,base+3),true);
  assert.equal(lab.observe(sample('proxy',{result:'failure'}),context,base+4),true);
  for(let n=0;n<8;n++) assert.equal(lab.observe(sample('proxy'),context,base+5+n),true);
  for(let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS,{durationMs:700});
  assert.equal(lab.route(host,context,base+101+2*INTERVAL_MS),'proxy');
});

test('a large reliability gain does not select an extremely slow direct route', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  for(let n=0;n<3;n++) assert.equal(lab.observe(sample('proxy',{result:'failure'}),context,base+3+n),true);
  for(let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS,{durationMs:2000});
  assert.equal(lab.route(host,context,base+101+2*INTERVAL_MS),'proxy');
});

test('capacity reclaims least recently observed proxy domain, not a recent one', () => {
  const lab=createSmartBetaPolicy();
  for(let n=0;n<LIMIT;n++) assert.equal(lab.observe(sample('proxy',{host:`h${n}.example.com`}),context,base+n),true);
  for(let n=0;n<2;n++) assert.equal(lab.observe(sample('proxy',{host:'h0.example.com'}),context,base+LIMIT+n),true);
  assert.equal(lab.observe(sample('proxy',{host:'new.example.com'}),context,base+LIMIT+2),true);
  assert.equal(lab.startTrial('h0.example.com',context,base+LIMIT+3),true);
  assert.equal(lab.startTrial('h1.example.com',context,base+LIMIT+3),false);
  assert.equal(lab.size,LIMIT);
});

test('capacity never evicts an active direct failure cooldown', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  assert.equal(lab.startTrial(host,context,base+100),true);
  assert.equal(lab.observe(sample('direct',{result:'failure'}),context,base+101),true);
  for(let n=1;n<LIMIT;n++) assert.equal(lab.observe(sample('proxy',{host:`h${n}.example.com`}),context,base+102+n),true);
  assert.equal(lab.observe(sample('proxy',{host:'new.example.com'}),context,base+LIMIT+103),true);
  for(let n=0;n<3;n++) assert.equal(lab.observe(sample('proxy'),context,base+LIMIT+104+n),true);
  assert.equal(lab.startTrial(host,context,base+LIMIT+108),false);
  assert.equal(lab.size,LIMIT);
});

test('capacity rejects new domains if all entries have active cooldowns', () => {
  const lab=createSmartBetaPolicy();
  for(let n=0;n<LIMIT;n++) {
    const h=`h${n}.example.com`, now=base+n*5;
    for(let i=0;i<3;i++) assert.equal(lab.observe(sample('proxy',{host:h}),context,now+i),true);
    assert.equal(lab.startTrial(h,context,now+3),true);
    assert.equal(lab.observe(sample('direct',{host:h,result:'failure'}),context,now+4),true);
  }
  assert.equal(lab.observe(sample('proxy',{host:'new.example.com'}),context,base+LIMIT*5),false);
  assert.equal(lab.size,LIMIT);
  assert.equal(lab.observe(sample('proxy',{host:'new.example.com'}),context,base+LIMIT*5+COOLDOWN_MS),true);
});

test('unusable trial completion abandons the trial without inventing a sample', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  assert.equal(lab.startTrial(host,context,base+100),true);
  assert.equal(lab.observe(sample('direct',{bytes:undefined}),context,base+101),false);
  assert.equal(lab.abandonTrial(host,context,base+101),true);
  assert.equal(lab.route(host,context,base+101),'proxy');
  assert.equal(lab.directSnapshot(context,base+101).length,0);
  assert.equal(lab.startTrial(host,context,base+102),false);
  assert.equal(lab.abandonTrial(host,context,base+103),false);
  for(let n=0;n<3;n++) trial(lab,base+101+COOLDOWN_MS+n*INTERVAL_MS);
  assert.equal(lab.route(host,context,base+102+COOLDOWN_MS+2*INTERVAL_MS),'direct');
  assert.equal(lab.abandonTrial(host,context,base+103+COOLDOWN_MS+2*INTERVAL_MS),false, 'do not cancel an established decision');
});

test('abandoning an expired or unauthorised trial cannot create a direct decision', () => {
  const lab=createSmartBetaPolicy(); baseline(lab);
  assert.equal(lab.startTrial(host,context,base+100),true);
  assert.equal(lab.abandonTrial(host,context,base+100+TRIAL_MS),false);
  assert.equal(lab.route(host,context,base+100+TRIAL_MS),'proxy');
  assert.equal(lab.abandonTrial(host,{...context,consent:false},base+101+TRIAL_MS),false);
});

test('short synthetic trial expires in both simulated plan and PAC without new events', () => {
  for (const value of [0,999,-1,TRIAL_MS+1,NaN,1.5]) assert.throws(()=>createSmartBetaPolicy({trialDurationMs:value}));
  const lab=createSmartBetaPolicy({trialDurationMs:8000}); baseline(lab);
  assert.equal(lab.startTrial(host,context,base+100),true);
  const pac=buildSmartBetaPac(settings,lab,context,base+101);
  assert.equal(evaluate(pac,host,base+8099),'DIRECT');
  assert.equal(evaluate(pac,host,base+8100),'PROXY 127.0.0.1:7890');
  assert.equal(lab.route(host,context,base+8100),'proxy');
  assert.equal(lab.observe(sample('proxy'),context,base+8101),true);
  assert.equal(lab.startTrial(host,context,base+8102),false, 'expired unobserved trial cools down');
  assert.equal(lab.startTrial(host,context,base+8100+COOLDOWN_MS),true);
});

test('PAC wall-clock expiry is not monotonic if the system clock rolls back', () => {
  const lab=createSmartBetaPolicy({trialDurationMs:8000}); baseline(lab);
  assert.equal(lab.startTrial(host,context,base+100),true);
  const pac=buildSmartBetaPac(settings,lab,context,base+101);
  assert.equal(evaluate(pac,host,base+8100),'PROXY 127.0.0.1:7890');
  // This documents a limitation, not a desired policy. The PAC keeps no
  // durable monotonic clock and can return DIRECT again after a clock reset.
  assert.equal(evaluate(pac,host,base+500),'DIRECT');
  assert.equal(evaluate(pac,host,base+99),'PROXY 127.0.0.1:7890');
  // The volatile simulator detects rollback only on a later call; an already
  // installed browser PAC is not automatically replaced by this pure model.
  assert.equal(lab.route(host,context,base+8100),'proxy');
  assert.equal(lab.route(host,context,base+500),'proxy');
});

test('privacy-preserving summary reports one comparable group and timed phases', () => {
  const lab=createSmartBetaPolicy();
  assert.deepEqual(lab.summary(context,base),{domains:0,proxySamples:0,directSamples:0,trials:0,decisions:0,cooldowns:0,stuckDomains:0,comparisonGroups:{total:0,directLower:0,proxyLower:0,similar:0}});
  baseline(lab);
  let report=lab.summary(context,base+3);
  assert.deepEqual(report,{domains:1,proxySamples:3,directSamples:0,trials:0,decisions:0,cooldowns:0,stuckDomains:0,comparisonGroups:{total:0,directLower:0,proxyLower:0,similar:0}});
  assert.equal(JSON.stringify(report).includes(host),false);
  assert.equal(lab.startTrial(host,context,base+100),true);
  assert.equal(lab.summary(context,base+100).trials,1);
  assert.equal(lab.observe(sample('direct'),context,base+101),true);
  assert.equal(lab.summary(context,base+101).directSamples,1);
  trial(lab,base+100+INTERVAL_MS);trial(lab,base+100+2*INTERVAL_MS);
  report=lab.summary(context,base+101+2*INTERVAL_MS);
  assert.equal(report.trials,0);assert.equal(report.decisions,1);assert.equal(report.directSamples,3);
  assert.deepEqual(report.timing,{proxyCount:3,directCount:3,proxyMedianMs:500,directMedianMs:100});
  assert.equal(lab.summary(context,base+101+2*INTERVAL_MS+DECISION_MS).decisions,0);
});

test('summary counts hosts stuck on a proxy that never succeeded, without naming them', () => {
  const lab=createSmartBetaPolicy();
  const fail=route=>({host,route,type:'image',result:'failure',durationMs:500,bytes:1024,stable:true,redirected:false,fromCache:false});
  // A host that only ever fails through the proxy can never collect the three
  // successful proxy samples a direct trial requires, so its pages keep timing
  // out on the proxy. The summary counts the condition; nothing is named and
  // no route changes because of it.
  assert.equal(lab.observe(fail('proxy'),context,base),true);
  assert.equal(lab.observe(fail('proxy'),context,base+1),true);
  assert.equal(lab.startTrial(host,context,base+2),false,'a host without proxy successes cannot start a trial');
  let report=lab.summary(context,base+2);
  assert.equal(report.stuckDomains,1);
  assert.equal(JSON.stringify(report).includes(host),false);
  // A later proxy success unsticks the host.
  assert.equal(lab.observe(sample('proxy'),context,base+3),true);
  report=lab.summary(context,base+3);
  assert.equal(report.stuckDomains,0);assert.equal(report.proxySamples,1);
  // A healthy host is never counted as stuck.
  assert.equal(lab.observe({...sample('proxy'),host:'cdn.example.com'},context,base+5),true);
  assert.equal(lab.summary(context,base+5).stuckDomains,0);
});

test('the risk option lets proxy failures start trials and reach a measured direct decision', () => {
  const optIn={...context,proxyFailureTrialConsent:true};
  const fail=()=>({host,route:'proxy',type:'image',result:'failure',durationMs:500,bytes:1024,stable:true,redirected:false,fromCache:false});
  // Default behaviour: failures alone never start a trial.
  const a=createSmartBetaPolicy();
  assert.equal(a.observe(fail(),context,base),true);
  assert.equal(a.observe(fail(),context,base+1),true);
  assert.equal(a.startTrial(host,context,base+2),false);
  assert.equal(a.route(host,context,base+2),'proxy');
  // Opt-in: two recorded proxy failures are the evidence for a trial.
  const b=createSmartBetaPolicy();
  assert.equal(b.observe(fail(),optIn,base),true);
  assert.equal(b.startTrial(host,optIn,base+1),false,'one failure is not evidence enough');
  assert.equal(b.observe(fail(),optIn,base+2),true);
  assert.equal(b.startTrial(host,optIn,base+3),true);
  assert.equal(b.route(host,optIn,base+3),'direct');
  assert.equal(b.observe(sample('direct'),optIn,base+4),true);
  assert.equal(b.route(host,optIn,base+4),'proxy','each trial consumes one sample');
  for(let n=1;n<=2;n++) {
    assert.equal(b.startTrial(host,optIn,base+3+n*INTERVAL_MS),true);
    assert.equal(b.observe(sample('direct'),optIn,base+4+n*INTERVAL_MS),true);
  }
  // Three completed trials with only direct successes decide direct: the proxy
  // path for this host has never once worked.
  assert.equal(b.summary(optIn,base+4+2*INTERVAL_MS).decisions,1);
  assert.equal(b.route(host,optIn,base+4+2*INTERVAL_MS),'direct');
  // Withdrawing the consent leaves the current decision to expire, but blocks
  // any new failure-driven trial.
  assert.equal(b.startTrial(host,context,base+5+2*INTERVAL_MS),false);
  // A host with proxy successes is judged by the normal comparability rule.
  const c=createSmartBetaPolicy();
  for(let n=0;n<3;n++) assert.equal(c.observe(sample('proxy'),optIn,base+n),true);
  assert.equal(c.observe(fail(),optIn,base+3),true);
  assert.equal(c.startTrial(host,optIn,base+4),true,'three successful samples allow a normal trial');
  assert.equal(c.observe(sample('direct'),optIn,base+5),true);
  assert.equal(c.summary(optIn,base+5).decisions,0,'one direct sample never decides');
});


test('timing only compares one eligible group and never combines domains or size buckets',()=>{
  const lab=createSmartBetaPolicy(); baseline(lab);
  assert.equal(lab.summary(context,base+3).timing,undefined);
  for(let n=0;n<3;n++) trial(lab,base+100+n*INTERVAL_MS,{bytes:1024*1024});
  const report=lab.summary(context,base+101+2*INTERVAL_MS);
  assert.equal(report.timing,undefined);
  assert.equal(JSON.stringify(report).includes(host),false);
});

test('learning snapshot survives reconstruction but never restores an active direct route',()=>{
  const original=createSmartBetaPolicy();baseline(original);
  trial(original,base+100);
  const snap=original.exportLearning(context,base+102);
  assert.equal(JSON.stringify(snap).includes('/path'),false);
  const recovered=createSmartBetaPolicy();assert.equal(recovered.importLearning(snap,{...context,epoch:'new'},base+103),true);
  assert.equal(recovered.route(host,{...context,epoch:'new'},base+103),'proxy');
  assert.equal(recovered.summary({...context,epoch:'new'},base+103).directSamples,1);
  assert.equal(recovered.startTrial(host,{...context,epoch:'new'},base+104),false,'minimum trial interval is retained');
  assert.equal(recovered.startTrial(host,{...context,epoch:'new'},base+100+INTERVAL_MS),true);
});

test('checkpoint saved while direct discards direct samples and cools down on restoration',()=>{
  const original=createSmartBetaPolicy();baseline(original);assert.equal(original.startTrial(host,context,base+100),true);
  const snap=original.exportLearning(context,base+101);
  const recovered=createSmartBetaPolicy();assert.equal(recovered.importLearning(snap,context,base+102),true);
  assert.equal(recovered.route(host,context,base+102),'proxy');
  assert.equal(recovered.summary(context,base+102).cooldowns,1);
  assert.equal(recovered.startTrial(host,context,base+103),false);
});

test('invalid learning data never partially replaces existing policy',()=>{
  const source=createSmartBetaPolicy();baseline(source);const snap=source.exportLearning(context,base+10);
  for(const broken of [null,{...snap,version:2},{...snap,savedAt:base+11},
    {...snap,domains:[{...snap.domains[0],host:'https://secret.example/path'}]},
    {...snap,domains:[{...snap.domains[0],groups:[{key:'image:10',proxy:[{at:base,ms:NaN}],direct:[]}]}]},
    {...snap,domains:Array(257).fill(snap.domains[0])}]){
    const existing=createSmartBetaPolicy();baseline(existing);
    assert.equal(existing.importLearning(broken,context,base+10),false);
    assert.equal(existing.size,1);assert.equal(existing.summary(context,base+10).proxySamples,3);
  }
  assert.equal(createSmartBetaPolicy().importLearning(snap,context,base+10+24*60*60*1000),false);
});

test('explicit comparison choice is limited to a domain and expires or rolls back on observed network failure',()=>{
  const p=createSmartBetaPolicy();
  assert.equal(p.setMeasuredRoute(host,'direct',context,base),true);
  assert.equal(p.route(host,context,base),'direct');
  assert.equal(p.route('other.example.com',context,base),'proxy');
  assert.equal(p.observe(sample('direct'),context,base+1),true);
  assert.equal(p.route(host,context,base+1),'direct');
  assert.equal(p.observe(sample('direct',{result:'failure'}),context,base+2),true);
  assert.equal(p.route(host,context,base+2),'proxy');
  assert.equal(p.setMeasuredRoute(host,'direct',context,base+3),true);
  assert.equal(p.route(host,context,base+3+DECISION_MS),'proxy');
  assert.equal(p.setMeasuredRoute('127.0.0.1','direct',context,base+4+DECISION_MS),false);
});

test('measured direct choice is not revived by saved learning',()=>{
  const p=createSmartBetaPolicy();p.setMeasuredRoute(host,'direct',context,base);
  const data=p.exportLearning(context,base+1),restored=createSmartBetaPolicy();
  assert.equal(restored.importLearning(data,context,base+2),true);
  assert.equal(restored.route(host,context,base+2),'proxy');
});

test('group comparison summarizes existing samples without changing routes or revealing hosts',()=>{
  const lab=createSmartBetaPolicy();let time=base;
  const train=(target,proxyMs,directMs)=>{
    for(let i=0;i<3;i++)assert.equal(lab.observe(sample('proxy',{host:target,durationMs:proxyMs}),context,time++),true);
    for(let i=0;i<3;i++){
      time+=INTERVAL_MS;assert.equal(lab.startTrial(target,context,time),true);
      assert.equal(lab.observe(sample('direct',{host:target,durationMs:directMs}),context,++time),true);
    }
  };
  train('faster-direct.example.com',500,100);
  train('faster-proxy.example.com',100,500);
  train('close.example.com',500,450);
  const hosts=['faster-direct.example.com','faster-proxy.example.com','close.example.com'];
  const routes=hosts.map(h=>lab.route(h,context,time));
  const summary=lab.summary(context,time);
  assert.deepEqual(summary.comparisonGroups,{total:3,directLower:1,proxyLower:1,similar:1});
  assert.deepEqual(hosts.map(h=>lab.route(h,context,time)),routes,'summary is observational');
  assert.doesNotMatch(JSON.stringify(summary),/faster-direct|faster-proxy|close\.example/);
});

test('group comparison is empty for incomplete samples and after data expiry',()=>{
  const lab=createSmartBetaPolicy();baseline(lab);
  assert.deepEqual(lab.summary(context,base+3).comparisonGroups,{total:0,directLower:0,proxyLower:0,similar:0});
  trial(lab,base+100);trial(lab,base+100+INTERVAL_MS);trial(lab,base+100+2*INTERVAL_MS);
  assert.equal(lab.summary(context,base+101+2*INTERVAL_MS).comparisonGroups.total,1);
  assert.equal(lab.summary(context,base+25*60*60*1000).comparisonGroups.total,0);
});
