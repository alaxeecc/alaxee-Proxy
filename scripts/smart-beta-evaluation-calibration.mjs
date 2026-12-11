/** Deterministic synthetic stress test, not a real-network validation. */
import {pathToFileURL} from 'node:url';
import {summarizeEvaluation,EVALUATION_MIN_GAP_MS} from '../src/smart-beta-evaluation.js';

function rng(seed){let s=seed>>>0;return ()=>((s=(Math.imul(s,1664525)+1013904223)>>>0)/4294967296);}
export function runCalibration({runs=1000,seed=142857}={}){
  if(!Number.isInteger(runs)||runs<1||runs>100000)throw Error('invalid runs');
  const random=rng(seed), scenarios=[
    {name:'equal-independent-jitter',proxy:300,direct:300,jitter:120},
    {name:'direct-faster-independent-jitter',proxy:450,direct:180,jitter:120},
    {name:'proxy-faster-independent-jitter',proxy:180,direct:450,jitter:120},
    // A persistent measurement bias is observationally indistinguishable from
    // a genuine route difference; no claim of ground truth follows from this.
    {name:'equal-with-direct-measurement-bias',proxy:300,direct:300,jitter:40,directBias:-150}
  ];
  return scenarios.map(s=>{
    const counts={'direct-lower-in-4-windows':0,'proxy-lower-in-4-windows':0,'no-clear-difference':0,insufficient:0};
    for(let run=0;run<runs;run++){
      const windows=Array.from({length:5},(_,i)=>({at:i*EVALUATION_MIN_GAP_MS,rows:[{target:1,
        proxy:Array.from({length:3},()=>Math.max(1,s.proxy+(random()*2-1)*s.jitter)),
        direct:Array.from({length:3},()=>Math.max(1,s.direct+(s.directBias??0)+(random()*2-1)*s.jitter))}]}));
      const verdict=summarizeEvaluation(windows).targets[0].verdict;counts[verdict]++;
    }
    return {scenario:s.name,runs,counts};
  });
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify({scope:'synthetic independent bounded jitter, not real-network uncertainty or significance',results:runCalibration()},null,2));
