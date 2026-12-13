/**
 * Optional isolated *extension* compatibility lab. Node 22+, an explicitly
 * supplied trusted full Chromium/Edge binary and (for some systems) a display
 * are required. A headless-shell binary without extension support must fail.
 *
 * Uses a disposable profile and only the packaged runtime closure. No user
 * browser profile, real proxy, controller, credentials or network target is
 * touched. The normal test verifies proxy settings only. ALAXEE_LAB_OBSERVE=1
 * additionally adds test-only webRequest permission and uses two loopback HTTP
 * fixtures and a disposable local TLS fixture; it does not test real routes
 * or the behavior of real proxy services.
 */
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveRuntimeFiles } from "./runtime-files.mjs";
import { buildChromeProxyConfig } from "../src/core.js";
import { createAlternatingLab } from "./smart-alternating-lab.mjs";

const binary = process.argv[2];
if (!binary || typeof WebSocket !== "function") {
  console.error("用法：node scripts/extension-proxy-lab.mjs 完整浏览器可执行文件路径（需要 Node.js 22 或更新版本）");
  process.exit(2);
}
const root = resolve(import.meta.dirname, "..");
class OptionalDnrUnavailable extends Error {}
const timeout = (promise, ms, message) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
};
async function devtoolsUrl(child) {
  let text = "";
  return timeout(new Promise((resolveUrl, reject) => {
    child.stderr.on("data", (chunk) => {
      text = (text + chunk.toString()).slice(-8192);
      const found = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(text);
      if (found) resolveUrl(found[1]);
    });
    child.once("error", reject);
    child.once("exit", () => reject(new Error(`浏览器提前退出：${text.slice(-2500)}`)));
  }), 60000, "浏览器启动超时").catch((error) => { throw new Error(`${error.message}：${text.slice(-2500)}`); });
}
async function createCdp(url) {
  const socket = new WebSocket(url);
  await timeout(new Promise((resolveOpen, reject) => {
    socket.addEventListener("open", resolveOpen, { once: true });
    socket.addEventListener("error", (event) => reject(new Error(`调试 WebSocket 错误：${event.error?.message || event.message || "未知原因"}`)), { once: true });
  }), 20000, "调试连接失败");
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    if (message.error) item.reject(new Error(message.error.message));
    else item.resolve(message.result);
  });
  return {
    async send(method, params = {}, sessionId) {
      const id = ++nextId;
      const promise = new Promise((resolveResponse, reject) => pending.set(id, { resolve: resolveResponse, reject }));
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      try { return await timeout(promise, 5000, `${method} 超时`); }
      finally { pending.delete(id); }
    },
    close() { socket.close(); }
  };
}

const observe = process.env.ALAXEE_LAB_OBSERVE === "1";
// This is only a capability test in a disposable profile and copied manifest.
// The product does not request debugger permission or inspect user tabs.
const debuggerContextLab = process.env.ALAXEE_LAB_DEBUGGER_CONTEXT === "1";
// Only a separate disposable browser profile is modified and restarted for
// this opt-in control. Never modify a real profile or enable InPrivate for a user.
const inPrivateEnabledLab = process.env.ALAXEE_LAB_INPRIVATE_ENABLED === '1';
// Investigational variant: this currently fails closed on Edge when events are
// not observed after the optional API grant. It is not part of standard CI.
const optionalApi = observe && process.env.ALAXEE_LAB_OPTIONAL_API === "1";
const hostTransitionLab = process.env.ALAXEE_LAB_OPTIONAL_HOST_TRANSITION === "1";
if (inPrivateEnabledLab && (!observe || process.env.ALAXEE_LAB_ALTERNATE !== '1' || optionalApi || hostTransitionLab || process.env.ALAXEE_LAB_HEADED !== '1')) {
  console.error('隐私窗口授权对照仅在独立有界实验中运行'); process.exit(2);
}
const hostUiLab = process.env.ALAXEE_LAB_HOST_UI === "1";
const hostUiRequiredApi = hostUiLab && process.env.ALAXEE_LAB_HOST_UI_REQUIRED_API === "1";
const hostFirstLab = hostUiLab && process.env.ALAXEE_LAB_HOST_FIRST === "1";
const combinedGrantLab = hostUiLab && process.env.ALAXEE_LAB_COMBINED_GRANT === "1";
// Broader optional-host declaration only in a disposable extension/profile;
// the host resolver still prevents access to non-fixture external hosts.
const allHostsLab = process.env.ALAXEE_LAB_ALL_HOSTS === '1';
if (allHostsLab && (!hostUiLab || hostFirstLab || combinedGrantLab)) {
  console.error('全部 host 对照需要独立的首次授权实验'); process.exit(2);
}
// Separate disposable-profile experiment; never reload a user's extension.
const extensionReloadLab = hostUiLab && process.env.ALAXEE_LAB_EXTENSION_RELOAD === '1';
// Investigate Chromium's internal request-proxy activation only. This unused
// required API permission belongs solely to the disposable test manifest.
const dnrControlLab = hostUiLab && process.env.ALAXEE_LAB_DNR_CONTROL === '1';
// Separate required host-scoped DNR control, never part of the product. Unlike
// the earlier unfinished optional-permission UI experiment this declaration
// is present before the disposable browser starts and never installs rules.
const dnrHostControlLab = hostUiLab && process.env.ALAXEE_LAB_DNR_HOST_CONTROL === '1';
if (dnrControlLab && dnrHostControlLab) { console.error('DNR 对照必须独立进行'); process.exit(2); }
// Test-only optional DNR, combined with optional webRequest and a synthetic
// host. Never included in the production manifest or suggested to the user.
const optionalDnrLab = process.env.ALAXEE_LAB_OPTIONAL_DNR === '1';
if (optionalDnrLab && (!combinedGrantLab || dnrControlLab || dnrHostControlLab || hostUiRequiredApi)) {
  console.error('可选 DNR 对照需要单独的组合授权实验'); process.exit(2);
}
if ((hostFirstLab && hostUiRequiredApi) || (combinedGrantLab && (hostUiRequiredApi || hostFirstLab))) {
  console.error("权限顺序对照必须独立使用可选 API"); process.exit(2);
}
if (hostUiLab && (!optionalApi || hostTransitionLab || process.env.ALAXEE_LAB_RESTART_AFTER_GRANT === "1" || process.env.ALAXEE_LAB_HEADED !== "1" || !process.env.DISPLAY)) {
  console.error("首次 host 授权实验需要独立有显示的隔离浏览器"); process.exit(2);
}
if (hostTransitionLab && (!optionalApi || process.env.ALAXEE_LAB_RESTART_AFTER_GRANT !== "1")) {
  console.error("可选 host 迁移实验必须启用可选 API 和隔离浏览器重启"); process.exit(2);
}
const httpsPort = process.env.ALAXEE_LAB_HTTPS_PORT;
if (httpsPort && (!observe || !/^\d{1,5}$/.test(httpsPort) || Number(httpsPort) < 1 || Number(httpsPort) > 65535)) {
  console.error("隔离 HTTPS 测试端口无效"); process.exit(2);
}
let dir, child, cdp;
const servers = [];
let proxiedAssetCount = 0, directAssetCount = 0, postBodies = 0, directFallbackHits = 0;
let recoveryDirectFailures = 0, recoveryProxyFailures = 0, recoveryNextDirect = 0, recoveryNextProxy = 0;
let inFlightResponse, inFlightDirect = 0, inFlightProxy = 0;
let inFlightFailureResponse, inFlightFailureDirect = 0, inFlightFailureProxy = 0;
let unpermittedAssetHits = 0;
let alternatingDirect = 0, alternatingProxy = 0, alternatingFailureDirect = 0, alternatingFailureProxy = 0;
let alternatingHeldResponse, alternatingHeldProxy = 0, alternatingHeldDirect = 0;
let trialPostProxy = 0, trialPostDirect = 0;
let permissionDropDirect = 0, permissionDropProxy = 0;
const aliasHosts = {};
const pixel = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
async function startFixture(label) {
  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, `http://${req.headers.host}`); } catch { res.writeHead(400); res.end(); return; }
    const hostname = url.hostname.replace(/\.$/, "");
    if (hostname === '127.0.0.1' && url.pathname === '/lab-sw-page' && label === 'DIRECT_FIXTURE') {
      res.writeHead(200, {'Content-Type':'text/html','Cache-Control':'no-store'});
      res.end('<!doctype html><title>Fixture service worker</title><body>FIXTURE_SW_PAGE</body>');
    } else if (hostname === '127.0.0.1' && url.pathname === '/lab-fixture-sw.js' && label === 'DIRECT_FIXTURE') {
      res.writeHead(200, {'Content-Type':'application/javascript','Cache-Control':'no-store'});
      res.end(`self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
        self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
        self.addEventListener('message', event => {
          if (event.data?.type !== 'FIXTURE_NETWORK' || !event.ports[0]) return;
          const target = new URL(event.data.url);
          if (target.hostname !== 'route.alaxee.test' || target.pathname !== '/lab-alternating') return;
          event.waitUntil(fetch(target.href, {cache:'no-store'}).then(r => r.text()).then(
            body => event.ports[0].postMessage(body), () => event.ports[0].postMessage('FAILED')));
        });
        self.addEventListener('fetch', event => {
          const url = new URL(event.request.url);
          if (url.hostname === 'route.alaxee.test' && url.pathname === '/lab-alternating' && url.searchParams.get('sw') === '1') {
            event.respondWith(new Response('SERVICE_WORKER', {status:200, headers:{'Content-Type':'text/plain','Content-Length':'14','Access-Control-Allow-Origin':'*'}}));
          }
        });`);
    } else if (hostname === "page.alaxee.test" && url.pathname === "/lab-page" && label === "DIRECT_FIXTURE") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end(`<!doctype html><img id="lab-image" src="http://asset.alaxee.test:${server.address().port}/lab-asset"><img id="lab-redirect-image" src="http://redirect.alaxee.test:${server.address().port}/lab-redirect">`);
    } else if (hostname === "unpermitted.alaxee.test" && url.pathname === "/lab-unpermitted-page" && label === "DIRECT_FIXTURE") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end(`<!doctype html><img id="lab-image" src="http://asset.alaxee.test:${server.address().port}/lab-unpermitted-asset">`);
    } else if (hostname === "asset.alaxee.test" && url.pathname === "/lab-unpermitted-asset" && label === "PROXY_FIXTURE") {
      unpermittedAssetHits++;
      res.writeHead(200, { "Content-Type": "image/gif", "Cache-Control": "no-store" });
      res.end(pixel);
    } else if (hostname === "redirect.alaxee.test" && url.pathname === "/lab-redirect" && label === "DIRECT_FIXTURE") {
      res.writeHead(302, { Location: `http://asset.alaxee.test:${server.address().port}/lab-redirected-asset`, "Cache-Control": "no-store" });
      res.end();
    } else if (hostname === "asset.alaxee.test" && ["/lab-asset", "/lab-redirected-asset"].includes(url.pathname)) {
      if (label === "PROXY_FIXTURE") proxiedAssetCount++; else directAssetCount++;
      res.writeHead(200, { "Content-Type": "image/gif", "Cache-Control": "no-store" });
      res.end(pixel);
    } else if (hostname === 'route.alaxee.test' && url.pathname === '/lab-resource-page') {
      res.writeHead(200, {'Content-Type':'text/html', 'Cache-Control':'no-store'});
      res.end('<!doctype html><title>Fixture</title><body>FIXTURE_PAGE</body>');
    } else if (hostname === 'other.alaxee.test' && url.pathname === '/lab-resource.gif') {
      // Distinct image dimensions identify which local server responded.
      const body = `<svg xmlns="http://www.w3.org/2000/svg" width="${label === 'DIRECT_FIXTURE' ? 2 : 1}" height="1"></svg>`;
      setTimeout(() => {
        if (!res.destroyed) { res.writeHead(200, {'Content-Type':'image/svg+xml', 'Content-Length':String(Buffer.byteLength(body)), 'Cache-Control':'no-store'}); res.end(body); }
      }, label === 'DIRECT_FIXTURE' ? 30 : 280);
    } else if (hostname === 'other.alaxee.test' && url.pathname === '/lab-resource-frame') {
      const body = `<!doctype html><script>parent.postMessage(${JSON.stringify(label)}, '*');</script>`;
      setTimeout(() => {
        if (!res.destroyed) { res.writeHead(200, {'Content-Type':'text/html', 'Content-Length':String(Buffer.byteLength(body)), 'Cache-Control':'no-store'}); res.end(body); }
      }, label === 'DIRECT_FIXTURE' ? 30 : 280);
    } else if (hostname === 'other.alaxee.test' && url.pathname === '/lab-resource.css') {
      const body = `:root { --fixture-route: ${label}; }`;
      setTimeout(() => {
        if (!res.destroyed) { res.writeHead(200, {'Content-Type':'text/css', 'Content-Length':String(Buffer.byteLength(body)), 'Cache-Control':'no-store'}); res.end(body); }
      }, label === 'DIRECT_FIXTURE' ? 30 : 280);
    } else if (hostname === 'other.alaxee.test' && url.pathname === '/lab-resource.js') {
      const body = `globalThis.fixtureScriptRoute = ${JSON.stringify(label)};`;
      setTimeout(() => {
        if (!res.destroyed) { res.writeHead(200, {'Content-Type':'application/javascript', 'Content-Length':String(Buffer.byteLength(body)), 'Cache-Control':'no-store'}); res.end(body); }
      }, label === 'DIRECT_FIXTURE' ? 30 : 280);
    } else if (hostname === "route.alaxee.test" && url.pathname === "/lab-alternating" && url.searchParams.get("hold") === "1") {
      if (label === "PROXY_FIXTURE") alternatingHeldProxy++; else alternatingHeldDirect++;
      alternatingHeldResponse = res;
      res.setTimeout(10000, () => res.destroy());
    } else if (["route.alaxee.test", "other.alaxee.test"].includes(hostname) && url.pathname === "/lab-alternating") {
      if (label === "DIRECT_FIXTURE") alternatingDirect++; else alternatingProxy++;
      if (url.searchParams.get('cacheable') === '1') {
        res.writeHead(200, {'Content-Type':'text/plain', 'Content-Length':String(Buffer.byteLength(label)), 'Cache-Control':'public, max-age=600', 'Access-Control-Allow-Origin':'*'});
        res.end(label); return;
      }
      if (url.searchParams.get('redirect') === '1') {
        res.writeHead(302, {'Location':'/lab-alternating?redirect-final=1', 'Cache-Control':'no-store', 'Access-Control-Allow-Origin':'*'});
        res.end(); return;
      }
      if (url.searchParams.get('no-length') === '1') {
        res.writeHead(200, {'Content-Type':'text/plain', 'Cache-Control':'no-store', 'Access-Control-Allow-Origin':'*'});
        res.write(label.slice(0,4)); setTimeout(() => res.end(label.slice(4)),30); return;
      }
      if (label === 'PROXY_FIXTURE' && url.searchParams.get('proxy-failure') === '1') {
        res.writeHead(200, {"Content-Length":"20", "Cache-Control":"no-store", "Access-Control-Allow-Origin":"*"});
        res.write('partial'); setTimeout(() => res.destroy(),30); return;
      }
      // Fixed artificial delay models two different controlled routes, not real
      // internet latency; the unique marker identifies the fixture independently.
      const scenario = url.searchParams.get('scenario');
      const delay = scenario === 'reliability' ? (label === 'PROXY_FIXTURE' ? 140 : 260) :
        ((scenario === 'proxy-faster') === (label === 'PROXY_FIXTURE') ? 30 : 280);
      setTimeout(() => {
        if (!res.destroyed) { res.writeHead(200, {"Content-Type":"text/plain", "Content-Length":String(Buffer.byteLength(label)), "Cache-Control":"no-store", "Access-Control-Allow-Origin":"*"}); res.end(label); }
      }, delay);
    } else if (hostname === "route.alaxee.test" && url.pathname === "/lab-alternating-fail") {
      if (label === "DIRECT_FIXTURE") {
        alternatingFailureDirect++;
        // Partial response prevents a failed request being mistaken for an
        // unstarted request; the browser may still apply its own retry rules.
        res.writeHead(200, {"Content-Type":"text/plain", "Content-Length":"20", "Cache-Control":"no-store"});
        res.write("partial");
        setTimeout(() => res.destroy(), 30);
      } else {
        alternatingFailureProxy++;
        res.writeHead(200, {"Content-Type":"text/plain", "Cache-Control":"no-store"});
        res.end(label);
      }
    } else if (hostname === "route.alaxee.test" && url.pathname === "/lab-inflight") {
      if (label === "DIRECT_FIXTURE") {
        inFlightDirect++;
        // Hold the response until the test changes PAC. A bounded fallback
        // prevents a failed test from leaving a fixture request open forever.
        inFlightResponse = res;
        res.setTimeout(10000, () => res.destroy());
      } else {
        inFlightProxy++;
        res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end(label);
      }
    } else if (hostname === "route.alaxee.test" && url.pathname === "/lab-inflight-failure") {
      if (label === "PROXY_FIXTURE") {
        inFlightFailureProxy++;
        // Send a partial response to ensure this is an established request,
        // then hold it until the proxy settings change.
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "20", "Cache-Control": "no-store" });
        res.write("partial");
        inFlightFailureResponse = res;
        res.setTimeout(10000, () => res.destroy());
      } else {
        inFlightFailureDirect++;
        res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end(label);
      }
    } else if (hostname === "route.alaxee.test" && url.pathname === "/lab-permission-drop") {
      if (label === "DIRECT_FIXTURE") permissionDropDirect++; else permissionDropProxy++;
      // A partial response followed by a close produces a terminal fetch error;
      // the fixture never initiates or replays requests itself.
      res.writeHead(200, {"Content-Length":"20", "Cache-Control":"no-store"});
      res.write("partial");
      setTimeout(() => res.destroy(), 30);
    } else if (hostname === "route.alaxee.test" && url.pathname === "/lab-recovery-fail") {
      if (label === "DIRECT_FIXTURE") recoveryDirectFailures++; else recoveryProxyFailures++;
      req.socket.destroy();
    } else if (hostname === 'route.alaxee.test' && url.pathname === '/lab-trial-post' && req.method === 'POST') {
      let body='';
      req.setEncoding('utf8');
      req.on('data', chunk => { body += chunk; if (body.length > 32) req.destroy(); });
      req.on('end', () => {
        if (body !== 'FIXTURE') { res.writeHead(400); res.end(); return; }
        if (label === 'DIRECT_FIXTURE') trialPostDirect++; else trialPostProxy++;
        res.writeHead(200, {'Content-Type':'text/plain','Cache-Control':'no-store'}); res.end(label);
      });
    } else if (hostname === "route.alaxee.test" && url.pathname === "/lab-post-drop" && label === "DIRECT_FIXTURE" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString(); if (body.length > 4) req.destroy(); });
      req.on("end", () => { if (body === "TEST") postBodies++; req.socket.destroy(); });
    } else if (hostname === "route.alaxee.test" && ["/lab-direct", "/lab-proxy", "/lab-alias", "/lab-post-page", "/lab-fallback", "/lab-recovery-next", "/lab-permission"].includes(url.pathname)) {
      if (url.pathname === "/lab-recovery-next") {
        if (label === "DIRECT_FIXTURE") recoveryNextDirect++; else recoveryNextProxy++;
      }
      if (url.pathname === "/lab-fallback" && label === "DIRECT_FIXTURE") directFallbackHits++;
      if (url.pathname === "/lab-alias") aliasHosts[label] = req.headers.host ?? "";
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end(label);
    } else { res.writeHead(403); res.end(); }
  });
  servers.push(server);
  return await new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePort(server.address().port));
  });
}

try {
  dir = await mkdtemp(join(tmpdir(), "alaxee-extension-lab-"));
  const extension = join(dir, "extension");
  const profile = join(dir, "profile");
  const { files, missing, bareImports } = await resolveRuntimeFiles(root);
  if (missing.length || bareImports.length) throw new Error("扩展运行文件不完整");
  for (const file of files) {
    const destination = join(extension, file);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(root, file), destination);
  }
  // Edge can start built-in extension workers with the same background.js
  // path. Assign this disposable copy a fresh identity and match that exact
  // worker; never infer ownership from a filename or the first worker found.
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = publicKey.export({ type: "spki", format: "der" });
  const extensionId = [...createHash("sha256").update(key).digest().subarray(0, 16)]
    .flatMap((byte) => [byte >>> 4, byte & 15]).map((n) => String.fromCharCode(97 + n)).join("");
  const manifestPath = join(extension, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.key = key.toString("base64");
  if (inPrivateEnabledLab) {
    // Only this disposable fixture needs tab URLs to verify per-tab titles.
    // Product permission declarations are not changed.
    manifest.permissions.push('tabs');
    manifest.optional_permissions = (manifest.optional_permissions ?? []).filter(p => p !== 'tabs');
  }
  if (debuggerContextLab) manifest.permissions = [...manifest.permissions, "debugger"];
  if (observe) {
    if (optionalApi && !hostUiRequiredApi) { if (!(manifest.optional_permissions ?? []).includes("webRequest")) manifest.optional_permissions = [...(manifest.optional_permissions ?? []), "webRequest"]; }
    else { manifest.permissions = [...manifest.permissions, "webRequest"]; manifest.optional_permissions = (manifest.optional_permissions ?? []).filter(p => p !== "webRequest"); }
    if (dnrControlLab) manifest.permissions.push('declarativeNetRequest');
    if (dnrHostControlLab) manifest.permissions.push('declarativeNetRequestWithHostAccess');
    if (optionalDnrLab) manifest.optional_permissions.push('declarativeNetRequest');
    manifest.host_permissions = ["http://route.alaxee.test/*", "http://page.alaxee.test/*", "http://asset.alaxee.test/*", "http://redirect.alaxee.test/*", "https://secure.alaxee.test/*"];
    if (process.env.ALAXEE_LAB_ALTERNATE === "1") manifest.host_permissions.push('http://other.alaxee.test/*','http://127.0.0.1/*');
    if (hostUiLab) {
      manifest.host_permissions = manifest.host_permissions.filter(origin => origin !== 'http://route.alaxee.test/*');
      manifest.optional_host_permissions = [allHostsLab ? '<all_urls>' : 'http://route.alaxee.test/*'];
    }
  }
  await writeFile(manifestPath, JSON.stringify(manifest));
  // A temporary extension page uses a static module import; MV3 extension
  // service workers cannot use dynamic import(). It is not part of the package.
  await writeFile(join(extension, "lab.html"), '<!doctype html><script type="module" src="lab.js"></script>');
  await writeFile(join(extension, "lab.js"), 'import * as core from "./src/core.js"; globalThis.labCore = core;');
  if (observe && process.env.ALAXEE_LAB_ALTERNATE === "1") {
    // Add an automatic controller only to the disposable extension copy. The
    // original product worker, manifest and runtime closure remain untouched.
    await mkdir(join(extension, "scripts"), {recursive:true});
    await copyFile(join(root, "scripts/smart-alternating-lab.mjs"), join(extension, "scripts/smart-alternating-lab.mjs"));
    await copyFile(join(root, "src/smart-proxy-identity.js"), join(extension, "src/smart-proxy-identity.js"));
    await copyFile(join(root, "tests/fixtures/browser-lab/alternating-worker.js"), join(extension, "alternating-worker.js"));
    if (process.env.ALAXEE_LAB_SMART_BETA === '1') {
      for (const name of ['smart-beta-policy.js','smart-beta-observer.js','smart-beta-writer.js','smart-beta-runtime.js']) await copyFile(join(root,'src',name),join(extension,'src',name));
      await copyFile(join(root,'tests/fixtures/browser-lab/smart-beta-worker.js'),join(extension,'smart-beta-worker.js'));
    }
    await copyFile(join(root, "tests/fixtures/browser-lab/restart-recovery-worker.js"), join(extension, "restart-recovery-worker.js"));
    const backgroundPath = join(extension, "background.js");
    await writeFile(backgroundPath, `${await readFile(backgroundPath, "utf8")}\nimport "./alternating-worker.js";\nimport "./restart-recovery-worker.js";\n${process.env.ALAXEE_LAB_SMART_BETA === '1' ? 'import "./smart-beta-worker.js";\n' : ''}`);
  }
  if (hostUiLab) {
    // Disposable only: check listener registration after a worker-only wake.
    const backgroundPath = join(extension, "background.js");
    await copyFile(join(root, "tests/fixtures/browser-lab/host-ui-worker.js"), join(extension, "host-ui-worker.js"));
    await writeFile(backgroundPath, `${await readFile(backgroundPath, "utf8")}\nimport "./host-ui-worker.js";\n`);
  }
  if (optionalApi && process.env.ALAXEE_LAB_RESTART_AFTER_GRANT === "1") {
    // Only the copied test worker observes the synthetic URL and stores a
    // counter. Production worker and package remain unchanged.
    const backgroundPath = join(extension, "background.js");
    await copyFile(join(root, "src/smart-proxy-identity.js"), join(extension, "src/smart-proxy-identity.js"));
    await copyFile(join(root, "tests/fixtures/browser-lab/permission-recovery-worker.js"), join(extension, "permission-recovery-worker.js"));
    await writeFile(backgroundPath, `${await readFile(backgroundPath, "utf8")}\nimport "./lab-worker.js";\nimport "./permission-recovery-worker.js";\n`);
    await writeFile(join(extension, "lab-worker.js"), `
      if (chrome.webRequest?.onCompleted) {
        chrome.webRequest.onCompleted.addListener((d) => {
          if (new URL(d.url).pathname !== '/lab-permission') return;
          chrome.storage.session.get('labCount').then(v => chrome.storage.session.set({labCount:(v.labCount || 0) + 1}));
        }, {urls:['http://route.alaxee.test/*']});
      }
    `);
  }
  let labExtensions = extension;
  if (optionalApi && process.env.ALAXEE_LAB_OPTIONAL_BASELINE === "1") {
    // Experimental control only: a second inert extension requests the API but
    // has no host access or listener. It never ships with the product.
    const helper = join(dir, "api-control");
    await mkdir(helper, { recursive:true });
    await writeFile(join(helper, "manifest.json"), JSON.stringify({ manifest_version:3,
      name:"Alaxee isolated API control", version:"1.0.0", permissions:["webRequest"],
      background:{service_worker:"worker.js"} }));
    await writeFile(join(helper, "worker.js"), "// inert test-only extension\n");
    labExtensions += `,${helper}`;
  }
  const args = ["--disable-gpu", "--no-first-run", "--disable-background-networking",
    "--disable-component-update", "--disable-sync", "--no-default-browser-check",
    observe ? "--host-resolver-rules=MAP route.alaxee.test. 127.0.0.1, MAP route.alaxee.test 127.0.0.1, MAP other.alaxee.test 127.0.0.1, MAP page.alaxee.test 127.0.0.1, MAP unpermitted.alaxee.test 127.0.0.1, MAP asset.alaxee.test 127.0.0.1, MAP redirect.alaxee.test 127.0.0.1, MAP secure.alaxee.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1" :
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    `--user-data-dir=${profile}`, `--disable-extensions-except=${labExtensions}`, `--load-extension=${labExtensions}`,
    "--remote-debugging-port=0", "--remote-allow-origins=*", "about:blank"];
  if (observe) {
    // The fixture certificate is public and deliberately untrusted outside this
    // disposable browser. No product or system TLS settings are modified.
    const cert = await readFile(new URL("../tests/fixtures/smart-routing/lab-cert.pem", import.meta.url));
    const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
    args.push(`--ignore-certificate-errors-spki-list=${createHash("sha256").update(spki).digest("base64")}`);
  }
  if (optionalApi && process.env.ALAXEE_LAB_DISABLE_WEBREQUEST_OPT === "1") args.push("--disable-features=OptimizeWebRequestProxy");
  if (process.env.ALAXEE_LAB_HEADED !== "1") args.push("--headless=new");
  if (process.env.SMART_LAB_NO_SANDBOX === "1") args.push("--no-sandbox");
  const browserOptions = { stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "C",
      ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
      ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
      ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
      ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}) } };
  // The CDP test double is a JavaScript module rather than a native browser.
  // Launch it through Node on Windows, where spawning a .mjs path directly is
  // rejected with EFTYPE. Real browser binaries keep the normal path.
  const launchBrowser = (launchArgs) => process.platform === "win32" && /[.]m?js$/i.test(binary)
    ? spawn(process.execPath, [binary, ...launchArgs], browserOptions)
    : spawn(binary, launchArgs, browserOptions);
  child = launchBrowser(args);
  cdp = await createCdp(await devtoolsUrl(child));
  const version = await cdp.send('Browser.getVersion');
  if (typeof version.product !== 'string') throw new Error('无法确认隔离浏览器版本');
  console.log(`隔离浏览器：${version.product}`);
  const deadline = Date.now() + 10000;
  let worker;
  do {
    const { targetInfos } = await cdp.send("Target.getTargets");
    worker = targetInfos.find((target) => target.type === "service_worker" &&
      target.url === `chrome-extension://${extensionId}/background.js`);
    if (!worker) await new Promise((done) => setTimeout(done, 150));
  } while (!worker && Date.now() < deadline);
  if (!worker) throw new Error("浏览器未加载扩展后台；不能将该实验记为通过");
  const { targetId } = await cdp.send("Target.createTarget", { url: `chrome-extension://${extensionId}/lab.html` });
  let { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const pageDeadline = Date.now() + 35000;
  let ready = false, diagnostics;
  do {
    let result;
    try {
      result = await cdp.send("Runtime.evaluate", {
        expression: `({ urlMatches: location.href === "chrome-extension://${extensionId}/lab.html", protocol: location.protocol, errorText: location.protocol === "chrome-error:" ? document.body?.innerText?.slice(0, 500) : null, readyState: document.readyState, core: !!globalThis.labCore, proxy: !!globalThis.chrome?.proxy?.settings })`,
        returnByValue: true
      }, sessionId);
    } catch (error) {
      // The newly created tab may not yet have a context, or navigation may
      // replace it between attach and evaluation. Nothing has been written.
      if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;
      await new Promise((done) => setTimeout(done, 150));
      continue;
    }
    diagnostics = result.result?.value;
    ready = diagnostics?.urlMatches === true && diagnostics.core === true && diagnostics.proxy === true;
    if (!ready) await new Promise((done) => setTimeout(done, 100));
  } while (!ready && Date.now() < pageDeadline);
  if (!ready) throw new Error(`扩展测试页面或代理 API 未就绪：${JSON.stringify(diagnostics)}`);
  if (inPrivateEnabledLab) {
    // The profile is created by this process inside its temporary directory.
    // Stop its browser before changing its local test preference; this is not a
    // user-interface automation and is not performed on any real profile.
    const stopped=new Promise(resolveExit=>child.once('exit',resolveExit));
    child.kill('SIGTERM'); await timeout(stopped,10000,'隔离浏览器停止超时'); cdp.close();
    const prefsPath=join(profile,'Default','Preferences');
    const prefs=JSON.parse(await readFile(prefsPath,'utf8'));
    const entry=prefs.extensions?.settings?.[extensionId];
    if (!entry || typeof entry!=='object') throw new Error('隔离扩展的临时浏览器首选项不存在');
    entry.incognito=true;
    await writeFile(prefsPath,JSON.stringify(prefs));
    child=spawn(binary,args,browserOptions); cdp=await createCdp(await devtoolsUrl(child));
    const newPage=await cdp.send('Target.createTarget',{url:`chrome-extension://${extensionId}/lab.html`});
    ({sessionId}=await cdp.send('Target.attachToTarget',{targetId:newPage.targetId,flatten:true}));
    let confirmed=false;
    const until=Date.now()+35000;
    do {
      try {
        const state=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve=>{
          if (!globalThis.labCore || !chrome?.extension?.isAllowedIncognitoAccess) {resolve(false);return;}
          chrome.extension.isAllowedIncognitoAccess(resolve);
        })`,awaitPromise:true,returnByValue:true},sessionId);
        confirmed=state.result?.value===true;
      } catch(error) {if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;}
      if (!confirmed) await new Promise(done=>setTimeout(done,150));
    } while(!confirmed && Date.now()<until);
    if (!confirmed) throw new Error('隔离扩展未确认 InPrivate 已允许');
    console.log('隔离 InPrivate 授权对照：仅修改临时配置并重启临时浏览器，扩展 API 确认已允许，不接触用户设置。');
  }
  const settings = { mode: "proxy", scheme: "http", host: "127.0.0.1", port: "9", whitelist: [], blacklist: [] };
  const config = buildChromeProxyConfig(settings);
  // The test is entirely inside the isolated extension page. It reports only
  // booleans; neither browser data nor the generated script is printed.
  const expression = `(async () => {
    const settings = ${JSON.stringify(settings)};
    const config = ${JSON.stringify(config)};
    const core = globalThis.labCore;
    await chrome.proxy.settings.set({ value: config, scope: "regular" });
    const state = await chrome.proxy.settings.get({ incognito: false });
    const owned = core.isOwnedProxyConfig(state, config);
    const active = core.inferActiveMode(state.value, settings) === "proxy";
    const changed = structuredClone(config);
    changed.pacScript.data += "\\n// laboratory change";
    await chrome.proxy.settings.set({ value: changed, scope: "regular" });
    const alteredState = await chrome.proxy.settings.get({ incognito: false });
    const detectsAlteration = !core.isOwnedProxyConfig(alteredState, config) &&
      core.inferActiveMode(alteredState.value, settings) === null;
    await chrome.proxy.settings.clear({ scope: "regular" });
    return { owned, active, detectsAlteration };
  })()`;
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (result.exceptionDetails || result.result?.value?.owned !== true || result.result?.value?.active !== true ||
      result.result?.value?.detectsAlteration !== true) {
    throw new Error("浏览器代理设置读写或 PAC 完整校验不符合预期");
  }
  if (debuggerContextLab) {
    // Test the extension API itself, not the outer browser CDP session. The
    // target is a new blank tab in the disposable profile; no user page, host,
    // URL or network request is inspected. Dispose any context if permitted.
    const probe = await cdp.send("Runtime.evaluate", { expression:`(async () => {
      const tab = await chrome.tabs.create({url:'about:blank', active:false});
      const debuggee = {tabId:tab.id};
      let attached = false;
      const outcomes = {};
      async function contextAttempt(target) {
        let result;
        try { result = await chrome.debugger.sendCommand(target, 'Target.createBrowserContext', {disposeOnDetach:true}); }
        catch (error) { return 'create rejected: ' + String(error?.message || error); }
        if (!result?.browserContextId) throw new Error('context result missing id');
        await chrome.debugger.sendCommand(target, 'Target.disposeBrowserContext', {browserContextId:result.browserContextId});
        return 'allowed-and-disposed';
      }
      try {
        await chrome.debugger.attach(debuggee, '1.3');
        attached = true;
        outcomes.page = await contextAttempt(debuggee);
        let browser;
        try { browser = await chrome.debugger.sendCommand(debuggee, 'Target.attachToBrowserTarget'); }
        catch (error) { outcomes.browser = 'attach rejected: ' + String(error?.message || error); }
        if (browser) {
          if (typeof browser.sessionId !== 'string') throw new Error('browser session missing id');
          outcomes.browser = await contextAttempt({...debuggee, sessionId:browser.sessionId});
        }
        return outcomes;
      } finally {
        if (attached) await chrome.debugger.detach(debuggee).catch(() => {});
        await chrome.tabs.remove(tab.id).catch(() => {});
      }
    })()`, awaitPromise:true, returnByValue:true }, sessionId);
    const outcomes = probe.result?.value;
    if (probe.exceptionDetails || typeof outcomes?.page !== "string" || typeof outcomes?.browser !== "string" ||
        outcomes.page === "invalid-result" || outcomes.browser === "invalid-session" || outcomes.browser === "invalid-result") {
      throw new Error(`调试 API 上下文实验未能完成或安全清理：${JSON.stringify(outcomes ?? probe.exceptionDetails)}`);
    }
    console.log(`隔离 Edge 扩展 debugger 能力对照：页面目标=${outcomes.page}；浏览器目标=${outcomes.browser}。仅实验副本有权限，没有接触真实页面。`);
  }
  if (observe) {
    // This separate test copy alone gets a narrowly-scoped synthetic hosts and the
    // webRequest permission. The packaged product does not get either.
    const originPort = await startFixture("DIRECT_FIXTURE");
    const localProxyPort = await startFixture("PROXY_FIXTURE");
    // Only an isolated harness may provide its loopback mixed port. The
    // production extension never uses this test environment variable.
    const externalPort = process.env.ALAXEE_LAB_LOCAL_PROXY_PORT;
    if (externalPort && (!/^\d{1,5}$/.test(externalPort) || Number(externalPort) < 1 || Number(externalPort) > 65535)) throw new Error("测试代理端口无效");
    const proxyPort = externalPort ? Number(externalPort) : localProxyPort;
    if (optionalApi) {
      console.log(`可选权限对照：同时加载无 host 权限的必需 API 测试扩展=${process.env.ALAXEE_LAB_OPTIONAL_BASELINE === "1"}；临时副本额外必需 declarativeNetRequest=${dnrControlLab}、declarativeNetRequestWithHostAccess=${dnrHostControlLab}（均无规则）；可选 host 范围=${allHostsLab ? '<all_urls>' : '合成域名'}。`);
      // Test only the optional webRequest API permission. Synthetic host access
      // is still required in this disposable manifest; no host-grant UI is tested.
      const permissions = { permissions: ["webRequest", ...(optionalDnrLab ? ['declarativeNetRequest'] : [])] };
      const hostPermission = { origins: [allHostsLab ? '<all_urls>' : 'http://route.alaxee.test/*'] };
      async function hasHostPermission() {
        const state = await cdp.send("Runtime.evaluate", {expression:`chrome.permissions.contains(${JSON.stringify(hostPermission)})`,awaitPromise:true,returnByValue:true},sessionId);
        if (state.exceptionDetails || typeof state.result?.value !== 'boolean') throw new Error("实验 host 权限状态无法读取");
        return state.result.value;
      }
      async function grantHost() {
        const state = await cdp.send("Runtime.evaluate", {expression:`chrome.permissions.request(${JSON.stringify(hostPermission)})`,userGesture:true,awaitPromise:true,returnByValue:true},sessionId);
        if (state.exceptionDetails || state.result?.value !== true || !await hasHostPermission()) throw new Error("实验可选 host 权限未授予");
      }
      async function hasPermission() {
        const result = await cdp.send("Runtime.evaluate", { expression: `chrome.permissions.contains(${JSON.stringify(permissions)})`, awaitPromise: true, returnByValue: true }, sessionId);
        if (result.exceptionDetails || typeof result.result?.value !== "boolean") throw new Error("可选权限状态无法读取");
        return result.result.value;
      }
      async function grant() {
        const result = await cdp.send("Runtime.evaluate", { expression: `chrome.permissions.request(${JSON.stringify(permissions)})`, userGesture: true, awaitPromise: true, returnByValue: true }, sessionId);
        if (result.exceptionDetails || result.result?.value !== true || !await hasPermission()) throw new Error("隔离测试的可选观察权限未授予");
      }
      if (hostUiRequiredApi) {
        if (!await hasPermission()) throw new Error("必需 API 对照权限未生效");
      } else {
        if (await hasPermission()) throw new Error("可选观察权限不应默认授予");
        if (!hostFirstLab && !combinedGrantLab) await grant();
      }
      if (hostUiLab) {
        if (await hasHostPermission()) throw new Error("首次授权对照中的可选 host 不应预先获准");
        async function promptAndKey(key, expected) {
          // Keep the promise in the disposable extension page so the harness
          // can send a key to its Xvfb browser UI while the dialog is open.
          await cdp.send("Target.activateTarget", {targetId});
          const requested = combinedGrantLab ? {...permissions,...hostPermission} : hostPermission;
          const start = await cdp.send("Runtime.evaluate", {expression:`globalThis.fixtureHostDecision = chrome.permissions.request(${JSON.stringify(requested)}).catch(error => 'error: ' + String(error?.message || error)); true`,userGesture:true,returnByValue:true},sessionId);
          if (start.exceptionDetails || start.result?.value !== true) throw new Error("host 授权提示未发起");
          await new Promise(done => setTimeout(done,1000));
          const keys = expected ? ['Tab',key] : [key];
          for (const nextKey of keys) {
            const keypress = spawnSync('python3',[join(root,'scripts/fixture-keypress.py'),nextKey],{encoding:'utf8',timeout:5000,env:process.env});
            if (keypress.status !== 0) throw new Error(`隔离授权提示按键失败：${keypress.stderr}`);
            await new Promise(done => setTimeout(done,150));
          }
          const decision = await cdp.send("Runtime.evaluate", {expression:'globalThis.fixtureHostDecision',awaitPromise:true,returnByValue:true},sessionId);
          if (optionalDnrLab && !expected && decision.result?.value === 'error: Only permissions specified in the manifest may be requested.') {
            // Distinguish the additional API permission from a malformed host or
            // webRequest request. Both API names are in the copied manifest.
            const startDnr=await cdp.send('Runtime.evaluate',{expression:"globalThis.fixtureDnrDecision=chrome.permissions.request({permissions:['declarativeNetRequest']}).catch(e=>'error: '+String(e?.message||e)); true",userGesture:true,returnByValue:true},sessionId);
            if (startDnr.exceptionDetails || startDnr.result?.value!==true) throw new Error('可选 DNR 单独对照未启动');
            await new Promise(done=>setTimeout(done,1000));
            const escape=spawnSync('python3',[join(root,'scripts/fixture-keypress.py'),'Escape'],{encoding:'utf8',timeout:5000,env:process.env});
            if (escape.status!==0) throw new Error('可选 DNR 单独对照关闭提示失败');
            const dnr=await cdp.send('Runtime.evaluate',{expression:'globalThis.fixtureDnrDecision',awaitPromise:true,returnByValue:true},sessionId);
            const web=await cdp.send('Runtime.evaluate',{expression:"chrome.permissions.request({permissions:['webRequest']}).then(async ok=>({ok,has:await chrome.permissions.contains({permissions:['webRequest']}),declared:chrome.runtime.getManifest().optional_permissions}))",userGesture:true,awaitPromise:true,returnByValue:true},sessionId);
            if (dnr.exceptionDetails || dnr.result?.value !== 'error: Only permissions specified in the manifest may be requested.' || web.exceptionDetails ||
                web.result?.value?.ok!==true || web.result?.value?.has!==true || !web.result?.value?.declared?.includes('declarativeNetRequest')) throw new Error('可选 DNR 单独对照无法区分请求问题');
            throw new OptionalDnrUnavailable('临时清单列出可选 declarativeNetRequest，但 Edge 单独请求时拒绝；同一临时扩展可单独获得可选 webRequest，未安装规则。');
          }
          if (decision.exceptionDetails || decision.result?.value !== expected || await hasHostPermission() !== expected ||
              (combinedGrantLab && await hasPermission() !== expected)) throw new Error(`host 授权提示结果不符：按键=${key}，结果=${JSON.stringify(decision.result?.value)}`);
        }
        if (hostFirstLab || combinedGrantLab) {
          await promptAndKey('Escape',false);
          await promptAndKey('Return',true);
          if (hostFirstLab) {
            if (await hasPermission()) throw new Error('host 优先对照中观察 API 不应提前获准');
            await grant();
          }
        }
        if (optionalDnrLab) {
          // Add one inert, exact synthetic rule solely to test whether a newly
          // activated optional DNR ruleset changes event delivery. No request to
          // the rule's never-used host is made; remove it before cleanup.
          const installRule=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
            await chrome.declarativeNetRequest.updateDynamicRules({addRules:[{id:1,priority:1,action:{type:'allow'},condition:{urlFilter:'||never.alaxee.test^',resourceTypes:['xmlhttprequest']}}],removeRuleIds:[1]});
            return (await chrome.declarativeNetRequest.getDynamicRules()).some(rule=>rule.id===1);
          })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (installRule.exceptionDetails || installRule.result?.value!==true) throw new Error('可选 DNR 合成规则未安装');
          console.log('隔离可选 DNR 对照：组合授权后仅安装一个从不请求的虚构域名 allow 规则。');
        }
        const fixtureConfig = buildChromeProxyConfig({mode:'proxy',scheme:'http',host:'127.0.0.1',port:String(proxyPort),
          whitelist:[{host:'route.alaxee.test',includeSubdomains:false}],blacklist:[]});
        const observer = await cdp.send("Runtime.evaluate", {expression:`(async () => {
          await chrome.proxy.settings.set({value:${JSON.stringify(fixtureConfig)},scope:'regular'});
          globalThis.hostUiEvents = [];
          globalThis.hostUiListener = d => {
            const url = new URL(d.url);
            if (url.pathname === '/lab-permission') hostUiEvents.push({fixtureCase:url.searchParams.get('case'),status:d.statusCode});
          };
          chrome.webRequest.onCompleted.addListener(hostUiListener,{urls:['http://route.alaxee.test/*']});
          return chrome.webRequest.onCompleted.hasListener(hostUiListener);
        })()`,awaitPromise:true,returnByValue:true},sessionId);
        if (observer.exceptionDetails || observer.result?.value !== true) throw new Error("首次 host 授权对照监听器未就绪");
        async function hostUiVisit(fixtureCase) {
          const created = await cdp.send("Target.createTarget", {url:`http://route.alaxee.test:${originPort}/lab-permission?case=${fixtureCase}`});
          const attached = await cdp.send("Target.attachToTarget", {targetId:created.targetId,flatten:true});
          let pageReady = false;
          const end = Date.now() + 20000;
          do {
            try { const page = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'",returnByValue:true},attached.sessionId); pageReady = page.result?.value === true; }
            catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
            if (!pageReady) await new Promise(done => setTimeout(done,100));
          } while (!pageReady && Date.now() < end);
          if (!pageReady) throw new Error(`首次 host 授权对照页面未完成：${fixtureCase}`);
          // The successful fixture response is independent of webRequest.
          // A bounded wait only establishes this observation window.
          await new Promise(done => setTimeout(done,1000));
          const result = await cdp.send("Runtime.evaluate", {expression:`globalThis.hostUiEvents.filter(event => event.fixtureCase === ${JSON.stringify(fixtureCase)}).length`,returnByValue:true},sessionId);
          await cdp.send("Target.closeTarget", {targetId:created.targetId});
          if (!Number.isInteger(result.result?.value) || result.result.value > 1) throw new Error(`首次 host 对照事件数异常：${fixtureCase}`);
          return result.result.value;
        }
        let deniedEvents = null;
        if (!hostFirstLab && !combinedGrantLab) {
          await promptAndKey('Escape',false);
          deniedEvents = await hostUiVisit('denied');
          if (deniedEvents !== 0) throw new Error("未授权 host 的对照请求被错误观察");
          await promptAndKey('Return',true);
        }
        const acceptedEvents = await hostUiVisit('accepted');
        // A second listener is installed only after host authorization. This
        // distinguishes this ordering from the earlier listener's behavior.
        const lateListener = await cdp.send("Runtime.evaluate", {expression:`(() => {
          globalThis.hostUiLateEvents = [];
          globalThis.hostUiLateListener = d => {
            const url = new URL(d.url);
            if (url.pathname === '/lab-permission') hostUiLateEvents.push(url.searchParams.get('case'));
          };
          chrome.webRequest.onCompleted.addListener(hostUiLateListener,{urls:['http://route.alaxee.test/*']});
          return chrome.webRequest.onCompleted.hasListener(hostUiLateListener);
        })()`,returnByValue:true},sessionId);
        if (lateListener.exceptionDetails || lateListener.result?.value !== true) throw new Error("授权后新增监听器未注册");
        const earlyAfterLate = await hostUiVisit('accepted-late');
        const lateResult = await cdp.send("Runtime.evaluate", {expression:"hostUiLateEvents.filter(value => value === 'accepted-late').length",returnByValue:true},sessionId);
        const lateAfterGrant = lateResult.result?.value;
        if (!Number.isInteger(lateAfterGrant) || lateAfterGrant > 1) throw new Error("授权后新增监听器的事件数无效");
        const removal = await cdp.send("Runtime.evaluate", {expression:`chrome.permissions.remove(${JSON.stringify(hostPermission)})`,awaitPromise:true,returnByValue:true},sessionId);
        if (removal.exceptionDetails || removal.result?.value !== true || await hasHostPermission()) throw new Error("首次授权对照未成功撤销 host");
        const removedEvents = await hostUiVisit('removed');
        if (removedEvents !== 0) throw new Error("撤销 host 的对照请求被错误观察");
        // Chromium documents that a permission previously granted and removed
        // by the extension may be re-requested without showing a second prompt.
        await cdp.send("Target.activateTarget", {targetId});
        await grantHost();
        const regrantedEvents = await hostUiVisit('regranted');
        // Required-API comparison is the positive event-delivery control.
        // Optional-API counts are diagnostic: do not assume either outcome.
        if ((hostUiRequiredApi || process.env.ALAXEE_LAB_OPTIONAL_BASELINE === '1') &&
            [acceptedEvents,earlyAfterLate,lateAfterGrant,regrantedEvents].some(count => count !== 1)) {
          throw new Error("必需 API 正对照或无 host 辅助扩展对照未收到预期的授权后事件");
        }
        console.log(`隔离 Edge 首次可选 host UI（webRequest=${hostUiRequiredApi ? '必需' : '可选'}，顺序=${combinedGrantLab ? '同时请求' : hostFirstLab ? 'host先' : 'API先'}）：拒绝、接受、撤销和重新授权状态均按预期；原监听器分别观察到拒绝=${deniedEvents === null ? '未测试' : deniedEvents}、接受=${acceptedEvents}、撤销=${removedEvents}、重新授权=${regrantedEvents} 个本机合成完成事件；授权后新增监听器对照中原监听器=${earlyAfterLate}、新增监听器=${lateAfterGrant}。仅该浏览器和有界观察窗口。`);
        // Reinitialize only the extension worker, not the browser. Its fixture
        // synchronously registers a narrowly scoped listener on startup after
        // both permissions have been granted. This tests a distinct ordering.
        const clearWorkerCount = await cdp.send('Runtime.evaluate',{expression:"chrome.storage.session.set({fixtureHostWakeCount:0})",awaitPromise:true},sessionId);
        if (clearWorkerCount.exceptionDetails) throw new Error('后台观察对照计数初始化失败');
        await cdp.send('ServiceWorker.enable',{},sessionId);
        await cdp.send('ServiceWorker.stopAllWorkers',{},sessionId);
        let workerStopped = false;
        const stopUntil = Date.now() + 10000;
        do {
          const targets = await cdp.send('Target.getTargets');
          workerStopped = !targets.targetInfos.some(target => target.type === 'service_worker' && target.url === `chrome-extension://${extensionId}/background.js`);
          if (!workerStopped) await new Promise(done => setTimeout(done,100));
        } while (!workerStopped && Date.now() < stopUntil);
        if (!workerStopped) throw new Error('后台观察对照未确认实验后台停止');
        const workerReady = await cdp.send('Runtime.evaluate',{expression:"chrome.runtime.sendMessage({type:'LAB_HOST_WORKER_READY'})",awaitPromise:true,returnByValue:true},sessionId);
        if (workerReady.exceptionDetails || workerReady.result?.value?.listenerReady !== true) throw new Error('后台观察对照未确认监听器注册');
        const pageAfterWorkerWake = await hostUiVisit('worker-wake');
        const workerCount = await cdp.send('Runtime.evaluate',{expression:"chrome.storage.session.get('fixtureHostWakeCount').then(v => v.fixtureHostWakeCount)",awaitPromise:true,returnByValue:true},sessionId);
        if (!Number.isInteger(workerCount.result?.value) || workerCount.result.value > 1) throw new Error('后台观察对照事件计数无效');
        if ((hostUiRequiredApi || process.env.ALAXEE_LAB_OPTIONAL_BASELINE === '1') &&
            (pageAfterWorkerWake !== 1 || workerCount.result.value !== 1)) throw new Error('必需 API 或无 host 辅助扩展的后台唤醒对照未收到事件');
        console.log(`隔离 Edge 仅重启扩展后台（webRequest=${hostUiRequiredApi ? '必需' : '可选'}）：后台监听器已注册；同一独立合成请求页面监听器=${pageAfterWorkerWake}、后台监听器=${workerCount.result.value} 个完成事件；浏览器本身未重启。`);
        if (extensionReloadLab) {
          // Reload only the disposable extension, not Edge. Unlike stopping a
          // worker, this unloads and reinstalls its process-side registrations.
          const before = await cdp.send('Target.getTargets');
          const previous = before.targetInfos.find(target => target.type === 'service_worker' && target.url === `chrome-extension://${extensionId}/background.js`);
          if (!previous) throw new Error('扩展重载对照未找到重载前后台');
          const requestReload = await cdp.send('Runtime.evaluate',{expression:'setTimeout(() => chrome.runtime.reload(), 100); true',returnByValue:true},sessionId);
          if (requestReload.exceptionDetails || requestReload.result?.value !== true) throw new Error('实验扩展重载未发起');
          const reloadUntil=Date.now()+20000;
          let replacement;
          do {
            const targets=await cdp.send('Target.getTargets');
            replacement=targets.targetInfos.find(target => target.type === 'service_worker' && target.url === `chrome-extension://${extensionId}/background.js` && target.targetId !== previous.targetId);
            if (!replacement) await new Promise(done=>setTimeout(done,150));
          } while (!replacement && Date.now()<reloadUntil);
          if (!replacement) throw new Error('实验扩展重载后未找到新后台');
          const reloadPage = await cdp.send('Target.createTarget',{url:`chrome-extension://${extensionId}/lab.html`});
          ({sessionId} = await cdp.send('Target.attachToTarget',{targetId:reloadPage.targetId,flatten:true}));
          let reloadReady=false;
          const pageUntil=Date.now()+20000;
          do {
            try { const state=await cdp.send('Runtime.evaluate',{expression:'!!globalThis.labCore && !!chrome?.webRequest',returnByValue:true},sessionId); reloadReady=state.result?.value === true; }
            catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
            if (!reloadReady) await new Promise(done=>setTimeout(done,150));
          } while(!reloadReady && Date.now()<pageUntil);
          if (!reloadReady || !await hasPermission() || !await hasHostPermission()) throw new Error('实验扩展重载后页面或权限未保留');
          const initReload=await cdp.send('Runtime.evaluate',{expression:`(async () => {
            await chrome.proxy.settings.set({value:${JSON.stringify(fixtureConfig)},scope:'regular'});
            globalThis.hostUiEvents=[];
            globalThis.hostUiListener=d=>{const u=new URL(d.url); if(u.pathname==='/lab-permission') hostUiEvents.push({fixtureCase:u.searchParams.get('case'),status:d.statusCode});};
            chrome.webRequest.onCompleted.addListener(hostUiListener,{urls:['http://route.alaxee.test/*']});
            return chrome.webRequest.onCompleted.hasListener(hostUiListener);
          })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (initReload.exceptionDetails || initReload.result?.value !== true) throw new Error('实验扩展重载后监听器注册失败');
          const afterReload=await hostUiVisit('after-extension-reload');
          if (hostUiRequiredApi && afterReload !== 1) throw new Error('必需 API 扩展重载对照未收到事件');
          console.log(`隔离 Edge 扩展重载对照：仅重载临时扩展并保留临时配置，webRequest=${hostUiRequiredApi ? '必需' : '可选'}，权限仍存在；重载后的独立本机请求完成事件数=${afterReload}；未重启浏览器，不代表可用于真实配置。`);
        }
        if (optionalDnrLab) {
          const clearRule=await cdp.send('Runtime.evaluate',{expression:"(async()=>{await chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds:[1]});return (await chrome.declarativeNetRequest.getDynamicRules()).length;})()",awaitPromise:true,returnByValue:true},sessionId);
          if (clearRule.exceptionDetails || clearRule.result?.value!==0) throw new Error('可选 DNR 合成规则未清理');
        }
        let statefulClockConfig;
        if (hostFirstLab) {
          // Diagnostic only: let a deliberately short synthetic PAC entry
          // expire without controller activity or a proxy-setting rewrite.
          const expiryPage = await cdp.send('Target.createTarget',{url:`http://route.alaxee.test:${originPort}/lab-permission`});
          const expirySession = (await cdp.send('Target.attachToTarget',{targetId:expiryPage.targetId,flatten:true})).sessionId;
          let expiryPageReady = false;
          const expiryReadyUntil = Date.now() + 20000;
          do {
            try { const state = await cdp.send('Runtime.evaluate',{expression:"document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'",returnByValue:true},expirySession); expiryPageReady = state.result?.value === true; }
            catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
            if (!expiryPageReady) await new Promise(done => setTimeout(done,100));
          } while (!expiryPageReady && Date.now() < expiryReadyUntil);
          if (!expiryPageReady) throw new Error('PAC 过期对照页面未就绪');
          const createdAt = Date.now(), expiresAt = createdAt + 8000;
          const expiringConfig = buildChromeProxyConfig({mode:'proxy',scheme:'http',host:'127.0.0.1',port:String(proxyPort),
            whitelist:[],blacklist:[],failoverDirect:false,smartRoutingEnabled:true,smartRoutingConsent:true,
            smartDirectRoutes:[{host:'route.alaxee.test',createdAt,expiresAt}]});
          const setExpiry = await cdp.send('Runtime.evaluate',{expression:`(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(expiringConfig)},scope:'regular'}); return labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}),${JSON.stringify(expiringConfig)}); })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (setExpiry.exceptionDetails || setExpiry.result?.value !== true) throw new Error('PAC 过期对照设置未生效');
          const beforeExpiry = await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?case=expiry-before',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},expirySession);
          if (beforeExpiry.exceptionDetails || beforeExpiry.result?.value !== 'DIRECT_FIXTURE' || Date.now() >= expiresAt) throw new Error('PAC 过期前请求未按预期走直连');
          await new Promise(done => setTimeout(done,Math.max(0,expiresAt-Date.now())+250));
          const afterExpiry = await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?case=expiry-after',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},expirySession);
          if (afterExpiry.exceptionDetails || afterExpiry.result?.value !== 'PROXY_FIXTURE') throw new Error('PAC 过期后独立请求未走代理');
          const unchanged = await cdp.send('Runtime.evaluate',{expression:`(async () => labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}),${JSON.stringify(expiringConfig)}))()`,awaitPromise:true,returnByValue:true},sessionId);
          if (unchanged.exceptionDetails || unchanged.result?.value !== true) throw new Error('PAC 过期对照期间设置被改写');
          console.log('隔离 Edge PAC 过期对照：短期合成直连项在无后台写入时按时间过期，独立后续请求走代理且 PAC 未改写；仅本机 HTTP，不代表失败可立即恢复或真实流量归因。');
          // Simulated timestamps are encoded in fixed fixture URLs; do not
          // modify system clocks. Investigate whether PAC script globals can
          // remember expiry across lookups, then separately after restart.
          const statefulSource = `var fixtureExpired = false;
            function FindProxyForURL(url, host) {
              if (host !== 'route.alaxee.test') return 'DIRECT';
              if (url.indexOf('pacclock=') < 0) return 'DIRECT';
              if (url.indexOf('pacclock=late') >= 0) fixtureExpired = true;
              return fixtureExpired ? 'PROXY 127.0.0.1:${proxyPort}' : 'DIRECT';
            }`;
          statefulClockConfig={mode:'pac_script',pacScript:{mandatory:true,data:statefulSource}};
          const installClock=await cdp.send('Runtime.evaluate',{expression:`(async()=>{await chrome.proxy.settings.set({value:${JSON.stringify(statefulClockConfig)},scope:'regular'});return labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}),${JSON.stringify(statefulClockConfig)});})()`,awaitPromise:true,returnByValue:true},sessionId);
          if (installClock.exceptionDetails || installClock.result?.value!==true) throw new Error('状态 PAC 对照未安装');
          const clockResults=[];
          for (const marker of ['early','late','rollback']) {
            const reply=await cdp.send('Runtime.evaluate',{expression:`fetch('/lab-permission?pacclock=${marker}',{cache:'no-store'}).then(r=>r.text())`,awaitPromise:true,returnByValue:true},expirySession);
            if (reply.exceptionDetails || !['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(reply.result?.value)) throw new Error('状态 PAC 对照请求未完成');
            clockResults.push(reply.result.value);
          }
          console.log(`隔离 Edge 有状态 PAC 合成时间对照：早于期限、超过期限、回拨到期限内的独立请求结果=${clockResults.join(',')}；不修改系统时钟，不能证明真实 PAC 状态持久性。`);
          // Explicitly clear and reinstall the exact same source to test
          // whether relying on the JavaScript global survives reinstatement.
          const reinstallClock=await cdp.send('Runtime.evaluate',{expression:`(async()=>{await chrome.proxy.settings.clear({scope:'regular'});await chrome.proxy.settings.set({value:${JSON.stringify(statefulClockConfig)},scope:'regular'});return labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}),${JSON.stringify(statefulClockConfig)});})()`,awaitPromise:true,returnByValue:true},sessionId);
          if (reinstallClock.exceptionDetails || reinstallClock.result?.value!==true) throw new Error('状态 PAC 重新安装失败');
          const resetClock=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?pacclock=rollback-after-reinstall',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},expirySession);
          if (resetClock.exceptionDetails || !['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(resetClock.result?.value)) throw new Error('状态 PAC 重新安装后的请求未完成');
          console.log(`隔离 Edge 状态 PAC 重新安装对照：清除并安装相同 PAC 后，合成回拨请求结果=${resetClock.result.value}；不代表所有状态重置时机。`);
          await cdp.send('Target.closeTarget',{targetId:expiryPage.targetId});
        }
        if (!hostUiRequiredApi) {
          // Experiment only: restart this disposable browser with the same
          // profile after the actual host UI grant. Never restart a user browser.
          const exited = new Promise(done => child.once('exit',done));
          cdp.close(); child.kill('SIGTERM');
          await timeout(exited,10000,'首次 host 授权对照浏览器未退出');
          child = spawn(binary,args,browserOptions);
          cdp = await createCdp(await devtoolsUrl(child));
          const page = await cdp.send('Target.createTarget',{url:`chrome-extension://${extensionId}/lab.html`});
          ({sessionId} = await cdp.send('Target.attachToTarget',{targetId:page.targetId,flatten:true}));
          let pageReady = false;
          const readyUntil = Date.now() + 35000;
          do {
            try { const state = await cdp.send('Runtime.evaluate',{expression:'!!globalThis.labCore && !!chrome?.webRequest',returnByValue:true},sessionId); pageReady = state.result?.value === true; }
            catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
            if (!pageReady) await new Promise(done => setTimeout(done,150));
          } while (!pageReady && Date.now() < readyUntil);
          if (!pageReady || !await hasPermission() || !await hasHostPermission()) throw new Error('隔离浏览器重启后授权状态或测试页面未就绪');
          if (statefulClockConfig) {
            const persisted=await cdp.send('Runtime.evaluate',{expression:`(async()=>labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}),${JSON.stringify(statefulClockConfig)}))()`,awaitPromise:true,returnByValue:true},sessionId);
            if (persisted.exceptionDetails || typeof persisted.result?.value!=='boolean') throw new Error('重启后的状态 PAC 身份不可读');
            if (persisted.result.value) {
              const clockPage=await cdp.send('Target.createTarget',{url:`http://route.alaxee.test:${originPort}/lab-permission?pacclock=rollback-after-restart`});
              const clockSession=(await cdp.send('Target.attachToTarget',{targetId:clockPage.targetId,flatten:true})).sessionId;
              let marker;
              const end=Date.now()+20000;
              do {
                try { const state=await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' ? document.body?.innerText : null",returnByValue:true},clockSession); marker=state.result?.value; }
                catch(error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
                if (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(marker)) await new Promise(done=>setTimeout(done,100));
              } while (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(marker) && Date.now()<end);
              if (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(marker)) throw new Error('重启后状态 PAC 对照未完成');
              await cdp.send('Target.closeTarget',{targetId:clockPage.targetId});
              console.log(`隔离 Edge 有状态 PAC 重启对照：临时浏览器保留同一 PAC 后重启，合成回拨请求结果=${marker}；不修改系统时钟。`);
            } else console.log('隔离 Edge 有状态 PAC 重启对照：重启后原 PAC 未保持，未推断状态。');
          }
          const reset = await cdp.send('Runtime.evaluate',{expression:`(async () => {
            await chrome.proxy.settings.set({value:${JSON.stringify(fixtureConfig)},scope:'regular'});
            globalThis.hostUiEvents = [];
            globalThis.hostUiListener = d => {
              const url = new URL(d.url);
              if (url.pathname === '/lab-permission') hostUiEvents.push({fixtureCase:url.searchParams.get('case'),status:d.statusCode});
            };
            chrome.webRequest.onCompleted.addListener(hostUiListener,{urls:['http://route.alaxee.test/*']});
            return chrome.webRequest.onCompleted.hasListener(hostUiListener);
          })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (reset.exceptionDetails || reset.result?.value !== true) throw new Error('隔离浏览器重启后监听器未就绪');
          const afterRestart = await hostUiVisit('after-restart');
          console.log(`隔离 Edge 首次 UI 授权后的生命周期对照：仅重启临时浏览器并保留其临时配置，权限仍存在；重启后独立本机请求的完成事件数=${afterRestart}。不能以此要求用户重启浏览器。`);
        }
      } else {
      if (process.env.ALAXEE_LAB_RESTART_AFTER_GRANT === "1") {
        // Test-only browser restart with the same disposable profile. This is
        // not a product workaround and must not touch a user's browser.
        const exited = new Promise((done) => child.once("exit", done));
        cdp.close();
        child.kill("SIGTERM");
        await timeout(exited, 10000, "实验浏览器未退出");
        if (hostTransitionLab) {
          // The disposable first install required this synthetic host. Move it
          // to optional before relaunch to investigate a previously granted host;
          // this deliberately does NOT exercise a first-time permission prompt.
          manifest.host_permissions = manifest.host_permissions.filter(origin => origin !== 'http://route.alaxee.test/*');
          manifest.optional_host_permissions = ['http://route.alaxee.test/*'];
          await writeFile(manifestPath, JSON.stringify(manifest));
        }
        child = spawn(binary, args, browserOptions);
        cdp = await createCdp(await devtoolsUrl(child));
        const newPage = await cdp.send("Target.createTarget", {url:`chrome-extension://${extensionId}/lab.html`});
        ({ sessionId } = await cdp.send("Target.attachToTarget", {targetId:newPage.targetId, flatten:true}));
        let pageReady = false;
        const end = Date.now() + 35000;
        do {
          try { const state = await cdp.send("Runtime.evaluate", {expression:"!!globalThis.labCore && !!chrome?.webRequest", returnByValue:true}, sessionId); pageReady = state.result?.value === true; }
          catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
          if (!pageReady) await new Promise((done) => setTimeout(done, 150));
        } while (!pageReady && Date.now() < end);
        if (!pageReady || !await hasPermission()) throw new Error("实验浏览器重启后权限或页面未就绪");
        if (hostTransitionLab) {
          if (!await hasHostPermission()) await grantHost();
          if (!await hasHostPermission()) throw new Error("合成 host 未获授权");
          console.log("隔离 host 权限迁移：先在临时副本必需 host 中安装，再转为可选 host；不模拟首次授权提示。");
        }
        console.log("权限实验仅重启了隔离浏览器并保留其临时配置。");
      }
      const setupPermission = await cdp.send("Runtime.evaluate", { expression: `(() => {
        globalThis.permissionEvents = [];
        globalThis.permissionAllEvents = [];
        globalThis.permissionListener = d => { permissionAllEvents.push({path:new URL(d.url).pathname, status:d.statusCode}); if (new URL(d.url).pathname === '/lab-permission') permissionEvents.push(d.statusCode); };
        chrome.webRequest.onCompleted.addListener(permissionListener, {urls:['http://route.alaxee.test/*']});
        globalThis.permissionErrors = [];
        chrome.webRequest.onErrorOccurred.addListener(d => { if (new URL(d.url).pathname === '/lab-permission-drop') permissionErrors.push(true); }, {urls:['http://route.alaxee.test/*']});
        return true;
      })()`, returnByValue: true }, sessionId);
      if (setupPermission.exceptionDetails || setupPermission.result?.value !== true) throw new Error("可选权限事件监听器未就绪");
      const settings = { mode:"proxy", scheme:"http", host:"127.0.0.1", port:String(proxyPort),
        whitelist:[{host:"route.alaxee.test",includeSubdomains:false}], blacklist:[] };
      const config = buildChromeProxyConfig(settings);
      const set = await cdp.send("Runtime.evaluate", { expression: `(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(config)},scope:'regular'}); return true; })()`, awaitPromise: true, returnByValue: true }, sessionId);
      if (set.exceptionDetails || set.result?.value !== true) throw new Error("权限实验代理设置失败");
      async function visit() {
        const { targetId } = await cdp.send("Target.createTarget", { url:`http://route.alaxee.test:${originPort}/lab-permission` });
        const { sessionId: pageSession } = await cdp.send("Target.attachToTarget", {targetId, flatten:true});
        let ready = false;
        const until = Date.now() + 20000;
        do {
          try { const page = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'",returnByValue:true}, pageSession); ready = page.result?.value === true; }
          catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
          if (!ready) await new Promise((done) => setTimeout(done, 150));
        } while (!ready && Date.now() < until);
        if (!ready) throw new Error("权限实验页面未就绪");
        await cdp.send("Target.closeTarget", { targetId });
      }
      async function count() {
        const result = await cdp.send("Runtime.evaluate", {expression:"permissionEvents.length",returnByValue:true}, sessionId);
        if (!Number.isInteger(result.result?.value)) throw new Error("权限实验事件计数无法读取");
        return result.result.value;
      }
      await visit();
      const limit = Date.now() + 5000;
      while (await count() < 1 && Date.now() < limit) await new Promise((done) => setTimeout(done, 100));
      const firstCount = await count();
      if (firstCount !== 1) {
        const diagnostic = await cdp.send("Runtime.evaluate", { expression:`(async () => ({api:await chrome.permissions.contains({permissions:['webRequest']}), host:await chrome.permissions.contains({origins:['http://route.alaxee.test/*']}), listener:chrome.webRequest.onCompleted.hasListener(permissionListener), events:permissionAllEvents}))()`,awaitPromise:true,returnByValue:true }, sessionId);
        throw new Error(`授予权限后测试事件数不符：${firstCount}，状态=${JSON.stringify(diagnostic.result?.value)}`);
      }
      const removed = await cdp.send("Runtime.evaluate", { expression:`chrome.permissions.remove(${JSON.stringify(permissions)})`, awaitPromise:true, returnByValue:true }, sessionId);
      if (removed.exceptionDetails || removed.result?.value !== true || await hasPermission()) throw new Error("可选观察权限未撤销");
      await visit();
      await new Promise((done) => setTimeout(done, 500));
      if (await count() !== 1) throw new Error("撤销权限后仍收到测试事件");
      // Revocation alone does not change the already installed proxy setting.
      // Exercise a failed direct fetch and a separate later request, without
      // installing any recovery handler or replaying the failed request.
      const {targetId: revokedTarget} = await cdp.send("Target.createTarget", {url:`http://route.alaxee.test:${originPort}/lab-permission`});
      const {sessionId: revokedSession} = await cdp.send("Target.attachToTarget", {targetId:revokedTarget,flatten:true});
      let revokedReady = false;
      const revokedUntil = Date.now() + 20000;
      do {
        try { const page = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'",returnByValue:true},revokedSession); revokedReady = page.result?.value === true; }
        catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!revokedReady) await new Promise(done => setTimeout(done,100));
      } while (!revokedReady && Date.now() < revokedUntil);
      if (!revokedReady) throw new Error("权限撤销对照页面未走直连或未就绪");
      const failure = await cdp.send("Runtime.evaluate", {expression:"fetch('/lab-permission-drop',{cache:'no-store'}).then(r=>r.text()).then(()=>'unexpected',()=> 'failed')",awaitPromise:true,returnByValue:true},revokedSession);
      if (failure.exceptionDetails || failure.result?.value !== 'failed' || permissionDropDirect < 1 || permissionDropProxy !== 0) throw new Error("权限撤销对照未发生预期的直连请求失败");
      const next = await cdp.send("Runtime.evaluate", {expression:"fetch('/lab-permission',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},revokedSession);
      if (next.exceptionDetails || next.result?.value !== 'DIRECT_FIXTURE') throw new Error("权限撤销后独立请求未按原配置走直连");
      await new Promise(done => setTimeout(done,500));
      const revokedState = await cdp.send("Runtime.evaluate", {expression:`(async () => ({errors:permissionErrors.length, owned:globalThis.labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}), ${JSON.stringify(config)})}))()`,awaitPromise:true,returnByValue:true},sessionId);
      if (revokedState.exceptionDetails || revokedState.result?.value?.errors !== 0 || revokedState.result?.value?.owned !== true || await count() !== 1) throw new Error("权限撤销对照的事件或配置状态不符");
      // Separate test: regrant the API, install the expiring entry *before*
      // revocation, then fail direct without any further writes until expiry.
      // No recovery intent is armed; this is not an automatic recovery handler.
      await grant();
      const reattach=await cdp.send('Runtime.evaluate',{expression:`(() => {
        chrome.webRequest.onCompleted.removeListener(permissionListener);
        chrome.webRequest.onCompleted.addListener(permissionListener,{urls:['http://route.alaxee.test/*']});
        globalThis.expiringErrors=0;
        globalThis.expiringErrorListener=d=>{if (new URL(d.url).pathname==='/lab-permission-drop') expiringErrors++;};
        chrome.webRequest.onErrorOccurred.addListener(expiringErrorListener,{urls:['http://route.alaxee.test/*']});
        return chrome.webRequest.onCompleted.hasListener(permissionListener) && chrome.webRequest.onErrorOccurred.hasListener(expiringErrorListener);
      })()`,returnByValue:true},sessionId);
      if (reattach.exceptionDetails || reattach.result?.value!==true) throw new Error('短期 PAC 对照重新注册监听器失败');
      const createdAt=Date.now(), expiresAt=createdAt+12000;
      const expiring=buildChromeProxyConfig({...settings,whitelist:[],blacklist:[],failoverDirect:false,
        smartRoutingEnabled:true,smartRoutingConsent:true,smartDirectRoutes:[{host:'route.alaxee.test',createdAt,expiresAt}]});
      const setExpiring=await cdp.send('Runtime.evaluate',{expression:`(async()=>{await chrome.proxy.settings.set({value:${JSON.stringify(expiring)},scope:'regular'}); return labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}),${JSON.stringify(expiring)});})()`,awaitPromise:true,returnByValue:true},sessionId);
      if (setExpiring.exceptionDetails || setExpiring.result?.value!==true || !await hasPermission()) throw new Error('撤权前短期 PAC 或观察权限未就绪');
      const beforeRevocation=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?case=before-expiring-revoke',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},revokedSession);
      if (beforeRevocation.exceptionDetails || beforeRevocation.result?.value!=='DIRECT_FIXTURE') throw new Error('撤权前短期 PAC 未走直连');
      const beforeCountUntil=Date.now()+5000;
      while (await count()<2 && Date.now()<beforeCountUntil) await new Promise(done=>setTimeout(done,50));
      const beforeCount=await count();
      const errorsBefore=(await cdp.send('Runtime.evaluate',{expression:'expiringErrors',returnByValue:true},sessionId)).result?.value;
      if (beforeCount!==2 || !Number.isInteger(errorsBefore)) throw new Error('撤权前短期 PAC 观察器未就绪');
      const removeBeforeExpiry=await cdp.send('Runtime.evaluate',{expression:`chrome.permissions.remove(${JSON.stringify(permissions)})`,awaitPromise:true,returnByValue:true},sessionId);
      if (removeBeforeExpiry.exceptionDetails || removeBeforeExpiry.result?.value!==true || await hasPermission() || Date.now()>=expiresAt) throw new Error('短期 PAC 到期前未撤销观察权限');
      const failureCountBefore=permissionDropDirect;
      const shortFailure=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission-drop?expiry=1',{cache:'no-store'}).then(r=>r.text()).then(()=>'unexpected',()=> 'failed')",awaitPromise:true,returnByValue:true},revokedSession);
      if (shortFailure.exceptionDetails || shortFailure.result?.value!=='failed' || permissionDropDirect<=failureCountBefore || Date.now()>=expiresAt) throw new Error('撤权短期 PAC 对照未在期限内复现直连失败');
      await new Promise(done=>setTimeout(done,Math.max(0,expiresAt-Date.now())+250));
      const expiringUnchanged=await cdp.send('Runtime.evaluate',{expression:`(async()=>labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}),${JSON.stringify(expiring)}))()`,awaitPromise:true,returnByValue:true},sessionId);
      if (expiringUnchanged.exceptionDetails || expiringUnchanged.result?.value!==true) throw new Error('撤权短期 PAC 对照被改写');
      const afterRevokedExpiry=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?case=revoked-expiry',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},revokedSession);
      const errorsAfter=(await cdp.send('Runtime.evaluate',{expression:'expiringErrors',returnByValue:true},sessionId)).result?.value;
      if (afterRevokedExpiry.exceptionDetails || afterRevokedExpiry.result?.value!=='PROXY_FIXTURE' || await count()!==beforeCount || errorsAfter!==errorsBefore) throw new Error('撤权短期 PAC 到期后的请求或观察结果不符');
      const restoreConfig=await cdp.send('Runtime.evaluate',{expression:`chrome.proxy.settings.set({value:${JSON.stringify(config)},scope:'regular'})`,awaitPromise:true},sessionId);
      if (restoreConfig.exceptionDetails) throw new Error('撤权短期 PAC 对照未恢复测试设置');
      console.log('隔离 Edge 撤权无观察到期对照：观察权限有效时安装短期 PAC 并确认直连，撤权后直连失败且没有事件；PAC 未改写并到期后，独立请求走代理；到期前不保证恢复。');
      await cdp.send("Target.closeTarget", {targetId:revokedTarget});
      console.log("隔离 Edge 权限撤销风险对照：撤销可选观察 API 后，原直连 PAC 仍生效；合成直连失败未被监听，独立后续请求仍直连。实验未安装恢复逻辑，仅虚构域名。");
      await grant();
      const restoreListener = await cdp.send("Runtime.evaluate", { expression:`(() => { chrome.webRequest.onCompleted.removeListener(permissionListener); globalThis.permissionEvents = []; globalThis.permissionListener = d => { if (new URL(d.url).pathname === '/lab-permission') permissionEvents.push(d.statusCode); }; chrome.webRequest.onCompleted.addListener(permissionListener, {urls:['http://route.alaxee.test/*']}); return true; })()`,returnByValue:true }, sessionId);
      if (restoreListener.exceptionDetails || restoreListener.result?.value !== true) throw new Error("重新授权后监听器未就绪");
      await visit();
      const regrantLimit = Date.now() + 5000;
      while (await count() < 1 && Date.now() < regrantLimit) await new Promise((done) => setTimeout(done, 100));
      const finalCount = await count();
      if (finalCount !== 1) throw new Error(`重新授权后测试事件数不符：${finalCount}`);
      if (process.env.ALAXEE_LAB_RESTART_AFTER_GRANT === "1") {
        async function workerCount() {
          const state = await cdp.send("Runtime.evaluate", {expression:"chrome.storage.session.get('labCount').then(x => x.labCount || 0)",awaitPromise:true,returnByValue:true}, sessionId);
          if (!Number.isInteger(state.result?.value)) throw new Error("实验后台计数不可读");
          return state.result.value;
        }
        async function expectWorkerIncrement(previous) {
          const end = Date.now() + 5000;
          let current;
          do { current = await workerCount(); if (current > previous) break; await new Promise((done) => setTimeout(done,100)); } while (Date.now() < end);
          if (current !== previous + 1) throw new Error(`实验后台未观察到唯一请求：前=${previous}，后=${current}`);
          return current;
        }
        const before = await workerCount();
        await visit();
        const observed = await expectWorkerIncrement(before);
        await cdp.send("ServiceWorker.enable", {}, sessionId);
        await cdp.send("ServiceWorker.stopAllWorkers", {}, sessionId);
        const stopEnd = Date.now() + 10000;
        let stopped = false;
        do {
          const targets = await cdp.send("Target.getTargets");
          stopped = !targets.targetInfos.some((target) => target.type === "service_worker" && target.url === `chrome-extension://${extensionId}/background.js`);
          if (!stopped) await new Promise((done) => setTimeout(done,100));
        } while (!stopped && Date.now() < stopEnd);
        if (!stopped) throw new Error("未确认实验扩展后台已停止");
        await visit();
        await expectWorkerIncrement(observed);
        console.log("隔离 Edge：可选权限已获准并重启后，实验后台停止后可由本机合成事件唤醒并计数；未测试真实网站。");
        // Test the permissions.onRemoved event in the disposable worker. The
        // harness arms only synthetic settings and does not touch user data.
        const fallback = buildChromeProxyConfig({...settings,whitelist:[]});
        const changed = structuredClone(config);
        changed.pacScript.data += '\n// unrelated fixture write';
        async function setPermissionConfig(value) {
          const state = await cdp.send("Runtime.evaluate", {expression:`(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(value)},scope:'regular'}); return globalThis.labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}), ${JSON.stringify(value)}); })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (state.exceptionDetails || state.result?.value !== true) throw new Error("权限恢复对照设置未生效");
        }
        async function armPermissionRecovery() {
          const result = await cdp.send("Runtime.evaluate", {expression:`chrome.storage.session.set({fixturePermissionRecoveryIntent:{expected:${JSON.stringify(config)},fallback:${JSON.stringify(fallback)}},fixturePermissionRecoveryResult:'pending'})`,awaitPromise:true},sessionId);
          if (result.exceptionDetails) throw new Error("权限恢复对照未保存意图");
        }
        async function stopPermissionWorker() {
          await cdp.send("ServiceWorker.stopAllWorkers", {}, sessionId);
          const end = Date.now() + 10000;
          do {
            const targets = await cdp.send("Target.getTargets");
            if (!targets.targetInfos.some(target => target.type === 'service_worker' && target.url === `chrome-extension://${extensionId}/background.js`)) return;
            await new Promise(done => setTimeout(done,100));
          } while (Date.now() < end);
          throw new Error("权限恢复对照后台未停止");
        }
        async function revokeAndWait(expected) {
          const removal = await cdp.send("Runtime.evaluate", {expression:`chrome.permissions.remove(${JSON.stringify(permissions)})`,awaitPromise:true,returnByValue:true},sessionId);
          if (removal.exceptionDetails || removal.result?.value !== true || await hasPermission()) throw new Error("权限恢复对照未撤销权限");
          let state;
          const end = Date.now() + 5000;
          do {
            const value = await cdp.send("Runtime.evaluate", {expression:"chrome.storage.session.get('fixturePermissionRecoveryResult')",awaitPromise:true,returnByValue:true},sessionId);
            state = value.result?.value?.fixturePermissionRecoveryResult;
            if (state !== 'pending') break;
            await new Promise(done => setTimeout(done,50));
          } while (Date.now() < end);
          if (state !== expected) throw new Error(`权限撤销处理结果不符：期望=${expected}，实际=${state}`);
        }
        async function matchesPermissionConfig(value) {
          const result = await cdp.send("Runtime.evaluate", {expression:`(async () => globalThis.labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}),${JSON.stringify(value)}))()`,awaitPromise:true,returnByValue:true},sessionId);
          return result.result?.value === true;
        }
        await setPermissionConfig(config);
        await armPermissionRecovery();
        await stopPermissionWorker();
        await revokeAndWait('restored');
        if (!await matchesPermissionConfig(fallback)) throw new Error("权限撤销后未恢复代理配置");
        const {targetId: proxyAfterRevoke} = await cdp.send("Target.createTarget", {url:`http://route.alaxee.test:${originPort}/lab-permission`});
        const {sessionId: proxyAfterSession} = await cdp.send("Target.attachToTarget", {targetId:proxyAfterRevoke,flatten:true});
        let proxyAfterReady = false;
        const proxyAfterUntil = Date.now() + 20000;
        do {
          try { const page = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.body?.innerText === 'PROXY_FIXTURE'",returnByValue:true},proxyAfterSession); proxyAfterReady = page.result?.value === true; }
          catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
          if (!proxyAfterReady) await new Promise(done => setTimeout(done,100));
        } while (!proxyAfterReady && Date.now() < proxyAfterUntil);
        if (!proxyAfterReady) throw new Error("权限撤销恢复后的独立请求未走代理");
        await cdp.send("Target.closeTarget", {targetId:proxyAfterRevoke});
        await grant();
        await setPermissionConfig(changed);
        await armPermissionRecovery();
        await stopPermissionWorker();
        await revokeAndWait('conflict');
        if (!await matchesPermissionConfig(changed)) throw new Error("权限撤销冲突对照改写了不同设置");
        const clear = await cdp.send("Runtime.evaluate", {expression:"chrome.storage.session.remove(['fixturePermissionRecoveryIntent','fixturePermissionRecoveryResult'])",awaitPromise:true},sessionId);
        if (clear.exceptionDetails) throw new Error("权限恢复对照清理失败");
        await grant();
        await setPermissionConfig(config);
        console.log("隔离 Edge 权限撤销恢复对照：停止临时后台后撤销可选 API，事件唤醒后台并在配置完全匹配时恢复代理；预先替换配置则报告冲突，不改写。仅本机测试，读取与写入仍非原子。");
        if (hostTransitionLab) {
          await armPermissionRecovery();
          await stopPermissionWorker();
          const removal = await cdp.send("Runtime.evaluate", {expression:`chrome.permissions.remove(${JSON.stringify(hostPermission)})`,awaitPromise:true,returnByValue:true},sessionId);
          if (removal.exceptionDetails || removal.result?.value !== true || await hasHostPermission() || !await hasPermission()) throw new Error("可选 host 权限未独立撤销");
          let state;
          const end = Date.now() + 5000;
          do {
            const value = await cdp.send("Runtime.evaluate", {expression:"chrome.storage.session.get('fixturePermissionRecoveryResult')",awaitPromise:true,returnByValue:true},sessionId);
            state = value.result?.value?.fixturePermissionRecoveryResult;
            if (state !== 'pending') break;
            await new Promise(done => setTimeout(done,50));
          } while (Date.now() < end);
          if (state !== 'restored' || !await matchesPermissionConfig(fallback)) throw new Error(`可选 host 撤销后恢复不符：${state}`);
          const target = await cdp.send("Target.createTarget", {url:`http://route.alaxee.test:${originPort}/lab-permission`});
          const attached = await cdp.send("Target.attachToTarget", {targetId:target.targetId,flatten:true});
          let ready = false;
          const until = Date.now() + 20000;
          do {
            try { const page = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.body?.innerText === 'PROXY_FIXTURE'",returnByValue:true},attached.sessionId); ready = page.result?.value === true; }
            catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
            if (!ready) await new Promise(done => setTimeout(done,100));
          } while (!ready && Date.now() < until);
          if (!ready) throw new Error("可选 host 撤销恢复后的独立请求未走代理");
          await cdp.send("Target.closeTarget", {targetId:target.targetId});
          await cdp.send("Runtime.evaluate", {expression:"chrome.storage.session.remove(['fixturePermissionRecoveryIntent','fixturePermissionRecoveryResult'])",awaitPromise:true},sessionId);
          console.log("隔离 Edge 可选 host 撤销对照：仅撤销合成域名 host 权限、保留 webRequest API；事件唤醒后台，在匹配设置时恢复代理，独立后续请求走代理。初始权限经实验迁移，不是首次授权交互。");
          // Do not re-request the removed host: this migration may not count as
          // an earlier optional grant, and a headed permission prompt is not
          // accepted by this unattended test. Remaining route tests run in the
          // separate non-transition CI invocation.
          await cdp.send("Runtime.evaluate", {expression:"chrome.proxy.settings.clear({scope:'regular'})",awaitPromise:true},sessionId);
        }
      }
      console.log(hostTransitionLab ? "隔离 Edge 可选 API 对照完成；host 权限来自临时配置迁移，未测试首次授权提示。" : "隔离 Edge 可选权限实验：授予后可观察、撤销后不再收到事件、重新授予后恢复；仅该实验的虚构域名 host 权限为必需权限，未测试 host 授权提示。");
      }
    }
    if (!hostTransitionLab && !hostUiLab) {
    const setup = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        globalThis.labEvents = [];
        chrome.webRequest.onCompleted.addListener(d => {
          if (d.url.includes('/lab-direct') || d.url.includes('/lab-proxy'))
            labEvents.push({ ip: d.ip || null, fromCache: d.fromCache, statusCode: d.statusCode });
        }, {urls: ['http://route.alaxee.test/*']});
        return true;
      })()`, returnByValue: true
    }, sessionId);
    if (setup.exceptionDetails || setup.result?.value !== true) throw new Error("测试观察器未就绪");
    async function executeRoute(name, config, expected) {
      const set = await cdp.send("Runtime.evaluate", {
        expression: `(async () => { await chrome.proxy.settings.set({value: ${JSON.stringify(config)},scope:'regular'}); return true; })()`,
        awaitPromise: true, returnByValue: true
      }, sessionId);
      if (set.exceptionDetails || set.result?.value !== true) throw new Error("测试 PAC 设置失败");
      const { targetId: routeTarget } = await cdp.send("Target.createTarget", { url: `http://route.alaxee.test:${originPort}/lab-${name}` });
      const { sessionId: routeSession } = await cdp.send("Target.attachToTarget", { targetId: routeTarget, flatten: true });
      let body, events;
      const end = Date.now() + 25000;
      do {
        try {
          const page = await cdp.send("Runtime.evaluate", { expression: "document.readyState === 'complete' ? document.body?.innerText : null", returnByValue: true }, routeSession);
          body = page.result?.value;
        } catch (error) {
          if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;
        }
        const result = await cdp.send("Runtime.evaluate", { expression: "globalThis.labEvents", returnByValue: true }, sessionId);
        events = result.result?.value;
        if (body === expected && events?.length >= (name === "direct" ? 1 : 2)) break;
        await new Promise((done) => setTimeout(done, 150));
      } while (Date.now() < end);
      await cdp.send("Target.closeTarget", { targetId: routeTarget });
      if (body !== expected || events?.length !== (name === "direct" ? 1 : 2)) throw new Error(`观察实验 ${name} 未收到预期结果：正文匹配=${body === expected}，事件数=${events?.length ?? 0}`);
      const event = events.at(-1);
      if (event.statusCode !== 200 || event.fromCache !== false) throw new Error("观察实验响应事件不符合预期");
      return event;
    }
    const routeSettings = { mode: "proxy", scheme: "http", host: "127.0.0.1", port: String(proxyPort), whitelist: [], blacklist: [] };
    const directConfig = buildChromeProxyConfig({ ...routeSettings, whitelist: [{ host: "route.alaxee.test", includeSubdomains: false }] });
    const proxyConfig = buildChromeProxyConfig(routeSettings);
    const direct = await executeRoute("direct", directConfig, "DIRECT_FIXTURE");
    const proxy = await executeRoute("proxy", proxyConfig, "PROXY_FIXTURE");
    if (!externalPort && process.env.ALAXEE_LAB_ALTERNATE === "1") {
      // Controlled orchestration: the Node test schedules separate browser
      // requests and PAC writes. It is not an automatic extension controller.
      const lab = createAlternatingLab({trialIntervalMs:1});
      const context = {simulationOnly:true, enabled:true, consent:true, directTrialConsent:true, epoch:'fixture'};
      const host = 'route.alaxee.test';
      const listener = await cdp.send("Runtime.evaluate", {expression:`(() => {
        globalThis.alternatingStarts = new Map(); globalThis.alternatingEvents = [];
        const filter = {urls:['http://route.alaxee.test/*']};
        chrome.webRequest.onBeforeRequest.addListener(d => {
          if (new URL(d.url).pathname === '/lab-alternating') alternatingStarts.set(d.requestId,{at:d.timeStamp,bytes:null});
        }, filter);
        chrome.webRequest.onHeadersReceived.addListener(d => {
          const start = alternatingStarts.get(d.requestId);
          if (!start) return;
          const headers=(d.responseHeaders||[]).filter(h=>h.name.toLowerCase()==='content-length');
          start.bytes=headers.length===1 && /^[0-9]+$/.test(headers[0].value||'') ? Number(headers[0].value) : null;
        }, filter, ['responseHeaders']);
        globalThis.alternatingFailures = [];
        chrome.webRequest.onErrorOccurred.addListener(d => {
          if (new URL(d.url).pathname === '/lab-alternating-fail') alternatingFailures.push({type:d.type});
        }, filter);
        chrome.webRequest.onCompleted.addListener(d => {
          if (new URL(d.url).pathname !== '/lab-alternating') return;
          const start = alternatingStarts.get(d.requestId); alternatingStarts.delete(d.requestId);
          alternatingEvents.push({type:d.type, status:d.statusCode, fromCache:d.fromCache, duration:d.timeStamp-start?.at, bytes:start?.bytes});
        }, filter);
        return true;
      })()`,returnByValue:true}, sessionId);
      if (listener.exceptionDetails || listener.result?.value !== true) throw new Error("交替试验观察器未就绪");
      // Load a local fixture page once before the sequence; it is not the data sample.
      const initial = await cdp.send("Runtime.evaluate", {expression:`chrome.proxy.settings.set({value:${JSON.stringify(directConfig)},scope:'regular'})`,awaitPromise:true}, sessionId);
      if (initial.exceptionDetails) throw new Error("交替试验页面配置失败");
      const {targetId: altTarget} = await cdp.send("Target.createTarget", {url:`http://route.alaxee.test:${originPort}/lab-post-page`});
      const {sessionId: altSession} = await cdp.send("Target.attachToTarget", {targetId:altTarget,flatten:true});
      let pageReady = false;
      const readyUntil = Date.now() + 20000;
      do {
        try { const page = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'",returnByValue:true}, altSession); pageReady = page.result?.value === true; }
        catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!pageReady) await new Promise((done) => setTimeout(done,100));
      } while (!pageReady && Date.now() < readyUntil);
      if (!pageReady) throw new Error("交替试验页面未就绪");
      async function requestSample(expectedRoute) {
        const now = Date.now();
        if (lab.route(host,context,now) !== expectedRoute) throw new Error("模拟路线与试验计划不符");
        const config = buildChromeProxyConfig({...routeSettings, whitelist:[], blacklist:[], failoverDirect:false,
          smartRoutingEnabled:true, smartRoutingConsent:true, smartDirectRoutes:lab.directSnapshot(context,now)});
        const set = await cdp.send("Runtime.evaluate", {expression:`chrome.proxy.settings.set({value:${JSON.stringify(config)},scope:'regular'})`,awaitPromise:true}, sessionId);
        if (set.exceptionDetails) throw new Error("交替试验 PAC 写入失败");
        const oldCount = (await cdp.send("Runtime.evaluate", {expression:"alternatingEvents.length",returnByValue:true},sessionId)).result?.value;
        const result = await cdp.send("Runtime.evaluate", {expression:"fetch('/lab-alternating',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true}, altSession);
        const expected = expectedRoute === 'direct' ? 'DIRECT_FIXTURE' : 'PROXY_FIXTURE';
        if (result.exceptionDetails || result.result?.value !== expected) throw new Error(`交替试验路线结果不符：期望=${expectedRoute}，正文=${result.result?.value}`);
        let events;
        const end = Date.now() + 5000;
        do {
          events = (await cdp.send("Runtime.evaluate", {expression:"globalThis.alternatingEvents",returnByValue:true},sessionId)).result?.value;
          if (events?.length === oldCount + 1) break;
          await new Promise((done) => setTimeout(done,50));
        } while (Date.now() < end);
        const event = events?.at(-1);
        if (events?.length !== oldCount + 1 || event?.type !== 'xmlhttprequest' || event.status !== 200 || event.fromCache !== false || !Number.isFinite(event.duration) || event.duration <= 0) throw new Error("交替试验未获得有效合成事件");
        if (!lab.observe({host,route:expectedRoute,type:event.type,result:'success',durationMs:event.duration,bytes:event.bytes,stable:true,redirected:false,fromCache:false},context,Date.now())) throw new Error("交替试验样本未被模拟策略接受");
      }
      for (let n=0; n<3; n++) await requestSample('proxy');
      for (let n=0; n<3; n++) {
        if (!lab.startTrial(host,context,Date.now())) throw new Error("交替试验无法安排直连尝试");
        await requestSample('direct');
        if (n<2) await requestSample('proxy');
      }
      if (lab.route(host,context,Date.now()) !== 'direct' || alternatingDirect !== 3 || alternatingProxy !== 5) throw new Error(`交替试验未选中较快的直连：直连=${alternatingDirect}，代理=${alternatingProxy}`);
      const failed = await cdp.send("Runtime.evaluate", {expression:"fetch('/lab-alternating-fail',{cache:'no-store'}).then(r=>r.text()).then(()=>false,()=>true)",awaitPromise:true,returnByValue:true}, altSession);
      let failures;
      const failureEnd = Date.now() + 5000;
      do {
        failures = (await cdp.send("Runtime.evaluate", {expression:"globalThis.alternatingFailures",returnByValue:true},sessionId)).result?.value;
        if (failures?.length) break;
        await new Promise((done) => setTimeout(done,50));
      } while (Date.now() < failureEnd);
      if (failed.exceptionDetails || failed.result?.value !== true || failures?.length !== 1 || failures[0].type !== 'xmlhttprequest' || alternatingFailureDirect !== 1 || alternatingFailureProxy !== 0) throw new Error("交替试验没有观察到预期直连失败");
      if (!lab.observe({host,route:'direct',type:'xmlhttprequest',result:'failure',stable:true,redirected:false,fromCache:false},context,Date.now()) || lab.route(host,context,Date.now()) !== 'proxy') throw new Error("交替试验失败后未恢复代理计划");
      // A separately initiated later request verifies the new simulated plan.
      await requestSample('proxy');
      if (alternatingProxy !== 6 || alternatingFailureDirect !== 1 || alternatingFailureProxy !== 0) throw new Error("交替试验后续请求没有交给代理");
      await cdp.send("Target.closeTarget", {targetId:altTarget});
      console.log("隔离 Edge 交替对照：测试脚本调度三次代理基线、三次直连和两次代理请求；模拟策略基于事件耗时选中人为设为更快的直连。随后直连失败，独立后续请求交给代理；无真实网站、生产自动接线或实验脚本重放。");
      // Repeat with the temporary extension worker scheduling trial switches and
      // observing events itself. The harness only initiates the independent
      // fixture requests and checks results; it does not switch PAC per request.
      const setDirect = await cdp.send("Runtime.evaluate", {expression:`chrome.proxy.settings.set({value:${JSON.stringify(directConfig)},scope:'regular'})`,awaitPromise:true}, sessionId);
      if (setDirect.exceptionDetails) throw new Error("后台自动交替页面配置失败");
      const {targetId: autoTarget} = await cdp.send("Target.createTarget", {url:`http://route.alaxee.test:${originPort}/lab-post-page`});
      const {sessionId: autoSession} = await cdp.send("Target.attachToTarget", {targetId:autoTarget,flatten:true});
      let autoReady = false;
      const autoReadyUntil = Date.now() + 20000;
      do {
        try { const page = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'",returnByValue:true}, autoSession); autoReady = page.result?.value === true; }
        catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!autoReady) await new Promise((done) => setTimeout(done,100));
      } while (!autoReady && Date.now() < autoReadyUntil);
      if (!autoReady) throw new Error("后台自动交替页面未就绪");
      async function autoMessage(message) {
        const result = await cdp.send("Runtime.evaluate", {expression:`chrome.runtime.sendMessage(${JSON.stringify(message)})`,awaitPromise:true,returnByValue:true}, sessionId);
        if (result.exceptionDetails || result.result?.value?.ok !== true) throw new Error(`实验后台未就绪：${JSON.stringify(result.result?.value ?? result.exceptionDetails)}`);
        return result.result.value;
      }
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      async function autoRequest(path, expectedBody, processed, queryHost = undefined) {
        const fetchResult = await cdp.send("Runtime.evaluate", {expression:`fetch(${JSON.stringify(path)},{cache:'no-store'}).then(r=>r.text()).catch(()=>'FAILED')`,awaitPromise:true,returnByValue:true}, autoSession);
        if (fetchResult.exceptionDetails || fetchResult.result?.value !== expectedBody) throw new Error(`后台自动交替请求结果不符：期望=${expectedBody}，实际=${fetchResult.result?.value}`);
        const until = Date.now() + 5000;
        let state;
        do {
          state = await autoMessage({type:'LAB_ALTERNATING_STATE',host:queryHost});
          if (state.handled === processed) return state;
          await new Promise((done) => setTimeout(done,50));
        } while (Date.now() < until);
        throw new Error(`实验后台没有处理事件：期望=${processed}，实际=${state?.handled}`);
      }
      const sequence = [
        ['PROXY_FIXTURE','proxy'], ['PROXY_FIXTURE','proxy'], ['PROXY_FIXTURE','direct'],
        ['DIRECT_FIXTURE','proxy'], ['PROXY_FIXTURE','direct'], ['DIRECT_FIXTURE','proxy'],
        ['PROXY_FIXTURE','direct'], ['DIRECT_FIXTURE','direct']
      ];
      for (let i=0; i<sequence.length; i++) {
        const state = await autoRequest('/lab-alternating',sequence[i][0],i+1);
        if (state.route !== sequence[i][1]) throw new Error(`后台自动交替路线不符：步骤=${i+1}，实际=${state.route}`);
      }
      const autoFailed = await autoRequest('/lab-alternating-fail','FAILED',9);
      if (autoFailed.route !== 'proxy') throw new Error("后台自动交替失败后未恢复代理");
      const afterFailure = await autoRequest('/lab-alternating','PROXY_FIXTURE',10);
      if (afterFailure.route !== 'proxy') throw new Error("后台自动交替失败后冷却失效");
      // The extension is not enabled in the disposable incognito context. Check
      // whether regular-profile PAC changes still affect its requests: avoiding
      // observation is not necessarily the same as avoiding route changes.
      const incognitoSetup=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve=>chrome.extension.isAllowedIncognitoAccess(allowed=>{
        globalThis.incognitoFixtureEvents=[];
        chrome.webRequest.onCompleted.addListener(d=>{
          if (new URL(d.url).searchParams.has('incognito-case')) incognitoFixtureEvents.push({tabId:d.tabId,type:d.type});
        },{urls:['http://route.alaxee.test/*']}); resolve(allowed);
      }))`,awaitPromise:true,returnByValue:true},sessionId);
      if (incognitoSetup.exceptionDetails || typeof incognitoSetup.result?.value!=='boolean') throw new Error('隐私窗口对照未能确认扩展授权状态');
      const incognitoContext=await cdp.send('Target.createBrowserContext',{disposeOnDetach:true});
      if (typeof incognitoContext.browserContextId!=='string') throw new Error('隔离隐私窗口上下文未创建');
      try {
        async function incognitoVisit(label) {
          const target=await cdp.send('Target.createTarget',{url:`http://route.alaxee.test:${originPort}/lab-permission?incognito-case=${label}`,browserContextId:incognitoContext.browserContextId});
          const targetSession=(await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
          let body;
          const until=Date.now()+20000;
          do {
            try {body=(await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' ? document.body?.innerText : null",returnByValue:true},targetSession)).result?.value;}
            catch(error) {if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;}
            if (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body)) await new Promise(done=>setTimeout(done,100));
          } while(!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body) && Date.now()<until);
          await cdp.send('Target.closeTarget',{targetId:target.targetId});
          if (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body)) throw new Error(`隔离隐私窗口请求未完成：${label}`);
          return body;
        }
        await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
        const incognitoProxy=await incognitoVisit('proxy');
        for (let i=1;i<=3;i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
        if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route!=='direct') throw new Error('隐私窗口对照未进入直连试验');
        const incognitoTrial=await incognitoVisit('trial');
        await new Promise(done=>setTimeout(done,500));
        const events=(await cdp.send('Runtime.evaluate',{expression:'incognitoFixtureEvents',returnByValue:true},sessionId)).result?.value;
        if (!Array.isArray(events) || events.length>2) throw new Error('隐私窗口对照事件数异常');
        console.log(`隔离 Edge 独立 CDP 上下文路线对照：扩展允许隐私窗口=${incognitoSetup.result.value}；常规代理时=${incognitoProxy}、常规直连试验时=${incognitoTrial}，监听事件=${events.length}。该上下文不能视作普通 InPrivate 窗口。`);
      } finally { await cdp.send('Target.disposeBrowserContext',{browserContextId:incognitoContext.browserContextId}); }
      // CDP's isolated browser context is not necessarily Edge's ordinary
      // InPrivate profile. Separately ask the disposable extension to open a
      // real incognito window, without enabling the extension there.
      async function ordinaryIncognitoVisit(label, sampleCount=0, checkTitle=false) {
        const url=`http://route.alaxee.test:${originPort}/lab-permission?incognito-case=window-${label}`;
        const created=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve=>chrome.windows.create({url:${JSON.stringify(url)},incognito:true,type:'popup'},win=>{
          const error=chrome.runtime.lastError; resolve({error:error?.message ?? null,id:win?.id ?? null,incognito:win?.incognito ?? null,resultType:typeof win});
        }))`,awaitPromise:true,returnByValue:true},sessionId);
        if (created.exceptionDetails || !created.result?.value || typeof created.result.value!=='object') throw new Error('普通隐私窗口对照未得到浏览器结果');
        const apiResult=created.result.value;
        if (apiResult.error) return {error:apiResult.error,apiResult};
        const windowId=apiResult.id;
        let target;
        try {
          const until=Date.now()+5000;
          do {
            target=(await cdp.send('Target.getTargets')).targetInfos.find(item=>item.type==='page' && item.url===url);
            if (!target) await new Promise(done=>setTimeout(done,100));
          } while(!target && Date.now()<until);
          if (!target) return {error:'未发现匹配测试 URL 的页面目标',apiResult};
          const regularInfo=await cdp.send('Target.getTargetInfo',{targetId:autoTarget});
          const separateContext=typeof target.browserContextId==='string' && typeof regularInfo.targetInfo?.browserContextId==='string' && target.browserContextId!==regularInfo.targetInfo.browserContextId;
          if (!separateContext) return {error:'不能确认该窗口与普通页面使用不同上下文',apiResult};
          const targetSession=(await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
          let body;
          const loadedUntil=Date.now()+20000;
          do {
            try {body=(await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' ? document.body?.innerText : null",returnByValue:true},targetSession)).result?.value;}
            catch(error) {if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;}
            if (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body)) await new Promise(done=>setTimeout(done,100));
          } while(!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body) && Date.now()<loadedUntil);
          if (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body)) throw new Error('普通隐私窗口测试页面未完成');
          const samples=[];
          for (let i=0;i<sampleCount;i++) {
            const result=await cdp.send('Runtime.evaluate',{expression:`fetch('/lab-alternating?private-sample=${i}',{cache:'no-store'}).then(r=>r.text()).catch(()=>'FAILED')`,awaitPromise:true,returnByValue:true},targetSession);
            if (result.exceptionDetails || !['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(result.result?.value)) throw new Error('隐私窗口样本请求未完成');
            samples.push(result.result.value);
            const waitUntil=Date.now()+1500;
            do {
              const state=await autoMessage({type:'LAB_ALTERNATING_STATE'});
              if (state.handled>=i+1) break;
              await new Promise(done=>setTimeout(done,50));
            } while(Date.now()<waitUntil);
          }
          let titleState=null;
          if (checkTitle) {
            const status=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
              const tabs=await chrome.tabs.query({});
              const privateTab=tabs.find(tab=>tab.url===${JSON.stringify(url)} && tab.incognito===true);
              const regularTab=tabs.find(tab=>tab.url===${JSON.stringify(`http://route.alaxee.test:${originPort}/lab-post-page`)} && tab.incognito===false);
              if (!privateTab || !regularTab) return {error:'fixture tabs not found'};
              const sync=await chrome.runtime.sendMessage({type:'SYNC_ALL_TABS'});
              return {sync,privateTitle:await chrome.action.getTitle({tabId:privateTab.id}),regularTitle:await chrome.action.getTitle({tabId:regularTab.id})};
            })()`,awaitPromise:true,returnByValue:true},sessionId);
            if (status.exceptionDetails) throw new Error('读取测试工具栏状态失败');
            titleState=status.result?.value;
          }
          return {body,apiResult,samples,titleState};
        } finally {
          // The disposable extension may not be permitted to inspect this
          // window. CDP closes only the exact test target it just created.
          if (target) await cdp.send('Target.closeTarget',{targetId:target.targetId}).catch(()=>{});
          else if (typeof windowId==='number') await cdp.send('Runtime.evaluate',{expression:`chrome.windows.remove(${windowId}).catch(()=>{})`,awaitPromise:true},sessionId).catch(()=>{});
        }
      }
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      const regularProxyControl=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?case=regular-proxy',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
      if (regularProxyControl.exceptionDetails || regularProxyControl.result?.value!=='PROXY_FIXTURE') throw new Error('隐私窗口对照的常规代理请求未到代理');
      const actualIncognitoProxy=await ordinaryIncognitoVisit('proxy');
      if (actualIncognitoProxy.body) {
        for (let i=1;i<=3;i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
        if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route!=='direct') throw new Error('普通隐私窗口对照未进入直连试验');
        const regularDirectControl=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?case=regular-direct',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
        if (regularDirectControl.exceptionDetails || regularDirectControl.result?.value!=='DIRECT_FIXTURE') throw new Error('隐私窗口对照的常规试验请求未走直连');
        const actualIncognitoTrial=await ordinaryIncognitoVisit('trial');
        await new Promise(done=>setTimeout(done,500));
        const events=(await cdp.send('Runtime.evaluate',{expression:"incognitoFixtureEvents.length",returnByValue:true},sessionId)).result?.value;
        if (!Number.isInteger(events)) throw new Error('普通隐私窗口对照事件数不可读');
        console.log(`隔离 Edge 普通隐私窗口路线对照：扩展允许隐私窗口=${incognitoSetup.result.value}；常规代理时=${actualIncognitoProxy.body}、直连试验时=${actualIncognitoTrial.body ?? actualIncognitoTrial.error}，累计监听事件=${events}，窗口 API 结果=${JSON.stringify(actualIncognitoProxy.apiResult)}；仅临时浏览器和本机合成请求。`);
      } else {
        console.log(`隔离 Edge 普通隐私窗口对照：${actualIncognitoProxy.error}，窗口 API 结果=${JSON.stringify(actualIncognitoProxy.apiResult)}；未判断路线。`);
      }
      if (inPrivateEnabledLab && actualIncognitoProxy.body) {
        const listener=await cdp.send('Runtime.evaluate',{expression:`(() => {
          globalThis.privateSampleEvents=[];
          chrome.webRequest.onBeforeRequest.addListener(d=>{
            if (!new URL(d.url).searchParams.has('private-sample')) return;
            const item={tabId:d.tabId,incognito:null}; privateSampleEvents.push(item);
            if (d.tabId>=0) chrome.tabs.get(d.tabId).then(tab=>{item.incognito=tab.incognito;},()=>{});
          },{urls:['http://route.alaxee.test/*']}); return true;
        })()`,returnByValue:true},sessionId);
        if (listener.exceptionDetails || listener.result?.value!==true) throw new Error('隐私窗口样本观察器未就绪');
        await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
        const privateLearning=await ordinaryIncognitoVisit('learning',3);
        if (!privateLearning.body || privateLearning.samples?.length!==3) throw new Error('隐私窗口样本对照未完成');
        const learningState=await autoMessage({type:'LAB_ALTERNATING_STATE'});
        const sampleEvents=(await cdp.send('Runtime.evaluate',{expression:'privateSampleEvents',returnByValue:true},sessionId)).result?.value;
        if (!Array.isArray(sampleEvents) || sampleEvents.length!==3 || sampleEvents.some(event=>event.incognito!==true) ||
            privateLearning.samples.some(body=>body!=='PROXY_FIXTURE') || learningState.handled!==0 || learningState.route!=='proxy') throw new Error(`隐私窗口样本未被保守丢弃：${JSON.stringify({sampleEvents,learningState})}`);
        console.log(`隔离 Edge 隐私窗口样本对照：三条本机请求响应=${JSON.stringify(privateLearning.samples)}，观察事件=${JSON.stringify(sampleEvents)}，实验后台计入=${learningState.handled}，普通配置路线=${learningState.route}。仅临时扩展，不代表产品实现。`);
        // Exercise the real packaged toolbar code with conflicting profile
        // configurations. Added tabs access is restricted to this test copy.
        // Restore the temporary profile's storage and proxy afterwards.
        const oldSettings=(await cdp.send('Runtime.evaluate',{expression:"chrome.storage.local.get('settings')",awaitPromise:true,returnByValue:true},sessionId)).result?.value;
        try {
          const configured=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
            await chrome.storage.local.set({settings:${JSON.stringify(routeSettings)}});
            await chrome.proxy.settings.set({value:{mode:'direct'},scope:'regular'});
            await chrome.proxy.settings.set({value:${JSON.stringify(proxyConfig)},scope:'incognito_persistent'});
            return true;
          })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (configured.exceptionDetails || configured.result?.value!==true) throw new Error('工具栏配置对照准备失败');
          const privateStatus=await ordinaryIncognitoVisit('toolbar-profile',0,true);
          if (privateStatus.body!=='PROXY_FIXTURE' || privateStatus.titleState?.sync?.ok!==true ||
              !privateStatus.titleState.privateTitle?.includes('交给代理') ||
              !privateStatus.titleState.regularTitle?.includes('浏览器直连')) {
            throw new Error(`工具栏配置对照不符：${JSON.stringify(privateStatus.titleState)}`);
          }
          const inverse=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
            await chrome.proxy.settings.set({value:${JSON.stringify(proxyConfig)},scope:'regular'});
            await chrome.proxy.settings.set({value:{mode:'direct'},scope:'incognito_persistent'});
            return true;
          })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (inverse.exceptionDetails || inverse.result?.value!==true) throw new Error('工具栏反向配置对照准备失败');
          const inverseStatus=await ordinaryIncognitoVisit('toolbar-inverse',0,true);
          if (inverseStatus.body!=='DIRECT_FIXTURE' || inverseStatus.titleState?.sync?.ok!==true ||
              !inverseStatus.titleState.privateTitle?.includes('浏览器直连') ||
              !inverseStatus.titleState.regularTitle?.includes('交给代理')) {
            throw new Error(`工具栏反向配置对照不符：${JSON.stringify(inverseStatus.titleState)}`);
          }
          console.log('隔离 Edge 工具栏对照：普通与 InPrivate 分别使用直连、独立代理时，真实扩展显示各自状态；交换两种配置后显示也相应交换。仅测试副本额外获得 tabs 权限。');
        } finally {
          const restore=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
            await chrome.proxy.settings.clear({scope:'incognito_persistent'});
            const previous=${JSON.stringify(oldSettings ?? {})};
            if (Object.hasOwn(previous,'settings')) await chrome.storage.local.set({settings:previous.settings});
            else await chrome.storage.local.remove('settings');
          })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (restore.exceptionDetails) throw new Error('工具栏对照临时配置未恢复');
        }
        // A persistent, proxy-only incognito override may isolate the InPrivate
        // route from regular-profile direct trials. This is only a disposable
        // API experiment; it does not resolve ownership races or implement UI.
        const privateProxyConfig=buildChromeProxyConfig({...routeSettings,whitelist:[],blacklist:[],failoverDirect:false});
        try {
          const setPrivate=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
            await chrome.proxy.settings.set({value:${JSON.stringify(privateProxyConfig)},scope:'incognito_persistent'});
            const state=await chrome.proxy.settings.get({incognito:true});
            return {owned:labCore.isOwnedProxyConfig(state,${JSON.stringify(privateProxyConfig)}),specific:state.incognitoSpecific};
          })()`,awaitPromise:true,returnByValue:true},sessionId);
          if (setPrivate.exceptionDetails || setPrivate.result?.value?.owned!==true || setPrivate.result?.value?.specific!==true) throw new Error('隐私窗口独立代理配置未确认');
          await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
          for (let i=1;i<=3;i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
          if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route!=='direct') throw new Error('隐私窗口独立代理对照未进入普通直连试验');
          const regularDirect=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?case=private-override',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
          if (regularDirect.exceptionDetails || regularDirect.result?.value!=='DIRECT_FIXTURE') throw new Error('隐私窗口独立代理对照的普通请求未直连');
          const protectedFirst=await ordinaryIncognitoVisit('override-first');
          const protectedReopened=await ordinaryIncognitoVisit('override-reopened');
          if (protectedFirst.body!=='PROXY_FIXTURE' || protectedReopened.body!=='PROXY_FIXTURE') throw new Error('普通直连试验影响隐私窗口独立代理');
          await cdp.send('ServiceWorker.enable',{},sessionId);
          await cdp.send('ServiceWorker.stopAllWorkers',{},sessionId);
          let stopped=false;
          const stopUntil=Date.now()+10000;
          do {
            stopped=!(await cdp.send('Target.getTargets')).targetInfos.some(item=>item.type==='service_worker' && item.url===`chrome-extension://${extensionId}/background.js`);
            if (!stopped) {
              // Pending fixture events may wake the worker just after the stop.
              // Retry stopping, but never claim the stopped control unless CDP
              // actually confirms that the worker target disappeared.
              await new Promise(done=>setTimeout(done,200));
              await cdp.send('ServiceWorker.stopAllWorkers',{},sessionId);
            }
          } while(!stopped && Date.now()<stopUntil);
          if (!stopped) throw new Error('隐私窗口独立代理对照未停止实验后台');
          const protectedAfterStop=await ordinaryIncognitoVisit('override-worker-stopped');
          const normalAfterStop=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-permission?case=private-worker-stopped',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
          if (protectedAfterStop.body!=='PROXY_FIXTURE' || normalAfterStop.exceptionDetails || normalAfterStop.result?.value!=='DIRECT_FIXTURE') throw new Error('后台停止后隐私窗口独立代理或普通直连状态不符');
          console.log('隔离 Edge InPrivate 独立配置对照：普通请求走直连时，临时 incognito_persistent 代理配置使两个先后打开的隐私窗口请求走代理；停止实验后台后另一隐私窗口仍走代理。仅本机合成请求。');
        } finally {
          const clearPrivate=await cdp.send('Runtime.evaluate',{expression:"chrome.proxy.settings.clear({scope:'incognito_persistent'})",awaitPromise:true,returnByValue:true},sessionId);
          if (clearPrivate.exceptionDetails) throw new Error('隐私窗口独立配置未清除');
        }
        const inheritedAgain=await ordinaryIncognitoVisit('override-cleared');
        if (inheritedAgain.body!=='DIRECT_FIXTURE') throw new Error('清除隐私窗口独立配置后未恢复普通直连试验');
        console.log('隔离 Edge InPrivate 配置清除对照：清除临时独立配置后，新隐私窗口请求重新沿用普通直连试验；测试期间未触碰用户配置。');
      }
      // Invert the artificial delay and start with fresh simulated memory. A
      // genuine comparison must not simply promote every successful direct path.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      const proxyFastSequence = [
        ['PROXY_FIXTURE','proxy'], ['PROXY_FIXTURE','proxy'], ['PROXY_FIXTURE','direct'],
        ['DIRECT_FIXTURE','proxy'], ['PROXY_FIXTURE','direct'], ['DIRECT_FIXTURE','proxy'],
        ['PROXY_FIXTURE','direct'], ['DIRECT_FIXTURE','proxy']
      ];
      for (let i=0; i<proxyFastSequence.length; i++) {
        const state = await autoRequest('/lab-alternating?scenario=proxy-faster',proxyFastSequence[i][0],i+1);
        if (state.route !== proxyFastSequence[i][1]) throw new Error(`后台代理较快对照不符：步骤=${i+1}，实际=${state.route}`);
      }
      // A slower direct route enters cooldown instead of being retried on each
      // later request. The current proxy request is not replayed.
      const proxyContinues = await autoRequest('/lab-alternating?scenario=proxy-faster','PROXY_FIXTURE',9);
      if (proxyContinues.route !== 'proxy') throw new Error("较慢直连路线没有进入冷却");
      // One initiating page requests resources from two fixed synthetic hosts.
      // Their controlled latency ordering is opposite. Conventional rules are
      // intentionally opposite to the winners, so inheriting either fails.
      const firstHost = 'route.alaxee.test', otherHost = 'other.alaxee.test';
      const multiSettings = {...routeSettings,
        blacklist:[{host:firstHost,includeSubdomains:false}],
        whitelist:[{host:otherHost,includeSubdomains:false}]};
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:multiSettings});
      const firstPath = '/lab-alternating';
      const otherPath = `http://${otherHost}:${originPort}/lab-alternating?scenario=proxy-faster`;
      const multiSteps = [
        [firstPath,'PROXY_FIXTURE',firstHost,'proxy','proxy'],
        [firstPath,'PROXY_FIXTURE',firstHost,'proxy','proxy'],
        [firstPath,'PROXY_FIXTURE',firstHost,'direct','proxy'],
        [firstPath,'DIRECT_FIXTURE',firstHost,'proxy','proxy'],
        [otherPath,'PROXY_FIXTURE',otherHost,'proxy','proxy'],
        [otherPath,'PROXY_FIXTURE',otherHost,'proxy','proxy'],
        [otherPath,'PROXY_FIXTURE',otherHost,'proxy','direct'],
        [otherPath,'DIRECT_FIXTURE',otherHost,'proxy','proxy'],
        [firstPath,'PROXY_FIXTURE',firstHost,'direct','proxy'],
        [firstPath,'DIRECT_FIXTURE',firstHost,'proxy','proxy'],
        [otherPath,'PROXY_FIXTURE',otherHost,'proxy','direct'],
        [otherPath,'DIRECT_FIXTURE',otherHost,'proxy','proxy'],
        [firstPath,'PROXY_FIXTURE',firstHost,'direct','proxy'],
        [firstPath,'DIRECT_FIXTURE',firstHost,'direct','proxy'],
        [otherPath,'PROXY_FIXTURE',otherHost,'direct','direct'],
        [otherPath,'DIRECT_FIXTURE',otherHost,'direct','proxy'],
        [firstPath,'DIRECT_FIXTURE',firstHost,'direct','proxy'],
        [otherPath,'PROXY_FIXTURE',otherHost,'direct','proxy']
      ];
      for (let i=0;i<multiSteps.length;i++) {
        const [path,body,query,expectedFirst,expectedOther] = multiSteps[i];
        await autoRequest(path,body,i+1,query);
        const firstState = await autoMessage({type:'LAB_ALTERNATING_STATE',host:firstHost});
        const otherState = await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
        if (firstState.route !== expectedFirst || otherState.route !== expectedOther) throw new Error(`跨域资源实验路线不符：步骤=${i+1}，首域=${firstState.route}，另一域=${otherState.route}`);
      }
      const firstFailure = await autoRequest('/lab-alternating-fail','FAILED',19,firstHost);
      const otherAfterFailure = await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
      if (firstFailure.route !== 'proxy' || otherAfterFailure.route !== 'proxy') throw new Error('一个资源域名直连失败后，两域路线状态不符');
      await autoRequest(firstPath,'PROXY_FIXTURE',20,firstHost);
      const otherAfterFirstFailure = await autoRequest(otherPath,'PROXY_FIXTURE',21,otherHost);
      if (otherAfterFirstFailure.route !== 'proxy') throw new Error('首域失败改变了另一域的冷却状态');
      console.log("隔离 Edge 跨域资源交替对照：同一测试页面分别请求两个虚构域名，后台独立学习并按相反的人工延迟选择直连和代理；首域直连失败后另一域保持原决策。仅串行合成 HTTP，不证明真实流量可用。");
      // An unrelated proxy sample must not refresh the timestamp of an active
      // direct trial and cause an otherwise unnecessary global PAC update.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:multiSettings});
      for (let i=1;i<=3;i++) await autoRequest(otherPath,'PROXY_FIXTURE',i,otherHost);
      const beforeUnrelated=await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
      if (beforeUnrelated.route!=='direct') throw new Error('稳定 PAC 对照未进入另一域直连试验');
      const firstObservation=await autoRequest(firstPath,'PROXY_FIXTURE',4,firstHost);
      const afterUnrelated=await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
      if (firstObservation.route!=='proxy' || afterUnrelated.route!=='direct' || afterUnrelated.revision!==beforeUnrelated.revision) throw new Error('另一域代理样本触发了无关的 PAC 改写');
      console.log('隔离 Edge PAC 稳定性对照：另一域直连试验不变时，首域独立代理样本不会触发新的全局 PAC 写入；仅本机串行测试。');
      // Simulated outcome rates are not proof of real reliability. Here the
      // proxy succeeds faster but loses two responses; direct is moderately
      // slower and succeeds on all three distinct trial requests.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      const reliabilityPath = '/lab-alternating?scenario=reliability';
      const reliabilitySequence = [
        [reliabilityPath,'PROXY_FIXTURE','proxy'],
        [reliabilityPath,'PROXY_FIXTURE','proxy'],
        [reliabilityPath+'&proxy-failure=1','FAILED','proxy'],
        [reliabilityPath+'&proxy-failure=1','FAILED','proxy'],
        [reliabilityPath,'PROXY_FIXTURE','direct'],
        [reliabilityPath,'DIRECT_FIXTURE','proxy'],
        [reliabilityPath,'PROXY_FIXTURE','direct'],
        [reliabilityPath,'DIRECT_FIXTURE','proxy'],
        [reliabilityPath,'PROXY_FIXTURE','direct'],
        [reliabilityPath,'DIRECT_FIXTURE','direct'],
        [reliabilityPath,'DIRECT_FIXTURE','direct']
      ];
      for (let i=0;i<reliabilitySequence.length;i++) {
        const [path,body,route] = reliabilitySequence[i];
        const state = await autoRequest(path,body,i+1);
        if (state.route !== route) throw new Error(`成功率对照路线不符：步骤=${i+1}，实际=${state.route}`);
      }
      console.log('隔离 Edge 成功率对照：本机代理较快但两次中断，临时后台比较有限合成样本后选中较慢且成功的直连；仅测试夹具，不代表真实成功率或可靠归因。');
      // Unlike fetch(), an actual script element reports type=script. Load the
      // second host's disposable scripts from the first host's HTML page and
      // let the fixture worker learn the resource host rather than the page host.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:multiSettings});
      const resourcePage = await cdp.send('Target.createTarget',{url:`http://${firstHost}:${originPort}/lab-resource-page`});
      const resourceSession = (await cdp.send('Target.attachToTarget',{targetId:resourcePage.targetId,flatten:true})).sessionId;
      let resourcePageReady = false;
      const resourceUntil = Date.now() + 20000;
      do {
        try { const state = await cdp.send('Runtime.evaluate',{expression:"document.readyState === 'complete' && document.body?.innerText === 'FIXTURE_PAGE'",returnByValue:true},resourceSession); resourcePageReady = state.result?.value === true; }
        catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!resourcePageReady) await new Promise(done => setTimeout(done,100));
      } while (!resourcePageReady && Date.now() < resourceUntil);
      if (!resourcePageReady) throw new Error('跨域脚本资源测试页面未就绪');
      const resourceSequence = [
        ['PROXY_FIXTURE','proxy'], ['PROXY_FIXTURE','proxy'], ['PROXY_FIXTURE','direct'],
        ['DIRECT_FIXTURE','proxy'], ['PROXY_FIXTURE','direct'], ['DIRECT_FIXTURE','proxy'],
        ['PROXY_FIXTURE','direct'], ['DIRECT_FIXTURE','direct']
      ];
      for (let i=0;i<resourceSequence.length;i++) {
        const resourceUrl = `http://${otherHost}:${originPort}/lab-resource.js?sample=${i}`;
        const load = await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve => {
          const script = document.createElement('script'); script.src = ${JSON.stringify(resourceUrl)};
          script.onload = () => { script.remove(); resolve(globalThis.fixtureScriptRoute); };
          script.onerror = () => { script.remove(); resolve('FAILED'); };
          document.body.append(script);
        })`,awaitPromise:true,returnByValue:true},resourceSession);
        if (load.exceptionDetails || load.result?.value !== resourceSequence[i][0]) throw new Error(`跨域脚本资源结果不符：步骤=${i+1}，实际=${load.result?.value}`);
        const end = Date.now() + 5000;
        let state;
        do {
          state = await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
          if (state.handled === i+1) break;
          await new Promise(done => setTimeout(done,50));
        } while (Date.now() < end);
        if (state.handled !== i+1 || state.route !== resourceSequence[i][1]) throw new Error(`跨域脚本资源未按类型及域名学习：步骤=${i+1}，计数=${state.handled}，路线=${state.route}`);
        if ((await autoMessage({type:'LAB_ALTERNATING_STATE',host:firstHost})).route !== 'proxy') throw new Error('跨域脚本选择错误影响页面域名');
      }
      console.log('隔离 Edge 脚本资源对照：测试页面通过真实 script 元素请求另一虚构域名，临时后台按资源域名及 script 类型独立比较后选择人为更快的路线，页面域名未继承该决策。');
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:multiSettings});
      for (let i=0;i<resourceSequence.length;i++) {
        const resourceUrl = `http://${otherHost}:${originPort}/lab-resource.gif?sample=${i}`;
        const load = await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve => {
          const image = document.createElement('img');
          image.onload = () => { const width = image.naturalWidth; image.remove(); resolve(width); };
          image.onerror = () => { image.remove(); resolve(0); };
          image.src = ${JSON.stringify(resourceUrl)}; document.body.append(image);
        })`,awaitPromise:true,returnByValue:true},resourceSession);
        const expectedWidth = resourceSequence[i][0] === 'DIRECT_FIXTURE' ? 2 : 1;
        if (load.exceptionDetails || load.result?.value !== expectedWidth) throw new Error(`跨域图片结果不符：步骤=${i+1}，宽度=${load.result?.value}`);
        const end = Date.now() + 5000;
        let state;
        do {
          state = await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
          if (state.handled === i+1) break;
          await new Promise(done => setTimeout(done,50));
        } while (Date.now() < end);
        if (state.handled !== i+1 || state.route !== resourceSequence[i][1]) throw new Error(`跨域图片未按类型及域名学习：步骤=${i+1}，计数=${state.handled}，路线=${state.route}`);
        if ((await autoMessage({type:'LAB_ALTERNATING_STATE',host:firstHost})).route !== 'proxy') throw new Error('跨域图片选择错误影响页面域名');
      }
      console.log('隔离 Edge 图片资源对照：测试页面通过真实 img 元素加载另一虚构域名，临时后台按资源域名及 image 类型独立学习，页面域名保持代理。');
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:multiSettings});
      for (let i=0;i<resourceSequence.length;i++) {
        const resourceUrl = `http://${otherHost}:${originPort}/lab-resource.css?sample=${i}`;
        const load = await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve => {
          const link = document.createElement('link'); link.rel='stylesheet'; link.href=${JSON.stringify(resourceUrl)};
          link.onload=()=>{const marker=getComputedStyle(document.documentElement).getPropertyValue('--fixture-route').trim(); link.remove(); resolve(marker);};
          link.onerror=()=>{link.remove(); resolve('FAILED');}; document.head.append(link);
        })`,awaitPromise:true,returnByValue:true},resourceSession);
        if (load.exceptionDetails || load.result?.value !== resourceSequence[i][0]) throw new Error(`跨域样式资源结果不符：步骤=${i+1}，实际=${load.result?.value}`);
        let state;
        const end=Date.now()+5000;
        do {
          state=await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
          if (state.handled===i+1) break;
          await new Promise(done=>setTimeout(done,50));
        } while (Date.now()<end);
        if (state.handled!==i+1 || state.route!==resourceSequence[i][1]) throw new Error(`跨域样式未按类型及域名学习：步骤=${i+1}，计数=${state.handled}，路线=${state.route}`);
        if ((await autoMessage({type:'LAB_ALTERNATING_STATE',host:firstHost})).route!=='proxy') throw new Error('跨域样式选择错误影响页面域名');
      }
      console.log('隔离 Edge 样式资源对照：测试页面通过真实 link 元素加载另一虚构域名的 CSS，临时后台按资源域名及 stylesheet 类型独立学习，页面域名保持代理。');
      // Cross-origin frame content cannot be read by the parent directly; the
      // disposable child reports its fixture server via postMessage instead.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:multiSettings});
      for (let i=0;i<resourceSequence.length;i++) {
        const resourceUrl=`http://${otherHost}:${originPort}/lab-resource-frame?sample=${i}`;
        const load=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve => {
          const frame=document.createElement('iframe');
          const timer=setTimeout(()=>finish('TIMEOUT'),5000);
          function finish(value) { clearTimeout(timer); window.removeEventListener('message',receive); frame.remove(); resolve(value); }
          let marker=null, loaded=false;
          function maybeFinish() { if (loaded && marker!==null) finish(marker); }
          function receive(event) { if (event.source===frame.contentWindow && event.origin===${JSON.stringify(`http://${otherHost}:${originPort}`)}) { marker=event.data; maybeFinish(); } }
          frame.onload=()=>{loaded=true; maybeFinish();};
          window.addEventListener('message',receive); frame.src=${JSON.stringify(resourceUrl)}; document.body.append(frame);
        })`,awaitPromise:true,returnByValue:true},resourceSession);
        if (load.exceptionDetails || load.result?.value!==resourceSequence[i][0]) throw new Error(`跨域子页面结果不符：步骤=${i+1}，实际=${load.result?.value}`);
        let state;
        const end=Date.now()+5000;
        do {
          state=await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
          if (state.handled===i+1) break;
          await new Promise(done=>setTimeout(done,50));
        } while (Date.now()<end);
        if (state.handled!==i+1 || state.route!==resourceSequence[i][1]) throw new Error(`跨域子页面未按类型及域名学习：步骤=${i+1}，计数=${state.handled}，路线=${state.route}`);
        if ((await autoMessage({type:'LAB_ALTERNATING_STATE',host:firstHost})).route!=='proxy') throw new Error('跨域子页面选择错误影响父页面域名');
      }
      await cdp.send('Target.closeTarget',{targetId:resourcePage.targetId});
      console.log('隔离 Edge 子页面对照：父页面加载另一虚构域名的 iframe，临时后台按子页面域名及 sub_frame 类型独立学习，父页面域名保持代理。');
      // HTTPS test endpoints represent separate controlled routes, while a tiny
      // CONNECT proxy permits only the exact synthetic host and local port.
      // TLS trust is limited to the public fixture key in this profile only.
      const tlsCert=await readFile(new URL('../tests/fixtures/smart-routing/lab-cert.pem',import.meta.url));
      const tlsKey=await readFile(new URL('../tests/fixtures/smart-routing/lab-key.pem',import.meta.url));
      let tlsFailureDirect=0, tlsFailureProxy=0;
      async function tlsFixture(label) {
        const server=https.createServer({key:tlsKey,cert:tlsCert},(req,res)=>{
          const path=new URL(req.url,'https://secure.alaxee.test').pathname;
          if (path==='/lab-secure-page' && label==='DIRECT_FIXTURE') {
            res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'}); res.end('<!doctype html><body>SECURE_FIXTURE_PAGE</body>'); return;
          }
          if (path==='/lab-secure-fail' && req.method==='GET') {
            if (label==='DIRECT_FIXTURE') {
              tlsFailureDirect++; res.writeHead(200,{'Content-Length':'20','Cache-Control':'no-store'}); res.write('partial');
              setTimeout(()=>res.destroy(),30);
            } else {
              tlsFailureProxy++; res.writeHead(200,{'Cache-Control':'no-store'}); res.end(label);
            }
            return;
          }
          if (path!=='/lab-secure-alternating' || req.method!=='GET') {res.writeHead(403);res.end();return;}
          setTimeout(()=>{if (!res.destroyed) {res.writeHead(200,{'Content-Type':'text/plain','Content-Length':String(Buffer.byteLength(label)),'Cache-Control':'no-store'});res.end(label);}},label==='DIRECT_FIXTURE'?30:280);
        });
        servers.push(server);
        return await new Promise((resolvePort,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolvePort(server.address().port));});
      }
      const secureDirectPort=await tlsFixture('DIRECT_FIXTURE');
      const secureProxyPort=await tlsFixture('PROXY_FIXTURE');
      const tunnelSockets=new Set();
      let secureTunnels=0;
      const tunnel=http.createServer((req,res)=>{res.writeHead(403);res.end();});
      tunnel.on('connect',(req,socket,head)=>{
        tunnelSockets.add(socket); socket.on('close',()=>tunnelSockets.delete(socket));
        if (req.url!==`secure.alaxee.test:${secureDirectPort}` || head.length) {socket.destroy();return;}
        secureTunnels++;
        const upstream=net.connect({host:'127.0.0.1',port:secureProxyPort});
        tunnelSockets.add(upstream); upstream.on('close',()=>tunnelSockets.delete(upstream));
        socket.on('error',()=>upstream.destroy()); upstream.on('error',()=>socket.destroy());
        upstream.once('connect',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); socket.pipe(upstream); upstream.pipe(socket);});
      });
      servers.push(tunnel);
      const tunnelPort=await new Promise((resolvePort,reject)=>{tunnel.once('error',reject);tunnel.listen(0,'127.0.0.1',()=>resolvePort(tunnel.address().port));});
      try {
        const tlsSettings={...routeSettings,port:String(tunnelPort)};
        const tlsDirect=buildChromeProxyConfig({...tlsSettings,whitelist:[{host:'secure.alaxee.test',includeSubdomains:false}]});
        const install=await cdp.send('Runtime.evaluate',{expression:`chrome.proxy.settings.set({value:${JSON.stringify(tlsDirect)},scope:'regular'})`,awaitPromise:true,returnByValue:true},sessionId);
        if (install.exceptionDetails) throw new Error('HTTPS 页面直连设置失败');
        const tlsPage=await cdp.send('Target.createTarget',{url:`https://secure.alaxee.test:${secureDirectPort}/lab-secure-page`});
        const tlsSession=(await cdp.send('Target.attachToTarget',{targetId:tlsPage.targetId,flatten:true})).sessionId;
        let ready=false;
        const readyUntil=Date.now()+20000;
        do {
          try {ready=(await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' && document.body?.innerText==='SECURE_FIXTURE_PAGE'",returnByValue:true},tlsSession)).result?.value===true;}
          catch(error) {if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;}
          if (!ready) await new Promise(done=>setTimeout(done,100));
        } while(!ready && Date.now()<readyUntil);
        if (!ready) throw new Error('HTTPS 测试页面未就绪');
        await autoMessage({type:'LAB_ALTERNATING_INIT',settings:tlsSettings});
        for (let i=0;i<resourceSequence.length;i++) {
          const response=await cdp.send('Runtime.evaluate',{expression:`fetch('/lab-secure-alternating?sample=${i}',{cache:'no-store'}).then(r=>r.text())`,awaitPromise:true,returnByValue:true},tlsSession);
          if (response.exceptionDetails || response.result?.value!==resourceSequence[i][0]) throw new Error(`HTTPS 路线不符：步骤=${i+1}，实际=${response.result?.value}`);
          let state;
          const until=Date.now()+5000;
          do {
            state=await autoMessage({type:'LAB_ALTERNATING_STATE',host:'secure.alaxee.test'});
            if (state.handled===i+1) break;
            await new Promise(done=>setTimeout(done,50));
          } while(Date.now()<until);
          if (state.handled!==i+1 || state.route!==resourceSequence[i][1]) throw new Error(`HTTPS 样本学习不符：步骤=${i+1}，计数=${state.handled}，路线=${state.route}`);
        }
        if (!secureTunnels) throw new Error('HTTPS 代理对照没有建立 CONNECT 隧道');
        const failed=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-secure-fail',{cache:'no-store'}).then(r=>r.text()).catch(()=>'FAILED')",awaitPromise:true,returnByValue:true},tlsSession);
        if (failed.exceptionDetails || failed.result?.value!=='FAILED' || tlsFailureDirect<1 || tlsFailureDirect>4 || tlsFailureProxy!==0) throw new Error('HTTPS 直连失败对照不符');
        let failedState;
        const failureUntil=Date.now()+5000;
        do {
          failedState=await autoMessage({type:'LAB_ALTERNATING_STATE',host:'secure.alaxee.test'});
          if (failedState.handled===resourceSequence.length+1) break;
          await new Promise(done=>setTimeout(done,50));
        } while(Date.now()<failureUntil);
        if (failedState.handled!==resourceSequence.length+1 || failedState.route!=='proxy') throw new Error('HTTPS 直连失败后未退出实验路线');
        const later=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-secure-alternating?later=1',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},tlsSession);
        if (later.exceptionDetails || later.result?.value!=='PROXY_FIXTURE' || tlsFailureProxy!==0) throw new Error('HTTPS 后续独立请求未交代理或失败请求被重放');
        await cdp.send('Target.closeTarget',{targetId:tlsPage.targetId});
        console.log(`隔离 Edge HTTPS 交替对照：独立请求经本机 CONNECT 隧道或直连两台测试 TLS 服务，按虚构域名比较，CONNECT 数=${secureTunnels}；直连响应中断后独立后续请求交代理，失败路径代理接收=0、直连接收=${tlsFailureDirect}。仅测试证书例外和本机合成响应。`);
      } finally { for (const socket of tunnelSockets) socket.destroy(); }
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      for (let i=1;i<=3;i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
      const noLength = await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-alternating?no-length=1',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
      if (noLength.exceptionDetails || noLength.result?.value !== 'DIRECT_FIXTURE') throw new Error('缺失长度对照没有按预期走直连');
      let noLengthState;
      const noLengthUntil=Date.now()+5000;
      do {
        noLengthState = await autoMessage({type:'LAB_ALTERNATING_STATE'});
        if (noLengthState.route === 'proxy') break;
        await new Promise(done=>setTimeout(done,50));
      } while(Date.now()<noLengthUntil);
      if (noLengthState.route !== 'proxy' || noLengthState.handled !== 3) throw new Error('缺失长度事件被误认为可比较样本或未退出试验');
      const afterNoLength=await autoRequest('/lab-alternating','PROXY_FIXTURE',4);
      if (afterNoLength.route !== 'proxy') throw new Error('不可比较样本冷却失效');
      console.log('隔离 Edge 不可比较样本对照：直连响应不提供长度时，临时后台不计样本、退出试验并冷却，随后独立请求走代理。');
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      for(let i=1;i<=3;i++) {
        const response=await cdp.send('Runtime.evaluate',{expression:`fetch('/lab-alternating?redirect=1&n=${i}',{cache:'no-store'}).then(r=>r.text())`,awaitPromise:true,returnByValue:true},autoSession);
        if (response.exceptionDetails || response.result?.value !== 'PROXY_FIXTURE') throw new Error('重定向夹具请求失败');
        const until=Date.now()+5000;
        let state;
        do {
          state=await autoMessage({type:'LAB_ALTERNATING_STATE'});
          if (state.discarded === i) break;
          await new Promise(done=>setTimeout(done,50));
        } while(Date.now()<until);
        if (state.discarded !== i || state.handled !== 0 || state.route !== 'proxy') throw new Error('重定向目标被误计入独立样本');
      }
      for(let i=1;i<=3;i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
      if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route !== 'direct') throw new Error('丢弃重定向后正常独立请求未形成基线');
      console.log('隔离 Edge 重定向对照：三条同域重定向链终态均不计入样本，之后独立的普通请求仍可形成基线。');
      // Populate the browser cache via proxy, then request the exact same URL
      // after a trial switches PAC. A cached body can retain the old server's
      // marker even though the current PAC says direct.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      const cacheExpression="fetch('/lab-alternating?cacheable=1',{cache:'default'}).then(r=>r.text())";
      const seed=await cdp.send('Runtime.evaluate',{expression:cacheExpression,awaitPromise:true,returnByValue:true},autoSession);
      if (seed.exceptionDetails || seed.result?.value !== 'PROXY_FIXTURE') throw new Error('缓存对照未通过代理填充');
      let seedState;
      const seedUntil=Date.now()+5000;
      do {
        seedState=await autoMessage({type:'LAB_ALTERNATING_STATE'});
        if (seedState.handled===1) break;
        await new Promise(done=>setTimeout(done,50));
      } while(Date.now()<seedUntil);
      if (seedState.handled!==1 || seedState.route!=='proxy') throw new Error('缓存对照代理基线未处理');
      await autoRequest('/lab-alternating','PROXY_FIXTURE',2);
      if ((await autoRequest('/lab-alternating','PROXY_FIXTURE',3)).route !== 'direct') throw new Error('缓存对照未进入直连试验');
      const cacheBefore = (await cdp.send('Runtime.evaluate',{expression:'alternatingEvents.length',returnByValue:true},sessionId)).result?.value;
      const cacheDirectBefore=alternatingDirect, cacheProxyBefore=alternatingProxy;
      const cached=await cdp.send('Runtime.evaluate',{expression:cacheExpression,awaitPromise:true,returnByValue:true},autoSession);
      if (cached.exceptionDetails || !['PROXY_FIXTURE','DIRECT_FIXTURE'].includes(cached.result?.value)) throw new Error('缓存对照请求未完成');
      let cacheEvent;
      const cacheUntil=Date.now()+5000;
      do {
        const events=(await cdp.send('Runtime.evaluate',{expression:'alternatingEvents',returnByValue:true},sessionId)).result?.value;
        if (events?.length===cacheBefore+1) { cacheEvent=events.at(-1); break; }
        await new Promise(done=>setTimeout(done,50));
      } while(Date.now()<cacheUntil);
      if (!cacheEvent || typeof cacheEvent.fromCache !== 'boolean') throw new Error('缓存对照缺少完成事件');
      if (cacheEvent.fromCache && (cached.result.value !== 'PROXY_FIXTURE' || alternatingDirect !== cacheDirectBefore || alternatingProxy !== cacheProxyBefore)) throw new Error('缓存对照结果和本机服务器计数不一致');
      if (!cacheEvent.fromCache && (cached.result.value !== 'DIRECT_FIXTURE' || alternatingDirect !== cacheDirectBefore+1 || alternatingProxy !== cacheProxyBefore)) throw new Error('非缓存对照结果和本机服务器计数不一致');
      let cacheState;
      const cacheStateUntil=Date.now()+5000;
      do {
        cacheState=await autoMessage({type:'LAB_ALTERNATING_STATE'});
        if (cacheState.route==='proxy') break;
        await new Promise(done=>setTimeout(done,50));
      } while(Date.now()<cacheStateUntil);
      if (cacheState.route!=='proxy' || cacheState.handled !== (cacheEvent.fromCache ? 3 : 4)) throw new Error('缓存对照样本处理不符');
      console.log(`隔离 Edge 缓存对照：代理响应后切换直连再请求同 URL，完成事件 fromCache=${cacheEvent.fromCache}，服务器标记=${cached.result.value}；缓存结果不计样本。仅本机受控请求。`);
      // Even though the experimental observer only learns from GET requests,
      // a host-level PAC also affects a normal POST while a trial is active.
      // The extension does not initiate or replay this independent request.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings,shortTrial:true});
      for (let i=1;i<=3;i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
      if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route!=='direct') throw new Error('POST 路线对照未进入直连试验');
      const postDirectBefore=trialPostDirect, postProxyBefore=trialPostProxy;
      const trialPost=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-trial-post',{method:'POST',body:'FIXTURE',cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
      const postState=await autoMessage({type:'LAB_ALTERNATING_STATE'});
      if (trialPost.exceptionDetails || trialPost.result?.value!=='DIRECT_FIXTURE' || trialPostDirect!==postDirectBefore+1 || trialPostProxy!==postProxyBefore || postState.handled!==3 || postState.route!=='direct') throw new Error('直连试验期间 POST 路线对照不符');
      console.log('隔离 Edge POST 路线对照：直连试验期间一条独立 POST 走直连，GET 样本过滤未计入它；扩展未发起或重放该请求。域名级 PAC 不能按方法隔离试验。');
      // The synthetic loopback page installs its own fixture service worker.
      // Unlike the extension worker, it can synthesize replies without a
      // network request; only synthetic domains are ever requested here.
      const swPage=await cdp.send('Target.createTarget',{url:`http://127.0.0.1:${originPort}/lab-sw-page`});
      const swSession=(await cdp.send('Target.attachToTarget',{targetId:swPage.targetId,flatten:true})).sessionId;
      let swPageReady=false;
      const swPageUntil=Date.now()+20000;
      do {
        try { const page=await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' && document.body?.innerText==='FIXTURE_SW_PAGE'",returnByValue:true},swSession); swPageReady=page.result?.value===true; }
        catch(error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!swPageReady) await new Promise(done=>setTimeout(done,100));
      } while(!swPageReady && Date.now()<swPageUntil);
      if (!swPageReady) throw new Error('页面 service worker 对照页面未就绪');
      const swRegistered=await cdp.send('Runtime.evaluate',{expression:"navigator.serviceWorker.register('/lab-fixture-sw.js').then(()=>navigator.serviceWorker.ready).then(()=>true)",awaitPromise:true,returnByValue:true},swSession);
      if (swRegistered.exceptionDetails || swRegistered.result?.value!==true) throw new Error('页面 service worker 未注册');
      let controlled=false;
      const controlledUntil=Date.now()+5000;
      do {
        controlled=(await cdp.send('Runtime.evaluate',{expression:'!!navigator.serviceWorker.controller',returnByValue:true},swSession)).result?.value===true;
        if (!controlled) await new Promise(done=>setTimeout(done,100));
      } while(!controlled && Date.now()<controlledUntil);
      if (!controlled) throw new Error('页面 service worker 未取得对测试页面的控制');
      // Distinguish a worker-initiated network request from a synthesized page
      // response. It is a single explicit local fixture request, never a replay.
      const swObserver=await cdp.send('Runtime.evaluate',{expression:`(() => {
        globalThis.swNetworkEvents=[];
        chrome.webRequest.onCompleted.addListener(d=>{
          if (new URL(d.url).searchParams.get('sw-network')==='1') swNetworkEvents.push({tabId:d.tabId,type:d.type,fromCache:d.fromCache,initiator:d.initiator});
        },{urls:['http://route.alaxee.test/*']}); return true;
      })()`,returnByValue:true},sessionId);
      if (swObserver.exceptionDetails || swObserver.result?.value!==true) throw new Error('页面 worker 网络观察器未就绪');
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      const swNetworkUrl=`http://route.alaxee.test:${originPort}/lab-alternating?sw-network=1`;
      const swNetworkBefore=alternatingProxy;
      const swNetwork=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve=>{
        const channel=new MessageChannel(); const timer=setTimeout(()=>resolve('TIMEOUT'),5000);
        channel.port1.onmessage=event=>{clearTimeout(timer); channel.port1.close(); resolve(event.data);};
        navigator.serviceWorker.controller.postMessage({type:'FIXTURE_NETWORK',url:${JSON.stringify(swNetworkUrl)}},[channel.port2]);
      })`,awaitPromise:true,returnByValue:true},swSession);
      if (swNetwork.exceptionDetails || swNetwork.result?.value!=='PROXY_FIXTURE' || alternatingProxy!==swNetworkBefore+1) throw new Error('页面 worker 发起的本机网络请求未走代理');
      await new Promise(done=>setTimeout(done,500));
      const swNetworkEvents=(await cdp.send('Runtime.evaluate',{expression:'swNetworkEvents',returnByValue:true},sessionId)).result?.value;
      const swNetworkState=await autoMessage({type:'LAB_ALTERNATING_STATE'});
      if (!Array.isArray(swNetworkEvents) || swNetworkEvents.length>1 || swNetworkState.handled>1 || swNetworkState.route!=='proxy') throw new Error('页面 worker 网络观察结果异常');
      console.log(`隔离 Edge 页面 worker 主动网络请求对照：服务器收到代理请求，完成事件=${JSON.stringify(swNetworkEvents)}，实验后台计入=${swNetworkState.handled}；只覆盖本机合成请求。`);
      // A separate opt-in accepts only this disposable loopback initiator and
      // exact test URL, not arbitrary background requests with tabId=-1.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings,includeFixtureWorker:true});
      for (let i=0;i<resourceSequence.length;i++) {
        const url=`http://route.alaxee.test:${originPort}/lab-alternating?sw-network=1&sample=${i}`;
        const result=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve=>{
          const channel=new MessageChannel(); const timer=setTimeout(()=>resolve('TIMEOUT'),5000);
          channel.port1.onmessage=event=>{clearTimeout(timer);channel.port1.close();resolve(event.data);};
          navigator.serviceWorker.controller.postMessage({type:'FIXTURE_NETWORK',url:${JSON.stringify(url)}},[channel.port2]);
        })`,awaitPromise:true,returnByValue:true},swSession);
        if (result.exceptionDetails || result.result?.value!==resourceSequence[i][0]) throw new Error(`页面 worker 网络路线不符：步骤=${i+1}，实际=${result.result?.value}`);
        let state;
        const until=Date.now()+5000;
        do {
          state=await autoMessage({type:'LAB_ALTERNATING_STATE'});
          if (state.handled===i+1) break;
          await new Promise(done=>setTimeout(done,50));
        } while(Date.now()<until);
        if (state.handled!==i+1 || state.route!==resourceSequence[i][1]) throw new Error(`页面 worker 样本学习不符：步骤=${i+1}，计数=${state.handled}，路线=${state.route}`);
      }
      console.log('隔离 Edge 页面 worker 限定发起源对照：只允许本机测试发起源和固定虚构 URL 的负标签事件，临时后台可比较网络样本；不能推断任意后台请求属于页面。');
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings,shortTrial:true});
      for (let i=1;i<=3;i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
      if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route!=='direct') throw new Error('页面 service worker 对照未进入直连试验');
      const expiryWaitUntil=Date.now()+8250;
      const savePac=await cdp.send('Runtime.evaluate',{expression:"chrome.proxy.settings.get({incognito:false}).then(v=>{globalThis.swTrialPac=v.value; return v.levelOfControl})",awaitPromise:true,returnByValue:true},sessionId);
      if (savePac.exceptionDetails || savePac.result?.value!=='controlled_by_this_extension') throw new Error('无观察试验未确认 PAC 控制权');
      const swProxyBefore=alternatingProxy, swDirectBefore=alternatingDirect;
      const swEventsBefore=(await cdp.send('Runtime.evaluate',{expression:'alternatingEvents.length',returnByValue:true},sessionId)).result?.value;
      for(let i=0;i<3;i++) {
        const swUrl=`http://route.alaxee.test:${originPort}/lab-alternating?sw=1&n=${i}`;
        const result=await cdp.send('Runtime.evaluate',{expression:`fetch(${JSON.stringify(swUrl)}).then(r=>r.text())`,awaitPromise:true,returnByValue:true},swSession);
        if (result.exceptionDetails || result.result?.value!=='SERVICE_WORKER') throw new Error('页面 service worker 未合成预期响应');
      }
      await new Promise(done=>setTimeout(done,1000));
      const swEventsAfter=(await cdp.send('Runtime.evaluate',{expression:'alternatingEvents.length',returnByValue:true},sessionId)).result?.value;
      const swState=await autoMessage({type:'LAB_ALTERNATING_STATE'});
      if (alternatingProxy!==swProxyBefore || alternatingDirect!==swDirectBefore || !Number.isInteger(swEventsAfter) || swEventsAfter<swEventsBefore || swState.handled<3 || swState.handled>6) throw new Error('页面 service worker 对照服务器计数异常');
      const swUnregister=await cdp.send('Runtime.evaluate',{expression:"navigator.serviceWorker.getRegistration().then(r=>r?.unregister())",awaitPromise:true,returnByValue:true},swSession);
      if (swUnregister.exceptionDetails || swUnregister.result?.value!==true) throw new Error('页面 service worker 夹具清理失败');
      await cdp.send('Target.closeTarget',{targetId:swPage.targetId});
      console.log(`隔离 Edge 页面 service worker 对照：直连试验期间三次请求由本机页面 worker 合成响应、服务器未收到；页面监听器事件=${swEventsAfter-swEventsBefore}，实验后台新增计入=${swState.handled-3}，结束路线=${swState.route}。仅测试夹具，不能推断全部网站。`);
      if (swEventsAfter===swEventsBefore && swState.handled===3 && swState.route==='direct') {
        // Do not message the worker or write the PAC while its short trial
        // expires. Its embedded deadline must itself route the next request
        // to the proxy; a completed proxy event then enforces cooldown.
        await new Promise(done=>setTimeout(done,Math.max(0,expiryWaitUntil-Date.now())));
        const unchanged=await cdp.send('Runtime.evaluate',{expression:'chrome.proxy.settings.get({incognito:false}).then(s=>labCore.isOwnedProxyConfig(s,swTrialPac))',awaitPromise:true,returnByValue:true},sessionId);
        if (unchanged.exceptionDetails || unchanged.result?.value!==true) throw new Error('无观察试验到期前 PAC 被改写');
        const afterSilentExpiry=await autoRequest('/lab-alternating','PROXY_FIXTURE',4);
        if (afterSilentExpiry.route!=='proxy') throw new Error('无观察试验到期后未冷却，或请求未走代理');
        console.log('隔离 Edge 无观察到期对照：直连试验中页面 worker 响应不产生扩展事件；后台无写入，短期 PAC 到期后独立请求走代理且未立即重复试验。');
      } else {
        console.log('隔离 Edge 无观察到期对照：页面 worker 事件表现不同，未执行无事件到期分支。');
      }
      // Hold one request at the proxy while three independent requests trigger
      // an automatic switch to direct. The old completion must be discarded.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      const heldStart = await cdp.send("Runtime.evaluate", {expression:"globalThis.heldResult = fetch('/lab-alternating?hold=1',{cache:'no-store'}).then(r=>r.text()).catch(()=>'FAILED'); true",returnByValue:true}, autoSession);
      if (heldStart.exceptionDetails) throw new Error("并发观察请求启动失败");
      const heldUntil = Date.now() + 5000;
      while (!alternatingHeldResponse && Date.now() < heldUntil) await new Promise(done => setTimeout(done,50));
      if (!alternatingHeldResponse || alternatingHeldProxy !== 1 || alternatingHeldDirect !== 0) throw new Error("并发观察请求没有到达代理测试服务");
      for (let i=1; i<=3; i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
      const switched = await autoMessage({type:'LAB_ALTERNATING_STATE'});
      if (switched.route !== 'direct') throw new Error("并发对照未切换到直连试验");
      const beforeHeldCompletion = (await cdp.send("Runtime.evaluate", {expression:'alternatingEvents.length',returnByValue:true},sessionId)).result?.value;
      alternatingHeldResponse.writeHead(200, {"Content-Type":"text/plain", "Content-Length":"13", "Cache-Control":"no-store"});
      alternatingHeldResponse.end('PROXY_FIXTURE');
      const heldResult = await cdp.send("Runtime.evaluate", {expression:'globalThis.heldResult',awaitPromise:true,returnByValue:true},autoSession);
      if (heldResult.exceptionDetails || heldResult.result?.value !== 'PROXY_FIXTURE') throw new Error("并发观察旧请求未正常完成");
      let observedHeld = false;
      const completionUntil = Date.now() + 5000;
      do {
        const count = (await cdp.send("Runtime.evaluate", {expression:'alternatingEvents.length',returnByValue:true},sessionId)).result?.value;
        if (count === beforeHeldCompletion + 1) { observedHeld = true; break; }
        await new Promise(done => setTimeout(done,50));
      } while (Date.now() < completionUntil);
      if (!observedHeld) throw new Error("并发观察对照监听器未收到旧请求完成事件");
      // Prove the worker itself received and discarded the terminal event;
      // delivery to a separate listener alone is not enough.
      let afterHeld;
      const workerUntil = Date.now() + 5000;
      do {
        afterHeld = await autoMessage({type:'LAB_ALTERNATING_STATE'});
        if (afterHeld.discarded > switched.discarded) break;
        await new Promise(done => setTimeout(done,50));
      } while (Date.now() < workerUntil);
      if (afterHeld.discarded !== switched.discarded + 1 || afterHeld.handled !== 3 || afterHeld.route !== 'direct') throw new Error("切换后旧请求未被实验后台正确丢弃");
      await autoRequest('/lab-alternating','DIRECT_FIXTURE',4);
      console.log("隔离 Edge 并发对照：代理请求挂起时，其他请求促使临时后台切换直连；旧代理请求完成事件可见但未计入，独立后续请求走直连。仅合成 HTTP，不证明全部竞态安全。");
      // A PAC is global, so a change for the second resource host must also
      // invalidate a pending sample for the first host even though its route
      // itself did not change. This is conservative and can lose good data.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:multiSettings});
      alternatingHeldResponse = null; alternatingHeldProxy = 0; alternatingHeldDirect = 0;
      const crossHeld = await cdp.send('Runtime.evaluate',{expression:"globalThis.crossHeldResult = fetch('/lab-alternating?hold=1',{cache:'no-store'}).then(r=>r.text()).catch(()=>'FAILED'); true",returnByValue:true},autoSession);
      if (crossHeld.exceptionDetails) throw new Error('跨域并发旧请求启动失败');
      const crossUntil = Date.now()+5000;
      while (!alternatingHeldResponse && Date.now()<crossUntil) await new Promise(done=>setTimeout(done,50));
      if (!alternatingHeldResponse || alternatingHeldProxy !== 1 || alternatingHeldDirect !== 0) throw new Error('跨域并发旧请求未到代理夹具');
      for (let i=1;i<=3;i++) await autoRequest(otherPath,'PROXY_FIXTURE',i,otherHost);
      const crossSwitch = await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
      if (crossSwitch.route !== 'direct' || (await autoMessage({type:'LAB_ALTERNATING_STATE',host:firstHost})).route !== 'proxy') throw new Error('跨域并发试验状态不符');
      alternatingHeldResponse.writeHead(200, {'Content-Type':'text/plain', 'Content-Length':'13', 'Cache-Control':'no-store'});
      alternatingHeldResponse.end('PROXY_FIXTURE');
      const crossResult=await cdp.send('Runtime.evaluate',{expression:'globalThis.crossHeldResult',awaitPromise:true,returnByValue:true},autoSession);
      if (crossResult.exceptionDetails || crossResult.result?.value !== 'PROXY_FIXTURE') throw new Error('跨域并发旧请求未完成');
      let crossAfter;
      const crossWait=Date.now()+5000;
      do {
        crossAfter=await autoMessage({type:'LAB_ALTERNATING_STATE',host:otherHost});
        if (crossAfter.discarded > crossSwitch.discarded) break;
        await new Promise(done=>setTimeout(done,50));
      } while(Date.now()<crossWait);
      if (crossAfter.discarded !== crossSwitch.discarded+1 || crossAfter.handled !== 3 || crossAfter.route !== 'direct') throw new Error('跨域 PAC 更新后的旧样本未被丢弃');
      if ((await autoRequest(firstPath,'PROXY_FIXTURE',4,firstHost)).route !== 'proxy') throw new Error('跨域更新错误改变首域路线');
      await autoRequest(otherPath,'DIRECT_FIXTURE',5,otherHost);
      console.log('隔离 Edge 跨域并发对照：另一域的路线更新改变全局 PAC 后，首域旧请求的完成事件被保守丢弃，后续两个独立请求仍按各自域名走代理与直连。');
      // Deliberately expose the disposable worker's restart gap: stop it during
      // a direct trial, then check both the actual fixture route and the fresh
      // worker's lost in-memory state. No user profile or real domain is used.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
      for (let i=1; i<=3; i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
      if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route !== 'direct') throw new Error("重启对照未进入直连试验");
      async function stopFixtureWorker() {
        await cdp.send("ServiceWorker.enable", {}, sessionId);
        await cdp.send("ServiceWorker.stopAllWorkers", {}, sessionId);
        let workerStopped = false;
        const workerStopUntil = Date.now() + 10000;
        do {
          const targets = await cdp.send("Target.getTargets");
          workerStopped = !targets.targetInfos.some(target => target.type === 'service_worker' && target.url === `chrome-extension://${extensionId}/background.js`);
          if (!workerStopped) await new Promise(done => setTimeout(done,100));
        } while (!workerStopped && Date.now() < workerStopUntil);
        if (!workerStopped) throw new Error("重启对照未确认后台停止");
      }
      await stopFixtureWorker();
      const restartedFetch = await cdp.send("Runtime.evaluate", {expression:"fetch('/lab-alternating',{cache:'no-store'}).then(r=>r.text()).catch(()=>'FAILED')",awaitPromise:true,returnByValue:true},autoSession);
      if (restartedFetch.exceptionDetails || restartedFetch.result?.value !== 'DIRECT_FIXTURE') throw new Error("重启对照的独立请求没有按保留的直连 PAC 执行");
      const restarted = await autoMessage({type:'LAB_ALTERNATING_STATE'});
      if (restarted.route !== null || restarted.handled !== 0) throw new Error("重启对照未重现临时后台内存状态丢失");
      console.log("隔离 Edge 后台重启风险对照：直连试验时停止实验后台，后续请求仍走保留的直连 PAC，而唤醒后的后台状态已丢失；不能将该实验后台用于产品。");
      // Separate from the previous within-window risk: leave a short direct
      // trial installed, stop the extension worker, and wait past its embedded
      // PAC deadline without waking it or writing proxy settings.
      await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings,shortTrial:true});
      for (let i=1;i<=3;i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
      if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route!=='direct') throw new Error('后台停止到期对照未进入直连试验');
      const stoppedExpiryUntil=Date.now()+8250;
      const stoppedSave=await cdp.send('Runtime.evaluate',{expression:"chrome.proxy.settings.get({incognito:false}).then(s=>{globalThis.stoppedTrialPac=s.value; return s.levelOfControl})",awaitPromise:true,returnByValue:true},sessionId);
      if (stoppedSave.exceptionDetails || stoppedSave.result?.value!=='controlled_by_this_extension') throw new Error('后台停止到期对照未确认 PAC');
      await stopFixtureWorker();
      await new Promise(done=>setTimeout(done,Math.max(0,stoppedExpiryUntil-Date.now())));
      const stillStopped=await cdp.send('Target.getTargets');
      if (stillStopped.targetInfos.some(target=>target.type==='service_worker' && target.url===`chrome-extension://${extensionId}/background.js`)) throw new Error('后台停止到期对照中后台自行唤醒');
      const stoppedUnchanged=await cdp.send('Runtime.evaluate',{expression:'chrome.proxy.settings.get({incognito:false}).then(s=>labCore.isOwnedProxyConfig(s,stoppedTrialPac))',awaitPromise:true,returnByValue:true},sessionId);
      if (stoppedUnchanged.exceptionDetails || stoppedUnchanged.result?.value!==true) throw new Error('后台停止到期对照 PAC 被改写');
      const stoppedAfterExpiry=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-alternating',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
      if (stoppedAfterExpiry.exceptionDetails || stoppedAfterExpiry.result?.value!=='PROXY_FIXTURE') throw new Error('后台停止时到期后的独立请求未走代理');
      const stoppedState=await autoMessage({type:'LAB_ALTERNATING_STATE'});
      if (stoppedState.route!==null || stoppedState.handled!==0) throw new Error('后台停止到期对照意外保留实验内存');
      console.log('隔离 Edge 后台停止到期对照：短期直连 PAC 到期前后台停止；无需后台写入，到期后的独立请求走代理。后台内存和冷却状态丢失，到期前仍可能直连。');
      async function recoveryMessage(message) {
        const result = await cdp.send("Runtime.evaluate", {expression:`chrome.runtime.sendMessage(${JSON.stringify(message)})`,awaitPromise:true,returnByValue:true},sessionId);
        if (result.exceptionDetails || !result.result?.value?.status) throw new Error("实验恢复后台未响应");
        return result.result.value.status;
      }
      async function currentProxy() {
        const result = await cdp.send("Runtime.evaluate", {expression:'chrome.proxy.settings.get({incognito:false})',awaitPromise:true,returnByValue:true},sessionId);
        if (result.exceptionDetails || result.result?.value?.levelOfControl !== 'controlled_by_this_extension') throw new Error("实验恢复缺少代理控制权");
        return result.result.value.value;
      }
      async function configMatches(value) {
        const result = await cdp.send("Runtime.evaluate", {expression:`(async () => globalThis.labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}), ${JSON.stringify(value)}))()`,awaitPromise:true,returnByValue:true},sessionId);
        return result.result?.value === true;
      }
      async function armTrialRecovery(gate = null) {
        await autoMessage({type:'LAB_ALTERNATING_INIT',settings:routeSettings});
        for (let i=1; i<=3; i++) await autoRequest('/lab-alternating','PROXY_FIXTURE',i);
        if ((await autoMessage({type:'LAB_ALTERNATING_STATE'})).route !== 'direct') throw new Error("恢复对照未进入直连试验");
        if (await recoveryMessage({type:'LAB_RECOVERY_ARM',expected:await currentProxy(),fallback:proxyConfig,gate}) !== 'armed') throw new Error("恢复对照未保存意图");
      }
      // This fixture arms AFTER the write solely to test startup behavior; it
      // is not a crash-safe write-ahead journal and cannot protect that gap.
      await armTrialRecovery();
      await stopFixtureWorker();
      if (await recoveryMessage({type:'LAB_RECOVERY_STATE'}) !== 'restored' || !await configMatches(proxyConfig)) throw new Error("重启后相同配置未保守恢复代理");
      const afterRestore = await cdp.send("Runtime.evaluate", {expression:"fetch('/lab-alternating',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
      if (afterRestore.exceptionDetails || afterRestore.result?.value !== 'PROXY_FIXTURE') throw new Error("恢复后的独立请求没有走代理");
      async function waitRecoveryGate(point) {
        const until = Date.now() + 5000;
        do {
          const state = await recoveryMessage({type:'LAB_RECOVERY_PEEK'});
          if (state === `waiting-${point}`) return;
          if (state !== 'checking') throw new Error(`恢复对照未进入预期等待窗口：${state}`);
          await new Promise(done => setTimeout(done,50));
        } while (Date.now() < until);
        throw new Error("恢复对照等待窗口超时");
      }
      // Intentionally pause the async recovery before its read. This forces a
      // slow startup rather than claiming that ordinary startup is always slow.
      await armTrialRecovery('before-read');
      await stopFixtureWorker();
      const wakeFetch = await cdp.send("Runtime.evaluate", {expression:"fetch('/lab-alternating',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
      if (wakeFetch.exceptionDetails || wakeFetch.result?.value !== 'DIRECT_FIXTURE') throw new Error("启动等待窗口的请求没有使用旧直连配置");
      // Verify the worker has actually awakened before a message can wake it.
      const wakeTargets = await cdp.send("Target.getTargets");
      if (!wakeTargets.targetInfos.some(target => target.type === 'service_worker' && target.url === `chrome-extension://${extensionId}/background.js`)) throw new Error("合成请求没有唤醒实验后台");
      await waitRecoveryGate('before-read');
      if (await recoveryMessage({type:'LAB_RECOVERY_RELEASE'}) !== 'released' || await recoveryMessage({type:'LAB_RECOVERY_STATE'}) !== 'restored') throw new Error("启动等待窗口后未恢复代理");
      const laterFetch = await cdp.send("Runtime.evaluate", {expression:"fetch('/lab-alternating',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},autoSession);
      if (laterFetch.exceptionDetails || laterFetch.result?.value !== 'PROXY_FIXTURE') throw new Error("启动恢复后请求未走代理");
      console.log("隔离 Edge 唤醒时序对照：人为暂停后台启动恢复，唤醒请求仍按旧直连 PAC 完成；恢复完成后独立请求走代理。不代表正常启动总有同样延迟。");
      // Force a write between the ownership check and the recovery write. This
      // documents the lack of browser compare-and-set, not a safe solution.
      await armTrialRecovery('after-check');
      await stopFixtureWorker();
      await waitRecoveryGate('after-check');
      const racingWrite = await cdp.send("Runtime.evaluate", {expression:`chrome.proxy.settings.set({value:${JSON.stringify(directConfig)},scope:'regular'})`,awaitPromise:true},sessionId);
      if (racingWrite.exceptionDetails || !await configMatches(directConfig)) throw new Error("恢复竞争对照未写入不同配置");
      if (await recoveryMessage({type:'LAB_RECOVERY_RELEASE'}) !== 'released' || await recoveryMessage({type:'LAB_RECOVERY_STATE'}) !== 'restored' || !await configMatches(proxyConfig)) throw new Error("恢复竞争对照未重现覆盖");
      console.log("隔离 Edge 恢复竞争对照：检查后、恢复写入前人为插入另一配置，实验恢复覆盖了该配置；检查与写入不具备原子性，不能用于产品。");
      // Simulate a user/other writer replacing the PAC before shutdown. Startup
      // must report conflict and leave that unrelated exact configuration alone.
      await armTrialRecovery();
      const replace = await cdp.send("Runtime.evaluate", {expression:`chrome.proxy.settings.set({value:${JSON.stringify(directConfig)},scope:'regular'})`,awaitPromise:true},sessionId);
      if (replace.exceptionDetails || !await configMatches(directConfig)) throw new Error("恢复冲突对照未设置不同配置");
      await stopFixtureWorker();
      if (await recoveryMessage({type:'LAB_RECOVERY_STATE'}) !== 'conflict' || !await configMatches(directConfig)) throw new Error("恢复冲突时改写了不同配置");
      await recoveryMessage({type:'LAB_RECOVERY_CLEAR'});
      console.log("隔离 Edge 恢复对照：唤醒后仅当完整配置和控制权匹配时恢复代理；预先替换配置则报告冲突且不改写。读写非原子，首个唤醒请求可能先于恢复，仅为实验。");
      await autoMessage({type:'LAB_ALTERNATING_STOP'});
      const restoreProxy = await cdp.send("Runtime.evaluate", {expression:`chrome.proxy.settings.set({value:${JSON.stringify(proxyConfig)},scope:'regular'})`,awaitPromise:true},sessionId);
      if (restoreProxy.exceptionDetails) throw new Error("重启对照清理代理设置失败");
      await cdp.send("Target.closeTarget", {targetId:autoTarget});
      console.log("隔离 Edge 临时扩展后台自动交替：后台自行读取合成事件、安排试用并切换 PAC；选择人为更快的直连，失败后独立后续请求交给代理；反转延迟后保持代理。仅虚构域名，不代表生产可用。");
    }
    if (!externalPort) {
      // A request is accepted on the direct fixture, then the PAC is changed
      // while its response is held. A completion event and a proxy snapshot
      // taken after that change must not be treated as evidence that this
      // already-started request used the current PAC's proxy route.
      const listener = await cdp.send("Runtime.evaluate", { expression: `(() => {
        globalThis.inflightEvents = [];
        chrome.webRequest.onCompleted.addListener(d => {
          if (new URL(d.url).pathname === '/lab-inflight') inflightEvents.push({status:d.statusCode, fromCache:d.fromCache});
        }, {urls:['http://route.alaxee.test/*']});
        globalThis.inflightFailureEvents = [];
        chrome.webRequest.onErrorOccurred.addListener(d => {
          if (new URL(d.url).pathname === '/lab-inflight-failure') inflightFailureEvents.push({requestId:d.requestId});
        }, {urls:['http://route.alaxee.test/*']});
        return true;
      })()`, returnByValue:true }, sessionId);
      if (listener.exceptionDetails || listener.result?.value !== true) throw new Error("在途请求观察器未就绪");
      async function setInflightConfig(value) {
        const result = await cdp.send("Runtime.evaluate", {expression:`(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(value)},scope:'regular'}); return globalThis.labCore.isOwnedProxyConfig(await chrome.proxy.settings.get({incognito:false}), ${JSON.stringify(value)}); })()`,awaitPromise:true,returnByValue:true}, sessionId);
        if (result.exceptionDetails || result.result?.value !== true) throw new Error("在途请求测试代理配置未生效");
      }
      await setInflightConfig(directConfig);
      const {targetId: inflightTarget} = await cdp.send("Target.createTarget", {url:`http://route.alaxee.test:${originPort}/lab-post-page`});
      const {sessionId: inflightSession} = await cdp.send("Target.attachToTarget", {targetId:inflightTarget,flatten:true});
      let inflightReady = false;
      const readyUntil = Date.now() + 20000;
      do {
        try { const page = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'",returnByValue:true}, inflightSession); inflightReady = page.result?.value === true; }
        catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!inflightReady) await new Promise((done) => setTimeout(done,100));
      } while (!inflightReady && Date.now() < readyUntil);
      if (!inflightReady) throw new Error("在途请求测试页面未就绪");
      const started = await cdp.send("Runtime.evaluate", {expression:`(() => { globalThis.inflightResult = 'pending'; fetch('/lab-inflight', {cache:'no-store'}).then(r => r.text()).then(t => {inflightResult=t}, () => {inflightResult='failed'}); return true; })()`,returnByValue:true}, inflightSession);
      if (started.exceptionDetails || started.result?.value !== true) throw new Error("在途请求未发起");
      const requestUntil = Date.now() + 5000;
      while (!inFlightResponse && Date.now() < requestUntil) await new Promise((done) => setTimeout(done,100));
      if (!inFlightResponse || inFlightDirect !== 1 || inFlightProxy !== 0) throw new Error("在途请求未到达直连测试服务");
      await setInflightConfig(proxyConfig);
      inFlightResponse.writeHead(200, {"Content-Type":"text/plain", "Cache-Control":"no-store"});
      inFlightResponse.end("DIRECT_FIXTURE");
      let body, events;
      const finishUntil = Date.now() + 5000;
      do {
        body = (await cdp.send("Runtime.evaluate", {expression:"globalThis.inflightResult",returnByValue:true}, inflightSession)).result?.value;
        events = (await cdp.send("Runtime.evaluate", {expression:"globalThis.inflightEvents",returnByValue:true}, sessionId)).result?.value;
        if (body !== "pending" && events?.length) break;
        await new Promise((done) => setTimeout(done,100));
      } while (Date.now() < finishUntil);
      if (body !== "DIRECT_FIXTURE" || inFlightDirect !== 1 || inFlightProxy !== 0 || events?.length !== 1 || events[0].status !== 200 || events[0].fromCache !== false) {
        throw new Error(`在途请求对照结果不符：正文=${body}，直连=${inFlightDirect}，代理=${inFlightProxy}，完成事件=${events?.length ?? 0}`);
      }
      console.log("隔离 Edge 在途对照：请求已到直连服务后切换为代理 PAC，完成事件仍属于原直连响应；终态时的当前 PAC 不能单独证明该请求的路线。");
      // Reverse the direction for a failure: the request enters the proxy,
      // then the current PAC becomes direct before its partial body is cut off.
      const failureStarted = await cdp.send("Runtime.evaluate", {expression:`(() => { globalThis.inflightFailureResult='pending'; fetch('/lab-inflight-failure',{cache:'no-store'}).then(r=>r.text()).then(()=>{inflightFailureResult='complete'},()=>{inflightFailureResult='failed'}); return true; })()`,returnByValue:true}, inflightSession);
      if (failureStarted.exceptionDetails || failureStarted.result?.value !== true) throw new Error("在途失败请求未发起");
      const failureRequestUntil = Date.now() + 5000;
      while (!inFlightFailureResponse && Date.now() < failureRequestUntil) await new Promise((done) => setTimeout(done,100));
      if (!inFlightFailureResponse || inFlightFailureProxy !== 1 || inFlightFailureDirect !== 0) throw new Error("在途失败请求未到达代理测试服务");
      await setInflightConfig(directConfig);
      inFlightFailureResponse.destroy();
      let failureBody, failureEvents;
      const failureFinishUntil = Date.now() + 5000;
      do {
        failureBody = (await cdp.send("Runtime.evaluate", {expression:"globalThis.inflightFailureResult",returnByValue:true}, inflightSession)).result?.value;
        failureEvents = (await cdp.send("Runtime.evaluate", {expression:"globalThis.inflightFailureEvents",returnByValue:true}, sessionId)).result?.value;
        if (failureBody !== "pending" && failureEvents?.length) break;
        await new Promise((done) => setTimeout(done,100));
      } while (Date.now() < failureFinishUntil);
      await cdp.send("Target.closeTarget", {targetId:inflightTarget});
      if (failureBody !== "failed" || inFlightFailureProxy !== 1 || inFlightFailureDirect !== 0 || failureEvents?.length !== 1) {
        throw new Error(`在途失败对照结果不符：结果=${failureBody}，代理=${inFlightFailureProxy}，直连=${inFlightFailureDirect}，失败事件=${failureEvents?.length ?? 0}`);
      }
      console.log("隔离 Edge 在途失败对照：请求已到代理后切换为直连 PAC，随后收到失败事件；不能把该事件仅凭当前直连设置归因于直连。");
    }
    if (!externalPort) {
      // A free local port becomes an intentionally unreachable proxy endpoint.
      // No external proxy, DNS, or target is involved.
      const closedPortServer = http.createServer();
      const closedPort = await new Promise((resolvePort, reject) => {
        closedPortServer.once("error", reject);
        closedPortServer.listen(0, "127.0.0.1", () => resolvePort(closedPortServer.address().port));
      });
      await new Promise((resolveClose, reject) => closedPortServer.close((error) => error ? reject(error) : resolveClose()));
      const initial = await cdp.send("Runtime.evaluate", { expression: `(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(directConfig)},scope:'regular'}); return true; })()`, awaitPromise: true, returnByValue: true }, sessionId);
      if (initial.exceptionDetails || initial.result?.value !== true) throw new Error("直连回退测试页面配置失败");
      const { targetId: fallbackTarget } = await cdp.send("Target.createTarget", { url: `http://route.alaxee.test:${originPort}/lab-direct` });
      const { sessionId: fallbackSession } = await cdp.send("Target.attachToTarget", { targetId: fallbackTarget, flatten: true });
      let ready = false;
      const deadline = Date.now() + 20000;
      do {
        try {
          const page = await cdp.send("Runtime.evaluate", { expression: "document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'", returnByValue: true }, fallbackSession);
          ready = page.result?.value === true;
        } catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!ready) await new Promise((done) => setTimeout(done, 150));
      } while (!ready && Date.now() < deadline);
      if (!ready) throw new Error("直连回退测试页面未就绪");
      async function setFallback(forced) {
        const config = buildChromeProxyConfig({ ...routeSettings, port: String(closedPort), failoverDirect: true,
          blacklist: forced ? [{ host: "route.alaxee.test", includeSubdomains: false }] : [] });
        const result = await cdp.send("Runtime.evaluate", { expression: `(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(config)},scope:'regular'}); return true; })()`, awaitPromise: true, returnByValue: true }, sessionId);
        if (result.exceptionDetails || result.result?.value !== true) throw new Error("回退测试 PAC 设置失败");
      }
      async function fallbackFetch() {
        const result = await cdp.send("Runtime.evaluate", { expression: `(async () => { try { return await (await fetch('/lab-fallback', {cache:'no-store'})).text(); } catch { return 'FAILED'; } })()`, awaitPromise: true, returnByValue: true }, fallbackSession);
        if (result.exceptionDetails) throw new Error("回退测试请求未运行");
        return result.result?.value;
      }
      await setFallback(true);
      const forced = await fallbackFetch();
      if (forced !== "FAILED" || directFallbackHits !== 0) throw new Error(`强制代理不应直连：结果=${forced}，直连次数=${directFallbackHits}`);
      await setFallback(false);
      const ordinary = await fallbackFetch();
      await cdp.send("Target.closeTarget", { targetId: fallbackTarget });
      if (ordinary !== "DIRECT_FIXTURE" || directFallbackHits !== 1) throw new Error(`普通请求直连回退未完成：结果=${ordinary}，直连次数=${directFallbackHits}`);
      console.log("隔离 Edge：端点拒绝连接时，强制代理规则不回退直连；普通代理请求按用户选项回退直连。");
      // Repeat with HTTPS. Test-only SPKI exception trusts solely the fixture
      // key in this disposable browser; no product TLS settings are changed.
      const cert = await readFile(new URL("../tests/fixtures/smart-routing/lab-cert.pem", import.meta.url));
      const key = await readFile(new URL("../tests/fixtures/smart-routing/lab-key.pem", import.meta.url));
      let secureHits = 0;
      const secureServer = https.createServer({ key, cert }, (req, res) => {
        if (new URL(req.url, "https://secure.alaxee.test").pathname !== "/lab-secure-fallback") { res.writeHead(404); res.end(); return; }
        secureHits++;
        res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end("SECURE_DIRECT_FIXTURE");
      });
      servers.push(secureServer);
      const securePort = await new Promise((resolvePort, reject) => {
        secureServer.once("error", reject);
        secureServer.listen(0, "127.0.0.1", () => resolvePort(secureServer.address().port));
      });
      const secureListener = await cdp.send("Runtime.evaluate", { expression: `(() => {
        globalThis.secureFallbackEvents = [];
        const filter = {urls:['https://secure.alaxee.test/*']};
        chrome.webRequest.onCompleted.addListener(d => { if (d.type === 'main_frame') secureFallbackEvents.push({kind:'complete',url:d.url,status:d.statusCode}); }, filter);
        chrome.webRequest.onErrorOccurred.addListener(d => { if (d.type === 'main_frame') secureFallbackEvents.push({kind:'error',url:d.url}); }, filter);
        return true;
      })()`, returnByValue: true }, sessionId);
      if (secureListener.exceptionDetails || secureListener.result?.value !== true) throw new Error("HTTPS 回退观察器未就绪");
      async function secureVisit(forced) {
        const config = buildChromeProxyConfig({ ...routeSettings, port: String(closedPort), failoverDirect: true,
          blacklist: forced ? [{ host: "secure.alaxee.test", includeSubdomains: false }] : [] });
        const set = await cdp.send("Runtime.evaluate", { expression: `(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(config)},scope:'regular'}); return true; })()`, awaitPromise: true, returnByValue: true }, sessionId);
        if (set.exceptionDetails || set.result?.value !== true) throw new Error("HTTPS 回退测试 PAC 设置失败");
        const url = `https://secure.alaxee.test:${securePort}/lab-secure-fallback?case=${forced ? "forced" : "ordinary"}`;
        const { targetId } = await cdp.send("Target.createTarget", { url });
        let terminal;
        const end = Date.now() + 20000;
        do {
          const result = await cdp.send("Runtime.evaluate", { expression: "globalThis.secureFallbackEvents", returnByValue: true }, sessionId);
          terminal = result.result?.value?.find((event) => event.url === url);
          if (!terminal) await new Promise((done) => setTimeout(done, 150));
        } while (!terminal && Date.now() < end);
        await cdp.send("Target.closeTarget", { targetId });
        if (!terminal) throw new Error("HTTPS 回退测试无终态事件");
        return terminal;
      }
      const forcedSecure = await secureVisit(true);
      if (forcedSecure.kind !== "error" || secureHits !== 0) throw new Error(`HTTPS 强制代理不应直连：终态=${forcedSecure.kind}，直连次数=${secureHits}`);
      const ordinarySecure = await secureVisit(false);
      if (ordinarySecure.kind !== "complete" || ordinarySecure.status !== 200 || secureHits !== 1) throw new Error(`HTTPS 普通请求未回退直连：终态=${ordinarySecure.kind}，状态=${ordinarySecure.status}，直连次数=${secureHits}`);
      console.log("隔离 Edge HTTPS：端点拒绝连接时，强制代理不回退直连，普通请求按用户选项回退；仅信任本机测试密钥。");
    }
    if (!externalPort) {
      // Isolated test orchestration only: after a synthetic direct failure, set
      // a precomputed proxy PAC for a separate, future request. This does not
      // implement or authorize automatic production recovery.
      const listener = await cdp.send("Runtime.evaluate", { expression: `(() => {
        globalThis.recoveryEvents = [];
        chrome.webRequest.onErrorOccurred.addListener(d => {
          if (d.url.endsWith('/lab-recovery-fail')) recoveryEvents.push({requestId:d.requestId,tabId:d.tabId});
        }, {urls:['http://route.alaxee.test/*']});
        return true;
      })()`, returnByValue: true }, sessionId);
      if (listener.exceptionDetails || listener.result?.value !== true) throw new Error("后续请求恢复观察器未就绪");
      async function setRecoveryConfig(config) {
        const set = await cdp.send("Runtime.evaluate", { expression: `(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(config)},scope:'regular'}); return true; })()`, awaitPromise: true, returnByValue: true }, sessionId);
        if (set.exceptionDetails || set.result?.value !== true) throw new Error("后续请求恢复 PAC 设置失败");
      }
      await setRecoveryConfig(directConfig);
      const { targetId: recoveryTarget } = await cdp.send("Target.createTarget", { url: `http://route.alaxee.test:${originPort}/lab-post-page` });
      const { sessionId: recoverySession } = await cdp.send("Target.attachToTarget", { targetId: recoveryTarget, flatten: true });
      let ready = false;
      const readyDeadline = Date.now() + 20000;
      do {
        try {
          const page = await cdp.send("Runtime.evaluate", { expression: "document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'", returnByValue: true }, recoverySession);
          ready = page.result?.value === true;
        } catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!ready) await new Promise((done) => setTimeout(done, 150));
      } while (!ready && Date.now() < readyDeadline);
      if (!ready) throw new Error("恢复测试页面未就绪");
      const failure = await cdp.send("Runtime.evaluate", { expression: `(async () => { try { await fetch('/lab-recovery-fail', {cache:'no-store'}); return 'resolved'; } catch { return 'rejected'; } })()`, awaitPromise: true, returnByValue: true }, recoverySession);
      let events;
      const end = Date.now() + 5000;
      do {
        const result = await cdp.send("Runtime.evaluate", { expression: "globalThis.recoveryEvents", returnByValue: true }, sessionId);
        events = result.result?.value;
        if (events?.length) break;
        await new Promise((done) => setTimeout(done, 100));
      } while (Date.now() < end);
      if (failure.exceptionDetails || failure.result?.value !== "rejected" || recoveryDirectFailures < 1 || recoveryProxyFailures !== 0 || events?.length !== 1 || events[0].tabId < 0) throw new Error("合成直连失败未被观察");
      const failureCount = recoveryDirectFailures;
      await setRecoveryConfig(proxyConfig);
      const next = await cdp.send("Runtime.evaluate", { expression: `(async () => (await fetch('/lab-recovery-next', {cache:'no-store'})).text())()`, awaitPromise: true, returnByValue: true }, recoverySession);
      await cdp.send("Target.closeTarget", { targetId: recoveryTarget });
      if (next.exceptionDetails || next.result?.value !== "PROXY_FIXTURE" || recoveryNextProxy !== 1 || recoveryNextDirect !== 0 || recoveryDirectFailures !== failureCount || recoveryProxyFailures !== 0) throw new Error("后续请求没有按预期交给代理或出现意外重放");
      console.log(`隔离 Edge：一次合成直连失败后，实验手动切换 PAC，独立后续请求交给本机代理；未发起失败请求重放（浏览器失败前传输次数=${failureCount}）。`);
    }
    if (httpsPort) {
      const tlsSetup = await cdp.send("Runtime.evaluate", { expression: `(() => {
        globalThis.labHttpsDone = false;
        chrome.webRequest.onCompleted.addListener(d => { if (d.type === 'main_frame' && d.statusCode === 200 && !d.fromCache) labHttpsDone = true; },
          {urls: ['https://secure.alaxee.test/*']});
        return true;
      })()`, returnByValue: true }, sessionId);
      if (tlsSetup.exceptionDetails || tlsSetup.result?.value !== true) throw new Error("HTTPS 测试观察器未就绪");
      const { targetId: tlsTarget } = await cdp.send("Target.createTarget", { url: `https://secure.alaxee.test:${httpsPort}/lab-https` });
      const { sessionId: tlsSession } = await cdp.send("Target.attachToTarget", { targetId: tlsTarget, flatten: true });
      let body, seen = false;
      const end = Date.now() + 25000;
      do {
        try {
          const page = await cdp.send("Runtime.evaluate", { expression: "document.readyState === 'complete' ? document.body?.innerText : null", returnByValue: true }, tlsSession);
          body = page.result?.value;
        } catch (error) {
          if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;
        }
        const event = await cdp.send("Runtime.evaluate", { expression: "globalThis.labHttpsDone", returnByValue: true }, sessionId);
        seen = event.result?.value === true;
        if (body === "HTTPS_SMART_FIXTURE" && seen) break;
        await new Promise((done) => setTimeout(done, 150));
      } while (Date.now() < end);
      await cdp.send("Target.closeTarget", { targetId: tlsTarget });
      if (body !== "HTTPS_SMART_FIXTURE" || !seen) throw new Error(`HTTPS 测试未完成：内容匹配=${body === "HTTPS_SMART_FIXTURE"}，完成事件=${seen}`);
      console.log("隔离 HTTPS 请求在 Edge 中完成；仅测试公钥例外的本机证书。");
    }
    if (!externalPort) {
      // Feasibility only: a single PAC tries to distinguish an ordinary test
      // hostname from its DNS-root-dot spelling. This is not production PAC and
      // must never classify or route real user traffic using this trick.
      const pac = `function FindProxyForURL(url, host) { return host === "route.alaxee.test." ? "DIRECT" : "PROXY 127.0.0.1:${proxyPort}"; }`;
      const set = await cdp.send("Runtime.evaluate", {
        expression: `(async () => { await chrome.proxy.settings.set({value:{mode:'pac_script',pacScript:{mandatory:true,data:${JSON.stringify(pac)}}},scope:'regular'}); return true; })()`,
        awaitPromise: true, returnByValue: true
      }, sessionId);
      if (set.exceptionDetails || set.result?.value !== true) throw new Error("域名别名实验 PAC 设置失败");
      async function aliasVisit(host) {
        const { targetId } = await cdp.send("Target.createTarget", { url: `http://${host}:${originPort}/lab-alias` });
        const { sessionId: routeSession } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        let body;
        const end = Date.now() + 20000;
        do {
          try {
            const page = await cdp.send("Runtime.evaluate", { expression: "document.readyState === 'complete' ? document.body?.innerText : null", returnByValue: true }, routeSession);
            body = page.result?.value;
          } catch (error) {
            if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;
          }
          if (body === "DIRECT_FIXTURE" || body === "PROXY_FIXTURE") break;
          await new Promise((done) => setTimeout(done, 150));
        } while (Date.now() < end);
        await cdp.send("Target.closeTarget", { targetId });
        if (!["DIRECT_FIXTURE", "PROXY_FIXTURE"].includes(body)) throw new Error("域名别名实验未收到测试标记");
        return body;
      }
      const ordinary = await aliasVisit("route.alaxee.test");
      const dotted = await aliasVisit("route.alaxee.test.");
      console.log(`单一 PAC 本机域名别名对照：普通名称走代理=${ordinary === "PROXY_FIXTURE"}，尾点名称直连=${dotted === "DIRECT_FIXTURE"}，两条请求 Host 相同=${!!aliasHosts[ordinary] && aliasHosts[ordinary] === aliasHosts[dotted]}。`);
      console.log("此合成 HTTP 对照不证明任何 HTTPS、真实域名、用户流量隔离或安全可比较性。");
    }
    if (!externalPort) {
      // Simulate a side-effecting POST that is accepted and then loses its
      // response. The test invokes fetch once and never inspects error text;
      // Chromium may internally transmit more than once.
      const failureSetup = await cdp.send("Runtime.evaluate", { expression: `(() => {
        globalThis.labFailureEvents = [];
        const filter = {urls: ['http://route.alaxee.test/*']};
        chrome.webRequest.onBeforeRequest.addListener(d => {
          if (d.url.endsWith('/lab-post-drop')) labFailureEvents.push({kind:'start', requestId:d.requestId, tabId:d.tabId, method:d.method});
        }, filter);
        chrome.webRequest.onErrorOccurred.addListener(d => {
          if (d.url.endsWith('/lab-post-drop')) labFailureEvents.push({kind:'error', requestId:d.requestId, tabId:d.tabId, method:d.method});
        }, filter);
        return true;
      })()`, returnByValue: true }, sessionId);
      if (failureSetup.exceptionDetails || failureSetup.result?.value !== true) throw new Error("失败事件观察器未就绪");
      const reset = await cdp.send("Runtime.evaluate", {
        expression: `(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(directConfig)},scope:'regular'}); return true; })()`,
        awaitPromise: true, returnByValue: true
      }, sessionId);
      if (reset.exceptionDetails || reset.result?.value !== true) throw new Error("失败事件 PAC 设置失败");
      const { targetId: postTarget } = await cdp.send("Target.createTarget", { url: `http://route.alaxee.test:${originPort}/lab-post-page` });
      const { sessionId: postSession } = await cdp.send("Target.attachToTarget", { targetId: postTarget, flatten: true });
      let postReady = false;
      const readyDeadline = Date.now() + 20000;
      do {
        try {
          const page = await cdp.send("Runtime.evaluate", { expression: "document.readyState === 'complete' && document.body?.innerText === 'DIRECT_FIXTURE'", returnByValue: true }, postSession);
          postReady = page.result?.value === true;
        } catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!postReady) await new Promise((done) => setTimeout(done, 150));
      } while (!postReady && Date.now() < readyDeadline);
      if (!postReady) throw new Error("POST 合成页面未就绪");
      const post = await cdp.send("Runtime.evaluate", {
        expression: `(async () => { try { await fetch('/lab-post-drop', {method:'POST',body:'TEST',cache:'no-store'}); return 'resolved'; } catch { return 'rejected'; } })()`,
        awaitPromise: true, returnByValue: true
      }, postSession);
      let failureEvents;
      const eventDeadline = Date.now() + 5000;
      do {
        const result = await cdp.send("Runtime.evaluate", { expression: "globalThis.labFailureEvents", returnByValue: true }, sessionId);
        failureEvents = result.result?.value;
        if (failureEvents?.some((item) => item.kind === "error")) break;
        await new Promise((done) => setTimeout(done, 100));
      } while (Date.now() < eventDeadline);
      await cdp.send("Target.closeTarget", { targetId: postTarget });
      const start = failureEvents?.find((item) => item.kind === "start");
      const failed = failureEvents?.find((item) => item.kind === "error");
      if (post.exceptionDetails || post.result?.value !== "rejected" || postBodies < 1 || postBodies > 4 || !start || !failed ||
          start.requestId !== failed.requestId || start.method !== "POST" || failed.method !== "POST" ||
          start.tabId < 0 || start.tabId !== failed.tabId) throw new Error(`POST 失败事件实验未满足预期：节点完整接收次数=${postBodies}，事件数=${failureEvents?.length ?? 0}`);
      console.log(`隔离 Edge：一次合成 POST fetch 的请求体完整到达次数=${postBodies}，扩展观察到对应失败终态；实验扩展未读取错误文本、未发起重放。浏览器可能自行重试。`);
    }
    // Separate fixture test: one real document loads a cross-domain image.
    // It is run only against the local proxy fixture, never the Smart harness.
    if (!externalPort) {
      const resourceSetup = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          globalThis.labResourceEvents = [];
          globalThis.labRedirectEvents = [];
          chrome.webRequest.onBeforeRedirect.addListener(d => {
            if (new URL(d.url).hostname === 'redirect.alaxee.test')
              labRedirectEvents.push({requestId: d.requestId, tabId: d.tabId, statusCode: d.statusCode});
          }, {urls: ['http://redirect.alaxee.test/*']});
          chrome.webRequest.onCompleted.addListener(d => {
            const host = new URL(d.url).hostname;
            if ((host === 'page.alaxee.test' && d.type === 'main_frame') ||
                (host === 'asset.alaxee.test' && d.type === 'image'))
              labResourceEvents.push({host, type: d.type, requestId: d.requestId, tabId: d.tabId, fromCache: d.fromCache, statusCode: d.statusCode});
          }, {urls: ['http://page.alaxee.test/*', 'http://asset.alaxee.test/*']});
          return true;
        })()`, returnByValue: true
      }, sessionId);
      if (resourceSetup.exceptionDetails || resourceSetup.result?.value !== true) throw new Error("资源观察器未就绪");
      const resourceConfig = buildChromeProxyConfig({ ...routeSettings, whitelist: [{ host: "page.alaxee.test", includeSubdomains: false }, { host: "redirect.alaxee.test", includeSubdomains: false }] });
      const set = await cdp.send("Runtime.evaluate", {
        expression: `(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(resourceConfig)},scope:'regular'}); return true; })()`,
        awaitPromise: true, returnByValue: true
      }, sessionId);
      if (set.exceptionDetails || set.result?.value !== true) throw new Error("资源测试 PAC 设置失败");
      const { targetId: pageTarget } = await cdp.send("Target.createTarget", { url: `http://page.alaxee.test:${originPort}/lab-page` });
      const { sessionId: pageSession } = await cdp.send("Target.attachToTarget", { targetId: pageTarget, flatten: true });
      let pageReady = false, resourceEvents, redirectEvents;
      const end = Date.now() + 25000;
      do {
        try {
          const page = await cdp.send("Runtime.evaluate", { expression: "document.readyState === 'complete' && document.querySelector('#lab-image')?.naturalWidth === 1 && document.querySelector('#lab-redirect-image')?.naturalWidth === 1", returnByValue: true }, pageSession);
          pageReady = page.result?.value === true;
        } catch (error) {
          if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;
        }
        const events = await cdp.send("Runtime.evaluate", { expression: "globalThis.labResourceEvents", returnByValue: true }, sessionId);
        resourceEvents = events.result?.value;
        const redirects = await cdp.send("Runtime.evaluate", { expression: "globalThis.labRedirectEvents", returnByValue: true }, sessionId);
        redirectEvents = redirects.result?.value;
        if (pageReady && resourceEvents?.length >= 3 && redirectEvents?.length >= 1) break;
        await new Promise((done) => setTimeout(done, 150));
      } while (Date.now() < end);
      await cdp.send("Target.closeTarget", { targetId: pageTarget });
      const main = resourceEvents?.find((event) => event.host === "page.alaxee.test" && event.type === "main_frame");
      const image = resourceEvents?.find((event) => event.host === "asset.alaxee.test" && event.type === "image");
      const redirect = redirectEvents?.[0];
      const redirectedImage = resourceEvents?.find((event) => event.host === "asset.alaxee.test" && event.type === "image" && event.requestId === redirect?.requestId);
      if (!pageReady || !main || !image || !redirect || !redirectedImage || redirect.statusCode !== 302 ||
          redirect.tabId !== main.tabId || redirectedImage.tabId !== main.tabId || main.tabId < 0 || main.tabId !== image.tabId ||
          main.statusCode !== 200 || image.statusCode !== 200 || main.fromCache || image.fromCache ||
          proxiedAssetCount < 2 || directAssetCount !== 0) {
        throw new Error(`跨域资源实验未满足预期：页面=${pageReady}，事件数=${resourceEvents?.length ?? 0}，代理图片=${proxiedAssetCount}，直连图片=${directAssetCount}`);
      }
      console.log("隔离 Edge：直连测试页面与代理测试图片分别报告完整资源域名，属于同一标签页；一条跨域图片重定向的请求 ID 前后一致。");
      // A permitted target does not suffice when the initiating page is not
      // permitted. The local image fixture provides an independent positive
      // signal that the request occurred even if webRequest reports nothing.
      const coverageSetup = await cdp.send("Runtime.evaluate", {expression:`(() => {
        globalThis.coverageEvents = [];
        chrome.webRequest.onCompleted.addListener(d => {
          if (new URL(d.url).pathname === '/lab-unpermitted-asset') coverageEvents.push({type:d.type, status:d.statusCode});
        }, {urls:['http://asset.alaxee.test/*']});
        return true;
      })()`, returnByValue:true}, sessionId);
      if (coverageSetup.exceptionDetails || coverageSetup.result?.value !== true) throw new Error("权限覆盖对照监听器未就绪");
      const coverageConfig = buildChromeProxyConfig({ ...routeSettings, whitelist:[{host:"unpermitted.alaxee.test",includeSubdomains:false}] });
      const coverageSet = await cdp.send("Runtime.evaluate", {expression:`(async () => { await chrome.proxy.settings.set({value:${JSON.stringify(coverageConfig)},scope:'regular'}); return {target:await chrome.permissions.contains({origins:['http://asset.alaxee.test/*']}), initiator:await chrome.permissions.contains({origins:['http://unpermitted.alaxee.test/*']})}; })()`,awaitPromise:true,returnByValue:true}, sessionId);
      if (coverageSet.exceptionDetails || coverageSet.result?.value?.target !== true || coverageSet.result?.value?.initiator !== false) throw new Error("权限覆盖对照的 host 权限状态不符");
      const {targetId: coverageTarget} = await cdp.send("Target.createTarget", {url:`http://unpermitted.alaxee.test:${originPort}/lab-unpermitted-page`});
      const {sessionId: coverageSession} = await cdp.send("Target.attachToTarget", {targetId:coverageTarget,flatten:true});
      let coverageReady = false;
      const coverageUntil = Date.now() + 20000;
      do {
        try { const state = await cdp.send("Runtime.evaluate", {expression:"document.readyState === 'complete' && document.querySelector('#lab-image')?.naturalWidth === 1",returnByValue:true}, coverageSession); coverageReady = state.result?.value === true; }
        catch (error) { if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error; }
        if (!coverageReady) await new Promise((done) => setTimeout(done,100));
      } while (!coverageReady && Date.now() < coverageUntil);
      // Allow the event channel to drain after the browser confirms the image loaded.
      await new Promise((done) => setTimeout(done,500));
      const coverageResult = await cdp.send("Runtime.evaluate", {expression:"globalThis.coverageEvents",returnByValue:true}, sessionId);
      await cdp.send("Target.closeTarget", {targetId:coverageTarget});
      if (!coverageReady || unpermittedAssetHits !== 1 || coverageResult.result?.value?.length !== 0) throw new Error(`权限覆盖对照不符：图片加载=${coverageReady}，代理命中=${unpermittedAssetHits}，观察事件=${coverageResult.result?.value?.length ?? '未知'}`);
      console.log("隔离 Edge 权限覆盖对照：已授权的图片域名被未授权页面加载并到达代理，但扩展未收到该图片的完成事件；没有事件不表示没有请求。");
    }
    if (process.env.ALAXEE_LAB_SMART_BETA === '1') {
      // Only fixture host and loopback servers. Stop the older lab worker so
      // two independent experiments never write proxy settings concurrently.
      const prepare=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
        await chrome.runtime.sendMessage({type:'LAB_ALTERNATING_STOP'});
        await chrome.proxy.settings.set({value:${JSON.stringify(proxyConfig)},scope:'regular'});
        return chrome.runtime.sendMessage({type:'BETA_FIXTURE_START',settings:${JSON.stringify(routeSettings)}});
      })()`,awaitPromise:true,returnByValue:true},sessionId);
      if(prepare.exceptionDetails || prepare.result?.value?.ok!==true) throw new Error(`试用版隔离对照启动失败：${JSON.stringify(prepare.result?.value)}`);
      const target=await cdp.send('Target.createTarget',{url:`http://route.alaxee.test:${originPort}/lab-post-page?beta=page`});
      const betaSession=(await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
      try {
        const deadline=Date.now()+20000; let ready=false;
        do {try {ready=(await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' && location.hostname==='route.alaxee.test'",returnByValue:true},betaSession)).result?.value===true;}catch(error){if(!/Cannot find default execution context|Execution context was destroyed/.test(error.message))throw error;}if(!ready)await new Promise(done=>setTimeout(done,100));}while(!ready && Date.now()<deadline);
        if(!ready)throw new Error('试用版隔离对照页面未就绪');
        const observed=[];
        for(let i=1;i<=4;i++) {
          const response=await cdp.send('Runtime.evaluate',{expression:`fetch('/lab-alternating?beta=1&n=${i}',{cache:'no-store'}).then(r=>r.text())`,awaitPromise:true,returnByValue:true},betaSession);
          if(response.exceptionDetails || !['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(response.result?.value)) throw new Error(`试用版隔离请求失败：${i}`);
          let state;const limit=Date.now()+10000;
          do {state=(await cdp.send('Runtime.evaluate',{expression:"chrome.runtime.sendMessage({type:'BETA_FIXTURE_STATE'})",awaitPromise:true,returnByValue:true},sessionId)).result?.value;if(!state?.ok)throw new Error(`试用版隔离后台失败：${JSON.stringify(state)}`);if(state.handled<i)await new Promise(done=>setTimeout(done,100));}while(state.handled<i && Date.now()<limit);
          if(state.handled!==i)throw new Error(`试用版隔离样本未观察：${JSON.stringify(state)}`);
          observed.push({response:response.result.value,route:state.route});
        }
        if(JSON.stringify(observed)!==JSON.stringify([{response:'PROXY_FIXTURE',route:'proxy'},{response:'PROXY_FIXTURE',route:'proxy'},{response:'PROXY_FIXTURE',route:'direct'},{response:'DIRECT_FIXTURE',route:'proxy'}])) throw new Error(`试用版隔离路线不符：${JSON.stringify(observed)}`);
        console.log(`隔离 Edge 试用版基础对照：实际策略与观察适配器仅用于固定虚构域名；三次代理样本后启动直连试验，第四次请求直连后回代理，结果=${JSON.stringify(observed)}。未接入产品，不证明真实网站归因。`);
        const stopped=await cdp.send('Runtime.evaluate',{expression:`(async()=>{const stopped=await chrome.runtime.sendMessage({type:'BETA_FIXTURE_STOP'});const state=await chrome.proxy.settings.get({incognito:false});return {stopped,restored:labCore.isOwnedProxyConfig(state,${JSON.stringify(proxyConfig)})};})()`,awaitPromise:true,returnByValue:true},sessionId);
        if(stopped.exceptionDetails || stopped.result?.value?.stopped?.ok!==true || stopped.result.value.restored!==true)throw new Error(`试用版停止恢复未确认：${JSON.stringify(stopped.result?.value)}`);
        console.log('隔离 Edge 试用版写入对照：停止后确认临时原始代理配置已恢复；仅测试副本，检查与写入之间仍可能竞争。');
        const restartCase=await cdp.send('Runtime.evaluate',{expression:`chrome.runtime.sendMessage({type:'BETA_FIXTURE_START',settings:${JSON.stringify(routeSettings)}})`,awaitPromise:true,returnByValue:true},sessionId);
        if(restartCase.exceptionDetails || restartCase.result?.value?.ok!==true)throw new Error('试用版后台恢复对照启动失败');
        for(let i=1;i<=3;i++) {
          const response=await cdp.send('Runtime.evaluate',{expression:`fetch('/lab-alternating?beta=1&restart=${i}',{cache:'no-store'}).then(r=>r.text())`,awaitPromise:true,returnByValue:true},betaSession);
          if(response.exceptionDetails || response.result?.value!=='PROXY_FIXTURE')throw new Error('试用版后台恢复对照基线失败');
          let state;const limit=Date.now()+10000;
          do {state=(await cdp.send('Runtime.evaluate',{expression:"chrome.runtime.sendMessage({type:'BETA_FIXTURE_STATE'})",awaitPromise:true,returnByValue:true},sessionId)).result?.value;if(!state?.ok)throw new Error(`试用版后台恢复对照状态异常：${JSON.stringify(state)}`);if(state.handled<i)await new Promise(done=>setTimeout(done,100));}while(state.handled<i && Date.now()<limit);
          if(state.handled!==i || (i===3 && state.route!=='direct'))throw new Error('试用版后台恢复对照未开始直连试验');
        }
        await cdp.send('ServiceWorker.enable',{},sessionId);
        let betaStopped=false;const workerDeadline=Date.now()+10000;
        do {
          await cdp.send('ServiceWorker.stopAllWorkers',{},sessionId);
          await new Promise(done=>setTimeout(done,150));
          betaStopped=!(await cdp.send('Target.getTargets')).targetInfos.some(item=>item.type==='service_worker' && item.url===`chrome-extension://${extensionId}/background.js`);
        } while(!betaStopped && Date.now()<workerDeadline);
        if(!betaStopped)throw new Error('试用版后台恢复对照未停止后台');
        const wake=await cdp.send('Runtime.evaluate',{expression:`(async()=>{const result=await chrome.runtime.sendMessage({type:'BETA_FIXTURE_STATE'});const state=await chrome.proxy.settings.get({incognito:false});const journal=await chrome.storage.session.get('fixtureSmartBetaJournal');return {result,restored:labCore.isOwnedProxyConfig(state,${JSON.stringify(proxyConfig)}),journalCleared:!Object.hasOwn(journal,'fixtureSmartBetaJournal')};})()`,awaitPromise:true,returnByValue:true},sessionId);
        if(wake.exceptionDetails || wake.result?.value?.result?.ok!==true || wake.result.value.result.route!==null || wake.result.value.restored!==true || wake.result.value.journalCleared!==true)throw new Error(`试用版后台恢复对照失败：${JSON.stringify(wake.result?.value)}`);
        console.log('隔离 Edge 试用版后台恢复对照：已确认停止临时后台，消息唤醒后会话日志匹配当前设置并恢复原代理配置，日志已清除；此前首个唤醒请求不保证等待恢复。');
      } finally {await cdp.send('Target.closeTarget',{targetId:target.targetId}).catch(()=>{});await cdp.send('Runtime.evaluate',{expression:"chrome.runtime.sendMessage({type:'BETA_FIXTURE_STOP'})",awaitPromise:true},sessionId).catch(()=>{});}
    }
    await cdp.send("Runtime.evaluate", { expression: "chrome.proxy.settings.clear({scope:'regular'})", awaitPromise: true }, sessionId);
    if (inPrivateEnabledLab) {
      // Separate lifecycle control in the disposable profile only. Never edit a
      // real browser profile or present this preference edit as a UI action.
      const startState=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
        await chrome.proxy.settings.set({value:{mode:'direct'},scope:'regular'});
        await chrome.proxy.settings.set({value:${JSON.stringify(proxyConfig)},scope:'incognito_persistent'});
        return (await chrome.proxy.settings.get({incognito:true})).incognitoSpecific;
      })()`,awaitPromise:true,returnByValue:true},sessionId);
      if (startState.exceptionDetails || startState.result?.value!==true) throw new Error('隐私窗口生命周期配置失败');
      async function restartFixtureBrowser(allowPrivate) {
        const stopped=new Promise(resolveExit=>child.once('exit',resolveExit));
        child.kill('SIGTERM'); await timeout(stopped,10000,'临时浏览器停止超时'); cdp.close();
        if (allowPrivate!==undefined) {
          const prefsPath=join(profile,'Default','Preferences');
          const prefs=JSON.parse(await readFile(prefsPath,'utf8'));
          const entry=prefs.extensions?.settings?.[extensionId];
          if (!entry || typeof entry!=='object') throw new Error('临时扩展首选项不存在');
          entry.incognito=allowPrivate;
          await writeFile(prefsPath,JSON.stringify(prefs));
        }
        child=spawn(binary,args,browserOptions); cdp=await createCdp(await devtoolsUrl(child));
        const page=await cdp.send('Target.createTarget',{url:`chrome-extension://${extensionId}/lab.html`});
        ({sessionId}=await cdp.send('Target.attachToTarget',{targetId:page.targetId,flatten:true}));
        let ready=false,allowed;
        const until=Date.now()+35000;
        do {
          try {
            const result=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve=>{
              if (!globalThis.labCore || !chrome?.extension?.isAllowedIncognitoAccess) return resolve(null);
              chrome.extension.isAllowedIncognitoAccess(resolve);
            })`,awaitPromise:true,returnByValue:true},sessionId);
            allowed=result.result?.value; ready=typeof allowed==='boolean';
          } catch(error) {if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;}
          if (!ready) await new Promise(done=>setTimeout(done,150));
        } while(!ready && Date.now()<until);
        if (!ready || (allowPrivate!==undefined && allowed!==allowPrivate)) throw new Error('重启后隐私窗口授权状态未确认');
        return allowed;
      }
      async function lifecycleVisit(label, isPrivate, keepOpen=false) {
        const url=`http://route.alaxee.test:${originPort}/lab-permission?lifecycle=${label}`;
        let target;
        if (isPrivate) {
          const opened=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve=>chrome.windows.create({url:${JSON.stringify(url)},incognito:true,type:'popup'},win=>{
            const error=chrome.runtime.lastError; resolve({error:error?.message ?? null});
          }))`,awaitPromise:true,returnByValue:true},sessionId);
          if (opened.exceptionDetails || opened.result?.value?.error) throw new Error('生命周期隐私窗口创建失败');
          const until=Date.now()+10000;
          do {
            target=(await cdp.send('Target.getTargets')).targetInfos.find(item=>item.type==='page' && item.url===url);
            if (!target) await new Promise(done=>setTimeout(done,100));
          } while(!target && Date.now()<until);
          if (!target?.browserContextId) throw new Error('生命周期隐私目标未找到');
          const extensionTarget=await cdp.send('Target.getTargetInfo',{targetId:pageTargetForLifecycle});
          if (!extensionTarget.targetInfo?.browserContextId || target.browserContextId===extensionTarget.targetInfo.browserContextId) throw new Error('生命周期隐私上下文未隔离');
        } else {
          const created=await cdp.send('Target.createTarget',{url}); target={targetId:created.targetId};
        }
        try {
          const pageSession=(await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
          let body; const until=Date.now()+20000;
          do {
            try {body=(await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' ? document.body?.innerText : null",returnByValue:true},pageSession)).result?.value;}
            catch(error) {if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;}
            if (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body)) await new Promise(done=>setTimeout(done,100));
          } while(!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body) && Date.now()<until);
          if (!['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(body)) throw new Error('生命周期测试页面未完成');
          return keepOpen ? {body,targetId:target.targetId,sessionId:pageSession} : body;
        } finally {if (!keepOpen) await cdp.send('Target.closeTarget',{targetId:target.targetId}).catch(()=>{});}
      }
      // Track the current extension page to independently verify private context.
      let pageTargetForLifecycle;
      async function findFixturePage() {
        const targets=(await cdp.send('Target.getTargets')).targetInfos;
        const page=targets.find(item=>item.type==='page' && item.url===`chrome-extension://${extensionId}/lab.html`);
        if (!page) throw new Error('重启后扩展测试页面不存在');
        pageTargetForLifecycle=page.targetId;
      }
      await findFixturePage();
      const normalBefore=await lifecycleVisit('normal-before',false);
      const privateBefore=await lifecycleVisit('private-before',true);
      if (normalBefore!=='DIRECT_FIXTURE' || privateBefore!=='PROXY_FIXTURE') throw new Error(`生命周期重启前控制不符：${normalBefore}/${privateBefore}`);
      if (process.env.ALAXEE_LAB_MANAGEMENT_REVOKE === '1') {
        // Exercise the browser's management API on this temporary extension,
        // without restarting the browser or editing its preferences directly.
        const manager=await cdp.send('Target.createTarget',{url:'edge://extensions/'});
        const management=(await cdp.send('Target.attachToTarget',{targetId:manager.targetId,flatten:true})).sessionId;
        let managementReady=false;
        const managementDeadline=Date.now()+20000;
        do {
          try {managementReady=(await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' && Boolean(chrome.developerPrivate?.updateExtensionConfiguration)",returnByValue:true},management)).result?.value===true;}
          catch(error) {if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;}
          if (!managementReady) await new Promise(done=>setTimeout(done,100));
        } while(!managementReady && Date.now()<managementDeadline);
        if (!managementReady) throw new Error('隔离扩展管理页未就绪');
        async function changeAccess(allowed) {
          const updated=await cdp.send('Runtime.evaluate',{expression:`chrome.developerPrivate.updateExtensionConfiguration({extensionId:${JSON.stringify(extensionId)},incognitoAccess:${allowed}}).then(()=>true)`,awaitPromise:true,returnByValue:true},management);
          if (updated.exceptionDetails || updated.result?.value!==true) throw new Error('管理 API 更新隐私授权失败');
          let verified=false, lastState=null; const deadline=Date.now()+25000;
          do {
            const fixture=await cdp.send('Target.createTarget',{url:`chrome-extension://${extensionId}/lab.html`});
            const candidate=(await cdp.send('Target.attachToTarget',{targetId:fixture.targetId,flatten:true})).sessionId;
            try {
              await new Promise(done=>setTimeout(done,250));
              const result=await cdp.send('Runtime.evaluate',{expression:"new Promise(resolve=>{if (!globalThis.labCore || !chrome?.extension?.isAllowedIncognitoAccess) return resolve({url:location.href,ready:false}); chrome.extension.isAllowedIncognitoAccess(allowed=>resolve({url:location.href,ready:true,allowed}));})",awaitPromise:true,returnByValue:true},candidate);
              lastState=result.result?.value;
              verified=lastState?.ready===true && lastState.allowed===allowed;
            } catch(error) {if (!/Cannot find default execution context|Execution context was destroyed|No session with given id/.test(error.message)) throw error;}
            if (verified) {sessionId=candidate;pageTargetForLifecycle=fixture.targetId;}
            else {await cdp.send('Target.closeTarget',{targetId:fixture.targetId}).catch(()=>{});await new Promise(done=>setTimeout(done,150));}
          } while(!verified && Date.now()<deadline);
          if (!verified) throw new Error(`管理 API 更新后隐私授权未确认：${JSON.stringify(lastState)}`);
        }
        // Keep a separate private page open throughout the transition. Its
        // independent no-cache fetches distinguish existing-tab behavior from
        // the newly created private windows tested below.
        const retained=await lifecycleVisit('management-retained',true,true);
        if (retained.body!=='PROXY_FIXTURE') throw new Error('现有隐私页面初始代理不符');
        async function retainedFetch(label) {
          const result=await cdp.send('Runtime.evaluate',{expression:`fetch('/lab-permission?retained=${label}',{cache:'no-store'}).then(r=>r.text())`,awaitPromise:true,returnByValue:true},retained.sessionId);
          if (result.exceptionDetails || !['DIRECT_FIXTURE','PROXY_FIXTURE'].includes(result.result?.value)) throw new Error(`现有隐私页面请求未完成：${label}`);
          return result.result.value;
        }
        async function visiblePrivateWindows() {
          const result=await cdp.send('Runtime.evaluate',{expression:`new Promise(resolve=>chrome.windows.getAll({},windows=>{
            const error=chrome.runtime.lastError;
            resolve(error ? {error:error.message} : {privateCount:windows.filter(window=>window.incognito===true).length});
          }))`,awaitPromise:true,returnByValue:true},sessionId);
          if (result.exceptionDetails || !result.result?.value) throw new Error('隐私窗口可见性读取失败');
          return result.result.value;
        }
        const retainedBefore=await retainedFetch('before');
        if (retainedBefore!=='PROXY_FIXTURE') throw new Error('现有隐私页面初始请求不符');
        const visibleBefore=await visiblePrivateWindows();
        await changeAccess(false);
        const retainedRevoked=await retainedFetch('revoked');
        const visibleRevoked=await visiblePrivateWindows();
        const deniedState=await cdp.send('Runtime.evaluate',{expression:"(async()=>{const r=await chrome.proxy.settings.get({incognito:false});let p; try {p=await chrome.proxy.settings.get({incognito:true});} catch(error) {return {regularMode:r.value?.mode,regularLevel:r.levelOfControl,privateError:String(error)};}return {regularMode:r.value?.mode,regularLevel:r.levelOfControl,privateMode:p.value?.mode,privateLevel:p.levelOfControl,specific:p.incognitoSpecific};})()",awaitPromise:true,returnByValue:true},sessionId);
        const deniedNormal=await lifecycleVisit('management-revoked-normal',false);
        const deniedPrivate=await lifecycleVisit('management-revoked-private',true);
        if (deniedState.exceptionDetails || !deniedState.result?.value) throw new Error(`管理 API 撤权状态读取未完成：${JSON.stringify(deniedState)}`);
        console.log(`隔离 Edge 管理 API 撤销 InPrivate 授权：同一临时浏览器中，撤权前普通=${normalBefore}、隐私=${privateBefore}；撤权后状态=${JSON.stringify(deniedState.result.value)}，普通=${deniedNormal}、隐私=${deniedPrivate}。并非模拟用户点击，扩展由启动参数加载，不代表商店安装行为。`);
        await changeAccess(true);
        // Inspect first, before writing any new proxy configuration: regranting
        // access must not be confused with explicitly re-arming the override.
        const regrantState=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
          const r=await chrome.proxy.settings.get({incognito:false});
          const p=await chrome.proxy.settings.get({incognito:true});
          return {regularMode:r.value?.mode,regularLevel:r.levelOfControl,privateMode:p.value?.mode,
            privateLevel:p.levelOfControl,specific:p.incognitoSpecific,owned:labCore.isOwnedProxyConfig(p,${JSON.stringify(proxyConfig)})};
        })()`,awaitPromise:true,returnByValue:true},sessionId);
        if (regrantState.exceptionDetails || typeof regrantState.result?.value?.owned!=='boolean' ||
            typeof regrantState.result?.value?.specific!=='boolean') throw new Error('管理 API 重新授权后的配置不可读');
        const retainedRegranted=await retainedFetch('regranted');
        const visibleRegranted=await visiblePrivateWindows();
        console.log(`隔离 Edge 隐私窗口可见性对照：同一隐私测试页面始终存在，windows.getAll 返回隐私窗口计数，撤权前=${JSON.stringify(visibleBefore)}、撤权后=${JSON.stringify(visibleRevoked)}、重新授权后=${JSON.stringify(visibleRegranted)}；仅供判断检测能力，不记录页面或地址。`);
        console.log(`隔离 Edge 持续打开的隐私页面：独立请求在撤权前=${retainedBefore}、撤权后=${retainedRevoked}、重新授权后=${retainedRegranted}；未手动重新写入代理配置。仅本机合成请求。`);
        await cdp.send('Target.closeTarget',{targetId:retained.targetId});
        const regrantNormal=await lifecycleVisit('management-regrant-normal',false);
        const regrantPrivate=await lifecycleVisit('management-regrant-private',true);
        console.log(`隔离 Edge 管理 API 重新授权对照：未写入任何新代理配置，状态=${JSON.stringify(regrantState.result.value)}，普通=${regrantNormal}、隐私=${regrantPrivate}。仅启动参数加载的临时扩展和本机合成请求，非商店安装或用户点击。`);
        const reset=await cdp.send('Runtime.evaluate',{expression:`(async()=>{await chrome.proxy.settings.set({value:{mode:'direct'},scope:'regular'});await chrome.proxy.settings.set({value:${JSON.stringify(proxyConfig)},scope:'incognito_persistent'});return (await chrome.proxy.settings.get({incognito:true})).incognitoSpecific;})()`,awaitPromise:true,returnByValue:true},sessionId);
        if (reset.exceptionDetails || reset.result?.value!==true || await lifecycleVisit('management-regranted-private',true)!=='PROXY_FIXTURE') throw new Error('管理 API 恢复授权后对照未就绪');
        await cdp.send('Target.closeTarget',{targetId:manager.targetId});
      }
      if (await restartFixtureBrowser()!==true) throw new Error('重启后隐私授权未保留');
      await findFixturePage();
      const restartedState=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
        const state=await chrome.proxy.settings.get({incognito:true});
        const regular=await chrome.proxy.settings.get({incognito:false});
        return {owned:labCore.isOwnedProxyConfig(state,${JSON.stringify(proxyConfig)}),specific:state.incognitoSpecific,
          privateLevel:state.levelOfControl,privateMode:state.value?.mode,regularLevel:regular.levelOfControl,regularMode:regular.value?.mode};
      })()`,awaitPromise:true,returnByValue:true},sessionId);
      const normalRestart=await lifecycleVisit('normal-restart',false);
      const privateRestart=await lifecycleVisit('private-restart',true);
      if (restartedState.exceptionDetails || typeof restartedState.result?.value?.owned!=='boolean' ||
          typeof restartedState.result?.value?.specific!=='boolean') throw new Error('隐私独立配置重启后状态不可读');
      console.log(`隔离 Edge 隐私配置重启对照：重启前普通=${normalBefore}、隐私=${privateBefore}；重启后状态=${JSON.stringify(restartedState.result.value)}，普通=${normalRestart}、隐私=${privateRestart}。`);
      // Reinstall the override and verify it is effective immediately before
      // simulating authorization removal; otherwise revocation would only test
      // a configuration already lost during the preceding restart.
      const rearmed=await cdp.send('Runtime.evaluate',{expression:`(async()=>{
        await chrome.proxy.settings.set({value:${JSON.stringify(proxyConfig)},scope:'incognito_persistent'});
        const state=await chrome.proxy.settings.get({incognito:true});
        return {owned:labCore.isOwnedProxyConfig(state,${JSON.stringify(proxyConfig)}),specific:state.incognitoSpecific};
      })()`,awaitPromise:true,returnByValue:true},sessionId);
      if (rearmed.exceptionDetails || rearmed.result?.value?.owned!==true || rearmed.result?.value?.specific!==true ||
          await lifecycleVisit('private-before-revoke',true)!=='PROXY_FIXTURE') throw new Error('撤权对照前独立代理未生效');
      await restartFixtureBrowser(false);
      await findFixturePage();
      const normalRevoked=await lifecycleVisit('normal-revoked',false);
      const privateRevoked=await lifecycleVisit('private-revoked',true);
      if (normalRevoked!=='DIRECT_FIXTURE') throw new Error(`撤销隐私授权后普通对照未直连：${normalRevoked}`);
      console.log(`隔离 Edge 隐私配置生命周期：停止浏览器后仅改临时首选项以模拟撤销，再重启，API 确认已禁用；普通=${normalRevoked}、隐私=${privateRevoked}。不是用户界面撤权测试，也不证明其他版本或系统网络出口。`);
      if (process.env.ALAXEE_LAB_PRODUCT_BETA === '1') {
        // Exercise the shipped panel and background in the disposable profile.
        // Request broad optional access only in this fixture; host resolution and
        // HTTP servers remain limited to local synthetic targets.
        const setup=await cdp.send('Runtime.evaluate',{expression:`(async()=>{await chrome.storage.local.set({settings:${JSON.stringify(routeSettings)}});await chrome.proxy.settings.set({value:${JSON.stringify(proxyConfig)},scope:'regular'});return chrome.permissions.contains({origins:['<all_urls>']});})()`,awaitPromise:true,returnByValue:true},sessionId);
        if(setup.exceptionDetails || setup.result?.value!==false)throw new Error('产品试用版隔离授权初始状态不符');
        const popup=await cdp.send('Target.createTarget',{url:`chrome-extension://${extensionId}/src/popup.html?full=1`});
        const popupSession=(await cdp.send('Target.attachToTarget',{targetId:popup.targetId,flatten:true})).sessionId;
        try {
          let ready=false;const readyDeadline=Date.now()+20000;
          do {try {ready=(await cdp.send('Runtime.evaluate',{expression:"document.querySelector('.smart-beta-setup input[type=checkbox]') && document.querySelector('.smart-beta-setup button')?.disabled===false",returnByValue:true},popupSession)).result?.value===true;}catch(error){if(!/Cannot find default execution context|Execution context was destroyed/.test(error.message))throw error;}if(!ready)await new Promise(done=>setTimeout(done,100));}while(!ready && Date.now()<readyDeadline);
          if(!ready)throw new Error('产品试用版面板未就绪');
          await cdp.send('Target.activateTarget',{targetId:popup.targetId});
          const click=await cdp.send('Runtime.evaluate',{expression:"(()=>{const panel=document.querySelector('.smart-beta-panel');panel.open=true;panel.querySelector('.smart-beta-setup button').click();return true;})()",userGesture:true,returnByValue:true},popupSession);
          if(click.exceptionDetails || click.result?.value!==true)throw new Error('产品试用版面板操作失败');
          await new Promise(done=>setTimeout(done,1000));
          for(const key of ['Tab','Return']) {
            const pressed=spawnSync('python3',[join(root,'scripts/fixture-keypress.py'),key],{encoding:'utf8',timeout:5000,env:{...process.env,ALAXEE_LAB_HOST_UI:'1'}});
            if(pressed.status!==0)throw new Error('产品试用版权限提示操作失败');
            await new Promise(done=>setTimeout(done,150));
          }
          let status;const activationDeadline=Date.now()+20000;
          do {status=(await cdp.send('Runtime.evaluate',{expression:"chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'})",awaitPromise:true,returnByValue:true},sessionId)).result?.value;if(status?.status!=='active')await new Promise(done=>setTimeout(done,150));}while(status?.status!=='active' && Date.now()<activationDeadline);
          if(status?.status!=='active')throw new Error(`产品试用版未开启：${JSON.stringify(status)}`);
          const allowed=await cdp.send('Runtime.evaluate',{expression:"chrome.permissions.contains({permissions:['webRequest'],origins:['<all_urls>']})",awaitPromise:true,returnByValue:true},sessionId);
          if(allowed.result?.value!==true)throw new Error('产品试用版权限未确认');
          const target=await cdp.send('Target.createTarget',{url:`http://route.alaxee.test:${originPort}/lab-post-page?product-beta=page`});
          const testSession=(await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
          try {
            let pageReady=false;const end=Date.now()+20000;
            do {try {pageReady=(await cdp.send('Runtime.evaluate',{expression:"document.readyState==='complete' && location.hostname==='route.alaxee.test'",returnByValue:true},testSession)).result?.value===true;}catch(error){if(!/Cannot find default execution context|Execution context was destroyed/.test(error.message))throw error;}if(!pageReady)await new Promise(done=>setTimeout(done,100));}while(!pageReady && Date.now()<end);
            if(!pageReady)throw new Error('产品试用版测试页面未就绪');
            const responses=[];
            for(let i=1;i<=3;i++) {
              const result=await cdp.send('Runtime.evaluate',{expression:`fetch('/lab-alternating?product-beta=${i}',{cache:'no-store'}).then(r=>r.text())`,awaitPromise:true,returnByValue:true},testSession);
              if(result.exceptionDetails || result.result?.value!=='PROXY_FIXTURE')throw new Error('产品试用版代理样本失败');
              responses.push(result.result.value);await new Promise(done=>setTimeout(done,300));
            }
            let direct=false;const switchDeadline=Date.now()+10000;
            do {const state=await cdp.send('Runtime.evaluate',{expression:"chrome.proxy.settings.get({incognito:false}).then(s=>s.value?.pacScript?.data?.includes('\"route.alaxee.test\":')===true)",awaitPromise:true,returnByValue:true},sessionId);direct=state.result?.value===true;if(!direct)await new Promise(done=>setTimeout(done,100));}while(!direct && Date.now()<switchDeadline);
            if(!direct)throw new Error('产品试用版未观察到三个合成样本');
            const next=await cdp.send('Runtime.evaluate',{expression:"fetch('/lab-alternating?product-beta=4',{cache:'no-store'}).then(r=>r.text())",awaitPromise:true,returnByValue:true},testSession);
            if(next.exceptionDetails || next.result?.value!=='DIRECT_FIXTURE')throw new Error('产品试用版直连试验未到达测试服务');responses.push(next.result.value);
            console.log(`隔离 Edge 产品试用版面板：在临时扩展中通过面板同意风险并接受可选 host UI，三个本机代理请求后独立试验请求到达直连服务=${JSON.stringify(responses)}；此副本的观察 API 为必需权限，不验证正式可选 API 首次授权时事件可见性。`);
          } finally {await cdp.send('Target.closeTarget',{targetId:target.targetId}).catch(()=>{});}
          const stopClick=await cdp.send('Runtime.evaluate',{expression:"(()=>{document.querySelector('.smart-beta-panel .panel-body > .backup-actions > button').click();return true})()",userGesture:true,returnByValue:true},popupSession);
          if(stopClick.exceptionDetails)throw new Error('产品试用版停止按钮操作失败');
          let stopped=false;const stopDeadline=Date.now()+15000;
          do {const result=await cdp.send('Runtime.evaluate',{expression:`(async()=>{const s=await chrome.runtime.sendMessage({type:'SMART_BETA_STATUS'});const p=await chrome.proxy.settings.get({incognito:false});return s.status==='off' && labCore.isOwnedProxyConfig(p,${JSON.stringify(proxyConfig)});})()`,awaitPromise:true,returnByValue:true},sessionId);stopped=result.result?.value===true;if(!stopped)await new Promise(done=>setTimeout(done,100));}while(!stopped && Date.now()<stopDeadline);
          if(!stopped)throw new Error('产品试用版面板停止与原配置恢复未确认');
          console.log('隔离 Edge 产品试用版面板：停止按钮恢复临时普通代理配置；仅本机合成流量，不能证明真实流量安全。');
        } finally {await cdp.send('Target.closeTarget',{targetId:popup.targetId}).catch(()=>{});}
      }

    }
    if (externalPort) console.log("隔离 Edge：产品 PAC 的合成代理请求通过外部本机测试混合端口到达测试节点。");
    console.log(`隔离 Edge webRequest：两条本地测试路径均完成；IP 字段均存在=${!!direct.ip && !!proxy.ip}，IP 相同=${!!direct.ip && direct.ip === proxy.ip}。`);
    console.log("仅是合成 HTTP 请求；IP 字段不能单独证明真实请求的实际路线。");
    }
  }
  console.log("隔离扩展代理设置读写及完整 PAC 比较通过。");
  console.log(observe ? "观察实验仅使用本机合成请求，不测试真实网站、Smart 内核或用户配置。" :
    "此实验不测试实际路由、Smart 内核或用户浏览器配置。");
} catch (error) {
  if (optionalDnrLab && error instanceof OptionalDnrUnavailable) {
    console.log(`隔离 Edge 可选 DNR 能力对照：${error.message}这是受控拒绝结果，不是成功授权或产品方案。`);
  } else {
    console.error(`扩展代理设置实验未通过：${error.message}`);
    process.exitCode = 1;
  }
} finally {
  cdp?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    child.kill("SIGTERM");
    await timeout(exited, 2000, "退出超时").catch(() => child.kill("SIGKILL"));
  }
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
