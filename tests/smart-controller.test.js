import test from "node:test";
import assert from "node:assert/strict";
import { controllerOrigin, extractSmartGroups, readSmartGroups } from "../src/smart-controller.js";

test("controller access is restricted to a numeric loopback port", () => {
  assert.equal(controllerOrigin("09090"), "http://127.0.0.1:9090");
  for (const port of ["0", "65536", "evil.com:80", "80/path", "-1", ""]) {
    assert.throws(() => controllerOrigin(port));
  }
});

test("extracts only Smart group names and counts", () => {
  assert.deepEqual(extractSmartGroups({ proxies: {
    smart: { type: "Smart", all: ["a", "b"], secret: "private" },
    selector: { type: "Selector", all: ["smart"] },
    node: { type: "Vless", server: "private" }
  } }), [{ name: "smart", count: 2, pinState: "unknown" }]);
  assert.throws(() => extractSmartGroups({ proxies: [] }));
});

test("request uses loopback GET, does not follow redirects or send cookies", async () => {
  let request;
  const result = await readSmartGroups({ port: 9090, secret: "secret", fetchImpl: async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ proxies: { SMART: { type: "Smart", all: ["node"] } } }), { status: 200 });
  } });
  assert.equal(request.url, "http://127.0.0.1:9090/proxies");
  assert.equal(request.options.method, "GET");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.credentials, "omit");
  assert.equal(request.options.headers.Authorization, "Bearer secret");
  assert.deepEqual(result, [{ name: "SMART", count: 1, pinState: "unknown" }]);
});

test("authorization failure never reports a successful connection", async () => {
  await assert.rejects(readSmartGroups({ port: 9090, fetchImpl: async () => ({ ok: false, status: 401 }) }), /需要授权/);
});

test("rejects oversized and malformed controller responses", async () => {
  const mock = (text) => async () => new Response(text, { status: 200 });
  await assert.rejects(readSmartGroups({ port: 9090, fetchImpl: mock("x".repeat(2_000_001)) }), /过大/);
  await assert.rejects(readSmartGroups({ port: 9090, fetchImpl: mock("{}") }), /无效/);
});

test("streaming oversized responses are cancelled without reading the remainder", async () => {
  let cancelled = false;
  let reads = 0;
  const reader = {
    async read() { reads++; return { done: false, value: new Uint8Array(1_100_000) }; },
    async cancel() { cancelled = true; },
    releaseLock() {}
  };
  await assert.rejects(readSmartGroups({ port: 9090, fetchImpl: async () => ({
    ok: true, status: 200, headers: new Headers(), body: { getReader: () => reader }
  }) }), /过大/);
  assert.equal(cancelled, true);
  assert.equal(reads, 2);
});

test("Smart pin status distinguishes automatic, fixed and unknown without exposing the selected node", () => {
  const secretNode = "PRIVATE-NODE-NAME";
  const extracted = extractSmartGroups({ proxies: {
    automatic: { type: "Smart", fixed: "", now: "Smart - Select", all: [secretNode] },
    fixed: { type: "Smart", fixed: secretNode, now: secretNode, all: [secretNode, "another"] },
    omitted: { type: "Smart", now: "Smart - Select" },
    invalid: { type: "Smart", fixed: null },
    notSmart: { type: "Selector", fixed: "" }
  } });
  assert.deepEqual(extracted, [
    { name: "automatic", count: 1, pinState: "automatic" },
    { name: "fixed", count: 2, pinState: "fixed" },
    { name: "omitted", count: null, pinState: "unknown" },
    { name: "invalid", count: null, pinState: "unknown" }
  ]);
  assert.ok(!JSON.stringify(extracted).includes(secretNode));
});

test("invalid timeout and malformed authorization are rejected before contacting a controller", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("unexpected fetch"); };
  for (const timeoutMs of [0, -1, 1.5, Infinity, NaN, 30001, "3000"]) {
    await assert.rejects(readSmartGroups({ port: 9090, timeoutMs, fetchImpl }), /超时/);
  }
  for (const secret of [null, 123, "a\r\nb", "x".repeat(1025)]) {
    await assert.rejects(readSmartGroups({ port: 9090, secret, fetchImpl }), /授权信息/);
  }
  assert.equal(calls, 0);
});

test("never buffers an unbounded response when streaming is unavailable", async () => {
  let textCalled = false;
  await assert.rejects(readSmartGroups({ port: 9090, fetchImpl: async () => ({ ok: true, status: 200,
    headers: new Headers(), text: async () => { textCalled = true; throw new Error("must not buffer"); } }) }), /安全读取/);
  assert.equal(textCalled, false);
});

test("oversize stream is rejected even if the reader never completes cancellation", async () => {
  let released = false;
  const reader = { read: async () => ({ done: false, value: new Uint8Array(2_000_001) }),
    cancel: () => new Promise(() => {}), releaseLock() { released = true; } };
  await assert.rejects(readSmartGroups({ port: 9090, fetchImpl: async () => ({
    ok: true, status: 200, headers: new Headers(), body: { getReader: () => reader }
  }) }), /过大/);
  assert.equal(released, true);
});

test("controller requests are aborted after an error even when the body is unread", async () => {
  let signal;
  await assert.rejects(readSmartGroups({ port: 9090, fetchImpl: async (_url, options) => {
    signal = options.signal;
    return { ok: false, status: 403 };
  } }), /需要授权/);
  assert.equal(signal.aborted, true);
});
