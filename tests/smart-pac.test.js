import test from "node:test";
import assert from "node:assert/strict";
import { buildPacScript, buildChromeProxyConfig, inferActiveMode, normalizeSmartDirectRoutes,
  pacFingerprint, proxyConfigEquals, resolveDomainRoute, MAX_SMART_DIRECT_ROUTES,
  MAX_SMART_ROUTE_LIFETIME_MS } from "../src/core.js";

const now = Date.now();
const BASE = { mode: "proxy", host: "127.0.0.1", port: "7890", scheme: "http", whitelist: [], blacklist: [] };
const route = (host, overrides = {}) => ({ host, createdAt: now - 1000, expiresAt: now + 60000, ...overrides });
const active = (routes) => ({ ...BASE, smartRoutingEnabled: true, smartRoutingConsent: true, smartDirectRoutes: routes });
const find = (settings, time) => new Function("Date", `${buildPacScript(settings)}\nreturn FindProxyForURL;`)({ now: () => time });
const request = (fn, host) => fn(`https://${host}/`, host);

test("both explicit enable and consent are required; old PAC fingerprints stay compatible", () => {
  const candidate = route("assets.example.com");
  const old = pacFingerprint(BASE);
  for (const partial of [
    { smartDirectRoutes: [candidate] },
    { smartRoutingEnabled: true, smartDirectRoutes: [candidate] },
    { smartRoutingConsent: true, smartDirectRoutes: [candidate] },
    { smartRoutingEnabled: true, smartRoutingConsent: false, smartDirectRoutes: [candidate] }
  ]) {
    const settings = { ...BASE, ...partial };
    assert.equal(request(find(settings, now), "assets.example.com"), "PROXY 127.0.0.1:7890");
    assert.equal(pacFingerprint(settings), old);
  }
});

test("active recommendations are exact host only, time limited and agree with route reporting", () => {
  const settings = active([route("ASSETS.Example.com")]);
  const pac = find(settings, now);
  assert.equal(request(pac, "assets.example.com"), "DIRECT");
  assert.equal(request(pac, "child.assets.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(resolveDomainRoute("assets.example.com", settings), "direct");
  assert.equal(request(find(settings, now + 60000), "assets.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(request(find(settings, now - 1001), "assets.example.com"), "PROXY 127.0.0.1:7890");
  const expired = active([route("assets.example.com", { createdAt: now - 100000, expiresAt: now - 1 })]);
  assert.equal(resolveDomainRoute("assets.example.com", expired), "proxy");
});

test("manual proxy rules beat automatic decisions including subdomain matches", () => {
  const settings = { ...active([route("assets.example.com")]), blacklist: [{ host: "example.com", includeSubdomains: true }] };
  assert.equal(request(find(settings, now), "assets.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(resolveDomainRoute("assets.example.com", settings), "proxy");
});

test("malformed, overlong-lived, local and IP routes are ignored", () => {
  const routes = [route("localhost"), route("private.local"), route("10.0.0.1"), route("[::1]"),
    route("evil.example/path"), route("stale.example", { expiresAt: now + MAX_SMART_ROUTE_LIFETIME_MS }),
    route("reverse.example", { expiresAt: now - 1001 }), route("float.example", { createdAt: 1.2 }), route("ok.example")];
  assert.deepEqual(normalizeSmartDirectRoutes(active(routes)).map((x) => x.host), ["ok.example"]);
});

test("automatic route count is bounded and duplicate handling is deterministic", () => {
  const duplicates = [route("ok.example", { createdAt: now - 2000 }), route("ok.example")];
  assert.deepEqual(normalizeSmartDirectRoutes(active(duplicates)), normalizeSmartDirectRoutes(active([...duplicates].reverse())));
  const routes = Array.from({ length: MAX_SMART_DIRECT_ROUTES + 1 }, (_, i) => route(`n${i}.example.com`));
  assert.equal(normalizeSmartDirectRoutes(active(routes)).length, MAX_SMART_DIRECT_ROUTES);
});

test("proxy fingerprint covers automatic entries without changing at expiry", () => {
  const settings = active([route("assets.example.com")]);
  const config = buildChromeProxyConfig(settings);
  assert.notEqual(pacFingerprint(settings), pacFingerprint(BASE));
  assert.equal(inferActiveMode({ mode: "pac_script", pacScript: config.pacScript }, settings), "proxy");
  assert.equal(proxyConfigEquals(config, buildChromeProxyConfig(settings)), true);
  assert.equal(proxyConfigEquals(config, buildChromeProxyConfig(active([route("other.example.com")]))), false);
  assert.equal(request(find(settings, now + 60001), "assets.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(inferActiveMode({ mode: "pac_script", pacScript: config.pacScript }, settings), "proxy");
});

test("persisted experimental fields cannot activate automatic routing in migrated runtime settings", async () => {
  const { migrateStoredSettings } = await import("../src/core.js");
  const raw = { ...active([route("assets.example.com")]), unrelatedFutureSetting: "retained" };
  const { settings } = migrateStoredSettings(raw);
  for (const key of ["smartRoutingEnabled", "smartRoutingConsent", "smartDirectRoutes"]) {
    assert.equal(Object.hasOwn(settings, key), false);
  }
  assert.equal(settings.unrelatedFutureSetting, "retained");
  assert.equal(request(find(settings, now), "assets.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(resolveDomainRoute("assets.example.com", settings, now), "proxy");
  assert.equal(raw.smartRoutingEnabled, true, "migration does not mutate the source object");
});
