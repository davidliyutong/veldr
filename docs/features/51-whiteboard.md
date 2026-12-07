# 51 · Whiteboard

## Context

Sketches of an architecture, a plan or a bug belong next to the terminals and agents they are about, and with the hub rather than one browser: several users and clients reach one hub, and a board drawn on the desktop app should open on the phone. Excalidraw draws them; the hub keeps them, bound to the workspaces they belong to, never in the layout document every client of a machine shares.

## Goals / non-goals

- Excalidraw whiteboards in tabs, stored in the hub's SQLite database ([38](38-sqlite-state.md)), saved as the user draws and with Cmd/Ctrl+S, without a write lost to another client's save.
- A board belongs to any number of workspaces on any machines; it outlives them.
- A new whiteboard tab offers a new board or a recent one; a sidebar panel lists, opens, renames and deletes every board of the hub, and its header makes a new one.
- Offline: Excalidraw's fonts and assets are the app's own, no CDN.
- Non-goals: drawing together live (a second client's save is a conflict, not a merge); boards on machines or in files (Excalidraw's own save and export still write `.excalidraw` and image files the user asks for); history of versions.

## Design

Plugin `whiteboard` (on by default, `plugins.whiteboard.enabled`, [27](27-plugins.md)): `backend/features/whiteboard` (routes below `/api/p/whiteboard/`, all of the backend half, [reference](../reference.md#plugins)), `web/src/plugins/whiteboard`.

### Storage

`store.ts` keeps the boards in the hub's database, in a state worker thread (`store-worker.ts`, `backend/hosts/common/hub-state-worker.ts`): `whiteboards` (id, title, the scene as JSON, its bytes, `version`, `created_at`, `updated_at`) and `whiteboard_workspaces` (board, machine, workspace). A hub without a settings file keeps them in memory. Bounds (`types.ts`): a save's body at most 16 MiB (`413 payload_too_large`, checked by the pane before sending), `WHITEBOARD_MAX_BOARDS` (500) boards (`409 limit_exceeded`), 64 workspaces per board, titles of 120 characters after control characters are dropped and the rest trimmed. Removing a machine drops its bindings, not the boards. Boards stay until deleted ([deployment](../deployment.md#remote-resources)).

`version` moves with each scene save only. A save names the version it was based on and is refused with `409 version_conflict` (and the current version) when the board moved on. `updated_at` is the last change of anything about the board (its scene, title or bindings), the order of the lists.

### The tab

The layout leaf is `{view: {id, plugin: 'whiteboard', kind: 'board', boardId}}`, the board's id and nothing else (`view.ts`); its title is the board's, following renames in every tab and header. `WhiteboardPane.tsx` loads the board and shows it in Excalidraw (`ExcalidrawCanvas.tsx`, loaded on first use with its stylesheet, assets from `/assets/excalidraw/`, theme and language following the app's: `zh-CN` in the Chinese UI, else `en`; its locales are chunks of the app's bundle).

- **Excalidraw's code, patched at build** (`excalidrawPatch.ts`, applied by `web/vite.config.ts` to the build and to Vite's dependency optimizer in development; a version that does not match fails the build): each of its font faces named, after the local file, a copy on esm.sh (`ASSETS_FALLBACK_URL`), which the page's CSP (`font-src 'self' data:`) refused and reported for every face, some 230 console errors per board opened, in development and in builds; the fallback is now the local path. Its `zh-CN` locale lacks strings (0.18.1: 91 of 513, among them the arrow tool's hint and type, search, the font picker and image cropping), which it showed in English; `i18n/excalidraw.zh-CN.ts` fills them in, the locale's own strings kept.
- **Saving.** What the editor reports is reduced to what is kept (`scene.ts`: the elements not deleted, the files they use, the scene settings that differ from Excalidraw's defaults) and compared with the stored scene, so opening a board, selecting or panning saves nothing. A change is saved a second after the last one. Cmd/Ctrl+S, with or without Shift, saves at once wherever the pane has the keyboard: the canvas wrapper takes the chord in the capture phase (`saveHandlers().capture`, `web/src/plugins/saveKey.ts`) before Excalidraw, whose own save would write a file (`saveToActiveFile` is off; Shift is its Save As, which has no switch) and whose text editor leaves the chord to the browser's Save Page; the toolbar's keys reach the pane's root. A held key saves once.
- **Conflicts.** A save refused for its version shows a banner: reload the board, or keep this pane's scene and save it over the current version. Another client's save (the `updated` broadcast) reloads a pane without unsaved edits and makes one with edits a conflict.
- **Switching.** The toolbar's list shows another board, or a new one, in the same pane, after the pending edit is saved (asking as closing the tab would when it cannot be).
- **Bindings.** The toolbar binds the board to workspaces of any machine; a new board is bound to the pane's workspace.

### Titles

A title has a route of its own, `PUT /api/p/whiteboard/boards/{boardId}/title`, which changes the title and `updated_at` but not the version or the scene, and broadcasts `{t: 'changed', kind: 'renamed', boardId, version, updatedAt}` (nothing when the title was the same), without the title: every page hears broadcasts whatever its grants, so pages read the list again (after any read already in flight), which the hub answers by their grants. The UI's scene saves carry no title (the save route still takes one, for clients of earlier releases). So a rename never makes another pane's next save a conflict nor reloads its scene, and a pane's scene save never undoes a rename made elsewhere. The pane's title field renames through the route too, a second after typing stops or when it is left; it compares titles as the hub keeps them (`normalizeTitle`), so trailing spaces typed are no pending change. The pane takes the hub's title from its load, its own renames and the list read again after a broadcast, the latest by `updatedAt`; the field follows it unless the user is typing another, which is then saved. The list of boards (`state.ts`) likewise keeps a board's summary over an answer of an earlier change.

### The landing

The new-tab menu's **Whiteboard** and **New Whiteboard Tab** (`whiteboard.open`) open a tab without a board (`boardId: ""`), which shows `Landing.tsx`: **New Whiteboard** first, which makes a board bound to the pane's workspace, then the hub's boards, those bound to the pane's workspace (**In this workspace**) apart from the others, the latest first by when this browser last opened them or the hub last changed them, whichever is later, with that time. Picking one shows it in the same pane, which the landing gives way to. The arrow keys, Home and End move between the actions. A viewer gets the list without New.

The boards this browser opened are kept in its storage (`recent.ts`, key `whiteboard.recent` under the product's prefix): ids and times only, at most 30, the latest first, recorded whenever a pane shows a board and dropped when it is deleted or removed with **Remove from Recent** (a landing item's menu, which also opens or deletes the board; only a board this browser opened has one to remove, and it is then listed by when it changed); ids the hub no longer has are not listed. Storage belongs to the origin, and each hub's UI has one of its own (the desktop app's remote hubs too, [46](46-remote-mode.md)), so the list is the hub's. Without storage the landing still lists the hub's boards by their changes.

### The panel

**Whiteboards** in the right sidebar (`WhiteboardsPanel.tsx`, **Show Whiteboards**, `view.panel.whiteboard`): every board of the hub, the latest changed first, each with how long ago and the workspaces it belongs to (the machine's name too for another machine's). A filter by title, and **This workspace only**, a switch this browser keeps (`whiteboard.panel.hereOnly`), as it keeps the filter's text. A click opens the board in a tab of the shown workspace, or shows its tab there; **+** makes a new board bound to the shown workspace in a new tab. The pencil, a double click on the title, F2 on a row or the row's menu renames in place through the title route (the kit's field, [52](52-ui-components.md#renaming-in-place): Enter or leaving the field saves, Escape keeps the title); the bin deletes after a confirmation. Boards are selected together with ⌘/Ctrl- and Shift-clicks, which open none ([52](52-ui-components.md#selection)): the bar above the list, the menu of one of them and Delete remove them after one question that says how many and names them, one call per board. The list follows the broadcasts: a rename or a deletion at once, other changes by reading the list again. A viewer lists and opens only.

### Access

Reading is `view`; creating, saving, renaming, binding and deleting are `operate` (`ctx.mutating`, audited as `whiteboard.create`, `.save`, `.rename`, `.bind`, `.delete`). A pane, the landing and the panel offer no change to a client without it.

## Alternatives considered

- **Boards in the layout document**: every client of a machine would carry every scene, up to 16 MiB each, with every layout change; a board could not outlive its workspace or belong to several.
- **Boards as files on machines**: a board would follow one machine's availability and need a file per board; the hub is where every client already is.
- **The title in the scene save**: a rename would move the version, so every other pane showing the board would reload or meet a conflict, and a pane's next scene save would send its stale title back over a rename made elsewhere.
- **A rename that keeps `updated_at`**: the lists would not show the board as changed, though bindings already count as a change; one notion of "changed" is simpler to read.
- **The recent list on the hub**: the hub would keep per-user history for a convenience of one browser; the hub's `updated_at` already orders boards for everyone, and the browser's list only lifts what this browser opened.
- **A new board for every new tab**: fills the hub with empty boards when the user wanted an old one.

## Failure modes

- **A save based on an old version** → `409 version_conflict`, the conflict banner; nothing written.
- **A scene over 16 MiB** → not sent, a banner; a new title is still saved.
- **The board deleted elsewhere** → its tabs say so (struck-through title) and offer a new board.
- **A newer schema in the database** (a later release on a shared home) → boards are read, every change answers `403 read_only` ([38](38-sqlite-state.md)).
- **The state worker slow or gone** → `504 timeout` or `500 io`; the pane keeps the edit and offers Retry.
- **An older remote hub without the title route** (a newer desktop app on an older hub, [46](46-remote-mode.md)) → a rename answers `404 not_found`, shown; scene saves still work.
- **Storage unavailable or damaged** → the landing's recent list is empty, the panel's switch off; nothing else changes.

## Testing

- `backend/features/whiteboard/whiteboard.test.ts`: routes and their owner; CRUD, bindings and their removal with a machine; versions and conflicts; the 16 MiB cap; renames that keep the version and the scene, a broadcast only for a change, bounds and audit; `view` and `operate` on every route (`checkGuarded`); persistence across restarts, through the worker, and a newer schema read-only.
- `web/src/__tests__/whiteboard.test.tsx`: the layout leaf; the new-tab item and `whiteboard.open` opening the landing; the landing's groups, order, times, keyboard and in-place opening; Remove from Recent; the recent list's bound and failures; autosave; renames through the title route, a rename from elsewhere while editing the scene or typing a title; conflicts; switching boards; theme; bindings; viewers.
- `web/src/__tests__/whiteboardCanvas.test.tsx`: the pane over a fake of Excalidraw 0.18's contract: no update loop, no save on open; Cmd/Ctrl+S with and without Shift, in the canvas and its text editor, saving to the hub once and reaching neither Excalidraw nor the browser; Excalidraw's language after the UI's.
- `web/src/__tests__/whiteboardPatch.test.ts`: the patches on the installed Excalidraw's development and production code: no font names esm.sh; the `zh-CN` strings are Excalidraw's, with their placeholders, and leave none of its strings in English, the locale's own kept.
- `web/src/__tests__/whiteboardPanel.test.tsx`: the panel's list, filter and switch, opening, new boards, renames, deletes, broadcasts, viewers.
