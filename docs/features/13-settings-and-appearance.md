# 13 · Settings, keybindings and appearance

One settings system and one keybinding system, kept by the hub in files edited like VS Code's, drawn by a settings UI generated from their definitions. Every setting with its scope and owner is in [reference](../reference.md#settings), the endpoints in [reference](../reference.md#http-and-websocket-endpoints), key syntax and default bindings in [reference](../reference.md#keyboard-shortcuts).

## Context

Several windows and clients show a hub's machines: the desktop app's windows, its shell's menus and title bar, and remote paired clients. Values kept only in a page's `localStorage` would differ per window and could not be read by the desktop shell. Per-user backend settings on a shared hub and theming terminal applications are non-goals.

## Decisions

### Registry

- Settings are defined in the hub (`backend/kernel/config/settings/define.ts`) as small typed records, and the settings UI is drawn from them. Rejected: JSON Schema, which would need a validator in every client plus sections, scopes and platforms on top.
- A definition says of itself what the UIs need to draw it alike (which settings it requires to matter, when a change applies, whether it is advanced, its vocabulary, the family it belongs to, a setting it may not exceed, whether its set of options grows), and a section its domain and order, so no page decides on its own and every setting looks alike ([52](52-ui-components.md)). The build's `spec/generated/registry.json` carries the same hints and placement for a hub of an earlier release that does not send them.
- A setting whose set of options grows (`growing`: a language, a font, a provider or model, a color theme, values that come from data) is chosen from a dropdown however few options it has today, so adding one never changes its control ([52](52-ui-components.md#choosing-a-control)).
- Every setting belongs to the UI half (`ui`: the user's own preferences, never per machine) or the backend half (`backend`: hub and machine behavior every client shares; every setting a machine can differ in). A window of a remote hub keeps its UI settings from the app's own hub, so preferences stay the user's and only the backend half is a contract across releases ([architecture](../architecture.md)).

### Files, scopes and precedence

- `settings.json` and `keybindings.json` lie in the data directory of the hub's namespace on its host; the desktop app and `veldr` without `--instance` share them, one running at a time ([39](39-nodes.md)).
- The file is JSONC: a change edits only its value and keeps the user's comments and layout. Unknown keys and invalid values are kept on rewrite, since another version may know them, and reported.
- While the file is not valid JSON, the defaults apply, every client is told, and changes are refused, so an edit in progress is never overwritten; a second look shortly after must agree, so a save caught half written changes nothing.
- The hub polls the file for hand edits. Rejected: a file watcher (`fs.watch`, chokidar), which loses a file replaced by a rename; polling suffices for hand edits.
- A definition's scope says whether a machine may have a value of its own; the user's value is the one every other machine follows. Precedence: command-line flag, then the machine's own value, then the user's, then the default; a flag locks its setting in the UI. Rejected: the file overriding flags, which would break service definitions and scripts that rely on them.
- A machine's own values belong to its id and move with it when its ssh target changes ([02](02-multi-machine-transport.md)); values of machines the hub does not have do nothing and are listed to clear.

### Keybindings

- Commands are registered in the hub with a context and default keys per platform (the desktop app on macOS, Windows and Linux), and the hub computes the effective bindings and conflicts, so clients only match keys. Rejected: clients working out the effective bindings, a second implementation of the rules. The choice of defaults is in [04](04-layout-and-keyboard.md#keybindings).
- The user's file has VS Code's shape: rules applied after the defaults on every platform, `"command": "-<id>"` removing one, conflicts reported rather than refused. Where a rule of the user's and another command's binding share a key and both apply, the user's runs: the hub puts it before the first binding of its key, and clients run the first that applies. Rejected: leaving it after the defaults, where a key the user chose for one command keeps running the default command it was taken from.
- The second press of a chord's first stroke goes to the terminal's key encoder (`ctrl+k ctrl+k` types `ctrl+k`). Rejected: sending the stroke as its control character, which works only for `ctrl` with a letter.
- Only a command that declares it (`gestures`: push-to-talk, [43](43-ai-assistant.md); Show Key Hints, [04](04-layout-and-keyboard.md#keybindings)) may be bound to a modifier gesture: a modifier held alone or tapped twice. The page's matcher never runs a gesture; the command's own code listens for it. A gesture bound to another command is refused.

### The settings tab

- Settings is a tab of the page's own, kept per window, not in the machine's layout document ([04](04-layout-and-keyboard.md)). Rejected: a modal dialog, too small for the settings as they grow and hiding the terminals a change applies to; the tab in the layout document, where every client of the machine would see it open, a viewer could not open it, and it would belong to one machine while settings are the hub's.
- Going between tabs, it is the bar's last tab while open, as a browser's last tab: Next and Previous Tab, Select Tab 9 and a sideways swipe reach it and leave it like any other (`web/src/commands.ts`, `web/src/swipe.ts`), so a tab bar is one row of places whichever tab is the page's own.
- The tab's head holds the search, the scope and the settings files. The search finds settings, pages, plugins and keys across every page, each result saying where it is. The scope is one selector: the user's values, which every machine follows, or one machine's own, from a searchable list since a hub may have many machines. Rejected: a User tab beside a machine dropdown, two controls for one choice. The settings files are in a "⋯": they are opened rarely, and named buttons would take the head's room from the search.
- A setting that a panel overrides for this window only (a local override, `web/src/localOverrides.ts`) says so on its row, with the value in effect, so the setting never looks ignored.
- The desktop shell follows only its built-in hub's UI half (`desktop/src/follow.ts`) for its menus' keys, theme, language, zoom and window material.

### Setting rows

- A row has its name and description on the left and its control on the right, as in VS Code and the system's settings; a control that needs the width (swatches, a font with its preview, a list, a table) has a line of its own below, and on a narrow page the control goes under the text rather than wrapping. Plugins' pages lay out what is not a setting the same way (`SettingItem`), so every page of the tab reads alike.
- A setting changed from its default has a dot after its name, and while pointed at a Reset to Default that runs at once with Undo; the navigation has the same dot on a page with changed settings. The row's menu holds what is done with one setting (reset it, set it for one machine only, copy its id or its JSON, show its line in the file). Rejected: a bar on the row's edge, which says "changed" to no screen reader and offers no way back.
- In a machine's scope a row the machine does not set says what it inherits, with Override on This Machine, and shows the user's value in the same control, drawn quieter; choosing a value makes it the machine's own, and its Reset gives the machine the user's value again. So the user sees in one place what the machine does and where it comes from.
- A control that cannot change (view only, fixed by a flag, the administrator's, waiting for another setting) says why in its hint ([52](52-ui-components.md#hints-and-why-a-control-cannot-act)), never only greyed out.
- The display language is a dropdown, since every translation adds an option. Each language is written in itself, then named in the UI's language, after an Auto that names the language the system asks for: someone who cannot read the language the UI is in still finds their own ([52](52-ui-components.md#choosing-a-control)). Rejected: three segments (Auto, English, 简体中文), which the next translation would turn into a list; names in the UI's language alone.

### Appearance

- `appearance.uiFontSize` sets the root font size and the chrome is sized in `rem`, so it scales the interface while terminals keep `terminal.fontSize`; the desktop app's zoom (`window.zoom`) scales the whole window, terminals included. Rejected: CSS `zoom`, which distorts mouse coordinates and canvas sharpness; a third setting to scale the interface beside these two.
- Density chooses the height of rows in lists, trees and menus: compact, the tokens' base, or comfortable. It is an attribute of the page's root (`data-density`) that overrides the row's size token, so every list, menu and windowed list follows at once ([24](24-design-tokens.md#layers-motion-density-and-contrast)). The Mobile PWA has none: it is sized for a finger.
- Contrast and motion are attributes of the page's root too (`data-contrast`, `data-motion`). They default to `system`, which follows the system's increased contrast and reduced motion as the theme follows its light or dark; reduced motion removes every animation, and an overlay that closes is removed at once ([52](52-ui-components.md#overlays)). Rejected: CSS `@media (prefers-contrast)` and `(prefers-reduced-motion)` rules, which would override a user's explicit Standard or Full. The Mobile PWA has no such choice and follows the system.
- `appearance.wheelSteps` lets the wheel step through the options of a control the pointer rests on ([52](52-ui-components.md#wheel-stepping)); it can be turned off, since a wheel that changes a value under a resting pointer surprises someone scrolling past it.
- A see-through window material exists only in the desktop app on macOS and Windows 11; elsewhere the window stays opaque ([24](24-design-tokens.md#materials)).

## Invariants

- `make tokens` regenerates `spec/generated/registry.json` and the tables of [reference](../reference.md#settings); `make check` fails when they are stale.
- Every setting names its half, a UI setting has the app's scope, and the backend never reads a UI setting (`define.ts`; `backend/scripts/ownership.ts`, run by `make check`).
- The hub refuses a growing setting drawn as segments when it reads the definitions, and `backend/hosts/bun/registry.test.ts` names the settings that must grow.
- The hub (`backend/kernel/config/keybindings/keys.ts`) and the web UI (`web/src/commands/keys.ts`) parse keys alike, tested with `spec/vectors/keys`; no binding may take a key that types text, and no platform's defaults conflict.

## Security

The settings and keybindings routes and files have rows in [SECURITY.md](../../SECURITY.md). Values are typed and validated, and strings refuse every control character, so a value carries no line breaks or escape sequences; only a setting declared multiline keeps line breaks and tabs. A setting marked `admin` (`remote.*`, which opens listeners, and the dependency channels) changes only for the hub's administrator. `GET /api/perf` returns only amounts and counts of the hub's own process, no path, name or process id.
