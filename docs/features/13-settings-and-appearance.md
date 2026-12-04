# 13 · Settings, keybindings and appearance

## Context

Several windows and clients show a hub's machines: the desktop app's windows (and its shell menu and title bar) plus remote paired clients. Values kept only in renderer `localStorage` cannot be shared with the desktop shell or across connected hubs. So settings and keybindings live in the hub (split cleanly into `ui`-owned local preferences and `backend`-owned hub/machine behavior).

## Goals / non-goals

Goals:

- one settings system and one keybinding system, with the hub as the only source;
- the settings UI rendered from the hub's definitions;
- hand-editable files like VS Code's `settings.json` and `keybindings.json`;
- a change from any client or from the file reaches connected clients at once;
- the command line stays the authority.

Non-goals: per-user backend settings on a shared hub; theming terminal applications.

## Design

### Registry

- `backend/kernel/config/settings` holds the model (`define.ts`) and the values (`store.ts`). `hubModules` (`backend/kernel/config/registry.ts`) gathers the UI's module (`config/ui`), the feature switches ([27](27-plugins.md)) and the features' own, in the order `hubFeatures` (`backend/hosts/common/compose.ts`) composes them, which is also the order of the UIs' lists.
- A definition has a dotted key, a type, a default, constraints, a section, an optional command-line flag, a zod schema, an `owner` (`ui` or `backend`) and a `scope` (`app`, `machine` or `remote-machine`). Labels and descriptions are the UI's translations ([12](12-internationalization.md)).
- **Ownership (`owner`)**: every setting declares which half of the hub owns it (`define.ts` requires `owner` at compile time and enforces the invariant at runtime; `backend/scripts/ownership.ts` checks every composed setting in `make check`):
  - `ui`: local user preferences that stay on the client's host and never vary per machine — `owner: 'ui'` MUST have `scope: 'app'`. Covers appearance, fonts, window zoom/material, layout gestures, terminal rendering/colors/clipboard, notification presentation, performance (`performance.keptTerminals`), `browser.openLinks`, and UI-only plugin preferences (`files.*`, `git.*`, `monitor.*`, `usage.statusBar*`, `usage.costRefresh`, `chat.handoffMaxKB`, `chat.compactOptions`, `chat.minimap`, `ai.translate.defaultLanguage`, `ai.speech.*`, `ai.complete.{debounceMs,contextTokens,multiline}`).
  - `backend`: hub and machine behavior shared by every client of that backend — every machine-overridable setting (`scope: 'machine'` or `'remote-machine'`) belongs here. Covers machines (`machines.download`, `terminal.sshEnv`), managed dependency channels and offline fallback (`deps.*`), backend plugin switches (`plugins.*.enabled`), code-server, program windows (`gui.*`), terminal history (`history.*`), chat host limits/modes (`chat.*`; legacy `chat.lastModel.*` keys remain defined for one-way read fallback while active MRU model choices store in client-local prefs), AI providers and purposes (`purpose.*`), `ai.complete.maxTokens`, how commit messages are written (`ai.commit.*`, read by the hub when it builds the prompt), usage polling/alerts/prices/providers (`usage.*`), variable vault (`vault.*`), and `browser.forwardIdle`.
- `backend/scripts/registry.ts` writes `spec/generated/registry.json` (defaults, `settingOwners`, commands, default bindings, the translation keys the UI needs) and the tables of [reference](../reference.md#settings), which lists every setting with its scope and owner; `make tokens` regenerates them, `make check` fails when they are stale.

### File and precedence

- `settings.json` lies beside `keybindings.json` in the data directory of the hub's namespace on the hub host, `~/.veldr[-<node instance>]` (`backend/kernel/config/paths.ts`, [reference](../reference.md#files-and-directories)): global values at the top level, a machine's own under `"[machine:<id>]"`. The desktop app and `veldr` without `--instance` use both files, one of them running at a time on a host ([39](39-nodes.md#namespaces)), so they show the same settings and keys.
- The file is JSONC; a change edits only its value, keeping the user's comments and layout (`backend/kernel/config/jsonc.ts`), and is written atomically, mode 0600.
- Unknown keys and invalid values are kept on rewrite (another version may know them) and reported as problems; the settings page's list of unknown keys has a button that removes them from the file (`DELETE /api/settings/unknown`). While the file is not JSON, the defaults are used (once a second look 2 s later agrees, so a save caught half written changes nothing), the hub's log and every client say so (a warning with a button that opens the file), and changes are refused, so an edit in progress is never overwritten. The file explorer's editor saves it in place ([28](28-file-explorer.md)).
- The hub polls the file every 2 s for edits made while it runs (by hand), which reach its clients (and, for the chat host's settings, the machines' chat hosts) as its own do; an API change first reads what changed meanwhile so it is not lost.
- Precedence: command-line flag → the machine's own value → the global value → the default. A flag locks its setting in the UI (`locked`).

### API

Endpoints in [reference](../reference.md#http-and-websocket-endpoints), split by ownership:

- **UI side (`backend/kernel/ui/routes.ts`)**: `GET`/`PUT`/`DELETE /api/ui/settings` and `DELETE /api/ui/settings/unknown` serve, mutate, and prune unknown keys for `owner: 'ui'` settings only (refusing backend-owned keys with `400 owner` and per-machine overrides with `400 scope`), `GET`/`PUT /api/keybindings` serve keybindings, and `GET /api/ui/ws` pushes `ui.settings` (only when a UI setting or file problem changes) and `keybindings`.
- **Backend side (`backend/kernel/config/routes.ts`)**: `GET`/`PUT`/`DELETE /api/backend/settings` and `DELETE /api/backend/settings/unknown` serve, mutate, and prune unknown keys for `owner: 'backend'` settings only (refusing UI-owned keys with `400 owner`).
- **Combined compatibility endpoints (`backend/kernel/config/routes.ts`)**: `GET`/`PUT`/`DELETE /api/settings` and `DELETE /api/settings/unknown` return all definitions (each carrying its `owner` and `scope`), values with their source, problems and the file, and push `settings` on `/ws`. In remote mode, `removeUnknownSettings()` calls both `DELETE /api/ui/settings/unknown` and `DELETE /api/backend/settings/unknown` so stale keys are cleaned from both the local UI file and the remote Hub file. Errors are codes the UI translates.

### Keybindings

`backend/kernel/config/keybindings`; key syntax, contexts and defaults in [reference](../reference.md#keyboard-shortcuts), the choice of defaults in [04](04-layout-and-keyboard.md).

- Commands are registered in the hub (`commands.ts`): an id, a section, a context (`terminal`, `editor`, `vscode`, `dialog`, `always`) and default keys per platform. The desktop app and a browser on the same computer are different platforms (`mac`, `mac-browser`), since `cmd+t` belongs to the browser.
- The hub (`keys.ts`) and the web UI (`web/src/keys.ts`) parse keys alike, tested with `spec/vectors/keys`; no binding may take a key that types text.
- A command held down (`gestures`, push-to-talk's `ai.pushToTalk`, [43](43-ai-assistant.md)) also takes a modifier gesture: a modifier alone, held (`alt`) or tapped twice (`alt alt`), with no other stroke. The page's matcher never runs one (no stroke is a modifier alone): the command's plugin listens for them. A gesture bound to another command is refused, and in the file reported (`gesture`) and ignored. The keyboard shortcuts page records a modifier pressed and let go alone as held, and once more soon after as tapped twice, for such a command only, and shows them as such (`bindingLabel`: "Hold ⌥", "Double-tap ⌥"). While a recorder or the search by keys has the keyboard, keys are being recorded (`recordKeys` in `keymap.ts`), and push-to-talk leaves them to it.
- The user's file is an array of `{key, command, when?}` applied after the defaults on every platform (`"command": "-<id>"` removes one), kept and protected like the settings file.
- The hub computes the effective bindings and conflicts per platform, so clients only match keys. No platform's defaults conflict (tested); among user rules the first wins. `GET`/`PUT /api/keybindings` work as the settings' API, pushed as `keybindings`.

### Clients

`web/src/settings.ts`, `prefs.ts`, `keybindings.ts`, `keymap.ts`, `components/SettingsPage.tsx`, `components/settings/pages.ts`.

- The page reads `/api/settings` before rendering (the language must be known) and after each reconnect; until the hub answers, `registry.json`'s defaults apply. Per-client view state (sidebar, selected machine, the settings tab) stays in `localStorage`.
- Settings is a tab of the page's own (`settingsTab` in `web/src/state/store.ts`), after the layout's tabs in the workspace's tab bar: the gear in the sidebar, `cmd+,`, a machine's menu and every link to a setting open it at a page, scope or row, and show it in place of the layout's selected tab, which stays mounted underneath, hidden, its terminals attached. It is not in the machine's layout document, which every client shares and a viewer cannot write ([04](04-layout-and-keyboard.md)): another client does not see it, a viewer can open it, and the layout's selected tab does not change. It is kept locally per window across reloads (its page and scope, and whether it is shown) and stays as machines are switched, since settings are the hub's, so it is also in the bar of a machine with no workspace to show. Close Tab and Close Pane (`cmd+w`) close it while it is shown, Next and Previous Tab reach it as the last tab, a layout's tab or pane chosen shows that tab again, and Go Back and Go Forward take its pages as places, between the panes focused before and after it ([04](04-layout-and-keyboard.md)); it cannot be renamed, pinned, split, dragged or detached, its menu has Close alone, and Escape only clears its search. A tab rather than a dialog gives the growing settings the room of the workspace, beside the terminals it changes.
- The page, laid out like VS Code's, has a **User** and a **Machine** scope (only the settings a machine can differ in), unified search, and a control per type; the Keyboard Shortcuts page turns rebinding into user rules (`rulesFor`). Navigation (`components/settings/pages.ts`: `SETTINGS_DOMAINS`, `groupSettingsPages`) organizes every section, core page (`registerCorePage`), and plugin page into 6 logical domains, omitting empty domains and preserving deep links via `resolveSettingsPage` (`webapps`/`webApps` → `browser`, `providers` → `aiproviders`, `vscode` → `codeServer`):
  1. **General & Appearance** (`general`): Appearance, Terminal Colors, Keyboard Shortcuts, Notifications
  2. **Terminal** (`terminal`): Terminal, Panes and Tabs
  3. **AI & Agents** (`ai`): AI Providers (canonical provider management, local AI runtime/models, and AI/chat Purposes), AI Assistant (read-only task summary linking to AI Providers › Purposes, plus task tuning, review cache, and usage), Coding Agents, Chats, AI Usage
  4. **Plugins & Tools** (`plugins`): Plugins, File Explorer, Git, Project Search, Browser (including desktop Web Apps & Profiles), VS Code, Program Windows, Database Viewer, Whiteboard, Agent Collaboration, Variable Vault, Terminal History, System Monitor, Uploads and Downloads
  5. **Remote Access & Security** (`remote`): Remote Access ([46](46-remote-mode.md#settings--remote-access))
  6. **System & Maintenance** (`system`): Performance, Dependencies (`deps.*` settings + interactive `<DependenciesPanel />` for signed update channels, manual pin overrides/rollback, offline ACP fallback, and Dependency Doctor), Machines
- **Ownership badges & dual remote settings files**: every setting row displays a **Local** (`owner: 'ui'`, stored on this computer) or **Hub** (`owner: 'backend'`, shared across clients of the connected Hub) scope badge. When connected to a remote Hub (`st.uiFile !== st.file`), the settings header exposes separate **UI settings.json** and **Hub settings.json** file buttons instead of a single button, and **Remove unknown settings** cleans both files in parallel via `DELETE /api/ui/settings/unknown` and `DELETE /api/backend/settings/unknown`. A definition marked `admin` (`remote.*`, `deps.channel`, `deps.manifestUrl`, `deps.autoCheck`) is disabled, wherever its row shows (the search's too), for a caller who is not the hub's administrator.
- **Unified search**: typing in the Settings search bar matches across settings pages and domains (quick-jump pills), plugins (inline settings gear and enable switch), setting labels/descriptions/keys/options (plus macOS Full Disk Access), and keyboard shortcuts (embedded match preview with jump to Keyboard Shortcuts).
- **Plugin settings isolation & ephemeral client MRU prefs**: every plugin-provided settings layout (`PluginSettingsDef.layout`), extra section (`extra`), and custom control (`controls[key]`) renders inside `<PluginSettingsBoundary>` so a crashing plugin component never breaks the Settings page and reports faults to `PluginFaultTracker` ([27](27-plugins.md)). Ephemeral per-agent last-used chat models (`chat.lastModel.<kind>`) persist in client-local `localStorage` prefs (`savePref`/`loadPref`) with one-way read fallback from legacy `settings.json` entries and stay hidden from Settings rows and search so switching models in chats never modifies `settings.json`.
- `keymap.ts` matches every keydown of the app, terminals included, against the effective bindings. A key no binding takes goes to the terminal's key encoder, as does the second press of a chord's first stroke (`ctrl+k ctrl+k` types `ctrl+k`); while a dialog is open only `dialog` and `always` bindings run (the settings tab is no dialog).
- The desktop shell (`desktop/src/follow.ts`) follows only the local built-in hub's UI side (`/api/ui/ws`, `GET /api/ui/settings`, `GET /api/keybindings`): its menu shows the commands' keys, and `appearance.theme`, `appearance.language`, `window.zoom`, `appearance.uiFontSize` and `window.material` drive its native theme, menu language, zoom, traffic-light alignment and the material behind its windows ([16](16-desktop-packaging.md)).
- The **Performance** page (`web/src/perf.ts`) shows what the app and the hub process (`GET /api/perf`) use below `performance.keptTerminals` ([26](26-web-terminals.md)), so the cost of that number is read where it is set.

### Appearance

`web/src/appearance.ts`.

- **Theme** `system`, `dark` or `light` sets `<html data-theme>`, the terminals' colors and `theme-color`, and is sent to the hub, which switches VS Code ([05](05-vscode-panes.md)). **Color theme** (`appearance.colorTheme`) is the chrome's accent, one of the design tokens' themes ([24](24-design-tokens.md)).
- **Terminal colors**: a scheme per theme (`web/src/terminal/schemes.ts`; Default is the tokens' palette) with the user's colors over it, for what programs leave to the terminal. Programs that query the colors (OSC 10/11/4, `CSI ?996n`) get the current theme's.
- **Fonts**: Latin and CJK families are set apart for the UI and the terminals. The bundled JetBrains Mono is the terminals' default and a choice of the UI font picker too (`web/src/components/settings/FontPicker.tsx`), whose list of the computer's fonts cannot have it; a UI font naming it registers its faces in any window. Faces load without blocking the first render (`web/src/terminal/fonts.ts`) and terminals re-measure when they arrive.
- `appearance.uiFontSize` sets the root font size (the chrome is sized in `rem`); `window.zoom` scales the desktop app's window.
- **Window material** (`window.material`, `window.opacity`): in the desktop app on macOS and Windows 11, Glass lets the desktop behind the window show through, blurred, the panes as much as the opacity says and the chrome more; elsewhere the window stays opaque ([24](24-design-tokens.md#materials)).

## Alternatives considered

| Option | Why not |
| --- | --- |
| Settings kept per browser (`localStorage`) | Values differ per browser and profile; the desktop shell cannot read a page's storage. |
| JSON Schema for the definitions | Clients would need a validator plus sections, scopes and platforms; small typed records suffice. |
| A file watcher (`fs.watch`, chokidar) | Loses a file replaced by a rename; polling suffices for hand edits. |
| Clients working out the effective bindings | A second implementation of rules and conflicts. |
| Sending a chord's first stroke twice as its control character | Works only for `ctrl`+letter; passing the second press to the key encoder works for any stroke and mode. |
| Settings file overriding flags | Breaks service definitions and scripts that rely on their flags. |
| Settings as a modal dialog | Too small for the settings as they grow, and it hides the terminals a change applies to. |
| The settings tab in the machine's layout document | Every client of the machine would see it open, a viewer could not open it, and it would belong to one machine while the settings are the hub's. |
| CSS `zoom` for the font size | Distorts mouse coordinates and canvas sharpness. |

## Failure modes

- **A file is not JSON** → the defaults are used, the problem is logged and shown wherever the user is, changes are refused until it is fixed.
- **An invalid value or unknown key** → ignored and shown; rewrites keep it.
- **Saving fails** → the old value stays; the settings page shows the error.
- **The saved settings tab cannot be read** (cleared or corrupt storage) → there is no settings tab until it is opened again; a scope of a machine that is gone shows the user's settings.
- **A client was disconnected** → it reads both endpoints again on reconnect.
- **A page loaded before the hub was replaced** → after a reconnect it offers to reload (`web/src/update.ts`).

## Security

- The mutating routes are guarded like every mutation (Host/Origin, hublink peer authentication, the user's level), audited (`settings.set`, `settings.reset`, `settings.remove_unknown`, `keybindings.set`) and bounded in size ([SECURITY.md](../../SECURITY.md)).
- Values are typed and validated; strings refuse every control character, so a value carries no line breaks or escape sequences, except that a setting of several lines (`text({ multiline: true })`, edited in a text area: `ai.commit.instructions`) keeps line breaks and tabs, CR and CRLF becoming LF.
- `GET /api/perf` returns only amounts and counts of the hub's own process: no path, name or process id.

## Testing

- `backend/kernel/config/settings/settings.test.ts`, `jsonc.test.ts`, `routes.test.ts`, `ownership.test.ts`, `backend/scripts/ownership.test.ts`: precedence, validation, ownership invariants, split UI/backend routes and `/api/ui/ws`, broken files, the APIs, viewers, audit, pushes, and dependency-direction checks.
- `backend/kernel/config/keybindings/keybindings.test.ts` and `web/src/__tests__/keys.test.ts`: the shared vectors, defaults, user rules, conflicts, gestures only for commands held down.
- `backend/kernel/config/registry.test.ts` and `backend/hosts/bun/registry.test.ts` (the generated files are current); `web/src/__tests__/` `settings`, `settingsTab` (the tab: per browser, across machines and empty workspaces, Close and Next Tab, not draggable; its page, a setting of several lines in a text area), `keysTable` (also recording gestures, and push-to-talk leaving the keys to a recorder and to the search by keys), `theme` (also the bundled faces for the UI font), `picker` (the font pickers' rows), `perf`; `desktop/src/follow.test.ts`.
