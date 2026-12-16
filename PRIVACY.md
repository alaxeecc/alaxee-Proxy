# Alaxee Proxy privacy notice

Last updated: 2026-12-15

Alaxee Proxy is a local-only Microsoft Edge extension that lets the user control Edge's browser proxy setting and maintain a direct-connection bypass list for selected hostnames.

## Information the extension accesses

- When the user invokes the extension on a web page, `activeTab` is used to read that tab's URL so the user can add the current hostname to the bypass list.
- The extension stores its proxy mode, proxy address and port, and domain rule lists in the browser's local extension storage (`chrome.storage.local`).
- The extension does not inspect normal pages, form fields, passwords, or browsing history. The separately initiated comparison described below downloads the requested response body only to measure and enforce a size limit; it does not store the body.

## Optional per-tab status icons

If the user enables the optional `tabs` permission, the extension reads tab URLs to determine whether each HTTP/HTTPS tab is sent to the configured proxy listener, bypassed by the direct list (including local addresses), or has an unknown/externally controlled state. This processing happens locally in the extension service worker and is used only to update that tab's toolbar icon and tooltip. The extension does not read page contents, form fields, passwords, browsing history, or transmit tab URLs to any server. The permission can remain ungranted; in that case the toolbar shows an unknown per-page state rather than guessing.

## Optional smart routing trial (off by default)

The unreleased trial requests optional `webRequest` and website access only after the user chooses to enable it. It observes limited HTTP/HTTPS request metadata locally, including the hostname, request type, timing, coarse response-size bucket and success or failure; it does not retain full URLs or normal page contents. It attempts to exclude InPrivate tabs, but cannot guarantee complete isolation or attribution of every request. The proxy configuration may also affect other requests and InPrivate traffic. Direct connections can expose the user's network address, and system VPN or TUN software may still handle traffic. By default a host whose proxy path keeps failing stays on the proxy and its pages may time out; only an aggregate count of such hosts is surfaced. A separate, explicitly confirmed risk option ('allow direct trials on proxy failure', off by default, togglable at start or in the panel) lets recorded proxy failures start direct trials for those hosts; with it on, hosts whose proxy attempts keep failing may be tried directly and, after repeated trial successes, routed direct for a measured window - if the proxy fails globally, many domains may be attempted directly. Switching the option on or off never changes a route by itself.

During a manual comparison, the extension keeps a small local recovery marker with configuration fingerprints so a browser restart cannot silently leave a temporary global route in place. The marker contains no test addresses, raw PAC script or observation history. It is removed on confirmed restoration or manual replacement. If the saved baseline or ownership cannot be verified, the extension requests explicit recovery rather than overwriting another configuration.

Learning is in memory by default. While the trial runs, a bounded learning snapshot (hostnames and the same limited statistics) is kept in the browser's session storage (`chrome.storage.session`) so a background-worker restart can resume the trial and its progress instead of silently discarding it. Session storage is in-memory and cleared when the browser fully exits; resume never crosses a full browser restart. The session recovery journal may contain a PAC script with hostnames in the same session storage. A snapshot resumes only when it is intact, fresh (within 24 hours), matches the current proxy baseline, permissions remain granted, and the writer journal corroborates it; stopping the trial, changing settings manually or revoking permissions is never overridden by an old snapshot. An old direct decision is not automatically reinstated. Recent unwritten events can be lost. A separate, unchecked opt-in stores bounded hostname and statistics records in `chrome.storage.local`, together with a hash of the baseline proxy configuration. Hostnames can reveal browsing habits. These records are not synced and remain until the user clears them in the panel or removes the extension; snapshots over 24 hours old are not used for learning. The extension remembers the user's local saving preference on this device. When the user starts the trial again, saved data is loaded only if this visible option remains checked.

The separately confirmed manual comparison sends GET requests to the addresses the user enters (or https://example.com/ if left blank), alternating the browser's regular proxy configuration between direct and proxy. The optional multi-window evaluation repeats this comparison five times, at least 30 minutes apart, while the full settings page stays open. It requires a separate start action and does not apply recommendations or train the routing policy. Each route is attempted three times per address; the browser or proxy might retry. Requests omit browser credentials, do not follow redirects and read up to a bounded response body without retaining its contents. The destination and the configured proxy may see these requests, and direct requests may reveal the user's network address. Switching the browser configuration can affect other pages and InPrivate traffic. The recommendation is not applied unless the user clicks the separate apply button; doing so affects the domain rather than just the tested URL. Results and entered addresses are not saved by the comparison feature.

Users can stop the trial, clear saved learning data and revoke the optional observation permissions in the panel or extension management page. Revoking permissions or interruption does not guarantee immediate restoration of proxy settings; users should check the browser's proxy settings if recovery is uncertain.

## Optional cross-device sync (off by default)

The extension can optionally sync its settings and domain rule lists across devices through the browser's own sync storage (`chrome.storage.sync`). **This is off unless the user turns it on**, and the setting screen states what it means before the switch is offered.

When enabled, the following leaves the device: proxy mode, protocol, address, port, the two domain rule lists, and the two display preferences. It does **not** include browsing history, page contents, tab URLs, or any record of the sites visited.

The data is stored under the user's own Microsoft account by Microsoft Edge, subject to Microsoft's terms; Alaxee Proxy operates no server and cannot read it. Turning sync off stops further uploads.

## Collection, transmission, and sharing

Alaxee Proxy does not send this information to Alaxee, a developer-operated server, analytics provider, or other third party. The optional cross-device sync described above uses the browser's own sync storage under the user's account and is off by default. A user-initiated comparison sends requests to the specified destinations and may use the configured proxy as described above. Alaxee Proxy has no developer-operated accounts, analytics, telemetry, remote configuration, or advertising. The settings and bypass list remain in the local Edge profile.

When proxy mode is enabled, Edge sends browser network requests to the endpoint configured by the user (typically a listener on `127.0.0.1`). The proxy application and its operator may process network traffic according to their own configuration and privacy practices. Alaxee Proxy does not operate that proxy service.

## User controls

Users can change or remove the proxy endpoint and domain rules in the extension, switch Edge to direct connection, turn cross-device sync off at any time, or uninstall the extension. Uninstalling the extension removes its local extension storage according to Edge's extension-data behavior.

## Changes and contact

This notice will be updated if the extension's data practices change. For support or privacy questions, use the contact details shown in the Alaxee Proxy project repository.
