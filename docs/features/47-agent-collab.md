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

### Permissions and approvals

- In its own workspace an agent reads and types; closing a user's terminal, operating a protected terminal and changing the UI's focus always ask the user.
- Across workspaces it asks for each action unless the user gave its session Full Access; the guards above still ask.
- Along a chain an agent has the intersection of the sender's and the receiver's permissions. A message or handoff to an agent with more permissions than its sender goes in only once the user approved it, unless it replies to that agent's own message or the receiver started the sender.
- An approval is single-use and bound to `(session, object, action, workspace)`. Rejected: reusable session-wide approvals, under which one confirmation to close a terminal or focus a pane would authorize other objects, actions or sessions.
- Messages and handoffs refuse credentials and approval or environment fields: nothing hands privileges from one agent to another.
- An agent stops or deletes an agent another agent started in its own workspace without asking; any other (the user's chats, another workspace's) only after the user approved; never itself.
- In ACP `Auto` mode on a collaborating chat, the chat host auto-approves (`allow_once`) permission prompts only when the reported server name matches the exact built-in collaboration MCP server id injected on `session/new` and the tool name belongs to the fixed collaboration tool set (`COLLAB_TOOL_NAMES`). Managed config rejects server names colliding with built-in names or the reserved `<slug>-` prefix, and the harness compiler gives built-in servers strict precedence. If a user's own agent configuration declares a server with the same name as the built-in collaboration server, that configuration is under the user's control and outside what the host can guard against.

### Messages go into the receiver's work

No agent reads a mailbox: the hub delivers each message into its receiver's chat by priority. Normal messages go in once the agent is idle, all that wait in one turn; priority ones are steered into the turn it runs (right after that turn for an agent that does not steer); urgent ones interrupt it. The sender chooses whether to wait for the reply. The models decide what to do with a message; the hub decides only when it arrives.

- Rejected: a mailbox each agent reads (agents seldom read it unasked), and wakes each receiver opts into, at most three per chain (which ended a manager's delegation to its workers after three messages).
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
- Every card fits the panel's narrowest width without blank space: its name is cut only when it alone is longer than the line, its badges going together to the next line before that; a setting's control goes under its name where the line has no room for both, as on the settings page; an agent's Permissions keeps its text, so Show, Stop, Delete and Remove fold into "⋯" before it. The bar of buttons and a tab's choices above its list each have a row of their own: the kit's `ActionBar` takes its width as its flex basis, which in a card's column of lines is its height and leaves the buttons floating in a gap.

### Managed config

- The hub keeps a private Git repository of `skills/`, `agents/`, `rules/` and `mcp/*.json`, which administrators edit as files in the app's editor. The managed config is edited as files rather than in a form, and the hub follows the folders on its disk itself, so a save makes a version whether or not a page is open; where the platform refuses the watch, a page that shows the tab makes the version instead. A version is what is on disk, validated and committed unchanged; a file with a problem makes no version.
- Credentials are refused anywhere in it.
- An executable MCP server added or changed needs an administrator's confirmation bound to the bundle's digest. A version the hub makes on a save is never confirmed by the hub itself: it waits for an administrator.
- Versions are never pruned from the repository: each is a commit, the record of what ran where. An administrator may take a version off the list of versions, never the newest nor one a machine runs or keeps; its commit and tag stay.
- The user's stop of an agent holds the messages for it until the user resumes it; Resume after stopping several idle agents only lets those messages go again, the first starting the agent, since a stopped turn cannot be given back.
- A node verifies each file's and the bundle's digest before an atomic switch to the new version, and keeps the last few (cleaning up each pruned version's rendered agent directories alongside it). The hub is the sole authority on whether a workspace gets Managed Config: chats persist only their `workspaceId` (never the toggle), every start or wake request carries hub-stamped `managed: { enabled, version }` (absent or mismatched fails closed), and turning Managed Config off or deactivating a node immediately stops running chats that carry a managed version so stale MCP servers and rules end at once. The node compiles the active bundle on every start and wake through `AgentHarnessCompiler` (including `start_agent` sub-agents and chats waking from idle sleep), never writing `$HOME` or project files; the Managed Config tab displays each agent kind's per-feature `appliedReport` compatibility status (`native`, `preamble_injected`, `unsupported`). Managed `mcp/*.json` rejects built-in server names and the reserved `<slug>-` prefix. Rejected: writing into `~/.claude` or `~/.codex`, persisting the workspace toggle in chat metadata, or relying on one-shot startup env vars that disappear after idle sleep.

## Invariants

- The tools' background reads of terminals (`read_terminal`, `wait_for`) pass `lines: 0` and skip hidden terminals with `hidden()` (`backend/features/terminals/control.ts`, wired by `backend/hosts/common/collab-bridge.ts`; AGENTS.md).
- A call acts as a session only from the session's principal (`backend/features/collab/service/approvals.ts`).
- The node writes each whole JSON reply to `collab.sock` before closing the connection, also one larger than the socket's send buffer (`endSocket` in `backend/features/collab/machine/mcp.ts`).
- Every collaboration route and setting is `owner: 'backend'` (`backend/kernel/ownership.ts`).

## Security

[SECURITY.md](../../SECURITY.md) ("Agent Collaboration") holds the guarantees: the workspace switches, approval binding, session principals, `collab.sock`, managed config's checks and the desktop browsers of remote hubs. The resources and their bounds are in [deployment.md](../deployment.md#remote-resources).
