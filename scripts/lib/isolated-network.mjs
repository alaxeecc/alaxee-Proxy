/** Check a conservative Linux network-namespace precondition for an offline lab.
 * This is not a sandbox against a malicious executable or filesystem sockets.
 */
import { readFile } from "node:fs/promises";

export function validateIsolation({ deviceTable, routeTable }) {
  if (typeof deviceTable !== "string") return false;
  const deviceLines = deviceTable.trim().split("\n");
  if (!/^Inter-\|/.test(deviceLines[0]) || !/^\s*face\s*\|/.test(deviceLines[1] ?? "")) return false;
  const devices = deviceLines.slice(2).map((line) => /^\s*([^:\s]+):/.exec(line)?.[1]);
  if (devices.length !== 1 || devices[0] !== "lo") return false;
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
    // Unlike getifaddrs, /proc/net/dev also includes unaddressed interfaces.
    // /proc/net reflects this process's network namespace; sysfs may not.
    const [deviceTable, routeTable] = await Promise.all([
      readFile("/proc/net/dev", "utf8"), readFile("/proc/net/route", "utf8")
    ]);
    valid = validateIsolation({ deviceTable, routeTable });
  } catch (error) { console.error(`网络检查失败：${error.code || error.message}`); }
  if (!valid) throw new Error("无法确认网络隔离：仅允许 loopback 接口");
}
