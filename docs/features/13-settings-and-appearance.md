# 13 · Settings, keybindings and appearance

One settings system and one keybinding system, kept by the hub in files edited like VS Code's, drawn by a settings UI generated from their definitions. Every setting with its scope and owner is in [reference](../reference.md#settings), the endpoints in [reference](../reference.md#http-and-websocket-endpoints), key syntax and default bindings in [reference](../reference.md#keyboard-shortcuts).

## Context

Several windows and clients show a hub's machines: the desktop app's windows, its shell's menus and title bar, and remote paired clients. Values kept only in a page's `localStorage` would differ per window and could not be read by the desktop shell. Per-user backend settings on a shared hub and theming terminal applications are non-goals.

## Decisions

### Registry

- Settings are defined in the hub (`backend/kernel/config/settings/define.ts`) as small typed records: key, type, default, constraints, section, optional command-line flag, `owner` and `scope`. The settings UI is drawn from them. Rejected: JSON Schema, which would need a validator in every client plus sections, scopes and platforms on top.
- A definition says of itself what the UIs need to draw it alike (which settings it requires to matter, when a change applies, whether it is advanced, its vocabulary, the family it belongs to, a setting it may not exceed), and a section its domain and order, so no page decides on its own and every setting looks alike ([52](52-ui-components.md)). The build's `spec/generated/registry.json` carries the same hints and placement for a hub of an earlier release that does not send them.
- Every setting belongs to the UI half (`ui`: the user's own preferences, never per machine, so `scope: 'app'`) or the backend half (`backend`: hub and machine behavior every client shares; every setting a machine can differ in). A window of a remote hub keeps its UI settings from the app's own hub, so preferences stay the user's and only the backend half is a contract across releases ([architecture](../architecture.md)). `define.ts` and `backend/scripts/ownership.ts` (`make check`) enforce it.

### File and precedence

- `settings.json` and `keybindings.json` lie in the data directory of the hub's namespace on its host; the desktop app and `veldr` without `--instance` share them, one running at a time ([39](39-nodes.md)).
- The file is JSONC: a change edits only its value and keeps the user's comments and layout. Unknown keys and invalid values are kept on rewrite, since another version may know them, and reported.
- While the file is not valid JSON, the defaults apply, every client is told, and changes are refused, so an edit in progress is never overwritten; a second look shortly after must agree, so a save caught half written changes nothing.
- The hub polls the file for hand edits. Rejected: a file watcher (`fs.watch`, chokidar), which loses a file replaced by a rename; polling suffices for hand edits.
- Precedence: command-line flag, then the machine's own value, then the global value, then the default; a flag locks its setting in the UI. Rejected: the file overriding flags, which would break service definitions and scripts that rely on them.
- A machine's own values belong to its id and move with it when its ssh target changes ([02](02-multi-machine-transport.md)); values of machines the hub no longer has do nothing and are listed to clear.

### Keybindings

- Commands are registered in the hub with a context and default keys per platform (the desktop app on macOS, Windows and Linux), and the hub computes the effective bindings and conflicts, so clients only match keys. Rejected: clients working out the effective bindings, a second implementation of the rules. The choice of defaults is in [04](04-layout-and-keyboard.md#keybindings).
- The user's file has VS Code's shape: rules applied after the defaults on every platform, `"command": "-<id>"` removing one, conflicts reported rather than refused. Where a rule of the user's and another command's binding share a key and both apply, the user's runs: the hub puts it before the first binding of its key, and clients run the first that applies. Rejected: leaving it after the defaults, where a key the user chose for one command kept running the default command it was taken from.
- The second press of a chord's first stroke goes to the terminal's key encoder (`ctrl+k ctrl+k` types `ctrl+k`). Rejected: sending the stroke as its control character, which works only for `ctrl` with a letter.
- Only a command held down (`gestures`, push-to-talk, [43](43-ai-assistant.md)) may also be bound to a modifier gesture: a modifier held alone or tapped twice. The page's matcher never runs a gesture; the command's plugin listens for it. A gesture bound to another command is refused.

### The settings tab

- Settings is a tab of the page's own, kept per window, not in the machine's layout document ([04](04-layout-and-keyboard.md)). Rejected: a modal dialog, too small for the settings as they grow and hiding the terminals a change applies to; the tab in the layout document, where every client of the machine would see it open, a viewer could not open it, and it would belong to one machine while settings are the hub's.
- A setting that a panel overrides for this window only (a local override, `web/src/localOverrides.ts`) says so on its row, with the value in effect, so the setting never looks ignored.
- The desktop shell follows only its built-in hub's UI half (`desktop/src/follow.ts`) for its menus' keys, theme, language, zoom and window material.

### Appearance

- `appearance.uiFontSize` sets the root font size and the chrome is sized in `rem`. Rejected: CSS `zoom`, which distorts mouse coordinates and canvas sharpness.
- A see-through window material exists only in the desktop app on macOS and Windows 11; elsewhere the window stays opaque ([24](24-design-tokens.md#materials)).

## Invariants

- `make tokens` regenerates `spec/generated/registry.json` and the tables of [reference](../reference.md#settings); `make check` fails when they are stale.
- The hub (`backend/kernel/config/keybindings/keys.ts`) and the web UI (`web/src/keys.ts`) parse keys alike, tested with `spec/vectors/keys`; no binding may take a key that types text, and no platform's defaults conflict.

## Security

The settings and keybindings routes and files have rows in [SECURITY.md](../../SECURITY.md). Values are typed and validated, and strings refuse every control character, so a value carries no line breaks or escape sequences; only a setting declared multiline keeps line breaks and tabs. A setting marked `admin` (`remote.*`, which opens listeners, and the dependency channels) changes only for the hub's administrator. `GET /api/perf` returns only amounts and counts of the hub's own process, no path, name or process id.
