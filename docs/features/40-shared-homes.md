# 40 · Homes several hosts share

Hosts that mount one home (on clusters often one NFS export) share a namespace's data directory without seeing each other's sockets, locks, processes, executables or terminal cores.

## Context

A machine's state is in the user's home (`~/.veldr[-<instance>]`, [02](02-multi-machine-transport.md)), yet sockets, locks, pid files, running executables, SQLite's write-ahead log and the terminal core's session are one host's. macOS changes a host's name with the network. Non-goal: sharing terminals or code-server between hosts.

## Decisions

### The host is named by its machine id

`hostid.id` (`backend/shared/host/hostid.ts`) is 8 hex digits of a hash of the host's machine id (`/etc/machine-id`, macOS's platform UUID, Windows's `MachineGuid`), which survives renaming; a host without one has only its sanitized name. The terminal core's session (`veldr[-<instance>]-<id>`), the runtime directory and the files kept per host are named with it. Rejected: a generated id kept in the data directory (every host of a shared home would read the same one) and the host's name in runtime paths (macOS changes it with the network).

### Three kinds of directory

`backend/shared/host/hostdirs.ts` lays them out:

- **Runtime**, host-local and 0700: sockets, locks, pid files. In `/run/user/<uid>/…` when that directory is the user's and private, looked up itself rather than through `XDG_RUNTIME_DIR`, which non-login processes lack; else `<data>/run-<id>`; under `/tmp` when socket paths would be too long. Rejected: `/tmp/<slug>-<uid>` (periodic cleanups remove a lock there, letting two nodes run) and detecting network file systems with `statfs` (a probe whose answer changes would move a running core's socket).
- **This host's**, `<data>/hosts/<host>/`: executables replaced while another host runs them, code-server's state, logs.
- **Shared**, `<data>/`: what is named per host (databases, [38](38-sqlite-state.md); the hub's lock, so each host runs one hub of the namespace, [39](39-nodes.md#namespaces)) or by content (agent builds), and the hub's files (settings, keybindings, machines, vault), which the namespace's hubs on every host of the home share.

Another host's directory unused for long loses its files except the terminal cores' executables, since a process may still run from them and removing one on NFS would end it ([deployment](../deployment.md#remote-resources), `backend/machine/housekeeping.ts`).

### The host's name in its files

Releases before the id named per-host files and directories with the host's key, `<name>-<hash of its machine id>`, so a host whose name changed has several. `backend/shared/host/hostentry.ts` finds a host's entry before one is made:

- The entries of this machine are the one named with its id and those named with a key it had under any name (the hash ends them all); another host's never match.
- None: a new one, named with the id. One: that one, under the name it has; nothing is renamed, since a node, chat host or terminal core of an earlier release may hold it open (a renamed database would get a write-ahead log under the old name).
- Several: the one written last. The others stay untouched and are logged when the hub starts: nothing merges them, since their rows contradict each other (for example, paired devices), and the user chooses by moving files ([deployment](../deployment.md#files)). Pruning skips them.
- The hub takes the locks of all of this machine's names, so a hub of an earlier release and one of this build never run side by side on one host, whichever starts first.

## Invariants

- A process keeps the entries it found until it ends. The Rust node (`native/rust/crates/host/src/paths.rs`) is the runtime authority on machines: it passes its resolved directories and `hostId` to child Bun hosts over `CORE_CONTROL_FD` (and `--host` to `chat-host`), while TypeScript (`hostid.ts`, `hostdirs.ts`, `hostentry.ts`, caching `machineID()` per process) derives paths only without a Rust parent and must stay parity-tested with Rust. The node refreshes its own build, host directory and terminal database timestamps even when no machine plugin runs. Other hosts rely on those timestamps during cleanup.
- The runtime directory is the user's and 0700, created or checked to be so, never a link.
- Clones with one machine id and name act as one host; a clone needs a new machine id (`systemd-machine-id-setup`).
