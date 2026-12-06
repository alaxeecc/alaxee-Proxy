/**
 * Controlled, local-only benchmark of the production beta *policy*, not Edge.
 * Artificial servers and virtual policy time cannot establish real-world effect.
 * No user settings, external URLs, browser configuration or user traffic.
 */
import http from 'node:http';
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import {createSmartBetaPolicy} from '../src/smart-beta-policy.js';

const scenarios=[
  {host:'direct-fast.example.test',proxyMs:130,directMs:8},
  {host:'proxy-fast.example.test',proxyMs:8,directMs:130},
  {host:'similar.example.test',proxyMs:20,directMs:20},
  {host:'direct-fails.example.test',proxyMs:20,directMs:8,directStatus:503}
];
const context={enabled:true,consent:true,directTrialConsent:true,observationAuthorized:true,hostsAuthorized:true,epoch:'isolated'};
const body=Buffer.alloc(1024,65);
const median=values=>{const sorted=[...values].sort((a,b)=>a-b),n=sorted.length;return n%2 ? sorted[(n-1)/2] : (sorted[n/2-1]+sorted[n/2])/2;};
function listen(route){
  const server=http.createServer((req,res)=>{
    const scenario=scenarios.find(s=>s.host===req.headers.host);
    if(!scenario || req.method!=='GET' || req.url!=='/fixture') {res.writeHead(400);res.end();return;}
    setTimeout(()=>{res.writeHead(scenario[route+'Status']??200,{'Content-Length':body.length,'Cache-Control':'no-store','X-Lab-Route':route});res.end(body);},scenario[route+'Ms']);
  });
  return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server));});
}
function request(server,host){
  return new Promise(resolve=>{
    const started=performance.now();let settled=false;
    const finish=(success,route=null,bytes=0,status=null)=>{if(settled)return;settled=true;resolve({success,route,bytes,status,ms:performance.now()-started});};
    const req=http.get({hostname:'127.0.0.1',port:server.address().port,path:'/fixture',headers:{host},agent:false},res=>{
      let bytes=0;res.on('data',chunk=>{bytes+=chunk.length;});res.on('end',()=>finish(res.statusCode===200,res.headers['x-lab-route'],bytes,res.statusCode));res.on('error',()=>finish(false));
    });
    req.setTimeout(3000,()=>req.destroy());req.on('error',()=>finish(false));
  });
}
function stats(entries){
  const values=entries.filter(x=>x.success).map(x=>x.ms).sort((a,b)=>a-b);
  return {requests:entries.length,successes:values.length,failures:entries.length-values.length,
    medianMs:values.length?Math.round(median(values)):null,
    p90Ms:values.length?Math.round(values[Math.ceil(values.length*0.9)-1]):null,
    meanMs:values.length?Math.round(values.reduce((a,b)=>a+b,0)/values.length):null};
}
export async function runBenchmark({rounds=18}={}){
  if(!Number.isInteger(rounds)||rounds<6||rounds>50)throw new Error('invalid fixture rounds');
  let proxy,direct;
  try{
    proxy=await listen('proxy');direct=await listen('direct');
    // Tests accelerate trial timing with a synthetic clock; results do not
    // represent production's minute-long interval or traffic concurrency.
    const policy=createSmartBetaPolicy({trialIntervalMs:1,trialDurationMs:20000});
    let clock=1_000_000;
    const records=Object.fromEntries(scenarios.map(s=>[s.host,{baseline:[],smart:[]}]));
    for(let round=0;round<rounds;round++) for(const scenario of scenarios){
      // Alternating ordering reduces a fixed first/second measurement bias.
      for(const mode of round%2===0?['baseline','smart']:['smart','baseline']){
        const route=mode==='baseline'?'proxy':policy.route(scenario.host,context,clock);
        const result=await request(route==='proxy'?proxy:direct,scenario.host);
        // Server marker independently confirms which controlled fixture replied.
        if(result.route && (result.route!==route || result.bytes!==body.length))throw new Error('fixture route or payload mismatch');
        records[scenario.host][mode].push(result);
        if(mode==='smart'){
          // Production observer excludes HTTP error completions from evidence and
          // abandons a direct trial; transport errors can count as failures.
          const accepted=(result.success || result.status===null) && policy.observe({host:scenario.host,route,type:'image',result:result.success?'success':'failure',
            durationMs:result.ms,bytes:result.bytes,stable:true,redirected:false,fromCache:false},context,clock);
          if(!accepted && route==='direct')policy.abandonTrial(scenario.host,context,clock);
          if(accepted && result.success && route==='proxy')policy.startTrial(scenario.host,context,clock);
          clock+=1000;
        }
      }
    }
    return scenarios.map(s=>{
      const r=records[s.host],baseline=stats(r.baseline),smart=stats(r.smart);
      return {scenario:s.host,artificialDelayMs:{proxy:s.proxyMs,direct:s.directMs},baseline,smart,
        smartProxy:r.smart.filter(x=>x.route==='proxy').length,smartDirect:r.smart.filter(x=>x.route==='direct').length,
        medianDifferenceMs:baseline.medianMs===null||smart.medianMs===null?null:smart.medianMs-baseline.medianMs};
    });
  }finally{
    for(const server of [proxy,direct])if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const results=await runBenchmark();
  console.log(JSON.stringify({scope:'Local synthetic HTTP; production policy with accelerated clock; not Edge or real network',results},null,2));
}
