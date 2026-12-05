import test from "node:test";
import assert from "node:assert/strict";
import { validateIsolation } from "../scripts/lib/isolated-network.mjs";

const valid = { deviceTable: "Inter-| Receive | Transmit\n face |bytes packets |bytes packets\n lo: 0 0 0 0\n",
  routeTable: "Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n" };
test("offline Smart lab isolation check rejects uncertainty and other interfaces", () => {
  assert.equal(validateIsolation(valid), true);
  for (const patch of [{ deviceTable: "" }, { deviceTable: valid.deviceTable + "eth0: 0 0 0 0\n" },
    { deviceTable: valid.deviceTable + "broken line\n" }, { routeTable: "" },
    { routeTable: valid.routeTable + "eth0 00000000 00000000 0003 0 0 0 00000000 0 0 0\n" }]) {
    assert.equal(validateIsolation({ ...valid, ...patch }), false);
  }
  assert.equal(validateIsolation({ ...valid, routeTable: valid.routeTable + "lo 0000007F 00000000 0001\n" }), true);
});
