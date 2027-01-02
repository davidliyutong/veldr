# 37 · Agent chats

## Context

A chat runs a coding agent headless on the machine that holds its files and sign-in. The native protocol lets clients track prompt acceptance, answer requests and resume work after disconnecting. Input sent through a [terminal preview](35-agent-native-view.md) has no such acknowledgement.

## Decisions

### The chat host

One [host per machine and namespace](42-typescript-backend.md#the-chat-host) runs detached from the machine plugin, with its own socket and idle lifetime. A terminal service shutdown must leave ongoing turns alone. It uses the interactive login environment because shell startup files often supply the agent's executable path. The node reaches it through a private socket. Recovery may stop a recorded process group only while a recorded member still belongs to it. Group IDs can be reused.

The Chat plugin carries the host as standalone ESM (`<host>/chat-host.mjs`, staged `0600` via atomic rename) using only `node:*` built-ins so it runs identically on Node (`>= 22.13`) and Bun (`>= 1.4`) while keeping `@anthropic-ai/claude-agent-sdk` strictly excluded and dynamically loaded from `<base>/claude-agent-sdk/`. Keeping this standalone bundle decoupled from the node's own embedded Bun runtime lets long-lived agent hosts stay insulated from core binary upgrades, honors host Node/Bun runtimes and explicit `VELDR_JS_RUNTIME` overrides, and keeps managed runtime provisioning on the shared dependency lifecycle. Launch resolves across three intentional tiers: (1) explicit `VELDR_JS_RUNTIME` or an existing system `node >= 22.13` / `bun >= 1.4` (`PATH`, common user installs) verified to load `node:sqlite` and `node:worker_threads`, (2) a verified managed `js-runtime` (`<base>/deps/js-runtime/<version>/`, official Bun archives across all six POSIX glibc/musl targets), or (3) the built-in `chat-host` from the same executable as a permanent zero-wait fallback rather than a temporary bridge.

No request waits for a runtime. When no external or managed runtime is ready, or when a runtime fails its startup readiness trial, the host starts as the built-in one immediately and the failed binary is quarantined for an hour. Background Tier 2 provisioning is triggered whenever the host fell back to Tier 3 without a healthy managed runtime (including after a Tier 1 trial failure), and is skipped when Tier 2 itself failed and is quarantined. Startup logs record the selected tier, source, runtime kind, and fallback reason uniformly, and `Hello.runtime` reports the active runtime serving `chat.sock`.

A runtime must not run code or settings of the directory it starts in, nor of the launching process's environment. Bun reads `bunfig.toml` (whose `preload` is code) and `.env` there, and `collab-mcp` starts in the agent's project, which may be an untrusted clone. Start every runtime through `plugins/chat/shared/runtimecommand.ts`. `NODE_OPTIONS` is the user's, so the host takes it back after its own start and the agents still see it.

For an existing hidden host from an earlier release, require both reserved name and label to hide it from [terminal clients](22-terminal-protocol.md), [detection](25-agent-detection.md) and [history](36-terminal-history.md). Any program can change a label.

The [SQLite journal](38-sqlite-state.md) supports transactional updates and [bounded retention](../deployment.md#remote-resources). Token increments are transient. Store a complete item before publishing its durable event so reattaching clients can recover without a token log. A failed append fails the chat to prevent a gap. A malformed snapshot cannot establish deletion. Keep the last complete state until a fresh snapshot covers the missing revision.

### Process ownership

Each agent, including a one-shot invocation, gets a separate [Pipe holder](../../native/veldr-holder/README.md#pipe) and private process group. Keep the holder executable pinned for this host’s lifetime. An upgrade of the terminal service can change the binary at its stable permission path while a chat is busy.

Register the group and process start identities before allowing the agent to execute. Report the agent’s PID and exit status. Keep stderr in a bounded diagnostic tail. SIGTERM and SIGKILL follow the adapter’s graceful shutdown deadlines. The holder owns those signals until its own exit is confirmed.

Closing a page or replacing a service leaves the run alone. Losing the chat host closes the ownership channel and ends the group. A successor checks the ledger, marks incomplete turns interrupted and discards unanswered approvals. Resume from a persisted session only on a new user message. Never reconstruct a session by replaying protocol input. An uncertain group identity blocks a duplicate launch.

### Host upgrades

Hubs of different versions can share a machine. The node caches a grant only for the selected package digest. At the same node version, the launcher compares the Chat plugin versions in the host handshake so a newer package can replace an idle process. Keep compatible newer hosts and request replacement only over the connection that proved the host older. Passive reads cannot start or replace a host.

A busy host can refuse shutdown. The node watches from an initial snapshot so it catches work completed before subscription. Allow queued turns to start before retrying. Only the host can confirm idleness. A command may already be running before its first journal entry or visible state change. Treat older hosts that cannot confirm idleness as unknown. Deferred upgrade watchers deduplicate via a non-blocking `<run>/chat.defer.lock` so concurrent opens do not exhaust service activation slots, and an older host whose shutdown was unconfirmed or unwatched returns a non-cacheable grant so the node does not permanently cache it. Once shutdown is accepted the node owns recovery even if the page leaves. Serialize replacement across overlapping nodes through the new host's handshake. A late restart reply cannot supersede the live watch's version and capabilities.

### Adapters

Use native protocols where an ACP bridge would lose plans, questions or permissions. Pin Claude's [Agent SDK](42-typescript-backend.md#claude-code) and Codex's experimental app-server schema. OpenCode's ACP server opens an unauthenticated TCP port, which rules it out for chat.

Only the [agent registry](35-agent-native-view.md#one-registry-of-agent-kinds) and host supply launch commands and environment. Validate client input at both hub and host. Answer unsupported requests with “method not found” so the agent never waits indefinitely. Advertise no ACP filesystem or terminal capability. Allow graceful exit before forcing termination so agents can clean up resources.

Apply [managed configuration](47-agent-collab.md#managed-configuration) per session. Preserve built-in server names and leave home and project files untouched. Start and resume Codex threads read-only and supply policy per turn because starting writable can persist folder trust. Clamp context and compaction settings to a known model limit. Omit them when the limit is unknown.

For ACP agents without native instructions, attach the preamble once to the first ordinary prompt actually dispatched. Compaction and withdrawn or reordered queue entries cannot consume it. Record delivery across sleep and wake. Cancellation ends the turn's permissions immediately. Shutdown may drain its final reply without starting queued work.

### What an agent may do

**Every [paired device](08-web-access-and-security.md) can answer a request.** The first valid answer wins. Resolve the actual pending question even after reopening a cached conversation. Mask secret answers outside the agent and keep stderr out of the journal.

Full mode requires the current machine setting `chat.allowFullAccess`. Start with Full disabled until the hub supplies policy. Recheck it after a mode change is acknowledged and when answering a plan. Revocation takes effect before waiting for storage. A delayed acknowledgement cannot reinstate Full or approve a waiting tool. Treat unknown permission modes as Full.

Remember the last non-plan mode for plan approval. Switching to Full can cover waiting requests and later requests in the same turn. Switching from Default to Accept Edits covers eligible file edits only. Never approve a plan as a side effect. Automatic approval requires a single-use option so the agent cannot persist permission.

Auto and Full are separate modes. Negotiate Auto with the running host. Where an agent lacks native Full, the host can combine its highest autonomous mode with single-use approvals. ACP automation requires a live turn. Between turns the user decides. If ACP offers only persistent choices, cancel the request. In Auto, require an exact match to the injected [collaboration](47-agent-collab.md#identity-and-trust) server and a known tool. The hub still checks sensitive actions separately.

Pi has no per-tool approval exchange. It requires Full and stops on revocation.

Project hooks and servers require separate folder trust from the agent or user. Pin host-approved folders by device and inode. Reject the home directory, its ancestors and directories others can change.

### Moving a conversation

Keep one writer per session. [Import](35-agent-native-view.md#switching-between-the-terminal-and-a-chat) waits for the CLI to leave. Continue in Terminal releases the chat's agent and reserves the transfer through detection. Retire outstanding work if the original machine or connection changes. Check the chat list before repeating an uncertain transfer.

Pi allows two writers to append independent branches silently. Only the host may resume its private session, with matching chat, UUID and project.

An agent switch carries a bounded, deterministic selection of attributed turns. An explicit [handover](47-agent-collab.md#session-supersession-and-handover) binds one successor. Publish a committed standalone link with the source so other clients can recover it after a lost reply.

A side chat requires a native fork through the latest finished turn. Disable the user's MCP servers for a separate Codex side process to avoid launching them twice. An ordinary fork can fall back to selected history after warning the user. Rewind requires native rollback.

### The hub and the page

Multiplex subscriptions to stay within browser connection limits. Bind history, commands and replay to their original attachment. Discovery can restart independently of an open pane. Verify a cached session link against the current chat, kind and session because chat IDs can outlive a session.

Desktop and [mobile](53-mobile-pwa.md#sync) order machine revisions within one connection. Combine a baseline with contiguous changes before publishing. Keep the first copy of each revision and bound both count and bytes. After overflow a snapshot must cover the highest discarded revision to prevent deleted chats reappearing. A gap makes a previously idle pane unsafe to reuse.

A lost reply can follow successful dispatch. Never resend automatically. Keep local text drafts separate from in-memory receipts since drafts can omit images and differ across windows. Commit text, attachments, file chips and inline mentions from one draft snapshot, and let a receipt consume only its original revision and explicit pending hand-offs so late receipts never clear post-send edits. Preserve its client ID for a manual retry. [Incoming work](07-agent-native-workflow.md#handing-work-to-agents) appends without sending.

Store each named draft under its own browser storage key (`<slug>.composerDraft.<id>`) rather than one shared list so per-process `localStorage` caching cannot let a flush for one chat clobber another chat's draft; keep per-key revision CAS, enforce count, character, and retention bounds across the key prefix while skipping locally dirty drafts, and import the legacy shared-list key once on hydrate before removing it. Never silently overwrite another window's active draft when concurrent edits diverge across `BroadcastChannel` or browser storage. A broadcast alone never proves persistence: adopted broadcasts stay unpersisted until storage holds that revision or the receiving window flushes them, and Load Theirs writes the adopted version to storage before reporting saved. A window does not treat a deleted storage entry as saved and re-persists its draft unless a clear for that revision arrives. Surface explicit conflict and unsaved states with recovery actions (compare, keep mine, load theirs, retry save, copy) rather than swallowing storage errors or leaving a CAS mismatch unpersisted without warning. Resolving a conflict (Keep Mine or Load Theirs) rechecks storage against the observed revisions before mutating or writing, and Keep Mine broadcasts from the local causal parent so peer windows retain their own drafts.

### Interaction constraints

The browser groups text edits for Undo and Redo. When a text edit also changes file references or attachments, replay those changes with the text in the same field. Keep independent attachment choices intact. Replacing or sending the draft ends that history so an old edit cannot attach a file to a new message.

Show refusal first but preserve the agent's number keys. Focus the card and disable [wheel stepping](52-ui-components.md#wheel-stepping) to avoid accidental approval. Keep terminal excerpts visible and editable because they may contain secrets. Wait for active turns before archiving since Undo cannot restore interrupted work. A chat can need [attention](53-mobile-pwa.md#notifications) without an open pane.

Only navigate from a diff with established line numbers. Preserve Unicode names in both ZIP headers and compare extracted paths after normalization because Apple's unzip can misdisplay a name it extracts correctly.

See [security guarantees](../../SECURITY.md#agents-and-chats) for the machine account's privileges.
