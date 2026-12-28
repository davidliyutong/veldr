# 39 · Nodes on shared machines

## Context

Several hubs can reach the same machine. They share [terminals](21-terminal-core.md), [layouts](22-terminal-protocol.md) and [chats](37-agent-chats.md) within a namespace. Each hub keeps its own settings, machine list, device pairings, vault, database and port forwards.

## Decisions

### Plugin code follows the hub session

Two hubs sharing a node may select different versions of the same plugin. Each transport admits its own inventory before accepting calls. A reconnect negotiates again, including a switch from SSH to QUIC. The node can reuse matching verified bytes across reconnects. Only the owning hub can withdraw a release, and another session using that release keeps its files. A pending plugin restart leaves the applied inventory unchanged. See [retention](../deployment.md#remote-resources).

The Rust node checks the offered inventory and associates verified admissions with that connection. Its resident Machine Extension Host starts before the first request. Startup declarations can load then. The build derives the other import functions from manifests and evaluation waits for an admitted call. Package workers keep per-release state isolated. A host failure withdraws the old inventory. Each retained session must confirm its selection again before calling plugins.

### The node is a service of its own

A detached Rust node listens on a private Unix socket. The hub reaches it [locally or over SSH](02-multi-machine-transport.md). The native `node dial` checks the running generation and hands the stream on without loading Bun. On a miss, it can start the node even when SSH socket forwarding is disabled. Probing a listener never starts a stopped terminal core. A node owned by one client would leave other hubs stranded when that client exited.

One node listens per namespace and host. [Idle shutdown](10-remote-resource-lifecycle.md#process-ownership) releases the node while terminal programs survive in detached holders or an existing herdr-core. A successor adopts them without changing the program responsible for [macOS disk access](16-desktop-packaging.md#full-disk-access-macos).

### Namespaces

`--node-instance` selects the namespace and defaults to the hub instance. The desktop and a headless hub launched without an explicit instance use the same default namespace. A host can run only one hub there because simultaneous writes to its configuration cannot be reconciled. Hold an exclusive lock that the OS releases on exit.

Keep runtime files separate by [host identity](40-shared-homes.md) even on shared homes. A terminal inventory describes one host and namespace. A disconnected or older node cannot establish that a core is empty.

### Draining nodes

A new listener can take over before the old node's clients leave. Keep a shared lease through session cleanup so an [offline terminal migration](21-terminal-core.md#offline-transition) can exclude both generations. Wait for nodes predating this lease to drain before migration.

### Upgrades without interruption

A compatible installed build can serve while a [verified replacement](42-typescript-backend.md#the-machine-side) is prepared. A failed installation leaves that session available. During takeover the old node releases the listener and hands over code-server. Existing streams can drain while hubs reconnect to the successor.

The previous node can release the terminal core socket while a hidden chat is its only terminal. Observe the running core before requesting handover. If the socket disappears and holders remain, reconnect them before admitting new sessions. A probe or an extension host restart confers no authority to start a stopped core.

A machine can stay ready throughout a connection change. Retire decisions tied to the previous session as soon as it starts draining. [Compatibility](../architecture.md#compatibility-across-releases) requires adoption of running terminals. Other operations can require an upgrade and must fail before writing if a peer cannot enforce their conditions.

## Security

Restrict the socket to its owner in a private runtime directory and check the peer's user ID. The node needs no TCP listener. SSH invokes the dial command with a fixed argument vector.
