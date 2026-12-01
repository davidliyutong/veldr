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

All backend routes under `/api/p/collab/*` and all collaboration settings (`collab.mcp.default`, `collab.managedConfig.default`, `collab.approvalTimeout`, `collab.waitTimeout`, `plugins.collab.enabled`) carry `owner: 'backend'` (`backend/kernel/ownership.ts`, `backend/features/collab/settings.ts`). The UI plugin (`web/src/plugins/collab/`) renders live approval cards, `ask_user` dialogs, notifications, workspace switches, wake opt-in controls, a mailbox viewer, and a managed config publisher via `/ws` `plugin` broadcasts.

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

`POST /api/p/collab/sessions` binds the session to its caller; registering an existing id again is its own caller's only (another's is refused with `409 session_exists` and changes nothing). A request with no authenticated identity is refused (`401 unauthenticated`). Sessions registered before sessions were bound carry no principal, so no caller can act as them; they are registered anew under another id.

A node's identity never comes from a request: an HTTP request carrying `X-Collab-Node` is refused (`403 node_identity_refused`). A node relays its agents' calls over its own agent connection instead, as streams of op `collab.mcp` (one JSON-RPC request each, `createNodeCollabMcpRelay` in `machine.ts`); the hub takes the node's id from the connection (`ctx.agentStream`, `serveNodeMcp` in `hub.ts`), lets it act only as the sessions bound to `node:<id>` and audits each call as `collab.mcp` with its `machine`. Mobile devices are refused every Collaboration route ([08](08-web-access-and-security.md#users-and-authorization)).

### MCP tools (`mcp.ts`, `service.ts`, `browser.ts`)

`POST /api/p/collab/mcp` speaks MCP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`) for 27 tools:

- **Identity & discovery**: `whoami`, `guide`, `list_node`, `read_node`, `list_terminal`, `read_terminal`, `list_agent`.
- **Terminal operations**: `send_text`, `send_keys`, `wait_for` (default 30 s, max 120 s), `run_in_pane`, `close_terminal`. Background screen reads (`read_terminal` and `wait_for`) unconditionally pass `lines: 0` to `herdr-core` and skip hidden terminals (`buildCollabTerminalBridge` in `backend/hosts/common/collab-bridge.ts`).
- **Agent collaboration**: `message_agent`, `inbox`, `reply`, `wait_for_reply` (default 30 s, max 120 s), `start_agent` (first-wave kinds: `claude`, `codex`, `agy`, `kimi`, `grok`), `handoff`.
- **Files, preview & web**: `open_file`, `open_preview`, `open_browser`, `list_browser`, `read_browser`, `browser_act`, `browser_takeover_status`. `read_browser` and `browser_act` route through `buildCollabDesktopBrowserBridge` (`backend/hosts/common/collab-bridge.ts`) over the desktop stdio or hublink control channel to `desktop/src/browserExtractor.ts` and `desktop/src/browserCdp.ts` ([48](48-agent-browser-cdp.md)), returning `unavailable` when desktop is offline and `unsupported` in WebUI, while defensively stripping form values, hidden elements, Hub origins, and auth/cookie/token data.
- **User communications**: `notify_user`, `ask_user`.

### Mailbox, wake controller & managed config (`store.ts`, `wake.ts`, `managedConfig.ts`, `machine.ts`)

- **Mailbox**: stored in `collab_messages` inside `hub-<host>[-<id>].db` (`openShared`), enforcing `16 KiB` max body size, `500` messages per recipient mailbox (oldest read evicted first), and `7`-day retention pruned on read, write, and hourly maintenance.
- **Wake controller**: requires recipient `wakeEnabled` opt-in (default OFF), deduplicates by `(targetSessionId, deliveryId)`, suppresses low-to-high privilege escalation, caps automatic wakes at `3` per `chainId`, caps queued auto-turns at `1` per agent, and aborts all queued/running wakes immediately when the workspace's Collaboration MCP toggle is turned off.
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

## Security

See the **Agent Collaboration** section in [SECURITY.md](../../SECURITY.md) for the full threat model and invariants. Resource bounds and retention rules are summarized in [deployment.md](../deployment.md#remote-resources).

## Testing

- `backend/features/collab/policy.test.ts` — workspace identity, first-wave agent kinds, same-workspace & cross-workspace policy, permission intersection, low-to-high detection, strict `(agentSession, objectId, action)` approval binding, non-transferable data rejection.
- `backend/features/collab/mailbox-wake.test.ts` — SQLite persistence, 16 KiB / 500 / 7-day retention bounds, delivery ID deduplication, opt-in wake, low-to-high wake suppression, max 3 chain wakes, max 1 queued auto-turn, workspace disable wake cancellation.
- `backend/features/collab/principal.test.ts` — sessions bound to the caller that registered them: another paired device, the built-in windows or a node refused (`session_principal_mismatch`), re-registering another's id refused (`session_exists`), unauthenticated callers and `X-Collab-Node` refused, node-relayed calls over the node's own agent connection, spawned agents bound to their node; `backend/kernel/hublink/devicepolicy.test.ts` checks the same over real paired-device hublink sessions.
- `backend/features/collab/mcp.test.ts` — all 25 MCP tools, default OFF gating, mid-flight cancellation on MCP disable, `lines: 0` background `terminal.read` and hidden-terminal filtering, `read_browser` offline/WebUI/sanitization, Hub HTTP routes, and view-only denial.
- `backend/features/collab/managedConfig.test.ts` — Git versioning, path allowlist, credential rejection & scrubbing, digest-bound executable MCP publisher confirmation.
- `backend/features/collab/machine.test.ts` — atomic symlink swap, 3-version retention, checksum/credential refusal without breaking active version, session-only env injection leaving `$HOME` untouched, and node protocol wire test.
- `backend/features/collab/cdp.test.ts` & `desktop/src/browserCdp.test.ts` — isolated-world `read_browser` extraction, on-demand CDP 1.3 automation, strict per-action approval binding, immediate user takeover, and end-to-end stdio/hublink bridge wiring ([48](48-agent-browser-cdp.md)).
- `web/src/__tests__/collab.test.tsx` — workspace toggles, live approval/`ask_user`/notification overlays, MCP-disable UI cancellation, wake opt-in, mailbox viewer, executable MCP confirmation UI, and complete `en`/`zh-CN` i18n parity.
