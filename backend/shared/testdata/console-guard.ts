// Guards backend unit tests against unexpected console output and Node/Bun
// process warnings (loaded via backend/shared/testdata/preload.ts from
// backend/bunfig.toml). Any unexpected console.{log,info,warn,error,debug} or
// process.emitWarning call during a test is captured (silencing stdout/stderr
// pollution) and fails the test in afterEach unless explicitly opted in via
// silenceConsole(), expectConsole(), allowConsole(), or silenceWarnings().
import { format } from 'node:util';

export type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';

const METHODS: readonly ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug'];

export interface ConsoleCall {
  method: ConsoleMethod;
  args: unknown[];
  text: string;
}

interface CaptureScope {
  methods: ReadonlySet<ConsoleMethod>;
  calls: ConsoleCall[];
  passthrough: boolean;
}

const originals: Record<ConsoleMethod, (...args: unknown[]) => void> = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  debug: console.debug.bind(console),
};

const origEmitWarning = process.emitWarning.bind(process);

let installed = false;
const consoleScopes: CaptureScope[] = [];
const warningMatchers: Array<string | RegExp> = [];
const violations: string[] = [];

function formatArgs(args: unknown[]): string {
  return format(...args);
}

function warningCodeOf(warning: string | Error, typeOrOpts?: unknown, code?: string): string {
  if (typeof code === 'string') return code;
  if (typeOrOpts && typeof typeOrOpts === 'object' && 'code' in typeOrOpts) {
    const c = (typeOrOpts as { code?: unknown }).code;
    if (typeof c === 'string') return c;
  }
  if (warning instanceof Error && 'code' in warning) {
    const c = (warning as { code?: unknown }).code;
    if (typeof c === 'string') return c;
  }
  return '';
}

function warningMatches(matcher: string | RegExp, code: string, text: string): boolean {
  if (typeof matcher === 'string') return code === matcher || text.includes(matcher);
  return matcher.test(code) || matcher.test(text);
}

/** Installs the console and process-warning interceptors (idempotent). */
export function installConsoleGuard(): void {
  if (installed) return;
  installed = true;

  for (const method of METHODS) {
    console[method] = (...args: unknown[]) => {
      for (let i = consoleScopes.length - 1; i >= 0; i--) {
        const scope = consoleScopes[i]!;
        if (scope.methods.has(method)) {
          scope.calls.push({ method, args, text: formatArgs(args) });
          if (scope.passthrough) originals[method](...args);
          return;
        }
      }
      violations.push(`console.${method}: ${formatArgs(args)}`);
    };
  }

  process.emitWarning = ((warning: string | Error, typeOrOpts?: unknown, code?: string, ctor?: unknown) => {
    const c = warningCodeOf(warning, typeOrOpts, code);
    const text = typeof warning === 'string' ? warning : warning.message;
    for (let i = warningMatchers.length - 1; i >= 0; i--) {
      if (warningMatches(warningMatchers[i]!, c, text)) return;
    }
    const label = c ? `[${c}] ${text}` : text;
    violations.push(`process.emitWarning: ${label}`);
    void ctor;
  }) as typeof process.emitWarning;
}

/** Returns and clears any uncaptured console/warning violations recorded so far. */
export function drainConsoleViolations(): string[] {
  return violations.splice(0);
}

/** Throws if any unexpected console output or warning was emitted since the last check. */
export function assertNoUnexpectedConsole(): void {
  const got = drainConsoleViolations();
  if (got.length === 0) return;
  const preview = got
    .slice(0, 10)
    .map((line) => `  ${line}`)
    .join('\n');
  const more = got.length > 10 ? `\n  ... +${got.length - 10} more` : '';
  throw new Error(
    `Unexpected console/warning output during test (${got.length}):\n${preview}${more}\n` +
      `Wrap intentional output with silenceConsole(), expectConsole(), or silenceWarnings() from '#shared/testdata/console-guard.ts'.`,
  );
}

/** Restores the original console and emitWarning implementations (for guard self-tests). */
export function uninstallConsoleGuard(): void {
  if (!installed) return;
  for (const method of METHODS) console[method] = originals[method];
  process.emitWarning = origEmitWarning;
  installed = false;
  violations.length = 0;
  consoleScopes.length = 0;
  warningMatchers.length = 0;
}

function isPromiseLike<T>(v: unknown): v is PromiseLike<T> {
  return typeof v === 'object' && v !== null && 'then' in v && typeof (v as { then?: unknown }).then === 'function';
}

function withScope<T>(scope: CaptureScope, fn: () => T): T {
  consoleScopes.push(scope);
  const pop = () => {
    const idx = consoleScopes.lastIndexOf(scope);
    if (idx >= 0) consoleScopes.splice(idx, 1);
  };
  try {
    const res = fn();
    if (isPromiseLike(res)) {
      return Promise.resolve(res).finally(pop) as T;
    }
    pop();
    return res;
  } catch (err) {
    pop();
    throw err;
  }
}

/** Suppresses expected console output during fn (sync or async). */
export function silenceConsole<T>(fn: () => T, methods: readonly ConsoleMethod[] = METHODS): T {
  return withScope({ methods: new Set(methods), calls: [], passthrough: false }, fn);
}

/** Allows console output to print through to the real console during fn (for opt-in diagnostic reports). */
export function allowConsole<T>(fn: () => T, methods: readonly ConsoleMethod[] = METHODS): T {
  return withScope({ methods: new Set(methods), calls: [], passthrough: true }, fn);
}

/** Captures expected console output during fn and returns the result with all captured calls. */
export function expectConsole<T>(fn: () => Promise<T>, methods?: readonly ConsoleMethod[]): Promise<{ result: T; calls: ConsoleCall[] }>;
export function expectConsole<T>(fn: () => T, methods?: readonly ConsoleMethod[]): { result: T; calls: ConsoleCall[] };
export function expectConsole<T>(
  fn: () => T | Promise<T>,
  methods: readonly ConsoleMethod[] = METHODS,
): { result: T; calls: ConsoleCall[] } | Promise<{ result: T; calls: ConsoleCall[] }> {
  const scope: CaptureScope = { methods: new Set(methods), calls: [], passthrough: false };
  consoleScopes.push(scope);
  const pop = () => {
    const idx = consoleScopes.lastIndexOf(scope);
    if (idx >= 0) consoleScopes.splice(idx, 1);
  };
  try {
    const res = fn();
    if (isPromiseLike<T>(res)) {
      return Promise.resolve(res).then(
        (result) => {
          pop();
          return { result, calls: scope.calls };
        },
        (err) => {
          pop();
          throw err;
        },
      );
    }
    pop();
    return { result: res, calls: scope.calls };
  } catch (err) {
    pop();
    throw err;
  }
}

/** Suppresses expected process.emitWarning calls matching code/pattern until
 * the returned disposer is called (for suite-level beforeAll/afterAll). */
export function allowWarning(matchers: string | RegExp | ReadonlyArray<string | RegExp>): () => void {
  const list = Array.isArray(matchers) ? matchers : [matchers];
  warningMatchers.push(...list);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    for (const m of list) {
      const idx = warningMatchers.lastIndexOf(m);
      if (idx >= 0) warningMatchers.splice(idx, 1);
    }
  };
}

/** Suppresses expected process.emitWarning calls matching code/pattern during fn (sync or async). */
export function silenceWarnings<T>(matchers: string | RegExp | ReadonlyArray<string | RegExp>, fn: () => T): T {
  const dispose = allowWarning(matchers);
  try {
    const res = fn();
    if (isPromiseLike(res)) {
      return Promise.resolve(res).finally(dispose) as T;
    }
    dispose();
    return res;
  } catch (err) {
    dispose();
    throw err;
  }
}

/** Captures direct process.stderr.write calls during fn (for CLI command tests). */
export function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }>;
export function captureStderr<T>(fn: () => T): { result: T; stderr: string };
export function captureStderr<T>(fn: () => T | Promise<T>): { result: T; stderr: string } | Promise<{ result: T; stderr: string }> {
  const chunks: string[] = [];
  const prev = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array, encodingOrCb?: unknown, cb?: unknown) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : typeof cb === 'function' ? cb : undefined;
    if (done) (done as () => void)();
    return true;
  }) as typeof process.stderr.write;
  const restore = () => {
    process.stderr.write = prev;
  };
  try {
    const res = fn();
    if (isPromiseLike<T>(res)) {
      return Promise.resolve(res).then(
        (result) => {
          restore();
          return { result, stderr: chunks.join('') };
        },
        (err) => {
          restore();
          throw err;
        },
      );
    }
    restore();
    return { result: res, stderr: chunks.join('') };
  } catch (err) {
    restore();
    throw err;
  }
}
