# 39 · Nodes: one program on every machine

One executable in two roles: a **node**, the machine's stateless service on a local socket, and a **hub**, the server its clients reach and a client of nodes ([architecture](../architecture.md#product-model)). Several hubs share a node's terminals, workspaces and chats, as tmux clients share a server, and upgrades never interrupt panes.

## Context

A machine's work lives on the machine: terminals in a terminal core ([21](21-terminal-core.md)), layouts in its documents ([22](22-terminal-protocol.md)), chats in a chat host ([37](37-agent-chats.md)). Several hubs (the desktop app's, a server's, development hubs) reach the same machine. Nothing listens on TCP there and ssh is the only way in. The machine side runs on Linux and macOS only ([42](42-typescript-backend.md#the-machine-side)).

## Decisions

### The node is a service of its own

- `node` runs detached in a session of its own, one per namespace and host (`node.lock`), started by whichever client finds none answering (`node dial`, which ssh runs, pipes stdio to its socket) and ending shortly after its last client (`backend/machine/node.ts`). Rejected: the machine's service in the hub's process, which would end with one UI; systemd or launchd units, since a takeover needs two nodes at once; `ssh -L` to the node's socket, often disabled and unable to start a node.
- A hub reaches its own host's node as it reaches another machine's, through the node's socket directly (no ssh, no TCP; `backend/kernel/machines/transport/local.ts`).
- Terminals do not depend on the node: every terminal of the node's own core lives in a detached `pty-holder` that the next node adopts, and herdr-core, the fallback, is a service the node starts and stops but never links. A node crash or upgrade ends no terminal, and macOS privacy grants stay with the core's program ([16](16-desktop-packaging.md#full-disk-access-macos)). Rejected: terminals as the node's children.

### Stateless node, state with each hub

Settings, keybindings, machines, the vault, grants and the hub database stay with each hub on its host; port forwards are each hub's, and each hub authorizes its own users ([08](08-web-access-and-security.md#users-and-authorization)). Rejected: vault values on the node, which would leave the hosts where they were entered. What concerns the machine runs once in the node, shared among its hubs: one code-server, history captures and AI usage fetches, one window manager with one client in control ([14](14-gui-windows.md)). A request from the machine goes to a hub its feature chooses: a vault request to every attached hub ([30](30-variable-vault.md)), a terminal's `veldr open` to the hub whose client typed into that terminal last ([49](49-terminal-command.md)). Non-goals: a node on Windows, configuration or users' state on the node, and a node reachable without ssh.

### Namespaces

A node's namespace is its data directory and terminal core session (`~/.veldr` and `veldr-<host id>` by default). A hub's namespace is `--node-instance`, by default its `--instance`, so `dev` and `e2e-<random>` hubs stay apart from the user's. On the hub's own host the namespace's data directory also holds the hub's files (`backend/kernel/config/paths.ts`), and a namespace has one hub on a host: the hub holds `hub-<host>[-<id>].lock` beside its files, an exclusive SQLite lock the system drops when the process ends, and a second hub of the namespace there does not start (`backend/kernel/config/hublock.ts`), since nothing reconciles two hubs' writes to those files. The desktop app is instance `desktop` in the default namespace: it shares terminals with that namespace's hubs on other hosts, and on its own host its files are those of `veldr` run without `--instance`, so only one of the two runs at a time.

### Upgrades without interruption

- The protocol only grows (AGENTS.md rule 7), so a node of the client's build or newer serves it, and an older one serves it until a node of the client's build takes over: the client starts `node --takeover`, the old node gives up socket, lock and code-server, tells its hubs to move (op `node.drain`) and ends once they left or the longest bounded request passed; the moved hubs' streams reopen on the new session while the machine stays ready. Nodes of earlier releases are taken over the same way. Rejected: restarting the node on upgrade, which would show every machine disconnected.
- A hub whose build a machine does not have yet connects through the newest build the machine has, so the machine is ready at once, installs its own build behind that session and dials again (`Dialed.upgraded` of `backend/kernel/machines/machine.ts`), its build's `node dial` taking over. An install that fails leaves the machine on the build it has until it connects again.

## Security

The node's socket admits only the user's processes: `node.sock` is 0600 in the namespace's 0700 runtime directory ([40](40-shared-homes.md)), and a peer of another uid is closed. Nothing listens on TCP on a machine; ssh runs `node dial` with a fixed argument vector.
