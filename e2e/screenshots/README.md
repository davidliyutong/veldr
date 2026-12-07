# Documentation screenshot generator

Builds the real hub, web UI, desktop app and Mobile PWA, then drives the Electron desktop app in deterministic screenshot mode (`--screenshot-mode`, opaque material, fixed `2000×1141` content area, `--force-device-scale-factor=1`) paired to isolated headless demo Hubs via `client.sock` to produce the English and Simplified Chinese screenshots in `docs/images`. Every image is in the dark theme: the desktop app's are 2000×1141 PNGs; the Mobile PWA's (the `mobile` scene, `mobile-<shot>[.zh-CN].png`) are 780×1688, a phone's 390×844 viewport at a pixel ratio of 2. `manifest.ts` assigns every feature document number to a scene and gives each scene's size and shots. The run replaces the selected images only after the tests pass and all selected images have their scene's dimensions.

## Run

```sh
make screenshots
```

A full run needs Bun, the desktop, mobile and e2e packages (with Electron), Docker, and a display (or `xvfb-run` on headless Linux) for the isolated Electron app. Docker is required rather than silently skipping the SSH scenes. The generator uses only `e2e-*` instances and containers, temporary homes, throwaway SSH keys, and the mock desktop keychain; it never attaches to a default, development, or desktop user instance.

Useful variants:

```sh
SCREENSHOT_ONLY=overview,git make screenshots
SCREENSHOT_ONLY=mobile make screenshots       # a scene's name selects all its shots
SCREENSHOT_DIR=dist/screenshots make screenshots
SKIP_BUILD=1 make screenshots                 # reuse dist/e2e, as with make e2e
E2E_CODE_SERVER_SEED=/path/to/seed make screenshots
```

The first VS Code run uses the hub's `fetch-assets` command to download the pinned code-server release and extensions, verified by the project digests, into `dist/e2e/code-server`. Later runs reuse them. The matplotlib image is a Docker-cached derivative of the e2e SSH image. These are the only preparation steps that need external access; the demo pages and agents themselves make no external requests.

## Scenes and fixed data

- `manifest.ts`: scene names, feature coverage, selected scenes, output paths, and image dimensions.
- `demo.ts`: the fixed clock, training project, SVG plot, remote web page, monitor metrics, process table, subscription windows, token counts, and prices. The fake Claude in `../fakes/claude.ts` uses a fixed UUID. Accounts use `example.com`; vault values and passphrases are dummy data in temporary homes.
- `support.ts`: shared setup, localized panel helpers, English/Chinese capture (switching UI language on the desktop's built-in Hub), native `WebContentsView` compositing, and state restoration after the language reload.
- `core.spec.ts`, `panels.spec.ts`, `overview.spec.ts`, `remote.spec.ts`, `vscode.spec.ts`, `desktop.spec.ts`, `mobile.spec.ts`: the actual user interactions and assertions for each scene.
- `phone.ts`: the Mobile PWA's static build (`dist/e2e/mobile`, built by `scripts/e2e.sh`) served over HTTPS on loopback with its `_headers` and a `/config.json` without a Cloud, in a window of the desktop app's Electron with a session of its own that trusts the test's operator certificate, emulated over CDP as a phone held upright (viewport, pixel ratio, touch: nothing hovers, dark), captured over CDP at its pixel ratio.

The Git scene creates its commits with fixed authors and timestamps. Monitor and AI usage APIs are answered with the fixed JSON from `demo.ts` so GPU and subscription details do not depend on the host; the monitor's metrics in every scene (`prepare`), so the status bar's CPU and memory are the same in every image. Files, chats, searches, diffs, native browser views & loopback port forwarding, program windows, terminal history, isolated VS Code views, access control, and the desktop shell use the real feature paths. The terminal-history scene waits for actual snapshots before restarting only its own terminal core.

The `mobile` scene uses real data: the demo hub's workspaces are set up from the desktop app (Claude Code's stand-in `../fakes/claude.ts`, which writes a fixed transcript, a Kimi chat waiting for a permission, shells, a second workspace), its WSS endpoint gets an operator certificate, and the PWA pairs by a one-time code as a person does (its pairing text pasted, the claim approved); the offer's hub name is set to `Lab Hub`, as the offer otherwise names this machine's host. It runs in a desktop app of its own, on the real clock that stamps the hub's data (`phone.ts` checks the phone's). Its shots: `home`, `preview` (the agent CLI's preview), `terminal` (the terminal and key bar once the agent waits there), `chat`.

## Clocks

Each scene's clock is its own, whatever ran before it in the run, so a scene renders the same in a full run as alone (`SCREENSHOT_ONLY`):

- **The demo clock**: a scene whose images show data dated by `demo.ts` (`git`: its commits; `usage`: its subscription windows and spend) runs in a desktop app of its own whose windows' `Date` stands at `DEMO_NOW` from the app's launch, its timers running (`test.use({ appOptions: { fixedTime: DEMO_NOW } })`, Playwright's `clock.setFixedTime`).
- **The real clock**: every other scene, which shows what the hub stamps with the real clock (chats, terminal history, agents, the phone's rows) or no time at all, runs on the real one, in the worker's shared app or an app of its own.
- Playwright's clock holds for every window of an app and cannot be taken back, so no scene fixes the shared app's: the fixture fails a test whose shared app's clock is not the real one.

`windows.png` is an explicit composite of the main UI and a screenshot of the real remote matplotlib window opened via Electron, assembled by `composite` in `remote.spec.ts`; it is not represented as a single-page capture. Scenes containing native child `WebContentsView`s (`browser`, `vscode`) composite the live child view captures at their exact window bounds. All other images are direct Electron window screenshots. Each pair uses the same data and layout, with only the UI language changed.

## What a capture waits for

A scene captures only once what makes it is on screen: `capture`'s `again` brings each locale's state back after the language's reload and waits for it (the vault's pane unlocked, its gate gone; the formula's popover rendered by KaTeX and still there half a second later), and its `subject` (a selector) must be visible right before each image is taken, else the scene fails and nothing is published (`vault`, `formula`).

What still varies between runs, and is left as it is:

- The monitor popover's sparklines (`monitor`) have one point per poll since the page loaded, so their length depends on how long the scene took; their values are the fixed metrics.
- Times stamped by the hub on the real clock (terminal history's snapshots, chats' and agents' "just now" or minutes ago, the phone's rows) are the run's own.

Generated images are documentation artifacts, not golden files for behavior tests. The regular `make e2e` suite does not run this separate Playwright configuration.
