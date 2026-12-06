import test from 'node:test';
import assert from 'node:assert/strict';
import {runBenchmark} from '../scripts/smart-beta-benchmark-lab.mjs';

test('isolated benchmark counts paired outcomes and verified fixture routes',async()=>{
  const rows=await runBenchmark({rounds:6});
  assert.equal(rows.length,4);
  for(const row of rows){
    assert.equal(row.baseline.requests,6);assert.equal(row.smart.requests,6);
    assert.equal(row.baseline.successes+row.baseline.failures,6);
    assert.equal(row.smart.successes+row.smart.failures,6);
    assert.equal(row.smartProxy+row.smartDirect,row.smart.requests);
    assert.ok(Number.isFinite(row.baseline.medianMs));assert.ok(Number.isFinite(row.smart.medianMs));
    assert.equal(row.medianDifferenceMs,row.smart.medianMs-row.baseline.medianMs);
  }
  const failures=rows.find(row=>row.scenario==='direct-fails.example.test');
  assert.equal(failures.baseline.failures,0);assert.ok(failures.smart.failures>=1);
});
