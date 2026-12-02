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
| Drawing a diagram as each token arrives | Work on every token, and a diagram flickering between drafts and errors. |
| Tables at their content's width, scrolling sideways | A long cell made a line as wide as its text. |

## Failure modes

- A machine that disconnects mid-download: no end mark, the browser reports a failure.
- A hub restarted, or a page away too long: running downloads end as `lost`.
- A pane directory that cannot take an upload: the file goes to the upload directory, with a note.
- mermaid's chunks cannot load, or a diagram does not parse: its source shows as code with a note; the next block tries again.
- A Mermaid fence never closed: drawn once the text is whole, without an error note (a text cut short is not the diagram's fault).

## Security

Rows of [SECURITY.md](../../SECURITY.md): served files carry `nosniff` and a sandboxing CSP, HTML as `text/plain`, so a file cannot run script on the app's origin; the Markdown renderer sanitizes with an allowlist (`web/src/markdown/sanitize.ts`) and turns remote images into links, and draws Mermaid diagrams in mermaid's strict mode as images of their SVG, within bounds of size and edges; uploads (at most 4 GiB, refused below `operate`) never replace a file or follow a link; downloads are audited and their events go only to the watching page.

## Testing

- `backend/features/files/`: `serve.test.ts`, `names.test.ts`, `transfers.test.ts` (ranges, content types, names, transfers, cancels); `backend/machine/fsops.test.ts` (archives, the end mark).
- `web/src/__tests__/`: `markdown.test.tsx` (the renderer; Mermaid blocks with mermaid mocked: the image, the source button, errors, the size bound, streaming, the theme; tables and inline code wrapping), `core.test.ts`, `terminalLinks.test.ts` (detection, where a path opens), `vt.test.ts` (hyperlinks), `previewPane.test.tsx`, `drop.test.ts`, `transfers.test.ts`, `download.test.ts`.
