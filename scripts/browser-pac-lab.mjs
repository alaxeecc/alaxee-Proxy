/**
 * Optional browser networking lab; never loaded by the extension.
 * Usage: node scripts/browser-pac-lab.mjs /path/to/chromium-or-edge
 * Uses only temporary files, local servers and invented .alaxee.test hosts.
 * Requires a browser build supporting PAC in headless mode and Node.js 22+.
 * ALAXEE_LAB_MIHOMO optionally inserts an isolated ordinary mihomo process
 * between the browser and the local simulated HTTP upstream. Never runs Smart.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { readFile } from "node:fs/promises";
import { createHash, X509Certificate } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPacScript } from "../src/core.js";

const binary = process.argv[2];
if (!binary || typeof WebSocket !== "function") {
  console.error("用法：node scripts/browser-pac-lab.mjs 浏览器可执行文件路径（需要 Node.js 22 或更新版本）");
  process.exit(2);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}
function close(server) {
  return new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
}
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); })])
    .finally(() => clearTimeout(timer));
}
function devtoolsUrl(child) {
  return withTimeout(new Promise((resolve, reject) => {
    let text = "";
    child.stderr.on("data", (chunk) => {
      text = (text + chunk.toString()).slice(-8192);
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(text);
      if (match) resolve(match[1]);
    });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("浏览器提前退出")));
  }), 12000, "浏览器启动超时");
}

async function launchLabMihomo(binary, upstreamPort) {
  // Reserve an ephemeral candidate. If another process races to bind it, the
  // child cannot report successful startup and the experiment fails closed.
  const probe = net.createServer();
  const port = await listen(probe);
  await close(probe);
  const dir = await mkdtemp(join(tmpdir(), "alaxee-mihomo-route-lab-"));
  const config = join(dir, "config.yaml");
  const content = `mode: rule\nmixed-port: ${port}\nbind-address: 127.0.0.1\nallow-lan: false\nipv6: false\nexternal-controller: ""\ndns:\n  enable: false\ntun:\n  enable: false\ngeo-auto-update: false\nproxies:\n  - name: LAB-UPSTREAM\n    type: http\n    server: 127.0.0.1\n    port: ${upstreamPort}\nrules:\n  - MATCH,LAB-UPSTREAM\n`;
  try { await writeFile(config, content, { mode: 0o600 }); }
  catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
  const child = spawn(binary, ["-d", dir, "-f", config], {
    stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "C" }
  });
  return { child, dir, port };
}

function waitLabMihomo(child, port) {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => done(new Error("测试 mihomo 启动超时")), 10000);
    function onData(chunk) {
      text = (text + chunk.toString()).slice(-8192);
      if (text.includes(`Mixed(http+socks) proxy listening at: 127.0.0.1:${port}`)) done();
    }
    const onError = (error) => done(error);
    const onExit = () => done(new Error("测试 mihomo 提前退出"));
    function done(error) {
      clearTimeout(timer);
      child.stdout.off("data", onData); child.stderr.off("data", onData);
      child.off("error", onError); child.off("exit", onExit);
      // Drain any further local-only logs without printing request metadata.
      child.stdout.resume(); child.stderr.resume();
      if (error) reject(error); else resolve();
    }
    child.stdout.on("data", onData); child.stderr.on("data", onData);
    child.once("error", onError); child.once("exit", onExit);
  });
}

async function connect(url) {
  const socket = new WebSocket(url);
  await withTimeout(new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  }), 5000, "浏览器调试连接失败");
  const pending = new Map();
  const events = new Set();
  let id = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id); pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message)); else entry.resolve(message.result);
    } else if (message.method) {
      for (const listener of events) listener(message);
    }
  });
  return {
    async send(method, params = {}, sessionId) {
      const messageId = ++id;
      const result = new Promise((resolve, reject) => pending.set(messageId, { resolve, reject }));
      socket.send(JSON.stringify({ id: messageId, method, params, ...(sessionId ? { sessionId } : {}) }));
      try { return await withTimeout(result, 8000, `${method} 超时`); }
      finally { pending.delete(messageId); }
    },
    waitLoad(sessionId) {
      let listener;
      let timer;
      const cancel = () => { clearTimeout(timer); events.delete(listener); };
      const promise = new Promise((resolve, reject) => {
        listener = (message) => {
          if (message.sessionId === sessionId && message.method === "Page.loadEventFired") { cancel(); resolve(); }
        };
        events.add(listener);
        timer = setTimeout(() => { cancel(); reject(new Error("网页加载超时")); }, 8000);
      });
      return { promise, cancel };
    },
    trackResponse(sessionId, url) {
      let status = null;
      let remoteAddress = null;
      let remotePort = null;
      const listener = (message) => {
        if (message.sessionId === sessionId && message.method === "Network.responseReceived" && message.params?.response?.url === url) {
          status = message.params.response.status;
          remoteAddress = message.params.response.remoteIPAddress ?? null;
          remotePort = message.params.response.remotePort ?? null;
        }
      };
      events.add(listener);
      return { get status() { return status; }, get remoteAddress() { return remoteAddress; },
        get remotePort() { return remotePort; }, cancel: () => events.delete(listener) };
    },
    waitRequestFailure(sessionId, url) {
      let listener;
      let timer;
      const ids = new Set();
      const cancel = () => { clearTimeout(timer); events.delete(listener); };
      const promise = new Promise((resolve, reject) => {
        listener = (message) => {
          if (message.sessionId !== sessionId) return;
          if (message.method === "Network.requestWillBeSent" && message.params?.request?.url === url) {
            ids.add(message.params.requestId);
          }
          if (message.method === "Network.loadingFailed" && ids.has(message.params?.requestId)) {
            cancel(); resolve(message.params);
          }
        };
        events.add(listener);
        timer = setTimeout(() => { cancel(); reject(new Error("浏览器未报告测试请求失败")); }, 8000);
      });
      return { promise, cancel };
    },
    close() { socket.close(); }
  };
}

let browser;
let mihomoLab;
let cdp;
let directServer;
let proxiedHttpServer;
let proxyServer;
let backupServer;
let httpsServer;
let profile;
let pacRequests = 0;
const directVisits = [];
const httpsVisits = [];
let droppedRequests = 0;
let connectRequests = 0;
const proxySockets = new Set();
const backupSockets = new Set();
let backupVisits = 0;
let backupConnects = 0;
try {
  let pac = "";
  directServer = http.createServer((request, response) => {
    if (request.url === "/routing.pac" && request.headers.host?.startsWith("127.0.0.1:")) {
      pacRequests++;
      response.writeHead(200, { "Content-Type": "application/x-ns-proxy-autoconfig" });
      response.end(pac);
    } else if (request.url === "/drop") {
      droppedRequests++;
      request.socket.destroy();
    } else if (request.url === "/") {
      directVisits.push(request.headers.host);
      response.end("DIRECT_LAB");
    }
    else { response.writeHead(404); response.end(); }
  });
  const cert = await readFile(new URL("../tests/fixtures/smart-routing/lab-cert.pem", import.meta.url));
  const key = await readFile(new URL("../tests/fixtures/smart-routing/lab-key.pem", import.meta.url));
  const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
  const labKeyHash = createHash("sha256").update(spki).digest("base64");
  httpsServer = https.createServer({ cert, key }, (request, response) => {
    httpsVisits.push(request.headers.host);
    if (request.url === "/") response.end("HTTPS_LAB");
    else { response.writeHead(404); response.end(); }
  });
  const httpsPort = await listen(httpsServer);
  const directPort = await listen(directServer);
  proxiedHttpServer = http.createServer((_request, response) => response.end("PROXY_LAB"));
  const proxiedHttpPort = await listen(proxiedHttpServer);
  proxyServer = http.createServer((request, response) => {
    try {
      const target = new URL(request.url);
      if (!target.hostname.endsWith(".alaxee.test")) throw new Error("not a lab target");
      response.end("PROXY_LAB");
    } catch { response.writeHead(403); response.end(); }
  });
  proxyServer.on("connection", (socket) => {
    proxySockets.add(socket);
    socket.once("close", () => proxySockets.delete(socket));
  });
  proxyServer.on("connect", (request, socket, head) => {
    // Mihomo's HTTP outbound can CONNECT even for plain HTTP. Restrict
    // tunnelling to the two fixture ports and never resolve a real host.
    const isTls = request.url?.endsWith(`:${httpsPort}`);
    const isPlain = request.url?.endsWith(`:${directPort}`);
    if (!/^[a-z0-9.-]+\.alaxee\.test:\d+$/.test(request.url ?? "") || (!isTls && !isPlain)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    if (isTls) connectRequests++;
    const upstream = net.connect(isTls ? httpsPort : proxiedHttpPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });
  const upstreamPort = await listen(proxyServer);
  backupServer = http.createServer((request, response) => {
    try {
      const target = new URL(request.url);
      if (!target.hostname.endsWith(".alaxee.test") || Number(target.port) !== directPort) throw new Error("not a lab target");
      backupVisits++;
      response.end("BACKUP_LAB");
    } catch { response.writeHead(403); response.end(); }
  });
  backupServer.on("connection", (socket) => {
    backupSockets.add(socket);
    socket.once("close", () => backupSockets.delete(socket));
  });
  backupServer.on("connect", (request, socket, head) => {
    // Only the isolated TLS fixture is reachable via the backup proxy.
    if (!/^[a-z0-9.-]+\.alaxee\.test:\d+$/.test(request.url ?? "") ||
        !request.url.endsWith(`:${httpsPort}`)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    backupConnects++;
    const upstream = net.connect(httpsPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });
  const backupPort = await listen(backupServer);
  let proxyPort = upstreamPort;
  if (process.env.ALAXEE_LAB_MIHOMO) {
    mihomoLab = await launchLabMihomo(process.env.ALAXEE_LAB_MIHOMO, upstreamPort);
    await waitLabMihomo(mihomoLab.child, mihomoLab.port);
    proxyPort = mihomoLab.port;
    console.log("代理路径：隔离普通 mihomo → 本机模拟上游");
  }
  const now = Date.now();
  const transientExpiry = now + 8000;
  pac = buildPacScript({ mode: "proxy", host: "127.0.0.1", port: proxyPort, scheme: "http",
    failoverEndpoints: [{ host: "127.0.0.1", port: backupPort, scheme: "http" }],
    whitelist: [{ host: "manual.alaxee.test", includeSubdomains: false }], blacklist: [{ host: "forced.alaxee.test", includeSubdomains: false }],
    smartRoutingEnabled: true, smartRoutingConsent: true, smartDirectRoutes: [
      { host: "direct.alaxee.test", createdAt: now - 1000, expiresAt: now + 300000 },
      { host: "forced.alaxee.test", createdAt: now - 1000, expiresAt: now + 300000 },
      { host: "expired.alaxee.test", createdAt: now - 2000, expiresAt: now - 1000 },
      { host: "temporary.alaxee.test", createdAt: now - 1000, expiresAt: transientExpiry }
    ] });
  profile = await mkdtemp(join(tmpdir(), "alaxee-browser-lab-"));
  const flags = ["--headless=new", "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--no-first-run",
    "--remote-debugging-port=0", `--ignore-certificate-errors-spki-list=${labKeyHash}`, `--user-data-dir=${profile}`, `--proxy-pac-url=http://127.0.0.1:${directPort}/routing.pac`,
    "--host-resolver-rules=MAP *.alaxee.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"];
  if (process.env.SMART_LAB_NO_SANDBOX === "1") flags.push("--no-sandbox");
  browser = spawn(binary, flags, { stdio: ["ignore", "ignore", "pipe"] });
  cdp = await connect(await devtoolsUrl(browser));
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Network.enable", {}, sessionId);
  async function expectRoute(host, expected, { secure = false } = {}) {
    const url = `${secure ? "https" : "http"}://${host}:${secure ? httpsPort : directPort}/`;
    const load = cdp.waitLoad(sessionId);
    const response = cdp.trackResponse(sessionId, url);
    try {
      const navigation = await cdp.send("Page.navigate", { url }, sessionId);
      if (navigation.errorText) throw new Error(`测试导航失败：${navigation.errorText}`);
      await load.promise;
      const result = await cdp.send("Runtime.evaluate", { expression: "document.body && document.body.textContent", returnByValue: true }, sessionId);
      if (result.result?.value !== expected) throw new Error(`路由不符合预期：${host}；浏览器可能未加载 PAC`);
      console.log(`${secure ? "HTTPS " : ""}${host}: ${expected}`);
      return { address: response.remoteAddress, port: response.remotePort };
    } finally { load.cancel(); response.cancel(); }
  }
  const cases = [["unknown.alaxee.test", "PROXY_LAB"], ["direct.alaxee.test", "DIRECT_LAB"],
    ["child.direct.alaxee.test", "PROXY_LAB"], ["forced.alaxee.test", "PROXY_LAB"],
    ["manual.alaxee.test", "DIRECT_LAB"], ["expired.alaxee.test", "PROXY_LAB"]];
  for (const [host, expected] of cases) await expectRoute(host, expected);
  // The PAC stays installed while the entry expires; a new request must then
  // use the proxy, not an old cached decision or the DIRECT route.
  if (Date.now() >= transientExpiry) throw new Error("浏览器启动过慢，未能验证有效期内直连");
  await expectRoute("temporary.alaxee.test", "DIRECT_LAB");
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, transientExpiry - Date.now()) + 100));
  await expectRoute("temporary.alaxee.test", "PROXY_LAB");
  if (!pacRequests) throw new Error("浏览器未读取 PAC，测试不能算通过");
  // HTTPS exercises CONNECT separately from plain HTTP. The fixture certificate
  // is self-signed and the browser trusts only this public test key for the lab.
  const beforeDirect = connectRequests;
  const directRemote = await expectRoute("direct.alaxee.test", "HTTPS_LAB", { secure: true });
  if (connectRequests !== beforeDirect) throw new Error("HTTPS 直连错误使用了测试代理");
  const proxyRemote = await expectRoute("unknown.alaxee.test", "HTTPS_LAB", { secure: true });
  if (connectRequests !== beforeDirect + 1) throw new Error("HTTPS 代理未使用测试 CONNECT");
  console.log("HTTPS 本地 CONNECT 与直连均完成（仅信任测试证书公钥）");
  const classifyRemote = (remote) => remote.address !== "127.0.0.1" ? "其他或未提供" :
    remote.port === httpsPort ? "测试目标端口" : remote.port === proxyPort ? "浏览器代理端口" : "其他本机端口";
  console.log(`CDP HTTPS 远端信息：直连=${classifyRemote(directRemote)}；代理=${classifyRemote(proxyRemote)}（仅实验观察）`);
  // Observe a real browser-side failure on the direct lab origin. This checks
  // event correlation only; DevTools events are not extension webRequest events.
  const failedUrl = `http://direct.alaxee.test:${directPort}/drop`;
  const failure = cdp.waitRequestFailure(sessionId, failedUrl);
  let failureResult;
  let failedNavigation;
  try {
    [failedNavigation, failureResult] = await Promise.all([
      cdp.send("Page.navigate", { url: failedUrl }, sessionId), failure.promise
    ]);
  } finally { failure.cancel(); }
  if (!failedNavigation.errorText || !failureResult.errorText || droppedRequests < 1) {
    throw new Error("直连故障事件未与本机测试请求对应");
  }
  console.log(`直连故障事件：${failureResult.errorText}；本机收到 ${droppedRequests} 次请求`);
  // With direct fallback disabled, a dead endpoint must not send the next
  // default-routed navigation to the local origin. It must fail closed.
  for (const socket of proxySockets) socket.destroy();
  await close(proxyServer);
  if (!mihomoLab) {
    // A closed local proxy is a browser-level connection error. Verify that
    // Chromium tries the backup, then close it too before the leak check.
    await expectRoute("backup.alaxee.test", "BACKUP_LAB");
    await expectRoute("backup-tls.alaxee.test", "HTTPS_LAB", { secure: true });
    if (backupVisits !== 1 || backupConnects !== 1 ||
        !httpsVisits.includes(`backup-tls.alaxee.test:${httpsPort}`) ||
        directVisits.some((host) => host === `backup.alaxee.test:${directPort}`)) {
      throw new Error("浏览器未按预期使用备用端点");
    }
    console.log("本机代理连接失败：浏览器的 HTTP 与 HTTPS 均使用备用端点");
    for (const socket of backupSockets) socket.destroy();
    await close(backupServer);
  }
  if (mihomoLab) {
    // With CONNECT, an upstream failure can surface as a tunnel error rather
    // than an HTTP page. Check separately that it did not contact the backup.
    const tlsUrl = `https://closed-tls.alaxee.test:${httpsPort}/`;
    const failure = cdp.waitRequestFailure(sessionId, tlsUrl);
    try {
      const [navigation, event] = await Promise.all([
        cdp.send("Page.navigate", { url: tlsUrl }, sessionId), failure.promise
      ]);
      if (!navigation.errorText || !event.errorText || backupConnects !== 0 ||
          httpsVisits.includes(`closed-tls.alaxee.test:${httpsPort}`)) {
        throw new Error("mihomo HTTPS 上游故障的结果不符合预期");
      }
      console.log("mihomo HTTPS 上游错误：浏览器未尝试备用端点");
    } finally { failure.cancel(); }
  }
  const closedUrl = `http://closed.alaxee.test:${directPort}/`;
  const load = cdp.waitLoad(sessionId);
  const response = cdp.trackResponse(sessionId, closedUrl);
  try {
    const navigation = await cdp.send("Page.navigate", { url: closedUrl }, sessionId);
    if (!navigation.errorText) await load.promise;
    // A proxy can surface an upstream failure as an HTTP error rather than a
    // browser network error. Both are valid provided origin was not contacted.
    if ((!navigation.errorText && !(response.status >= 400)) ||
        directVisits.some((host) => host === `closed.alaxee.test:${directPort}`)) {
      throw new Error("代理不可用时默认路由未按预期关闭");
    }
    if (mihomoLab && (backupVisits !== 0 || backupConnects !== 0)) throw new Error("mihomo 上游返回错误后意外触发备用端点");
    if (mihomoLab) console.log("mihomo 上游错误：浏览器未尝试备用端点");
    console.log(navigation.errorText ? "关闭上游后：浏览器报告网络错误" : `关闭上游后：浏览器收到 HTTP ${response.status}`);
  } finally { load.cancel(); response.cancel(); }
  console.log("代理不可用：默认路由未回退直连");
  console.log("本机浏览器 PAC 测试通过；不代表真实 Edge、Clash 或网页性能已验证。");
} catch (error) {
  const detail = error.message.startsWith("路由不符合预期") && !pacRequests ? "；浏览器未请求本机 PAC" : "";
  console.error(`本机浏览器 PAC 测试未通过：${error.message}${detail}`);
  process.exitCode = 1;
} finally {
  cdp?.close();
  if (browser && browser.exitCode === null) {
    const exited = new Promise((resolve) => browser.once("exit", resolve));
    browser.kill("SIGTERM");
    await withTimeout(exited, 2000, "浏览器关闭超时").catch(() => { browser.kill("SIGKILL"); });
  }
  for (const socket of proxySockets) socket.destroy();
  for (const socket of backupSockets) socket.destroy();
  if (mihomoLab?.child?.pid && mihomoLab.child.exitCode === null && mihomoLab.child.signalCode === null) {
    const exited = new Promise((resolve) => mihomoLab.child.once("exit", resolve));
    mihomoLab.child.kill("SIGTERM");
    await withTimeout(exited, 2000, "mihomo 关闭超时").catch(() => { mihomoLab.child.kill("SIGKILL"); });
  }
  if (mihomoLab?.dir) await rm(mihomoLab.dir, { recursive: true, force: true });
  if (directServer?.listening) await close(directServer);
  if (proxiedHttpServer?.listening) await close(proxiedHttpServer);
  if (httpsServer?.listening) await close(httpsServer);
  if (proxyServer?.listening) await close(proxyServer);
  if (backupServer?.listening) await close(backupServer);
  if (profile) await rm(profile, { recursive: true, force: true });
}
