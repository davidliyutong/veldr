// Guards backend unit tests against unexpected console output and Node/Bun
// process warnings (loaded via backend/shared/testdata/preload.ts from
// backend/bunfig.toml). Any unexpected console.{log,info,warn,error,debug} or
// process.emitWarning call during a test is captured (silencing stdout/stderr
// pollution) and fails the test in afterEach unless explicitly opted in via
// silenceConsole(), expectConsole(), allowConsole(), or silenceWarnings().
import { format } from 'node:util';

import { captureConsole, consoleMethods, scoped, type ConsoleMethod } from '../../../scripts/__tests__/consoleGuard.ts';
export type { ConsoleMethod } from '../../../scripts/__tests__/consoleGuard.ts';

export interface ConsoleCall {
  method: ConsoleMethod;
  args: unknown[];
  text: string;
}

const origEmitWarning = process.emitWarning.bind(process);
const warningMatchers: Array<string | RegExp> = [];
const violations: string[] = [];
const guard = captureConsole<ConsoleCall>(
  (method, args) => ({ method, args, text: format(...args) }),
  (call) => violations.push(`console.${call.method}: ${call.text}`),
);
let installed = false;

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

  guard.install();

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
  guard.restore();
  process.emitWarning = origEmitWarning;
  installed = false;
  violations.length = 0;
  warningMatchers.length = 0;
}

/** Suppresses expected console output during fn (sync or async). */
export function silenceConsole<T>(fn: () => T, methods: readonly ConsoleMethod[] = consoleMethods): T {
  return scoped(fn, guard.expect(methods).restore);
}

/** Allows console output to print through to the real console during fn (for opt-in diagnostic reports). */
export function allowConsole<T>(fn: () => T, methods: readonly ConsoleMethod[] = consoleMethods): T {
  return scoped(fn, guard.expect(methods, true).restore);
}

/** Captures expected console output during fn and returns the result with all captured calls. */
export function expectConsole<T>(fn: () => Promise<T>, methods?: readonly ConsoleMethod[]): Promise<{ result: T; calls: ConsoleCall[] }>;
export function expectConsole<T>(fn: () => T, methods?: readonly ConsoleMethod[]): { result: T; calls: ConsoleCall[] };
export function expectConsole<T>(
  fn: () => T | Promise<T>,
  methods: readonly ConsoleMethod[] = consoleMethods,
): { result: T; calls: ConsoleCall[] } | Promise<{ result: T; calls: ConsoleCall[] }> {
  const { calls, restore } = guard.expect(methods);
  return scoped(fn, restore, (result) => ({ result, calls }));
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
  return scoped(fn, allowWarning(matchers));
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
  return scoped(
    fn,
    () => {
      process.stderr.write = prev;
    },
    (result) => ({ result, stderr: chunks.join('') }),
  );
}
