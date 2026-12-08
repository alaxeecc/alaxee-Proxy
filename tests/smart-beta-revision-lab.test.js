import test from 'node:test';
import assert from 'node:assert/strict';
import {createFixtureCheckpoint} from '../scripts/smart-beta-checkpoint-lab.mjs';
import {createSyntheticJournal,beginSyntheticWrite,commitSyntheticWrite,publishSyntheticCheckpoint,inspectSyntheticRecovery,syntheticConfig} from '../scripts/smart-beta-revision-lab.mjs';
const t=1_000_000,host='fixture.example.test';
const event=(at,route='proxy',durationMs=500)=>({kind:'sample',host,at,route,result:'success',bytes:1024,durationMs});
const checkpoint=createFixtureCheckpoint([event(t),event(t+1),event(t+2)],t+2);
const checks={consent:true,permissions:true,settingsUnchanged:true,eventsComplete:true,networkUnchanged:true};
const owned=value=>({levelOfControl:'controlled_by_this_extension',value});
function inspect(journal,record,value=journal.expected,flags=checks){return inspectSyntheticRecovery({journal,record,proxyState:owned(value),now:t+3,checks:flags});}

test('synthetic revision permits only exact, confirmed checkpoint and ownership',()=>{
  const journal=createSyntheticJournal(),record=publishSyntheticCheckpoint(journal,checkpoint);
  assert.equal(inspect(journal,record).replay.progress.proxySamples,3);
  for(const flag of Object.keys(checks))assert.throws(()=>inspect(journal,record,journal.expected,{...checks,[flag]:false}));
  assert.throws(()=>inspectSyntheticRecovery({journal,record,proxyState:{...owned(journal.expected),levelOfControl:'controlled_by_other_extensions'},now:t+3,checks}));
  assert.throws(()=>inspect(journal,record,syntheticConfig('fixture-direct')));
});
test('interrupted writes and ABA changes reject the older synthetic checkpoint',()=>{
  let journal=createSyntheticJournal();const old=publishSyntheticCheckpoint(journal,checkpoint);
  journal=beginSyntheticWrite(journal,syntheticConfig('fixture-direct'));
  assert.throws(()=>inspect(journal,old));
  journal=commitSyntheticWrite(journal);assert.throws(()=>inspect(journal,old));
  journal=commitSyntheticWrite(beginSyntheticWrite(journal,syntheticConfig('fixture-proxy')));
  assert.deepEqual(journal.expected,old.expected);assert.notEqual(journal.revision,old.revision);
  assert.throws(()=>inspect(journal,old));
  const fresh=publishSyntheticCheckpoint(journal,checkpoint);assert.equal(inspect(journal,fresh).revision,2);
});
test('a synthetic missed event before write-ahead is undetectable from unchanged storage',()=>{
  const journal=createSyntheticJournal(),record=publishSyntheticCheckpoint(journal,checkpoint);
  // If the process is stopped before the event begins its write-ahead operation,
  // persisted bytes are identical to a run in which that event never occurred.
  const noEvent=inspect(journal,record),eventLostBeforeWrite=inspect(journal,record);
  assert.deepEqual(eventLostBeforeWrite,noEvent);
  // The caller's eventsComplete flag is an assumption: a real worker cannot
  // infer it from these identical stored values or from a fresh timestamp.
});
