import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeEvaluation,EVALUATION_MIN_GAP_MS} from '../src/smart-beta-evaluation.js';

function windows(proxy=300,direct=100) {
  return Array.from({length:5},(_,i)=>({at:1000+i*EVALUATION_MIN_GAP_MS,rows:[{target:1,proxy:[proxy,proxy,proxy],direct:[direct,direct,direct]}]}));
}
test('five independent time windows produce a bounded exploratory route comparison',()=>{
  const result=summarizeEvaluation(windows());
  assert.deepEqual(result,{status:'completed',windows:5,targets:[{target:1,verdict:'direct-lower-in-4-windows',proxyFailures:0,directFailures:0,comparableWindows:5,medianDifferenceMs:200}]});
  assert.equal(summarizeEvaluation(windows(100,300)).targets[0].verdict,'proxy-lower-in-4-windows');
  assert.equal(summarizeEvaluation(windows(100,101)).targets[0].verdict,'no-clear-difference');
});
test('missing, too-close, reversed or malformed windows do not yield a verdict',()=>{
  assert.deepEqual(summarizeEvaluation(windows().slice(0,4)),{status:'insufficient'});
  const near=windows();near[2].at=near[1].at+1;assert.equal(summarizeEvaluation(near).status,'insufficient');
  assert.equal(summarizeEvaluation(windows().reverse()).status,'insufficient');
  const bad=windows();bad[0].rows[0].proxy=[0,NaN,1];assert.equal(summarizeEvaluation(bad).status,'insufficient');
});
test('a failure prevents a speed verdict and is never treated as zero',()=>{
  const input=windows();input[1].rows[0].direct[0]=null;
  const row=summarizeEvaluation(input).targets[0];
  assert.equal(row.verdict,'insufficient');assert.equal(row.directFailures,1);assert.equal(row.medianDifferenceMs,null);
});
test('unstable winners are not presented as a clear difference',()=>{
  const input=windows();for(const i of [1,3])input[i].rows[0]={target:1,proxy:[100,100,100],direct:[300,300,300]};
  assert.equal(summarizeEvaluation(input).targets[0].verdict,'no-clear-difference');
});
test('result contains no target data, timestamps or raw samples',()=>{
  const input=windows();input[0].rows[0].url='https://private.example/secret';
  const text=JSON.stringify(summarizeEvaluation(input));
  assert.doesNotMatch(text,/private|secret|https|1000|proxy":\[/);
});

import {createEvaluationRunner} from '../src/smart-beta-evaluation.js';
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('runner measures five bounded windows, never compresses missed windows, and reports once',async()=>{
  let clock=0,pending=null,calls=0;const updates=[];
  const runner=createEvaluationRunner({now:()=>clock,runWindow:async()=>{calls++;return windows()[0].rows;},cancelWindow:()=>{},schedule:(fn,ms)=>{assert.equal(ms,EVALUATION_MIN_GAP_MS);pending=fn;return 1;},unschedule:()=>{pending=null;},onUpdate:x=>updates.push(x)});
  assert.equal(calls,0);assert.equal(runner.start(),true);assert.equal(runner.start(),false);await flush();assert.equal(calls,1);
  for(let i=1;i<5;i++){clock+=EVALUATION_MIN_GAP_MS;const fn=pending;pending=null;fn();await flush();}
  assert.equal(calls,5);assert.equal(runner.running,false);assert.equal(updates.at(-1).status,'completed');assert.equal(updates.at(-1).result.targets[0].verdict,'direct-lower-in-4-windows');
});
test('cancel aborts an in-flight window and ignores late completion',async()=>{
  let resolve,cancelled=0;const updates=[];
  const runner=createEvaluationRunner({now:()=>0,runWindow:()=>new Promise(r=>{resolve=r;}),cancelWindow:()=>{cancelled++;},onUpdate:x=>updates.push(x)});
  runner.start();runner.cancel();resolve(windows()[0].rows);await flush();
  assert.equal(cancelled,1);assert.equal(runner.running,false);assert.equal(updates.at(-1).status,'cancelled');
});
test('early timer and failed probes never initiate further windows or return partial results',async()=>{
  let pending,clock=0,calls=0;const events=[];
  const runner=createEvaluationRunner({now:()=>clock,runWindow:async()=>{calls++;return windows()[0].rows;},cancelWindow:()=>{},schedule:fn=>{pending=fn;return 1;},unschedule:()=>{},onUpdate:x=>events.push(x)});
  runner.start();await flush();clock=1;pending();await flush();assert.equal(calls,1);assert.equal(events.at(-1).status,'cancelled');
  const bad=[];const failed=createEvaluationRunner({now:()=>0,runWindow:async()=>{throw Error('bad');},cancelWindow:()=>{},onUpdate:x=>bad.push(x)});
  failed.start();await flush();assert.equal(bad.at(-1).status,'failed');assert.equal(bad.at(-1).result,undefined);
});

test('synchronous cancellation by status listeners cannot start a probe or leave a timer',async()=>{
  let calls=0,scheduled=0;let runner;
  runner=createEvaluationRunner({now:()=>0,runWindow:async()=>{calls++;return windows()[0].rows;},cancelWindow:()=>{},schedule:()=>{scheduled++;return 1;},onUpdate:update=>{if(update.status==='measuring')runner.cancel();}});
  runner.start();await flush();assert.equal(calls,0);assert.equal(scheduled,0);assert.equal(runner.running,false);
  let runner2;runner2=createEvaluationRunner({now:()=>0,runWindow:async()=>windows()[0].rows,cancelWindow:()=>{},schedule:()=>{scheduled++;return 1;},onUpdate:update=>{if(update.status==='waiting')runner2.cancel();}});
  runner2.start();await flush();assert.equal(scheduled,0);assert.equal(runner2.running,false);
});
