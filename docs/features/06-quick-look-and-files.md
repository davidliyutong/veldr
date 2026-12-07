# 06 · Quick Look and files

## Context

Agents on remote machines produce plots, videos and logs whose paths scroll by in terminals. Looking at one should take one click; taking results home, and handing screenshots to agents there, should be as easy.

## Goals / non-goals

Goals: ⌘/Ctrl-click a path or URL in a pane, also one wrapped over rows; preview images, video (with seeking), audio, PDF, text, Markdown (tables that fit the pane, Mermaid diagrams) and directories; paste or drop files into a pane as paths, uploading them when they are not on its machine; download paths, folders as zip archives; follow transfers in panels.

Non-goals: browsing, changing and editing files ([28](28-file-explorer.md), VS Code panes).

## Design

### Links

- `web/src/terminal/links.ts` finds OSC 8 hyperlinks, URLs, paths and bare file names with optional line, column or range suffixes in the row under the pointer, only with ⌘/Ctrl held so plain clicks stay with mouse-aware programs. Soft-wrapped rows, rows filled to the last column (programs that wrap their own text leave no soft-wrap mark) and paths inside a TUI's box borders are joined; boundaries stop at CJK text and punctuation.
- `openLink.ts` resolves relative paths against the terminal's directory and hands them to `actions.openPath`: a folder is revealed in the file explorer's tree; a file opens (`files.openLinks` = `editor`) in the explorer's preview editor split beside the terminal, reused by the next link, at the line given, or with `vscode` (non-media files) in VS Code ([05](05-vscode-panes.md)); without the explorer, in VS Code or Quick Look.

### Preview

`web/src/components/PreviewPane.tsx`: a pane of the layout document (`{"preview": {"id", "path"}}`, [22](22-terminal-protocol.md)) that splits, moves and survives reloads like any pane; stepping to a sibling or into a directory changes the document, so every client follows. `GET /api/m/{id}/file` streams through the agent with HTTP ranges and ETags, so a video seeks without downloading everything. A video takes the pane's body from its first frame, its picture inside scaled down as an image's (`MediaView`, `.preview-video`): the element reports 300×150 until the metadata arrive, then the picture's size, and a box that followed those jumped while a slow machine sent the video. Text is highlighted, Markdown rendered (`web/src/markdown`). A file deleted or moved away is struck through and its last content stays.

Every picture, video, audio file and PDF shown has the file's menu on the media itself, as its tab and its pane's header have it: an image adds **Copy Image** (its pixels as PNG, `lib/copyImage.ts`), a PDF its own Copy, Find and Reset Zoom first (`MediaView`'s and `PdfView`'s `menu`). The explorer's editor gives its open file's menu ([28](28-file-explorer.md)); this pane, used while the explorer is off, Open in VS Code, Copy Path and Download, and Markdown it shows rendered or as source per file for as long as its window is open. A Markdown document's file links and images ([the renderer](#security)) add the explorer's entries for the file (Open to the Side, Copy Relative Path, Download, Reveal…) where the explorer is on; inside a chat's transcript the transcript's menu is used instead. A copy from these menus says that it copied or why it could not.

A PDF is drawn by pdf.js (`pdfjs-dist`, `web/src/pdf/pdfjs.ts`, `components/PdfView.tsx`), a chunk of its own loaded with the first PDF: pages, zoom, fit to width, text selection, links and find (the find key in the pane). Its worker and the data it fetches (CMaps, standard fonts, WebAssembly decoders, an ICC profile) are assets of the UI's origin (`assets/pdfjs/`, copied by `vite.config.ts`); it runs no PDF scripts and compiles no code from a PDF. Its stylesheet, written for pdf.js's own viewer page, is scoped to the view at build time (`web/src/pdf/scope.ts`, `vite.config.ts`): as it is, it styles class names the app uses too and the page's root, so once a PDF was shown the left sidebar took the look of pdf.js's floating sidebar (purplish in the dark, rounded, shadowed, wider than its column) and the page's color scheme followed the system's. Every rule is nested in `:where(.pdf-view)`, keeping its specificity; `:root`'s declarations go to the view, but for its color scheme (the theme's) and what pdf.js's code sets on the root. A version whose stylesheet cannot be nested fails the build.

### Files that change

What a pane shows is read again when its file changes on its machine, as VS Code reloads an editor or an image preview when a watcher tells it: a LaTeX or Typst build writing the PDF again, a plot regenerated, a log appended.

- **Watching** (`backend/features/files/machine/watch.ts`, `watch.ts` beside `hub.ts`, `web/src/plugins/files/gone.ts`): a page tells the hub the paths it shows (`files.watch` on `/ws`, its whole set, active panes first, then expanded directories, then passive tab titles, at most 256 a machine); the hub follows their union through one `watch` stream per machine (an action of the files protocol), and the node watches each path's directory (inotify, FSEvents; a followed directory also itself so a change inside it is told too, and a symlink's resolved target directory as well). A directory watch rather than the file's own survives a file replaced by a rename or removed and written again, which compilers and atomic saves do (VS Code's non-recursive watcher re-attaches for the same reason). Events are coalesced (75 ms) and a path statted at most every 200 ms; a line goes to the hub only when the path's state (there or not, size, modification time; the version the file route's ETag carries) changed. Where the hub does not watch a path (a node of an earlier release, a network or FUSE file system on Linux or macOS, a limit, a machine not connected, a page that may not), Hub-mediated writes and uploads nudge watching pages right away and the page polls its stat with the other paths of the machine, one request every 5 s while the page is visible, as before; watched paths are polled too every 60 s as a safety check.
- **Settling**: a change reaches a pane only once it held: checked again 500 ms later (one stat, batched), longer while it keeps changing (the wait doubles up to 5 s), as LaTeX Workshop waits for a PDF to stop changing. A watched file that disappears is marked gone only if it stays gone for 1 s: a build that removes its output and writes it again does not strike the title through, and the pane keeps the last copy.
- **The media cache** (`web/src/lib/mediaCache.ts`): images and PDFs are read once into a Blob typed by their extension and shown from it (an object URL for an `<img>`, bytes for pdf.js), by machine and path, so a pane shown again (media panes are not kept mounted hidden, `keptPanes.ts`; the desktop app answers its pages' requests outside Chromium's HTTP cache) shows its copy at once. Each showing asks whether the file changed, as VS Code's file service reads with an etag: `If-None-Match` with the copy's ETag, `304` keeps it, `200` replaces it. A copy is replaced only by a body that looks complete (a PDF with its header and `%%EOF`, a PNG ending with `IEND`, a GIF with its trailer, a JPEG with its end marker); otherwise it stays and the version is read again after 5 s, at most 3 times. A check that fails (offline, a file removed during a build) keeps the copy. The cache holds 256 MiB, the least recently shown first to go but never what a pane shows; a file over 64 MiB is shown from its URL (pdf.js reads it with ranges) and not kept. Video and audio are not cached: they stream with ranges and are loaded again when their file changes while shown. The Git diff's versions of an image or a PDF ([31](31-git.md)) are entries read from a URL of their own (the raw route's): kept by that URL, never followed, verified by their blob's ETag whenever the diff reads its sides again, taken whole as they come (a blob is never half written), and failing rather than shown from their URL above 64 MiB.
- **What follows its file**: the preview pane's and the editor's media (a PDF keeps its zoom and scroll position: the new version is drawn behind the one shown and takes its place once its page in view is drawn); the preview pane's text and Markdown (read again; shown again, asked with `If-None-Match`) and directories (listed again when something in them changes); Markdown's own images, in previews, the editor's Markdown preview and chats (`components/MachineImage.tsx`, through the media cache); the editor's text ([28](28-file-explorer.md)) and the explorer's folders, whose own polls stop for what the hub watches.

### Markdown

`web/src/markdown` renders Markdown wherever the UI shows it: this preview, the editor's ([28](28-file-explorer.md)), chats and transcripts ([35](35-agent-native-view.md), [37](37-agent-chats.md)) and the AI assistant's results ([43](43-ai-assistant.md)). Its packages load with the first text shown.

- **Tables** fit the width they have: cells wrap, long words and URLs too, down to a floor per column, a header's longest word and inline code's longest run between its breaks (`codeBreaks`: after the separators of paths and names, between camelCase words, within any longer run); only a table whose columns cannot fit at that floor scrolls sideways.
- **Mermaid diagrams**: a ```` ```mermaid ```` block is drawn by mermaid (`mermaidRender.ts`, `MermaidBlock.tsx`), chunks of their own loaded with the first diagram (the copy of mermaid the whiteboard's Excalidraw already ships, [51](51-whiteboard.md), so the bundle carries it once). mermaid runs in its strict mode with SVG text labels, and the SVG it makes becomes the `data:` URL of an image, never markup of the page. Its colors are the design tokens of the theme in use ([24](24-design-tokens.md)); a change of theme or accent draws it again. While a chat's message arrives, a block whose fence is still open shows its source and is drawn once the fence closes, not on every token; an edited source is drawn again once it stops changing; results are kept by source and theme, so a block mounted again (the message once complete, a list scrolled back) shows its diagram at once. A button switches between the diagram and its source; the copy button copies the source. A source that does not parse shows as code with a short note (the parser's message in its tooltip), as does one too large to draw, which mermaid never sees.

### Downloads

`GET /api/m/{id}/download` (`backend/features/files/hub.ts`): one file as itself, a directory or several paths as one zip the agent writes while it is downloaded (`fs.archive`, `backend/machine/fsops.ts`). A same-origin link starts it, so the browser saves it like any download and the page holds nothing. Every Download the page offers starts it this way (`web/src/download.ts` `startDownload`), the preview pane's and the editor pane's buttons included, so each shows in the downloads panel and its history; none links `/file` itself. The agent marks the archive's end; yamux ends a dropped connection's streams as if complete, so the hub aborts a response without the mark and the browser reports a failure instead of saving a broken zip.

### Pasted and dropped files

`web/src/drop.ts`: pasted or dropped files arrive in the pane as shell-quoted paths, as a terminal delivers dropped files. The desktop app pastes local files' own paths on the local machine ([16](16-desktop-packaging.md)); otherwise each file is uploaded (`POST /api/m/{id}/upload`, streamed; folders are left to the file explorer). Dropped files go into the pane's working directory, next to the agent's project, never replacing a file; pasted ones (clipboard screenshots, all `image.png`) go to the machine's upload directory under a unique name and expire there ([10](10-remote-resource-lifecycle.md)).

### Transfer panels

`web/src/transfers.ts`, `components/Downloads.tsx`, `backend/features/files/downloads.ts`: status bar panels with progress and recent history (names and paths, never contents). A cancelled upload leaves no partial file. Browsers tell a page nothing about downloads, so the hub reports them: the page tags the link with a random id and sends `download.watch` over `/ws`, the hub sends that page alone the download's events, and `download.cancel` makes it break the response off.

Where a download went on this computer is known in the desktop app only: its shell sees each `will-download` of the hub's download route on the window's own origin and records the path it was saved at, by the download's id (`desktop/src/downloads.ts`; the last 200, a paired hub's going with the hub). A finished row then offers Show in Finder (File Explorer, the file manager) and Open, and its menu Copy Path on This Computer; the page asks by id only (`host().downloads`, `desktop:downloads-*`), and Open shows a program instead of running it. Elsewhere, and for a file moved since, those are left out and the row says why when asked. Every row's menu also shows its source in the file explorer (one path), copies the source paths, downloads again, cancels or forgets; an upload's menu previews the file, opens it in the editor, shows it in the explorer and, on the hub's own machine, in the system's file manager.

The panels follow the guards of [52](52-ui-components.md): Cancel all is held (a cancelled transfer starts over from nothing; a click that cannot be held asks), Delete on a running transfer asks first, and Clear history runs at once with Undo.

## Alternatives considered

| Option | Why not |
| --- | --- |
| Preview only inside VS Code | Heavy for a glance; needs code-server. |
| Inline terminal images (sixel, Kitty) | The browser's emulator has no image support ([26](26-web-terminals.md)). |
| Client-chosen upload paths | Collisions and path injection; the server owns the name. |
| `zip`/`tar` on the machine, or an archive in a temporary file | Not installed everywhere; disk and retention, nothing arrives until done. |
| Zipping or fetching downloads in the page | Holds everything in the page's memory. |
| Download events to every page | Other pages, viewers' too, would learn names and could cancel. |
| Mermaid's SVG put into the page | Its `<style>` would apply to the whole page and its links would navigate it; an SVG as an image runs nothing, loads nothing and links nowhere. |
| mermaid's `sandbox` level | It draws in a `data:` frame, which the UI's CSP (`frame-src 'self'`) refuses. |
| Chromium's PDF viewer in an `<iframe>`, from a `blob:` of the cache | A frame of `blob:` documents in the UI's CSP, and each new version would open at its first page: the viewer tells the page nothing of where the reader is. |
| The browser's HTTP cache (ETag, `no-cache`) | The desktop app's pages are answered by its protocol handler, outside Chromium's cache: every mount read the whole file. |
| Polling every shown file | A request per check while nothing changes, and a change seen up to a poll late; kept as the fallback. |
| A watch of the file itself | Ends when a build replaces the file (rename, or remove and write again). |
| Reloading on the first event | A build writes its output in steps: a half-written PDF or image would be shown, or fail to load. |
| Drawing a diagram as each token arrives | Work on every token, and a diagram flickering between drafts and errors. |
| Tables at their content's width, scrolling sideways | A long cell made a line as wide as its text. |

## Failure modes

- A machine that disconnects mid-download: no end mark, the browser reports a failure.
- A hub restarted, or a page away too long: running downloads end as `lost`.
- A pane directory that cannot take an upload: the file goes to the upload directory, with a note.
- mermaid's chunks cannot load, or a diagram does not parse: its source shows as code with a note; the next block tries again.
- A Mermaid fence never closed: drawn once the text is whole, without an error note (a text cut short is not the diagram's fault).
- A node of an earlier release, a network file system, too many paths: the page polls the paths' stat as before.
- A build still writing a PDF or image: the copy shown stays until the file settled and looks complete; a version that never does (a broken build) is read at most 3 times and the last good copy stays.
- A file removed and written again by a build: not marked gone; the copy stays.
- pdf.js cannot read a version: the one shown stays; one never shown says so, with download and VS Code offered by the pane.

## Security

Rows of [SECURITY.md](../../SECURITY.md): served files carry `nosniff` and a sandboxing CSP, HTML as `text/plain`, so a file cannot run script on the app's origin; the Markdown renderer sanitizes with an allowlist (`web/src/markdown/sanitize.ts`) and turns remote images into links, and draws Mermaid diagrams in mermaid's strict mode as images of their SVG, within bounds of size and edges; uploads (at most 4 GiB, refused below `operate`) never replace a file or follow a link; downloads are audited and their events go only to the watching page. A page follows only what it may read: `files.watch` is checked as a stat of the path would be (the page's own level on the machine for the file explorer, from its connection's user and device class; the hub's own files on its machine), when it asks and again for every event sent. The media cache types its Blobs by extension (images and PDFs only, never the answer's type), so no file becomes a document of the UI's origin; SVG stays in an `<img>`; pdf.js runs no PDF scripts and compiles no code from a PDF.

## Testing

- `backend/features/files/`: `serve.test.ts`, `names.test.ts`, `transfers.test.ts` (ranges, content types, names, transfers, cancels); `backend/machine/fsops.test.ts` (archives, the end mark).
- `backend/features/files/`: `machine/watch.test.ts` (a path told when added and when it changes, bursts coalesced, shared and closed directory watches, a directory not there yet or replaced, network file systems and limits refused, the system's own watch as an extended test), `machine.test.ts` (`watch` through the wire), `watch.test.ts` (the hub's union of the pages' paths, limits, refusals, a page that may no longer read, a node of an earlier release, a broken stream, `files.watch` on `/ws` with and without a page's own level).
- `web/src/__tests__/`: `filesWatch.test.ts` (the set the hub is asked to watch, settling, a rebuild's removal, batched polls that skip watched paths and stop while hidden), `mediaCache.test.tsx` (a pane shown again, conditional checks, replacement and revocation, one load at a time, eviction and pinning, the per-file cap, incomplete bodies, failed checks, entries read from a URL of their own), `pdfView.test.tsx` (pdf.js stood in for: a new version behind the one shown at the reader's place, one that cannot be read, views that scroll together; the installed version's stylesheet nested in the view's scope), `markdown.test.tsx` (the renderer; Mermaid blocks with mermaid mocked: the image, the source button, errors, the size bound, streaming, the theme; tables and inline code wrapping), `core.test.ts`, `terminalLinks.test.ts` (detection, where a path opens), `vt.test.ts` (hyperlinks), `previewPane.test.tsx`, `drop.test.ts`, `transfers.test.ts`, `download.test.ts` (with the desktop app's record of where a download was saved, its menu and the panels' guards); `desktop/src/downloads.test.ts` (what the shell records and for which hub, programs shown not opened, the records' bound and file, the IPC taking ids only).
