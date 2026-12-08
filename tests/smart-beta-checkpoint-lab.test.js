import test from 'node:test';
import assert from 'node:assert/strict';
import {createFixtureCheckpoint,restoreFixtureCheckpoint,restoreProxyOnlyFixture} from '../scripts/smart-beta-checkpoint-lab.mjs';
const host='fixture.example.test', start=1000000;
const sample=(at,route='proxy',durationMs=500)=>({kind:'sample',host,at,route,result:'success',bytes:1024,durationMs});
const initial=[sample(start),sample(start+1),sample(start+2),{kind:'trial',host,at:start+3},sample(start+4,'direct',100)];
test('synthetic checkpoint reconstructs trial progress but has no browser control',()=>{
  const checkpoint=createFixtureCheckpoint(initial,start+4);
  const restored=restoreFixtureCheckpoint(checkpoint,start+5);
  assert.deepEqual(restored.routes,[{host,route:'proxy'}]);assert.equal(restored.progress.proxySamples,3);assert.equal(restored.progress.directSamples,1);
  assert.notEqual(checkpoint.events,initial);
});
test('rejects stale, future, malformed, non-synthetic, or inconsistent checkpoint',()=>{
  const record=createFixtureCheckpoint(initial,start+4);
  for(const [change,now] of [[{...record,version:2},start+5],[record,start+3],[record,start+4+300001],
    [{...record,events:[{...initial[0],host:'real.example.com'}]},start+5],
    [{...record,events:[{...initial[0],url:'https://secret/'}]},start+5],
    [{...record,events:[initial[3]]},start+5],
    [{...record,events:[initial[2],initial[1]]},start+5]])assert.throws(()=>restoreFixtureCheckpoint(change,now));
});
test('replaying a live synthetic decision preserves expiration but not fresh trust',()=>{
  const events=[...initial,{kind:'trial',host,at:start+60003},sample(start+60004,'direct',100),
    {kind:'trial',host,at:start+120003},sample(start+120004,'direct',100)];
  const record=createFixtureCheckpoint(events,start+120004);
  assert.equal(restoreFixtureCheckpoint(record,start+120005).routes[0].route,'direct');
  // Reconstructing policy evidence cannot prove an external network is unchanged.
});

test('a fresh but stale synthetic checkpoint can resurrect a revoked direct decision',()=>{
  const events=[...initial,{kind:'trial',host,at:start+60003},sample(start+60004,'direct',100),
    {kind:'trial',host,at:start+120003},sample(start+120004,'direct',100)];
  const old=createFixtureCheckpoint(events,start+120004);
  const failure={...sample(start+120005,'direct',100),result:'failure'};
  const current=createFixtureCheckpoint([...events,failure],start+120005);
  // Age alone cannot tell whether the failure happened after the checkpoint.
  assert.equal(restoreFixtureCheckpoint(old,start+120006).routes[0].route,'direct');
  assert.equal(restoreFixtureCheckpoint(current,start+120006).routes[0].route,'proxy');
});


test('conservative synthetic recovery never revives the saved direct decision',()=>{
  const events=[...initial,{kind:'trial',host,at:start+60003},sample(start+60004,'direct',100),
    {kind:'trial',host,at:start+120003},sample(start+120004,'direct',100)];
  const checkpoint=createFixtureCheckpoint(events,start+120004);
  const baseline={mode:'pac_script',pacScript:{data:'fixture-proxy',mandatory:true}};
  const journal={pending:null,sequence:4,expected:baseline};
  const proxyState={levelOfControl:'controlled_by_this_extension',value:baseline};
  const checks={consent:true,permissions:true,settingsUnchanged:true,eventCoverageConfirmed:true,networkContinuityConfirmed:true,sequence:4};
  const at=start+120005;const input={checkpoint,now:at,journal,proxyState,baseline,checks};
  const restored=restoreProxyOnlyFixture(input);
  assert.equal(restored.routes[0].route,'proxy');assert.equal(restored.progress.directSamples,0);
  assert.equal(restored.progress.proxySamples,3);assert.equal(restored.freshProxyRequired,true);
  assert.equal(restored.routes[0].blockedUntil,at+3600000);
  // Repeated wakes extend the conservative cooldown and can prevent learning.
  assert.equal(restoreProxyOnlyFixture({...input,now:at+30000}).routes[0].blockedUntil,at+30000+3600000);
  for(const patch of [{consent:false},{permissions:false},{settingsUnchanged:false},{eventCoverageConfirmed:false},{networkContinuityConfirmed:false},{sequence:3}])
    assert.throws(()=>restoreProxyOnlyFixture({...input,checks:{...checks,...patch}}));
  assert.throws(()=>restoreProxyOnlyFixture({...input,journal:{...journal,pending:baseline}}));
  assert.throws(()=>restoreProxyOnlyFixture({...input,proxyState:{...proxyState,levelOfControl:'controlled_by_other_extensions'}}));
  assert.throws(()=>restoreProxyOnlyFixture({...input,proxyState:{...proxyState,value:{mode:'direct'}}}));
  assert.throws(()=>restoreProxyOnlyFixture({...input,baseline:{mode:'direct'},journal:{...journal,expected:{mode:'direct'}},proxyState:{...proxyState,value:{mode:'direct'}}}));
});
