import {
  assertNoUnexpectedConsole as assertNoUnexpectedConsoleFor,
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
  assertNoUnexpectedConsoleFor(guard, testFailed);
}

export function silenceConsole(...methods: ConsoleMethod[]): ExpectedConsoleHandle {
  return expectConsole(methods.length ? methods : consoleMethods);
}

export function withExpectedConsole<T>(fn: () => T, match?: ConsoleMatcher | readonly ConsoleMethod[]): T {
  return scoped(fn, expectConsole(match).restore);
}
