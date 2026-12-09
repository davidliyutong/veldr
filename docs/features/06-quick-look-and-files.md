# 06 · Quick Look and files

⌘/Ctrl-click a path or URL that scrolled by in a terminal to preview it beside the pane; paste or drop files into a pane as paths; download results, folders as zip archives. Browsing and editing files is the file explorer's ([28](28-file-explorer.md)).

## Context

Agents on remote machines produce plots, videos, PDFs and logs whose paths scroll by in terminals, often rewritten while the user looks at them (a LaTeX build, a regenerated plot). Machines may lack `zip` or `tar`, and the UI's pages run under a strict CSP ([SECURITY.md](../../SECURITY.md)).

## Decisions

### Links and previews

- Links are detected only with ⌘/Ctrl held, so plain clicks stay with mouse-aware programs.
- A preview is a pane of the machine's layout document, so it splits, moves and survives reloads like any pane, and every client follows it. Rejected: previewing only inside VS Code (heavy for a glance, needs code-server); inline terminal images (sixel, Kitty), which the emulator does not support ([26](26-web-terminals.md)).
- The file route streams with HTTP ranges and ETags, so a video seeks without downloading everything.
- PDFs are drawn by pdf.js, which runs no PDF scripts and compiles no code from a PDF. Rejected: Chromium's PDF viewer in a frame of a `blob:`, which the CSP would have to allow, and which reopens each new version at its first page because it tells the page nothing of where the reader is.
- The PDF viewer is a plugin of its own, always on and loaded with the first PDF a pane shows; the preview, the file editor and the Git diff reach it through a service of the plugin platform ([27](27-plugins.md)). Rejected: a viewer component of the app's core, which put pdf.js's know-how (its reader's place, its scoped stylesheet, its messages) into the core for every pane to import.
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

- A download is a same-origin link to the hub's route, so the browser saves it like any download and the page holds nothing. A directory or several paths become one zip the node writes while it is downloaded. Rejected: `zip`/`tar` on the machine (not installed everywhere); an archive in a temporary file (disk and retention, and nothing arrives until done); zipping in the page (everything in the page's memory).
- The node marks the archive's end, and the hub aborts a response without the mark, because yamux ends a dropped connection's streams as if they were complete: the browser reports a failure instead of saving a broken zip.
- Dropped files go into the pane's working directory, beside the agent's project, never replacing a file; pasted ones (screenshots, all `image.png`) go to the machine's upload directory under a unique name and expire there ([deployment](../deployment.md#remote-resources)). The server makes the names. Rejected: client-chosen upload paths (collisions, path injection).

### Transfer panels

- Chromium tells a page nothing about its downloads, so the hub reports them, only to the page that tagged the download with its random id. Rejected: download events to every page, whose other users, viewers too, would learn the names and could cancel.
- Where a download was saved is known to the desktop shell, not the page: the shell records it from `will-download` of the hub's download route on the window's own origin, by the download's id (`desktop/src/downloads.ts`). The page asks by id only, never with a path, and Open shows a program in the file manager instead of running it.

## Invariants

- pdf.js's stylesheet, written for its own viewer page, is nested under the PDF view at build time (`web/src/plugins/pdf/scope.ts`); unscoped it restyles the app's sidebar and color scheme, and a version whose stylesheet cannot be nested fails the build.
- The media cache types its Blobs by the file's extension (images and PDFs only), never by the answer's type, so no file becomes a document of the UI's origin.

## Security

Served files, uploads, downloads and watches have rows in [SECURITY.md](../../SECURITY.md). A page follows over `files.watch` only what it may read, checked when it asks and again for every event sent.
