# Manual verification checklist

The automated Node tests cover pure validation, proxy-rule generation, and the actual behaviour of the generated PAC script. They do not emulate the Edge extension runtime and cannot prove that a proxy process is listening on the configured port. Complete this checklist on the target Windows + Edge setup before relying on the extension daily.

## Fast loop while changing UI

Two layers, in order of how often they should be used:

1. **`npm run preview`, then open `/lab`** - several popup states side by side,
   live-reloading whenever `src/`, `preview/` or `icons/` changes. This is the real
   `popup.html`, real stylesheet and real controller with `chrome.*` stubbed. Use it
   for anything visual.
1b. **`npm run compare`** - puts the working tree next to a chosen commit, from two
   path prefixes on one port. Use it when the question is "is this actually better"
   rather than "does this work"; a side-by-side or overlay answers that without
   anyone having to describe the difference.

2. **Reload the unpacked extension** - only needed when the change touches
   `background.js`, or when what you are verifying is actual browser proxy behaviour
   (`chrome.proxy`, PAC taking effect, toolbar icons per tab). In `edge://extensions`,
   press Reload on the Alaxee Proxy card. Do not remove and re-add the extension.

`scripts/update-unpacked.sh` pulls the branch and prints what changed; it refuses to
run with a dirty working tree rather than stashing silently.

## What the automated tests do and do not prove

Automated coverage:

- `tests/pac.test.js` **executes** the generated `FindProxyForURL` rather than pattern-matching its source. This covers whitelist/blacklist routing, blacklist priority, DNS label boundaries, IPv4 and IPv6 literals, and hostname-injection resistance.
- `tests/core.test.js` covers hostname validation, proxy endpoint validation, route inference, settings migration and the "no endpoint configured" rules.
- `tests/render.test.js` covers route copy, the rule list's search/sort/match badge, and the unconfigured-endpoint and local-bypass states.
- `tests/package.test.js` derives the runtime file closure from `manifest.json`, asserts every reference resolves, and compares the built ZIP against that closure.

Not covered, and therefore still requires manual checks below: the real Chromium proxy stack, service-worker lifecycle, per-tab icon behaviour, and whether the configured listener is actually reachable.

`node scripts/preview-server.mjs` renders the popup in an ordinary tab with a `chrome.*` shim. It is for layout and copy review only; it proves nothing about the real proxy stack.

## First install

- [ ] Load the unpacked project from `edge://extensions` with Developer mode enabled.
- [ ] Confirm Edge accepts the Manifest V3 extension without manifest or service-worker errors.
- [ ] Confirm required permissions are proxy control, local storage, and access to the active tab. Optional tabs and smart-beta webRequest/all-URLs permissions must not be granted or requested until their respective user actions.
- [ ] Open the popup and verify the displayed mode matches Edge's actual proxy mode.
- [ ] Confirm the popup has one vertical scrollbar only (the main panel scroll container).
- [ ] Open Settings, click “返回浏览器”, confirm the Settings tab closes, then reopen the quick panel from the Edge toolbar icon.

## Endpoint

- [ ] On a fresh profile, confirm the address and port fields are empty and the endpoint line says the address is missing.
- [ ] Confirm **走代理服务器** will not apply until an address and port are entered.
- [ ] Enter the listener address and port of whatever proxy is running (Clash/mihomo Mixed port, sing-box, v2ray, `ssh -D`, corporate HTTP proxy).
- [ ] Choose HTTP for an HTTP listener; choose SOCKS5 for a SOCKS listener.
- [ ] Select **保存并启用代理** and verify an ordinary destination loads.
- [ ] Verify the proxy program's own routing (its rule mode, selected node, rule set) still decides how proxied domains are handled - the extension has no visibility into that.
- [ ] Stop the proxy program and verify the extension does not claim to have performed a health check; the browser may show connection errors until the listener returns.

## Direct whitelist

- [ ] On an HTTPS site, add the current domain with subdomains enabled.
- [ ] Verify the apex domain and one subdomain bypass the browser proxy.
- [ ] Verify a similar but unrelated hostname does not match (for example, `notexample.com`).
- [ ] Remove the entry and confirm the site returns to the proxy route.
- [ ] Add an exact-host-only entry and confirm a subdomain is not covered.
- [ ] Search the list for a substring and confirm filtering does not change the stored rules.
- [ ] Switch the sort to **按域名** and confirm the list reorders while the applied rules (and the status pill) stay unchanged.
- [ ] Open a site that matches a rule and confirm it carries the **当前网站命中** badge.
- [ ] Restart Edge and confirm settings and whitelist persist.

## Local addresses

- [ ] With a proxy configured, open `http://localhost:<port>` on a local dev server and confirm it loads (it must bypass the proxy).
- [ ] Repeat for `http://127.0.0.1:<port>`, an IPv6 literal (`http://[::1]:<port>`) and a `*.local` name.
- [ ] Confirm a LAN address such as `192.168.1.1` still follows the default route, then add it to the direct whitelist and confirm it becomes direct.
- [ ] Turn **本机地址始终直连** off and confirm the warning appears and localhost now goes to the proxy; turn it back on.

## Modes and conflicts

- [ ] Switch to **直接连接** and verify Edge no longer uses its browser proxy.
- [ ] Switch back to **走代理服务器** and verify the saved endpoint and rules are restored.
- [ ] Confirm there is no third mode: "跟随系统代理" was removed because it made both rule lists inert.
- [ ] Test with other proxy extensions disabled, then enabled, and confirm the UI reports control conflicts clearly.
- [ ] If the proxy program uses TUN or another system-wide capture mode, separately verify its behavior; browser bypass alone does not guarantee OS-level bypass, and switching the extension's mode may have no visible effect at all.


## Upgrade from 0.1.x

- [ ] Install 0.1.3 (or any 0.1.x build), set a mode, then upgrade in place to 0.2.0.
- [ ] Confirm the stored `mode: "clash"` becomes **走代理服务器** with an upgrade notice, and the rules are unchanged.
- [ ] Confirm a stored `mode: "system"` becomes **直接连接** with a notice explaining why the mode is gone.
- [ ] Confirm the toolbar icons switch to the new `proxy` artwork.

## Cross-device sync (opt-in)

- [ ] Confirm sync is off after a fresh install, and that the privacy block is shown.
- [ ] Confirm nothing is written to sync storage before the switch is turned on (`chrome.storage.sync.get(null)` in a service-worker console returns nothing under `alaxee.sync.`).
- [ ] Turn sync on and confirm the status line reports how many rules were uploaded.
- [ ] On a second device signed into the same Microsoft account, install the extension, turn sync on, and confirm the rules arrive and the proxy is applied.
- [ ] Edit a rule on device A, wait a few seconds, open device B, and confirm it adopts the change without needing a restart.
- [ ] Confirm device B does not immediately re-upload (the status line should say it matches, not that it uploaded).
- [ ] Turn sync off on one device and confirm further edits stay local.
- [ ] If sync is disabled by browser policy, confirm the failure is reported rather than silent.

## Package entry-point regression test

`npm run check` syntax-checks every shipped script and then runs `scripts/runtime-files.mjs`, which walks forward from `manifest.json` and fails on any reference it cannot resolve. `npm test` additionally builds the ZIP and compares its contents against that derived closure, so a package that is quietly missing a module cannot pass CI.

## Smart routing beta (explicit opt-in)

- [ ] Confirm the beta defaults off, explains that regular rules are ignored and that direct trials may affect InPrivate and other same-domain requests, including POST.
- [ ] Declining optional webRequest or all-URLs permission must leave the beta off. After granting, check the local sample counter; a zero count is not proof of safety. In tested Edge, first optional grant can produce no events until Edge is fully restarted and the beta enabled again.
- [ ] Only in an isolated profile with disposable, controlled local fixtures, confirm default proxy, bounded direct trials, stop/recovery, and manual changes while beta is enabled. Check browser proxy control independently; do not infer the actual path solely from toolbar icons, PAC, sample count or page load.
- [ ] Test permission removal and background suspension without sensitive traffic; recovery is best-effort and read/write is not atomic. Never use payment, authentication or other non-idempotent real traffic for a trial.
- [ ] The beta ignores normal whitelist/blacklist and can affect InPrivate even if the extension cannot observe it. Browser DIRECT does not prove bypass of VPN/TUN. Do not treat it as a privacy or leak-prevention feature.
- [ ] Open a host that only loads directly (e.g. an intranet name the proxy cannot reach) while the beta runs: its pages time out as documented and the progress panel reports a non-zero stuck-domain count with the manual-comparison hint. The manual comparison must suggest direct for that URL, and applying the suggestion must restore loading. Never expect the trial to switch such a host to direct on its own.
- [ ] Enable the explicit risk option "代理失败时允许直连试验" (in 权限与数据管理) while that stuck host is open: after its proxy failures accumulate and direct trials run, the page loads during trial windows and the trial settles into a measured direct decision. Turn the option off again and confirm no route changes by itself; with it off, a fresh stuck host must never start a direct trial. Check the disclosure wording covers the global-proxy-failure case.

### Session snapshot and worker-restart resume

- [ ] With the beta running, force the service worker to stop (or wait for suspension), then wake it: the panel must show that the trial resumed automatically and kept its session progress; the smart configuration must be reapplied. The first request is not guaranteed to wait for recovery.
- [ ] Stop the trial, then wake the worker again: it must stay off. Stopping, manual proxy writes and settings changes must never be revived by an old snapshot.
- [ ] Revoke the observation permission while the trial runs, then wake the worker: it must not resume.
- [ ] Change the proxy endpoint while the worker is stopped, then wake it: the old session must not resume (baseline mismatch) and the panel must not claim progress was kept.
- [ ] Let another extension or policy take over the proxy settings, then wake the worker: recovery must stop at "check settings" and must not overwrite the foreign configuration; the session snapshot is kept as evidence until an explicit stop clears it.
- [ ] The panel must show a save-failure warning when session snapshot writes fail (e.g. storage errors); the warning must clear after a later successful write. Recent events may be lost to the 1-second debounced write.
- [ ] The local-save checkbox must stay opt-in: without it, nothing is written to `chrome.storage.local`; with it, data survives a full browser restart and can be cleared from the panel. A full browser restart must NOT auto-resume the trial; session snapshot data is gone.
