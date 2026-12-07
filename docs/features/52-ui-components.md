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
- every action says what it is doing and what came of it; what cannot be undone asks first and says what is lost;
- a component is styled wherever it renders, and a check keeps it so.

Non-goals: a general design system for other products; theming beyond the tokens.

## Design

### The kit (`web/src/ui`)

`web/src/ui/index.ts` exports the components; their styles are in `web/src/ui/ui.css`, imported by the global `styles.css`, so they never depend on a chunk. The kit depends only on `i18n`, `dialogClose` and the Picker, so every part of the UI can use it without an import cycle. The Mobile PWA draws with the same kit, `controls.css` and `dialogs.css` ([53](53-mobile-pwa.md#visual-design)), importing each component's module directly and the web UI's messages before it renders; its stylesheets size the kit for a finger (touch rows, bars and controls) and show its dialogs as sheets at the screen's foot, and define no color of their own.

- **Controls**: `Switch` (a setting or option that applies at once: `role="switch"`; a check box only in forms submitted together and in lists of several choices), `Segmented` (two or three choices side by side, `role="radiogroup"`), `Select` (a choice of more, the Picker's list with descriptions), `Tabs`/`TabPanel` (`role="tablist"` with arrow keys).
- **States**: `Badge` (a tone), `StatusBadge` and `StatusDot` (a `Status`), `Spinner` (the one animation, `.spin`), `EmptyState`, `LoadingState`, `ErrorState` (with a retry).
- **Layout**: `Card`, `List`/`ListRow` (a row that opens what it stands for, `onOpen`, is one button for its icon, title and meta, its actions beside it; `hoverActions` shows them under the pointer and on keyboard focus, always on touch screens; `editor` takes the title's place while renaming; `List flush` is a panel's list, rows without frames), `PanelActions` (a panel body's actions, drawn in the panel's header), `Section` (one heading level for a page's parts), `Dialog` (the frame every modal uses: over the whole window as a portal, a form with `onSubmit`, cancelled by Escape outside an input method's composition, a press on the backdrop unless it closed a list open over the dialog, and Close; the keyboard goes back where it was).
- **Actions**: `useAsyncAction` (busy while it runs, no second start, its outcome kept), `RefreshButton` (spins, then says "Updated just now" or why it failed; a source that cannot change says so instead of spinning) and `CopyButton` (copies, then shows a check, with its name and "Copied" when `withText`).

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

- An action shows that it runs (a spinner, the button disabled) and what came of it (a short "Saved", "Updated just now", or the reason it failed, translated from the hub's code).
- What cannot be undone or costs something to redo asks first, in a `confirmDialog` that names what is affected and what happens: removing a provider or a key, a paired hub, a user or a grant, clearing caches and dictation habits, stopping a chat host with chats, removing unknown settings, making a machine use the user's settings again.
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

- `web/src/__tests__/ui.test.tsx`: the kit's components, their roles, keys and feedback; a list row's open button and actions, the copy button, the dialog's portal, form and cancelling, a panel's actions in its header in the sidebar and as a pane.
- `backend/scripts/css-tokens.test.ts`: literal font sizes and radii found with their lines, tokens, keywords and shapes passed, the repository's stylesheets clean.
- `web/src/__tests__/cssOwnership.test.ts`: styles loaded where components render, unstyled classes, the kit's classes outside the kit.
- `web/src/__tests__/settingsTab.test.ts`, `chatSettings.test.tsx`, `machineDiff.test.tsx`, `aiProviders.test.tsx`, `aiFeatures.test.tsx`, `access.test.tsx`: the rows, requirements, inheritance, confirmations and feedback in their pages.
