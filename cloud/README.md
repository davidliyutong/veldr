# Cloud Account, Admin, Directory, Signaling & Push Relay

Self-contained Cloudflare Worker (Hono + D1 + Hibernatable Durable Objects + Workers Static Assets + optional Queues) and matching local Bun/SQLite server & mock OIDC IdP for self-hostable multi-device connectivity (`cloud.veldr.app` or any custom domain).

## Structure

- `migrations/0001_init.sql` — D1/SQLite schema (`settings`, `users`, `sessions`, `device_codes`, `devices`, `hub_directory`, `pairing_sessions`, `hub_device_pairings`, `session_leases`, `signaling_tickets`, `push_subscriptions`, `push_deliveries`, `rate_limits`).
- `src/app.ts` — Unified Hono HTTP application shared verbatim between the Cloudflare Worker and local Bun server (`/health`, `/api/*`, `/v1/*`).
- `src/core/` — Runtime-agnostic core logic:
  - `crypto.ts` & `totp.ts` — PBKDF2-SHA256 (100k iterations) password hashing, AES-256-GCM secret encryption (`APP_SECRET`), HS256 JWTs, RFC 6238 TOTP (SHA-1, 6 digits, 30s ±1), and Ed25519 / P-256 PoP verification.
  - `auth.ts` & `users.ts` — Bootstrap first-admin setup, username/email + password login, TOTP MFA verification (5-failure session wipe), `HttpOnly; SameSite=Lax` cookie & Bearer sessions (stored only as SHA-256), and RFC 8628 Hub/CLI device-code authorization.
  - `oidc.ts` & `settings.ts` — D1-configured external OIDC SSO (discovery, PKCE `S256`, `nonce`, host-only signed `HttpOnly` state cookie, JWKS `RS256`/`ES256` & `HS256` verification, unverified-email hijack protection, cross-origin `CORS_ALLOWED_ORIGINS` redirect support).
  - `admin.ts` — Admin user management (create, role/status toggle, last-admin protection, MFA reset, cascading disable/delete with immediate DO socket kick) and site/OIDC settings management.
  - `devices.ts` & `directory.ts` — Account device registry (`desktop` | `mobile`), immediate cascading cloud revocation, and opt-in Hub directory publishing.
  - `pairing.ts` — QR pairing with strict 5-minute TTL, Ed25519 / P-256 Proof-of-Possession verification, and atomic single-winner confirmation.
  - `leases.ts` — Short-lived cloud discovery session authorization leases (hard 5-minute max TTL) with live revocation checks on every renewal.
  - `signaling.ts` & `signalingProtocol.ts` — Rate-limited one-time signaling tickets, short-lived ICE/TURN credentials (Cloudflare Realtime TURN API, coturn REST HMAC, or public STUN fallback), and validated SDP/ICE relay routing.
  - `push.ts` — Zero-knowledge Web Push relay accepting strictly `{ routingId, eventId, ciphertext }` (HPKE ciphertext from Hub; plaintext rejected), `eventId` deduplication, RFC 8291 `aes128gcm` encryption, and RFC 8292 `ES256` VAPID signing.
- `src/db/retention.ts` — Runtime-agnostic retention sweep (`pruneExpiredRecords`, run by the `*/15 * * * *` Worker cron and local Bun server).
- `src/do/hubSignaling.ts` — Hibernatable Durable Object (`HubSignalingDO`) maintaining per-Hub online presence, relaying SDP/ICE messages without in-memory state, and kicking revoked devices/accounts immediately (notifying the Hub even when a revoked client's signaling WS has already closed).
- `src/worker.ts` & `wrangler.toml` — Cloudflare Worker entry (`fetch`, `queue`, and `scheduled` cron pruning) and open-source Wrangler deployment template (verified free of personal IDs by `scripts/check.sh`).
- `web/` (`cloud/web/`) — Self-contained React + Vite Account & Admin Portal SPA (`/setup`, `/login`, `/device`, `/settings`, `/admin/users`, `/admin/settings`), built into `web/dist` and served by the Worker via `[assets]`.
- `local/server.ts`, `local/mock-oidc.ts`, `local/client.ts` — Local Bun + `bun:sqlite` server (with static `cloud/web/dist` serving), local mock OIDC IdP, and end-to-end debug client.

## Commands

From the repository root:

```bash
# Local Bun+SQLite Cloud server (:8787, dist/cloud-dev.db) + Portal Vite dev server (:5174)
make dev-cloud

# Build cloud/web and run real Cloudflare Worker locally (wrangler dev on :8787; secrets in cloud/.dev.vars)
make dev-cloud-worker

# Run Mobile PWA Vite dev server (:5175, proxying /api and /v1 to :8787)
make dev-mobile

# Run offline unit tests for Cloud Worker, Cloud Portal, and Mobile PWA
make test-cloud

# Run offline full-stack L4 test (Mobile + Local Cloud + Mock OIDC + real Hub + Go/Pion WebRTC + Noise IK)
make build-rtc && bun test e2e/cloud-mobile.test.ts
```

Package-level checks and utilities:

```bash
pnpm -C cloud test                 # runs `bun test test/` (zero network calls)
pnpm -C cloud/web test             # Portal SPA Vitest suite
pnpm -C cloud typecheck            # Worker TypeScript check
pnpm -C cloud/web typecheck        # Portal SPA TypeScript check
pnpm -C cloud format:check         # Worker Prettier check
pnpm -C cloud/web format:check     # Portal SPA Prettier check
cd cloud && bun run dev:local      # standalone local Bun server (127.0.0.1:8787)
cd cloud && bun run mock-oidc      # standalone local mock OIDC IdP
cd cloud && bun run debug:client   # end-to-end debug flow against an ephemeral in-process server
```

## Self-Hosting on Cloudflare Workers

From the repository root (after `make deps` and `pnpm -C cloud exec wrangler login`):

1. Provision D1 (and optional `PUSH_QUEUE`, falling back to inline `ctx.waitUntil()` if unavailable or `SKIP_PUSH_QUEUE=1`) and generate git-ignored `cloud/wrangler.local.toml`:
   ```bash
   CF_DOMAIN=cloud.example.com \
   PUBLIC_URL=https://cloud.example.com \
   COOKIE_DOMAIN=example.com \
   CORS_ALLOWED_ORIGINS=https://mobile.example.com \
   make cloud-cf-init
   ```
   To regenerate `cloud/wrangler.local.toml` for an existing D1 database, run `CF_D1_ID=<your-d1-id> ... make cloud-cf-config` (`scripts/cloud-cf-config.sh`).
2. Generate and store required (`APP_SECRET`, one-off `BOOTSTRAP_SECRET`) and optional (`TURN_SHARED_SECRET`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY_JWK`) Worker secrets:
   ```bash
   make cloud-cf-secrets
   ```
   For NAT traversal across symmetric NAT / cellular / strict firewalls, configure **Cloudflare Realtime TURN** by creating a TURN app in the Cloudflare Dashboard (Realtime › TURN) and setting `CF_TURN_KEY_ID` + `CF_TURN_API_TOKEN` via `wrangler secret put` (or configure self-hosted coturn via `TURN_URLS` + `TURN_SHARED_SECRET`). Without TURN, the Worker defaults `STUN_URLS` to `stun:stun.cloudflare.com:3478` (set `STUN_URLS=none` to disable).
3. Apply D1 schema migrations:
   ```bash
   cd cloud && pnpm exec wrangler d1 migrations apply DB --remote --config wrangler.local.toml && cd ..
   ```
4. Build `cloud/web/dist` and deploy (API + Durable Object + Portal SPA assets + cron):
   ```bash
   make cloud-deploy
   ```
   (Set a separate `CF_PREVIEW_D1_ID` in `cloud/wrangler.local.toml` to deploy previews with `make cloud-preview`.)
5. Visit `https://cloud.example.com/setup` with the printed `BOOTSTRAP_SECRET` to create the initial admin account, then optionally configure external OIDC SSO in `/admin/settings`.

See [docs/deployment.md](../docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare) for pairing with a same-site static Mobile PWA (`make mobile-cf-config`, `make mobile-deploy`) and real-device HTTPS testing.
