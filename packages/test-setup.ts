// Global Vitest setup for shared package unit tests (renderer/vitest.packages.config.ts).
// Keeps package tests isolated from renderer/ and plugins/ singletons.
if (typeof window === 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: undefined, configurable: true, writable: true });
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, beforeEach, vi } from 'vitest';
import { setLocale } from '@workspace/ui/kit';
import { installMessages } from '@workspace/session-i18n';
import { sharedEn } from '@workspace/session-i18n/en';
import { sharedZhCN } from '@workspace/session-i18n/zh-CN';
import {
  consoleMethods,
  formattedConsole,
  scoped,
  type ConsoleMatcher,
  type ConsoleMethod,
  type ExpectedConsoleHandle,
} from '../scripts/__tests__/consoleGuard.ts';

installMessages('en', sharedEn);
installMessages('zh-CN', sharedZhCN);
setLocale('en');

const guard = formattedConsole('outer');
export const expectConsole = guard.expectConsole;

export function silenceConsole(...methods: ConsoleMethod[]): ExpectedConsoleHandle {
  return expectConsole(methods.length ? methods : consoleMethods);
}

export function withExpectedConsole<T>(fn: () => T, match?: ConsoleMatcher | readonly ConsoleMethod[]): T {
  return scoped(fn, expectConsole(match).restore);
}

beforeEach(() => {
  if (typeof document !== 'undefined') document.documentElement.style.fontSize = '13px';
  setLocale('en');
  guard.begin();
});

afterEach((ctx) => {
  const testFailed = ctx.task.result?.state === 'fail';
  try {
    if (vi.isFakeTimers()) {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
    setLocale('en');
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.clear();
      } catch {
        /* ignore */
      }
      try {
        window.sessionStorage.clear();
      } catch {
        /* ignore */
      }
    }
  } finally {
    guard.restore();
    const caught = guard.drain();
    if (!testFailed && caught.length > 0) {
      const preview = caught
        .slice(0, 6)
        .map((r) => `  [console.${r.method}] ${r.text.split('\n')[0]!.slice(0, 200)}`)
        .join('\n');
      const more = caught.length > 6 ? `\n  ... and ${caught.length - 6} more` : '';
      throw new Error(
        `Unexpected console output (${caught.length} call${caught.length === 1 ? '' : 's'}):\n${preview}${more}\n` +
          'Fix the warning/error, or opt in explicitly with expectConsole() / silenceConsole() / withExpectedConsole().',
      );
    }
  }
});
