/* Disposable Edge test worker ONLY. Never shipped, never handles real sites.
 * The driving test initializes it for one fixed .test hostname. It deliberately
 * does not address permission UI, restart persistence, multi-writer races, real
 * route attribution, or privacy scope. No requests are initiated or replayed.
 */
import { createAlternatingLab } from './scripts/smart-alternating-lab.mjs';
import { buildChromeProxyConfig } from './src/core.js';
import { exactProxyConfigEquals } from './src/smart-proxy-identity.js';

const host = 'route.alaxee.test';
const context = {simulationOnly:true, enabled:true, consent:true, directTrialConsent:true, epoch:'fixture-worker'};
let lab, settings, expected, revision = 0, handled = 0, discarded = 0, failure = null, queue = Promise.resolve();
let applying = false;
const starts = new Map();
const filter = {urls:['http://route.alaxee.test/*']};
const relevant = d => {
  try { const url = new URL(d.url); return url.hostname === host &&
    (url.pathname === '/lab-alternating' || url.pathname === '/lab-alternating-fail'); }
  catch { return false; }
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
  if (!lab || !expected || applying || failure || !relevant(d) || d.method !== 'GET' || d.tabId < 0 || d.type !== 'xmlhttprequest') return;
  if (starts.size >= 100) starts.clear();
  starts.set(d.requestId,{revision, route:lab.route(host,context,Date.now()), at:d.timeStamp});
}, filter);
chrome.webRequest.onBeforeRedirect.addListener(d => starts.delete(d.requestId), filter);
chrome.webRequest.onHeadersReceived.addListener(d => {
  const start = starts.get(d.requestId);
  if (!start || !relevant(d)) return;
  const lengths = (d.responseHeaders || []).filter(h => h.name.toLowerCase() === 'content-length');
  const value = lengths.length === 1 ? lengths[0].value : null;
  start.bytes = typeof value === 'string' && /^(?:0|[1-9]\d{0,8})$/.test(value) ? Number(value) : null;
}, filter, ['responseHeaders']);
function finish(d, result) {
  if (!relevant(d)) return;
  const start = starts.get(d.requestId);
  starts.delete(d.requestId);
  if (!start) { if (lab) discarded++; return; }
  enqueue(async () => {
    if (!lab || start.revision !== revision) return;
    const current = await chrome.proxy.settings.get({incognito:false});
    if (current.levelOfControl !== 'controlled_by_this_extension' || !exactProxyConfigEquals(current.value,expected)) throw new Error('fixture PAC changed');
    if (result === 'success' && (d.fromCache !== false || d.statusCode < 200 || d.statusCode >= 300)) return;
    const accepted = lab.observe({host,route:start.route,type:d.type,result,
      durationMs:d.timeStamp-start.at, bytes:start.bytes, stable:true, redirected:false, fromCache:false},context,Date.now());
    if (!accepted) return;
    handled++;
    if (result === 'success' && start.route === 'proxy') lab.startTrial(host,context,Date.now());
    await apply();
  });
}
chrome.webRequest.onCompleted.addListener(d => finish(d,'success'),filter);
chrome.webRequest.onErrorOccurred.addListener(d => finish(d,'failure'),filter);
chrome.runtime.onMessage.addListener((message,sender,respond) => {
  if (sender.id !== chrome.runtime.id || !['LAB_ALTERNATING_INIT','LAB_ALTERNATING_STATE','LAB_ALTERNATING_STOP'].includes(message?.type)) return;
  enqueue(async () => {
    if (message.type === 'LAB_ALTERNATING_INIT') {
      settings = message.settings; lab = createAlternatingLab({trialIntervalMs:1}); expected = null;
      revision = 0; handled = 0; discarded = 0; failure = null; starts.clear(); await apply();
    } else if (message.type === 'LAB_ALTERNATING_STOP') {
      lab = null; expected = null; starts.clear();
    }
  });
  queue.then(() => respond({ok:!failure, failure, handled, discarded, route:lab ? lab.route(host,context,Date.now()) : null}));
  return true;
});
