# Cloud Account, Directory, Signaling & Push Relay

Self-contained Cloudflare Worker (D1 + Hibernatable Durable Objects + Queues) and matching local Bun/SQLite debug signaling server & client for multi-device connectivity (`PLAN.md` §8.2–§8.4).

## Structure

- `migrations/0001_init.sql` — D1/SQLite schema (`accounts`, `email_otps`, `device_codes`, `oidc_states`, `account_sessions`, `devices`, `hub_directory`, `pairing_sessions`, `hub_device_pairings`, `session_leases`, `signaling_tickets`, `push_subscriptions`, `push_deliveries`, `rate_limits`).
- `src/core/` — Runtime-agnostic core logic shared verbatim between Cloudflare Worker and local debug server:
  - `auth.ts` — Email OTP (short-lived, single-use, separate send/verify rate limits), headless CLI device-code login, `Secure; HttpOnly; SameSite=Lax` cookie & bearer sessions.
  - `oidc.ts` — OIDC discovery, PKCE (`S256`), login-CSRF state cookie binding, JWKS `RS256`/`ES256` ID-token validation, and account subject linkage.
  - `devices.ts` & `directory.ts` — Account device registry (`desktop` | `mobile`), immediate cascading cloud revocation, and opt-in Hub directory publishing.
  - `pairing.ts` — QR pairing with strict 5-minute TTL, Ed25519 / P-256 Proof-of-Possession signature verification, and atomic single-winner confirmation: one D1 batch registers the device, writes the `hub_device_pairings` index and confirms the session, each statement conditioned on the session still being claimed, so concurrent confirmations have exactly one winner and a confirmation refused or failed partway (device quota, revoked device, storage error) leaves the session claimed for a retry.
  - `leases.ts` — Short-lived cloud discovery session authorization leases (hard 5-minute max TTL) with live revocation checks on every renewal.
  - `signaling.ts` & `signalingProtocol.ts` — Rate-limited one-time signaling tickets, short-lived TURN REST HMAC credentials, and validated SDP/ICE relay routing.
  - `push.ts` — Zero-knowledge Web Push relay accepting strictly `{ routingId, eventId, ciphertext }` (HPKE ciphertext from Hub; plaintext rejected), `eventId` deduplication, RFC 8291 `aes128gcm` encryption, and RFC 8292 `ES256` VAPID signing.
  - `router.ts` — Shared HTTP API router.
- `src/do/hubSignaling.ts` — Hibernatable Durable Object (`HubSignalingDO`) maintaining per-Hub online presence and relaying SDP/ICE messages without in-memory state.
- `src/worker.ts` & `wrangler.toml` — Cloudflare Worker entry (`fetch` + `queue` consumer) wiring D1, `HUB_SIGNALING` Durable Object, and `PUSH_QUEUE`.
- `local/server.ts` & `local/client.ts` — Local Bun + `bun:sqlite` debug signaling server and end-to-end debug client.

## Commands

```bash
# Run offline unit & integration tests (zero network calls)
cd cloud && bun test

# TypeScript check
cd cloud && pnpm run typecheck

# Format check
cd cloud && pnpm run format:check

# Start local debug signaling server (127.0.0.1:8787)
cd cloud && bun run dev:local

# Run full end-to-end debug flow against an ephemeral in-process server
cd cloud && bun run debug:client

# Or against a running local debug server
cd cloud && bun run debug:client -- --url http://127.0.0.1:8787
```

## Deployment Notes

1. Provision the D1 database (`wrangler d1 create`) and update `database_id` in `wrangler.toml`.
2. Apply migrations (`wrangler d1 migrations apply veldr-cloud --remote`).
3. Create the Push Relay queue (`wrangler queues create veldr-push-relay`).
4. Set required secrets via `wrangler secret put` (`OTP_PEPPER`, `TURN_SHARED_SECRET`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY_JWK`, `OIDC_PROVIDERS_JSON`, `EMAIL_WEBHOOK_URL`, `EMAIL_WEBHOOK_TOKEN`).
5. Deploy (`pnpm run deploy`).
