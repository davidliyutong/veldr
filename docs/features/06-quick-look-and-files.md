# 06 · Quick Look and files

## Context

Agents often regenerate files while someone reads them. A terminal link should open beside the work without installing an editor on the machine. Restored previews, downloads and terminal pastes must keep working when [Explorer](28-file-explorer.md) is disabled.

## Decisions

### Links and previews

Require a modifier for terminal links so ordinary clicks reach mouse-aware programs. Store the preview as a layout pane for moves, splits and reloads. Register the pane with the window and defer its renderer until first use. Editors and Git diffs can use shared media rendering before a preview opens.

Keep reading positions by pane in memory and by file in local storage. Let each viewer validate its own saved state because older releases may have written it.

Use a shared PDF reader so the page can restore position across rebuilds. Keep PDF scripts disabled, scope the viewer's stylesheet and ship the same offline decoder assets in development and packaged builds. Missing assets can affect just one document.

A [build preview](55-latex-studio.md#building-and-navigating) can supply PDF bytes directly. Begin a temporary highlight only when its page renders. Repeated explicit jumps count separately. Redrawing a page can reposition a mark without changing the file's saved reading position.

### Files that change

Watch the parent directory because renaming a replacement over a file ends a watch on the file itself. Share a bounded watch stream per machine. [Poll](28-file-explorer.md#navigation-and-reads) when the node or mount cannot watch a path. Wait for changes to settle before reloading or declaring a file gone. A rebuild can briefly remove its output.

A transient read failure can leave the last complete preview visible. Explicit denial discards it. Revalidate cached bytes and replace them only with a complete response. Apply size bounds while reading, including Git blobs with no declared length.

A disconnect or machine replacement invalidates cached snapshots, validators and pending reads even if the machine ID stays the same. Let the last reader cancel shared work.

### Markdown

Wrap table cells to a minimum width before scrolling horizontally. Render Mermaid in strict mode as an image. Inserting its SVG into the page could affect styles or navigation. Wait for a streaming message's closing fence before drawing the diagram.

### Downloads and uploads

HTTP ranges let readers seek and downloads resume without buffering the whole file. A changed `If-Range` validator requires a fresh body; an older node that omits both stamp and inode gets a weak validator so ranged resumes fail closed to a full body. Only `If-Range` resumes require the opened file to match the pre-open validator; other responses derive headers from the opened file so actively growing files can still be downloaded and previewed. Stream ZIP archives directly from the node because machines may lack archive tools and a temporary archive would need disk space and cleanup. Require an explicit end marker because yamux can otherwise make a broken connection look complete. An interrupted archive cannot resume.

Keep incomplete uploads private under a [bounded lease](../deployment.md#remote-resources) across disconnects and idle node exits. Resuming a lease must match the original target path, conflict mode and source fingerprint; omitting a recorded fingerprint fails closed. Explicit cancellation discards them. Only stop consuming a failed upload early if the sender understands early replies. Otherwise a blocked writer can prevent the reply from reaching it.

[Cross-machine copies](28-file-explorer.md#another-machines-files-are-copied-directly-on-the-hub) must verify the staged prefix against the source before resuming. A file can change while retaining its size and modification time. Use the same open descriptors after hashing. Restart from zero when the proof fails or when falling back to page-relayed streaming against an older hub. Release the source if opening the destination fails.

A terminal drop copies into its working directory without overwriting files. Clipboard images need unique server-generated names and bounded retention. Leave folder copying to Explorer. A chat refuses attachments on other machines because copying into an agent's project requires a separate decision.

### Transfers in the status bar

Keep one transfer list accessible after completion. A failure can outlast its toast. Confirm cancellation of all transfers because it discards resumable work. The confirmation applies only to attempts shown when it opened. A retry can reuse an upload ID.

The window owns live transfer handles. Persist only history. An unreadable or incomplete list cannot prove that another window removed an upload. Preserve unsaved edits until they can be reconciled with a complete list. Clear only the entries the user saw. Undo can restore their history, but eviction has already released their sources and leases.

Preserve earlier permanent failures on a folder retry because already visited files can be skipped. Bind folder preparation, enqueueing and resumable retries to the original machine identities so a replacement host that reuses a machine ID cannot receive a resumed upload or download.

### Where downloads went

Chromium does not tell the initiating page where it saved a file. Route progress by download ID to the interested window. The shell resolves that ID in the original hub's records, so the page cannot supply an arbitrary local path. Reveal executable files in the file manager to prevent accidental execution.

Keep resumable Electron handles in bounded memory. A late resume response may start a replacement only if the transfer is still interrupted. Completion or cancellation can arrive first.

## Security

Check protected paths when accepting a watch. A notification cannot authorize a later file read. Derive cached image and PDF types from known extensions so a response cannot turn a preview into an active document on the UI origin. See [file safeguards](../../SECURITY.md#machines-files-and-downloads).
