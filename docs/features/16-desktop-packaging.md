# 16 · Desktop app

## Context

Desktop users want an app installed with their system's installer and started from the Dock, Start menu or launcher, with a hub of its own and no terminal to keep open. The Electron shell is the browser UI as such an app on macOS, Windows and Linux; VS Code webviews need Chromium and a secure origin with service workers. The agent is POSIX-only, so on Windows the app reaches SSH machines only ([02](02-multi-machine-transport.md)).

## Goals / non-goals

Goals: one shell for macOS (arm64, x64), Windows (x64) and Linux (x64, arm64) with each system's installers and conventions; a hub the app owns, serving the app's windows and, only once an administrator publishes it, paired devices; safe renderers; a menu that never takes a key from a terminal; chrome following the hub's theme and language; macOS Full Disk Access; release builds needing no secret; development that cannot touch the daily instance.

Non-goals: a web service (browsers reach a hub run by `veldr`); a local machine or ssh login on Windows; Windows on arm64; universal macOS binaries; automatic updates; signed Windows and Linux packages.

## Design

Installers, file locations, Gatekeeper, SmartScreen and development runs are in [deployment](../deployment.md#desktop-app). Everything system-dependent is a function of `process.platform` in `desktop/src/platform.ts`, so every system's rules run in the tests anywhere.

### Building

`scripts/desktop.sh` is Stage 2 of the build: it stages this system's Stage 1 hub executable, all 6 machine archives with `SHA256SUMS`, the built web UI without source maps (`STAGE1_UI`, default `web/dist`, which Stage 1 builds; packed into `app.asar/ui`, its `licenses.md` the notices of what the UI bundles), this host's pinned Hub-only native AI runtime (`STAGE1_AI_RUNTIME`, in-repo `dist/ai-runtime[-<plat>]` or `dist/deps/ai-runtime/<plat>`, Stage 1 `ai-runtime` archive, or auto-fetched via `backend/scripts/fetch-deps.ts`, skipped when `SKIP_AI_RUNTIME=1` and `STAGE1_AI_RUNTIME` is unset: code-only `Contents/Helpers/ai-runtime/` with licenses in `Contents/Resources/licenses/ai-runtime/` on macOS to satisfy Apple `codesign`, `resources/ai-runtime/` on Linux and Windows; [43](43-ai-assistant.md)), and the license notices, builds the shell (`desktop/build.mjs`) and runs electron-builder (`desktop/electron-builder.cjs`, whose `beforePack` refuses an incomplete app, one without `ui/index.html` too). The machine archives stay untouched by signing, so the app and the command line deploy identical builds. On macOS the vault's Secure Enclave helper (`desktop/helper/`) is a signed bundle in `Contents/Helpers/` ([30](30-variable-vault.md)). Beside it, `desktop/helper/haptic.m` is built with clang into `haptic.node`, a universal Node-API module in `Contents/Resources/` that the main process loads at the first tick of the trackpad a swipe through the sidebar's tools or the tabs asks for ([27](27-plugins.md)); it declares the few Node-API functions it calls, so no Node headers are needed, and AppKit's `NSHapticFeedbackManager` runs in the app's own process, which is in front while the user swipes.

Artifacts: macOS DMG and zip, hardened runtime, ad hoc signed unless Developer ID credentials are given (then notarized); a per-user NSIS setup on Windows; AppImage and deb on Linux, the deb with a desktop entry for folders and an AppArmor profile for Chromium's sandbox on Ubuntu 24.04+. A release builds each installer on its own system; only the macOS packaging step gets the optional signing credentials, and a final job writes `SHA256SUMS`, attests provenance and publishes.

### The hub

The main process spawns the hub executable as a child (`<slug> desktop`) speaking a multiplex over its stdio (`desktop/src/hub.ts`; process model in [42](42-typescript-backend.md), wire in [architecture](../architecture.md#desktop-app)). The windows reach it without a listener: the app's session intercepts `https://<slug>.localhost`, answers the UI's static files itself and hands every other request to the hub with the requesting frame's Origin; WebSockets are MessagePorts the main process brokers. The origin is a secure context and the same at every launch, which keeps the page's storage and permissions. A request is the app's because the main process hands it over; no browser reaches this hub, and other devices only as paired devices once an administrator publishes it ([Security](#security)). The app's windows are `admin` whatever the grants ([08](08-web-access-and-security.md#users-and-authorization)). The windows reach their hub only through its HTTP and WebSocket API, the one paired devices use.

### The UI's files

The shell carries the built web UI and serves it to every window itself (`desktop/src/uiAssets.ts`): from `app.asar/ui` packaged, `<repo>/web/dist` unpackaged (`platform.ts` `uiDir`; `<PREFIX>UI_DIR` overrides it in development and the end-to-end tests). A `GET` or `HEAD` of a window's origin that no hub route takes (`isShellAsset` of `backend/kernel/ownership.ts`: outside `/api`, not `/ws`, a program window's channel or VS Code's proxy) is the shell's; a remote hub's windows get the same files at their own origin, so a hub of another release never decides what this app's pages run. A path names a file only when each segment is of `[A-Za-z0-9._@~+-]`, not `.` or `..`, and resolves to a regular file below the root; a missing file below `assets/` is `404`, any other path is the app shell (`index.html`) for the client-side routes (`/`, `/window/tab`, `/m/{id}/gui/{win}`). Answers carry the page's CSP (`desktop/src/csp.ts`), the security headers of every hub answer (`backend/shared/lib/securityHeaders.ts`), `Cache-Control` `immutable` for `assets/` (hashed names) and `no-cache` otherwise, and a fixed MIME table. Only a page of the window's own origin, or a navigation the shell starts (no initiator), gets them. Without `ui/index.html` the app shows its failure dialog (`desktop.uiMissing`) instead of starting.

- A per-launch verify key in the start message lets the shell sign the vault's presence prompts (Touch ID, Windows Hello), whose text comes from the hub, never the page ([30](30-variable-vault.md)).
- A crashed hub restarts with the windows kept, a bounded number of times a minute; then the app reports it and quits. Quitting asks the hub to stop and kills it after a deadline, never holding up a logout; the hub also stops when its stdin closes, so it never outlives the shell.
- Production is instance `desktop` (its ssh control directory and Electron profile) in the default namespace ([39](39-nodes.md#namespaces)): on machines it shares the terminals and chats of the default namespace with that namespace's hubs on other hosts, and on its own host it keeps the settings, keybindings, machines list, vault and hub database in `~/.veldr/`, the files of `veldr` run without `--instance`: while one of them runs the other does not start (the hub's lock, [39](39-nodes.md#namespaces)), and the app's failure dialog says so. Development runs are local-only instances (`dev`, or the one `VELDR_DESKTOP_DEV` names, never `desktop`), each with its own namespace and Electron profile ([reference](../reference.md#environment-variables)).
- On macOS and Linux the hub's PATH gains `~/.local/bin`, Homebrew's and the system directories, since launchers load no shell startup files.

### Windows and menus

- Closing the main window leaves the app in the Dock on macOS and quits elsewhere. Quitting with unsaved panes lets the page offer **Save All**, **Don't Save**, **Cancel** (`desktop/src/closeGuard.ts`, `web/src/quitGuard.ts`).
- Switching the main window to another paired hub replaces it and closes the detached windows, so the shell first asks each of their pages with unsaved panes, one at a time, the same question in a switch's words (`desktop/src/hubSwitch.ts`, close reason `switch`); **Cancel**, **Show** or a failed save cancels the whole switch and every window stays as it was, its tabs and edits included, and a page that does not take the question within 3 s gets the native question. A detached window that lets go keeps its tab, as on a quit. Removing the hub the window shows switches without asking: its session is gone.
- On macOS the traffic lights sit in the UI's header row (`desktop/src/titlebar.ts`); other windows keep the native frame. Torn-off tabs open in detached windows with their own close guard (`desktop/src/detached.ts`).
- The shell follows its hub's settings over `/ws` (`desktop/src/follow.ts`): `appearance.theme` and `appearance.language` drive native chrome, `window.zoom` is the only stored zoom, and `window.material` is drawn behind the main and detached windows where the system has it: macOS vibrancy, Windows 11 22H2's acrylic (`desktop/src/material.ts`, [24](24-design-tokens.md#materials)).
- The menu (`desktop/src/menu.ts`) shows commands with their first single-stroke key and sends a chosen item to the main window's page, or a focused detached window's for its own panes. **The page sees every key first** ([04](04-layout-and-keyboard.md)): macOS registers Cmd keys only, for where the page does not act (text fields, VS Code); Windows and Linux register none, since Ctrl+C, Ctrl+M or Ctrl+Q belong to terminals.
- The page's bridge (`desktop/src/preload.ts`, `web/src/shell.ts`) carries menu commands, opened folders, close answers, notifications, the badge, Full Disk Access actions, dropped files' paths ([06](06-quick-look-and-files.md)) and the window materials the shell draws on this system. Folders dropped on the Dock icon (macOS) or opened through the desktop entry (Linux) become workspaces (`desktop/src/folders.ts`).
- Notifications are native, validated and bounded on both sides (`desktop/src/notifications.ts`), else the web Notification API ([07](07-agent-native-workflow.md)).

### Full Disk Access (macOS)

The user grants Full Disk Access in System Settings to the process macOS holds responsible, which children inherit. The hub is the app's child and starts the local node, which starts code-server, so files and VS Code access files as **the app**. Terminals access them as their terminal core's program, which disclaims inherited responsibility: by default each terminal's **pty-holder** (`~/.veldr[-<instance>]/hosts/<host>/pty-holder`, started with `responsibility_spawnattrs_setdisclaim`, [21](21-terminal-core.md)), or **herdr-core**, a launchd job whose holders do the same (`…/hc/herdr-core`), where it still runs; that file needs the grant too.

The Terminal settings' **Permissions** row (`web/src/fullDiskAccess.ts`, `desktop/src/privacy.ts`) shows both: `GET /api/m/{id}/privacy` opens and closes a folder only Full Disk Access opens, in the agent and through the terminal core (`backend/machine/privacy.ts`), reading nothing. Its buttons open System Settings, reveal the terminals' program (the hub names its path and kind) in Finder and offer **Restart Terminal Service…** or **Quit and Reopen…**, which relaunches through Launch Services so the new app is its own responsible process. An ad hoc signature ties a grant to one build; a Developer ID keeps it across updates.

### Development and debugging

- **Source mode (`make dev-desktop`, `scripts/dev-desktop.sh`)**: spawns the hub directly from TypeScript source with `bun` (`backend/hosts/bun/main.ts desktop`) on an isolated development instance (`dev` by default, never `desktop`) and starts a loopback Vite dev server (`web/vite.config.ts`). The main process answers the UI's files of every window's origin from Vite instead of its resources (`viteAssets` of `desktop/src/devMode.ts`, `desktop/src/protocol.ts`) with a dev-only CSP (`desktop/src/csp.ts`) that keeps framing and object restrictions intact while permitting Vite's React Fast Refresh preamble and HMR HTTP/WS connections strictly to Vite's loopback origin. When runtime files under `backend/` change, the main process gracefully stops the old hub child (releasing its instance lock) and starts a fresh one (`HubHost.restart` and `createDevHubRestarter`), keeping all open Electron windows intact and reattaching listeners cleanly without counting against the crash-restart budget.
- **Full-build mode (`make dev-desktop-build`, `scripts/desktop.sh dev`)**: runs the Stage 1 full build and launches unpackaged Electron against the compiled hub executable and all 6 staged machine archives.
- **CDP debug port (`desktop/src/devMode.ts`)**: unpackaged dev builds accept `--remote-debugging-port` (with `make dev-desktop` passing `--remote-debugging-port=0` for an OS-assigned random port unless `DEV_CDP=0`) and force `--remote-debugging-address=127.0.0.1` so the debug server listens strictly on loopback; non-loopback `--remote-debugging-address` values are rejected. Playwright connects with `connectOverCDP` to inspect every window and `WebContentsView` target. Packaged apps (`app.isPackaged`) unconditionally reject `--remote-debugging-port`, `--remote-debugging-address` and `--remote-debugging-pipe`, stripping the switches and exiting before startup.

## Alternatives considered

| Option | Why not |
| --- | --- |
| Tauri/WKWebView | VS Code webviews require Chromium's service workers. |
| The hub on a loopback port | Any local process could reach it, and the app's requests would need a launch cookie. |
| A custom scheme for the app's origin | code-server's resources and CacheStorage need https. |
| Menu keys on Windows and Linux | Ctrl+C, Ctrl+M, Ctrl+Q are programs' keys in terminals. |
| Only an AppImage on Linux | AppArmor blocks its sandbox on Ubuntu 24.04+. |
| `--no-sandbox` | Turns off the renderer sandbox for everything the hub serves. |
| The terminal core as the app's child | Its programs disclaim responsibility anyway, and terminals must outlive the app. |
| `app.relaunch()` for **Quit and Reopen…** | The new app would be the old one's child, not responsible for itself. |

## Failure modes

- **The hub cannot start or keeps crashing**: a localized dialog with its log's tail, and the app quits.
- **Electron crashes**: the hub stops as its stdin closes ([10](10-remote-resource-lifecycle.md)).
- **Windows**: the local machine shows `local_unsupported`; an SSH machine needing a password, passphrase or host key shows `auth_required` with what to run once.
- **Linux**: an AppImage needs FUSE 2 and cannot sandbox on Ubuntu 24.04+; notifications need a daemon.
- **A rebuilt ad hoc app** reads Full Disk Access **Not granted** until re-added.

## Security

Following [Electron's security guidance](https://www.electronjs.org/docs/latest/tutorial/security) within [SECURITY.md](../../SECURITY.md)'s trust boundaries:

- No Node integration; sandbox, context isolation and web security in every renderer.
- Only the main and detached tab windows have the shell's preload, which accepts messages only from their top frames on the app's origin and checks their shape; browser-pane webviews get none, in a sandboxed partition of their own (`desktop/src/policy.ts`, [32](32-browser-and-ports.md)).
- Navigation stays on the app's origin; external links only credential-free HTTP(S); permissions limited to notifications, clipboard, File System Access, local fonts, and audio-only microphone access (`media`) strictly for the top-level app shell frame (excluding `/m/*` subpaths, video, subframes and browser guests; backed on macOS by `desktop/entitlements.mac.plist` with `com.apple.security.device.audio-input` and `systemPreferences.askForMediaAccess('microphone')`, [43](43-ai-assistant.md)).
- The shell listens on nothing, and the hub on nothing until an administrator publishes it (**Settings › Remote Access**, the `remote.*` settings: `client.sock` for SSH while `remote.ssh` is on, a WSS endpoint for phones and other devices without SSH; [46](46-remote-mode.md#publishing-a-hub-both-hosts)): the same code path as `veldr serve`, never at startup by default, reported in the settings when it fails rather than stopping the hub. Listening on every interface makes macOS's application firewall and Windows Defender Firewall ask once whether the app's hub may take connections; on Windows the hub publishes over WSS only. The app's windows stay its only `client: 'desktop'` callers; devices that reach the hub over SSH or WSS are paired devices bound by their users' grants. The hub writes its audit log to `<data>/audit.log` (0600, rotated at 5 MiB with one earlier file kept). Full Disk Access actions carry nothing from the page; release builds get no secret but the macOS signing credentials.
- Packaged builds unconditionally reject `--remote-debugging-port` (and `--remote-debugging-address` / `--remote-debugging-pipe`) and ignore all dev-mode overrides (`DEV_VITE_URL`, `DEV_HUB_SOURCE`, `DEV_BACKEND_DIR`, `UI_DIR`); unpackaged dev builds restrict CDP strictly to `127.0.0.1` and allow Vite asset proxying only to validated loopback origins.

## Testing

- `desktop/src/*.test.ts` (fake Electron, no network): the hub's lifecycle, deliberate dev restarts and channels, per-system menus and keys, the bridge, policies, close guards and the hub switch's questions (`hubSwitch.test.ts`: a cancelled switch keeps every window, its edits and the hub), notifications, the vault's prompts, `devMode.test.ts` (packaged app rejecting `--remote-debugging-port`, dev build loopback-only CDP binding, the Vite proxy, backend source filtering, and Hub restart preserving window references), `uiAssets.test.ts` (types, cache and security headers, `HEAD`, the app shell for client-side routes, `404` for a missing asset, traversal and symbolic links that lead out, the initiator's origin), `protocol.test.ts` (the UI's files to the shell, everything else to the hub) and `csp.test.ts`.
- `web/src/__tests__/` (`quitGuard`, `detachedWindow`: a switch's question keeps a detached window's tab, `desktop`, `zoom`, `drop`, `fullDiskAccess`); `backend/machine/housekeeping.test.ts` (privacy probes); `backend/hosts/bun/audit-file.test.ts` (the built-in hub's audit log rotated with one earlier file kept); publishing the built-in hub is tested with the publisher ([46](46-remote-mode.md#testing)).
- CI packages the unpacked app on Ubuntu, macOS and Windows; `e2e/tests/desktop.spec.ts` runs the unpackaged app on an isolated instance (no TCP listener, a terminal, an ssh login, a hub restart, a VS Code window).
