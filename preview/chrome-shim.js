/**
 * Development-only stand-in for the chrome.* APIs the popup uses.
 *
 * The popup cannot be opened as a plain file:// page because it is an extension
 * page, so design review used to require loading the unpacked extension in Edge.
 * This shim makes src/popup.html renderable in an ordinary tab, which is how the
 * preview server (scripts/preview-server.mjs) lets the layout and all UI states be
 * checked without a browser extension host.
 *
 * It is NOT shipped: scripts/runtime-files.mjs derives the package contents from
 * manifest.json, and nothing in the extension references this file.
 */
(() => {
  const SETTINGS_KEY = "settings";
  const listeners = [];
  const syncListeners = [];
  let store = {};

  // Simulation knobs, overridable from the preview page's query string.
  const params = new URLSearchParams(location.search);
  // ?sync=1 seeds an enabled sync record so the sync panel can be reviewed without
  // clicking through the privacy block every time; ?rules=N fills the rule list so
  // long-list behaviour (scrolling, grouping, search) can be seen.
  const seedSmart = params.get("smartPreview") === "1"; // Simulated status; never runs a test.
  const seedSync = params.get("sync") === "1";
  const seedRules = Number(params.get("rules") ?? 0);
  const initialSettings = params.get("settings")
    ? JSON.parse(decodeURIComponent(params.get("settings")))
    : {
        mode: "proxy",
        host: "127.0.0.1",
        port: "7890",
        scheme: "socks5",
        includeSubdomains: true,
        localBypass: true,
        whitelist: [{ host: "github.com", includeSubdomains: true }],
        blacklist: [{ host: "ads.example.com", includeSubdomains: false }]
      };
  if (seedSync) initialSettings.syncEnabled = true;
  if (seedRules > 0) {
    const hosts = [
      "github.com", "gitlab.com", "stackoverflow.com", "npmjs.com", "developer.mozilla.org",
      "docs.python.org", "news.ycombinator.com", "arxiv.org", "wikipedia.org", "youtube.com",
      "figma.com", "notion.so", "slack.com", "linear.app", "vercel.com",
      "cloudflare.com", "aws.amazon.com", "azure.microsoft.com", "react.dev", "vitejs.dev"
    ];
    initialSettings.whitelist = Array.from({ length: Math.min(seedRules, 60) }, (_, i) => {
      const base = hosts[i % hosts.length];
      const label = i < hosts.length ? base : `${base.split(".")[0]}${Math.floor(i / hosts.length)}.${base.split(".").slice(1).join(".")}`;
      return { host: label, includeSubdomains: i % 3 !== 0, updatedAt: Date.now() - i * 60000 };
    });
    initialSettings.blacklist = [
      { host: "ads.example.com", includeSubdomains: false, updatedAt: Date.now() },
      { host: "tracker.example.net", includeSubdomains: true, updatedAt: Date.now() }
    ];
  }
  store[SETTINGS_KEY] = initialSettings;

  // Built from the real generator below, so the previewed state is one the
  // extension would actually produce (fingerprint included) rather than a stub
  // the UI would correctly report as foreign.
  // Relative to the popup document, so the same path resolves both when served over
  // HTTP and when the shim is loaded from disk by a Node smoke test.
  const coreModule = import(new URL("../src/core.js", document.baseURI).href).catch(() => null);
  let proxyValue = null;
  // The placeholder is a *fallback*, never cached. It is returned while the real
  // core module is still loading, and caching it meant the popup read "initialising"
  // once - before the module resolved - and kept reporting an unknown route for the
  // rest of the session. Only a value built from core is stored.
  const placeholder = () => {
    try {
      return store[SETTINGS_KEY]
        ? { mode: "pac_script", pacScript: { data: "/* initialising */" } }
        : { mode: "direct" };
    } catch {
      return { mode: "direct" };
    }
  };
  const proxyValueNow = () => proxyValue ?? placeholder();
  let levelOfControl = params.get("control") ?? "controlled_by_this_extension";
  let tabUrl = params.get("tab") ?? "https://github.com/alaxeecc/Alaxee-proxy";

  const callbackify = (fn) => (...args) => {
    const callback = typeof args.at(-1) === "function" ? args.pop() : null;
    queueMicrotask(() => {
      const result = fn(...args);
      if (callback) callback(result);
    });
  };

  // Once the real core module is available, seed the simulated browser value with
  // a genuine PAC for the seeded settings.
  coreModule.then((core) => {
    if (!core) return;
    try {
      proxyValue = core.buildChromeProxyConfig(store[SETTINGS_KEY]);
    } catch {
      proxyValue = { mode: "direct" };
    }
  });

  const fireChanged = (changes) => {
    for (const listener of listeners) listener(changes, "local");
  };

  const proxyModes = {
    // Mirrors the real API closely enough for the UI: the extension's own value is
    // reported as owned by this extension, anything else as a foreign config.
    get: callbackify(() => ({ levelOfControl, value: structuredClone(proxyValueNow()) })),
    set: callbackify(({ value }) => {
      proxyValue = structuredClone(value);
      levelOfControl = "controlled_by_this_extension";
      queueMicrotask(() => proxyChangeListeners.forEach((listener) => listener({ levelOfControl, value: proxyValue })));
      return undefined;
    })
  };
  const proxyChangeListeners = [];

  globalThis.chrome = {
    runtime: {
      id: "preview",
      lastError: undefined,
      getURL: (path) => `/${path}`,
      sendMessage: (message, callback) => {
        if (message?.type === "MANUAL_PROXY_WRITE") {
          proxyModes.set({value:message.value}, () => callback?.({status:"applied"}));
        } else if (message?.type === "SMART_BETA_STATUS" && seedSmart) callback?.({
          status:"active", proxyFailureTrialConsent:false,
          progress:{domains:14,proxySamples:3,directSamples:0,trials:0,decisions:0,cooldowns:6,stuckDomains:5,resources:{failingDomains:2,slowDomains:1},
            comparisonGroups:{total:0,directLower:0,proxyLower:0,similar:0}},
          diagnostics:{proxySuccess:870,proxyFailure:314,directSuccess:9,directFailure:18,
            excludedCache:3291,excludedHttp:27,excludedSize:1608,excludedOther:108}
        });
        else if (message?.type === "SMART_BETA_CURRENT_ROUTE" && seedSmart) callback?.({route:"proxy"});
        else if (message?.type === "SMART_BETA_STATUS" || message?.type === "SMART_BETA_STOP") callback?.({status:"off"});
        else if (message?.type === "SMART_BETA_REQUEST_START" || message?.type === "SMART_BETA_START") callback?.({status:"permission-required"});
        else callback?.({ok:true});
      },
      onMessage: { addListener() {} },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} }
    },
    storage: {
      local: {
        get: callbackify((keys) => {
          if (keys == null) return structuredClone(store);
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) if (key in store) out[key] = structuredClone(store[key]);
          return out;
        }),
        set: callbackify((items) => {
          const changes = {};
          for (const [key, value] of Object.entries(items)) {
            changes[key] = { oldValue: store[key], newValue: structuredClone(value) };
            store[key] = structuredClone(value);
          }
          queueMicrotask(() => fireChanged(changes));
          return undefined;
        })
      },
      onChanged: {
        addListener: (listener) => {
          listeners.push(listener);
          syncListeners.push(listener);
        }
      }
    },
    proxy: {
      settings: {
        get: proxyModes.get,
        set: proxyModes.set,
        onChange: { addListener: (listener) => proxyChangeListeners.push(listener) }
      }
    },
    sync: {
      // Backed by localStorage so two preview tabs on this machine share one sync
      // area, which is enough to exercise the reconcile path end to end.
      get: callbackify((keys) => {
        const all = JSON.parse(localStorage.getItem("preview.sync") ?? "{}");
        if (keys == null) return all;
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (key in all) out[key] = all[key];
        return out;
      }),
      set: callbackify((items) => {
        const all = JSON.parse(localStorage.getItem("preview.sync") ?? "{}");
        Object.assign(all, items);
        localStorage.setItem("preview.sync", JSON.stringify(all));
        queueMicrotask(() => syncListeners.forEach((listener) => listener({}, "sync")));
        return undefined;
      }),
      remove: callbackify((keys) => {
        const all = JSON.parse(localStorage.getItem("preview.sync") ?? "{}");
        for (const key of Array.isArray(keys) ? keys : [keys]) delete all[key];
        localStorage.setItem("preview.sync", JSON.stringify(all));
        return undefined;
      })
    },
    permissions: {
      contains: callbackify((request) => (request.permissions ?? []).every((p) => p === "tabs") && params.get("tabs") === "1"),
      request: callbackify(() => true),
      remove: callbackify(() => true),
      onAdded: { addListener() {} },
      onRemoved: { addListener() {} }
    },
    action: {
      setIcon: callbackify(() => undefined),
      setTitle: callbackify(() => undefined)
    },
    tabs: {
      query: callbackify(() => [{ id: 1, url: tabUrl, title: "Preview", incognito: false }]),
      get: callbackify((id) => ({ id, url: tabUrl, incognito: false })),
      getCurrent: callbackify(() => ({ id: 1, url: tabUrl, incognito: false })),
      create: callbackify(() => ({ id: 2 })),
      remove: callbackify(() => undefined),
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} }
    }
  };

  // Exposed so the preview page can switch simulated situations without a reload.
  globalThis.__preview = {
    setTab(url) {
      tabUrl = url;
      location.reload();
    },
    reset() {
      localStorage.clear();
      location.reload();
    }
  };
})();
