// Shared TypeScript/TSX lexer, import extractor, and reverse import graph.
//
// Used by:
// - backend/scripts/layers.ts (backend layer order)
// - backend/scripts/plugin-boundaries.ts (web plugin import & string boundaries)
// - backend/scripts/test-hygiene.ts (static standard-test hygiene checks)
// - scripts/test-changed.ts (changed-file -> affected-test mapping)
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';

export interface Token {
  kind: 'ident' | 'string' | 'template' | 'number' | 'punct' | 'other';
  value: string;
  line: number;
}

export interface ImportRef {
  specifier: string;
  line: number;
  /** Erased when compiled: `import type`, `export type`, or `import('…')` in a
   * type position. Note: `import { type A }` still loads the module under
   * verbatimModuleSyntax, so it is not marked typeOnly. */
  typeOnly: boolean;
  /** True for dynamic `import('…')` and `require('…')` expressions. */
  dynamic: boolean;
}

export interface ImportGraphOptions {
  /** Base directory to scan for `.ts`/`.tsx` files (absolute path). */
  rootDir: string;
  /** Subpath import aliases mapping prefix -> replacement relative to `rootDir`,
   * e.g. `{ '#shared/': 'shared/' }`. */
  aliases?: Readonly<Record<string, string>>;
  /** Optional filter on POSIX relative paths from `rootDir`. Defaults to all
   * `.ts`/`.tsx` files excluding `.d.ts`. */
  includeFile?: (relPath: string) => boolean;
}

export interface ImportGraph {
  /** Sorted POSIX relative paths from `rootDir`. */
  files: string[];
  /** Forward edges: file -> resolved local target files (POSIX rel paths). */
  deps: Map<string, Set<string>>;
  /** Reverse edges: target file -> files that import it (POSIX rel paths). */
  importers: Map<string, Set<string>>;
}

/** Package subpath aliases declared in `backend/package.json`. */
export const BACKEND_ALIASES: Readonly<Record<string, string>> = {
  '#shared/': 'shared/',
  '#kernel/': 'kernel/',
  '#machine/': 'machine/',
  '#features/': 'features/',
  '#hosts/': 'hosts/',
};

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
// Note: `<` is intentionally omitted so JSX closing tags (`</div>`) are never
// misparsed as regex literals.
const REGEX_AFTER_PUNCT = new Set([...'([{,;:=!?&|^~+-*%>']);

/** Whether a `/` after `prev` can begin a regular expression literal. */
function regexMayStart(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === 'punct') return REGEX_AFTER_PUNCT.has(prev.value);
  return prev.kind === 'ident' && REGEX_AFTER_WORDS.has(prev.value);
}

/** Lightweight JS/TS/TSX lexer that strips line and block comments, skips
 * regex literals, preserves exact 1-based line numbers, and emits identifiers,
 * decoded quoted strings, template literal text chunks (while tokenizing
 * `${...}` expressions inside them), numeric literals, and single-character
 * punctuation tokens. */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  // Open-brace depth for each active `${...}` interpolation.
  const templates: number[] = [];

  const readTemplateChunk = (startLine: number) => {
    let text = '';
    while (i < n) {
      const c = src[i]!;
      if (c === '\\') {
        if (i + 1 < n) {
          if (src[i + 1] === '\n') line++;
          text += src[i + 1]!;
          i += 2;
        } else {
          i++;
        }
      } else if (c === '`') {
        out.push({ kind: 'template', value: text, line: startLine });
        i++;
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        out.push({ kind: 'template', value: text, line: startLine });
        i += 2;
        templates.push(0);
        return;
      } else {
        if (c === '\n') line++;
        text += c;
        i++;
      }
    }
    if (text) out.push({ kind: 'template', value: text, line: startLine });
  };

  while (i < n) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === '\n') {
      line++;
      i++;
    } else if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
      i++;
    } else if (c === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
      i = stop;
    } else if (c === '/' && regexMayStart(out.at(-1))) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      while (j < n && src[j] !== '\n' && src[j] !== '\r') {
        const d = src[j]!;
        if (d === '\\') j++;
        else if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
        j++;
      }
      if (j < n && src[j] === '/') {
        j++;
        while (j < n && /[a-z]/i.test(src[j]!)) j++;
        out.push({ kind: 'other', value: src.slice(i, j), line: startLine });
        i = j;
      } else {
        out.push({ kind: 'punct', value: c, line: startLine });
        i++;
      }
    } else if (c === "'" || c === '"') {
      const startLine = line;
      let value = '';
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') {
          if (i + 1 < n) {
            if (src[i + 1] === '\n') line++;
            value += src[i + 1]!;
            i += 2;
          } else {
            i++;
          }
        } else {
          value += src[i++]!;
        }
      }
      if (src[i] === c) i++;
      out.push({ kind: 'string', value, line: startLine });
    } else if (c === '`') {
      const startLine = line;
      i++;
      readTemplateChunk(startLine);
    } else if (templates.length > 0 && (c === '{' || c === '}')) {
      const depthIdx = templates.length - 1;
      if (c === '{') {
        templates[depthIdx]!++;
        out.push({ kind: 'punct', value: c, line });
        i++;
      } else if (templates[depthIdx]! > 0) {
        templates[depthIdx]!--;
        out.push({ kind: 'punct', value: c, line });
        i++;
      } else {
        templates.pop();
        i++;
        readTemplateChunk(line);
      }
    } else if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i]!)) i++;
      out.push({ kind: 'ident', value: src.slice(start, i), line });
    } else if (/\d/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_.]/.test(src[i]!)) i++;
      out.push({ kind: 'number', value: src.slice(start, i), line });
    } else {
      out.push({ kind: 'punct', value: c, line });
      i++;
    }
  }
  return out;
}

const isTok = (t: Token | undefined, kind: Token['kind'], value?: string): boolean =>
  t !== undefined && t.kind === kind && (value === undefined || t.value === value);

/** Tokens before `import('…')` that place it in a type expression. */
const TYPE_PLACE = new Set([':', '<', '|', '&', 'as', 'typeof', 'keyof', 'extends']);

/** Finds the string literal after `from` in an import/export clause starting at `start`,
 * or `= require('…')` for TypeScript `import x = require('…')`. */
function clauseTarget(t: Token[], start: number): { token: Token; index: number; dynamic: boolean } | undefined {
  let depth = 0;
  for (let j = start; j < t.length; j++) {
    const cur = t[j]!;
    if (isTok(cur, 'punct', '{')) depth++;
    else if (isTok(cur, 'punct', '}')) depth = Math.max(0, depth - 1);
    else if (depth > 0) continue;
    else if (isTok(cur, 'ident', 'from')) {
      return isTok(t[j + 1], 'string') ? { token: t[j + 1]!, index: j + 1, dynamic: false } : undefined;
    } else if (isTok(cur, 'ident', 'require')) {
      if (isTok(t[j + 1], 'punct', '(') && isTok(t[j + 2], 'string')) {
        return { token: t[j + 2]!, index: j + 2, dynamic: false };
      }
      return undefined;
    } else if (isTok(cur, 'punct', ';') || (j > start && (isTok(cur, 'ident', 'import') || isTok(cur, 'ident', 'export')))) {
      return undefined;
    }
  }
  return undefined;
}

/** Extracts all static, type-only, side-effect, re-export, dynamic `import()`,
 * `import('…').Type`, and `require()` module specifiers from a TS/TSX source. */
export function extractImports(src: string): ImportRef[] {
  const t = tokenize(src);
  const out: ImportRef[] = [];
  for (let i = 0; i < t.length; i++) {
    const tok = t[i]!;
    if (tok.kind !== 'ident' || isTok(t[i - 1], 'punct', '.')) continue;

    if (tok.value === 'require') {
      if (isTok(t[i + 1], 'punct', '(') && isTok(t[i + 2], 'string') && isTok(t[i + 3], 'punct', ')')) {
        out.push({ specifier: t[i + 2]!.value, line: t[i + 2]!.line, typeOnly: false, dynamic: true });
        i += 3;
      }
      continue;
    }

    if (tok.value === 'import') {
      const a = t[i + 1];
      if (isTok(a, 'punct', '(')) {
        const spec = t[i + 2];
        if (!isTok(spec, 'string')) continue;
        const prev = t[i - 1];
        const aliased = isTok(prev, 'punct', '=') && isTok(t[i - 3], 'ident', 'type');
        const typeOnly = aliased || (!!prev && TYPE_PLACE.has(prev.value));
        out.push({ specifier: spec.value, line: spec.line, typeOnly, dynamic: true });
        i += 2;
      } else if (isTok(a, 'string')) {
        out.push({ specifier: a.value, line: a.line, typeOnly: false, dynamic: false });
        i += 1;
      } else if (a && !isTok(a, 'punct', '.')) {
        const b = t[i + 2];
        const typeOnly = isTok(a, 'ident', 'type') && !isTok(b, 'ident', 'from') && !isTok(b, 'punct', ',') && !isTok(b, 'punct', '=');
        const found = clauseTarget(t, i + 1);
        if (!found) continue;
        out.push({ specifier: found.token.value, line: found.token.line, typeOnly, dynamic: found.dynamic });
        i = found.index;
      }
    } else if (tok.value === 'export') {
      let j = i + 1;
      const typeOnly = isTok(t[j], 'ident', 'type');
      if (typeOnly) j++;
      if (!isTok(t[j], 'punct', '*') && !isTok(t[j], 'punct', '{')) continue;
      const found = clauseTarget(t, j);
      if (!found) continue;
      out.push({ specifier: found.token.value, line: found.token.line, typeOnly, dynamic: found.dynamic });
      i = found.index;
    }
  }
  return out;
}

/** Collects `.ts`/`.tsx` files under `dir` as POSIX paths relative to `rootDir`. */
export function collectTsFiles(rootDir: string, includeFile?: (relPath: string) => boolean): string[] {
  const absRoot = resolve(rootDir);
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (/\.(?:ts|tsx)$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        const rel = relative(absRoot, full).replaceAll('\\', '/');
        if (!includeFile || includeFile(rel)) out.push(rel);
      }
    }
  };
  walk(absRoot);
  return out.sort();
}

/** Resolves a local relative or aliased specifier imported by `fromRel` (POSIX path
 * relative to `rootDir`) to a concrete file in `knownFiles`, or `undefined` if
 * external / unresolved. */
export function resolveTsSpecifier(
  fromRel: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
  aliases?: Readonly<Record<string, string>>,
  rootDir?: string,
): string | undefined {
  const cleanSpec = specifier.replace(/\?.*$/, '');
  let base: string | undefined;

  if (aliases) {
    for (const [prefix, target] of Object.entries(aliases)) {
      if (cleanSpec.startsWith(prefix)) {
        base = posix.normalize(`${target}${cleanSpec.slice(prefix.length).replace(/#.*$/, '')}`);
        break;
      }
    }
  }
  if (!base) {
    const relSpec = cleanSpec.replace(/#.*$/, '');
    if (relSpec.startsWith('./') || relSpec.startsWith('../') || relSpec === '.' || relSpec === '..') {
      base = posix.normalize(posix.join(posix.dirname(fromRel), relSpec));
    } else {
      return undefined;
    }
  }
  if (base.startsWith('../') || base === '..') return undefined;

  const candidates: string[] = [base];
  // Handle ESM `.js`/`.jsx` imports that resolve to `.ts`/`.tsx` source files.
  if (/\.(?:[cm]?js|jsx)$/.test(base)) {
    const stem = base.replace(/\.(?:[cm]?js|jsx)$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  candidates.push(`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`);

  for (const cand of candidates) {
    if (knownFiles.has(cand)) return cand;
    if (rootDir) {
      const abs = join(rootDir, cand);
      if (/\.(?:ts|tsx)$/.test(cand) && existsSync(abs) && statSync(abs).isFile()) return cand;
    }
  }
  return undefined;
}

/** Builds forward and reverse TypeScript import graphs over all `.ts`/`.tsx` files
 * under `opts.rootDir`. */
export function buildImportGraph(opts: ImportGraphOptions): ImportGraph {
  const absRoot = resolve(opts.rootDir);
  const files = collectTsFiles(absRoot, opts.includeFile);
  const known = new Set(files);
  const deps = new Map<string, Set<string>>();
  const importers = new Map<string, Set<string>>();

  for (const f of files) {
    deps.set(f, new Set());
    importers.set(f, new Set());
  }

  for (const file of files) {
    const src = readFileSync(join(absRoot, file), 'utf8');
    const fileDeps = deps.get(file)!;
    for (const ref of extractImports(src)) {
      const target = resolveTsSpecifier(file, ref.specifier, known, opts.aliases);
      if (!target || target === file) continue;
      fileDeps.add(target);
      importers.get(target)!.add(file);
    }
  }

  return { files, deps, importers };
}

/** Convenience wrapper building the import graph for `backend/` with its `#layer/*`
 * subpath aliases. */
export function buildBackendImportGraph(backendDir: string): ImportGraph {
  return buildImportGraph({
    rootDir: backendDir,
    aliases: BACKEND_ALIASES,
  });
}

/** Returns every file in `graph` transitively affected by `changedFiles`
 * (each changed file itself, plus all direct and transitive importers). */
export function affectedFiles(graph: ImportGraph, changedFiles: Iterable<string>): Set<string> {
  const known = new Set(graph.files);
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const raw of changedFiles) {
    const norm = raw.replaceAll('\\', '/').replace(/^\.\//, '');
    if (known.has(norm) && !visited.has(norm)) {
      visited.add(norm);
      queue.push(norm);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const rev = graph.importers.get(cur);
    if (!rev) continue;
    for (const imp of rev) {
      if (!visited.has(imp)) {
        visited.add(imp);
        queue.push(imp);
      }
    }
  }

  return visited;
}
