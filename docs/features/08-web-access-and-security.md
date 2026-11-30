# 08 · Remote access, users and authorization

## Context

The hub is a server several paired clients reach at once over end-to-end encrypted hublink sessions, and whoever can use it controls shells on every machine. Device authentication is handled by Noise IK static keys registered in `paired_devices` (and restricted SSH `veldr dial` for non-owner pairing); what each authenticated user and device class may do is the hub's to decide.

## Goals / non-goals

Goals: no TCP listener or browser WebUI on headless hubs by default; several users working in one hub at the same time from desktop apps and the Mobile PWA; what each may do given by tag-based grants and device classes kept in the hub's SQLite database; safe fail-closed defaults when grants are unreadable; protection against hostile pages inside Electron and other local users; an audit trail. Non-goals: password login or reverse-proxy header authentication; exposing the desktop app's built-in hub on the network ([16](16-desktop-packaging.md)).

## Design

Headless `veldr serve` binds no TCP port by default and serves no browser WebUI: on Linux and macOS it listens exclusively on `<run>/client.sock` (mode `0600` in the `0700` host-local runtime directory) for Noise IK hublink sessions and local `pair`/`devices` commands ([46](46-remote-mode.md)); an opt-in WSS direct transport (`backend/shared/proto/hublink-transports/wss.ts`) can be wired explicitly when desired, carrying the same Noise IK handshake. The desktop app's built-in hub (`veldr desktop`) communicates over multiplexed stdio and listens on nothing ([16](16-desktop-packaging.md)). The threat model is in [SECURITY.md](../../SECURITY.md).

### Guardrails

In request order (`backend/kernel/http/guard.ts`, `app.ts`):

1. **Security headers** (`nosniff`, `Referrer-Policy: same-origin`, `Cross-Origin-Opener-Policy`).
2. **Host and Origin** against the built-in desktop origin (`https://<slug>.localhost`, or loopback/explicitly allowed desktop origins) using Electron's `initiatorOrigin` for desktop requests (refusing opaque sandboxed frames and cross-origin pages).
3. **Peer authentication & authorization** (`backend/kernel/hublink/`, `backend/kernel/access/`): remote requests carry `(Peer.user, Peer.deviceClass)` authenticated by Noise IK against `paired_devices`; a request whose user has no level is refused (`403 forbidden`, audited as `denied.access`), disallowed device classes get `403 device_class_denied`, and below `operate` every mutating route answers `403 forbidden` and terminals are observed only. Each feature's tests walk its routes as a viewer (`checkGuarded`), so an unguarded one fails.
4. **Terminal protocol allowlist** (`backend/features/terminals/allowlist.ts`): new herdr-core methods are closed by default.
5. **CSP** on the desktop app shell (`script-src 'self' 'wasm-unsafe-eval'`, `frame-ancestors 'self'`, `frame-src 'self'`).
6. **Audit log** (`--audit-log`) of security-relevant events, naming the authenticated hublink user.

The ssh control directory must be private ([02](02-multi-machine-transport.md)), and on machines nothing listens on TCP ([39](39-nodes.md#security)).

### Users and authorization

`backend/kernel/access`:

- **Users (`access_users`).** A remote request's user and device class come exclusively from its authenticated Noise IK paired-device session (`Peer.user`, `Peer.deviceClass` from `paired_devices`); no HTTP proxy identity header is trusted or read. Named users live in `access_users` in the hub's SQLite database (`id`, `name`, optional `default_level`, `disabled`, timestamps). Disabling a user denies all requests immediately, overriding wildcard `*` grants, and closes their open `/ws` sessions (`CloseCode.PolicyViolation`). Deleting a user removes their named rows from `access_grants` in the same transaction by default. Several paired clients are users of one hub at once and share its machines' terminals, layouts and chats.
- **Tag-based grants (`access_grants` & `access_resource_tags`).** A grant gives a subject (a user's id or `*` for every user) a level on resources matching a tag selector (`*` for every resource, a single tag such as `gpu`, `machine:m1`, `machine:*`, `workspace:*`, `plugin:git`, or a comma-separated multi-tag conjunction such as `gpu,prod` requiring every listed tag). Every machine, workspace and plugin automatically carries implicit identity tags (`<kind>:*`, `<kind>:<id>`) plus any custom tags stored in `access_resource_tags`; workspaces inherit their machine's tags. The table's first migration grants `*` `admin` on `*`, so every user has full access until changed; no command-line flag sets grants.
- **Levels.** A user's effective level on a resource is the highest of their `default_level` (if set in `access_users`) and all matching grants of that user and of `*` on the resource's tags. `view` reads what the hub shows: terminals observed, their screens without history, chats without the agents' standard error. `operate` also changes: mutating routes, terminal input and writing terminal core calls, chat commands, program windows' input, reconnecting machines. `admin` is the highest: the level of the default grant and of the desktop app's built-in hub windows (`client: 'desktop'`), which are always `admin` whatever the grants or disabled flags, since the app's main process vouches for them ([16](16-desktop-packaging.md)); access administration (`/api/access/*`), paired device management (`/api/devices*`), AI provider admin routes (`FeatureContext.admin`, [44](44-ai-providers.md)) and local-machine file access inside the hub state directory ([28](28-file-explorer.md)) require `admin`.
- **Live reload without restart.** All mutations through the admin REST API (`/api/access/users`, `/api/access/grants`, `/api/access/tags`, `/api/access/pair-requests`) persist durably to SQLite, update the in-memory `Access` policy immediately without restarting the hub, write structured audit entries (`access.*`), and reconcile open `/ws` pages via `Pages.reconcileAccess`—closing revoked or disabled users at once, updating live page levels, and broadcasting `{t: "access", rev, kind, level}` so UI clients refresh per-resource capabilities via `GET /api/access/capabilities`.
- **Device classes (`desktop` | `mobile`).** `Access.evaluate` combines user status, tag-based level and `DeviceClass` (`desktop` | `mobile`) against backend operation categories (`backend/kernel/access/target.ts`). `desktop` clients permit the full operation set; `mobile` clients (v1) allow only `attention`, `chat` and `terminal` operations and are denied `files`, `vault`, `vscode`, `gui`, `forward`, `access` and hub management (`403 device_class_denied`, audited as `denied.device_class`), even for `admin` users.
- **Pending pairing requests (`access_pending_pair_requests`).** Unknown devices connecting via restricted SSH `dial` (`command="veldr dial --instance X",restrict`, which always prefixes `DIAL_RELAY_MAGIC` and never gains `socket-owner` privileges) enter `mode: 'pairing'` and may only submit pending pairing requests bounded to at most 16 active entries with a 24-hour TTL (expired entries are pruned automatically; re-submissions from an existing public key update metadata without consuming a slot or extending expiry). Administrators review, approve (binding the device to an active user in `access_users` via the `onPairApproved` hook for `paired_devices`), or reject pending requests in **Settings → Access** or via `/api/access/pair-requests`.
- **Checks & capability API.** The HTTP front (`backend/kernel/http/app.ts`) resolves each request's resource tags and operation category, evaluates `Access.evaluate`, sets `c.var.level`, `c.var.hubLevel`, `c.var.deviceClass` and `c.var.resourceTags`, and refuses missing access (`403 forbidden`, audited as `denied.access`) or disallowed device classes (`403 device_class_denied`, audited as `denied.device_class`). Tag-scoped users without a global `*` grant may still read discovery endpoints (`GET /api/config`, `GET /api/backend/config`, `GET /api/access/capabilities`, `GET /api/machines`, `GET /api/settings`, `GET /api/backend/settings`, `GET /api/keybindings`, `GET /ws` and UI assets) while machine and plugin routes enforce their tag-scoped levels. `GET /api/access/capabilities` (also embedded in `GET /api/config` and `GET /api/backend/config`) returns the caller's effective global level, allowed operations and per-resource capabilities for machines, workspaces and plugins so `web/src/access.ts` and the UI show or disable controls accurately. What the hub does by itself (starting a machine's terminal core, history captures, usage refreshes) is the hub's, not a user's, and is not checked.

## Alternatives considered

| Option | Why not |
| --- | --- |
| Browser WebUI behind a reverse proxy with identity headers | Leaves an unauthenticated loopback TCP surface, requires per-deployment proxy/origin/secret setup, and exposes same-origin VS Code framing risks; Noise IK hublink over `client.sock` + isolated desktop `WebContentsView`s remove the entire class of threats. |
| A read-only flag on the command line | One level for every user of a hub; a user's level is the hub's to keep, by user and by tag. |
| Levels fixed per route kind (a role list) | Tags let one user operate some machines and only view others without a role per combination. |
| Blocklist of terminal core methods | New methods would be open by default. |

## Failure modes

- **Grants that cannot be read** (an unsafe database file): logged; remote hublink sessions have no level, so every request answers `403 forbidden` (fails closed); the desktop app's built-in hub windows keep `admin`.
- **Revoked device or disabled user**: immediately disconnects active hublink and `/ws` sessions (`CloseCode.PolicyViolation`).
- **Owner locked out by misconfigured grants**: `veldr pair` over local `client.sock` (`socket-owner`, never reachable via `veldr dial`) restores `owner` as an enabled `admin`.

## Security

No browser-facing TCP port is bound by default; local Unix socket access (`<run>/client.sock`, mode `0600` in a `0700` directory) isolates the hub from other local users on the host, while `DIAL_RELAY_MAGIC` prevents restricted SSH callers from reaching `socket-owner` commands. See [SECURITY.md](../../SECURITY.md) for the full threat model.

## Testing

`backend/kernel/access/access.test.ts` (levels, tag-based grants, multi-tag selectors, `access_users` CRUD, live reload, device class policy, pending pairing request 16-item cap and 24h expiry, SQLite v1→v2 migrations and read-only newer databases), `backend/kernel/access/routes.test.ts` (`/api/access/*` admin-only guards, capability API, immediate HTTP and `/ws` live enforcement, mobile `device_class_denied` and audit entries), `web/src/__tests__/access.test.tsx` (per-resource capability helpers, live updates, Access management UI and per-machine Settings gating), `backend/kernel/http/http.test.ts` and `backend/kernel/hub.test.ts` (guards, CSP, requests without a level, Noise IK peer identity enforcement), `backend/hosts/bun/serve.test.ts` (headless `client.sock`-only startup with zero TCP listeners), `backend/kernel/hublink/hublink.test.ts` (Noise IK authentication, `DIAL_RELAY_MAGIC`, `socket-owner`, revocation), every feature's guarded-routes test, `backend/features/vscode/hub.test.ts` (switch gating), `backend/features/terminals/terminals.test.ts` (allowlist, viewers' terminals).
