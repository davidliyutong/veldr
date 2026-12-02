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
  - `signaling.ts` & `signalingProtocol.ts` — Rate-limited one-time signaling tickets, short-lived TURN REST HMAC credentials, and validated SDP/ICE relay routing.
  - `push.ts` — Zero-knowledge Web Push relay accepting strictly `{ routingId, eventId, ciphertext }` (HPKE ciphertext from Hub; plaintext rejected), `eventId` deduplication, RFC 8291 `aes128gcm` encryption, and RFC 8292 `ES256` VAPID signing.
- `src/do/hubSignaling.ts` — Hibernatable Durable Object (`HubSignalingDO`) maintaining per-Hub online presence, relaying SDP/ICE messages without in-memory state, and kicking revoked devices/accounts immediately.
- `src/worker.ts` & `wrangler.toml` — Cloudflare Worker entry (`fetch`, `queue`, and `scheduled` cron pruning) and open-source Wrangler deployment template.
- `local/server.ts`, `local/mock-oidc.ts`, `local/client.ts` — Local Bun + `bun:sqlite` server (with static `cloud/web/dist` serving), local mock OIDC IdP, and end-to-end debug client.

## Commands

```bash
# Run offline unit & integration tests (zero network calls)
cd cloud && bun test

# TypeScript check
cd cloud && pnpm run typecheck

# Format check
cd cloud && pnpm run format:check

# Start local server (127.0.0.1:8787)
cd cloud && bun run dev:local

# Run full end-to-end debug flow against an ephemeral in-process server
cd cloud && bun run debug:client
```

## Self-Hosting on Cloudflare Workers

1. Provision a D1 database (`wrangler d1 create veldr-cloud`).
2. Generate git-ignored `cloud/wrangler.local.toml`:
   ```bash
   CF_D1_ID=<your-d1-id> \
   CF_DOMAIN=cloud.example.com \
   PUBLIC_URL=https://cloud.example.com \
   COOKIE_DOMAIN=example.com \
   CORS_ALLOWED_ORIGINS=https://m.example.com \
   scripts/cloud-cf-config.sh
   ```
3. Apply migrations: `wrangler d1 migrations apply veldr-cloud --remote -c cloud/wrangler.local.toml`.
4. Set required secrets:
   - `wrangler secret put APP_SECRET -c cloud/wrangler.local.toml`
   - `wrangler secret put BOOTSTRAP_SECRET -c cloud/wrangler.local.toml`
   - Optional: `TURN_SHARED_SECRET`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY_JWK`.
5. Build the portal UI (`cloud/web/dist`) and deploy: `wrangler deploy -c cloud/wrangler.local.toml`.
6. Visit `https://cloud.example.com/setup` to create the initial admin account.
