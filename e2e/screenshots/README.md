# Documentation screenshots

`make screenshots` builds the hub, the web UI, the desktop app and the Mobile PWA, then drives the desktop app in its screenshot mode against isolated demo hubs to make the English and Simplified Chinese images of `docs/images`, all in the dark theme. `manifest.ts` assigns every feature document to a scene and gives each scene's shots and size. Images are replaced only once their scene's tests passed and every image has its scene's size. They are documentation, not golden files: `make e2e` does not run this configuration.

## Run

```sh
make screenshots
SCREENSHOT_ONLY=overview,git make screenshots      # some scenes; a scene's name selects all its shots
SKIP_BUILD=1 make screenshots                      # reuse dist/e2e, as with make e2e
SCREENSHOT_DIR=dist/screenshots make screenshots   # write elsewhere than docs/images
E2E_CODE_SERVER_SEED=/path/to/seed make screenshots
```

A run needs Docker (the SSH scenes fail rather than being skipped) and a display (`xvfb-run` on headless Linux). It uses only `e2e-*` instances and containers, temporary homes and throwaway keys, never a user's instance. Only two preparations reach the network: the first VS Code run downloads the pinned code-server and extensions into `dist/e2e/code-server`, and the matplotlib image is built once in Docker; the demo pages and agents make no requests.

## Writing a scene

- Its data is fixed (`demo.ts`, fixed authors and times, fake accounts at `example.com`, dummy secrets), and both languages show the same data and layout.
- A capture names what must be on screen (`subject`) and brings each language's state back after the language's reload (`again`); otherwise the scene fails and publishes nothing.
- A scene whose images show times from `demo.ts` runs in a desktop app of its own with its windows' clock fixed (`test.use({ appOptions: { fixedTime: DEMO_NOW } })`); every other scene runs on the real clock. Playwright's clock holds for every window of an app and cannot be taken back, so no scene fixes the shared app's clock (the fixture fails such a test); that keeps a scene the same in a full run as alone.
- Native views (browser panes, VS Code, a program's window) are composited into the window's capture at their bounds.
- Times the hub stamps on the real clock (terminal history, chats, the phone's rows) and the monitor's sparklines vary from run to run.
