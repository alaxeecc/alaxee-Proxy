import test from "node:test";
import assert from "node:assert/strict";
import { buildChromeProxyConfig, proxyConfigEquals } from "../src/core.js";
import { exactProxyConfigEquals } from "../src/smart-proxy-identity.js";

const settings = { mode: "proxy", host: "127.0.0.1", port: "7890", scheme: "http", whitelist: [], blacklist: [] };
const expected = buildChromeProxyConfig(settings);

test("smart safety decisions demand the exact script and mandatory setting", () => {
  const altered = structuredClone(expected);
  altered.pacScript.data += "\n// fingerprint remains unchanged but this is not the expected source";
  assert.equal(proxyConfigEquals(altered, expected), false, "manual writes also compare the exact PAC");
  assert.equal(exactProxyConfigEquals(altered, expected), false);
  assert.equal(exactProxyConfigEquals(expected, structuredClone(expected)), true);
  assert.equal(exactProxyConfigEquals({ ...expected, pacScript: { ...expected.pacScript, mandatory: false } }, expected), false);
  assert.equal(exactProxyConfigEquals({ ...expected, pacScript: { ...expected.pacScript, mandatory: undefined } }, expected), false);
  assert.equal(exactProxyConfigEquals({ ...expected, pacScript: { ...expected.pacScript, url: "http://example.test/x" } }, expected), false);
  assert.equal(exactProxyConfigEquals({ mode: "direct" }, expected), false);
  assert.equal(exactProxyConfigEquals({ mode: "direct" }, { mode: "direct" }), true);
  assert.equal(exactProxyConfigEquals(null, expected), false);
  assert.equal(exactProxyConfigEquals({ mode: "fixed_servers" }, { mode: "fixed_servers" }), false);
});
