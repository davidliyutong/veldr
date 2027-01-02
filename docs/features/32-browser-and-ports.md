# 32 · Browser pane and port forwards

## Context

A development server's `localhost` belongs to its machine. The browser runs on the desktop, which can be on a third computer when [paired with a remote hub](46-remote-mode.md#desktop-client). Keep the listening port on the desktop computer so its browser can reach the service.

## Decisions

### Where a forward lives

For a local window the built-in hub owns the loopback listener. A paired desktop opens its own listener and sends each connection through hublink. The remote hub refuses requests to create a listener on its host. This distinction keeps a remote port reachable where the user asked for it.

The node connects only to its own loopback. Each connection gets a separate stream. Keep bytes intact because rewriting URLs under a proxy prefix can break absolute paths, WebSockets and Host checks. Prefer the original port when available and unprivileged. Check IPv4 and IPv6 loopback together because browsers can resolve `localhost` to either. Propagate EOF independently so a service can wait for the end of a request before replying. Bound a half-closed connection by the yamux close timeout on both transports so an abandoned peer cannot retain a forward indefinitely.

Grant the Rust relay access only after checking the page, target, current authenticated session and audit. The listener stays local to the desktop. Retire a relay with its connection or authorizing plugin generation. Resuming a manual forward opens fresh streams, with no inherited bytes or permissions.

Both paths depend on the same browser plugin activation at the hub. Disabling it ends active streams and retires pending dials. Closing the listener must release both loopback addresses before a caller can rebind. A pending accept may borrow the sockets only while polling. A late result cannot reopen a stopped forward, even if another request reused the port.

### Requests to open ports belong to the current page

A restored layout, stored page state or popup can name a sensitive service. None can create a forward. Require an explicit user action and keep that decision in the current page. Clicking a terminal link qualifies because the tooltip identifies its destination. Document link text can conceal the address.

Distinguish an explicit stop from idle expiry. A stop withdraws the page's decision. A complete desktop event supersedes a pending list read. If an event omits the list, refresh it before acting. An older reply could otherwise undo a stop.

### Automatic and kept forwards

Automatic forwards expire with inactivity (`browser.forwardIdle`). An open connection carrying no traffic cannot keep one alive. Their lifetime follows four cases owned by the hub (`Forwards`) in local mode and the desktop host (`RemoteForwardsManager`) in remote mode:

- **Live hidden or minimized window:** `BrowserLayer` keeps refreshing automatic forwards via keepalive so hiding or minimizing the window does not drop active pages.
- **Renderer freeze or OS sleep past `browser.forwardIdle`:** the resource owner reaps the idle listener, preserving the boundary against permanent exposure. On wake or reconnection, `BrowserLayer` syncs each open frame: explicitly requested forwards (`forwardIntent === 'requested'`) are re-established, while restored layout tabs without an explicit request and stopped forwards unload back to their prompt.
- **Window closed or destroyed:** keepalive stops and the resource owner reaps idle automatic forwards once `browser.forwardIdle` elapses (releasing the desktop remote-hub forward activity lease when the last forward ends). Manual forwards stay standing.
- **Explicit stop:** the resource owner closes the listener immediately, withdraws page intent and unloads affected panes.

A manual forward represents a standing choice. Restore it only on its recorded local port because a bookmark may already depend on that address. If the port is occupied, report the conflict. Bind any replacement before giving up a working listener.

The built-in hub keeps manual forwards in its [host database](38-sqlite-state.md). A listener can exist while its machine is offline. Check the machine ID and SSH target before restoring. When both sets of host keys are known, require a match. Older records and nodes can supply only the target.

Disabling a manual forward closes its listener and keeps its record, so the user can turn a forward off without losing its local port and label. A disabled forward is never restored at startup or reconnection. Enabling it makes one attempt on the recorded port. A failure leaves it disabled and reports why, because the user asked once and background retries would surprise them. Stopping still forgets the record. The panel offers Disable only for manual forwards: an automatic forward is temporary, so it is stopped instead.

The paired desktop keeps its own records bound to hub, device, machine and port. A temporary disconnect closes active streams and suspends service on the reserved local port. Resume only for the same device on a connection supporting forwarding. Revocation or hub removal retires those records. See [resource lifetimes](../deployment.md#remote-resources).

### Hosts through a node

A page's connections leave from the desktop computer, which may not reach a host that a node does. A rule names a host, a domain with its subdomains, an address or a range, and the node that connects to it. The name is resolved on the node. The bytes stay as the browser sent them, so TLS still ends in the browser.

Routes follow the host rather than the tab. Chromium gives a proxy no sign of which tab opened a connection, and tabs of one session share connections, so a choice per tab would either leak into other tabs or need a session of its own, which would lose the site's sign-in. Following the host also covers service workers and early connections, which belong to no tab. A rule therefore applies to every pane, profile and Web App of the computer. The rules belong to that computer, as its browser sessions do, and each records its hub because another window may show a different one.

Never fall back to a direct connection when the node is unreachable. It would reveal the computer's address, or reach a different host that has the same name on the local network. Pages wait for the routes before they first load, and hosts to avoid resolving locally also require turning off Chromium's `dns-prefetch`, which ignores the proxy. WebRTC may not use UDP around the proxy while a rule is enabled.

A change also covers what is already open. Chromium leaves a WebSocket or a stream on the route it started with, and Electron's `closeAllConnections` does not end it, so the shell reloads each page that connected to a host whose route changed and unloads the hidden ones. Such a page cannot hold on through `beforeunload`, because it would keep its direct connection while the rule shows as on. Pages that used none of those hosts are left alone, since a reload loses what was typed. A worker's request names no page and is counted to the site it came from. When a session does not take the routes, the change is reported as not in effect and its pages load nothing until a retry succeeds.

An address or range matches only an address written in the URL. Matching a name by what it resolves to would ask the local DNS first. `localhost` and the other addresses of the computer itself are never matched, because they belong to port forwards. The node refuses its own loopback and link-local addresses after resolving, so a site cannot point its name at the node's private services.

While a rule is enabled a script replaces the system proxy mode of browser sessions. Other hosts get the system's answer for an ordinary address, read when the rules change and at startup. A system proxy that decides by host loses that distinction meanwhile.

### Listening ports and programs

Keep all forwards visible as focus moves between machines. Scope listening ports to one machine because a process has no reliable workspace association. Display the machine's port beside the browser address when local and remote ports differ.

Limit protocol probes to listed loopback ports and bound concurrency, time and bytes. Skip possible coding agent, IDE and MCP endpoints because unsolicited input can disturb their protocols.

Stopping a forward leaves the program running. Ending a program requires confirmation. Refresh the listening list before sending a termination signal. The process must still own the port and belong to the node's user. Protect the node and its parent. A [process manager](34-system-monitor.md) can handle a program that ignores termination.

### Origins and links

Keep forwarded services in [isolated browser views](45-web-apps.md#what-a-page-may-do) outside the UI origin. Exclude the app's hostname and its subdomains on every port. A path on the app origin or a [VS Code proxy](05-vscode-panes.md#security) could give untrusted scripts access to privileged services.

Decide whether to open a link externally during the click so lazy loading cannot lose the browser gesture. Reserve space above a native view for search because a floating control would hide the page being searched.

## Security

Anyone able to connect to the desktop's loopback can use an active forward, and can reach the hosts of enabled proxy rules through the listener of their node. That listener refuses every other host. Other sites can initiate requests even when they cannot read the response. Keep the user's decision, the saved record and the listener on the same host. See [desktop security](../../SECURITY.md#desktop-and-web-content).
