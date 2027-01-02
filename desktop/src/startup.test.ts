import assert from 'node:assert/strict';
import test from 'node:test';
import { DETACHED_REVEAL_FALLBACK_MS, detachedRevealGate, PAGE_READY_FALLBACK_MS, sameBindings, startupGate } from './startup';

function fakeTimers() {
  let nextId = 1;
  const active = new Map<number, { fn: () => void; ms: number }>();
  const setTimer = (fn: () => void, ms: number) => {
    const id = nextId++;
    active.set(id, { fn, ms });
    return () => {
      active.delete(id);
    };
  };
  return {
    setTimer,
    count: () => active.size,
    delays: () => [...active.values()].map((t) => t.ms),
    fireAll() {
      const pending = [...active.entries()];
      active.clear();
      for (const [, entry] of pending) entry.fn();
    },
  };
}

test('startupGate shows once both hubReady and pageReady fire (hub first) and cancels fallback timer', () => {
  let shown = 0;
  const timers = fakeTimers();
  const g = startupGate(() => shown++, { setTimer: timers.setTimer });
  g.hubReady();
  assert.equal(shown, 0);
  // ready-to-show alone arms the 2.5s safety fallback without flashing unmounted UI.
  g.windowReady();
  assert.equal(shown, 0);
  assert.deepEqual(timers.delays(), [PAGE_READY_FALLBACK_MS]);
  // Renderer double-rAF windows.ready cancels fallback and reveals immediately.
  g.pageReady();
  assert.equal(shown, 1);
  assert.equal(timers.count(), 0);
  // Duplicate signals never re-show.
  g.hubReady();
  g.windowReady();
  g.pageReady();
  assert.equal(shown, 1);
});

test('startupGate shows once both hubReady and pageReady fire (page first)', () => {
  let shown = 0;
  const timers = fakeTimers();
  const g = startupGate(() => shown++, { setTimer: timers.setTimer });
  // windowReady() before hubReady() does not start burning the fallback grace period.
  g.windowReady();
  assert.equal(timers.count(), 0);
  g.pageReady();
  assert.equal(timers.count(), 0);
  assert.equal(shown, 0);
  g.hubReady();
  assert.equal(shown, 1);
  assert.equal(timers.count(), 0);
});

test('startupGate falls back after 2.5s when pageReady never arrives after ready-to-show', () => {
  let shown = 0;
  const timers = fakeTimers();
  const g = startupGate(() => shown++, { setTimer: timers.setTimer });
  g.hubReady();
  g.windowReady();
  // Duplicate windowReady does not arm a second timer.
  g.windowReady();
  assert.deepEqual(timers.delays(), [PAGE_READY_FALLBACK_MS]);
  assert.equal(shown, 0);
  timers.fireAll();
  assert.equal(shown, 1);
  // Late pageReady after fallback reveal is ignored.
  g.pageReady();
  assert.equal(shown, 1);
});

test('startupGate waits for hubReady before arming the 2.5s fallback so slow hub boots never flash a blank window', () => {
  let shown = 0;
  const timers = fakeTimers();
  const g = startupGate(() => shown++, { setTimer: timers.setTimer });
  g.windowReady();
  // Fallback must NOT arm while hub is still booting.
  assert.equal(timers.count(), 0);
  timers.fireAll();
  assert.equal(shown, 0);
  // Once hubReady fires, the full 2.5s grace period arms for the renderer to paint.
  g.hubReady();
  assert.equal(shown, 0);
  assert.deepEqual(timers.delays(), [PAGE_READY_FALLBACK_MS]);
  // If pageReady arrives during that window, it cancels the fallback and reveals cleanly.
  timers.fireAll();
  assert.equal(shown, 1);
});

test('startupGate pageFailed satisfies page gate immediately so load errors never hang hidden', () => {
  let shown = 0;
  const timers = fakeTimers();
  const g = startupGate(() => shown++, { setTimer: timers.setTimer });
  g.hubReady();
  g.windowReady();
  assert.equal(timers.count(), 1);
  g.pageFailed();
  assert.equal(shown, 1);
  assert.equal(timers.count(), 0);

  // Also works if did-fail-load fires before ready-to-show and before hubReady.
  let shown2 = 0;
  const g2 = startupGate(() => shown2++, { setTimer: timers.setTimer });
  g2.pageFailed();
  assert.equal(shown2, 0);
  g2.hubReady();
  assert.equal(shown2, 1);
});

test('startupGate abort cancels pending fallback timer and suppresses any future reveal', () => {
  let shown = 0;
  const timers = fakeTimers();
  const g = startupGate(() => shown++, { setTimer: timers.setTimer });
  g.hubReady();
  g.windowReady();
  assert.equal(timers.count(), 1);
  g.abort();
  assert.equal(timers.count(), 0);
  g.hubReady();
  g.pageReady();
  g.pageFailed();
  timers.fireAll();
  assert.equal(shown, 0);

  let shown2 = 0;
  const g2 = startupGate(() => shown2++, { setTimer: timers.setTimer });
  g2.abort();
  g2.hubReady();
  g2.windowReady();
  g2.pageReady();
  assert.equal(shown2, 0);
  assert.equal(timers.count(), 0);
});

test('detachedRevealGate reveals immediately on ready() and falls back after 300ms on did-finish-load', () => {
  let shown = 0;
  const timers = fakeTimers();
  const g = detachedRevealGate(() => shown++, { setTimer: timers.setTimer });
  g.armFallback();
  g.armFallback();
  assert.deepEqual(timers.delays(), [DETACHED_REVEAL_FALLBACK_MS]);
  assert.equal(shown, 0);
  g.ready();
  assert.equal(shown, 1);
  assert.equal(timers.count(), 0);
  g.ready();
  assert.equal(shown, 1);

  // Fallback fires when ready() never arrives.
  let shown2 = 0;
  const g2 = detachedRevealGate(() => shown2++, { setTimer: timers.setTimer });
  g2.armFallback();
  timers.fireAll();
  assert.equal(shown2, 1);
  g2.ready();
  assert.equal(shown2, 1);

  // Abort cancels pending fallback and blocks future reveal.
  let shown3 = 0;
  const g3 = detachedRevealGate(() => shown3++, { setTimer: timers.setTimer });
  g3.armFallback();
  assert.equal(timers.count(), 1);
  g3.abort();
  assert.equal(timers.count(), 0);
  g3.ready();
  timers.fireAll();
  assert.equal(shown3, 0);
});

test('sameBindings detects unchanged keybinding lists', () => {
  const a = [
    { key: 'cmd+t', command: 'tab.new', when: 'terminal' },
    { key: 'cmd+,', command: 'app.settings', when: 'always' },
  ];
  assert.equal(sameBindings([], []), true);
  assert.equal(
    sameBindings(a, [
      { key: 'cmd+t', command: 'tab.new', when: 'terminal' },
      { key: 'cmd+,', command: 'app.settings', when: 'always' },
    ]),
    true,
  );
  assert.equal(sameBindings(a, a.slice(0, 1)), false);
  assert.equal(sameBindings(a, [a[0], { ...a[1], key: 'cmd+.' }]), false);
  assert.equal(sameBindings(a, [a[0], { ...a[1], command: 'app.quit' }]), false);
  assert.equal(sameBindings(a, [a[0], { ...a[1], when: 'shell' }]), false);
});
