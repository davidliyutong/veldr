# Mobile HTTPS PWA

Pure static React + Vite Progressive Web App (`mobile/`) for monitoring and operating paired Hubs from iOS/iPadOS Safari and Android Chrome. Connects over Cloud-signaled WebRTC DataChannels or direct trusted WSS endpoints while keeping `Noise_IK_25519_ChaChaPoly_BLAKE2s` authentication and encryption end to end.

## Architecture & Security Model

- **Zero hardcoded Cloud URLs (`src/config.ts`):** Cloud endpoint resolution follows a strict runtime precedence order:
  1. Build-time `VITE_CLOUD_API_URL` (if set during `vite build`)
  2. Same-origin runtime `/config.json` (`{ "cloudUrl": "https://cloud.example.com" }` or `{}` / `{ "cloudUrl": null }` for direct WSS-only mode), fetched with `cache: 'no-store'`
  3. Vite dev mode (`import.meta.env.DEV`): same-origin relative URLs (`''`) proxied by `vite.config.ts` to `http://127.0.0.1:8787`
  4. Otherwise `null` (Cloud UI hidden; direct WSS pairing only)
  Every non-empty URL must be `https://` (or loopback `http://127.0.0.1` / `http://localhost` for local dev) without credentials, query strings, or fragments.
- **Same-site `HttpOnly` cookie sessions (`src/auth/cloudClient.ts`):** all Cloud API requests use `credentials: 'include'`. Session tokens are never stored in `localStorage` or `sessionStorage`.
- **Non-extractable device keys in IndexedDB (`src/storage/keys.ts`, `idb.ts`):** device Noise IK X25519, PoP signing (`ES256`/`Ed25519`), and HPKE Web Push X25519 private keys are strictly non-extractable at runtime and persisted as PKCS#8 ciphertexts wrapped under a per-bundle non-extractable `AES-256-GCM` wrapping `CryptoKey` (bypassing WebKit/Safari Bug #312279 without exposing raw private key bytes to JavaScript). All state is isolated per `(accountId, hubId)` namespace.
- **Cross-browser camera QR scanner (`src/ui/QrScanner.tsx`):** uses native `BarcodeDetector` when supported and falls back to pure-JS `jsqr` decoding over an offscreen canvas so camera scanning works on iOS/iPadOS Safari, macOS Safari, Firefox, and Chrome.
- **End-to-end encrypted Web Push (`src/sw.ts`, `src/push/`):** Service Worker locally decrypts HPKE ciphertexts from the Hub using the phone's non-extractable push key, falling back to a generic reminder on any decryption error.
- **Restricted mobile operation surface (`src/ops/`):** paired phones (`device_class: "mobile"`) are limited by the Hub to the attention inbox, agent chats, and terminals.

## Deployment Modes

### Option A: Cloudflare Workers Static Assets (Recommended)

Committed `mobile/wrangler.toml` is an open-source template free of personal IDs or live domains. Deployment settings live in git-ignored `mobile/wrangler.local.toml` and `mobile/public/config.json`.

Run from the repository root (after `make deps` and `pnpm -C cloud exec wrangler login`):

#### 1. Cloud mode (same-site with your Cloud Worker)

```bash
MOBILE_DOMAIN=mobile.example.com \
CLOUD_URL=https://cloud.example.com \
make mobile-cf-config

make mobile-deploy
```

> **Same-site cookie & Public Suffix List (PSL) requirement:** in Cloud mode, `mobile.example.com` and `cloud.example.com` **must** share a registrable parent domain (`COOKIE_DOMAIN=example.com` on Cloud), and Cloud's `CORS_ALLOWED_ORIGINS` must include `https://mobile.example.com`. Domains on the Public Suffix List (such as `*.workers.dev` or `*.pages.dev`) cannot share cookies across subdomains — use a custom domain you control.

#### 2. Direct WSS-only mode (no Cloud account or Worker)

Omit `CLOUD_URL` to write `{}` into `mobile/public/config.json`:

```bash
MOBILE_DOMAIN=mobile.example.com \
make mobile-cf-config

make mobile-deploy
```

In this mode the PWA hides the Cloud sign-in card and pairs directly with Hubs exposing a browser-trusted WSS endpoint (`remote.wss.listen` + trusted TLS certificate, such as Let's Encrypt or Tailscale HTTPS).

#### Environment Variables for `scripts/mobile-cf-config.sh`

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `MOBILE_DOMAIN` | Recommended | Unset (`*.workers.dev`) | Bare custom hostname (e.g. `mobile.example.com` or `m.example.com`). |
| `CLOUD_URL` | Cloud mode only | Unset (`{}`) | Same-site Cloud Worker origin (e.g. `https://cloud.example.com`). Written to `mobile/public/config.json`. |
| `WORKER_NAME` | Optional | `veldr-mobile` | Override Cloudflare Worker name in `mobile/wrangler.local.toml`. |
| `WORKERS_DEV` | Optional | `0` | Set to `1` to keep the `*.workers.dev` route enabled alongside `MOBILE_DOMAIN`. |

#### Verify Cloudflare Deployment

```bash
curl -fsS https://mobile.example.com/config.json
curl -fsSI https://mobile.example.com/ | grep -iE '^(http/|content-security-policy:|permissions-policy:)'
```

Confirm `/config.json` returns `{"cloudUrl": "https://cloud.example.com"}` (or `{}` in direct WSS-only mode) and `Permissions-Policy` includes `camera=(self)`.

### Option B: Any Static File Host (Cloudflare Pages, Nginx, Caddy, S3/CloudFront)

`mobile/` compiles to pure static files with no server runtime required:

1. Write `mobile/public/config.json` (git-ignored) before building, or place `config.json` in your web root after building:
   ```json
   {
     "cloudUrl": "https://cloud.example.com"
   }
   ```
   (Use `{}` for direct WSS-only mode; alternatively pass `VITE_CLOUD_API_URL=https://cloud.example.com` at build time.)
2. Build the main app and Service Worker (`mobile/dist/`):
   ```bash
   pnpm -C mobile build
   ```
3. Serve `mobile/dist/` over **HTTPS** with:
   - **SPA fallback:** rewrite unknown non-file paths to `/index.html`.
   - **Security & caching headers** matching [public/\_headers](public/_headers):
     - `Content-Security-Policy`: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self' https: wss:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests`
     - `Strict-Transport-Security: max-age=31536000; includeSubDomains`
     - `X-Frame-Options: DENY` and `X-Content-Type-Options: nosniff`
     - `Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=(), usb=()` (required for the camera QR scanner)
     - `Cache-Control: no-store` on `/config.json` and `/sw.js`, `Service-Worker-Allowed: /` on `/sw.js`, and immutable caching on `/assets/*`.

## Pairing & Real-Device Notes

- **HTTPS required on phones:** mobile browsers require a secure context (`https://` or `localhost`) for WebCrypto (`crypto.subtle`), IndexedDB key persistence, camera access (`getUserMedia`), Service Workers, and Web Push.
- **iOS/iPadOS Web Push:** on iOS/iPadOS 16.4+, add the PWA to your Home Screen (**Share › Add to Home Screen**) and open it from the Home Screen icon before enabling encrypted push alerts.
- **Updating an installed PWA:** after running `make mobile-deploy`, hard-refresh the page (or close and reopen the Home Screen PWA) so the browser picks up the new `index.html` and `/sw.js` (`no-store`).
- **NAT traversal (`rtc_connect_timeout`):** if LAN connections succeed but cellular or campus Wi-Fi times out during WebRTC setup, configure Cloudflare Realtime TURN (`CF_TURN_KEY_ID` + `CF_TURN_API_TOKEN`) or coturn on your Cloud Worker — see [cloud/README.md](../cloud/README.md#nat-traversal-stun--turn).

## Local Development & Test Commands

From the repository root:

```bash
# Start local Cloud (:8787) + Portal (:5174) in one terminal, and Mobile PWA (:5175) in another
make dev-cloud
make dev-mobile

# Run unit tests for cloud/, cloud/web/, and mobile/
make test-cloud
```

Package-level commands:

```bash
pnpm -C mobile dev            # Vite dev server on :5175 (proxies /api and /v1 to 127.0.0.1:8787)
pnpm -C mobile build          # Typecheck + build app bundle and dist/sw.js
pnpm -C mobile test           # Vitest suite (noise, WebRTC/WSS, pairing, storage, QR scanner, SW push)
pnpm -C mobile typecheck      # tsc --noEmit for app and Service Worker tsconfigs
pnpm -C mobile format:check   # Prettier check
```

See [cloud/README.md](../cloud/README.md) for deploying the Cloud Worker and [docs/deployment.md](../docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare) for the complete multi-device setup and real-device HTTPS testing workflow.
