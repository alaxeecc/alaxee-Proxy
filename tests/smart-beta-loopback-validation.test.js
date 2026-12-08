import test from 'node:test';
import assert from 'node:assert/strict';
import {runLoopback} from '../scripts/smart-beta-loopback-validation.mjs';

test('independent loopback holdout requests reach each instrumented endpoint', {timeout:120000},async()=>{
  const result=await runLoopback();assert.equal(result.results.length,9);
  for(const r of result.results){assert.deepEqual(r.received.holdout,{proxy:8,direct:8});
    assert.equal(r.received.training.proxy+r.received.training.direct,12);
    assert.ok(['consistent','inconsistent','unresolved'].includes(r.grade));
  }
  // No assertions on the observed winner: unexpected measurements remain in
  // the results rather than being discarded or silently re-run.
});
