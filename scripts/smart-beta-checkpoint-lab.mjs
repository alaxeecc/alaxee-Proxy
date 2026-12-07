/** Synthetic-only replay experiment; never packaged or connected to product.
 * No browser API, actual network, real hosts, user settings or browsing data.
 * Replay doesn't validate PAC ownership, permissions, privacy or network changes.
 */
import {createSmartBetaPolicy} from '../src/smart-beta-policy.js';
const CONTEXT={enabled:true,consent:true,directTrialConsent:true,observationAuthorized:true,hostsAuthorized:true,epoch:'fixture'};
const MAX_EVENTS=96, MAX_AGE=5*60*1000;
function assert(ok){if(!ok)throw new Error('invalid synthetic checkpoint');}
function parseEvents(events,capturedAt){
  assert(Array.isArray(events) && events.length>0 && events.length<=MAX_EVENTS && Number.isSafeInteger(capturedAt));
  let last=0;
  return events.map(event=>{
    assert(event && typeof event==='object' && !Array.isArray(event));
    assert(Object.keys(event).sort().join(',')===(event.kind==='trial'?'at,host,kind':'at,bytes,durationMs,host,kind,result,route'));
    assert(typeof event.host==='string' && /^[a-z0-9-]+\.example\.test$/.test(event.host));
    assert(Number.isSafeInteger(event.at) && event.at>=last && event.at<=capturedAt && capturedAt-event.at<=MAX_AGE);last=event.at;
    if(event.kind==='trial')return {kind:'trial',host:event.host,at:event.at};
    assert(event.kind==='sample' && ['proxy','direct'].includes(event.route) && ['success','failure'].includes(event.result));
    assert(Number.isSafeInteger(event.bytes) && event.bytes>=1 && event.bytes<=32*1024*1024);
    assert(Number.isFinite(event.durationMs) && event.durationMs>0 && event.durationMs<=30000);
    return {kind:'sample',host:event.host,at:event.at,route:event.route,result:event.result,bytes:event.bytes,durationMs:event.durationMs};
  });
}
export function createFixtureCheckpoint(events,capturedAt){
  const clean=parseEvents(events,capturedAt);
  return {version:1,capturedAt,events:clean};
}
export function restoreFixtureCheckpoint(checkpoint,now){
  assert(checkpoint && Object.keys(checkpoint).sort().join(',')==='capturedAt,events,version' && checkpoint.version===1);
  assert(Number.isSafeInteger(now) && now>=checkpoint.capturedAt && now-checkpoint.capturedAt<=MAX_AGE);
  const events=parseEvents(checkpoint.events,checkpoint.capturedAt),policy=createSmartBetaPolicy();
  for(const event of events){
    if(event.kind==='trial')assert(policy.startTrial(event.host,CONTEXT,event.at));
    else assert(policy.observe({host:event.host,route:event.route,type:'image',result:event.result,durationMs:event.durationMs,
      bytes:event.bytes,stable:true,redirected:false,fromCache:false},CONTEXT,event.at));
  }
  const hosts=[...new Set(events.map(e=>e.host))].sort();
  return {routes:hosts.map(host=>({host,route:policy.route(host,CONTEXT,now)})),progress:policy.summary(CONTEXT,now)};
}
