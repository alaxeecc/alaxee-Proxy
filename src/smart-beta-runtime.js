/**
 * Runtime orchestration for the explicitly enabled opt-in beta.
 * Samples are best-effort estimates, not proof of route or privacy isolation.
 * Callers must surface the limitations and supply real permission state. The
 * proxy writer must be shared by all in-extension manual and automatic writes.
 *
 * Session snapshot: while the trial runs, a bounded learning snapshot is kept in
 * the browser session store so a background-worker restart can resume instead of
 * silently discarding progress. Resume is deliberately conservative: only an
 * intact snapshot corroborated by the writer journal restarts the trial. A
 * stop, a manual takeover or an unconfirmed state never resumes. The session
 * store dies with the browser; this is not a cross-restart restore.
 */
import {buildChromeProxyConfig, proxyConfigEquals, resolveDomainRoute, normalizeHostname, isHostWhitelisted, isHostBlacklisted} from './core.js';
import {createSmartBetaPolicy, buildSmartBetaPac, SAMPLE_AGE_MS} from './smart-beta-policy.js';
import {createSmartBetaObserver} from './smart-beta-observer.js';
import {compareTargets,probeComparisonTarget,validateComparisonTargets} from './smart-beta-measure.js';

export function createSmartBetaRuntime({writer,readSettings,hasPermissions,isRegularTab,now=Date.now,probe=probeComparisonTarget,learningStore=null,sessionStore=null}) {
  if (!writer || typeof readSettings!=='function' || typeof hasPermissions!=='function' || typeof isRegularTab!=='function') throw new TypeError('invalid beta runtime dependencies');
  if (sessionStore && ['read','write','clear'].some(key=>typeof sessionStore[key]!=='function')) throw new TypeError('invalid session store');
  let generation=0, policy=null, observer=null, context=null, settings=null, expected=null, applying=false;
  let appliedRoutes=null, comparisonOwner=null, saveRevision=0;
  let status='off', observations=0, comparison=null, recoveryNotice=null, recommendations=null, evaluationEpoch=null;
  let memoryEnabled=false,memoryLoaded=0,memoryFailed=false,memoryRejected=false,sessionFailed=false,saveTimer=null,saveQueue=Promise.resolve();
  const getStatus=()=>({status,active:status==='active',observations,memoryEnabled,memoryLoaded,memoryFailed,memoryRejected,sessionEnabled:sessionStore!==null,sessionFailed,proxyFailureTrialConsent:context?.proxyFailureTrialConsent===true,...(recoveryNotice?{recoveryNotice}:{}),
    ...(status==='active' && policy ? {progress:policy.summary(context,now()),diagnostics:observer?.diagnostics,evaluationEpoch,updating:applying,comparing:comparison!==null} : {})});
  async function baselineDigest(config) {
    const bytes=new TextEncoder().encode(JSON.stringify(config));
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
  }
  // Captured regardless of the local opt-in: the session snapshot carries the
  // progress that a background restart must not silently discard. Whether the
  // local store may receive it is decided at capture time, because invalidate()
  // resets the opt-in flag before the queued writes run.
  function captureLearning() {
    if(!policy || !context || !settings) return null;
    const learning=policy.exportLearning(context,now());
    return learning ? {version:1,baseline:buildChromeProxyConfig(settings),learning,local:memoryEnabled===true} : null;
  }
  function enqueueSave(task) {saveQueue=saveQueue.catch(()=>{}).then(task);return saveQueue;}
  function saveLocal(value) {
    // Do not overwrite a previously saved snapshot with an empty session.
    if(!value || value.local!==true || !learningStore || !value.learning?.domains?.length)return saveQueue;
    return enqueueSave(async()=>{
      try {
        const baselineHash=await baselineDigest(value.baseline);
        if(learningStore.allowed && !await learningStore.allowed())return;
        await learningStore.write({version:1,baselineHash,learning:value.learning});memoryFailed=false;
      }
      catch {memoryFailed=true;}
    });
  }
  function saveSession(value) {
    if(!value || !sessionStore)return saveQueue;
    return enqueueSave(async()=>{
      try {
        await sessionStore.write({version:1,state:'active',savedAt:now(),consent:true,directTrialConsent:true,
          proxyFailureTrialConsent:context?.proxyFailureTrialConsent===true,
          saveLearning:value.local===true,baselineHash:await baselineDigest(value.baseline),learning:value.learning});
        sessionFailed=false;
      } catch {sessionFailed=true;}
    });
  }
  // Ending the session first means a worker killed from here on can never find
  // a resumable snapshot after the user stopped or took over manually. If the
  // clear itself fails, a 'stopping' marker is the next best guarantee.
  function endSession() {
    if(!sessionStore)return Promise.resolve();
    return enqueueSave(async()=>{
      try {await sessionStore.clear();sessionFailed=false;return;}catch{}
      try {await sessionStore.write({version:1,state:'stopping',savedAt:now()});sessionFailed=false;}
      catch {sessionFailed=true;}
    });
  }
  function persist(value) {
    if(!value)return saveQueue;
    saveLocal(value);saveSession(value);
    return saveQueue;
  }
  function scheduleLearning(token) {
    if(((!memoryEnabled || !learningStore) && !sessionStore) || saveTimer!==null)return;
    saveTimer=setTimeout(()=>{
      saveTimer=null;
      if(token===generation && status==='active') {
        try {void persist(captureLearning());}catch{memoryFailed=true;sessionFailed=true;}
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
    memoryEnabled=false;memoryLoaded=0;memoryRejected=false;
    comparison?.abort();comparison=null;comparisonOwner=null;recommendations=null;
    observer?.invalidate();
    observer=null;policy=null;context=null;settings=null;expected=null;appliedRoutes=null;applying=false;observations=0;evaluationEpoch=null;
  }
  function snapshotValid(value) {
    if(value?.version!==1 || !['active','stopping'].includes(value.state) ||
        !Number.isSafeInteger(value.savedAt) || value.savedAt>now()) return false;
    // A stopping marker only records that the session must not resume.
    if(value.state==='stopping') return true;
    return typeof value.baselineHash==='string' && value.baselineHash.length>0 && value.baselineHash.length<=128 &&
      (value.learning===null || (value.learning && typeof value.learning==='object' && !Array.isArray(value.learning))) &&
      value.consent===true && value.directTrialConsent===true && typeof value.proxyFailureTrialConsent==='boolean' && typeof value.saveLearning==='boolean';
  }
  /**
   * Conservative resume state machine. The only path that restarts the trial is
   * an intact 'active' snapshot, fresh, for the current proxy baseline, with
   * permissions still granted, corroborated by the writer journal the snapshot
   * was written after. A stop, a manual takeover or an ended writer session
   * ('nothing') discards the snapshot instead of resurrecting the trial;
   * conflicts keep it as evidence and require explicit recovery. Transient read
   * failures keep it too, so a later wake can still resume.
   */
  async function resumeSession(snapshot,recovery,token) {
    if(!snapshotValid(snapshot)) {await endSession();return false;}
    if(snapshot.state==='stopping' || now()-snapshot.savedAt>=SAMPLE_AGE_MS) {await endSession();return false;}
    if(recovery==='nothing') {await endSession();return false;}
    if(recovery!=='restored') return false;
    try {
      if(await hasPermissions()!==true) {await endSession();return false;}
      const value=structuredClone(await readSettings());
      if(value.mode!=='proxy') {await endSession();return false;}
      const normal=buildChromeProxyConfig(value);
      if(snapshot.baselineHash!==await baselineDigest(normal)) {await endSession();return false;}
      const freshPolicy=createSmartBetaPolicy();
      const freshContext={enabled:true,consent:true,directTrialConsent:true,proxyFailureTrialConsent:snapshot.proxyFailureTrialConsent===true,observationAuthorized:true,hostsAuthorized:true,epoch:String(token)};
      let imported=0;
      if(snapshot.learning) {
        // Historical evidence only: importLearning never revives a direct
        // decision and rejects snapshots it cannot fully validate.
        if(!freshPolicy.importLearning(snapshot.learning,freshContext,now())) {await endSession();return false;}
        imported=freshPolicy.size;
      }
      buildSmartBetaPac(value,freshPolicy,freshContext,now());
      const started=await writer.start(normal);
      if(token!==generation) return false;
      if(started.status!=='started') return false;
      policy=freshPolicy;context=freshContext;settings=value;expected=normal;
      const revision=saveRevision;
      const requested=snapshot.saveLearning===true && learningStore!==null &&
        (!learningStore.allowed || await learningStore.allowed());
      if(token!==generation) return false;
      memoryEnabled=requested && revision===saveRevision;
      memoryLoaded=imported;
      observer=createSmartBetaObserver({policy,getContext:()=>context,isRegularTab,isLearningEligible,now,onChange:async({sampleAccepted})=>{if(token===generation && sampleAccepted)observations++;await applyPlan(token);if(token===generation && status==='active')scheduleLearning(token);}});
      evaluationEpoch=crypto.randomUUID();status='active';
      await applyPlan(token);
      if(token!==generation || status!=='active') return false;
      recoveryNotice='worker-resumed';
      await saveSession(captureLearning());
      return true;
    } catch {
      return false;
    }
  }
  async function init() {
    invalidate();const token=generation;status='recovering';recoveryNotice=null;memoryFailed=false;sessionFailed=false;
    // Read the snapshot before writer recovery so the resume decision cannot be
    // tricked by a journal clear that happens during this boot.
    let snapshot=null,snapshotUnreadable=false;
    if(sessionStore){try{snapshot=await sessionStore.read();}catch{snapshotUnreadable=true;}}
    try {
      const result=await writer.recover();
      if(token!==generation) return {status:'cancelled'};
      status=['nothing','restored'].includes(result.status) ? 'off' : 'recovery-required';
      if(result.status==='restored')recoveryNotice='worker-restored';
      if(snapshot && !snapshotUnreadable) await resumeSession(snapshot,result.status,token);
      if(snapshotUnreadable)sessionFailed=true;
      return {...getStatus(),recovery:result.status};
    } catch {if(token!==generation)return {status:'cancelled'};status='recovery-required';return {...getStatus(),recovery:'failed'};}
  }
  async function stop() {
    let final=null;try{final=captureLearning();}catch{memoryFailed=true;}
    const ended=endSession();
    invalidate();const token=generation;status='stopping';recoveryNotice=null;
    try {
      const [,,result]=await Promise.all([saveLocal(final),ended,writer.stop()]);
      if(token!==generation) return {status:'cancelled'};
      status=['nothing','restored'].includes(result.status) ? 'off' : 'recovery-required';
      return {...getStatus(),recovery:result.status};
    } catch {if(token!==generation)return {status:'cancelled'};status='recovery-required';return {...getStatus(),recovery:'failed'};}
  }
  async function manual(value, finalize=null, authorize=null) {
    let final=null;try{final=captureLearning();}catch{memoryFailed=true;}
    const ended=endSession();
    invalidate();const token=generation;status='stopping';recoveryNotice=null;
    try {
      const [,,result]=await Promise.all([saveLocal(final),ended,writer.manual(value,finalize,authorize)]);
      if(token!==generation) return {status:'cancelled'};
      status=['applied','unchanged'].includes(result.status) ? 'off' : 'recovery-required';
      return result;
    } catch {if(token!==generation)return {status:'cancelled'};status='recovery-required';return {status:'failed'};}
  }
  async function applyPlan(token) {
    if (status!=='active' || token!==generation || !policy || !observer || comparison) return;
    const at=now(), routes=policy.directSnapshot(context,at);
    if (routes===appliedRoutes) return;
    const value={mode:'pac_script',pacScript:{data:buildSmartBetaPac(settings,policy,context,at),mandatory:true}};
    if (expected && proxyConfigEquals(expected,value)) {appliedRoutes=routes;return;}
    observer.invalidate();applying=true;
    try {
      const outcome=await writer.apply(value);
      if (token!==generation) return;
      if (!['applied','unchanged'].includes(outcome.status)) throw new Error(outcome.status);
      expected=value;appliedRoutes=routes;
    } catch {
      if (token===generation) {invalidate();status='recovery-required';}
    } finally {if(token===generation) applying=false;}
  }
  async function start({consent=false,directTrialConsent=false,saveLearning=false,proxyFailureTrialConsent=false}={}) {
    if (status!=='off') return {status:'not-ready'};
    if (consent!==true || directTrialConsent!==true) return {status:'consent-required'};
    invalidate();const token=generation, revision=saveRevision;status='starting';recoveryNotice=null;memoryFailed=false;sessionFailed=false;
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
      const freshContext={enabled:true,consent:true,directTrialConsent:true,proxyFailureTrialConsent:proxyFailureTrialConsent===true,observationAuthorized:true,hostsAuthorized:true,epoch:String(token)};
      let imported=0;
      if(saveLearning===true && learningStore?.allowed) {
        saveLearning=await learningStore.allowed();
        if(token!==generation)return {status:'cancelled'};
      }
      if(saveLearning===true){
        try {
          await saveQueue;const saved=await learningStore.read();
          if(token!==generation)return {status:'cancelled'};
          if(saved?.version===1 && saved.baselineHash===await baselineDigest(normal) && freshPolicy.importLearning(saved.learning,freshContext,now()))imported=freshPolicy.size;
          else if(saved!=null)memoryRejected=true;
        } catch {if(token!==generation)return {status:'cancelled'};status='off';memoryFailed=true;return {status:'memory-unavailable'};}
      }
      buildSmartBetaPac(value,freshPolicy,freshContext,now());
      const started=await writer.start(normal);
      if (token!==generation) return {status:'cancelled'};
      if (started.status!=='started') {status='recovery-required';return {status:started.status};}
      policy=freshPolicy;context=freshContext;settings=value;expected=normal;memoryEnabled=saveLearning===true && revision===saveRevision;memoryLoaded=imported;
      observer=createSmartBetaObserver({policy,getContext:()=>context,isRegularTab,isLearningEligible,now,onChange:async({sampleAccepted})=>{if(token===generation && sampleAccepted)observations++;await applyPlan(token);if(token===generation && status==='active')scheduleLearning(token);}});
      evaluationEpoch=crypto.randomUUID();status='active';
      await applyPlan(token);
      if(token!==generation || status!=='active') return {status:'failed'};
      // The snapshot is written only after the writer journal exists, so a wake
      // can never resume from a snapshot without corroborating session state.
      if(sessionStore) await saveSession(captureLearning());
      return {status:'started'};
    } catch {
      if(token===generation) {invalidate();status='recovery-required';}
      return {status:'failed'};
    }
  }
  async function compare({targets,consent,evaluationOnly=false,epoch=null,owner=null}={}) {
    // Validate before touching the browser proxy or initiating any request.
    if(consent!==true)return {status:'consent-required'};
    let urls;try{urls=validateComparisonTargets(targets);}catch{return {status:'invalid-targets'};}
    if(status!=='active' || !expected || applying || comparison || (evaluationOnly===true && (typeof epoch!=='string' || epoch!==evaluationEpoch)))return {status:'not-ready'};
    const token=generation, controller=new AbortController(), smart=structuredClone(expected);
    // Test the actual endpoint without ordinary domain bypass rules. Direct
    // temporarily applies to the whole regular browser configuration.
    const proxy=buildChromeProxyConfig({...settings,whitelist:[],blacklist:[],failoverDirect:false,smartRoutingEnabled:false});
    const direct={mode:'direct'};
    recommendations=null;comparison=controller;comparisonOwner=owner;observer.invalidate();applying=true;
    let report=null, failure='failed', restored=false;
    try {
      report=await compareTargets({targets:urls,signal:controller.signal,probe,
        switchMode:async mode=>{
          if(token!==generation || controller.signal.aborted)return false;
          const result=await writer.apply(mode==='proxy'?proxy:direct,{temporary:true});
          return token===generation && !controller.signal.aborted && ['applied','unchanged'].includes(result.status);
        },
        verify:async()=>token===generation && !controller.signal.aborted && (await writer.verify()).status==='owned'
      });
    } catch {failure=controller.signal.aborted?'cancelled':'failed';}
    finally {
      if(token===generation && status==='active') {
        try {const result=await writer.apply(smart);restored=token===generation && ['applied','unchanged'].includes(result.status);}catch{}
        if(token===generation){
          comparison=null;comparisonOwner=null;applying=false;
          if(!restored){invalidate();status='recovery-required';}
        }
      }
    }
    if(!restored)return {status:'recovery-required'};
    if(report && evaluationOnly===true) return {status:'completed',results:report.map(row=>({target:row.target,proxy:row.proxy.samples,direct:row.direct.samples}))};
    if(report){
      const comparisonId=crypto.randomUUID();
      const rows=report.map((row,index)=>({host:new URL(urls[index]).hostname,choice:row.recommendation}));
      recommendations={id:comparisonId,created:now(),rows};
      const results=report.map((row,index)=>isManuallyLocked(rows[index].host)?{...row,manualRule:true}:row);
      return {status:'completed',comparisonId,results};
    }
    return {status:failure};
  }
  function isManuallyLocked(host) {
    return isHostWhitelisted(host, settings?.whitelist) || isHostBlacklisted(host, settings?.blacklist);
  }
  function isLearningEligible(host) {
    return !isManuallyLocked(host);
  }
  async function applyRecommendation({target,consent,comparisonId}={}) {
    if(consent!==true)return {status:'consent-required'};
    if(status!=='active' || applying || comparison || !recommendations || !Number.isInteger(target))return {status:'not-ready'};
    if(typeof comparisonId!=='string' || comparisonId!==recommendations.id)return {status:'expired'};
    const token=generation, selected=recommendations.rows[target-1],at=now();
    if(!selected || !['proxy','direct'].includes(selected.choice) || !Number.isSafeInteger(at) || at<recommendations.created || at-recommendations.created>5*60*1000)return {status:'expired'};
    if (isManuallyLocked(selected.host)) return {status:'unavailable'};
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
  function cancelComparison(owner=null){if(!comparison || comparisonOwner!==owner)return {status:'not-running'};comparison.abort();return {status:'cancelling'};}
  // Mid-session risk toggle for direct trials on proxy failure. Flipping it
  // never changes a route by itself; it only widens what may start a trial.
  async function setProxyFailureTrialConsent(enabled) {
    if (status!=='active' || !context) return {status:'not-ready'};
    context.proxyFailureTrialConsent=enabled===true;
    try {await saveSession(captureLearning());}catch{}
    return {status:'set',proxyFailureTrialConsent:context.proxyFailureTrialConsent};
  }
  async function checkControl() {
    if(status!=='active') return getStatus();
    const token=generation;
    try {
      const result=await writer.verify();
      if(token===generation && result.status!=='owned') {invalidate();status='recovery-required';}
    } catch {if(token===generation) {invalidate();status='recovery-required';}}
    return getStatus();
  }
  function revokeSaving() {
    saveRevision++;memoryEnabled=false;
    if(status==='active')scheduleLearning(generation);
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
  // Describe only the verified browser configuration, never a physical exit.
  async function currentRoute(host) {
    try {
      if(typeof host!=='string' || normalizeHostname(host)!==host || status!=='active' || !policy || !settings || !expected || applying || comparison)return {route:'unknown'};
      const token=generation;
      if((await writer.verify()).status!=='owned' || token!==generation || status!=='active' || applying || comparison)return {route:'unknown'};
      // verify() checked the installed script. Evaluate that exact snapshot at
      // read time just as the PAC does; expired entries do not change its bytes.
      if(!appliedRoutes)return {route:'unknown'};
      const at=now(), snapshot=appliedRoutes;
      return {route:resolveDomainRoute(host,{...settings,mode:'proxy',failoverDirect:false,
        smartRoutingEnabled:true,smartRoutingConsent:true,smartDirectRoutes:snapshot},at)};
    } catch{return {route:'unknown'};}
  }
  function routeForHost(host) {return status==='active' && policy ? policy.route(host,context,now()) : null;}
  return {init,start,stop,manual,revokeSaving,clearSavedLearning,compare,applyRecommendation,cancelComparison,checkControl,setProxyFailureTrialConsent,getStatus,currentRoute,routeForHost,before,headers,redirect,
    complete:details=>finish(details,'complete'),error:details=>finish(details,'error')};
}
