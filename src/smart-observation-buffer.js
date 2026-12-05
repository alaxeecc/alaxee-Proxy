/**
 * Experimental in-memory passive observation buffer. It is not wired to
 * browser events. A future caller must obtain explicit consent and permissions,
 * identify regular/non-incognito tabs, and register redirect events before use.
 * This simulation also compares event timestamps to PAC wall-clock expiry;
 * Chromium does not guarantee those clocks match, so it must not be wired to
 * real webRequest events as written.
 * Observations cannot prove which route is faster or whether a proxy used a
 * remote node and must never be treated as paired probe evidence. The route is
 * only what our settings prescribe, not proof of the path actually taken:
 * fallback, system capture or a service worker can change the outcome.
 */
import { exactProxyConfigEquals } from "./smart-proxy-identity.js";
import { buildChromeProxyConfig, getPageHostname, isIpLiteral, isLocalHost,
  resolveDomainRoute } from "./core.js";

export const MAX_PENDING_OBSERVATIONS = 512;
export const MAX_PENDING_AGE_MS = 5 * 60 * 1000;

function authorized(context) {
  return context?.simulationOnly === true && context?.enabled === true && context?.consent === true && context?.permissionGranted === true &&
    context?.incognito === false && context?.redirectEventsObserved === true &&
    typeof context.epoch === "string" && context.epoch.length > 0 && context.epoch.length <= 128;
}

function isOwnedConfig(settings, proxyState) {
  if (proxyState?.levelOfControl !== "controlled_by_this_extension") return false;
  try { return exactProxyConfigEquals(proxyState.value, buildChromeProxyConfig(settings)); }
  catch { return false; }
}

function publicLookingHost(url) {
  if (typeof url !== "string" || url.length > 8192) return null;
  const host = getPageHostname(url);
  if (!host || isLocalHost(host) || isIpLiteral(host) || /(?:^|\.)(?:localhost|local|internal|lan)$/.test(host)) return null;
  return host;
}

function token(value) {
  if (value?.mode === "direct") return "direct";
  return typeof value?.pacScript?.data === "string" ? value.pacScript.data : null;
}

/** A bounded volatile buffer; only host, times and opaque request ids are held. */
export function createObservationBuffer() {
  const pending = new Map();
  // Keep one shared source reference rather than retaining a PAC for every event.
  // A proxy change listener must also clear this buffer in a real integration.
  let activeToken = null;
  let activeEpoch = null;
  function reset() { pending.clear(); activeToken = null; activeEpoch = null; }
  function adoptContext(context, proxyState) {
    const configToken = token(proxyState.value);
    if (configToken === null) { reset(); return false; }
    if (activeToken !== configToken || activeEpoch !== context.epoch) {
      pending.clear();
      activeToken = configToken;
      activeEpoch = context.epoch;
    }
    return true;
  }
  function removeOld(now) {
    for (const [id, item] of pending) if (now - item.startedAt > MAX_PENDING_AGE_MS || now < item.startedAt) pending.delete(id);
  }
  return {
    start(event, { context, settings, proxyState }) {
      if (!authorized(context) || settings?.smartRoutingEnabled !== true || settings?.smartRoutingConsent !== true ||
          !isOwnedConfig(settings, proxyState) || !adoptContext(context, proxyState)) { reset(); return false; }
      if (typeof event?.requestId === "string") pending.delete(event.requestId);
      if (typeof event?.requestId !== "string" || !event.requestId || event.requestId.length > 128 ||
          !Number.isInteger(event.tabId) || event.tabId < 0 || !["GET", "HEAD"].includes(event.method) ||
          !Number.isFinite(event.timeStamp) || event.timeStamp < 0 || event.timeStamp > Number.MAX_SAFE_INTEGER) return false;
      const host = publicLookingHost(event.url);
      if (!host) return false;
      const route = resolveDomainRoute(host, settings, event.timeStamp);
      if (!["direct", "proxy"].includes(route)) return false;
      removeOld(event.timeStamp);
      pending.delete(event.requestId);
      while (pending.size >= MAX_PENDING_OBSERVATIONS) pending.delete(pending.keys().next().value);
      pending.set(event.requestId, { host, route, startedAt: event.timeStamp,
        epoch: context.epoch, tabId: event.tabId, method: event.method });
      return true;
    },
    redirect(requestId) { pending.delete(requestId); },
    fail(requestId) { pending.delete(requestId); },
    complete(event, { context, settings, proxyState }) {
      if (!authorized(context) || settings?.smartRoutingEnabled !== true || settings?.smartRoutingConsent !== true ||
          !isOwnedConfig(settings, proxyState) || token(proxyState.value) !== activeToken || context.epoch !== activeEpoch) { reset(); return null; }
      const item = pending.get(event?.requestId);
      if (!item) return null;
      pending.delete(event.requestId);
      if (context.epoch !== item.epoch || event.tabId !== item.tabId ||
          event.method !== item.method || publicLookingHost(event.url) !== item.host ||
          event.fromCache !== false || !Number.isInteger(event.statusCode) || event.statusCode < 200 || event.statusCode >= 300 ||
          !Number.isFinite(event.timeStamp) || event.timeStamp < item.startedAt || event.timeStamp > Number.MAX_SAFE_INTEGER ||
          event.timeStamp - item.startedAt > MAX_PENDING_AGE_MS) return null;
      return { host: item.host, configuredRoute: item.route,
        actualRouteVerified: false, durationMs: event.timeStamp - item.startedAt, at: event.timeStamp,
        source: "passive", comparable: false };
    },
    clear() { reset(); },
    get size() { return pending.size; }
  };
}
