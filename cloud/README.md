# Cloud Account, Admin, Directory, Signaling & Push Relay

Self-contained Cloudflare Worker (Hono + D1 + Hibernatable Durable Objects + Workers Static Assets + optional Queues) and matching local Bun/SQLite server & mock OIDC IdP for self-hostable multi-device connectivity (`cloud.xxx.yy` or any custom domain).

## Structure

- `migrations/0001_init.sql` — D1/SQLite schema (`settings`, `users`, `sessions`, `device_codes`, `devices`, `hub_directory`, `pairing_sessions`, `hub_device_pairings`, `session_leases`, `signaling_tickets`, `push_subscriptions`, `push_deliveries`, `rate_limits`).
- `src/app.ts` — Unified Hono HTTP application shared verbatim between the Cloudflare Worker and local Bun server (`/health`, `/api/*`, `/v1/*`).
- `src/core/` — Runtime-agnostic core logic:
  - `crypto.ts` & `totp.ts` — PBKDF2-SHA256 (100k iterations) password hashing, AES-256-GCM secret encryption (`APP_SECRET`), HS256 JWTs, RFC 6238 TOTP (SHA-1, 6 digits, 30s ±1, anti-replay), and Ed25519 / P-256 PoP verification.
  - `auth.ts` & `users.ts` — Bootstrap first-admin setup, username/email + password login, TOTP MFA verification (5-failure session wipe, 10-minute `mfa_pending` cap), `HttpOnly; SameSite=Lax` cookie & Bearer sessions (stored only as SHA-256), and RFC 8628 Hub/CLI device-code authorization.
  - `oidc.ts` & `settings.ts` — D1-configured external OIDC SSO (discovery, PKCE `S256`, `nonce`, host-only signed `HttpOnly` state cookie, JWKS `RS256`/`ES256` & `HS256` verification, unverified-email hijack protection, cross-origin `CORS_ALLOWED_ORIGINS` redirect support).
  - `admin.ts` — Admin user management (create, role/status toggle, last-admin protection, MFA reset, cascading disable/delete with immediate DO socket kick) and site/OIDC settings management.
  - `devices.ts` & `directory.ts` — Account device registry (`desktop` | `mobile`), immediate cascading cloud revocation, and opt-in Hub directory publishing.
  - `pairing.ts` — QR pairing with strict 5-minute TTL, Ed25519 / P-256 Proof-of-Possession verification, and atomic single-winner confirmation.
  - `leases.ts` — Short-lived cloud discovery session authorization leases (hard 5-minute max TTL) with live revocation checks on every renewal.
  - `signaling.ts` & `signalingProtocol.ts` — Rate-limited one-time signaling tickets, short-lived ICE/TURN credentials (Cloudflare Realtime TURN API, coturn REST HMAC, or public STUN fallback), and validated SDP/ICE relay routing.
  - `push.ts` — Zero-knowledge Web Push relay accepting strictly `{ routingId, eventId, ciphertext }` (HPKE ciphertext from Hub; plaintext rejected), `eventId` deduplication, RFC 8291 `aes128gcm` encryption, and RFC 8292 `ES256` VAPID signing.
  - `urlGuard.ts` — Shared SSRF & redirect guard (`https:` only in production, blocks private/loopback/link-local/CGNAT hosts, enforces `redirect: 'error'`) for OIDC and Web Push outbound requests.
- `src/db/retention.ts` — Runtime-agnostic retention sweep (`pruneExpiredRecords`, run by the `*/15 * * * *` Worker cron and local Bun server).
- `src/do/hubSignaling.ts` — Hibernatable Durable Object (`HubSignalingDO`) maintaining per-Hub online presence, relaying SDP/ICE messages without in-memory state, and kicking revoked devices/accounts immediately (notifying the Hub even when a revoked client's signaling WS has already closed).
- `src/worker.ts` & `wrangler.toml` — Cloudflare Worker entry (`fetch`, `queue`, and `scheduled` cron pruning) and open-source Wrangler deployment template (verified free of personal IDs by `scripts/check.sh`).
- `web/` (`cloud/web/`) — Self-contained React + Vite Account & Admin Portal SPA (`/setup`, `/login`, `/device`, `/settings`, `/admin/users`, `/admin/settings`), built into `web/dist` and served by the Worker via `[assets]`.
- `local/server.ts`, `local/mock-oidc.ts`, `local/client.ts` — Local Bun + `bun:sqlite` server (with static `cloud/web/dist` serving), local mock OIDC IdP, and end-to-end debug client.

## Prerequisites for Cloudflare Deployment

- A Cloudflare account with a custom domain whose DNS is managed by Cloudflare (required for same-site cookies between `cloud.xxx.yy` and `mobile.xxx.yy`; `*.workers.dev` is on the Public Suffix List and cannot share cookies across subdomains).
- Dependencies installed from the repository root (`make deps`) and Wrangler authenticated:
  ```bash
  pnpm -C cloud exec wrangler login
  ```
- If your Wrangler login has access to multiple Cloudflare accounts, export `CLOUDFLARE_ACCOUNT_ID=<your-account-id>` before running the commands below (never commit `account_id` to `cloud/wrangler.toml`).
- **Cloudflare plan notes:** D1, Workers Static Assets, Cron Triggers, and SQLite-backed Durable Objects (`new_sqlite_classes = ["HubSignalingDO"]`) work on Cloudflare Workers Free and Paid plans. Cloudflare Queues (`PUSH_QUEUE`) is optional — if unavailable or `SKIP_PUSH_QUEUE=1`, Web Push delivery automatically falls back to inline `ctx.waitUntil()`.

## Configuration Reference

Committed `cloud/wrangler.toml` is a clean template. Your deployment-specific IDs, custom domain, and non-secret `[vars]` belong in git-ignored `cloud/wrangler.local.toml` (generated by `scripts/cloud-cf-config.sh`). Secrets are uploaded directly to Cloudflare with `wrangler secret put` (and never stored in `wrangler.local.toml`).

### Non-secret Runtime Variables (`[vars]` in `cloud/wrangler.local.toml`)

| Variable               | Required          | Default                         | Purpose                                                                                                                                                 |
| ---------------------- | ----------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`           | Recommended       | Request origin                  | Canonical HTTPS origin (e.g. `https://cloud.example.com`) used for CSRF checks, OIDC `redirect_uri`, and device-code `verification_url`.                |
| `COOKIE_DOMAIN`        | For same-site PWA | Host-only                       | Parent domain (e.g. `example.com`) so `HttpOnly; Secure; SameSite=Lax` session cookies are shared between `cloud.example.com` and `mobile.example.com`. |
| `CORS_ALLOWED_ORIGINS` | For same-site PWA | None                            | Comma-separated exact origins permitted for credentialed CORS & OIDC post-login redirects (e.g. `https://mobile.example.com`).                          |
| `STUN_URLS`            | Optional          | `stun:stun.cloudflare.com:3478` | Comma-separated `stun:`/`stuns:` URIs returned for WebRTC NAT traversal (set to `none` to disable STUN).                                                |
| `CF_TURN_KEY_ID`       | Optional          | Unset                           | Cloudflare Realtime TURN key ID (may be set as var or secret; pair with secret `CF_TURN_API_TOKEN`).                                                    |
| `TURN_URLS`            | Optional          | Unset                           | Comma-separated coturn `turns:`/`turn:` URIs (pair with secret `TURN_SHARED_SECRET`).                                                                   |
| `TURN_HMAC_ALG`        | Optional          | `SHA-1`                         | Coturn TURN REST HMAC algorithm: `SHA-1` (RFC/coturn default) or `SHA-256`.                                                                             |
| `VAPID_SUBJECT`        | Optional          | `mailto:push@…`                 | Contact URI (`mailto:` or `https:`) included in RFC 8292 VAPID JWTs for Web Push.                                                                       |

### Worker Secrets (`wrangler secret put --config wrangler.local.toml`)

| Secret                  | Required            | Purpose                                                                                                                                                                                                                                 |
| ----------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_SECRET`            | **Yes**             | Random 32+ byte secret deriving AES-256-GCM keys (encrypting D1 `totp_secret` and OIDC `client_secret`) and HS256 OIDC state JWTs. **Keep stable across deploys:** rotating it invalidates stored TOTP secrets and OIDC client secrets. |
| `BOOTSTRAP_SECRET`      | Initial setup only  | One-off secret required by `POST /api/setup` to create the first admin user; `/setup` permanently locks once an active admin exists.                                                                                                    |
| `CF_TURN_API_TOKEN`     | Recommended for NAT | Cloudflare Realtime TURN API token (paired with `CF_TURN_KEY_ID`).                                                                                                                                                                      |
| `TURN_SHARED_SECRET`    | Optional (coturn)   | Shared static-auth-secret for self-hosted coturn TURN REST credentials (paired with `TURN_URLS`).                                                                                                                                       |
| `VAPID_PUBLIC_KEY`      | Optional (Push)     | Base64url uncompressed 65-byte P-256 public key exposed by `GET /api/info` for Mobile PWA Web Push subscription.                                                                                                                        |
| `VAPID_PRIVATE_KEY_JWK` | Optional (Push)     | JSON-encoded P-256 JWK private key used to sign Web Push requests.                                                                                                                                                                      |

## Step-by-Step Deployment on Cloudflare Workers

Run all commands from the repository root.

### 1. Provision D1 (and optional Push Queue) and generate `cloud/wrangler.local.toml`

```bash
CF_DOMAIN=cloud.example.com \
PUBLIC_URL=https://cloud.example.com \
COOKIE_DOMAIN=example.com \
CORS_ALLOWED_ORIGINS=https://mobile.example.com \
VAPID_SUBJECT=mailto:admin@example.com \
make cloud-cf-init
```

- Set `SKIP_PUSH_QUEUE=1` to skip creating a Cloudflare Queue (push jobs deliver inline via `ctx.waitUntil()`).
- To regenerate `cloud/wrangler.local.toml` against an **existing** D1 database without creating a new one:
  ```bash
  CF_D1_ID=<your-d1-uuid> \
  CF_DOMAIN=cloud.example.com \
  PUBLIC_URL=https://cloud.example.com \
  COOKIE_DOMAIN=example.com \
  CORS_ALLOWED_ORIGINS=https://mobile.example.com \
  make cloud-cf-config
  ```
  (`scripts/cloud-cf-config.sh` also accepts `STUN_URLS`, `CF_TURN_KEY_ID`, `TURN_URLS`, `TURN_HMAC_ALG`, `VAPID_SUBJECT`, `CF_PUSH_QUEUE`, and `CF_PREVIEW_D1_ID`.)

### 2. Generate and upload Worker secrets

```bash
make cloud-cf-secrets
```

This generates and uploads `APP_SECRET` and `BOOTSTRAP_SECRET` (printed once — copy it for `/setup`), and optionally prompts for `TURN_SHARED_SECRET` (or `WITH_TURN=auto`) and P-256 VAPID keys (or `WITH_VAPID=1`).

### 3. Apply D1 schema migrations and deploy

```bash
cd cloud && pnpm exec wrangler d1 migrations apply DB --remote --config wrangler.local.toml && cd ..
make cloud-deploy
```

`make cloud-deploy` builds the Account & Admin Portal SPA (`cloud/web/dist`) and deploys the Worker, Durable Object (`HubSignalingDO`), static assets, cron trigger (`*/15 * * * *`), and optional queue bindings.

### 4. Verify deployment and bootstrap the first admin

```bash
curl -fsS https://cloud.example.com/health
curl -fsS https://cloud.example.com/api/info
```

Open `https://cloud.example.com/setup`, paste the `BOOTSTRAP_SECRET` printed in step 2, and create your first admin account. Once created, `/setup` permanently returns `409 setup_done`.

- **Optional external OIDC SSO:** sign in as admin, open `https://cloud.example.com/admin/settings`, fill in your IdP's `issuer`, `client_id`, `client_secret` (encrypted at rest in D1 with `APP_SECRET`), `scopes`, `admin_group`, `auto_register`, and `allow_email_link`, click **Test Discovery**, and register the displayed callback URL (`https://cloud.example.com/api/auth/oidc/callback`) at your IdP.
- **Optional 2FA (TOTP):** any user can enable TOTP authenticator MFA at `https://cloud.example.com/settings`.

## NAT Traversal (STUN & TURN)

ICE/TURN credential resolution order on `/v1/signal/tickets` and `/v1/turn/credentials`:

1. **Cloudflare Realtime TURN (recommended for managed deployments):** creates ephemeral STUN + UDP/TCP/TLS TURN/TURNS credentials via `POST https://rtc.live.cloudflare.com/v1/turn/keys/{keyId}/credentials/generate-ice-servers` (TTL clamped to ≤ 600s; falls back to coturn or STUN on upstream failure).
   - In the Cloudflare Dashboard, open **Realtime › TURN › Create** to create a TURN app and obtain its **Key ID** and **API Token**.
   - Store both as secrets (no code rebuild required):
     ```bash
     cd cloud
     pnpm exec wrangler secret put CF_TURN_KEY_ID --config wrangler.local.toml
     pnpm exec wrangler secret put CF_TURN_API_TOKEN --config wrangler.local.toml
     ```
2. **Self-hosted coturn (HMAC REST credentials):** set `TURN_URLS` (e.g. `turns:turn.example.com:5349?transport=tcp,turn:turn.example.com:3478?transport=udp`) in `cloud/wrangler.local.toml` and `TURN_SHARED_SECRET` matching coturn's `static-auth-secret`.
3. **Default public STUN fallback:** when neither TURN option is configured, the Worker returns `STUN_URLS` (`stun:stun.cloudflare.com:3478` by default). This works across full-cone/restricted-cone NATs; symmetric NATs, cellular carriers, and client-isolated Wi-Fi networks require TURN (option 1 or 2).

## Connecting a Hub (`veldr desktop` or `veldr serve`)

1. Ensure the Go/Pion WebRTC helper `veldr-rtc` is present beside the Hub executable (bundled automatically in Desktop builds; for headless development run `native/build.sh release rtc` or set `VELDR_RTC_BIN`).
2. In Desktop **Settings › Remote Access** (or headless `veldr serve --cloud-url https://cloud.example.com` / `VELDR_CLOUD_URL`), set `remote.cloud.url` to `https://cloud.example.com`.
3. Click **Sign in to Cloud** (RFC 8628 device-code flow) and approve the displayed code at `https://cloud.example.com/device`.
4. Enable **Publish to Cloud** (`remote.cloud.publish = true`) and pair phones via **Pair a Device › Cloud QR**.

## Upgrading, Previews & Operations

- **Deploy code updates:** pull the latest code, apply any new D1 migrations, and redeploy:
  ```bash
  cd cloud && pnpm exec wrangler d1 migrations apply DB --remote --config wrangler.local.toml && cd ..
  make cloud-deploy
  ```
- **Worker Previews:** set a separate `CF_PREVIEW_D1_ID` (must differ from production `CF_D1_ID`) when running `make cloud-cf-config`, then run `make cloud-preview`.
- **Live logs:** `cd cloud && pnpm exec wrangler tail --config wrangler.local.toml`.
- **Local Wrangler dev:** create git-ignored `cloud/.dev.vars` with `APP_SECRET=...` and `BOOTSTRAP_SECRET=...`, then run `make dev-cloud-worker` (`http://127.0.0.1:8787`).

## Development & Test Commands

From the repository root:

```bash
# Local Bun+SQLite Cloud server (:8787, dist/cloud-dev.db) + Portal Vite dev server (:5174)
make dev-cloud

# Build cloud/web and run real Cloudflare Worker locally (wrangler dev on :8787; secrets in cloud/.dev.vars)
make dev-cloud-worker

# Run Mobile PWA Vite dev server (:5175, proxying /api and /v1 to :8787)
make dev-mobile

# Run offline unit tests for Cloud Worker and Cloud Portal (the Mobile PWA's run in make test)
make test-cloud

# Run offline full-stack L4 test (Mobile + Local Cloud + Mock OIDC + real Hub + Go/Pion WebRTC + Noise IK)
native/build.sh release rtc && bun test e2e/cloud-mobile.test.ts
```

Package-level checks and utilities:

```bash
pnpm -C cloud test                 # runs `bun test test/` (zero network calls)
pnpm -C cloud/web test             # Portal SPA Vitest suite
pnpm -C cloud typecheck            # Worker TypeScript check
pnpm -C cloud/web typecheck        # Portal SPA TypeScript check
pnpm -C cloud format:check         # Worker Prettier check
pnpm -C cloud/web format:check     # Portal SPA Prettier check
cd cloud && bun run dev:local      # standalone local Bun server (HOST, PORT, CLOUD_DB_PATH)
cd cloud && bun run mock-oidc      # standalone local mock OIDC IdP
cd cloud && bun run debug:client   # end-to-end debug flow against an ephemeral in-process server
```

See [mobile/README.md](../mobile/README.md) to deploy the matching static Mobile PWA and [docs/deployment.md](../docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare) for the end-to-end architecture and real-device HTTPS testing workflow.
