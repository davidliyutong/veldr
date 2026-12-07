import { beforeEach, vi } from 'vitest';
import { endRun } from './testRun.ts';

// What every test file of the app gets: jsdom lays nothing out and has no
// ResizeObserver, which the terminal's view observes its space with; one
// that tells nothing stands in (a test of the terminal brings its own,
// vtStage.ts).
class SilentResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = SilentResizeObserver;
}

// Before each test, whatever a test before it in the file left behind when
// its cleanup did not run to the end (a timeout, a failing step): its waits
// end (testRun.ts), the real
// clock, the globals as they were (vi.stubGlobal), and the page's
// visibility, network and visual viewport as jsdom has them. Tests set
// their own after this, in their beforeEach or body.
const properties: ReadonlyArray<readonly [object, string, PropertyDescriptor | undefined]> = [
  [document, 'visibilityState'],
  [navigator, 'onLine'],
  [window, 'visualViewport'],
].map(([o, k]) => [o as object, k as string, Object.getOwnPropertyDescriptor(o as object, k as string)] as const);

beforeEach(() => {
  endRun();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [o, k, d] of properties) {
    if (d) Object.defineProperty(o, k, d);
    else delete (o as Record<string, unknown>)[k];
  }
});
