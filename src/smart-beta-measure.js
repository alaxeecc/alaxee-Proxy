/**
 * Measurement engine for a future explicitly started, controlled comparison.
 * Nothing here sends requests or modifies settings by itself: the caller must
 * supply guarded switch/verify/probe functions and recovery. The result is not
 * proof of physical route or a causal estimate of general browsing experience.
 */
const MAX_TARGETS=3, PAIRS=3;
export function validateComparisonTargets(input) {
  if (!Array.isArray(input) || input.length<1 || input.length>MAX_TARGETS) throw new Error('invalid target count');
  const urls=input.map(value=>{
    if(typeof value!=='string' || value.length>2048)throw new Error('invalid target');
    let url;try{url=new URL(value);}catch{throw new Error('invalid target');}
    if(url.protocol!=='https:' || url.username || url.password || url.search || url.hash || !url.hostname || url.port)
      throw new Error('only public HTTPS targets without credentials, ports, query or fragment');
    const host=url.hostname.toLowerCase();
    if(host.includes(':') || /^\d+(\.\d+)*$/.test(host) || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|test)$/.test(host))
      throw new Error('local or IP targets are not permitted');
    return url.href;
  });
  if(new Set(urls).size!==urls.length)throw new Error('duplicate target');
  return urls;
}
function median(a){const sorted=[...a].sort((x,y)=>x-y),n=sorted.length;return n%2 ? sorted[(n-1)/2] : (sorted[n/2-1]+sorted[n/2])/2;}
function stats(attempts){
  const successful=attempts.filter(x=>x.ok).map(x=>x.ms).sort((a,b)=>a-b);
  const failuresByReason={http:0,timeout:0,oversize:0,network:0};
  for(const attempt of attempts)if(!attempt.ok)failuresByReason[attempt.reason]++;
  return {attempts:attempts.length,successes:successful.length,failures:attempts.length-successful.length,failuresByReason,
    samples:attempts.map(x=>x.ok?Math.round(x.ms):null),
    medianMs:successful.length?Math.round(median(successful)):null,
    p90Ms:successful.length?Math.round(successful[Math.ceil(successful.length*0.9)-1]):null};
}
/** Prefer more successful attempts, then lower median successful duration.
 * Equal medians conservatively retain proxy; no successful attempts => none.
 * This recommendation is based only on these requests; it does not change rules.
 */
export function recommendRoute(proxy,direct){
  const p=proxy.filter(x=>x.ok),d=direct.filter(x=>x.ok);
  if(!p.length&&!d.length)return 'none';
  if(p.length!==d.length)return p.length>d.length?'proxy':'direct';
  return Math.round(median(d.map(x=>x.ms)))<Math.round(median(p.map(x=>x.ms)))?'direct':'proxy';
}
/**
 * Inputs are deliberately constrained: HTTPS no user info/query/fragment/port,
 * up to three targets and three paired attempts each. Outputs contain indexes,
 * never URLs. Alternate AB/BA ordering on consecutive pairs and across targets.
 * A failed switch/verification or cancellation invalidates the entire report.
 * Probe failure counts as a request failure, not as 0ms. No requests are retried.
 */
export async function compareTargets({targets,switchMode,verify,probe,signal}){
  const urls=validateComparisonTargets(targets);
  if(typeof switchMode!=='function' || typeof verify!=='function' || typeof probe!=='function')throw new TypeError('missing comparison dependency');
  const rows=urls.map((_,index)=>({target:index+1,proxy:[],direct:[]}));
  function check(){if(signal?.aborted)throw new Error('comparison cancelled');}
  for(let pair=0;pair<PAIRS;pair++){
    for(let index=0;index<urls.length;index++){
      const order=(pair+index)%2===0 ? ['proxy','direct'] : ['direct','proxy'];
      for(const mode of order){
        check();if(await switchMode(mode)!==true)throw new Error('configuration switch unconfirmed');
        check();if(await verify(mode)!==true)throw new Error('configuration ownership lost');
        check();const outcome=await probe(urls[index],signal);
        check();if(await verify(mode)!==true)throw new Error('configuration changed during request');
        if(!outcome || typeof outcome.ok!=='boolean' || (outcome.ok && (!Number.isFinite(outcome.ms)||outcome.ms<0||outcome.ms>120000)))throw new Error('invalid measurement');
        rows[index][mode].push(outcome.ok?{ok:true,ms:outcome.ms}:{ok:false,reason:['http','timeout','oversize','network'].includes(outcome.reason)?outcome.reason:'network'});
      }
    }
  }
  return rows.map(row=>({target:row.target,proxy:stats(row.proxy),direct:stats(row.direct),recommendation:recommendRoute(row.proxy,row.direct)}));
}

/** GET only, no credentials, no redirects/cache; limit time and body size. */
export async function probeComparisonTarget(url,outerSignal,fetchImpl=fetch){
  const controller=new AbortController();
  const abort=()=>controller.abort();
  if(outerSignal?.aborted)controller.abort();else outerSignal?.addEventListener('abort',abort,{once:true});
  let timedOut=false;const timer=setTimeout(()=>{timedOut=true;abort();},8000), start=performance.now();
  let reader;
  try{
    const response=await fetchImpl(url,{method:'GET',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:controller.signal});
    if(!response.ok || response.redirected)return {ok:false,reason:'http'};
    let size=0;
    if(response.body){
      reader=response.body.getReader();
      for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>2*1024*1024){await reader.cancel();return {ok:false,reason:'oversize'};}}
    }
    return {ok:true,ms:performance.now()-start};
  }catch{return {ok:false,reason:timedOut?'timeout':'network'};}
  finally{clearTimeout(timer);outerSignal?.removeEventListener('abort',abort);if(reader)reader.releaseLock();}
}
