# 52 · UI components and interaction rules

The web UI's pages and plugins, the Mobile PWA and the Cloud Portal draw with one kit (`web/src/ui`) and follow one set of interaction rules, so the same thing looks and behaves the same everywhere. This document holds the decisions behind the kit and the rules a contributor follows; how each component behaves is in its source's header comment.

## Context

- Left to each feature, the same fact (a machine offline, an application not open) is grey in one place, a warning in another and an error in a third; settings of the same meaning get different controls and words; a row of buttons wraps or clips differently in every panel; and an action that ends things asks, or not, depending on where it is drawn.
- Vite splits CSS by chunk, so a plugin's stylesheet loads with the plugin's chunk: a component another page renders before that chunk loads (a plugin's part of the settings) is unstyled unless it imports its styles itself.
- The kit is bundled into three clients: the desktop UI, the Mobile PWA and the Cloud Portal, the last two without the desktop UI's stores or hub client. It is used with a mouse, a trackpad and a finger, and a finger has no hover.
- A terminal's keys are its program's, encoded by Ghostty ([26](26-web-terminals.md)): nothing the kit does may take a key from a focused terminal unless it means to.
- The browser's and VS Code's panes are native views of the desktop app, drawn over the page: whatever floats over them must say so, or it is hidden under them.

## Decisions

### Draw with the kit

- Every control, state, row, dialog and empty, loading or failed state comes from the kit (`web/src/ui/index.ts`); a feature draws no badge, spinner, switch, icon button, menu or native `<select>` of its own. A component library with a look of its own (Radix Themes, MUI) was rejected: its look and dependencies would have to be fitted to the tokens and the desktop app, while the kit is small and drawn by the tokens.
- The kit's styles are global (`web/src/ui/ui.css`), so a kit component never depends on a chunk.
- The kit depends on no feature and on no store but its own (the open menu, and modules of each window: the overlay stack, the long tasks, the notification and undo histories), and speaks its own small message dictionary (`web/src/i18n/kit*`) rather than the desktop UI's whole catalog. What it needs from the page is handed to it (where toasts go, a command's key for a hint, whether the wheel steps), and a row's height is read from the page's `--h-row` at the root (falling back to the root font size and density when no stylesheet sets it), so desktop, phone and Cloud Portal touch layouts stay aligned. So the Mobile PWA and the Cloud Portal import it without the desktop UI's hub client, store or full message catalog, and every part of the UI imports it without an import cycle.
- The Mobile PWA draws with the same kit, sized for a finger, with no color of its own ([53](53-mobile-pwa.md#visual-design)); the Cloud Portal too, in two layouts ([The Cloud Portal](#the-cloud-portal)).

### React Aria for what is general, the kit for what is ours

Behavior that is general and hard to get right (focus management, positioning, a hint's triggers, landmarks, number and color fields, the locale) comes from React Aria's hooks (`react-aria` and `react-stately`, pinned), which bring no markup and no styles. What is this product's own (commands and objects, the overlay stack's rules, selection, wheel stepping, guards, the notification area) the kit writes. React Aria Components was rejected: it renders elements and class names of its own, which the kit's stylesheet ownership and tokens would have to fight. Only the kit imports React Aria, so what a hook does is decided in one place, and `UiProvider` gives it the UI's language at every React root.

What each area takes from React Aria, and what was rejected:

- Hints: `useTooltipTrigger` and `useTooltip`, driven by a trigger state of the kit's own, since React Stately's trigger state ties the cooldown between hints to the close delay and would keep every hint up after the pointer left; the trigger's own Escape listener is off, since it would take Escape from the terminal that has the keyboard.
- Buttons: a plain `<button>`, not `useButton`: its `usePress` stops the propagation of every press and click, which the rows and pages around a button rely on. A hint's long press is the kit's own for the same reason; a row's long press for its menu is `useLongPress`, which sees only touch presses there.
- Toolbars: `FocusScope` and `useFocusManager` move the keyboard between controls with the arrows; `@react-aria/toolbar` was rejected while it is a beta.
- Overlays: `useOverlayPosition` places popovers and hints. `useOverlay` and `useInteractOutside` were rejected: they close on the press's end and swallow it, ignore the right button and keep a stack of their own. `FocusScope contain` was rejected for dialogs: it would pull the keyboard back from a request card above the dialog and from lists opened over it.
- Menus: `useMenu`, `useMenuTrigger` and `useSubmenuTrigger` were rejected: they move the keyboard onto each item and jump by typing where the kit's menus filter, their items' `usePress` would break held items, and they make disabled items unreachable where the kit's stop on them to say why.
- Lists, trees and tables: `useGridList`, `useTree`, `useTable` and `useTypeSelect` were rejected: they select on a click and start selecting on a long press, where a click here opens and a long press opens the row's menu; they swallow the presses the band and the empty area need, keep the selection in a manager of their own where callers keep it in a store, and page by the rows laid out, which a windowed list does not have.
- Dropdowns: `useSelect`, `useComboBox` and `useListBox` were rejected: they draw every option (a branch list has thousands), their typing jumps where the kit's filters, and their Escape and blur would fight the overlay stack. The quick input, one line with a few suggestions, is React Aria's combo box.
- Number and color fields: `useNumberField` and the color hooks give them their keys and names; the number field's own wheel is off for the kit's wheel stepping.
- Regions: `useLandmark` moves F6 between the window's regions ([04](04-layout-and-keyboard.md#keybindings)); it is the one key React Aria takes from a focused terminal, on purpose ([26](26-web-terminals.md)).
- Toasts: `useToastRegion` was rejected: its queue runs the toasts' clocks, which then cannot hold what ends with a toast (a closed pane's terminals). The notification area keeps its semantics (a labelled region, a top layer, pausing while used) and joins the F6 regions through the kit's `useRegion`.
- Drag and drop: `useDrag` and `useDrop` were rejected: their keyboard drag hides the rest of the page from assistive technology and takes keys at the document while it lasts, a terminal's among them, a second keyboard model beside cut and paste; and their targets take only their own drags, where the window's chrome drags with the pointer.

### Styles belong to their components

A component imports the stylesheet that styles it (its plugin's own, or the kit's global one), so it is styled wherever it renders; hooks for tests are data attributes, not classes. Rejected: CSS modules or CSS-in-JS, which would change every component at once; a lint rule, which would need the import graph and the stylesheets a test reads anyway.

### Sizes come from the tokens

Font sizes, corner radii and the layers of what floats are the tokens' ([24](24-design-tokens.md)), so the whole chrome scales with the UI font and nothing picks a z-index of its own. The Mobile PWA's and the Cloud Portal's stylesheets have no color, shadow or backdrop filter of their own either.

### What a state means

A feature maps its states to the kit's `Status` (`web/src/ui/status.ts`), which gives each its tone; it never picks a color itself. Not running, not reachable, a source not open and turned off are facts the user expected, drawn neutral; only what waits for the user and what failed are problems. So an offline machine or a closed application shows its last values with when they were read, not a warning.

### Choosing a control

- A boolean that applies at once is a `Switch`; a check box only in forms submitted together and in lists of several choices.
- A choice is drawn by whether its set of options can grow, not by how many it has today. A fixed set of at most three (System / Light / Dark; All / This Workspace; Preview / Split / Source) is `Segmented`. A set that grows is a dropdown even with two options today: languages, fonts, machines, providers and models, browser profiles, zoom levels, themes, any enum whose values come from data. A fixed set of more than three is a dropdown too. Rejected: choosing by the number of options, which draws the display language as three segments (Auto / English / 简体中文) that the next translation turns into a list.
- A setting's definition says whether its options grow, and the settings UI takes its control from that ([13](13-settings-and-appearance.md)); settings that share a vocabulary share their control and their words.
- A language is written in itself, then named in the UI's language, after "Auto (system: …)" ([13](13-settings-and-appearance.md)).
- A color is the kit's `ColorField` and a file of this computer its `FileField`; native radio buttons are `Segmented` or a gallery of cards (the color themes). The browser's color and file inputs were rejected: their pickers and words are the system's and the browser's, in their language, and cannot say why they are disabled.

### Buttons and bars

- An icon button is the kit's `IconButton`, of two sizes: the control size in headers and toolbars, the small one inline in rows. The size comes from where the button is (the kit's rows say so), never from a prop, so "+" is one size in every panel; a copy button sits beside what it copies and is always the inline size. The rail's buttons are navigation, larger, and not icon buttons. The two sizes are a pointer's: a touch page sizes the icon buttons of its places for a finger ([53](53-mobile-pwa.md#visual-design)).
- A row of actions is an `ActionBar` and never wraps: as it narrows, fields shrink to their least width, then text buttons become icons, then the lowest priority goes into "⋯", so its height and the place of what lies under it never change; widening brings them back in their order. It asks its row for its full width as its flex basis, so it sits in a row: in a column of lines that basis is its height. It is one Tab stop with the arrows between its controls. A folded item that opens something at itself (a status item's hover card, a popover, a menu) opens it at the "⋯", where the user chose it.
- A row of controls inside content is one line too: a card's head cuts its title first and folds its switches into its "⋯", and a request's answers cut their labels, whole in their hints.
- Content that flows onto more lines (chips, swatches, names, a legend, a gallery, the words of a question) takes the kit's class `ui-flow`, the one rule of the web UI that wraps. The markup then says a row is content, and a stylesheet cannot make a toolbar two rows by accident. Rejected: a list of the stylesheets allowed to wrap, which cannot tell a chip list from a toolbar and keeps any rule its file adds later.

### Wheel stepping

A closed choice the pointer rests on (a dropdown, a segmented control, a tab strip, a number field, a panel's scope) steps through its options with the wheel, counted as the swipes count theirs (`web/src/swipeSteps.ts`), so a trackpad's many small events step by the stroke's length and its coasting after the fingers leave steps nothing. Only a mostly vertical wheel without a modifier steps (a pinch and the swipes hold one), and it never scrolls the panel under the control, also at the ends; a sideways wheel still scrolls a row of tabs. It stops at either end rather than wrapping. The setting `appearance.wheelSteps` turns it off ([13](13-settings-and-appearance.md)), and a choice a stray wheel must not make turns it off for itself (what an agent may do on a machine, [37](37-agent-chats.md)).

### Hints and why a control cannot act

- A hint is the kit's `Tooltip`, never the native `title`: a native title shows late, in the system's look, never on keyboard focus or on touch screens, flickers as the pointer moves, and has no room for a command's key or why a control cannot act.
- Passive hints yield to native browser and editor views. Even a small overlap used to blank the whole page on hover. A hint can wrap above or below its trigger, or stay visually hidden when neither fits. Interactive overlays still take precedence.
- The first hint waits for the pointer to rest, the next one along a toolbar shows at once, keyboard focus shows it at once, and a long press shows it on touch screens. Escape hides a hint without taking the key from the terminal or field that has the keyboard.
- The many elements of one place that each have a hint (the cells of a grid) share one `TooltipTargets`: a Tooltip each would put thousands of triggers on a page for a hint only the cell under the pointer shows. A hint that says more than a button's name is the icon button's `tooltip`, its label staying its accessible name.
- Content the UI renders (a transcript, a Markdown document, its author's titles included) gives its hints as data (`data-tip`), shown by one `ContentHints` per record. A Tooltip each was rejected: a record has thousands of such elements, and a windowed transcript mounts them again as it scrolls. A content hint never shows on a long press, which in content selects text or opens the element's menu; a control drawn in content (Rewind, Send) keeps its Tooltip.
- A control that cannot act says why (`DisabledReason`), in its hint and, for a menu item, on a second line while the item is active. It is `aria-disabled` (`disabledTriggerProps`), not `disabled`: a disabled element takes no focus and browsers differ on sending it pointer events, so its reason could not be shown.

### Overlays

- Menus, popovers, pickers, the palette, dialogs, hover cards, hints and notification cards register while open in one stack per window (`web/src/ui/overlay.ts`), in the tokens' five layers, bottom to top: content floating on narrow windows, hints and hover cards, popovers, dialogs, notifications; a drag draws above all. Notifications lie above dialogs, so a request card or an Undo stays usable while a dialog is open. Within a layer the stack draws each above those opened before it, and one opened from another above that one.
- Escape closes the topmost overlay, one per press, and the keyboard goes back to what had it when that overlay opened, else to the overlay it was opened from, else to the focused pane. A hint never takes Escape; a notification, and a popover or card the pointer's rest opened, take it only while the keyboard is in them, so a terminal behind them keeps its Escape.
- A press outside closes popovers on the way down and goes on to what it presses; it never closes a dialog or what lies under one. An overlay opened from another (a submenu, a list in a dialog, a hint on a dialog's button) counts as inside it.
- An overlay that closes plays its exit and is then removed from the page, so nothing invisible keeps a shadow or takes clicks; with reduced motion it is removed at once. A toast that goes plays its exit where it stood, so the toasts above it do not jump.
- Every overlay of the stack is marked as a float (`data-float`), for which the native browser and VS Code views leave a hole.
- A hover card shows more about what the pointer rests on (a machine's load, AI usage, a chat's context, a formula), and Pin as Panel keeps its content beside the work. It opens on a short rest and stays while the pointer goes from its trigger to it; a press pins it, and pinned it takes the keyboard and Escape. Focus alone never opens one: it would cover where Tab goes next and start its live content for every control Tab passes; the keyboard opens it on purpose (Enter or Space on a trigger without an action of its own, else Alt+↓).
- The pointer's way to a card is a corridor: inside the triangle from where it left its trigger to the card's near edge the card stays, and another trigger it crosses there waits before taking over, so reaching a card beside a column of triggers (the sidebar's machines) never opens a neighbour's. Rows many of which show the same card are one card with a selector, so a row knows nothing of the plugin that draws it.
- A card behind a modifier (⌘ on macOS, Ctrl elsewhere: a sidebar machine's) opens while the key is held over its trigger, and tells so (`onModifierCard`), since the same key held alone is the key hints' gesture ([04](04-layout-and-keyboard.md#keybindings)), which a card opened by it is not. A card about something that is no element (a formula in a terminal's cells) anchors at a point or a box.

### Menus come from commands

- A menu item that runs a command is built from the command (`commandItem`): its name, icon, key, whether it can run and why not, and its guard, so a menu, the palette, a key and the desktop app's menu offer one command one way. A command may act on objects (`targets`); called without them (a key, the palette, the application menu) it acts on what is focused, so each key's rules stay in one place. Plugins add commands and menu items by the kind of object a menu is about ([27](27-plugins.md)).
- Menus, selections, drags and mentions carry object references (`web/src/objects.ts`): a kind and a machine, plus what tells the object apart there, never the object itself, so what they act on is read again when they act. A tab is named by its first pane, not its index, which points at another tab once tabs move.
- The menu is the kit's, opened at the pointer or under a button.
- With several objects selected, the command palette offers the commands that act on all of them, named with their count, and runs them on the selection. The counted name is the command's (`labelMany`), so the selection's menu, its bar and the palette say "Close 3 Tabs" from one place; a table of such names in the palette beside the menus' own was rejected, since the two drift apart.
- A command that acts with one of several (Hand to Agent: which agent) names its choices (`submenu`): its menu item opens them beside itself, and from the palette or a key it asks for one in a list. A command per choice was rejected: the choices (the agents at work) change all the time, and the palette would list one per chat.
- A command that asks for a name (a branch, a tag, a stash's message) asks in a quick input: under the control it was started from when its menu or button gives one, else at the top of the window, centered, where the palette shows, so from the palette the question takes its place. Asking inside the palette's own field was rejected: the quick input checks what is typed and suggests the same in every place that asks.
- On a phone (the Mobile PWA, the Cloud Portal's narrow layout) a menu is a sheet from the screen's foot (`MenuSheet`), opened by a row's long press or its "⋯" ([53](53-mobile-pwa.md#the-home-list)). A finger has no active item, so why an item cannot act, which a pointer's menu says on its active item, is always said. The popup menu was rejected there: its rows are a pointer's height, and anchored at a row it covers the list the thumb is on. The sheet leaves the keyboard where it is: taking it would close the keyboard of the field that has it, and giving it back would open that keyboard again.

### Lists, dropdowns and fields

- `List`, `Tree` and `Table` share one keyboard model (a file manager's, in which Delete deletes and the caller makes it undoable), two menus (the row's, and the empty area's for the panel's actions and view options), a band dragged from the empty area, and placeholder rows on a first load, so the content does not jump in. A table's rows may nest (a process tree), so sortable columns and folding are one list. Rows that are no object of their own (a group's head) are never selected, so the rows of every group are one selection, one range and one Select All; separate lists per group were rejected, since each would have its own selection and bar.
- A list whose rows do what the kit's collections cannot keeps rows of its own and takes the kit's parts around them: the file explorer's tree ([28](28-file-explorer.md)), the sidebar's ([04](04-layout-and-keyboard.md#the-sidebar)), the Git graph's ([31](31-git.md)), a choice made in one press while a terminal keeps the keyboard ([35](35-agent-native-view.md)).
- One dropdown (`Dropdown`, `Select`, `pick()`, `pickMany()`, and `Combobox` for a field with suggestions): a long list shows its search field from the start, and so does one whose options come from data without a bound (`unbounded`: the agents and sessions to filter by), whose few options today say nothing of tomorrow's; a short one filters once a key is typed.
- A form of up to three fields that destroys nothing opens in place (`InlineForm`: under its button, or as a new row of the list); dialogs are for confirmations and for forms with more fields or about security. Rejected: a dialog for such a form, which covers the list its result lands in. New Workspace and Add Machine are dialogs all the same, behind the sidebar head's buttons ([04](04-layout-and-keyboard.md#the-sidebar)): users asked for them there, since they start something new, which is looked for behind a fixed button rather than in a row that appears in the tree. A field says what is wrong as it is typed, and a hub error code comes back to the field it concerns, with a fix the user can press (`registerFieldErrors`). A popover holding a form follows its anchor when the view scrolls rather than closing, which would lose what was typed. `quickInput()` asks for one line with suggestions ([Menus come from commands](#menus-come-from-commands)).
- One find bar for every pane (`FindBar`): it floats at the pane's top right, is in the page only while open, Escape always closes it and the keyboard goes back to the pane; an editable pane adds a replace row. The editors use it in place of Monaco's find widget ([28](28-file-explorer.md#find-and-replace)); over a native view, which hides any float, it is a strip above the page ([32](32-browser-and-ports.md)).
- `@` in a multi-line input names an object: one mention source (`web/src/mentions`) for every input that takes mentions, so a chat's composer and a commit message find the same things the same way, in the composer's caret list with its keys. Machines and terminals come from stores the page registers rather than ones the source imports, so the conversation view the Mobile PWA draws carries no desktop store. What a mention inserts is the input's reader's ([37](37-agent-chats.md), [31](31-git.md)); a terminal gives its screen, never its scrollback, since reading history lines scrolls a full-screen program for everyone watching it.

### Selection

Rows of a list are selected together the same way everywhere, on one model (`useSelection`, whose header states the rules):

- A plain click does what the row does and ends the selection; ⌘ (Ctrl on Windows and Linux) adds or removes a row; Shift takes a range in the order drawn. A click with a modifier only selects and moves the keyboard to the list, so Escape, ⌘/Ctrl+A and Delete act on the selection and never reach a terminal.
- A list that selects several has a selection mode, from its header's Select or a row menu's Select: a click then only checks a row, so rows are chosen without opening any; Escape or Done leaves it.
- Nothing acts on a row out of sight: a row removed, or hidden by a filter or a fold, leaves the selection.
- A right click on a row of the selection acts on all of it, each item counting only the rows it applies to; on any other row it is that row's menu.
- An action on several rows asks at most once before (one question that says how many, names them and what is lost, when it cannot be undone) and says the outcome once after; what can be taken back runs at once and offers Undo. Where an endpoint takes one id, `runBatch` makes a call per row, and a failure of one does not stop the others.
- Each list has its own selection; the sidebar's machines and workspaces and the tab bar share one ([04](04-layout-and-keyboard.md)).
- A checklist in a dialog (the workspaces a preset is linked to, the entries to download) is a list always in the selection mode: its bar has Select All and no Done, and Escape is left to the dialog, whose answer ends the choosing. Its filter only finds rows: what it hides stays checked, and the dialog says how many of the checked it hides, since its answer takes them too; a list's selection, which acts at once, drops what goes out of sight.

### Drops and cut and paste

What is dragged is what menus act on, object references ([Menus come from commands](#menus-come-from-commands)), and every place that takes a drop is the kit's drop target (`useDropTarget`), so a drop looks and reads the same wherever it lands.

- A target names the kinds of objects it takes (and whether it takes files of the computer) and says, for what is dragged over it, what releasing does in one line ("Insert its path", "Copy to gpu-server:~/data") or why it does nothing (view only, another machine's folder). The line shows by the pointer and is read to assistive technology as it changes; a drag of other kinds passes the target by unmarked. A refusal is drawn rather than silent: a drop that does nothing without saying why looks broken.
- Pointer drags of the window's own chrome (panes, tabs, a panel onto the panes) draw the same line under their ghost ([04](04-layout-and-keyboard.md)).
- Rows of the kit's collections that stand for objects are dragged as them (the row, or the selection it is part of), with a pointer that hovers.
- The keyboard's way is the clipboard's: ⌘X (Ctrl+X) on rows puts their references on the system clipboard with what they name as text (a path, a hash), the rows show cut until pasted or until Escape, and ⌘V on a focused target does what their drop would; a paste of anything else is the target's. The system's clipboard rather than one of the page's, so text copied after a cut is what pastes, and another window pastes it too. A target that reads its own pastes (a field, a terminal) asks the same question first (`takePastedObjects`).
- The window's chrome takes no part in cut and paste: a panel or a tab is no object of a machine, and its keyboard ways are commands (Open in Pane, Move to New Window).

### Renaming in place

`InlineRename` is the one field that takes a label's place. A double click on the title's text renames (not with a modifier, which makes it two selection clicks); rows whose double click already means something (a file opens, a change opens its diff, a branch is checked out) keep it and rename with F2 or the row's menu.

### Panels

A panel's header (`PanelHeader`) is the same in the sidebar, the dock and a pane ([27](27-plugins.md#panels-small-large-content-as-panes)), drawn from what the panel's body tells it:

- Its first row is the title, the panel's own actions (which fold into "⋯" as it narrows), then a fixed group: New ("+"), Select, "⋯", Open in Pane (or Move to Sidebar) and Hide. The fixed group ends the row, so each of its buttons is at the same place from the right edge in every panel and as the row narrows.
- A second row holds the panel's tabs, each with its name: an icon alone does not say what a tab is. Tabs that do not fit go into "⋯", the wheel steps through them, and a tab may say more in its hint, never instead of its name. A panel whose tabs show a state of their own each, more of them as the user adds things, draws them as tiles in its body instead, a grid that adds rows rather than folding (AI usage's services and what each has left, [29](29-ai-usage.md#the-panel-shows-the-numbers)). In the selection mode the selection bar takes this row: Select All with its name, the count, the batch actions and Done; Select All is never a lone check box.
- A third row holds the panel's scope and its filter. The scope is the machine, workspace or repository the panel acts on, following the pane (in the sidebar the machine shown, as a pane that pane's) or pinned to one, each panel instance on its own. Rejected: every panel acting on the machine shown, which puts a panel opened beside another machine's terminals on the wrong machine. A scope that only one group of a panel depends on is in that group's head instead, so the panel's other groups do not seem to follow it (the Port Forwards panel's Listening, [32](32-browser-and-ports.md#two-groups-what-is-forwarded-and-what-one-machine-listens-on)).
- Tabs that are independent of each other are views (`PanelViews`): any of them can leave the tabs for a section of its own, stacked above or below the tab area, as VS Code stacks the views of a view container, so two lists show at once (Git's History under its Changes). A tab dragged onto the panel's body and released on the upper or lower half of a part goes there; a section's header dragged onto the tab row is a tab again, the one shown. The menus do the same without a pointer: a tab's Show Separately Below, a section's Move Back to Tabs, Move Up and Move Down. The tab area keeps one view at least, so the header's first row always belongs to a tab shown.
- A section's header is one line: a chevron that folds the section to that line, its name and count, then the view's own actions, New and Select, folding into its "⋯" with the view's menu and the section's items. The panel's own actions and scope stay in the panel's header, since they act on what every view shows. Each view says its part of a header with `usePanelHeader` from a store of its own, so the same view draws the same buttons in the panel's header while it is the tab shown and in its section's header otherwise.
- While there are sections the tab row stands at the top of the tab area, under the panel's scope row, rather than in the header's second row: a section above the tab area would otherwise come between the tabs and what they show. Rejected: sections only below the tab area, which leaves no place for a view to go above the one shown.
- The arrangement, the parts' shares of the height (dragged on the bars between them; a double click shares it evenly) and the folded sections are kept per panel in this browser (`panelViews`, `panelViewState`), the same wherever the panel is drawn (the sidebar, the dock, a pane); views a panel no longer has are dropped. Each part keeps a least height and scrolls what it holds itself.
- In the dock, while two or more panels are at the bottom, tabs naming them take the first row's title's place, drawn as the second row's tabs are ([04](04-layout-and-keyboard.md#the-rail-and-the-dock)); the fixed group keeps its place.
- Every panel lays out at the right sidebar's least width, 260 px, the one width all its panels share ([04](04-layout-and-keyboard.md#the-rail-and-the-dock)): what does not fit folds into a "⋯" or takes a line of its own, never past the edge.

### Panes

A pane's header is its only row of controls: its state, title and source, the content's actions, then the pane's own (split, maximize, "⋯", close). Rejected: rows of the content's own under the header, which repeat the title and wrap or clip as the pane narrows. A second row is only for the content's own control (a browser's address, [32](32-browser-and-ports.md)); a notice (a conflict, the machine offline) is a `NoticeBar` under the header.

- A pane's body holds what its actions act on (an editor's text, a PDF's page) but is drawn apart from its header, so it says its state and actions through the store its pane gives it (`usePaneHeader`), each action with its priority against the pane's own. A body under no single header (each side of a binary Git diff) draws the same items on a line of its own. A panel shown as a pane has the one row too: its actions and the pane's fold together ([27](27-plugins.md#panels-small-large-content-as-panes)).
- A terminal's plugin buttons fold by how much they are used, the least first: VS Code's three (each has its key and menu item), Continue in Chat (a hand-off made once), dictation, the agent's preview (how its transcript is read while it runs), the program windows last (where a window opened is found). None is pinned, so a pane too narrow folds them all.

### Feedback

- Every action shows that it runs and what came of it; a failure is a toast of the `error` kind with the reason translated from the hub's code, and no copy fails silently (`copyWithFeedback`).
- An action that cannot change the result says so instead of pretending to work (the AI usage of an application that is not open, [29](29-ai-usage.md)).
- A menu button never does nothing: an empty menu shows a disabled "Nothing available".
- An empty state's button names the next step. One line under a header tells of a conflict, a machine offline or an agent at work (`NoticeBar`), with its actions.
- Toasts and requests (an agent asking for approval, a variable asked for) are in one notification area per window, at the bottom right, the requests above the toasts. A toast's time stops while the pointer or the keyboard is in the area, so an Undo does not leave while the user reaches for it. A request is answered only by its buttons: Escape gives the keyboard back and leaves it waiting, since a key pressed to leave the card would otherwise refuse what an agent waits for.
- A request asked in a record (what an agent asks in a chat's transcript, [37](37-agent-chats.md)) is the same card in the record's flow: it stays there once answered and says how in place of its answers, has no shadow and no entrance (a windowed list mounts it again as it scrolls), and is no Tab stop of its own. Its answers are in one order everywhere, the refusal first and the grant last.
- What the notification area said and is gone can be found again in the window's notification history, behind the status bar's bell, which counts what went without the user (a toast whose time ran out, a request answered elsewhere). An entry keeps its action while it can be taken; an Undo's follows the undo history, so one whose offer ended says why it is no longer possible. The history is a popover, not a panel or the dock: it is looked at for a moment (the failure missed, the Undo still possible) and left, not worked beside the panes. It opens where the toasts are, which give way to it meanwhile. The desktop app's system notifications are not copied into it: the system keeps its own, and the attention inbox lists what agents wait for ([07](07-agent-native-workflow.md)). The Mobile PWA shows no toasts and keeps no history: what it reports stays on its pages until handled ([53](53-mobile-pwa.md)).
- A long task (a transfer, a machine's deploy) is registered by what runs it, whether or not anything shows it, and is drawn where it was started with its progress, speed, time left, Cancel and Move to Background (`TaskProgress`, [06](06-quick-look-and-files.md#transfers-in-the-status-bar)). A status item sums only the tasks of the list its press opens, so a press never opens a list without what it counted.

### Guards

Which guard an action gets follows from what it costs, not from where it is drawn:

1. **The app can put it back → it runs at once, and a toast offers Undo.** No dialog: closing a pane, tab or workspace, archiving, moving to the trash, resetting a setting. Every such Undo is an entry of the window's undo history too, which Undo (⌘Z) and Undo History… take back while the offer stands ([04](04-layout-and-keyboard.md#closing-and-undo)).
2. **Started with the pointer, and it ends several things or a running program at once → hold to confirm** (`HoldButton`, a menu item's hold). The control says what ends before it is held and does nothing on a plain click but say how. The same action from a key binding, the command palette, Enter on the menu item or a click no press came before (a screen reader's) asks in a dialog instead, so a keyboard user is never stuck and never ends things with one key. Where an Undo exists as well, it stays.
3. **It cannot be undone, or agents at work would end → a dialog** (`confirmDialog` with `danger`) that names the count and what is lost, with the keyboard on Cancel. This tier wins over the second, since a hold says too little about a lost turn. Deleting permanently, force pushing, removing models, signing out and revoking belong here whatever started them.

Rules that go with them:

- A guard counts what ends before it asks (`web/src/actions/context.ts`); an action that ends nothing has no guard beyond its Undo. When closing a single pane or tab asks is in [04](04-layout-and-keyboard.md#closing-and-undo).
- What a dialog asked about is read again after it answers: another client may have changed it meanwhile.
- A question about what Undo takes back, or about what is harmless to repeat, offers **Don't ask again** (`confirmOrStopAsking`): it turns off the setting that asks, and the toast that says so opens that setting's row. The third tier's questions never offer it: nothing a setting turns off may decide whether a lost turn or what cannot be undone is asked about.
- Cancel is never styled as dangerous, and a hold is never the only way.
- A question about security stays a dialog (an ssh host key never seen, a device's claim to pair), and its keyboard starts on Cancel or on what is to be compared, never on the answer that trusts or lets in, so Enter alone decides nothing ([SECURITY.md](../../SECURITY.md)).

### On touch screens

Each component has a form for a finger, which has no hover:

- A row's menu: a long press or the row's "⋯" opens it, on a phone as a sheet from the screen's foot ([Menus come from commands](#menus-come-from-commands)).
- A control's hint: a long press shows it; a content hint never shows.
- A hover card: a tap on a trigger without an action of its own opens and closes it. A long press was rejected, since rows keep it for their menus.
- Wheel stepping: a tap opens the options.
- The selection mode: Select in the row's sheet ([53](53-mobile-pwa.md#selecting-rows)).
- A drag of rows: none, since a long press is the row's menu.
- A hold to confirm: on an explicit button, never on a row.
- Sizes: icon buttons, rows and fields take a finger's size from the touch root and the place they are in ([53](53-mobile-pwa.md#visual-design)).

### Words

Words are shared by meaning: a vocabulary's values (`vocab.chat.mode.*`), and a family's label with the member's name filled in (`settings.chat.permissionMode.$agent`). Terms: a *provider* is an entry of Settings › AI Providers; a *coding agent* is one signed in on the machines; a *purpose* is what a feature asks a model for; the local engine is *local models*.

### The Cloud Portal

The Cloud's account and administration portal (`cloud/web`) is the same product as the desktop app and the phone, so it draws with the web UI's tokens, controls and kit: a look of its own drifts from the app's (greys, sizes and fonts copied once, then left behind). It has one set of pages and components, in two layouts:

- **Wide: the desktop app's settings page.** The places grouped at the left; lists as the kit's `Table`, sorted by their headers; a row's main command shown under the pointer and all of them in its menu (a right click, Shift+F10, its "⋯"); centered dialogs; `/` to the list's filter; forms two fields to a row.
- **Narrow: the phone's.** A home list of the same groups, entered a level at a time; rows of two lines (the name, then its state and what it is); a tap, a long press or the "⋯" opens the kit's `MenuSheet`; dialogs are sheets from the screen's foot. The phone's conventions stay on narrow screens: a sheet on a wide window, or rows of two lines where a table fits, were rejected.
- **The layout follows the width, the sizes the pointer.** Narrow is up to the width the desktop app goes narrow at. A mouse gets the portal's own root, larger than the desktop app's because a browser page has no UI font size setting ([24](24-design-tokens.md)); a coarse pointer gets the touch root, whose fields iOS does not zoom into, and the touch rows and controls in either layout, so an iPad held sideways is wide at a finger's size. Choosing the layout by the pointer was rejected: a tablet's 1024 px would get a phone's list, a narrow window with a mouse five columns that do not fit.
- **The same commands.** A row's commands are one list (`cloud/web/src/lib/commands.tsx`) that the wide layout shows as the kit's menu and the narrow one as its sheet, with the same words, reasons and guards; what cannot act (the session in use, the administrator's own account) says why in both.
- **Guards as everywhere.** What the user switches back with the same control (publishing a Hub, an account's role, enabling it) runs at once; revoking a session or a device, disabling an account, resetting its two-factor authentication and deleting it ask first.
- **A page per section.** Each section of the account is a page of its own (`/settings/<section>`), which the narrow home enters and the wide navigation lists; a link with `?tab=` opens the page it names.
- **Shared, not copied.** The portal loads the web UI's stylesheets but never its page base (`web/src/styles/base.css`, which keeps a page from scrolling), and imports the renderer's shared modules but no desktop-only code, nothing of the phone and of the hub only its brand. The theme (System, Light, Dark) and the language (Auto first) are kept in the browser, and only the kit's own small message bundle is loaded for the language shown.

## Invariants

- Only `web/src/ui` imports React Aria; no DOM element has a native `title` attribute or imperative DOM `.title =` / `.setAttribute('title', ...)` assignment; no icon button, menu (`role="menu"`) or wrapping row (`flex-wrap`) is drawn outside the kit, `ui-flow` being the one rule that wraps. `web/scripts/kitRules.mjs` (run by `scripts/check.sh`) checks them in the web UI, the Mobile PWA and the Cloud Portal; its allowlists in `spec/allowlists/` are empty and stay so.
- A component imports the stylesheet that styles it; no class lacks its stylesheet, no kit class or native `<select>` is used outside the kit, and no plugin's class prefix outside its plugin (`web/src/__tests__/cssOwnership.test.ts`, its allowlists empty).
- No font size or radius is a literal outside the token files, and the Mobile PWA's and the Cloud Portal's stylesheets have no color, shadow or backdrop filter of their own (`backend/scripts/css-tokens.ts --check`).
- No stylesheet or inline style names a z-index above 10 of its own: whatever floats takes its layer's variable and registers with the overlay stack (`web/src/__tests__/layers.test.ts`). An overlay drawn outside the stack is not marked as a float, and a native view covers it.
- What the kit's index reaches at run time never includes the desktop UI's hub client, store or full message catalog (`web/src/__tests__/kitImports.test.ts`): the Mobile PWA and the Cloud Portal bundle it.
- Every disabled item of the core's menus says why; only a menu's own "Nothing available" does not (`web/src/__tests__/menuParity.test.ts`).
- A growing setting is never segmented: the hub refuses such a definition, and `backend/hosts/bun/registry.test.ts` names the settings that must grow.
- An Undo is offered through `undoToast` or a closing's own toast (`web/src/workbench/closedPanes.ts`), which enter it in the undo history; an Undo action put on a toast any other way is missing from the history and from ⌘Z.
- No React Aria press or keyboard hook is put on a terminal pane; its keys are Ghostty's, held by the rows of `web/src/__tests__/testdata/vt-keys.json`.
- The Cloud Portal imports the renderer's shared modules only, never `web/src/styles/base.css`, and of the hub only its brand (`scripts/check.sh`); its components style nothing inline (`cloud/web/src/__tests__/stylesheets.test.ts`).
