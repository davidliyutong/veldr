import {
  consoleMethods,
  formattedConsole,
  scoped,
  type ConsoleMatcher,
  type ConsoleMethod,
  type ExpectedConsoleHandle,
} from '../../../scripts/__tests__/consoleGuard';
export type { ConsoleMatcher, ConsoleMethod, ConsoleRecord, ExpectedConsoleHandle } from '../../../scripts/__tests__/consoleGuard';

// Existing renderer scopes grant the outer expectation first refusal.
const guard = formattedConsole('outer');
export const installConsoleGuard = guard.begin;
export const expectConsole = guard.expectConsole;

export function assertNoUnexpectedConsole(testFailed: boolean): void {
  guard.restore();
  const caught = guard.drain();
  if (testFailed || caught.length === 0) return;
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

export function silenceConsole(...methods: ConsoleMethod[]): ExpectedConsoleHandle {
  return expectConsole(methods.length ? methods : consoleMethods);
}

export function withExpectedConsole<T>(fn: () => T, match?: ConsoleMatcher | readonly ConsoleMethod[]): T {
  return scoped(fn, expectConsole(match).restore);
}
