# 38 · State in SQLite

The state the program keeps for itself (the hub's pairings and records, the machines' caches and snapshots, the chat host's journal) is in SQLite databases with versioned schemas, one per owner and host.

## Context

The features need transactions and crash safety without a compiled addon, on homes several hosts may share over NFS, where SQLite's write-ahead log works for one host only (its `-shm` is shared memory). What the user edits or backs up stays in JSON files ([13](13-settings-and-appearance.md)).

## Decisions

### One database per owner

In installed hubs Rust owns the namespace lock and the only connections to `hub-<host>.db` and the host’s `plugins.db`. Features version their own tables and retain their transaction callbacks. Their [store adapter](../../backend/shared/store/service.ts) submits operations on a scoped connection over the private host channel. The service determines the database from its namespace. It drains accepted operations and rolls back uncommitted transactions before replacing a host. An interrupted caller must read back durable state before another write.

Only the native device registry changes or migrates `paired_devices` and `access_pending_pair_requests` ([state ownership](../state-ownership.md#related-state-with-separate-owners)); workspace SQL storage reserves both tables against DML, DDL and triggers. Pending-request approval and pair-code registration consume matching pending requests atomically in the registration transaction, and only membership mutations hold the revocation write lock so pending requests, `Touch` and push updates do not block Noise handshakes. Revocation excludes final admission until the delete commits and all sessions of that pairing are retired. No workspace acknowledgement is needed to make revocation effective.

The machine, Chat Host and terminal core can all outlive a hub. Each owns its private database and commits independently.

### Plugin state

Only the namespace owner can publish installation records. A ZIP may exceed the RPC window, so transfer its SQLite blob incrementally within the transaction that selected or allocated it. This keeps the digest, signer and exact bytes together across cancellation or recovery. The workspace Extension Host opens one SQLite database per plugin ID on this host. Updates keep the same database so an independent release can migrate its own tables without migrating the hub. Keep user settings in the settings service, and large files and replaceable cache entries in separate plugin directories so uninstall can discard the cache safely.

### Off the event loop

Run SQLite operations away from the transport loop. Workspace store workers share scheduling for the hub database so bulk cache writes cannot monopolize vault access logging. The private I/O worker continues processing storage replies while plugin code awaits a synchronous query. Pairing writes the device and consumes its request in one transaction. Publish the key only after commit.

Cancellation can end a caller’s wait while a write may still commit. Keep the work slot and database lease until the worker has answered or stopped. A successor on the same tables must follow the previous store’s writes and disposal. A blocked system call can outlast a thread termination request, so do not start a competing worker on a timeout.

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
