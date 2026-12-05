/** Check a conservative Linux network-namespace precondition for an offline lab.
 * This is not a sandbox against a malicious executable or filesystem sockets.
 */
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";

export function validateIsolation({ interfaces, routeTable }) {
  if (!Array.isArray(interfaces) || interfaces.length !== 1 || interfaces[0] !== "lo") return false;
  if (typeof routeTable !== "string") return false;
  const lines = routeTable.trim().split("\n");
  if (!/^Iface\s+Destination\s+Gateway\s+Flags\b/.test(lines[0])) return false;
  // With just loopback, no kernel IPv4 route to a non-loopback device may exist.
  return lines.slice(1).every((line) => line.trim().split(/\s+/)[0] === "lo");
}

export async function requireIsolatedNetwork() {
  if (process.platform !== "linux") throw new Error("Smart 实验需要隔离的 Linux 网络命名空间");
  let valid = false;
  try {
    const routeTable = await readFile("/proc/net/route", "utf8");
    // getifaddrs reflects the calling process's namespace; a sysfs mount may
    // still show interfaces from the namespace in which it was mounted.
    const interfaces = Object.keys(networkInterfaces());
    valid = validateIsolation({ interfaces, routeTable });
    if (!valid) console.error(`网络检查：接口=${interfaces.join(",")}，路由行数=${routeTable.trim().split("\n").length}`);
  } catch (error) { console.error(`网络检查失败：${error.code || error.message}`); }
  if (!valid) throw new Error("无法确认网络隔离：需单独网络命名空间且仅有 loopback");
}
