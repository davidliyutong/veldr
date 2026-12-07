# 04 · Layout and keyboard

## Context

Terminal multiplexer users know a layout model: workspaces, tabs and binary split trees of panes. This application is used with the mouse, so its default keys leave almost every key to the program in the terminal. The terminal core keeps terminals, not layouts, so the arrangement lives in one layout document per machine that every client shares ([22](22-terminal-protocol.md)). In a browser, `Cmd+W`, `Cmd+T` and similar shortcuts belong to the browser; the desktop app owns its keys.

## Goals / non-goals

Goals:

- one topology per machine, shared by every client;
- every command within reach of the mouse (menus, context menus, buttons, the palette);
- default keys that take nothing from programs in the terminals;
- one set of changeable keybindings for every client.

Non-goals: arbitrary docking of panes; floating panes.

## Design

### Layout document

`web/src/term/layout.ts` (the operations, run against `spec/vectors/layout`), `web/src/state/terms.ts` (reading and writing).

- Each machine has one document, `layout` in its terminal core (format in [22](22-terminal-protocol.md)): workspaces with a name, a start directory and tabs; a tab is a split tree whose leaves are terminals, VS Code views ([05](05-vscode-panes.md)), previews ([06](06-quick-look-and-files.md)) and plugin panes ([27](27-plugins.md)). Unknown fields and node kinds are kept.
- The selected workspace, tab and focused pane are in the document, so every client follows them; zoom is the only per-browser view state.
- Edits are written one at a time against the version last read; on a conflict the newer version wins and the client reads it again.
- Terminals that ended are dropped from the document; those that ended with their terminal core are started again ([33](33-workspace-restore.md)).

### Panes, tabs and workspaces

- A new tab starts in its workspace's directory, else in the focused terminal's. A workspace's folder is stored as an absolute path resolved on the machine (the terminal core does not expand `~`); a workspace the user did not name is named after its folder, else after its focused pane's directory (`layout.workspaceTitle`).
- The New Workspace dialog (`components/Dialogs.tsx`, `web/src/state/recentDirs.ts`) starts in the focused terminal's folder on the machine, else its home, and offers above the folders that complete what is typed the folders of earlier workspaces of that machine, newest first (all of them until the field is typed in, then those holding what is typed); each has × to remove it, as Shift+Delete does on the one chosen. Opened from no machine's menu (the sidebar's free space, the palette, its key), it offers the connected machines, the one the last workspace was made on first, else the one shown, and the folder follows the machine chosen until one is typed; a machine's own menu makes it on that machine.
- Closing a terminal's pane ends its program; closing a VS Code or preview pane ends nothing; closing a tab or workspace ends only its terminals. A program that exits closes its pane.
- Closing the shown tab shows the tab whose pane had the focus most recently in this page (`layout.showRecentTab`), as a browser goes back to the tab it showed before. A workspace goes only with **Close Workspace**.
- Pinned tabs stay first and are skipped by Close Other Tabs and Close Tabs to the Right. `pane.close` never closes a pinned tab's last pane, so a held `cmd+w` stops there; Close Tab still closes it, with Undo.
- Muted tabs and workspaces (`muted` in the document, so every client has it) make no sound or notification and add no badge ([07](07-agent-native-workflow.md)). Tabs wrap onto more rows instead of scrolling or shrinking.
- The focused terminal of a tab, workspace or machine shown takes the keyboard unless a field, dialog or editor on screen has it; what was left in a pane no longer on screen (an editor or chat of the tab shown before, kept hidden) does not keep it (`keyboardLeftBehind` in `web/src/state/panes.ts`). So switching to a tab gives its terminal the focus, which marks its agent's finished turn read ([07](07-agent-native-workflow.md)) without a click; in a window without the focus that waits until the window has it.

### Close and undo

`web/src/closedPanes.ts`, `web/src/unsaved.ts`.

`web/src/actions/context.ts` holds the guards (`closeCount`, `confirmBulkClose`, `holdFor`), by the rules of [52](52-ui-components.md#guards).

- Close Pane, Close Tab and Close Workspace close at once, even with programs running. **Undo** (`pane.undoClose`) puts back the same terminals, programs still running, in their place.
- Every closing has its own Undo toast, which brings back that closing and no other (the binding undoes the newest). The toast's time stops while the pointer or the keyboard is on the toasts, and the closed terminals wait with it: their deadline moves (at most 30 s) and comes back when the toast runs again.
- A closed terminal gets the label `closing` with a deadline (`layout.undoClose`); any page showing the machine ends it once the deadline passes, so it ends even if the closing page is gone. A terminal that could not be ended then is said in a toast with **Retry**, never left running unseen.
- What asks first:
  - unsaved changes (an editor, a diff's working tree); leaving the page asks through the browser, the desktop app natively;
  - an agent at work (working, or waiting for an answer) in what closes, whatever closes it: the question names the count ("1 terminal, 1 working agent"), says its work does not resume, and has the keyboard on Cancel;
  - closing several tabs or workspaces that end terminals (Close Other Tabs, Close Tabs to the Right or Left, Close N Tabs, Close Other Workspaces, Close N Workspaces, Delete on a selection), from a key binding, the command palette or the × of a selected tab: the question names what ends, and the workspaces by name.
- The same closings from a menu are **held** instead: the item says what ends ("Ends 3 terminals."), fills while the pointer is held on it and runs when full; Enter on it asks as the keyboard does. Closing several tabs that end nothing (files, views) runs at once.
- A detached window closes its tab the same way (`components/DetachedTabApp.tsx`): the tab leaves the layout, its terminals get their closing label, and the main window, handed the closing's record (`tabClosed` on the windows' channel), offers the Undo. With an agent at work it asks first, **Move Back to Main Window** being the other answer. A terminal whose label could not be set is ended at once, and one that could not be ended is told to the main window (`closeFailed`), which says so and offers to show it in a tab.
- A terminal in no pane (started outside the UI, or left by a window that could not end it) is listed in its machine's menu under **Other Terminals**: each opens in a tab, and **End All** ends them when held.
- A terminal's menu has **Interrupt** (what Ctrl+C does), **End Program** and **Restart Program**, which act on its program without closing the pane first. The two that end it are held; Restart of an agent at work asks instead, as closing one does. Restart starts a terminal with the same command (`argv`), in the folder the old one was started in, with the pane's name, puts it in the old one's place in the split, then ends the old one; one that could not be ended is said, and listed under **Other Terminals**.
- A closed tab whose time to undo is over goes into this window's history with what ended nothing in it (`closedPanes.ts`): its views (files, previews, plugins' panes; its terminals have ended), as does the settings tab when it closes. Undo Close (`pane.undoClose`, `cmd+shift+t`, the browsers' Reopen Closed Tab) reopens the newest of them once no closing can be undone: the tab at its place with its views, or the settings tab at the page and scope it showed. The history keeps the newest 20 in the window's `sessionStorage`, so a reload keeps it and other windows have their own; a tab whose views are all open again, or whose machine's layout is not there, is passed over.
- A program that ends by itself with a failure (an agent's, or one the terminal was started for; not a shell the user left) is said in a toast with its exit code or signal, since its pane leaves with it.

### Rearranging and renaming

- Panes and tabs are dragged to swap, split, merge or move to another workspace (`web/src/drag.ts` and its users), never to another machine: a terminal runs in its machine's terminal core.
- A tab dragged out of the window opens a window with only its panes (`web/src/detachedWindow.ts`); it stays in the layout document, hidden from the main window's tab bar, and docks back with **Move Back to Main Window**.
- The settings tab, after the layout's tabs, is the page's own and not in the layout document ([13](13-settings-and-appearance.md)): it is not dragged, split, renamed, pinned or detached, and a swipe picks only the layout's tabs.
- Everything named is renamed in place (a double click, its menu or a binding); a single click only focuses. Pane names are the terminal's `name` label, tab and workspace names are in the layout document.
- Tabs, workspaces or machines are selected together with ⌘/Ctrl-click (toggle) and Shift-click (range, skipping hidden detached tabs) (`web/src/state/multiSelect.ts`, `web/src/state/tabSelection.ts`), by the rules every list shares ([52](52-ui-components.md#selection)). A plain press leaves the keyboard in the terminal; a press that selects moves it to the row (`rowKeys.ts` `selectPress`), so Escape, ⌘/Ctrl+A and Delete then act on the selection, and a press outside the rows (the sidebar's or the bar's empty space, a pane) clears it. Selected tabs show an accent highlight (`.tab.multi`) and close together as one Undo entry via their context menu (**Close N Tabs**), the × of any of them (titled **Close N Tabs**; the × of a tab outside the selection closes that tab alone), `Delete` on the tab bar, **Close Tab** (`tab.close`, `Cmd+Shift+W` / `Ctrl+Shift+W`) while multiple tabs are selected, or **Close Selected Tabs** (`tab.closeSelected`), clearing the selection afterward. Viewers (below `operate`, [08](08-web-access-and-security.md#users-and-authorization)) and zoomed panes get no drag, rename or mutating buttons.
- With Cmd held (Alt on Windows and Linux), two fingers moved left or right on a trackpad pick a tab of the workspace shown, in the bar's order, as a swipe up and down picks a sidebar tool, with the same steps, ends and release, its direction set by **Tab swipe direction** (`layout.swipeTabs`; [27](27-plugins.md), `web/src/swipe.ts`). The bar marks the tab picked, with a note under it (`web/src/components/TabSwitcher.tsx`); the tab is selected once, when the key is released, so the tabs gone through are neither shown nor visited by **Go Back**, and Escape leaves the tab shown as it was. A workspace of one tab takes no swipe.
- With the pointer over the left sidebar, the same swipe up and down picks a workspace of its list instead, in the list's order across machines (those folded left out), its direction set by **Up and down swipe direction** (`layout.swipeTools`). Above the first workspace it goes on into the agents the **Agents** section lists, from the bottom one up ([07](07-agent-native-workflow.md)). The sidebar marks the row picked and scrolls it into view, with a note under the list (`web/src/components/Sidebar.tsx`); the workspace is selected, or the agent's pane shown and focused, which marks a finished turn read, once, when the key is released, and Escape leaves all as it was. Until then the pick is only a preview: a pause with the key held changes nothing, and an agent picked is dropped when the window loses the focus, which takes a workspace picked. A sidebar of one row takes no swipe.

### Pane history

**Go Back** and **Go Forward** (`pane.back`, `pane.forward`, `web/src/paneHistory.ts`) move through the places shown, as a browser through pages, in the page only: the panes focused and the settings tab's pages (each page and scope a place, a search typed not), so Go Back from the settings tab shows the tab shown before it and Go Forward the settings page again. A move made in steps (a pane of another machine, a tab chosen from the settings tab) is one place, where it ends (`followShown` and `moveTo` in `actions.ts`); panes closed since and the settings tab's pages once the tab is closed are passed over. Their keys, along with `tab.select1`–`tab.select9` (`Cmd+1`–`9` on macOS, `Alt+1`–`9` on Windows and Linux), work in Monaco editors and pane inputs too (`handleEditorKey` in `keymap.ts`), and in the settings tab's fields, its search among them, which has the keyboard once the tab is shown (Ctrl+B, Leave Pane, stays theirs there).

### Headers, menus, palette

- Every pane has a header (`components/PaneHeader.tsx`) whose buttons act on their pane and leave the keyboard in the terminal. The sidebar and the tab bar are one Tab stop each (`web/src/rowKeys.ts`); only the keyboard focuses a row.
- Context menus (`web/src/menus.tsx`) run the same commands as buttons and keys. A menu for a tab or workspace other than the current one shows no keys, since keys act on the current one.
- What the menus offer beyond their commands:
  - a pane's, a tab's and a workspace's menu say where it is: **Copy Path** or **Copy Directory**, **Reveal in Explorer** (while the file explorer is on) and **Reveal in Finder** where the hub offers it ([28](28-file-explorer.md)); a view of a folder without a file of its own (a chat) has **Terminal Here**;
  - a view-only page keeps these reading items in a pane's and a tab's menu and has none that change anything;
  - a terminal's text (`menus.tsx` `surfaceMenu`, in the order of terminals' own menus) has Copy, Paste, **Select All** (the screen and the scrollback; `cmd+a` on macOS does the same and sends nothing to the program) and Find; the actions on the selection; the link under the pointer; for a terminal's pane Split Right and Split Down; Rename (the pane header's `InlineRename`), Copy Directory and Reveal; Download Files; its program (Interrupt, End Program, Restart Program); Close Pane; last **Clear Screen**. Clear empties the scrollback and the rows above the cursor's in this window's view (the cursor's row, a shell's prompt, becomes the first, as xterm.js's `clear()` does) and sends nothing to the program, as Orca's Clear Screen does; Ctrl+L, which the program reads, stays the way to have it redraw. A full-screen program's alternate screen is left alone (no Clear while it is shown, as in Ghostty). Orca also clears its host's copy of the output; the terminal core offers no such call, so it keeps its history, which a pane attaching again (a reload, another window) shows again. A view-only page keeps Copy, Select All, Find, the link's reading items, Copy Directory, Reveal and Clear;
  - a tab's menu closes the tabs to its left as well as to its right;
  - a machine's menu has **Other Terminals**, **Stop VS Code** (which asks first: code-server serves every window and device) and, for a machine followed that is not the one shown, **Hide Terminals** (its workspaces leave the sidebar until it is shown again; its terminals run on);
  - removing a connected machine offers to stop its terminal service first, since nothing in the app can end its terminals afterwards; a stop that fails keeps the machine;
  - the folders of a path bar and the status bar's pane have **Copy Path**.
- Copying from a menu says "Copied", or that it could not (`copyWithFeedback`).
- The command palette (`components/Palette.tsx`) also finds workspaces, agents and program windows ([14](14-gui-windows.md)); the items run last (six, kept by the browser) are listed first while nothing is typed.
- What the browser keeps of the shell, so that it is as it was after a reload: each machine's fold in the sidebar and the sidebar's scroll, the pane shown alone in its tab, each right panel's width, the page each machine's settings showed last, the agents' notifications dismissed (also across the app's windows), the machines followed, each machine's folders of earlier workspaces (the newest 10; a machine the hub no longer has loses them) with the machine the last workspace was made on, and the file explorer's expanded folders and scroll per root ([28](28-file-explorer.md)).
- **Clear all** in the agents' list clears at once with an Undo toast; the hub is told that the turns were seen only once the toast is gone, so Undo brings back exactly what was there.
- A toast about a blocked agent has **Show**, which goes to its pane or chat. A pane of a plugin whose code is still loading says so, and one whose code could not be loaded says why with **Try Again**.

### Keybindings

The model, files and API are in [13](13-settings-and-appearance.md); key syntax, contexts and every default in [reference](../reference.md#keyboard-shortcuts). Keys are matched in `web/src/keymap.ts`; handlers are a table by command id (`web/src/commands.ts`, and the plugins' definitions).

- Defaults are single strokes that terminal programs do not read: no chord, `ctrl` or `alt` with a letter alone, or function key, so every other key reaches the terminal's program on the first press. Two exceptions:
  - `ctrl+b` (`pane.leave`, context `editor`) moves the keyboard from an editor or VS Code pane to its pane header and back. In a terminal it stays the program's, since tmux and shells use it, and a key that sometimes leaves the terminal and sometimes does not cannot be learned.
  - `ctrl+t` is New Tab in the desktop app on Windows and Linux, the browsers' key, taken over the shells' transpose.
- Dictation's push-to-talk (`ai.pushToTalk`, [43](43-ai-assistant.md)) is `Option` / `Alt` held alone by default: a gesture, not a key, so `Option` with a key, a click or the wheel stays the terminal's (Meta). It can be bound to the modifier tapped twice, another modifier or any key ([13](13-settings-and-appearance.md#keybindings)). Its keys work wherever the keyboard is: a chord of it reaches the app from Monaco editors, fields and composers too (`handleFieldChord`, before they take the keys), and a key of it a browser pane forwards runs it; while a shortcut is being recorded it leaves the keys to the recorder (`recordKeys`).
- Keys are named after the character the keyboard layout gives them, as macOS does (`web/src/keys.ts`): on AZERTY `cmd+z` stays undo. A keydown that belongs to an input method reaches no handler (`web/src/ime.ts`).
- Read-only text people select and copy is a selection scope (`web/src/selectionScope.ts`: an element marked `data-select-scope`, and every modal dialog). `cmd+a` (`ctrl+a` on Windows and Linux) and the desktop Edit menu's **Select All** (`selectstart` on the document) select only the active scope's text (resolved from the focused element, a visible anchored selection, the enclosing pane or panel surface, or the active focused pane when no modal is open; hidden, kept and `inert` subtrees are skipped), and cancel unhandled select-all, undo/redo/cut, save-page and print keys outside editable text fields and terminals so browser document-wide defaults never bleed across panes or plugins. A drag that starts in a scope or on selectable text inside a pane, plugin panel, settings page or toast selects nothing outside that container: while the button is down after a move, `<html>` has the class `select-scoped`, which leaves only that container's text selectable (`web/src/styles/base.css`). Kept background panes (`.pane.kept`) carry `inert` and drop any trapped focus or selection when hidden, modal dialogs and the command palette trap `Tab` focus within themselves, and surface menus and `find.open` read only selections contained in their own surface (`web/src/selectionActions.ts`). Text fields, editors, multi-select lists and terminals keep their own select-all; a scope inside an editor (an AI review card) is still one. The scopes:
  - the AI assistant's result card, review cards, batch review, generated commit message and dictation text ([43](43-ai-assistant.md));
  - a chat's transcript, its composer's Markdown preview and a failed chat's error output ([37](37-agent-chats.md)), also in an agent's preview over its terminal ([35](35-agent-native-view.md); a terminal's overlay, `data-term-overlay`, is not the terminal's text);
  - the file editor's Markdown preview ([28](28-file-explorer.md));
  - a file's preview and a PDF's shown pages ([06](06-quick-look-and-files.md));
  - a commit's details ([31](31-git.md));
  - the vault's revealed value and setup snippets ([30](30-variable-vault.md));
  - a process's command line in the task manager ([34](34-system-monitor.md));
  - a program window's error ([14](14-gui-windows.md));
  - the remote disconnect banner's error output ([46](46-remote-mode.md));
  - an agent collaboration message's body ([47](47-agent-collab.md));
  - a database conflict's current values ([50](50-database-viewer.md)).

### Desktop app shortcuts

`desktop/src/menu.ts`, `web/src/desktop.ts`; the menu in [16](16-desktop-packaging.md).

- The desktop app owns its keys, so it has direct shortcuts: on macOS those of Terminal.app, iTerm, Chrome and VS Code; on Windows and Linux `ctrl+shift` keys as terminal emulators use, since `ctrl+w` deletes a word in shells. `cmd+w` closes the focused pane, not the tab, as Ghostty and iTerm close the focused split.
- While a dialog or the palette is open, Close Pane and Close Tab (`cmd+w`, `cmd+shift+w`, or the keys they are bound to) close the dialog on top instead, also from its fields (the page takes the key before the dialog, `handleDialogKey` in `keymap.ts`) and from the menu; no pane closes (`web/src/dialogClose.ts`: each dialog closes as its Cancel or Escape does). While the settings tab is shown they close it, as a Mac closes its settings window, and no pane of the layout ([13](13-settings-and-appearance.md)).
- The page matches every key itself and cancels the keys it runs, so a key runs once; the menu acts only on keys the page left (on macOS; on Windows and Linux it registers none). Keys editors use (`cmd+z`, `cmd+f`…) stay theirs, and VS Code keeps its own ([05](05-vscode-panes.md)).

## Alternatives considered

| Option                                                              | Why not                                                                                                     |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Each client keeping its own arrangement or selection                | Clients would show the same terminals differently.                                                          |
| A desktop shell as the only client                                  | Browser access works from other devices; Tauri's WKWebView lacks the service workers VS Code webviews need. |
| The shell matching shortcuts before the page (`before-input-event`) | Two matchers with diverging rules; one matcher in the page runs each key once.                              |
| `cmd+w` closing the tab                                             | Split-capable terminals close the focused split.                                                            |
| `cmd+[` / `cmd+]` for previous / next pane                          | Safari, Finder and Xcode use them for back / forward.                                                       |
| Clear Screen sending Ctrl+L or `clear` to the program               | The key would reach whatever reads it then (an editor, a prompt half typed, an agent's input); clearing the view changes nothing the program sees. |
| Asking before closing a pane with a running program                 | A dialog interrupts; a timed Undo with the program untouched is safer and faster. Only an agent at work asks: its turn does not come back with the pane. |
| A dialog before every bulk close from the pointer                   | The menu item already names what ends; holding it is one deliberate gesture, and the Undo stays.            |
| The detached window ending its terminals itself as it closes        | Its page is gone before it knows the outcome (the earlier `terminal.close`, which the hub does not offer, left them running in no pane); the closing label is ended by any page showing the machine. |
| The page taking `cmd+w` from VS Code                                | Would close the whole pane where users mean to close an editor.                                             |

## Failure modes

- **Two clients edit the layout at once** → the second write is refused as a version conflict; its client reads the newer layout.
- **The terminal core is not ready** → the workspace area and the sidebar say so; the machine's menu starts it again.
- **The page that closed a terminal is gone before the undo time ends** → another page showing the machine ends it.
- **A closed pane's terminal cannot be ended** (the core refuses, the machine is away) → a toast says so with Retry; the machine's menu lists it under Other Terminals.
- **A detached window cannot arrange its terminals' end** → it ends them at once, and tells the main window which it could not; the main window checks each (ended, back in a pane, or about to end) and reports only those still running.

## Testing

- `spec/vectors/layout` (run by `web/src/__tests__/term.test.ts`) for the layout operations; `web/src/__tests__/` `terms`, `reopen` (Undo Close, the recent tab, pane history, closed tabs' views and the settings tab reopened from the window's history, its bound), `closeGuards` (what a closing ends, when it asks, held items, a toast per closing, a detached window's closing undone, terminals that could not be ended, Other Terminals, Restart held or asked), `undoClose`, `menus` (also a terminal text's groups, view-only items, Restart in place, the New Workspace dialog's machine), `dialog` (the folders of earlier workspaces, removing one, the machine chosen), `vt` and `termPane` (Clear and Select All in the view, nothing sent, the alternate screen left alone), `paneDrag`, `multiSelect` (also the × of a selected tab), `tabSelection` (Shift/Cmd multi-select, detached-tab exclusion, `tab.close` / `tab.closeSelected` batch close + Undo), `detachedWindow`, `terminalViewProgram` (the keyboard left in a pane no longer on screen), `keys` (key names, chords, defaults, keys in editors), `palette`, `desktop`, `selectionScope` (select-all and drags kept in a scope; fields, editors and terminals left theirs).
- `backend/kernel/config/keybindings/keybindings.test.ts` (defaults and their exceptions, user rules, conflicts) and `desktop/src/menu.test.ts` (accelerators, `cmd+w` and pinned tabs).
