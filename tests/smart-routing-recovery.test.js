import test from "node:test";
import assert from "node:assert/strict";
import { buildChromeProxyConfig } from "../src/core.js";
import { buildSmartDirectSnapshot, emptyMemory, recordPair, SAMPLE_INTERVAL_MS } from "../src/smart-routing-policy.js";
import { planConservativeDemotion, planDirectFailure } from "../src/smart-routing-recovery.js";

const start = Date.now() - 3 * SAMPLE_INTERVAL_MS;
const ctx = (now, extra = {}) => ({ epoch: "test", now, simulationOnly: true, enabled: true, consent: true, permissionGranted: true, incognito: false, ...extra });
function fixture() {
  let memory = emptyMemory("test");
  for (let i = 0; i < 3; i++) {
    const now = start + i * SAMPLE_INTERVAL_MS;
    memory = recordPair(memory, { host: "img.example.com", at: now, directMs: 100, proxyMs: 400,
      comparable: true, directSucceeded: true, proxySucceeded: true }, ctx(now));
  }
  const now = start + 2 * SAMPLE_INTERVAL_MS;
  const context = ctx(now);
  const settings = { mode: "proxy", host: "127.0.0.1", port: "7890", scheme: "http", whitelist: [], blacklist: [],
    smartRoutingEnabled: true, smartRoutingConsent: true, smartDirectRoutes: buildSmartDirectSnapshot(memory, context) };
  const proxyState = { levelOfControl: "controlled_by_this_extension", value: buildChromeProxyConfig(settings) };
  const event = { url: "https://img.example.com/path?token=private", method: "GET", error: "net::ERR_TIMED_OUT" };
  event.evidence = { host: "img.example.com", epoch: context.epoch, startedAt: context.now, failedAt: context.now,
    enabled: true, consent: true, permissionGranted: true, incognito: false,
    redirectCoverageComplete: true, redirected: false, startProxyState: structuredClone(proxyState) };
  return { memory, settings, proxyState, event, context };
}
const find = (settings, now, host) => new Function("Date", `${buildChromeProxyConfig(settings).pacScript.data}\nreturn FindProxyForURL;`)({ now: () => now })(`https://${host}/`, host);

test("a synthetic qualifying failure plans a future-only proxy recovery without storing the URL", () => {
  const input = fixture();
  assert.equal(find(input.settings, input.context.now, "img.example.com"), "DIRECT");
  const result = planDirectFailure(input);
  assert.equal(result.changed, true);
  assert.equal(find(result.settings, input.context.now, "img.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(find(input.settings, input.context.now, "img.example.com"), "DIRECT", "the old config was not mutated");
  assert.ok(!JSON.stringify(result.memory).includes("token"));
  assert.ok(!JSON.stringify(result.memory).includes("/path"));
});

test("does nothing without explicit consent, observation permission, regular context, or owned proxy", () => {
  const input = fixture();
  for (const patch of [ { enabled: false }, { consent: false }, { permissionGranted: false }, { incognito: true }, { incognito: undefined } ]) {
    assert.equal(planDirectFailure({ ...input, context: { ...input.context, ...patch } }).changed, false);
  }
  assert.equal(planDirectFailure({ ...input, proxyState: { ...input.proxyState, levelOfControl: "controlled_by_other_extensions" } }).changed, false);
  assert.equal(planDirectFailure({ ...input, proxyState: { ...input.proxyState, value: { mode: "direct" } } }).changed, false);
});

test("does not modify manual domain rules or unrelated destinations", () => {
  for (const rules of [
    { whitelist: [{ host: "example.com", includeSubdomains: true }], blacklist: [] },
    { whitelist: [], blacklist: [{ host: "example.com", includeSubdomains: true }] }
  ]) {
    const input = fixture();
    input.settings = { ...input.settings, ...rules };
    input.proxyState.value = buildChromeProxyConfig(input.settings);
    assert.equal(planDirectFailure(input).changed, false);
  }
  const input = fixture();
  input.event.url = "https://other.example.com/";
  assert.equal(planDirectFailure(input).changed, false);
});

test("ignores aborted, HTTP-like, certificate and non-idempotent requests", () => {
  const input = fixture();
  for (const error of ["net::ERR_ABORTED", "net::ERR_BLOCKED_BY_CLIENT", "net::ERR_INTERNET_DISCONNECTED", "net::ERR_CERT_DATE_INVALID", "403", "net::ERR_FAILED"]) {
    assert.equal(planDirectFailure({ ...input, event: { ...input.event, error } }).changed, false, error);
  }
  assert.equal(planDirectFailure({ ...input, event: { ...input.event, method: "POST" } }).changed, false);
});

test("ignores expired entries, stale evidence and unknown network context", () => {
  const input = fixture();
  assert.equal(planDirectFailure({ ...input, context: { ...input.context, now: input.context.now + 2 * 60 * 60 * 1000 } }).changed, false);
  assert.equal(planDirectFailure({ ...input, context: { ...input.context, epoch: "another-network" } }).changed, false);
});

test("the plan cannot override a browser setting changed since the last snapshot", () => {
  const input = fixture();
  const oldValue = input.proxyState.value;
  const changed = { ...input.settings, whitelist: [{ host: "example.org", includeSubdomains: true }] };
  input.settings = changed;
  input.proxyState.value = oldValue;
  assert.equal(planDirectFailure(input).changed, false);
});

test("missing or untrusted automatic routing consent cannot produce a recovery plan", () => {
  const input = fixture();
  for (const field of ["smartRoutingEnabled", "smartRoutingConsent"]) {
    const settings = { ...input.settings, [field]: false };
    assert.equal(planDirectFailure({ ...input, settings }).changed, false);
  }
});

test("snapshot expires before the earliest evidence becomes stale", () => {
  const input = fixture();
  const snapshot = buildSmartDirectSnapshot(input.memory, input.context);
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].host, "img.example.com");
  assert.ok(snapshot[0].expiresAt <= input.context.now + 60 * 60 * 1000);
  assert.ok(snapshot[0].expiresAt <= start + 24 * 60 * 60 * 1000);
  assert.deepEqual(buildSmartDirectSnapshot(input.memory, { ...input.context, consent: false }), []);
});

test("an altered PAC carrying the same fingerprint or a non-mandatory PAC cannot authorize recovery", () => {
  const input = fixture();
  for (const altered of [
    { ...input.proxyState.value.pacScript, data: input.proxyState.value.pacScript.data + "\n// changed" },
    { ...input.proxyState.value.pacScript, mandatory: false },
    { ...input.proxyState.value.pacScript, mandatory: undefined }
  ]) {
    const proxyState = { ...input.proxyState, value: { mode: "pac_script", pacScript: altered } };
    assert.equal(planDirectFailure({ ...input, proxyState }).changed, false);
  }
});

test("failure requires consistent, bounded start-to-error evidence", async () => {
  const { MAX_FAILURE_AGE_MS } = await import("../src/smart-routing-recovery.js");
  const input = fixture();
  const evidence = input.event.evidence;
  assert.equal(planDirectFailure({ ...input, event: { ...input.event, evidence: undefined } }).changed, false);
  for (const patch of [
    { host: "other.example.com" }, { epoch: "old" }, { enabled: false }, { consent: false },
    { permissionGranted: false }, { incognito: true }, { incognito: undefined },
    { redirectCoverageComplete: false }, { redirectCoverageComplete: undefined }, { redirected: true }, { redirected: undefined },
    { startedAt: -1 }, { startedAt: input.context.now + 1 }, { failedAt: input.context.now + 1 },
    { startedAt: input.context.now - MAX_FAILURE_AGE_MS - 1 },
    { failedAt: input.context.now - 1 },
    { startProxyState: { ...input.proxyState, levelOfControl: "controlled_by_other_extensions" } },
    { startProxyState: { ...input.proxyState, value: { mode: "direct" } } }
  ]) {
    assert.equal(planDirectFailure({ ...input, event: { ...input.event, evidence: { ...evidence, ...patch } } }).changed, false, JSON.stringify(patch));
  }
});

test("an error from a request begun before an automatic rule became active is not attributed to it", () => {
  const input = fixture();
  const beforeRule = input.context.now - 1;
  assert.equal(planDirectFailure({ ...input, event: { ...input.event,
    evidence: { ...input.event.evidence, startedAt: beforeRule } } }).changed, false);
});

test("a request from an earlier configuration is not attributed to the current automatic rule", () => {
  const input = fixture();
  const oldSettings = { ...input.settings, smartDirectRoutes: [] };
  const evidence = { ...input.event.evidence,
    startProxyState: { levelOfControl: "controlled_by_this_extension", value: buildChromeProxyConfig(oldSettings) } };
  assert.equal(planDirectFailure({ ...input, event: { ...input.event, evidence } }).changed, false);
});

test("queued-event snapshot strips private URL data and copies the starting proxy fields", async () => {
  const { captureFailureEvent } = await import("../src/smart-routing-recovery.js");
  const input = fixture();
  const captured = captureFailureEvent(input.event);
  assert.equal(captured.url, "https://img.example.com/");
  assert.ok(!JSON.stringify(captured).includes("token"));
  assert.ok(!JSON.stringify(captured).includes("/path"));
  input.event.evidence.startProxyState.value.pacScript.data += "\n// later mutation";
  assert.notEqual(input.event.evidence.startProxyState.value.pacScript.data, captured.evidence.startProxyState.value.pacScript.data);
  assert.equal(captureFailureEvent({ url: "https://example.com/", evidence: null }), null);
  assert.equal(captureFailureEvent({ url: "https://example.com/" + "x".repeat(9000), evidence: {} }), null);
});

test("an empty direct HTTP response can revoke future automatic direct routing", () => {
  const input = fixture();
  const result = planDirectFailure({ ...input, event: { ...input.event, error: "net::ERR_EMPTY_RESPONSE" } });
  assert.equal(result.changed, true);
  assert.deepEqual(result.settings.smartDirectRoutes, []);
  assert.equal(find(result.settings, input.context.now, "img.example.com"), "PROXY 127.0.0.1:7890");
});

test("the code-string and wall-clock model is explicitly simulation-only", () => {
  const input = fixture();
  for (const simulationOnly of [undefined, false, "true", 1]) {
    assert.equal(planDirectFailure({ ...input, context: { ...input.context, simulationOnly } }).changed, false);
  }
  assert.equal(planDirectFailure(input).changed, true);
});


test("conservative simulation demotes future routes without reading error text or replaying requests", () => {
  const input = fixture();
  const event = { terminalKind: "error", url: input.event.url, evidence: input.event.evidence,
    get error() { throw new Error("must not interpret browser error strings"); },
    get method() { throw new Error("must not inspect or replay the request"); } };
  const result = planConservativeDemotion({ ...input, event });
  assert.equal(result.changed, true);
  assert.equal(find(result.settings, input.context.now, "img.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(find(input.settings, input.context.now, "img.example.com"), "DIRECT");
  assert.ok(!JSON.stringify(result).includes("token=private"));
  assert.ok(!("request" in result));
});

test("conservative demotion remains simulation-only and respects control, consent, redirects, and manual rules", () => {
  const input = fixture();
  const event = { terminalKind: "error", url: input.event.url, evidence: input.event.evidence };
  for (const patch of [{ simulationOnly: false }, { permissionGranted: false }, { consent: false }, { incognito: true }, { epoch: "other" }]) {
    assert.equal(planConservativeDemotion({ ...input, event, context: { ...input.context, ...patch } }).changed, false);
  }
  for (const terminalKind of ["complete", undefined, "redirect"]) {
    assert.equal(planConservativeDemotion({ ...input, event: { ...event, terminalKind } }).changed, false);
  }
  assert.equal(planConservativeDemotion({ ...input, event: { ...event, evidence: { ...event.evidence, redirected: true } } }).changed, false);
  assert.equal(planConservativeDemotion({ ...input, event, proxyState: { ...input.proxyState, levelOfControl: "controlled_by_other_extensions" } }).changed, false);
  const settings = { ...input.settings, whitelist: [{ host: "example.com", includeSubdomains: true }] };
  assert.equal(planConservativeDemotion({ ...input, event, settings }).changed, false);
});
