import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserWindow } from 'electron';
import { channels } from '../bridge';
import { closeGuard } from '../closeGuard';
import { startupGate } from '../startup';
import {
  advanceQuit,
  auxiliaryTarget,
  captureMainWindowGeometry,
  detachedWindowId,
  hubOfWindow,
  MAIN_WINDOW_ID,
  resetWindowPage,
  retireWindow,
  windowHubSwitch,
  type MainState,
  type TrackedWindow,
} from './state';

function shell() {
  const events: string[] = [];
  const state = {
    windows: new Map(),
    mainHubId: 'remote',
    get mainWindow() {
      return state.windows.get(MAIN_WINDOW_ID)?.win;
    },
    serving: true,
    browserHost: { destroyWindow: (id: string) => events.push('views:' + hubOfWindow(state, id)) },
    remoteHubs: { detachWindow: (id: string) => events.push('detach:' + id) },
    notifications: { takenBy() {}, setBadgeCount: () => events.push('badge') },
    folders: { takenBy() {} },
  } as unknown as MainState;

  function open<K extends TrackedWindow['kind']>(kind: K, hubId = 'remote') {
    const id = kind === 'main' ? MAIN_WINDOW_ID : detachedWindowId('box\ntab');
    const win = { isDestroyed: (): boolean => false, close: () => void events.push('close:' + id) } as BrowserWindow;
    const guard = closeGuard({
      ask: (purpose) => events.push(purpose),
      close: () => win.close(),
      cancelled() {},
      setTimer: () => () => {},
    });
    const entry: TrackedWindow = { kind, id, win, hubId, guard, disabledCommands: new Set(['pane.close']) };
    state.windows.set(id, entry);
    return entry as Extract<TrackedWindow, { kind: K }>;
  }
  return { state, events, open };
}

test('a late closed event cannot release the window reusing its id', () => {
  for (const kind of ['main', 'detached'] as const) {
    const { state, events, open } = shell();
    const old = open(kind);
    assert.ok(retireWindow(state, old));
    const current = open(kind, 'local');
    if (current.kind === 'main') current.guard.setUnsaved(1);
    assert.equal(retireWindow(state, old), false);
    assert.deepEqual(events, ['views:remote', 'detach:' + old.id, ...(kind === 'main' ? ['badge'] : [])]);
    assert.equal(hubOfWindow(state, current.id), 'local');
    if (current.kind === 'main') assert.ok(current.guard.hasUnsaved());
    assert.ok(current.disabledCommands.has('pane.close'));
    resetWindowPage(current);
    if (current.kind === 'main') assert.equal(current.guard.hasUnsaved(), false);
    assert.equal(current.disabledCommands.size, 0);
  }
});

test('closing another window does not repeat the pending quit question', () => {
  const { state, events, open } = shell();
  const main = open('main');
  const tab = open('detached');
  main.guard.setUnsaved(1);
  state.quitAfterClose = true;
  const advance = () => advanceQuit(state, () => events.push('quit'));
  advance();
  retireWindow(state, tab);
  advance();
  assert.deepEqual(
    events.filter((event) => event.startsWith('close:')),
    ['close:main'],
  );
  retireWindow(state, main);
  advance();
  assert.equal(events.at(-1), 'quit');
});

test('a window opened during confirmation cannot be discarded by a hub switch', async () => {
  const { state, events, open } = shell();
  const main = open('main');
  main.guard.setUnsaved(1);
  const switcher = windowHubSwitch(state, () => assert.fail('unconfirmed replacement'));
  const pending = switcher.request('local');
  assert.deepEqual(events, ['switch']);
  open('detached');
  main.guard.answer('close');
  assert.equal(await pending, false);
  assert.equal(state.windows.size, 2);
});

test('retireWindow cancels pending reveal gates, clears stale bootGate, and auxiliaryTarget accepts windows.ready', () => {
  const { state, open } = shell();
  let mainCancelled = 0;
  let detachedCancelled = 0;
  let shown = 0;
  const boot = startupGate(() => shown++);
  state.bootGate = boot;
  const main = open('main');
  main.cancelReveal = () => mainCancelled++;
  const det = open('detached');
  det.cancelReveal = () => detachedCancelled++;

  // windows.ready requires no closeRequest token, only a live detached window on the active hub.
  assert.equal(auxiliaryTarget(state, det.id, undefined, channels.windowReady), det);
  state.mainHubId = 'local';
  assert.equal(auxiliaryTarget(state, det.id, undefined, channels.windowReady), undefined);
  state.mainHubId = 'remote';

  assert.equal(retireWindow(state, det), true);
  assert.equal(detachedCancelled, 1);
  // Retiring a detached window leaves bootGate untouched.
  assert.equal(state.bootGate, boot);
  // Stale retire does not re-cancel.
  assert.equal(retireWindow(state, det), false);
  assert.equal(detachedCancelled, 1);

  assert.equal(retireWindow(state, main), true);
  assert.equal(mainCancelled, 1);
  // Retiring an unrevealed main window aborts and clears state.bootGate so a
  // recreated main window gets a fresh gate instead of binding an aborted one.
  assert.equal(state.bootGate, undefined);
  boot.hubReady();
  boot.pageReady();
  assert.equal(shown, 0);
});

test('captureMainWindowGeometry uses normal bounds and returns undefined when minimized or fullscreen', () => {
  const normal = { x: 100, y: 80, width: 1400, height: 900 };
  const makeWin = (opts: { destroyed?: boolean; maximized?: boolean; minimized?: boolean; fullScreen?: boolean }) =>
    ({
      isDestroyed: () => Boolean(opts.destroyed),
      isMaximized: () => Boolean(opts.maximized),
      isMinimized: () => Boolean(opts.minimized),
      isFullScreen: () => Boolean(opts.fullScreen),
      getNormalBounds: () => normal,
    }) as unknown as BrowserWindow;

  assert.equal(captureMainWindowGeometry(undefined), undefined);
  assert.equal(captureMainWindowGeometry(makeWin({ destroyed: true })), undefined);
  assert.deepEqual(captureMainWindowGeometry(makeWin({})), { bounds: normal, maximized: false });
  assert.deepEqual(captureMainWindowGeometry(makeWin({ maximized: true })), { bounds: normal, maximized: true });
  assert.equal(captureMainWindowGeometry(makeWin({ minimized: true })), undefined);
  assert.equal(captureMainWindowGeometry(makeWin({ minimized: true, maximized: true })), undefined);
  assert.equal(captureMainWindowGeometry(makeWin({ fullScreen: true, maximized: true })), undefined);
  assert.equal(captureMainWindowGeometry(makeWin({ fullScreen: true, maximized: false })), undefined);
});
