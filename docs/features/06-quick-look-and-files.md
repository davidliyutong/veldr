# 06 · Quick Look and files

⌘/Ctrl-click a path or URL that scrolled by in a terminal to preview it beside the pane; paste or drop files into a pane as paths; download results, folders as zip archives. Browsing and editing files is the file explorer's ([28](28-file-explorer.md)).

## Context

Agents on remote machines produce plots, videos, PDFs and logs whose paths scroll by in terminals, often rewritten while the user looks at them (a LaTeX build, a regenerated plot). Machines may lack `zip` or `tar`, and the UI's pages run under a strict CSP ([SECURITY.md](../../SECURITY.md)).

## Decisions

### Links and previews

- Links are detected only with ⌘/Ctrl held, so plain clicks stay with mouse-aware programs.
- A preview is a pane of the machine's layout document, so it splits, moves and survives reloads like any pane, and every client follows it. Rejected: previewing only inside VS Code (heavy for a glance, needs code-server); inline terminal images (sixel, Kitty), which the emulator does not support ([26](26-web-terminals.md)).
- The file route streams with HTTP ranges, strong ETags (`"<ino>-<size>-<mtime>"`), and RFC 9110 `If-Range` validation, so a video seeks without downloading everything and a resumed download falls back to a full `200 OK` if the file changed in place rather than splicing old and new bytes.
- PDFs are drawn by pdf.js, which runs no PDF scripts and compiles no code from a PDF. Rejected: Chromium's PDF viewer in a frame of a `blob:`, which the CSP would have to allow, and which reopens each new version at its first page because it tells the page nothing of where the reader is.
- The PDF viewer is a plugin of its own, always on and loaded with the first PDF a pane shows; the preview, the file editor and the Git diff reach it through a service of the plugin platform ([27](27-plugins.md)). Rejected: a viewer component of the app's core, which put pdf.js's know-how (its reader's place, its scoped stylesheet, its messages) into the core for every pane to import.
- A preview has one row of controls, its pane's header: stepping through the media of its folder, the Markdown view, then Download and Open in VS Code as icon buttons that fold first into "⋯" (whose menu has them already), and a PDF's page and zoom as in the editor ([28](28-file-explorer.md#the-editors-header)). Its place among the media of its folder is its state, beside the title. Rejected: the toolbar of its own under the header, which repeated what the pane's menu offered and put a PDF's controls on a third row.
- A folder previewed is the kit's list (the keyboard, the row's menu, a click opens), its crumbs above it. A first read shows that it loads, a failure says why with Try Again, and a file of bytes says it has no preview with Download as the next step (Open in VS Code beside it).
- Where a reader left a document (a PDF's page and zoom, an editor's scroll and cursor, a preview's scroll) is kept by pane in memory and by file in the browser's storage. Each kind of view defines its own state where it is drawn, and a stored state is read back only through its kind, which checks it, since storage holds what any earlier release wrote. Rejected: one store that lists every view's state, which the core would have to change for each new kind of view.

### Files that change

What a pane shows is read again when its file changes on its machine, as VS Code reloads an editor or an image preview.

- The node watches each followed path's directory, not the file itself: a watch of the file ends when a build replaces it by a rename or removes and writes it again. The hub follows the union of what the pages show through one watch stream per machine, with limits per page, stream and node.
- Polling is the fallback where nothing watches (a node of an earlier release, a network or FUSE file system, a limit reached). Rejected as the main way: a request per check while nothing changes, and a change seen up to a poll late.
- A change reaches a pane only once the file has stopped changing, and a file is marked gone only if it stays gone a moment: a build writes its output in steps and may remove it before writing it again. Rejected: reloading on the first event, which would show a half-written PDF or image.
- Images and PDFs are kept in a bounded cache in the page, verified with `If-None-Match` whenever shown, and replaced only by a body that looks complete. Rejected: the browser's HTTP cache, which the desktop app's protocol handler bypasses, so every mount read the whole file.

### Markdown

- Tables fit the pane's width, wrapping cells down to a floor per column, and scroll sideways only when that floor does not fit. Rejected: tables at their content's width, where one long cell made a line as wide as its text.
- A Mermaid diagram is drawn in mermaid's strict mode and shown as an image of its SVG (a `data:` URL), never as markup of the page. Rejected: inserting the SVG, whose `<style>` would apply to the whole page and whose links would navigate it; mermaid's `sandbox` level, which draws in a `data:` frame the CSP refuses.
- While a chat's message streams, a diagram is drawn once its fence closes, not on every token, which would redraw constantly and flicker between drafts and errors.

### Downloads and uploads

- A download is a same-origin link to the hub's route, so the browser saves it like any download and the page holds nothing. A directory or several paths become one zip the node writes while it is downloaded. Single-file downloads broken mid-stream transition to `interrupted` while keeping their watch token so the desktop shell can resume Electron's `DownloadItem` in place (`downloads.resume`) with `Range` + `If-Range` and cumulative progress across segments; archives of unknown size cannot resume and fail cleanly. Rejected: `zip`/`tar` on the machine (not installed everywhere); an archive in a temporary file (disk and retention, and nothing arrives until done); zipping in the page (everything in the page's memory).
- The node marks the archive's end, and the hub aborts a response without the mark, because yamux ends a dropped connection's streams as if they were complete: the browser reports a failure instead of saving a broken zip.
- Uploads use leased resumable staging (`uploadId`, `offset`, `totalBytes`, `sourceFingerprint`): interrupted uploads keep their private `0600` partial file across 15-second idle node exits within a 24-hour lease and a bounded staged quota ([deployment](../deployment.md#remote-resources)), while explicit cancellation destroys the partial file immediately via `DELETE .../uploads/:uploadId`. New hubs declare `earlyReply` so a node encountering `ENOSPC` or an offset mismatch replies and stops reading at once instead of draining the remaining upload stream; requests from older hubs without `earlyReply` keep draining to avoid yamux backpressure deadlocks.
- Both direct copy routes verify the staged prefix before sending the remaining bytes. A stat match alone permits a splice when a tool rewrites a file in place and restores its timestamp. A mismatch or missing proof returns `upload_mismatch` so the client can retry with a new lease from byte zero.
- Dropped files go into the pane's working directory, beside the agent's project, never replacing a file; pasted ones (screenshots, all `image.png`) go to the machine's upload directory under a unique name and expire there ([deployment](../deployment.md#remote-resources)). The server makes the names. Rejected: client-chosen upload paths (collisions, path injection).
- Files of another machine dropped or pasted on a terminal are copied the same way into its working directory and their new paths pasted, as the line before the drop says; refusing them was rejected, since a program wants the file where it runs. Folders are not copied into a terminal, as folders of the computer are not; another machine's explorer copies them ([28](28-file-explorer.md#another-machines-files-are-copied-directly-on-the-hub)). A chat refuses another machine's files, saying so: it attaches files where its agent reads them, and copying into the agent's project unasked was rejected.

### Transfers in the status bar

- Uploads and downloads live in the status bar only: one item, always there, says how many run and how far together (the time left in its hint) while a transfer runs, for a while that one finished, and that one failed until the user opened its list; otherwise it is its icon alone. It stays when nothing runs because it is the way to the finished transfers (open one, download it again); an item that left with the last transfer left those findable only through the palette and the explorer's menus. A press opens a popover listing every transfer, uploads and downloads together (a copy from another machine is an upload of the machine it goes to), each with its name, machine, progress and speed, Cancel while it runs, Resume for interrupted downloads or in-session failed uploads (slicing the local `File` or resuming a cross-machine copy from the committed offset after validating the source fingerprint), and once done Open and Show in Folder (an upload's preview and its place in the explorer; a download's file on this computer, in the desktop app); a download is downloaded again from its row. Clear Finished is in its head. Rejected: a Transfers panel of the rail, which took a place beside the panes for a list looked at for a moment and left; a popover each for uploads and downloads, two buttons growing in the status bar.
- The item stays for a failure until the popover was opened, since a transfer can fail while the user looks elsewhere and its toast went; a finished one keeps it a short while unless the popover was opened since. Failures from before the page started are its history's, not news.
- A running transfer is a long task of the window's (`web/src/ui/tasks.ts`, registered by the plugin while the transfer is running), drawn in the popover with the kit's progress (share, speed, time left, Cancel), so a transfer, an install and a deployment show progress one way. It has no Move to Background: the status bar is already where it is shown.
- Cancel All is held, since each cancelled transfer starts over from nothing; from a key or the menu's Enter it asks instead (52). Delete on a running transfer asks first; Clear Finished runs at once with Undo.
- Code that asks a list to show (a toast's Show, the explorer's Show Transfers, the command `transfers.show`) opens the popover, and shows the status item again if the user hid it, since nothing else shows transfers.

### Where downloads went

- Chromium tells a page nothing about its downloads, so the hub reports them, only to the page that tagged the download with its random id. Rejected: download events to every page, whose other users, viewers too, would learn the names and could cancel.
- Where a download was saved is known to the desktop shell, not the page: the shell records it from `will-download` of the hub's download route on the window's own origin, by the download's id (`desktop/src/downloads.ts`), and retains interrupted `DownloadItem` handles in memory (bounded) so `downloads.resume` resumes the partial file in place when Chromium reports `canResume()`. The page asks by id only, never with a path, and Open shows a program in the file manager instead of running it.

## Invariants

- pdf.js's stylesheet, written for its own viewer page, is nested under the PDF view at build time (`web/src/plugins/pdf/scope.ts`); unscoped it restyles the app's sidebar and color scheme, and a version whose stylesheet cannot be nested fails the build.
- The media cache types its Blobs by the file's extension (images and PDFs only), never by the answer's type, so no file becomes a document of the UI's origin.

## Security

Served files, uploads, downloads and watches have rows in [SECURITY.md](../../SECURITY.md). A page follows over `files.watch` only what it may read, checked when it asks and again for every event sent.
