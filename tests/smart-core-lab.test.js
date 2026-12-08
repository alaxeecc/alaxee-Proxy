import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const script = join(process.cwd(), "scripts/smart-core-lab.mjs");
test("Smart lab rejects missing binary", () => {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /用法/);
});
test("Smart lab refuses to run in the ordinary test network namespace", () => {
  const result = spawnSync(process.execPath, [script, "/not-a-real-smart-binary"], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /无法确认网络隔离|需要隔离/);
  assert.doesNotMatch(result.stdout, /使用另一节点/);
});
