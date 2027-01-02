# 28 · File explorer

## Navigation and reads

Each explorer owns its machine, selection and scroll position. A shared tree moved the selection in unrelated panes. A pinned panel can follow terminals only on its own machine. Shell directory changes apply immediately. A program must settle in a directory first so that starting an agent there moves the tree but a build walking the project does not.

Navigation history belongs to one explorer on one machine and workspace. Manual navigation stops following the terminal so its next update cannot undo the user's choice. A typed path becomes the root only after its listing succeeds. Showing a terminal directory opens that directory, while revealing a file selects it in its parent.

Terminal and chat links need a synchronous file opener. Keep Monaco, directory browsing, watches and decorations off that startup path. Importing a module alone cannot install commands. After an asynchronous directory probe or plugin load, recheck the original machine, access and plugin activation before navigating.

Refreshing a directory supersedes its previous listing, even at the same root. Changing roots or closing the last view releases listings and searches. File reads can outlive a view because several panes can share a document. Disconnect retires the request and its readers together so that a late release cannot cancel a replacement. Deactivation clears cached bytes while preserving unsaved work.

Disk changes invalidate every view of the path. A [watch](06-quick-look-and-files.md#files-that-change) expires when either its subscriber or its provider leaves. Poll where watches are unavailable, including on some network mounts. Keep a shared poll alive until its last path leaves. A push, a newer poll or a disconnect invalidates older observations. A delayed deletion notice from the previous connection cannot prove a file is gone.

Filename search respects Git ignore rules by default. Including ignored files leaves the tree’s hidden-file and exclusion settings intact. Settings, the tree and the node must agree on basename patterns and count Unicode code points. The project walker skips metadata only [statistics](54-project-statistics.md) needs. The explorer's filter finds every match, told as the walk goes: a cap on results or visited entries hid files that were there. What bounds it is memory, on the node for the folders that wait and in the window for the matches and their rows, and a time only a file system that never answers reaches. The explorer says so when either cut the answer. The node keeps nothing of what it told, and the walk ends with the panel, the query or the connection. Path completion wants a few good names at once and keeps small budgets. Other recursive queries have budgets because a mount can stop responding. Count directory sizes on demand and stay on that file system to avoid a walk on every listing.

## Moving and copying

[Drag and paste](52-ui-components.md#drops-and-cut-and-paste) carry object references. Outside the app the clipboard can also supply ordinary path text. Matching path text alone cannot authorize a move. System paste must match the window's current selection marker, while the explorer menu explicitly uses that window's selection.

Reserve a cut through the conflict decision and transfer. A newer selection wins even if the original pane closes. Resolve duplicate source names before changing the destination. Identify each source by its full path, never its basename. Keep a file and a same-named directory separate. A replacement must not trash another source or its ancestor.

Prefer undoable operations. Move a replaced item to trash first and never overwrite a newer occupant on restore. Ask before permanent deletion when private trash is unavailable, and recheck the destination machine's identity after every confirmation or context menu choice. A folder upload merges with an existing folder so unrelated contents survive; failed nested directories keep the source incomplete rather than clearing a cut selection. After a move or undo, retarget open views and dirty copies, including descendants of a moved folder. A later save must not recreate the old path.

### Another machine's files are copied directly on the hub

Cross-machine transfers always copy, even after Cut. Partial success cannot justify deleting a source. Clear only fully enumerated and transferred items from the cut selection. Preserve the clipboard marker for the rest.

The hub checks both ends and streams between nodes to avoid relaying bytes through the browser. Skip nested symlinks to avoid cycles. Stage incomplete uploads privately. A disconnect can preserve a leased partial transfer for resume, while explicit cancellation discards it.

Use the same validated descriptor for prefix verification and streaming. Keep bytes read before admission with the operation. Native relays must finish the upload body and still receive its receipt. Losing a response after a rename is ambiguous. Reconcile against the upload record before retrying. A copy request carries paths and progress on the control channel while data moves between native endpoints.

Commit a completed upload by rename when the destination can be replaced without changing ownership or breaking hard links. Otherwise update the writable file in place. Serialize that decision with editor saves by file identity because two names can refer to the same file. Recheck the name after waiting. An earlier writer can have replaced the destination.

## Shared resource working copies

A canonical resource owns its text, undo history, dirty state, disk baseline and pending save across all windows of the app. Split editors and the [Git](31-git.md) working-tree diff share them. Each view owns its cursor and scroll position. Patch existing Monaco models with edits because replacing the entire value drops undo history.

Sharing a registry fixes renames across windows of the same app. It cannot tell whether another device moved a file or deleted it. In either case the draft stays at the old path, and saving writes it back exclusively so a competing creation still conflicts instead of being overwritten.

Reserve the affected paths for a local file operation, including descendants and saves that can also update the working tree. Existing saves finish first. Queued saves recheck the target and revision. Editing remains available. A successful deletion or replacement releases only the draft revision reviewed for that item. An error or lost reply leaves it intact. The existence of a target cannot establish who created it.

On a successful move, retire a clean destination and follow the source model. If a newer draft occupies the destination, keep both drafts at their original paths. The source draft has lost its write target. Offer Save As, even if the old name becomes free. The same recovery is available when a parent directory disappears. A local binding follows only views from the operation's snapshot until the shared layout catches up or repurposes them. This prevents a rejected layout write from sending a later save to the old path. A machine or repository that is no longer available leaves its drafts available to copy or discard.

A reload may replace only the revision the user saw. Dismissing a conflict applies only to that disk revision. Failed reads leave conflict actions available. Concurrent initial reads and explicit creation of a missing file adopt the first hydrated copy across all panes. File comparison is read-only to avoid a second writer with an independent conflict decision.

Scratchpad panes were removed because drafts lived only in browser-local storage while panes are shared across clients through the hub layout. Converting a scratchpad in place into a file editor on Save As was also a recurring source of data-loss races.

### Guarded saves

A replacement can preserve length and modification time. Watchers use a file identity stamp, but coarse timestamps can still hide in-place edits. A guarded save checks the original bytes by digest, including the byte order mark, on the same descriptor it writes. A guarded update must explicitly permit recreation. An older request that requires an existing file cannot grant it. Once the node observes an absent file it may only create it exclusively in the original resolved directory. A matching timestamp or digest cannot authorize replacing a competing creation. Refuse unsupported writes before streaming. A concurrent external writer can still intervene between verification and truncation.

Save in place to preserve hard links, ownership, permissions and extended attributes. Renaming a temporary file over the target breaks those guarantees. On macOS resolving a regular file can substitute another hard link's name, so retain the final filename during path checks. Keep the user's text after a partial write and require a fresh decision if the document, baseline, revision or write authority changes. Invalid UTF-8 must not be saved as replacement characters.

### An interrupted save

A successful HTTP status can precede a lost response body. Reconcile the receipt before retrying. If necessary compare an uncached read with the submitted UTF-8 bytes, including line endings and the byte order mark. Matching bytes establish current contents without identifying the writer. An unreadable file leaves the outcome unknown.

All views share verification. Remember a reconnect even if it precedes the failed write or verification reply. Moving or disposing the copy or changing its baseline invalidates the outstanding read. Only the submitted revision becomes the baseline. Later typing remains dirty and blocks a pending close.

## Editor extensions

Extensions borrow the focused buffer. Recheck its binding and version because panes can share a model and machines can share a path. A selection command also depends on the service lifetime and original selection. Leaving and reselecting identical text requires a fresh menu. Only the editor applies a confirmed replacement through its undo stack.

Preview providers belong to the file's machine. Ambiguous matches leave the text editor visible. Let the user choose among companion panels because registration order can change. Remember explicit choices by extension but invalidate pending choices when focus or registrations change. Multi-file previews stay under the original root and track unsaved changes to included copies.

Markdown rendering has its own activation and error boundary. A failure or disabled renderer must leave editing, saving and undo available. The editor retains the view preference and restores the preview from the current model. A lazy preview can replace its placeholder without changing a search query, so highlighting follows the rendered nodes and removing marks must preserve newer text.

### The editor's header

Preview controls share the [pane header](52-ui-components.md#panes) to avoid stacking toolbars on small screens. Conflict notices describe the disk version without attributing a change to a person.

Unpinned preview editors and Quick Look panes share the window's single pane-history stack so clicking relative links can step back and forward (via header arrows or `pane.back` / `pane.forward`) without duplicating an already-open document or overwriting pinned or dirty buffers; restoring a path with an unsaved draft pins the target pane. A cold 404 load shows an explicit missing-file notice with Go Back, Create File and Try Again rather than hydrating an empty preview, keeping already-open files' external-deletion handling separate.

### Find and replace

Use the [shared find bar](52-ui-components.md#lists-dropdowns-and-fields) across Monaco editors, aligned with [Project Search's Unicode whole-word rule](41-project-search.md#matching-and-word-boundary-semantics-across-engines). Rebinding shortcuts alone still lets the command palette open a second search widget. Keep Monaco's fixed hover and suggestion widgets outside layout and paint containment to avoid clipping them at pane edges.

## Security

The node acts with the user's permissions. See [file guardrails and residual risks](../../SECURITY.md) for protected paths, hub state, trash, writes and local file manager access.
