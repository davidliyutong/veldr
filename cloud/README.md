# Cloud

The optional Cloud you host on Cloudflare (`cloud/`): accounts and an admin portal, the directory of published hubs, directory and QR pairing, WebRTC signaling and TURN credentials, and the relay of the hubs' encrypted lock-screen notifications to phones. Configure its address on the desktop, in the [Mobile PWA](../mobile/README.md) and on each [headless publisher](../docs/deployment.md#pair-a-headless-hub-through-cloud). The order of the deployment steps, from the Cloud to the first paired phone, is in [docs/deployment.md](../docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare).

## Design

- One Hono app (`src/app.ts`) and `HubSignalingDO` (`src/do/hubSignaling.ts`) run on both the Worker (D1) and the local Bun server (SQLite, `local/server.ts`), so local development and tests exercise the deployed code path.
- Signaling runs in a Durable Object per hub that keeps no state in memory (WebSocket attachments + DO storage + periodic alarm fallback while online), so it can hibernate between messages while owning `hub_directory.online` with monotonic connection generations (`hub_directory.generation`).
- The Cloud carries no hublink plaintext and no notification content: Noise IK runs end to end above WebRTC, and the push relay accepts HPKE ciphertexts only ([SECURITY.md](../SECURITY.md)).
- No mail server: accounts sign in with a password (optionally with TOTP) or through an external OIDC provider.
- The account portal (`cloud/web`) draws with the web UI's design tokens and kit (`packages/ui/src/ui`), in the desktop app's settings layout on a wide window and the phone's on a narrow one ([52](../docs/features/52-ui-components.md#the-cloud-portal)), so install the kit and portal dependencies with `make deps`. The portal builds without the desktop renderer.
- Cloudflare Queues are optional; without them, push delivery runs inline (`ctx.waitUntil()`).
- Committed `wrangler.toml` is a template without IDs or domains (`scripts/check.sh` fails otherwise). Your deployment's settings go to git-ignored `wrangler.local.toml`, which `make cloud-cf-init` (a new D1 database) or `make cloud-cf-config` (an existing one, `CF_D1_ID`) writes from the environment; secrets go to `wrangler secret put`.

## Variables and secrets

What `make cloud-cf-init` and `make cloud-cf-config` take:

- `CF_DOMAIN`: the Cloud's custom domain.
- `PUBLIC_URL`: its canonical origin, used for CSRF checks, the OIDC redirect and device-code links (else the request's origin).
- `COOKIE_DOMAIN` and `CORS_ALLOWED_ORIGINS`: the registrable parent domain and the PWA's exact origin, so the Mobile PWA on its own host can use the Cloud's session cookie.
- `STUN_URLS`: STUN servers (`stun:stun.cloudflare.com:3478` unless set; `none` turns STUN off).
- `CF_TURN_KEY_ID`, `TURN_URLS`, `TURN_HMAC_ALG`: TURN ([below](#nat-traversal)).
- `VAPID_SUBJECT`: the contact (`mailto:` or `https:`) the push relay names to push services.
- `CF_PUSH_QUEUE` (`SKIP_PUSH_QUEUE=1` makes `cloud-cf-init` create none) and `CF_PREVIEW_D1_ID`, a database of its own for `make cloud-preview`, never the production one.

The Worker's secrets, which `make cloud-cf-secrets` generates and uploads (all but `CF_TURN_API_TOKEN`):

- `APP_SECRET` (required): encrypts the stored TOTP secrets and the OIDC client secret and signs OIDC state. Keep it across deploys: a new one makes those secrets unreadable.
- `BOOTSTRAP_SECRET`: printed once; `https://cloud.example.com/setup` asks for it to create the first admin, and `/setup` locks once an admin exists.
- `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY_JWK` (`WITH_VAPID=1`, or answer its prompt): without them there are no lock-screen notifications.
- `TURN_SHARED_SECRET` (`WITH_TURN=auto` generates one) and `CF_TURN_API_TOKEN`: TURN ([below](#nat-traversal)).

For single sign-on, configure the OIDC provider in `/admin/settings`, press **Test Discovery** and register `https://cloud.example.com/api/auth/oidc/callback` with the provider. Users turn on TOTP in `/settings`.

To update, apply new migrations (`cd cloud && pnpm exec wrangler d1 migrations apply DB --remote --config wrangler.local.toml`) and run `make cloud-deploy`. Live logs: `cd cloud && pnpm exec wrangler tail --config wrangler.local.toml`.

## NAT traversal

STUN alone connects across cone NATs; symmetric NATs, cellular carriers and client-isolated Wi-Fi need TURN. The Worker prefers Cloudflare's TURN, then coturn, then STUN alone, and running hubs fetch new credentials without a redeploy.

- **Cloudflare Realtime TURN:** create a TURN app in the Cloudflare dashboard (**Realtime › TURN › Create**) and store its key ID and API token:

  ```bash
  cd cloud
  pnpm exec wrangler secret put CF_TURN_KEY_ID --config wrangler.local.toml
  pnpm exec wrangler secret put CF_TURN_API_TOKEN --config wrangler.local.toml
  ```

- **coturn:** set `TURN_URLS` (`turns:`/`turn:` URIs) in `cloud/wrangler.local.toml` and the secret `TURN_SHARED_SECRET` to coturn's `static-auth-secret`; `TURN_HMAC_ALG` is `SHA-1` (coturn's) or `SHA-256`. Hubs and desktop apps relay over `turn:` URIs only, UDP or `?transport=tcp`; `turns:` serves the phone's browser, so list a `turn:` URI beside it.

## Development

```bash
make dev-cloud          # local Bun server (:8787, dist/cloud-dev.db) and the portal's Vite dev server (:5174)
make dev-cloud-worker   # the real Worker under wrangler dev (:8787); put APP_SECRET and BOOTSTRAP_SECRET in cloud/.dev.vars
make test-cloud         # the Worker's and the portal's unit tests
native/build.sh release rtc && bun test e2e/cloud-mobile.test.ts   # phone, Cloud and hub together, offline
```

`cloud/package.json` also runs the local server alone, a mock OIDC provider and a debug client.
