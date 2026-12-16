/**
 * Bounded event adapter for the opt-in smart beta.
 * Retains only host, request type, relative timestamp, size and ephemeral request
 * ID; never retains a URL, initiator, headers, page content or error string.
 *
 * Its checks reduce ambiguity, but cannot prove a request's actual network path,
 * rule out service worker responses or make PAC changes atomic. The caller must
 * invalidate on every proxy/permission/settings change and expose these risks.
 */
const TYPES = new Set(['main_frame', 'sub_frame', 'image', 'script', 'stylesheet', 'font', 'xmlhttprequest', 'media', 'other']);
const MAX_PENDING = 256;
const MAX_REDIRECTS = 256;
const MAX_AGE_MS = 5 * 60 * 1000;

function hostOf(url) {
  if (typeof url !== 'string' || url.length > 8192) return null;
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) && parsed.hostname ? parsed.hostname.toLowerCase() : null;
  } catch { return null; }
}

export function createSmartBetaObserver({ policy, getContext, isRegularTab, isLearningEligible = () => true, now = Date.now, onChange = async () => {} }) {
  if (!policy || typeof getContext !== 'function' || typeof isRegularTab !== 'function' || typeof isLearningEligible !== 'function' || typeof now !== 'function' || typeof onChange !== 'function') throw new TypeError('invalid observer dependencies');
  let generation = 0;
  let halted = false;
  let queue = Promise.resolve();
  // Session-only anonymous counters; never include host, URL, or request ID.
  const counts={proxySuccess:0,proxyFailure:0,directSuccess:0,directFailure:0,excludedCache:0,excludedHttp:0,excludedSize:0,excludedOther:0};
  function count(key) { if(counts[key]<Number.MAX_SAFE_INTEGER) counts[key]++; }
  const pending = new Map();
  const redirects = new Set();

  function invalidate() {
    generation++;
    pending.clear();
  }
  function before(details) {
    if (halted || typeof details?.requestId !== 'string' || redirects.has(details.requestId) ||
        !Number.isInteger(details.tabId) || details.tabId < 0 || details.method !== 'GET' || !TYPES.has(details.type) ||
        !Number.isFinite(details.timeStamp)) return;
    const host = hostOf(details.url);
    if (!host) return;
    const startedAt = now();
    if (!Number.isSafeInteger(startedAt) || startedAt < 0) return;
    for (const [id, entry] of pending) if (startedAt < entry.startedAt || startedAt - entry.startedAt > MAX_AGE_MS) pending.delete(id);
    if (pending.size >= MAX_PENDING) return;
    const context = getContext();
    if (context?.enabled !== true || context?.consent !== true || context?.directTrialConsent !== true ||
        context?.observationAuthorized !== true || context?.hostsAuthorized !== true || !context?.epoch) return;
    // Explicit whitelist/blacklist entries are browser policy, not evidence for
    // beta learning. Do not attribute their actual route to the opposite route
    // returned by the in-memory policy.
    let eligibleForLearning = false;
    try { eligibleForLearning = isLearningEligible(host, context) === true; } catch { eligibleForLearning = false; }
    if (!eligibleForLearning) return;
    const route = policy.route(host, context, startedAt);
    // Only the tab ID is passed to the resolver. Unknown, removed and private
    // tabs are excluded. A later tab lookup still cannot prove past identity.
    const tabId = details.tabId;
    const eligible = Promise.resolve().then(() => isRegularTab(tabId)).then(value => value === true, () => false);
    pending.set(details.requestId, { host, tabId, type: details.type, at:details.timeStamp, startedAt, route, generation, eligible, bytes:null });
  }
  function headers(details) {
    const entry = pending.get(details?.requestId);
    if (!entry || hostOf(details.url) !== entry.host || !Array.isArray(details.responseHeaders)) return;
    const lengths = details.responseHeaders.filter(h => typeof h?.name === 'string' && h.name.toLowerCase() === 'content-length');
    const value = lengths.length === 1 ? lengths[0].value : null;
    entry.bytes = typeof value === 'string' && /^(?:0|[1-9]\d{0,8})$/.test(value) ? Number(value) : null;
  }
  function redirect(details) {
    if (typeof details?.requestId !== 'string') return;
    pending.delete(details.requestId);
    if (!redirects.has(details.requestId) && redirects.size >= MAX_REDIRECTS) {
      // A destination may lie outside the listener filter, so no terminal
      // event is guaranteed. Never evict a still-live redirect tombstone.
      pending.clear(); redirects.clear(); halted = true; generation++;
      return;
    }
    redirects.add(details.requestId);
  }
  function finish(details, result) {
    if (typeof details?.requestId !== 'string') return Promise.resolve(false);
    if (redirects.delete(details.requestId)) { pending.delete(details.requestId); return Promise.resolve(false); }
    const entry = pending.get(details.requestId);
    pending.delete(details.requestId);
    if (!entry || halted || entry.host !== hostOf(details.url) || entry.type !== details.type || entry.tabId !== details.tabId || details.method !== 'GET' ||
        !Number.isFinite(details.timeStamp) || details.timeStamp < entry.at) return Promise.resolve(false);
    const completedAt = now();
    if (!Number.isSafeInteger(completedAt) || completedAt < entry.startedAt || completedAt - entry.startedAt > MAX_AGE_MS) return Promise.resolve(false);
    const statusCode = details.statusCode;
    const fromCache = details.fromCache;
    // Cancellations and browser policy blocks are not route failures.
    const usable = result === 'failure'
      ? fromCache !== true && !/^net::ERR_(?:ABORTED|BLOCKED_|CANCELED|CACHE_)/.test(details.error)
      : fromCache === false && Number.isInteger(statusCode) && statusCode >= 200 && statusCode < 300;
    const durationMs = details.timeStamp - entry.at;
    const task = queue.then(async () => {
      if (!await entry.eligible || halted || entry.generation !== generation) return false;
      // Completion may have waited behind another event or an async tab check.
      // Never move the policy clock backwards just because a sample arrived late.
      const processedAt = now();
      if (!Number.isSafeInteger(processedAt) || processedAt < completedAt || processedAt - entry.startedAt > MAX_AGE_MS) return false;
      const context = getContext();
      const accepted = usable && policy.observe({host:entry.host, route:entry.route, type:entry.type, result,
        durationMs, bytes:entry.bytes, stable:true, redirected:false, fromCache:false},
        context, processedAt, completedAt);
      if (entry.generation !== generation) return false;
      if (!accepted) {
        // Count only after the regular-tab and generation checks. Redirects and
        // unmatched requests are intentionally not counted: privacy and exact
        // attribution take priority over pretending this is a complete census.
        if(result==='success' && fromCache===true) count('excludedCache');
        else if(result==='success' && Number.isInteger(statusCode) && (statusCode<200 || statusCode>=300)) count('excludedHttp');
        else if(result==='success' && fromCache===false && Number.isInteger(statusCode) && statusCode>=200 && statusCode<300 && (!Number.isSafeInteger(entry.bytes) || entry.bytes<=0 || entry.bytes>32*1024*1024)) count('excludedSize');
        else count('excludedOther');
        // An unusable terminal event is not evidence of speed or failure, but
        // need not leave a direct trial active until its deadline. Only the
        // current trial may be abandoned, never an established decision.
        if (entry.route==='direct' && policy.abandonTrial(entry.host,context,processedAt))
          await onChange({generation:entry.generation,sampleAccepted:false});
        return false;
      }
      count((entry.route==='proxy'?'proxy':'direct')+(result==='success'?'Success':'Failure'));
      if (entry.route === 'proxy' && (result === 'success' || context?.proxyFailureTrialConsent === true)) {
        policy.startTrial(entry.host, context, processedAt, {type:entry.type, bytes:entry.bytes, result});
      }
      await onChange({generation:entry.generation,sampleAccepted:true});
      return true;
    });
    queue = task.catch(() => {});
    return task;
  }
  return {before, headers, redirect, complete: details => finish(details, 'success'), error: details => finish(details, 'failure'), invalidate,
    get diagnostics() { return {...counts}; }, get pendingCount() { return pending.size; }, get halted() { return halted; }};
}
