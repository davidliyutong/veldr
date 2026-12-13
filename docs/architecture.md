# Architecture

The map of the components and the protocols between them, and the rules that keep them compatible. The reasoning behind each part is in its [feature document](features/README.md), flags and routes are in [reference.md](reference.md), the security guardrails in [SECURITY.md](../SECURITY.md), and the terms in [glossary.md](glossary.md).

```
desktop app (Electron) ──stdio mux───────────────▶ hub: `veldr desktop` (in the app) or `veldr serve` (headless)
remote desktop app ──────hublink over SSH or WSS──▶   ├─ kernel: guards, access, paired devices, event channels, machines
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

- **Hub.** The server: one process that holds the configuration and the users' access and serves all its clients at once, as a game server holds its world for every player. It runs inside the desktop app (`veldr desktop`, over the app's stdio) or headless (`veldr serve`, listening only on `<run>/client.sock`, mode 0600). Nothing listens on TCP until an administrator publishes the hub through the `remote.*` settings (SSH relay, a WSS endpoint, the Cloud), no Cloud address is built in, and no hub serves a browser UI ([46](features/46-remote-mode.md)). A namespace has one hub on a host: the hub holds a lock beside its files while it runs (`backend/kernel/config/hublock.ts`), so the desktop app and `veldr` without `--instance`, which share the default namespace, do not run at once. A headless hub is the built-in one without windows: both compose the same features, settings and routes (`hubFeatures` in `backend/hosts/common/compose.ts`, held by `compose.test.ts`) and differ only in how they are published by default (a headless hub always binds `client.sock`, and its `remote.ssh` is on under `auto`); a resource only the desktop app carries (the WebRTC helper, the AI runtime) has a headless way (the release archive, a download).
- **Clients.** The Electron desktop app reaches its built-in hub over stdio and other hubs over hublink, through SSH or a hub's WSS endpoint. The Mobile PWA is static files on any HTTPS origin, told the Cloud's address (or none) by its `/config.json`, and reaches hubs over hublink through WebRTC signaled by the Cloud or through direct WSS. Every client of a hub shows and types into the same terminals, layouts and chats.
- **Cloud (optional).** A self-hostable Cloudflare Worker (`cloud/`): accounts and sign-in, the directory of published hubs, WebRTC signaling and TURN credentials, and the relay of the push notifications a hub encrypts to its phones ([53](features/53-mobile-pwa.md#notifications)). It is not trusted with content: hublink's Noise IK runs end to end between client and hub, and a device paired through the Cloud is paired only once the hub's administrator confirms its key's fingerprint.
- **Users.** Several users work in one hub at once, each identified by the paired device of its Noise IK session. What a user may do is given by the hub's tag-based grants (a level, `view`, `operate` or `admin`, for a user or everyone, on the resources with a tag or on all), combined with rules per device class. Grants live in the hub's database, never on its command line or in a header; a new database grants everyone `admin`, and the desktop app's own windows are always `admin` ([08](features/08-web-access-and-security.md)).
- **Nodes.** Every machine, the hub's host included, runs a node (`veldr node`), a stateless worker: configuration and the users' state are the hubs'. Several hubs share a node, as tmux clients share a server, and the machine's terminals outlive the node in their terminal core. A hub reaches its own host's node over the node's unix socket and other machines' over ssh (`node dial`), with the same multiplexed protocol. Nodes run on Linux and macOS only; a hub on Windows reaches SSH machines only ([39](features/39-nodes.md), [42](features/42-typescript-backend.md)).
- **State.** The hub's state is on its host, in its namespace's data directory (`~/.veldr[-<instance>]`). What people edit by hand or back up is JSON (settings, keybindings, the machines list, the vault, the AI providers with their keys apart); everything else is in SQLite ([38](features/38-sqlite-state.md)). Hand edits of the settings and keybindings apply at once; the machines list and the vault are read at start, and a change through the hub is refused, not written over, when the file was edited meanwhile. A home several hosts share keeps each host's sockets, locks and executables apart ([40](features/40-shared-homes.md)).

## Code layout

- `backend/`: the hub and the machine side in TypeScript, one Bun executable per platform; a machine gets its platform's (the machine build) from the hub's release, checked against its `SHA256SUMS`, or the hub uploads it ([42](features/42-typescript-backend.md)). Its layers and their import rules are in [its README](../backend/README.md).
- `web/`: the UI (React), the desktop app's renderer.
- `desktop/`: the Electron shell and its packaging ([16](features/16-desktop-packaging.md)).
- `mobile/`: the Mobile PWA ([53](features/53-mobile-pwa.md)).
- `cloud/`: the optional Cloud Worker, its account portal (`cloud/web`, drawn with the UI's design tokens and kit from `web/src`, [52](features/52-ui-components.md#the-cloud-portal)) and a local server for development and tests (`cloud/local`).
- `native/`: helpers of our own whose protocols change with the hub ([its README](../native/README.md)).
- `extensions/veldr-bridge`: the VS Code extension installed into code-server ([05](features/05-vscode-panes.md)).
- `spec/`: data several packages share: design tokens, the generated settings registry, the backend API snapshot, the pinned Codex schema, test vectors.
- `site/`: the website's Worker, which serves the installer.
- `scripts/`: builds, packaging and the repository checks; `e2e/`: end-to-end tests, test machines and the documentation screenshots.

The packages meet at named modules only (`scripts/check.sh` and `backend/scripts/plugin-boundaries.ts`): the renderer imports nothing of the hub, the shell or the Mobile PWA (`spec/`'s JSON aside); the hub imports nothing of the renderer or the shell; the shell takes from the renderer only the host contract, `commands/keys`, `lib/portSocket`, `lib/redact` and `i18n/shell`; the Mobile PWA may import shared renderer modules (UI kit, terminal emulation, shared `terminalPreview`, conversation protocol and source core, general `lib/` utilities), never the shell's, `web/src/host/**`, `web/src/plugins/**`, `lib/portSocket`, or `lib/transport`.

## The hub's two halves

Every route, WebSocket endpoint, event type and setting belongs to the UI half (`ui`: local UI preferences, keybindings, Web Apps, the UI's event channel) or the backend half (`backend`: machines, terminals, chats, files, authorization, everything users share). The split serves remote mode: a desktop window of a remote hub takes its UI half from the app's built-in hub and its backend half from the remote hub over hublink, so preferences stay the user's own and only the backend half is a contract across releases ([46](features/46-remote-mode.md)).

- Route ownership, access-target categories, `/ws` events and error codes are declared in place on `defineFeature`, route registrations (`ctx.route`, `ctx.meta`, `routeMeta`) and each feature's `protocol.ts`. `make tokens` evaluates the composed hub directly (no source-text scraping) to generate the zero-import `backend/kernel/ownership.ts` table (imported by the desktop shell and `backend/kernel/access/target.ts`) and `spec/hub-api/snapshot.json`.
- UI-half modules import no backend internals, and every UI setting is `scope: 'app'`; `backend/scripts/ownership.ts` (`make check`) checks both, that `ownership.ts` stays zero-import and in sync with live declarations, and that every live endpoint, event and setting is classified.
- Managed external dependencies (`claude-agent-sdk`, `code-server`, `ai-runtime`, `model-catalog`, `subscription-gates`) share pure pin tables (`backend/shared/artifacts/pins/`) and a unified `DependencyDescriptor<TPin>` registry (`backend/shared/artifacts/descriptors.ts`) so `features/deps` needs no cross-feature imports (`spec/allowlists/backend-layers.json` stays empty).
- The UI's static files belong to neither half: the desktop shell carries them and serves them to its windows; no hub serves them.

## Desktop app

The shell runs the hub executable as a child process (`veldr desktop`, instance `desktop`, which is the default namespace) and speaks to it over a multiplex on its stdio; nothing listens. Both the desktop stdio multiplex and remote hublink share one HTTP/channel stream bridge (`backend/kernel/hublink/bridge`) and one `bulk` stream classifier (`classifyHttpStreamKind`), and the shell drives HTTP requests directly on that stream port rather than bouncing them through an extra `MessageChannelMain` (kept only for WebSocket ports handed across IPC to a renderer). Its windows load `https://<slug>.localhost/`, which the app's session intercepts: a secure context, the same at every launch, whose UI files the shell answers itself and whose other requests and WebSockets it hands to the hub with the requesting frame's Origin, so the hub's guard refuses a page of another origin ([16](features/16-desktop-packaging.md)).

The renderer is sandboxed, without Node APIs, and reaches the shell only through one typed contract, `HOST_ENDPOINTS` of `web/src/host/contract.ts` (no imports). The main process checks every call against it (the sending frame, the window kind, the hub mode, the platform, the parameters' schemas and limits) and refuses any channel it does not list (`desktop/src/ipcContract.ts`). Besides the contract, only `web/src/host/desktop/` touches `desktopShell` (`scripts/check.sh`); the UI decides what to show from `hostCaps()`, never from platform globals. The shell keeps its own bounded redacted diagnostic ring (`desktop/src/diagnostics.ts`) exposed over `HOST_ENDPOINTS` (`diagnostics.*`) alongside the hub's (`backend/kernel/diagnostics/`), so shell, hublink, forward and sub-renderer (`VscodeHost`, `BrowserHost`) crash diagnostics remain inspectable in the Output dock even while a hub is unreachable.

## Hublink

The protocol between clients and hubs, in three layers ([46](features/46-remote-mode.md)):

- **L0, transports**: `client.sock`, which `veldr dial` relays over SSH, marking the connection so a relayed client never gets the socket owner's rights; the WSS endpoint; WebRTC DataChannels, run by the `veldr-rtc` helper ([native/rtc](../native/rtc/README.md)).
- **L1, multiplexer**: bounded streams with flow credit on three lanes (`control`, `events`, `bulk`), so transfers do not hold up input and output. Every module above L0 depends only on the `Transport` interface (`scripts/check.sh`), and the multiplexer uses no Node API: the Mobile PWA runs it in the browser.
- **L2, session**: Noise IK authenticates the device against the hub's paired devices and pins the hub's static key; the hello negotiates the protocol, the API version and capabilities.

A session carries the hub's HTTP routes and WebSockets through the same router and guards as a local request, as the peer's user and device class. An unknown device can only ask to be paired: by a request over SSH, a one-time code, or the Cloud's QR pairing, each approved by an administrator.

## Hub ↔ node protocol

Each machine connection is one multiplexed session (yamux over the ssh session's stdio, or over the local node's unix socket), on which the hub and the node open `agentproto` streams: a JSON header line, a JSON reply line, then the op's bytes. The hub's ops reach the node's machinery (files, the terminal core, code-server, program windows) and each feature's machine side (the `plugin` op); the node opens streams towards its hubs for what programs on the machine ask (the vault, `veldr open`, the VS Code bridge, agent collaboration). yamux streams cannot be half-closed, so uploads that expect a reply use `ChunkWriter` framing.

A resumed machine-to-machine copy uses an optional prefix digest in the opening replies for both streams. The hub compares the SHA-256 digests before bridging any data. A missing digest from an earlier node requires a fresh copy. Each node hashes locally on the descriptor it will keep using, so verification costs disk reads without retransmitting the prefix.

Growing a yamux stream's window gives its peer more credit (used on bulk file transfers), and yamux keepalive treats any inbound frame as proof of liveness so bulk traffic queued ahead of a ping does not drop a slow SSH link. Writes are split at the frame limit shared by both peers so earlier releases can read them.

An SSH machine's session may move to QUIC over UDP once the machine is ready (`machines.transport`), for streams that do not block each other: the node opens a one-time listener that only the hub's pinned key and token can use, and the session moves without dropping a stream. Any failure leaves the machine on yamux, silently ([02](features/02-multi-machine-transport.md)). Both the QUIC helper and the WebRTC helper use per-stream / per-lane byte credit across their shared stdio pipes so one stalled transfer never blocks sibling streams, datagrams, or cancellations.

## Event channels

Every page holds `/ws`, the backend half's event channel; the desktop shell holds `/api/ui/ws`, the UI half's (settings, keybindings, Web Apps). Each event type has an owner in `backend/kernel/ownership.ts`. A message about a machine or a plugin reaches a page only when its user may read it as a request would be let through.

The server never sends user-facing text: it sends codes, which the UI translates ([12](features/12-internationalization.md)).

## Terminals

A machine's terminals live in its terminal core on `<run>/hc.sock`, which speaks the hc protocol ([21](features/21-terminal-core.md)). By default it is the node's own: the node serves the protocol, and one detached `pty-holder` per terminal ([native/pty-holder](../native/pty-holder/README.md)) holds its PTY and process group, so terminals outlive the node and the next node adopts them. herdr-core is a fallback that a future release removes. Whichever core answers on the socket is adopted, since starting the other over it would leave its terminals unreachable; with none, live `pty-holder`s make it the node's own, else `machines.terminalCore` chooses.

Clients that draw terminals themselves use the WebSocket `/api/v1/term` ([22](features/22-terminal-protocol.md)): JSON for calls and events, binary frames for each terminal's bytes, with credit the client returns as it draws them, which bounds what is on its way.

- A channel that outlives the request that opened it (`/api/v1/term`, the chat WebSocket, `/ws`) acts with its user's level on the machine each message names, asked then and again whenever the grants change (`backend/kernel/access/caller.ts`); a grant taken away also ends what the channel holds.
- The product's own terminals (the chat host's) are left out of everything clients see by their reserved name and label together (`hidden` of `backend/shared/proto/agentproto/hidden.ts`), never by the label alone, which any program can set.

## Chats

A machine's chat host (`veldr chat-host`) runs coding agents headless and keeps their conversations ([37](features/37-agent-chats.md)). It is a hidden terminal of the terminal core, so it lives as the user's terminals do while nodes, ssh sessions and hubs come and go; nothing on the machine listens for the hub. A page has one WebSocket to its hub (`/api/p/chat/ws`); the hub opens a `plugin` stream per connection to the host's `chat.sock` and speaks `chatproto` to it; the host drives each agent through its adapter: Claude Code through Anthropic's Agent SDK, which machines fetch on use and no executable carries, Codex's app-server, and ACP agents.

The hub decides whether a chat has been handed over from a single durable link. For a collaboration session the link belongs to the transaction that moves pending messages and worker ownership. Standalone chats use the hub's chat handover store. A failure to notify a worker after commit cannot undo that transfer ([47](features/47-agent-collab.md#session-supersession-and-handover)).

## Compatibility across releases

- Hub and node ship together, and there is no version negotiation, but a hub meets nodes of other releases: an earlier node until one of its build takes over, and a node several hubs of different builds share. `agentproto` grows only by added ops, actions and fields, never reused, and a hub treats the refusal of something new as "not served here" and falls back (watches poll, the session stays on yamux).
- hublink connects clients and hubs of different releases: each protocol version's framing, Noise IK handshake and hello codecs are frozen once released, and new functionality is a hello capability. The backend half's API is versioned (`HUBLINK_API_VERSION`): `spec/hub-api/snapshot.json` records it, and `make check` requires a version bump for a breaking removal or change.
- A newer node adopts the terminals an older one left: the `pty-holder`'s wire protocol (`native/pty-holder/protocol.h`, its HELLO `v`), the exit record it leaves beside its socket (`PTY_HOLDER_EXIT_SUFFIX`, its line's format) and the node's terminal core's database migrations (`backend/machine/termcore/store.ts`) are contracts across releases.
- A chat host makes way only for a node of a newer build, never an older one, so hubs of different builds on one machine do not take turns.
