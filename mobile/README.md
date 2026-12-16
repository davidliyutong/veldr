# Mobile PWA

The phone's client of paired hubs (`mobile/`, React and Vite), for iOS/iPadOS Safari and Android Chrome: static files on any HTTPS host, reaching a hub through a Cloud you host ([cloud/README.md](../cloud/README.md), WebRTC) or the hub's WSS endpoint, with Noise IK end to end. What it shows and why: [53](../docs/features/53-mobile-pwa.md); its guardrails: [SECURITY.md](../SECURITY.md). Deploying it on Cloudflare with the Cloud, and testing on real phones: [docs/deployment.md](../docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare).

## Deploying on another static host

1. Tell the app its Cloud: write `mobile/public/config.json` before building, or put `config.json` in the web root afterwards: `{"cloudUrl": "https://cloud.example.com"}`, or `{}` for no Cloud (pairing over WSS only, without lock-screen notifications). `VITE_CLOUD_API_URL` at build time does the same. With a Cloud, the PWA and the Cloud must be same-site (two hosts of one registrable domain, not on the Public Suffix List), since the Cloud's session is a cookie.
2. Build into `mobile/dist/`: `pnpm -C mobile build`. Install dependencies with `make deps`. The app uses the shared UI and terminal packages and session views from `packages/session-views`.
3. Serve `mobile/dist/` over HTTPS, rewriting unknown paths to `/index.html`, with the headers of [public/\_headers](public/_headers): the camera QR scanner needs `Permissions-Policy: camera=(self)`, and `/config.json` and `/sw.js` must not be cached.

## Development

```bash
make dev-cloud    # local Cloud (:8787) and its portal (:5174)
make dev-mobile   # the PWA's Vite dev server (:5175), proxying the Cloud's API to :8787
```

On the dev server, `/fixture.html` shows the screens on made-up data (`src/fixture/main.tsx` lists the scenes). Tests run with `make test`, or `pnpm -C mobile test <name>` for one file.
