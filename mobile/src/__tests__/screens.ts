// What the tests of the app's screens share: where the app starts (its
// navigation stack, and a history entry of no earlier test), finding a
// row or a button as the user sees them, and deterministic fake-clock helpers.
import { act } from 'react';
import { vi } from 'vitest';
import { HOLD_MS } from '../../../web/src/ui/HoldButton.tsx';
import { HOME, HOME_STACK, type NavEntry, type NavStack } from '../app/nav.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LONG_PRESS_MS } from '../terminal/gestures.ts';
import { currentRun, stillRunning, trackWait } from './testRun.ts';

// Capture real event-loop / wall-clock primitives before any test fakes timers,
// so macrotask flushing (React, IndexedDB, WebCrypto, jsdom history.back) works
// deterministically without advancing or depending on the fake clock.
const realSetImmediate = globalThis.setImmediate;
const realSetTimeout = globalThis.setTimeout;
const realPerformanceNow = performance.now.bind(performance);

/** Selective fake timers that freeze timers and Date while leaving microtasks,
 * setImmediate, and performance.now intact for React, IndexedDB, and WebCrypto. */
export const FAKE_CLOCK_OPTIONS = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const,
};

/** Enables the deterministic fake clock for UI/backoff/hold tests. */
export function useFakeClock(): void {
  vi.useFakeTimers({ toFake: [...FAKE_CLOCK_OPTIONS.toFake] });
}

/** Yields one real Node macrotask turn without advancing fake timers. */
export function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    realSetImmediate(resolve);
  });
}

/** Flushes pending async React updates and macrotasks inside act(). */
export async function flushAct(): Promise<void> {
  await act(async () => {
    await nextTurn();
  });
}

/** Moves the fake clock forward by ms inside act(), letting triggered timers run. */
export async function elapse(ms: number): Promise<void> {
  stillRunning(currentRun());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** The stack of the home list with entries entered above it. */
export const at = (...entries: NavEntry[]): NavStack => (entries.length === 0 ? HOME_STACK : [HOME, ...entries]);

/** The app starts at stack, the history's entry holding none of an
 * earlier test's places. */
export function startAt(stack: NavStack = HOME_STACK): void {
  window.history.replaceState(null, '');
  useMobileStore.setState({ nav: stack });
}

/** A row of a list, by its data-row. */
export const row = (root: ParentNode, id: string): HTMLElement | null => root.querySelector(`[data-row="${CSS.escape(id)}"]`);

/** Presses a row (its open button). */
export async function openRow(root: ParentNode, id: string): Promise<void> {
  const el = row(root, id);
  if (!el) throw new Error(`no row ${id}`);
  await act(async () => {
    (el.querySelector('.ui-row-main') as HTMLButtonElement).click();
    await Promise.resolve();
  });
}

/** A button by its text, or else its accessible name (preferring the topmost open layer). */
export const button = (root: ParentNode, text: string): HTMLButtonElement | undefined => {
  const findIn = (scope: ParentNode) =>
    Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === text) ??
    Array.from(scope.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === text);
  const layers = root.querySelectorAll('.m-layer');
  const topLayer = layers.length > 0 ? layers[layers.length - 1]! : null;
  return ((topLayer ? findIn(topLayer) : undefined) ?? findIn(root)) as HTMLButtonElement | undefined;
};

/** Lets React, IndexedDB, WebCrypto, and in-process Hub microtasks/macrotasks
 * run until check holds, without sleeping on real timers. */
export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = realPerformanceNow() + timeoutMs;
  const mine = currentRun();
  const done = trackWait();
  let spins = 0;
  try {
    while (!(await check())) {
      stillRunning(mine);
      if (realPerformanceNow() > deadline) throw new Error('timed out waiting for condition');
      const spin = spins++;
      await act(async () => {
        if (spin < 16) await nextTurn();
        else await new Promise<void>((r) => realSetTimeout(r, 1));
      });
    }
  } finally {
    done();
  }
}

/** The page shown under the layers (the stack's last page). */
export const shownPage = (): string => {
  const nav = useMobileStore.getState().nav;
  for (let i = nav.length - 1; i >= 0; i--) {
    const p = nav[i]!.page;
    if (p === 'home' || p === 'chat' || p === 'terminal') return p;
  }
  return 'home';
};

/** Holds a button that acts only when held (the kit's HoldButton): a
 * finger down for ms (HOLD_MS and a little), then lifted. Requires fake timers. */
export async function hold(el: HTMLElement, ms = HOLD_MS + 60): Promise<void> {
  if (!vi.isFakeTimers()) throw new Error('hold() requires fake timers (call useFakeClock() or vi.useFakeTimers())');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  });
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    el.click();
  });
}

/** Holds a row still until its sheet opens (or, without one, it is selected).
 * Requires fake timers. */
export async function holdRow(el: HTMLElement, ms = LONG_PRESS_MS + 50): Promise<void> {
  if (!vi.isFakeTimers()) throw new Error('holdRow() requires fake timers (call useFakeClock() or vi.useFakeTimers())');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
  });
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    (el.querySelector('.ui-row-main') as HTMLElement | null)?.click();
  });
}
