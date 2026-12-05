import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readSmartGroups } from "../src/smart-controller.js";

async function listen(t, server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}

test("a real loopback HTTP response exposes only Smart metadata, not node or secret", async (t) => {
  let received;
  const port = await listen(t, http.createServer((req, res) => {
    received = { method: req.method, url: req.url, authorization: req.headers.authorization };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proxies: { SMART: { type: "Smart", fixed: "private-node", all: ["private-node"] } } }));
  }));
  const result = await readSmartGroups({ port, secret: "dummy-lab-secret" });
  assert.deepEqual(received, { method: "GET", url: "/proxies", authorization: "Bearer dummy-lab-secret" });
  assert.deepEqual(result, [{ name: "SMART", count: 1, pinState: "fixed" }]);
  assert.ok(!JSON.stringify(result).includes("private-node"));
  assert.ok(!JSON.stringify(result).includes("dummy-lab-secret"));
});

test("real fetch never follows a local redirect to a second server with credentials", async (t) => {
  let received = 0;
  const target = await listen(t, http.createServer((_req, res) => { received++; res.end(); }));
  const port = await listen(t, http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${target}/` }); res.end();
  }));
  await assert.rejects(readSmartGroups({ port, secret: "dummy-lab-secret" }));
  assert.equal(received, 0);
});

test("real fetch aborts a stalled local controller", async (t) => {
  const port = await listen(t, http.createServer((_req, _res) => {}));
  const start = Date.now();
  await assert.rejects(readSmartGroups({ port, timeoutMs: 80 }), (error) => error.name === "AbortError");
  assert.ok(Date.now() - start < 3000);
});

test("real streamed responses cannot exceed the response budget", async (t) => {
  const port = await listen(t, http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("x".repeat(2_000_001));
  }));
  await assert.rejects(readSmartGroups({ port }), /过大/);
});
