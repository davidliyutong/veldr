# 51 · Whiteboard

The `whiteboard` plugin draws Excalidraw boards in tabs; the hub keeps them in its SQLite database ([38](38-sqlite-state.md)), bound to any number of workspaces, so a board drawn on the desktop app opens on another client of the same hub.

## Context

Sketches of an architecture, a plan or a bug belong next to the terminals and agents they are about, and with the hub rather than one browser: several users and clients reach one hub. Routes: [reference](../reference.md#plugins).

## Decisions

- **Boards live in the hub's database, outside the layout.** In the layout document every client of a machine would carry every scene with every layout change, and a board could neither outlive its workspace nor belong to several; as files on machines a board would follow one machine's availability. A pane's leaf holds the board's id only. Removing a machine drops its bindings, not its boards; boards stay until deleted ([deployment](../deployment.md#remote-resources)).
- **Optimistic versions, no live collaboration.** A scene save names the version it was based on and is refused (`409 version_conflict`) when the board moved on; the pane then offers to reload or to save over. Another client's save reloads a pane without unsaved edits and makes one with edits a conflict. Drawing together live is a non-goal.
- **The title has a route of its own.** Only a scene save moves the version. With the title in the scene save, a rename would move the version, so every other pane showing the board would reload or meet a conflict, and a pane's next save would send its stale title back over a rename made elsewhere. A rename still moves `updated_at`, as bindings do: one notion of "changed" orders the lists. The scene save still accepts a title, for clients of earlier releases; a newer client on a hub without the title route gets `404` for a rename while scene saves work.
- **Only real edits save.** What Excalidraw reports is reduced to what is kept (`scene.ts`) and compared with the stored scene, so opening a board, selecting or panning saves nothing.
- **Cmd/Ctrl+S saves to the hub.** The canvas takes the chord in the capture phase before Excalidraw, whose own save (and Shift's Save As, which has no switch) would write a file, and whose text editor would leave it to the browser's Save Page.
- **Excalidraw is patched at build** (`web/src/plugins/whiteboard/excalidrawPatch.ts`, applied by `web/vite.config.ts`): its font faces name esm.sh as a fallback, which the page's CSP (`font-src 'self' data:`) refuses and reports for every face, so the fallback becomes the local path and the boards work offline; its `zh-CN` locale lacks strings, which `i18n/excalidraw.zh-CN.ts` fills in. A version of Excalidraw the patches do not match fails the build.
- **A new tab offers a board instead of making one.** Making a board for every new tab would fill the hub with empty boards when the user wanted an old one. The landing lists the hub's boards, those of the pane's workspace apart, the latest first by when this browser opened them or the hub changed them.
- **Duplicate copies what the hub has.** The panel reads the board and creates another with its scene and workspaces, so every hub can do it; the last second of edits an open pane has not saved yet is not in the copy. Rejected: a copy route on the hub, which hubs of earlier releases lack and which would save sending the scene through the page only for boards near the size limit.
- **Recently opened boards are kept by the browser** (`recent.ts`, ids and times only): on the hub it would be per-user history for one browser's convenience, while the hub's `updated_at` already orders boards for everyone. Storage is per origin, and each hub's UI has its own, so the list is that hub's.
- **Non-goals:** live collaboration; boards on machines or in files (Excalidraw's own export still writes the files the user asks for); version history.

## Invariants

- A change broadcast never carries the title: every page hears broadcasts whatever its grants, so pages read the list again, which the hub answers by their grants.
- Reading is `view`; creating, saving, renaming, binding and deleting are `operate` and audited.
