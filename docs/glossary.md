# Glossary

See [architecture](architecture.md) for how the components fit together.

## Hubs and devices

- **Hub** — the server that stores configuration and serves clients, built into the desktop or running headless.
- **Machine** — a Linux or macOS computer the hub reaches through its [node](features/39-nodes.md). The hub host can itself be a machine.
- **[Node](features/39-nodes.md)** — the Rust service shared by hubs on one machine in a namespace. It accepts **agentproto** requests and routes them to native operations, machine plugins or independent services.
- **[Extension host](architecture.md#service-and-plugin-lifetimes)** — the process running plugin code. A hub keeps its Bun workspace host running. A node can release its Bun machine host when idle. The desktop's local host is an Electron utility process.
- **[hublink](features/46-remote-mode.md)** — the protocol for connecting clients to a hub. A hublink **session** is one authenticated connection.
- **Publishing** — enabling remote connections through SSH, WSS or the Cloud.
- **[Paired device](features/08-web-access-and-security.md)** — a client whose registered Noise IK key gives it full hub and machine access until revoked.
- **Device class** — desktop or mobile. Class affects session replacement and notification delivery. Both classes have the same access.
- **Socket owner** — a local process connecting directly to `client.sock` for pairing and device management. SSH relays require Noise authentication.
- **UI half and backend half** — the local desktop supplies preferences, shortcuts and Web Apps. The selected hub supplies shared workspace data and operations.
- **Cloud** — the optional service for accounts, hub discovery, WebRTC signaling and encrypted push delivery. Hublink encryption ends at the device and hub.

## Terminals and conversations

- **[Terminal core](features/21-terminal-core.md)** — the machine's terminal service at `<run>/hc.sock`. The node's own core and the external fallback **herdr-core** speak the same **hc protocol**.
- **[veldr-holder](../native/veldr-holder/README.md)** — a Zig supervisor for one process group. PTY mode preserves a terminal across node and core replacement. Pipe mode keeps a chat agent's standard streams separate and stops the group when the Chat Host disappears.
- **[Layout document](features/22-terminal-protocol.md)** — the workspaces, tabs and panes a machine's terminal core shares among clients.
- **Observer** — a terminal attachment that watches without typing or resizing.
- **[Coding agent](features/35-agent-native-view.md)** — a program that works in a terminal or headless chat. Its **session** is a conversation recorded on the machine.
- **[Agent status](features/25-agent-detection.md)** — whether an agent is working, blocked on input, done with a turn or idle. **[Attention](features/07-agent-native-workflow.md)** lists agents and chats waiting for the user.
- **[Chat](features/37-agent-chats.md)** — a conversation with a headless agent. The **Chat Host** is an independent service in the machine's namespace. It owns agent sessions, approvals and the chat journal.
- **Hidden terminal** — a terminal used by an older chat host, identified by its reserved name and label together.
- **ACP** — Agent Client Protocol, used by several coding agents over stdio.
- **[Full mode](features/37-agent-chats.md#what-an-agent-may-do)** — an agent permission mode available only when enabled for the machine. Device pairing alone leaves that choice unchanged.

## Installation and configuration

- **Instance and namespace** — `--instance` separates hub data and runtime resources. The desktop uses the default namespace. Hubs with the same `--node-instance` share nodes, terminals and chats.
- **[`<data>`, `<run>` and `<hostDir>`](features/40-shared-homes.md)** — the namespace's data directory, the host's private runtime directory and the host's persistent directory under `<data>/hosts/`.
- **[Machine build](features/42-typescript-backend.md)** — the hub executable built for the machine's platform. **Takeover** transfers the node socket to a newer build while terminals keep running.
- **Stage 1 and Stage 2** — building executables into `dist/`, then packaging the desktop and installers.
- **[Plugin](features/27-plugins.md)** — a feature package that contributes to the hub, machine or UI.
- **[Purpose](features/44-ai-providers.md)** — a task for which a feature selects a model and provider.
- **[Vault](features/30-variable-vault.md)** — encrypted environment variables on the hub host for terminals and coding agents.
- **[Seed directory](features/09-air-gapped-installs.md)** — downloads prepared for an offline installation.
