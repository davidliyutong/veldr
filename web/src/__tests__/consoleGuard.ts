// Console-output hygiene guard for Vitest (installed by setup.ts).
//
// Any unexpected console.log / info / warn / error / debug during a test fails
// that test in afterEach so warnings (React act(...), duplicate keys, uncaught
// plugin faults) never accumulate silently. Tests that legitimately exercise
// warning/error paths opt in explicitly via expectConsole(), silenceConsole(),
// or withExpectedConsole().

export type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';

const METHODS: readonly ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug'];

export interface ConsoleRecord {
  method: ConsoleMethod;
  args: unknown[];
  text: string;
}

export type ConsoleMatcher = RegExp | string | ((record: ConsoleRecord) => boolean);

interface Expectation {
  matches: (record: ConsoleRecord) => boolean;
  calls: ConsoleRecord[];
}

export interface ExpectedConsoleHandle {
  readonly calls: readonly ConsoleRecord[];
  restore(): void;
}

const originals = new Map<ConsoleMethod, (...args: unknown[]) => void>();
let active = false;
let unexpected: ConsoleRecord[] = [];
const expectations = new Set<Expectation>();

function formatArg(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function formatRecord(args: unknown[]): string {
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

function toPredicate(match?: ConsoleMatcher | readonly ConsoleMethod[]): (record: ConsoleRecord) => boolean {
  if (match === undefined) return (r) => r.method === 'warn' || r.method === 'error';
  if (Array.isArray(match)) {
    const allowed = new Set<ConsoleMethod>(match);
    return (r) => allowed.has(r.method);
  }
  if (typeof match === 'string') return (r) => r.text.includes(match);
  if (match instanceof RegExp) return (r) => match.test(r.text);
  return match as (record: ConsoleRecord) => boolean;
}

/** Installs the console guard for the current test (called by setup.ts beforeEach). */
export function installConsoleGuard(): void {
  unexpected = [];
  expectations.clear();
  if (active) return;
  active = true;
  for (const method of METHODS) {
    const orig = console[method].bind(console);
    originals.set(method, orig);
    console[method] = (...args: unknown[]) => {
      const record: ConsoleRecord = { method, args, text: formatRecord(args) };
      for (const exp of expectations) {
        if (exp.matches(record)) {
          exp.calls.push(record);
          return;
        }
      }
      unexpected.push(record);
    };
  }
}

/** Restores console methods and fails the test if any unexpected output occurred
 * (called by setup.ts afterEach). When testFailed is already true, skips
 * throwing so the original assertion error is not masked. */
export function assertNoUnexpectedConsole(testFailed: boolean): void {
  const caught = unexpected;
  unexpected = [];
  expectations.clear();
  if (active) {
    active = false;
    for (const method of METHODS) {
      const orig = originals.get(method);
      if (orig) console[method] = orig;
    }
    originals.clear();
  }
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

/** Allows and captures matching console calls for the remainder of the current
 * test (default: warn and error). Returns a handle with captured calls and
 * restore(). */
export function expectConsole(match?: ConsoleMatcher | readonly ConsoleMethod[]): ExpectedConsoleHandle {
  const exp: Expectation = { matches: toPredicate(match), calls: [] };
  expectations.add(exp);
  return {
    get calls() {
      return exp.calls;
    },
    restore() {
      expectations.delete(exp);
    },
  };
}

/** Silences the named console methods (default: all) for the remainder of the
 * current test. Prefer expectConsole() with a specific pattern when asserting
 * an intentional warning or error. */
export function silenceConsole(...methods: ConsoleMethod[]): ExpectedConsoleHandle {
  return expectConsole(methods.length ? methods : METHODS);
}

/** Runs fn (sync or async) while allowing matching console calls, restoring the
 * guard as soon as fn settles. */
export function withExpectedConsole<T>(fn: () => T, match?: ConsoleMatcher | readonly ConsoleMethod[]): T {
  const handle = expectConsole(match);
  try {
    const result = fn();
    const maybePromise = result as unknown as PromiseLike<unknown> | null | undefined;
    if (maybePromise && typeof maybePromise.then === 'function') {
      return maybePromise.then(
        (v) => {
          handle.restore();
          return v;
        },
        (err) => {
          handle.restore();
          throw err;
        },
      ) as unknown as T;
    }
    handle.restore();
    return result;
  } catch (err) {
    handle.restore();
    throw err;
  }
}
