# 51 · Whiteboard

## Context

A board can belong to several workspaces and must stay available while their machines are offline. Its scene is kept in the plugin’s [private database](38-sqlite-state.md#plugin-state) on the hub host, and a [layout](22-terminal-protocol.md#the-layout-document) stores only the board ID. Removing a machine drops its bindings. [Boards remain until deleted](../deployment.md#remote-resources).

Which pane shows which board is part of a machine's layout, and every window and device edits that layout. When strokes stayed in the window that drew them until it saved them, another window or device could close or repoint the pane and drop or hide them without asking anyone, and two windows could each run an editor on one board and overwrite each other's saves.

Constraints from outside the code:

- The desktop app's built-in hub stops when the app quits, and a headless hub can restart. Whatever a window has handed to the hub must survive both.
- Remote windows reach the hub over [hublink](46-remote-mode.md), whose links drop and return.
- Every paired device has full access ([SECURITY.md](../../SECURITY.md)). Deciding who may draw is coordination, not permission.
- Excalidraw versions each element, has a view mode, and can apply a remote update without recording it for undo.

## Decisions

### The hub holds the board, windows draw it

The workspace Extension Host keeps one live session per open board. When moving boards out of the shared hub database, it holds the source lock until the destination commit is durable. An interrupted transfer can resume only if already copied rows match exactly. The session holds the scene as last drawn, the order of strokes, the windows showing the board, and the one window allowed to draw on it.

Every pane showing the board, in any window of any device, is a view of that session. A window holds only strokes still on their way to the hub. Closing, repointing, detaching or docking a pane changes only who sees the board or draws on it, never its contents. So does closing a window, quitting, or switching hubs.

We rejected keeping an independent editor in each window and asking other windows before closing. That covers only the windows of one app and only closes the app can see, while a crash or a close from another device still loses strokes.

We rejected Excalidraw's multi-writer collaboration, which merges every window's elements by version. When two people change the same element it silently keeps only one of them, and the product allows only one editor per board, with any number of views.

### Strokes reach the hub as they are drawn

The drawing window shows a stroke at once. About once per frame it sends the elements whose Excalidraw version changed, together with all of the scene settings it saves, so that one set back to its default replaces what the board had. While a shape is still being drawn it sends it less often, because each send carries all of a long line's points, and it sends it at once when the pointer lifts. An image goes to the hub on its own as soon as it is drawn, and strokes reference it by ID, so a stroke never carries one again; an element waits until its image is on the hub, and when an upload fails only that image is taken back.

Opening or dropping a file replaces Excalidraw's scene without deleted copies of what it replaced, so the window sends those elements deleted, as Excalidraw deletes an element.

The hub applies the changes in order and forwards them to the other views. Each view applies them without recording them for its own undo; passed without that, Excalidraw folds them into the view's next edit, whose undo would also undo another window's strokes. Drawing feels as it did, and a view sees a stroke one hop later.

A window copies what Excalidraw reports at once, because Excalidraw changes elements in place afterwards. A canvas's first report is the scene as it restored it (with repaired bindings), not an edit. Excalidraw replaces its scene with the one it was given after it mounts, so a canvas follows the board only from that report on, and catches up then with what reached the board while it mounted.

We rejected sending the whole scene after each pause, as autosave did: it resends every image and keeps views a second behind. We rejected a CRDT such as Yjs: with one writer at a time there is nothing to merge, and it would add a dependency and a second scene format.

### Stored before acknowledged

The hub writes the live scene into the board's existing row. It writes about a second after the first stroke not yet stored, so a burst of strokes is one write and writes are at least that far apart, and it writes at once when the drawing window lets go, the plugin is turned off or restarted, or the hub stops. It acknowledges strokes only after a write that includes them, and a window forgets a stroke only once it is acknowledged.

A window closing with all its strokes acknowledged therefore loses nothing. When the hub stops or crashes, what it applied and had not stored is gone from it, and a window that comes back sends its own strokes again, as [Offline](#offline) says. What can still be lost:

- the strokes of a window that does not come back after the hub restarted;
- what a window drew in the moment before it vanished without closing (a crash): at most a frame, or a tenth of a second of a shape being drawn;
- an image still uploading when its window closes, the app quits or the window crashes;
- when the hub crashes just after a hand-over, with strokes of both windows not stored: the window that comes back first carries on, and the other one's strokes are refused, since the board has changed by then, and dropped, saying so;
- the strokes of a window that missed the hub's last acknowledgement before a restart: back, it takes the board for changed and drops them, saying so, though they were stored.

A window that carries on after a restart may show another window's strokes that the hub lost, until it reads the board again.

When the hub does not store a stroke within a few seconds (it cannot write, or is out of reach), the window shows the board view only and says so until the hub has stored it, so what waits is at most a few seconds of drawing. The board's version still advances only when its scene is stored, and the board list learns of it through the existing change event, which carries the new version and time, so a board being drawn on does not make every window read the list again. A stroke that would take the stored scene past its limit is refused before it is applied, and the window shows the board without it.

We rejected acknowledging on receipt: a crash between receipt and write would lose strokes the window had already forgotten. We rejected a separate table of unsaved strokes: boards save automatically, and a second copy of the same scene would need its own retention rule for no benefit.

### One window draws

The hub identifies the drawing client by device and page token. The main window and its auxiliary windows share one page, one connection and one lock. Each canvas tracks focus in its own document. Excalidraw listens for the rest of a drawing gesture on the canvas's window, since the opener never receives the child window's pointer-up event.

- **Taking the lock.** The first stroke on a board nobody is drawing on claims the lock, and the hub's answer confirms or rejects the claim; what is drawn waits in the window until then. A claim is rejected only when the window had not yet seen the latest stroke, that is, when two windows claim within one round trip. What was drawn then disappears, and that window shows the board as it is.
- **Same device.** A window of the same device takes over just by drawing. The hub first asks the drawing window to send what it has and step back, as for another device, but nobody is asked. One pointer cannot draw in two windows at once, so the windows of one app behave like split panes of one canvas.
- **Another device.** A window of another device sees the board live but cannot draw while someone else holds the lock, and takes over with one action. The hub first asks the drawing window to send what it has and step back, then hands the lock over.
- **Stepping back.** Text being typed in the drawing window is committed and sent first. A window that does not answer within a moment loses the lock anyway; what it had not sent then is dropped, and it says so.
- **Letting go.** The drawing window lets go when the board loses focus in it, that is, when the focus moves to another pane, tab, window or app. It waits while the pointer is held down (a drag, a shape being drawn — not an unfinished click-by-click multi-point line) and while its images are on their way to the hub, then sends what was drawn and lets go. It also lets go when it no longer shows the board, when it closes, and when it is taken over. Focus coming back takes nothing: the next stroke claims the lock again. So another device needs the one action only while the drawing window still has the board in focus.
- **Losing the connection.** The lock lives as long as the window's `/ws` connection to the hub and lapses when that connection ends.
- **Restart and revocation.** Locks belong to the live sessions, so restarting the plugin or hub ends them all. Revoking a device ends its connections, and with them its locks.
- **Not access control.** Any paired device can take over. The lock coordinates drawing; it protects nothing.

Rejected alternatives:

- A lock per device or per user: two windows of one app could draw at once, which is the case that lost strokes.
- An explicit editing mode: it puts a step in front of the most common action.
- Taking the lock on focus: it would change hands whenever the pointer crossed a window.
- Waiting for an unresponsive holder before anyone can take over: a closed laptop would block the board.

### What the other views show

A view whose window may not draw shows the board live, in Excalidraw's view mode, with its own position and zoom. Its pane header names the device that is drawing and offers one action to draw here instead. Nothing in the UI mentions a lock.

A view whose window may draw shows nothing extra; that is, a window of the same device, or any window while nobody is drawing.

We rejected a dialog when someone else starts drawing, and a read-only copy frozen when the view opened.

A board that cannot be read shows its failure in the pane with Retry, which reads it again and writes nothing.

### Offline

A window that cannot reach the hub shows the board view only. When it reconnects, it sends again the strokes the hub had not applied, images first, provided nothing was drawn since: the last stroke of the hub's session is this window's own, or the session is a new one (the plugin or hub restarted, or the board was closed meanwhile) and nothing was stored since the stored version the window knows. Otherwise those strokes are dropped, the window shows the board as the hub has it, and it says that strokes drawn here could not be added.

The strokes are not kept in browser storage. A copy of a shared board kept per browser is why scratchpad panes were removed.

### Closing and quitting

Nothing about a board is asked when any of these happen, because its contents are on the hub:

- a pane, tab, workspace or window closes;
- the app quits or switches hubs;
- a tab is detached or docked;
- a machine is removed.

The one exception is strokes the hub has not acknowledged while it is unreachable or cannot store them. The page then reports them through the core's unsaved guard. Closing the last pane, quitting or switching hubs asks about them. Closing an auxiliary window returns that last pane to the main window. It reports them only once an acknowledgement is overdue, not after every stroke. When the page closes it sends what was drawn first, except for an image still uploading.

### Binding a pane to a board

A pane binds to a board once, from its landing page, through `bindWhiteboardPane`. Picking another board opens it in a tab.

This decides where boards open and no longer protects strokes. A binding replaced by another client's layout write shows the winning board or the landing page. Strokes drawn in the meantime stay on the board they were drawn on.

### Deleted boards

Deleting a board ends its live session. The hub refuses further strokes, and every view shows the board as deleted. Strokes not yet stored are discarded, the same as when a deletion arrives while the board is open. Only the hub's answer that it has no such board counts as a deletion; a failure to reach it or another error is shown as a failed read.

### Independent edits

Renames go by their own route and leave the version alone, so a tab with a stale title cannot undo someone else's rename. Ignore untouched title fields and discard unfinished renames when the board or session changes.

Workspace selection replaces the entire set. Share one pending selection per board and compare its original binding version inside the write transaction. Forgetting a machine advances that version. A scene write or rename leaves it alone. Reread after an uncertain or rejected change without repeating it.

Read summaries and links in one SQLite snapshot. Order results by durable revision because clocks can move backwards and two writes can share a timestamp. A change event updates the summary: a stored scene's carries its version and time, and the others have the list read again. Late list reads must preserve newer edits and deletions. A reconnect resets list ordering. Audit board and workspace changes, and who began to draw on a board, without copying the scene into the log.

### Canvas integration

A new tab offers existing boards before creating one. Restore summaries without loading the canvas. Keep recent visits local. Duplicating a board copies its scene as the hub has it and its workspace bindings.

Capture the save shortcut before Excalidraw and the browser can save a local file; in a board it sends what is drawn at once. Leave text editing keys to Excalidraw because its editor owns both the events and scene updates. Patch the external font fallback to use local assets for offline use and fill missing Chinese translations in both build paths. Fail the build if an upstream change invalidates a patch.

## Invariants

- **Only the hub writes a board's scene**, and only through the board's live session in `plugins/whiteboard/hub/`. There is no route for saving a scene.
- **At most one window draws on a board.** The hub accepts strokes only from that window. It gives the lock only to a window that has every stroke: one that saw the latest, or one that gets the drawing window's last strokes before the lock.
- **Acknowledged means stored.** The hub acknowledges a stroke only after storing it, and a window drops a stroke only after it is acknowledged.
- **Views follow the hub's order.** Every view applies the hub's strokes in the order the hub sends them and never records them for its undo. A canvas undoes only its own strokes.
- **Focus decides when to let go, never who may draw.** A pane's focus is part of the machine's layout, which every device showing it shares.
- **Every lock ends.** It ends when the window lets go (the board loses focus there, or is no longer shown), on takeover, when the window's connection ends, when the device is revoked, or when the plugin or hub restarts.
- **Layout changes never touch contents.** No layout change, window close or quit removes or hides strokes, but for an image still uploading when its window closes or the app quits.

## Security

Nothing changes in what [SECURITY.md](../../SECURITY.md) enforces. The window token only distinguishes the windows of one device: identity still comes from the transport, and any paired device can take over.
