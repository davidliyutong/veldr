// Static hygiene checker for standard (non-extended) unit tests across all
// packages (`backend/`, `web/`, `desktop/`, `mobile/`, `site/`, `cloud/`).
//
// Prevents two recurring classes of CI instability at the root:
//
// 1. Environment & external-process dependencies in standard tests (P0 #2):
//    - `no-bun-which`: `Bun.which(...)` probes host PATH (never allowed outside
//      `extended`/`extendedDescribe`, not even in `integration.test.ts`).
//    - `no-build-script`: importing `scripts/build` or spawning `scripts/build.ts`
//      or `native/build.sh` outside `extended` or a gated `integration.test.ts`.
//    - `no-subprocess`: spawning subprocesses (`Bun.spawn`, `Bun.spawnSync`,
//      `node:child_process`, `execa`) outside `extended` or a gated
//      `integration.test.ts`.
//    - `unguarded-integration-test`: `**/integration.test.ts` without an explicit
//      `process.env.*` opt-in skip gate.
//
// 2. Real-time waits & timer races in standard tests (Core Goal #2):
//    - `no-bun-sleep`: `Bun.sleep(...)` / `Bun.sleepSync(...)` outside `extended`.
//    - `no-timers-promises`: calling `setTimeout`/`setInterval` imported from
//      `node:timers/promises` outside `extended`.
//    - `no-real-settimeout`: `setTimeout(fn, delay)` with non-zero or dynamic
//      delay outside `extended` and outside deterministic fake timers
//      (`vi.useFakeTimers()` / `jest.useFakeTimers()` / `mock.timers.enable()`
//      without `shouldAdvanceTime: true`). Zero-delay macrotask flushes
//      (`setTimeout(fn)` / `setTimeout(fn, 0)`) are allowed.
//    - `no-real-setinterval`: `setInterval(...)` outside `extended` and outside
//      deterministic fake timers.
//    - `no-sleep-helper`: standalone `sleep(...)` calls with non-zero or dynamic
//      delay outside `extended` and outside deterministic fake timers.
//    - `no-atomics-wait`: `Atomics.wait(...)` outside `extended`.
//
// File-local helper functions referenced exclusively by `extended`/`extendedDescribe`
// blocks (transitively) are exempt; any helper reachable from standard tests or
// unguarded top-level hooks is checked.
//
// Remaining justified exceptions are tracked in `spec/allowlists/test-hygiene.json`
// under the shrink-only rule (`<repo-rel-path> [<rule>]`).
//
// Usage:
//   bun backend/scripts/test-hygiene.ts --check
//   bun backend/scripts/test-hygiene.ts --scan
//   bun backend/scripts/test-hygiene.ts --check --root <repo-root>
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAllowlist, reconcileAllowlist } from './allowlists.ts';
import { extractImports, tokenize, type Token } from './import-graph.ts';

export const TEST_HYGIENE_ALLOWLIST = 'test-hygiene';

/** Package roots scanned for unit tests (`*.test.ts`, `*.test.tsx`). */
export const TEST_PACKAGE_ROOTS: readonly string[] = ['backend', 'web', 'desktop', 'mobile', 'site', 'cloud'];

export type HygieneRule =
  | 'no-bun-which'
  | 'no-build-script'
  | 'no-subprocess'
  | 'unguarded-integration-test'
  | 'no-bun-sleep'
  | 'no-timers-promises'
  | 'no-real-settimeout'
  | 'no-real-setinterval'
  | 'no-sleep-helper'
  | 'no-atomics-wait';

export interface HygieneFinding {
  file: string;
  line: number;
  rule: HygieneRule;
  detail: string;
}

export interface HygieneReport {
  files: number;
  findings: HygieneFinding[];
  violations: HygieneFinding[];
  stale: string[];
  allowlistedCount: number;
}

const CHILD_PROC_FNS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
const EXECA_FNS = new Set(['execa', 'execaSync', 'execaCommand', 'execaCommandSync', '$']);
const TIMERS_PROMISES_FNS = new Set(['setTimeout', 'setInterval']);
const EXTENDED_TEST_NAMES = new Set(['extended', 'extendedDescribe']);

const isTok = (t: Token | undefined, kind: Token['kind'], value?: string): boolean =>
  t !== undefined && t.kind === kind && (value === undefined || t.value === value);

/** Finds the matching closing token index (`)`, `}`, `]`) for an opener at `openIdx`. */
function findMatchingClose(tokens: Token[], openIdx: number): number {
  const open = tokens[openIdx]?.value;
  const close = open === '(' ? ')' : open === '{' ? '}' : open === '[' ? ']' : undefined;
  if (!close) return openIdx;
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct') {
      if (tok.value === open) depth++;
      else if (tok.value === close) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return tokens.length - 1;
}

/** Splits the tokens inside `(...)` at `lparenIdx` into top-level argument slices. */
function splitCallArgs(tokens: Token[], lparenIdx: number): { args: Token[][]; rparenIdx: number } {
  const rparenIdx = findMatchingClose(tokens, lparenIdx);
  const args: Token[][] = [];
  let cur: Token[] = [];
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = lparenIdx + 1; i < rparenIdx; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct') {
      if (tok.value === '(') paren++;
      else if (tok.value === ')') paren = Math.max(0, paren - 1);
      else if (tok.value === '{') brace++;
      else if (tok.value === '}') brace = Math.max(0, brace - 1);
      else if (tok.value === '[') bracket++;
      else if (tok.value === ']') bracket = Math.max(0, bracket - 1);
      else if (tok.value === ',' && paren === 0 && brace === 0 && bracket === 0) {
        args.push(cur);
        cur = [];
        continue;
      }
    }
    cur.push(tok);
  }
  if (cur.length > 0 || args.length > 0) args.push(cur);
  return { args, rparenIdx };
}

/** True iff `expr` is a single numeric literal equal to 0 (e.g. `0`, `0.0`, `0_0`). */
function isZeroLiteral(expr: Token[]): boolean {
  if (expr.length !== 1) return false;
  const tok = expr[0]!;
  if (tok.kind !== 'number') return false;
  const clean = tok.value.replaceAll('_', '');
  const n = Number(clean);
  return Number.isFinite(n) && n === 0;
}

/** True when `args` of a `useFakeTimers(...)` call include `shouldAdvanceTime: true`. */
function hasShouldAdvanceTimeTrue(args: Token[][]): boolean {
  for (const arg of args) {
    for (let i = 0; i < arg.length; i++) {
      if (isTok(arg[i], 'ident', 'shouldAdvanceTime') && isTok(arg[i + 1], 'punct', ':') && isTok(arg[i + 2], 'ident', 'true')) {
        return true;
      }
    }
  }
  return false;
}

interface Span {
  start: number;
  end: number;
}

interface HelperDef {
  name: string;
  bodyStart: number;
  bodyEnd: number;
  declStart: number;
}

/** Collects imported local names and namespace aliases for a set of module specifiers. */
function collectModuleBindings(
  tokens: Token[],
  modules: ReadonlySet<string>,
  targetExports: ReadonlySet<string>,
): { fns: Set<string>; namespaces: Set<string> } {
  const fns = new Set<string>();
  const namespaces = new Set<string>();
  const n = tokens.length;

  for (let i = 0; i < n; i++) {
    if (!isTok(tokens[i], 'ident', 'import') || isTok(tokens[i - 1], 'punct', '.')) continue;
    // Skip `import type ...`
    if (isTok(tokens[i + 1], 'ident', 'type') && !isTok(tokens[i + 2], 'ident', 'from') && !isTok(tokens[i + 2], 'punct', ',')) {
      continue;
    }
    // Find `from '<mod>'`
    let fromIdx = -1;
    let brace = 0;
    for (let j = i + 1; j < n; j++) {
      const t = tokens[j]!;
      if (isTok(t, 'punct', '{')) brace++;
      else if (isTok(t, 'punct', '}')) brace = Math.max(0, brace - 1);
      else if (brace === 0) {
        if (isTok(t, 'ident', 'from') && isTok(tokens[j + 1], 'string')) {
          fromIdx = j;
          break;
        }
        if (isTok(t, 'punct', ';')) break;
      }
    }
    if (fromIdx < 0) continue;
    const modSpec = tokens[fromIdx + 1]!.value;
    if (!modules.has(modSpec)) continue;

    // Parse clause between i+1 and fromIdx
    for (let j = i + 1; j < fromIdx; j++) {
      const t = tokens[j]!;
      if (isTok(t, 'punct', '*') && isTok(tokens[j + 1], 'ident', 'as') && tokens[j + 2]?.kind === 'ident') {
        namespaces.add(tokens[j + 2]!.value);
        j += 2;
      } else if (isTok(t, 'punct', '{')) {
        const close = findMatchingClose(tokens, j);
        for (let k = j + 1; k < close; k++) {
          if (isTok(tokens[k], 'ident', 'type') && tokens[k + 1]?.kind === 'ident' && !isTok(tokens[k + 1], 'ident', 'as')) {
            // Skip type-only specifier `import { type ChildProcess }`
            k++;
            continue;
          }
          if (tokens[k]?.kind === 'ident') {
            const exported = tokens[k]!.value;
            let local = exported;
            if (isTok(tokens[k + 1], 'ident', 'as') && tokens[k + 2]?.kind === 'ident') {
              local = tokens[k + 2]!.value;
              k += 2;
            }
            if (targetExports.has(exported)) fns.add(local);
          }
        }
        j = close;
      } else if (t.kind === 'ident' && j === i + 1) {
        // Default import (`import cp from 'node:child_process'` or `import execa from 'execa'`)
        if (modules.has('execa') && modSpec === 'execa') fns.add(t.value);
        else namespaces.add(t.value);
      }
    }
    i = fromIdx + 1;
  }

  return { fns, namespaces };
}

/** Collects spans of `extended(...)`, `extendedDescribe(...)`, and
 * `test|it|describe.skipIf(!process.env.EXTENDED_TESTS)(...)` calls. */
function collectExtendedSpans(tokens: Token[]): Span[] {
  const spans: Span[] = [];
  const n = tokens.length;

  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'ident' || isTok(tokens[i - 1], 'punct', '.')) continue;

    // Direct `extended(...)` / `extendedDescribe(...)` or `.each(...)` / `.skipIf(...)`
    if (EXTENDED_TEST_NAMES.has(tok.value)) {
      if (isTok(tokens[i + 1], 'punct', '(')) {
        const end = findMatchingClose(tokens, i + 1);
        spans.push({ start: i, end });
        continue;
      }
      if (isTok(tokens[i + 1], 'punct', '.') && tokens[i + 2]?.kind === 'ident' && isTok(tokens[i + 3], 'punct', '(')) {
        const firstEnd = findMatchingClose(tokens, i + 3);
        const end = isTok(tokens[firstEnd + 1], 'punct', '(') ? findMatchingClose(tokens, firstEnd + 1) : firstEnd;
        spans.push({ start: i, end });
        continue;
      }
    }

    // `describe.skipIf(!process.env.EXTENDED_TESTS)(...)` / `test.skipIf(...)` / `it.skipIf(...)`
    if (
      (tok.value === 'describe' || tok.value === 'test' || tok.value === 'it') &&
      isTok(tokens[i + 1], 'punct', '.') &&
      (isTok(tokens[i + 2], 'ident', 'skipIf') || isTok(tokens[i + 2], 'ident', 'if')) &&
      isTok(tokens[i + 3], 'punct', '(')
    ) {
      const condEnd = findMatchingClose(tokens, i + 3);
      let mentionsExtended = false;
      for (let k = i + 4; k < condEnd; k++) {
        if (isTok(tokens[k], 'ident', 'EXTENDED_TESTS')) {
          mentionsExtended = true;
          break;
        }
      }
      if (mentionsExtended && isTok(tokens[condEnd + 1], 'punct', '(')) {
        const bodyEnd = findMatchingClose(tokens, condEnd + 1);
        spans.push({ start: i, end: bodyEnd });
      }
    }
  }
  return spans;
}

/** Collects spans where deterministic fake timers are active (excluding
 * `shouldAdvanceTime: true`, which still advances on wall-clock time). */
function collectFakeTimerSpans(tokens: Token[]): Span[] {
  const n = tokens.length;
  // Find every `{ ... }` block span in the file.
  const blockStack: number[] = [];
  const blocks: Span[] = [{ start: 0, end: n - 1 }];
  for (let i = 0; i < n; i++) {
    if (isTok(tokens[i], 'punct', '{')) {
      blockStack.push(i);
    } else if (isTok(tokens[i], 'punct', '}') && blockStack.length > 0) {
      const start = blockStack.pop()!;
      blocks.push({ start, end: i });
    }
  }

  // Enclosing block of a token index (innermost `{...}`, or whole file).
  const enclosingBlock = (idx: number): Span => {
    let best = blocks[0]!;
    for (const b of blocks) {
      if (b.start <= idx && idx <= b.end && b.end - b.start < best.end - best.start) {
        best = b;
      }
    }
    return best;
  };

  // Parent block strictly containing `child`.
  const parentBlock = (child: Span): Span => {
    let best = blocks[0]!;
    for (const b of blocks) {
      if (b.start < child.start && child.end < b.end && b.end - b.start < best.end - best.start) {
        best = b;
      }
    }
    return best;
  };

  // Checks if `block` is the callback body of a `beforeEach(...)` or `beforeAll(...)`.
  const isSetupHookBody = (block: Span): boolean => {
    // Walk backwards a short window before `{` looking for `beforeEach(` or `beforeAll(`.
    let parenDepth = 0;
    for (let k = block.start - 1; k >= Math.max(0, block.start - 20); k--) {
      const t = tokens[k]!;
      if (isTok(t, 'punct', ')')) parenDepth++;
      else if (isTok(t, 'punct', '(')) {
        if (parenDepth === 0) {
          return isTok(tokens[k - 1], 'ident', 'beforeEach') || isTok(tokens[k - 1], 'ident', 'beforeAll');
        }
        parenDepth--;
      }
    }
    return false;
  };

  const fakeSpans: Span[] = [];
  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;
    let isEnable = false;
    let lparen = -1;

    // `vi.useFakeTimers(...)` / `jest.useFakeTimers(...)` / `useFakeTimers(...)`
    if (isTok(tok, 'ident', 'useFakeTimers') && isTok(tokens[i + 1], 'punct', '(')) {
      const { args } = splitCallArgs(tokens, i + 1);
      if (!hasShouldAdvanceTimeTrue(args)) {
        isEnable = true;
        lparen = i + 1;
      }
    }
    // `t.mock.timers.enable(...)` / `mock.timers.enable(...)`
    if (
      isTok(tok, 'ident', 'timers') &&
      isTok(tokens[i + 1], 'punct', '.') &&
      isTok(tokens[i + 2], 'ident', 'enable') &&
      isTok(tokens[i + 3], 'punct', '(')
    ) {
      isEnable = true;
      lparen = i + 3;
    }

    if (!isEnable) continue;
    const own = enclosingBlock(i);
    if (isSetupHookBody(own)) {
      // `beforeEach(() => vi.useFakeTimers())` covers the enclosing `describe` (or file).
      const suite = parentBlock(own);
      fakeSpans.push(suite);
    } else {
      // Active from this call until `useRealTimers()` / `timers.reset()` or end of block.
      let end = own.end;
      for (let k = lparen; k <= own.end; k++) {
        if (
          isTok(tokens[k], 'ident', 'useRealTimers') ||
          (isTok(tokens[k], 'ident', 'timers') && isTok(tokens[k + 1], 'punct', '.') && isTok(tokens[k + 2], 'ident', 'reset'))
        ) {
          end = k;
          break;
        }
      }
      fakeSpans.push({ start: i, end });
    }
  }

  return fakeSpans;
}

/** Collects top-level file-local helper functions and computes which ones are
 * reachable from non-extended code. */
function collectExtendedOnlyHelperSpans(tokens: Token[], extendedSpans: Span[]): Span[] {
  const n = tokens.length;
  const helpers: HelperDef[] = [];
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct') {
      if (tok.value === '{') braceDepth++;
      else if (tok.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === '(') parenDepth++;
      else if (tok.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (braceDepth !== 0 || parenDepth !== 0) continue;

    // Top-level `function name(...) { ... }`
    if (isTok(tok, 'ident', 'function') && tokens[i + 1]?.kind === 'ident') {
      const name = tokens[i + 1]!.value;
      // Find opening `{` of function body (skipping params & return type annotation)
      let j = i + 2;
      let p = 0;
      let angle = 0;
      while (j < n) {
        if (isTok(tokens[j], 'punct', '(')) p++;
        else if (isTok(tokens[j], 'punct', ')')) p = Math.max(0, p - 1);
        else if (p === 0 && isTok(tokens[j], 'punct', '<')) angle++;
        else if (p === 0 && isTok(tokens[j], 'punct', '>')) angle = Math.max(0, angle - 1);
        else if (p === 0 && angle === 0 && isTok(tokens[j], 'punct', '{')) break;
        else if (p === 0 && isTok(tokens[j], 'punct', ';')) {
          j = n;
          break;
        }
        j++;
      }
      if (j < n && isTok(tokens[j], 'punct', '{')) {
        const bodyEnd = findMatchingClose(tokens, j);
        helpers.push({ name, bodyStart: j, bodyEnd, declStart: i });
        i = bodyEnd;
      }
      continue;
    }

    // Top-level `const name = (async)? (...) => { ... }` or `const name = (async)? (...) => expr;`
    if (
      (isTok(tok, 'ident', 'const') || isTok(tok, 'ident', 'let')) &&
      tokens[i + 1]?.kind === 'ident' &&
      isTok(tokens[i + 2], 'punct', '=')
    ) {
      const name = tokens[i + 1]!.value;
      let j = i + 3;
      if (isTok(tokens[j], 'ident', 'async')) j++;
      if (isTok(tokens[j], 'punct', '(') || isTok(tokens[j], 'punct', '<')) {
        // Scan forward for `=>` at paren/brace depth 0 before `;`
        let p = 0;
        let b = 0;
        let arrowIdx = -1;
        for (let k = j; k < Math.min(n, j + 120); k++) {
          if (isTok(tokens[k], 'punct', '(')) p++;
          else if (isTok(tokens[k], 'punct', ')')) p = Math.max(0, p - 1);
          else if (isTok(tokens[k], 'punct', '{')) b++;
          else if (isTok(tokens[k], 'punct', '}')) b = Math.max(0, b - 1);
          else if (p === 0 && b === 0 && isTok(tokens[k], 'punct', '=') && isTok(tokens[k + 1], 'punct', '>')) {
            arrowIdx = k;
            break;
          } else if (p === 0 && b === 0 && isTok(tokens[k], 'punct', ';')) {
            break;
          }
        }
        if (arrowIdx >= 0) {
          const after = arrowIdx + 2;
          if (isTok(tokens[after], 'punct', '{')) {
            const bodyEnd = findMatchingClose(tokens, after);
            helpers.push({ name, bodyStart: after, bodyEnd, declStart: i });
            i = bodyEnd;
          } else {
            // Expression-bodied arrow: scan until top-level `;` or line ending statement
            let p2 = 0;
            let b2 = 0;
            let br2 = 0;
            let end = after;
            for (let k = after; k < n; k++) {
              if (isTok(tokens[k], 'punct', '(')) p2++;
              else if (isTok(tokens[k], 'punct', ')')) p2 = Math.max(0, p2 - 1);
              else if (isTok(tokens[k], 'punct', '{')) b2++;
              else if (isTok(tokens[k], 'punct', '}')) b2 = Math.max(0, b2 - 1);
              else if (isTok(tokens[k], 'punct', '[')) br2++;
              else if (isTok(tokens[k], 'punct', ']')) br2 = Math.max(0, br2 - 1);
              else if (p2 === 0 && b2 === 0 && br2 === 0 && isTok(tokens[k], 'punct', ';')) {
                end = k;
                break;
              }
            }
            if (end > after) {
              helpers.push({ name, bodyStart: after, bodyEnd: end, declStart: i });
              i = end;
            }
          }
        }
      }
    }
  }

  if (helpers.length === 0) return [];

  const helperNames = new Set(helpers.map((h) => h.name));
  const inSpans = (idx: number, spans: Span[]) => spans.some((s) => idx >= s.start && idx <= s.end);
  const helperOwning = (idx: number) => helpers.find((h) => idx >= h.declStart && idx <= h.bodyEnd);

  // Build helper -> referenced helper edges, and mark directly standard-referenced helpers.
  const reachable = new Set<string>();
  const helperDeps = new Map<string, Set<string>>();
  for (const h of helpers) helperDeps.set(h.name, new Set());

  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'ident' || !helperNames.has(tok.value)) continue;
    if (isTok(tokens[i - 1], 'punct', '.')) continue;
    // Skip the declaration identifier itself
    const owner = helperOwning(i);
    if (owner && i <= owner.bodyStart) continue;
    // Ignore object property keys (`{ helperName: ... }`)
    if (isTok(tokens[i + 1], 'punct', ':') && (isTok(tokens[i - 1], 'punct', '{') || isTok(tokens[i - 1], 'punct', ','))) continue;

    if (owner) {
      helperDeps.get(owner.name)!.add(tok.value);
    } else if (!inSpans(i, extendedSpans)) {
      // Referenced outside all helpers and outside all extended blocks -> standard code!
      reachable.add(tok.value);
    }
  }

  // Transitive closure over helper -> helper calls.
  const queue = [...reachable];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const dep of helperDeps.get(cur) ?? []) {
      if (!reachable.has(dep)) {
        reachable.add(dep);
        queue.push(dep);
      }
    }
  }

  // Only exempt helpers that are actually referenced by extended code (not dead unreferenced helpers?
  // Either way, if not reachable from standard code, standard tests never invoke them).
  return helpers.filter((h) => !reachable.has(h.name)).map((h) => ({ start: h.bodyStart, end: h.bodyEnd }));
}

/** True if the tokens of a call's arguments reference `scripts/build.ts` or `native/build.sh`
 * or `bun build --compile`. */
function argsInvokeBuildScript(args: Token[][]): string | undefined {
  const strings: string[] = [];
  for (const arg of args) {
    for (const t of arg) {
      if (t.kind === 'string' || t.kind === 'template') strings.push(t.value);
    }
  }
  const joined = strings.join(' ');
  if (/(?:^|[\s/\\])scripts\/build\.ts\b/.test(joined)) return 'scripts/build.ts';
  if (/(?:^|[\s/\\])native\/build\.sh\b/.test(joined) || (strings.includes('native') && strings.includes('build.sh'))) {
    // Allow `--print-matrix` dry-run metadata check? Still flagged as subprocess unless allowlisted,
    // only flag build invocations as `no-build-script` when not `--print-matrix`.
    if (!strings.includes('--print-matrix')) return 'native/build.sh';
  }
  if (strings.includes('build') && strings.includes('--compile')) return 'bun build --compile';
  return undefined;
}

/** Checks if an `integration.test.ts` file has an explicit `process.env.*` opt-in gate
 * (and does not probe host PATH via `Bun.which`). */
function isIntegrationTestFile(relPath: string): boolean {
  return relPath.startsWith('backend/') && /(?:^|\/)integration\.test\.ts$/.test(relPath);
}

function hasExplicitEnvGate(tokens: Token[]): boolean {
  let hasEnvRead = false;
  let hasGate = false;
  for (let i = 0; i < tokens.length; i++) {
    if (
      isTok(tokens[i], 'ident', 'process') &&
      isTok(tokens[i + 1], 'punct', '.') &&
      isTok(tokens[i + 2], 'ident', 'env') &&
      isTok(tokens[i + 3], 'punct', '.') &&
      tokens[i + 4]?.kind === 'ident'
    ) {
      hasEnvRead = true;
    }
    if (isTok(tokens[i], 'ident', 'skipIf') || isTok(tokens[i], 'ident', 'extended') || isTok(tokens[i], 'ident', 'extendedDescribe')) {
      hasGate = true;
    }
  }
  return hasEnvRead && hasGate;
}

/** Analyzes a single test file and returns all hygiene findings in standard-test code. */
export function analyzeTestFile(relPath: string, src: string): HygieneFinding[] {
  const tokens = tokenize(src);
  const findings: HygieneFinding[] = [];
  const extendedSpans = collectExtendedSpans(tokens);
  const extendedOnlyHelpers = collectExtendedOnlyHelperSpans(tokens, extendedSpans);
  const fakeTimerSpans = collectFakeTimerSpans(tokens);

  const inExtended = (idx: number) =>
    extendedSpans.some((s) => idx >= s.start && idx <= s.end) || extendedOnlyHelpers.some((s) => idx >= s.start && idx <= s.end);
  const inFakeTimers = (idx: number) => fakeTimerSpans.some((s) => idx >= s.start && idx <= s.end);

  const integrationFile = isIntegrationTestFile(relPath);
  const gatedIntegration = integrationFile && hasExplicitEnvGate(tokens);

  if (integrationFile && !gatedIntegration) {
    findings.push({
      file: relPath,
      line: 1,
      rule: 'unguarded-integration-test',
      detail: 'integration.test.ts must be gated by an explicit process.env.* opt-in skipIf guard',
    });
  }

  // Runtime import of `scripts/build` (unless file is a gated integration test or has zero standard tests).
  if (!gatedIntegration) {
    for (const ref of extractImports(src)) {
      if (!ref.typeOnly && /(?:^|\/)scripts\/build(?:\.ts)?$/.test(ref.specifier)) {
        findings.push({
          file: relPath,
          line: ref.line,
          rule: 'no-build-script',
          detail: `imports '${ref.specifier}' in a standard test`,
        });
      }
    }
  }

  const cpBindings = collectModuleBindings(tokens, new Set(['node:child_process', 'child_process']), CHILD_PROC_FNS);
  const execaBindings = collectModuleBindings(tokens, new Set(['execa']), EXECA_FNS);
  const timersPromisesBindings = collectModuleBindings(tokens, new Set(['node:timers/promises', 'timers/promises']), TIMERS_PROMISES_FNS);

  const n = tokens.length;
  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;
    if (inExtended(i)) continue;

    // 1. `Bun.which(...)` — NEVER allowed outside `extended`, even in integration.test.ts!
    if (
      isTok(tok, 'ident', 'Bun') &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      isTok(tokens[i + 1], 'punct', '.') &&
      isTok(tokens[i + 2], 'ident', 'which') &&
      isTok(tokens[i + 3], 'punct', '(')
    ) {
      findings.push({
        file: relPath,
        line: tok.line,
        rule: 'no-bun-which',
        detail: 'Bun.which() probes host PATH and makes tests environment-dependent',
      });
      continue;
    }

    // Properly gated `backend/**/integration.test.ts` files are run only by `make it`
    // and skip cleanly during `make test` once `Bun.which` is absent.
    if (gatedIntegration) continue;

    // 2. `Bun.sleep(...)` / `Bun.sleepSync(...)`
    if (
      isTok(tok, 'ident', 'Bun') &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      isTok(tokens[i + 1], 'punct', '.') &&
      (isTok(tokens[i + 2], 'ident', 'sleep') || isTok(tokens[i + 2], 'ident', 'sleepSync')) &&
      isTok(tokens[i + 3], 'punct', '(')
    ) {
      findings.push({
        file: relPath,
        line: tok.line,
        rule: 'no-bun-sleep',
        detail: `Bun.${tokens[i + 2]!.value}() real-time wait in standard test`,
      });
      continue;
    }

    // 3. `Bun.spawn(...)` / `Bun.spawnSync(...)`
    if (
      isTok(tok, 'ident', 'Bun') &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      isTok(tokens[i + 1], 'punct', '.') &&
      (isTok(tokens[i + 2], 'ident', 'spawn') || isTok(tokens[i + 2], 'ident', 'spawnSync')) &&
      isTok(tokens[i + 3], 'punct', '(')
    ) {
      const { args } = splitCallArgs(tokens, i + 3);
      const buildHit = argsInvokeBuildScript(args);
      if (buildHit) {
        findings.push({
          file: relPath,
          line: tok.line,
          rule: 'no-build-script',
          detail: `Bun.${tokens[i + 2]!.value}() invokes ${buildHit} in standard test`,
        });
      } else {
        findings.push({
          file: relPath,
          line: tok.line,
          rule: 'no-subprocess',
          detail: `Bun.${tokens[i + 2]!.value}() spawns an external process in standard test`,
        });
      }
      continue;
    }

    // 4. `Atomics.wait(...)`
    if (
      isTok(tok, 'ident', 'Atomics') &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      isTok(tokens[i + 1], 'punct', '.') &&
      isTok(tokens[i + 2], 'ident', 'wait') &&
      isTok(tokens[i + 3], 'punct', '(')
    ) {
      findings.push({
        file: relPath,
        line: tok.line,
        rule: 'no-atomics-wait',
        detail: 'Atomics.wait() blocks thread on wall-clock time in standard test',
      });
      continue;
    }

    // 5. `child_process` namespace call (`cp.spawn(...)`)
    if (
      tok.kind === 'ident' &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      cpBindings.namespaces.has(tok.value) &&
      isTok(tokens[i + 1], 'punct', '.') &&
      tokens[i + 2]?.kind === 'ident' &&
      CHILD_PROC_FNS.has(tokens[i + 2]!.value) &&
      isTok(tokens[i + 3], 'punct', '(')
    ) {
      const { args } = splitCallArgs(tokens, i + 3);
      const buildHit = argsInvokeBuildScript(args);
      findings.push({
        file: relPath,
        line: tok.line,
        rule: buildHit ? 'no-build-script' : 'no-subprocess',
        detail: buildHit
          ? `${tok.value}.${tokens[i + 2]!.value}() invokes ${buildHit} in standard test`
          : `${tok.value}.${tokens[i + 2]!.value}() spawns an external process in standard test`,
      });
      continue;
    }

    // 6. Direct imported `child_process` / `execa` call
    if (
      tok.kind === 'ident' &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      !isTok(tokens[i - 1], 'ident', 'function') &&
      (cpBindings.fns.has(tok.value) || execaBindings.fns.has(tok.value)) &&
      isTok(tokens[i + 1], 'punct', '(')
    ) {
      const { args } = splitCallArgs(tokens, i + 1);
      const buildHit = argsInvokeBuildScript(args);
      findings.push({
        file: relPath,
        line: tok.line,
        rule: buildHit ? 'no-build-script' : 'no-subprocess',
        detail: buildHit
          ? `${tok.value}() invokes ${buildHit} in standard test`
          : `${tok.value}() spawns an external process in standard test`,
      });
      continue;
    }

    // 7. `timers/promises` namespace or direct call
    if (
      tok.kind === 'ident' &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      timersPromisesBindings.namespaces.has(tok.value) &&
      isTok(tokens[i + 1], 'punct', '.') &&
      tokens[i + 2]?.kind === 'ident' &&
      TIMERS_PROMISES_FNS.has(tokens[i + 2]!.value) &&
      isTok(tokens[i + 3], 'punct', '(')
    ) {
      findings.push({
        file: relPath,
        line: tok.line,
        rule: 'no-timers-promises',
        detail: `${tok.value}.${tokens[i + 2]!.value}() from timers/promises in standard test`,
      });
      continue;
    }
    if (
      tok.kind === 'ident' &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      timersPromisesBindings.fns.has(tok.value) &&
      isTok(tokens[i + 1], 'punct', '(')
    ) {
      findings.push({
        file: relPath,
        line: tok.line,
        rule: 'no-timers-promises',
        detail: `${tok.value}() from timers/promises in standard test`,
      });
      continue;
    }

    // 8. `setTimeout(...)` / `globalThis.setTimeout(...)` / `window.setTimeout(...)`
    const isGlobalTimerCall =
      (isTok(tok, 'ident', 'setTimeout') || isTok(tok, 'ident', 'setInterval')) &&
      isTok(tokens[i + 1], 'punct', '(') &&
      (!isTok(tokens[i - 1], 'punct', '.') ||
        (isTok(tokens[i - 1], 'punct', '.') && (isTok(tokens[i - 2], 'ident', 'globalThis') || isTok(tokens[i - 2], 'ident', 'window')))) &&
      !isTok(tokens[i - 1], 'ident', 'function');

    if (isGlobalTimerCall) {
      if (inFakeTimers(i)) continue;
      if (tok.value === 'setInterval') {
        findings.push({
          file: relPath,
          line: tok.line,
          rule: 'no-real-setinterval',
          detail: 'setInterval() without fake timers in standard test',
        });
      } else {
        const { args } = splitCallArgs(tokens, i + 1);
        const delayArg = args[1];
        if (delayArg && delayArg.length > 0 && !isZeroLiteral(delayArg)) {
          const preview = delayArg
            .map((t) => t.value)
            .join('')
            .slice(0, 32);
          findings.push({
            file: relPath,
            line: tok.line,
            rule: 'no-real-settimeout',
            detail: `setTimeout(..., ${preview}) real-time delay without fake timers in standard test`,
          });
        }
      }
      continue;
    }

    // 9. Standalone `sleep(...)` helper call (non-zero delay, outside fake timers)
    if (
      isTok(tok, 'ident', 'sleep') &&
      !isTok(tokens[i - 1], 'punct', '.') &&
      !isTok(tokens[i - 1], 'ident', 'function') &&
      isTok(tokens[i + 1], 'punct', '(')
    ) {
      if (inFakeTimers(i)) continue;
      const { args } = splitCallArgs(tokens, i + 1);
      const delayArg = args[0];
      if (!delayArg || delayArg.length === 0 || !isZeroLiteral(delayArg)) {
        const preview = delayArg
          ? delayArg
              .map((t) => t.value)
              .join('')
              .slice(0, 32)
          : '';
        findings.push({
          file: relPath,
          line: tok.line,
          rule: 'no-sleep-helper',
          detail: `sleep(${preview}) real-time wait in standard test`,
        });
      }
    }
  }

  return findings;
}

/** Walks `TEST_PACKAGE_ROOTS` collecting all `*.test.ts` and `*.test.tsx` files. */
export function collectTestFiles(root: string, packages: readonly string[] = TEST_PACKAGE_ROOTS): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.git' || e.name === 'testdata') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.test\.tsx?$/.test(e.name)) out.push(relative(root, full).replaceAll('\\', '/'));
    }
  };
  for (const pkg of packages) walk(resolve(root, pkg));
  return out.sort();
}

export const findingAllowlistKey = (f: Pick<HygieneFinding, 'file' | 'rule'>): string => `${f.file} [${f.rule}]`;

/** Runs static test hygiene checks across all packages, reconciling against
 * `spec/allowlists/test-hygiene.json` unless `allowlistKeys` is explicitly provided. */
export function checkTestHygiene(
  root: string,
  opts: { packages?: readonly string[]; allowlistKeys?: ReadonlySet<string> } = {},
): HygieneReport {
  const files = collectTestFiles(root, opts.packages);
  const findings: HygieneFinding[] = [];
  for (const rel of files) {
    const src = readFileSync(resolve(root, rel), 'utf8');
    findings.push(...analyzeTestFile(rel, src));
  }
  const allowed = opts.allowlistKeys ?? loadAllowlist(root, TEST_HYGIENE_ALLOWLIST).keys;
  const foundKeys = new Set(findings.map(findingAllowlistKey));
  const reconciled = reconcileAllowlist(allowed, foundKeys);
  const unexpectedSet = new Set(reconciled.unexpected);
  const violations = findings.filter((f) => unexpectedSet.has(findingAllowlistKey(f)));

  return {
    files: files.length,
    findings,
    violations,
    stale: reconciled.stale,
    allowlistedCount: reconciled.matched.length,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      check: { type: 'boolean', default: false },
      scan: { type: 'boolean', default: false },
      root: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const root = values.root ? resolve(values.root) : resolve(dirname(import.meta.path), '../..');
  if (values.scan) {
    const report = checkTestHygiene(root, { allowlistKeys: new Set() });
    const byPkg = new Map<string, Map<string, HygieneFinding[]>>();
    for (const f of report.findings) {
      const pkg = f.file.split('/')[0]!;
      if (!byPkg.has(pkg)) byPkg.set(pkg, new Map());
      const byFile = byPkg.get(pkg)!;
      if (!byFile.has(f.file)) byFile.set(f.file, []);
      byFile.get(f.file)!.push(f);
    }
    const uniqueKeys = new Set(report.findings.map(findingAllowlistKey));
    console.log(
      `test-hygiene scan: ${report.findings.length} finding(s) (${uniqueKeys.size} file-rule pairs) across ${report.files} test files`,
    );
    for (const [pkg, byFile] of [...byPkg.entries()].sort()) {
      const pkgKeys = new Set([...byFile.values()].flat().map(findingAllowlistKey));
      console.log(`\n=== ${pkg}/ (${byFile.size} files, ${pkgKeys.size} file-rule entries) ===`);
      for (const [file, list] of [...byFile.entries()].sort()) {
        const rules = [...new Set(list.map((x) => x.rule))].sort();
        const lines = list.map((x) => `${x.line}:${x.rule}`).join(', ');
        console.log(`  ${file} [${rules.join(', ')}] -> ${lines}`);
      }
    }
    process.exit(0);
  }

  const report = checkTestHygiene(root);
  for (const v of report.violations) {
    console.error(`${v.file}:${v.line}: [${v.rule}] ${v.detail}`);
  }
  for (const k of report.stale) {
    console.error(`spec/allowlists/${TEST_HYGIENE_ALLOWLIST}.json: stale entry '${k}' no longer occurs — remove it`);
  }
  const failed = report.violations.length + report.stale.length;
  if (failed > 0) {
    console.error(
      `test-hygiene: ${report.violations.length} violation(s), ${report.stale.length} stale allowlist entr(ies) across ${report.files} test files`,
    );
    process.exit(1);
  }
  console.log(`test-hygiene: checked ${report.files} test files (0 violations, ${report.allowlistedCount} allowlisted)`);
}
