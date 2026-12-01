# 50 · Database viewer

## Context

The programs people and coding agents run keep their state in databases: SQLite files on the machines (an application's `*.db`, a browser's `History`, an agent's own store) and PostgreSQL, MySQL or MongoDB servers. Looking at a row otherwise takes a client installed somewhere and credentials typed again in a terminal, and a SQLite file opened from the file explorer was only "not a text file". The viewer shows tables and rows in a pane beside the terminals, for the servers the hub host reaches and for SQLite files on any machine, and changes one row at a time without overwriting a change made meanwhile.

## Goals / non-goals

- A **Database Explorer** tab: the hub's saved connections (PostgreSQL, MySQL, MongoDB) or one SQLite file of the pane's machine; their tables, views and collections with their columns; a page of rows with filters, a sort and a page size; inserting, editing and deleting single rows, refused when the row changed since it was read.
- SQLite files opened from where they are met: the file explorer's context menu, and the editor pane that cannot show one as text.
- Read-only unless asked: a SQLite file opens read-only until editing is turned on in its pane, a connection can be read-only, a viewer changes nothing.
- Credentials kept on the hub host, encrypted, never in a layout, a setting or an answer of a route.
- Off by default (`plugins.databases.enabled`).
- Non-goals: a SQL console or queries of the user's own; schema changes; bulk edits, imports and exports; other engines; connections made from the machines.

## Design

Plugin `databases`: `web/src/plugins/databases`, `backend/features/databases/hub.ts` (routes below `/api/p/databases/` for saved connections and `/api/m/{id}/p/databases/sqlite/` for SQLite files, [reference.md](../reference.md#database-viewer)), `backend/features/databases/machine.ts` for SQLite on machines, and the engines' drivers in `drivers/`. Its settings are `databases.sessionIdle` and `databases.maxSessions`.

### The pane

The pane kind `explorer` (`view.ts`). Its leaf holds `connId`, the saved connection chosen, or `{source: 'sqlite', path}`, and nothing else: the layout document, which every client of the machine shares, never carries a password or a connection string. `DatabasePane.tsx` lays out:

- **Navigator** (`Navigator.tsx`, the sidebar): the saved connections with Test, Edit and Delete, or the SQLite file and its mode; below, the tables, views and collections of the one chosen, filtered by name as typed, grouped by schema when there are several, each unfolding into its columns with their key and type. Both lists are the app's trees, with their keyboard; their sections fold as other panels' do, and whether the sidebar is shown is kept per browser (`databases.sidebar`).
- **Toolbar**: the table shown, a read-only or no-key badge, Enable Editing (SQLite), Add Row, Refresh and Disconnect.
- **Filters** (`FilterBar.tsx`): a column, an operator (equal, not equal, the four comparisons, like, is null, is not null) and a value make a chip that removes it; all apply together. The value is typed by the column's type (`parseCellInput` in `api.ts`) and bound as a parameter by the hub or the node.
- **Grid** (`RowsGrid.tsx`): the header and the row numbers stay in view; a press on a column's header sorts by it, ascending, descending, then not; numbers align right, NULL is faint, binary values and documents are dimmed, long values are cut with the whole in their tooltip. The status row gives which rows of how many, how long the page took, the page size (25 to 200) and the pages.
- **Rows** (`RowEditorDialog.tsx`): a row's edit and delete show over its number, a double click edits it; the dialog has a field per column, NULL a toggle for the columns that may hold it. A save sends the row's key, the row as it was read (`original`) and only the columns that changed.
- **Conflicts** (`ConflictNotice.tsx`): a save or delete of a row changed or removed since it was read is refused (`409 conflict`) with the row as it is now. The notice shows it and offers to reload: the page, and for an edit the dialog with the current values.
- **Failures** (`api.ts` `dbErrorText`): a failure is said by its code, in the plugin's words (`databases.error.<code>`) or the app's common ones, not by the hub's message, which is English and the log's (`web/src/lib/api.ts`). What the database engine itself says is external text and reaches the user as it is: a constraint a change breaks (`409 constraint`, "UNIQUE constraint failed: users.email"), a query it cannot run (`400 query_failed`, "no such column: x"), a server's refusal of the sign-in or of a table. The drivers fail with it as an `EngineFail` (`types.ts`), its message sanitized (without the user part of a URI, at most 512 characters), which the answer carries as `detail` too; for a SQLite file the node's refusals of SQLite's own (`constraint`, `query_failed`, `busy`) are made one again on the hub, without the refusal's code. The error keeps it (`DatabaseError.detail`) and the app shows it after the code's text. The plugin's own refusals (read-only, no key, a protected path) carry none. The saved connections that cannot be read say so in the sidebar and in the pane, with Refresh.

### Saved connections, on the hub host

`store.ts` keeps the connections' metadata in `databases.json`, without secrets, and their credentials (the password, MongoDB's auth source, a TLS certificate authority) in `databases-credentials.json`, each sealed with AES-256-GCM under a key derived (HKDF-SHA256) from the hub's `databases.key` and bound to the connection's id, engine, host, port, database and user (`crypto.ts`); the three files are 0600 beside `settings.json`. A connection's summary says whether a password is set, never which. An edit keeps the password unless one is typed or it is cleared, and one that moves the connection to another engine, host or port without a new password clears it, so a password never follows a connection to another server.

The hub opens the connections itself with each engine's npm driver, in pools of at most 2 connections that give up connecting after 10 s. `sessions.ts` keeps one session per connection, opened on first use and reused: at most `databases.maxSessions` (`429 too_many_sessions` beyond, after the idle ones are closed), each closed after `databases.sessionIdle` minutes unused, on Disconnect, when its connection is edited or removed, when the plugin is turned off and when the hub stops; a session with requests in flight closes once they end. Test opens a connection of its own, pings the server and closes it.

### SQLite files, on the machines

A file is opened where it is, by the machine's node: the `databases` protocol (`protocol.ts`) through the agent's plugin op ([27](27-plugins.md)), `node:sqlite` there. It opens read-only unless editing was turned on in the pane, which sends `allowWrite: true` with each change; the hub refuses a change without it and so does the node, which opens the file again read-write, never holding both handles. Before opening, the path goes through the file explorer's guard (expanded, links followed and the target checked again: not `/`, a directory holding the home, nor the node's data directory), must be a regular file, and must start with SQLite's 16-byte header (`SQLite format 3\0`), else `not_sqlite`. A node keeps at most 16 files open (`too_many_sessions`) and closes one after 10 minutes unused, on Disconnect and when it exits ([10](10-remote-resource-lifecycle.md)). A row is addressed by a key SQLite keeps unique and never NULL (a primary key whose columns are NOT NULL, the rowid's alias, else the rowid as `__rowid__`); a table without one is not edited row by row. The switch is the pane's and not kept: a pane mounted again starts read-only, and while it is on a warning says that writes go straight to the file.

### Opening a SQLite file

- **The explorer's context menu** offers **Open in Database Viewer** for one file named `*.db`, `*.sqlite` or `*.sqlite3` while the plugin is on (`files/ops.ts`). A menu is built before any byte is read, so the name is a hint and the node's header check decides. It opens a tab, or shows the workspace's tab of that file (`openDatabaseTab`).
- **The editor pane** ([28](28-file-explorer.md), `files/EditorPane.tsx` `loadText`) tells a database by its first bytes, whatever its name (`sqliteFile.ts`). A file that is not text has been read whole, up to 8 MB, and its first 16 bytes are compared with the header; for a file too large to edit, which the hub refused without sending it, the editor asks the file route for a range of those 16 bytes alone (`lib/files.ts` `readFileHead`, which also reads no further should an answer hold more). Such a file says it is a SQLite database and offers **Open in Database Viewer** (`files/SqliteNote.tsx`), which turns the pane into the viewer of that file (`showSqliteInPane`, `setViewKind` of `term/layout.ts`): the same tab, place and pane id, as a saved scratchpad becomes its editor. While the plugin is off, the note says so and offers to turn it on, except to viewers. Download stays offered.

### Read-only and viewers

What a pane may change is the least of: the page's level (a viewer, `view`, gets no editing, connection management, Test or Disconnect, and the hub refuses their routes below `operate`); the connection's read-only switch, enforced by its driver (`403 read_only`); views, which are read-only; a table without a row key; and, for SQLite, the pane's switch, checked by the hub and the node. The mobile device class is refused every route of the plugin.

## Alternatives considered

- **Telling SQLite files by their names**: misses databases named otherwise (a browser's `History` and `Cookies`, `*.vscdb`, `*.sqlitedb`) and takes other `.db` files (Berkeley DB, `Thumbs.db`) for SQLite. The header is SQLite's own signature, which the node checks anyway; the name only decides what a menu offers before anything is read.
- **The hub marking SQLite files in the file route's answers**: every file the editor, the previews and the downloads read would be inspected; the editor holds the bytes already, or asks for 16 of them once.
- **A new tab from the editor's note**: leaves an editor that can show nothing. The database takes the editor's place, where it was asked for; the explorer's menu has no pane to replace and opens a tab.
- **Copying SQLite files to the hub**: whole databases across ssh, stale at once, a change needing an upload back. On the node a file is read where it is, a page at a time.
- **Connecting to servers from the machines**: each machine would get the decrypted credentials; on the hub host they are decrypted only where they are used.
- **Passwords in the settings or the vault**: `settings.json` is plain JSON people edit and back up; the vault ([30](30-variable-vault.md)) holds environment variables for agents and terminals behind the user's passphrase. The viewer's credentials are the hub's alone to use, sealed with a key of its own and among the files the file routes never serve.
- **A SQL console**: statements of the user's own would bypass the read-only default, the parameters and the bounds the viewer keeps; terminals have each engine's client for that.
- **Keeping SQLite's editing switch in the layout**: changing a file is a choice made each time, so a pane restored, or shown to another client, starts read-only.

## Failure modes

- A server that cannot be reached or refuses the sign-in: `502 connect_failed` or `401 auth_failed` with the driver's message, without the user part of a URI, as `detail`, in the pane; Test says so before browsing.
- A change a constraint refuses or a query the database cannot run: `409 constraint` or `400 query_failed`, with the database's message as `detail`.
- Too many sessions or open files: `429 too_many_sessions`, after the idle ones are closed.
- A path that is not a SQLite file, a directory, a protected path or a file gone: `not_sqlite`, `not_a_file`, `refused` or `not_found`, shown in the pane.
- A database another program is writing: SQLite waits 5 s, then `503 busy`.
- A row changed or removed meanwhile: `409 conflict` with the row as it is; a key that matched several rows: nothing is changed (`409 ambiguous_row`); a table without a key: no row actions (`400 no_primary_key` from the routes).
- A slow query: the hub gives up on a call to the node after 30 s, as PostgreSQL's driver does on a query. `node:sqlite` is synchronous, so a page or a count of a very large table, or a file on a mount that stopped answering, holds the node's thread until it returns.
- The editor's read of a file's head failing (a file removed, a path refused): the note says the file is not text, as for any other.

## Security

[SECURITY.md](../../SECURITY.md#database-viewer-pluginsdatabasesenabled-default-off) has the guardrails: `operate` for every change, audit records without values; credentials sealed, bound to their server and refused to the file routes at every level; parameters for every value and identifiers checked against the introspected schema; for SQLite the read-only default on both sides, the node's path guard and its header check. The UI's detection only proposes the viewer, and the head of a file is read through the file route and its guards, as any read is.

## Testing

- `backend/features/databases/hub.test.ts`: off by default; Origin and `view` or `operate` on every route; connections stored encrypted; pages, filters and sorts; conflicts; an engine's message as `detail`, also across the node, and none for the plugin's own refusals; audit records without secrets; the SQLite routes' bridge to the node.
- `backend/features/databases/machine.test.ts`: read-only by default, changes only with `allowWrite`; protected paths, links into them, directories and files without the header refused; the bound and the closing of unused files.
- `drivers.test.ts` (SQLite on a real `node:sqlite`, the servers' drivers on mocked pools), `query.test.ts` (parameters, identifiers, MongoDB's operators), `sessions.test.ts`, `crypto_store.test.ts`.
- `web/src/__tests__/databases.test.tsx`: the pane (connections, filters, sorts, edits, conflicts, SQLite's switch); failures said by their code, not the hub's message, keeping the engine's `detail`; the saved connections' failure; the header and name checks and the 16-byte range; the explorer's menu and the reused tab; an editor pane turned into the viewer; the leaf's fields. `filesEditor.test.ts`: the editor's note for a database that is not text or too large to edit, the plugin's switch, viewers.
