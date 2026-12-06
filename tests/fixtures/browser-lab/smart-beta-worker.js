/* Disposable synthetic Edge fixture only; never shipped. */
import {createSmartBetaRuntime} from './src/smart-beta-runtime.js';
import {createSmartBetaWriter} from './src/smart-beta-writer.js';

const host='route.alaxee.test';
const filter={urls:['http://route.alaxee.test/*']};
const key='fixtureSmartBetaJournal';
let settings, handled=0, failure=null;
const writer=createSmartBetaWriter({
  readProxy:()=>chrome.proxy.settings.get({incognito:false}),
  writeProxy:value=>chrome.proxy.settings.set({value,scope:'regular'}),
  readJournal:async()=> (await chrome.storage.session.get(key))[key] ?? null,
  writeJournal:record=>chrome.storage.session.set({[key]:record}),
  clearJournal:()=>chrome.storage.session.remove(key)
});
// This fixture explicitly has its synthetic hosts and webRequest permission.
// Production must check the actual optional permissions, not copy this value.
const runtime=createSmartBetaRuntime({writer,readSettings:async()=>settings,hasPermissions:async()=>true,
  isRegularTab:async id=>{const tab=await chrome.tabs.get(id);return tab?.id===id && tab.incognito===false;}});
const boot=runtime.init();
const isSample=d=>{try {const u=new URL(d.url);return u.hostname===host && u.pathname==='/lab-alternating' && u.searchParams.get('beta')==='1';}catch{return false;}};
chrome.webRequest.onBeforeRequest.addListener(d=>{if(isSample(d))runtime.before(d);},filter);
chrome.webRequest.onHeadersReceived.addListener(d=>{if(isSample(d))runtime.headers(d);},filter,['responseHeaders']);
chrome.webRequest.onBeforeRedirect.addListener(d=>{if(isSample(d))runtime.redirect(d);},filter);
function finish(d,method){if(isSample(d)) runtime[method](d).then(accepted=>{if(accepted)handled++;},error=>{failure=String(error?.message||error);});}
chrome.webRequest.onCompleted.addListener(d=>finish(d,'complete'),filter);
chrome.webRequest.onErrorOccurred.addListener(d=>finish(d,'error'),filter);
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(sender.id!==chrome.runtime.id || !['BETA_FIXTURE_START','BETA_FIXTURE_STATE','BETA_FIXTURE_STOP'].includes(message?.type)) return;
  (async()=>{
    await boot;
    if(message.type==='BETA_FIXTURE_START') {
      settings=message.settings;handled=0;failure=null;
      const started=await runtime.start({consent:true,directTrialConsent:true});
      if(started.status!=='started')throw new Error(`fixture runtime start: ${started.status}`);
    } else if(message.type==='BETA_FIXTURE_STOP') {
      const result=await runtime.stop();if(result.status!=='off')throw new Error(`fixture runtime stop: ${result.recovery}`);
    }
    return {ok:!failure && runtime.getStatus().status!=='recovery-required',failure,handled,route:runtime.routeForHost(host)};
  })().catch(error=>({ok:false,failure:String(error?.message||error),handled,route:null})).then(respond);
  return true;
});
