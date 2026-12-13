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

Each plugin is turned off on its own (Settings › Plugins), since plugins reach different things (credentials, networks); one switch for all was rejected. A disabled plugin loses its panels, commands and items, but its panes keep their place in the layout every client shares: such a pane says the plugin is off, with Turn On as its next step, and a pane of a plugin this version lacks says so and can only be closed. Neither offers a step to a viewer.

### Panels small, large content as panes

- Panels stay small (lists, trees, tables, forms); diffs, editors and graphs open as panes, which already split, move and close. Rejected: a dock beside the panes for large content, which would take what panes do and cover them on narrow windows.
- The user places a panel in the right sidebar or in the dock under the panes ([04](04-layout-and-keyboard.md#the-rail-and-the-dock)); a plugin declares no side, since which panels want the window's width depends on the window and the work. So every panel is drawn to fit a tall column and a wide row alike.
- A panel can also be a pane, which shares the sidebar view's state. Its scope follows that pane's machine, so a panel shown in panes of two machines acts on each.
- A panel's header is the kit's `PanelHeader` wherever the panel shows (the right sidebar, the dock, a pane), drawn from data: the panel declares its own actions, and its body says what it owns of the header (its tabs, New, its selection mode, its menu, its scope and filter) with `usePanelHeader`. So New, Select and "⋯" keep their place in every panel, and as a pane the panel's header is the pane's one row, its actions folding with the pane's ([52](52-ui-components.md#panels), [52](52-ui-components.md#panes)). Rejected: a header each panel draws for itself, where the same button differs in size and place from panel to panel and a panel opened as a pane gets a second row of controls.
- A panel whose tabs are independent of each other gives them to the kit's `PanelViews` as views, each rendering itself and saying its own part of a header with `usePanelHeader`, so the user can stack them in sections ([52](52-ui-components.md#panels)); what belongs to the whole panel (its scope, its "⋯") it gives `PanelViews` apart. A view that needs another's state takes it from the panel, not from the other view, since either may be drawn without the other.

### Plugins meet only through typed services

Cross-plugin integration goes through typed service tokens of `web/src/plugins/platform`, never by importing another plugin's directory. A plugin's messages live in its own `web/src/plugins/<id>/i18n/` ([12](12-internationalization.md)), so two plugins' changes never meet in one file, and its stylesheet loads with its chunk.

The app's core reaches a plugin the same way: through `PluginDef` members (a pane kind's `keepMounted`, the menus of an object kind, header actions with their priorities, events of the hub) and platform services and registrations, never by importing the plugin's own modules. What a plugin and the core both need belongs to the core (the AI services' marks, the conversation's types, how durations are written), and a plugin that is the app's own (uploads and downloads, the PDF viewer, VS Code) still keeps its code in its directory. Rejected: the core importing a plugin's module, which loads the plugin with the core, ties the core to its internals, and leaves the plugin's switch and lazy loading half true.

### Menus by object, commands with targets

- A plugin adds items to the menus of a kind of object (a file, a terminal, a tab, a workspace, a machine; the kinds of `web/src/objects.ts`), and every menu the core draws about such an object asks for them. Rejected: fixed places in the core's menus, where each new menu about an object needs a place of its own, and the places name where a menu is drawn rather than what it is about.
- A plugin's command says which kinds of object it acts on, so a menu about them offers it with its key, guard and reason, as the palette and the keys run it ([52](52-ui-components.md#menus-come-from-commands)). A command that acts with one of several choices (which agent) declares them (`submenu`): a menu opens them beside its item, the palette and a key ask for one in a list.
- A plugin says what its objects give a coding agent they are handed to (`agentContext`, by kind) and lists its agents that take such context (`agentTargets`), so Hand to Agent and the context basket reach new kinds and agents without the core knowing them ([07](07-agent-native-workflow.md#handing-work-to-agents)).
- A plugin loaded on first use names in its stub the kinds whose menus and context it serves, so the first menu or hand-off of such an object loads it.

### A faulty plugin is contained

Each pane body, panel, status item, overlay and plugin settings section is wrapped in an error boundary, so one throw shows the error and **Try Again** while the rest of the page goes on. Repeated faults within a short window suspend the plugin (its panels, commands and handlers withdrawn) until the user resumes it.

- In place of a pane or a panel the failure is the kit's empty state, its button the next step (Try Again, Resume).
- A small item (a status item, a header button, an overlay) has room only for a red mark, so a toast says what failed, with Try Again for all of that plugin's failed items, once per plugin while they keep failing: one plugin may draw such an item in every terminal's header, and a toast each would bury the page.
- The fault that suspends a plugin says so once, in a toast with Resume, since the plugin then leaves every place it drew.

### Heavy plugins load on first use

Heavy plugins register lazy stubs (`web/src/plugins/lazy.ts`) backed by a co-located, heavy-dep-free `web/src/plugins/<id>/manifest.ts` shared by both the stub in `web/src/plugins/index.ts` and the full plugin implementation (`manifestBase`, `manifestSettings`), so rail icons, settings search items, overlays, terminal overlays (`terminalOverlays`), header actions, target-aware command `enabled()` predicates and pane titles never drift between the unloaded stub and the loaded module. Where a plugin also serves latency-sensitive frame-0 actions (such as `files` opening a clicked path, [28](28-file-explorer.md#eager-shell-with-three-tier-lazy-loading)), it registers a tiny eager shell instead of a lazy stub and keeps heavy UI and secondary services behind `React.lazy` and `ctx.services.onServiceRequest`.

### Hidden panes keep unsaved edits

A pane's component may unmount while its pane stays in the layout (a hidden pane beyond those kept mounted, another pane maximized, its plugin turned off), so an editor's unsaved text is kept by machine and pane while it is not drawn (`web/src/workbench/unsaved.ts`): closing still asks, and Save works.

### Swiping through tools and tabs

With Cmd held (Alt on Windows and Linux, where Ctrl with the wheel zooms), a vertical swipe picks a panel of the rail's group shown last ([04](04-layout-and-keyboard.md#the-rail-and-the-dock)), or over the left sidebar one of its rows, and a horizontal one a tab (`web/src/swipe.ts`, whose header holds the reasoning on strokes and momentum). The direction is a setting per axis, since the same finger movement scrolls the other way on Windows than on macOS; the settings are shared by the hub's clients, so their `auto` value picks each system's own way. In the desktop app on macOS each step is a haptic tick from the shell (`desktop/src/haptics.ts`), since browsers offer pages no haptic feedback.

## Invariants

- Every feature's routes are walked by its tests with `checkGuarded` (`backend/kernel/testing.ts`).
- No plugin under `web/src/plugins/<id>/` imports from another plugin's directory, `web/src/plugins/platform/` imports none, and the core (the rest of `web/src`, tests aside, and the Mobile PWA) imports no plugin internals. The same check keeps a plugin's i18n keys, CSS class prefixes and id out of the core. `backend/scripts/plugin-boundaries.ts`, run by `scripts/check.sh`, enforces both; its exceptions are shrink-only allowlists under `spec/allowlists/` (`plugin-core-*.json`), of which the imports' and the CSS classes' stay empty.
- Each component imports the stylesheet that styles it, and plugins draw controls, states and dialogs with the kit of `web/src/ui` ([52](52-ui-components.md); `web/src/__tests__/cssOwnership.test.ts`).
