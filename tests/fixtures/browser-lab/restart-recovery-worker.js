/* Disposable browser experiment only. The harness supplies synthetic configs.
 * This is NOT a production journal, nor an atomic compare-and-set protocol.
 * A request can run before this async startup check completes; an external
 * writer can also race between get and set. No request is initiated here.
 */
import { exactProxyConfigEquals } from './src/smart-proxy-identity.js';
const key = 'fixtureRestartIntent';
let status = 'checking', releaseGate;
async function gate(intent, point) {
  if (intent.gate !== point) return;
  status = `waiting-${point}`;
  await new Promise(resolve => { releaseGate = resolve; });
  releaseGate = null;
  status = 'checking';
}
const ready = (async () => {
  try {
    const intent = (await chrome.storage.session.get(key))[key];
    if (!intent) { status = 'none'; return; }
    if (intent.version !== 1 || intent.expected?.mode !== 'pac_script' || intent.fallback?.mode !== 'pac_script') {
      status = 'invalid'; return;
    }
    // Explicit gates exist only so the isolated harness can force race windows.
    await gate(intent, 'before-read');
    const current = await chrome.proxy.settings.get({incognito:false});
    if (current.levelOfControl !== 'controlled_by_this_extension' || !exactProxyConfigEquals(current.value,intent.expected)) {
      status = 'conflict'; return;
    }
    await gate(intent, 'after-check');
    await chrome.proxy.settings.set({value:intent.fallback,scope:'regular'});
    const after = await chrome.proxy.settings.get({incognito:false});
    if (after.levelOfControl !== 'controlled_by_this_extension' || !exactProxyConfigEquals(after.value,intent.fallback)) {
      status = 'conflict'; return;
    }
    await chrome.storage.session.remove(key);
    status = 'restored';
  } catch { status = 'error'; }
})();
chrome.runtime.onMessage.addListener((message,sender,respond) => {
  if (sender.id !== chrome.runtime.id || !['LAB_RECOVERY_ARM','LAB_RECOVERY_STATE','LAB_RECOVERY_CLEAR','LAB_RECOVERY_PEEK','LAB_RECOVERY_RELEASE'].includes(message?.type)) return;
  if (message.type === 'LAB_RECOVERY_PEEK') { respond({status}); return; }
  if (message.type === 'LAB_RECOVERY_RELEASE') {
    if (!releaseGate) { respond({status:'not-waiting'}); return; }
    releaseGate(); respond({status:'released'}); return;
  }
  (async () => {
    await ready;
    if (message.type === 'LAB_RECOVERY_ARM') {
      await chrome.storage.session.set({[key]:{version:1,expected:message.expected,fallback:message.fallback,gate:message.gate ?? null}});
      status = 'armed';
    } else if (message.type === 'LAB_RECOVERY_CLEAR') {
      await chrome.storage.session.remove(key); status = 'cleared';
    }
    respond({status});
  })().catch(() => respond({status:'error'}));
  return true;
});
