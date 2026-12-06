/* Disposable synthetic Edge fixture only; never shipped. */
import {createSmartBetaPolicy,buildSmartBetaPac} from './src/smart-beta-policy.js';
import {createSmartBetaObserver} from './src/smart-beta-observer.js';
import {buildChromeProxyConfig} from './src/core.js';
import {createSmartBetaWriter} from './src/smart-beta-writer.js';

const host='route.alaxee.test';
const filter={urls:['http://route.alaxee.test/*']};
const context={enabled:true,consent:true,directTrialConsent:true,observationAuthorized:true,hostsAuthorized:true,epoch:'fixture'};
let policy, observer, settings, expected, handled=0, failure=null, applying=false;
const key='fixtureSmartBetaJournal';
const writer=createSmartBetaWriter({
  readProxy:()=>chrome.proxy.settings.get({incognito:false}),
  writeProxy:value=>chrome.proxy.settings.set({value,scope:'regular'}),
  readJournal:async()=> (await chrome.storage.session.get(key))[key] ?? null,
  writeJournal:record=>chrome.storage.session.set({[key]:record}),
  clearJournal:()=>chrome.storage.session.remove(key)
});
const boot=writer.recover();
let queue=Promise.resolve();
const isSample=d=>{try {const u=new URL(d.url);return u.hostname===host && u.pathname==='/lab-alternating' && u.searchParams.get('beta')==='1';}catch{return false;}};
async function apply() {
  const value={mode:'pac_script',pacScript:{data:buildSmartBetaPac(settings,policy,context,Date.now()),mandatory:true}};
  if (expected && expected.pacScript.data===value.pacScript.data) return;
  observer.invalidate();
  applying=true;
  try {
    const result=await writer.apply(value);
    if (!['applied','unchanged'].includes(result.status)) throw new Error(`fixture proxy write: ${result.status}`);
    expected=value;
  } finally {applying=false;}
}
function enqueue(fn){const next=queue.then(fn); queue=next.catch(error=>{failure=String(error?.message||error);});return next;}
chrome.webRequest.onBeforeRequest.addListener(d=>{if(observer && !applying && isSample(d))observer.before(d);},filter);
chrome.webRequest.onHeadersReceived.addListener(d=>{if(observer && isSample(d))observer.headers(d);},filter,['responseHeaders']);
chrome.webRequest.onBeforeRedirect.addListener(d=>{if(observer && isSample(d))observer.redirect(d);},filter);
function finish(d,method){if(observer && isSample(d)) enqueue(async()=>{const accepted=await observer[method](d);if(accepted) handled++;});}
chrome.webRequest.onCompleted.addListener(d=>finish(d,'complete'),filter);
chrome.webRequest.onErrorOccurred.addListener(d=>finish(d,'error'),filter);
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(sender.id!==chrome.runtime.id || !['BETA_FIXTURE_START','BETA_FIXTURE_STATE','BETA_FIXTURE_STOP'].includes(message?.type)) return;
  enqueue(async()=>{
    await boot;
    if(message.type==='BETA_FIXTURE_START') {
      settings=message.settings; policy=createSmartBetaPolicy({trialIntervalMs:1});handled=0;failure=null;
      observer=createSmartBetaObserver({policy,getContext:()=>context,isRegularTab:async id=>{const tab=await chrome.tabs.get(id);return tab?.id===id && tab.incognito===false;},onChange:apply});
      expected=buildChromeProxyConfig(settings);
      const started=await writer.start(expected);
      if (started.status!=='started') throw new Error(`fixture writer start: ${started.status}`);
      await apply();
    } else if(message.type==='BETA_FIXTURE_STOP') {observer?.invalidate();observer=null;policy=null;const result=await writer.stop();if (!['restored','nothing'].includes(result.status)) throw new Error(`fixture writer stop: ${result.status}`);}
  }).catch(()=>{}).then(()=>respond({ok:!failure,failure,handled,route:policy?.route(host,context,Date.now())??null}));
  return true;
});
