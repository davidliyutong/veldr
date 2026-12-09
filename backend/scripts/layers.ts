// The backend's layer order (backend/README.md), checked over the .ts
// files of its layers:
//
//   - each layer imports only from the layers before it: shared/, kernel/,
//     machine/, features/, hosts/ (kernel/, shared/ and machine/ never
//     reach a feature or a host, a feature never a host), by alias
//     (#features/…) or by a relative path that lands there;
//   - a feature, which can be switched off, imports another only through
//     that feature's wire protocol (a protocol.ts) or for its types
//     (import type, export type), but for the deliberate foundations of
//     ALLOWED.
//
// KNOWN lists the imports that still cross: it may only shrink, and an
// entry no longer found fails the check until it is taken off the list.
// Tests and their helpers (*.test.ts, testing.ts, testdata/) are exempt:
// they hold a layer against what a later one composes (the kernel's route
// ownership against hosts/common/compose.ts, a feature's routes against
// the Bun host's responses). Generated files (*.gen.ts) are skipped.
//
// Usage:
//   bun backend/scripts/layers.ts --check
//   bun backend/scripts/layers.ts --check --root <repo-root>
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { parseArgs } from 'node:util';

/** The layers in order: each imports only from those before it. */
export const LAYERS = ['shared', 'kernel', 'machine', 'features', 'hosts'] as const;
type Layer = (typeof LAYERS)[number];

/** Imports of one feature by another that are deliberate: "from -> to": why. */
export const ALLOWED: Readonly<Record<string, string>> = {
  'ai -> providers': 'providers, always on, is the foundation every feature reaches models through: AI tasks are its purposes',
  'chat -> providers': 'providers, always on, is the foundation every feature reaches models through: chats with an agent are its purposes',
  'deps -> providers':
    'providers, always on, is the foundation every feature reaches models through: the Dependency Doctor reports its status',
};

/** Imports that break the order today, "<file> -> <target>" (paths in
 * backend/). The list may only shrink. */
export const KNOWN: readonly string[] = [
  'features/deps/doctor.ts -> features/ai/models/catalog.ts',
  'features/deps/doctor.ts -> features/chat/claudesdk.ts',
  'features/deps/doctor.ts -> features/vscode/artifacts.ts',
  'features/deps/fetch.ts -> features/chat/claudesdk.ts',
  'features/deps/hub.ts -> features/chat/claudesdk.ts',
  'features/deps/hub.ts -> features/vscode/artifacts.ts',
  'features/terminals/hub.ts -> features/machines/settings.ts',
];

export interface ImportRef {
  specifier: string;
  line: number;
  /** Erased when compiled: import type, export type, or import('…') in a
   * type's place. */
  typeOnly: boolean;
}

export interface LayerViolation {
  /** The importing file, in backend/. */
  file: string;
  line: number;
  specifier: string;
  /** What it resolves to, in backend/. */
  target: string;
  reason: string;
}

export interface LayerReport {
  files: number;
  violations: LayerViolation[];
  /** KNOWN entries no longer found. */
  stale: string[];
}

interface Token {
  kind: 'ident' | 'string' | 'punct' | 'other';
  value: string;
  line: number;
}

const REGEX_AFTER_WORDS = new Set([
  'return',
  'case',
  'throw',
  'yield',
  'await',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'new',
  'else',
  'do',
]);
const REGEX_AFTER_PUNCT = new Set([...'([{,;:=!?&|^~+-*%<>']);

/** Whether a / after prev starts a regular expression, not a division. */
function regexMayStart(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === 'punct') return REGEX_AFTER_PUNCT.has(prev.value);
  return prev.kind === 'ident' && REGEX_AFTER_WORDS.has(prev.value);
}

/** The tokens of a TypeScript source that tell its imports: identifiers,
 * string literals (their values) and punctuation, with their 1-based lines;
 * comments are dropped, templates and regular expressions skipped (the
 * expressions of a template's ${…} are read). */
function tokenize(src: string): Token[] {
  const out: Token[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  // The open braces of each template expression ${…} being read.
  const templates: number[] = [];

  /** Skips a template's text from i up to its end or its next ${. */
  const templateText = () => {
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        if (src[i + 1] === '\n') line++;
        i += 2;
      } else if (c === '`') {
        i++;
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        i += 2;
        templates.push(0);
        return;
      } else {
        if (c === '\n') line++;
        i++;
      }
    }
  };

  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '\n') {
      line++;
      i++;
    } else if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
      i++;
    } else if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
      i = stop;
    } else if (c === '/' && regexMayStart(out.at(-1))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && src[j] !== '\n') {
        const d = src[j];
        if (d === '\\') j++;
        else if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
        j++;
      }
      if (j < n && src[j] === '/') {
        j++;
        while (j < n && /[a-z]/i.test(src[j])) j++;
        out.push({ kind: 'other', value: src.slice(i, j), line });
        i = j;
      } else {
        out.push({ kind: 'punct', value: c, line });
        i++;
      }
    } else if (c === "'" || c === '"') {
      const start = line;
      let value = '';
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++;
          value += src[i + 1] ?? '';
          i += 2;
        } else value += src[i++];
      }
      if (src[i] === c) i++;
      out.push({ kind: 'string', value, line: start });
    } else if (c === '`') {
      out.push({ kind: 'other', value: '`', line });
      i++;
      templateText();
    } else if (templates.length > 0 && (c === '{' || c === '}')) {
      const depth = templates.length - 1;
      if (c === '{') templates[depth]++;
      else if (templates[depth] > 0) templates[depth]--;
      else {
        templates.pop();
        i++;
        templateText();
        continue;
      }
      out.push({ kind: 'punct', value: c, line });
      i++;
    } else if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < n && /[\w$]/.test(src[i])) i++;
      out.push({ kind: 'ident', value: src.slice(start, i), line });
    } else if (/\d/.test(c)) {
      const start = i;
      while (i < n && /[\w.]/.test(src[i])) i++;
      out.push({ kind: 'other', value: src.slice(start, i), line });
    } else {
      out.push({ kind: 'punct', value: c, line });
      i++;
    }
  }
  return out;
}

const is = (t: Token | undefined, kind: Token['kind'], value?: string): t is Token =>
  t !== undefined && t.kind === kind && (value === undefined || t.value === value);

/** Where import('…') stands for a type: after these. */
const TYPE_PLACE = new Set([':', '<', '|', '&', 'as', 'typeof', 'keyof', 'extends']);

/** The module of the declaration whose clause starts at tokens[start]: the
 * string after its `from`, and that string's index. */
function fromClause(t: Token[], start: number): { token: Token; index: number } | undefined {
  let depth = 0;
  for (let j = start; j < t.length; j++) {
    const cur = t[j];
    if (is(cur, 'punct', '{')) depth++;
    else if (is(cur, 'punct', '}')) depth = Math.max(0, depth - 1);
    else if (depth > 0) continue;
    else if (is(cur, 'ident', 'from')) return is(t[j + 1], 'string') ? { token: t[j + 1], index: j + 1 } : undefined;
    else if (is(cur, 'punct', ';') || (j > start && (is(cur, 'ident', 'import') || is(cur, 'ident', 'export')))) return undefined;
  }
  return undefined;
}

/** The modules a TypeScript source imports or re-exports, statically or
 * with import(), each with its line and whether it is for types only. An
 * import of named types alone (import { type A }) still loads the module
 * under verbatimModuleSyntax, so it is no type-only import. */
export function extractImports(src: string): ImportRef[] {
  const t = tokenize(src);
  const out: ImportRef[] = [];
  for (let i = 0; i < t.length; i++) {
    const tok = t[i];
    if (tok.kind !== 'ident' || is(t[i - 1], 'punct', '.')) continue;
    if (tok.value === 'import') {
      const a = t[i + 1];
      if (is(a, 'punct', '(')) {
        const spec = t[i + 2];
        if (!is(spec, 'string')) continue;
        const prev = t[i - 1];
        const aliased = is(prev, 'punct', '=') && is(t[i - 3], 'ident', 'type');
        out.push({ specifier: spec.value, line: spec.line, typeOnly: aliased || (!!prev && TYPE_PLACE.has(prev.value)) });
        i += 2;
      } else if (is(a, 'string')) {
        out.push({ specifier: a.value, line: a.line, typeOnly: false });
        i += 1;
      } else if (a && !is(a, 'punct', '.')) {
        const b = t[i + 2];
        const typeOnly = is(a, 'ident', 'type') && !is(b, 'ident', 'from') && !is(b, 'punct', ',') && !is(b, 'punct', '=');
        const from = fromClause(t, i + 1);
        if (!from) continue;
        out.push({ specifier: from.token.value, line: from.token.line, typeOnly });
        i = from.index;
      }
    } else if (tok.value === 'export') {
      let j = i + 1;
      const typeOnly = is(t[j], 'ident', 'type');
      if (typeOnly) j++;
      if (!is(t[j], 'punct', '*') && !is(t[j], 'punct', '{')) continue;
      const from = fromClause(t, j);
      if (!from) continue;
      out.push({ specifier: from.token.value, line: from.token.line, typeOnly });
      i = from.index;
    }
  }
  return out;
}

/** What spec, imported by file (both in backend/), names in backend/:
 * undefined for a package or a Node module. */
function resolveSpecifier(file: string, spec: string): string | undefined {
  for (const layer of LAYERS) if (spec.startsWith(`#${layer}/`)) return posix.normalize(`${layer}/${spec.slice(layer.length + 2)}`);
  if (spec.startsWith('./') || spec.startsWith('../')) return posix.normalize(posix.join(posix.dirname(file), spec));
  return undefined;
}

const layerOf = (p: string): Layer | undefined => LAYERS.find((l) => p.startsWith(`${l}/`));

/** Tests and their helpers. */
export const isTest = (p: string): boolean =>
  p.endsWith('.test.ts') || posix.basename(p) === 'testing.ts' || p.split('/').includes('testdata');

function sourceFiles(dir: string, rel: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === 'node_modules') continue;
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...sourceFiles(join(dir, e.name), r));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.gen.ts') && !e.name.endsWith('.d.ts')) out.push(r);
  }
  return out;
}

/** Checks the .ts files of backend's layers (backend: the backend
 * directory) against the order, with ALLOWED and KNOWN unless given. */
export function checkLayers(
  backend: string,
  o: { allowed?: Readonly<Record<string, string>>; known?: readonly string[] } = {},
): LayerReport {
  const allowed = o.allowed ?? ALLOWED;
  const known = new Set(o.known ?? KNOWN);
  const seen = new Set<string>();
  const violations: LayerViolation[] = [];
  const files = LAYERS.flatMap((l) => sourceFiles(join(backend, l), l)).sort();
  for (const file of files) {
    if (isTest(file)) continue;
    const from = layerOf(file)!;
    const feature = from === 'features' ? file.split('/')[1] : undefined;
    for (const ref of extractImports(readFileSync(join(backend, file), 'utf8'))) {
      const target = resolveSpecifier(file, ref.specifier);
      const to = target && layerOf(target);
      if (!target || !to) continue;
      let reason: string | undefined;
      if (LAYERS.indexOf(to) > LAYERS.indexOf(from)) {
        reason = `${from}/ imports ${to}/: a layer imports only the layers before it (${LAYERS.join(', ')})`;
      } else if (feature && to === 'features') {
        const other = target.split('/')[1];
        if (other !== feature && !ref.typeOnly && posix.basename(target) !== 'protocol.ts' && !allowed[`${feature} -> ${other}`])
          reason = `feature ${feature} imports feature ${other} outside its protocol.ts (only types, or ALLOWED)`;
      }
      if (!reason) continue;
      const key = `${file} -> ${target}`;
      if (known.has(key)) {
        seen.add(key);
        continue;
      }
      violations.push({ file, line: ref.line, specifier: ref.specifier, target, reason });
    }
  }
  return { files: files.length, violations, stale: [...known].filter((k) => !seen.has(k)).sort() };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      check: { type: 'boolean', default: false },
      root: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const root = values.root ? resolve(values.root) : resolve(dirname(import.meta.path), '../..');
  const report = checkLayers(join(root, 'backend'));
  for (const v of report.violations) console.error(`backend/${v.file}:${v.line} -> ${v.specifier} (${v.reason})`);
  for (const k of report.stale) console.error(`backend/scripts/layers.ts: KNOWN lists "${k}", no longer found: take it off the list`);
  if (report.violations.length > 0 || report.stale.length > 0) {
    console.error(
      `layers: ${report.violations.length} violation(s), ${report.stale.length} stale KNOWN entr(ies) across ${report.files} files`,
    );
    process.exit(1);
  }
  console.log(`layers: checked ${report.files} files (0 violations, ${KNOWN.length} known)`);
}
