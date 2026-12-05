/**
 * Experimental crash-recoverable transaction protocol. Not wired to Chrome.
 * All participating extension writes must share `writer`; external policy and
 * Chrome APIs remain non-transactional. The journal contains only a hostname,
 * a network error code, bounded timestamps, an opaque epoch and a hash, never a URL.
 */
import { exactProxyConfigEquals } from "./smart-proxy-identity.js";
import { buildChromeProxyConfig, getPageHostname } from "./core.js";
import { captureFailureEvent, planDirectFailure } from "./smart-routing-recovery.js";
import { createSerializedWriter } from "./smart-write-coordinator.js";

async function digestState(snapshot) {
  const { settings, memory, context } = snapshot;
  const canonical = JSON.stringify({ settings, memory, simulationOnly: context?.simulationOnly, enabled: context?.enabled, consent: context?.consent,
    permissionGranted: context?.permissionGranted, incognito: context?.incognito, epoch: context?.epoch });
  const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(hash)].map((n) => n.toString(16).padStart(2, "0")).join("");
}

function matchesProxy(snapshot, value) {
  return snapshot?.proxyState?.levelOfControl === "controlled_by_this_extension" &&
    exactProxyConfigEquals(snapshot.proxyState.value, value);
}

function validJournal(journal, now) {
  if (!journal || journal.version !== 2 || typeof journal.host !== "string" ||
      !Number.isSafeInteger(journal.at) || journal.at < 0 || journal.at > now ||
      !Number.isSafeInteger(journal.startedAt) || !Number.isSafeInteger(journal.failedAt) ||
      journal.startedAt < 0 || journal.startedAt > journal.failedAt || journal.failedAt > journal.at ||
      typeof journal.digest !== "string" || !/^[0-9a-f]{64}$/.test(journal.digest) ||
      typeof journal.epoch !== "string" || !journal.epoch || journal.epoch.length > 128 ||
      typeof journal.error !== "string" || !journal.error.startsWith("net::ERR_")) return false;
  return getPageHostname(`https://${journal.host}/`) === journal.host;
}

/**
 * Adapter methods (async): readSnapshot, readJournal, writeJournal,
 * clearJournal, writeProxy and writeLocal({settings, memory}). No production
 * adapter is supplied; browser storage has no cross-API atomic transaction.
 */
export function createJournaledRecoveryCoordinator(adapter, writer = createSerializedWriter()) {
  async function clear(status) {
    try { await adapter.clearJournal(); return { status }; }
    catch { return { status: "pending" }; }
  }

  async function resumeInsideQueue() {
    const journal = await adapter.readJournal();
    if (!journal) return { status: "none" };
    const current = await adapter.readSnapshot();
    if (!Number.isSafeInteger(current?.context?.now) || !validJournal(journal, current.context.now)) {
      return { status: "invalid-journal" };
    }
    if (current.proxyState?.levelOfControl !== "controlled_by_this_extension") return { status: "conflict" };

    if (await digestState(current) !== journal.digest || current.context?.epoch !== journal.epoch) {
      // Someone changed data or consent while we were away. Never restore older
      // data. If the browser already matches current settings, the intent is stale.
      try {
        if (matchesProxy(current, buildChromeProxyConfig(current.settings))) return clear("discarded");
      } catch { /* Invalid current configuration remains a visible conflict. */ }
      return { status: "conflict" };
    }

    let before;
    try { before = buildChromeProxyConfig(current.settings); } catch { return { status: "conflict" }; }
    // The journal is written only after the original evidence has been checked.
    // It reconstructs that decision for crash recovery; it does not claim to
    // re-observe the request or prove that it actually used the direct path.
    const event = { url: `https://${journal.host}/`, method: "GET", error: journal.error,
      evidence: { host: journal.host, epoch: journal.epoch, startedAt: journal.startedAt, failedAt: journal.failedAt,
        enabled: true, consent: true, permissionGranted: true, incognito: false, redirectCoverageComplete: true,
        redirected: false, startProxyState: { levelOfControl: "controlled_by_this_extension", value: before } } };
    const plan = planDirectFailure({ ...current, event,
      // Reconstruct the already-authorized event at its original time; generated
      // PAC entries still have absolute expiry and cannot regain lifetime.
      context: { ...current.context, now: journal.at },
      proxyState: { levelOfControl: "controlled_by_this_extension", value: before }
    });
    if (!plan.changed) return { status: "conflict" };
    const after = buildChromeProxyConfig(plan.settings);
    if (matchesProxy(current, before)) return clear("not-applied");
    if (!matchesProxy(current, after)) return { status: "conflict" };

    // Re-read immediately before writing. Within the extension, all writers must
    // share the queue; external changes can still race after this check.
    const latest = await adapter.readSnapshot();
    if (await digestState(latest) !== journal.digest || !matchesProxy(latest, after)) return { status: "conflict" };
    try {
      await adapter.writeLocal({ settings: plan.settings, memory: plan.memory });
      return clear("recovered");
    } catch {
      return { status: "pending" };
    }
  }

  return {
    writer,
    resume() { return writer.run(resumeInsideQueue); },
    recover(event) {
      // Snapshot immediately, before a queued operation can yield or be mutated.
      const captured = captureFailureEvent(event);
      return writer.run(async () => {
        if (await adapter.readJournal()) return { status: "pending" };
        const current = await adapter.readSnapshot();
        const plan = planDirectFailure({ ...current, event: captured });
        if (!plan.changed) return { status: "ignored" };
        const host = getPageHostname(captured.url);
        const journal = { version: 2, host, error: captured.error, at: current.context.now,
          startedAt: captured.evidence.startedAt, failedAt: captured.evidence.failedAt,
          epoch: current.context.epoch, digest: await digestState(current) };
        // Intent is persisted before changing the browser; no full URL is saved.
        try { await adapter.writeJournal(journal); }
        catch { return { status: "pending" }; }
        const latest = await adapter.readSnapshot();
        if (await digestState(latest) !== journal.digest || !matchesProxy(latest, current.proxyState.value)) {
          return { status: "conflict" };
        }
        try { await adapter.writeProxy(buildChromeProxyConfig(plan.settings)); }
        catch { return { status: "pending" }; }
        return resumeInsideQueue();
      });
    }
  };
}
