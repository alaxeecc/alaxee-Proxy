import test from 'node:test';
import assert from 'node:assert/strict';
import {replayHoldouts} from '../scripts/smart-beta-holdout-replay.mjs';
const samples=(ms,fail=false)=>Array.from({length:8},(_,i)=>({success:!fail || i!==0,ms}));
const record=(baselineRoute,smartRoute,observedSmartRoute=smartRoute)=>({baselineRoute,smartRoute,observedSmartRoute,holdout:{proxy:samples(300),direct:samples(100)}});
test('replay respects the actual frozen baseline and confirmed smart route',()=>{
  assert.deepEqual(replayHoldouts([record('proxy','direct'),record('direct','proxy')]),{includedTargets:2,unconfirmedTargets:0,baseline:{attempts:16,successes:16,failures:0,medianMs:200},smart:{attempts:16,successes:16,failures:0,medianMs:200}});
});
test('unknown actual path is excluded and failures are never zero duration',()=>{
  const r=record('proxy','direct');r.holdout.direct=samples(100,true);
  const result=replayHoldouts([r,record('proxy','direct','unconfirmed')]);
  assert.equal(result.unconfirmedTargets,1);assert.equal(result.smart.failures,1);assert.equal(result.smart.medianMs,100);
});
test('incomplete and malformed independent holdouts cannot be scored',()=>{
  const r=record('proxy','direct');r.holdout.proxy.pop();assert.throws(()=>replayHoldouts([r]));
  assert.throws(()=>replayHoldouts([]));assert.throws(()=>replayHoldouts([record('unknown','direct')]));
});
