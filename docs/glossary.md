# Glossary

Terms whose meaning in this project is not obvious from the word. The components and protocols are mapped in [architecture.md](architecture.md).

- **Hub**: the server, one process that holds the configuration and the users' access and serves all its clients; it runs in the desktop app (`veldr desktop`) or headless (`veldr serve`).
- **Machine**: a computer whose terminals and files a hub reaches through its node; the hub's own host is one too.
- **Node**: the program each machine runs for its hubs (`veldr node`), stateless and shared by every hub of its namespace that reaches the machine ([39](features/39-nodes.md)).
- **Agent, machine side**: the part of the node that serves a hub's requests, hence `agentproto`, the hub ↔ node protocol; not a coding agent.
- **Coding agent**: a program such as Claude Code, Codex or an ACP agent, run in a terminal or headless in a chat; its kinds are the rows of `backend/shared/agents/kinds.ts`.
- **Session**: a coding agent's own conversation and its transcript on the machine; a hublink session is instead a client's connection to a hub, and a machine's ssh session the hub's connection to its node.
- **Agent status**: what detection says a coding agent is doing: `working`, `blocked` (waiting for the user), `done` (its turn ended) or `idle` ([25](features/25-agent-detection.md)).
- **Attention**: the sidebar's list of the agents and chats that wait for the user ([07](features/07-agent-native-workflow.md)).
- **Namespace, instance**: `--instance NAME` keeps a hub's data directory (`~/.veldr-NAME`), its nodes and its terminal core apart from those of other instances; the desktop app's instance, `desktop`, is the default namespace.
- **`<data>`, `<run>`, `<hostDir>`**: a namespace's data directory, which hosts sharing a home share; this host's private runtime directory (sockets, locks); this host's own persistent directory, `<data>/hosts/<host>` ([40](features/40-shared-homes.md)).
- **Machine build**: the executable a machine runs, the hub's own Bun executable for that platform, which the machine downloads from the hub's release or the hub uploads ([42](features/42-typescript-backend.md)).
- **Stage 1, Stage 2**: the build of the executables into `dist/` (`make build`), and the desktop app and installers built from it (`make desktop-app`, `make desktop-dist`).
- **Takeover**: a node of a newer build taking the machine's node socket from the running node, which hands its services over, so an upgrade interrupts no pane ([39](features/39-nodes.md)).
- **Terminal core**: the server of a machine's terminals on `<run>/hc.sock`, the node's own (a `pty-holder` per terminal) or herdr-core; the UI calls it the terminal service ([21](features/21-terminal-core.md)).
- **hc protocol**: the protocol both terminal cores speak, herdr-core's.
- **herdr-core**: an external terminal core the machine build carries, the fallback that a future release removes.
- **pty-holder**: the small C process that holds one terminal's PTY and process group, so the terminal outlives the node ([its README](../native/pty-holder/README.md)).
- **Layout document**: a machine's workspaces, tabs and split panes, kept by its terminal core so every client shows the same layout ([22](features/22-terminal-protocol.md)).
- **Observer**: a client attached to a terminal that only watches it: it neither types nor sets the terminal's size.
- **Hidden terminal**: a terminal the product runs for itself (the chat host's), told apart by its reserved name and label together and shown to no client.
- **Chat**: a coding agent run headless and drawn as a conversation in a pane, as opposed to the agent's own CLI in a terminal.
- **Chat host**: the machine's process (`veldr chat-host`, a hidden terminal) that runs coding agents headless for the chats and keeps their journal ([37](features/37-agent-chats.md)).
- **ACP**: the Agent Client Protocol, which several coding agents speak over stdio.
- **hublink**: the protocol between clients and hubs: a transport (L0), a multiplexer (L1) and a Noise IK session (L2) ([46](features/46-remote-mode.md)).
- **agentproto**: the protocol between a hub and a node: streams with a JSON header and reply over one multiplexed session per machine.
- **Publishing**: making a hub reachable by other devices (SSH relay, the WSS endpoint, the Cloud) through the `remote.*` settings.
- **Paired device**: a client whose Noise IK key the hub knows, with its user and device class; any other device may only ask to be paired.
- **Device class**: `desktop` or `mobile`; a `mobile` device reaches only what the Mobile PWA uses.
- **Socket owner**: a process of the hub's own account on `client.sock` directly, not relayed by `veldr dial`, which may run `veldr pair` and `veldr devices`.
- **Grant, level**: a grant gives a user, or everyone, a level (`view` < `operate` < `admin`) on the resources that carry a tag, or on all ([08](features/08-web-access-and-security.md)).
- **UI half, backend half**: the two owners of the hub's routes, events and settings: local preferences, keybindings and Web Apps (`ui`), and everything users share (`backend`); a desktop window of a remote hub takes each half from a different hub.
- **Cloud**: the optional, self-hostable Cloudflare Worker for accounts, the directory of hubs, WebRTC signaling and the push relay; never a party to hublink's encryption.
- **Feature, plugin**: a built-in part of the product with one shape on each side (the hub, the machine, the UI) and, for most, a switch; there are no third-party plugins ([27](features/27-plugins.md)).
- **Purpose**: what a feature uses a model for (`purpose.<id>`), each set to a provider and model of the AI providers' list ([44](features/44-ai-providers.md)).
- **Vault**: the variable vault, environment variables encrypted on the hub host and given to coding agents and terminals ([30](features/30-variable-vault.md)).
- **Seed directory**: a directory of files fetched in advance (`--seed-dir`) from which an air-gapped hub installs what it would otherwise download ([09](features/09-air-gapped-installs.md)).
