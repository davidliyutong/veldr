import assert from 'node:assert/strict';
import test from 'node:test';
import { closeGuard, type CloseGuard } from './closeGuard';
import { hubSwitch } from './hubSwitch';

/** A window of the shell as the switch sees it: its page's close guard, its
 * questions, and whether it was replaced. */
function fakeWindow(name: string, unsaved = 0) {
  const asked: string[] = [];
  const closed: string[] = [];
  const guard: CloseGuard = closeGuard({
    ask: (purpose) => asked.push(purpose),
    close: () => closed.push(name),
    cancelled: () => {},
    setTimer: () => () => {},
  });
  guard.setUnsaved(unsaved);
  return { name, guard, asked, closed, alive: true };
}

function shell(windows: ReturnType<typeof fakeWindow>[]) {
  const state = { hub: 'local', canSwitch: true, replaced: [] as string[] };
  const switcher = hubSwitch({
    canSwitch: () => state.canSwitch,
    current: () => state.hub,
    guard: () => windows.find((w) => w.alive && w.name === 'main')?.guard,
    replace: (hubId) => {
      state.replaced.push(hubId);
      for (const w of windows) w.alive = false;
      state.hub = hubId;
      return true;
    },
  });
  return { state, switcher };
}

const turn = () => new Promise((r) => setImmediate(r));

test('cancelling a switch in a window with unsaved edits keeps every window and the hub', async () => {
  const main = fakeWindow('main', 1);
  const detached = fakeWindow('detached', 0);
  const { state, switcher } = shell([main, detached]);

  const cancelled = switcher.request('hub-b');
  await turn();
  assert.deepEqual(main.asked, ['switch'], 'the page with unsaved edits is asked');
  assert.deepEqual(detached.asked, [], 'a clean page is not');
  main.guard.answer('asking');
  main.guard.answer('stay');
  assert.equal(await cancelled, false);
  assert.deepEqual(state.replaced, [], 'nothing replaced');
  assert.equal(state.hub, 'local', 'the hub is unchanged');
  assert.ok(main.alive && detached.alive, 'every window stays');
  assert.deepEqual([...main.closed, ...detached.closed], [], 'and none is closed');
  assert.equal(main.guard.hasUnsaved(), true, 'its unsaved edits still count');

  // The window is still usable: closing it asks its page, as before.
  assert.equal(main.guard.onClose(), false);
  assert.deepEqual(main.asked, ['switch', 'close']);
  main.guard.answer('stay');

  // Asked again, the user lets the edits go: the switch happens.
  const confirmed = switcher.request('hub-b');
  await turn();
  assert.deepEqual(main.asked, ['switch', 'close', 'switch']);
  main.guard.answer('asking');
  main.guard.answer('close');
  assert.equal(await confirmed, true);
  assert.deepEqual(state.replaced, ['hub-b']);
  assert.equal(state.hub, 'hub-b');
  assert.deepEqual(main.closed, [], 'replaced, not closed by the question');
});

test('without unsaved edits the switch happens at once; the same hub is no switch', async () => {
  const main = fakeWindow('main');
  const { state, switcher } = shell([main]);
  assert.equal(await switcher.request('local'), true);
  assert.deepEqual(state.replaced, []);
  assert.equal(await switcher.request('hub-b'), true);
  assert.deepEqual(state.replaced, ['hub-b']);
  assert.deepEqual(main.asked, []);
});

test('a second switch while one asks is refused, and one that may not happen any more does not', async () => {
  const main = fakeWindow('main', 1);
  const { state, switcher } = shell([main]);
  const req = switcher.request('hub-b');
  await turn();
  assert.equal(await switcher.request('hub-c'), false, 'refused while the first asks');
  // The app started quitting (or the hub was removed) while the page asked.
  state.canSwitch = false;
  main.guard.answer('close');
  assert.equal(await req, false);
  assert.deepEqual(state.replaced, []);
  state.canSwitch = true;
  const next = switcher.request('hub-c');
  await turn();
  assert.deepEqual(main.asked, ['switch', 'switch'], 'the next switch asks again');
  main.guard.answer('close');
  assert.equal(await next, true);
  assert.deepEqual(state.replaced, ['hub-c']);
});

test('a switch the shell refuses asks nobody', async () => {
  const main = fakeWindow('main', 1);
  const { state, switcher } = shell([main]);
  state.canSwitch = false;
  assert.equal(await switcher.request('hub-b'), false);
  assert.deepEqual(main.asked, []);
});
