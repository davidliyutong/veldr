# 16 · Desktop app

The Electron app: the web UI as an installed app on macOS, Windows and Linux, with a hub of its own that it starts and stops. Installers, file locations, Gatekeeper, SmartScreen and development runs are in [deployment](../deployment.md#desktop-app).

## Context

Desktop users want an app their system installs and launches, with no terminal to keep open. VS Code webviews need Chromium and a secure origin with service workers. The machine side is POSIX-only, so on Windows the app reaches SSH machines only ([02](02-multi-machine-transport.md)). Deliberately out of scope: serving browsers (browsers reach a hub run by `veldr`), a local machine or ssh login on Windows, universal macOS binaries, updates that install themselves ([58](58-updates.md)), and signed Windows and Linux packages.

## Decisions

### Electron

Tauri and WKWebView were rejected because VS Code webviews need Chromium's service workers.

The IPC package bundles Zod Mini into the preload. Disabling dynamic compilation keeps schema validation compatible with the sandbox. The main process validates independently because a compromised renderer could bypass preload normalization.

### The hub is a child on stdio, with no listener

Local requests use the same stream priorities as remote connections so bulk transfers cannot starve terminal input. The shell owns the connection to the local hub and establishes the caller’s authority. A stable HTTPS origin preserves storage and gives code-server a secure context without exposing a TCP listener.

Rust owns the service and supervises its workspace independently. If the restart budget is exhausted the shell offers a recovery action for that pause only. A second click, a stale dialog or a retired hub cannot restart a later workspace. A service exit still follows the shell’s own recovery policy.

### The UI's files

The shell serves the built web UI from `app.asar/ui` at each window’s own origin. This prevents a [paired hub](46-remote-mode.md) from selecting code the desktop runs. Reserve navigation and static files explicitly, and allow the fallback to `index.html` only for navigation. The packaged UI and development server share the [path declarations](../../packages/desktop-contract/src/shellPaths.ts). Packaging and startup both require the UI files.

### Hub lifetime is tied to the shell

A crashed hub restarts with the windows kept, a bounded number of times a minute, after which the app reports it and quits. Development reloads wait for the old process to release its lock. A build that fails to start during a reload can be replaced on the next edit without spending the crash budget. The hub also stops when its stdin closes, so it never outlives the shell. Quitting asks the hub to stop and kills it after a deadline, never holding up a logout.

### The production instance shares the CLI's home

Production is instance `desktop` in the default namespace ([39](39-nodes.md#namespaces)): it keeps its state in `~/.veldr/`, the files of `veldr` run without `--instance`, so only one of the two runs at a time (the hub's lock), and the failure dialog says so. Development runs never use `desktop`; each is a local-only instance with its own namespace and Electron profile, so development cannot touch the daily instance. On macOS and Linux the hub's PATH gains `~/.local/bin`, Homebrew's and the system directories, since launchers load no shell startup files.

### The page sees every key first

Menu items show their key, but terminals own most chords ([04](04-layout-and-keyboard.md)). macOS registers only Cmd keys, for places where the page does not act (text fields, VS Code); Windows and Linux register none, since Ctrl+C, Ctrl+M or Ctrl+Q belong to programs in terminals.

### One workbench across windows

The main page opens a blank child and renders its tab through a React portal. Both windows use the same plugin host, connection and editor models. A second page would need to coordinate edits and undo histories and could lose a newer revision during a handoff. In a browser, blocking the popup leaves the tab in place.

Use the owning window for commands, focus, dialogs, shortcuts and DOM checks. Capture it before asynchronous work. Nodes created in the child have different constructors. Monaco also needs its window registered and its global style rules cloned because CSSOM changes are invisible to a DOM observer. Electron can report focused editors in several documents at once. Restrict Monaco's command dispatch to the document receiving input so typing, paste and undo cannot reach a different file.

The opener handles [closing and undo](04-layout-and-keyboard.md#closing-and-undo). Move native browser and VS Code guests as one operation before changing the layout. If the handoff or layout write fails, keep the window open.

### Switching hubs is all or nothing

Window close and hub switch decisions cover only the revisions shown in the question. An edit to an already dirty file can invalidate the answer without changing the number of files. The opener checks again before saving the next document and after the last save. A file already saved elsewhere needs no second write. The temporary exemption from the page unload prompt expires on the next unreviewed edit.

The native application menu follows the focused window. Each tracked window owns its disabled-command snapshot because its selection and dialogs are local. The shell and renderer share the set of native commands a detached tab handles. The shell keeps Close Tab and sends application settings to the main window. A burst of terminal output must not defer a menu update indefinitely.

A hub switch replaces the opener and its children together. One question covers every draft. Cancel or a failed save keeps all windows open and leaves earlier successful saves in place. Unsaved text lives only in memory.

### Linux: AppImage and deb

On Ubuntu 24.04+ AppArmor keeps Chromium's sandbox from starting in an AppImage, so a deb (which installs the AppArmor profile) ships beside it. `--no-sandbox` was rejected: it would turn off the renderer sandbox for everything the hub serves.

### Full Disk Access and Accessibility (macOS)

macOS grants both to the process it holds responsible, which children inherit. Files and VS Code reach the disk through the hub, the app's child, and so as **the app**. Terminals reach it as their terminal core's program, which disclaims inherited responsibility ([21](21-terminal-core.md)): each terminal's `veldr-holder` at its fixed path per host, or herdr-core's executable where it still runs; that file needs the grant too. Running the terminal core as the app's child was rejected: its programs disclaim responsibility anyway, and terminals must outlive the app. **Quit and Reopen** relaunches through Launch Services so the new app is its own responsible process; `app.relaunch()` would make it the old app's child. An ad hoc signature ties a grant to one build; a Developer ID keeps it across updates.

An app can neither grant itself these permissions nor add another program to their lists, so the user drags the programs there. They are in a small panel of the shell that floats over System Settings and never takes the focus. Dragging them out of the settings page was rejected: System Settings covers it, and a press on it would cover System Settings. So was showing the programs in Finder, one more window to arrange, where the terminals' program is among files the user has no use for.

### Signing and installer verification

Build each installer on its target system. Only the Mac packaging step receives Developer ID and notarization credentials. Local checks can use ad hoc signing. A release requires verification of the signed, stapled application in the installed payload.

Code signing may change the outer executable. Compare its embedded host with the staged host, then check the installed core and addon against the packaged app. Keep the six signed-off machine archives byte-for-byte identical across the CLI and all desktop targets. [Release verification](../../RELEASING.md#pre-release-verification) binds installer evidence to the exact inventory that passed those checks.

## Invariants

- Everything system-dependent is a function of `process.platform` in `desktop/src/platform.ts`, so every system's rules run in the tests on any host.
- A blank child can inherit the app preload and origin. Only the opener can use the desktop bridge. The shell checks sender identity separately on the hub channel path. See [the desktop boundary](../../SECURITY.md#desktop-and-web-content).

## Security

Following [Electron's security guidance](https://www.electronjs.org/docs/latest/tutorial/security) within [SECURITY.md](../../SECURITY.md)'s trust boundaries:

- No Node integration; sandbox, context isolation and web security in every renderer. Browser-pane webviews get no preload, in a sandboxed partition of their own ([32](32-browser-and-ports.md)).
- Navigation stays on the app's origin; external links open only credential-free HTTP(S). Permissions are limited to notifications, clipboard, File System Access, local fonts, and audio-only microphone capture for the app's top frame ([43](43-ai-assistant.md)).
- The UI's files go only to a page of the window's own origin or a navigation the shell starts; a path names a file only when it resolves to a regular file below the UI's root.
- The shell has no listener. The [hub](46-remote-mode.md) listens on TCP only when published. A local window uses the shell’s private channel. Paired devices authenticate over hublink.
- A permission request names a permission and programs of a fixed set, never a path or URL. The panel's page has no script, and its preload can only start the drag of a program the shell chose, or close it.
- The shell signs the vault's presence proofs with a per-launch key only after the system's prompt (Touch ID, Windows Hello), whose text comes from the hub, never the page ([30](30-variable-vault.md)).
- Packaged builds refuse the remote-debugging switches and ignore the development overrides; unpackaged development builds bind the debugging port to loopback only.
