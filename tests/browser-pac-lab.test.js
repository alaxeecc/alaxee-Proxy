import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const script = join(process.cwd(), "scripts/browser-pac-lab.mjs");

test("the optional real-browser lab refuses to run without a browser", () => {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /用法/);
  assert.doesNotMatch(result.stdout, /测试通过/);
});

test("an unavailable browser cannot be mistaken for a passing PAC test", () => {
  const result = spawnSync(process.execPath, [script, join(process.cwd(), "no-such-browser-for-lab")], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /未通过/);
  assert.doesNotMatch(result.stdout, /测试通过/);
});

test("optional PAC lab exercises the specified actual browser", {
  skip: process.env.ALAXEE_LAB_BROWSER ? false : "set ALAXEE_LAB_BROWSER to a compatible browser binary"
}, () => {
  const result = spawnSync(process.execPath, [script, process.env.ALAXEE_LAB_BROWSER], {
    encoding: "utf8", timeout: 30000, env: { ...process.env, ALAXEE_LAB_MIHOMO: "" }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /temporary\.alaxee\.test: DIRECT_LAB/);
  assert.match(result.stdout, /temporary\.alaxee\.test: PROXY_LAB/);
  assert.match(result.stdout, /HTTPS 本地 CONNECT 与直连均完成/);
  assert.match(result.stdout, /直连故障事件：net::ERR_/);
  assert.match(result.stdout, /本机代理连接失败：浏览器的 HTTP 与 HTTPS 均使用备用端点/);
  assert.match(result.stdout, /代理不可用：默认路由未回退直连/);
  assert.match(result.stdout, /本机浏览器 PAC 测试通过/);
});


test("optional Chromium and isolated ordinary mihomo route to the local upstream", {
  skip: process.env.ALAXEE_LAB_BROWSER && process.env.ALAXEE_LAB_MIHOMO ? false : "set both lab binary paths"
}, () => {
  const result = spawnSync(process.execPath, [script, process.env.ALAXEE_LAB_BROWSER], {
    encoding: "utf8", timeout: 35000, env: process.env
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /隔离普通 mihomo → 本机模拟上游/);
  assert.match(result.stdout, /mihomo 上游错误：浏览器未尝试备用端点/);
  assert.match(result.stdout, /mihomo HTTPS 上游错误：浏览器未尝试备用端点/);
  assert.match(result.stdout, /unknown\.alaxee\.test: PROXY_LAB/);
  assert.match(result.stdout, /direct\.alaxee\.test: DIRECT_LAB/);
  assert.match(result.stdout, /HTTPS 本地 CONNECT 与直连均完成/);
  assert.match(result.stdout, /temporary\.alaxee\.test: PROXY_LAB/);
  assert.match(result.stdout, /代理不可用：默认路由未回退直连/);
});
