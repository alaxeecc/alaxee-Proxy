/**
 * Experimental, side-effect-free decision model. Not wired into the extension.
 * All learning and recommendations require simulationOnly: true. This marker
 * is a guard against accidental production wiring, not evidence or consent.
 * This module cannot establish whether real samples are safe or comparable.
 */
import { isLocalHost, normalizeHostname } from "./core.js";

export const MEMORY_LIMIT = 2000;
export const MEMORY_BYTE_LIMIT = 1_000_000;
export const RECORD_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SAMPLE_TTL_MS = 24 * 60 * 60 * 1000;
export const QUARANTINE_MS = 60 * 60 * 1000;
export const SAMPLE_INTERVAL_MS = 60 * 1000;
export const MAX_PAIR_BATCH = 128;
// A persisted record set this large cannot be produced by normal writes. Do
// not scan arbitrary/corrupt input or silently forget a failure cooldown.
export const MAX_MEMORY_INPUT_RECORDS = MEMORY_LIMIT * 2;
const MAX_SAMPLES = 8;
const MIN_SAMPLES = 3;

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function safeHost(input) {
  // Refuse oversized or non-string input before URL/IDNA normalisation.
  if (typeof input !== "string" || input.length > 253) return null;
  let host;
  try { host = normalizeHostname(input); } catch { return null; }
  if (isLocalHost(host) || host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
      /(?:^|\.)(?:localhost|local|internal|lan)$/.test(host)) return null;
  return host;
}

function validEpoch(epoch) {
  return typeof epoch === "string" && epoch.length > 0 && epoch.length <= 128;
}

export function emptyMemory(epoch) {
  if (!validEpoch(epoch)) throw new Error("invalid network epoch");
  return { version: 1, epoch, records: [] };
}

/**
 * Delete obsolete records and keep the most recently used within both limits.
 * `epoch` is an opaque locally generated network/config generation, never a
 * raw SSID. The caller must advance it when it knows the context has changed.
 */
export function pruneMemory(memory, { epoch, now }) {
  // Reserve headroom for TTL and quarantine arithmetic; overflow must not
  // silently erase a cooldown or make an invalid direct snapshot.
  if (!validEpoch(epoch) || !validTime(now) || now > Number.MAX_SAFE_INTEGER - RECORD_TTL_MS) throw new Error("invalid policy context");
  if (memory?.version !== 1 || memory?.epoch !== epoch || !Array.isArray(memory.records)) return emptyMemory(epoch);
  const suspended = () => ({ ...emptyMemory(epoch), suspendedUntil: now + QUARANTINE_MS });
  if (memory.suspendedUntil !== undefined) {
    if (!validTime(memory.suspendedUntil)) return suspended();
    if (memory.suspendedUntil > now) return { ...emptyMemory(epoch),
      suspendedUntil: Math.min(memory.suspendedUntil, now + QUARANTINE_MS) };
  }
  if (memory.records.length > MAX_MEMORY_INPUT_RECORDS) return suspended();
  const seen = new Set();
  const duplicateHosts = new Set();
  const records = [];
  for (const record of memory.records) {
    const host = safeHost(record?.host);
    if (!host || host !== record.host) continue;
    if (seen.has(host)) { duplicateHosts.add(host); continue; }
    seen.add(host);
    // A damaged or future last-used value must not silently discard an active
    // cooldown. Replacing it with a tombstone also protects against relearning
    // immediately after wall-clock rollback or partial storage corruption.
    if (!validTime(record.lastUsedAt) || record.lastUsedAt > now) {
      records.push({ host, lastUsedAt: now, quarantineUntil: now + QUARANTINE_MS, samples: [] });
      continue;
    }
    if (now - record.lastUsedAt > RECORD_TTL_MS) {
      // An inconsistent stale record can still carry an active (or damaged)
      // cooldown; do not evict it as though it were an ordinary expired record.
      if (!validTime(record.quarantineUntil) || record.quarantineUntil > now) {
        records.push({ host, lastUsedAt: now, quarantineUntil: now + QUARANTINE_MS, samples: [] });
      }
      continue;
    }
    const malformed = !validTime(record.quarantineUntil) || !Array.isArray(record.samples) || record.samples.length > MAX_SAMPLES;
    const sortedSamples = (!malformed ? record.samples : [])
      .filter((sample) => validTime(sample?.at) && sample.at <= now && now - sample.at <= SAMPLE_TTL_MS &&
        Number.isFinite(sample.directMs) && sample.directMs > 0 && sample.directMs <= 30000 &&
        Number.isFinite(sample.proxyMs) && sample.proxyMs > 0 && sample.proxyMs <= 30000)
      .sort((a, b) => a.at - b.at)
      .map(({ at, directMs, proxyMs }) => ({ at, directMs, proxyMs }));
    const samples = [];
    for (const sample of sortedSamples) {
      if (!samples.length || sample.at - samples.at(-1).at >= SAMPLE_INTERVAL_MS) samples.push(sample);
    }
    const quarantineUntil = malformed ? now + QUARANTINE_MS : record.quarantineUntil > now
      ? Math.min(record.quarantineUntil, now + QUARANTINE_MS) : 0;
    records.push({ host, lastUsedAt: record.lastUsedAt, quarantineUntil,
      samples: quarantineUntil ? [] : samples.slice(-MAX_SAMPLES) });
  }
  // Multiple records for a host are ambiguous. Never let the first record's
  // direct samples hide a later cooldown, regardless of input ordering.
  if (duplicateHosts.size) {
    const index = new Map(records.map((record, i) => [record.host, i]));
    for (const host of duplicateHosts) {
      const value = { host, lastUsedAt: now, quarantineUntil: now + QUARANTINE_MS, samples: [] };
      if (index.has(host)) records[index.get(host)] = value;
      else records.push(value);
    }
  }
  // Protect active cooldowns from eviction by newly observed hosts. Otherwise
  // capacity pressure could relearn a failed host in minutes instead of an hour.
  records.sort((a, b) => Number(b.quarantineUntil > now) - Number(a.quarantineUntil > now) ||
    b.lastUsedAt - a.lastUsedAt || a.host.localeCompare(b.host));
  const candidates = records.slice(0, MEMORY_LIMIT);
  // JSON byte cost is monotonic as records are added; binary search avoids an
  // expensive repeated serialisation for every eviction on a full store.
  const bytes = (list) => new TextEncoder().encode(JSON.stringify({ version: 1, epoch, records: list })).length;
  let low = 0;
  let high = candidates.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(candidates.slice(0, mid)) <= MEMORY_BYTE_LIMIT) low = mid;
    else high = mid - 1;
  }
  // If even one active cooldown would be dropped, suppress all learning for
  // a full cooldown period instead of silently allowing early relearning.
  const activeCooldowns = records.filter((record) => record.quarantineUntil > now).length;
  if (activeCooldowns > low) return suspended();
  return { version: 1, epoch, records: candidates.slice(0, low) };
}

/**
 * Batch safe, comparable pairs at one observation time. This normalises and
 * serialises the bounded memory twice per batch, not twice for each domain.
 * The caller must validate consent and the evidence source before ingestion.
 */
export function recordPairs(memory, samples, context) {
  if (!Array.isArray(samples) || samples.length > MAX_PAIR_BATCH) throw new Error("invalid observation batch");
  const cleaned = pruneMemory(memory, context);
  if (context.simulationOnly !== true || context.enabled !== true || context.consent !== true || !samples.length || cleaned.suspendedUntil > context.now) return cleaned;
  const records = new Map(cleaned.records.map((record) => [record.host, record]));
  let changed = false;
  for (const sample of samples) {
    const host = safeHost(sample?.host);
    if (!host || sample?.comparable !== true || sample.directSucceeded !== true || sample.proxySucceeded !== true ||
        !validTime(sample.at) || sample.at !== context.now || !Number.isFinite(sample.directMs) ||
        sample.directMs <= 0 || sample.directMs > 30000 || !Number.isFinite(sample.proxyMs) ||
        sample.proxyMs <= 0 || sample.proxyMs > 30000) continue;
    const existing = records.get(host);
    if (existing?.quarantineUntil > context.now) continue;
    const last = existing?.samples.at(-1);
    if (last && sample.at - last.at < SAMPLE_INTERVAL_MS) continue;
    records.set(host, { host, lastUsedAt: context.now, quarantineUntil: 0,
      samples: [...(existing?.samples ?? []), { at: sample.at, directMs: sample.directMs, proxyMs: sample.proxyMs }].slice(-MAX_SAMPLES) });
    changed = true;
  }
  return changed ? pruneMemory({ ...cleaned, records: [...records.values()] }, context) : cleaned;
}

/** Add one comparable pair. Invalid, failed, repeated or unconsented samples are ignored. */
export function recordPair(memory, sample, context) {
  return recordPairs(memory, [sample], context);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function isDirectCandidate(record, now) {
  if (!record || record.quarantineUntil > now || record.samples.length < MIN_SAMPLES) return false;
  const direct = median(record.samples.map((sample) => sample.directMs));
  const proxy = median(record.samples.map((sample) => sample.proxyMs));
  // Require both a relative and absolute gain to prevent churn over noise.
  return direct <= proxy * 0.8 && proxy - direct >= 100;
}

/** Returns a recommendation only; it does not change PAC, traffic, or rules. */
export function recommendRoute(memory, hostInput, context) {
  const cleaned = pruneMemory(memory, context);
  const host = safeHost(hostInput);
  if (context.simulationOnly !== true || context.enabled !== true || context.consent !== true || !host) return "proxy";
  const record = cleaned.records.find((item) => item.host === host);
  return isDirectCandidate(record, context.now) ? "direct" : "proxy";
}

/** Generate a complete snapshot with only one prune/serialisation pass. */
export function recommendedDirectHosts(memory, context) {
  const cleaned = pruneMemory(memory, context);
  if (context.simulationOnly !== true || context.enabled !== true || context.consent !== true) return [];
  return cleaned.records.filter((record) => isDirectCandidate(record, context.now))
    .map((record) => record.host).sort();
}

/**
 * Build time-limited, exact-host PAC entries from the current model. This is a
 * pure snapshot: callers must not apply it unless they have separately verified
 * user consent, the evidence source and proxy-setting ownership.
 */
export function buildSmartDirectSnapshot(memory, context) {
  const cleaned = pruneMemory(memory, context);
  if (context.simulationOnly !== true || context.enabled !== true || context.consent !== true) return [];
  return cleaned.records.filter((record) => isDirectCandidate(record, context.now))
    .map((record) => ({
      host: record.host,
      createdAt: context.now,
      // A comparison ceases to be sufficient as soon as any sample is stale.
      expiresAt: Math.min(context.now + QUARANTINE_MS, record.samples[0].at + SAMPLE_TTL_MS)
    }))
    .filter((entry) => Number.isSafeInteger(entry.expiresAt) && entry.expiresAt > entry.createdAt)
    .sort((a, b) => a.host < b.host ? -1 : a.host > b.host ? 1 : 0);
}

/** A direct connection failure revokes the recommendation for future requests. */
export function recordDirectFailure(memory, hostInput, context) {
  const cleaned = pruneMemory(memory, context);
  const host = safeHost(hostInput);
  if (context.simulationOnly !== true || context.enabled !== true || context.consent !== true || !host) return cleaned;
  const existing = cleaned.records.find((record) => record.host === host);
  if (!existing) return cleaned;
  const next = { ...existing, lastUsedAt: context.now, quarantineUntil: context.now + QUARANTINE_MS, samples: [] };
  return pruneMemory({ ...cleaned, records: [next, ...cleaned.records.filter((record) => record.host !== host)] }, context);
}
