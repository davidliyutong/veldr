# 04 · Layout and keyboard

## Context

Clients share the arrangement of a machine's terminals and views. Each window needs its own controls for inspecting that arrangement without disturbing someone working in another window.

## Decisions

### One layout document per machine

A machine's [terminal core](22-terminal-protocol.md) stores the workspaces, ordered tabs, pane contents and split tree. Moving a pane across machines would leave its terminal behind, so moves stay on the original machine.

The desktop remembers its selected machine, workspace, tab, pane and split proportions in that hub's local partition. Selecting a view or resizing a split must never advance the shared revision, including while a structural write is pending. A terminal still has [one PTY size](22-terminal-protocol.md).

Follow stable identities across reorders. A tab can lose its first pane and a split can change depth. If a selected object disappears, use the next item at its old position or the preceding one at the end. A new device starts with the first available item and equal splits. Only complete, confirmed state can retire saved choices.

Serialize writes against the last acknowledged version. A conflict requires reading the winning layout again. A cached layout may remain visible through a disconnect to preserve unsaved work. It cannot establish that a write succeeded. Actions waiting for an initial layout expire on timeout, disconnect or removal. Reusing a machine ID cannot transfer the action to the new session.

Maximizing a pane, [zooming its content](26-web-terminals.md#a-pinch-zooms-this-panes-font) and arranging the surrounding panels affect only the local view. A pinch should leave other editors and terminals at their current scale. [Settings](13-settings-and-appearance.md#the-settings-tab) also belongs to the window.

### A local view of shared work

A layout change from another device can remove a whole workspace or reuse a pane for another document. Before notifying the UI, preserve the previous position of each affected dirty document in its window. A locally held pane can cover the replacement until the user closes it. It also survives a partial layout, disconnect or rejected edit. Saving the file or reopening it elsewhere leaves the held pane in place.

A held pane supports editing, saving and closing. It has its own identity so an action on it cannot pin, move or close the shared pane underneath. Its position is local. When a remote edit combines two tabs, the destination window can display the shared pane even if its old window still holds a draft under that pane’s former key. Writing it back would make two devices protecting different drafts at the same position fight over the layout. Only an acknowledged shared layout can seed a replacement terminal core.

### Choosing the target

A tab can move while a menu, confirmation or detached window is opening. Follow the original set of panes through a reorder and abandon the action if membership changes. When choosing the next tab after detaching, respect a newer selection. A drop beside a pane follows that pane's identity. A numbered insertion slot instead depends on the sequence the user saw, including for machine reordering.

An inline rename belongs to the original object and name. Only the active editor may commit on blur. A concurrent rename wins over a stale draft. A pane key alone cannot establish document identity either. Switching an editor to a different viewer must check the original plugin, view kind and path on each application of the change.

[Desktop inspection](08-web-access-and-security.md#local-layout-delegation) has stricter targeting. A fresh listing can wait for a synchronized layout. A request for an issued revision must fail if its target has changed. A view identifier names a kind of pane and may match several documents. Resolve it against active declarations without invoking a plugin. Check each panel instance's pin independently. A selected but covered panel has no visible bounds. An intervening panel or focus change invalidates the previous target even if the user switches back.

### The sidebar

Before the first full machine list arrives, a missing machine may still be loading. Once the list arrives, reconcile the selection and release subscriptions for missing machines together. Their programs keep running. A later machine with the same ID must acquire fresh subscriptions.

The sidebar tree shares a [selection](52-ui-components.md#selection) with the tab bar and handles drops of panes, tabs and blocks of workspaces. These interactions need custom rows. Show deployment progress in place of the connection state to avoid repeating the same information in a narrow sidebar.

Creating a workspace from a terminal uses the directory and machine shown in its menu. An untargeted request can offer any connected machine. A folder name gives a new workspace a useful title before the user chooses one.

### The tab bar

Wrapping tabs is optional because every added row resizes the terminals below it and can make programs redraw. New Tab sits after the last tab, also when tabs wrap, so it stays where the next tab will appear. Its menu draws the kinds of tab (Terminal, Browser, Task Manager) as one row of tiles and lists under it what a plugin offers by name (a chat's agents, the Web Apps): a separator per single kind made the short choices the longest part of the menu. The selection toolbar replaces existing controls for the same reason. All Tabs also offers actions from the bar's empty area because macOS can reserve that area for dragging the window. A [remote connection warning](46-remote-mode.md#desktop-client) must leave tabs and pane content reachable.

An unnamed terminal tab shows its position and foreground program. A program controls its terminal title, which can change while a user is finding a tab. Keep the title secondary. Switching tabs moves keyboard focus out of hidden views, even when those views stay mounted. Focusing a terminal can mark its agent's completed turn [read](07-agent-native-workflow.md).

### The rail and the dock

Users place panels on the right or at the bottom. A results table may need the full width of the workspace in one window and fit beside it in another. Keep the rail stable and the right sidebar at a common width so changing tools does not resize terminals. Hovering over a button shows a hint. Loading a panel and starting its subscriptions requires a deliberate action.

A panel can also opt into the left sidebar, under the machines, where Web Apps lives. The left sidebar belongs to the machine tree, so only a small list used beside it belongs there, and no panel goes there unless it declares the place. Its panels are sections that stay together, each folded or open, instead of one at a time as on the right or at the bottom: they are glanced at while working with the machines, not opened as a tool.

The bottom dock leaves the sidebars at full height. With no panel at the bottom it takes no space and its shortcut remains available to the focused program. Maximizing the dock covers the panes so their sizes stay unchanged. On narrow screens a covered [editor companion](27-plugins.md#editor-and-preview-identity) keeps its size and scroll position but yields keyboard navigation and Escape to the editor.

A saved pin identifies one complete target. Discard a malformed pin as a whole because retaining only the machine changes its meaning. Preserve a valid pin while the machine list loads and keep rail positions through temporary plugin removal.

An ordinary wheel steps through the group under the pointer. A [modified swipe](27-plugins.md#swiping-through-tools-and-tabs) previews a selection until release. Only the final choice enters navigation history. Escape cancels the preview.

### The status bar

The focused pane's description can shrink before actions fold into the overflow menu. Keep a pending chord visible and the notification history accessible even when the window narrows. A missed failure may be discoverable only through that history.

### Closing and undo

An editor and a working-tree diff count equally when deciding whether a draft still has a home. Ask only when the whole operation, across all windows and held panes, closes its last presentation. Recheck membership, the view instance, terminal session and active programs after a question. A different edit needs a fresh decision.

An optimistic close hides its panes while the write is pending. Discard only the reviewed revision after the write containing that close succeeds. A later write in the batch cannot decide an earlier one's outcome. Preserve the draft at its original position if the reply is inconclusive or the user has typed again. A purely local close needs no connection.

A detached window is only a view of its tab. Closing it asks nothing and closes nothing: the whole tab returns to the main window, so the same click never does different things depending on what its panes are doing. Close Tab closes the tab there as in the main window, with the same questions and undo period, and the window goes with it. A failed native handoff leaves the whole window intact.

The terminal carries a closing deadline so another client can finish a close after the initiating window exits. Expiry alone is insufficient. Wait for the layout write, check that no newer revision is pending and confirm that the synchronized layout still leaves the terminal unplaced. Another client's closing label must still match. If ending the program fails, keep a visible retry path.

Restarting a program requires checking the original session and program both before launching a replacement and before ending the original. If the decision expires during launch, leave both programs available for inspection. Automatically ending either could destroy new work.

The windows share one undo history. Each offer has its own lifetime. Restoring a stale entry could overwrite later edits. After a reload, closed-tab history can restore saved views but cannot recreate an expired terminal undo period. Fields, editors and canvases retain their own undo behavior. [Terminals](26-web-terminals.md#undo-in-terminals) keep their input keys.

Clear Screen changes only this view. Sending a redraw key or a shell command could affect an arbitrary foreground program. The alternate screen is left alone and reattaching may replay stored output.

### Keybindings

[Default shortcuts](../reference.md#keyboard-shortcuts) avoid terminal chord prefixes and leave Ctrl+B available to tmux. Ctrl+T on Windows and Linux follows the browser convention. The dock shortcut avoids Ctrl+J on those systems because it sends a newline. [F6](26-web-terminals.md#f6-is-the-windows) lets keyboard users leave a terminal.

The renderer handles shortcuts before the desktop menu. A handled key must run only once. A modal takes precedence over the pane beneath it. A chord prefix displays valid continuations until completion or cancellation. Only [commands that accept modifier gestures](13-settings-and-appearance.md#keybindings) can claim such a gesture.

## Invariants

Maximizing a pane suppresses drag and rename controls for the underlying layout. Repeating Close Pane must stop at a pinned tab's last pane. Disabled close shortcuts still consume the keystroke so it cannot close the desktop window instead.

Screenshot consent belongs to one focused main window. Consume it before asking the compositor because a lost reply cannot establish that capture never happened. Only the shell supplies pixels and the hub never receives them.
