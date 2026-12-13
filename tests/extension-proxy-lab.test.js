import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const script = join(process.cwd(), "scripts/extension-proxy-lab.mjs");

test("extension API lab rejects missing browser instead of passing", () => {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /用法/);
  assert.doesNotMatch(result.stdout, /通过/);
});

test("extension API lab rejects a missing executable", {
  skip: typeof WebSocket === "function" ? false : "requires Node.js 22+"
}, () => {
  const result = spawnSync(process.execPath, [script, join(process.cwd(), "no-such-browser-for-lab")], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /未通过/);
  assert.doesNotMatch(result.stdout, /通过/);
});

test("optional full browser runs the packaged extension proxy API lab", {
  skip: process.env.ALAXEE_LAB_FULL_BROWSER ? false : "set ALAXEE_LAB_FULL_BROWSER to a trusted full Chromium or Edge binary"
}, () => {
  const result = spawnSync(process.execPath, [script, process.env.ALAXEE_LAB_FULL_BROWSER], {
    encoding: "utf8", timeout: 120000, env: process.env
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /隔离扩展代理设置读写及完整 PAC 比较通过/);
});


test("lab orchestration detects a mismatching API result (CDP test double, not a browser)", async () => {
  if (typeof WebSocket !== "function") return;
  const dir = await mkdtemp(join(tmpdir(), "alaxee-fake-browser-"));
  try {
    for (const [name, expectedStatus] of [["fixture", 0], ["context", 0], ["reject", 1]]) {
      const path = join(dir, name);
      // Windows developer environments commonly disallow symlink creation without
      // Developer Mode or elevated privileges. The harness only needs an executable
      // with a basename that selects the fixture behavior, so a copied test double
      // is equivalent and keeps this test permission-independent.
      await copyFile(join(process.cwd(), "tests/fixtures/browser-lab/fake-browser.mjs"), `${path}.mjs`);
      const executable = `${path}.mjs`;
      const result = spawnSync(process.execPath, [script, executable], { encoding: "utf8", timeout: 8000 });
      assert.equal(result.status, expectedStatus, result.stderr);
      if (expectedStatus) assert.match(result.stderr, /未通过/);
      else assert.match(result.stdout, /隔离扩展代理设置读写及完整 PAC 比较通过/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
