import { setupSmartBeta } from "./src/smart-beta-integration.js";
import {
  createTabRouteResolver,
  getPageHostname,
  iconStateFor,
  migrateStoredSettings,
  proxyStateForTab,
  resolveGlobalRoute,
  resolveTabRoute
} from "./src/core.js";

const ICON_PATHS = Object.freeze({
  proxy: { 16: "icons/status/proxy16.png", 32: "icons/status/proxy32.png" },
  direct: { 16: "icons/status/direct16.png", 32: "icons/status/direct32.png" },
  forced: { 16: "icons/status/forced16.png", 32: "icons/status/forced32.png" },
  smart: { 16: "icons/status/smart16.png", 32: "icons/status/smart32.png" },
  unknown: { 16: "icons/status/unknown16.png", 32: "icons/status/unknown32.png" }
});

// The titles describe the browser-level route only. They never claim to know
// which program is listening on the other end, or what it does with the request.
const ICON_TITLES = Object.freeze({
  proxy: "Alaxee Proxy · 此网页交给代理服务器",
  direct: "Alaxee Proxy · 此网页浏览器直连",
  forced: "Alaxee Proxy · 此网页命中代理黑名单，强制走代理",
  smart: "Alaxee Proxy · 智能分流试用中，此网页由智能策略决定路线",
  unknown: "Alaxee Proxy · 当前网页状态未知，或代理设置由其他程序控制"
});


// The toolbar icons are purpose-drawn by scripts/toolbar-icons.py - flat shapes
// with a white outline, not the kit artwork, which smudges at 16px.
// They used to be drawn at runtime into an OffscreenCanvas as well, duplicating
// the same artwork that also existed as an inline SVG in the popup and as these
// PNGs. Only the PNGs were shipped by the manifest, so the canvas path could not
// be the source of truth, and it cost eight draws on every cold start.
function chromeCall(target, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      target[method](...args, (result) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(result);
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function readContext() {
  const [stored, proxyState] = await Promise.all([
    chromeCall(chrome.storage.local, "get", "settings"),
    chromeCall(chrome.proxy.settings, "get", { incognito: false })
  ]);
  // Migration is applied on read but not written back here: the service worker
  // must not rewrite storage while the popup may be mid-edit. The popup owns the
  // write-back (popup-controller.js).
  const { settings } = migrateStoredSettings(stored?.settings);
  return { settings, proxyState };
}

/**
 * How the toolbar shows the route.
 *
 * The five icons carry the state in their silhouette - filled disc, hollow ring,
 * filled triangle, four-point star, dashed ring - and in their colour. Nothing is
 * drawn over them by the extension and no badge is composited: the shape is the
 * state. The star is the smart-routing trial deciding this page's route; it is
 * the only state that says which policy is running rather than which route.
 *
 * An action badge was tried here and rejected. The icons already say which route is
 * active, so a letter on top of an icon that already means something read as two
 * competing labels, and the badge covered part of the shape at 16px.
 */
async function setActionState(route, tabId) {
  // The smart trial decides routes per request, so the plain route cannot be
  // shown truthfully while it runs: 'smart' while the trial is deciding,
  // 'unknown' while the trial's own state is uncertain.
  const override = smartBeta.iconOverride();
  const safeRoute = override ?? (ICON_PATHS[route] ? route : "unknown");
  const target = tabId == null ? {} : { tabId };
  await chromeCall(chrome.action, "setIcon", { path: ICON_PATHS[safeRoute], ...target });
  await chromeCall(chrome.action, "setTitle", { title: ICON_TITLES[safeRoute], ...target });

}

async function refreshTab(tabId, context) {
  if (!Number.isInteger(tabId)) return;
  const runtime = context ?? await readContext();
  const tab = await chromeCall(chrome.tabs, "get", tabId).catch(() => null);
  // A private profile may override the regular proxy. If the read fails or the
  // tab's privacy is unknown, show unknown rather than use the regular state.
  const privateState = tab?.incognito === true
    ? await chromeCall(chrome.proxy.settings, "get", { incognito: true }).catch(() => null) : null;
  const tabState = proxyStateForTab(tab, runtime.proxyState, privateState);
  const route = resolveTabRoute(tab?.url ?? "", tabState, runtime.settings);
  await setActionState(iconStateFor(route, getPageHostname(tab?.url ?? ""), runtime.settings), tabId);
}

async function hasTabsPermission() {
  return chromeCall(chrome.permissions, "contains", { permissions: ["tabs"] });
}

async function refreshAllTabs() {
  const runtime = await readContext();
  const hasPermission = await hasTabsPermission();
  const tabs = await chromeCall(chrome.tabs, "query", {});

  if (!hasPermission) {
    // Never present the global mode as though it were the active page's route.
    // Unknown is the only truthful per-page state until URL access is granted.
    await setActionState("unknown");
    await Promise.all((tabs ?? [])
      .filter((tab) => Number.isInteger(tab.id))
      .map((tab) => setActionState("unknown", tab.id)));
    return;
  }

  const globalRoute = resolveGlobalRoute(runtime.proxyState, runtime.settings);
  // Read each profile once; an unavailable InPrivate state never falls back to
  // the normal state. Keep full PAC verification shared across tabs per profile.
  const privateState = (tabs ?? []).some(tab => tab?.incognito === true)
    ? await chromeCall(chrome.proxy.settings, "get", { incognito: true }).catch(() => null) : null;
  const regularResolver = createTabRouteResolver(runtime.proxyState, runtime.settings);
  const privateResolver = createTabRouteResolver(privateState, runtime.settings);
  await setActionState(globalRoute);
  await Promise.all((tabs ?? [])
    .filter((tab) => Number.isInteger(tab.id))
    .map((tab) => {
      const route = tab.incognito === false ? regularResolver(tab.url ?? "") :
        tab.incognito === true ? privateResolver(tab.url ?? "") : "unknown";
      return setActionState(iconStateFor(route, getPageHostname(tab.url ?? ""), runtime.settings), tab.id);
    }));
}

function refreshAllSafely() {
  void refreshAllTabs().catch((error) => {
    // Keep the extension silent in the background; the popup reports user-facing failures.
    console.warn("Alaxee Proxy status refresh failed:", error?.message ?? error);
  });
}

const smartBeta = setupSmartBeta(chrome);

// A single user action fans out into several events: proxy.settings.onChange,
// plus two storage writes because the popup persists and then applies. Refreshing
// on each one multiplied the work - each refresh reads state and re-derives the
// route for every open tab. Coalesce them into one refresh per burst.
let pendingRefresh = null;

function scheduleRefresh(delayMs = 0) {
  if (pendingRefresh !== null) return;
  pendingRefresh = setTimeout(() => {
    pendingRefresh = null;
    refreshAllSafely();
  }, delayMs);
}

// Cancel a queued refresh and run it now, so a burst never leaves the icons stale.
function refreshNow() {
  if (pendingRefresh !== null) {
    clearTimeout(pendingRefresh);
    pendingRefresh = null;
  }
  refreshAllSafely();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id === chrome.runtime.id && message?.type === 'SMART_BETA_REQUEST_START') {
    // Must invoke synchronously in this listener to retain the click gesture.
    smartBeta.requestStart(message).then(result => { scheduleRefresh(); try { sendResponse(result); } catch {} }, () => { try { sendResponse({status:'failed'}); } catch {} });
    return true;
  }
  if (sender.id === chrome.runtime.id && ['SMART_BETA_STATUS','SMART_BETA_CURRENT_ROUTE','SMART_BETA_START','SMART_BETA_STOP','SMART_BETA_REAPPLY_NORMAL','SMART_BETA_CLEAR_LEARNING','SMART_BETA_FAILURE_TRIAL_CONSENT','SMART_BETA_COMPARE','SMART_BETA_EVALUATE_WINDOW','SMART_BETA_APPLY_COMPARISON','SMART_BETA_COMPARE_CANCEL','MANUAL_PROXY_WRITE'].includes(message?.type)) {
    smartBeta.handle(message).then(result => { if (!['SMART_BETA_STATUS','SMART_BETA_CURRENT_ROUTE'].includes(message.type)) scheduleRefresh(); sendResponse(result); }, () => sendResponse({status:'failed'}));
    return true;
  }
  if (sender.id !== chrome.runtime.id || message?.type !== "SYNC_ALL_TABS") return;

  // An explicit sync supersedes any coalesced refresh that is still queued.
  if (pendingRefresh !== null) {
    clearTimeout(pendingRefresh);
    pendingRefresh = null;
  }

  const reply = (payload) => {
    // The popup may be closing (pagehide) when it asks for this sync, in which
    // case the response port is already gone and replying throws.
    try {
      sendResponse(payload);
    } catch {
      // Nothing to report to; the icons were still updated.
    }
  };

  refreshAllTabs()
    .then(() => reply({ ok: true }))
    .catch((error) => reply({ ok: false, error: error?.message ?? "sync_failed" }));
  return true;
});

chrome.runtime.onInstalled.addListener(refreshNow);
chrome.runtime.onStartup.addListener(refreshNow);

// Proxy and storage changes arrive in bursts, so they are coalesced.
chrome.proxy.settings.onChange.addListener(() => { smartBeta.proxyChanged(); scheduleRefresh(60); });
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.settings) { smartBeta.settingsChanged(); scheduleRefresh(60); }
});

chrome.permissions.onAdded.addListener(() => { smartBeta.permissionsAdded(); refreshNow(); });
chrome.permissions.onRemoved.addListener(() => { smartBeta.permissionsRemoved(); refreshNow(); });

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void hasTabsPermission()
    .then((granted) => granted && refreshTab(tabId))
    .catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url && changeInfo.status !== "complete") return;
  void hasTabsPermission()
    .then((granted) => granted && refreshTab(tabId))
    .catch(() => {});
});

refreshAllSafely();
