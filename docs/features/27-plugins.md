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

### Trusted code and live membership

The [distribution list](../../spec/plugin-distribution.json) names every linked plugin and every removable preinstalled ZIP. It must agree with the kind of each project so the installer cannot silently include an unlisted implementation. Other packages are available only on demand. The official registry lists compatible downloads separately from that offline source. Explicit registry selections refresh the index. The installer checks the exact reviewed ZIP digest and publisher before activation. Neither browsing nor an application upgrade downloads optional code.

A complete source scan can retire application-owned packages that no longer ship. Keep installed replacements, pending changes and every package they still require. An incomplete scan cannot establish that a package has left the distribution.

The build supplies linked services and a [directory of ZIP packages](../reference.md#plugin-packages). Availability, installation and activation are independent. A new project joins the directory without acquiring permission to install itself. Only the build can select defaults. Their dependency graph must close over other defaults and linked services, so startup never searches a user directory for executable code. Upgrades follow only installations still owned by the application. A removal or manual replacement survives a new build, even if its bytes later coincide with a shipped release. In a development window, source hot updates apply only to a matching shipped package.

The workbench SDK follows the host API version. Its public modules and offline third-party libraries must remain available in a build without any default packages. The host supplies shared service identities and serves worker scripts, fonts and styles locally so installed code can use them under the same content security policy. Each package declares the libraries it needs. Its UI order follows its installed manifest, including when module downloads finish out of order.

The window's static imports determine which SDK modules are already resident. Exclude the SDK table itself from that decision so a removed dependency can become lazy again. Group the other modules by feature and keep languages separate. One split point per export would turn shared dependencies into hundreds of startup requests. Icon data can travel in the ZIP because only the React context and icon factory need a shared identity.

The marketplace keeps browsing separate from management. Pin all explicitly selected releases before resolving missing dependencies so a higher version in another folder cannot displace a choice. Review and commit them as one installation. Updates stay separate because each has an existing version and publisher to check.

A package declares its contributions as data so the core can reject incompatible versions and conflicting claims before withdrawal. Settings and the CLI share one writer per host and namespace. Signing the exact manifest binds all executable digests without making ZIP compression or timestamps part of the publisher’s identity. The first accepted signing key pins subsequent updates, including a queued replacement. Only a verified registry or build can carry an official package across an authorized key rotation. A change of publisher requires an explicit removal and new trust decision. An unsigned exception applies only to the reviewed set of ZIP digests. A pending replacement preserves its predecessor for as long as the old handlers need it. Keep saved settings and keyboard rules after removal so an installation can recover the user's choices.

The [TUF root update rules](https://theupdateframework.github.io/specification/latest/) let an offline authority replace a compromised release key without asking users to compare fingerprints. Each successive root needs the old and new quorums. The application pins the initial history and the Hub preserves extensions across restarts. Accept expired intermediate roots for recovery. Only a current root authorizes new official releases.

This is a smaller protocol than TUF. A single expiring, signed catalog combines freshness, snapshot and target information. The same online key signs ZIP manifests in a separate signature domain. An attacker with that key can publish code until clients learn of revocation. Scope the catalog sequence to a root version so a forged high sequence cannot block recovery. A routine rotation preserves installed code. Explicit revocations are cumulative and override deferred activation and restart policy.

The workspace hub owns the machine selection. [Nodes](39-nodes.md) can already run programs for that hub, so requiring another installation per machine would introduce conflicting sources of truth. A paired desktop keeps its own trust decision for UI and local extension code. Only an exact local digest can provide that side of a workspace package. A captured command waits for its own registration and expires when it leaves.

A trusted workbench service can participate directly in the hub when it needs typed services, live streams or process ownership. Inspecting a package never runs its code. Admission evaluates its verified declarations after approval and before catalog publication. Its storage workers reload the same checked bytes. Service APIs that depend on a live network binding, a machine error class or a transfer grant must come from the host SDK. Bundling a second copy loses the identity that connects requests to the native transport.

Keep DOM, editor and command operations in the workbench. A local Extension Host can work independently through a direct window port. The selected Rust hub starts one Workspace Extension Host. It runs linked implementations and isolates extension modules in a worker. Trusted plugins use the same declarations, lifetime and services. A worker limits faults without providing a security sandbox. A lost worker invalidates affected bindings and their consumers. A lost host invalidates the entire generation. The [supervisor](42-typescript-backend.md#service-ownership) bounds recovery.

### Desktop plugin entry

The shell and sandboxed preload share a build-time IPC allowlist. A packaged desktop implementation comes from the device’s own approved ZIP. The first validated request loads it through the local hub. The renderer and remote hubs cannot specify a path or supply executable bytes. Stop and revoke messages reach the active grant synchronously.

### Plugin native Rust extensions

First-party and third-party plugins attach native Rust N-API addons through the same `manifest.json` `"native": { "rust": "<dir>", "targets": ["machine" | "hub"] }` declaration, keeping plugin-specific Rust crates inside `plugins/<id>/` with their own `Cargo.toml` and `Cargo.lock` rather than inside `native/rust/`. `make tokens` auto-discovers declared plugin crates into `spec/generated/registry.json`, `native/build.sh` builds `<id>-<platform>.node` with the pinned Rust + Zig toolchain and shared Cargo target cache into `dist/native/` (`SHA256SUMS`), and `native/scripts/rust-notices.sh` collects their crate licenses into `licenses/native-rust/`. Packaged ZIPs carry per-platform `native/<id>-<platform>.node` entries bound by `nativeArtifacts` SHA-256 digests under the signed manifest; nodes request only their own platform binary during `Op.PluginSync`, extract atomically (`O_NOFOLLOW`, `0700`, retention grace window), re-verify SHA-256 before `dlopen`, and expose `loadNativeAddon()` on the standard host context. Hub-targeted addons extract into the plugin's private `cache/native/` directory and are removed on uninstall.

### Host context

Each host exposes the operations its contributors need. An extension receives request identities and typed asynchronous operations. The host retains the live page, machine and cancellation handles. A callback from a previous activation cannot reach a replacement even if both use the same plugin ID.

### Hub plugin lifetimes

A registered plugin owns its declarations even when disabled. A batch removes IDs before adding them, so a same-ID replacement is explicit. Validate both the immediate catalog and any post-restart catalog before withdrawing an owner. Reject duplicates, conflicts and unavailable implementations as a batch. Hot removal drains the old activation before dropping its reservations. Connected pages and consumers of declarative contributions follow the new catalog. Preserve saved values when their definitions leave so reinstallation can recover them.

Check removals against the consumers left in both the live and proposed catalogs. Keep a removal batch together until restart if any member needs it, so a running consumer retains its providers. An active reload plugin keeps its old implementation and reservations until the operator confirms a restart. The document marks pending replacement or removal. The catalog revision also changes when a replacement leaves the IDs and switches unchanged, so an earlier confirmation cannot apply a different update. An inactive route must refuse a request before looking up a machine or auditing a mutation. Preserve the protocol's own correlation fields on rejection so a waiting client can finish its request.

Installation resolves missing required plugins transitively. A compatible built-in source takes precedence so a folder cannot silently override a bundled provider. Other sources compete by compatible version, with directory order breaking ties. Existing releases are fixed until the user reviews a separate update. Validate both sides of a pending restart. A disabled consumer can still be installed and needs its dependencies to remain installed. Only consumers selected to run prevent a provider being switched off. Hand-edited settings can leave a consumer blocked until its provider returns.

Only required dependencies determine activation order. A consumer waits for their services. An optional service can disappear, and asking for it never starts the provider. A wire contract alone implies neither relationship. Providers export exact files per side. Machine code cannot acquire hub services through a shared module. Checked relative imports into `backend/plugin-api/` let sibling plugin sources and standalone backend builds resolve the same modules.

Activation prepares a read-only view and stages registrations. Validate the complete candidate before publishing it in one synchronous exchange. Only then notify subscribers, attach already connected pages and start background work. Bind these operations to the activation, including its generation and sequence. An extension point keeps contributions independently of the consumer's presence. The contribution's lifetime belongs to its author.

Withdraw admission first, cancel work, drain leases and only then dispose in reverse order; withdrawal errors still drain local state so retirement cannot wedge, and a workspace closing during registration rolls back to `off`. In the packaged hub, the native catalog tracks only HTTP routes and port forwards and enforces `Lease::Granted` on native body, forward and viewer handoffs, while event and agent dispatch stay synchronous in the workspace runtime. A returned stream holds its lease until closure. An optional service call or contribution holds both participants until the work ends, even if cancellation is ignored. Discard a late result after either binding changes. Retire consumers before required providers and finish shutdown before disconnecting machines. A temporary plugin restart must preserve user state that an explicit switch-off revokes.

If preparation or retirement cannot settle within its budget, a second instance could corrupt shared state. Prevent reactivation for the rest of this boot, including outstanding counterparties and their required providers. Preserve resources they might still use. A working provider can continue serving until its own retirement. Late completion cannot clear the block. Recovery requires restarting the hub process.

Hot switches take effect as the hub reconciles the saved selection. Workspace packages with additional entry points default to reload. A plugin whose parts all follow the effective registration may opt into hot replacement. **Turning off a reload plugin leaves it serving until a restart.** Clients follow the [effective state](../reference.md#hub-plugins) independently of the saved switch. A failed activation stays failed until a new attempt is requested.

Restart the plugin generation and its package worker together so consumers cannot retain the previous generation. Keep the resident workspace host, hub and machine sessions alive. Validate the affected hub, boot, catalog revision, generation and complete reload selection on admission. Identical in-flight requests share a restart. At its turn, apply the confirmed selection alongside the current hot switches. Later reload edits still need confirmation. Read current state after a lost reply. A remote window cannot use local UI authority to restart a hub.

Machine removal needs positive evidence. A missing machine can result from a temporary filter or a damaged file. Record cleanup with the registry change and prevent ID reuse until all persistent owners acknowledge it, even if their features are off. Retain historical evidence.

For ZIPs with machine-linked data, the hub remembers which plugin stores need a removal even after uninstall. The plugin installs its cleanup as a SQLite trigger in its private database. The maintenance worker records a machine removal without importing any plugin code. If the first open has yet to create the schema, the plugin consumes those records before serving data. This prevents stale bindings from following a reused machine ID.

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

Keep navigation and lists in [panels](52-ui-components.md#panels). Open large documents and comparisons as [panes](52-ui-components.md#panes) so they can split and move. The user chooses panel placement among the places a panel allows ([the rail and the dock](04-layout-and-keyboard.md#the-rail-and-the-dock)). A plugin has no private place in the layout: Web Apps reaches the left sidebar the way any panel would. Each instance follows its own machine.

### Menus by object, commands with targets

A menu describes the object under the pointer. The [command](52-ui-components.md#menus-come-from-commands) owns the action and its guard across entry points. A selection spanning machines requires the plugin on every target. A menu opened before deactivation cannot act on behalf of a replacement.

### Document previews

If multiple providers claim a file, keep the source visible. Changing providers must preserve the working copy and its unsaved edits.

### Editor and preview identity

Project access belongs to a verified editor snapshot and the activation that issued it. A path alone cannot grant access. Preview anchors belong to the displayed document version, so a click on an older build cannot select text in a newer one.

### The document owns unsaved edits

An editable view declares its canonical document URI from its fields, including before its component mounts. The plugin responsible for that URI scheme registers the writer. The workbench can then save a draft even when every editor for it is unmounted. A pane's component owns only view state. A non-document feature can still provide its own close guard.

A preview becomes pinned on the first edit and stays pinned after a save. A view opened on an existing draft starts pinned. Check the local document again before reuse because another device can change the shared preview flag. [The layout projection](04-layout-and-keyboard.md#a-local-view-of-shared-work) keeps displaced drafts accessible without publishing their text or local position.

### Requested work outlives its view

Work the user asked for (a generated text, a review, a write) is owned by state outside the component that started it. Unmounting cancels only what the view reads for itself. A hidden sidebar unmounts its panels, and `keepMounted` retains only a few, so neither can own such work. It ends when the user cancels it, or with its plugin, machine or access.

Plugins and workbench surfaces share `@host/workOwner`, split into three layers so the core cannot grow UI policy or an unchecked mutation escape hatch: a pure state and authority core (`workOwner`, `createAuthorityScope` for custom domain state machines), a React effective-visibility layer (`useWork`, `createWorkVisibility`) that separates mounted subscriptions from effective user visibility (`mounted && shown && pageVisible`) for `keepMounted` panels and hidden windows, and opt-in adapters (`toastUnhandledErrors`, `bridgeTaskProgress`, `confirmWork`). Production `workOwner` callers declare `// @state ...`, and sensitive outputs such as Vault secrets opt out of state retention (`retain: 'none'`).

### Swiping through tools and tabs

The [layout](04-layout-and-keyboard.md#the-rail-and-the-dock) owns modified swipes until release. Ordinary [wheel stepping](52-ui-components.md#wheel-stepping) acts on the hovered control. One gesture must never drive both.
