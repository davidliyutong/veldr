# 08 · Web access, users and authorization

## Context

The hub is a server several users reach at once from other devices, and whoever can use it controls shells on every machine. Authentication is left to a reverse proxy the user already runs (Tailscale, Caddy or nginx with an identity provider); what each authenticated user may do is the hub's to decide.

## Goals / non-goals

Goals: browser or PWA access; several users working in one hub at the same time; what each may do given by grants on tags, kept in the hub's database; safe defaults when the proxy is missing or misconfigured; protection against hostile pages and other local users; an audit trail. Non-goals: a login of the hub's own; TLS termination; a web service from the desktop app ([16](16-desktop-packaging.md)).

## Design

The hub serves the UI, its API and the code-server proxy on `127.0.0.1:7780` by default; the desktop app's hub listens on nothing ([16](16-desktop-packaging.md)). The threat model is in [SECURITY.md](../../SECURITY.md).

### Guardrails

In request order (`backend/kernel/http/guard.ts`, `app.ts`):

1. **Security headers** (`nosniff`, `Referrer-Policy: same-origin`, `Cross-Origin-Opener-Policy`).
2. **Proxy secret** (`--proxy-secret-file`) on every request not from a same-host browser, compared in constant time.
3. **Host and Origin** against `--allowed-origin` or loopback (DNS rebinding, cross-site WebSocket hijacking).
4. **The user's level** from the hub's grants ([below](#users-and-authorization)): a request whose user has none is refused (`403 forbidden`, audited as `denied.access`); below `operate` every mutating route answers `403 forbidden` and terminals are observed only. Each feature's tests walk its routes as a viewer (`checkGuarded`), so an unguarded one fails.
5. **Terminal protocol allowlist** (`backend/features/terminals/allowlist.ts`): new herdr-core methods are closed by default.
6. **CSP** on every page (`script-src 'self' 'wasm-unsafe-eval'`, `frame-ancestors 'self'`).
7. **Audit log** (`--audit-log`) of security-relevant events, with the proxy's user header.

A non-loopback `--listen` needs a proxy secret or `--insecure-listen`, and the ssh control directory must be private ([02](02-multi-machine-transport.md)). On machines nothing listens on TCP ([39](39-nodes.md#security)).

### Users and authorization

`backend/kernel/access`:

- **Users.** A request's user is read strictly from the single header `--user-header` names (`backend/kernel/audit.ts`, validated as an RFC 9110 header field name at startup by `userHeaderRefusal` in `backend/hosts/bun/serve.ts`), with no default fallback header list. When `--user-header` is unset or the header is absent or blank, the request has no name and matches only `*` grants—all other identity headers (e.g. `Tailscale-User-Login`, `X-Forwarded-User`, `X-Auth-Request-User`, `Remote-User`, `X-Forwarded-Email`, `Cf-Access-Authenticated-User-Email`) are ignored so a client cannot spoof a higher-priority header the proxy did not strip. If the grants table names specific users while `--user-header` is unset, the hub logs a startup warning (`Access.hasNamedSubjects`). Several users are clients of one hub at once and share its machines' terminals, layouts and chats.
- **Grants.** A grant gives a subject, a user's name or `*` for every user, a level on the resources that carry a tag, or `*` for every resource. They are rows of `access_grants` in the hub's database ([38](38-sqlite-state.md)), read when the hub starts; no flag of the command line sets them. The table's first migration grants `*` `admin` on `*`, so every user has full access. Resources carry no tags of their own, so the grants on `*` decide.
- **Levels.** A user's level is the highest of the grants of that user and of `*` that apply. `view` reads what the hub shows: terminals observed, their screens without history, chats without the agents' standard error. `operate` also changes: every mutating route, terminal input and writing terminal core calls, chat commands, program windows' input, reconnecting machines. `admin` is the highest: the level of the default grant and of the desktop app's windows, which are `admin` whatever the grants, since the app's main process vouches for them ([16](16-desktop-packaging.md)); AI provider admin routes (`FeatureContext.admin`, [44](44-ai-providers.md)) and local-machine file access inside the hub state directory ([28](28-file-explorer.md)) require `admin`.
- **Checks.** The HTTP front gives each request its level (`c.var.level`); `mutating` and `writable` refuse below `operate`; the pages' channel, the terminal protocol, the chats' WebSocket and program windows take the level of the request that opened them. What the hub does by itself (starting a machine's terminal core, history captures, usage refreshes) is the hub's, not a user's, and is not checked.

### VS Code on the UI's origin

code-server is proxied on the UI's own origin, so a script in it can do what the page can on every machine. VS Code is therefore off by default, with a switch per kind of client ([05](05-vscode-panes.md)): `plugins.vscode.enabled` for the desktop app, `plugins.vscode.browser` for browsers after the user confirms the risk. A request is the desktop app's only when the app's main process hands it over (`backend/kernel/http/app.ts`).

## Alternatives considered

| Option | Why not |
| --- | --- |
| Built-in password login | Proxies do it better (SSO, 2FA, device trust). |
| A read-only flag on the command line | One level for every user of a hub; a user's level is the hub's to keep, by user and by tag. |
| Levels fixed per route kind (a role list) | Tags let one user operate some machines and only view others without a role per combination. |
| Blocklist of terminal core methods | New methods would be open by default. |
| One VS Code switch for every client | A desktop opt-in would enable VS Code in browsers that never accepted the risk. |
| code-server on an origin of its own | Every deployment would need a second host or port, certificate and proxy rule. |

## Failure modes

- **Missing `--allowed-origin`**: the proxy's requests get 403 (fails closed).
- **Grants that cannot be read** (an unsafe database file): logged; no browser has a level, so every request answers `403 forbidden` (fails closed); the desktop app's windows keep `admin`.
- **No user header** (`--user-header` unset, or the configured header absent/blank): all other identity headers are ignored and the request matches only `*` grants (with a startup warning if named-subject grants exist without `--user-header`).
- **Plain HTTP over a LAN address**: VS Code webviews, the clipboard and notifications need HTTPS.

## Security

The hub trusts requests from its own host's loopback, their user header included: they need no proxy secret, so a program of the hub's host acts as the user it names. This is the accepted risk of a loopback port ([SECURITY.md](../../SECURITY.md)); keep the hub on loopback and let only the authenticating proxy reach it from elsewhere.

## Testing

`backend/kernel/access/access.test.ts` (levels, grants, the database, `hasNamedSubjects`), `backend/kernel/http/http.test.ts` and `backend/kernel/hub.test.ts` (guards, CSP, requests without a level, single `--user-header` enforcement and spoofed header rejection), `backend/hosts/bun/serve.test.ts` (`userHeaderRefusal` and startup warning), every feature's guarded-routes test, `backend/features/vscode/hub.test.ts` (per-client switches), `backend/features/terminals/terminals.test.ts` (allowlist, viewers' terminals).
