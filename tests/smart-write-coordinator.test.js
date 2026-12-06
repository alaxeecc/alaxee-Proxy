import test from "node:test";
import assert from "node:assert/strict";
import { buildChromeProxyConfig, proxyConfigEquals } from "../src/core.js";
import { buildSmartDirectSnapshot, emptyMemory, recordPair, SAMPLE_INTERVAL_MS } from "../src/smart-routing-policy.js";
import { createRecoveryCoordinator, createSerializedWriter } from "../src/smart-write-coordinator.js";

function fixture() {
  const start = Date.now() - 3 * SAMPLE_INTERVAL_MS;
  const ctx = (now) => ({ epoch: "test", now, simulationOnly: true, enabled: true, consent: true, permissionGranted: true, incognito: false });
  let memory = emptyMemory("test");
  for (let i = 0; i < 3; i++) {
    const now = start + i * SAMPLE_INTERVAL_MS;
    memory = recordPair(memory, { host: "img.example.com", at: now, directMs: 100, proxyMs: 400,
      comparable: true, directSucceeded: true, proxySucceeded: true }, ctx(now));
  }
  const context = ctx(start + 2 * SAMPLE_INTERVAL_MS);
  const settings = { mode: "proxy", host: "127.0.0.1", port: "7890", scheme: "http", whitelist: [], blacklist: [],
    smartRoutingEnabled: true, smartRoutingConsent: true, smartDirectRoutes: buildSmartDirectSnapshot(memory, context) };
  const state = { settings, memory, context,
    proxyState: { levelOfControl: "controlled_by_this_extension", value: buildChromeProxyConfig(settings) } };
  const calls = { proxy: 0, local: 0 };
  const hooks = {};
  const adapter = {
    async readSnapshot() { return structuredClone(state); },
    async writeProxy(value) {
      calls.proxy++;
      if (hooks.proxyError) throw new Error("proxy unavailable");
      state.proxyState.value = structuredClone(value);
      if (hooks.afterProxy) await hooks.afterProxy(state);
    },
    async writeLocal({ settings: nextSettings, memory: nextMemory }) {
      calls.local++;
      if (hooks.storageError) throw new Error("storage unavailable");
      state.settings = structuredClone(nextSettings);
      state.memory = structuredClone(nextMemory);
    }
  };
  const event = { url: "https://img.example.com/path?token=private", method: "GET", error: "net::ERR_TIMED_OUT" };
  event.evidence = { host: "img.example.com", epoch: context.epoch, startedAt: context.now, failedAt: context.now,
    enabled: true, consent: true, permissionGranted: true, incognito: false,
    redirectCoverageComplete: true, redirected: false, startProxyState: structuredClone(state.proxyState) };
  return { state, adapter, event, calls, hooks };
}

test("recovery writes a proxy and local record with no automatic direct rule", async () => {
  const f = fixture();
  const coordinator = createRecoveryCoordinator(f.adapter);
  assert.deepEqual(await coordinator.recover(f.event), { status: "applied" });
  assert.deepEqual(f.state.settings.smartDirectRoutes, []);
  assert.deepEqual(f.state.memory.records[0].samples, []);
  assert.ok(proxyConfigEquals(f.state.proxyState.value, buildChromeProxyConfig(f.state.settings)));
  assert.ok(!JSON.stringify(f.state.memory).includes("token"));
  assert.deepEqual(f.calls, { proxy: 1, local: 1 });
});

test("duplicate failures are serialized and do not repeatedly write proxy settings", async () => {
  const f = fixture();
  const coordinator = createRecoveryCoordinator(f.adapter);
  const results = await Promise.all([coordinator.recover(f.event), coordinator.recover(f.event)]);
  assert.deepEqual(results, [{ status: "applied" }, { status: "ignored" }]);
  assert.deepEqual(f.calls, { proxy: 1, local: 1 });
});

test("a manual proxy rule written through the same queue wins over recovery", async () => {
  const f = fixture();
  const writer = createSerializedWriter();
  const coordinator = createRecoveryCoordinator(f.adapter, writer);
  const manual = writer.run(async () => {
    f.state.settings.blacklist = [{ host: "example.com", includeSubdomains: true }];
    f.state.proxyState.value = buildChromeProxyConfig(f.state.settings);
  });
  const recovery = coordinator.recover(f.event);
  await manual;
  assert.deepEqual(await recovery, { status: "ignored" });
  assert.equal(f.state.settings.blacklist[0].host, "example.com");
  assert.deepEqual(f.calls, { proxy: 0, local: 0 });
});

test("a failed local write rolls the proxy back when state is still unchanged", async () => {
  const f = fixture();
  const original = structuredClone(f.state);
  f.hooks.storageError = true;
  assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "storage-failed-rolled-back" });
  assert.deepEqual(f.state.settings, original.settings);
  assert.deepEqual(f.state.memory, original.memory);
  assert.ok(proxyConfigEquals(f.state.proxyState.value, original.proxyState.value));
});

test("a foreign owner or changed local data is never overwritten after proxy write", async () => {
  for (const mutate of [
    (state) => { state.proxyState.levelOfControl = "controlled_by_other_extensions"; },
    (state) => { state.settings.whitelist.push({ host: "user.example", includeSubdomains: false }); },
    (state) => { state.context.consent = false; }
  ]) {
    const f = fixture();
    f.hooks.afterProxy = mutate;
    assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "conflict" });
    assert.equal(f.calls.local, 0);
  }
});

test("a failed operation does not poison the queue", async () => {
  const f = fixture();
  const coordinator = createRecoveryCoordinator(f.adapter);
  f.hooks.proxyError = true;
  assert.deepEqual(await coordinator.recover(f.event), { status: "proxy-write-failed" });
  f.hooks.proxyError = false;
  assert.deepEqual(await coordinator.recover(f.event), { status: "applied" });
});

test("loss of ownership before starting performs no writes", async () => {
  const f = fixture();
  f.state.proxyState.levelOfControl = "controlled_by_other_extensions";
  assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "conflict" });
  assert.deepEqual(f.calls, { proxy: 0, local: 0 });
});


test("a proxy API error after changing state is reported as uncertain", async () => {
  const f = fixture();
  const originalWrite = f.adapter.writeProxy;
  f.adapter.writeProxy = async (value) => { await originalWrite(value); throw new Error("callback lost"); };
  assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "proxy-write-uncertain" });
  assert.equal(f.calls.local, 0);
});

test("a failed post-write read does not write local state or claim success", async () => {
  const f = fixture();
  const originalRead = f.adapter.readSnapshot;
  let reads = 0;
  f.adapter.readSnapshot = async () => { if (++reads === 3) throw new Error("unavailable"); return originalRead(); };
  assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "proxy-written-uncertain" });
  assert.equal(f.calls.local, 0);
});

test("an ambiguous storage error after committing is not reported as rollback", async () => {
  const f = fixture();
  const originalWrite = f.adapter.writeLocal;
  f.adapter.writeLocal = async (value) => { await originalWrite(value); throw new Error("callback lost"); };
  assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "storage-failed-uncertain" });
  assert.deepEqual(f.state.settings.smartDirectRoutes, []);
  assert.ok(proxyConfigEquals(f.state.proxyState.value, buildChromeProxyConfig(f.state.settings)));
});

test("a queued recovery changes subsequent PAC routing but does not replay the event", async () => {
  const f = fixture();
  const evaluate = () => new Function("Date", `${f.state.proxyState.value.pacScript.data}\nreturn FindProxyForURL;`)({ now: () => f.state.context.now })(f.event.url, "img.example.com");
  assert.equal(evaluate(), "DIRECT");
  assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "applied" });
  assert.equal(evaluate(), "PROXY 127.0.0.1:7890");
  assert.deepEqual(f.calls, { proxy: 1, local: 1 });
});

test("a post-write PAC with a copied fingerprint is a conflict, not a successful transaction", async () => {
  const f = fixture();
  f.hooks.afterProxy = (state) => { state.proxyState.value.pacScript.data += "\n// unexpected external change"; };
  assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "conflict" });
  assert.equal(f.calls.local, 0);
});

test("queued failure captures its identity before the original event can mutate", async () => {
  const f = fixture();
  const writer = createSerializedWriter();
  let release;
  const hold = writer.run(() => new Promise((resolve) => { release = resolve; }));
  await Promise.resolve();
  const operation = createRecoveryCoordinator(f.adapter, writer).recover(f.event);
  f.event.url = "https://other.example.com/";
  f.event.method = "POST";
  f.event.evidence.redirected = true;
  f.event.evidence.startProxyState.value.pacScript.data += "\n// mutated";
  release(); await hold;
  assert.deepEqual(await operation, { status: "applied" });
});

test("simulation permission removed between reads causes no write", async () => {
  const f = fixture();
  const original = f.adapter.readSnapshot;
  let reads = 0;
  f.adapter.readSnapshot = async () => { if (++reads === 2) f.state.context.simulationOnly = false; return original(); };
  assert.deepEqual(await createRecoveryCoordinator(f.adapter).recover(f.event), { status: "conflict" });
  assert.deepEqual(f.calls, { proxy: 0, local: 0 });
});
