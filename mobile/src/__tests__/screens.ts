// What the tests of the app's screens share: where the app starts (its
// navigation stack, and a history entry of no earlier test), and finding a
// row or a button as the user sees them.
import { act } from 'react';
import { vi } from 'vitest';
import { HOLD_MS } from '../../../web/src/ui/HoldButton.tsx';
import { HOME, HOME_STACK, type NavEntry, type NavStack } from '../app/nav.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { currentRun, stillRunning } from './testRun.ts';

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

/** Lets React and the timers run until check holds. */
export async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const mine = currentRun();
  while (!check()) {
    stillRunning(mine);
    if (performance.now() > deadline) throw new Error('timed out waiting for condition');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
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
 * finger down for ms (HOLD_MS and a little), then lifted; on vitest's fake
 * clock as on the real one. */
export async function hold(el: HTMLElement, ms = HOLD_MS + 60): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  });
  await act(async () => {
    if (vi.isFakeTimers()) vi.advanceTimersByTime(ms);
    else await new Promise((r) => setTimeout(r, ms));
  });
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    el.click();
  });
}
