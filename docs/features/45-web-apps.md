# 45 · Desktop Web Apps and identity pools

## Context

In the desktop app, users keep long-lived web tools (chat assistants, cloud consoles, dashboards, local dev servers) open beside terminals and code. Running everything in one browser session mixes work and personal accounts, while Electron's `<webview>` tag couples lifecycle, popups, and focus to renderer DOM nodes. Native `WebContentsView` panes managed by the main process separate web-app definitions on the UI side from local persistent login partitions in the desktop shell.

## Goals / non-goals

Goals:

- Native browser tabs in the desktop app backed by Electron `WebContentsView` (`desktop/src/browserHost.ts`), with smooth placement, detach reparenting without reload, DevTools, and app shortcut forwarding.
- A many-to-many **identity pool** (`profiles`) and **Web Apps** (`apps`) available in the desktop app: any App can be opened with its default profile or any other profile, and multiple profiles stay signed in side by side.
- Clean separation of state: definitions belong to the local UI side; login cookies and storage stay locally in the desktop shell's partitions; workspace layouts store opaque IDs only.
- Bounded memory and disk usage via shared lifecycle tiers, partition cleanup, and a bounded local favicon cache.

Non-goals:

- Syncing Web App definitions or login cookies across computers.
- Web Apps or identity profiles in browser clients (where `hostCaps().webApps` is false and browser panes fall back to sandboxed iframes).
- Autonomous agent interaction with web pages (deferred to separate work).

## Design

**Definitions on the UI side (`backend/kernel/webapps`).** Web Apps and identity profiles live in `web-apps.json` (mode `0600`) beside `settings.json` in the built-in Hub's state directory: `{version: 1, apps: [{id, name, url, profile?}], profiles: [{id, name, color}]}`. Both lists are capped at 64 entries. Every ID matches `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`, and every URL passes `safeWebUrl` (`http:` or `https:` only, no credentials or control characters, never the Hub's own origin or `*.<slug>.localhost`). `GET /api/web-apps` and `PUT /api/web-apps` are owned by the UI side and accept `client: 'desktop'` only (`404` for browsers); writes audit `webapps.set` with counts only (never URLs) and push `{t: 'webApps', rev}` over `/ws` to desktop windows.

**Identity pool and partitions (`desktop/src/webApps.ts`, `desktop/src/policy.ts`).** Profiles and Apps are many-to-many: an App optionally names a default `profile`, and users can open any App or regular browser tab under the Default profile (`persist:browser`) or any named profile (`persist:profile-<id>`). The main process syncs the active profile whitelist from the built-in Hub's `/api/web-apps` on startup, on every `/ws` `webApps` push (`desktop/src/follow.ts`), and on `profiles.sync`. Requests to create or materialize a view for an unknown or deleted profile ID are refused (`unknown_profile` / `deleted_profile`). Every browser partition shares one uniform session policy:

- Only the `fullscreen` permission is granted; camera, microphone, notifications, geolocation, clipboard reads, and passkeys are denied.
- System DNS resolver (`app.configureHostResolver({ enableBuiltInResolver: false })`), system proxy settings, and Chromium's default certificate verification apply unchanged.
- No preload script is attached, `sandbox: true`, `contextIsolation: true`, `webSecurity: true`, and `webviewTag: false` (`browserViewPreferences`).

**Layout stores IDs only.** Workspace layouts record only opaque references (`{plugin: 'browser', kind: 'page', id, app, profile?}` for Apps and `{…, profile?}` for dev pages) — never App URLs, profile names, credentials, or port-forward grants. When a layout references an unknown or deleted App or profile ID, the main process refuses to create the partition and the UI presents a placeholder offering to open with the Default profile.

**Native views, placement, shortcuts, and reparenting (`desktop/src/browserHost.ts`, `web/src/host/`).** Each browser tab maps to a `WebContentsView` registered under `(windowId, viewId)` and created lazily on its first visible placement. The renderer sends `browser.place(viewId, rect | null)` over the contract; the main process multiplies CSS coordinates by the window's zoom/scale factor (`scaleBounds`) and calls `setBounds`, or hides the view on `null` (such as when a `[data-float]` overlay intersects the slot). Navigation state (`url`, `title`, `favicon`, `loading`, `canGoBack`, `canGoForward`, `error?`) and keyboard focus (`browser.viewFocus`) are pushed back over contract `event` channels. Each window registers up to 64 canonical app shortcut strokes (`browser.setShortcuts`); matching `before-input-event` keydowns are prevented in the guest, focus moves to the host window, and `browser.shortcut` forwards the stroke (while `Meta`/`Alt` `keyUp` continues relaying `browser.keyUp` for swipe and push-to-talk). Detaching or docking a tab calls `browser.reparent`, moving the live `WebContentsView` between windows without reloading.

**Popups (`window.open` and `window.close`).** In `setWindowOpenHandler`, popups must pass `safeWebUrl` and a per-view rate limit of at most 3 popups per 10 s (`popupGate`). Allowed popups return `action: 'allow'`, `outlivesOpener: true`, hardened `overrideBrowserWindowOptions` for the opener's partition, and a `createWindow` callback that adopts the pre-wired `WebContents` into a new `WebContentsView` in the same window — preserving `window.opener` for OAuth flows while inheriting the opener's profile. The main process notifies the window with `browser.popupOpen` (which opens a tab without granting any port forward). When the popup calls `window.close()`, its `WebContents` destroys, the main process refocuses the opener view, and emits `browser.popupClosed`.

**DevTools (`browser.devtools`).** Opening DevTools verifies that `viewId` belongs to the calling window before opening detached DevTools (`mode: 'detach'`).

**Lifecycle and retention (`desktop/src/viewLifecycle.ts`, `desktop/src/webApps.ts`).** Hidden views follow tiered reclamation:

- Up to 3 hidden views remain loaded and unfrozen; hiding a 4th immediately freezes the oldest non-exempt hidden view.
- Any non-exempt hidden view freezes after 2 min via CDP `Page.setWebLifecycleState('frozen')` and unfreezes (`'active'`) on show, navigate, reload, focus, or DevTools open.
- Non-exempt hidden views unload after 15 min (destroying the `WebContentsView` while keeping metadata so re-showing reloads the URL). App tabs (`isApp: true`) unload only when beyond the 6 most recently shown App tabs.
- Views playing audio, with DevTools open, or with active downloads are never frozen or unloaded.
- Closing a tab (`browser.destroy`), deleting a workspace, deleting a profile, or closing a window destroys its views immediately.
- Deleting a profile (`profiles.deletePartition`, main window only, or removal detected on `/api/web-apps` sync) destroys live views in that profile, clears Electron storage and cache, and deletes `<userData>/Partitions/profile-<id>`. On startup, once `/api/web-apps` sync succeeds, orphaned `profile-*` directories are deleted automatically.
- Favicons from `page-favicon-updated` are fetched safely via the view's own session (refusing the Hub origin and non-image MIME types) and cached locally under `<userData>/browser-favicons/` (mode `0700`/`0600`), bounded to 64 icons and 32 KiB per icon with LRU eviction.

**User-Agent and sign-in compatibility (`desktop/src/policy.ts`).** By default, browser sessions strip `Electron/…` and the product name from the Chromium User-Agent so sites treat the pane as standard Chromium. Requests and navigations to `accounts.google.com` preserve `Electron/…` (while still stripping the product name) so Google's sign-in flow succeeds. Before `app.whenReady()`, `applyBrowserSwitches` disables `FedCm` on every platform and disables macOS platform passkey authenticators (`WebAuthenticationMacOsPasskeys`, `WebAuthenticationTouchIdAuthenticator`) on macOS.

## Alternatives considered

| Option | Why not |
| --- | --- |
| Keeping `<webview>` with `webviewTag: true` | Deprecated Electron architecture; cannot reparent across windows without reload, lacks `createWindow` + `outlivesOpener` popup support, and couples guest lifecycle to renderer DOM. |
| Accepting arbitrary `persist:profile-*` strings from the renderer | A compromised layout or script could spawn unbounded disk partitions or reach unapproved storage; whitelisting against the built-in Hub's `/api/web-apps` keeps partitions bounded and auditable. |
| Storing App URLs and profile names in machine layouts | Layouts are shared on nodes and writable by page scripts; storing IDs only keeps definitions local to the desktop UI side and prevents cross-client URL/credential injection. |
| Unconditionally stripping `Electron/` on every host | Google's `accounts.google.com` rejects disguised embedded browsers unless `Electron/` is preserved on that host and FedCM is disabled. |

## Failure modes

- **Unknown or deleted profile ID**: `browser.create` returns `{ok: false, error: 'unknown_profile' | 'deleted_profile'}` without creating a view or partition; open tabs of a deleted profile are torn down immediately.
- **Built-in Hub unavailable at startup**: `ProfileWhitelist.sync()` fails closed without sweeping `Partitions/`, so transient startup errors never delete valid profile directories.
- **Oversized or invalid favicon**: icons over 32 KiB, non-image MIME types, or URLs failing `safeWebUrl` are aborted and ignored without updating the cache.
- **Popup flood or unsafe popup target**: more than 3 popups in 10 s or any URL outside `safeWebUrl` is denied at `setWindowOpenHandler`.
- **Cross-window DevTools or reparent attempt**: `browser.devtools` rejects views owned by another window; `browser.reparent` requires the caller to be either the current owner or destination window.

## Security

See [SECURITY.md](../../SECURITY.md) rows for desktop IPC validation, browser panes, and `/api/web-apps`: `webviewTag` is disabled on every window, browser views run sandboxed without a preload, named profile partitions require built-in Hub whitelist membership, `safeWebUrl` blocks `<slug>.localhost` and all `*.<slug>.localhost` subdomains (including isolated VS Code origins), popups are rate-limited and never grant port forwards, and `profiles.deletePartition` is restricted to the main window's top-level frame.

## Testing

- `desktop/src/browserHost.test.ts`: lazy creation, scaled placement, nav state & favicon capture, 64-shortcut forwarding & `Meta`/`Alt` keyUp, detach reparenting without reload, DevTools window-ownership check, lifecycle freeze/unload tiers & exemptions (audio, DevTools, downloads, top-6 App tabs), popups (`createWindow` + `outlivesOpener`, `window.close()` refocus, 3/10 s limit, `safeWebUrl`), and uniform session/UA policy.
- `desktop/src/webApps.test.ts`: profile whitelist sync, refusal of unknown/deleted profiles, partition clearing on deletion, startup orphan `profile-*` sweep (including symlink safety and failed-sync protection), and 64-icon / 32 KiB LRU `FaviconCache`.
- `desktop/src/policy.test.ts`, `desktop/src/preload.test.ts`, `web/src/__tests__/host.test.ts`: `webviewTag: false`, `browserViewPreferences`, `safeWebUrl`, UA rules, FedCM/macOS passkey switches, Step 2 IPC contract validation, and `hostCaps()`.
- `backend/kernel/webapps/webapps.test.ts`: `/api/web-apps` routes, desktop-only guard, `0600` persistence, `safeWebUrl`, audit metadata, and `/ws` broadcasts.
