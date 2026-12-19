# 27 · Plugins

## Context

A feature should be possible to develop and remove independently. A shared list of implementations, translations or tests makes unrelated changes conflict. Plugins can act on real machines, so the owner and lifetime of each operation must remain explicit.

## Decisions

### Plugin ownership

Each [plugin package](../../CONTRIBUTING.md#creating-a-plugin) owns its declarations and implementation. Every package follows the same discovery, registration and activation rules. Tests live with the side they exercise. Single-plugin scenarios stay with the plugin even when they use Electron and several processes. Shared scenarios declare the plugins whose changes require them. The host owns the common harness and contracts between independent contributors.

An always-on contribution of a switchable plugin has its own window lifetime. It must remain useful when detection or other optional functionality is off. Only import-free core contracts can be shared with the renderer before installation. The host chooses which parts other plugins can consume.

Resident plugins register window overlays once for both main and detached windows. A hidden status widget must never stop a background task. Its stable ID identifies both its component and the user’s visibility preference. The native menu follows the kit’s dialog stack so a new plugin dialog needs no entry in shell state.

The terminal plugin publishes program menus, pane naming and tab icons together. Replacing the registration retires old menus, pending renames and restart confirmations, including actions on terminals outside the layout. The workspace API owns layout changes. A new-tab menu belongs to the workspace shown in that window. Check that target again after a lazy plugin loads because a detached window can show another workspace. Replacing the machine sidebar also retires its open menus, drag, rename and confirmation actions. The host exposes machine recovery operations separately from removal and configuration.

The desktop, hub and node assemble their catalogs from the same packages in their own dependency order. State workers use the same declarations but load in a separate thread so the worker does not initialize the hub. Adding a desktop preview must not reorder machine startup. Resolve conflicting claims before publishing anything. Validate the entire catalog before retiring any registration. If cleanup triggers another installation, only the final request can publish its catalog. Startup belongs to the window, so a replacement catalog must start its background plugins even if the window has already opened.

### Compiled in, never loaded at run time

Only code selected at build time may execute in the renderer. Loading arbitrary code there would give it the user’s reach through the desktop bridge.

### Desktop plugin entry

Compiled-in desktop plugins attach through one generated catalog (`manifest.json` `"desktop": true`, `desktop/index.ts`, and an optional sandbox-safe `desktop/contract.ts`), with no runtime code loading. Each plugin declares its own IPC endpoints under `desktop:plugin:<id>:*` and its own native shell copy (`desktop/i18n/`), validated through the same main-process and preload allowlist path as core endpoints. Removing a desktop plugin from the catalog requires no core shell or renderer edits.

### Host context

Each host exposes the operations its contributors need. Declaring a route establishes ownership. All compiled contributions run as part of the host.

### No generic exec on machines

The node accepts typed plugin actions. The machine implementation decides what runs.

### A switch per plugin

Plugins reach different resources. Wait for the settings owner to accept a switch before starting external work. Disabling a plugin cannot remove panes from a layout shared with other clients. A confirmation covers the affected panes on machines that follow the edited switch. A new pane requires a fresh decision even if the count stays the same. Delegated changes cannot supply that consent.

Plugins register their [settings](13-settings-and-appearance.md) through lightweight declarations. Search and navigation use the same effective catalog for the selected scope. An open route survives deactivation, and the management page can still enable the plugin. Suspended plugins retain a recovery action.

### Heavy plugins load on first use

A restored tab needs its title before its renderer loads. Inspecting metadata must leave the implementation dormant. Reserve eager loading for actions that would otherwise lose the initiating gesture.

A registration owns one activation at a time. Publish the shared task before notifying listeners because a listener can immediately request the same service. Hold events until subscriptions are ready and preserve their order. Only replaceable snapshots may be coalesced.

Every active instance owns its cancellation signal and resources. Invalidate it before calling cleanup, which can register a successor. Cancellation releases waiters even if an import never returns. A cached module can serve a later activation, but outstanding actions and failures still belong to the original one.

### Plugins meet only through typed services

A direct import can start another plugin prematurely or keep it alive after it is disabled. Resolve optional services through their declared owners. An asynchronous action must still have the same registrations, service publication and machine scope when it acts. A replacement can reuse the exact same implementation object, so retire pending calls and rebind subscribers on every replacement.

The vault subscribes to terminal launches for one activation. Its warning is advisory. An absent or failing subscriber must never prevent launch or drop the workspace identity the hub needs to resolve linked environment variables.

### A faulty plugin is contained

Isolate failures at the contribution that failed. Repeated faults suspend the plugin in that window. Suspension is independent of the saved switch so recovery cannot change another client's settings.

### Panels small, large content as panes

Keep navigation and lists in [panels](52-ui-components.md#panels). Open large documents and comparisons as [panes](52-ui-components.md#panes) so they can split and move. The user chooses panel placement. Each instance follows its own machine.

### Menus by object, commands with targets

A menu describes the object under the pointer. The [command](52-ui-components.md#menus-come-from-commands) owns the action and its guard across entry points. A selection spanning machines requires the plugin on every target. A menu opened before deactivation cannot act on behalf of a replacement.

### Document previews

If multiple providers claim a file, keep the source visible. Changing providers must preserve the working copy and its unsaved edits.

### Editor and preview identity

Project access belongs to a verified editor snapshot and the activation that issued it. A path alone cannot grant access. Preview anchors belong to the displayed document version, so a click on an older build cannot select text in a newer one.

### Hidden panes keep unsaved edits

A pane can outlive its component. Keep drafts with the working copy so hiding a pane or closing one split cannot discard another view's changes. Whiteboards are not among them: a board's strokes go to the hub as they are drawn, and no pane holds a draft of it ([51](51-whiteboard.md#the-hub-holds-the-board-windows-draw-it)).

The workbench gives a pane at most one unsaved document, matching the core's single unsaved prompt per pane: a view that would show another document skips a pane with unsaved edits or opens a new pane, and a view transition must not leave the earlier document's draft attached to the converted or closed pane. Unsaved edits stay in the window that made them, while every window and client edits the machine's one layout, so this covers only a window's own acknowledged changes. Another window or client can close such a pane, which discards the edits held for it here, or show another document in it, which leaves them behind that document, unprompted once it has edits of its own.

We rejected tracking multiple unsaved prompts per pane in the core because doing so turns the shared close-and-save flow into a multi-item transaction with partial failures and version races across unrelated editors. Preventing a pane from accumulating two unsaved documents removes that entire class of failures at the source.

### Swiping through tools and tabs

The [layout](04-layout-and-keyboard.md#the-rail-and-the-dock) owns modified swipes until release. Ordinary [wheel stepping](52-ui-components.md#wheel-stepping) acts on the hovered control. One gesture must never drive both.
