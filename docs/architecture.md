# Architecture

This map shows which services communicate and which failures they can survive. For the owner of a particular record, connection or operation, see [Rust and TypeScript state ownership](state-ownership.md). See also the [feature decisions](features/README.md), [commands and routes](reference.md), [security guardrails](../SECURITY.md) and [glossary](glossary.md).

```text
Electron Main ── private stdio ─────────┐
Remote desktop ── SSH, WSS or WebRTC ───┼── Rust hub (desktop or serve)
Mobile PWA ────── WSS or WebRTC ────────┘     ├── Bun Workspace Extension Host (resident)
                                              ├── device registry and storage
                                              └── machine connections

Hub ──┬── local Unix socket + Yamux ─────────────────────────┐
      ├── OpenSSH → Rust node dial → Unix socket + Yamux ────┼── Rust node
      └── authenticated QUIC after SSH negotiation ──────────┘

Rust node (one listener per machine and namespace)
  ├── direct file I/O, package inventory and local listeners
  ├── Bun Machine Extension Host (on demand) ── plugins and workers
  ├── hc.sock ──── Zig termcore ── veldr-holder (PTY) ── terminal program
  └── chat.sock ── TypeScript Chat Host ── veldr-holder (Pipe) ── agent group
```

The lines show control and data paths. A new node can reconnect to the same terminal and chat services. A running herdr-core occupies the terminal branch during the [legacy transition](features/21-terminal-core.md#removing-herdr-core). Each built-in terminal and each chat agent has its own holder.

## Product model

A hub owns the shared workspace and its [state](features/38-sqlite-state.md). Desktop and headless deployments use the same hub. Only one hub can own a namespace on a host. The built-in desktop reaches it over stdio. The headless service starts with a private socket. TCP publication requires explicit configuration.

A [node](features/39-nodes.md) serves each connected Linux or macOS machine, including a local machine when configured. Windows desktop hubs reach machines over SSH. Several hubs can use one node. The incoming node takes new connections while its predecessor drains existing streams. An observed machine or terminal list cannot authorize a later operation or reserve a resource.

Each [paired device](features/08-web-access-and-security.md) has full control of the hub. The hub binds data and session lifetimes to the original identity. The optional [Cloud](features/53-mobile-pwa.md) handles discovery, pairing, signaling and encrypted push delivery. The hub confirms each pairing and authenticates every subsequent session.

## Code layout

The [Rust executable](../native/rust/crates/host) carries a [verified Bun runtime and platform helpers](features/42-typescript-backend.md). The launcher pins a build so that a running service can replace a child even after the installation changes on disk. A warm `node dial` reaches the existing listener without starting Bun.

The [hub network service](../native/rust/crates/hub-network) owns transports. The [node services](../native/rust/crates/machine-services) own local endpoints, terminal supervision, package storage and direct file I/O. The [TypeScript backend](../backend/README.md) composes the workspace router, machine policy and [plugins](features/27-plugins.md). The build derives plugin entry points from declarations. Adding a feature leaves both native dispatch loops unchanged.

The Electron shell in `desktop/` and React application in `renderer/` are siblings. The renderer assembles windows over the plugin host, workbench, state and core. State can emit a terminal launch without importing a plugin. The vault owns its warning subscription for one activation. Terminal startup always sends the workspace even when no subscriber is present.

The [device registry](../native/rust/crates/device-registry) exclusively owns `paired_devices` and `access_pending_pair_requests` (schema migrations, validation, DML and revocation) and reads SQLite for Noise authentication; workspace SQL storage reserves both tables. Final session admission checks the same key and pairing ID under a lock shared only with membership mutations. The workspace owns pairing approval flow, in-memory pair codes and a display snapshot. A new workspace reloads committed records. The hub and settings page share the [pairing states](../packages/hub-contract/src/pairing.ts).

Work on one resource can share a [serial queue](../backend/shared/lib/wait.ts). Cancelling a waiter must leave later work behind its predecessor. Once a task starts, it owns the resource until cleanup finishes.

The hub's editable stores share [file version checks](../backend/shared/host/userfile.ts). Each store decides whether to reload, merge or refuse an edit. Read failures never establish that a file is absent. `write` serializes check-then-rename under a short-lived advisory commit lock (`filelock.ts`) without blocking unrelated editors, and multi-file private bundles commit with a roll-forward recovery journal (`bundle.ts`). Incremental log readers and derived caches share per-source version validation (`backend/machine/agents/version.ts`).

Shared packages expose named entry points. The hub and clients share [setting definitions](../packages/hub-contract/src/settings.ts), [terminal frames, addresses and file targets](../packages/hub-contract/src/terminal.ts) and the [chat protocol](../packages/hub-contract/src/chat.ts). The [page contract](../packages/hub-contract/src/chatPage.ts) selects the commands a client may send, so adding a host operation does not expose it to a page. The editor, chat and AI use [one line comparison](../packages/text/src/diff.ts) so summaries agree with the patches they describe. Each caller budgets its own input and work. The phone and Cloud Portal consume the [UI kit](features/52-ui-components.md) without desktop state or IPC. The phone also uses shared terminal and conversation views. [View history](../packages/client-core/src/viewHistory.ts) bounds retained positions across clients. Each view owns its storage format so updating a shared cache does not invalidate existing positions. Clients inject file picking, navigation and other host actions. Build checks follow resolved imports, including lazy imports, because source paths alone cannot catch aliases or generated edges.

The shell stages renderer assets. Native helper protocols live with [native code](../native/README.md). The [VS Code bridge](features/05-vscode-panes.md) runs inside code-server. Shared protocol samples and generated registries live under `spec/`. The [developer inventory](reference.md#developer-inventory) resolves a declaration to its owner.

## Service and plugin lifetimes

The hub starts its Workspace Extension Host even with an empty catalog. A worker inside that process runs workspace extensions. The Rust node starts its Machine Extension Host on the first request that needs a machine plugin, including background detection, history, usage and connections to plugin sockets. Concurrent requests share the same start. The node checks both native activity and plugin-owned resources before retiring an idle host.

Direct file operations, terminal service requests for the built-in core and package synchronization can run while the machine host sleeps. An independently declared [machine service](../backend/hosts/machine/service.ts) uses a separate Bun helper for activation. The helper can leave after the service grants a connection. A deferred upgrade may keep it alive.

| Event | What survives | What must be established again |
| --- | --- | --- |
| Workspace host exits | Hub locks, authenticated transports, eligible machine connections and transfers with independent native ownership | The next workspace claims its namespace, adopts matching machines, publishes bindings and receives live session announcements. Clients reopen subscriptions. |
| Machine host exits | The node's transports, package selections, native endpoints, terminal daemon and independent Chat Host | Session bindings and workers. Interrupted calls require reconciliation before retry. |
| Node is replaced | Terminal programs and the detached Chat Host with its agent groups | The hub connects and synchronizes its inventory on the new session. The successor verifies the terminal daemon or adopts surviving holders. |
| Built-in termcore exits | The PTY holders and the separate chat service | A successor recovers terminal state from each live holder. |
| Chat Host exits unexpectedly | The chat journal and unrelated terminals | Pipe holders stop their groups. The next host checks recorded process identities, marks interrupted turns and discards unanswered approvals. |

The [Rust](../native/rust/crates/host-rpc/src/lib.rs) and [TypeScript](../packages/services/src/rpc.ts) RPC peers keep reading during reverse calls. Batch acknowledgements bound bytes in flight. Supervisor messages and transfer grants have explicit framing. Rust routes plugin payloads as opaque bytes. A broken control pipe ends that host generation. A missing receipt calls for reconciliation before another write, launch or input.

The node supervises machine host startup, retries, idle confirmation and retirement in a dedicated [host supervisor task](../native/rust/crates/host/src/node.rs) off the `node.sock` accept loop, so new connections, probes, takeovers, stops and upgrades stay responsive even during a slow handshake or shutdown. Established transports run in separate tasks and continue serving native requests.

## The hub's two halves

A remote desktop window keeps its [UI preferences and shortcuts](features/13-settings-and-appearance.md) on the built-in hub. The selected hub supplies machines, terminals, files and chats. Every route, event and setting must therefore have one owner. Only that owner can confirm a plugin switch. Cleanup of unknown entries belongs to the hub whose file the user reviewed. Backend requests cannot acquire local authority through a UI route. Window assets always come from the installed app.

The hub and renderer use the same [typed service registry](../packages/services/src/index.ts) with independent instances. A publication identifies one binding even when two activations share an implementation. Only the window adds React subscriptions. The [hub runtime design](features/27-plugins.md#hub-plugin-lifetimes) separates catalog ownership from the lifetime of an active handler.

The [distribution policy](../spec/plugin-distribution.json) determines linked infrastructure and preinstalled packages. Terminal history shares the terminal plugin’s lifecycle. Standalone services and UI contributions use approved package bytes, including a desktop entry behind the shell’s compiled IPC contract.

The official plugin directory serves the signed root history and catalog from GitHub Releases. The Hub and the site each verify them against the root history in their own build. Only the Hub owns the durable record of accepted root and catalog versions. Installation goes through the same dependency review and catalog transaction as a local ZIP.

The hub starts with an empty catalog. One batch admits linked features and approved ZIPs together through the same validated operation used for later additions, removals and replacements. Membership reserves settings, routes, events and capabilities independently of activation. A retiring activation retains its machine binding until its disposal finishes. On the machine, withdrawal removes the entire batch from dispatch before closing individual services. A new selection requires an acknowledgement from the attached host. The generated ownership and [Hub API](reference.md#hub-plugins) snapshots check the build. Only the live catalog controls dispatch. The host keeps the router, connections and plugin state channel alive across a plugin restart. The desktop and phone learn what is running from the selected hub. The built-in hub reports local UI capabilities independently.

The hub manages [verified dependencies](features/09-air-gapped-installs.md). Outbound HTTP(S) and Cloud signaling WebSocket calls share `backend/shared/lib/outbound.ts` and `proxy.ts` for uniform proxy, `NO_PROXY` and offline enforcement. Plugins own their cache keys and cancellation. A shared read must match the host, identity and input revision. Only the last consumer may cancel shared underlying work.

## Desktop app

Electron Main owns app and window lifetimes, native menus, updates and child processes. The hidden built-in hub is the **Shared Process** for the app's windows. It owns shared settings, keybindings and local background work even when a window selects a remote workspace. The renderer owns the workbench, Monaco, commands, keybindings and the UI side of plugin APIs.

```
Renderer  ─── MessagePort ──────────────────── local Extension Host (UtilityProcess)
    │
    └── Electron Main ─── stdio ────────────── Shared Process (built-in hub) ── workspace Extension Host
                      └── authenticated link ─ remote hub ────────────────────── workspace Extension Host
```

Main checks the opener and transfers the ports. Plugin calls and results travel directly between the window and the local host. A browser workbench uses a module worker and a MessageChannel. Workspace requests use the selected hub's existing connection. The hub admits each request and services reverse calls against the same machine identity.

Both transports use [asynchronous RPC](../packages/services/src/rpc.ts) with binary framing, typed calls in both directions and one-way events. Mirrors start from a snapshot and receive changes in order. Batching and byte acknowledgements bound queued traffic. Cancellation requests a stop while the caller keeps its resources until completion or host exit.

Each hub owns its [plugin sources](features/27-plugins.md). A single-file executable materializes the bundled ZIPs in a host-private directory and pins their contents to the build. Its directory and user directories share a reader. Discovery supplies metadata and a way to reopen a specific release. The installer verifies the bytes again and retains approved copies independently of source availability. Each batch of installations or removals enters one catalog and storage transaction, including any dependencies added during installation. The marketplace refreshes availability in place when that catalog changes.

Settings sends a reviewed package change to the selected hub or to this device’s shared process. The desktop inspects a picked ZIP locally before sending its bytes. The target resolves dependencies from its own sources. A remote catalog cannot grant local approval. The installer rechecks the archive, signer continuity and target snapshot in the catalog transaction. The Rust hub owns the [database connections](features/38-sqlite-state.md) for shared state and installed packages. The [package CLI](reference.md#plugin-packages) uses that same writer under the namespace lock offline and a private, authenticated local pipe when a hub owns the lock. The shared process serves installed UI modules by ID and ZIP digest to desktop windows. Only locally approved packages enter this catalog, even when the window selects a remote hub. A workspace part is paired with client code by the same digest. The workspace Extension Host owns a separate SQLite store and data directories per plugin. User configuration stays in the hub’s settings service.

Each [node connection](features/39-nodes.md) admits an inventory of enabled machine modules. The [package store](../native/rust/crates/package-store) validates the catalog, requests missing or damaged bytes and checks module and platform-specific addon digests before publication. A call must match its session and selected release. Workers start on first use. Settings reports the last acknowledged selection separately from process activity. Only the shell can identify the renderer and local Extension Host attached to the requesting window.

The shell runs the hub executable as a child process (`veldr desktop`, instance `desktop`, the default namespace) over a multiplex on stdio. Supervisor requests use a reserved prefix on the private stdio control lane. A replacement workspace requests fresh startup settings from the shell. The service never stores or replays the original desktop message. The package control pipe is local to the account. No TCP port is required. The desktop multiplex and remote hublink share an HTTP/channel stream bridge (`backend/shared/proto/hublink/bridge`) and a bulk stream classifier (`classifyHttpStreamKind`). HTTP requests use the stream port directly. WebSockets cross renderer IPC on `MessageChannelMain` ports.

The main window loads `https://<slug>.localhost/`, a secure context stable across launches. The [path classifier](../packages/hub-contract/src/path.ts) reserves [shell navigation and assets](../packages/desktop-contract/src/shellPaths.ts) for local reads. HTTP and WebSocket requests under `/api/ui` go to the built-in hub. Other hub traffic goes to the selected hub with the requesting frame's Origin. The shell rejects ambiguous destinations before forwarding ([16](features/16-desktop-packaging.md)).

A detached tab is a portal into a blank child of the main page. The app has one renderer workbench, hub connection, plugin host and registry of working copies. Each window owns its focus, menus and overlays. The machine’s terminal core stores the shared arrangement. Each desktop combines it with navigation and split proportions saved in that hub’s local partition. A [local display projection](features/04-layout-and-keyboard.md#a-local-view-of-shared-work) preserves displaced drafts without feeding local panes into writes or terminal recovery.

The sandboxed renderer reaches the shell through the typed IPC allowlist composed of core endpoints (`packages/desktop-contract`) and generated desktop plugin endpoint tables (`desktop/src/pluginEndpoints.ts`). Runtime schemas determine the payload types. The main process independently checks the frame, channel, window, mode, platform and arguments. Only the shell's [pairing catalog](features/46-remote-mode.md#desktop-client) can authorize a remote partition. The shell checks view identity on open and acknowledges a detached window’s return only after transferring its browser and editor views together. The renderer reads capabilities through its desktop adapter. Local diagnostics remain available when the hub is unreachable.

The shell and the phone use the [same Cloud pairing and connection policy](features/46-remote-mode.md#the-cloud). Electron reaches the Rust network libraries through N-API. The hub and node link them directly. The browser keeps its WebRTC and TypeScript Hublink implementations, tested against the native peer.

## Hublink

The protocol between clients and hubs, in three layers ([46](features/46-remote-mode.md)):

- **L0** carries the connection. `veldr dial` marks SSH relays before forwarding to `client.sock`. The WSS endpoints use rustls and tokio-tungstenite. Native WebRTC uses str0m.
- **L1** limits credit per stream and across the session on three lanes (`control`, `events` and `bulk`). Local desktop stdio uses L1 directly. Desktop and hub use the same Rust multiplexer for all transports. [Layer checks](../backend/scripts/layers.ts) keep the browser peer independent of native and Node imports.
- **L2** authenticates devices with Noise IK and pins the hub key. The hello negotiates protocol, API and capabilities. The native peer retains session keys, checks the device again at admission and closes its streams at revocation.

The [pairing protocol](../backend/shared/proto/pairing/request.ts) runs over a request stream. An unknown key can only request pairing. Approval registers the key. Only a new handshake can open a workspace session, so pending requests never inherit workspace access.

Paired sessions and the built-in desktop use the same HTTP and WebSocket router. Hub API 7 gives terminal credit its own binary frame. Noise and wire framing remain at protocol version 1. The hello advertises the current catalog’s capabilities. Availability can change during a session without a new handshake.

## Hub ↔ node protocol

Local sockets and SSH carry the same [multiplexed session](features/02-multi-machine-transport.md). Each operation starts with an agent protocol header and reply. A stream then carries the operation’s data. A machine can also open streams to its hubs. Yamux and QUIC streams support independent EOF in each direction. Uploads use explicit chunk framing to mark the end of the body.

A machine may upgrade to authenticated QUIC. Failure leaves the SSH transport available. A stable machine ID can span transport replacement, so work tied to a session must check its lifetime even if the machine remains ready.

After authorization the Rust services transfer bulk data directly. Uploads, downloads and copies keep the descriptors checked by the machine. Resume requires matching prefixes on those descriptors. Viewer checkpoints, output and input stay ordered per viewer. A slow viewer can recover without stopping the others. A forwarded socket retains its page or manual grant and the original device and machine session. Losing any required grant closes it, including a socket whose connection is still pending.

Usage and Chat share [cost estimates](features/57-model-pricing.md) on the machine, partitioned by hub. The hub sends normalized rates on the authenticated machine connection and invalidates outstanding estimates when the pricing service changes.

A [SQLite edit](features/50-database-viewer.md) names the file observed by the pane. The path and file identity travel together so a node that only accepts a bare path rejects the edit.

## Event channels

The backend publishes workspace events on `/ws`. The local shell follows UI events on `/api/ui/ws`. A plugin restart can end a [whiteboard session](features/51-whiteboard.md) while the page stays connected. Bind subscriptions to each activation so existing pages can rejoin and late replies cannot reach a replacement. Revoking a device closes its sessions and releases subscriptions.

The desktop event, settings, chat and terminal channels share a connection lifecycle. Workspace replacement cancels dependent streams with `workspace_restarting` (channel close 1012). Clients resubscribe through their normal reconnect path. Each attempt owns its callbacks. Disconnecting may schedule a retry. Explicit shutdown cancels it and discards queued commands. A reconnect invalidates pending reads even when a machine ID is reused.

Reconcile snapshots with events by revision. On a gap, request a fresh snapshot. The desktop and phone share this rule for [chat](features/37-agent-chats.md).

Capture the target, revision and session when the user confirms a write. Recheck them after asynchronous work. A lost acknowledgement can follow a successful commit. Reconcile from durable state before another decision. The [editor](features/28-file-explorer.md#an-interrupted-save) and [Git](features/31-git.md) share that working-copy lifetime.

The initiating [Git](features/31-git.md) request carries SSH prompt changes and the final result until the operation ends. The hub expires prompts even when the client is idle. A reply applies only to the named prompt and cannot advance a newer one.

## Renderer and plugin lifetimes

A window owns the plugin registry. Each activation owns its subscriptions, pending work and service publications. Retire the old activation before calling cleanup. Loading a replacement with the same ID cannot revive the previous instance. A listener waiting for a service follows the current publication. An action already confirmed against the previous provider cannot transfer to the replacement.

The renderer resolves a ZIP's declared [workbench SDK](features/27-plugins.md#trusted-code-and-live-membership) imports before evaluating its UI. It reuses the window's React instance, services and controls. Additional SDK groups load on demand from the desktop installation. The offline packer includes the selected icons in the signed UI module.

The desktop renderer, session views and shared controls read one [active language](features/13-settings-and-appearance.md#appearance) per window. Each client loads only the catalogs it needs.

[Plugin settings](features/13-settings-and-appearance.md#the-settings-tab) and search use the current catalog without forcing lazy modules to load. Menus, shortcuts and inspection resolve operations against the same live scope. The [inspection plugin](reference.md#local-layout-inspection) grants all capabilities after one native confirmation and ends when the user stops sharing or the pipe exits.

## Terminals

The [terminal core](features/21-terminal-core.md) owns the machine’s terminal directory and layout on `<run>/hc.sock`. Each built-in PTY holder owns its Ghostty state and answers terminal queries even while the node is absent. A successor termcore restores a replica from that holder. Record explicit termination before stopping a kept program so adoption cannot accidentally restart it. A status snapshot cannot establish that a service is safe to stop.

The [terminal protocol](features/22-terminal-protocol.md) carries checkpoints and ordered changes under per-viewer credit. Desktop and mobile use the same [Ghostty WebAssembly replica](features/26-web-terminals.md) for display and input. A missing predecessor requires a fresh checkpoint. Background readers must avoid history requests that can scroll a live herdr-core alternate screen.

## Chats

The [agents plugin](features/35-agent-native-view.md) resolves session identity on the machine. Desktop and mobile share the binding contract. The hub invalidates session identity when observation stops, independently of the activity status. A saved layout can offer a previous conversation without claiming it is still active.

The [Chat Host](features/37-agent-chats.md) runs as a detached TypeScript service alongside the terminal core. The [Chat manifest](../plugins/chat/manifest.json) declares the socket and connect action. The [plugin launcher](../plugins/chat/machine/index.ts) checks the handshake and returns the socket name, PID and process start token. The [node](../native/rust/crates/machine-services/src/endpoint.rs) verifies the peer on every connection and relays opaque bytes. Starting or reaching this service requires neither a terminal nor the Machine Extension Host.

A machine-local lock serializes Chat Host starts and upgrades across node generations. The launcher leaves a busy host in control of its agents until it can yield safely. The Chat Host owns agent protocols, approvals and the journal. Each [Pipe holder](../native/veldr-holder/README.md#pipe) owns one process group. If confirmation is lost, reconcile with the service before retrying. Replaying an approval or tool invocation could perform the same action twice.

## Diagnostic evidence

The window records local faults before the [Output plugin](features/56-diagnostic-evidence.md) starts. The plugin owns its subscriptions and remote reads. Changing sessions discards pending requests, cached remote entries and the preview together.

The hub, node, shell and renderer have independent clocks. Only the initiating window can associate a matching observation with one of its actions. Keep correlation outside the feature payload so it cannot change the request or identify a user. The hub, shell and renderer share the [same redaction rules](../packages/redaction/src/index.ts).

## Compatibility across releases

The [terminal core](features/21-terminal-core.md#removing-herdr-core) must recognize and adopt a running herdr-core without disrupting its terminals. A valid live session takes precedence over starting a different implementation. Retiring the legacy startup chain follows the [transition release gate](../RELEASING.md#terminal-core-transition).

Other components can require a coordinated upgrade. A mismatch must never weaken authentication or turn a conditional write into an unchecked one. If a peer cannot enforce a precondition, refuse the operation. The files plugin owns saves from both the text editor and Git working-tree views. The desktop and hub negotiate exclusive recreation separately from digest verification. The node admits a single explicit save intent before receiving the body and carries that decision through commit. When a save loses its acknowledgement, [the working copy](features/28-file-explorer.md#an-interrupted-save) owns reconciliation.

Upgrades must protect existing data and active work. Terminal adoption depends on the holder identity, exit record and database migrations. A busy chat host can defer replacement until it signals idle.
