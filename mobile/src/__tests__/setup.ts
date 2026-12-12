import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import { endRun } from './testRun.ts';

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

export type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';

const CONSOLE_METHODS: readonly ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug'];

export interface CapturedConsoleCall {
  readonly method: ConsoleMethod;
  readonly args: readonly unknown[];
  readonly text: string;
}

export type ConsoleMatcher = RegExp | string | ((call: CapturedConsoleCall) => boolean);

export interface ExpectedConsoleHandle {
  readonly calls: readonly CapturedConsoleCall[];
  restore(): void;
}

interface ActiveExpectation {
  readonly matches: (call: CapturedConsoleCall) => boolean;
  readonly matched: CapturedConsoleCall[];
}

const originals: Record<ConsoleMethod, (...args: unknown[]) => void> = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  debug: console.debug.bind(console),
};

let unexpected: CapturedConsoleCall[] = [];
const expectationStack: ActiveExpectation[] = [];

function formatArg(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.stack ?? `${v.name}: ${v.message}`;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function formatArgs(args: unknown[]): string {
  if (args.length === 0) return '';
  if (typeof args[0] === 'string' && /%[sdifjoO%]/.test(args[0])) {
    let idx = 1;
    const substituted = args[0].replace(/%([sdifjoO%])/g, (m, spec: string) => {
      if (spec === '%') return '%';
      if (idx >= args.length) return m;
      return formatArg(args[idx++]);
    });
    const rest = args.slice(idx).map(formatArg);
    return rest.length ? `${substituted} ${rest.join(' ')}` : substituted;
  }
  return args.map(formatArg).join(' ');
}

function toPredicate(match?: ConsoleMatcher | readonly ConsoleMethod[]): (call: CapturedConsoleCall) => boolean {
  if (match === undefined) return (c) => c.method === 'warn' || c.method === 'error';
  if (Array.isArray(match)) {
    const allowed = new Set<ConsoleMethod>(match);
    return (c) => allowed.has(c.method);
  }
  if (typeof match === 'string') return (c) => c.text.includes(match);
  if (match instanceof RegExp) return (c) => match.test(c.text);
  return match as (call: CapturedConsoleCall) => boolean;
}

function installConsoleGuard(): void {
  for (const method of CONSOLE_METHODS) {
    console[method] = (...args: unknown[]) => {
      const call: CapturedConsoleCall = { method, args, text: formatArgs(args) };
      for (let i = expectationStack.length - 1; i >= 0; i--) {
        const exp = expectationStack[i]!;
        if (exp.matches(call)) {
          exp.matched.push(call);
          return;
        }
      }
      unexpected.push(call);
    };
  }
}

function restoreConsole(): void {
  for (const method of CONSOLE_METHODS) {
    console[method] = originals[method];
  }
}

installConsoleGuard();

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
  unexpected = [];
  expectationStack.length = 0;
  installConsoleGuard();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [o, k, d] of properties) {
    if (d) Object.defineProperty(o, k, d);
    else delete (o as Record<string, unknown>)[k];
  }
});

afterEach((ctx) => {
  expectationStack.length = 0;
  if (vi.isFakeTimers()) {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
  const calls = unexpected.splice(0);
  if (ctx.task.result?.state === 'fail' || calls.length === 0) return;
  const details = calls.map((c) => `  console.${c.method}: ${c.text}`).join('\n');
  throw new Error(
    `Unexpected console output during test:\n${details}\n` +
      'Fix the warning/error, or opt in explicitly with expectConsole() / withExpectedConsole() / silenceConsole().',
  );
});

afterAll(() => {
  restoreConsole();
  const calls = unexpected.splice(0);
  if (calls.length > 0) {
    const details = calls.map((c) => `  console.${c.method}: ${c.text}`).join('\n');
    throw new Error(`Unexpected console output outside test:\n${details}`);
  }
});

/** Allows and captures matching console calls for the remainder of the current
 * test (default: warn and error). Returns captured calls and a restore(). */
export function expectConsole(match?: ConsoleMatcher | readonly ConsoleMethod[]): ExpectedConsoleHandle {
  const entry: ActiveExpectation = { matches: toPredicate(match), matched: [] };
  expectationStack.push(entry);
  return {
    get calls() {
      return entry.matched;
    },
    restore() {
      const idx = expectationStack.indexOf(entry);
      if (idx >= 0) expectationStack.splice(idx, 1);
    },
  };
}

/**
 * Opt-in helper for tests that intentionally trigger console output.
 * Swallows matching calls and asserts every listed pattern was observed.
 */
export async function withExpectedConsole<T>(
  patterns: Partial<Record<ConsoleMethod, RegExp[]>>,
  fn: () => T | Promise<T>,
): Promise<{ result: T; calls: CapturedConsoleCall[] }> {
  const entry: ActiveExpectation = {
    matches: (call) => {
      const pats = patterns[call.method];
      return pats ? pats.some((p) => p.test(call.text)) : false;
    },
    matched: [],
  };
  expectationStack.push(entry);
  try {
    const result = await fn();
    for (const method of CONSOLE_METHODS) {
      const expected = patterns[method];
      if (!expected) continue;
      for (const re of expected) {
        if (!entry.matched.some((c) => c.method === method && re.test(c.text))) {
          throw new Error(`Expected console.${method} matching ${String(re)}, but it was not logged`);
        }
      }
    }
    return { result, calls: entry.matched };
  } finally {
    const idx = expectationStack.indexOf(entry);
    if (idx >= 0) expectationStack.splice(idx, 1);
  }
}

/** Opt-in helper for tests that intentionally silence all console output within a callback. */
export async function silenceConsole<T>(fn: () => T | Promise<T>): Promise<T> {
  const entry: ActiveExpectation = { matches: () => true, matched: [] };
  expectationStack.push(entry);
  try {
    return await fn();
  } finally {
    const idx = expectationStack.indexOf(entry);
    if (idx >= 0) expectationStack.splice(idx, 1);
  }
}
