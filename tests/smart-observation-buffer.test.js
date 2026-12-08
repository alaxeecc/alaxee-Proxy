import test from "node:test";
import assert from "node:assert/strict";
import { buildChromeProxyConfig } from "../src/core.js";
import { createObservationBuffer, MAX_PENDING_AGE_MS, MAX_PENDING_OBSERVATIONS } from "../src/smart-observation-buffer.js";

const settings = { mode: "proxy", host: "127.0.0.1", port: "7890", scheme: "http", whitelist: [], blacklist: [],
  smartRoutingEnabled: true, smartRoutingConsent: true, smartDirectRoutes: [] };
const stateFor = (s = settings) => ({ levelOfControl: "controlled_by_this_extension", value: buildChromeProxyConfig(s) });
const context = { simulationOnly: true, enabled: true, consent: true, permissionGranted: true, incognito: false, redirectEventsObserved: true, epoch: "opaque" };
const args = (s = settings, ctx = context, state = stateFor(s)) => ({ settings: s, context: ctx, proxyState: state });
const event = (extra = {}) => ({ requestId: "1", tabId: 4, method: "GET", url: "https://assets.example.com/private?token=secret",
  timeStamp: 1_000_000.25, ...extra });
const done = (extra = {}) => event({ timeStamp: 1_000_500.75, fromCache: false, statusCode: 200, ...extra });

test("a passive success retains only host and never claims comparable evidence", () => {
  const buffer = createObservationBuffer();
  assert.equal(buffer.start(event(), args()), true);
  const result = buffer.complete(done(), args());
  assert.deepEqual(result, { host: "assets.example.com", configuredRoute: "proxy", actualRouteVerified: false, durationMs: 500.5,
    at: 1_000_500.75, source: "passive", comparable: false });
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.equal(buffer.size, 0);
});

test("browser direct and proxy are distinguished without claiming Clash's upstream route", () => {
  const direct = { ...settings, whitelist: [{ host: "example.com", includeSubdomains: true }] };
  const buffer = createObservationBuffer();
  assert.equal(buffer.start(event(), args(direct)), true);
  assert.equal(buffer.complete(done(), args(direct)).configuredRoute, "direct");
  const proxy = { ...direct, blacklist: [{ host: "assets.example.com", includeSubdomains: false }] };
  assert.equal(buffer.start(event(), args(proxy)), true);
  assert.equal(buffer.complete(done(), args(proxy)).configuredRoute, "proxy");
});

test("automatic expiry is assessed at request start, not at completion", () => {
  const routes = [{ host: "assets.example.com", createdAt: 1_000_000, expiresAt: 1_000_100 }];
  const configured = { ...settings, smartDirectRoutes: routes };
  const buffer = createObservationBuffer();
  assert.equal(buffer.start(event(), args(configured)), true);
  assert.equal(buffer.complete(done(), args(configured)).configuredRoute, "direct");
});

test("consent, real permission, regular browsing and redirect observation are mandatory", () => {
  for (const override of [{ enabled: false }, { consent: false }, { permissionGranted: false },
    { incognito: true }, { incognito: undefined }, { redirectEventsObserved: false }, { epoch: "" }]) {
    const buffer = createObservationBuffer();
    assert.equal(buffer.start(event(), args(settings, { ...context, ...override })), false);
    assert.equal(buffer.size, 0);
  }
  assert.equal(createObservationBuffer().start(event(), args({ ...settings, smartRoutingConsent: false })), false);
  assert.equal(createObservationBuffer().start(event(), args(settings, context, { ...stateFor(), levelOfControl: "controlled_by_other_extensions" })), false);
});

test("POST, hidden tabs, private destinations and invalid URLs are never buffered", () => {
  for (const override of [{ method: "POST" }, { tabId: -1 }, { url: "http://127.0.0.1/" },
    { url: "http://device.local/" }, { url: "file:///private" }, { url: `https://example.com/${"x".repeat(9000)}` },
    { timeStamp: Infinity }, { requestId: "" }]) {
    const buffer = createObservationBuffer();
    assert.equal(buffer.start(event(override), args()), false);
    assert.equal(buffer.size, 0);
  }
});

test("redirect, aborted, cached, failed and ambiguous completions are not measurements", () => {
  const buffer = createObservationBuffer();
  buffer.start(event(), args()); buffer.redirect("1");
  assert.equal(buffer.complete(done(), args()), null);
  buffer.start(event(), args()); buffer.fail("1");
  assert.equal(buffer.complete(done(), args()), null);
  for (const patch of [{ fromCache: true }, { fromCache: undefined }, { statusCode: 403 },
    { url: "https://elsewhere.example.com/" }, { method: "HEAD" }, { tabId: 5 },
    { timeStamp: 1_000_000 - 1 }, { timeStamp: 1_000_000.25 + MAX_PENDING_AGE_MS + 1 }]) {
    buffer.start(event(), args());
    assert.equal(buffer.complete(done(patch), args()), null);
    assert.equal(buffer.size, 0);
  }
});

test("permission, network epoch or proxy config changes discard pending events", () => {
  const buffer = createObservationBuffer();
  buffer.start(event(), args());
  assert.equal(buffer.complete(done(), args(settings, { ...context, consent: false })), null);
  buffer.start(event(), args());
  assert.equal(buffer.complete(done(), args(settings, { ...context, epoch: "new" })), null);
  buffer.start(event(), args());
  const next = { ...settings, whitelist: [{ host: "example.com", includeSubdomains: true }] };
  assert.equal(buffer.complete(done(), args(next)), null);
});

test("duplicate request ids with disallowed replacement cannot reuse older data", () => {
  const buffer = createObservationBuffer();
  assert.equal(buffer.start(event(), args()), true);
  assert.equal(buffer.start(event({ method: "POST" }), args()), false);
  assert.equal(buffer.complete(done(), args()), null);
});

test("buffer is capped and expired entries are removed", () => {
  const buffer = createObservationBuffer();
  for (let i = 0; i <= MAX_PENDING_OBSERVATIONS; i++) {
    assert.equal(buffer.start(event({ requestId: String(i), timeStamp: 1_000_000 + i }), args()), true);
  }
  assert.equal(buffer.size, MAX_PENDING_OBSERVATIONS);
  assert.equal(buffer.complete(done({ requestId: "0" }), args()), null);
  buffer.start(event({ requestId: "new", timeStamp: 1_000_000 + MAX_PENDING_AGE_MS + MAX_PENDING_OBSERVATIONS + 1 }), args());
  assert.equal(buffer.size, 1);
  buffer.clear();
  assert.equal(buffer.size, 0);
});

test("a passive duration cannot be submitted as paired-route proof", async () => {
  const { emptyMemory, recordPair } = await import("../src/smart-routing-policy.js");
  const buffer = createObservationBuffer();
  buffer.start(event(), args());
  const observation = buffer.complete(done({ timeStamp: 1_000_501 }), args());
  const memory = emptyMemory("opaque");
  const result = recordPair(memory, observation, { epoch: "opaque", now: observation.at, enabled: true, consent: true });
  assert.deepEqual(result, memory);
});

test("copied fingerprints and mandatory flag changes cannot authorize observations", () => {
  const value = stateFor();
  const changed = structuredClone(value);
  changed.value.pacScript.data += "\n// changed";
  const buffer = createObservationBuffer();
  assert.equal(buffer.start(event(), args(settings, context, changed)), false);
  changed.value = stateFor().value;
  changed.value.pacScript.mandatory = false;
  assert.equal(buffer.start(event(), args(settings, context, changed)), false);
  assert.equal(buffer.size, 0);
});

test("losing authorization or an exact configuration match clears all pending observations", () => {
  for (const replacement of [
    () => args(settings, { ...context, consent: false }),
    () => { const s = stateFor(); s.value.pacScript.data += "\n// changed"; return args(settings, context, s); }
  ]) {
    const buffer = createObservationBuffer();
    assert.equal(buffer.start(event({ requestId: "1" }), args()), true);
    assert.equal(buffer.start(event({ requestId: "2" }), args()), true);
    assert.equal(buffer.complete(done({ requestId: "1" }), replacement()), null);
    assert.equal(buffer.size, 0);
    assert.equal(buffer.complete(done({ requestId: "2" }), args()), null);
  }
});

test("a network epoch change clears all pending items even on an invalid event", () => {
  const buffer = createObservationBuffer();
  buffer.start(event({ requestId: "1" }), args());
  buffer.start(event({ requestId: "2" }), args());
  assert.equal(buffer.start(event({ method: "POST" }), args(settings, { ...context, epoch: "new" })), false);
  assert.equal(buffer.size, 0);
  assert.equal(buffer.complete(done({ requestId: "1" }), args()), null);
});

test("event wall-clock routing inference cannot be activated without the simulation marker", () => {
  for (const simulationOnly of [undefined, false, "true", 1]) {
    const buffer = createObservationBuffer();
    assert.equal(buffer.start(event(), args(settings, { ...context, simulationOnly })), false);
    assert.equal(buffer.size, 0);
  }
});
