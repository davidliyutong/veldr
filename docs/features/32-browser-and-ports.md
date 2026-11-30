# 32 · Browser pane and port forwards

## Context

A development server on a machine listens on that machine's `localhost`, so a `localhost` link printed in a remote terminal would open the user's own; VS Code's port proxy is off on purpose ([05](05-vscode-panes.md)).

## Goals / non-goals

Goals: a **browser pane**; **port forwards** of a machine's loopback ports to the hub host's loopback, made when the user opens one and ended when unused; `localhost` links that open where they work.

Non-goals: forwards for clients not on the hub's host; forwarding to hosts other than the machine's loopback; a full browser; arbitrary sites in a browser client, where a frame cannot show them.

## Design

**Forwards** (`backend/features/browser`: `forwards.ts`, `hub.ts`, machine side `machine.ts`, `machine/probe.ts`; routes and settings in [reference.md](../reference.md)). The machine's `dial {port}` connects a stream to the port on `127.0.0.1` (else `::1`), never another host, and `listening` lists the user's listening TCP ports; nothing listens on the machine. The hub listens on the hub host's loopback, on both `127.0.0.1` and `::1` since a browser may try either for "localhost", never on a port another program holds on either (`backend/shared/host/loopback.ts`), and carries each connection over a stream of its own. It takes the same port number when free (some dev servers check the Host's port), else another, which the pane names. Each forward carries a `mode` (`auto` or `manual`) and an optional sanitized `label` (at most 64 characters with control characters stripped) and lives in memory only (at most 32 forwards, 128 connections each). An `auto` forward ends when stopped, with its machine, the plugin or the hub, or when unused for `browser.forwardIdle` minutes; an idle open connection is no use, so no program can hold a way into the machine open. A `manual` forward is exempt from `browser.forwardIdle` and ends on explicit stop, machine removal, plugin disable or hub exit. `PUT /api/m/{id}/p/browser/forwards/{port}` (`{local?, label?, mode?}`, level `operate`, audited as `browser.forward_set` without logging raw labels) creates or updates a forward; changing `local` uses strict mode on `listenLoopback`, binding the new local port first and swapping on success while preserving the existing forward unchanged on failure (`409 port_in_use`). Forwards serve only clients on the hub's own host (`sameHost`), others get `403 forward_local_only`. Changes broadcast `{t: 'forwards', rev, stopped?}` over `/ws` (as a `browser` plugin message), where `stopped` lists only explicitly stopped forwards (`[{m, port}]`) so clients can revoke their grants without mistaking idle expiry for an explicit stop.

**Protocol probe** (`backend/features/browser/machine/probe.ts`, action `probe`, hub `GET /api/m/{id}/p/browser/listening?probe=1`). On request, the machine side probes only ports present in its own listening list (at most 64 ports, loopback only) in fixed order: (1) wait 250 ms for a server-initiated banner (`other`); (2) send `HEAD / HTTP/1.0\r\n\r\n` without a `Host` header and read at most 512 bytes (`http`); (3) attempt a TLS handshake without certificate verification (`https`). Probing is bounded to 1.5 s per port, concurrency 8, and a 5 s total budget. The hub caches results for 30 s per machine/port set and reports `unknown` when talking to older nodes that do not serve `probe`.

**Web Apps definitions (UI side)** (`backend/kernel/webapps`). Desktop-only Web Apps and Profile definitions (`{version: 1, apps: [{id, name, url, profile?}], profiles: [{id, name, color}]}`) persist in the hub state directory as `web-apps.json` (mode `0600`), bounded to 64 apps and 64 profiles. Every URL must pass `safeWebUrl` (`http`/`https` only, no credentials, never pointing to the hub's own origin or loopback address). `GET /api/web-apps` and `PUT /api/web-apps` belong to the UI side and accept only `client: 'desktop'` (browsers receive `404`); writes audit `webapps.set` with counts only (never URLs) and broadcast `{t: 'webApps', rev}` to desktop windows.

**Origins.** A forwarded service is another site than the UI and stays one. Its own port gives it its own origin, which the hub's guard refuses ([08](08-web-access-and-security.md)). Cookies ignore ports, so a browser frames a forward under the other loopback name than the UI's (`otherHost` in `web/src/plugins/browser/api.ts`), and the UI's CSP (`appCSP`) allows frames of that name only. The hub's own address is never a page for a pane (`web/src/lib/webUrl.ts`, `desktop/src/policy.ts`).

**The pane** (`web/src/plugins/browser`; commands `browser.open`, `browser.reload`). The view `{plugin: browser, kind: page, url, m?, port?}` lives in the layout, which every client and any page script can write, so a view naming a port is no request for a forward: the page keeps in memory the ports the user asked for (`grantForward`: typed, chosen in **Ports**, a terminal link clicked, or confirmed with **Forward and open**) and only uses existing forwards for the others. In a browser the pane is a sandboxed `<iframe>` for loopback addresses only. In the desktop app it is a native `WebContentsView` managed by the main process (`desktop/src/browserHost.ts`, `desktop/src/policy.ts`, [45](45-web-apps.md)) in `persist:browser` or a whitelisted `persist:profile-<id>` partition, with `<webview>` and `webviewTag` disabled, detached DevTools verified by window ownership, up to 64 forwarded app shortcuts, detach reparenting without reload, popups preserving `window.opener` without granting forwards, and host resolution through the system resolver so VPN names work.

**Links** (`web/src/terminal/openLink.ts`, `linkPlace`). Terminal and document web links follow `browser.openLinks`: `loopback` (default) opens loopback addresses in a pane and others in the user's browser, where their sign-ins and proxy are; `all` also others in a pane (desktop app); `external` all outside. A terminal link's click grants its port, since its tooltip names the address; a document's link does not, as link text can hide it (`[guide](http://localhost:2375/…)` would expose the Docker API). The new-tab menu lists **Browser** among the plugins' tab kinds ([27](27-plugins.md)).

## Alternatives considered

| Option | Why not |
| --- | --- |
| code-server's port proxy, or a path under the UI's origin | The service's scripts would run with the UI's origin: terminals, files, the vault. |
| A rewriting HTTP proxy in the hub | Absolute paths, WebSockets and host checks break under a prefix; a forward carries bytes unchanged. |
| A host name per forward (`3000.m.localhost`) | Needs wildcard names and certificates behind every reverse proxy; Safari does not resolve names below `localhost`. |
| Framing under the UI's own loopback name | Cookies ignore ports: the UI's cookies would go to the service. |
| `<iframe>` in the desktop app | Cannot show sites that forbid framing or report navigation. |
| A forward whenever a pane shows a port, or granted ports persisted | Layout and storage are writable by page scripts: `window.open('http://localhost:2375/')` would forward with no click. |

## Failure modes

- **Client not on the hub's host**: no forwards (`403 forward_local_only`); links open outside.
- **Local port occupied (`409 port_in_use`)**: strict `PUT` bind/rebind fails while keeping any existing forward and its connections unchanged on its previous local port.
- **Forward ended** (idle, stopped elsewhere, hub restart): remade for a granted port when not explicitly stopped; explicit stops broadcast `stopped` so panes revoke the grant and ask again.
- **Probe unknown**: older nodes without `probe`, slow/silent TCP services exceeding the 1.5 s per-port or 5 s total budget, or ports beyond the 64-port cap report `protocol: 'unknown'`.
- **Local service on `::1` only**: a UI on `localhost` frames `127.0.0.1`, where nothing answers.

## Security

A forward is a listener on the hub host's loopback leading into a machine: any program or user of the hub host can connect to it, as with `ssh -L`, and any web page in the user's browsers can send it blind requests. Hence it exists only after the user asked for it in this page, and ends when unused (or when explicitly stopped, the machine removed, the plugin disabled, or the hub stopped for manual forwards). Machine-side probing connects only to loopback ports in the machine's own listening list within strict byte, concurrency and time budgets. `/api/web-apps` accepts desktop clients only, enforces `safeWebUrl` and 64-item caps, and never records URLs in the audit log. Origins and the desktop app's own session keep the forwarded page apart from the UI ([SECURITY.md](../../SECURITY.md)).

## Testing

- `backend/features/browser/*.test.ts` (forwards over a fake `dial`, manual forwards, `port_in_use` and atomic rebind, `PUT` auth and audit without raw label, `stopped` broadcasts, idle expiry, bounds, guards, machine-side `probe` banner/HTTP/TLS/limits/cache/old-node fallback), `backend/kernel/webapps/webapps.test.ts` (`safeWebUrl`, desktop-only 404, 64 limits, mode `0600`, audit without URL, `webApps` broadcast), `backend/shared/host/loopback.test.ts`, `backend/kernel/http/http.test.ts` (origins, frames).
- `web/src/__tests__/browser*.test.ts(x)` (addresses, frames, grants, popups, links), `desktop/src/policy.test.ts` (guests, navigation, popups).
