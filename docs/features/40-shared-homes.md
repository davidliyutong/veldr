# 40 · Homes several hosts share

## Context

A machine's state is in the user's home (`~/.veldr[-<instance>]`, [02](02-multi-machine-transport.md)), on clusters often one NFS export every node mounts; yet sockets, locks, pid files, running executables, SQLite's write-ahead log and herdr-core's session state are one host's.

## Goals / non-goals

Goals: hosts share one home without seeing each other's sockets, locks, processes, executables or terminal cores; a namespace's processes on a host find the same directories whatever their environment or host name; what a host leaves is bounded. Non-goals: sharing terminals or code-server between hosts.

## Design

`backend/shared/host/hostid.ts` names the host: `hostid.id` is 8 hex digits of a hash of its machine id, which survives macOS renaming the host with the network, and names its files (`hostid.fileKey`; a host without a machine id has only its sanitized name); `hostid.key`, its sanitized full name with a hash of its machine id, named them in earlier releases ([below](#the-hosts-name-in-its-files)). `backend/shared/host/hostdirs.ts` lays out the directories:

- **Runtime, host-local, 0700**: sockets, locks, pid files, the display's files, in `/run/user/<uid>/<data dir name without its dot>-<hash of its real path>` when that directory is the user's and private (looked up itself, not through `XDG_RUNTIME_DIR`, which non-login processes lack), else `<data>/run-<hostid.id>`, or under `/tmp` when socket paths would be too long.
- **This host's**, `<data>/hosts/<host>/`: the terminal core's executable, code-server's user data and extensions, logs, Xvfb packages.
- **Shared**, `<data>/`: databases named per host ([38](38-sqlite-state.md)), the hub's lock named per host (`hub-<host>[-<id>].lock`, so each host runs one hub of the namespace, [39](39-nodes.md#namespaces)), agent builds by content hash, code-server per version and platform, uploads with unique names, the vault's MCP command `<data>/bin/veldr-mcp`, a script running the link for the host's `uname -s`/`uname -m`, and the files of hubs run on these hosts (settings, keybindings, machines list, vault; [39](39-nodes.md#namespaces)), which the namespace's hubs on every host of the home share as they do on one host.

The terminal core's session is `veldr[-<instance>]-<hostid.id>`, so herdr-core's state and service are per host, as are the node's own core's database (`termcore-<hostid.id>.db`) and its `pty-holder`'s sockets in the host's run directory. Retention (`backend/machine/housekeeping.ts`): the agent touches its host's directory and build daily; another host's directory unused for 30 days loses its files except the terminal cores' executables (`hc/`, `pty-holder`) and the QUIC helper (one may still run from them), and goes whole after 180 days; another host's `termcore-*.db` goes with its directory, after 180 days unused.

### The host's name in its files

A file or directory kept per host (`hub-<host>.db` and `hub-<host>.lock`, `machine-<host>.db`, `chat-<host>.db`, the chat host's log, `hosts/<host>/`) is found by `backend/shared/host/hostentry.ts` before one is made:

- This machine's entries are the one named with its id and those named with a key it had under any host name (`<name>-<hash of its machine id>`: the hash ends them all); another host's never match.
- None: a new entry, named with the id.
- One: that one, under the name it has. Nothing is renamed: a node, chat host or terminal core of an earlier release may hold it open.
- Several (a host whose name changed while a release named files after it): the one written last, by its newest modification time (the database's or its write-ahead log's, a host directory's or its `node.log`'s; of equal times the first by name), which is the one the host used last. The others stay untouched: nothing merges them, the pruning of other hosts' files skips this machine's and also skips any machine's ambiguous multi-candidate legacy databases or host directories (several `<name>-<hash>` entries sharing a machine-id suffix on a shared home), and the hub logs their names when it starts. The hub takes the locks of all of them together with both `hub-<id>.lock` and the legacy `hub-<key>.lock` when the host has a machine id, so neither start order lets a hub of an earlier release and one of this build run side by side on the same host.
- A process keeps what it found until it ends.

The terminal core's session and the runtime directory were always named with the id, so terminals never depended on the host's name.

## Alternatives considered

- **Renaming an adopted database to the id's name**: a process of an earlier release that has it open would keep writing a write-ahead log under the old name.
- **Merging the databases of several names**: their rows contradict each other (grants, paired devices); the user chooses by moving files.
- **A generated id kept in the data directory**: on a shared home every host would read the same one; the machine id is the host's own.

- **Detecting network filesystems (`statfs`)**: a probe that changes would move a running core's socket.
- **`/tmp/<slug>-<uid>` as the runtime directory**: periodic cleanups remove a lock there, letting two nodes run.
- **The host's name in runtime paths**: macOS changes it with the network.

## Failure modes

- **The machine id changes** (a cloned VM given a new one) → new directories and session; the old core runs on unseen until stopped.
- **Clones with one machine id and name** → they act as one host; give the clone a new id (`systemd-machine-id-setup`).
- **`/run/user/<uid>` removed** (a non-lingering user logs out) → the next node starts afresh.

## Security

The runtime directory is the user's and 0700, created or checked to be so, never a link. See [SECURITY.md](../../SECURITY.md).

## Testing

`backend/shared/host/hostdirs.test.ts`, `hostid.test.ts`; `backend/machine/housekeeping.test.ts`, `vault.test.ts`, `agent.test.ts`.
