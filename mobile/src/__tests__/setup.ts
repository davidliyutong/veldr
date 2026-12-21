import { installMessages } from '@workspace/session-i18n';
import { sharedEn } from '@workspace/session-i18n/en';
import { sharedZhCN } from '@workspace/session-i18n/zh-CN';
import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import { endRun } from './testRun.ts';
import { formattedConsole } from '../../../scripts/__tests__/consoleGuard';
export type {
  ConsoleMethod,
  ConsoleMatcher,
  ConsoleRecord as CapturedConsoleCall,
  ExpectedConsoleHandle,
} from '../../../scripts/__tests__/consoleGuard';

installMessages('en', sharedEn);
installMessages('zh-CN', sharedZhCN);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

// jsdom returns null from HTMLCanvasElement.prototype.getContext() after logging
// a "Not implemented" error to stderr. Production code handles null cleanly
// (terminal cell measurement and QR canvas fallback); stub it quietly here
// while leaving it configurable/writable for tests that spy on or override it.
if (typeof HTMLCanvasElement !== 'undefined') {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value: () => null,
  });
}

// Keep capturing between tests through afterAll, including late React work.
const guard = formattedConsole('inner');
export const { expectConsole, withExpectedConsole, silenceConsole } = guard;
guard.begin();

// Before each test, whatever a test before it in the file left behind when
// its cleanup did not run to the end (a timeout, a failing step): its waits
// end (testRun.ts), the real clock, the globals as they were (vi.stubGlobal),
// and the page's visibility, network and visual viewport as jsdom has them.
// Tests set their own after this, in their beforeEach or body.
const properties: ReadonlyArray<readonly [object, string, PropertyDescriptor | undefined]> = [
  [document, 'visibilityState'],
  [navigator, 'onLine'],
  [window, 'visualViewport'],
].map(([o, k]) => [o as object, k as string, Object.getOwnPropertyDescriptor(o as object, k as string)] as const);

beforeEach(() => {
  endRun();
  guard.begin();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [o, k, d] of properties) {
    if (d) Object.defineProperty(o, k, d);
    else delete (o as Record<string, unknown>)[k];
  }
});

afterEach((ctx) => {
  guard.clear();
  if (vi.isFakeTimers()) {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
  if (ctx.task.result?.state === 'fail') guard.drain();
  else
    guard.check(
      'during test',
      '\nFix the warning/error, or opt in explicitly with expectConsole() / withExpectedConsole() / silenceConsole().',
    );
});

afterAll(() => {
  guard.restore();
  guard.check('outside test');
});
