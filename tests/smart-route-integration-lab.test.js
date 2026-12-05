import test from "node:test";
import assert from "node:assert/strict";
import { buildLabPac } from "../scripts/smart-route-integration-lab.mjs";
import { emptyMemory, recordDirectFailure, recordPair, SAMPLE_INTERVAL_MS } from "../src/smart-routing-policy.js";

const settings = { mode: "proxy", scheme: "http", host: "127.0.0.1", port: "7890", localBypass: true,
  whitelist: [], blacklist: [] };
const base = 1000000;
const context = (now, extra = {}) => ({ epoch: "test", simulationOnly: true, enabled: true, consent: true, now, ...extra });
function evidence(hosts) {
  let memory = emptyMemory("test");
  for (let i = 0; i < 3; i++) {
    const at = base + i * SAMPLE_INTERVAL_MS;
    for (const host of hosts) memory = recordPair(memory, { host, at, directMs: 100, proxyMs: 400,
      comparable: true, directSucceeded: true, proxySucceeded: true }, context(at));
  }
  return memory;
}
const evaluate = (source, host, now = base + 2 * SAMPLE_INTERVAL_MS) => new Function("Date", `${source}\nreturn FindProxyForURL;`)({ now: () => now })(`https://${host}/`, host);

test("learned resource routes independently, without adding a manual rule", () => {
  const memory = evidence(["images.example.com"]);
  const source = buildLabPac(settings, memory, context(base + 2 * SAMPLE_INTERVAL_MS));
  assert.equal(evaluate(source, "images.example.com"), "DIRECT");
  assert.equal(evaluate(source, "www.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(evaluate(source, "child.images.example.com"), "PROXY 127.0.0.1:7890");
  assert.deepEqual(settings.whitelist, []);
});

test("manual force-proxy rules including subdomains override auto recommendations", () => {
  const memory = evidence(["images.example.com"]);
  const withRule = { ...settings, blacklist: [{ host: "example.com", includeSubdomains: true }] };
  const source = buildLabPac(withRule, memory, context(base + 2 * SAMPLE_INTERVAL_MS));
  assert.equal(evaluate(source, "images.example.com"), "PROXY 127.0.0.1:7890");
});

test("failed automatic direct reverts later requests without mutating the old snapshot", () => {
  const now = base + 2 * SAMPLE_INTERVAL_MS;
  const memory = evidence(["images.example.com"]);
  const before = buildLabPac(settings, memory, context(now));
  const after = buildLabPac(settings, recordDirectFailure(memory, "images.example.com", context(now)), context(now));
  assert.equal(evaluate(before, "images.example.com"), "DIRECT");
  assert.equal(evaluate(after, "images.example.com"), "PROXY 127.0.0.1:7890");
});

test("consent removal and context changes never emit learned direct entries", () => {
  const memory = evidence(["images.example.com"]);
  const now = base + 2 * SAMPLE_INTERVAL_MS;
  for (const overrides of [{ enabled: false }, { consent: false }, { epoch: "different" }]) {
    const source = buildLabPac(settings, memory, context(now, overrides));
    assert.equal(evaluate(source, "images.example.com"), "PROXY 127.0.0.1:7890");
  }
});

test("manual direct rules still work with no automatic evidence", () => {
  const source = buildLabPac({ ...settings, whitelist: [{ host: "example.com", includeSubdomains: true }] },
    emptyMemory("test"), context(base));
  assert.equal(evaluate(source, "images.example.com"), "DIRECT");
  assert.equal(evaluate(source, "other.test"), "PROXY 127.0.0.1:7890");
});

test("automatic decisions are separate from the 500 manual-rule limit", () => {
  const now = base + 2 * SAMPLE_INTERVAL_MS;
  const records = Array.from({ length: 2000 }, (_, i) => ({
    host: `node${i}.example.com`, lastUsedAt: now, quarantineUntil: 0,
    samples: [0, 1, 2].map((step) => ({ at: base + step * SAMPLE_INTERVAL_MS, directMs: 100, proxyMs: 400 }))
  }));
  const memory = { version: 1, epoch: "test", records };
  const whitelist = Array.from({ length: 500 }, (_, i) => ({ host: `manual${i}.other.test`, includeSubdomains: false }));
  const source = buildLabPac({ ...settings, whitelist }, memory, context(now));
  assert.equal(evaluate(source, "node0.example.com"), "DIRECT");
  assert.equal(evaluate(source, "node1999.example.com"), "DIRECT");
  assert.equal(evaluate(source, "manual499.other.test"), "DIRECT");
  assert.equal(evaluate(source, "unknown.example.com"), "PROXY 127.0.0.1:7890");
  assert.equal(whitelist.length, 500);
});
