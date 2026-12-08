# 04 · Layout and keyboard

Workspaces, tabs and split panes that every client of a machine shares, closings that can be undone, and default keys that leave the terminal's programs their keys. Key syntax, contexts and every default binding are in [reference](../reference.md#keyboard-shortcuts); the binding model and files in [13](13-settings-and-appearance.md#keybindings).

## Context

Terminal multiplexer users know a layout of workspaces, tabs and binary split trees of panes. This application is used with the mouse, so every command is reachable from menus, context menus, buttons or the palette, and the default keys take nothing from programs in the terminals. The terminal core keeps terminals, not layouts. Arbitrary docking and floating panes are non-goals.

## Decisions

### One layout document per machine

- The arrangement lives in one layout document per machine in its terminal core ([22](22-terminal-protocol.md)), and so do the selected workspace, tab and focused pane: every client shows the same thing and follows the others. Zoom is the only per-window view state. Rejected: each client keeping its own arrangement or selection, which would show the same terminals differently.
- Edits are written against the version last read; on a conflict the newer version wins and the client reads it again. Unknown fields and node kinds are kept, so clients of other releases can share a document.
- The settings tab is the page's own and not in the document ([13](13-settings-and-appearance.md)): it is not dragged, split, renamed, pinned or detached.
- Panes move between tabs and workspaces but never to another machine: a terminal runs in its machine's terminal core.
- Switching to a tab gives its terminal the keyboard, which marks its agent's finished turn read ([07](07-agent-native-workflow.md)) without a click; the keyboard left in a pane no longer on screen (a hidden editor or chat kept mounted) does not keep it (`keyboardLeftBehind`, `web/src/state/panes.ts`).
- A swipe that picks a tab or a sidebar row is a preview until the key is released: only the final pick is shown, so the tabs gone through are not visited by Go Back, and Escape leaves everything as it was. Windows and Linux use Alt for it because Ctrl with the wheel zooms.

### Closing and undo

- Closing a pane, tab or workspace happens at once, programs running or not, with an Undo toast per closing that puts back the same terminals, still running. Rejected: asking before closing a pane with a running program; a dialog interrupts, and a timed Undo with the program untouched is safer and faster.
- Only an agent at work (working or waiting for an answer) asks first, whatever closes it, because its turn does not come back with the pane. Closings of several tabs or workspaces that end terminals ask when run from a key, and are held (fill while pressed) when run from a menu, whose item already names what ends ([52](52-ui-components.md#guards)). Rejected: a dialog before every bulk close from the pointer.
- A closed terminal gets a `closing` label with a deadline, and any page showing the machine ends it once the deadline passes, so it ends even if the page that closed it is gone. Rejected: a detached window ending its terminals itself as it closes, since its page is gone before it knows the outcome.
- A terminal that could not be ended is said with Retry, never left running unseen; terminals in no pane are listed in the machine's menu under Other Terminals.
- `pane.close` never closes a pinned tab's last pane, so a held `cmd+w` stops there.
- Clear Screen clears this window's view (scrollback and the rows above the cursor) and sends nothing to the program; Ctrl+L remains the way to have the program redraw. Rejected: sending Ctrl+L or `clear`, which would reach whatever reads input at that moment (an editor, a half-typed prompt, an agent). The terminal core keeps the output, so a pane attaching again shows it again; a full-screen program's alternate screen is left alone.

### Keybindings

- Defaults are single strokes terminal programs do not read: no chord, no `ctrl` or `alt` with a letter alone, no function key, so every other key reaches the program on the first press (`backend/kernel/config/keybindings/keybindings.test.ts`). Two exceptions:
  - `ctrl+b` (`pane.leave`) moves the keyboard from an editor or VS Code pane to its pane header and back, but in a terminal it stays the program's: tmux and shells use it, and a key that sometimes leaves the terminal and sometimes does not cannot be learned.
  - `ctrl+t` is New Tab on Windows and Linux, the browsers' key, taken over the shells' transpose.
- Dictation's push-to-talk ([43](43-ai-assistant.md)) is `Option`/`Alt` held alone by default: a gesture, not a key, so `Option` with a key, a click or the wheel stays the terminal's Meta.
- Keys are named after the character the keyboard layout gives them, as macOS does, so `cmd+z` stays undo on AZERTY (`web/src/keys.ts`). A keydown that belongs to an input method reaches no handler (`web/src/ime.ts`).
- The page matches every key itself and cancels those it runs, so each key runs once; on macOS the application menu acts only on keys the page left, and on Windows and Linux it registers none. Rejected: the shell matching shortcuts before the page (`before-input-event`), two matchers with diverging rules.
- The desktop app owns its keys, so it has direct shortcuts: on macOS those of Terminal.app, iTerm, Chrome and VS Code; on Windows and Linux `ctrl+shift` keys, as terminal emulators use, since `ctrl+w` deletes a word in shells. `cmd+w` closes the focused pane, as Ghostty and iTerm close the focused split. Rejected: `cmd+w` closing the tab; `cmd+[`/`cmd+]` for previous and next pane, which Safari, Finder and Xcode use for back and forward.
- Keys editors use (`cmd+z`, `cmd+f`…) stay theirs, and VS Code keeps its own ([05](05-vscode-panes.md)). Rejected: the page taking `cmd+w` from VS Code, which would close the whole pane where the user means an editor.
- While a dialog or the palette is open, Close Pane and Close Tab close the dialog on top instead of a pane, also from its fields (`web/src/dialogClose.ts`).
- Read-only text people select and copy is a selection scope (`data-select-scope`, and every modal dialog; `web/src/selectionScope.ts`): Select All selects only the active scope's text, and unhandled document-wide defaults (Select All, Undo, Cut, Save Page, Print) are cancelled outside text fields and terminals, so they never reach across panes or plugins.

## Invariants

- Viewers (below `operate`) and zoomed panes get no drag, rename or button that changes the layout.
