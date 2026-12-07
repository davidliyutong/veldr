# 26 · Web terminals

## Context

The terminal core hands each viewer a terminal's raw output and takes the bytes the viewer encodes ([21](21-terminal-core.md), [22](22-terminal-protocol.md)). So the browser UI (and the desktop app) emulates terminals itself: parses output, keeps scrollback, encodes keys and mouse, and answers programs as a desktop terminal would.

## Goals / non-goals

Goals: Ghostty's emulation from a pinned release; every `terminal.*` setting honored; keeping up with programs flooding output, with bounded memory; keys, mouse, pastes and focus encoded for each program's modes, input methods included; selection, find, links and clipboard in the page; builds without zig.

Non-goals: images in terminals (kitty graphics are not built for WebAssembly); regex or whole-word find; ligatures.

## Design

**Module** (`web/src/vt/`). Ghostty's libghostty-vt as WebAssembly, released from its own repository, pinned by SHA-256 in `backend/scripts/deps.ts` and fetched into `web/src/vt/` by `backend/scripts/fetch-deps.ts`; `make check` compares it with the pin. `vt/module.ts` reads struct layouts from the library's own type description (`ghostty_type_json`), so no offsets are hard-coded, takes memory views again after every call, and passes callbacks through a small trampoline module the page builds.

**Emulator and renderer** (`vt/terminal.ts`, `vt/sharedCanvas.ts`, `vt/slotTracker.ts`, `vt/renderer.ts`). One emulator per attached terminal; its callbacks send answers to programs as automatic input. The terminal core answers color and size queries itself from the display facts the pane sends ([22](22-terminal-protocol.md)). In WebGL2 mode each window (main or detached) owns one shared WebGL2 canvas layered behind the pane DOM (`preserveDrawingBuffer: false`) with one WebGL2 context and one metric-partitioned glyph atlas (`vt/atlas.ts`, numeric glyph IDs, sub-rectangle `texSubImage2D` uploads). Each visible terminal pane tracks its slot rect via a reusable rAF synchronizer (`vt/slotTracker.ts`), compiles only dirty rows into persistent per-row typed arrays, and renders dirty rows into its own offscreen FBO texture; whenever any terminal updates, any slot moves/hides, or the canvas resizes, the host composites all visible FBOs onto the shared canvas with per-slot viewport and scissor (one quad per slot). A slot covers exactly the device pixels the browser paints its transparent host at, each edge rounded rather than the size (`deviceRect`): panes at fractional positions (a split at half of an odd width, a pane between two splits) would otherwise leave the host's last column or row to the page behind the canvas, a hairline beside the divider. Slot changes are compared by those device pixels too. Moving or sub-cell resizing a slot recomposites without redrawing glyphs; hidden terminals release their offscreen FBO textures and redraw from Ghostty state when shown again; WebGL context loss and restoration rebuild the shared atlas, recreate all visible FBOs, and redraw full screens. Box characters are drawn as vector shapes so borders join. Per-pane Canvas 2D is kept as fallback when WebGL2 is unavailable, for `?renderer=canvas`, and for standalone modal terminals (`AuthDialog`); its canvas is sized in whole CSS pixels, so the host takes the background the terminal draws (`--term-bg`, also one a program sets) and the strip between the canvas and the host's painted box matches it. Under a see-through window material ([24](24-design-tokens.md#materials)) the terminal's own background (cells without a color of their own, and the margins) is drawn at `window.opacity` premultiplied on the shared alpha canvas (or a translucent 2D canvas in fallback mode).

**Input** (`vt/input.ts`). A key becomes Ghostty's key event from the physical key, modifiers and text, encoded for the terminal's current modes; a keydown that sent bytes is cancelled, so the browser does not send its text again. `web/src/__tests__/testdata/vt-keys.json` pins the bytes. IME composition and dead keys arrive as text; on macOS Option types characters unless `terminal.optionIsMeta`.

**In the page** (`vt/pane.ts`, `components/TerminalView.tsx`):

- **Credit.** Output is acknowledged only once drawn, so a program floods only as fast as the page draws.
- **First paint.** The protocol has no end-of-paint mark, so nothing is drawn until the bulk output after an attach pauses, or a deadline passes; small frames, such as an agent's spinner, do not extend the wait.
- **Reattach.** A stream ending `disconnected` is reattached with a new emulator once the machine is back; a pane whose program ended attaches again to a kept terminal's new shell ([33](33-workspace-restore.md)).
- **Prelude** (`state/preludes.ts`, [36](36-terminal-history.md)). Output saved from before a terminal's program was replaced is written into each new emulator before the stream, and stays above the terminal's history since the first paint clears only the screen. It is untrusted: its answers and side effects are dropped and a complete reset follows (`PRELUDE_RESET`).
- **Kept terminals** (`keptPanes.ts`). Up to `performance.keptTerminals` terminals shown last stay attached, hidden, without drawing, measuring or holding an FBO texture, and return stream credit immediately without scheduling an animation frame, so returning shows them at once, unresized and where they were scrolled. Leaving a terminal does not resize it either: the hub keeps the last viewer's stream ([22](22-terminal-protocol.md)).
- **Scroll memory** (`vt/scrollMemory.ts`). A pane getting a new emulator finds the rows it showed in the new paint's scrollback, else keeps its distance from the end.
- **Links** (`terminal/links.ts`, `openLink.ts`). With ⌘/Ctrl held, OSC 8 hyperlinks and URLs or paths in the text are underlined; a click opens URLs in a new tab and paths through `actions.openPath` ([06](06-quick-look-and-files.md)): a folder is revealed in the File Explorer's tree, a file opens in its preview editor beside the terminal, replaced by the next link's (VS Code with `files.openLinks` = `vscode`). Formulas: [19](19-formulas-in-panes.md).
- **Drops.** Dropped or pasted files become their paths, uploaded first when not on the machine (`drop.ts`); the file explorer's rows of the terminal's machine are pasted as shell-quoted paths, another machine's refused (`pathsDrag.ts`, [28](28-file-explorer.md)).
- **Program clipboard writes** (OSC 52, `vt/clipboard.ts`, `terminal.programClipboard`): **Automatic** copies when the write closely follows the user's input, else a toast offers **Copy**; **Ask**; **Off**. Reads are never answered.
- **Find** (`vt/find.ts`): `find.open` searches screen and scrollback incrementally across animation frames (`ghostty_search_feed` / `ghostty_search_tick`).

**Its clients.** The emulator, its pane and its renderers import nothing of the desktop app's: what a pane asks of the page are its options (`PaneOptions`: its stream, `TermLink`; the terminal's program and size; drops, links, find, the scrollback), what it asks of the client the answers of `vt/host.ts` (the terminal's context menu, opening a link, programs' clipboard writes and their toasts), which the desktop app sets at its start (`desktopHosts.ts`), and what it draws with is an `Appearance` (`vt/appearance.ts`) the client makes (the desktop app's from its settings, `appearance.ts`). A client without those answers has the browser's menu, web links opened as the browser opens them, and programs' clipboard writes ignored. The Mobile PWA ([53](53-mobile-pwa.md#terminals)) draws its terminals with them on a `TermLink` of the phone's operations, and uses what the pane offers a page that is not a desktop's:

- **A pane that does not size its terminal** (`sizing()` false): it shows the grid `remoteSize()` reports, attaches without a size (0 × 0, which neither core takes as one, [22](22-terminal-protocol.md)), sends no resize and no display facts, and `remeasure()` takes a change of either; true again, it sizes the terminal as the desktop's panes do.
- **History on demand**: `history()` is the history a first paint asks for, and `reattach()` attaches again with a new emulator for more, the view kept on the rows it showed (`vt/scrollMemory.ts`).
- **Keys, the wheel and selections of the page's own**: `key()` sends a key event through the encoder as a keydown would, `wheel()` turns the wheel at a point as the mouse's does (the program's mouse, the alternate screen's arrows, else the scrollback), and `select()` selects from a point as a press, a drag and a release do.

## Alternatives considered

| Option | Why not |
| --- | --- |
| xterm.js | Its own parsing and key encodings; Ghostty's library brings a desktop terminal's emulation and encoders. |
| Rendering on the machine, or `terminal.read` | A round trip for scrollback, selection and find, and no way to answer programs or encode keys for their modes. |
| Keeping every hidden terminal attached, or none | Memory grows with every terminal shown; detaching repaints from scratch and loses the scroll position. |
| Holding the size by `terminal.run`'s size, a zero-size stream or herdr-core's `config.toml` | The first applies only until the first viewer, a zero-size viewer's behavior is not part of herdr-core's API, and the file is the user's own. |
| Closing the last viewer's stream | The terminal would take the headless size between viewers, and full-screen programs would lay out twice. |
| Drawing the first paint as it arrives | The history visibly scrolls past before the screen stands. |

## Failure modes

- **WebAssembly refused** → terminals stay empty; the page's CSP, which the desktop shell serves with the UI's files (`desktop/src/csp.ts`), allows `'wasm-unsafe-eval'`.
- **No WebGL2 or context lost** → Canvas 2D, slower on large busy screens.
- **Page far behind the program** → it gets a fresh paint.
- **Connection, machine or terminal core lost** → terminals reattach with a new paint, scrolled where they were.
- **Emulator and core disagree on a character's width** → the cursor is off on that row until the program redraws.

## Security

The UI's CSP allows compiling WebAssembly (`'wasm-unsafe-eval'`), not `eval` or inline scripts. Programs' clipboard reads are refused and their writes follow the setting; only `http`, `https` and `mailto` hyperlinks open; preludes stay in page memory. See [SECURITY.md](../../SECURITY.md).

## Testing

- `web/src/__tests__/vt.test.ts` loads the module in Node: answers, selection, find, every key-table row in each mode, `drawRow`.
- `termPane.test.ts` (kept panes, hostile preludes, reattaching, drops), `keptPanes.test.ts`, `scrollMemory.test.ts`, `terminalLinks.test.ts`, `perf.test.tsx`.
- The Mobile PWA's use of the pane (not sizing, history on demand, keys of its own): `mobile/src/__tests__/terminalScreen.test.tsx`, `keybar.test.ts` ([53](53-mobile-pwa.md#testing)).
- By hand in headless Chromium against a dev hub: CJK, vim, both renderers, a 200 000-line flood.
