/**
 * Optional isolated *extension* compatibility lab. Node 22+, an explicitly
 * supplied trusted full Chromium/Edge binary and (for some systems) a display
 * are required. A headless-shell binary without extension support must fail.
 *
 * Uses a disposable profile and only the packaged runtime closure. No user
 * browser profile, real proxy, controller, credentials or network target is
 * touched. The local test port is deliberately never contacted. This verifies
 * the proxy settings API representation, not routing or Smart functionality.
 */
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveRuntimeFiles } from "./runtime-files.mjs";
import { buildChromeProxyConfig } from "../src/core.js";

const binary = process.argv[2];
if (!binary || typeof WebSocket !== "function") {
  console.error("用法：node scripts/extension-proxy-lab.mjs 完整浏览器可执行文件路径（需要 Node.js 22 或更新版本）");
  process.exit(2);
}
const root = resolve(import.meta.dirname, "..");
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

let dir, child, cdp;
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
  await writeFile(manifestPath, JSON.stringify(manifest));
  // A temporary extension page uses a static module import; MV3 extension
  // service workers cannot use dynamic import(). It is not part of the package.
  await writeFile(join(extension, "lab.html"), '<!doctype html><script type="module" src="lab.js"></script>');
  await writeFile(join(extension, "lab.js"), 'import * as core from "./src/core.js"; globalThis.labCore = core;');
  const args = ["--disable-gpu", "--no-first-run", "--disable-background-networking",
    "--disable-component-update", "--disable-sync", "--no-default-browser-check",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    `--user-data-dir=${profile}`, `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
    "--remote-debugging-port=0", "--remote-allow-origins=*", "about:blank"];
  if (process.env.ALAXEE_LAB_HEADED !== "1") args.push("--headless=new");
  if (process.env.SMART_LAB_NO_SANDBOX === "1") args.push("--no-sandbox");
  child = spawn(binary, args, { stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "C",
      ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
      ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
      ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
      ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}) } });
  cdp = await createCdp(await devtoolsUrl(child));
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
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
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
  console.log("隔离扩展代理设置读写及完整 PAC 比较通过。");
  console.log("此实验不测试实际路由、Smart 内核或用户浏览器配置。");
} catch (error) {
  console.error(`扩展代理设置实验未通过：${error.message}`);
  process.exitCode = 1;
} finally {
  cdp?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    child.kill("SIGTERM");
    await timeout(exited, 2000, "退出超时").catch(() => child.kill("SIGKILL"));
  }
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
