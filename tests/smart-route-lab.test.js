import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import { probeLabRoute } from "../scripts/smart-route-lab.mjs";

const cert = fs.readFileSync(new URL("./fixtures/smart-routing/lab-cert.pem", import.meta.url));
const key = fs.readFileSync(new URL("./fixtures/smart-routing/lab-key.pem", import.meta.url));

async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

function fixtureHandler(request, response) {
  if (request.method !== "HEAD" || request.url !== "/probe") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(204).end();
}

test("the same HTTPS fixture works over separate direct and CONNECT paths", async (t) => {
  const target = https.createServer({ key, cert }, fixtureHandler);
  const targetPort = await listen(t, target);
  let connected = 0;
  const proxy = net.createServer((client) => {
    let header = Buffer.alloc(0);
    client.on("error", () => {});
    client.on("data", function initial(chunk) {
      header = Buffer.concat([header, chunk]);
      if (!header.includes("\r\n\r\n")) return;
      client.removeListener("data", initial);
      if (!header.toString().startsWith(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\n`)) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      connected++;
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });
  });
  const proxyPort = await listen(t, proxy);
  const direct = await probeLabRoute({ targetPort, ca: cert });
  const viaProxy = await probeLabRoute({ targetPort, proxyPort, ca: cert });
  assert.equal(direct.route, "direct");
  assert.equal(viaProxy.route, "proxy");
  assert.equal(direct.status, 204);
  assert.equal(viaProxy.status, 204);
  assert.ok(direct.elapsedMs >= 0 && viaProxy.elapsedMs >= 0);
  assert.equal(connected, 1, "only the proxy test should traverse CONNECT");
});

test("does not treat a refused tunnel as a working route", async (t) => {
  const proxyPort = await listen(t, net.createServer((client) => {
    client.on("error", () => {});
    client.once("data", () => client.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  }));
  await assert.rejects(probeLabRoute({ targetPort: 443, proxyPort, ca: cert }), /rejected/);
});

test("TLS certificate verification cannot be disabled", async (t) => {
  const targetPort = await listen(t, https.createServer({ key, cert }, fixtureHandler));
  await assert.rejects(probeLabRoute({ targetPort, ca: "untrusted" }));
  assert.throws(() => probeLabRoute({ targetPort, ca: null }), /certificate/);
});

test("a stalled local proxy is bounded by the timeout", async (t) => {
  const proxyPort = await listen(t, net.createServer((socket) => socket.on("error", () => {})));
  await assert.rejects(probeLabRoute({ targetPort: 443, proxyPort, ca: cert, timeoutMs: 30 }), /timed out/);
});

test("lab API refuses invalid ports and timeout values", () => {
  for (const targetPort of [0, 65536, "443", -1]) {
    assert.throws(() => probeLabRoute({ targetPort, ca: cert }), /port/);
  }
  assert.throws(() => probeLabRoute({ targetPort: 443, proxyPort: 65536, ca: cert }), /port/);
  assert.throws(() => probeLabRoute({ targetPort: 443, ca: cert, timeoutMs: Infinity }), /timeout/);
});

test("redirects and server errors do not count as success or get followed", async (t) => {
  let requests = 0;
  const server = https.createServer({ key, cert }, (_request, response) => {
    requests++;
    response.writeHead(302, { Location: "https://example.invalid/" }).end();
  });
  const targetPort = await listen(t, server);
  await assert.rejects(probeLabRoute({ targetPort, ca: cert }), /unexpected/);
  assert.equal(requests, 1);
});


test("TLS-only lab sends no HTTP request through either isolated path", async (t) => {
  let requests = 0, tunnelCount = 0, completed = 0;
  const target = https.createServer({ key, cert }, (_request, response) => {
    requests++; response.writeHead(500).end();
  });
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  target.on("secureConnection", (socket) => socket.once("close", () => {
    if (++completed === 2) resolveClosed();
  }));
  const targetPort = await listen(t, target);
  const proxyPort = await listen(t, net.createServer((client) => {
    let header = "";
    client.on("error", () => {});
    client.on("data", function initial(chunk) {
      header += chunk.toString();
      if (!header.includes("\r\n\r\n")) return;
      client.removeListener("data", initial);
      if (!header.startsWith(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\n`)) { client.destroy(); return; }
      tunnelCount++;
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });
  }));
  const direct = await probeLabRoute({ targetPort, ca: cert, handshakeOnly: true });
  const proxy = await probeLabRoute({ targetPort, proxyPort, ca: cert, handshakeOnly: true });
  let timeout;
  try { await Promise.race([closed, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("fixture sockets did not close")), 2000); })]); }
  finally { clearTimeout(timeout); }
  assert.equal(direct.evidence, "tls-handshake");
  assert.equal(proxy.evidence, "tls-handshake");
  assert.equal("status" in direct, false);
  assert.equal(requests, 0);
  assert.equal(tunnelCount, 1);
  assert.equal(completed, 2);
  // Successful TLS does not mean an HTTP resource would work: this same
  // fixture deliberately answers the ordinary HEAD probe with an error.
  await assert.rejects(probeLabRoute({ targetPort, ca: cert }), /unexpected/);
  assert.equal(requests, 1);
  await assert.rejects(probeLabRoute({ targetPort, ca: "untrusted", handshakeOnly: true }));
  assert.throws(() => probeLabRoute({ targetPort, ca: cert, handshakeOnly: "yes" }), /mode/);
});
