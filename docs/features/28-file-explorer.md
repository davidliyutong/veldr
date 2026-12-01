# 28 · File explorer

## Context

Looking around a project an agent works in, renaming a file or fixing a line of a config should not need a VS Code pane ([05](05-vscode-panes.md)), slow to start and a pane's room. The plugins' right sidebar ([27](27-plugins.md)) has room for a tree.

## Goals / non-goals

Goals:

- A tree of the shown machine's files that follows the focused terminal's directory, with what VS Code's explorer does, and uploads of files and folders with their structure.
- An editor pane (Monaco; media as Quick Look shows it, [06](06-quick-look-and-files.md)) with VS Code's preview editors, that **never overwrites a change made on the machine since it loaded the file**.
- Version control status in the tree's colors and the editor's gutter.

Non-goals: an IDE (language services beyond Monaco's JSON, CSS and HTML; search in files is [41](41-project-search.md), version control [31](31-git.md)); a file-system watch on machines; restoring from the trash.

## Design

Plugin `files`, on by default: a right-sidebar panel (`view.panel.files`) and the pane kind `editor`. Code: `web/src/plugins/files`, `backend/features/files/hub.ts`, `backend/features/files/machine.ts` and `machine/`. Its settings (`files.*`) and routes (below `/api/m/{id}/p/files/`) are in [reference.md](../reference.md).

### Tree

- **Root** (`FilesPanel.tsx` `rootFor`): the focused terminal's directory, a VS Code pane's folder or the workspace's. A terminal's directory (`web/src/term/place.ts`, shared with the Git panel, the status bar and new terminals) is a shell's as it changes and another program's only once it stayed there for `SETTLE_MS`: `cd project && claude` moves the tree, a build walking a tree does not. The panel never asks a machine about another's paths.
- **Polling, not watching** (`poller.ts`): while the panel is visible it stats the shown directories (`POST …/stat`) and lists again (`GET /api/m/{id}/list`) those that changed, backing off after failures; nothing runs on the machine once it is hidden.
- **Filter**: names across the project below the root (`GET …/find`, `machine/find.ts`, bounded, never following links); regular expressions in RE2's syntax are matched on the machine in linear time (`re2js`), so no pattern can stall the node. The walk reads a folder's names a batch at a time with a reader of its own (`backend/machine/sys/dirnames.ts`) and no more of them than the entries it may still visit, plus one that says there are more: a folder within that is taken whole in name order, a larger one in such chunks, each in name order. It stops after its entries or its time (2000 entries and 2 s for a path completion, 50 000 and 5 s for the explorer's filter), or when the request ends, and starts no call after; a mount that stops answering holds a thread, not the walk, which answers in time without it. At most 4 walks run at once on a machine, each keeping its place until the calls it started returned.
- **Selection count**: with more than one row selected, a line under the tree says how many and how many of them are files and folders (rows in a collapsed folder are left out, as the keyboard's actions leave them out), with a button for their Properties.
- **Properties** (the context menu's last entry, `properties.ts`, `PropertiesDialog.tsx`): for the selection, or the root from the tree's background, a dialog says what each path is, where, when it changed and its permissions (one path), and what the paths hold: files, folders, links and special files, their bytes (a file with several hard links once) and the space they take on disk. The machine counts it only then (`POST …/usage`, `machine/usage.ts`): read-only, as the stat and the listing are, it never follows a link (a link counts as itself), stays on each path's file system (a folder mounted below is counted, not entered, as `du -x` does, unless it is selected too: then it is walked, on its own file system), enters a folder once however it is reached (device and inode) and counts a path selected with its folder once, and stops after 200 000 entries or 10 s with what it counted, which the dialog says are at least the totals. It reads a folder's names 256 at a time, never more than the entries it has left (`backend/machine/sys/dirnames.ts`: the system's own directory call into a 32 KiB buffer, in a worker thread, since Bun's `readdir` and `opendir` read a whole folder at once), so a folder of millions of names is not held. At most 2 walks run at once on a machine, each keeping its place until the calls it started returned: a mount that stops answering holds those calls' threads, the walk answers in time without them. Closing the dialog ends the request, which stops the walk; it starts no call after.
- **Editors** open from the tree in tabs of the workspace, split beside the pane with Open to the Side or from a terminal's link, and kept, in the terminal's workspace, from `veldr open PATH` typed in a terminal ([49](49-terminal-command.md)). A click shows the file in the workspace's single **preview editor**, replaced by the next unless kept (double click, pin, first edit) or holding unsaved changes. While the `databases` plugin (`plugins.databases.enabled`, default off) is on, `.db`, `.sqlite` and `.sqlite3` files also offer **Open in Database Viewer** in the context menu, a read-only tab of the database viewer for that file on the machine ([50](50-database-viewer.md)).
- **Drags** (`web/src/pathsDrag.ts`, carrying the machine and paths): onto a folder they move (Alt copies); onto a terminal of the same machine their paths are pasted shell-quoted; onto a chat's composer they attach as files ([37](37-agent-chats.md)); panes of another machine refuse them.
- **Uploads** (`upload.ts`): each taken name is asked about once (**Replace** writes in place as a save does and merges folders, never removing first; **Keep Both**, **Skip**, **Cancel**). The desktop app copies files of its own machine instead.
- **Reveal in Finder**: only for the hub's own machine and a page on that computer (the hub's `SameHost`).
- **Decorations** (`decorations.ts`): the panel publishes the directories it shows, so the Git plugin colors them without its own panel open, also the repositories of a folder in none such as `~/Projects` ([31](31-git.md)); Refresh has the providers look again, and a provider may add a short note under the rows (Git's when a search for repositories stopped at its bounds).

### Changes on the machine

Every change is a mutating plugin route, refused below `operate` and audited as `files.<action>`. The agent never replaces a name: `rename` and `move` use `renameNoReplace` (`backend/machine/sys/fs.ts`), a taken name fails with `exists` or gets a free one. `trash` (`machine/trash.ts`) uses macOS's `~/.Trash` or the freedesktop.org trash, a mount's only when it is the user's own and closed to others, else `trash_unavailable` and the panel offers to delete for good. `remove` does not follow links. Uploads are received in full into the agent's private `staging/` directory before they are written, so a cut-short upload leaves nothing at the path. `reveal` runs `open -R` or `xdg-open` from fixed system directories, never `PATH` or a shell.

**Refused paths** (`machine/guard.ts` and hub-side `guard.ts`): on every machine, the agent refuses the root, any directory holding the home directory, home itself and the agent's data directory, compared by device and inode after following links, so a link or another letter case does not reach them. A save (not a rename, removal or upload) may write the files of the data directory the hub keeps for people to edit (`HAND_EDITED`: `settings.json`, `keybindings.json`, `machines.json`, `ai-providers.json`), each a regular file right in it by its exact name: the hub reads them again and uses the defaults for one it cannot read ([13](13-settings-and-appearance.md)); the rest of the data directory (databases, the vault, keys, sockets, the agent's programs) stays refused. On the hub's local machine, `backend/features/files/guard.ts` enforces the same boundary across `/api/m/local/{file,download,list,upload}` and `/api/m/local/p/files/*`: `ai-credentials.json`, `databases-credentials.json` and `databases.key` are never readable, downloadable or writable at any authorization level (`403 forbidden`, audited as `denied.hub_file`); non-admin users (`view`, `operate`) cannot read, download, list, search, write, upload or mutate anything inside the hub state directory or download an ancestor directory (`~`, `/`) whose archive would sweep it up (resolving `~`, `..`, symlinks, dangling links, hard links by `dev:ino`, and case variants on macOS/Windows); and generic `POST /api/m/local/upload` into the hub state directory is blocked at all levels, but for a new file right in the machine's upload directory (`<data>/uploads`, where pasted files go: the local node shares its data directory with its hub), which holds uploads alone and counts only when it is no link.

### Editor pane

`EditorPane.tsx`, one per file per workspace.

- **Loading** (`GET /api/m/{id}/file`): binary files and invalid UTF-8 are offered for download, not opened, since a save could change what the editor did not show; a missing path opens empty; any other read error is shown, never an empty file. A file that is not text, or too large to edit (of which a range of its first 16 bytes alone is read), and starts with SQLite's header says it is a SQLite database and offers **Open in Database Viewer**, which turns the pane into the database viewer of that file, or, while that plugin is off, the switch that turns it on ([50](50-database-viewer.md)).
- **Markdown** opens rendered (`web/src/markdown`), with Split and Source modes. ⌘⇧V (Ctrl+Shift+V off macOS), VS Code's key, turns the preview on and off, back to the mode with the source shown last; like the save chord it is the pane's own, in Monaco and outside it, so terminals keep it (`EditorPane.tsx` `PREVIEW_KEY`).
- **Links**: a path a pane links without a line is stat'ed first (`PluginDef.openFolder`); a folder is revealed in the tree instead of opening an editor.
- **Saving**: ⌘S/Ctrl+S is handled per editor (`plugins/saveKey.ts`), so Ctrl+S still reaches terminals. `POST …/write` carries the size and modification time the editor loaded (milliseconds since 1970, below 0 for a file changed before it, as the file's ETag says); the agent receives the whole text, then checks the file is still as loaded. A change since is `409 conflict` and the pane offers **Load Theirs**, **Overwrite**, **Keep Editing**. The Git diff pane saves the same way.
- **Writing in place** (`machine/save.ts`), as VS Code does: open without following links, re-check the precondition on that descriptor, truncate, write, sync. The inode, hard links, owner, mode, xattrs and ACLs stay; nothing is created beside the file. A write failing after truncation answers `partial_write`; the pane keeps the text.
- **Mixed line endings**: Monaco normalizes them, so `git.mixedLineEndings` chooses `keep` (each line keeps its ending, `web/src/eol.ts`), `unify` or `readOnly`.
- **External changes**: the shown file is checked periodically; without unsaved changes a change reloads as one undoable edit, with them the conflict bar appears. A file deleted or moved away is struck through (`gone.ts`) and a save makes it again.
- **Quick diff** (`quickDiff.ts`): the gutter marks lines that differ from a provider's text (the Git plugin's index).
- **Cursor status** (`CursorStatus.tsx`): a row at the editor's bottom right, also the scratchpad's, shows what VS Code's status bar does: `Ln, Col` of the cursor (a tab counting to its next stop), the characters one selection holds and its lines when it spans several, or the number of cursors. It follows Monaco's selection events at most once a frame and draws again only when its text changes; a click opens Go to Line.
- **Undo history** outlives the pane: a model's URI is the file's (`file://<path>?m=<machine>`). Never `setValue` a model that shows text: that drops its history.
- **Scratchpad** (the new-tab menu's; `scratch.ts`, `ScratchPane.tsx`): Markdown notes that are not a file yet. Their text is kept in this browser as it is typed, by machine and pane, so a reload or a restart of the app keeps it, and goes once the pane leaves the layout or the machine is removed (`followScratches`). Closing its pane asks first, as unsaved changes do; leaving the page and quitting do not (`UnsavedGuard.kept`). Save (⌘S/Ctrl+S, or its button) asks where on the pane's machine (the Save As dialog, starting in the workspace's folder and offering the first line as the name), asks before replacing a file there, writes it and turns the pane into that file's editor in place (`L.setViewKind`). Another browser showing the same layout has the pane without the text.

### Choosing and showing folders

Every control that shows or chooses a folder of a machine is one of two, with the path helpers of `web/src/lib/paths.ts`:

- **The folder shown** (`components/PathBar.tsx`): Up, then the folders from the root, or from the home as `~`, each a button that goes there; a long path loses its start. The explorer's breadcrumb (also a drop target), the chat's file picker, the download and Save As dialogs and a folder's preview use it. In their lists ⌘↑ (Alt+↑ elsewhere) or Backspace go up and ⌘↓ (Alt+↓) goes into the folder of the row, as file managers do (`folderKey`); `useFolder` lists a folder, folders first.
- **A folder typed** (`components/PathInput.tsx`): `~` is the home; the folders that complete what is typed are offered under the field (↓ ↑, Tab or Enter take one, Escape hides them), and what the machine says of the typed folder (where it resolves to, or that it is missing, not a folder or not readable) shows under it (`useFolderCheck`, `resolveFolder`). The workspace dialog, the Save As dialog and the search's scope use it.

Monaco (`web/src/plugins/monaco.ts`) loads on first use with the JSON, CSS and HTML services; TypeScript's is left out (larger than the rest together). Code colors (`web/src/highlight`, shared with diffs, previews and Markdown) come from Shiki's TextMate grammars, colored by token role with the design tokens' `syntax` colors ([24](24-design-tokens.md)).

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| A file-system watch pushed over `/ws` | Watchers need an owner, per-user limits and per-OS code; polling what is on screen stops with the panel. |
| Saving with the agent's `fs.write` | It replaces without looking. |
| Atomic save (temporary file, rename over) | Gives the path another inode: hard links keep the old text, ownership, xattrs and ACLs are lost, and the temporary file needs a writable directory others could exploit. |
| Replacing a folder on upload by removing it | Loses what the upload does not hold. |
| CodeMirror | The Git plugin's diffs want Monaco's diff editor. |
| Monaco's Monarch grammars | Too few languages (no Makefile, TOML, `.env`). |
| Folder sizes in the tree's rows, or `du` on the machine | A walk for every listing and poll; `du` differs between systems, is a process to own, and its output is not bounded by entries. |

## Failure modes

- Machine offline: the root shows the error, changes fail with `offline`, polls back off.
- A mount that does not answer: stats answer `busy` or `timeout`; the tree keeps what it shows.
- Conflicting save: `409`, nothing written. Write failing midway: `partial_write`, text kept in the pane.
- Upload cut short: nothing at the target; a staged file a killed agent leaves is removed later ([deployment](../deployment.md#remote-resources)).
- No trash for a location: `trash_unavailable`, permanent deletion offered.
- Properties of a tree too large or too slow to count (a dead mount): the totals so far, marked "at least"; folders it could not read or did not enter are counted in a note. Two walks already running on the machine, or whose calls a dead mount has not answered yet: `busy` until they return; the same for the filter with four walks. A node of an earlier release: `outdated` until this build's node takes over.

## Security

[SECURITY.md](../../SECURITY.md) lists the explorer's guardrails (mutating routes, the guard above, the `0700` staging directory, Reveal's limits); otherwise the agent acts with the user's permissions, as a terminal does. A forced save (Overwrite, Save Again, Replace) writes whatever regular file is at the path then, so a user who can write the directory and hard-link the user's files could redirect it. Bounds: saves 8 MiB, uploads 4 GiB, path lists 1000, stats 200 paths, Properties 1000 paths and 200 000 entries or 10 s per walk, a folder's names 256 at a time, 2 walks at once per machine, each with its calls until they return; the filter 50 000 entries or 5 s per walk, a folder's names no more than it may still visit, 4 walks at once per machine, each with its calls until they return. Properties answers at the listing's level (viewers too) behind the hub's guard of its state directory: it counts what the user may list, so the totals of a folder holding the hub's state directory (`~`) count its files too, as numbers and bytes, never their names.

## Testing

- `backend/features/files/machine.test.ts`, `machine/units.test.ts`, `machine/find.test.ts`, `machine/usage.test.ts`: every action through the wire against real files (no-replace renames, trash layouts, refused paths, in-place saves, a file changed before 1970, uploads, reveals, the filter, Properties' counts, links, hard links, mounts, a mount selected with its parent, and bounds, Properties' and the filter's: no call once stopped, a folder read no further than the entries left, a walk's place kept until its calls returned); `backend/machine/sys/dirnames.test.ts` the folder reader and the node's shared readers.
- `backend/features/files/explorer.test.ts` (routes, audit, guards), `guard.test.ts` (local hub-state file boundary: `ai-credentials.json` denied at all levels, non-admin blocked from hub state dir and ancestor archives across symlinks, hard links and case variants, generic upload blocked but for pasted files in the upload directory), `settings.test.ts`, `transfers.test.ts`.
- `web/src/__tests__/`: `files*.test.ts`, `filesProperties.test.tsx` (the selection count, Properties' rows, its request and its end), `editorEnhancements.test.tsx` (word wrap, the cursor status), `scratch.test.ts`, `dialog.test.ts` (the workspace and Save As dialogs), `download.test.ts`, `filePicker.test.tsx`, `termPlace.test.ts`, `editorPlacement.test.ts`, `quickDiff.test.ts`, `highlight.test.ts`; drags in `termPane.test.ts` and `conversationComposer.test.tsx`.
