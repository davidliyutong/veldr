// Fails any desktop unit test that emits unexpected console output while
// keeping stdout/stderr clean for Node's spec and JUnit reporters. Injected
// automatically into every test bundle by desktop/test.mjs.
//
// Tests that intentionally exercise logged error or warning paths may wrap
// that call in `withExpectedConsole` (or `silenceConsole`) to capture and
// allow specific console methods within that scope.
import { after, afterEach, before } from 'node:test';
import { formatWithOptions } from 'node:util';

export type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';

export const CONSOLE_GUARD_METHODS: readonly ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug'];

export interface CapturedConsoleCall {
  readonly method: ConsoleMethod;
  readonly args: readonly unknown[];
  readonly formatted: string;
}

interface GuardScope {
  readonly methods: ReadonlySet<ConsoleMethod>;
  readonly calls: CapturedConsoleCall[];
}

interface GuardState {
  installed: boolean;
  readonly originals: Record<ConsoleMethod, (...args: unknown[]) => void>;
  readonly scopes: GuardScope[];
  readonly unexpected: CapturedConsoleCall[];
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

function getGuardState(): GuardState {
  const g = globalThis as Record<PropertyKey, unknown>;
  let state = g[GUARD_KEY] as GuardState | undefined;
  if (!state) {
    state = {
      installed: false,
      originals: {
        log: console.log.bind(console),
        info: console.info.bind(console),
        warn: console.warn.bind(console),
        error: console.error.bind(console),
        debug: console.debug.bind(console),
      },
      scopes: [],
      unexpected: [],
    };
    g[GUARD_KEY] = state;
  }
  return state;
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

  for (const method of CONSOLE_GUARD_METHODS) {
    console[method] = (...args: unknown[]) => {
      if (isKnownRuntimeWarning(method, args)) return;
      const formatted = formatWithOptions({ colors: false }, ...args);
      const entry: CapturedConsoleCall = { method, args, formatted };
      for (let i = state.scopes.length - 1; i >= 0; i--) {
        const scope = state.scopes[i]!;
        if (scope.methods.has(method)) {
          scope.calls.push(entry);
          return;
        }
      }
      state.unexpected.push(entry);
    };
  }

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

function isPromiseLike<T>(v: unknown): v is PromiseLike<T> {
  return (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function';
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
  methods: readonly ConsoleMethod[] = CONSOLE_GUARD_METHODS,
): T | Promise<T> {
  const state = getGuardState();
  const scope: GuardScope = { methods: new Set(methods), calls: [] };
  state.scopes.push(scope);
  const pop = () => {
    const idx = state.scopes.lastIndexOf(scope);
    if (idx >= 0) state.scopes.splice(idx, 1);
  };
  try {
    const out = fn(scope.calls);
    if (isPromiseLike<T>(out)) {
      return Promise.resolve(out).finally(pop);
    }
    pop();
    return out;
  } catch (err) {
    pop();
    throw err;
  }
}

/** Alias of `withExpectedConsole` for tests that want to suppress expected console noise. */
export const silenceConsole = withExpectedConsole;

// Only auto-install under Node's test runner (desktop/test.mjs injects this
// file into every test bundle); importing pure helpers from Bun tests stays
// side-effect free.
if (typeof process.versions?.bun === 'undefined') {
  installConsoleGuard();
}
