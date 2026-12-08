/**
 * Deterministic policy+observer experiment. No browser, proxy, network or user
 * data is involved. Holdout counterfactuals are generated independently of
 * training samples. See docs/智能分流受控验证.md for the frozen protocol.
 */
import {pathToFileURL} from 'node:url';
import {createSmartBetaPolicy} from '../src/smart-beta-policy.js';
import {createSmartBetaObserver} from '../src/smart-beta-observer.js';

const HOST='media.example.com';
const CONTEXT={enabled:true,consent:true,directTrialConsent:true,observationAuthorized:true,hostsAuthorized:true,epoch:'controlled'};
const scenarios=[
  {id:'direct-faster',proxy:{ms:500},direct:{ms:100}},
  {id:'proxy-faster',proxy:{ms:100},direct:{ms:500}},
  {id:'similar',proxy:{ms:300},direct:{ms:290}},
  {id:'direct-unreliable',proxy:{ms:400},direct:{ms:100,failEvery:2}},
  {id:'both-unreliable',proxy:{ms:300,failEvery:2},direct:{ms:300,failEvery:2}},
  {id:'proxy-unreliable',proxy:{ms:400,failEvery:2},direct:{ms:100}},
  {id:'proxy-unavailable',proxy:{ms:400,failEvery:1},direct:{ms:100}},
  {id:'network-change',proxy:{ms:500},direct:{ms:100},after:{proxy:{ms:100},direct:{ms:500}}},
];
// Fixed small perturbations; they are not random independent network samples.
const noise=[-12,8,-4,12,0,4,-8,10];
const median=values=>{const a=[...values].sort((x,y)=>x-y),m=a.length/2;return (a[Math.floor((a.length-1)/2)]+a[Math.floor(m)])/2;};
function outcome(spec,index,replicate,phase){
  const i=index+replicate+(phase==='holdout'?3:0);
  return {success:!spec.failEvery || i%spec.failEvery!==0,ms:spec.ms+noise[i%noise.length]};
}
function summary(samples){const ok=samples.filter(x=>x.success);return {success:ok.length,total:samples.length,medianMs:ok.length?median(ok.map(x=>x.ms)):null};}
// Predeclared evaluation rule, distinct from the product policy: 8 per route;
// a 2/8 success advantage is meaningful; otherwise a speed winner requires all
// 16 successes, >=100 ms and >=20% median improvement. Equal or unreliable
// routes are neutral/unresolved, not automatically counted as correct.
export function oracle(proxy,direct){
  const p=summary(proxy),d=summary(direct),delta=d.success-p.success;
  if(Math.abs(delta)>=2)return {preference:delta>0?'direct':'proxy',proxy:p,direct:d,reason:'success'};
  if(p.success===8 && d.success===8){
    const diff=p.medianMs-d.medianMs;
    if(diff>=100 && d.medianMs<=p.medianMs*0.8)return {preference:'direct',proxy:p,direct:d,reason:'latency'};
    if(diff<=-100 && p.medianMs<=d.medianMs*0.8)return {preference:'proxy',proxy:p,direct:d,reason:'latency'};
    return {preference:'neutral',proxy:p,direct:d,reason:'similar'};
  }
  return {preference:'unresolved',proxy:p,direct:d,reason:'insufficient reliability difference'};
}
async function runOne(scenario,replicate){
  let now=1_000_000,id=0;const policy=createSmartBetaPolicy();
  const observer=createSmartBetaObserver({policy,getContext:()=>CONTEXT,isRegularTab:async()=>true,now:()=>now});
  const training=[];
  async function send(specs){
    const route=policy.route(HOST,CONTEXT,now),result=outcome(specs[route],id,replicate,'train');
    const event={requestId:String(id++),tabId:1,method:'GET',type:'image',url:`https://${HOST}/resource`,timeStamp:now};
    observer.before(event);observer.headers({...event,responseHeaders:[{name:'content-length',value:'1024'}]});
    now+=result.ms;
    const done={...event,timeStamp:event.timeStamp+result.ms,statusCode:200,fromCache:false};
    const accepted=await (result.success?observer.complete(done):observer.error(done));
    training.push({route,...result,accepted});now+=61_000;
  }
  // 12 sequential user requests, spacing sufficient for production interval;
  // cooldown and one-hour decision expiry remain production defaults.
  for(let i=0;i<12;i++)await send(scenario);
  const before=policy.route(HOST,CONTEXT,now),beforePhase=policy.summary(CONTEXT,now);
  let after=null,afterPhase=null,changeTraffic=null;
  if(scenario.after){
    // Evaluate immediately after the world changes, then provide 12 new events.
    for(let i=0;i<12;i++)await send(scenario.after);
    after=policy.route(HOST,CONTEXT,now);afterPhase=policy.summary(CONTEXT,now);
    const changed=training.slice(12);changeTraffic={direct:changed.filter(x=>x.route==='direct').length,proxy:changed.filter(x=>x.route==='proxy').length,firstProxyAt:changed.findIndex(x=>x.route==='proxy')+1};
  }
  const specs=scenario.after||scenario;
  const holdout={proxy:[],direct:[]};
  // Independent holdout, 8 paired observations per route in AB/BA order.
  // Synthetic outcomes only: no holdout requests are passed to the policy.
  for(let i=0;i<8;i++)for(const route of (i%2?['direct','proxy']:['proxy','direct']))holdout[route].push(outcome(specs[route],i,replicate,'holdout'));
  const truth=oracle(holdout.proxy,holdout.direct),choice=scenario.after?after:before;
  const grade=['direct','proxy'].includes(truth.preference)?(choice===truth.preference?'consistent':'inconsistent'):'unresolved';
  return {scenario:scenario.id,replicate,choice,grade,oracle:truth,beforeChange:scenario.after?before:null,
    beforePhase,afterPhase,changeTraffic,holdout,trainingEvents:training,training:{proxy:training.filter(x=>x.route==='proxy').length,direct:training.filter(x=>x.route==='direct').length,failures:training.filter(x=>!x.success).length,accepted:training.filter(x=>x.accepted).length}};
}
export async function runValidation(){const results=[];for(const scenario of scenarios)for(let replicate=0;replicate<5;replicate++)results.push(await runOne(scenario,replicate));return {protocol:'synthetic-policy-observer-v1',results};}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(await runValidation(),null,2));
