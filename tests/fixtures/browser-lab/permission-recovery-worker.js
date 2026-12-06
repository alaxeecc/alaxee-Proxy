/* Disposable Edge fixture only; no real domains or user settings. A separate
 * synthetic intent must be armed by the harness. Checks and writes are NOT
 * atomic and cannot establish a production-safe recovery protocol.
 */
import { exactProxyConfigEquals } from './src/smart-proxy-identity.js';
const intentKey = 'fixturePermissionRecoveryIntent';
const resultKey = 'fixturePermissionRecoveryResult';
chrome.permissions.onRemoved.addListener(removed => {
  if (!removed.permissions?.includes('webRequest') && !removed.origins?.includes('http://route.alaxee.test/*')) return;
  void (async () => {
    try {
      const intent = (await chrome.storage.session.get(intentKey))[intentKey];
      if (!intent) return;
      const current = await chrome.proxy.settings.get({incognito:false});
      if (current.levelOfControl !== 'controlled_by_this_extension' || !exactProxyConfigEquals(current.value,intent.expected)) {
        await chrome.storage.session.set({[resultKey]:'conflict'}); return;
      }
      await chrome.proxy.settings.set({value:intent.fallback,scope:'regular'});
      const after = await chrome.proxy.settings.get({incognito:false});
      const valid = after.levelOfControl === 'controlled_by_this_extension' && exactProxyConfigEquals(after.value,intent.fallback);
      await chrome.storage.session.set({[resultKey]:valid ? 'restored' : 'conflict'});
    } catch { await chrome.storage.session.set({[resultKey]:'error'}); }
  })();
});
