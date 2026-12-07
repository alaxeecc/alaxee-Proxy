/**
 * Runtime orchestration for the explicitly enabled opt-in beta.
 * Samples are best-effort estimates, not proof of route or privacy isolation.
 * Callers must surface the limitations and supply real permission state. The
 * proxy writer must be shared by all in-extension manual and automatic writes.
 */
import {buildChromeProxyConfig, proxyConfigEquals} from './core.js';
import {createSmartBetaPolicy, buildSmartBetaPac} from './smart-beta-policy.js';
import {createSmartBetaObserver} from './smart-beta-observer.js';
import {compareTargets,probeComparisonTarget,validateComparisonTargets} from './smart-beta-measure.js';

export function createSmartBetaRuntime({writer,readSettings,hasPermissions,isRegularTab,now=Date.now,probe=probeComparisonTarget,learningStore=null}) {
  if (!writer || typeof readSettings!=='function' || typeof hasPermissions!=='function' || typeof isRegularTab!=='function') throw new TypeError('invalid beta runtime dependencies');
  let generation=0, policy=null, observer=null, context=null, settings=null, expected=null, applying=false;
  let status='off', observations=0, comparison=null, recoveryNotice=null, recommendations=null;
  let memoryEnabled=false,memoryLoaded=0,memoryFailed=false,saveTimer=null,saveQueue=Promise.resolve();
  const getStatus=()=>({status,active:status==='active',observations,memoryEnabled,memoryLoaded,memoryFailed,...(recoveryNotice?{recoveryNotice}:{}),
    ...(status==='active' && policy ? {progress:policy.summary(context,now()),updating:applying,comparing:comparison!==null} : {})});
  async function baselineDigest(config) {
    const bytes=new TextEncoder().encode(JSON.stringify(config));
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
  }
  function captureLearning() {
    if(!memoryEnabled || !policy || !context || !settings) return null;
    const learning=policy.exportLearning(context,now());
    return learning ? {version:1,baseline:buildChromeProxyConfig(settings),learning} : null;
  }
  function saveCaptured(value) {
    if(!value || !learningStore)return saveQueue;
    saveQueue=saveQueue.catch(()=>{}).then(async()=>{
      await learningStore.write({version:1,baselineHash:await baselineDigest(value.baseline),learning:value.learning});
      memoryFailed=false;
    }).catch(()=>{memoryFailed=true;});
    return saveQueue;
  }
  function scheduleLearning(token) {
    if(!memoryEnabled || !learningStore || saveTimer!==null)return;
    saveTimer=setTimeout(()=>{
      saveTimer=null;
      if(token===generation && status==='active') {
        try {void saveCaptured(captureLearning());}catch{memoryFailed=true;}
      }
    },1000);
  }
  async function clearSavedLearning() {
    if(!['off','recovery-required'].includes(status) || !learningStore)return {status:'not-ready'};
    const operation=saveQueue.catch(()=>{}).then(async()=>{
      if(!['off','recovery-required'].includes(status))return {status:'not-ready'};
      try {await learningStore.clear();return {status:'cleared'};}catch{return {status:'failed'};}
    });
    saveQueue=operation.then(()=>{},()=>{});
    return operation;
  }
  function invalidate() {
    generation++;
    if(saveTimer!==null){clearTimeout(saveTimer);saveTimer=null;}
    memoryEnabled=false;memoryLoaded=0;
    comparison?.abort();comparison=null;recommendations=null;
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
    let final=null;try{final=captureLearning();}catch{memoryFailed=true;}
    invalidate();const token=generation;status='stopping';recoveryNotice=null;
    try {
      const [,result]=await Promise.all([saveCaptured(final),writer.stop()]);
      if(token!==generation) return {status:'cancelled'};
      status=['nothing','restored'].includes(result.status) ? 'off' : 'recovery-required';
      return {...getStatus(),recovery:result.status};
    } catch {if(token!==generation)return {status:'cancelled'};status='recovery-required';return {...getStatus(),recovery:'failed'};}
  }
  async function manual(value, finalize=null) {
    let final=null;try{final=captureLearning();}catch{memoryFailed=true;}
    invalidate();const token=generation;status='stopping';recoveryNotice=null;
    try {
      const [,result]=await Promise.all([saveCaptured(final),writer.manual(value,finalize)]);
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
  async function start({consent=false,directTrialConsent=false,saveLearning=false}={}) {
    if (status!=='off') return {status:'not-ready'};
    if (consent!==true || directTrialConsent!==true) return {status:'consent-required'};
    invalidate();const token=generation;status='starting';recoveryNotice=null;memoryFailed=false;
    if(saveLearning===true && !learningStore){status='off';return {status:'memory-unavailable'};}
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
      let imported=0;
      if(saveLearning===true){
        try {
          await saveQueue;const saved=await learningStore.read();
          if(token!==generation)return {status:'cancelled'};
          if(saved?.version===1 && saved.baselineHash===await baselineDigest(normal) && freshPolicy.importLearning(saved.learning,freshContext,now()))imported=freshPolicy.size;
        } catch {if(token!==generation)return {status:'cancelled'};status='off';memoryFailed=true;return {status:'memory-unavailable'};}
      }
      buildSmartBetaPac(value,freshPolicy,freshContext,now());
      const started=await writer.start(normal);
      if (token!==generation) return {status:'cancelled'};
      if (started.status!=='started') {status='recovery-required';return {status:started.status};}
      policy=freshPolicy;context=freshContext;settings=value;expected=normal;memoryEnabled=saveLearning===true;memoryLoaded=imported;
      observer=createSmartBetaObserver({policy,getContext:()=>context,isRegularTab,now,onChange:async({sampleAccepted})=>{if(token===generation && sampleAccepted)observations++;await applyPlan(token);if(token===generation && status==='active')scheduleLearning(token);}});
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
    // Test the actual endpoint without ordinary domain bypass rules. Direct
    // temporarily applies to the whole regular browser configuration.
    const proxy=buildChromeProxyConfig({...settings,whitelist:[],blacklist:[],failoverDirect:false,smartRoutingEnabled:false});
    const direct={mode:'direct'};
    recommendations=null;comparison=controller;observer.invalidate();applying=true;
    let report=null, failure='failed', restored=false;
    try {
      report=await compareTargets({targets:urls,signal:controller.signal,probe,
        switchMode:async mode=>{
          if(token!==generation || controller.signal.aborted)return false;
          const result=await writer.apply(mode==='proxy'?proxy:direct);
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
    if(report){const comparisonId=crypto.randomUUID();recommendations={id:comparisonId,created:now(),rows:report.map((row,index)=>({host:new URL(urls[index]).hostname,choice:row.recommendation}))};return {status:'completed',comparisonId,results:report};}
    return {status:failure};
  }
  async function applyRecommendation({target,consent,comparisonId}={}) {
    if(consent!==true)return {status:'consent-required'};
    if(status!=='active' || applying || comparison || !recommendations || !Number.isInteger(target))return {status:'not-ready'};
    if(typeof comparisonId!=='string' || comparisonId!==recommendations.id)return {status:'expired'};
    const token=generation, selected=recommendations.rows[target-1],at=now();
    if(!selected || !['proxy','direct'].includes(selected.choice) || !Number.isSafeInteger(at) || at<recommendations.created || at-recommendations.created>5*60*1000)return {status:'expired'};
    applying=true;
    try {
      if((await writer.verify()).status!=='owned' || token!==generation)throw new Error('control lost');
      observer.invalidate();
      if(!policy.setMeasuredRoute(selected.host,selected.choice,context,now())){applying=false;return {status:'unavailable'};}
      await applyPlan(token);
      if(token!==generation || status!=='active')return {status:'recovery-required'};
      recommendations.rows[target-1]=null;scheduleLearning(token);
      return {status:'applied',route:selected.choice};
    } catch {if(token===generation){invalidate();status='recovery-required';}return {status:'recovery-required'};}
    finally {if(token===generation)applying=false;}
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
  return {init,start,stop,manual,clearSavedLearning,compare,applyRecommendation,cancelComparison,checkControl,getStatus,routeForHost,before,headers,redirect,
    complete:details=>finish(details,'complete'),error:details=>finish(details,'error')};
}
