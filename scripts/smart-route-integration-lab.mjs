/**
 * Local simulation only: never install this PAC or use it for real traffic.
 * The real integration must solve permission, collection, persistence,
 * comparison, source authenticity, and proxy-config lifecycle first.
 */
import { buildPacScript } from "../src/core.js";
import { recommendedDirectHosts } from "../src/smart-routing-policy.js";

export function buildLabPac(settings, memory, context) {
  const hosts = settings.mode === "proxy" ? recommendedDirectHosts(memory, context) : [];
  // Controlled simulation snapshots expire after an hour. The caller's original
  // settings and manual lists are not changed, stored or applied.
  return buildPacScript({ ...settings,
    smartRoutingEnabled: context.enabled === true,
    smartRoutingConsent: context.consent === true,
    smartDirectRoutes: hosts.map((host) => ({ host, createdAt: context.now, expiresAt: context.now + 60 * 60 * 1000 }))
  });
}
