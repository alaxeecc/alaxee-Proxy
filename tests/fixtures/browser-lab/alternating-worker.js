/* Disposable Edge test worker ONLY. Never shipped, never handles real sites.
 * The driving test uses only fixed synthetic .test hostnames. It deliberately
 * does not address permission UI, restart persistence, multi-writer races, real
 * route attribution, or privacy scope. No requests are initiated or replayed.
 */
import { createAlternatingLab } from './scripts/smart-alternating-lab.mjs';
import { buildChromeProxyConfig } from './src/core.js';
import { exactProxyConfigEquals } from './src/smart-proxy-identity.js';

const host = 'route.alaxee.test';
const hosts = new Set([host,'other.alaxee.test','secure.alaxee.test']);
const context = {simulationOnly:true, enabled:true, consent:true, directTrialConsent:true, epoch:'fixture-worker'};
let lab, settings, expected, revision = 0, handled = 0, discarded = 0, failure = null, queue = Promise.resolve();
let applying = false, includeFixtureWorker = false;
const starts = new Map();
// This narrow opt-in exists only for a loopback page-worker experiment. A
// negative tab ID alone does not establish the identity of an initiating page.
function fixtureWorkerRequest(d) {
  if (!includeFixtureWorker || d.tabId !== -1 || d.type !== 'xmlhttprequest') return false;
  try {
    const initiator = new URL(d.initiator), target = new URL(d.url);
    return initiator.protocol === 'http:' && initiator.hostname === '127.0.0.1' &&
      initiator.origin === d.initiator && target.hostname === host &&
      target.pathname === '/lab-alternating' && target.searchParams.get('sw-network') === '1';
  } catch { return false; }
}
// Redirect chains reuse a requestId. Keep a tombstone until their terminal
// event so the destination cannot be mistaken for an independent request.
const redirected = new Set();
const filter = {urls:['http://route.alaxee.test/*','http://other.alaxee.test/*','https://secure.alaxee.test/*']};
const relevantHost = d => {
  try { const url = new URL(d.url); return hosts.has(url.hostname) &&
    (url.pathname === '/lab-alternating' || url.pathname === '/lab-alternating-fail' || url.pathname === '/lab-resource.js' || url.pathname === '/lab-resource.gif' || url.pathname === '/lab-resource.css' || url.pathname === '/lab-resource-frame' || url.pathname === '/lab-secure-alternating' || url.pathname === '/lab-secure-fail') ? url.hostname : null; }
  catch { return null; }
};
async function apply() {
  const now = Date.now();
  const value = buildChromeProxyConfig({...settings, whitelist:[], blacklist:[], failoverDirect:false,
    smartRoutingEnabled:true, smartRoutingConsent:true, smartDirectRoutes:lab.directSnapshot(context,now)});
  if (expected && exactProxyConfigEquals(value, expected)) return;
  revision++;
  starts.clear();
  // Events during an asynchronous PAC write/readback have ambiguous routing.
  // Discard them instead of assigning the model's planned route to them.
  applying = true;
  try {
    await chrome.proxy.settings.set({value,scope:'regular'});
    const current = await chrome.proxy.settings.get({incognito:false});
    if (current.levelOfControl !== 'controlled_by_this_extension' || !exactProxyConfigEquals(current.value,value)) throw new Error('fixture PAC ownership mismatch');
    expected = value;
  } finally {
    applying = false;
  }
}
function enqueue(fn) {
  queue = queue.then(fn).catch(error => { failure = String(error?.message || error); });
}
chrome.webRequest.onBeforeRequest.addListener(d => {
  const requestHost = relevantHost(d);
  if (!lab || !expected || applying || failure || redirected.has(d.requestId) || !requestHost || d.method !== 'GET' || (d.tabId < 0 && !fixtureWorkerRequest(d)) || !['xmlhttprequest','script','image','stylesheet','sub_frame'].includes(d.type)) return;
  if (starts.size >= 100) starts.clear();
  // In spanning mode, an enabled InPrivate tab can send webRequest events to
  // the regular worker. Determine tab privacy before using the sample. Failure,
  // disappearing tabs and missing data must all be discarded. The -1 exception
  // is only the explicitly enabled, hardcoded local worker test above.
  const eligible = d.tabId < 0 ? Promise.resolve(fixtureWorkerRequest(d)) :
    Promise.resolve().then(()=>chrome.tabs.get(d.tabId)).then(tab=>tab?.id===d.tabId && tab.incognito===false,()=>false);
  starts.set(d.requestId,{revision, lab, eligible, host:requestHost, route:lab.route(requestHost,context,Date.now()), at:d.timeStamp});
}, filter);
chrome.webRequest.onBeforeRedirect.addListener(d => {
  starts.delete(d.requestId);
  if (!lab || failure) return;
  // Some destinations fall outside the fixture filter, so no terminal event
  // may arrive. Fail closed instead of evicting a still-live redirect marker.
  if (!redirected.has(d.requestId) && redirected.size >= 100) { failure = 'fixture redirect limit'; return; }
  redirected.add(d.requestId);
}, filter);
chrome.webRequest.onHeadersReceived.addListener(d => {
  const start = starts.get(d.requestId);
  if (!start || relevantHost(d) !== start.host) return;
  const lengths = (d.responseHeaders || []).filter(h => h.name.toLowerCase() === 'content-length');
  const value = lengths.length === 1 ? lengths[0].value : null;
  start.bytes = typeof value === 'string' && /^(?:0|[1-9]\d{0,8})$/.test(value) ? Number(value) : null;
}, filter, ['responseHeaders']);
function finish(d, result) {
  if (redirected.delete(d.requestId)) { starts.delete(d.requestId); if (lab) discarded++; return; }
  const requestHost = relevantHost(d);
  if (!requestHost) return;
  const start = starts.get(d.requestId);
  starts.delete(d.requestId);
  if (!start || start.host !== requestHost) { if (lab) discarded++; return; }
  enqueue(async () => {
    if (!await start.eligible || !lab || start.lab !== lab || start.revision !== revision) return;
    const current = await chrome.proxy.settings.get({incognito:false});
    if (current.levelOfControl !== 'controlled_by_this_extension' || !exactProxyConfigEquals(current.value,expected)) throw new Error('fixture PAC changed');
    const now = Date.now();
    const unusable = result === 'success' && (d.fromCache !== false || d.statusCode < 200 || d.statusCode >= 300);
    const accepted = !unusable && lab.observe({host:start.host,route:start.route,type:d.type,result,
      durationMs:d.timeStamp-start.at, bytes:start.bytes, stable:true, redirected:false, fromCache:false},context,now);
    if (!accepted) {
      if (result === 'success' && start.route === 'direct' && lab.abandonTrial(start.host,context,now)) await apply();
      return;
    }
    handled++;
    if (result === 'success' && start.route === 'proxy') lab.startTrial(start.host,context,Date.now());
    await apply();
  });
}
chrome.webRequest.onCompleted.addListener(d => finish(d,'success'),filter);
chrome.webRequest.onErrorOccurred.addListener(d => finish(d,'failure'),filter);
chrome.runtime.onMessage.addListener((message,sender,respond) => {
  if (sender.id !== chrome.runtime.id || !['LAB_ALTERNATING_INIT','LAB_ALTERNATING_STATE','LAB_ALTERNATING_STOP'].includes(message?.type)) return;
  enqueue(async () => {
    if (message.type === 'LAB_ALTERNATING_INIT') {
      settings = message.settings; includeFixtureWorker = message.includeFixtureWorker === true;
      lab = createAlternatingLab({trialIntervalMs:1, ...(message.shortTrial === true ? {trialDurationMs:8000} : {})}); expected = null;
      revision = 0; handled = 0; discarded = 0; failure = null; starts.clear(); redirected.clear(); await apply();
    } else if (message.type === 'LAB_ALTERNATING_STOP') {
      lab = null; expected = null; starts.clear(); redirected.clear();
    }
  });
  const queriedHost = hosts.has(message.host) ? message.host : host;
  queue.then(() => respond({ok:!failure, failure, handled, discarded, revision, route:lab ? lab.route(queriedHost,context,Date.now()) : null}));
  return true;
});
