import test from 'node:test';
import assert from 'node:assert/strict';
import {runCalibration} from '../scripts/smart-beta-evaluation-calibration.mjs';
test('synthetic stress test is bounded and deterministic without live traffic',()=>{
  const a=runCalibration({runs:100,seed:42});assert.deepEqual(a,runCalibration({runs:100,seed:42}));
  for(const scenario of a)assert.equal(Object.values(scenario.counts).reduce((x,y)=>x+y,0),100);
  const bias=a.find(x=>x.scenario==='equal-with-direct-measurement-bias');
  assert.ok(bias.counts['direct-lower-in-4-windows']>0,'systematic bias cannot be eliminated by repeating these tests');
  assert.throws(()=>runCalibration({runs:0}));
});
