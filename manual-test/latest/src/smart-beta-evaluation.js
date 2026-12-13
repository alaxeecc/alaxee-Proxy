/**
 * Exploratory, independent evaluation of already-completed probe windows.
 *
 * This module makes no requests, changes no proxy settings, retains no target
 * identifiers and makes no claim about physical exit or real browsing. Results
 * are descriptive heuristics, NOT statistical significance or causal evidence.
 * The caller is responsible for consent, fixed targets/configuration, excluding
 * evaluation traffic from learning, cancellation, and verified proxy recovery.
 */
export const EVALUATION_WINDOWS = 5;
export const EVALUATION_MIN_GAP_MS = 30 * 60 * 1000;
const SAMPLES_PER_ROUTE = 3;
const MAX_TARGETS = 3;
const ABSOLUTE_MS = 100;
const RATIO = 0.8;

function median(values) {
  const a=[...values].sort((x,y)=>x-y);
  return a[Math.floor(a.length/2)];
}
function samplesValid(samples) {
  return Array.isArray(samples) && samples.length===SAMPLES_PER_ROUTE &&
    samples.every(n=>n===null || (Number.isFinite(n) && n>=0 && n<=120000));
}

/**
 * Exactly five consecutive windows, >=30 minutes apart, for a fixed ordered set
 * of 1-3 targets. Each target has exactly three successful durations or nulls
 * for failed attempts. Only numeric target indexes and sample values are used; other input fields
 * are ignored and no names, URLs, error strings or settings are returned. The caller must not pool evaluations from changed
 * targets, networks or configuration. Incomplete input has no verdict.
 */
export function summarizeEvaluation(windows) {
  if(!Array.isArray(windows) || windows.length!==EVALUATION_WINDOWS) return {status:'insufficient'};
  let targetCount=null,previous=null;
  for(const window of windows) {
    if(!window || !Number.isSafeInteger(window.at) || window.at<0 ||
       (previous!==null && window.at-previous<EVALUATION_MIN_GAP_MS) ||
       !Array.isArray(window.rows) || window.rows.length<1 || window.rows.length>MAX_TARGETS ||
       (targetCount!==null && window.rows.length!==targetCount)) return {status:'insufficient'};
    targetCount=window.rows.length;previous=window.at;
    if(!window.rows.every((row,i)=>row && row.target===i+1 && samplesValid(row.proxy) && samplesValid(row.direct))) return {status:'insufficient'};
  }
  const targets=[];
  for(let i=0;i<targetCount;i++) {
    let proxyFailures=0,directFailures=0,directWindows=0,proxyWindows=0;
    const differences=[];
    for(const window of windows) {
      const row=window.rows[i];
      proxyFailures+=row.proxy.filter(n=>n===null).length;
      directFailures+=row.direct.filter(n=>n===null).length;
      if(row.proxy.includes(null) || row.direct.includes(null))continue;
      const p=median(row.proxy),d=median(row.direct);
      differences.push(p-d);
      if(p-d>=ABSOLUTE_MS && d<=p*RATIO)directWindows++;
      if(d-p>=ABSOLUTE_MS && p<=d*RATIO)proxyWindows++;
    }
    // Failures are exposed separately, not replaced with zero or omitted from
    // a claimed winner. Three successes per window are insufficient to infer
    // reliability or tail percentiles; a failed probe means no speed verdict.
    let verdict='insufficient';
    if(proxyFailures===0 && directFailures===0) {
      verdict=directWindows>=4?'direct-lower-in-4-windows':proxyWindows>=4?'proxy-lower-in-4-windows':'no-clear-difference';
    }
    targets.push({target:i+1,verdict,proxyFailures,directFailures,
      comparableWindows:differences.length,medianDifferenceMs:differences.length===EVALUATION_WINDOWS?Math.round(median(differences)):null});
  }
  return {status:'completed',windows:EVALUATION_WINDOWS,targets};
}

/**
 * Orchestrate five explicitly authorised windows while the owning page exists.
 * No persistence, automatic restart or proxy logic: runWindow must independently
 * enforce consent, verify ownership, isolate observations and restore settings.
 * The caller must cancel on page closure, trial stop, endpoint/config changes or
 * any inability to validate the original session. Timer delays use a monotonic
 * clock. A long wait is deliberate: do not compress missed windows after sleep.
 */
export function createEvaluationRunner({runWindow,cancelWindow,now=()=>performance.now(),schedule=setTimeout,unschedule=clearTimeout,onUpdate=()=>{}}) {
  if(typeof runWindow!=='function' || typeof cancelWindow!=='function' || typeof now!=='function' || typeof schedule!=='function' || typeof unschedule!=='function' || typeof onUpdate!=='function') throw new TypeError('invalid evaluation runner dependencies');
  let generation=0,timer=null,running=false,windows=[],inFlight=false;
  function emit(status,extra={}) {onUpdate({status,completed:windows.length,total:EVALUATION_WINDOWS,...extra});}
  function cancel() {
    if(!running)return;
    generation++;running=false;
    if(timer!==null){unschedule(timer);timer=null;}
    if(inFlight){try{cancelWindow();}catch{}}
    windows=[];emit('cancelled');
  }
  async function step(token) {
    if(!running || token!==generation)return;
    const at=Math.floor(now());
    if(!Number.isSafeInteger(at) || at<0 || (windows.length && at-windows.at(-1).at<EVALUATION_MIN_GAP_MS)) {
      // No probe while the monotonic clock is invalid or a timer fired early.
      cancel();return;
    }
    inFlight=true;emit('measuring');
    if(!running || token!==generation){inFlight=false;return;}
    let rows;
    try {rows=await runWindow();} catch {if(token===generation){running=false;windows=[];emit('failed');}return;} finally {if(token===generation)inFlight=false;}
    if(!running || token!==generation)return;
    // Reject bad rows immediately, before scheduling further traffic. Reuse the
    // summarizer validation without claiming that repeated rows are evidence.
    const synthetic=Array.from({length:EVALUATION_WINDOWS},(_,i)=>({at:i*EVALUATION_MIN_GAP_MS,rows}));
    if(summarizeEvaluation(synthetic).status!=='completed'){running=false;windows=[];emit('failed');return;}
    windows.push({at,rows:rows.map(row=>({target:row.target,proxy:[...row.proxy],direct:[...row.direct]}))});
    if(windows.length===EVALUATION_WINDOWS) {
      const result=summarizeEvaluation(windows);running=false;emit('completed',{result});windows=[];return;
    }
    emit('waiting');
    if(!running || token!==generation)return;
    timer=schedule(()=>{timer=null;void step(token);},EVALUATION_MIN_GAP_MS);
  }
  function start() {
    if(running)return false;
    running=true;windows=[];inFlight=false;const token=++generation;
    void step(token);return true;
  }
  return {start,cancel,get running(){return running;}};
}
