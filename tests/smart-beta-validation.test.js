import test from 'node:test';
import assert from 'node:assert/strict';
import {oracle,runValidation} from '../scripts/smart-beta-validation.mjs';

const samples=(n,ms)=>Array.from({length:8},(_,i)=>({success:i<n,ms}));
test('holdout oracle treats equal and unreliable routes as unresolved rather than wins',()=>{
  assert.equal(oracle(samples(8,300),samples(8,290)).preference,'neutral');
  assert.equal(oracle(samples(4,300),samples(4,100)).preference,'unresolved');
  assert.equal(oracle(samples(8,500),samples(8,100)).preference,'direct');
  assert.equal(oracle(samples(8,300),samples(6,100)).preference,'proxy');
  assert.equal(oracle(samples(8,100),samples(8,500)).preference,'proxy');
});
test('controlled protocol is deterministic, complete, and records all outcomes',async()=>{
  const a=await runValidation(),b=await runValidation();assert.deepEqual(a,b);
  assert.equal(a.results.length,40);
  for(const r of a.results){assert.equal(r.oracle.proxy.total,8);assert.equal(r.oracle.direct.total,8);
    assert.ok(['consistent','inconsistent','unresolved'].includes(r.grade));
    assert.ok(['proxy','direct'].includes(r.choice));assert.equal(r.training.accepted,r.training.proxy+r.training.direct);
  }
});
