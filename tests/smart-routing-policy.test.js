import test from "node:test";
import assert from "node:assert/strict";
import {
  MEMORY_BYTE_LIMIT, MEMORY_LIMIT, QUARANTINE_MS, RECORD_TTL_MS, SAMPLE_INTERVAL_MS,
  emptyMemory, pruneMemory, recordDirectFailure, recordPair, recommendRoute
} from "../src/smart-routing-policy.js";

const start = 1_000_000;
const ctx = (now, extra = {}) => ({ now, epoch: "opaque-generation", simulationOnly: true, enabled: true, consent: true, ...extra });
const pair = (at, extra = {}) => ({ host: "img.example.com", at, directMs: 100, proxyMs: 400,
  comparable: true, directSucceeded: true, proxySucceeded: true, ...extra });
function learned() {
  let memory = emptyMemory("opaque-generation");
  for (let i = 0; i < 3; i++) {
    const t = start + i * SAMPLE_INTERVAL_MS;
    memory = recordPair(memory, pair(t), ctx(t));
  }
  return memory;
}

test("unknown domains and disabled or unconsented learning stay on proxy", () => {
  const memory = emptyMemory("opaque-generation");
  assert.equal(recommendRoute(memory, "img.example.com", ctx(start)), "proxy");
  assert.deepEqual(recordPair(memory, pair(start), ctx(start, { consent: false })), memory);
  assert.equal(recommendRoute(learned(), "img.example.com", ctx(start + 2 * SAMPLE_INTERVAL_MS, { enabled: false })), "proxy");
});

test("requires three separated comparable successes with a meaningful median improvement", () => {
  let memory = emptyMemory("opaque-generation");
  memory = recordPair(memory, pair(start), ctx(start));
  memory = recordPair(memory, pair(start + 1), ctx(start + 1));
  assert.equal(memory.records[0].samples.length, 1);
  memory = recordPair(memory, pair(start + SAMPLE_INTERVAL_MS, { proxySucceeded: false }), ctx(start + SAMPLE_INTERVAL_MS));
  assert.equal(memory.records[0].samples.length, 1);
  memory = recordPair(memory, pair(start + SAMPLE_INTERVAL_MS), ctx(start + SAMPLE_INTERVAL_MS));
  assert.equal(recommendRoute(memory, "img.example.com", ctx(start + SAMPLE_INTERVAL_MS)), "proxy");
  memory = recordPair(memory, pair(start + SAMPLE_INTERVAL_MS * 2), ctx(start + SAMPLE_INTERVAL_MS * 2));
  assert.equal(recommendRoute(memory, "img.example.com", ctx(start + SAMPLE_INTERVAL_MS * 2)), "direct");
});

test("similar speeds, non-comparable samples and small absolute changes do not result in direct", () => {
  for (const overrides of [{ directMs: 330, proxyMs: 400 }, { directMs: 30, proxyMs: 90 }, { comparable: false }]) {
    let memory = emptyMemory("opaque-generation");
    for (let i = 0; i < 3; i++) {
      const t = start + i * SAMPLE_INTERVAL_MS;
      memory = recordPair(memory, pair(t, overrides), ctx(t));
    }
    assert.equal(recommendRoute(memory, "img.example.com", ctx(start + 2 * SAMPLE_INTERVAL_MS)), "proxy");
  }
});

test("a direct connection failure revokes the recommendation and discards old evidence", () => {
  const now = start + 2 * SAMPLE_INTERVAL_MS;
  const quarantined = recordDirectFailure(learned(), "img.example.com", ctx(now));
  assert.equal(recommendRoute(quarantined, "img.example.com", ctx(now)), "proxy");
  assert.deepEqual(quarantined.records[0].samples, []);
  assert.equal(recordPair(quarantined, pair(now + 1), ctx(now + 1)).records[0].samples.length, 0);
  assert.equal(recommendRoute(quarantined, "img.example.com", ctx(now + QUARANTINE_MS + 1)), "proxy");
});

test("network generation changes and stale evidence fail closed", () => {
  const now = start + 2 * SAMPLE_INTERVAL_MS;
  const memory = learned();
  assert.equal(recommendRoute(memory, "img.example.com", ctx(now, { epoch: "new-network" })), "proxy");
  assert.deepEqual(pruneMemory(memory, ctx(now + RECORD_TTL_MS + 1)).records, []);
  assert.equal(recommendRoute(memory, "img.example.com", ctx(now + 24 * 60 * 60 * 1000 + 1)), "proxy");
});

test("local names, IP literals and invalid domain input cannot be learned", () => {
  const memory = emptyMemory("opaque-generation");
  for (const host of ["localhost", "server.local", "private.internal", "127.0.0.1", "192.168.1.1", "[::1]", "https://example.com/path"]) {
    assert.deepEqual(recordPair(memory, pair(start, { host }), ctx(start)), memory, host);
  }
});

test("memory is bounded by count and UTF-8 byte budget and strips unknown fields", () => {
  const records = Array.from({ length: MEMORY_LIMIT + 150 }, (_, i) => ({
    host: `host${i}.example.com`, lastUsedAt: start - i, quarantineUntil: 0,
    samples: [], url: "https://private.example/path?secret=yes"
  }));
  const result = pruneMemory({ version: 1, epoch: "opaque-generation", records }, ctx(start));
  assert.equal(result.records.length, MEMORY_LIMIT);
  assert.ok(new TextEncoder().encode(JSON.stringify(result)).length <= MEMORY_BYTE_LIMIT);
  assert.equal("url" in result.records[0], false);
  assert.equal(result.records[0].host, "host0.example.com");
});

test("older samples and oversized or invalid input are ignored", () => {
  const memory = emptyMemory("opaque-generation");
  for (const bad of [{ at: start - 1 }, { directMs: -1 }, { proxyMs: 30001 }, { directMs: NaN }]) {
    assert.deepEqual(recordPair(memory, pair(start, bad), ctx(start)), memory);
  }
});


test("duplicate or tightly spaced stored samples cannot manufacture confidence", () => {
  const memory = { version: 1, epoch: "opaque-generation", records: [{
    host: "img.example.com", lastUsedAt: start, quarantineUntil: 0,
    samples: Array.from({ length: 3 }, () => ({ at: start, directMs: 100, proxyMs: 400 }))
  }] };
  assert.equal(recommendRoute(memory, "img.example.com", ctx(start)), "proxy");
  assert.equal(pruneMemory(memory, ctx(start)).records[0].samples.length, 1);
});

test("the byte budget evicts older records even if count is within the cap", () => {
  const records = Array.from({ length: MEMORY_LIMIT }, (_, i) => ({
    host: `${"x".repeat(63)}.${"y".repeat(63)}.${"z".repeat(63)}.a${i}.example`,
    lastUsedAt: start, quarantineUntil: 0,
    samples: Array.from({ length: 8 }, (_, n) => ({ at: start - n * SAMPLE_INTERVAL_MS, directMs: 123.456, proxyMs: 456.789 }))
  }));
  const result = pruneMemory({ version: 1, epoch: "opaque-generation", records }, ctx(start));
  assert.ok(new TextEncoder().encode(JSON.stringify(result)).length <= MEMORY_BYTE_LIMIT);
  assert.ok(result.records.length < MEMORY_LIMIT);
  assert.ok(result.records.length > 0);
});

test("batch observations are bounded, deduplicated and equivalent to separate writes", async () => {
  const { recordPairs, MAX_PAIR_BATCH } = await import("../src/smart-routing-policy.js");
  const original = emptyMemory("opaque-generation");
  const input = [pair(start, { host: "a.example.com" }), pair(start, { host: "b.example.com" }),
    pair(start, { host: "a.example.com", directMs: 20 }), pair(start, { host: "localhost" })];
  const snapshot = structuredClone(original);
  const batch = recordPairs(original, input, ctx(start));
  let separate = original;
  for (const sample of input) separate = recordPair(separate, sample, ctx(start));
  assert.deepEqual(batch, separate);
  assert.deepEqual(original, snapshot, "the source memory is not mutated");
  assert.equal(batch.records.find((x) => x.host === "a.example.com").samples[0].directMs, 100);
  assert.deepEqual(recordPairs(original, input, ctx(start, { consent: false })), original);
  assert.throws(() => recordPairs(original, Array(MAX_PAIR_BATCH + 1).fill(input[0]), ctx(start)), /batch/);
});

test("batching keeps the 2000-entry and byte budgets", async () => {
  const { recordPairs, MAX_PAIR_BATCH } = await import("../src/smart-routing-policy.js");
  const records = Array.from({ length: MEMORY_LIMIT }, (_, i) => ({
    host: `old${i}.example.com`, lastUsedAt: start - 1, quarantineUntil: 0, samples: []
  }));
  const before = { version: 1, epoch: "opaque-generation", records };
  const batch = Array.from({ length: MAX_PAIR_BATCH }, (_, i) => pair(start, { host: `new${i}.example.com` }));
  const after = recordPairs(before, batch, ctx(start));
  assert.equal(after.records.length, MEMORY_LIMIT);
  assert.ok(new TextEncoder().encode(JSON.stringify(after)).length <= MEMORY_BYTE_LIMIT);
  assert.equal(after.records.filter((entry) => entry.host.startsWith("new")).length, MAX_PAIR_BATCH);
  assert.equal(before.records.length, MEMORY_LIMIT);
});

test("a failure cooldown survives capacity pressure from new observations", async () => {
  const { recordPairs, MAX_PAIR_BATCH } = await import("../src/smart-routing-policy.js");
  const now = start + 2 * SAMPLE_INTERVAL_MS;
  const cooled = recordDirectFailure(learned(), "img.example.com", ctx(now));
  const old = Array.from({ length: MEMORY_LIMIT - 1 }, (_, i) => ({
    host: `old${i}.example.com`, lastUsedAt: now + 1, quarantineUntil: 0, samples: []
  }));
  const input = { ...cooled, records: [...old, ...cooled.records] };
  const nextTime = now + 2;
  const incoming = Array.from({ length: MAX_PAIR_BATCH }, (_, i) => pair(nextTime, { host: `new${i}.example.com` }));
  const result = recordPairs(input, incoming, ctx(nextTime));
  assert.equal(result.records.length, MEMORY_LIMIT);
  const protectedRecord = result.records.find((record) => record.host === "img.example.com");
  assert.equal(protectedRecord?.quarantineUntil, now + QUARANTINE_MS);
  const retried = recordPair(result, pair(nextTime + 1), ctx(nextTime + 1));
  assert.deepEqual(retried.records.find((record) => record.host === "img.example.com").samples, []);
  assert.equal(recommendRoute(retried, "img.example.com", ctx(nextTime + 1)), "proxy");
});

test("ambiguous duplicate stored hosts always quarantine, independent of record order", () => {
  const now = start + 2 * SAMPLE_INTERVAL_MS;
  const good = learned().records[0];
  const bad = { ...good, quarantineUntil: now + QUARANTINE_MS, samples: [] };
  for (const records of [[good, bad], [bad, good], [{ ...good, lastUsedAt: "bad" }, good]]) {
    const memory = { version: 1, epoch: "opaque-generation", records };
    const result = pruneMemory(memory, ctx(now));
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].quarantineUntil, now + QUARANTINE_MS);
    assert.deepEqual(result.records[0].samples, []);
    assert.equal(recommendRoute(memory, "img.example.com", ctx(now)), "proxy");
  }
});

test("corrupt cooldowns and oversized sample arrays cannot reactivate a direct route", () => {
  const now = start + 2 * SAMPLE_INTERVAL_MS;
  const valid = learned().records[0];
  for (const patch of [{ quarantineUntil: "invalid" }, { quarantineUntil: -1 },
    { samples: null }, { samples: Array(100_000).fill(valid.samples[0]) }]) {
    const memory = { version: 1, epoch: "opaque-generation", records: [{ ...valid, ...patch }] };
    const result = pruneMemory(memory, ctx(now));
    assert.equal(result.records[0].quarantineUntil, now + QUARANTINE_MS);
    assert.deepEqual(result.records[0].samples, []);
    assert.equal(recommendRoute(memory, "img.example.com", ctx(now)), "proxy");
  }
});

test("unsafe timestamp arithmetic is rejected instead of losing a cooldown", () => {
  assert.throws(() => pruneMemory(learned(), ctx(Number.MAX_SAFE_INTEGER)), /context/);
  assert.throws(() => recordDirectFailure(learned(), "img.example.com", ctx(Number.MAX_SAFE_INTEGER)), /context/);
});

test("oversized corrupt memory suspends learning without scanning or losing cooldown safety", async () => {
  const { MAX_MEMORY_INPUT_RECORDS, recommendedDirectHosts } = await import("../src/smart-routing-policy.js");
  const records = new Array(MAX_MEMORY_INPUT_RECORDS + 1);
  Object.defineProperty(records, 0, { get() { throw new Error("must not inspect oversized records"); } });
  const memory = { version: 1, epoch: "opaque-generation", records };
  const suspended = pruneMemory(memory, ctx(start));
  assert.equal(suspended.suspendedUntil, start + QUARANTINE_MS);
  assert.deepEqual(suspended.records, []);
  assert.deepEqual(recommendedDirectHosts(suspended, ctx(start)), []);
  assert.deepEqual(recordPair(suspended, pair(start + 1), ctx(start + 1)), suspended);
  const after = recordPair(suspended, pair(start + QUARANTINE_MS), ctx(start + QUARANTINE_MS));
  assert.equal(after.records.length, 1);
  assert.equal(after.records[0].samples.length, 1);
  assert.equal(recommendRoute(after, "img.example.com", ctx(start + QUARANTINE_MS)), "proxy");
});

test("invalid suspended-until state fails closed rather than enabling learning", () => {
  const bad = { ...emptyMemory("opaque-generation"), suspendedUntil: "corrupt" };
  const cleaned = recordPair(bad, pair(start), ctx(start));
  assert.deepEqual(cleaned.records, []);
  assert.equal(cleaned.suspendedUntil, start + QUARANTINE_MS);
});

test("cooldowns exceeding storage capacity suspend all learning", () => {
  const records = Array.from({ length: MEMORY_LIMIT + 1 }, (_, i) => ({
    host: `failed${i}.example.com`, lastUsedAt: start, quarantineUntil: start + QUARANTINE_MS, samples: []
  }));
  const result = pruneMemory({ version: 1, epoch: "opaque-generation", records }, ctx(start));
  assert.deepEqual(result.records, []);
  assert.equal(result.suspendedUntil, start + QUARANTINE_MS);
  assert.deepEqual(recordPair(result, pair(start + 1), ctx(start + 1)), result);
});

test("damaged or future last-used timestamps retain a conservative cooldown", () => {
  const now = start + 2 * SAMPLE_INTERVAL_MS;
  const good = learned().records[0];
  for (const lastUsedAt of [null, "bad", -1, now + 1]) {
    const memory = { version: 1, epoch: "opaque-generation", records: [{ ...good, lastUsedAt }] };
    const result = recordPair(memory, pair(now), ctx(now));
    assert.equal(result.records[0].quarantineUntil, now + QUARANTINE_MS);
    assert.deepEqual(result.records[0].samples, []);
    assert.equal(recommendRoute(result, good.host, ctx(now)), "proxy");
  }
});

test("stale inconsistent records cannot discard unexpired or invalid cooldowns", () => {
  const now = start + RECORD_TTL_MS + 1;
  for (const quarantineUntil of [now + 1, "bad"]) {
    const memory = { version: 1, epoch: "opaque-generation", records: [{
      host: "img.example.com", lastUsedAt: start, quarantineUntil, samples: []
    }] };
    const result = recordPair(memory, pair(now), ctx(now));
    assert.equal(result.records[0].quarantineUntil, now + QUARANTINE_MS);
    assert.deepEqual(result.records[0].samples, []);
  }
  const expired = { version: 1, epoch: "opaque-generation", records: [{
    host: "img.example.com", lastUsedAt: start, quarantineUntil: 0, samples: []
  }] };
  assert.equal(recordPair(expired, pair(now), ctx(now)).records[0].samples.length, 1);
});


test("unverified observations cannot produce automatic direct routes outside simulation", async () => {
  const { buildSmartDirectSnapshot, recommendedDirectHosts } = await import("../src/smart-routing-policy.js");
  const now = start + 2 * SAMPLE_INTERVAL_MS;
  const memory = learned();
  for (const marker of [undefined, false, "true", 1]) {
    const context = ctx(now, { simulationOnly: marker });
    assert.equal(recommendRoute(memory, "img.example.com", context), "proxy");
    assert.deepEqual(recommendedDirectHosts(memory, context), []);
    assert.deepEqual(buildSmartDirectSnapshot(memory, context), []);
    assert.deepEqual(recordPair(emptyMemory(context.epoch), pair(now), context), emptyMemory(context.epoch));
  }
});
