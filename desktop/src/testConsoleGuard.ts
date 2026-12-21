// Fails any desktop unit test that emits unexpected console output while
// keeping stdout/stderr clean for Node's spec and JUnit reporters. Injected
// automatically into every test bundle by desktop/test.mjs.
//
// Tests that intentionally exercise logged error or warning paths may wrap
// that call in `withExpectedConsole` (or `silenceConsole`) to capture and
// allow specific console methods within that scope.
import { after, afterEach, before } from 'node:test';
import { formatWithOptions } from 'node:util';

import { captureConsole, consoleMethods, scoped, type ConsoleMethod } from '../../scripts/__tests__/consoleGuard.ts';
export { consoleMethods as CONSOLE_GUARD_METHODS, type ConsoleMethod } from '../../scripts/__tests__/consoleGuard.ts';

export interface CapturedConsoleCall {
  readonly method: ConsoleMethod;
  readonly args: readonly unknown[];
  readonly formatted: string;
}

const GUARD_KEY = Symbol.for('desktop.testConsoleGuard');

const KNOWN_RUNTIME_WARNING_FIRST_LINE =
  /^\(node:\d+\)\s+(?:\[[^\]]+\]\s+)?ExperimentalWarning:\s+(?:(?:The\s+)?MockTimers(?:\s+API)?|SQLite)\s+is an experimental feature and might change at any time$/;
const NODE_TRACE_WARNINGS_HINT = /^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)$/;
const STACK_FRAME_LINE = /^\s+at\s+/;

/**
 * Matches only the two known Node.js 22 runtime ExperimentalWarnings emitted via
 * Node's default warning listener (`console.error`) by built-in APIs used in
 * desktop tests (`t.mock.timers` and `node:sqlite`). All other warnings
 * (DeprecationWarning, other ExperimentalWarnings, or application console calls)
 * remain failures.
 */
export function isKnownRuntimeWarning(method: ConsoleMethod, args: readonly unknown[]): boolean {
  if (method !== 'error' || args.length !== 1 || typeof args[0] !== 'string') return false;
  const lines = args[0].replace(/\r\n/g, '\n').split('\n');
  if (!KNOWN_RUNTIME_WARNING_FIRST_LINE.test(lines[0] ?? '')) return false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === '' || NODE_TRACE_WARNINGS_HINT.test(line) || STACK_FRAME_LINE.test(line)) continue;
    return false;
  }
  return true;
}

function createGuard() {
  const unexpected: CapturedConsoleCall[] = [];
  const capture = captureConsole<CapturedConsoleCall>(
    (method, args) =>
      isKnownRuntimeWarning(method, args) ? undefined : { method, args, formatted: formatWithOptions({ colors: false }, ...args) },
    (call) => unexpected.push(call),
  );
  return { capture, unexpected, installed: false };
}

function getGuardState() {
  const g = globalThis as typeof globalThis & { [GUARD_KEY]?: ReturnType<typeof createGuard> };
  return (g[GUARD_KEY] ??= createGuard());
}

function flushUnexpected(phase: string): void {
  const state = getGuardState();
  if (state.unexpected.length === 0) return;
  const entries = state.unexpected.splice(0);
  const details = entries.map((e) => `  console.${e.method}: ${e.formatted}`).join('\n');
  throw new Error(`Unexpected console output ${phase}:\n${details}`);
}

/** Installs the console guard and node:test hooks idempotently. */
export function installConsoleGuard(): void {
  const state = getGuardState();
  if (state.installed) return;
  state.installed = true;

  state.capture.install();

  before(() => {
    flushUnexpected('during test module setup');
  });

  afterEach(() => {
    flushUnexpected('during test');
  });

  after(() => {
    flushUnexpected('after tests completed');
  });
}

/** Runs `fn` while allowing and capturing console calls for `methods`
 * (defaults to all guarded methods). Supports both sync and async callbacks. */
export function withExpectedConsole<T>(
  fn: (calls: readonly CapturedConsoleCall[]) => Promise<T>,
  methods?: readonly ConsoleMethod[],
): Promise<T>;
export function withExpectedConsole<T>(fn: (calls: readonly CapturedConsoleCall[]) => T, methods?: readonly ConsoleMethod[]): T;
export function withExpectedConsole<T>(
  fn: (calls: readonly CapturedConsoleCall[]) => T | Promise<T>,
  methods: readonly ConsoleMethod[] = consoleMethods,
): T | Promise<T> {
  const { calls, restore } = getGuardState().capture.expect(methods);
  return scoped(() => fn(calls), restore);
}

/** Alias of `withExpectedConsole` for tests that want to suppress expected console noise. */
export const silenceConsole = withExpectedConsole;

// Only auto-install under Node's test runner (desktop/test.mjs injects this
// file into every test bundle); importing pure helpers from Bun tests stays
// side-effect free.
if (typeof process.versions?.bun === 'undefined') {
  installConsoleGuard();
}
