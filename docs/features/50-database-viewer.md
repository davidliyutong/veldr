# 50 · Database viewer

The `databases` plugin (off by default) shows tables and rows of PostgreSQL, MySQL and MongoDB servers the hub host reaches, and of SQLite files on any machine, in a pane beside the terminals, and changes one row at a time without overwriting a change made meanwhile.

## Context

The programs people and coding agents run keep their state in databases: SQLite files on the machines (an application's `*.db`, a browser's `History`, an agent's own store) and database servers. Looking at a row otherwise takes a client installed somewhere and credentials typed again in a terminal. Routes: [reference](../reference.md#database-viewer).

## Decisions

- **Servers are opened by the hub, never from the machines.** Each machine would otherwise get the decrypted credentials; on the hub host they are decrypted only where they are used. Sessions are reused per connection and bounded in number and idle time (`sessions.ts`).
- **Credentials sealed on the hub host and bound to their server.** Passwords, MongoDB's auth source and a TLS certificate authority are sealed (AES-256-GCM, HKDF from the hub's `databases.key`) with the connection's id, engine, host, port, database and user as associated data (`crypto.ts`), in a file of their own beside the metadata. An edit that moves a connection to another engine, host or port without a new password clears it (`store.ts`), so a password never follows a connection to another server. Rejected: the settings file (plain JSON people edit and back up) and the vault ([30](30-variable-vault.md), environment variables for agents behind the user's passphrase).
- **The layout holds no secret.** A pane's leaf is a saved connection's id or `{source: 'sqlite', path}` and nothing else, since every client of the machine shares the layout. The table, page, filters and sort are kept per window, not in the layout.
- **SQLite files are read where they are, by the node** (`node:sqlite`, `machine.ts`): copying a database to the hub would move it whole over ssh, be stale at once and need an upload back. `node:sqlite` is synchronous, so a page of a very large table or a file on a stuck mount holds the node's thread until it returns.
- **Read-only unless asked, on both sides.** A SQLite file opens read-only; the pane's Enable Editing sends `allowWrite` with each change, and the hub and the node each refuse a change without it. The switch belongs to the pane and is not kept, because changing a file is a choice made each time: a restored pane, or one shown to another client, starts read-only. A connection can be read-only too (enforced by its driver), views are read-only, and a `view`-level user changes nothing.
- **A SQLite file is told by its header, not its name.** Names miss databases (`History`, `Cookies`, `*.vscdb`) and take other `.db` files (Berkeley DB, `Thumbs.db`) for SQLite; the node checks SQLite's 16-byte signature before opening. The explorer's menu, built before any byte is read, offers the viewer for `*.db`, `*.sqlite` and `*.sqlite3` as a hint. The editor pane, which holds the bytes already (or asks the file route for the first 16 of a file too large to edit), offers to turn itself into the viewer of that file in place, rather than open a new tab and leave an editor that shows nothing. Rejected: the hub marking SQLite files in the file route's answers, which would inspect every file the editor, previews and downloads read.
- **Rows are addressed by a key the database keeps unique and never NULL.** For SQLite: a primary key whose columns are NOT NULL, the rowid's alias, else the rowid (`drivers/sqlite.ts`). A table without one is not edited row by row.
- **Changes never overwrite a change made meanwhile.** A save or delete sends the row as it was read; a row changed or removed since is refused (`409 conflict`) with the row as it is now, and a key that matches several rows changes nothing. A delete of several rows is one transaction, all or none. MongoDB has no transaction outside a replica set, so its driver checks every document first and then deletes with the same checks in one `deleteMany` (`drivers/mongodb.ts`); a document changed between the two stays, and the count says so.
- **The database's own messages reach the user as they are.** The plugin's failures are codes translated in the UI (AGENTS.md rule 3); what the engine says (a broken constraint, a query it cannot run, a refused sign-in) is external text, passed on sanitized (no user part of a URI, bounded length) as the error's `detail`.
- **Non-goals:** a SQL console (statements of the user's own would bypass the read-only default, the parameters and the bounds; terminals have each engine's client), schema changes, bulk edits, imports and exports, other engines, connections made from the machines.

## Invariants

- Every value is bound as a parameter and every identifier checked against the introspected schema (`query.ts`, the drivers).
- Credentials never appear in a layout, a setting or a route's answer; a connection's summary says only whether a password is set.
- A node of an earlier release does not delete several SQLite rows at once: the hub answers `outdated` until a node of this build takes over.

## Security

Guardrails (`operate` for every change, audit without values, credentials refused to the file routes, the node's path guard and header check): [SECURITY.md](../../SECURITY.md#database-viewer-pluginsdatabasesenabled-default-off). The UI's detection only proposes the viewer; the head of a file is read through the file route and its guards.
