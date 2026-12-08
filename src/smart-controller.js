/**
 * Experimental, explicitly configured loopback GET of controller metadata.
 * It sends no selection command and does not persist credentials, but the
 * controller may implement side effects even for GET. It is not wired into the
 * extension; authentication, user consent and permissions remain unresolved.
 */
export function controllerOrigin(port) {
  const value = String(port ?? "").trim();
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error("控制端口无效");
  }
  return `http://127.0.0.1:${Number(value)}`;
}

/**
 * Only expose group metadata, not subscriptions, selected node names or proxy
 * connection details. In the researched Smart core, `fixed` is an empty string
 * in automatic mode and a node name when manually pinned. A missing or unknown
 * shape is never assumed to be automatic. This does not establish health, which
 * group routes any traffic, or whether the current version behaves the same.
 */
export function extractSmartGroups(payload) {
  const proxies = payload?.proxies;
  if (!proxies || typeof proxies !== "object" || Array.isArray(proxies)) {
    throw new Error("控制接口返回的数据无效");
  }
  return Object.entries(proxies)
    .filter(([, value]) => value && typeof value === "object" && typeof value.type === "string" && value.type.toLowerCase() === "smart")
    .map(([name, value]) => ({ name, count: Array.isArray(value.all) ? value.all.length : null,
      pinState: typeof value.fixed !== "string" ? "unknown" : value.fixed.length === 0 ? "automatic" : "fixed" }));
}

/** Read without letting an untrusted loopback service allocate an unbounded body. */
async function readBounded(response, maxBytes = 2_000_000) {
  if (!response.body?.getReader) {
    // Do not call response.text(): it can buffer an unbounded malicious body.
    throw new Error("控制接口响应不支持安全读取");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        // Cancellation itself may be slow; never wait on it before rejecting.
        try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best effort */ }
        throw new Error("控制接口返回的数据过大");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/** The caller must have obtained local host permission and explicit consent. */
export async function readSmartGroups({ port, secret = "", fetchImpl = fetch, timeoutMs = 3000 }) {
  const origin = controllerOrigin(port);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error("控制接口超时时间无效");
  if (typeof secret !== "string" || secret.length > 1024 || /[\r\n]/.test(secret)) throw new Error("控制接口授权信息无效");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const headers = { Accept: "application/json" };
    if (secret) headers.Authorization = `Bearer ${secret}`;
    const response = await fetchImpl(`${origin}/proxies`, {
      method: "GET", headers, redirect: "error", credentials: "omit", cache: "no-store", signal: abort.signal
    });
    if (response.status === 401 || response.status === 403) throw new Error("控制接口需要授权");
    if (!response.ok) throw new Error("控制接口暂不可用");
    const contentLength = Number(response.headers?.get("content-length") ?? 0);
    if (contentLength > 2_000_000) throw new Error("控制接口返回的数据过大");
    const text = await readBounded(response);
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("控制接口返回的数据无效"); }
    return extractSmartGroups(data);
  } finally {
    clearTimeout(timer);
    // Stop unread bodies on HTTP errors, oversize headers and successful reads.
    abort.abort();
  }
}
