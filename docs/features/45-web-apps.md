# 45 · Desktop Web Apps and identity pools

In the desktop app, browser tabs are native views of the main process, and users keep long-lived web tools (chat assistants, consoles, dashboards, development servers) as Web Apps, each opened under any of several identity profiles, so work and personal sign-ins stay apart and several stay signed in side by side.

## Context

A browser pane shows any web page, not the app: whatever the app grants a page it grants without a prompt, since the app has none. Electron's `<webview>` ties a page's lifecycle, popups and focus to a renderer's DOM node. Workspace layouts live on nodes and are written by pages' scripts, so they cannot be trusted with addresses or storage names.

## Decisions

### Views and where things live

- **Tabs are `WebContentsView`s managed by the main process** (`desktop/src/browserHost.ts`). Rejected: `<webview>` (deprecated architecture; no reparenting across windows without a reload, no `createWindow` with `outlivesOpener` for popups, a guest's lifecycle tied to the renderer's DOM).
- **Definitions are the UI side's, sign-ins the shell's.** Web Apps and profiles are a file of the built-in hub (`web-apps.json`, served to the desktop client only); cookies and storage stay in the shell's partitions on that computer. Non-goals: syncing either across computers, and Web Apps or profiles outside the desktop app.
- **Layouts store ids only**, never an app's address, a profile's name or a credential, so a layout written elsewhere cannot point a view at another address or storage.
- **Partitions exist only for profiles the built-in hub lists**: the main process refuses an unknown or deleted profile id, so neither a layout nor a script can make partitions without bound. Rejected: accepting any `persist:profile-*` from the renderer. The sweep of orphaned partition directories runs only after a successful sync, so a hub that fails at startup deletes nothing.
- **Profiles and apps are many-to-many**: an app names a default profile and opens under any other.

### What a page may do

- **Only what a browser grants every page without asking**: full screen and sanitized clipboard writes (`GUEST_PERMISSIONS`, `desktop/src/policy.ts`). Rejected: denying clipboard writes too, which broke every site's Copy button while keyboard copy and `execCommand('copy')` still wrote; granting clipboard reads, which would let a page read whatever the user copied elsewhere (passwords, keys). A page sees the clipboard only when the user pastes.
- **The app's shortcuts never take a page's editing keys**: no default binding is among the strokes a view gives up to the app, so copy, cut, paste and select-all reach the page.
- **Passkeys are refused at once on macOS and Linux** with a Permissions-Policy appended to every document of a browser view: Electron 45 shows no WebAuthn UI of its own, so a request waited with nothing on screen past its own timeout, while a refusal lets the site fall back to passwords. Windows keeps them, through the system's WebAuthn dialog. Rejected: Chromium feature flags (Chromium 156 has none that turns hybrid off); disabling WebAuthn app-wide (it would leave the app's own windows without it).
- **Popups keep `window.opener`** for sign-in flows, open under the opener's profile, and are rate-limited and checked like any address; a popup never grants a port forward.

### One User-Agent per session

- **A session has one User-Agent for every page, frame, redirect, request and popup**, never chosen per address. Rejected: a User-Agent per address (`Electron/…` kept for Google's sign-in only), which changed the User-Agent within one sign-in flow and made headers, `navigator.userAgent` and frames disagree (seen as a Cloudflare challenge loop on ChatGPT's "Continue with Google" with a stale `Electron/` in `navigator.userAgent`). Rejected: rewriting only the request header, which leaves the page's `navigator.userAgent` another value.
- **`standard` by default**: Chromium's own string without `Electron/…` and the app's name. Sites outside Google refuse or degrade browsers they see as embedded, and popups and service workers can have only the app-wide fallback User-Agent, which must be what most sessions have. `embedded` (keeping `Electron/…`) is for a site that asks the browser to say what it is, on that app's own profile; the Default profile is always `standard`.
- **The option is a Web App's**, not a profile's: it belongs to the app whose site needs it, and a profile has the value its apps agree on.

### Views on screen

- **A view gives way to a toast instead of hiding** (`besideFloat`, `web/src/lib/nativeViews.ts`): a native view is drawn over the page, so it hides under any other float, but a toast shows for seconds unasked (Undo Close, a failure), and hiding blanked the page each time and kept a view not yet created from loading until the toast left.
- **Hidden views freeze and then unload in tiers**, except views playing audio, with DevTools open or downloading; the bounds are in [deployment](../deployment.md#remote-resources).

### Icons

- **An `auto` icon is fetched through the app's own profile session**, the profile's cookies sent only to the app's own site, the local machine and network reached only for an app that is itself there, every fetch bounded (`desktop/src/webAppIcons.ts`).
- **Only raster images typed by their bytes** (PNG, JPEG, ICO, WebP of at most 32 KiB) become icons or are stored in `web-apps.json`; never SVG, which may carry script.

## Invariants

- `webviewTag` is off on every window; browser views run sandboxed, context-isolated, without a preload.
- A `WebContents` that Electron reports destroyed takes its entry away only when it is still the entry's own and the host did not close it: Electron reports a closed one after `close()` returns, when the entry may already hold another (`browser/viewWiring.ts`).
- No address a page or a definition gives reaches the hub's own origin or a `*.<slug>.localhost` origin (`safeWebUrl`).

## Security

[SECURITY.md](../../SECURITY.md) has the rows for browser panes, desktop IPC and `/api/web-apps`.
