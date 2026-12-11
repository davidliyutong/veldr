# 37 · Agent chats

A chat runs a coding agent headless on a machine through the agent's own protocol and draws its conversation in a pane, so the page can stream its text, answer its permissions and confirm a message when it is sent, which an agent in a terminal ([21](21-terminal-core.md), [35](35-agent-native-view.md)) does not allow.

## Context

The agents' headless protocols are Claude Code's Agent SDK (stream-json and control requests on stdio), Codex's app-server (JSON-RPC on stdio) and the Agent Client Protocol of Antigravity, Kimi Code and Grok. A kind has a chat when its row in `backend/shared/agents/kinds.ts` has a chat spec; only the adapter's name reaches the page.

Constraints: an agent runs where its files are, as the user, with the user's sign-in; nothing listens on TCP on machines; whatever is started has an owner and an end and whatever is written a bound ([10](10-remote-resource-lifecycle.md), [deployment](../deployment.md#remote-resources)); a session survives the page, the hub, ssh and the agent going away. Claude Code's and Codex's protocols are unspecified or experimental, so both are pinned to recorded versions (the Agent SDK's version, [42](42-typescript-backend.md#claude-code); Codex's schema in `spec/codex-app-server`).

## Decisions

### The chat host

- **A long-lived process of the product's own per machine and instance**, the `chat-host` command, run as a hidden terminal of the instance's terminal core, so ssh, the node, the hub and the agents may come and go. Rejected: the host as a child of the node's agent (it would die with every ssh drop and hub restart); a socket or port the hub reaches directly (nothing listens on TCP; the node's stream to `chat.sock` suffices). Its process model is in [42](42-typescript-backend.md#the-chat-host).
- **Upgrades never alternate.** A node asks an idle host of an older build to make way and uses a newer one, or one of its own commit, while it speaks this protocol, so two hubs of different builds that reach one machine do not keep replacing each other; a host refuses to make way while a chat is busy. Socket, protocol and journal stay compatible across releases, so a newer host takes over an older one's chats (AGENTS.md rule 7).
- **Agents get the environment of the user's interactive login shell** (`host/env.ts`): the terminal core reads no startup files, and the agents' programs are on the `PATH` only those files set.
- **What a killed host left is ended only when provably its own.** Every program the host starts leads a process group on record in the run directory; the next host and the node's housekeeping end a recorded group only while a process on record is still in it, and leave a group they cannot prove alone rather than signal on a guess (`machine/groups.ts`'s header has the argument).
- **The journal is SQLite** (`chat-<host>.db`, [38](38-sqlite-state.md)), not JSONL per chat: bounds and eviction would need crash-safe rewriting of their own, and SQLite gives transactions.
- **Streamed increments are live, never stored.** When an item completes, one stored event with its whole state replaces them, so the log does not hold every token and a client that reattaches from its last sequence number still gets partial items whole.

### Adapters

- **One adapter per protocol** (`claude`, `codex`, `acp`), each following the rules in `backend/features/chat/machine/adapter.ts`'s header comment: argv and environment from the kind's row and the host, never from a client; "method not found" for every request not served; the user's configuration never written; the agent ended gracefully before any SIGKILL; full-access mode values marked, unknown ones counted as full.
- **Rejected: ACP for every agent.** Claude Code and Codex speak it only through third-party adapters, without their permissions, plans, questions, effort and usage.
- **Rejected: the Agent SDK in a Node sidecar.** It would need a Node runtime on every machine; the machine side runs on Bun, which loads the SDK itself.
- **Codex threads start read-only and each turn carries its mode as policy**: a thread started writable records its directory in `~/.codex/config.toml` as trusted (`codex/config.ts` has why each mode maps as it does).
- **The ACP client offers no file system or terminal capability**, so every request of the agent but a permission is answered "method not found".
- **OpenCode has no chat**: `opencode acp` listens on a TCP port without authentication.
- Non-goals: agents that need a terminal, editing the agents' configuration, and subagents' conversations as chats of their own (they are events of their chat, with its permissions).

### What an agent may do

- **Full access is off unless the machine allows it** (`chat.allowFullAccess`, per machine). The host refuses full-access values, sets back an agent that switches itself to one, and does not take the setting from its journal: it refuses them until the hub has sent the machine's settings.
- **Nothing the user answers is saved in the agent's configuration**: "allow for this session" writes no setting, models and effort are set through the protocol rather than a slash command that saves them, and approvals never map to the amendments Codex saves.
- **Project settings (hooks, MCP servers) load only in trusted folders**: one the agent trusts itself or the user trusted through the host. The host refuses `/`, the home and its ancestors and folders others may change, and pins each trusted folder by device and inode (`host/trust.ts`).
- **The first answer of any client wins**, and answers to secret questions are masked everywhere but to the agent, the journal included.

### Moving a conversation

- **Two processes never write one session.** The page refuses a session a terminal's agent runs, the host one another process runs (`in_terminal`); **Continue in Terminal** ends the chat's agent first, and the host imports what the terminal did when the chat is used again.
- **Switching agents carries context selected deterministically from the journal**, within a budget, not a model's summary, each turn attributed to the agent that wrote it (`host/handoff.ts`).
- **A side chat (`/btw`) is only the agent's own fork** of the session through its newest finished turn, so the chat's running turn goes on untouched; where the agent cannot fork there the request is refused, since a chat seeded with a digest would be another conversation. An ordinary fork falls back to seeding a new chat after a warning; rewind needs the agent's own rollback. Codex runs a side chat in an app-server of its own, which would start the user's MCP servers a second time for one question: the adapter reads their names (`config/read`) and keeps them off for that thread by request, never by writing the user's configuration; the session's own servers (collaboration's) stay.

### The hub and the page

- **One WebSocket per page carries every chat of every machine**, since browsers allow six HTTP/1.1 connections per origin; each subscription is its own connection to the host, so one that falls behind is dropped and reattached without stalling the others.
- **Authorization is per attach and per command**, by the user's level on the chats of the machine each names, and applies at once when the grants change (the subscription ends and the page attaches again in its new mode), not by the level of the request that opened the WebSocket ([08](08-web-access-and-security.md)).
- **A GET never starts a host, and a viewer starts nothing**: listing the agents or their sessions may run the agents' programs, so both are refused below `operate`, as is the agents' stderr.
- **Menus offer only the agents a machine can start**: while the chat plugin is on, a page that may make changes asks each machine once it is ready, starting its chat host to ask when none serves (the host then idles out), and again when a workspace is made. Offering every enabled agent until the machine had answered was rejected: a machine whose host was not running never answered a GET, so its menus listed agents whose programs it lacks.
- **Chats are agents to the attention inbox**: they count in the badge and notifications as terminal agents do, also without an open pane ([27](27-plugins.md), [53](53-mobile-pwa.md#notifications)).
- **The conversation view takes its chat through a source interface** (`ChatSourceCore`, `web/src/conversation/chatSourceCore.ts`, with transport-agnostic wire contracts in `web/src/conversation/chatProtocol.ts`): the desktop app's source is the page's WebSocket and routes, the Mobile PWA's its session's operations ([53](53-mobile-pwa.md)), so both draw one view without the Mobile PWA importing the chat plugin.
- **An unsent draft is kept in the browser's storage**, bounded, without images (`conversation/composer/drafts.ts`): unlike sent prompts, which the journal brings back, it exists nowhere else.
- **Hiding an earlier session is the user's own list only**: the hub keeps per user which sessions they hid and marks them in the listing, never touching the agent's files, which other tools and users still read; a hub of an earlier release lists no such mark and the page offers no Hide.
- **Several chats export as one zip** of the files each would download alone, stored without compression and made in the page, so no dependency and no new route; a read-only page selects chats for this alone.
- **A diff line opens its file at that line only where the line's place is known**: a patch's hunks number their lines, and a new file's text is the whole file; an edit's old and new texts are fragments whose place only the agent knows. Claude Code reports its edit's hunks (`structuredPatch`), which the transcript mapping turns into a patch (`backend/shared/agents/transcript/claude.ts`), so its edits can be followed from the chats of nodes of this build on.
- **The same object has the same menu wherever it shows** (a file link in a transcript has the File Explorer's menu of a path; `conversation/transcriptMenu.tsx`), so menus are shared, not written per surface.

## Invariants

- A chat's events reach its clients only once stored, and an event the journal refuses fails the chat, so a log never has a gap (`host/journal.ts`).
- A terminal the product runs for itself is hidden only by its reserved name and label together (`hidden` of `backend/shared/proto/agentproto/hidden.ts`); a label alone, which any program can set, hides nothing. The terminal protocol ([22](22-terminal-protocol.md)), agent detection ([25](25-agent-detection.md)) and terminal history ([36](36-terminal-history.md)) all skip it by that function.
- What runs on the machine is the kind's command from the registry; no command line, path or variable comes from a client, and a client's input is checked on the hub and again by the host.

## Security

Chats run agents as the user, as terminals do, through a long-lived product process reached only through the run directory (0700, socket 0600) and the node's stream; pages reach it only through the hub's guarded routes and WebSocket. Secret answers and the agents' stderr are never stored, and stderr reaches only clients that may change the chat. See the chat host's rows in [SECURITY.md](../../SECURITY.md).
