# 47 — Agent collaboration, mailbox, wake rules, and managed config

## Context

Managed coding agents (Claude Code, Codex, Antigravity, Kimi Code, and Grok) running through `chat-host` often need to inspect terminals, coordinate work across nodes, ask the user for decisions, or share versioned `skills`, `agents`, `rules`, and `MCP` configurations. Exposing unrestricted host-wide control to every agent would allow prompt injection or lower-privilege sessions to close user terminals, hijack UI focus, escalate privileges across workspaces, or silently mutate `$HOME` configurations.

## Goals / non-goals

**Goals**

- Workspace-scoped MCP JSON-RPC 2.0 server (`POST /api/p/collab/mcp`) with 27 collaboration tools covering identity/discovery, terminal operations, agent messaging/handoff, files/preview/browser access (including P9 CDP automation in [48](48-agent-browser-cdp.md)), and user prompts.
- Per-workspace switches for **Collaboration MCP** and **Managed Config**, both **default OFF**; disabling Collaboration MCP immediately rejects calls and cancels pending wakes, approvals, questions, and waits for that workspace.
- Backend-verified workspace identity `(Hub, Node, workspaceId)`, strict permission intersection across chains, low-to-high wake suppression, non-transferable approvals/credentials, and single-use `(agentSession, objectId, action)` approval binding.
- SQLite-backed mailbox (`16 KiB`/message, `500` messages/mailbox, `7`-day retention) and bounded automatic wake controller (per-recipient opt-in, delivery ID deduplication, max `3` automatic wakes per chain, max `1` queued auto-turn per agent).
- Git-backed managed config publishing on the hub (credential rejection, digest-bound publisher confirmation for executable MCP servers) and atomic node-side activation retaining the last `3` versions, injected into chat-host sessions only without touching `$HOME`.

**Non-goals**

- Unapproved or permanent CDP browser control (structured, per-action approved CDP automation with immediate user takeover is documented in [48](48-agent-browser-cdp.md)).
- Mutating or syncing the user's personal `$HOME` CLI configuration files (`~/.claude`, `~/.codex`, `~/.mcp.json`, etc.).
- Passing credentials, vault variables, or approval tokens over inter-agent messages or handoffs.

## Design

### Architecture & ownership

All backend routes under `/api/p/collab/*` and all collaboration settings (`collab.mcp.default`, `collab.managedConfig.default`, `collab.approvalTimeout`, `collab.waitTimeout`, `plugins.collab.enabled`) carry `owner: 'backend'` (`backend/kernel/ownership.ts`, `backend/features/collab/settings.ts`). The UI plugin (`web/src/plugins/collab/`, its rail icon a handshake) renders live approval cards, `ask_user` dialogs and notifications over the page (drawn as the vault's approval prompts, a bar of the accent or of the notification's level), and a panel laid out as the other panels: its header holds four tabs (**Workspaces**, **Agents & Wake**, **Mailbox**, **Managed Config**; only the shown tab keeps its label, the others their icon and tooltip) and Refresh, then the workspaces' and sessions' settings as rows of switches and choices in a box, a mailbox viewer, and a managed config publisher in a card whose executable MCP servers are confirmed in a dialog, kept current via `/ws` `plugin` broadcasts.

### The panel: configuring a workspace, and the managed config's folders (`web/src/plugins/collab/`)

A collaboration node is a machine of the hub, by its id, and a workspace is a workspace of that machine's layout, by its id (the `workspace` label of its terminals, the workspace a chat starts in). The **Configure workspace** card chooses both from searchable lists (the app's `Picker`), not text fields:

- **Node** lists every machine of the hub in the sidebar's order, by name (with its status, host name or ssh target), the machine shown chosen by default. A collaboration node outside this list (another hub's machine) cannot be configured here: toggles belong to the hub that holds them.
- **Workspace** lists the chosen machine's workspaces by the names the sidebar gives them, the workspace shown chosen by default on the machine shown, then the workspaces collaboration already knows there (configured, or with a session) by id; the id is what is applied. A page reads a machine's layout once the machine is first shown there, so the workspaces of a machine not shown yet are not listed: the list says so, and a workspace is then chosen by its id (a row "Use workspace ID …" for what was typed; the hub refuses an invalid one with `invalid_workspace`).

The configured workspaces and the sessions' places are shown by workspace name too, once the page has read their machine's layout (by id until then).

The **Managed Config** tab shows where the configuration is on disk: the hub's repository (`collab-config/` beside `settings.json`; `GET /api/p/collab/config` tells its path and the hub's own machine, `repository`, to an administrator only, as the file explorer's routes open the hub's state directory to administrators alone) and each node's active copy (`activePath` of its activation). Each folder offers the file explorer's own actions, through its routes ([28](28-file-explorer.md)), so the panel adds no way to open a path:

- **Reveal in Finder** (Reveal in File Manager on Linux) opens the system's file manager on the hub's host, offered only where the file explorer offers it: for the hub's own machine, to a page on that computer (the desktop app's built-in hub windows), never to a view-only page. A hub on Windows has no machine of its own, so there is none there, nor for any other machine's folder or a remote hub's.
- **Reveal in Explorer** shows the folder in the app's file explorer, on any connected machine while the explorer is on; on the hub's own machine for an administrator only.

The repository is the published versions' history (one commit each), for looking at: the next publication from the panel rewrites its `skills/`, `agents/`, `rules/` and `mcp/` folders, replacing files changed there by hand. A version keeps the publisher's summary as given; one published without a summary keeps none, which the panel says in the user's language (its commit has a fixed message, the repository's only). A git command of the repository that fails answers `500 git_failed` with what git printed as `detail` (at most 2000 characters, the repository named by its folder's name, as its place is told to administrators alone), and `503 git_missing` without git.

The panel and the prompts say everything in the user's language: a failure by its code (`collab.error.<code>`, else the app's common text), not by the hub's message, with the external text it carries (`detail`, what git printed) as it is after it; an approval's reason and action by their texts (`collab.approval.reason.*`, `collab.approval.action.*`, a browser automation's `browser_act:<action>` by the action's), one of a newer hub named by its code in a translated sentence; agents by their kind's name; the time a prompt has left and the lists of versions as the language writes them.

### Workspace identity, permissions & approval binding (`policy.ts`, `store.ts`)

- Every workspace is identified by `(hubId, nodeId, workspaceId)`, verified on the hub against its persisted `hubId`. Objects created by agents (`run_in_pane`, `start_agent`, `open_file`, `open_preview`, `open_browser`) are bound in `collab_objects` to the target workspace.
- Within the same workspace, read and terminal input are allowed by default; closing user terminals, operating protected terminals, and changing UI focus (`focus: true`) always require explicit user confirmation.
- Across workspaces, operations default to **Always Ask** (per-action approval) unless the user explicitly grants **Full Access** for that managed chat session. Sensitive guards (protected terminals, closing user terminals, focus changes) still require confirmation under Full Access.
- Chain permissions are computed as `intersectPermissions(sender, receiver)` across tier, cross-workspace mode, capabilities, and allowed workspaces. Messages from a lower-privilege session to a higher-privilege session are delivered to the mailbox only and never wake the recipient.
- Approvals are single-use and bound strictly to `(agentSessionId, objectId, action, workspaceKey)`. Reusing an approval across another session, object, action, or after consumption fails with `approval_mismatch` or `approval_already_used`.
- Messages and handoffs reject embedded credential patterns and approval/env transfer fields (`non_transferable_data`).

### Callers and sessions (`hub.ts`, `store.ts`, `machine.ts`)

An agent session's id is no credential: every viewer sees it (`GET /api/p/collab/sessions`, `/ws` broadcasts). Each session is bound in `collab_sessions.principal` to the caller that registered it, as its authenticated transport names it, and a tool call acts as a session only when it comes from that caller (`403 session_principal_mismatch` otherwise):

- `desktop`: the desktop app's built-in hub windows (`client: 'desktop'`).
- `device:<id>`: a paired hublink device, by the id its Noise IK key authenticated (`Peer.deviceId`).
- `node:<id>`: a node, by the machine whose agent connection the call came over. A session `start_agent` (or `handoff`) spawns is bound to the node the agent runs on, not to its spawner.

Each session also keeps the principal its chain started from (`collab_sessions.origin`): its caller for one registered over HTTP, its spawner's origin for one `start_agent` spawns (none for those spawned before origins were kept). Browser calls act for it ([48](48-agent-browser-cdp.md)).

`POST /api/p/collab/sessions` binds the session to its caller; registering an existing id again is its own caller's only (another's is refused with `409 session_exists` and changes nothing). A request with no authenticated identity is refused (`401 unauthenticated`). Sessions registered before sessions were bound carry no principal, so no caller can act as them; they are registered anew under another id.

A node's identity never comes from a request: an HTTP request carrying `X-Collab-Node` is refused (`403 node_identity_refused`). A node relays its agents' calls over its own agent connection instead, as streams of op `collab.mcp` (one JSON-RPC request each, `machine/relay.ts`, from the node's `collab.sock`: [Collaborating chats](#collaborating-chats)); the hub takes the node's id from the connection (`ctx.agentStream`, `serveNodeMcp` in `hub.ts`), lets it act only as the sessions bound to `node:<id>` and audits each call as `collab.mcp` with its `machine`. Mobile devices are refused every Collaboration route ([08](08-web-access-and-security.md#users-and-authorization)).

### Collaborating chats

A chat collaborates when it is made in a workspace whose Collaboration MCP is on: a new chat, a fork or a switch whose request names that workspace (the chat routes ask `chatCollaborates`), and every chat `start_agent` or `handoff` starts. A chat made while the workspace's switch is off does not collaborate, whatever the switch says later.

- **The hub** asks the chat host for the chat with `collab: true` (chatproto `Request.collab`) and, once the host answered with the chat, registers the agent session of the chat's id (`registerChat`): bound to the node the chat runs on (`node:<id>`), its chain started by the caller that made the chat (`origin`), in the workspace the request named. A chat whose session could not be registered (an invalid workspace id) is made all the same, audited `collab: false`; its agent's calls fail `session_not_found`. Deleting the chat (`DELETE /api/m/{id}/p/chat/chat`) closes its session.
- **The chat host** keeps the flag with the chat (the journal's `collab` column) and gives the chat's agent, at each start (a new session, one taken up again, after the host started again), the stdio MCP server `<slug>-collab`: this build's `<slug> collab-mcp --session <chat id> --socket <run>/collab.sock`. It never writes the agents' configuration: Claude Code gets it as the session's `mcpServers` (the Agent SDK's `--mcp-config`, beside the settings' servers), Codex as the thread's configuration overrides (`mcp_servers.<name>`, one key, so the user's servers stay; its `tool_timeout_sec` 900 s, beyond the hub's longest approval and wait, which Codex's own 60 s would cut), an ACP agent in `session/new`, `session/resume` and `session/load`. A chat that does not collaborate gets no server.
- **The node** serves `<run>/collab.sock` (0600 in the 0700 run directory, the user's own processes only, by their peer credentials; the newest node of the instance serves it, at most 32 calls relayed at once). The server sends each MCP request there as one line `{session, rpc}` and the node relays it over its own agent connection as a stream of op `collab.mcp`: `tools/list` to the hub of its newest session, `tools/call` to its hubs newest first until one has the session (a hub that never registered it answers `{unknownSession: true}`), since a node serves several hubs and a session is the hub's that registered it. With no hub connected, no hub that has the session, or no node, a tool call's result is the failure (`unavailable`, `session_not_found`), as the hub's are. The handshake and `ping` are the server's own (the official MCP SDK's stdio server); a call the agent cancels (`notifications/cancelled`) closes its connection, and with it the hub's stream, which ends its wait.

### MCP tools (`mcp.ts`, `service.ts`, `browser.ts`)

`POST /api/p/collab/mcp` speaks MCP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`) for 27 tools:

- **Identity & discovery**: `whoami`, `guide`, `list_node`, `read_node`, `list_terminal`, `read_terminal`, `list_agent`.
- **Terminal operations**: `send_text`, `send_keys`, `wait_for` (default 30 s, max 120 s), `run_in_pane`, `close_terminal`. Background screen reads (`read_terminal` and `wait_for`) unconditionally pass `lines: 0` to `herdr-core` and skip hidden terminals (`buildCollabTerminalBridge` in `backend/hosts/common/collab-bridge.ts`).
- **Agent collaboration**: `message_agent`, `inbox`, `reply`, `wait_for_reply` (default 30 s, max 120 s), `start_agent` (first-wave kinds: `claude`, `codex`, `agy`, `kimi`, `grok`), `handoff`. `start_agent` makes a collaborating chat, registers its session, and only then gives the agent its `prompt` as its first task (`[collab task from <session> (chain <id>)]` and the task), so that the agent's first calls act as its session; the result tells whether the chat took it (`firstTask: {delivered}`, with the chat's `error` and `message` when it refused it: the agent runs either way, and the task can be sent again with `message_agent`). A `handoff` that starts its target (`targetAgentKind`) gives it the handoff the same way, as the session's wake is off.
- **Files, preview & web**: `open_file`, `open_preview`, `open_browser`, `list_browser`, `read_browser`, `browser_act`, `browser_takeover_status`. `read_browser` and `browser_act` route through `buildCollabDesktopBrowserBridge` (`backend/hosts/common/collab-bridge.ts`) over the desktop stdio or hublink control channel to `desktop/src/browserExtractor.ts` and `desktop/src/browserCdp.ts` ([48](48-agent-browser-cdp.md)), returning `unavailable` when desktop is offline and `unsupported` in WebUI, while defensively stripping form values, hidden elements, Hub origins, and auth/cookie/token data.
- **User communications**: `notify_user`, `ask_user`.

### Mailbox, wake controller & managed config (`store.ts`, `wake.ts`, `managedConfig.ts`, `machine.ts`)

- **Mailbox**: stored in `collab_messages` inside `hub-<host>[-<id>].db` (`openShared`), enforcing `16 KiB` max body size, `500` messages per recipient mailbox (oldest read evicted first), and `7`-day retention pruned on read, write, and hourly maintenance.
- **Wake controller**: requires recipient `wakeEnabled` opt-in (default OFF), deduplicates by `(targetSessionId, deliveryId)`, suppresses low-to-high privilege escalation, caps automatic wakes at `3` per `chainId`, caps queued auto-turns at `1` per agent, and aborts all queued/running wakes immediately when the workspace's Collaboration MCP toggle is turned off.
- **A wake's turn**: a wake gives the recipient's chat the message as a prompt (`[collab message <id> from <session> (chain <id>)] <subject>:` and the body, of `clientId` `collab-wake-<wake id>`, which the chat takes once) and runs until the turn that took it ended: the chat started a turn with it (its `user` event) or took it from its queue (its `queued` event, `taken`), and the main agent's next turn ended. The wake is `completed` then, and `failed` when the chat refused the prompt (its ack's error), the turn failed or was cancelled, or the prompt was withdrawn before the agent took it; a wake cancelled (the workspace's switch, the session ended) closes its connection to the chat. While it runs, a second message waits in the agent's one queued slot, so an agent's automatic turns follow each other.
- **Managed config**: the hub maintains a private Git repository (`collab-config/` beside `settings.json`, invoked with `core.hooksPath=/dev/null` and fixed arguments) tracking `skills/`, `agents/`, `rules/`, and `mcp/*.json`. Publishing rejects any credential/secret fields or token patterns (`credentials_forbidden`) and requires a digest-bound `confirmationToken` + `confirmExecutableMcp: true` (`409 executable_mcp_confirmation_required`) whenever adding or modifying an executable MCP server command.
- **Node receiver (`backend/features/collab/machine.ts`)**: `collabProtocol` (`activateConfig`, `configStatus`, `sessionConfigEnv`) verifies per-file SHA-256, bundle digest, and zero credentials, stages into `<data>/collab-config/staging/`, swaps `<data>/collab-config/current` atomically via POSIX symlink rename, retains the last `3` versions, and returns session-only environment variables (`<ENV_PREFIX>COLLAB_CONFIG_DIR`, etc.) merged into chat-host sessions when Managed Config is enabled for that workspace — leaving `$HOME` untouched.

## Alternatives considered

- **Storing mailbox in memory only**: rejected because cross-turn replies and delayed inbox checks must survive brief disconnects and hub restarts within bounded 7-day retention.
- **Writing managed config directly into `~/.claude` or `~/.codex`**: rejected because mutating `$HOME` leaks across unrelated workspaces, breaks user local configs, and cannot be cleanly isolated per workspace toggle.
- **Reusable session-wide approvals**: rejected because a single confirmation to close one terminal or focus one pane must never grant blanket authority over other objects, actions, or sessions.
- **A bearer secret per session, handed to the agent in its environment**: rejected as the binding because any process of the same user on the machine reads another's environment, and a secret copied once works from anywhere; the authenticated transport a call arrives on (the paired device's Noise IK session, the node's agent connection) cannot be presented by another caller.

## Failure modes

- **A caller presenting another's session**: another paired device, the built-in windows or another node gets `session_principal_mismatch` and nothing runs; a request naming a node in `X-Collab-Node` gets `403 node_identity_refused`.
- **Workspace Collaboration MCP disabled mid-call**: `cancelWorkspaceRuntime` cancels all pending wakes, approvals, and `ask_user` prompts before aborting in-flight `wait_for`/`wait_for_reply` calls; subsequent calls fail immediately with `collab_mcp_disabled`.
- **Tampered or corrupt managed config push**: node-side SHA-256, bundle digest, and credential checks fail before the symlink swap, leaving the previously active `current` version intact.
- **Offline desktop or WebUI on `read_browser`**: returns structured `{ status: 'unavailable' }` (desktop offline) or `{ status: 'unsupported' }` (WebUI cross-origin iframe) instead of throwing unhandled transport errors.
- **Hub database read-only (newer schema)**: `openShared` opens read-only so existing state remains inspectable without corrupting a newer schema.
- **A collaborating chat's agent whose session no connected hub has** (the hub that made it is away, or the node runs none): its tool calls answer `session_not_found` or `unavailable` as their results, and the agent goes on; `tools/list` fails while no hub is connected.
- **A wake the chat refuses, or whose turn fails**: the wake is `failed` and the agent's next queued wake runs; the message stays in the mailbox.
- **A first task the chat refuses** (`start_agent`, a starting `handoff`): the agent and its session stay, and the result says `firstTask: {delivered: false}` with the chat's error.

## Security

See the **Agent Collaboration** section in [SECURITY.md](../../SECURITY.md) for the full threat model and invariants. Resource bounds and retention rules are summarized in [deployment.md](../deployment.md#remote-resources).

## Testing

- `backend/features/collab/policy.test.ts` — workspace identity, first-wave agent kinds, same-workspace & cross-workspace policy, permission intersection, low-to-high detection, strict `(agentSession, objectId, action)` approval binding, non-transferable data rejection.
- `backend/features/collab/mailbox-wake.test.ts` — SQLite persistence, 16 KiB / 500 / 7-day retention bounds, delivery ID deduplication, opt-in wake, low-to-high wake suppression, max 3 chain wakes, max 1 queued auto-turn, workspace disable wake cancellation.
- `backend/features/collab/machine/mcp.test.ts` — a chat agent's MCP server on stdio relaying the hub's tools and calls through `collab.sock` as its session, tool calls to the hub that has the session and the rest to the newest, failures without a hub or node, cancellation closing the hub's stream, another uid's connection refused.
- `backend/features/chat/collab.test.ts` — the chats the routes make collaborate (new, fork, switch in a workspace whose switch is on) and their registration; the hub's own prompts as text content after every stored event, resolving at the ack or at the end of the turn that took them (queued, acked late), and failing with a refusal, a failed or cancelled turn, a withdrawn prompt or the signal's end.
- `backend/features/chat/machine/host/host.test.ts` (collaborating chats), `claude/session.test.ts`, `codex/appserver.test.ts`, `codex/session.test.ts`, `acp/adapter.test.ts` — the collaboration server at each start of a collaborating chat's agent, kept by the journal, as each adapter gives it.
- `backend/features/collab/principal.test.ts` — sessions bound to the caller that registered them: another paired device, the built-in windows or a node refused (`session_principal_mismatch`), re-registering another's id refused (`session_exists`), unauthenticated callers and `X-Collab-Node` refused, node-relayed calls over the node's own agent connection, spawned agents bound to their node, a collaborating chat's session bound to its node with its maker's origin and closed with the chat, `unknownSession` for a session the hub never registered; `backend/kernel/hublink/devicepolicy.test.ts` checks the same over real paired-device hublink sessions.
- `backend/features/collab/mcp.test.ts` — all 25 MCP tools, `start_agent`'s and a starting `handoff`'s first task after registration, wakes running until their turn ended, default OFF gating, mid-flight cancellation on MCP disable, `lines: 0` background `terminal.read` and hidden-terminal filtering, `read_browser` offline/WebUI/sanitization, Hub HTTP routes, view-only denial, and the managed config repository's folder told to administrators only.
- `backend/features/collab/managedConfig.test.ts` — Git versioning, path allowlist, credential rejection & scrubbing, digest-bound executable MCP publisher confirmation.
- `backend/features/collab/machine.test.ts` — atomic symlink swap, 3-version retention, checksum/credential refusal without breaking active version, session-only env injection leaving `$HOME` untouched, and node protocol wire test.
- `backend/features/collab/cdp.test.ts` & `desktop/src/browserCdp.test.ts` — isolated-world `read_browser` extraction, on-demand CDP 1.3 automation, strict per-action approval binding, immediate user takeover, and end-to-end stdio/hublink bridge wiring ([48](48-agent-browser-cdp.md)).
- `web/src/__tests__/collab.test.tsx` — workspace toggles, configuring a workspace by choosing among every machine and its workspaces by name (the machine and workspace shown by default, an id for a workspace not listed), live approval/`ask_user`/notification overlays, MCP-disable UI cancellation, wake opt-in, mailbox viewer, executable MCP confirmation UI, the managed config's folders in Finder (the hub's own machine only, not for a view-only page) or the file explorer, and complete `en`/`zh-CN` i18n parity.
