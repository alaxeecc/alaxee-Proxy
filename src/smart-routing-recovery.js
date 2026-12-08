/**
 * Experimental failure recovery planner. It neither observes the browser nor
 * writes storage or proxy settings. This simulation must not be wired to browser
 * events: Chromium documents its webRequest error strings as unsuitable for
 * acting on, and event timestamps need not share the JavaScript wall clock.
 */
import { exactProxyConfigEquals } from "./smart-proxy-identity.js";
import { buildChromeProxyConfig, getPageHostname, isHostBlacklisted, isHostWhitelisted,
  normalizeSmartDirectRoutes } from "./core.js";
import { buildSmartDirectSnapshot, recommendRoute, recordDirectFailure } from "./smart-routing-policy.js";

export const MAX_FAILURE_AGE_MS = 5 * 60 * 1000;

const RETRYABLE_DIRECT_FAILURES = new Set([
  "net::ERR_CONNECTION_CLOSED", "net::ERR_CONNECTION_REFUSED", "net::ERR_CONNECTION_RESET",
  "net::ERR_CONNECTION_TIMED_OUT", "net::ERR_TIMED_OUT", "net::ERR_NAME_NOT_RESOLVED",
  "net::ERR_ADDRESS_UNREACHABLE", "net::ERR_EMPTY_RESPONSE"
]);

/** Snapshot only fields needed by queued recovery; never retain the full URL. */
export function captureFailureEvent(event) {
  if (typeof event?.url !== "string" || event.url.length > 8192) return null;
  const host = getPageHostname(event.url);
  if (!host) return null;
  const evidence = event.evidence;
  if (!evidence || typeof evidence !== "object") return null;
  const start = evidence.startProxyState;
  const value = start?.value;
  const pac = value?.pacScript;
  return { url: `https://${host}/`, method: event.method, error: event.error,
    evidence: { host: evidence.host, epoch: evidence.epoch, startedAt: evidence.startedAt, failedAt: evidence.failedAt,
      enabled: evidence.enabled, consent: evidence.consent, permissionGranted: evidence.permissionGranted,
      incognito: evidence.incognito, redirectCoverageComplete: evidence.redirectCoverageComplete, redirected: evidence.redirected,
      startProxyState: { levelOfControl: start?.levelOfControl, value: { mode: value?.mode,
        pacScript: { data: pac?.data, mandatory: pac?.mandatory, url: pac?.url } } } } };
}

/**
 * Returns a future-only plan after a direct network failure. Unknown, manual,
 * private, unowned or non-network cases do nothing. No request is replayed and
 * no URL or query string is included in the returned result.
 * `context.incognito` must be known, not merely absent. `event.evidence` is
 * supplied by a future trusted request lifecycle collector, not by web content.
 * These fields are necessary consistency checks, not proof of actual network
 * routing or of the collector's authenticity; this remains a simulation.
 */
export function planDirectFailure({ memory, settings, proxyState, event, context }) {
  const unchanged = { changed: false, memory, settings };
  // Legacy synthetic comparison only; never parse real webRequest error text.
  if (context?.simulationOnly !== true || !RETRYABLE_DIRECT_FAILURES.has(event?.error) ||
      !["GET", "HEAD"].includes(event?.method)) return unchanged;
  return planConservativeDemotion({ memory, settings, proxyState,
    event: { terminalKind: "error", url: event.url, evidence: event.evidence }, context });
}

/**
 * Synthetic alternative: demote on any terminal request error without reading
 * error strings or request methods. This may conservatively demote on cancel or
 * a site problem. It does not replay any request, including POST. It is still
 * simulation-only: source integrity, real timing, authorization, redirects and
 * atomic application have not been established for browser events.
 */
export function planConservativeDemotion({ memory, settings, proxyState, event, context }) {
  const unchanged = { changed: false, memory, settings };
  if (context?.simulationOnly !== true || context?.enabled !== true || context?.consent !== true || context?.permissionGranted !== true ||
      context?.incognito !== false || settings?.smartRoutingEnabled !== true || settings?.smartRoutingConsent !== true ||
      settings?.mode !== "proxy" || proxyState?.levelOfControl !== "controlled_by_this_extension" ||
      event?.terminalKind !== "error") return unchanged;
  const host = getPageHostname(event?.url);
  const evidence = event?.evidence;
  if (!host || !evidence || evidence.host !== host || evidence.epoch !== context.epoch ||
      evidence.enabled !== true || evidence.consent !== true || evidence.permissionGranted !== true ||
      evidence.incognito !== false || evidence.redirectCoverageComplete !== true || evidence.redirected !== false ||
      !Number.isSafeInteger(context.now) || !Number.isSafeInteger(evidence.startedAt) ||
      !Number.isSafeInteger(evidence.failedAt) || evidence.startedAt < 0 ||
      evidence.startedAt > evidence.failedAt || evidence.failedAt > context.now ||
      context.now - evidence.startedAt > MAX_FAILURE_AGE_MS ||
      evidence.startProxyState?.levelOfControl !== "controlled_by_this_extension") return unchanged;
  if (isHostBlacklisted(host, settings.blacklist) || isHostWhitelisted(host, settings.whitelist)) return unchanged;
  try {
    const expected = buildChromeProxyConfig(settings);
    if (!exactProxyConfigEquals(proxyState.value, expected) ||
        !exactProxyConfigEquals(evidence.startProxyState.value, expected)) return unchanged;
    const active = normalizeSmartDirectRoutes(settings).some((route) => route.host === host &&
      evidence.startedAt >= route.createdAt && evidence.failedAt < route.expiresAt &&
      context.now >= route.createdAt && context.now < route.expiresAt);
    if (!active || recommendRoute(memory, host, context) !== "direct") return unchanged;
    const nextMemory = recordDirectFailure(memory, host, context);
    const smartDirectRoutes = buildSmartDirectSnapshot(nextMemory, context);
    return { changed: true, memory: nextMemory, settings: { ...settings, smartDirectRoutes } };
  } catch {
    // Unreadable or invalid state must never cause a proxy-setting write.
    return unchanged;
  }
}
