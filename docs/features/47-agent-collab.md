# 47 — Agent collaboration, messages, and managed config

Agent collaboration lets the coding agents of chats work with one another and with the user: read and type into their workspace's terminals, start, message and stop other agents, open files, previews and pages ([48](48-agent-browser-cdp.md)), and ask the user. Each collaborating chat's agent gets the tools as an MCP server (the catalogue is `backend/features/collab/mcp.ts`; the routes are in [reference.md](../reference.md)). Managed config shares versioned skills, agents, rules and MCP servers with those agents.

## Context

An agent can be steered by what it reads (prompt injection), and agents differ in what they may do. Host-wide control for every agent would let one close the user's terminals, take the UI's focus, act in other workspaces or rewrite the user's `$HOME` configuration. Constraints from outside the code:

- An agent lists its MCP servers' tools once, when it starts; a server it did not get is silent, and the agent just has no tools.
- An agent's own MCP timeouts can be shorter than collaboration's waits (Codex's 60 s for a tool call, 10 s for a server's start).
- Models seldom read a mailbox unless told to.
- Any process of the same user on a machine can read another's environment.

## Decisions

### Off by default, per workspace

Collaboration MCP and Managed Config are switches of each workspace, `(hub, node, workspace)`, both off by default. Turning Collaboration MCP off refuses calls at once and cancels that workspace's deliveries of messages, approvals, questions to the user and waits. The hub verifies a workspace's identity, and binds what agents make (terminals, agents, panes) to their workspace. A terminal's workspace is the tab that holds it in its machine's layout; a terminal in no tab is in none, and the tools refuse it.

### Collaborating chats

Whether a chat collaborates is decided when it is made (a new chat, a fork or switch, a chat `start_agent` or `handoff` starts): by its workspace's switch and the caller's right to collaborate there (`operate` on the machine for the collab plugin). Turning the switch on later leaves existing chats as they are until the user enables collaboration for one, which restarts its agent (ending a turn it runs), since the server is given only at an agent's start; so the UI asks first.

- The chat host gives the agent a stdio MCP server (`veldr collab-mcp`) for its session at each start: Claude Code's `--mcp-config`, Codex's per-thread configuration overrides, an ACP agent's session parameters. It never writes the agents' configuration (the chat adapters' rule, `backend/features/chat/machine/adapter.ts`).
- Codex gets a tool timeout longer than the hub's longest approval plus a wait for a reply, and a startup timeout longer than the server's wait for its node and hub (`backend/hosts/machine/collabmcp.ts`): Codex's own would cut both, the second leaving the agent without its tools for its whole run.

### Callers and sessions

An agent session's id is no credential: every viewer sees it. Each session is bound to the principal that registered it, as its authenticated transport names it: `desktop` (the desktop app's built-in windows), `device:<id>` (a paired device, by its Noise IK key) or `node:<id>` (a node, by its agent connection). A call acts as a session only when it comes from that principal.

- A node's identity never comes from a request (`X-Collab-Node` is refused): a node relays its agents' calls over its own agent connection, and the hub takes the node from it.
- A session `start_agent` spawns is bound to the node its agent runs on, and keeps the principal its chain started from (`origin`), for which browser calls act ([48](48-agent-browser-cdp.md)).
- Rejected: a bearer secret per session in the agent's environment, which any process of the user can read and which works from anywhere once copied.
- Mobile devices are refused every collaboration route.

### The node's relay

The agent's MCP server asks the node through `<run>/collab.sock`, which serves only the user's own processes (by peer credentials). A node serves several hubs and a session is the hub's that registered it, so a tool call goes to the hubs newest first until one has the session. Because the agent lists its tools only once, a request that reached no hub (the node or a hub not there yet) is asked again for a while; a request a hub took is never sent twice.

### Whether an agent has its server

A server the agent did not get is silent, so the hub keeps, for each chat's session, whether its agent asked for its tools, and the UI shows it in the chat's header, the Agents tab and the workspace's row (injected, pending until the agent runs, failed after a grace, off with the switch).

### Per-user trust pool and sensitive-action confirmations

- **ADR revisit (flat per-user pool):** Earlier revisions had per-session permission tiers (`restricted` / `standard` / `full_access`), per-workspace `crossWorkspaceMode`, chain permission intersection, and privilege-escalation approval popups on agent-to-agent messages. Those popups blocked routine orchestration and added cross-cutting complexity without forming a real boundary across a user's own agents. They are removed in favor of a flat per-user trust pool: every session and workspace records its owning authenticated user (`ownerUser`; spawned children inherit their parent's `ownerUser`), and all MCP-enabled workspaces of the same user trust one another for agent discovery, messaging, spawning, and handoff without approval popups.
- **Strict user and machine boundaries:** Workspaces owned by a different user are unreachable (`workspace_unreachable`, never revealing whether they exist); disabled workspaces return `workspace_disabled`. Every MCP tool call checks the owning user's live `Caller.machineLevel` on the target node using the corresponding human route's operation category (`operate` for mutating calls), independently of the `/api/p/collab/*` HTTP routes, which also filter snapshots and guard writes by `Caller.machineLevel(nodeId, 'collab', 'collab')`.
- **Retained single-use confirmations (`SensitiveActionGate`):** Only actions touching user-owned resources still require single-use confirmation bound to `(session, object, action, workspace)`: every `browser_act` (even under Full Access), closing a user-owned terminal (`close_user_terminal`), operating a protected terminal (`protected_terminal`), stopping or deleting an agent not started by an agent in the same user's pool (`end_user_agent`), and changing UI focus (`ui_focus_change`, i.e. `focus: true`).
- Rejected: reusable session-wide approvals, under which one confirmation would authorize other objects, actions, or sessions.
- Messages and handoffs refuse credentials and approval or environment fields (`assertNoSecrets`): nothing hands secrets or confirmation tokens from one agent to another.
- In ACP `Auto` mode on a collaborating chat, the chat host auto-approves (`allow_once`) permission prompts only when the reported server name matches the exact built-in collaboration MCP server id injected on `session/new` and the tool name belongs to the fixed collaboration tool set (`COLLAB_TOOL_NAMES`). Managed config rejects server names colliding with built-in names or the reserved `<slug>-` prefix, and the harness compiler gives built-in servers strict precedence. If a user's own agent configuration declares a server with the same name as the built-in collaboration server, that configuration is under the user's control and outside what the host can guard against.

### Session supersession and handover

When an orchestrator hits a quota limit or switches models, workers already holding its session id or message ids would otherwise reply to the dead session. Supersession transfers a session's collaboration identity to a single successor within the same `ownerUser`:

- **Opt-in handover only:** `POST /api/m/:id/p/chat/switch` accepts `handover?: boolean` (default `false`), paired with "Switch & Handover" in the UI. Ordinary Switch leaves both chats independent (supporting comparison or branching from an earlier turn). With `handover: true`, the hub stops the source agent, marks the source chat read-only (history, fork, export, and ordinary switch stay available; mutating commands return `handed_over`), and atomically supersedes its collaboration session. MCP `handoff` invokes the same `supersedeSession` transaction.
- Registration must succeed before stopping the old agent during an explicit collaboration handover. If transfer fails before commit, the hub discards the provisional successor and permits retry. Once the collaboration link exists, even a failed notification must leave the successor intact.
- The hub retains the handover link until the source chat is deleted or its machine is forgotten. An age or count limit would allow old chats to become writable again after a restart when collaboration is disabled.
- **Single successor invariant:** `superseded_by` is written at most once. Handing over an already-superseded session to a different target returns `already_superseded` (409); repeating the same target is idempotent.
- **Atomic transfer & transparent routing:** In one SQLite transaction, `supersedeSession` marks the source session `ended` with `superseded_by`, reparents its agent-owned children in `collab_objects` to the successor (preserving tree view and `stop_agent` ownership), rewrites queued `collab_messages` to the successor, and migrates pending reply waiters. Subsequent `message_agent`, `reply`, and `handoff` calls resolve `resolveActiveSessionId` (bounded at 16 hops for cycle safety), deliver with an envelope note `(addressed to <from>, routed to your takeover session <to>)`, and return `{ deliveredToSessionId, redirectedFrom }`.
- **Active worker manifest via `DeliveryQueue`:** Rejected mutating `HandoffSeed` or extending `chatproto`, because `Op.Switch` already persists the seed and starts the new chat before the hub executes supersession. Instead, after `supersedeSession` commits, the hub enqueues a `normal`-priority system envelope through `DeliveryQueue` summarizing active workers and pending subjects, which works with every chat host version.

### Messages go into the receiver's work

No agent reads a mailbox: the hub delivers each message into its receiver's chat by priority, and exposes each session's `canSteer` capability alongside immediate delivery feedback (`effectiveDelivery`, `receiverState`, and a busy `hint`):

- `normal` (default): waits until the receiver finishes its current turn and is idle; never interrupts a working agent.
- `priority`: mid-turn nudge only when the receiver supports steering (`canSteer: true`, e.g. Claude Code and Codex); on ACP agents (`canSteer: false`, e.g. Antigravity, Kimi Code, Grok), falls back to waiting until idle (`effectiveDelivery: 'queued_until_idle'`) and returns an explicit `hint` pointing to `withdraw_message` + `priority: 'urgent'`.
- `urgent`: cancels only the receiver's in-flight turn (preserving full conversation history and other queued messages) and immediately starts a new turn with the message (`effectiveDelivery: 'interrupt_now'`).
- Rejected: a mailbox each agent reads (agents seldom read it unasked), silent fallback on non-steering agents without notifying the sender, and wakes each receiver opts into, at most three per chain (which ended a manager's delegation to its workers after three messages).
- Each message reaches its receiver once, by one way: a waiting call of the receiver takes it before a delivery does.
- The hub runs one turn of messages at a time in an agent, and starts, steers or interrupts an agent a bounded number of times an hour, so a runaway exchange slows instead of looping.
- Nothing is delivered into a workspace whose switch is off, to an agent whose automatic delivery the user turned off, or to an agent the user stopped, until the user resumes it; the messages wait.
- Messages are kept in the hub's database, not in memory, so replies found later and outboxes survive disconnects and hub restarts; they are bounded in size, count and age ([deployment.md](../deployment.md#remote-resources)).

### Seeing and ending the agents

- Nothing an agent makes is hidden: every agent it starts, terminal it runs and file, preview or page it opens opens in a tab of its workspace. The layout belongs to the pages ([22](22-terminal-protocol.md)), so the hub records the opening and a page places it. It opens behind the tab shown unless the agent asks for focus, which the user confirms.
- An agent never makes a port forward: a page it opens on a remote machine's loopback asks the user first.
- No session outlives its chat.
- The activity log keeps what each call did and to what, never what it carried (messages, typed text, commands, URLs).
- Stopping a workspace ends what collaboration runs there and keeps the user's chats; deleting its setup removes nothing while something could not be stopped, so a machine that is away keeps its setup until it is back. A machine the user removes takes its setups and config activations with it, so an id that comes back inherits nothing.

### The panel

- Every tab is named in the header's tab row (the kit's `PanelHeader`), never an icon alone: with only the shown tab named, switching tabs changed the row's width and pushed the header's buttons about. Managed Config, the administrators' tab, comes last, so it is the first to go into the row's "⋯" as the panel narrows.
- The tabs are the kit's views ([52](52-ui-components.md#panels)): any can show in a section of its own beside the tab shown, with its own New, Select and view options, and Refresh in every menu. The Agents tab's way to a first workspace opens the form under the Workspaces New where Workspaces is, the panel's header or its section's.
- Configuring a workspace is a popover under the Workspaces tab's New (or the empty state's button), not a card under the list: the card took the tab's height under every list for a form used once per workspace. It is a popover rather than a dialog because it destroys nothing; it has more fields than the kit's inline forms take, so it is the kit's `Popover` with a form, which keeps the keyboard until it is applied or dismissed.
- A row's buttons are one line that folds into its "⋯" (the kit's `ActionBar`), its menu and the empty space's menu (the tab's view options and Refresh) are the kit's list's, and Refresh is no button of its own: the hub's events keep the tabs current, so it is rarely needed.
- Every card fits the panel's narrowest width without blank space: its name is cut only when it alone is longer than the line, its badges going together to the next line before that; a setting's control goes under its name where the line has no room for both, as on the settings page; an agent's Settings keeps its text, so Show, Stop, Delete and Remove fold into "⋯" before it. The bar of buttons and a tab's choices above its list each have a row of their own: the kit's `ActionBar` takes its width as its flex basis, which in a card's column of lines is its height and leaves the buttons floating in a gap.

### Managed config

- The hub keeps a private Git repository of `skills/`, `agents/`, `rules/` and `mcp/*.json`, which administrators edit as files in the app's editor. The managed config is edited as files rather than in a form, and the hub follows the folders on its disk itself, so a save makes a version whether or not a page is open; where the platform refuses the watch, a page that shows the tab makes the version instead. A version is what is on disk, validated and committed unchanged; a file with a problem makes no version.
- Credentials are refused anywhere in it.
- An executable MCP server added or changed needs an administrator's confirmation bound to the bundle's digest. A version the hub makes on a save is never confirmed by the hub itself: it waits for an administrator.
- Versions are never pruned from the repository: each is a commit, the record of what ran where. An administrator may take a version off the list of versions, never the newest nor one a machine runs or keeps; its commit and tag stay.
- The user's stop of an agent holds the messages for it until the user resumes it; Resume after stopping several idle agents only lets those messages go again, the first starting the agent, since a stopped turn cannot be given back.
- A node verifies each file's and the bundle's digest before an atomic switch to the new version, and keeps the last few (cleaning up each pruned version's rendered agent directories alongside it). The hub is the sole authority on whether a workspace gets Managed Config: chats persist only their `workspaceId` (never the toggle), every start or wake request carries hub-stamped `managed: { enabled, version }` (absent or mismatched fails closed), and turning Managed Config off or deactivating a node immediately stops running chats that carry a managed version so stale MCP servers and rules end at once. The node compiles the active bundle on every start and wake through `AgentHarnessCompiler` (including `start_agent` sub-agents and chats waking from idle sleep), never writing `$HOME` or project files; the Managed Config tab displays each agent kind's per-feature `appliedReport` compatibility status (`native`, `preamble_injected`, `unsupported`). Managed `mcp/*.json` rejects built-in server names and the reserved `<slug>-` prefix. Rejected: writing into `~/.claude` or `~/.codex`, persisting the workspace toggle in chat metadata, or relying on one-shot startup env vars that disappear after idle sleep.

## Invariants

- The tools' background reads of terminals (`read_terminal`, `wait_for`) pass `lines: 0` and skip hidden terminals with `hidden()` (`backend/features/terminals/control.ts`, wired by `backend/hosts/common/collab-bridge.ts`; AGENTS.md).
- A call acts as a session only from the session's principal (`backend/features/collab/service/approvals.ts`), and targets only same-`ownerUser` workspaces on nodes authorized by `Caller.machineLevel`.
- A session has at most one supersession successor (`superseded_by` is write-once; `resolveActiveSessionId` caps chain traversal at 16 hops).
- The node writes each whole JSON reply to `collab.sock` before closing the connection, also one larger than the socket's send buffer (`endSocket` in `backend/features/collab/machine/mcp.ts`).
- Every collaboration route and setting is `owner: 'backend'` (`backend/kernel/ownership.ts`).

## Security

[SECURITY.md](../../SECURITY.md) ("Agent Collaboration") holds the guarantees: the workspace switches, approval binding, session principals, `collab.sock`, managed config's checks and the desktop browsers of remote hubs. The resources and their bounds are in [deployment.md](../deployment.md#remote-resources).
