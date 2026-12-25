# 38 · State in SQLite

The state the program keeps for itself (the hub's pairings and records, the machines' caches and snapshots, the chat host's journal) is in SQLite databases with versioned schemas, one per owner and host.

## Context

The features need transactions and crash safety without a compiled addon, on homes several hosts may share over NFS, where SQLite's write-ahead log works for one host only (its `-shm` is shared memory). What the user edits or backs up stays in JSON files ([13](13-settings-and-appearance.md)).

## Decisions

### `node:sqlite`, one database per owner

`open` and `openShared` of `backend/shared/store` use `node:sqlite`, which Bun and the desktop app's Node both have. Rejected: a native SQLite module, a compiled addon per platform. No two processes of different roles write one database (the hub's, a machine agent's, the chat host's), and several features of one owner share its database, each versioning its own tables. Non-goals: a database shared by processes of different roles, and replication.

### Plugin state

The hub owns installation records. The workspace Extension Host opens one SQLite database per plugin ID on this host. Updates keep the same database so an independent release can migrate its own tables without migrating the hub. Keep user settings in the settings service, and large files and replaceable cache entries in separate plugin directories so uninstall can discard the cache safely.

### Off the event loop

Keep synchronous `node:sqlite` work off the event loop for the hub and machine state databases. Built-in hub stores that already share `hub-<host>.db` share one fault-domain `StateWorkerPool` with per-slot backpressure and priority scheduling so bulk cache writes cannot starve vault access-log writes, while plugins with independent databases and one-shot maintenance tasks keep separate workers for fault isolation. Pairing registration is a bounded synchronous operation. Store the device and consume its pending request in one durable transaction. Only publish the key for handshakes after commit.

A pool's thread is the only writer of its domain until it has ended, because `terminate()` cannot interrupt a system call and a write stalled on a dead disk may still commit when the disk returns. Closing a store runs its accepted writes and its dispose ahead of any other store's calls, so a successor on the same tables follows them. Every wait has a limit: past a store's, `close()` returns while that work goes on, so one plugin's disk cannot consume the other plugins' shutdown; past the pool's, the hub abandons the thread, releases its lock and exits. The accepted cost is that a stalled thread is not replaced: its stores' calls time out until the disk answers, and the vault withholds values meanwhile. An abandoned operation may commit as late as the process's exit, where SQLite's own lock keeps it apart from the next hub's writes. Rejected: terminating the thread and starting another at a store's limit, which discards the other stores' work and unwritten state, and gains nothing on a dead disk since the old thread ends only with its system call.

### Write-ahead log, durable where it matters

Connections use WAL with `synchronous` NORMAL (a power loss may lose the last transactions, never the database) and `IMMEDIATE` write transactions. A multi-query read can use `DB.snapshot` to hold the same view of related tables while another connection commits. Its callback is synchronous and only receives the query methods. `DB.durable` syncs a commit before it returns where a record must exist before something happens (the vault's release records, history snapshots).

### Per-host names

A database a process of a machine owns is named for its host with `hostFile`, whose naming rules (the host's id, files of earlier releases adopted where they are) are [40](40-shared-homes.md#the-hosts-name-in-its-files)'s. Rejected: the host's short name, which clones and equal names in two domains would share; and a rollback journal on shared homes, where readers would wait for frequent writers. `pruneHostFiles` removes other hosts' databases unused for 30 days, only under SQLite's writer lock taken without waiting, never another instance's, and none on Windows.

### Tracing state owners

The [development inventory](../../CONTRIBUTING.md#reviewing-a-change) keeps authority, scope, invalidation, recovery and deletion decisions with their source modules. A derived value can survive a restart yet still be replaceable, while an unsaved working copy may exist only in memory. A plugin’s directory can contain code compiled by different hosts. Resolve the project from the side of the package and keep a shared contract visible to both compilers. Only an explicit invalidation edge can propagate a change across processes. Consequently an import graph can suggest consumers and tests but cannot decide what may be removed.

## Invariants

- Directory 0700, files 0600, the user's and not links, SQLite's `-wal`, `-shm` and `-journal` included (`UnsafeError`); on Windows the profile's ACL.
- `PRAGMA user_version` counts migrations; a released migration never changes, and a schema change is a new one at the end.
- A newer layout permits reads only if the feature has all the migrations its reader needs. A failed migration releases the borrowed connection.
- A partial read cannot authorize a replacement. Retain undecodable usage records and concurrent changes. A malformed board scene blocks saves to that board while other boards remain usable.
- A hub without a settings file keeps its state in memory.
