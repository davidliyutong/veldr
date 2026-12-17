// Shared test machinery only. Each runner owns its hooks and warning policy.
export const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
export type ConsoleMethod = (typeof consoleMethods)[number];

export function scoped<T>(run: () => T, release: () => void): T;
export function scoped<T, U>(run: () => T | Promise<T>, release: () => void, finish: (result: T) => U): U | Promise<U>;
export function scoped<T, U>(run: () => T | Promise<T>, release: () => void, finish?: (result: T) => U) {
  let value: T | Promise<T>;
  try {
    value = run();
    if (value != null && typeof (value as Promise<T>).then === 'function') {
      const done = Promise.resolve(value).finally(release);
      return finish ? done.then(finish) : done;
    }
  } catch (error) {
    release();
    throw error;
  }
  release();
  return finish ? finish(value as T) : value;
}

type Matcher<C> = (call: C) => boolean;
type Scope<C> = { match: Matcher<C>; calls: C[]; echo: boolean };

export function captureConsole<C extends { method: ConsoleMethod }>(
  record: (method: ConsoleMethod, args: unknown[]) => C | undefined,
  unexpected: (call: C) => void,
  precedence: 'inner' | 'outer' = 'inner',
) {
  const saved = new Map<ConsoleMethod, (...args: unknown[]) => void>();
  const scopes: Scope<C>[] = [];
  function install() {
    for (const method of consoleMethods) {
      if (!saved.has(method)) saved.set(method, console[method]);
      console[method] = (...args: unknown[]) => {
        const call = record(method, args);
        if (!call) return;
        const scope = scopes.find((s) => s.match(call));
        if (!scope) return unexpected(call);
        scope.calls.push(call);
        if (scope.echo) saved.get(method)!.apply(console, args);
      };
    }
  }
  function clear() {
    scopes.length = 0;
  }
  function restore() {
    clear();
    for (const [method, original] of saved) console[method] = original;
    saved.clear();
  }
  function expect(filter: Matcher<C> | readonly ConsoleMethod[], echo = false) {
    const match: Matcher<C> = typeof filter === 'function' ? filter : (call) => filter.includes(call.method);
    const scope: Scope<C> = { match, calls: [], echo };
    if (precedence === 'inner') scopes.unshift(scope);
    else scopes.push(scope);
    return {
      calls: scope.calls,
      restore() {
        const i = scopes.indexOf(scope);
        if (i !== -1) scopes.splice(i, 1);
      },
    };
  }
  return { install, restore, clear, expect };
}

type Call = { method: ConsoleMethod; text: string };
export type ConsoleRecord = Call & { args: unknown[] };
export type ConsoleMatcher = RegExp | string | Matcher<ConsoleRecord>;
export interface ExpectedConsoleHandle {
  readonly calls: readonly ConsoleRecord[];
  restore(): void;
}

function arg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function format(args: unknown[]) {
  if (typeof args[0] !== 'string' || !/%[sdifjoO%]/.test(args[0])) return args.map(arg).join(' ');
  let i = 1;
  const message = args[0].replace(/%([sdifjoO%])/g, (m, spec: string) => {
    if (spec === '%') return '%';
    return i < args.length ? arg(args[i++]) : m;
  });
  return [message, ...args.slice(i).map(arg)].join(' ');
}

// Stateful regular expressions must match the same way during capture and verification.
function matches(pattern: RegExp, text: string) {
  if (!pattern.global && !pattern.sticky) return pattern.test(text);
  const index = pattern.lastIndex;
  const found = pattern.test(text);
  pattern.lastIndex = index;
  return found;
}

function testConsole<C extends Call>(record: (method: ConsoleMethod, args: unknown[]) => C, precedence: 'inner' | 'outer') {
  const unexpected: C[] = [];
  const guard = captureConsole(record, (call) => unexpected.push(call), precedence);
  function drain() {
    guard.clear();
    return unexpected.splice(0);
  }
  function begin() {
    drain();
    guard.install();
  }
  function check(phase = 'during test', hint = '') {
    const calls = drain();
    if (!calls.length) return;
    const details = calls.map((c) => '  console.' + c.method + ': ' + c.text).join('\n');
    throw new Error('Unexpected console output ' + phase + ':\n' + details + hint);
  }
  async function withExpectedConsole<T>(patterns: Partial<Record<ConsoleMethod, RegExp[]>>, run: () => T | Promise<T>) {
    const { calls, restore } = guard.expect((c) => !!patterns[c.method]?.some((p) => matches(p, c.text)));
    const result = await scoped(async () => run(), restore);
    for (const method of consoleMethods) {
      for (const pattern of patterns[method] ?? []) {
        if (!calls.some((c) => c.method === method && matches(pattern, c.text))) {
          throw new Error('Expected console.' + method + ' matching ' + String(pattern) + ', but it was not logged');
        }
      }
    }
    return { result, calls };
  }
  async function silenceConsole<T>(run: () => T | Promise<T>) {
    return scoped(async () => run(), guard.expect(consoleMethods).restore);
  }
  return { ...guard, begin, drain, check, withExpectedConsole, silenceConsole };
}

/** Worker and portal tests compare the raw arguments. */
export function plainConsole() {
  return testConsole((method, args) => ({ method, text: args.map(arg).join(' ') }), 'inner');
}

/** Asserts that a formatted console guard recorded no unexpected calls (unless the test already failed). */
export function assertNoUnexpectedConsole(guard: { restore(): void; drain(): readonly Call[] }, testFailed: boolean): void {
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

/** React diagnostics include printf placeholders in the format argument. */
export function formattedConsole(precedence: 'inner' | 'outer') {
  const guard = testConsole((method, args) => ({ method, args, text: format(args) }), precedence);
  function expectConsole(match: ConsoleMatcher | readonly ConsoleMethod[] = ['warn', 'error']): ExpectedConsoleHandle {
    if (typeof match === 'string') return guard.expect((c) => c.text.includes(match));
    if (match instanceof RegExp) return guard.expect((c) => matches(match, c.text));
    return guard.expect(match);
  }
  return { ...guard, expectConsole };
}
