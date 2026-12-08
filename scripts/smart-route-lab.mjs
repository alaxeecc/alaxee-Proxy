/**
 * Local-only feasibility experiment. This is not extension runtime code.
 * It never connects to a real website, examines browsing traffic, changes
 * browser proxy settings, or changes Clash. Both targets are 127.0.0.1.
 */
import net from "node:net";
import tls from "node:tls";
import { performance } from "node:perf_hooks";

function validPort(value) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error("invalid lab port");
  return value;
}

/**
 * Probe the same local HTTPS fixture directly or over a local HTTP CONNECT
 * proxy. The provided test CA must validate the fixture certificate.
 * In handshakeOnly mode no HTTP request is sent, but a real target could still
 * observe a TLS connection, client IP, DNS and possibly SNI. Measurements from
 * this lab say nothing about a real site's reachability,
 * actual Clash upstream route, or whether user requests are safe to repeat.
 */
export function probeLabRoute({ targetPort, proxyPort = null, ca, timeoutMs = 3000, handshakeOnly = false }) {
  validPort(targetPort);
  if (proxyPort !== null) validPort(proxyPort);
  if (!ca) throw new Error("lab certificate required");
  if (typeof handshakeOnly !== "boolean") throw new Error("invalid lab mode");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw new Error("invalid timeout");

  return new Promise((resolve, reject) => {
    const start = performance.now();
    let tcp;
    let secure;
    let finished = false;
    let handshakeElapsed = null;
    let proxyHeader = Buffer.alloc(0);
    let responseHeader = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("lab probe timed out")), timeoutMs);

    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      secure?.destroy();
      tcp?.destroy();
      if (error) reject(error); else resolve(result);
    }
    function startTls() {
      if (finished) return;
      secure = tls.connect({
        socket: tcp,
        ca,
        rejectUnauthorized: true,
        checkServerIdentity: (_hostname, certificate) => tls.checkServerIdentity("127.0.0.1", certificate)
      });
      secure.on("error", (error) => finish(error));
      secure.on("close", () => {
        if (finished) return;
        if (handshakeOnly && secure.authorized && handshakeElapsed !== null) finish(null, { route: proxyPort === null ? "direct" : "proxy", evidence: "tls-handshake", elapsedMs: handshakeElapsed });
        else finish(new Error("lab TLS connection closed"));
      });
      secure.once("secureConnect", () => {
        if (handshakeOnly) {
          // Establish authenticated TLS and close without application data. This
          // only tests connectivity, never a website response or suitability.
          handshakeElapsed = performance.now() - start;
          secure.end();
          return;
        }
        secure.write("HEAD /probe HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      });
      secure.on("data", (chunk) => {
        responseHeader = Buffer.concat([responseHeader, chunk]);
        if (responseHeader.length > 16384) return finish(new Error("lab response too large"));
        const end = responseHeader.indexOf("\r\n\r\n");
        if (end < 0) return;
        const first = responseHeader.subarray(0, end).toString("latin1").split("\r\n", 1)[0];
        if (!/^HTTP\/1\.[01] 204(?: |$)/.test(first)) return finish(new Error("unexpected lab response"));
        finish(null, { route: proxyPort === null ? "direct" : "proxy", status: 204, elapsedMs: performance.now() - start });
      });
    }

    tcp = net.createConnection({ host: "127.0.0.1", port: proxyPort ?? targetPort });
    tcp.on("error", (error) => finish(error));
    tcp.on("close", () => { if (!finished && !secure) finish(new Error("lab connection closed")); });
    tcp.once("connect", () => {
      if (proxyPort === null) return startTls();
      tcp.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
      function onData(chunk) {
        proxyHeader = Buffer.concat([proxyHeader, chunk]);
        if (proxyHeader.length > 16384) return finish(new Error("lab proxy response too large"));
        const end = proxyHeader.indexOf("\r\n\r\n");
        if (end < 0) return;
        tcp.removeListener("data", onData);
        const status = proxyHeader.subarray(0, end).toString("latin1").split("\r\n", 1)[0];
        if (!/^HTTP\/1\.[01] 200(?: |$)/.test(status)) return finish(new Error("lab proxy rejected CONNECT"));
        const remaining = proxyHeader.subarray(end + 4);
        if (remaining.length) tcp.unshift(remaining);
        startTls();
      }
      tcp.on("data", onData);
    });
  });
}
