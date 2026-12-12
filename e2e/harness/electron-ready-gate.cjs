'use strict';

// Preloaded via `-r` when E2E launches Electron with an explicit
// `executablePath`: Playwright omits its own `loader.js` when `executablePath`
// is set, which allows `app.whenReady()` to create and navigate the main
// BrowserWindow while `CRBrowser.connect()` is still arming
// `Target.setAutoAttach`. If the initial navigation commits while `Page.enable`
// and `Page.getFrameTree` are racing, Playwright sees an empty initial frame
// tree (`url: ""`), misses `Page.frameNavigated`, and hangs in
// `electron.launch()` until timeout even though the window finished loading.
//
// This mirrors Playwright's ready-gate without appending `--password-store=basic`
// so Linux E2E continues to exercise `gnome-libsecret` and fail closed when no
// Secret Service is available.
const { app } = require('electron');

const idx = process.argv.indexOf('-r');
if (idx !== -1 && process.argv[idx + 1] === __filename) {
  process.argv.splice(idx, 2);
}

const originalWhenReady = app.whenReady();
const originalEmit = app.emit.bind(app);
let readyEventArgs;
app.emit = (event, ...args) => {
  if (event === 'ready') {
    readyEventArgs = args;
    return app.listenerCount('ready') > 0;
  }
  return originalEmit(event, ...args);
};

let isReady = false;
let whenReadyCallback;
const whenReadyPromise = new Promise((resolve) => {
  whenReadyCallback = resolve;
});

app.isReady = () => isReady;
app.whenReady = () => whenReadyPromise;

globalThis.__playwright_run = async () => {
  const event = await originalWhenReady;
  app.emit = originalEmit;
  isReady = true;
  whenReadyCallback(event);
  originalEmit('ready', ...(readyEventArgs ?? []));
};

// macOS (E2E_WINDOWS=background, set by harness/desktop.ts): the app's windows
// stay in the background, so a run neither takes the keyboard from the user's
// own apps nor catches their pointer, and the user's pointer never hovers what
// a test drives. They never activate the app (show() shows them inactive,
// focus() does not activate), are invisible and click-through, and the app has
// no Dock icon. Playwright drives the pages over CDP and emulates their focus,
// which needs none of this; parallel workers' apps were already inactive.
if (process.env.E2E_WINDOWS === 'background') {
  const { BrowserWindow } = require('electron');
  BrowserWindow.prototype.show = function show() {
    this.showInactive();
  };
  BrowserWindow.prototype.focus = function focus() {
    if (!this.isVisible()) this.showInactive();
  };
  app.focus = () => {};
  app.on('browser-window-created', (_event, win) => {
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
  });
  originalWhenReady.then(() => app.setActivationPolicy('accessory'));
}
