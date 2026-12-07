/** Real loopback HTTP transport with synthetic endpoints, not Edge or public internet. */
import http from 'node:http';
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import {createSmartBetaPolicy} from '../src/smart-beta-policy.js';
import {createSmartBetaObserver} from '../src/smart-beta-observer.js';
import {oracle} from './smart-beta-validation.mjs';

const HOST='media.example.com';
const CTX={enabled:true,consent:true,directTrialConsent:true,observationAuthorized:true,hostsAuthorized:true,epoch:'loopback'};
const cases=[{id:'direct-faster',proxy:180,direct:15},{id:'proxy-faster',proxy:15,direct:180},{id:'similar',proxy:30,direct:30}];
async function server(route,delay,log){
  const srv=http.createServer((req,res)=>{
    log.push({route,path:req.url});setTimeout(()=>{const body=Buffer.alloc(1024,route==='proxy'?80:68);res.writeHead(200,{'Content-Length':body.length,'Cache-Control':'no-store'});res.end(body);},delay);
  });
  await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(0,'127.0.0.1',resolve);});return srv;
}
async function request(server,route,phase){
  const started=performance.now();
  // The HTTP proxy fixture answers absolute-form requests itself; it is not a
  // CONNECT tunnel or forwarding proxy. Direct uses origin-form requests.
  const path=route==='proxy'?`http://${HOST}/${phase}`:`/${phase}`;
  return await new Promise((resolve,reject)=>{
    const req=http.get({host:'127.0.0.1',port:server.address().port,path,headers:{Host:HOST,Connection:'close'},agent:false},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({success:res.statusCode===200,ms:performance.now()-started,marker:Buffer.concat(chunks)[0]}));
    });req.setTimeout(2000,()=>req.destroy(new Error('timeout')));req.on('error',reject);
  });
}
async function runCase(spec,replicate){
  const log=[];const proxy=await server('proxy',spec.proxy,log),direct=await server('direct',spec.direct,log);
  try{
    const endpoints={proxy,direct},trainingEvents=[];let now=1_000_000,id=0;
    const policy=createSmartBetaPolicy(),observer=createSmartBetaObserver({policy,getContext:()=>CTX,isRegularTab:async()=>true,now:()=>now});
    for(let i=0;i<12;i++){
      const route=policy.route(HOST,CTX,now),e={requestId:String(id++),tabId:1,method:'GET',type:'image',url:`http://${HOST}/training`,timeStamp:now};
      observer.before(e);const actual=await request(endpoints[route],route,'training');
      if(actual.marker!==(route==='proxy'?80:68))throw new Error('training route marker mismatch');
      observer.headers({...e,responseHeaders:[{name:'content-length',value:'1024'}]});now+=Math.max(1,Math.round(actual.ms));
      if(!await observer.complete({...e,timeStamp:e.timeStamp+actual.ms,statusCode:200,fromCache:false}))throw new Error('training event rejected');
      trainingEvents.push({route,success:actual.success,ms:actual.ms});now+=61_000;
    }
    const choice=policy.route(HOST,CTX,now),phase=policy.summary(CTX,now),holdout={proxy:[],direct:[]};
    for(let i=0;i<8;i++)for(const route of ((i+replicate)%2?['direct','proxy']:['proxy','direct'])){
      const actual=await request(endpoints[route],route,'holdout');
      if(actual.marker!==(route==='proxy'?80:68))throw new Error('holdout route marker mismatch');holdout[route].push(actual);
    }
    const truth=oracle(holdout.proxy,holdout.direct);
    const grade=['proxy','direct'].includes(truth.preference)?(choice===truth.preference?'consistent':'inconsistent'):'unresolved';
    const count=(route,phase)=>log.filter(x=>x.route===route&&x.path.includes(phase)).length;
    const received={training:{proxy:count('proxy','training'),direct:count('direct','training')},holdout:{proxy:count('proxy','holdout'),direct:count('direct','holdout')}};
    return {scenario:spec.id,replicate,choice,grade,oracle:truth,phase,received,trainingEvents,holdout};
  }finally{await Promise.all([new Promise(resolve=>proxy.close(resolve)),new Promise(resolve=>direct.close(resolve))]);}
}
export async function runLoopback(){const results=[];for(const spec of cases)for(let i=0;i<3;i++)results.push(await runCase(spec,i));return {protocol:'loopback-http-observer-v1',results};}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)console.log(JSON.stringify(await runLoopback(),null,2));
