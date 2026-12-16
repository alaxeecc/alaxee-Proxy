/** Browser API adapter for the explicitly enabled smart beta. */
import {createSmartBetaRuntime} from './smart-beta-runtime.js';
import {createSmartBetaWriter} from './smart-beta-writer.js';
import {migrateStoredSettings,buildChromeProxyConfig,proxyConfigEquals,smartIconState} from './core.js';

const RECOVERY='smartBetaComparisonRecovery';
const SAVE_PREF='smartBetaSaveLearningPreference';
const JOURNAL='smartBetaSessionJournal';
const SESSION='smartBetaSession';
const LEARNING='smartBetaLocalLearning';
const PERMISSIONS={permissions:['webRequest'],origins:['<all_urls>']};
const FILTER={urls:['http://*/*','https://*/*']};

// Only fingerprints of configurations the extension itself wrote survive
// browser exit. Do not persist test URLs, PAC text or learning history here.
async function configHash(value) {
  const data=value?.mode==='direct' ? 'direct' : value?.mode==='pac_script' &&
    value.pacScript?.mandatory===true && typeof value.pacScript?.data==='string' &&
    value.pacScript.url===undefined ? 'pac:'+value.pacScript.data : null;
  if(!data) return null;
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
}

export function setupSmartBeta(api) {
  const local=api.storage.local;
  const readSettings=async()=>migrateStoredSettings((await local.get('settings'))?.settings).settings;
  const readProxy=()=>api.proxy.settings.get({incognito:false});
  const writeProxy=value=>api.proxy.settings.set({scope:'regular',value});
  const savingAllowed=async()=>{
    try {return (await local.get(SAVE_PREF))?.[SAVE_PREF]===true;} catch {return false;}
  };
  let marked=null;
  async function endComparison() {
    if(marked || (marked===null && (await local.get(RECOVERY))?.[RECOVERY]!=null)) {
      await local.remove(RECOVERY);
      marked=false;
    }
  }
  async function markComparison(baseline,previous,next) {
    const hashes=await Promise.all([baseline,previous,next].map(configHash));
    if(hashes.some(hash=>!hash))throw new Error('invalid comparison proxy');
    const [base,from,to]=hashes;
    await local.set({[RECOVERY]:{version:1,base,from,to}});
    marked=true;
  }
  async function recoverComparison() {
    const mark=(await local.get(RECOVERY))?.[RECOVERY];
    if(mark==null){marked=false;return {status:'nothing'};}
    marked=true;
    if(mark.version!==1 || ![mark.base,mark.from,mark.to].every(x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x)))return {status:'conflict'};
    const settings=await readSettings();
    if(settings.mode!=='proxy')return {status:'conflict'};
    let baseline;
    try {baseline=buildChromeProxyConfig(settings);}catch{return {status:'conflict'};}
    if(await configHash(baseline)!==mark.base)return {status:'conflict'};
    const current=await readProxy();
    if(current?.levelOfControl!=='controlled_by_this_extension')return {status:'conflict'};
    if(!proxyConfigEquals(current.value,baseline)) {
      const actual=await configHash(current.value);
      if(!actual || (actual!==mark.from && actual!==mark.to))return {status:'conflict'};
      const check=await readProxy();
      if(check?.levelOfControl!=='controlled_by_this_extension' || !proxyConfigEquals(check.value,current.value))return {status:'conflict'};
      await writeProxy(baseline);
      const restored=await readProxy();
      if(restored?.levelOfControl!=='controlled_by_this_extension' || !proxyConfigEquals(restored.value,baseline))return {status:'unconfirmed'};
    }
    await endComparison();
    return {status:'restored'};
  }
  const writer=createSmartBetaWriter({
    readProxy,writeProxy,recoverComparison,markComparison,endComparison,
    readJournal:async()=> (await api.storage.session.get(JOURNAL))[JOURNAL] ?? null,
    writeJournal:value=>api.storage.session.set({[JOURNAL]:value}),
    clearJournal:async()=>{await endComparison();await api.storage.session.remove(JOURNAL);}
  });
  let attached=false;
  const runtime=createSmartBetaRuntime({writer,
    readSettings,
    learningStore:{allowed:savingAllowed,read:async()=>(await api.storage.local.get(LEARNING))?.[LEARNING]??null,write:value=>api.storage.local.set({[LEARNING]:value}),clear:()=>api.storage.local.remove(LEARNING)},
    // Session snapshot: resumes the trial after a background-worker restart in
    // the same browser session. Session storage dies with the browser; this is
    // deliberately not a cross-restart restore.
    sessionStore:{read:async()=>(await api.storage.session.get(SESSION))[SESSION]??null,write:value=>api.storage.session.set({[SESSION]:value}),clear:()=>api.storage.session.remove(SESSION)},
    hasPermissions:async()=>attached && await api.permissions.contains(PERMISSIONS),
    isRegularTab:async id=>{try {const tab=await api.tabs.get(id);return tab?.id===id && tab.incognito===false;}catch{return false;}}
  });
  api.storage.onChanged?.addListener((changes,area)=>{
    if(area==='local' && changes[SAVE_PREF] && changes[SAVE_PREF].newValue!==true)runtime.revokeSaving();
  });
  // Register synchronously at worker startup when permission is already present;
  // register again upon permission grant. Edge may still produce no events after
  // the first optional grant until browser restart; no synthetic samples are made.
  const listeners={
    onBeforeRequest:d=>runtime.before(d), onHeadersReceived:d=>runtime.headers(d),
    onBeforeRedirect:d=>runtime.redirect(d), onCompleted:d=>{void runtime.complete(d);},
    onErrorOccurred:d=>{void runtime.error(d);}
  };
  function attach() {
    if(attached) return true;
    const request=api.webRequest;
    if (!request) return false;
    const added=[];
    try {
      for(const [name,listener] of Object.entries(listeners)) {
        const event=request[name];
        if (!event?.addListener || !event?.removeListener) throw new Error('webRequest unavailable');
        if (name==='onHeadersReceived') event.addListener(listener,FILTER,['responseHeaders']);
        else event.addListener(listener,FILTER);
        added.push([event,listener]);
      }
      attached=true;return true;
    } catch {
      for (const [event,listener] of added) {try {event.removeListener(listener);} catch {}}
      return false;
    }
  }
  attach();
  const boot=runtime.init();
  // Called directly from the runtime message listener, without awaiting boot:
  // the request must run synchronously while the forwarded user gesture exists.
  let permissionAttempt=null, lastStartError=null;
  function cancelPermissionAttempt(){if(permissionAttempt)permissionAttempt.cancelled=true;}
  function status(){const state=runtime.getStatus();return {...state,
    ...(permissionAttempt && !permissionAttempt.cancelled && state.status==='off'?{status:'starting'}:{}),
    ...(state.status==='off' && lastStartError?{startError:lastStartError}:{})};}
  function requestStart(message){
    if(message.consent!==true || message.directTrialConsent!==true)return Promise.resolve({status:'consent-required'});
    if(permissionAttempt || !['off','recovering'].includes(runtime.getStatus().status))return Promise.resolve({status:'not-ready'});
    const attempt={cancelled:false};permissionAttempt=attempt;lastStartError=null;
    return new Promise(resolve=>{
      const finish=result=>{if(permissionAttempt===attempt)permissionAttempt=null;
        if(!attempt.cancelled && !['started','cancelled'].includes(result.status))lastStartError=result.status;
        resolve(result);};
      try {
        api.permissions.request(PERMISSIONS,granted=>{
          const error=api.runtime?.lastError;
          if(attempt.cancelled){finish({status:'cancelled'});return;}
          if(error || granted!==true){finish({status:'permission-denied'});return;}
          (async()=>{
            await boot;
            if(attempt.cancelled)return {status:'cancelled'};
            attach();
            return runtime.start({consent:true,directTrialConsent:true,saveLearning:message.saveLearning===true,
              proxyFailureTrialConsent:message.proxyFailureTrialConsent===true});
          })().then(finish,()=>finish({status:'failed'}));
        });
      } catch {finish({status:'permission-request-failed'});}
    });
  }
  async function handle(message) {
    if(['SMART_BETA_STOP','MANUAL_PROXY_WRITE'].includes(message?.type)){cancelPermissionAttempt();lastStartError=null;}
    await boot;
    switch(message?.type) {
      case 'SMART_BETA_STATUS': return status();
      case 'SMART_BETA_CURRENT_ROUTE': return runtime.currentRoute(message.host);
      case 'SMART_BETA_START':
        attach();
        return runtime.start({consent:message.consent===true,directTrialConsent:message.directTrialConsent===true,saveLearning:message.saveLearning===true,
          proxyFailureTrialConsent:message.proxyFailureTrialConsent===true});
      case 'SMART_BETA_FAILURE_TRIAL_CONSENT': return runtime.setProxyFailureTrialConsent(message.enabled);
      case 'SMART_BETA_STOP': return runtime.stop();
      case 'SMART_BETA_REAPPLY_NORMAL': {
        // An explicit action only: never silently take over a foreign proxy.
        if(message.consent!==true || runtime.getStatus().status!=='recovery-required') return {status:'not-ready'};
        const raw=(await api.storage.local.get('settings'))?.settings;
        if(!raw || typeof raw!=='object' || Array.isArray(raw) || raw.mode!=='proxy') return {status:'invalid-settings'};
        try {
          const settings=migrateStoredSettings(raw).settings;
          if(runtime.getStatus().status!=='recovery-required') return {status:'not-ready'};
          return await runtime.manual(buildChromeProxyConfig(settings));
        } catch {return {status:'failed'};}
      }
      case 'SMART_BETA_CLEAR_LEARNING': return runtime.clearSavedLearning();
      case 'SMART_BETA_COMPARE': return runtime.compare({owner:message.owner,targets:message.targets,consent:message.consent});
      case 'SMART_BETA_EVALUATE_WINDOW': return runtime.compare({owner:message.owner,targets:message.targets,consent:message.consent,evaluationOnly:true,epoch:message.epoch});
      case 'SMART_BETA_APPLY_COMPARISON': return runtime.applyRecommendation({target:message.target,comparisonId:message.comparisonId,consent:message.consent===true});
      case 'SMART_BETA_COMPARE_CANCEL': return runtime.cancelComparison(message.owner);
      case 'MANUAL_PROXY_WRITE': {
        // The popup supplies the exact settings behind the requested browser value.
        // Reject malformed or mismatched pairs before touching either store.
        const candidate=message.settings;
        if(!candidate || typeof candidate!=='object' || Array.isArray(candidate))return {status:'invalid-settings'};
        try {if(!proxyConfigEquals(buildChromeProxyConfig(candidate),message.value))return {status:'invalid-settings'};}
        catch{return {status:'invalid-settings'};}
        const saved=structuredClone(candidate);
        const syncActive=async()=> (await local.get('settings'))?.settings?.syncEnabled===true;
        if(message.fromSync===true && !await syncActive())return {status:'cancelled'};
        return runtime.manual(message.value,async()=>{
          saved.syncEnabled=await syncActive();
          if(message.fromSync===true && !saved.syncEnabled)throw new Error('sync disabled');
          await local.set({settings:saved});
        },message.fromSync===true ? syncActive : null);
      }
      default: return null;
    }
  }
  function permissionsAdded(){attach();}
  function permissionsRemoved(){cancelPermissionAttempt();if(runtime.getStatus().status==='active' || runtime.getStatus().status==='starting')void runtime.stop();}
  function settingsChanged(){cancelPermissionAttempt();if(runtime.getStatus().status==='active' || runtime.getStatus().status==='starting')void runtime.stop();}
  function proxyChanged(){const state=runtime.getStatus().status;if(state==='off' || state==='recovering')cancelPermissionAttempt();if(state==='active')void runtime.checkControl();}
  function uncertainRoute(){return ["active","starting","stopping","recovering","recovery-required"].includes(runtime.getStatus().status);}
  function iconOverride(){return smartIconState(runtime.getStatus().status);}
  return {handle,requestStart,permissionsAdded,permissionsRemoved,settingsChanged,proxyChanged,uncertainRoute,iconOverride};
}
