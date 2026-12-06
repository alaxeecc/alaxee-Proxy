/* Disposable browser test fixture. Only counts a fixed synthetic request after
 * waking the worker; does not ship or observe any real site or user data.
 */
let listenerReady = false;
if (chrome.webRequest?.onCompleted) {
  const listener = details => {
    const url = new URL(details.url);
    if (url.hostname === 'route.alaxee.test' && url.pathname === '/lab-permission' && url.searchParams.get('case') === 'worker-wake') {
      void chrome.storage.session.get('fixtureHostWakeCount').then(value =>
        chrome.storage.session.set({fixtureHostWakeCount:(value.fixtureHostWakeCount || 0) + 1}));
    }
  };
  chrome.webRequest.onCompleted.addListener(listener,{urls:['http://route.alaxee.test/*']});
  listenerReady = chrome.webRequest.onCompleted.hasListener(listener);
}
chrome.runtime.onMessage.addListener((message,sender,respond) => {
  if (sender.id !== chrome.runtime.id || message?.type !== 'LAB_HOST_WORKER_READY') return;
  respond({listenerReady});
});
