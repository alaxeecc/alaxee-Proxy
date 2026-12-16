import { mountSmartBetaPanel } from "./smart-beta-ui.js";
/**
 * State and side effects for the popup and the full settings page.
 *
 * This module owns everything that reads or writes chrome.* APIs or keeps
 * mutable state. Pure DOM work is imported from popup-render.js so the two
 * surfaces share one implementation and rendering stays independently testable.
 *
 * Both surfaces load this same module: the options page redirects to
 * src/popup.html?full=1. Both instances can be open at the same time.
 */
import {
  DEFAULT_SETTINGS,
  MAX_FAILOVER_ENDPOINTS,
  RuleLimitError,
  buildChromeProxyConfig,
  createDomainEntry,
  isOwnedProxyConfig,
  describeProxyMode,
  getPageHostname,
  inferActiveMode,
  isConfigured,
  isHostBlacklisted,
  migrateStoredSettings,
  normalizeDomainEntriesStrict,
  normalizeFailoverEndpoints,
  proxyStateForTab,
  reconcileRuleLists,
  requiresProxyEndpoint,
  smartIconState,
  validateEndpoint,
  validateProxySettings
} from "./core.js";
import {
  backupFilename,
  exportSettings,
  planImport
} from "./backup.js";
import {
  buildSyncItems,
  describeSyncStatus,
  mergeSettings,
  readSyncState,
  ruleChanges,
  settingsDiffer,
  staleChunkKeys
} from "./sync.js";
import {
  applyPastedAddress,
  clearRestorePlan,
  createUi,
  describeClearRules,
  renderConnectionFields,
  renderCurrentPage as renderCurrentPageView,
  renderCollapsedPanels as renderCollapsedPanelsView,
  renderEndpointLine,
  renderEndpointTag,
  renderFailoverList,
  renderLocalBypass,
  renderModes as renderModesView,
  renderProxyState,
  renderProxyStateError,
  renderRuleCounts,
  renderRuleTab,
  renderRules as renderRulesView,
  renderStatusPermission as renderStatusPermissionView,
  renderPortSuggestions,
  renderRestorePlan,
  renderSyncPanel,
  renderTroubleshooting,
  renderViewSwitch,
  showNotice
} from "./popup-render.js";

const fullPageMode = new URLSearchParams(window.location.search).get("full") === "1";
if (fullPageMode) {
  document.documentElement.classList.add("full-page");
  document.title = "Alaxee Proxy · 完整设置";
  const intro = document.getElementById("fullPageIntro");
  if (intro) intro.hidden = false;
  const settingsButton = document.getElementById("openSettingsButton");
  if (settingsButton) {
    settingsButton.textContent = "关闭设置";
    settingsButton.title = "关闭完整设置页，返回浏览器";
    settingsButton.setAttribute("aria-label", "关闭完整设置页");
  }
}

const ui = createUi();

let settings = { ...DEFAULT_SETTINGS, whitelist: [], blacklist: [] };
let currentHostname = null;
let currentTabUrl = "";
let currentTab = null;
let regularProxyState = null;
let currentPageProxyState = null;
let smartPageState = null, proxyReadSequence = 0;
// null means the browser's proxy value is not one this extension wrote - another
// extension, a policy, or a leftover config. The UI reports that as "unknown".
let activeMode = null;
let activeView = "overview";
let activeRuleType = "whitelist";
let ruleSearch = "";
let ruleSort = "recent";
let ruleGrouped = false;
let noticeTimer = null;

// The preview shim may deliver the first status synchronously.
mountSmartBetaPanel(document.getElementById("smartBetaMount"), chrome, () => { void readProxyState(); });

/* ------------------------------------------------------------------ */
/* Render wrappers                                                     */
/*                                                                     */
/* Rendering takes explicit inputs; these wrappers bind the current    */
/* state so the call sites below stay close to their original shape.   */
/* ------------------------------------------------------------------ */

function renderCurrentPage() {
  return renderCurrentPageView(ui, {
    currentTabUrl,
    currentHostname,
    settings,
    proxyState: currentPageProxyState, smartPageState
  });
}

function renderModes() {
  renderModesView(ui, activeMode, settings);
  renderEndpointLine(ui, settings);
  renderEndpointTag(ui, settings);
  renderFailoverList(ui, settings);
}

function renderCollapsedPanels() {
  renderCollapsedPanelsView(ui, settings);
}

function renderRules() {
  // Cheap and idempotent: keeps collapsed panels' attention state in step with the
  // settings on every render path instead of at each call site.
  renderCollapsedPanels();
  renderRulesView(ui, {
    settings,
    activeRuleType,
    search: ruleSearch,
    sort: ruleSort,
    grouped: ruleGrouped,
    matchedHost: matchedRuleHost(),
    onRemove: (host, type) => {
      void removeDomainRule(host, type).catch(reportRuleError);
    }
  });
}

/** The exact rule entry that decides the current page's route, if any. */
function matchedRuleHost() {
  if (!currentHostname) return null;
  for (const entry of [...settings.blacklist, ...settings.whitelist]) {
    if (entry.host === currentHostname) return entry.host;
  }
  return null;
}

function renderStatusPermission() {
  chrome.permissions.contains({ permissions: ["tabs"] }, (granted) => {
    renderStatusPermissionView(ui, Boolean(granted));
  });
}

function syncRuleCounts() {
  renderRuleCounts(ui, settings, activeRuleType);
}

function sendNotice(message, kind = "success", action = null) {
  noticeTimer?.();
  noticeTimer = showNotice(ui, message, kind, globalThis, action);
}

function chromeCall(target, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      target[method](...args, (result) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(result);
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function loadSettings() {
  const stored = await chromeCall(chrome.storage.local, "get", "settings");
  const { settings: migrated, changed, legacyMode } = migrateStoredSettings(stored?.settings);
  settings = migrated;

  // Write the migration back once. Without this the old mode name stays in
  // storage and every surface has to re-derive it on every read.
  if (changed) await chromeCall(chrome.storage.local, "set", { settings });

  syncEnabled = settings.syncEnabled === true;

  renderConnectionFields(ui, settings);
  renderRules();
  renderModes();
  renderSyncPanel(ui, { enabled: syncEnabled, status: null, pendingUpload: false });

  if (legacyMode === "clash") {
    sendNotice("已从旧版本升级：原来的「Clash 代理」模式现在叫「走代理服务器」，规则和行为都没有变。", "warning");
  } else if (legacyMode === "system") {
    sendNotice("「跟随系统代理」模式已移除，因为它会让域名规则静默失效。已切换为「直接连接」；如果你的规则需要走代理，请在概览页切换模式。", "warning");
  }
}

function prepareSettings(nextSettings, fromSync = false) {
  // Throws RuleLimitError instead of silently dropping entries past the cap.
  // The throw happens before any write, so a rejected edit leaves state intact.
  const whitelist = normalizeDomainEntriesStrict(nextSettings.whitelist ?? settings.whitelist);
  const blacklist = normalizeDomainEntriesStrict(nextSettings.blacklist ?? settings.blacklist);
  // `updatedAt` means "the configuration was edited", not "storage was written".
  // Toggling sync is not an edit: stamping it here made a fresh install look newer
  // than the cloud the instant the user turned sync on, and its empty rule list
  // then overwrote every other device. Only content counts.
  const next = { ...settings, ...nextSettings, whitelist, blacklist, syncEnabled };
  if (fromSync) return next;
  if (contentShape(next) === contentShape(settings)) return next;
  const updatedAt = Math.max(Date.now(), (settings.updatedAt || 0) + 1);
  return { ...next, ...ruleChanges(settings, next, updatedAt), updatedAt };
}

async function saveSettings(nextSettings, fromSync = false) {
  const epoch = syncEpoch;
  const prepared = prepareSettings(nextSettings, fromSync);
  const latest = await chromeCall(chrome.storage.local, "get", "settings");
  prepared.syncEnabled = latest?.settings?.syncEnabled === true;
  if (fromSync && (!prepared.syncEnabled || !syncActive(epoch))) return false;
  await chromeCall(chrome.storage.local, "set", { settings: prepared });
  if (fromSync && !syncActive(epoch)) return false;
  settings = prepared;
  syncRuleCounts();
  if (syncEnabled && !fromSync) scheduleUpload();
  return true;
}

function reportRuleError(error) {
  if (error instanceof RuleLimitError) {
    sendNotice(error.message, "error");
    return;
  }
  sendNotice(`操作失败：${error.message}`, "error");
}

async function getCurrentTab() {
  if (fullPageMode) {
    const sourceTabId = Number(new URLSearchParams(window.location.search).get("sourceTabId"));
    if (Number.isInteger(sourceTabId) && sourceTabId > 0) {
      try {
        const sourceTab = await chromeCall(chrome.tabs, "get", sourceTabId);
        if (sourceTab) return sourceTab;
      } catch {
        // The source tab may have closed or its URL may no longer be available.
      }
    }
  }
  const tabs = await chromeCall(chrome.tabs, "query", { active: true, lastFocusedWindow: true });
  if (fullPageMode) return tabs?.find((tab) => getPageHostname(tab?.url)) ?? tabs?.[0] ?? null;
  return tabs?.[0] ?? null;
}

async function inspectCurrentPage() {
  proxyReadSequence++;
  try {
    currentTab = await getCurrentTab();
    currentTabUrl = currentTab?.url ?? "";
    currentHostname = getPageHostname(currentTabUrl);
    smartPageState=null;
    // Until the matching profile is read, do not reuse the old page's route.
    currentPageProxyState = proxyStateForTab(currentTab, regularProxyState, null);
  } catch {
    currentTab = null;
    currentTabUrl = "";
    currentHostname = null;
    currentPageProxyState = null;
  }
  renderCurrentPage();
}

function switchView(view) {
  activeView = view === "rules" || view === "more" ? view : "overview";
  renderViewSwitch(ui, activeView);
  if (activeView === "rules") renderRules();
}

function switchRuleType(type) {
  activeRuleType = type === "blacklist" ? "blacklist" : "whitelist";
  renderRuleTab(ui, activeRuleType);
  renderRules();
}

async function readProxyState() {
  const sequence=++proxyReadSequence;
  try {
    const result = await chromeCall(chrome.proxy.settings, "get", { incognito: false });
    const beta = await chromeCall(chrome.runtime, "sendMessage", {type:"SMART_BETA_STATUS"}).catch(() => null);
    // One source of truth for the state vocabulary (core.smartIconState): the
    // toolbar icon and the header pill must never disagree about whether the
    // trial is running.
    const betaIcon = smartIconState(beta?.status);
    const betaUncertain = betaIcon !== null;
    let smartRoute=null;
    const host=currentHostname, tabId=currentTab?.id;
    if(beta?.status==='active' && host && currentTab?.incognito===false) {
      smartRoute=await chromeCall(chrome.runtime,'sendMessage',{type:'SMART_BETA_CURRENT_ROUTE',host}).catch(()=>null);
    }
    if(sequence!==proxyReadSequence)return null;
    const privateState = currentTab?.incognito === true
      ? await chromeCall(chrome.proxy.settings, "get", { incognito: true }).catch(() => null) : null;
    if(sequence!==proxyReadSequence)return null;
    smartPageState=beta?.status==='active'?{route:host===currentHostname && tabId===currentTab?.id && currentTab?.incognito===false ? smartRoute?.route : 'unknown',private:currentTab?.incognito===true}:null;
    regularProxyState = result;
    currentPageProxyState = betaUncertain ? null : proxyStateForTab(currentTab, regularProxyState, privateState);
    const level = result?.levelOfControl ?? "unknown";
    const current = result?.value ?? {};
    const label = betaIcon === "smart" ? "智能分流中" : betaUncertain ? "状态未知" : describeProxyMode(current, settings);
    activeMode = betaUncertain ? null : inferActiveMode(current, settings);
    renderModes();
    renderCurrentPage();
    renderProxyState(ui, { label, level });

    if (level === "not_controllable" || level === "controlled_by_other_extensions") {
      sendNotice("浏览器代理设置当前由其他扩展或管理策略控制，Alaxee Proxy 可能无法切换。", "error");
    }
    return { level, current };
  } catch (error) {
    if(sequence!==proxyReadSequence)return null;
    smartPageState = null;
    regularProxyState = null;
    currentPageProxyState = null;
    activeMode = null;
    renderModes();
    renderCurrentPage();
    renderProxyStateError(ui);
    sendNotice(`读取浏览器代理状态失败：${error.message}`, "error");
    return null;
  }
}

/**
 * Persists a change and applies it to the browser when that is possible.
 *
 * Two situations save without applying, and both say so instead of failing
 * silently or pretending success:
 *   - the settings now require an endpoint the user has not entered yet
 *   - the browser proxy is owned by something else, so writing would either throw
 *     or be overwritten
 */
async function commit(nextSettings, message, action = null) {
  // Applying a normal rule edit must first leave the independent beta mode.
  // Otherwise its temporary PAC looks foreign and the edit would only be saved.
  const beta = await chromeCall(chrome.runtime, "sendMessage", {type:"SMART_BETA_STATUS"});
  if (["active", "starting", "recovery-required"].includes(beta?.status)) {
    const stopped = await chromeCall(chrome.runtime, "sendMessage", {type:"SMART_BETA_STOP"});
    if (stopped?.status !== "off") throw new Error("试用未关闭，请检查代理设置。");
    await readProxyState();
  }
  const merged = { ...settings, ...nextSettings };

  if (requiresProxyEndpoint(merged) && !isConfigured(merged)) {
    await saveSettings(nextSettings);
    renderRules();
    renderCurrentPage();
    renderModes();
    sendNotice(`${message} 已保存。但还没有填写代理服务器地址，所以浏览器代理尚未改变。`, "warning", action);
    return;
  }

  if (!activeMode) {
    await saveSettings(nextSettings);
    renderRules();
    renderCurrentPage();
    renderModes();
    sendNotice(`${message} 已保存；浏览器代理由其他程序控制，因此没有覆盖它。`, "warning", action);
    return;
  }

  await applyMode(activeMode, nextSettings);
  sendNotice(`${message}。`, "success", action);
}

async function applyMode(mode, overrides = {}, fromSync = false) {
  // Normalised strictly so an over-cap edit fails before the proxy is touched.
  // Throws RuleLimitError, leaving both storage and the browser proxy unchanged.
  const next = {
    ...settings,
    ...overrides,
    mode,
    whitelist: normalizeDomainEntriesStrict(overrides.whitelist ?? settings.whitelist),
    blacklist: normalizeDomainEntriesStrict(overrides.blacklist ?? settings.blacklist)
  };

  next.failoverEndpoints = normalizeFailoverEndpoints(next);
  const prepared = prepareSettings(next, fromSync);
  const proxyConfig = buildChromeProxyConfig(prepared);

  // Only touch chrome.proxy when the configuration actually changes.
  //
  // Every write tears down every live connection the browser has: open sockets are
  // re-established through the new proxy value, and re-resolution is forced for
  // requests already in flight. Writing an identical config therefore costs a
  // visible stall on whatever page the user is loading, and does nothing.
  //
  // This runs on more paths than it looks like. commit() is called for each rule
  // added, each rule removed, each import, each sync adoption - so editing three
  // domains in a row meant three connection teardowns. Toggling the mode to the
  // one already active did the same.
  const result = await chromeCall(chrome.runtime, "sendMessage", {type:"MANUAL_PROXY_WRITE",value:proxyConfig,settings:prepared,fromSync});
  if (!result || !["applied","unchanged"].includes(result.status)) {
    throw new Error("代理设置未能确认，请检查扩展控制权。");
  }
  settings = { ...prepared, syncEnabled };
  syncRuleCounts();
  if (syncEnabled && !fromSync) scheduleUpload();
  activeMode = mode;
  renderModes();
  renderRules();
  await readProxyState();
}

/** The shape stored as the next merge base: hosts and their subdomain flag only. */
function mergeBaseShape(entries) {
  return entries.map(({ host, includeSubdomains }) => ({ host, includeSubdomains }));
}

/** Everything that is synced and edited, and nothing that is only a preference flag. */
function contentShape(value) {
  return JSON.stringify({
    mode: value.mode,
    scheme: value.scheme,
    host: value.host,
    port: value.port,
    failoverDirect: value.failoverDirect === true,
    failoverEndpoints: Array.isArray(value.failoverEndpoints)
      ? value.failoverEndpoints.map(({ scheme, host, port }) => ({ scheme, host, port }))
      : [],
    localBypass: value.localBypass !== false,
    includeSubdomains: value.includeSubdomains !== false,
    whitelist: value.whitelist.map(({ host, includeSubdomains }) => ({ host, includeSubdomains })),
    blacklist: value.blacklist.map(({ host, includeSubdomains }) => ({ host, includeSubdomains })),
    // A removal changes only the tombstone list, so it has to be part of the shape
    // or deleting a rule would never be uploaded.
    tombstones: [...(value.syncTombstones ?? [])].sort()
  });
}

const RULE_LABELS = Object.freeze({ blacklist: "代理黑名单", whitelist: "直连白名单" });

async function addDomainRule(type, host, includeSubdomains = true) {
  const normalized = createDomainEntry(host, includeSubdomains);
  const ownKey = type === "blacklist" ? "blacklist" : "whitelist";
  if (ownKey === "whitelist") {
    const parent = settings.blacklist.find(rule => rule.host !== normalized.host && isHostBlacklisted(normalized.host, [rule]));
    if (parent) {
      sendNotice(`${normalized.host} 受 ${parent.host} 的强制代理规则覆盖，未添加直连规则。请先修改上级规则。`, "warning");
      return false;
    }
  }
  // Replace on the target list and drop from the other one, then let the shared
  // invariant settle any remaining overlap.
  const lists = reconcileRuleLists({
    whitelist: ownKey === "whitelist"
      ? [...settings.whitelist.filter((entry) => entry.host !== normalized.host), normalized]
      : settings.whitelist.filter((entry) => entry.host !== normalized.host),
    blacklist: ownKey === "blacklist"
      ? [...settings.blacklist.filter((entry) => entry.host !== normalized.host), normalized]
      : settings.blacklist.filter((entry) => entry.host !== normalized.host)
  });
  const next = { whitelist: lists.whitelist, blacklist: lists.blacklist };

  // applyMode persists and applies in one pass; saving here first would have
  // written storage twice and cost a second full tab refresh.
  await commit(next, `${normalized.host} 已加入${RULE_LABELS[type === "blacklist" ? "blacklist" : "whitelist"]}`);
  renderCurrentPage();
}

async function removeDomainRule(host, type) {
  const key = type === "blacklist" ? "blacklist" : "whitelist";
  const removed = settings[key].find((entry) => entry.host === host) ?? null;
  const nextEntries = settings[key].filter((entry) => entry.host !== host);
  const restore = async () => {
    const current = settings[key].filter((entry) => entry.host !== removed.host);
    await commit({ [key]: [...current, removed] }, `${removed.host} 已恢复`);
    renderRules();
    renderCurrentPage();
  };
  const undo = removed ? { label: "撤销", run: () => void restore().catch(reportRuleError) } : null;
  await commit({ [key]: nextEntries }, `${host} 已从${RULE_LABELS[key]}移除`, undo);
  renderCurrentPage();
}

async function clearActiveRules() {
  const key = activeRuleType === "blacklist" ? "blacklist" : "whitelist";
  const removed = [...settings[key]];
  if (removed.length === 0) return;
  if (!window.confirm(describeClearRules(key, removed.length, ruleSearch))) return;
  const restore = async () => {
    const names = new Set(removed.map((entry) => entry.host));
    const current = settings[key].filter((entry) => !names.has(entry.host));
    await commit({ [key]: [...current, ...removed] }, `${RULE_LABELS[key]}已恢复 ${removed.length} 条`);
    renderRules();
    renderCurrentPage();
  };
  const undo = { label: "撤销", run: () => void restore().catch(reportRuleError) };
  await commit({ [key]: [] }, `已清空${RULE_LABELS[key]}（${removed.length} 条）`, undo);
  renderRules();
  renderCurrentPage();
}

async function addCurrentRule(type) {
  if (!currentHostname) return;
  try {
    await addDomainRule(type, currentHostname, ui.includeSubdomains.checked);
  } catch (error) {
    reportRuleError(error);
  }
}

function requestTabsPermissionAndRun(action) {
  // This callback is invoked directly from a user click. Permission is optional;
  // rule changes work even if the user denies it.
  chrome.permissions.request({ permissions: ["tabs"] }, (granted) => {
    const permissionError = chrome.runtime.lastError;
    if (permissionError) {
      void action(false);
      return;
    }
    void action(granted);
  });
}

async function addManualRule() {
  const host = ui.ruleHostInput.value.trim();
  if (!host) {
    sendNotice("请先输入域名。", "error");
    return;
  }
  try {
    if (await addDomainRule(activeRuleType, host, ui.ruleIncludeSubdomains.checked) === false) return;
    ui.ruleHostInput.value = "";
  } catch (error) {
    reportRuleError(error);
  }
}

async function connectProxy() {
  const config = { host: ui.host.value.trim(), port: ui.port.value.trim(), scheme: ui.scheme.value };
  try {
    const server = validateProxySettings(config);
    // Saving the endpoint always puts the browser in "proxy" mode: the user just
    // said "this is the server I want to use", so leaving them in "direct" would
    // make the save look like it did nothing.
    await applyMode("proxy", config);
    sendNotice(`已保存并启用 ${server.scheme}://${server.host}:${server.port}，Edge 的浏览器代理已切换为走这个地址。`, "success");
  } catch (error) {
    sendNotice(`连接设置未能应用：${error.message}`, "error");
  }
}

async function addFailoverEndpoint() {
  const candidate = {
    scheme: ui.failoverScheme.value,
    host: ui.failoverHost.value.trim(),
    port: ui.failoverPort.value.trim()
  };
  let endpoint;
  try {
    endpoint = validateEndpoint(candidate);
  } catch (error) {
    sendNotice(`备用端点无效：${error.message}`, "error");
    return;
  }
  const current = Array.isArray(settings.failoverEndpoints) ? settings.failoverEndpoints : [];
  if (current.length >= MAX_FAILOVER_ENDPOINTS) {
    sendNotice(`备用端点最多 ${MAX_FAILOVER_ENDPOINTS} 个，请先删除一个再添加。`, "error");
    return;
  }
  const key = `${endpoint.scheme}://${endpoint.host}:${endpoint.port}`;
  if (normalizeFailoverEndpoints({ ...settings, failoverEndpoints: [...current, endpoint] }).length <= current.length) {
    sendNotice(`这个备用端点已经在列表里了。`, "warning");
    return;
  }
  try {
    await commit({ failoverEndpoints: [...current, endpoint] }, `已添加备用端点 ${key}`);
    ui.failoverHost.value = "";
    ui.failoverPort.value = "";
  } catch (error) {
    sendNotice(`保存备用端点失败：${error.message}`, "error");
  }
}

async function removeFailoverEndpoint(target) {
  const current = Array.isArray(settings.failoverEndpoints) ? settings.failoverEndpoints : [];
  const key = `${target.scheme}://${target.host}:${target.port}`;
  const next = current.filter((e) => `${e.scheme}://${e.host}:${e.port}` !== key);
  if (next.length === current.length) return;
  try {
    await commit({ failoverEndpoints: next }, `已移除备用端点 ${key}`);
  } catch (error) {
    sendNotice(`移除备用端点失败：${error.message}`, "error");
  }
}

/**
 * Exports the current configuration to a downloaded file.
 *
 * object URLs rather than chrome.downloads: the extension does not request the
 * downloads permission, and an anchor click is enough for a user-initiated save.
 */
function exportBackup() {
  try {
    const blob = new Blob([JSON.stringify(exportSettings(settings), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = backupFilename();
    document.body.append(link);
    link.click();
    link.remove();
    // Revoking immediately can cancel the download in some Chromium versions.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    sendNotice(`已导出 ${countRules()} 条规则的备份文件。`, "success");
  } catch (error) {
    sendNotice(`导出失败：${error.message}`, "error");
  }
}

let pendingRestore = null;

/* ------------------------------------------------------------------ */
/* Cross-device sync                                                   */
/*                                                                     */
/* Opt-in by design: nothing is written to chrome.storage.sync until   */
/* the user turns it on. See src/sync.js for why the payload is split  */
/* and checksummed.                                                    */
/* ------------------------------------------------------------------ */

let syncEnabled = false;
let syncStatusText = null;
let syncTimer = null, reconcileTimer = null, syncEpoch = 0;

function updateSyncConsent(enabled) {
  syncEpoch++;
  syncEnabled = enabled === true;
  clearTimeout(syncTimer);
  clearTimeout(reconcileTimer);
  syncTimer = reconcileTimer = syncStatusText = null;
}

function syncActive(epoch) {
  return syncEnabled && epoch === syncEpoch;
}

// A popup and an options page can be alive together. An old timer or a
// storage read finishing after opt-out must not write or adopt cloud data.
async function stillAuthorized(epoch) {
  if (!syncActive(epoch)) return false;
  const stored = await chromeCall(chrome.storage.local, "get", "settings");
  if (!syncActive(epoch)) return false;
  if (stored?.settings?.syncEnabled !== true) {
    updateSyncConsent(false);
    renderSyncPanel(ui, {enabled:false, status:null, pendingUpload:false});
    return false;
  }
  return true;
}

function syncMessage(text) {
  syncStatusText = text;
  renderSyncPanel(ui, {enabled:syncEnabled, status:text, pendingUpload:false});
}

async function uploadIfEnabled({epoch = syncEpoch, observed = null} = {}) {
  if (!syncActive(epoch)) return false;
  const snapshot = settings;
  try {
    if (!await stillAuthorized(epoch)) return false;
    const area = await chromeCall(chrome.storage.sync, "get", null);
    if (!await stillAuthorized(epoch) || settingsDiffer(settings, snapshot)) return false;
    const existing = readSyncState(area);
    if (observed && (observed.ok !== existing.ok || (observed.ok && observed.meta.generation !== existing.meta.generation))) {
      scheduleReconcile();
      return false;
    }
    if (existing.ok && !isConfigured(snapshot) && isConfigured(existing.settings)) {
      syncMessage("本机未配置代理地址，未覆盖已同步的地址。请先填写或重新同步。");
      return false;
    }
    const generation = Date.now().toString(36) + crypto.randomUUID().slice(0, 8);
    const {items} = buildSyncItems(snapshot, {generation, deviceId:chrome.runtime.id.slice(0,8)});
    const stale = staleChunkKeys(area, generation);
    await chromeCall(chrome.storage.sync, "set", items);
    if (!await stillAuthorized(epoch)) return false;
    if (stale.length) await chromeCall(chrome.storage.sync, "remove", stale);
    if (!syncActive(epoch) || settingsDiffer(settings, snapshot)) return false;
    syncMessage(`已上传：${snapshot.whitelist.length + snapshot.blacklist.length} 条规则通过浏览器账号同步。`);
    return true;
  } catch (error) {
    if (syncActive(epoch)) {
      syncMessage(`上传失败：${error.message}。本机设置不受影响。`);
      sendNotice(syncStatusText, "error");
    }
    return false;
  }
}

function scheduleReconcile() {
  if (!syncEnabled) return;
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null;
    void reconcileSync();
  }, 1200);
}

function scheduleUpload() {
  if (!syncEnabled) return;
  renderSyncPanel(ui, {enabled:true,pendingUpload:true});
  clearTimeout(syncTimer);
  // Read before uploading: a peer may have edited the rules during debounce.
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void reconcileSync();
  }, 900);
}

async function reconcileSync() {
  const epoch = syncEpoch;
  try {
    if (!await stillAuthorized(epoch)) return;
    const area = await chromeCall(chrome.storage.sync, "get", null);
    if (!await stillAuthorized(epoch)) return;
    const cloud = readSyncState(area);
    if (!cloud.ok) {
      syncMessage(describeSyncStatus(cloud));
      if (cloud.reason === "empty" && (settings.updatedAt || isConfigured(settings))) {
        await uploadIfEnabled({epoch, observed:cloud});
      }
      return;
    }
    if (!settingsDiffer(cloud.settings, settings)) {
      syncMessage(`本机与同步数据一致（最后更新 ${new Date(cloud.meta.updatedAt).toLocaleString()}）。`);
      return;
    }
    const merged = mergeSettings({base:cloud.base, mine:settings, theirs:cloud.settings});
    const localChanged = settingsDiffer(merged, settings);
    const cloudChanged = settingsDiffer(merged, cloud.settings);
    if (localChanged) {
      const settled = reconcileRuleLists({
        whitelist:normalizeDomainEntriesStrict(merged.whitelist),
        blacklist:normalizeDomainEntriesStrict(merged.blacklist)
      });
      const adopted = {
        ...settings, ...merged, ...settled,
        syncBase: {
          whitelist:mergeBaseShape(cloud.settings.whitelist),
          blacklist:mergeBaseShape(cloud.settings.blacklist)
        }
      };
      if (activeMode && !(requiresProxyEndpoint(adopted) && !isConfigured(adopted))) {
        await applyMode(adopted.mode, adopted, true);
      } else if (!await saveSettings(adopted, true)) return;
      if (!syncActive(epoch)) return;
      renderConnectionFields(ui, settings);
      renderModes();
      renderRules();
      renderCurrentPage();
    }
    const total = settings.whitelist.length + settings.blacklist.length;
    if (cloudChanged) {
      if (!await uploadIfEnabled({epoch, observed:cloud}) || !syncActive(epoch)) return;
      syncMessage(`已合并并上传：本机 ${total} 条规则。`);
    } else {
      syncMessage(`已从其他设备同步：本机现共 ${total} 条规则。`);
    }
  } catch (error) {
    if (syncActive(epoch)) syncMessage(`同步失败：${error.message}。请检查设置后重试。`);
  }
}

async function setSyncEnabled(enabled) {
  const prior = syncEnabled;
  // Disarm work immediately; enabling must first persist this explicit choice.
  updateSyncConsent(false);
  try {
    const stored = await chromeCall(chrome.storage.local, "get", "settings");
    const next = {...(stored?.settings ?? settings), syncEnabled:enabled === true};
    await chromeCall(chrome.storage.local, "set", {settings:next});
    settings = migrateStoredSettings(next).settings;
    updateSyncConsent(settings.syncEnabled);
  } catch (error) {
    updateSyncConsent(prior);
    renderSyncPanel(ui, {enabled:prior, status:null, pendingUpload:false});
    throw error;
  }
  if (!syncEnabled) {
    syncMessage(null);
    sendNotice("已关闭跨设备同步。之前同步的数据仍留在浏览器账号里；本机设置不受影响。", "warning");
    return;
  }
  syncMessage("正在检查同步数据…");
  sendNotice("已开启跨设备同步。只同步设置和域名规则，不同步浏览数据。", "success");
  await reconcileSync();
}

/** Reads the chosen file and previews what importing it would do. Never applies. */
async function previewRestore(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const result = planImport(text, { normalize: normalizeDomainEntriesStrict });
    if (!result.ok) {
      pendingRestore = null;
      clearRestorePlan(ui);
      sendNotice(result.error, "error");
      return;
    }
    pendingRestore = result.plan;
    renderRestorePlan(ui, result.plan);
    sendNotice("已读取备份文件，确认下面的内容后才会替换当前设置。", "warning");
  } catch (error) {
    pendingRestore = null;
    clearRestorePlan(ui);
    sendNotice(`读取文件失败：${error.message}`, "error");
  }
}

async function applyRestore() {
  if (!pendingRestore) return;
  const plan = pendingRestore;
  pendingRestore = null;
  clearRestorePlan(ui);
  try {
    // The endpoint may be absent from an older file. Saving it as-is is correct:
    // the UI already reports "未配置" and refuses to pretend the proxy is applied.
    if (requiresProxyEndpoint(plan.settings) && !isConfigured(plan.settings)) {
      await saveSettings(plan.settings);
      renderConnectionFields(ui, settings);
      renderModes();
      renderRules();
      renderCurrentPage();
      sendNotice("备份已恢复，但文件里没有代理地址或端口，请自己填一下才会生效。", "warning");
      return;
    }
    await applyMode(plan.settings.mode, plan.settings);
    renderConnectionFields(ui, settings);
    sendNotice(`备份已恢复：白名单 ${plan.counts.whitelist} 条、黑名单 ${plan.counts.blacklist} 条。`, "success");
  } catch (error) {
    reportRuleError(error);
  }
}

async function toggleLocalBypass() {
  const enabled = ui.localBypassToggle.checked;
  renderLocalBypass(ui, enabled);
  try {
    await commit({ localBypass: enabled }, enabled ? "本机地址直连已开启" : "本机地址直连已关闭");
  } catch (error) {
    renderLocalBypass(ui, !enabled);
    reportRuleError(error);
  }
}

async function initialize() {
  startWatchingOtherSurface();
  try {
    await loadSettings();
    switchRuleType("whitelist");
    renderStatusPermission();
    renderModes();
    await inspectCurrentPage();
    await readProxyState();
    switchView(activeView);
    if (syncEnabled) await reconcileSync();
  } catch (error) {
    sendNotice(`插件初始化失败：${error.message}`, "error");
  }

  document.querySelectorAll("[data-mode]").forEach((button) => {
    button.addEventListener("click", async () => {
      const mode = button.dataset.mode;
      try {
        // Selecting "走代理服务器" before an address exists is a save, not a
        // failure: record the intent, say plainly that nothing was applied, and
        // let the user fill the address in. Throwing here would report an error
        // for an action the user is entitled to take at any point.
        if (mode === "proxy" && !isConfigured(settings)) {
          await saveSettings({ mode });
          renderModes();
          sendNotice("已选择走代理服务器。填好下方地址和端口并保存后才会真正生效。", "warning");
          return;
        }
        await applyMode(mode);
        sendNotice(
          mode === "proxy"
            ? "已切换为走代理服务器。"
            : "已切换为浏览器全局直连（黑名单仍强制走代理）。",
          "success"
        );
      } catch (error) {
        sendNotice(`切换失败：${error.message}`, "error");
      }
    });
  });

  ui.viewButtons.forEach((button) => {
    button.addEventListener("click", () => {
      if (button.dataset.view === activeView) return;
      switchView(button.dataset.view);
      // A previously scrolled view must not leave the new view halfway down.
      document.querySelector(".app-shell").scrollTop = 0;
      if (document.documentElement.classList.contains("full-page")) window.scrollTo(0, 0);
    });
  });
  ui.whitelistTab.addEventListener("click", () => switchRuleType("whitelist"));
  ui.blacklistTab.addEventListener("click", () => switchRuleType("blacklist"));
  ui.ruleForm.addEventListener("submit", (event) => {
    event.preventDefault();
    requestTabsPermissionAndRun(() => addManualRule());
  });
  ui.ruleSearch.addEventListener("input", () => {
    ruleSearch = ui.ruleSearch.value;
    renderRules();
  });
  ui.ruleSort.addEventListener("change", () => {
    ruleSort = ui.ruleSort.value === "name" ? "name" : "recent";
    renderRules();
  });
  ui.ruleGroup.addEventListener("change", () => {
    ruleGrouped = ui.ruleGroup.checked;
    // A grouping preference is a view choice, so it is deliberately not persisted:
    // it must never look like an edit that would advance updatedAt and trigger an
    // upload to other devices.
    renderRules();
  });
  ui.clearRules.addEventListener("click", () => {
    void clearActiveRules().catch(reportRuleError);
  });
  ui.localBypassToggle.addEventListener("change", () => {
    void toggleLocalBypass();
  });

  // The add form is folded away on this view; keeping focus in the host field when it
  // opens is what makes the extra click worth it.
  ui.toggleAddRule.addEventListener("click", () => {
    const open = ui.ruleAddArea.hidden;
    ui.ruleAddArea.hidden = !open;
    ui.toggleAddRule.setAttribute("aria-expanded", String(open));
    ui.toggleAddRule.textContent = open ? "收起" : "＋ 添加";
    if (open) ui.ruleHostInput.focus();
  });

  ui.statusPermissionButton.addEventListener("click", () => {
    chrome.permissions.request({ permissions: ["tabs"] }, (granted) => {
      if (!granted) {
        sendNotice("未授予标签页权限。域名规则仍可用，但工具栏无法逐网页更新图标。", "warning");
        renderStatusPermission();
        return;
      }
      renderStatusPermission();
      chrome.runtime.sendMessage({ type: "SYNC_ALL_TABS" }, (response) => {
        if (chrome.runtime.lastError || !response?.ok) {
          sendNotice("权限已启用，但标签页图标同步失败；请重新打开面板重试。", "error");
          return;
        }
        sendNotice("已启用逐网页状态图标。", "success");
      });
    });
  });

  ui.saveConnect.addEventListener("click", () => {
    void connectProxy();
  });
  ui.failoverDirect.addEventListener("change", () => {
    void commit({ failoverDirect: ui.failoverDirect.checked }, "直连设置已更新")
      .catch((error) => { renderModes(); sendNotice(`保存失败：${error.message}`, "error"); });
  });
  ui.addFailover.addEventListener("click", () => {
    void addFailoverEndpoint();
  });
  ui.failoverList.addEventListener("click", (event) => {
    const button = event.target.closest(".failover-remove");
    if (!button) return;
    void removeFailoverEndpoint({
      scheme: button.dataset.scheme,
      host: button.dataset.host,
      port: button.dataset.port
    });
  });
  ui.pasteAddressButton.addEventListener("click", () => {
    applyPastedAddress(ui, ui.pasteAddress.value);
  });
  ui.pasteAddress.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    applyPastedAddress(ui, ui.pasteAddress.value);
  });
  renderPortSuggestions(ui, (port, hint) => {
    ui.port.value = port;
    if (!ui.host.value.trim()) ui.host.value = "127.0.0.1";
    ui.pasteAddressHint.hidden = false;
    ui.pasteAddressHint.className = "microcopy";
    ui.pasteAddressHint.textContent = `${port}：${hint}。这只是常见默认值，请对照你的代理软件确认后再保存。`;
  });
  renderTroubleshooting(ui);
  ui.syncEnable.addEventListener("click", () => {
    void setSyncEnabled(true).catch((error) => sendNotice(`开启同步失败：${error.message}`, "error"));
  });
  ui.syncDisable.addEventListener("click", () => {
    void setSyncEnabled(false).catch((error) => sendNotice(`关闭同步失败：${error.message}`, "error"));
  });
  ui.syncNow.addEventListener("click", () => {
    // Explicit user action: upload even if the shapes look equal, because the user
    // may be repairing a sync area they cleared or corrupted.
    void uploadIfEnabled();
  });
  ui.exportBackup.addEventListener("click", exportBackup);
  ui.importBackup.addEventListener("click", () => ui.importBackupFile.click());
  ui.importBackupFile.addEventListener("change", () => {
    void previewRestore(ui.importBackupFile.files?.[0]);
  });
  ui.confirmRestore.addEventListener("click", () => {
    void applyRestore();
  });
  ui.cancelRestore.addEventListener("click", () => {
    pendingRestore = null;
    clearRestorePlan(ui);
  });
  ui.openSettings.addEventListener("click", async () => {
    try {
      if (fullPageMode) {
        const currentTab = await chromeCall(chrome.tabs, "getCurrent");
        if (currentTab?.id != null) await chromeCall(chrome.tabs, "remove", currentTab.id);
        else window.close();
        return;
      }
      const currentTab = await getCurrentTab();
      const params = new URLSearchParams({ full: "1" });
      if (currentTab?.id != null) params.set("sourceTabId", String(currentTab.id));
      await chromeCall(chrome.tabs, "create", {
        url: chrome.runtime.getURL(`src/popup.html?${params.toString()}`)
      });
    } catch (error) {
      sendNotice(`无法打开完整设置：${error.message}`, "error");
    }
  });
  ui.addCurrentDirect.addEventListener("click", () => {
    requestTabsPermissionAndRun(() => addCurrentRule("whitelist"));
  });
  ui.addCurrentProxy.addEventListener("click", () => {
    requestTabsPermissionAndRun(() => addCurrentRule("blacklist"));
  });
  ui.removeCurrentRule.addEventListener("click", async () => {
    if (!currentHostname) return;
    try {
      if (settings.blacklist.some((entry) => entry.host === currentHostname)) {
        await removeDomainRule(currentHostname, "blacklist");
      }
      if (settings.whitelist.some((entry) => entry.host === currentHostname)) {
        await removeDomainRule(currentHostname, "whitelist");
      }
    } catch (error) {
      reportRuleError(error);
    }
  });
  ui.includeSubdomains.addEventListener("change", () => {
    void saveSettings({ includeSubdomains: ui.includeSubdomains.checked })
      .catch((error) => sendNotice(`保存选项失败：${error.message}`, "error"));
  });

  chrome.proxy.settings.onChange.addListener(() => { void readProxyState(); });
}

/**
 * Keeps this surface in sync when the other one writes settings.
 *
 * Both the toolbar popup and the full settings page can be open at once, and they
 * share one settings record. Without this, an edit on one surface left the other
 * showing stale rules and a stale current-site route until it was reopened.
 *
 * The listener only re-reads and re-renders. It never writes, so there is no
 * feedback loop between the two surfaces.
 */
function startWatchingOtherSurface() {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    // Coalesce chunk-level notifications before reading and merging.
    if (areaName === "sync") {
      if (syncEnabled) scheduleReconcile();
      return;
    }
    if (areaName !== "local" || !changes.settings) return;
    let migrated;
    try {
      migrated = migrateStoredSettings(changes.settings.newValue).settings;
      normalizeDomainEntriesStrict(migrated.whitelist);
      normalizeDomainEntriesStrict(migrated.blacklist);
    } catch {
      // Another surface persisted something invalid; leave the UI as it is rather
      // than rendering a half-applied state.
      return;
    }
    settings = migrated;
    if (syncEnabled !== migrated.syncEnabled) {
      updateSyncConsent(migrated.syncEnabled);
      renderSyncPanel(ui, {enabled:syncEnabled, status:null, pendingUpload:false});
    }
    renderModes();
    renderConnectionFields(ui, settings);
    renderRules();
    renderCurrentPage();
  });
}

// PAC decisions can expire without a proxy-settings event. Refresh while the
// surface is open; each result is guarded against out-of-order tab/status reads.
const smartRouteRefresh=setInterval(()=>{if(smartPageState)void readProxyState();},5000);
window.addEventListener('pagehide',()=>clearInterval(smartRouteRefresh),{once:true});

// The service worker coalesces proxy and storage events into one refresh shortly
// after they arrive. When the popup closes right after an edit, ask for an
// immediate sync so the toolbar icon never stays on the previous state.
window.addEventListener("pagehide", () => {
  try {
    chrome.runtime.sendMessage({ type: "SYNC_ALL_TABS" });
  } catch {
    // The worker may already be idle; the coalesced refresh still covers it.
  }
});

initialize();
