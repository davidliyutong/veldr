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

The layout and the page's storage are writable by any client and page script, so a view naming a port is no request for a forward: the page keeps in memory the ports the user asked for (typed, chosen in Ports, the page's source or the Port Forwards panel, a terminal link clicked, or confirmed with **Forward and Open**) and only uses existing forwards for the others (`grantForward` in `web/src/plugins/browser/api.ts`). Rejected: a forward whenever a pane shows a port, or granted ports persisted, since `window.open('http://localhost:2375/')` would then forward with no click. A terminal link's click grants its port because its tooltip names the address; a document's link does not, since link text can hide it. The hub's `stopped` broadcast lists only explicit stops, so pages revoke those grants without mistaking idle expiry for a stop.

### Auto forwards end when unused; manual ones are kept

The mode says what the user wants of a forward:

- An `auto` forward serves a page that is open and ends when unused for `browser.forwardIdle`; an idle open connection does not count as use, so no program can hold a way into the machine open. It is never kept across a restart: made again at every start it would be a way in nobody is using; its pane asks again.
- A `manual` forward ("Keep Until Stopped") is the user's standing choice: the hub records it in its database ([38](38-sqlite-state.md)) from a writing request it authorized, and makes it again when the hub starts, when the plugin is turned on again and after its listener failed. Rejected: no forward kept (each restart would need it made again by hand) and records in the page's storage or the layout (writable by page scripts and other clients).
- A kept forward is made again only on its recorded local port, never another: an address the user bookmarked or configured elsewhere must not lead to whatever took the port. It is made only for the machine of that id while its ssh target is the one recorded and, when both are known, one of its ssh host keys is among those recorded (the node tells them, over the connection ssh already checked): a machine of the same id, or a target that now leads elsewhere, waits for the user. A forward kept by a hub of an earlier release, or a node that tells no keys, goes by the target alone. One that cannot be made stays listed with why, tried again a bounded number of times and when its machine connects, with **Retry**, **Change Local Port…** and **Remove**.
- It is restored even while its machine is away: the listener needs no connection until one arrives, and a row saying **Machine offline** on the address the user knows is more use than none.
- The record is this host's database (named for the host), so no other hub of a shared home restores it.

### Stopping a forward asks nothing; ending a program does

Stopping a forward loses nothing one press does not bring back, since the page remembers its local port, label and mode; a question on every stop would teach pressing Enter. **Stop Program…** ends a process, which nothing brings back: it asks first, naming the program, process, port and machine, and the machine reads its listening ports again and sends `SIGTERM` only if that process still holds the port (between list and press the pid may be another's). Rejected: signalling the pid the page sends, or going through the task manager's `signal`, another plugin that may be off. A program that ignores `SIGTERM` is the task manager's to end ([34](34-system-monitor.md)).

### Two groups: what is forwarded, and what one machine listens on

The Port Forwards panel does two things, so it has two groups that do not depend on each other:

- **Forwarded** lists every forward of this window's Hub and of the other Hubs the desktop app knows, kept forwards that could not be made again and forwards that failed, whatever machine the panel shows. Each row names its machine (and another Hub's name), since a user forwards ports of several machines at once and stops them from one place.
- **Listening** lists the other ports the programs of one machine listen on. The machine is chosen in the group's head with the kit's scope selector ([52](52-ui-components.md#panels)): it follows the pane's machine, or is pinned to another, each panel instance its own. The panel's "⋯" chooses it too, since a control inside a tree row is out of the arrow keys' reach.

Rejected: the panel scoped to one machine with the other machines' forwards in a third group hidden from a menu, which made what is forwarded change as the user moved between panes. Ports are grouped by machine, not by workspace as Orca does: neither the node nor the hub knows which workspace a listening process belongs to (its working directory is not read), and the machine is the owner they know.

### Forwards are added and changed in place

Forwarding a port by its number is a new row at the top of the list (the machine, the port there, the port here, a label), and **Edit…** changes a forward's local port and label in its own row. The machine is Listening's unless the user chooses another in the row, since that is the machine whose ports the user is looking at; only machines whose ports need a forward are offered. The machine is a dropdown above the row's three fields rather than a fourth field, so the row keeps one line of fields in a narrow panel. Rejected: a dialog, which covered the very list the user reads ports from for a short form that destroys nothing ([52](52-ui-components.md#lists-dropdowns-and-fields)). Each field says what is wrong as it is typed; the hub's `port_in_use` (a local port that is taken) comes back to the local port's field with the next port no forward holds as the fix, while another program may still hold it: the hub then says so again.

### The pane: its header and its address row

A browser pane has two rows of controls ([52](52-ui-components.md#panes)): its header, and its address row.

- The page's actions are the header's: Ports and Open Outside, with the pane's own after them, all folding into the header's "⋯" as it narrows. Open Outside folds first (priority 15, before the splits at 20), since the "⋯" offers it whether it folded or not; Ports last of the page's (35, after Maximize at 30), since it is how another port of the machine is reached. The page's other items (Copy Address, Developer Tools, Clear Site Data, Manage Profiles, Edit Web App) are the "⋯"'s, the pane's one menu, which its tab's menu shares. Rejected: a "more" button of the page's own at the end of the address row, which would stack two "⋯" one over the other and split the page's items between them.
- The address row holds back, forward, reload, the page's source, the address and the profile. The source ("machine : port") sits beside the address because the two say together where a page is: `localhost:3000` is that machine's. It is a dropdown of the machine's ports (those read, those forwarded, the page's own), whose wheel steps through them; choosing one opens it, as typing its number would. The ports are read when the pointer or the keyboard comes to it, never because a pane is on screen. A page answering here on another port than the machine's says so in the source (`3000 → 41000`), and why in its row of the list, rather than in a line of its own.
- A notice under the address is one line (`NoticeBar`): an address refused, a load that failed, an agent at work on the page ([48](48-agent-browser-cdp.md)).
- Find in page is a strip at the top of the page's place, the page below it, rather than the find bar floating over the page as in other panes ([52](52-ui-components.md#lists-dropdowns-and-fields)): the page is a native view, which hides under any float, so it would vanish while it is searched.

The Ports popover says of each port what pressing it does: it is shown here, it opens (forwarded already, or this computer's), or it is forwarded and opened, the press being the user's asking. Its last item shows the Port Forwards panel wherever the user placed it (the sidebar or the dock).

### What a pane says instead of a page

When it cannot show its page the pane says why, and its button is the next step: forward the port (it was never asked for in this page), forward it again (it was stopped), open the page with another profile (its profile was deleted or is not this computer's; the profiles are offered, Default first), or try again. A machine's port that refuses the page (the connection closed, reset or refused) is checked against the machine's listening ports: when no program listens there the pane says so instead of the browser's error page, which cannot tell a server not started from one that failed, and reads the ports again every 10 seconds while the pane is on screen, opening the page once a program listens.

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
