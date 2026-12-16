# 50 · Database viewer

## Context

The [viewer](../reference.md#database-viewer) opens PostgreSQL, MySQL and MongoDB connections from the hub and SQLite files on their own machines. This keeps server credentials off machines and avoids copying an entire live database over SSH. Synchronous SQLite work on a large table or a stalled mount can still delay other requests on that node.

## Decisions

### Connections and editing

Store credentials separately from connection metadata. Derive a key per entry from the hub's private database key and bind the encrypted credentials to the connection ID, engine, address, database and user. Changing engine, host or port clears an existing password unless the user supplies a replacement. Keep credentials out of summaries, settings and [layouts](22-terminal-protocol.md#the-layout-document).

Treat the connection list and sealed credentials as one snapshot. A partial or invalid reload leaves the last complete list available for display only. Saving from an incomplete list could erase another connection or its credentials.

A pane stores only a connection ID or SQLite path in the layout. Keep queries and selection local to the window. Restore a query only after the schema confirms its target. SQLite paths can repeat across machines, so a path alone cannot identify a saved query. A reconnect or identity change invalidates pending reads. Refreshing connection metadata cannot resubmit a query or edit.

Bound [sessions](../deployment.md#remote-resources) by count and idle time. Testing a connection needs a fresh driver to check the saved settings. It shares the same limit until it closes. Changing a connection retires its pool, including a pool still opening. Requests already executing finish on their original driver.

Check a SQLite file's signature because filenames can misidentify databases. Recheck the node's path and header even after the [editor](28-file-explorer.md) has recognized a file. Converting an editor pane requires the same document through plugin loading and any layout retry.

SQLite opens read-only. Enabling edits belongs to one pane and file. Check that choice at both hub and node on each write. A reused or restored pane starts fresh. A replacement at the same path might contain identical rows. Require the file identity observed by the editing pane so a refresh in another window cannot authorize a stale write. Nodes unable to verify that identity support browsing only. Views and connections configured read-only reject writes. Use a read-only database account for an independent restriction.

### Exact values and bounded reads

Use structured queries with bound values and schema-checked identifiers. A SQL console would bypass those limits. Keep the original value when filtering by a cell. Formatting can make a string look like a number or JSON object. Preserve strings in mixed MongoDB columns and reject numeric inputs that cannot round-trip. Carry large SQLite and MySQL integers as decimal strings, including inserted keys.

Bound both cell previews and total page size. An oversized cell needs a separately bounded read before editing. Verify its digest against the preview. A truncated key prevents editing or deleting the row. If an older node lacks individual cell reads or batch deletion, require an upgrade.

A wide, horizontally scrolling grid needs selectable cell text and cell-specific actions. Preserve the [shared selection model](52-ui-components.md#selection) while allowing columns to exceed the viewport.

### Concurrent changes

Require a unique, non-null row identity for updates and deletes. SQLite can use an eligible primary key or the rowid. Include generated columns in original values but never assign them.

Compare the original row again at the database, including byte length and SHA-256 for truncated cells. A conflict must let the user compare and reload the current row without forcing an overwrite. A delete confirmation expires with its query page or connection, even if the same keys reappear.

PostgreSQL and MySQL can match different strings under the column collation. Compare exact values under a row lock inside the write transaction. SQLite also checks for ambiguous or differently cased matches. Keep ordinary browsing under the database's comparison rules.

MySQL can accept rollback after changing a nontransactional table. Pin the target's definition inside the write transaction before checking its engine and keys. Require transaction support for writes. Triggers affecting other tables can still leave side effects.

Use simple collation for MongoDB key lookups and mutation predicates. Distinguish missing fields from nulls and scalars from array members. Require a new field to remain absent. Bound the expanded BSON predicate before deleting any rows because a short digest can stand for a large value.

### Batch deletion

Use a transaction for SQL batches and one snapshot transaction on MongoDB replica sets and routers. Never retry an uncertain commit as independent writes. Standalone MongoDB checks the selection before a conditional deletion, but a concurrent change can reduce the number deleted. Report the actual count.

## Security

Keep cell values out of audit events. Protect both the encrypted credentials and the local key when backing up hub data. Bound and sanitize engine errors before display. See [database security](../../SECURITY.md#database-viewer-pluginsdatabasesenabled-default-off) for credential protection and recovery after interrupted writes.
