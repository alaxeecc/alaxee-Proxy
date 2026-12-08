/**
 * Exact comparison for experimental automatic writes and observations.
 * A short PAC fingerprint is useful for UI identification, but it is not
 * collision-resistant and is embedded in a comment that can be copied.
 * A fingerprint is not proof that the browser is running the expected script.
 *
 * Deliberately fail closed if Chrome normalizes a value in an unexpected way;
 * compatibility must be confirmed against real chrome.proxy.settings responses
 * before wiring this to the extension. This cannot prevent an external write
 * racing immediately after the check.
 */
export function exactProxyConfigEquals(actual, expected) {
  if (!actual || !expected || actual.mode !== expected.mode) return false;
  if (expected.mode === "direct") return true;
  if (expected.mode !== "pac_script") return false;
  const a = actual.pacScript;
  const b = expected.pacScript;
  return typeof a?.data === "string" && a.data.length > 0 &&
    typeof b?.data === "string" && a.data === b.data &&
    a.mandatory === true && b.mandatory === true &&
    a.url === undefined && b.url === undefined;
}
