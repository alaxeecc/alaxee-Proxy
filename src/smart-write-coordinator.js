/**
 * Experimental single-writer queue and recovery transaction. This module is not
 * connected to Chrome APIs. Safety requires *all* extension settings writers to
 * use the same live coordinator; Chrome does not provide compare-and-swap across
 * proxy settings and storage. External changes and worker termination cannot be
 * made atomic with this queue alone.
 */
import { exactProxyConfigEquals } from "./smart-proxy-identity.js";
import { buildChromeProxyConfig } from "./core.js";
import { captureFailureEvent, planDirectFailure } from "./smart-routing-recovery.js";

export function createSerializedWriter() {
  let tail = Promise.resolve();
  return {
    run(operation) {
      const result = tail.then(() => operation());
      tail = result.catch(() => {});
      return result;
    }
  };
}

function unchangedData(a, b) {
  return JSON.stringify(a.settings) === JSON.stringify(b.settings) &&
    JSON.stringify(a.memory) === JSON.stringify(b.memory) &&
    a.context?.simulationOnly === b.context?.simulationOnly && a.context?.enabled === b.context?.enabled && a.context?.consent === b.context?.consent &&
    a.context?.permissionGranted === b.context?.permissionGranted &&
    a.context?.incognito === b.context?.incognito && a.context?.epoch === b.context?.epoch;
}

function ownedProxyMatches(actual, expected) {
  return actual?.levelOfControl === "controlled_by_this_extension" &&
    exactProxyConfigEquals(actual.value, expected);
}

/**
 * Adapter contract (all methods asynchronous):
 * - readSnapshot() -> { settings, memory, context, proxyState }
 * - writeProxy(value) writes an extension-owned regular-scope proxy value
 * - writeLocal({settings, memory}) writes the two records as a single storage call
 *
 * Plan is recomputed from fresh state inside the queue; no event URL is persisted.
 * This is a testable prototype, not a proof of atomicity for Chrome APIs.
 */
export function createRecoveryCoordinator(adapter, writer = createSerializedWriter()) {
  return {
    writer,
    recover(event) {
      // Snapshot immediately, before a queued operation can yield or be mutated.
      const captured = captureFailureEvent(event);
      return writer.run(async () => {
        const first = await adapter.readSnapshot();
        const second = await adapter.readSnapshot();
        if (!unchangedData(first, second) ||
            !ownedProxyMatches(first.proxyState, second.proxyState?.value)) return { status: "conflict" };
        const plan = planDirectFailure({ ...second, event: captured });
        if (!plan.changed) return { status: "ignored" };
        const nextProxy = buildChromeProxyConfig(plan.settings);
        try {
          await adapter.writeProxy(nextProxy);
        } catch {
          // A rejected API call is not proof that the browser made no change.
          try {
            const current = await adapter.readSnapshot();
            if (unchangedData(second, current) && ownedProxyMatches(current.proxyState, second.proxyState.value)) {
              return { status: "proxy-write-failed" };
            }
          } catch { /* State cannot be proven. */ }
          return { status: "proxy-write-uncertain" };
        }

        // External settings or policy may have changed while the proxy write was
        // in flight. Never overwrite the newer local data in that situation.
        let afterProxy;
        try { afterProxy = await adapter.readSnapshot(); }
        catch { return { status: "proxy-written-uncertain" }; }
        if (!unchangedData(second, afterProxy) || !ownedProxyMatches(afterProxy.proxyState, nextProxy)) {
          return { status: "conflict" };
        }
        try {
          await adapter.writeLocal({ settings: plan.settings, memory: plan.memory });
          return { status: "applied" };
        } catch {
          // A failed local write can leave PAC and storage inconsistent. Rollback
          // is best-effort and only while both data and proxy still match what we
          // saw; it cannot be an atomic guarantee against an external writer.
          try {
            const current = await adapter.readSnapshot();
            if (unchangedData(second, current) && ownedProxyMatches(current.proxyState, nextProxy)) {
              await adapter.writeProxy(second.proxyState.value);
              return { status: "storage-failed-rolled-back" };
            }
          } catch {
            // Report uncertainty rather than pretending rollback succeeded.
          }
          return { status: "storage-failed-uncertain" };
        }
      });
    }
  };
}
