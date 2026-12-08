/**
 * Isolated Smart kernel fault lab. Trusted binary only. Requires a dedicated
 * Linux network namespace with only loopback. Never loads user settings, reads
 * subscription data or opens a real controller. No production integration.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireIsolatedNetwork } from "./lib/isolated-network.mjs";
import { readSmartGroups } from "../src/smart-controller.js";
import { probeLabRoute } from "./smart-route-lab.mjs";

const binary = process.argv[2];
// A public, pinned test model may be supplied explicitly. It is copied only
// after isolation has been checked; never use a user's model or configuration.
const modelPath = process.argv[3];
const browserPath = process.argv[4];
const modelHash = "23633022a815fb34e510befe1c176ba50af3ced48f08b172454f4cd6b8327788";
if (!binary) { console.error("用法：node scripts/smart-core-lab.mjs 可信 Smart 内核路径"); process.exit(2); }
const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
};
async function listen(server) {
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return server.address().port;
}
async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
async function unusedPort() { const server = net.createServer(); const port = await listen(server); await close(server); return port; }
function waitReady(child, mixedPort, controllerPort, requireModel) {
  return withTimeout(new Promise((resolve, reject) => {
    let mixed = false, controller = false, loadedModel = !requireModel, tail = "";
    const output = (chunk) => {
      tail = (tail + chunk.toString()).slice(-12000);
      mixed ||= tail.includes(`Mixed(http+socks) proxy listening at: 127.0.0.1:${mixedPort}`);
      controller ||= tail.includes(`RESTful API listening at: 127.0.0.1:${controllerPort}`);
      loadedModel ||= tail.includes("[Smart] Model file loaded successfully");
      if (mixed && controller && loadedModel) resolve();
    };
    child.stdout.on("data", output); child.stderr.on("data", output);
    child.once("error", reject); child.once("exit", () => reject(new Error("测试内核提前退出")));
  }), 12000, "测试内核启动超时");
}
function request(port, targetPort, nonce, { method = "GET", host = "route.alaxee.test" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: `http://${host}:${targetPort}/${nonce}`,
      method, headers: { host: `${host}:${targetPort}`, connection: "close", ...(method === "POST" ? { "content-length": "4" } : {}) }, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body = (body + chunk).slice(0, 128); });
      res.on("end", () => resolve({ status: res.statusCode, body }));
      res.on("error", reject);
    });
    req.setTimeout(10000, () => req.destroy(new Error("测试请求超时")));
    req.once("error", reject);
    req.end(method === "POST" ? "test" : undefined);
  });
}

let child, dir;
const servers = [], sockets = new Set();
try {
  await requireIsolatedNetwork();
  dir = await mkdtemp(join(tmpdir(), "alaxee-smart-isolated-"));
  if (modelPath) {
    const info = await stat(modelPath);
    if (!info.isFile() || info.size !== 9345218) throw new Error("测试模型大小无效");
    const model = await readFile(modelPath);
    if (createHash("sha256").update(model).digest("hex") !== modelHash) throw new Error("测试模型校验失败");
    await writeFile(join(dir, "Model.bin"), model, { mode: 0o600 });
  }
  let directVisits = 0;
  let deliveredPosts = 0;
  let httpsVisits = 0;
  const tlsServer = https.createServer({
    cert: await readFile(new URL("../tests/fixtures/smart-routing/lab-cert.pem", import.meta.url)),
    key: await readFile(new URL("../tests/fixtures/smart-routing/lab-key.pem", import.meta.url))
  }, (req, res) => {
    if (req.url !== "/lab-https") { res.writeHead(404); res.end(); return; }
    httpsVisits++; res.writeHead(200, { "Cache-Control": "no-store" }); res.end("HTTPS_SMART_FIXTURE");
  });
  let secureConnections = 0;
  tlsServer.on("secureConnection", () => { secureConnections++; });
  servers.push(tlsServer);
  const tlsPort = await listen(tlsServer);
  const target = http.createServer((_req, res) => { directVisits++; res.end("LOCAL_ORIGIN"); });
  servers.push(target);
  const targetPort = await listen(target);
  async function upstream(name) {
    const stats = { edgeRequests: 0, tlsConnects: 0 };
    const server = http.createServer((req, res) => {
      try {
        const url = new URL(req.url);
        const edgeProbe = url.hostname === "route.alaxee.test" && url.pathname === "/lab-proxy";
        if (!edgeProbe && (!["route.alaxee.test", "127.0.0.1"].includes(url.hostname) || Number(url.port) !== targetPort)) throw new Error("not lab host");
        if (edgeProbe) { stats.edgeRequests++; res.end("PROXY_FIXTURE"); return; }
        if (req.method === "POST" && url.pathname === "/lab-post-drop") {
          let body = "";
          req.on("data", (chunk) => { body += chunk.toString(); if (body.length > 4) req.destroy(); });
          req.on("end", () => { if (body === "test") deliveredPosts++; req.socket.destroy(); });
        } else if (url.pathname === "/lab-http-error") {
          res.writeHead(502); res.end("LAB_UPSTREAM_ERROR");
        } else res.end(name);
      } catch { res.writeHead(403); res.end(); }
    });
    server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
    server.on("connect", (req, socket, head) => {
      if (req.url === `secure.alaxee.test:${tlsPort}` || req.url === `127.0.0.1:${tlsPort}`) {
        stats.tlsConnects++;
        // Only this fixed local fixture is reachable; no DNS or arbitrary
        // tunnelling. The public test certificate is trusted only by this Edge.
        const origin = net.connect(tlsPort, "127.0.0.1", () => {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) origin.write(head);
          socket.pipe(origin).pipe(socket);
        });
        socket.on("error", () => origin.destroy());
        origin.on("error", () => socket.destroy());
        socket.on("close", () => origin.destroy());
        return;
      }
      const allowedTarget = req.url === `127.0.0.1:${targetPort}` || /^route\.alaxee\.test:\d{1,5}$/.test(req.url);
      if (!allowedTarget) { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
      // Provide a valid origin response for HTTP over the tunnel without
      // opening any outgoing socket, while revealing the fixture node only.
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      let data = head.toString(), handled = false;
      const handle = (chunk) => {
        data += chunk.toString();
        const headerEnd = data.indexOf("\r\n\r\n");
        if (!handled && headerEnd !== -1) {
          if (/^POST \/lab-post-drop(?:\s|\?)/.test(data)) {
            // Count only after the entire synthetic body has reached the node;
            // seeing the method line alone does not prove delivery.
            const body = data.slice(headerEnd + 4);
            if (body.length < 4) return;
            handled = true;
            if (body === "test") deliveredPosts++;
            socket.destroy();
          } else {
            handled = true;
            const edgeProbe = /^GET \/lab-proxy(?:\s|\?)/.test(data);
            const httpError = /^GET \/lab-http-error(?:\s|\?)/.test(data);
            if (edgeProbe) stats.edgeRequests++;
            const body = edgeProbe ? "PROXY_FIXTURE" : httpError ? "LAB_UPSTREAM_ERROR" : name;
            socket.end(`HTTP/1.1 ${httpError ? "502 Bad Gateway" : "200 OK"}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
          }
        }
        if (data.length > 16384) socket.destroy();
      };
      socket.on("data", handle);
      if (data) handle(Buffer.alloc(0));
    });
    servers.push(server);
    return { name, server, stats, port: await listen(server) };
  }
  const a = await upstream("LAB_A"), b = await upstream("LAB_B");
  const mixed = await unusedPort(), controller = await unusedPort();
  if (mixed === controller) throw new Error("测试端口冲突");
  const secret = randomBytes(24).toString("hex");
  const config = join(dir, "config.yaml");
  await writeFile(config, `mode: rule\nmixed-port: ${mixed}\nbind-address: 127.0.0.1\nallow-lan: false\nipv6: false\nexternal-controller: 127.0.0.1:${controller}\nsecret: "${secret}"\ndns:\n  enable: false\ntun:\n  enable: false\ngeo-auto-update: false\nproxies:\n  - { name: LAB_A, type: http, server: 127.0.0.1, port: ${a.port} }\n  - { name: LAB_B, type: http, server: 127.0.0.1, port: ${b.port} }\nproxy-groups:\n  - name: LAB_SMART\n    type: smart\n    proxies: [LAB_A, LAB_B]\n    url: http://127.0.0.1:${targetPort}/health\n    interval: 0\n    lazy: true\n    uselightgbm: ${Boolean(modelPath)}\n    collectdata: ${Boolean(modelPath)}\n    prefer-asn: false\n    empty-fallback: REJECT\nrules:\n  - MATCH,LAB_SMART\n`, { mode: 0o600 });
  child = spawn(binary, ["-d", dir, "-f", config], { stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: dir, LANG: "C", PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  await waitReady(child, mixed, controller, Boolean(modelPath));
  // Drain logs without outputting paths, URLs, the random secret, or names.
  child.stdout.resume(); child.stderr.resume();
  const groups = await readSmartGroups({ port: controller, secret });
  if (groups.length !== 1 || groups[0].name !== "LAB_SMART" || groups[0].count !== 2 || groups[0].pinState !== "automatic") {
    throw new Error("测试内核未识别未固定的双节点 Smart 组");
  }
  async function runEdge() {
    if (!browserPath) return;
    // This launches a separate disposable Edge extension, in this same network
    // namespace. Only local fixtures and the test mixed port are available.
    const browserScript = new URL("./extension-proxy-lab.mjs", import.meta.url).pathname;
    const beforeTls = a.stats.tlsConnects + b.stats.tlsConnects, beforeVisits = httpsVisits;
    const browser = spawn(process.execPath, [browserScript, browserPath], {
      stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "C",
        ALAXEE_LAB_OBSERVE: "1", ALAXEE_LAB_HEADED: "1", SMART_LAB_NO_SANDBOX: "1",
        ALAXEE_LAB_LOCAL_PROXY_PORT: String(mixed), ALAXEE_LAB_HTTPS_PORT: String(tlsPort),
        ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
        ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
        ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) }
    });
    let browserLog = "";
    const collect = (chunk) => { browserLog = (browserLog + chunk.toString()).slice(-6000); };
    browser.stdout.on("data", collect); browser.stderr.on("data", collect);
    const result = await withTimeout(new Promise((resolveExit, reject) => {
      browser.once("error", reject); browser.once("exit", (code) => resolveExit(code));
    }), 120000, "隔离 Edge 联合实验超时").catch((error) => { browser.kill("SIGKILL"); throw error; });
    if (result !== 0 || !browserLog.includes("产品 PAC 的合成代理请求通过外部本机测试混合端口到达测试节点") ||
        !browserLog.includes("隔离 HTTPS 请求在 Edge 中完成") || a.stats.tlsConnects + b.stats.tlsConnects <= beforeTls || httpsVisits <= beforeVisits) {
      throw new Error(`Edge 与 Smart 联合实验失败：${browserLog.slice(-2000)}`);
    }
    console.log("隔离 Edge 扩展的产品 PAC 将合成 HTTP 和 HTTPS 请求交给 Smart 混合端口及本机测试节点。");
  }
  await runEdge();
  // Test the handshake-only alternative against the same pinned Smart group.
  // The fixture is 127.0.0.1 and the public CA only validates that fixture.
  const beforeHandshakes = secureConnections, beforeTlsProxies = a.stats.tlsConnects + b.stats.tlsConnects;
  const beforeHttpVisits = httpsVisits;
  const ca = await readFile(new URL("../tests/fixtures/smart-routing/lab-cert.pem", import.meta.url));
  const directTls = await probeLabRoute({ targetPort: tlsPort, ca, handshakeOnly: true });
  const proxyTls = await probeLabRoute({ targetPort: tlsPort, proxyPort: mixed, ca, handshakeOnly: true });
  if (directTls.evidence !== "tls-handshake" || proxyTls.evidence !== "tls-handshake" ||
      secureConnections < beforeHandshakes + 2 || a.stats.tlsConnects + b.stats.tlsConnects <= beforeTlsProxies ||
      httpsVisits !== beforeHttpVisits) throw new Error("本机 TLS 握手对照未满足预期");
  console.log("本机直连及 Smart 路径均完成仅 TLS 握手，未发送 HTTP 请求；不能据此判断网站适合直连。");
  const first = await request(mixed, targetPort, "before");
  const selected = [a, b].find((x) => first.status === 200 && first.body === x.name);
  if (!selected) throw new Error("Smart 组未通过实验节点返回预期响应");
  // Close the selected node and its existing sockets. New requests are unique
  // synthetic GETs; this deliberately does not replay a real user request.
  for (const socket of sockets) socket.destroy();
  await close(selected.server);
  const remaining = selected === a ? b : a;
  let switched = false;
  let attempts = 0;
  while (!switched && attempts < 4) {
    attempts++;
    const result = await request(mixed, targetPort, `after${attempts}`).catch(() => null);
    switched = result?.status === 200 && result.body === remaining.name;
  }
  if (!switched) throw new Error("后续实验请求未能使用另一节点");
  if (browserPath) {
    const beforeRemaining = remaining.stats.edgeRequests;
    const beforeClosed = selected.stats.edgeRequests;
    const beforeRemainingTls = remaining.stats.tlsConnects;
    const beforeClosedTls = selected.stats.tlsConnects;
    await runEdge();
    if (remaining.stats.edgeRequests <= beforeRemaining || selected.stats.edgeRequests !== beforeClosed ||
        remaining.stats.tlsConnects <= beforeRemainingTls || selected.stats.tlsConnects !== beforeClosedTls) {
      throw new Error("节点故障后的 Edge 请求未在剩余节点确认");
    }
    console.log("关闭一个节点后，新的 Edge HTTP 和 HTTPS 合成请求到达剩余节点。");
  }
  // The remaining node can connect but deliberately returns an application
  // error. A 502 from the proxy chain must not be mistaken for a successful
  // switch or assumed to have triggered a browser-side direct fallback.
  const httpError = await request(mixed, targetPort, "lab-http-error");
  if (httpError.status !== 502 || httpError.body !== "LAB_UPSTREAM_ERROR" || directVisits !== 0) {
    throw new Error("合成上游 HTTP 错误对照未符合预期");
  }
  // Synthetic non-idempotent request: upstream accepts it and then drops the
  // connection. The lab sends it once, and checks fixture delivery counts;
  // this is not a claim about every kernel/network failure.
  const postResult = await request(mixed, targetPort, "lab-post-drop", { method: "POST" }).catch(() => null);
  if (postResult?.status === 200 || deliveredPosts !== 1) throw new Error(`合成 POST 断连实验结果不符合预期：收到次数=${deliveredPosts}`);
  for (const socket of sockets) socket.destroy();
  await close(remaining.server);
  const noNodes = await request(mixed, targetPort, "all-down", { host: "127.0.0.1" }).catch(() => null);
  if (noNodes?.status === 200 || noNodes?.body === "LOCAL_ORIGIN" || directVisits !== 0) throw new Error("所有节点关闭时不应访问本机来源");
  if (modelPath) console.log("已载入固定校验的公开测试模型；测试组启用了 LightGBM 和数据收集，数据仅为临时合成样本。");
  console.log(`隔离 Smart 组：节点关闭后第 ${attempts} 个新实验请求使用另一节点；两个节点关闭后未访问直连来源。`);
  console.log("节点返回合成 HTTP 502 原样到达请求方，未访问测试直连来源。");
  console.log("合成 POST 的完整请求体在测试节点收到一次后断连，不代表所有请求都不会被重试。");
  console.log("不代表真实 Clash Party、所有故障或原请求能够透明恢复。");
} catch (error) {
  console.error(`隔离 Smart 实验未通过：${error.message}`);
  process.exitCode = 1;
} finally {
  for (const socket of sockets) socket.destroy();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await withTimeout(exited, 2000, "退出超时").catch(() => child.kill("SIGKILL"));
  }
  for (const server of servers) await close(server).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
}
