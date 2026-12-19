# Architecture

The map of the components and the protocols between them, and the rules that keep them compatible. The reasoning behind each part is in its [feature document](features/README.md), flags and routes are in [reference.md](reference.md), the security guardrails in [SECURITY.md](../SECURITY.md), and the terms in [glossary.md](glossary.md).

```
desktop app (Electron) ──stdio mux───────────────▶ hub: `veldr desktop` (in the app) or `veldr serve` (headless)
remote desktop app ──────hublink SSH/WSS/WebRTC──▶   ├─ kernel: guards, pairing, event channels, machines
Mobile PWA ──────────────hublink over WSS/WebRTC──▶   ├─ features' hub sides, settings, keybindings
  │                                                    ├─ Cloud connector (optional) ──signaling, push──▶ Cloud Worker
  └─ sign-in ──▶ Cloud Worker (optional)               └─ one session per machine: ssh or the local socket, yamux (QUIC optional)
                                                            ▼
                                                       node (`veldr node`, one per machine and namespace)
                                                         ├─ terminal core on hc.sock: a `pty-holder` per terminal (or herdr-core)
                                                         ├─ chat host, a hidden terminal ──▶ coding agents headless
                                                         ├─ features' machine sides: files, git, search, monitor, agents, history, …
                                                         ├─ code-server; an X display and window manager for program windows
                                                         └─ sockets for programs in its terminals: the vault's MCP server, `veldr open`, `term-env`, the VS Code bridge
```

## Product model

A hub owns the shared workspace and its [state](features/38-sqlite-state.md). Desktop and headless deployments use the same hub. Only one hub can own a namespace on a host. The built-in desktop reaches it over stdio. The headless service starts with a private socket. TCP publication requires explicit configuration.

A [node](features/39-nodes.md) runs on each machine, including the hub host. Several hubs can use a node. Terminals outlive the connection, node and hub. An observed machine or terminal list cannot authorize a later operation or reserve a resource.

Each [paired device](features/08-web-access-and-security.md) has full control of the hub. The hub binds data and session lifetimes to the original identity. The optional [Cloud](features/53-mobile-pwa.md) handles discovery, pairing, signaling and encrypted push delivery. The hub confirms each pairing and authenticates every subsequent session.

## Code layout

The [backend](../backend/README.md) composes the hub and node. Each [plugin](features/27-plugins.md) owns its implementations, contract, translations and tests under `plugins/<id>/`. Hosts inject shared resources. Test discovery follows package ownership while retaining backend preload and platform selection. Adding an ordinary feature should require no hand-edited list in another package.

The Electron shell in `desktop/` and React application in `renderer/` are siblings. The renderer assembles windows over the plugin host, workbench, state and core. State can emit a terminal launch without importing a plugin. The vault owns its warning subscription for one activation. Terminal startup always sends the workspace even when no subscriber is present.

Pairing, authentication and revocation use one device registry. The hub and settings page share the [pairing states](../packages/hub-contract/src/pairing.ts) so a successful decision always carries a registered device ID.

Work on one resource can share a [serial queue](../backend/shared/lib/wait.ts). Cancelling a waiter must leave later work behind its predecessor. Once a task starts, it owns the resource until cleanup finishes.

The hub's editable stores share [file version checks](../backend/shared/host/userfile.ts). Each store decides whether to reload, merge or refuse an edit. Read failures never establish that a file is absent. `write` serializes check-then-rename under a short-lived advisory commit lock (`filelock.ts`) without blocking unrelated editors, and multi-file private bundles commit with a roll-forward recovery journal (`bundle.ts`). Incremental log readers and derived caches share per-source version validation (`backend/machine/agents/version.ts`).

Shared packages expose named entry points. The hub and clients share [setting definitions](../packages/hub-contract/src/settings.ts), [terminal frames, addresses and file targets](../packages/hub-contract/src/terminal.ts) and the [chat protocol](../packages/hub-contract/src/chat.ts). The [page contract](../packages/hub-contract/src/chatPage.ts) selects the commands a client may send, so adding a host operation does not expose it to a page. The editor, chat and AI use [one line comparison](../packages/text/src/diff.ts) so summaries agree with the patches they describe. Each caller budgets its own input and work. The phone and Cloud Portal consume the [UI kit](features/52-ui-components.md) without desktop state or IPC. The phone also uses shared terminal and conversation views. [View history](../packages/client-core/src/viewHistory.ts) bounds retained positions across clients. Each view owns its storage format so updating a shared cache does not invalidate existing positions. Clients inject file picking, navigation and other host actions. Build checks follow resolved imports, including lazy imports, because source paths alone cannot catch aliases or generated edges.

The shell stages renderer assets. Native helper protocols live with [native code](../native/README.md). The [VS Code bridge](features/05-vscode-panes.md) runs inside code-server. Shared protocol samples and generated registries live under `spec/`. The [developer inventory](reference.md#developer-inventory) resolves a declaration to its owner.

## The hub's two halves

A remote desktop window keeps its [UI preferences and shortcuts](features/13-settings-and-appearance.md) on the built-in hub. The selected hub supplies machines, terminals, files and chats. Every route, event and setting must therefore have one owner. Only that owner can confirm a plugin switch. Cleanup of unknown entries belongs to the hub whose file the user reviewed. Backend requests cannot acquire local authority through a UI route. Window assets always come from the installed app.

The host derives route ownership from declarations. Plugins share a single registration and activation lifecycle. A disabled plugin can still need a cleanup operation to [release resources](features/10-remote-resource-lifecycle.md).

The hub manages [verified dependencies](features/09-air-gapped-installs.md). Outbound HTTP(S) and Cloud signaling WebSocket calls share `backend/shared/lib/outbound.ts` and `proxy.ts` for uniform proxy, `NO_PROXY` and offline enforcement. Plugins own their cache keys and cancellation. A shared read must match the host, identity and input revision. Only the last consumer may cancel shared underlying work.

## Desktop app

The shell runs the hub executable as a child process (`veldr desktop`, instance `desktop`, which is the default namespace) and speaks to it over a multiplex on its stdio; nothing listens. Both the desktop stdio multiplex and remote hublink share one HTTP/channel stream bridge (`backend/shared/proto/hublink/bridge`) and one `bulk` stream classifier (`classifyHttpStreamKind`), and the shell drives HTTP requests directly on that stream port rather than bouncing them through an extra `MessageChannelMain` (kept only for WebSocket ports handed across IPC to a renderer). Its main window loads `https://<slug>.localhost/`, which the app's session intercepts: a secure context, the same at every launch, whose UI files the shell answers itself and whose other requests and WebSockets it hands to the hub with the requesting frame's Origin, so the hub's guard refuses a page of another origin ([16](features/16-desktop-packaging.md)).

A detached tab is a portal into a blank child of the main page. The app has one renderer workbench, hub connection, plugin host and registry of working copies. Each window owns its focus, menus and overlays. Devices share the layout. A [local display projection](features/04-layout-and-keyboard.md#a-local-view-of-shared-work) preserves displaced drafts without feeding local panes into writes or terminal recovery.

The sandboxed renderer reaches the shell through the typed IPC allowlist composed of core endpoints (`packages/desktop-contract`) and generated desktop plugin endpoint tables (`desktop/src/pluginEndpoints.ts`). Runtime schemas determine the payload types. The main process independently checks the frame, channel, window, mode, platform and arguments. Only the shell's [pairing catalog](features/46-remote-mode.md#desktop-client) can authorize a remote partition. The shell checks view identity on open and acknowledges a detached window’s return only after transferring its browser and editor views together. The renderer reads capabilities through its desktop adapter. Local diagnostics remain available when the hub is unreachable.

The shell and the phone use the [same Cloud pairing and connection policy](features/46-remote-mode.md#the-cloud). The main process and the hub share a device-code client and use separate native WebRTC helpers. The browser uses its own WebRTC implementation.

## Hublink

The protocol between clients and hubs, in three layers ([46](features/46-remote-mode.md)):

- **L0, transports**: `client.sock`, which `veldr dial` relays over SSH, marking the connection so a relayed client never gets the socket owner's rights; the WSS endpoint; WebRTC DataChannels, run by the `veldr-rtc` helper ([native/rtc](../native/rtc/README.md)).
- **L1, multiplexer**: bounded streams with flow credit on three lanes (`control`, `events`, `bulk`), so transfers do not hold up input and output. The Mobile PWA runs the multiplexer in a browser. [Layer checks](../backend/scripts/layers.ts) keep concrete transports and native helper framing below the `Transport` interface.
- **L2, session**: Noise IK authenticates the device against the hub's paired devices and pins the hub's static key; the hello negotiates the protocol, the API version and capabilities. L2 sessions always run over Noise IK (the built-in desktop's `stdio` uses L0+L1 directly without L2).

The [pairing protocol](../backend/shared/proto/pairing/request.ts) runs over a request stream. An unknown key can only request pairing. Approval registers the key. Only a new handshake can open a workspace session, so pending requests never inherit workspace access.

Paired sessions share the HTTP and WebSocket router used by the built-in desktop. Hub API 3 removed user and resource grants and moved model pricing routes under `/api/p/pricing` ([57](features/57-model-pricing.md)). Hub API 4 replaced saving a whiteboard's scene with its live session: `whiteboard.*` messages on `/ws` and routes for its images ([51](features/51-whiteboard.md)). Hub API 5 removes signed price import and selection. The hub sends normalized pricing snapshots over authenticated machine connections. Usage and chat share per-hub charges on the machine ([57](features/57-model-pricing.md)). The Noise handshake and wire framing remain at protocol version 1.

## Hub ↔ node protocol

Local sockets and SSH carry the same [multiplexed session](features/02-multi-machine-transport.md). Each operation starts with an agent protocol header and reply. A stream then carries the operation’s data. A machine can also open streams to its hubs. Yamux and QUIC streams support independent EOF in each direction. Uploads use explicit chunk framing to mark the end of the body.

A machine may upgrade to authenticated QUIC. Failure leaves the SSH transport available. A stable machine ID can span transport replacement, so work tied to a session must check its lifetime even if the machine remains ready.

Bulk traffic must not starve control messages. Flow credit bounds in-flight bytes. For a resumed copy, both nodes hash the prefix on the descriptors they will keep using. Resume only if both digests agree.

A [SQLite edit](features/50-database-viewer.md) names the file observed by the pane. The path and file identity travel together so a node that only accepts a bare path rejects the edit.

## Event channels

The backend publishes workspace events on `/ws`. The local shell follows UI events on `/api/ui/ws`. Revoking a device closes its sessions and releases subscriptions.

The desktop event, settings, chat and terminal channels share a connection lifecycle. Each attempt owns its callbacks. Disconnecting may schedule a retry. Explicit shutdown cancels it and discards queued commands. A reconnect invalidates pending reads even when a machine ID is reused.

Reconcile snapshots with events by revision. On a gap, request a fresh snapshot. The desktop and phone share this rule for [chat](features/37-agent-chats.md).

Capture the target, revision and session when the user confirms a write. Recheck them after asynchronous work. A lost acknowledgement can follow a successful commit. Reconcile from durable state before another decision. The [editor](features/28-file-explorer.md#an-interrupted-save) and [Git](features/31-git.md) share that working-copy lifetime.

## Renderer and plugin lifetimes

A window owns the plugin registry. Each activation owns its subscriptions, pending work and service publications. Retire the old activation before calling cleanup. Loading a replacement with the same ID cannot revive the previous instance. A listener waiting for a service follows the current publication. An action already confirmed against the previous provider cannot transfer to the replacement.

The desktop renderer, session views and shared controls read one [active language](features/13-settings-and-appearance.md#appearance) per window. Each client loads only the catalogs it needs.

[Plugin settings](features/13-settings-and-appearance.md#the-settings-tab) and search use the current catalog without forcing lazy modules to load. Menus, shortcuts and inspection resolve operations against the same live scope. The [inspection plugin](reference.md#local-layout-inspection) grants all capabilities after one native confirmation and ends when the user stops sharing or the pipe exits.

## Terminals

The [terminal core](features/21-terminal-core.md) owns the machine’s terminals on `<run>/hc.sock`. In the built-in core, a holder owns each PTY. Record explicit termination before stopping a kept program so adoption cannot accidentally restart it. A status snapshot cannot establish that a service is safe to stop.

The [terminal protocol](features/22-terminal-protocol.md) carries control messages and binary terminal data. Clients return credit as output is drawn. Desktop and mobile use the same [emulator](features/26-web-terminals.md) and input encoding. Background readers must avoid history requests that can scroll a live alternate screen.

## Chats

The [chat host](features/37-agent-chats.md) runs coding agents headless in a hidden terminal, keeping sessions alive across connection and node replacement. Recognition requires both reserved name and label. A program can set its own label. Terminal listings, agent detection and history use the same exclusion rule.

Node generations serialize host transitions through the instance runtime lock. During handover, only the hub publishes a successor. If the acknowledgement is lost, it consults durable state before deciding whether to continue.

## Diagnostic evidence

The window records local faults before the [Output plugin](features/56-diagnostic-evidence.md) starts. The plugin owns its subscriptions and remote reads. Changing sessions discards pending requests, cached remote entries and the preview together.

The hub, node, shell and renderer have independent clocks. Only the initiating window can associate a matching observation with one of its actions. Keep correlation outside the feature payload so it cannot change the request or identify a user. The hub, shell and renderer share the [same redaction rules](../packages/redaction/src/index.ts).

## Compatibility across releases

The [terminal core](features/21-terminal-core.md#removing-herdr-core) must recognize and adopt a running herdr-core without disrupting its terminals. A valid live session takes precedence over starting a different implementation. Retiring the legacy startup chain follows the [transition release gate](../RELEASING.md#terminal-core-transition).

Other components can require a coordinated upgrade. A mismatch must never weaken authentication or turn a conditional write into an unchecked one. If a peer cannot enforce a precondition, refuse the operation. The files plugin owns saves from both the text editor and Git working-tree views. When a save loses its acknowledgement, [the working copy](features/28-file-explorer.md#an-interrupted-save) owns reconciliation.

Upgrades must protect existing data and active work. Terminal adoption depends on the holder identity, exit record and database migrations. A busy chat host can defer replacement until it signals idle.
