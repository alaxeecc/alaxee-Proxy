/**
 * Runtime orchestration for the explicitly enabled opt-in beta.
 * Samples are best-effort estimates, not proof of route or privacy isolation.
 * Callers must surface the limitations and supply real permission state. The
 * proxy writer must be shared by all in-extension manual and automatic writes.
 */
import {buildChromeProxyConfig, proxyConfigEquals, resolveDomainRoute} from './core.js';
import {createSmartBetaPolicy, buildSmartBetaPac} from './smart-beta-policy.js';
import {createSmartBetaObserver} from './smart-beta-observer.js';
import {compareTargets,probeComparisonTarget,validateComparisonTargets} from './smart-beta-measure.js';

export function createSmartBetaRuntime({writer,readSettings,hasPermissions,isRegularTab,now=Date.now,probe=probeComparisonTarget}) {
  if (!writer || typeof readSettings!=='function' || typeof hasPermissions!=='function' || typeof isRegularTab!=='function') throw new TypeError('invalid beta runtime dependencies');
  let generation=0, policy=null, observer=null, context=null, settings=null, expected=null, applying=false;
  let status='off', observations=0, comparison=null, recoveryNotice=null;
  const getStatus=()=>({status,active:status==='active',observations,...(recoveryNotice?{recoveryNotice}:{}),
    ...(status==='active' && policy ? {progress:policy.summary(context,now()),updating:applying,comparing:comparison!==null} : {})});
  function invalidate() {
    generation++;
    comparison?.abort();comparison=null;
    observer?.invalidate();
    observer=null;policy=null;context=null;settings=null;expected=null;applying=false;observations=0;
  }
  async function init() {
    invalidate();const token=generation;status='recovering';recoveryNotice=null;
    try {
      const result=await writer.recover();
      if(token!==generation) return {status:'cancelled'};
      status=['nothing','restored'].includes(result.status) ? 'off' : 'recovery-required';
      if(result.status==='restored')recoveryNotice='worker-restored';
      return {...getStatus(),recovery:result.status};
    } catch {if(token!==generation)return {status:'cancelled'};status='recovery-required';return {...getStatus(),recovery:'failed'};}
  }
  async function stop() {
    invalidate();const token=generation;status='stopping';recoveryNotice=null;
    try {
      const result=await writer.stop();
      if(token!==generation) return {status:'cancelled'};
      status=['nothing','restored'].includes(result.status) ? 'off' : 'recovery-required';
      return {...getStatus(),recovery:result.status};
    } catch {if(token!==generation)return {status:'cancelled'};status='recovery-required';return {...getStatus(),recovery:'failed'};}
  }
  async function manual(value) {
    invalidate();const token=generation;status='stopping';recoveryNotice=null;
    try {
      const result=await writer.manual(value);
      if(token!==generation) return {status:'cancelled'};
      status=['applied','unchanged'].includes(result.status) ? 'off' : 'recovery-required';
      return result;
    } catch {if(token!==generation)return {status:'cancelled'};status='recovery-required';return {status:'failed'};}
  }
  async function applyPlan(token) {
    if (status!=='active' || token!==generation || !policy || !observer || comparison) return;
    const value={mode:'pac_script',pacScript:{data:buildSmartBetaPac(settings,policy,context,now()),mandatory:true}};
    if (expected && proxyConfigEquals(expected,value)) return;
    observer.invalidate();applying=true;
    try {
      const outcome=await writer.apply(value);
      if (token!==generation) return;
      if (!['applied','unchanged'].includes(outcome.status)) throw new Error(outcome.status);
      expected=value;
    } catch {
      if (token===generation) {invalidate();status='recovery-required';}
    } finally {if(token===generation) applying=false;}
  }
  async function start({consent=false,directTrialConsent=false}={}) {
    if (status!=='off') return {status:'not-ready'};
    if (consent!==true || directTrialConsent!==true) return {status:'consent-required'};
    invalidate();const token=generation;status='starting';recoveryNotice=null;
    try {
      const authorized=await hasPermissions();
      if (token!==generation) return {status:'cancelled'};
      if (authorized!==true) {status='off';return {status:'permission-required'};}
      const value=structuredClone(await readSettings());
      if (token!==generation) return {status:'cancelled'};
      // Never silently turn a direct-mode configuration into proxy mode.
      if(value.mode!=='proxy') {status='off';return {status:'proxy-mode-required'};}
      const normal=buildChromeProxyConfig(value);
      // Validate the proxy endpoint and smart PAC before writing a journal.
      const freshPolicy=createSmartBetaPolicy();
      const freshContext={enabled:true,consent:true,directTrialConsent:true,observationAuthorized:true,hostsAuthorized:true,epoch:String(token)};
      buildSmartBetaPac(value,freshPolicy,freshContext,now());
      const started=await writer.start(normal);
      if (token!==generation) return {status:'cancelled'};
      if (started.status!=='started') {status='recovery-required';return {status:started.status};}
      policy=freshPolicy;context=freshContext;settings=value;expected=normal;
      observer=createSmartBetaObserver({policy,getContext:()=>context,isRegularTab,now,onChange:({sampleAccepted})=>{if(token===generation && sampleAccepted)observations++;return applyPlan(token);}});
      status='active';
      await applyPlan(token);
      if(token!==generation || status!=='active') return {status:'failed'};
      return {status:'started'};
    } catch {
      if(token===generation) {invalidate();status='recovery-required';}
      return {status:'failed'};
    }
  }
  async function compare({targets,consent}={}) {
    // Validate before touching the browser proxy or initiating any request.
    if(consent!==true)return {status:'consent-required'};
    let urls;try{urls=validateComparisonTargets(targets);}catch{return {status:'invalid-targets'};}
    if(status!=='active' || !expected || applying || comparison)return {status:'not-ready'};
    const token=generation, controller=new AbortController(), smart=structuredClone(expected);
    const baseline=buildChromeProxyConfig(settings);
    const startedAt=now();
    // PAC decisions expire independently of the worker while the comparison
    // runs. Remember the initial deadline so a mixed-plan run is not presented
    // as an interpretable route comparison. No hostnames are returned.
    const directPlans=new Map(policy.directSnapshot(context,startedAt).map(entry=>[entry.host,entry]));
    const planned=urls.map(url=>directPlans.has(new URL(url).hostname)?'direct':'proxy');
    const deadlines=urls.map(url=>directPlans.get(new URL(url).hostname)??null);
    const baselinePlanned=urls.map(url=>resolveDomainRoute(new URL(url).hostname,{...settings,smartRoutingEnabled:false}));
    comparison=controller;observer.invalidate();applying=true;
    let report=null, failure='failed', restored=false;
    try {
      report=await compareTargets({targets:urls,signal:controller.signal,probe,
        switchMode:async mode=>{
          if(token!==generation || controller.signal.aborted)return false;
          const result=await writer.apply(mode==='baseline'?baseline:smart);
          return token===generation && !controller.signal.aborted && ['applied','unchanged'].includes(result.status);
        },
        verify:async()=>token===generation && !controller.signal.aborted && (await writer.verify()).status==='owned'
      });
    } catch {failure=controller.signal.aborted?'cancelled':'failed';}
    finally {
      if(token===generation && status==='active') {
        try {const result=await writer.apply(smart);restored=token===generation && ['applied','unchanged'].includes(result.status);}catch{}
        if(token===generation){
          comparison=null;applying=false;
          if(!restored){invalidate();status='recovery-required';}
        }
      }
    }
    if(!restored)return {status:'recovery-required'};
    const endedAt=now();
    const uncertainClock=!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt) || endedAt<startedAt;
    const planExpired=deadlines.map(entry=>uncertainClock || (entry!==null && (endedAt>=entry.expiresAt || endedAt<entry.createdAt)));
    return report ? {status:'completed',results:report,planned,baselinePlanned,planExpired} : {status:failure};
  }
  function cancelComparison(){if(!comparison)return {status:'not-running'};comparison.abort();return {status:'cancelling'};}
  async function checkControl() {
    if(status!=='active') return getStatus();
    const token=generation;
    try {
      const result=await writer.verify();
      if(token===generation && result.status!=='owned') {invalidate();status='recovery-required';}
    } catch {if(token===generation) {invalidate();status='recovery-required';}}
    return getStatus();
  }
  function before(details) {if(status==='active' && !applying)observer?.before(details);}
  function headers(details) {if(status==='active' && !applying)observer?.headers(details);}
  function redirect(details) {
    if(status!=='active' || !observer)return;
    observer.redirect(details);
    if(observer.halted) {invalidate();status='recovery-required';void writer.stop().catch(()=>{});}
  }
  function finish(details,kind) {
    if(status!=='active' || applying || !observer) return Promise.resolve(false);
    return observer[kind](details).catch(()=>{invalidate();status='recovery-required';return false;});
  }
  function routeForHost(host) {return status==='active' && policy ? policy.route(host,context,now()) : null;}
  return {init,start,stop,manual,compare,cancelComparison,checkControl,getStatus,routeForHost,before,headers,redirect,
    complete:details=>finish(details,'complete'),error:details=>finish(details,'error')};
}
