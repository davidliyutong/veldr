# 51 · Whiteboard

## Context

A board can belong to several workspaces and remain available while their machines are offline. Keep scenes in the hub's [database](38-sqlite-state.md) and only the board ID in a [layout](22-terminal-protocol.md#the-layout-document). Removing a machine drops its bindings. [Boards remain until deleted](../deployment.md#remote-resources).

## Decisions

### Independent edits

A scene save must name its base version. Only saving the scene advances that version. Resolve competing edits by reloading or explicitly saving over the newer version. Rename separately so a tab with a stale title cannot undo someone else's rename on autosave. Ignore untouched title fields and discard unfinished renames when the board or session changes.

Workspace selection replaces the entire set. Share one pending selection per board and compare its original binding version inside the write transaction. Forgetting a machine advances that version. A scene save or rename leaves it alone. Reread after an uncertain or rejected change without repeating it.

Read summaries and links in one SQLite snapshot. Order results by durable revision because clocks can move backwards and two writes can share a timestamp. A change event invalidates the summary. Late list reads must preserve newer edits and deletions. A reconnect resets list ordering without advancing the local scene's save version. Audit board and workspace changes without copying the scene into the log.

### The working copy

Each editor belongs to one board and user. Keep its draft and pending save with the [working copy](27-plugins.md#hidden-panes-keep-unsaved-edits) across unmounts. A discard confirmation covers only the scene and pane the user saw. Check both again before replacing a board.

Serialize edits immediately because Excalidraw can mutate objects after reporting them. Exclude selection and panning. Restoring a scene can repair bindings. Use the first restored report as the undo baseline for a clean board without replacing a draft or changing the bytes awaiting confirmation.

### Save receipts

Only a matching receipt advances the submitting copy. If the reply is missing or incomplete, read the board and require exactly the next scene version with identical serialized data. A broadcast alone cannot prove what was saved. Pause automatic writes while the outcome remains uncertain. A different newer scene requires a conflict decision. Never repeat a failed write merely because an editor remounted.

A replacement editor waits for outstanding saves and discards any read that overlapped a write. Strokes made during a refresh stay local. Strokes made during a confirmed save stay dirty and can resume autosaving in the next editor.

### Canvas integration

A new tab offers existing boards before creating one. Restore summaries without loading the canvas. Keep recent visits local. Duplicate the last saved scene and workspace bindings, so unsaved strokes stay in their original copy.

Capture the save shortcut before Excalidraw and the browser can save a local file. Leave text editing keys to Excalidraw because its editor owns both the events and scene updates. Patch the external font fallback to use local assets for offline use and fill missing Chinese translations in both build paths. Fail the build if an upstream change invalidates a patch.
