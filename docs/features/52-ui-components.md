# 52 · UI components and interaction rules

Every page and plugin of the web UI, and the Mobile PWA, draws with one kit (`web/src/ui`) and follows one set of interaction rules, so the same thing looks and behaves the same everywhere. This document holds the rules a contributor must follow; each component's behavior is in its code.

## Context

Vite splits CSS by chunk, so a plugin's stylesheet loads with the plugin's chunk: a component another page renders before that chunk loads (a plugin's part of the settings) is unstyled unless it imports its styles itself. Left to each feature, the same fact (a machine offline, an application not open) would be grey in one place, a warning in another and an error in a third; settings of the same meaning would get different controls and words; and an action that ends things would ask, or not, depending on where it is drawn.

## Decisions

### Draw with the kit

- Every control, state, list row, dialog and empty, loading or failed state comes from the kit (`web/src/ui/index.ts`); a feature draws no badge, spinner, switch or native `<select>` of its own. A component library (Radix, MUI) was rejected: its look and dependencies would have to be fitted to the tokens and the desktop app, while the kit is small and drawn by the tokens.
- The kit's styles are global (`web/src/ui/ui.css`, imported by `styles.css`), so a kit component never depends on a chunk.
- The kit depends on no store and no feature (it shows toasts through the sink a page registers, `setToastSink`), so every part of the UI, and the Mobile PWA, imports it without an import cycle.
- The Mobile PWA draws with the same kit, sized for a finger, with no color of its own ([53](53-mobile-pwa.md#visual-design)).

### Styles belong to their components

A component imports the stylesheet that styles it (its plugin's own `*.css`, or the kit's global one), so it is styled wherever it renders. `web/src/__tests__/cssOwnership.test.ts` enforces this over the import graph, and also refuses classes no stylesheet defines, plugin CSS prefixes referenced outside their owning plugin, and the kit's classes or a native `<select>` outside the kit; its shrink-only baselines (`spec/allowlists/css-unstyled-classes.json`, `spec/allowlists/css-kit-classes.json`, `spec/allowlists/plugin-core-css.json`) are empty and stay so. Hooks for tests are data attributes, not classes. Rejected: CSS modules or CSS-in-JS, which would change every component at once; a lint rule, which would need the import graph and the stylesheets the test already reads.

### Sizes come from the tokens

Font sizes and corner radii are the tokens' ([24](24-design-tokens.md)), so the whole chrome scales together; `backend/scripts/css-tokens.ts --check` (in `make check`) fails on a literal one outside the token files, and in `mobile/src` also on a color, shadow or backdrop filter of the stylesheet's own.

### What a state means

A feature maps its states to the kit's `Status` (`web/src/ui/status.ts`), which gives each its tone; it never picks a color itself (a paired hub's `disconnected` is `offline`, `revoked` is `attention`). Not running, not reachable, a source not open and turned off are facts the user expected, drawn neutral; only what waits for the user (`attention`) and what failed (`error`) are problems (`isProblem`). So an offline machine or a closed application shows its last values with when they were read, not a warning.

### Choosing a control

- A boolean that applies at once is a `Switch`; a check box only in forms submitted together and in lists of several choices.
- An enum is `Segmented` up to three values, else `Select`, unless its definition names a `control`. Settings that share a vocabulary (`vocab`) share their control and their words, so the same permission modes have one name for every agent; choosing by the number of values alone was rejected, since settings of the same meaning would differ with their number of options.
- A machine's scope shows the same control as the user's, a value the machine does not set drawn as inherited.

### Words

Words are shared by meaning: a vocabulary's values (`vocab.chat.mode.*`), and a family's label with the member's name filled in (`settings.chat.permissionMode.$agent`). Terms: a *provider* is an entry of Settings › AI Providers; a *coding agent* is one signed in on the machines; a *purpose* is what a feature asks a model for; the local engine is *local models*.

### Selection

Rows of a list are selected together the same way everywhere, on one model and hook (`web/src/ui/selection.ts`, `useSelection`, whose header states the rules); a list opts in (`List multiselectable`, a row's `picked` and `onPick`).

- A plain click does what the row does and ends the selection; ⌘ (Ctrl on Windows and Linux) adds or removes a row; Shift takes a range in the order drawn. A click with a modifier only selects, opens nothing, and moves the keyboard to the list, so Escape, ⌘/Ctrl+A and Delete act on the selection and never reach a terminal.
- Nothing acts on a row out of sight: a row removed, or hidden by a filter or a fold, leaves the selection (`prune`).
- A right click on a row of the selection acts on all of it, each item counting only the rows it applies to; on any other row it is that row's menu.
- An action on several rows asks at most once before (one `confirmDialog` that says how many, names them and what is lost, when it cannot be undone) and says the outcome once after; what can be taken back runs at once and offers it in the toast. `runBatch` runs one call per row for endpoints that take one id, a failure of one not stopping the others.
- Each list has its own selection; the sidebar's machines and workspaces and the tab bar share one (`web/src/state/multiSelect.ts`, [04](04-layout-and-keyboard.md)). The sidebar's workspaces are one list across the machines unfolded there: closing and muting act on them all, one question and one Undo for all machines, while a drag moves a block only of one machine's, since each machine orders its own. On touch screens a list selects in a mode started from a row's sheet ([53](53-mobile-pwa.md#selecting-rows)).

### Renaming in place

`InlineRename` is the one field that takes a label's place. A double click on the title's text renames (not with a modifier, which makes it two selection clicks); rows whose double click already means something (a file opens, a change opens its diff, a branch is checked out) keep it and rename with F2 or the row's menu.

### Panels

Every panel of the right sidebar has one header row: its title, its actions (`PanelDef.actions`, or the body's `PanelActions` drawn into the same place), then Open in Pane and Hide ([27](27-plugins.md)). Below it, content only.

### Feedback

- Every action shows that it runs and what came of it; a failure is a toast of the `error` kind with the reason translated from the hub's code, and no copy fails silently (`copyWithFeedback`).
- An action that cannot change the result says so instead of pretending to work (the AI usage of an application that is not open, [29](29-ai-usage.md)).
- A menu button never does nothing: an empty menu shows a disabled "Nothing available".
- A toast's time stops while the pointer or the keyboard is on the toasts, so an Undo does not leave while the user reaches for it.

### Guards

Which guard an action gets follows from what it costs, not from where it is drawn:

1. **The app can put it back → it runs at once, and a toast offers Undo** (`undoToast`; closed panes, tabs and workspaces each get their own toast). No dialog: closing one pane, tab or workspace, archiving, moving to the trash, resetting a setting.
2. **Started with the pointer, and it ends several things or a running program at once → hold to confirm** (`HoldButton`, `MenuItem.hold`). The control says what ends before it is held and does nothing on a plain click but say how. The same action from a key binding, the command palette or Enter on the menu item asks in a `confirmDialog` instead, so a keyboard user is never stuck and never ends things with one key. Where an Undo exists as well, it stays.
3. **It cannot be undone, or agents at work would end → a `confirmDialog`** that names the count and what is lost, with `danger: true`, which puts the keyboard on Cancel. This tier wins over the second, since a hold says too little about a lost turn. Deleting permanently, force pushing, removing models, signing out and revoking belong here whatever started them.

Rules that go with them:

- A guard counts what ends before it asks (`closeCount`, `confirmBulkClose` and `holdFor` of `web/src/actions/context.ts`); an action that ends nothing has no guard beyond its Undo.
- A single close asks only when an agent in it is at work; a program in front of a shell does not ask (Undo Close brings it back, still running) but is counted in a bulk close.
- What a dialog asked about is read again after it answers: another client may have changed it meanwhile.
- A question about what Undo takes back, or what is harmless to repeat, offers **Don't ask again** (`confirmOrStopAsking` of `web/src/askAgain.ts`): it turns off the setting that asks, and the toast that says so opens that setting's row. The third tier's questions never offer it: nothing a setting can turn off may decide whether a lost turn or what cannot be undone is asked about.
- Cancel is never styled as dangerous, and a hold is never the only way.
- On touch screens a hold goes on an explicit button, never on a row: rows keep the long press for their menus.
