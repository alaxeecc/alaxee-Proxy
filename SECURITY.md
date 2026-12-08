# Security policy

Alaxee Proxy stores its settings locally by default. If a user explicitly enables browser sync, settings and domain rules are sent through Edge's sync service. The optional manual comparison makes requests to addresses selected by the user. The extension does not operate an analytics or backend service.

## Reporting a vulnerability

Please report suspected security issues privately to the project maintainer before public disclosure. Include the affected version, reproduction steps, and impact. Do not include live proxy credentials or private subscription URLs in a public issue.

## Security boundaries

- The extension controls Edge's browser proxy setting through Chromium's `proxy` API.
- The extension does not implement proxy transport or authenticate to a remote proxy server.
- The configured local endpoint should normally remain bound to loopback (`127.0.0.1`).
- A browser-level bypass entry does not guarantee that traffic bypasses an OS-level VPN, TUN interface, transparent proxy, or network filter.
- The optional smart-routing trial requires explicit permission and can affect other requests, including POST and InPrivate traffic. Direct routing may reveal a network address. Request attribution and immediate fallback are not guaranteed.
- Optional learning persistence contains hostnames and bounded statistics that can reveal browsing habits. It remains local, is not synced, and can be cleared in the panel. Saved data is not encrypted by the extension.
- The smart-routing trial keeps a session-scoped learning snapshot in `chrome.storage.session` so a background-worker restart can resume without discarding progress. It contains the same hostname statistics, dies with the browser session, and is only resumed when the snapshot, permissions, proxy baseline and writer journal all agree. It is never resumed after a stop, a manual takeover or a permission revocation.
- A user-started comparison temporarily changes the browser proxy configuration and contacts the entered destinations. Only test addresses that can safely receive repeated GET requests; a hostname can resolve to an internal address. Results do not prove the actual network exit.
