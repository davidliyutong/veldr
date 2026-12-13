# 28 · File explorer

Plugin `files`: a tree of the shown machine's files in the right sidebar and an editor pane (Monaco; media as Quick Look shows it, [06](06-quick-look-and-files.md)), for looking around a project an agent works in, renaming a file or fixing a line of a config without a VS Code pane ([05](05-vscode-panes.md)), which is slow to start and takes a pane's room.

## Context

The explorer acts with the user's permissions on machines that may be shared, over links that may be slow, with mounts that may stop answering. Out of scope: an IDE (language services beyond Monaco's JSON, CSS and HTML; search in files is [41](41-project-search.md), version control [31](31-git.md)), unbounded whole-filesystem watches on machines, and browsing the trash (only the Undo of a move to it puts things back).

## Decisions

### The tree follows the focused terminal, once it settles

The tree's root is the focused terminal's directory (or a VS Code pane's folder, or the workspace's). A shell's directory is followed as it changes, another program's only once it stayed there for a moment (`SETTLE_MS` of `web/src/term/place.ts`, shared with the Git panel, the status bar and new terminals): `cd project && claude` moves the tree, a build walking a tree does not. Without following, each machine's tree comes back to the root it was left at, after another machine and after a reload; the selection and the filter stay the page's.

### The panel: a header like every panel's, a tree of its own

- The header's fixed group holds New File and Select alone, as every panel's holds New and Select ([52](52-ui-components.md#panels)); New Folder, Collapse Folders, hidden files, following and Refresh are the panel's own actions, which fold into "⋯" by priority as the panel narrows, Refresh first. The "⋯" and the tree's empty space offer all of them, so nothing folded is out of reach. Rejected: a row of seven fixed buttons, which pushed the title out and put "+" somewhere else than in the other panels.
- The folder shown is in the header's scope row, after the machine: following the pane (the machine shown, in the sidebar) or pinned to a machine, each panel instance on its own. A pinned machine that is not the one shown has no terminals to follow, so its tree stays where it was left (else its home) and Follow says why it cannot act.
- Each explorer (the sidebar's, each pane's) has a tree of its own, so two explorers pinned to different machines show both at once; what an explorer starts finishes in its own tree (a rename selects the new name there, a listing lands there). What belongs to the browser rather than to an explorer is shared: the memory of each machine's roots (folders open, scroll), whether hidden files show, and what was cut or copied, so a cut in one explorer is pasted in another of the same machine. A change made on a machine lists its folders again in every explorer that shows them. Following the focused terminal is the sidebar's choice kept by the browser; an explorer in a pane follows or not on its own. Reveal in Explorer goes to an explorer of the tab shown that shows the machine, else the sidebar's. The trees of a dozen explorers in panes are kept, the ones used longest ago dropped. Version control's colors in the tree follow the explorer used last: its provider watches one machine's repositories at a time. Rejected: one tree for the page with the explorers taking turns, which showed one machine at a time and moved each explorer's selection and scroll whenever another was used.
- The tree is its own, not the kit's `Tree`: its rows are dragged (moved, copied, copied to another machine, downloaded, dropped onto terminals and chats) and dropped on, Space is Quick Look where the kit's Space checks a row, a click selects and previews, Escape undoes what was copied and the filter before the selection, and the selection lives in the tree's store with its scroll memory per root. The kit's `Tree` would lose these until its rows can be dragged. The kit's parts sit around it: the selection mode and its bar (a click checks a row and opens nothing), placeholder rows while a folder is first listed, the empty and failed states, hints.
- Properties is a popover anchored on its row: it tells about the row and asks nothing, and a dialog over the window hid the row it was about. Closing it stops the machine's walk, as the dialog's did.

### Rows dragged and pasted as objects

A row is dragged, cut and copied as its object reference ([52](52-ui-components.md#drops-and-cut-and-paste)), so a terminal, a chat or another explorer takes it as it takes any file, and a drop on a folder says first what it does: move into it (copy with Alt), copy to another machine's, upload what comes from the computer, or nothing, rows already there. Cut and Copy put the rows on the system clipboard too, with their paths as text, so ⌘V in a terminal or a chat does what their drop does and in any other field pastes the paths.

### Another machine's files are copied directly on the hub

Rows of one machine dropped or pasted on another machine's explorer are copied there, folders with everything in them, never moved: a move would delete the source after a copy that may have failed halfway, and the user who wants that deletes it after. Each top row is one upload of the status bar's transfers ([06](06-quick-look-and-files.md#transfers-in-the-status-bar)), with its progress and Cancel, names taken there asked about as an upload's are, and links to folders inside are not followed, since one may lead back up. The hub streams each file directly from the source node (`fs.read`) into the destination node (`files.upload`, or `fs.write` for terminal drops) via `POST /api/m/{id}/p/files/copy-from` and `POST /api/m/{id}/copy-from`, authorizing the caller and checking hub-state guards on both machines and reporting NDJSON progress back to the page without routing file bytes through the client; against an older hub that answers 404 to `copy-from`, the page falls back to streaming through the page (`remoteFile` of `web/src/lib/files.ts`). Because the hub speaks existing `fs.read` and upload streams to both nodes, nodes of earlier releases serve direct copies too; leased copies keep their partial file for 24 hours on transient disconnect so resuming seeks the source with `fs.read({ offset })`, while an explicit cancel destroys the staged partial file at once. The explorers' clipboard is shared, so a cut or copy in one machine's explorer pasted in another's (Paste from that machine) copies over too.

### The editor's header

The editor pane has one row, its pane's header ([52](52-ui-components.md#panes)): the unsaved dot and the read-only tag beside the file's name, then its actions. Its second row was dropped: it repeated nothing the header lacked but took a row, and a PDF stacked a third.

- As the header narrows, Save and the Markdown view stay longest, longer than the pane's own buttons (an edit leads to Save; the view changes what is shown); then a preview's Keep Open, Download, Open Changes, word wrap, Load Again and Show in Explorer fold, in that order, into the "⋯", where the file's menu has them too.
- Preview, Split and Source are a segmented control with their words: a fixed set of three ([52](52-ui-components.md#choosing-a-control)); an icon alone did not say which was which.
- A PDF's page (typed; Enter goes there), its steps and its zoom are in the same header, before the file's own actions. The zoom's levels are a dropdown, a list that grows. Where a PDF has no header of its own (each side of a Git diff) they are a line over it; a Quick Look preview's header has them as the editor's does.
- A conflict and a file's mixed line endings are notices under the header. The conflict keeps the editor's own words (Load Theirs, Overwrite, Keep Editing to dismiss it) rather than the kit's conflict notice, which speaks of another client: here a program on the machine is as likely. It offers no View Changes: nothing shows the editor's text against the machine's file.
- Comparing two files: the title is both names, so nothing under the header names them again; Swap and Reload are in the header.

### A scratchpad saves to where it is told, in place

A scratchpad's header says it is not saved to a machine yet. Save To (or the save key) asks under its button for the machine, the folder (its subfolders offered as typed) and the name, and writes the file there; the pane becomes the file's editor. Saved to another machine, the file opens there in a tab of its own and the scratchpad's pane closes: a pane belongs to its machine's layout. Rejected: the Save As dialog for this, a modal for three fields; it stays for what closing the pane asks to save, which is already a dialog.

### Watching, with polling as the fallback

Shown directories, open editors and dialogs follow their paths through the hub's watch of the machine ([06](06-quick-look-and-files.md#files-that-change)) and are polled only where the hub does not watch (a node of an earlier release, a network or FUSE file system, beyond the page's limit). Polling only was rejected: a request every few seconds per machine while nothing changes, and changes seen a poll late. Nothing is followed once the view is closed or hidden.

### Shared resource working copies

Editable documents share a single canonical `WorkingCopy` (`web/src/editor/workingCopy.ts`) keyed by resource URI (`file://<m>/<path>`, `git-index://<m>/<repo>/<path>`, `whiteboard://<boardId>`) rather than per-pane buffers. Split editor panes and a Git working-tree diff of the same file share one Monaco `ITextModel`, one `{ size, mtime, bom, eol }` baseline, and one dirty state while keeping view state (cursor and scroll) per pane: edits appear live in every split, saving in one clears dirty state and refreshes baselines everywhere with no 409 self-conflict, and closing one of two open panes on the same resource does not prompt while the other still holds it. Unmounted dirty copies stay retained in the registry with active unsaved/quit guards until remounted, saved, or dropped from the layout (whiteboards also flush dirty edits immediately on unmount so switching tabs inside the debounce window never drops strokes). External refreshes and hunk updates patch Monaco models through `applyText` (`web/src/plugins/monacoBuffer.ts`) using minimal edit ranges instead of `model.setValue`, preserving the user's `Cmd+Z` undo stack.

### Never overwrite a change made on the machine

A save carries the size and modification time the editor loaded; the node receives the whole text, then checks the file is still as loaded, and a change since is a conflict the pane offers to resolve (**Load Theirs**, **Overwrite**, **Keep Editing**). The node's generic `fs.write` was rejected because it replaces without looking. Binary files and invalid UTF-8 are offered for download rather than opened, since a save could change what the editor did not show; a read error is shown, never an empty file.

### Save in place, as VS Code does

The node opens the file without following links, checks the precondition on that descriptor, truncates, writes and syncs (`backend/features/files/machine/save.ts`), so the inode, hard links, owner, mode, xattrs and ACLs stay and nothing is created beside the file. An atomic save (temporary file renamed over) was rejected: it gives the path another inode, so hard links keep the old text, ownership, xattrs and ACLs are lost, and the temporary file needs a writable directory others could exploit. A write failing after truncation answers `partial_write` and the pane keeps the text.

### Replace only when asked, and undoably; Undo rather than ask

Renames and moves use `renameNoReplace` (`backend/machine/sys/fs.ts`): on the node a taken name fails or gets a free one. A move or copy onto names taken asks once per name, as an upload does: **Replace** puts what is there into the trash first, so its Undo brings it back (deleted for good only after asking, where no trash takes it), **Keep Both** gives a move a free `name-1` and a copy `name copy`, **Skip** leaves it out. The panel does this with the node's existing actions, so a node of an earlier release does it too; rejected: a replacing move on the node, which nodes of earlier releases would ignore and which would replace without a way back. A copy into its own folder is a duplicate and never asks. Delete moves to the user's trash, on another mount only when that trash is the user's own and closed to others, else the panel offers to delete for good. A rename, a move and Move to Trash run at once with **Undo** in a toast ([52](52-ui-components.md#guards)); Undo of Move to Trash asks the node to put each path back, replacing nothing. Deleting for good asks first. Uploads ask once per taken name; **Replace** merges folders, never removing a folder first, which would lose what the upload does not hold. Both `fs.write` and `files.upload` share `LeasedUploadStore` (`backend/machine/uploads.ts`): an upload streams into a private `0600` temporary file opened without following links beside the target (falling back to `<data>/staging/` when the directory is read-only) and is renamed into place once complete, so an incomplete upload never publishes a partial file at the target path; a replaced file with other hard links or another owner is rewritten in place instead, so its inode and links stay. Leased partial uploads (`uploadId`) survive disconnects and node idle exits for up to 24 hours within the host's 32 GiB staged quota, and are removed immediately on explicit cancellation (`DELETE .../uploads/:uploadId`).

### Refused paths, compared by identity

The node refuses the root, every directory holding the home directory, the home directory itself and its own data directory, compared by device and inode after following links, so a link or another letter case does not reach them (`backend/machine/guard.ts`). Only a save may write the files of the data directory people edit by hand (`HAND_EDITED`), which the hub reads again and validates. On the hub's own machine, `backend/kernel/access/hubstate.ts` keeps the hub's secret files (`HUB_SECRET_FILES`) out of every file route at every level and the rest of the hub's state directory out of reach below `admin`.

Saves and replacing uploads keep the final filename when resolving the path for the guard. On macOS, canonicalizing a regular file can substitute the name of another hard link to it.

### Bounded walks on the machine

The filter and Properties walk folders on the machine, never following links, bounded by entries, time and the number of walks per machine; a mount that stops answering holds a thread, not the walk, which answers in time with what it found. The filter's regular expressions run as RE2 (re2js, linear time), so no pattern can stall the node. Properties counts only on request, staying on each path's file system as `du -x` does; folder sizes in the tree's rows were rejected as a walk for every listing and poll, and running `du` on the machine because it differs between systems, is a process to own, and its output is not bounded by entries.

### Reveal only on the hub's own machine

Reveal in Finder applies only to the hub's own machine and a page on that computer, and runs `open -R` or `xdg-open` from fixed system directories, never from `PATH` or a shell.

### What showed a moved file follows it

After a rename or a move (and their Undo), editors, previews, compare panes and database viewer tabs of the path, or of a file below a moved folder, show the new path in place, and an editor's unsaved text goes along, so a later save never writes the old path again.

### Comparing two files reads, never writes

**Select for Compare** and **Compare with Selected** (or two files selected together) open a read-only diff of two files of one machine, shown as the Git plugin's diffs are by reading its `git.diff*` settings by name, since no plugin imports another. Rejected: editable sides, which would make a second editor of a file beside its own with its own save and conflicts; the file's editor is one click away.

### Eager shell with three-tier lazy loading

Clicking a file path in a terminal or chat must open its editor pane synchronously on frame 0 rather than stalling on a lazy plugin download, and clicking a folder path must check `stat` without loading the explorer panel. Rather than wrapping `files` in `lazyPlugin`, `web/src/plugins/files/index.ts` registers a lightweight eager shell and splits its runtime into three tiers:

1. **Eager opener (`FileOpenerService`)**: synchronous layout mutation for editor panes and lightweight `stat`-only folder opening, with zero static imports of Monaco, explorer/editor UI, file watching, or stylesheets.
2. **Lazy watch (`FileWatchService`)**: loaded on demand via `onServiceRequest` (only `gone.ts`) when a preview, editor, or collaborator follows a path or shows gone-file state.
3. **Lazy explorer and decorations (`FileExplorerService`, `FileDecorationsService`, `QuickDiffService`)**: loaded via `onServiceRequest` or when the panel/editor mounts, firing `onView:files` only then so Git stays lazy until the explorer is actually opened.

Rejected: wrapping `files` in `lazyPlugin`, which added async first-click latency to terminal and chat links; eagerly loading explorer services, which pulled tree operations and Git onto startup.

### Monaco, colored by Shiki

Monaco loads on first use with the JSON, CSS and HTML services; TypeScript's is left out, being larger than the rest together. CodeMirror was rejected because the Git plugin's diffs want Monaco's diff editor. Code colors come from Shiki's TextMate grammars (`web/src/highlight`, shared with diffs, previews and Markdown) with the design tokens' syntax colors ([24](24-design-tokens.md)); Monaco's Monarch grammars cover too few languages (no Makefile, TOML, `.env`). Monaco normalizes mixed line endings, so `git.mixedLineEndings` chooses to keep each line's ending, unify them, or open such files read-only. Editors use the app's context menu instead of Monaco's (`web/src/plugins/monacoMenu.tsx`), which opened under an open sidebar and named its items in English.

### Find and replace

Every Monaco editor of the app finds with the app's find bar ([52](52-ui-components.md#lists-dropdowns-and-fields)), with a replace row in editable editors, instead of Monaco's find widget: that widget could not be closed, its close button's hint flickered, and closing only slid it up, leaving its shadow over the text. Monaco registers its find controller whatever is loaded, so the contribution cannot be left out; the app replaces the controller's only ways of creating its widget and gives Find, Replace, Find Next and Find Previous an implementation ahead of Monaco's own (`web/src/plugins/monacoFind.tsx`), so the widget never mounts from a key, Monaco's command palette or a user's binding. Rejected: unbinding the keys alone, which leaves those other ways. Matches are drawn with Monaco's own match styles; Replace replaces the current match and goes on, each one undo step, and Replace All is one undo step.

## Invariants

- `web/src/plugins/files/index.ts` and `opener.ts` must never statically import Monaco, `FilesPanel`, `EditorPane`, `ComparePane`, `ScratchPane`, `PropertiesDialog`, `ops`, `tree`, `upload`, `gone`, `files.css`, or Markdown rendering (`web/src/__tests__/plugins.test.ts` enforces the static import closure and synchronous frame-0 layout mutation).
- Never `setValue` a Monaco model that shows text: it drops the undo history; patch with `applyText` (`web/src/plugins/monacoBuffer.ts`). A model's URI is the resource's canonical URI (`file://<path>?m=<machine>` or `git-index:/<path>?m=<machine>&repo=<repo>`), shared across panes through `workingCopies`, so edits and undo history outlive any single pane.
- Panes (`.pane` in `web/src/styles/workspace.css`) have style containment only: layout or paint containment would make each pane the containing block of Monaco's fixed hover and suggestion widgets, misplacing them and cutting them at the pane's edges.
- Every change is a mutating plugin route, refused below `operate` and audited as `files.<action>`.
- The panel never asks a machine about another machine's paths: a copy between machines reads from the one and writes to the other, each through its own routes.

## Security

[SECURITY.md](../../SECURITY.md) holds the explorer's guardrails and their residual risks (mutating routes, refused paths, the hub's state directory, the trash on shared mounts, in-place saves and forced saves over hard links, Reveal, the walks' bounds); otherwise the node acts with the user's permissions, as a terminal does.
