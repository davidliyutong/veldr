# 32 · Browser pane and port forwards

A browser pane, and forwards of a machine's loopback ports to the hub host's loopback, so a development server on a machine opens where the user works and `localhost` links open where they work.

## Context

A development server on a machine listens on that machine's `localhost`, so a `localhost` link printed in a remote terminal would open the user's own; VS Code's port proxy is off on purpose ([05](05-vscode-panes.md)). The browser pane's native views, partitions and Web Apps are [45](45-web-apps.md)'s.

## Decisions

### A forward is `ssh -L`, made only when the user asks

- The machine's `dial` connects only to its own loopback port; nothing listens on the machine. The hub listens on its host's loopback, on both `127.0.0.1` and `::1` since a browser may try either for `localhost`, never on a port another program holds on either (`backend/shared/host/loopback.ts`), and carries each connection over a stream of its own.
- It takes the machine's port number when free, since some development servers check the Host's port. A port below 1024 is never asked for (it is the system's to give), so its forward tries the port 10000 above it first, a number the user can tell it by.
- Forwards serve only the desktop app's windows on the hub's own host; a paired device gets `403 forward_local_only` and forwards through hublink, with listeners and records of the desktop app's own ([46](46-remote-mode.md)). Non-goals: forwarding to hosts other than the machine's loopback, and a full browser.

### Grants live in the page's memory

The layout and the page's storage are writable by any client and page script, so a view naming a port is no request for a forward: the page keeps in memory the ports the user asked for (typed, chosen in Ports or the Port Forwards panel, a terminal link clicked, or confirmed with **Forward and open**) and only uses existing forwards for the others (`grantForward` in `web/src/plugins/browser/api.ts`). Rejected: a forward whenever a pane shows a port, or granted ports persisted, since `window.open('http://localhost:2375/')` would then forward with no click. A terminal link's click grants its port because its tooltip names the address; a document's link does not, since link text can hide it. The hub's `stopped` broadcast lists only explicit stops, so pages revoke those grants without mistaking idle expiry for a stop.

### Auto forwards end when unused; manual ones are kept

The mode says what the user wants of a forward:

- An `auto` forward serves a page that is open and ends when unused for `browser.forwardIdle`; an idle open connection does not count as use, so no program can hold a way into the machine open. It is never kept across a restart: made again at every start it would be a way in nobody is using; its pane asks again.
- A `manual` forward ("Keep Until Stopped") is the user's standing choice: the hub records it in its database ([38](38-sqlite-state.md)) from a writing request it authorized, and makes it again when the hub starts, when the plugin is turned on again and after its listener failed. Rejected: no forward kept (each restart would need it made again by hand) and records in the page's storage or the layout (writable by page scripts and other clients).
- A kept forward is made again only on its recorded local port, never another: an address the user bookmarked or configured elsewhere must not lead to whatever took the port. It is made only for the machine of that id while its ssh target is the one recorded and, when both are known, one of its ssh host keys is among those recorded (the node tells them, over the connection ssh already checked): a machine of the same id, or a target that now leads elsewhere, waits for the user. A forward kept by a hub of an earlier release, or a node that tells no keys, goes by the target alone. One that cannot be made stays listed with why, tried again a bounded number of times and when its machine connects, with **Retry**, **Change Local Port…** and **Remove**.
- It is restored even while its machine is away: the listener needs no connection until one arrives, and a row saying **Machine offline** on the address the user knows is more use than none.
- The record is this host's database (named for the host), so no other hub of a shared home restores it.

### Stopping a forward asks nothing; ending a program does

Stopping a forward loses nothing one press does not bring back, since the page remembers its local port, label and mode; a question on every stop would teach pressing Enter. **Stop Program…** ends a process, which nothing brings back: it asks first, naming the program, process, port and machine, and the machine reads its listening ports again and sends `SIGTERM` only if that process still holds the port (between list and press the pid may be another's). Rejected: signalling the pid the page sends, or going through the task manager's `signal`, another plugin that may be off. A program that ignores `SIGTERM` is the task manager's to end ([34](34-system-monitor.md)).

### Ports grouped by machine

The Ports panel groups ports by machine, not by workspace as Orca does: neither the node nor the hub knows which workspace a listening process belongs to (its working directory is not read), and the machine is the owner they know.

### Protocol probe

The machine probes only ports in its own listening list, on loopback, within fixed byte, time and concurrency bounds (`machine/probe.ts`), and never the ports of coding agents' IDE connections and MCP servers, which stay `unknown`.

### Origins

A forwarded service is another site than the UI and stays one: the UI is `https://<slug>.localhost`, which the desktop shell answers and no program of a machine can be at, and a forwarded page loads in a native view of its own session, never in a frame of the UI. The app's own address (`<slug>.localhost` and the names below it, under any scheme and port) is never a page for a pane (`web/src/lib/webUrl.ts`, `desktop/src/policy.ts`, `backend/kernel/webapps/url.ts`, `spec/vectors/app-address.json`); every loopback address is another program's, since no hub listens on one for pages. Rejected:

- code-server's port proxy or a path under the UI's origin: the service's scripts would run with the UI's origin (terminals, files, the vault);
- a rewriting HTTP proxy in the hub: absolute paths, WebSockets and host checks break under a prefix, while a forward carries bytes unchanged;
- a host name per forward (`3000.m.localhost`): wildcard names and certificates behind every reverse proxy, and Safari does not resolve names below `localhost`.

### Links

`browser.openLinks` defaults to opening loopback addresses in a pane and others in the user's browser, where their sign-ins and proxy are. The browser plugin registers its synchronous `openWebLink` check on its lazy stub so external fallback stays inside the click gesture from startup without pulling the full browser chunk into the entry bundle, while `BrowserLayer` (via `overlays`), Web Apps sync (via `uiChannel` and `onReconnect`), and detached-window view reparenting (via `beforeDock`) stay inside `web/src/plugins/browser/`.

## Invariants

- A forward exists only while the user's request in a page (or a kept forward's record) stands, and its listener is on loopback only.
- Stopping a program signals only a process of the node's user that a fresh read finds on that port, never the node, the hub or what runs them.

## Security

A forward is a listener on the hub host's loopback leading into a machine: any program or user of the hub host can connect to it, as with `ssh -L`, and any web page in the user's browsers can send it blind requests. Hence it exists only after the user asked for it in this page, and an `auto` one ends when unused. A kept forward adds no way in the user did not ask for and has not stopped: its record is written only from a request of a client on the hub's own host (in remote mode by the desktop app from its own window's request), in files private to the user, and is used only for the same machine and target (the same Hub and device identity) on the same port; whoever can write those files can already act as the user. Restoring is audited, and stopping a kept forward, removing its machine or Hub, or revoking the device forgets it. Stopping a program needs `operate` and is audited with the port and pid. See [SECURITY.md](../../SECURITY.md).
