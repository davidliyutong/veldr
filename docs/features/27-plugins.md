# 27 · Plugins

Self-contained features (a panel, a kind of pane, a few commands, routes in the hub, work on machines) are plugins: one shape on each side, so a feature touches no shared file and can be turned off.

## Context

A plugin has three sides: the hub (a feature, `defineFeature` of `backend/kernel/feature.ts`, one directory per feature in `backend/features`), the machine side (the feature's `machine.ts`, `defineMachine` of `backend/machine/feature.ts`) and the web UI (`PluginDef` of `web/src/plugins/api.ts`, listed in `web/src/plugins/index.ts`).

## Decisions

### Compiled in, never loaded at run time

Plugins are part of the build and pass the same guards as any route. Plugins loaded at run time (JS bundles, WebAssembly) or written by third parties were rejected: foreign code in the page runs with the reach of the user's shell, and a sandbox would be a project of its own, with every route needing a second review. A manifest's `sandboxed` trust tier exists only to fail closed, to no capabilities.

### A feature gets a context, not the hub

A feature's `setup` receives a `FeatureContext`, never the whole hub. Its routes are refused below `operate` (`ctx.mutating`) or `admin` (`ctx.admin`) and audited; a disabled plugin's routes answer `404 plugin_disabled`.

### No generic exec on machines

The node's op `plugin` dispatches to typed actions of the feature's protocol, each with its own arguments, so what runs on machines stays in the node's code. A generic exec op was rejected: the node would run whatever it is sent.

### A switch per plugin

Each plugin is turned off on its own (Settings › Plugins), since plugins reach different things (credentials, networks); one switch for all was rejected. A disabled plugin loses its panels, commands and items, but its panes keep their place in the layout and say it is off, as does a pane of an unknown plugin.

### Panels small, large content as panes

Right-sidebar panels stay small (lists, trees, forms); diffs, editors and graphs open as panes. A dock beside the panes was rejected: it covers the panes in narrow windows, and panes already split, move and close. A panel can also become a pane that shares the sidebar view's state. How a panel's header is drawn: [52](52-ui-components.md#panels).

### Plugins meet only through typed services

Cross-plugin integration goes through typed service tokens of `web/src/plugins/platform`, never by importing another plugin's directory. A plugin's messages live in its own `web/src/plugins/<id>/i18n/` ([12](12-internationalization.md)), so two plugins' changes never meet in one file, and its stylesheet loads with its chunk.

The app's core reaches a plugin the same way: through `PluginDef` members (a pane kind's `keepMounted`, `legacyLeafKind` for wire-compatible legacy leaves, `liveViews` and `overlays`, `menus`, `headerActions`, `beforeDock`, `hubEvents`) and platform services/registrations (typed service tokens, native focus providers, debug handles), never by importing the plugin's own modules. What a plugin and the core both need belongs to the core (the AI services' marks, the conversation's types, how durations are written), and a plugin that is the app's own (uploads and downloads, the PDF viewer, VS Code) still keeps its code in its directory. Rejected: the core importing a plugin's module, which loads the plugin with the core, ties the core to its internals, and leaves the plugin's switch and lazy loading half true.

### A faulty plugin is contained

Each pane body, panel, status item, overlay and plugin settings section is wrapped in an error boundary, so one throw shows the error and **Try Again** while the rest of the page goes on. Repeated faults within a short window suspend the plugin (its panels, commands and handlers withdrawn) until the user resumes it.

### Heavy plugins load on first use

Heavy plugins register lazy stubs (`web/src/plugins/lazy.ts`), so rail icons, settings, overlays and pane titles render at once while the module loads on first use or an activation event. What a settings page shows besides its rows is named in the stub, so the settings' search finds it before the plugin loads. Where a plugin also serves latency-sensitive frame-0 actions (such as `files` opening a clicked path, [28](28-file-explorer.md#eager-shell-with-three-tier-lazy-loading)), it registers a tiny eager shell instead of a lazy stub and keeps heavy UI and secondary services behind `React.lazy` and `ctx.services.onServiceRequest`.

### Hidden panes keep unsaved edits

Only the selected tab's panes are mounted, so an editor's unsaved text is kept by machine and pane while it is not drawn (`web/src/unsaved.ts`): closing still asks, and Save works.

### Swiping through tools and tabs

With Cmd held (Alt on Windows and Linux, where Ctrl with the wheel zooms), a vertical swipe picks a sidebar tool and a horizontal one a tab (`web/src/swipe.ts`, whose header holds the reasoning on strokes and momentum). The direction is a setting per axis, since the same finger movement scrolls the other way on Windows than on macOS; the settings are shared by the hub's clients, so their `auto` value picks each system's own way. In the desktop app on macOS each step is a haptic tick from the shell (`desktop/src/haptics.ts`), since browsers offer pages no haptic feedback.

## Invariants

- Every feature's routes are walked by its tests with `checkGuarded` (`backend/kernel/testing.ts`).
- No plugin under `web/src/plugins/<id>/` imports from another plugin's directory, `web/src/plugins/platform/` imports none, and the core (the rest of `web/src`, tests aside, and the Mobile PWA) imports no plugin internals directly (`plugin-core-imports.json` stays empty; enforced by `backend/scripts/plugin-boundaries.ts`, run by `scripts/check.sh`). The same check enforces string-level plugin isolation: `<pluginId>.*` (plus declared legacy prefixes such as `code.*`) i18n keys, plugin CSS class prefixes in TS/TSX and core stylesheets outside theme override sheets (`material.css`, `narrow.css`), and plugin ID literals/branches (including `.id` comparisons and `switch` cases) in core. Remaining out-of-scope exceptions live in shrink-only allowlists under `spec/allowlists/` (`plugin-core-imports.json`, `plugin-core-i18n.json`, `plugin-core-css.json`, `plugin-core-ids.json`), whose entry counts are printed on every `make check`.
- Each component imports the stylesheet that styles it, and plugins draw controls, states and dialogs with the kit of `web/src/ui` ([52](52-ui-components.md); `web/src/__tests__/cssOwnership.test.ts`).
