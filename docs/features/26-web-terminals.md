# 26 · Web terminals

The web UI emulates terminals itself: it parses each terminal's raw output, keeps the scrollback, encodes keys and mouse for the program's modes, and answers programs as a desktop terminal would.

## Context

The terminal core hands each viewer a terminal's raw output and takes the bytes the viewer encodes ([21](21-terminal-core.md), [22](22-terminal-protocol.md)), so emulation happens in the page, for the desktop app and the Mobile PWA alike. Out of scope: images in terminals, regex or whole-word find, ligatures.

## Decisions

The desktop and mobile renderers use the same terminal package for mounted pane handles and scrollback preludes. An input callback belongs to the mount that released it from the wait queue. A replacement can reuse the handle object during a callback. Its predecessor therefore loses delivery and disposal rights even when the object still compares equal. Desktop focus rules and unsaved document guards stay with the workbench.

The desktop terminal package registers its renderer before the workspace mounts. It owns the pane, formula hover card and tab decoration. A tab can outlive its mounted pane, so the decoration reads the shared terminal records directly. Emulator state, input encoding and the terminal stream stay shared with the Mobile PWA. Unmounting a desktop component releases the view without ending the terminal.

### Ghostty's emulator as WebAssembly

The emulator is Ghostty's libghostty-vt built as WebAssembly in its own repository, pinned by SHA-256 in `backend/scripts/deps.ts` and fetched, so building the product needs no zig. xterm.js was rejected for its own parsing and key encodings; Ghostty's library brings a desktop terminal's emulation and encoders. Rendering on the machine (or reading screens with `terminal.read`) was rejected: scrollback, selection and find would each need a round trip, and nothing could answer programs or encode keys for their modes. `packages/terminal/src/vt/module.ts` reads struct layouts from the library's own type description (`ghostty_type_json`), so no offset is hard-coded.

### One WebGL2 canvas per window

Each window (main or detached) draws every visible terminal on one WebGL2 canvas behind the pane DOM, with one context and one glyph atlas, instead of a canvas, context and atlas per terminal. Each terminal renders its dirty rows into its own offscreen texture, and the window composites them per slot, so moving a pane recomposites without redrawing glyphs; hidden terminals give their textures back. Per-pane Canvas 2D is the fallback without WebGL2, for `?renderer=canvas`, and for standalone modal terminals.

### Output is acknowledged once drawn

Credit goes back only for bytes the page has drawn, so a program floods only as fast as the page draws, and a page far behind gets a fresh paint.

### The first paint waits for the bulk to pause

A stream number is local to a connection. The first frame or even a close can arrive before the attach promise settles. A delayed reply must never detach a replacement that reused the number.

The protocol has no end-of-paint mark, so nothing is drawn until the bulk output after an attach pauses or a deadline passes; small frames such as an agent's spinner do not extend the wait. Drawing the first paint as it arrives was rejected: the history visibly scrolls past before the screen stands.

### Saved output from before a restart is untrusted

Output saved from before a terminal's program was replaced (the prelude, [36](36-terminal-history.md)) is written into each new emulator before the stream, so it stays above the terminal's history. Its answers and side effects are dropped and a complete reset follows.

### Recently shown terminals stay attached

The terminals shown last (`performance.keptTerminals`) stay attached while hidden, without drawing, measuring or holding a texture, returning credit at once, so returning to them is instant, unresized and scrolled where they were. Keeping every hidden terminal attached was rejected because memory grows with every terminal shown; detaching all of them repaints from scratch and loses the scroll position. Leaving a terminal does not resize it either, since the hub parks the last viewer's stream ([22](22-terminal-protocol.md#the-last-viewers-stream-is-parked)); closing that stream was rejected because the terminal would take the headless size between viewers and full-screen programs would lay out twice.

### Programs' clipboard writes follow a setting; reads are never answered

OSC 52 writes go through `terminal.programClipboard`: **Automatic** copies only when the write closely follows the user's own input to the terminal, else a toast offers to copy; **Ask**; **Off**. Output is not trusted, so a copy without such input never reaches the clipboard on its own.

### A pinch zooms this pane's font

A pinch over a terminal changes that pane's font by 1 px a step, within the font setting's bounds, and fits the terminal's columns and rows again as the setting does, so its program sees a resize; the other panes and the window keep their size. It lasts while the pane is open in this window and is not saved; Reset Zoom puts it back ([04](04-layout-and-keyboard.md#keybindings)). Chromium sends a pinch as a wheel event with Ctrl, so Ctrl with the wheel zooms too and no longer reaches a program that reports the mouse: the two cannot be told apart, and the pinch is what users do.

### F6 is the window's

F6, in any combination, moves between the window's regions ([04](04-layout-and-keyboard.md#keybindings)); React Aria's landmark manager takes it in the capture phase, before the pane, and the desktop app's terminal drops it too when no region is there to go to (`terminalKey`), so a program never gets it there. The pane's encoder still has its bytes (`vt-keys.json`) for the Mobile PWA, which has no regions and sends it.

### Undo in terminals

[Window Undo](04-layout-and-keyboard.md#closing-and-undo) leaves Ctrl+Z to the foreground program. Command+Z stays with the browser.

### The pane belongs to no client

The terminal package ships its emulator, fonts and renderers together so both clients use the same binary and key encodings. The emulator, its pane and its renderers import nothing of the desktop app. What a pane needs from its client (the context menu, opening links, programs' clipboard writes) comes through `packages/terminal/src/vt/host.ts`, which the desktop app fills at start; a client that fills nothing gets the browser's menu, web links opened as the browser does, and clipboard writes ignored. The Mobile PWA ([53](53-mobile-pwa.md)) uses the same pane, which can also leave sizing to another client (attaching at 0 × 0 and showing the size the terminal has), take history on demand, and take keys, wheel and selections from the page's own controls.

## Invariants

- `libghostty-vt`'s functions read and write wasm memory, whose buffer may change after any call: take views again after each one.
- A keydown that sent bytes is cancelled, else the browser's keypress and input events send the text again; every key the UI translates or leaves to the browser has a row in `spec/vectors/vt-keys.json` with its bytes in each mode.
- A slot covers exactly the device pixels its transparent host is painted at, each edge rounded rather than the size (`deviceRect` of `packages/terminal/src/vt/slotTracker.ts`); otherwise panes at fractional positions leave a hairline of the page behind the canvas beside a divider.
- Under a see-through window material, only the terminal's own background is drawn at `window.opacity`; colors programs gave cells, the selection, matches and the cursor stay opaque ([24](24-design-tokens.md#materials)).

## Security

The UI's CSP allows compiling WebAssembly (`'wasm-unsafe-eval'`), not `eval` or inline scripts. Programs' clipboard reads are refused and their writes follow the setting; only `http`, `https` and `mailto` hyperlinks open; preludes stay in page memory. See [SECURITY.md](../../SECURITY.md).
