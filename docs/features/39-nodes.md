# 39 · Nodes: one program on every machine

## Context

A machine's work lives on the machine: terminals in a terminal core ([21](21-terminal-core.md)), layouts in its documents ([22](22-terminal-protocol.md)), chats in a chat host ([37](37-agent-chats.md)). Several hubs (the desktop app's, a server's, development hubs) reach the same machine. Nothing listens on TCP there, ssh is the only way in, and herdr-core has no Windows build.

## Goals / non-goals

Goals: one program in two roles, a **node** (the machine's service, on a local socket: a stateless worker) and a **hub** (the server its clients reach, a client of nodes, [architecture](../architecture.md#product-model)); a hub reaches its own host's node as it reaches another machine's; several hubs share a node's terminals, workspaces and chats, as tmux clients share a server; upgrades never interrupt panes.

Non-goals: a node on Windows; configuration or users' state on the node (settings, keybindings, machines, vault and grants are each hub's); hubs sharing those; a node reachable without ssh.

## Design

### Roles

One executable, the hub's, is also its platform's machine build ([42](42-typescript-backend.md#the-machine-side)): `serve` and `desktop` are hubs; `node` is the node; `node dial`, run by ssh, pipes stdin/stdout to the node's socket, starting the node when none answers; `chat-host` runs as a hidden terminal of the terminal core. Code: `backend/machine/node.ts`, `backend/hosts/machine/cli.ts`.

### The node

- **Socket**: `node.sock`, 0600 in the namespace's 0700 runtime directory ([40](40-shared-homes.md)); a peer of another uid is closed. A connection's first line (`agentproto.NodeHello`) names the client's wish (`serve`, `stop`, `takeover`), hub and build; `serve` then carries one yamux session of the agent protocol.
- **One per namespace and host** (`node.lock`), started in a session of its own when none answers (log `<data>/hosts/<host>/node.log`, kept within 1 MiB while it runs), ending shortly after its last client, on `node stop` or once taken over. Its clients are its socket's connections and the sessions that came another way: a hub's session upgraded to QUIC, whose ssh connection then ends, keeps the node as long as it lasts. As it ends, it waits for its features' ends (code-server, the display, workers) at most 15 s and then exits, whatever still hangs.
- **Terminals do not depend on it**: every terminal of the node's own core lives in a detached `pty-holder` process of its own, which the next node adopts ([21](21-terminal-core.md)); herdr-core, the fallback, runs as a service of its own, which the node starts and stops (op `hc`) but never links. Either way a node crash or upgrade ends no terminal, and macOS privacy grants stay with the core's program, the `pty-holder` at its fixed path or herdr-core's executable ([16](16-desktop-packaging.md#full-disk-access-macos)).

### Several hubs

What concerns the machine runs once, in the node: one code-server (a hub's idle release stops it only while no other client uses it), history captures and AI usage fetches shared between the hubs' schedules, one window manager with one client in control ([14](14-gui-windows.md)). The node is stateless: settings, keybindings, machines, vault, grants and the hub database stay with each hub, on its host, in the data directory of its namespace there ([architecture](../architecture.md#product-model)); port forwards are each hub's, and each hub authorizes its own users ([08](08-web-access-and-security.md#users-and-authorization)). A vault request from the machine goes to every attached hub, and the first value one releases answers it ([30](30-variable-vault.md)); a VS Code bridge connection goes to the hub that last opened code-server; a terminal's `veldr open` goes to the hub whose client typed into that terminal last ([49](49-terminal-command.md)). On its own host a hub dials the node's socket directly (`backend/kernel/machines/transport/local.ts`): no ssh, no TCP.

### Namespaces

A node's namespace is the data directory and terminal core session (`~/.veldr`, `veldr-<host id>` by default). A hub's namespace is `--node-instance`, by default its `--instance` (which otherwise names only its ssh control directory and, in the desktop app, its Electron profile), keeping `dev` and `e2e-<random>` hubs apart from the user's. On the hub's own host the namespace's data directory also holds the hub's files (`backend/kernel/config/paths.ts`): settings, keybindings, machines list, vault and hub database. A namespace has one hub on a host: the hub holds `hub-<host>[-<id>].lock` beside its files while it runs, an exclusive SQLite lock the system drops when it ends, and a second hub of the namespace there does not start (`backend/kernel/config/hublock.ts`). The desktop app is instance `desktop` in the default namespace: it shares terminals with that namespace's hubs on other hosts, and on its own host its files are those of `veldr` run without `--instance`, which does not start while the app runs, nor the app while it runs; a `desktop` namespace left by earlier desktop builds is not touched, its terminal core running until stopped.

### Upgrades without interruption

A client compares builds (`newer` of agentproto). A node of its build or newer serves it, since the protocol only grows (AGENTS.md rule 7). An older node is taken over: the client starts `node --takeover`, the old node gives up socket, lock and code-server, tells its hubs to move (op `node.drain`) and ends once they left or the longest bounded request passed. A moved hub's streams reopen on the new session as after any lost stream, while the machine stays ready. Nodes of earlier releases are taken over the same way.

A hub whose build a machine does not have yet does not wait for it: it connects through the newest build the machine has (`node dial` of that build, which an older node serves or a node of it starts), so the machine is ready at once, installs its own build behind that session without showing progress, and then dials again (`Dialed.upgraded` of `backend/kernel/machines/machine.ts`, the same move as a drain): its build's `node dial` takes over from the older node. An install that fails leaves the machine on the build it has until it connects again; an older build whose node does not answer is passed over, and the build installed first, as on a machine without one.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| The local agent in the hub's process | The machine's service would end with one UI. |
| Terminals as the node's children | A node crash or upgrade would end every terminal; the node's own core serves them from detached `pty-holder`s instead. |
| `ssh -L` forwarding of the node's socket | Often disabled; cannot start a node. |
| systemd or launchd units for the node | Takeover needs two nodes at once. |
| Vault values on the node | Values would leave the UI hosts where they were entered. |
| Restarting the node on upgrade | Every machine would show disconnected. |

## Failure modes

- **Node crash**: clients reconnect; terminals and chats keep running; the next node adopts or reaps its code-server.
- **No node starts**: the client points at `node.log`; a stale lock is taken.
- **Takeover fails**: the client uses whichever node serves, or the next client starts one.
- **Install behind an older build fails** (no route to the release, the upload breaks off): the machine stays on the older node, logged, and tries again at its next connection.
- **Login session ended by the system** (`KillUserProcesses`): the node ends, the terminal core and chat host do not.

## Security

The node's socket admits only the user's processes (0600, 0700 directory, peer uid); nothing listens on TCP; ssh runs `node dial` with a fixed argument vector. Authorization and vault releases are each hub's own.

## Testing

`backend/machine/node.test.ts`, `vault.test.ts`; `backend/shared/proto/agentproto/agentproto.test.ts`; `e2e/tests/nodes.spec.ts` (two hubs sharing a node, a takeover while a terminal works on).
