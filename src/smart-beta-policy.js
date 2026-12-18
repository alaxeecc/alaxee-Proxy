/**
 * In-memory policy for the explicitly enabled opt-in beta.
 * The caller supplies observations; no route attribution or browser safety is
 * proved here. It makes no requests or browser API calls, and uses no storage.
 * Errors and timing from different requests may be misleading. An enabled beta
 * must disclose these limits and request explicit consent and permissions.
 */
import { isIpLiteral, isLocalHost, normalizeHostname, buildPacScript } from './core.js';

export const LIMIT = 256;
export const TRIAL_MS = 2 * 60 * 1000;
export const INTERVAL_MS = 60 * 1000;
export const COOLDOWN_MS = 60 * 60 * 1000;
export const DECISION_MS = 60 * 60 * 1000;
export const SAMPLE_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_SAMPLES = 8;
const MIN_SAMPLES = 3;
// Recorded proxy failures required before the explicitly enabled risk option
// ('proxyFailureTrialConsent') lets a host start a direct trial.
export const FAILURE_TRIAL_FAILURES = 2;
const MAX_SAMPLE_BYTES = 32 * 1024 * 1024;
// Only a small number of type/size groups may be retained per domain.
const MAX_GROUPS = 12;
const RECENT_MS = 5 * 60 * 1000;
const SLOW_MS = 3000;

// Only compare consecutive observations on one route. A successful recovery
// clears the failure signal even if failures remain in the training window.
function repeatedFailure(samples, now) {
  const previous = samples.at(-2), latest = samples.at(-1);
  return previous && now - previous.at < RECENT_MS && !previous.success && !latest.success;
}
function recentlySlow(samples, now) {
  return samples.length >= MIN_SAMPLES && now - samples.at(-MIN_SAMPLES).at < RECENT_MS &&
    samples.slice(-MIN_SAMPLES).every(s => s.ms >= SLOW_MS);
}
function resourceSignals(record, now) {
  const route = record.route;
  let failing = false, slow = false;
  for (const [type, outcomes] of record.outcomes) {
    if (type !== 'main_frame' && repeatedFailure(outcomes[route], now)) failing = true;
  }
  for (const [key, group] of record.groups) {
    if (!key.startsWith('main_frame:') && recentlySlow(group[route], now)) slow = true;
  }
  return { failing, slow };
}
function sizeBucket(size) {
  return Number.isSafeInteger(size) && size > 0 && size <= MAX_SAMPLE_BYTES ? Math.floor(Math.log2(size)) : null;
}
const TYPES = new Set(['main_frame', 'sub_frame', 'image', 'script', 'stylesheet', 'font', 'xmlhttprequest', 'media', 'other']);
const timeValid = n => Number.isSafeInteger(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER - SAMPLE_AGE_MS;
function hostValid(value) {
  if (typeof value !== 'string' || value.length > 253) return false;
  try {
    return normalizeHostname(value) === value && !isIpLiteral(value) && !isLocalHost(value) &&
      !/(?:^|\.)(?:localhost|local|internal|lan)$/.test(value);
  } catch { return false; }
}
function median(list) {
  const values = [...list].sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}
function permitted(context) {
  return context?.enabled === true && context?.consent === true && context?.directTrialConsent === true &&
    context?.observationAuthorized === true && context?.hostsAuthorized === true && typeof context.epoch === 'string' && context.epoch.length > 0 && context.epoch.length <= 128;
}

/** Bounded in-memory beta policy. Route changes only affect future requests. */
export function createSmartBetaPolicy({ trialIntervalMs = INTERVAL_MS, trialDurationMs = TRIAL_MS } = {}) {
  if (!Number.isSafeInteger(trialIntervalMs) || trialIntervalMs < 1 || trialIntervalMs > INTERVAL_MS) throw new Error('invalid beta interval');
  if (!Number.isSafeInteger(trialDurationMs) || trialDurationMs < 1000 || trialDurationMs > TRIAL_MS) throw new Error('invalid beta duration');
  const records = new Map();
  let epoch = null;
  let lastTime = 0;
  let snapshot = null, nextExpiry = Infinity;
  function clearRecords() {
    records.clear(); snapshot = null;
  }
  function setRoute(record, route, now, {trial=false, measured=false}={}) {
    snapshot = null;
    record.route = route;
    record.trial = trial;
    record.measured = measured;
    record.createdAt = route === 'direct' ? now : 0;
    record.expiresAt = route === 'direct' ? now + (trial ? trialDurationMs : DECISION_MS) : 0;
  }
  function activate(context, now) {
    if (!timeValid(now)) { clearRecords(); epoch = null; return false; }
    if (!permitted(context)) { clearRecords(); epoch = null; lastTime = now; return false; }
    if (epoch !== context.epoch || now < lastTime) { clearRecords(); epoch = context.epoch; }
    lastTime = now;
    return true;
  }
  function clean(record, now) {
    for (const [type, outcomes] of record.outcomes) {
      outcomes.proxy = outcomes.proxy.filter(s => s.at <= now && now - s.at < SAMPLE_AGE_MS);
      outcomes.direct = outcomes.direct.filter(s => s.at <= now && now - s.at < SAMPLE_AGE_MS);
      if (!outcomes.proxy.length && !outcomes.direct.length) record.outcomes.delete(type);
    }
    for (const [key, group] of record.groups) {
      group.proxy = group.proxy.filter(s => s.at <= now && now - s.at < SAMPLE_AGE_MS);
      group.direct = group.direct.filter(s => s.at <= now && now - s.at < SAMPLE_AGE_MS);
      if (!group.proxy.length && !group.direct.length) record.groups.delete(key);
    }
    if (record.route === 'direct' && now >= record.expiresAt) {
      // A trial with no usable terminal event must not immediately repeat on
      // the first later proxy observation. Established decisions instead age
      // out for normal re-evaluation.
      if (record.trial) { record.cooldownUntil = now + COOLDOWN_MS; record.trialCount = 0; }
      setRoute(record, 'proxy', now);
    }
  }
  // A new cycle must earn its own direct win. Retain failures for the
  // reliability comparison, but never reuse old winning latency samples.
  function resetDirectEvidence(record) {
    for (const group of record.groups.values()) group.direct.length = 0;
    for (const outcomes of record.outcomes.values()) {
      outcomes.direct = outcomes.direct.filter(s => !s.success);
    }
  }
  // A stable endpoint can change its upstream path. Compare like-sized
  // resources only; one unusually quick response is not a new baseline.
  function rebaseFasterProxy(record, group, type, now) {
    const samples = group.proxy;
    if (samples.length < MIN_SAMPLES + 2) return;
    const recent = samples.slice(-2);
    if (now - recent[0].at >= RECENT_MS) return;
    const previous = median(samples.slice(0, -2).map(s => s.ms));
    if (!recent.every(s => s.ms <= previous * 0.8 && previous - s.ms >= 100)) return;
    const outcomes = record.outcomes.get(type);
    if (!outcomes.proxy.slice(-2).every(s => s.success)) return;

    // Keep collecting proxy traffic for one two-minute window. PAC trials
    // affect the entire host, so discard partial direct wins across buckets.
    group.proxy = recent;
    outcomes.proxy = outcomes.proxy.filter(s => s.at >= recent[0].at);
    resetDirectEvidence(record);
    record.trialCount = 0;
    record.cooldownUntil = Math.max(record.cooldownUntil, now + TRIAL_MS);
  }
  function regressed(group, now) {
    // React before a full eight-sample median catches up, but tolerate a
    // single spike. Never compare different resource types or size buckets.
    if (group.proxy.length < MIN_SAMPLES || group.direct.length < MIN_SAMPLES + 2) return false;
    const recent = group.direct.slice(-2);
    if (now - recent[0].at >= RECENT_MS) return false;
    const proxy = median(group.proxy.map(s => s.ms));
    const previous = median(group.direct.slice(0,-2).map(s => s.ms));
    return recent.every(s => s.ms >= Math.max(proxy * 1.5, proxy + 250, previous * 2));
  }
  function directIsBetter(record) {
    const comparable = [...record.groups.entries()].filter(([,g]) => g.proxy.length >= MIN_SAMPLES && g.direct.length >= MIN_SAMPLES);
    return comparable.length > 0 && comparable.every(([key,g]) => {
      const outcomes = record.outcomes.get(key.split(':',1)[0]);
      if (!outcomes || outcomes.proxy.length < MIN_SAMPLES || outcomes.direct.length < MIN_SAMPLES) return false;
      const proxySuccess = outcomes.proxy.filter(s => s.success).length;
      const directSuccess = outcomes.direct.filter(s => s.success).length;
      const difference = directSuccess * outcomes.proxy.length - proxySuccess * outcomes.direct.length;
      const p = median(g.proxy.map(s => s.ms)), d = median(g.direct.map(s => s.ms));
      // Never prefer the less reliable route. A substantial reliability gain
      // can outweigh moderate slowness, but not an extreme latency regression.
      return difference >= 0 && ((d <= p * 0.8 && p - d >= 100) ||
        (5 * difference >= outcomes.proxy.length * outcomes.direct.length && d <= p * 3));
    });
  }
  // With the risk option on, a host whose proxy attempts never succeeded while
  // direct trials kept succeeding carries unambiguous evidence - the proxy
  // path is dead for this host. Without any proxy success the comparability
  // rule above can never fire for it. Failures alone still never change a
  // route: the direct samples must come from completed trials first.
  function failureDominates(record, context) {
    if (context?.proxyFailureTrialConsent !== true) return false;
    let recovered = false;
    for (const {proxy, direct} of record.outcomes.values()) {
      if (proxy.some(s => s.success)) return false;
      // Three successful images do not prove a failed script recovered.
      if (proxy.length >= FAILURE_TRIAL_FAILURES && direct.length >= MIN_SAMPLES &&
          direct.slice(-MIN_SAMPLES).every(s => s.success)) recovered = true;
    }
    return recovered;
  }
  function keepDirect(record, context) { return directIsBetter(record) || failureDominates(record, context); }
  function recordOutcome(record, sample, now) {
    let outcomes = record.outcomes.get(sample.type);
    if (!outcomes) { outcomes = {proxy:[],direct:[]}; record.outcomes.set(sample.type,outcomes); }
    const list = outcomes[sample.route];
    list.push({at:now,success:sample.result === 'success'});
    if (list.length > MAX_SAMPLES) list.shift();
  }
  function route(host, context, now) {
    if (!activate(context, now) || !hostValid(host)) return 'proxy';
    const record = records.get(host);
    if (!record) return 'proxy';
    clean(record, now);
    return record.route;
  }
  function observe(sample, context, now) {
    if (!activate(context, now) || !sample || !hostValid(sample.host) || !TYPES.has(sample.type) ||
        !['proxy', 'direct'].includes(sample.route) || sample.stable !== true ||
        sample.redirected !== false || sample.fromCache !== false || !['success', 'failure'].includes(sample.result) ||
        (sample.result === 'success' && (!Number.isFinite(sample.durationMs) || sample.durationMs <= 0 || sample.durationMs > 30000 || sizeBucket(sample.bytes) === null))) return false;
    let record = records.get(sample.host);
    if (!record) {
      if (sample.route !== 'proxy') return false;
      if (records.size >= LIMIT) {
        // Reclaim the least recently observed proxy record, but never forget an
        // active cooldown or a live direct decision to admit a new domain.
        let victim = null;
        for (const [host, candidate] of records) {
          clean(candidate, now);
          if (candidate.route === 'direct' || candidate.cooldownUntil > now) continue;
          if (!victim || candidate.lastObservedAt < victim.at) victim = {host, at:candidate.lastObservedAt};
        }
        if (!victim) return false;
        records.delete(victim.host);
      }
      record = { route:'proxy', trial:false, createdAt:0, expiresAt:0, lastTrialAt:null, cooldownUntil:0, trialCount:0, lastObservedAt:now, groups:new Map(), outcomes:new Map() };
      records.set(sample.host, record);
    }
    clean(record, now);
    if (sample.route !== record.route) return false;
    if (sample.result === 'failure') {
      record.lastObservedAt = now;
      recordOutcome(record, sample, now);
      if (sample.route === 'direct') {
        setRoute(record, 'proxy', now);
        record.cooldownUntil = now + COOLDOWN_MS;
        record.trialCount = 0;
        record.groups.clear();
      }
      return true;
    }
    // Rough size buckets prevent e.g. tiny icons being compared with multi-MB
    // images, while storing neither URL nor raw response headers. Same bucket
    // still does not prove two resources have equal server processing time.
    const key = `${sample.type}:${sizeBucket(sample.bytes)}`;
    let group = record.groups.get(key);
    if (!group) {
      if (record.groups.size >= MAX_GROUPS) return false;
      group = {proxy:[], direct:[]}; record.groups.set(key, group);
    }
    record.lastObservedAt = now;
    recordOutcome(record, sample, now);
    group[sample.route].push({at:now, ms:sample.durationMs});
    if (group[sample.route].length > MAX_SAMPLES) group[sample.route].shift();
    if (sample.route === 'proxy') rebaseFasterProxy(record, group, sample.type, now);
    if (sample.route === 'direct' && record.trial) {
      // Each trial consumes at most one observation, then returns to proxy so
      // neither route is stuck on a brief experiment indefinitely.
      setRoute(record, 'proxy', now);
      if (keepDirect(record, context)) {
        setRoute(record, 'direct', now);
        record.trialCount = 0;
      } else if (record.trialCount >= MIN_SAMPLES) {
        // Do not keep disturbing traffic when direct is slower or samples from
        // comparable resource types have not materialised.
        record.cooldownUntil = now + COOLDOWN_MS;
        record.trialCount = 0;
      }
    } else if (sample.route === 'direct' && !record.measured &&
        (regressed(group, now) || !keepDirect(record, context))) {
      // The trial winner may stop being faster as more samples arrive.
      setRoute(record, 'proxy', now);
      record.cooldownUntil = now + COOLDOWN_MS;
    }
    return true;
  }
  function startTrial(host, context, now, trigger) {
    if (!activate(context, now) || !hostValid(host)) return false;
    const record = records.get(host);
    if (!record) return false;
    clean(record, now);
    if (record.route !== 'proxy' || record.cooldownUntil > now ||
        (record.lastTrialAt !== null && now - record.lastTrialAt < trialIntervalMs) ||
        !trialEvidence(record, context, now, trigger)) return false;
    if (record.trialCount === 0) resetDirectEvidence(record);
    setRoute(record, 'direct', now, {trial:true});
    record.lastTrialAt = now;
    record.trialCount++;
    return true;
  }
  // A trial normally needs three successful proxy samples first. A host whose
  // proxy path keeps failing can never gather them, so it stays on the proxy
  // forever with timing-out pages. When - and only when - the user separately
  // confirms the 'proxyFailureTrialConsent' risk option, recorded proxy
  // failures are enough evidence to start a trial; the trial samples then feed
  // the unchanged decision flow. A failure alone never changes a route.
  function trialEvidence(record, context, now, trigger) {
    // The live observer identifies the triggering group. Offline simulations
    // can request a trial without a trigger, but never pool unrelated groups.
    if (trigger) {
      if (trigger.result === 'success') {
        const group = record.groups.get(`${trigger.type}:${sizeBucket(trigger.bytes)}`);
        return group?.proxy.length >= MIN_SAMPLES;
      }
      const outcomes = record.outcomes.get(trigger.type);
      return trigger.result === 'failure' && context?.proxyFailureTrialConsent === true &&
        outcomes && repeatedFailure(outcomes.proxy, now);
    }
    for (const group of record.groups.values()) if (group.proxy.length >= MIN_SAMPLES) return true;
    if (context?.proxyFailureTrialConsent !== true) return false;
    for (const outcomes of record.outcomes.values()) if (repeatedFailure(outcomes.proxy, now)) return true;
    return false;
  }
  // A completed but unusable trial (cache, no size, etc.) is not
  // evidence about either route. End it conservatively rather than leave the
  // host on a trial until the PAC deadline. No request is retried.
  function abandonTrial(host, context, now) {
    if (!activate(context, now) || !hostValid(host)) return false;
    const record = records.get(host);
    if (!record) return false;
    clean(record, now);
    if (record.route !== 'direct' || !record.trial) return false;
    setRoute(record, 'proxy', now);
    record.cooldownUntil = now + COOLDOWN_MS; record.trialCount = 0;
    return true;
  }
  // A user can explicitly adopt a fresh manual comparison for this domain.
  // Direct expires in one hour and any observed direct failure cancels it;
  // neither the choice nor its direct route is revived after worker restart.
  function setMeasuredRoute(host,choice,context,now) {
    if(!activate(context,now) || !hostValid(host) || !['proxy','direct'].includes(choice))return false;
    let record=records.get(host);
    if(!record){
      if(records.size>=LIMIT)return false;
      record={lastTrialAt:null,lastObservedAt:now,groups:new Map(),outcomes:new Map()};records.set(host,record);
    }
    setRoute(record, choice, now, {measured:choice==='direct'});
    record.cooldownUntil=choice==='proxy'?now+COOLDOWN_MS:0;record.trialCount=0;
    record.lastObservedAt=now;record.groups.clear();record.outcomes.clear();
    return true;
  }
  function directSnapshot(context, now) {
    if (!activate(context, now)) return [];
    // Immutable identity lets the runtime skip PAC generation for samples
    // unrelated to routing. Always recheck consent, epoch and clock first.
    if (snapshot && now < nextExpiry) return snapshot;
    const entries = [];
    nextExpiry = Infinity;
    for (const [host, record] of records) {
      if (record.route !== 'direct') continue;
      if (now >= record.expiresAt) { clean(record, now); continue; }
      entries.push(Object.freeze({host, createdAt:record.createdAt, expiresAt:record.expiresAt}));
      nextExpiry = Math.min(nextExpiry, record.expiresAt);
    }
    snapshot = Object.freeze(entries.sort((a,b) => a.host.localeCompare(b.host)));
    return snapshot;
  }
  // Aggregate only: no hostnames, resource types, sizes or individual timings
  // leave the policy. The best group is not representative of all browsing.
  // stuckDomains counts hosts with proxy failures but no *currently retained*
  // comparable proxy successes. Old groups may have been cleared on failure;
  // opt-in failure trials can still be attempted after thresholds/cooldown.
  // This is not proof that a page failed or that a host never succeeded.
  function summary(context, now) {
    const result={domains:0,proxySamples:0,directSamples:0,trials:0,decisions:0,cooldowns:0,stuckDomains:0,comparisonGroups:{total:0,directLower:0,proxyLower:0,similar:0}};
    if (!activate(context,now)) return result;
    let best=null;
    for (const record of records.values()) {
      clean(record,now); result.domains++;
      const { failing, slow } = resourceSignals(record, now);
      if (failing || slow) {
        result.resources ??= { failingDomains:0, slowDomains:0 };
        if (failing) result.resources.failingDomains++;
        if (slow) result.resources.slowDomains++;
      }
      if (record.route==='direct') {
        if (record.trial) result.trials++; else result.decisions++;
      } else if (record.cooldownUntil>now) result.cooldowns++;
      if (record.route==='proxy' && ![...record.groups.values()].some(g=>g.proxy.length>0) &&
          [...record.outcomes.values()].some(o=>o.proxy.some(s=>!s.success))) result.stuckDomains++;
      for (const group of record.groups.values()) {
        // Descriptive counts of groups with enough success-only samples. These
        // are not independent same-resource pairs, route proof, reliability,
        // or a causal score. A host may contribute more than one group.
        if(group.proxy.length>=MIN_SAMPLES && group.direct.length>=MIN_SAMPLES){
          const p=median(group.proxy.map(s=>s.ms)),d=median(group.direct.map(s=>s.ms));
          result.comparisonGroups.total++;
          if(p-d>=100 && d<=p*0.8) result.comparisonGroups.directLower++;
          else if(d-p>=100 && p<=d*0.8) result.comparisonGroups.proxyLower++;
          else result.comparisonGroups.similar++;
        }
        const proxySamples=Math.min(MIN_SAMPLES,group.proxy.length);
        const directSamples=Math.min(MIN_SAMPLES,group.direct.length);
        if (proxySamples>result.proxySamples || (proxySamples===result.proxySamples && directSamples>result.directSamples)) {
          result.proxySamples=proxySamples;result.directSamples=directSamples;best=group;
        }
      }
    }
    // Success-only request durations, for exactly the displayed group; no
    // comparison before both sides have at least MIN_SAMPLES. These are not
    // page-load timings or proof that the presumed routes were actually used.
    if(best && best.proxy.length>=MIN_SAMPLES && best.direct.length>=MIN_SAMPLES) {
      result.timing={proxyCount:best.proxy.length,directCount:best.direct.length,
        proxyMedianMs:Math.round(median(best.proxy.map(s=>s.ms))),
        directMedianMs:Math.round(median(best.direct.map(s=>s.ms)))};
    }
    return result;
  }
  /** Minimal, bounded learned statistics only; never includes URLs or PAC. */
  function exportLearning(context, now) {
    if (!activate(context,now)) return null;
    const domains=[];
    for(const [host,record] of records) {
      clean(record,now);
      domains.push({host,wasDirect:record.route==='direct',lastObservedAt:record.lastObservedAt,
        lastTrialAt:record.lastTrialAt,cooldownUntil:record.cooldownUntil,trialCount:record.trialCount,
        groups:[...record.groups].map(([key,g])=>({key,proxy:g.proxy.map(x=>({...x})),direct:g.direct.map(x=>({...x}))})),
        outcomes:[...record.outcomes].map(([type,o])=>({type,proxy:o.proxy.map(x=>({...x})),direct:o.direct.map(x=>({...x}))}))});
    }
    return {version:1,savedAt:now,domains};
  }
  /**
   * Validate fully before changing policy. Loaded evidence is historical, not a
   * route: every host restarts on proxy. If the saved state was direct, discard
   * its direct samples and cool down instead of reviving that decision. Old or
   * lost samples and network changes still make historical evidence imperfect.
   */
  function importLearning(snapshot,context,now) {
    if(!timeValid(now) || !permitted(context) || !snapshot || snapshot.version!==1 ||
        !timeValid(snapshot.savedAt) || now<snapshot.savedAt || now-snapshot.savedAt>=SAMPLE_AGE_MS ||
        !Array.isArray(snapshot.domains) || snapshot.domains.length>LIMIT) return false;
    const draft=new Map();
    const validAt=at=>Number.isSafeInteger(at) && at>=0 && at<=snapshot.savedAt;
    const list=(a,kind)=>{
      if(!Array.isArray(a) || a.length>MAX_SAMPLES)throw new Error('invalid samples');
      return a.map(x=>{
        if(!x || !validAt(x.at))throw new Error('invalid sample time');
        if(kind==='timing') {
          if(!Number.isFinite(x.ms) || x.ms<=0 || x.ms>30000)throw new Error('invalid timing');
          return {at:x.at,ms:x.ms};
        }
        if(typeof x.success!=='boolean')throw new Error('invalid outcome');
        return {at:x.at,success:x.success};
      });
    };
    try {
      for(const x of snapshot.domains) {
        if(!x || !hostValid(x.host) || draft.has(x.host) || typeof x.wasDirect!=='boolean' || !validAt(x.lastObservedAt) ||
            (x.lastTrialAt!==null && !validAt(x.lastTrialAt)) || !Number.isSafeInteger(x.cooldownUntil) || x.cooldownUntil<0 || x.cooldownUntil>snapshot.savedAt+COOLDOWN_MS ||
            !Number.isInteger(x.trialCount) || x.trialCount<0 || x.trialCount>MIN_SAMPLES ||
            !Array.isArray(x.groups) || x.groups.length>MAX_GROUPS || !Array.isArray(x.outcomes) || x.outcomes.length>TYPES.size) throw new Error('invalid domain');
        const record={route:'proxy',trial:false,createdAt:0,expiresAt:0,lastTrialAt:x.lastTrialAt,
          cooldownUntil:x.wasDirect?now+COOLDOWN_MS:x.cooldownUntil,trialCount:x.wasDirect?0:x.trialCount,
          lastObservedAt:x.lastObservedAt,groups:new Map(),outcomes:new Map()};
        for(const g of x.groups) {
          if(!g || typeof g.key!=='string' || record.groups.has(g.key))throw new Error('invalid group');
          const match=/^([a-z_]+):([0-9]{1,2})$/.exec(g.key);
          if(!match || !TYPES.has(match[1]) || Number(match[2])>25 || String(Number(match[2]))!==match[2])throw new Error('invalid group key');
          const proxy=list(g.proxy,'timing'),direct=list(g.direct,'timing');
          record.groups.set(g.key,{proxy,direct:x.wasDirect?[]:direct});
        }
        for(const o of x.outcomes) {
          if(!o || !TYPES.has(o.type) || record.outcomes.has(o.type))throw new Error('invalid outcome type');
          const proxy=list(o.proxy,'outcome'),direct=list(o.direct,'outcome');
          record.outcomes.set(o.type,{proxy,direct:x.wasDirect?[]:direct});
        }
        clean(record,now);draft.set(x.host,record);
      }
    } catch {return false;}
    clearRecords();for(const [host,record] of draft)records.set(host,record);
    epoch=context.epoch;lastTime=now;return true;
  }
  return { route, observe, startTrial, abandonTrial, setMeasuredRoute, directSnapshot, summary, exportLearning, importLearning, get size() { return records.size; } };
}

/**
 * Build the beta PAC without discarding the user's explicit domain rules.
 * Automatic routes are only considered for hosts that are not locked by those
 * rules; core.js applies force-proxy before direct bypass before this snapshot.
 */
export function buildSmartBetaPac(settings, lab, context, now) {
  return buildPacScript({ ...settings, mode:'proxy', failoverDirect:false,
    smartRoutingEnabled:permitted(context), smartRoutingConsent:permitted(context),
    smartDirectRoutes:lab.directSnapshot(context, now) });
}
