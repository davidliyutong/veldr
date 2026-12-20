# 05 · VS Code panes

code-server on each machine, opened on demand at the directory of the pane it comes from, as a pane of the split tree, for reviewing an agent's work with diffs, Git history and extensions such as Git Graph.

## Context

A panel over the panes would hide the terminals on a narrow window, so VS Code is a pane like any other ([04](04-layout-and-keyboard.md)). Machines may have no internet. VS Code's scripts and extensions are code the UI does not control, and its webviews need a secure context. Replacing the terminal as the main surface and syncing VS Code settings between machines are non-goals.

## Decisions

A detached workbench keeps its running editor only when the hub, machine and folder match. Changing folders under the same pane ID retires the bridge binding and pending focus requests together, just as reloading does.

- **Off by default** (`plugins.vscode.enabled`, [27](27-plugins.md)): it installs and runs a large server on each machine. While off, its routes answer `plugin_disabled` and its work in flight ends.
- **Releasing code-server.** The editor owns every route, including Stop VS Code. Turning it off, restarting plugins and shutting down the hub require the same cleanup while the original machine connection is still available. Track a start before sending it, since the node can start a process even if the reply is lost. After closing the proxy and bridge, request release on that connection. The node serializes release with start and preserves the server if another hub still holds a VS Code socket on that node. An unconfirmed release blocks a replacement activation for this hub process. See [remote resources](../deployment.md#remote-resources).
- **Machine lifetime.** A preparation and its queued operations belong to one machine registration. Removing it cancels them. HTTP requests, commands, preparations and sockets hold references to the same idle timer, so a delayed close cannot release a replacement machine.
- **Lazy plugin with wire-compatible `CodeLeaf` adaptation.** VS Code's frames, bridge handlers, overlay layer, menus, CSS and messages live inside `plugins/vscode/ui/` and load lazily via `lazyPlugin`, exposing `CodeEditorService`, `hubEvents` (`bridge.*`) and native focus tracking through the plugin platform. Persisted and synced layouts retain the `CodeLeaf` wire format (`{ code: { id, folder } }`, key `code:<id>`) adapted through `legacyLeafKind: 'code'` rather than migrating layout schemas. Rejected: rewriting layout nodes to `PluginLeaf`, which would break synced layouts with earlier releases; keeping VS Code frames or bridge dispatch in the core shell, which coupled startup and core menus to a disabled-by-default plugin.
- **code-server, provided by the hub host.** The hub uploads the release and the extensions (or the machine downloads the release, or uses its own, each falling back to the upload); a release is checked against the digest the hub verified before it is unpacked ([09](09-air-gapped-installs.md)). Rejected: `code serve-web` and openvscode-server (a server fetched at runtime with limited redistribution, no macOS builds); Remote-SSH from a desktop VS Code (no integration with workspaces, splits or agent panes).
- **An isolated origin per hub and machine.** Each workbench runs in a `WebContentsView` with an origin and storage partition per hub and machine. The shell admits only the workbench proxy and the status and start requests needed to load it. A same-origin iframe would give VS Code’s scripts and extensions the UI’s full API and the vault’s session. Hidden views freeze and later unload, sharing the [browser panes’ lifecycle](45-web-apps.md) so code-server can idle out.
- **A unix socket, no authentication.** code-server listens only on a 0600 socket in the private run directory, hence `--auth none`; the proxy reaches it over the machine's yamux session and keeps the Host header code-server compares with Origin.
- **A bridge extension instead of driving the workbench.** VS Code exposes no command API to the embedding page, so an extension connects to the node's bridge socket and reports its window, folders and keyboard focus; the page sends commands (a file, a diff, Git Graph) to the window of the pane it names. The VS Code plugin owns the bridge as a separate VSIX package because it runs in code-server’s extension host with its own API and dependencies. A window per pane, not per machine and folder, since two panes of one folder can be on screen.
- **Keys.** Keys typed in VS Code are VS Code's; the bridge hands control back (`cmd+w` with no editor open closes the pane; Give the Keyboard Back moves the keyboard to the pane's header).
- **Use the shared pane header.** Reload VS Code folds into the same overflow menu as the pane actions. Offer to restart a stopped server or enable a disabled machine in place.
- **Its commands act on a terminal.** Open in VS Code, Show Changes and Open Git Graph take a terminal as their target (`CommandDef.targets`), so a terminal's menu offers them as the commands, with their keys and why they cannot run, and they act on that terminal's folder beside it; called without a target (a key bound to them, the palette) they act on the focused pane. Reload VS Code acts on a VS Code pane and Stop VS Code on a machine, commands too (`code.reload`, `code.stop`), so the pane's and the machine's menus say why they cannot run (no window while VS Code is stopped from this page or the machine is disabled; a machine not connected cannot be asked to stop) instead of failing after the click.
- **Send to Agent** pastes the reference and selection unsubmitted into an agent of the pane's tab, else its workspace, never another workspace's ([07](07-agent-native-workflow.md)).

## Security

[SECURITY.md](../../SECURITY.md) holds the guarantees; the reasons behind them:

- `--auth none` is safe only because nothing but the owner can connect to the socket.
- code-server's port proxy (`/proxy/<port>/`, `/absproxy/<port>/`) is off and the hub refuses those paths: it would serve any service of the machine on the workbench's origin. Forwarded ports open in the browser pane instead ([32](32-browser-and-ports.md)).
