/**
 * Controlled fixture analysis only. Replays an independently collected set of
 * proxy/direct observations against a frozen baseline and policy choice.
 * It does not switch browser settings or send requests. This off-policy replay
 * does not estimate causal real-world browsing effect or prove actual exit.
 */
function median(values) {
  const sorted=[...values].sort((a,b)=>a-b),n=sorted.length;
  return n%2?sorted[(n-1)/2]:(sorted[n/2-1]+sorted[n/2])/2;
}
function summarize(attempts) {
  const ms=attempts.filter(x=>x.success).map(x=>x.ms);
  return {attempts:attempts.length,successes:ms.length,failures:attempts.length-ms.length,
    medianMs:ms.length?Math.round(median(ms)):null};
}
export function replayHoldouts(records) {
  if(!Array.isArray(records) || !records.length || records.length>100)throw Error('invalid replay records');
  const baseline=[],smart=[];let unconfirmed=0;
  for(const record of records) {
    if(!['proxy','direct'].includes(record.baselineRoute) || !['proxy','direct'].includes(record.smartRoute) ||
       !['proxy','direct','unconfirmed'].includes(record.observedSmartRoute))throw Error('invalid route');
    for(const route of ['proxy','direct']) {
      const samples=record.holdout?.[route];
      if(!Array.isArray(samples) || samples.length!==8 || !samples.every(x=>typeof x?.success==='boolean' &&
        (!x.success || (Number.isFinite(x.ms) && x.ms>=0 && x.ms<=120000))))throw Error('invalid holdout');
    }
    if(record.smartRoute!==record.observedSmartRoute){unconfirmed++;continue;}
    baseline.push(...record.holdout[record.baselineRoute]);
    smart.push(...record.holdout[record.smartRoute]);
  }
  return {includedTargets:records.length-unconfirmed,unconfirmedTargets:unconfirmed,
    baseline:summarize(baseline),smart:summarize(smart)};
}
