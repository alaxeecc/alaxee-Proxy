import test from 'node:test';
import assert from 'node:assert/strict';
import {compareTargets,validateComparisonTargets,probeComparisonTarget,recommendRoute} from '../src/smart-beta-measure.js';

const urls=['https://one.example/a','https://two.example/b'];
test('comparison runs bounded paired ABBA sequence, counts failures and hides URLs',async()=>{
  let mode;const calls=[];let n=0;
  const result=await compareTargets({targets:urls,switchMode:async m=>{mode=m;calls.push(m);return true;},verify:async m=>m===mode,
    probe:async url=>{assert.ok(urls.includes(url));n++;return n===2?{ok:false}:{ok:true,ms:mode==='proxy'?100:50};}});
  assert.equal(calls.length,12);assert.deepEqual(calls.slice(0,8),['proxy','direct','direct','proxy','direct','proxy','proxy','direct']);
  assert.equal(result.length,2);assert.deepEqual(result[0].proxy,{attempts:3,successes:3,failures:0,failuresByReason:{http:0,timeout:0,oversize:0,network:0},samples:[100,100,100],medianMs:100,p90Ms:100});
  assert.equal(result[0].direct.failures,1);assert.deepEqual(result[0].direct.samples,[null,50,50]);assert.equal(result[0].direct.failuresByReason.network,1);assert.equal(result[0].direct.medianMs,50);
  assert.equal(JSON.stringify(result).includes('example'),false);
});
test('target validation blocks secrets, local literals, extra ports, duplicates, and excessive targets',()=>{
  for(const targets of [[],[...urls,'https://three.example/','https://four.example/'],['http://example.com'],['https://u:p@example.com'],
    ['https://example.com/?token=1'],['https://example.com/#a'],['https://example.com:8443'],['https://localhost/'],
    ['https://127.0.0.1/'],['https://[::1]/'],['https://a.local/'],['https://a.test/'],[urls[0],urls[0]]])assert.throws(()=>validateComparisonTargets(targets));
});
test('switch failure, foreign control, cancellation, and invalid measurements abort the report',async()=>{
  const defaults={targets:[urls[0]],switchMode:async()=>true,verify:async()=>true,probe:async()=>({ok:true,ms:1})};
  for(const override of [{switchMode:async()=>false},{verify:async()=>false},{probe:async()=>({ok:true,ms:NaN})}])await assert.rejects(compareTargets({...defaults,...override}));
  const controller=new AbortController();let invoked=0;
  await assert.rejects(compareTargets({...defaults,signal:controller.signal,probe:async()=>{invoked++;controller.abort();return {ok:true,ms:1};}}));
  assert.equal(invoked,1);
});


test('probe omits credentials, refuses redirects, and reports HTTP and oversized bodies as failures',async()=>{
  let options;
  const ok=await probeComparisonTarget(urls[0],null,async (_url,opts)=>{options=opts;return new Response('hello',{status:200});});
  assert.equal(ok.ok,true);assert.equal(options.method,'GET');assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');assert.equal(options.cache,'no-store');
  assert.deepEqual(await probeComparisonTarget(urls[0],null,async()=>new Response('no',{status:503})),{ok:false,reason:'http'});
  assert.deepEqual(await probeComparisonTarget(urls[0],null,async()=>new Response(new Uint8Array(2*1024*1024+1))),{ok:false,reason:'oversize'});
  assert.deepEqual(await probeComparisonTarget(urls[0],null,async()=>{throw new Error('blocked');}),{ok:false,reason:'network'});
});


test('recommendation prioritizes success then speed, with no recommendation if both fail',()=>{
  const ok=(...times)=>times.map(ms=>({ok:true,ms}));const fail={ok:false};
  assert.equal(recommendRoute([fail,fail,fail],[fail,fail,fail]),'none');
  assert.equal(recommendRoute(ok(300,310,320),[fail,fail,fail]),'proxy');
  assert.equal(recommendRoute([fail,fail,fail],ok(300,310,320)),'direct');
  assert.equal(recommendRoute(ok(300,310,320),ok(100,110,120)),'direct');
  assert.equal(recommendRoute(ok(100,110,120),ok(300,310,320)),'proxy');
  assert.equal(recommendRoute(ok(300,310,320),ok(300,310,320)),'proxy');
  assert.equal(recommendRoute(ok(100,110,120),[...ok(1,2),fail]),'proxy');
});
