import test from "node:test";
import assert from "node:assert/strict";
import { buildChromeProxyConfig, proxyConfigEquals } from "../src/core.js";
import { buildSmartDirectSnapshot, emptyMemory, recordPair, SAMPLE_INTERVAL_MS } from "../src/smart-routing-policy.js";
import { createJournaledRecoveryCoordinator } from "../src/smart-recovery-journal.js";

function fixture() {
  const start = Date.now() - 3 * SAMPLE_INTERVAL_MS;
  const contextAt = (now) => ({ epoch: "local-epoch", now, simulationOnly: true, enabled: true, consent: true, permissionGranted: true, incognito: false });
  let memory = emptyMemory("local-epoch");
  for (let i = 0; i < 3; i++) {
    const now = start + i * SAMPLE_INTERVAL_MS;
    memory = recordPair(memory, { host: "img.example.com", at: now, directMs: 100, proxyMs: 400,
      comparable: true, directSucceeded: true, proxySucceeded: true }, contextAt(now));
  }
  const context = contextAt(start + 2 * SAMPLE_INTERVAL_MS);
  const settings = { mode: "proxy", host: "127.0.0.1", port: "7890", scheme: "http", whitelist: [], blacklist: [],
    smartRoutingEnabled: true, smartRoutingConsent: true, smartDirectRoutes: buildSmartDirectSnapshot(memory, context) };
  const state = { settings, memory, context,
    proxyState: { levelOfControl: "controlled_by_this_extension", value: buildChromeProxyConfig(settings) }, journal: null };
  const calls = { proxy: 0, local: 0, journal: 0, clear: 0 };
  const hooks = {};
  let recordedJournal;
  const adapter = {
    async readSnapshot() { const { journal: _journal, ...snapshot } = state; return structuredClone(snapshot); },
    async readJournal() { return structuredClone(state.journal); },
    async writeJournal(journal) { calls.journal++; state.journal = structuredClone(journal); recordedJournal = structuredClone(journal); },
    async clearJournal() { calls.clear++; if (hooks.clearFail) throw new Error("storage unavailable"); state.journal = null; },
    async writeProxy(value) {
      calls.proxy++;
      if (hooks.proxyBefore) throw new Error("before write");
      state.proxyState.value = structuredClone(value);
      if (hooks.proxyAfter) throw new Error("after write");
    },
    async writeLocal({ settings: nextSettings, memory: nextMemory }) {
      calls.local++;
      if (hooks.localBefore) throw new Error("before write");
      state.settings = structuredClone(nextSettings);
      state.memory = structuredClone(nextMemory);
      if (hooks.localAfter) throw new Error("after write");
    }
  };
  const event = { url: "https://img.example.com/download?token=secret", method: "GET", error: "net::ERR_TIMED_OUT" };
  event.evidence = { host: "img.example.com", epoch: context.epoch, startedAt: context.now, failedAt: context.now,
    enabled: true, consent: true, permissionGranted: true, incognito: false,
    redirectCoverageComplete: true, redirected: false, startProxyState: structuredClone(state.proxyState) };
  return { state, adapter, calls, hooks, event, getRecordedJournal: () => recordedJournal };
}

test("normal transaction persists and removes a minimal journal without replaying a request", async () => {
  const f = fixture();
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "recovered" });
  assert.equal(f.state.journal, null);
  assert.deepEqual(f.state.settings.smartDirectRoutes, []);
  assert.ok(proxyConfigEquals(f.state.proxyState.value, buildChromeProxyConfig(f.state.settings)));
  const journal = JSON.stringify(f.getRecordedJournal());
  assert.ok(!journal.includes("token"));
  assert.ok(!journal.includes("/download"));
  assert.equal(f.calls.proxy, 1);
  assert.equal(f.calls.local, 1);
});

test("a worker restart completes a transaction interrupted after the proxy write", async () => {
  const f = fixture();
  f.hooks.proxyAfter = true;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
  assert.ok(f.state.journal);
  assert.equal(f.calls.local, 0);
  f.hooks.proxyAfter = false;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "recovered" });
  assert.equal(f.state.journal, null);
  assert.ok(proxyConfigEquals(f.state.proxyState.value, buildChromeProxyConfig(f.state.settings)));
  assert.equal(f.calls.proxy, 1, "recovery does not repeat the proxy write");
});

test("a restart before the proxy write discards only the journal", async () => {
  const f = fixture();
  const original = structuredClone(f.state.settings);
  f.hooks.proxyBefore = true;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "not-applied" });
  assert.deepEqual(f.state.settings, original);
  assert.equal(f.state.journal, null);
  assert.equal(f.calls.local, 0);
});

test("a callback error after the local commit does not overwrite newer settings on restart", async () => {
  const f = fixture();
  f.hooks.localAfter = true;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
  f.hooks.localAfter = false;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "discarded" });
  assert.equal(f.calls.local, 1);
  assert.equal(f.state.journal, null);
});

test("changed user settings or revoked permission are never overwritten", async () => {
  for (const mutate of [
    (state) => { state.settings.blacklist.push({ host: "example.com", includeSubdomains: true }); state.proxyState.value = buildChromeProxyConfig(state.settings); },
    (state) => { state.context.consent = false; },
    (state) => { state.context.permissionGranted = false; },
    (state) => { state.proxyState.levelOfControl = "controlled_by_other_extensions"; }
  ]) {
    const f = fixture();
    f.hooks.proxyAfter = true;
    assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
    f.hooks.proxyAfter = false;
    mutate(f.state);
    const before = structuredClone(f.state);
    const result = await createJournaledRecoveryCoordinator(f.adapter).resume();
    assert.ok(["discarded", "conflict"].includes(result.status));
    assert.deepEqual(f.state.settings, before.settings);
    assert.deepEqual(f.state.memory, before.memory);
    assert.equal(f.calls.local, 0);
  }
});

test("invalid journal, future timestamp and foreign proxy state cannot be applied", async () => {
  const f = fixture();
  f.state.journal = { version: 1, host: "evil.example/path", error: "net::ERR_TIMED_OUT", at: f.state.context.now, epoch: "local-epoch", digest: "0".repeat(64) };
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "invalid-journal" });
  assert.equal(f.calls.local, 0);
  f.state.journal.host = "img.example.com";
  f.state.journal.at++;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "invalid-journal" });
});

test("an existing unfinished journal blocks a second transaction", async () => {
  const f = fixture();
  f.hooks.proxyAfter = true;
  const coordinator = createJournaledRecoveryCoordinator(f.adapter);
  assert.deepEqual(await coordinator.recover(f.event), { status: "pending" });
  assert.deepEqual(await coordinator.recover(f.event), { status: "pending" });
  assert.equal(f.calls.proxy, 1);
});

test("a stale unfinished journal never grants expired automatic routes", async () => {
  const f = fixture();
  f.hooks.proxyAfter = true;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
  f.hooks.proxyAfter = false;
  f.state.context.now += 3 * 60 * 60 * 1000;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "recovered" });
  const pac = f.state.proxyState.value.pacScript.data;
  const find = new Function("Date", `${pac}\nreturn FindProxyForURL;`)({ now: () => f.state.context.now });
  assert.equal(find("https://img.example.com/", "img.example.com"), "PROXY 127.0.0.1:7890");
});

test("a failed journal deletion keeps the operation pending instead of claiming completion", async () => {
  const f = fixture();
  f.hooks.clearFail = true;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
  assert.ok(f.state.journal);
  f.hooks.clearFail = false;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "discarded" });
  assert.equal(f.state.journal, null);
});

test("restart refuses a modified PAC with the same embedded fingerprint", async () => {
  const f = fixture();
  f.hooks.proxyAfter = true;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
  f.state.proxyState.value.pacScript.data += "\n// altered while worker stopped";
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "conflict" });
  assert.equal(f.calls.local, 0);
  assert.ok(f.state.journal);
});

test("unproven request lifecycle never creates a recovery journal or writes proxy settings", async () => {
  const f = fixture();
  delete f.event.evidence;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "ignored" });
  assert.equal(f.state.journal, null);
  assert.equal(f.calls.proxy, 0);
  assert.equal(f.calls.local, 0);
});

test("malformed or legacy journals cannot reconstruct request provenance", async () => {
  const f = fixture();
  f.hooks.proxyAfter = true;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
  const saved = structuredClone(f.state.journal);
  for (const patch of [{ version: 1 }, { startedAt: undefined }, { startedAt: -1 },
    { failedAt: saved.at + 1 }, { startedAt: saved.at + 1 }, { failedAt: -1 }]) {
    f.state.journal = { ...saved, ...patch };
    assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "invalid-journal" });
    assert.equal(f.calls.local, 0);
  }
});

test("queued recovery snapshots request metadata before any asynchronous delay", async () => {
  const f = fixture();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const original = f.adapter.readSnapshot;
  f.adapter.readSnapshot = async () => { await gate; return original(); };
  const operation = createJournaledRecoveryCoordinator(f.adapter).recover(f.event);
  f.event.url = "https://other.example.com/";
  f.event.method = "POST";
  f.event.evidence.redirected = true;
  release();
  assert.deepEqual(await operation, { status: "recovered" });
  assert.equal(f.getRecordedJournal().host, "img.example.com");
});

test("removing the simulation marker prevents resuming an unfinished operation", async () => {
  const f = fixture();
  f.hooks.proxyAfter = true;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).recover(f.event), { status: "pending" });
  f.state.context.simulationOnly = false;
  assert.deepEqual(await createJournaledRecoveryCoordinator(f.adapter).resume(), { status: "conflict" });
  assert.equal(f.calls.local, 0);
});
