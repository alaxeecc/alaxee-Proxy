import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const script = join(process.cwd(), "scripts/mihomo-controller-lab.mjs");

test("the optional mihomo lab requires an executable", () => {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /用法/);
  assert.doesNotMatch(result.stdout, /控制接口：/);
});

test("a missing mihomo binary cannot be mistaken for a successful lab", () => {
  const result = spawnSync(process.execPath, [script, join(process.cwd(), "no-such-mihomo-for-lab")], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /未通过/);
  assert.doesNotMatch(result.stdout, /控制接口：/);
});

test("optional actual ordinary mihomo loopback controller accepts only the lab credential", {
  skip: process.env.ALAXEE_LAB_MIHOMO ? false : "set ALAXEE_LAB_MIHOMO to an ordinary mihomo executable"
}, () => {
  const result = spawnSync(process.execPath, [script, process.env.ALAXEE_LAB_MIHOMO], {
    encoding: "utf8", timeout: 15000, env: process.env
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /错误密钥被拒绝/);
  assert.match(result.stdout, /没有 Smart 组/);
  assert.match(result.stdout, /不是 Smart 内核/);
  assert.doesNotMatch(result.stdout, /wrong-lab-secret/);
});
