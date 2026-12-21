import { afterEach, beforeEach, vi } from 'vitest';
import { plainConsole } from '../../../../scripts/__tests__/consoleGuard';
export type { ConsoleMethod } from '../../../../scripts/__tests__/consoleGuard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export const TEST_NOW = 1_760_000_000_000;

/** The window a test draws the portal in: its width chooses the layout
 * (lib/layout.tsx), its pointer the sizes; jsdom has no media queries, so
 * window.matchMedia answers from this. Each test starts wide, with a
 * mouse. */
export interface TestViewport {
  width: number;
  coarse: boolean;
}
const WIDE: TestViewport = { width: 1280, coarse: false };
export const viewport: TestViewport = { ...WIDE };

/** The lists listening to a media query's changes. */
const mediaListeners = new Set<() => void>();

/** Draws the portal in another window: the next mounts, and the ones
 * mounted, whose media queries change (a window resized, a phone turned).
 * A phone's is 390 px wide and touched. */
export function setViewport(next: Partial<TestViewport>): void {
  Object.assign(viewport, next);
  for (const fn of [...mediaListeners]) fn();
}

function matches(query: string): boolean {
  if (query === '(prefers-color-scheme: dark)') return true;
  const min = /\(min-width:\s*(\d+)px\)/.exec(query);
  if (min) return viewport.width >= Number(min[1]);
  const max = /\(max-width:\s*(\d+)px\)/.exec(query);
  if (max) return viewport.width <= Number(max[1]);
  if (/\(pointer:\s*coarse\)|\(hover:\s*none\)/.test(query)) return viewport.coarse;
  if (/\(pointer:\s*fine\)|\(hover:\s*hover\)/.test(query)) return !viewport.coarse;
  return false;
}

window.matchMedia = (query: string) => {
  const list = {
    get matches() {
      return matches(query);
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, fn: () => void) => void mediaListeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => void mediaListeners.delete(fn),
    addListener: (fn: () => void) => void mediaListeners.add(fn),
    removeListener: (fn: () => void) => void mediaListeners.delete(fn),
    dispatchEvent: () => false,
  };
  return list as unknown as MediaQueryList;
};

// The kit's toolbars and notices measure their room with a ResizeObserver,
// which jsdom lacks; nothing is laid out here to measure.
class SilentResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = SilentResizeObserver;
}

const guard = plainConsole();
export const { withExpectedConsole, silenceConsole } = guard;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TEST_NOW);
  guard.begin();
});

afterEach(() => {
  guard.clear();
  try {
    vi.clearAllTimers();
    vi.useRealTimers();
    localStorage.clear();
    Object.assign(viewport, WIDE);
    for (const name of ['layout', 'theme', 'contrast', 'motion']) delete document.documentElement.dataset[name];
  } finally {
    guard.restore();
  }
  guard.check();
});
