/**
 * Optional ordinary mihomo controller compatibility lab, not extension code.
 * Usage: node scripts/mihomo-controller-lab.mjs /path/to/mihomo
 * An isolated process and config only: no user files or live proxy are read.
 * The controller is bound to 127.0.0.1 with a random disposable secret.
 * No mixed port, external proxy, subscription, remote target or real data.
 * This does NOT test the Smart fork or select/change any proxy node.
 */
import net from "node:net";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSmartGroups } from "../src/smart-controller.js";

const binary = process.argv[2];
if (!binary) {
  console.error("用法：node scripts/mihomo-controller-lab.mjs mihomo可执行文件路径");
  process.exit(2);
}

async function unusedLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function waitReady(child, port) {
  return new Promise((resolve, reject) => {
    let tail = "";
    const timer = setTimeout(() => finish(new Error("测试内核启动超时")), 10000);
    const onOutput = (chunk) => {
      tail = (tail + chunk.toString()).slice(-8192);
      if (tail.includes(`RESTful API listening at: 127.0.0.1:${port}`)) finish();
    };
    const onError = (error) => finish(error);
    const onExit = () => finish(new Error("测试内核提前退出"));
    function finish(error) {
      clearTimeout(timer);
      child.stdout.off("data", onOutput);
      child.stderr.off("data", onOutput);
      child.off("error", onError);
      child.off("exit", onExit);
      if (error) reject(error); else resolve();
    }
    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

let dir;
let child;
try {
  dir = await mkdtemp(join(tmpdir(), "alaxee-mihomo-lab-"));
  const port = await unusedLoopbackPort();
  const secret = randomBytes(24).toString("hex");
  const config = join(dir, "config.yaml");
  await writeFile(config, `mode: rule\nmixed-port: 0\nport: 0\nsocks-port: 0\nredir-port: 0\ntproxy-port: 0\nallow-lan: false\ndns:\n  enable: false\ntun:\n  enable: false\nexternal-controller: 127.0.0.1:${port}\nsecret: "${secret}"\ngeo-auto-update: false\nproxy-groups:\n  - name: LAB-SELECT\n    type: select\n    proxies:\n      - DIRECT\n      - REJECT\nrules:\n  - MATCH,DIRECT\n`, { mode: 0o600 });
  child = spawn(binary, ["-d", dir, "-f", config], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "C" }
  });
  await waitReady(child, port);
  // Keep the random credential local, out of stdout and any persistent fixture.
  await (async () => {
    try { await readSmartGroups({ port, secret: "wrong-lab-secret" }); }
    catch (error) {
      if (error.message === "控制接口需要授权") return;
      throw error;
    }
    throw new Error("错误的测试密钥未被拒绝");
  })();
  const result = await readSmartGroups({ port, secret });
  if (result.length !== 0) throw new Error("非 Smart 测试内核被误判为 Smart");
  console.log("本机普通 mihomo 控制接口：错误密钥被拒绝，测试响应没有 Smart 组。");
  console.log("这不是 Smart 内核、Clash Party 或节点切换测试。");
} catch (error) {
  console.error(`本机 mihomo 实验未通过：${error.message}`);
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null && child.signalCode === null && child.pid) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    let timer;
    await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 2000); })]);
    clearTimeout(timer);
  }
  if (dir) await rm(dir, { recursive: true, force: true });
}
