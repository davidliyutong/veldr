# 52 · UI components and interaction rules

## Context

Every feature and plugin draws badges, spinners, toolbars, dialogs and controls. With nothing shared but CSS class names and the design tokens ([24](24-design-tokens.md)), each would draw them its own way, and the same thing would look and behave differently from page to page:

- A plugin's stylesheet loads with the plugin's chunk (Vite splits CSS by chunk): a component another page renders before that chunk loads (a plugin's part of the settings) has no styles unless it imports them itself.
- A control chosen from the shape of the data (an enum of up to four values as buttons, more as a list) would give settings of the same meaning different controls, and a machine's scope a table of controls of its own.
- Words kept per setting key would diverge for the same meaning: the same permission modes would get a name per agent.
- A feature left to decide what "offline" or "not running" means would draw the same fact grey in one place, as a warning in another and as an error in a third, and an action that cannot change anything (refreshing a source that is not open) would give no answer.

## Goals / non-goals

Goals:

- one component for each need (a switch, a choice, a status, a list row, a dialog, an empty or failed state), used by the core and every plugin;
- one meaning per state, drawn the same everywhere;
- every action says what it is doing and what came of it; what can be put back offers Undo, what ends several things at once is held, and what cannot be undone asks first and says what is lost ([guards](#guards));
- a component is styled wherever it renders, and a check keeps it so.

Non-goals: a general design system for other products; theming beyond the tokens.

## Design

### The kit (`web/src/ui`)

`web/src/ui/index.ts` exports the components; their styles are in `web/src/ui/ui.css`, imported by the global `styles.css`, so they never depend on a chunk. The kit depends only on `i18n`, `dialogClose`, the Picker and the leaves `keys.ts` and `ime.ts` (the platform's modifier, an input method's keys), so every part of the UI can use it without an import cycle. The Mobile PWA draws with the same kit, `controls.css` and `dialogs.css` ([53](53-mobile-pwa.md#visual-design)), importing each component's module directly and the web UI's messages before it renders; its stylesheets size the kit for a finger (touch rows, bars and controls) and show its dialogs as sheets at the screen's foot, and define no color of their own.

- **Controls**: `Switch` (a setting or option that applies at once: `role="switch"`; a check box only in forms submitted together and in lists of several choices), `Segmented` (two or three choices side by side, `role="radiogroup"`), `Select` (a choice of more, the Picker's list with descriptions), `Tabs`/`TabPanel` (`role="tablist"` with arrow keys).
- **States**: `Badge` (a tone), `StatusBadge` and `StatusDot` (a `Status`), `Spinner` (the one animation, `.spin`), `EmptyState`, `LoadingState`, `ErrorState` (with a retry).
- **Layout**: `Card`, `List`/`ListRow` (a row that opens what it stands for, `onOpen`, is one button for its icon, title and meta, its actions beside it; `hoverActions` shows them under the pointer and on keyboard focus, always on touch screens; `editor` takes the title's place while renaming; `List flush` is a panel's list, rows without frames; rows selected together are opt-in, [below](#selection)), `PanelActions` (a panel body's actions, drawn in the panel's header), `Section` (one heading level for a page's parts), `Dialog` (the frame every modal uses: over the whole window as a portal, a form with `onSubmit`, cancelled by Escape outside an input method's composition, a press on the backdrop unless it closed a list open over the dialog, and Close; the keyboard goes back where it was).
- **Actions**: `useAsyncAction` (busy while it runs, no second start, its outcome kept), `RefreshButton` (spins, then says "Updated just now" or why it failed; a source that cannot change says so instead of spinning) and `CopyButton` (copies, then shows a check, with its name and "Copied" when `withText`).
- **Guards** ([the rules](#guards)):
  - `HoldButton({hint, ms = 700, onConfirm, onFallback, danger})` acts only when held: it fills while the pointer, Space or Enter is held and acts when full; let go early it does nothing and shows `hint` ("Hold to close 7 tabs"); a click that no press came before (assistive technology) calls `onFallback`, where the caller asks in a dialog.
  - `MenuItem.hold` (`web/src/contextMenu.ts`, drawn by `components/ContextMenu.tsx`) is the same for a menu item: its text says what ends ("Ends 3 terminals."), shown under the label with "Hold" beside it; the item fills while held and runs when full, a plain click says "Keep holding", and Enter or Space ask in a `confirmDialog` that carries the same text with the keyboard on Cancel.
  - `undoToast(msg, undo, {ttl, label})` says what was done with Undo, and says so when the undo failed.
  - `copyWithFeedback(text, {done})` copies and says "Copied", or that it could not; menus' copy items use it, so no copy fails silently.
  - `showToast(msg, kind)` is a plain toast. The kit shows toasts through what the page registers (`setToastSink`; the web UI's store does), so it depends on no store, and a page that registers nothing shows none.
- **State memory**: `usePersistentState(key, def, {backing, scope})` (`web/src/lib/persistentState.ts`, exported by the kit) is `useState` kept in this browser (`backing: 'local'`, the default) or this window (`'session'`), one value per `scope` (a machine's id, a repository): a fold, a filter, a tab or a mode chosen comes back when the view is shown again. Stores outside React read and write the same storage with `readPersistent` and `writePersistent`, bounding what they keep: the file explorer's expanded folders per root, the New Workspace dialog's folders per machine, the window's closed tabs ([04](04-layout-and-keyboard.md)).

### Selection

Rows of a list are selected together the same way everywhere, on one model (`web/src/ui/selection.ts`, a pure reducer over the ids of the rows shown, in their order) and one hook (`useSelection`). Each list has its own selection; the sidebar's machines and workspaces and the tab bar share one of theirs (`web/src/state/multiSelect.ts`, [04](04-layout-and-keyboard.md)).

- **Clicks.** A plain click does what the row does (opens it, shows it) and ends the selection. With ⌘ (Ctrl on Windows and Linux; the other platform's modifier is not it) a click adds or removes the row; with Shift it takes the rows from the last one clicked, in the order drawn (after filters, folds and sorting); with both it adds that range. A click with a modifier only selects: it opens nothing.
- **The keyboard follows.** A click that selects moves the keyboard to the list, so Escape, ⌘/Ctrl+A and Delete act on the selection and never reach what had the keyboard before (a terminal).
- **Only rows shown.** A row removed, or hidden by a filter or a fold, leaves the selection (`prune`): no action reaches a row out of sight.
- **Menus.** A right click on a row of a selection of several acts on all of it (`targetsOf`), and its items say how many they act on, counting only the rows an item applies to ("Close 2 Chats" of three selected, one closed already); on any other row it is that row's menu, and the selection becomes that row.
- **Clearing.** Escape, a click on the list's empty space, and a press outside the list (not in its menu, a dialog over it, or its `SelectionBar`) clear it; a list whose controls sit apart from its rows keeps it on presses outside (`keepOutside`: the vault's variables, with their filter). Escape undoes one thing at a time where a list has more to undo (the file explorer: what was copied or cut, then the filter, then the selection), and a list with nothing selected leaves Escape to the page.
- **Keys.** ⌘/Ctrl+A takes every row shown, Shift+↑ ↓ extends, Ctrl+Space toggles the keyboard's row, Delete (⌘⌫ on macOS) is the list's removal on the rows selected, F2 renames the keyboard's row.
- **`ListRow` and `List`** carry it when asked: `List multiselectable` is a `listbox`, a row with `picked` an `option` with `aria-selected` and the class `picked`, and `onPick` sees a row's click before `onOpen`. Without these props a row and a list are what they were (the Mobile PWA's lists pass them only while they select).
- **`SelectionBar`**: how many rows are selected, the actions on them, Clear; optionally a box that selects every row shown.
- **`runBatch`** runs one call per row for endpoints that take one id: a few at a time, a failure of one not stopping the others, the results in the rows' order, stopping early at a failure every other call would repeat (a session that ended). The caller asks at most once before and says the outcome once after: what cannot be undone asks in one `confirmDialog` that says how many and names them and what is lost; what can be taken back runs at once and offers it in the toast (archived chats: **Restore All**).
- **Touch** (the Mobile PWA, [53](53-mobile-pwa.md#selecting-rows)): no modifier keys and no band; a list selects in a mode started from a row's sheet (Select), a tap or a hold checking a row and opening nothing, its bar counting them with Select all and Cancel, the actions at its foot counting the rows each applies to, guarded as [below](#guards) and run with `runBatch`.
- **A band** (`useMarquee`, `Marquee`): dragging from a list's empty space selects the rows the band covers, after 4 px, scrolling the list near its edges; with Shift or ⌘/Ctrl held as it begins it adds to the selection, and Escape puts the selection back. Rows keep their own presses (a click, a drag of the row). A windowed list answers what a band covers from its row heights, a list drawn whole from its elements (`bandRows`).

### Renaming in place

`InlineRename` is the one field that takes a label's place: every character selected at the start (a file's name without its extension), Enter or leaving the field saves, Escape cancels, an input method's Enter and Escape are its own, and the field's presses and keys do not reach the row. An emptied name is the automatic name again where there is one (a tab, a workspace) and a cancel elsewhere; a name the caller refuses (`validate`) or a save that fails (`commit`) keeps the field open with the reason beside it.

- A double click on the **title's text** renames (`renameClick`: not with ⌘, Ctrl or Shift, which make it two selection clicks; not for a viewer). Where a click on the row opens it, the first click of the double click has opened it, which changes nothing a second time.
- Rows whose double click already means something keep it and rename by key or menu: files open (Enter on macOS, F2 elsewhere), a change opens its diff, a branch is checked out.
- F2 renames in every list that has a selection; the row's menu has Rename.

### Panels

Every panel of the right sidebar has one header row: its title, its actions, then Open in Pane and Hide; as a pane, the pane's header carries them ([27](27-plugins.md)). A panel declares the actions that need only its plugin's state as `PanelDef.actions`; its body draws those that act on what it holds with the kit's `PanelActions`, into the same place; actions that do not fit beside the title wrap below it. Below the header a panel shows content only: its lists in `List flush`, its tabs as `Tabs` in the header, its empty, loading and failed states as the kit's states.

### What a state means (`web/src/ui/status.ts`)

| Status | Tone | Meaning |
| --- | --- | --- |
| `running`, `ready` | success | doing, or ready to do, its work |
| `busy` | accent | working on something now |
| `stopped`, `offline`, `unavailable`, `off` | neutral | a fact the user expected: not running, not reachable, its source not open, turned off |
| `attention` | warning | waits for the user (a sign-in, an approval, a newer version) |
| `error` | danger | failed |

Only `attention` and `error` count as problems (`isProblem`): an offline machine or a closed application is not one, and its last values are shown with when they were read. A feature maps its own states to these (a paired hub's `disconnected` is `offline`, `revoked` is `attention`).

### Choosing a control

- A boolean that applies at once is a `Switch`.
- An enum is `Segmented` with up to three values, otherwise `Select`, unless its definition says (`control`); settings that share a vocabulary (`vocab`) share their control and their words.
- A machine's scope shows the same control as the user's; a value the machine does not set is drawn as inherited ("From User settings") and a set one offers "Use the User setting".

### Actions and confirmations

- An action shows that it runs (a spinner, the button disabled) and what came of it (a short "Saved", "Updated just now", or the reason it failed, translated from the hub's code). A failure is a toast of the `error` kind (an icon, `role="alert"`), never a plain one.
- What cannot be undone or costs something to redo asks first, in a `confirmDialog` that names what is affected and what happens: removing a provider or a key, a paired hub, a user or a grant, clearing caches and dictation habits, stopping a chat host with chats, removing unknown settings, making a machine use the user's settings again.
- A toast's time stops while the pointer or the keyboard is on the toasts (at most 30 s), and it has at least 2 s left afterwards, so an Undo does not leave while the user reaches for it; what ends with a toast (a closed pane's terminals) waits with it (`ToastAction.hold`).
- A menu button never does nothing: `openMenu` from a click with no items shows a disabled "Nothing available".

### Guards

Which guard an action gets follows from what it costs, not from where it is drawn. The three tiers, in this order:

1. **The app can put it back → it runs at once, and a toast offers Undo** (`undoToast`; for closed panes, tabs and workspaces the toast of `closedPanes.ts`, one per closing, each undoing its own). No dialog: closing one pane, tab or workspace, archiving, moving to the trash, resetting a setting, removing a launcher, clearing a list whose items can be listed again. The toast says for how long when that is not obvious.
2. **Started with the pointer, and ends several things or a running program at once → hold to confirm** (`HoldButton`, `MenuItem.hold`): Close Other Tabs, Close Tabs to the Right or Left, closing several tabs or workspaces, Close Other Workspaces, ending or restarting a terminal's program, stopping a working agent, cancelling every transfer. The control says what ends before it is held ("Ends 3 terminals."), fills while held, and does nothing on a plain click but say how. A hold replaces the dialog only for the pointer: the same action from a key binding, the command palette, or Enter on the menu item asks in a `confirmDialog` instead, so a keyboard user is never stuck and never ends things with one key. Where an Undo exists as well (closings), it stays.
3. **It cannot be undone, or agents at work would end → a `confirmDialog`** that names the count and what is lost ("This ends 3 terminals, 1 working agent. The agents' current work stops and does not resume."), `danger: true`, which puts the keyboard on Cancel, so Enter cancels. This tier wins over the second: a bulk close that would end a working agent asks even from the pointer, because a hold says too little about a lost turn. Deleting permanently, force pushing, removing models, signing out and revoking belong here whatever started them.

Rules that go with them:

- A guard counts before it asks: `closeCount` and `confirmBulkClose` of `web/src/actions/context.ts` count the terminals that end and, among them, the agents working or waiting for an answer and the programs running in front of a shell; `holdFor` gives a menu item its `hold` text, or none when nothing ends. An action that ends nothing (closing tabs of files) has no guard beyond its Undo.
- One pane, tab or workspace closes at once unless an agent in it is at work; a program in front of a shell does not ask for a single close (Undo Close brings it back, still running), and is named in the count of a bulk close.
- What a dialog asked about is read again after it answers: another client may have changed the tabs meanwhile.
- Cancel is never styled as dangerous, and a hold is never the only way.
- On touch screens a hold goes on an explicit button, never on a row: rows keep the long press for their menus.
- An action that cannot change the result does not pretend to: the AI usage of an application that is not open says so and offers what would help instead ([29](29-ai-usage.md)).

### Settings rows

`web/src/components/settings/SettingRow.tsx` draws every setting, in both scopes, from its definition and the metadata the hub sends with it ([13](13-settings-and-appearance.md#registry)): a requirement unmet greys the row out and says which setting and value it needs, with a link to it; an `effect` says when a change applies (new terminals, after reconnecting…); `advanced` settings are folded at the end of their page; a long description shows its first sentence with "More". Which file a page's settings are saved in is said once at the top of the page, a row naming it only when it differs.

### Styles belong to their components

A component imports the stylesheet that styles it (a plugin's own `*.css`, or the kit's global one). `web/src/__tests__/cssOwnership.test.ts`, a standard test, reads every module's imports (`web/scripts/imports.mjs`, shared with the import-cycle check) and checks that:

- every class a component names, which some stylesheet defines, is styled by a stylesheet that is loaded wherever the component renders (its own imports, the global styles, or the imports of every module that imports it); the few styled elsewhere on purpose are listed with the reason (`STYLED_ELSEWHERE_ON_PURPOSE`);
- a class that no stylesheet defines, in a namespace that has styles, is a mistake (`testdata/unstyled-classes.json` lists exceptions while a change is under way; it is empty, and must hold only what it names);
- outside the kit, the kit's own classes (`segmented`, `switch`, `spin`, `setting-check`) and native `<select>` appear only in the files listed in `testdata/kit-classes.json`, which is empty: the whole UI draws its controls with the kit.

Hooks for tests and code that are not styles are data attributes (`data-plugins-page`), not classes.

### Sizes come from the tokens

Font sizes and corner radii are the tokens' ([24](24-design-tokens.md)): `var(--fs-*)` and the radii `var(--radius-xs)`, `var(--radius-sm)`, `var(--radius)` and `var(--radius-lg)`, or a `calc()` of them. `backend/scripts/css-tokens.ts --check` (in `make check`) fails on a `font-size` or `border-*radius` with a literal length outside the token files (`tokens.css`, `styles/base.css`), in `web/src` and `mobile/src` alike; in `mobile/src` it also fails on a color (hexadecimal, color function or named color), a shadow or a backdrop filter of the stylesheet's own. Keywords, `0`, and the shapes of a circle (`50%`) and a pill (`999px`) are no sizes; `LITERAL_ALLOWLIST` names the few exceptions and why (a document's type scale in `em` in `markdown.css`; a monospace run a little smaller than the text around it in `conversation.css`).

### Words

Words are shared by meaning, in the core's dictionaries: a vocabulary's values (`vocab.chat.mode.*`, the permission modes every agent and the composer use), and a family's labels with the member's name filled in (`settings.chat.permissionMode.$agent`). The product's terms: a *provider* is an entry of Settings › AI Providers; a *coding agent* (Claude Code, Codex, Antigravity, Kimi Code, Grok) is one signed in on the machines; a *purpose* is what a feature asks a model for; the local engine is *local models*.

## Alternatives considered

| Option | Why not |
| --- | --- |
| Styles in CSS modules or CSS-in-JS | Would change every component at once; a global kit stylesheet and a check that each component imports its own styles fix the cause with the files as they are. |
| A component library (Radix, MUI) | Its look and its dependencies would have to be fitted to the tokens and the desktop app; the kit is small and drawn by the tokens. |
| Keeping the control chosen by the number of values | Settings of the same meaning would still differ with their number of options. |
| A lint rule instead of a test | The rule needs the import graph and the stylesheets; the test reads both with the same parser as the cycle check. |

## Failure modes

- **A component renders before its plugin's chunk** → it imports its own stylesheet; the ownership test fails before such a change merges.
- **A plugin adds its own badge or spinner** → the kit-classes baseline grows, which the test refuses.
- **A stylesheet sets a size of its own** (`font-size: 12.5px`) → `make check` names the file and line.
- **A panel's body draws its actions before its header is there** → `PanelActions` draws nothing until the header's slot exists, then puts them in it.
- **A hub of an earlier release sends no metadata** → the UI falls back to the registry's copy of it (`settingHints` in `spec/generated/registry.json`).

## Testing

- `web/src/__tests__/selection.test.tsx`: the selection's reducer and hook with `ListRow` (plain, ⌘/Ctrl and Shift clicks, the keyboard moving to the list, rows a filter hides, right clicks, clearing), `SelectionBar`, `runBatch`, `InlineRename` (saving, cancelling, input methods, refused names and failed saves) and the band.
- `web/src/__tests__/ui.test.tsx`: the kit's components, their roles, keys and feedback; a list row's open button and actions, the copy button, the dialog's portal, form and cancelling, a panel's actions in its header in the sidebar and as a pane.
- `web/src/__tests__/guards.test.tsx`: a hold that acts only when full (pointer and keys), the hint of one let go early, the fallback of a click that cannot be held; a held menu item, its text, its confirmation from the keyboard, the menu of a button with no items; the Undo toast and its failure; a copy that says how it went; state kept per scope and per backing; toasts that wait under the pointer, the longest wait, and what waited with a dismissed toast.
- `web/src/__tests__/undoClose.test.ts`, `closeGuards.test.ts`: a toast per closing, each undoing its own; the count of what a closing ends, when it asks and when a held item answers.
- `backend/scripts/css-tokens.test.ts`: literal font sizes and radii found with their lines, tokens, keywords and shapes passed, the repository's stylesheets clean.
- `web/src/__tests__/cssOwnership.test.ts`: styles loaded where components render, unstyled classes, the kit's classes outside the kit.
- `web/src/__tests__/settingsTab.test.ts`, `chatSettings.test.tsx`, `machineDiff.test.tsx`, `aiProviders.test.tsx`, `aiFeatures.test.tsx`, `access.test.tsx`: the rows, requirements, inheritance, confirmations and feedback in their pages.
