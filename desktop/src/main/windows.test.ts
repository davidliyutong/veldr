import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserWindow } from 'electron';
import { closeGuard } from '../closeGuard';
import {
  advanceQuit,
  closeReason,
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

  function open(kind: TrackedWindow['kind'], hubId = 'remote') {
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
    return entry;
  }
  return { state, events, open };
}

test('a late closed event cannot release the window reusing its id', () => {
  for (const kind of ['main', 'detached'] as const) {
    const { state, events, open } = shell();
    const old = open(kind);
    assert.ok(retireWindow(state, old));
    const current = open(kind, 'local');
    current.guard.setUnsaved(1);
    assert.equal(retireWindow(state, old), false);
    assert.deepEqual(events, ['views:remote', 'detach:' + old.id, ...(kind === 'main' ? ['badge'] : [])]);
    assert.equal(hubOfWindow(state, current.id), 'local');
    assert.ok(current.guard.hasUnsaved());
    assert.ok(current.disabledCommands.has('pane.close'));
    resetWindowPage(current);
    assert.equal(current.guard.hasUnsaved(), false);
    assert.equal(current.disabledCommands.size, 0);
  }
});

test('closing another window does not repeat the pending quit question', () => {
  const { state, events, open } = shell();
  const main = open('main');
  const tab = open('detached');
  assert.equal(closeReason(state, main, 'close'), undefined);
  assert.equal(closeReason(state, tab, 'close'), 'close');
  main.guard.setUnsaved(1);
  state.quitAfterClose = true;
  assert.equal(closeReason(state, tab, 'close'), 'quit');
  assert.equal(closeReason(state, tab, 'switch'), 'switch');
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
