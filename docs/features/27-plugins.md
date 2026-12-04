# 27 · Plugins

## Context

Many features are self-contained: a panel, a kind of pane, a few commands, routes in the hub and work on machines. Plugins give such features one shape on each side, so a feature touches no shared file and can be turned off. Panels of the right sidebar stay small (lists, trees, forms); diffs, editors and graphs open as panes.

## Goals / non-goals

- One shape on each side: hub (a feature, `backend/kernel/feature.ts`, one directory each in `backend/features`), machine side (the feature's `machine.ts`), web UI (`web/src/plugins`).
- A switch per plugin, in Settings › Plugins.
- Non-goal: plugins loaded at runtime or written by third parties. Plugins are compiled in and pass the same guards as any route; foreign code would need a trust boundary the hub does not have.

## Design

### Hub

A plugin is a feature (`defineFeature`): an id, a typed protocol of its machine-side actions (`protocol.ts`) and a `setup` that gets a `FeatureContext`, never the whole hub.

- Routes mount below `/api/p/<id>/`, `/api/m/{id}/p/<id>/` or a prefix of their own (`ctx.route`). `ctx.mutating(event)` refuses a route below `operate` (`c.var.level`) and audits it; `ctx.admin(event)` refuses below `admin`; each feature's tests walk its routes (`checkGuarded`, `backend/kernel/testing.ts`). A disabled plugin's routes answer `404 plugin_disabled`.
- `ctx.call` and `ctx.open` run a machine-side action, params and result checked by the protocol's schemas (`backend/kernel/agent.ts`); the agent's error codes reach the UI as `{error, message, detail?}`, which shows the code's text followed by the detail, what a program on the machine said (a `Fail`'s `detail`, carried by the agent's refusal) ([12](12-internationalization.md)).
- Switches: `plugins.<id>.enabled`, on unless the feature is `defaultOff` (`vscode`, `ai`, `databases`). A feature with `toggle: false` has none: it is always on (terminals, transfers, providers, deps) or applies a setting of its own (program windows apply `gui.enabled` per machine).
- Lifecycle hooks (`backend/kernel/feature.ts`, `hub.ts`): `ctx.onEnabledChange(fn)` fires whenever the feature's enable setting transitions between enabled and disabled (returning an unsubscribe function and cleaning up on hub shutdown). `ctx.service(name, fn, { whileEnabled: true })` runs a background service only while the feature is enabled: if disabled at startup it waits without starting `fn`, on disable it aborts the service's child `AbortSignal` and awaits clean shutdown, and on re-enable it spawns `fn` with a fresh `AbortController`.

### Machine side

The agent's op `plugin` dispatches through `servePlugin` (`backend/machine/dispatch.ts`) to the feature's machine side, `defineMachine(protocol, start)` (`backend/machine/feature.ts`, registered in `backend/hosts/machine/features.ts`). Handlers are typed by the protocol and get directories, environment, hidden terminals of the terminal core ([21](21-terminal-core.md)) and a `signal`.

There is no generic exec: each action has its own arguments, so what runs on machines stays in the agent's code.

### Web UI

A plugin (`PluginDef`, `web/src/plugins/api.ts`) contributes sidebar panels, pane views (the layout leaf `{view: {id, plugin, kind, …}}`), header buttons, new-tab items, pane statuses counted as terminals' agents are ([07](07-agent-native-workflow.md)), commands (declared in `backend/kernel/config/keybindings/commands.ts`), status bar and palette items and a settings page. `workspaceCreated(m, ws)` tells it the user made a workspace (a new one, or one panes or tabs move into), so it can learn what its use there needs (the chat plugin asks which agents the machine can start, [37](37-agent-chats.md)). Its messages live in `web/src/plugins/<id>/i18n/` ([12](12-internationalization.md)), so two plugins' changes never meet in one file.

- `web/src/plugins/index.ts` lists the plugins and `registry.ts` filters them by their switch and circuit-breaker suspension state. Heavy plugins register lazy stubs (`lazy.ts`): rail icons, settings, overlays and pane titles render at once, and the module loads on first use or declarative activation event.
- **Tier-1 Plugin Platform (`web/src/plugins/platform/`)**: provides a VS Code-inspired lifecycle, typed cross-plugin service bus, and fault-isolation sandbox while keeping serializable manifest/capability contracts:
  - **Disposables (`disposable.ts`)**: `Disposable`, `toDisposable`, `combineDisposables`, and `DisposableStore` (idempotent LIFO disposal with per-disposer error isolation and auto-disposal of late additions).
  - **Manifest, capabilities & overlays (`manifest.ts`)**: frozen JSON-serializable `PluginManifest` declaring `trustTier` (`'trusted'` | `'sandboxed'`; sandboxed plugins fail closed to zero capabilities), `activationEvents` (`onStartupFinished`, `onCommand:<id>`, `onView:<id>`, `onPane:<id>`, `onFileOpen:<pattern>`, `onHubMessage:<id>`, `onService:<id>`), and fine-grained `PluginCapability` flags (`commands`, `views`, `panes`, `menus`, `statusBar`, `overlays`, `messages`, `storage`, `services:provide`, `services:consume`, `notifications`). `OverlayDef` (`PluginDef.overlays`, rendered via `<PluginOverlays />`) provides first-class background modals and portals instead of invisible status-bar items.
  - **Typed Service Registry (`services.ts`, `contracts.ts`)**: cross-plugin integration goes exclusively through typed `ServiceToken<T>` contracts (`FileDecorationsService`, `QuickDiffService`, `FileExplorerService`, `GitRepoService`, `GitAiHooksService`, `DatabasesService`, `ChatImportService`) using `provide(token, impl)`, `get(token)`, `subscribe(token, fn)`, React `useService(token)`, and `onServiceRequest(token, activator)` for lazy `onService:<id>` activation. Plugins never import directly from another plugin's directory (`web/src/plugins/<A>/*` never imports `../<B>/*`).
  - **Lifecycle host & circuit breaker (`host.ts`)**: `PluginHost` manages `registered` → `activating` → `active` → `suspended` / `deactivated` transitions, passes each plugin a capability-scoped `PluginContext` (`{ id, manifest, signal, disposables, services, onDeactivate }`), and automatically aborts `signal`, disposes `disposables`, and unregisters provided services on deactivation or suspension. `PluginFaultTracker` and `safeInvoke` isolate synchronous throws across hooks, pane accessors, commands, and hub messages, tracking a sliding 10-second error window (`FAULT_WINDOW_MS = 10_000`, `FAULT_THRESHOLD = 5`): once a plugin hits 5 faults within 10 s, it transitions to `suspended`, suppresses its panels, overlays, commands, header actions, and message handlers, and offers a non-blocking recovery notice with **Resume** (`resumePlugin`) to clear fault history and re-activate cleanly.
- A pane view's title, icon, path and directory are plain functions of the view; one that reads the plugin's own state as well (a chat's title, a whiteboard's, a web app's name) also has `subscribe`. The registry takes one subscription per pane kind while anything listens (`onViewChange`), and every place that draws them (tabs, pane headers, the tab switcher, a detached window's title, the sidebar's workspaces and inbox, the status bar) follows it with `useViewsOf`, so a rename shows everywhere as soon as the plugin's state has it, not at the next redraw. The palette and menus take them when they open.
- A disabled plugin loses its panels, commands and items; its panes keep their place and say it is off, as does a pane of an unknown plugin.
- The tab bar's new-tab menu lists Terminal, then the plugins' new-tab items in plugin order, a separator between plugins (`newTabGroups`). Items of several plugins naming the same `group` (`NewTabItem.group`, one of `NewTabGroup` in `web/src/plugins/api.ts`, in the lazy stub too) are shown together where the first of them is: the scratchpad and the whiteboard (`NewTabGroup.Notes`). The lazy stubs of the browser, the file explorer, the whiteboard and the database viewer take their plugin's ids (plugin, panes, new-tab items) from the plugin's `view.ts`, a module without imports of weight that the plugin's definition uses too.
- Each pane body, shown panel, status item, overlay, and plugin-provided settings layout, extra section, and custom setting control (`PluginSettingsBoundary` in `SettingsPage.tsx`) is wrapped in an error boundary (`PluginBoundary`), so a single throw shows the error and **Try Again** while the rest of the page goes on, and repeated faults feed `PluginFaultTracker` until the circuit breaker suspends the plugin and offers **Resume**.
- Only the selected tab's panes are mounted, so an editor's unsaved text is kept by machine and pane while it is not drawn (`unsaved.ts`): closing still asks, and Save works.
- A panel dragged onto the panes, or **Open in Pane**, becomes a pane sharing the sidebar view's state (`web/src/panelPanes.ts`).
- The sidebar's tools are switched in the rail's order by **Next / Previous Sidebar Tool** (`view.panel.next`, `view.panel.previous`, no keys) or by a vertical swipe with Cmd held (Alt on Windows and Linux, whose Ctrl with the wheel zooms) anywhere but a VS Code pane, whose frame keeps its events, and the left sidebar, where it picks a workspace (`web/src/swipe.ts`). A swipe keeps to the direction of its first event: left and right it picks a tab instead ([04](04-layout-and-keyboard.md)).
- The swipe picks by distance, either way, so the fingers can go back and forth while the key is held (`web/src/swipeSteps.ts`): a stroke's first 24 px are a step and every 40 px after another, a turn the other way starts a new stroke, and the list stops at its ends instead of wrapping around. A mouse's notch, or a wheel's in lines or pages, is a step.
- Which way a swipe goes is a setting of each direction, **Up and down swipe direction** (`layout.swipeTools`, the tools and the workspaces) and **Tab swipe direction** (`layout.swipeTabs`), since the same move of the fingers scrolls a page the other way on Windows than on macOS: *standard* picks the next item where a page would scroll down or right, *reversed* the one before, and *automatic*, the default, is standard on macOS and reversed on Windows and Linux. The settings are the hub's, shared by every client, so automatic gives each system its own way; a swipe reads them when it starts.
- Browsers do not tell a trackpad's momentum from the fingers, so a stroke that went faster than 0.3 px/ms and then slows down for two events in a row is taken as coasting and steps no further until it speeds up again; a step reached while it slows down waits one event (at most 30 ms) to see which it is. A slow move never coasts, and the fingers' own slowing down costs a little travel. A notch the size of the last is no slowing down, so a mouse's notches are never taken for momentum.
- From its first event the swipe shows the tools in a list beside the rail with the one picked marked, and marks it on the rail (`web/src/components/PanelSwitcher.tsx`); the sidebar shows it when the key is released (seen as a key, a pointer move or a wheel event without the key, or the window losing focus), or 1.2 s after the last swipe when the page cannot see the release (the keyboard in a frame of another origin, or the page without the focus); while the page sees the key, a pause with it held takes nothing. The release is seen where the keyboard is: in a frame of the page's origin, a VS Code pane's, the swipe follows its keys as the page's while it is under way, and in the desktop app the shell passes on Cmd or Alt let go in a browser pane's webview (`DesktopBrowser.onKeyUp`), so neither waits for the 1.2 s. Escape leaves the sidebar as it was. A hidden sidebar's first step opens it on the tool it showed last. What is left of the stroke after the pick, its momentum, scrolls nothing and picks nothing while the key is held on; once the key was let go, a wheel event with it held again starts the next swipe at once, so a swipe right after another is not taken for the last one's momentum.
- In the desktop app on macOS each step, of the tools, the workspaces or the tabs, is a tick of the trackpad (`DesktopShell.haptic`, `desktop/src/haptics.ts`): AppKit's haptic feedback, felt with a finger on a Force Touch trackpad, at most one per 15 ms. Browsers offer pages no haptic feedback on a Mac.

### Plugins

In the order of `web/src/plugins/index.ts`: `transfers` (always on, [06](06-quick-look-and-files.md)), `gui` (`gui.enabled`, per machine, [14](14-gui-windows.md)), `vscode` (off by default, [05](05-vscode-panes.md)), `browser` ([32](32-browser-and-ports.md)), `files` ([28](28-file-explorer.md)), `search` ([41](41-project-search.md)), `git` ([31](31-git.md)), `monitor` ([34](34-system-monitor.md)), `usage` ([29](29-ai-usage.md)), `vault` ([30](30-variable-vault.md)), `agents` ([35](35-agent-native-view.md)), `chat` ([37](37-agent-chats.md)), `history` ([36](36-terminal-history.md)), `ai` (off by default, [43](43-ai-assistant.md)), `whiteboard` (Excalidraw tabs backed by the hub's SQLite database, a landing of recent boards for new tabs and a panel of every board, [51](51-whiteboard.md)), `databases` (off by default, [50](50-database-viewer.md)) and `collab` ([47](47-agent-collab.md)).

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| Plugins loaded at runtime (JS bundles, WebAssembly) | Foreign code in the page runs as the user's shell; a sandbox is a project of its own and every route would need a second review. |
| A dock beside the panes for large content | Covers the panes on narrow windows; panes already split, move and close. |
| A generic exec op for plugins | The agent would run whatever it is sent. |
| One switch for all plugins | Plugins reach different things (credentials, networks); each is turned off on its own. |

## Failure modes

- **An agent of an earlier release lacks the plugin** → `unknown_plugin`, shown in the UI.
- **Handler throws on a machine** → `failed` (or the `Fail`'s code); the agent goes on.
- **The hub gives up on an action** → its stream closes and the handler's `signal` aborts.

## Testing

- `backend/kernel/hub.test.ts` (switches reach only their routes, routes do not overlap, audit, levels, `onEnabledChange`, `whileEnabled` services), `backend/features/vscode/hub.test.ts` (the plugin switch), `backend/kernel/agent.test.ts` and `backend/machine/agent.test.ts` (`the plugin op`), `backend/hosts/bun/registry.test.ts` (plugin sections).
- `web/src/__tests__/`: `plugins`, `pluginFramework`, `pluginPlatform` (disposables, `ServiceRegistry`, capabilities, `PluginHost` lifecycle, circuit-breaker suspension/resume, overlays, `PluginBoundary`/`PluginSettingsBoundary`), `viewStatus`, `panelPanes`, `pluginSettings` (including `PluginSettingsBoundary` isolation for crashing layouts, extras, and controls), `keptEdits`, `chatPlugin` (`workspaceCreated`); `spec/vectors/layout/plugin-views.json`.
