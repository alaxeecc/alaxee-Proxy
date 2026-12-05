import test from "node:test";
import assert from "node:assert/strict";
import { validateIsolation } from "../scripts/lib/isolated-network.mjs";

const valid = { ownNamespace: "net:[100]", initNamespace: "net:[1]", interfaces: ["lo"],
  routeTable: "Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n" };
test("offline Smart lab isolation check rejects uncertainty and other interfaces", () => {
  assert.equal(validateIsolation(valid), true);
  for (const patch of [{ ownNamespace: valid.initNamespace }, { ownNamespace: "" }, { initNamespace: null },
    { interfaces: [] }, { interfaces: ["lo", "eth0"] }, { routeTable: "" },
    { routeTable: valid.routeTable + "eth0 00000000 00000000 0003 0 0 0 00000000 0 0 0\n" }]) {
    assert.equal(validateIsolation({ ...valid, ...patch }), false);
  }
  assert.equal(validateIsolation({ ...valid, routeTable: valid.routeTable + "lo 0000007F 00000000 0001\n" }), true);
});
