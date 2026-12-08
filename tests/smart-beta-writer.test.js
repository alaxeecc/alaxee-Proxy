import test from 'node:test';
import assert from 'node:assert/strict';
import {createSmartBetaWriter} from '../src/smart-beta-writer.js';

const base={mode:'direct'};
const pac=(source)=>({mode:'pac_script',pacScript:{data:source,mandatory:true}});
const owned=value=>({levelOfControl:'controlled_by_this_extension',value});
function setup() {
  let proxy=structuredClone(base), journal=null;
  const writes=[];
  const io={async readProxy(){return owned(structuredClone(proxy));}, async writeProxy(value){writes.push(structuredClone(value));proxy=structuredClone(value);},
    async readJournal(){return structuredClone(journal);},async writeJournal(value){journal=structuredClone(value);},async clearJournal(){journal=null;}};
  return {io,writes,get proxy(){return proxy;},set proxy(value){proxy=value;},get journal(){return journal;},set journal(value){journal=value;}};
}

test('writes a session journal before changing proxy and restores the exact baseline on stop',async()=>{
  const f=setup(), writer=createSmartBetaWriter(f.io), next=pac('fixture-a');
  assert.deepEqual(await writer.start(base),{status:'started'});
  const set=f.io.writeProxy; f.io.writeProxy=async value=>{assert.deepEqual(f.journal.pending,next);await set(value);};
  assert.deepEqual(await writer.apply(next),{status:'applied'});
  f.io.writeProxy=set;
  assert.deepEqual(f.journal.expected,next); assert.equal(f.journal.pending,null);
  assert.deepEqual(await writer.apply(next),{status:'unchanged'});
  assert.deepEqual(await writer.stop(),{status:'restored'});
  assert.deepEqual(f.proxy,base); assert.equal(f.journal,null); assert.equal(writer.active,false);
});

test('manual or external changes cause conflict and are never intentionally overwritten',async()=>{
  const f=setup(), writer=createSmartBetaWriter(f.io);
  assert.equal((await writer.start(base)).status,'started');
  f.proxy=pac('foreign');
  assert.equal((await writer.apply(pac('ours'))).status,'conflict');
  assert.equal((await writer.stop()).status,'conflict');
  assert.deepEqual(f.proxy,pac('foreign')); assert.equal(f.writes.length,0); assert.ok(f.journal);
  assert.equal((await writer.stop()).status,'conflict');
  assert.equal((await createSmartBetaWriter(f.io).recover()).status,'conflict');
  assert.deepEqual(f.proxy,pac('foreign'));
  assert.equal((await writer.manual(base)).status,'applied');assert.equal(f.journal,null);
});

test('new worker can recover after an interrupted write whose result reached the browser',async()=>{
  const f=setup(), next=pac('planned'); let interrupted=false;
  const originalWrite=f.io.writeProxy;
  f.io.writeProxy=async value=>{await originalWrite(value);if(!interrupted){interrupted=true;throw new Error('worker interrupted');}};
  const first=createSmartBetaWriter(f.io);
  assert.equal((await first.start(base)).status,'started');
  await assert.rejects(first.apply(next),/interrupted/);
  assert.deepEqual(f.journal.pending,next); assert.deepEqual(f.proxy,next);
  const restarted=createSmartBetaWriter(f.io);
  assert.equal((await restarted.start(base)).status,'recovery-required');
  assert.equal((await restarted.recover()).status,'restored');
  assert.deepEqual(f.proxy,base);assert.equal(f.journal,null);
});

test('interrupted write before browser change restores without unnecessary proxy write',async()=>{
  const f=setup();
  f.journal={version:1,baseline:base,expected:base,pending:pac('planned')};
  const writer=createSmartBetaWriter(f.io);
  assert.equal((await writer.recover()).status,'restored');
  assert.equal(f.writes.length,0); assert.equal(f.journal,null);
});

test('invalid journal, missing control and failed readback are not called success',async()=>{
  const f=setup(), writer=createSmartBetaWriter(f.io);
  f.journal={version:1,baseline:base,expected:pac('bad'),pending:{mode:'system'}};
  assert.equal((await writer.recover()).status,'invalid-journal');assert.ok(f.journal);
  f.journal=null; f.io.readProxy=async()=>({levelOfControl:'controlled_by_other_extensions',value:base});
  assert.equal((await writer.start(base)).status,'conflict'); assert.equal(f.writes.length,0);
});

test('stop invalidates an in-flight apply before its proxy write',async()=>{
  const f=setup(), writer=createSmartBetaWriter(f.io); assert.equal((await writer.start(base)).status,'started');
  const original=f.io.writeJournal; let release, reached;
  const started=new Promise(resolve=>{reached=resolve;});
  f.io.writeJournal=async record=>{await original(record);reached();await new Promise(resolve=>{release=resolve;});};
  const applying=writer.apply(pac('pending'));await started;
  const stopping=writer.stop(); release();
  assert.equal((await applying).status,'cancelled'); assert.equal((await stopping).status,'restored');
  assert.equal(f.writes.length,0);assert.deepEqual(f.proxy,base);
});

test('rejects malformed values and copies caller-owned configuration',async()=>{
  const f=setup(), writer=createSmartBetaWriter(f.io);
  await assert.rejects(writer.start({mode:'system'}),/invalid/);
  assert.equal((await writer.start(base)).status,'started');
  await assert.rejects(writer.apply({mode:'pac_script',pacScript:{data:'x',mandatory:false}}),/invalid/);
  const next=pac('immutable'), pending=writer.apply(next); next.pacScript.data='altered';
  assert.equal((await pending).status,'applied'); assert.deepEqual(f.proxy,pac('immutable'));
});

test('uncertain write disables later automatic writes until recovery',async()=>{
  const f=setup(), writer=createSmartBetaWriter(f.io);assert.equal((await writer.start(base)).status,'started');
  const original=f.io.writeProxy;f.io.writeProxy=async value=>{await original(value);throw new Error('unknown result');};
  await assert.rejects(writer.apply(pac('uncertain')),/unknown result/);
  assert.equal(writer.active,false);
  assert.equal((await writer.apply(pac('later'))).status,'cancelled');
  assert.deepEqual(f.proxy,pac('uncertain'));
  f.io.writeProxy=original;assert.equal((await writer.recover()).status,'restored');
  assert.deepEqual(f.proxy,base);
});

test('manual change invalidates queued automatic work and wins within the shared queue',async()=>{
  const f=setup(), writer=createSmartBetaWriter(f.io);assert.equal((await writer.start(base)).status,'started');
  const original=f.io.writeJournal;let release,reached;const entered=new Promise(resolve=>{reached=resolve;});
  let delayed=false;f.io.writeJournal=async record=>{await original(record);if(!delayed){delayed=true;reached();await new Promise(resolve=>{release=resolve;});}};
  const automatic=writer.apply(pac('automatic'));await entered;
  const manual=writer.manual(pac('user-choice'));release();
  assert.equal((await automatic).status,'cancelled'); assert.equal((await manual).status,'applied');
  assert.deepEqual(f.proxy,pac('user-choice'));assert.equal(f.journal,null);assert.equal(writer.active,false);
});

test('explicit manual change may replace foreign proxy but never guesses a corrupted recovery record',async()=>{
  const f=setup(), writer=createSmartBetaWriter(f.io);
  assert.equal((await writer.start(base)).status,'started');f.proxy=pac('foreign');
  assert.equal((await writer.manual(pac('user-choice'))).status,'applied');
  assert.deepEqual(f.proxy,pac('user-choice'));
  f.journal={version:9};
  assert.equal((await writer.manual(base)).status,'recovery-required');
  assert.deepEqual(f.proxy,pac('user-choice'));assert.deepEqual(f.journal,{version:9});
});

test('control verification detects foreign changes without writing',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);await writer.start(base);
  assert.equal((await writer.verify()).status,'owned');
  f.proxy=pac('foreign');assert.equal((await writer.verify()).status,'conflict');
  assert.equal(writer.active,false);assert.equal(f.writes.length,0);
});

test('conflict journal survives failed or unconfirmed manual writes',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);
  await writer.start(base);await writer.apply(pac('smart'));f.proxy=pac('foreign');
  assert.equal((await writer.stop()).status,'conflict');
  const originalWrite=f.io.writeProxy;
  f.io.writeProxy=async()=>{throw new Error('write failed');};
  await assert.rejects(writer.manual(base),/write failed/);
  assert.ok(f.journal);assert.equal((await writer.stop()).status,'conflict');
  f.io.writeProxy=async()=>{};
  assert.equal((await writer.manual(base)).status,'unconfirmed');assert.ok(f.journal);
  assert.equal((await createSmartBetaWriter(f.io).recover()).status,'conflict');
  f.io.writeProxy=originalWrite;
  assert.equal((await writer.manual(base)).status,'applied');assert.equal(f.journal,null);
});

test('already restored owned baseline clears journal without writing',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);
  await writer.start(base);await writer.apply(pac('smart'));
  f.proxy=structuredClone(base);const before=f.writes.length;
  assert.equal((await writer.stop()).status,'restored');
  assert.equal(f.journal,null);assert.equal(f.writes.length,before);
});

test('baseline controlled by someone else cannot be accepted as recovered',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);
  await writer.start(base);await writer.apply(pac('smart'));
  f.io.readProxy=async()=>({levelOfControl:'controlled_by_other_extensions',value:structuredClone(base)});
  assert.equal((await writer.stop()).status,'conflict');assert.ok(f.journal);
});

test('uncertain manual write after beta restore remains uncertain across stop and restart',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);
  await writer.start(base);await writer.apply(pac('smart'));
  const original=f.io.writeProxy;f.io.writeProxy=async value=>{await original(value);if(value.mode==='pac_script' && value.pacScript.data==='user-choice')throw Error('write response lost');};
  await assert.rejects(writer.manual(pac('user-choice')),/write response lost/);
  assert.deepEqual(f.proxy,pac('user-choice'));assert.equal(f.journal.manualPending,true);
  const writes=f.writes.length;
  assert.equal((await writer.stop()).status,'conflict');
  assert.equal((await createSmartBetaWriter(f.io).recover()).status,'conflict');
  assert.equal(f.writes.length,writes);assert.deepEqual(f.proxy,pac('user-choice'));
  f.io.writeProxy=original;
  assert.equal((await writer.manual(pac('user-choice'))).status,'unchanged');assert.equal(f.journal,null);
});

test('uncertain manual write without a beta journal is not mistaken for a clean stop',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);
  const original=f.io.writeProxy;f.io.writeProxy=async value=>{await original(value);throw Error('response lost');};
  await assert.rejects(writer.manual(pac('user-choice')),/response lost/);
  assert.equal(f.journal.manualPending,true);assert.equal((await writer.stop()).status,'conflict');
  assert.equal((await createSmartBetaWriter(f.io).recover()).status,'conflict');
  f.io.writeProxy=original;assert.equal((await writer.manual(pac('user-choice'))).status,'unchanged');assert.equal(f.journal,null);
});

test('failed manual journal write prevents changing browser proxy',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);f.io.writeJournal=async()=>{throw Error('storage unavailable');};
  await assert.rejects(writer.manual(pac('user-choice')),/storage unavailable/);
  assert.deepEqual(f.proxy,base);assert.equal(f.writes.length,0);
});

test('settings finalizer failure retains marker even when proxy was confirmed',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);await writer.start(base);await writer.apply(pac('smart'));
  await assert.rejects(writer.manual(pac('chosen'),async()=>{throw Error('settings failed');}),/settings failed/);
  assert.deepEqual(f.proxy,pac('chosen'));assert.equal(f.journal.manualPending,true);
  assert.equal((await writer.stop()).status,'conflict');assert.equal((await createSmartBetaWriter(f.io).recover()).status,'conflict');
  let saved=false;assert.equal((await writer.manual(pac('chosen'),async()=>{saved=true;})).status,'unchanged');
  assert.equal(saved,true);assert.equal(f.journal,null);
});

test('a lost worker before settings finalization leaves recovery marker',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);let release,reached;
  const entered=new Promise(resolve=>{reached=resolve;});
  const operation=writer.manual(pac('chosen'),()=>new Promise(resolve=>{release=resolve;reached();}));
  await entered;assert.equal(f.journal.manualPending,true);assert.deepEqual(f.proxy,pac('chosen'));
  assert.equal((await createSmartBetaWriter(f.io).recover()).status,'conflict');
  release();assert.equal((await operation).status,'applied');assert.equal(f.journal,null);
});

test('proxy ownership lost while saving settings keeps recovery marker',async()=>{
  const f=setup(),writer=createSmartBetaWriter(f.io);
  const result=await writer.manual(pac('chosen'),async()=>{f.proxy=pac('foreign');});
  assert.equal(result.status,'unconfirmed');assert.equal(f.journal.manualPending,true);
  assert.equal((await writer.stop()).status,'conflict');assert.deepEqual(f.proxy,pac('foreign'));
});
