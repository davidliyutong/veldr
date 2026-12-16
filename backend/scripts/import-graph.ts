// Shared TypeScript/TSX parser, import extractor, and reverse import graph.
//
// Used by:
// - backend/scripts/layers.ts (backend layer order)
// - backend/scripts/plugin-boundaries.ts (web plugin import & string boundaries)
// - backend/scripts/test-hygiene.ts (static standard-test hygiene checks)
// - scripts/test-changed.ts (changed-file -> affected-test mapping)
import { parse } from '@babel/parser';
import manifest from '../package.json' with { type: 'json' };
import { traverseFast, type File, type Node } from '@babel/types';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';

/** Backend tests and their helpers use the same paths in layer and package checks. */
export const isBackendTest = (p: string): boolean =>
  p.endsWith('.test.ts') || posix.basename(p) === 'testing.ts' || /(?:^|\/)(?:testdata|__tests__|tests)\//.test(p);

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
  sourceRoots?: readonly string[];
  workspace?: ReadonlyMap<string, string>;
  /** Subpath import aliases mapping prefix -> replacement relative to `rootDir`,
   * e.g. `{ '#shared/': 'shared/' }`. */
  aliases?: Readonly<Record<string, string>>;
  /** Optional filter on POSIX relative paths from `rootDir`. Defaults to all
   * `.ts`/`.tsx` files excluding `.d.ts`. */
  includeFile?: (relPath: string) => boolean;
}

export interface ImportGraph {
  /** Source files parsed. Data files can be leaf nodes in deps and importers. */
  files: string[];
  /** Forward edges: file -> resolved local target files (POSIX rel paths). */
  deps: Map<string, Set<string>>;
  /** Reverse edges: target file -> files that import it (POSIX rel paths). */
  importers: Map<string, Set<string>>;
}

// Use the same subpath aliases as the resolver. The same sources are
// checked from both the backend package and the repository root.
function backendAliases(prefix: string) {
  return Object.fromEntries(
    Object.entries(manifest.imports).map(([key, target]) => {
      if (!key.endsWith('/*') || !target.startsWith('./') || !target.endsWith('/*')) throw new Error('Unsupported backend alias ' + key);
      return [key.slice(0, -1), prefix + target.slice(2, -1)];
    }),
  );
}
export const BACKEND_ALIASES = backendAliases('');
export const REPO_BACKEND_ALIASES = backendAliases('backend/');

/** The rule engine also scans small isolated code fragments. Filename-less
 * snippets accept TSX. A named .ts file can contain angle-bracket casts. */
export function parseSource(src: string, filename?: string) {
  return parse(src, {
    sourceType: 'module',
    sourceFilename: filename,
    plugins: ['typescript', ...(!filename || filename.endsWith('x') ? ['jsx' as const] : [])],
    allowUndeclaredExports: true,
    allowReturnOutsideFunction: true,
    errorRecovery: true,
    attachComment: false,
  });
}

export function literal(node: Node | undefined): string | undefined {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0]?.value.cooked ?? undefined;
  if (node?.type === 'TSAsExpression' || node?.type === 'TSSatisfiesExpression') return literal(node.expression);
}

export function propertyName(node: Node): string | undefined {
  if (node.type === 'Identifier' || node.type === 'JSXIdentifier') return node.name;
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression')
    return node.computed ? literal(node.property) : propertyName(node.property);
  return literal(node);
}

export type SourceNode = Node;

/** Type queries have their own node in the syntax tree. Inline type
 * specifiers still evaluate the module with verbatimModuleSyntax. */
export function extractImports(src: string | File, inspect?: (node: Node) => void, computed?: (line: number) => void): ImportRef[] {
  const refs: ImportRef[] = [];
  const add = (source: Node, typeOnly: boolean, dynamic: boolean) => {
    const line = source.loc?.start.line ?? 1;
    const specifier = literal(source);
    if (specifier == null) computed?.(line);
    else refs.push({ specifier, line, typeOnly, dynamic });
  };
  traverseFast(typeof src === 'string' ? parseSource(src) : src, (node) => {
    inspect?.(node);
    switch (node.type) {
      case 'ImportDeclaration':
        add(node.source, node.importKind === 'type', false);
        break;
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (node.source) add(node.source, node.exportKind === 'type', false);
        break;
      case 'ImportExpression':
        add(node.source, false, true);
        break;
      case 'TSImportType':
        add(node.source, true, true);
        break;
      case 'TSImportEqualsDeclaration':
        if (node.moduleReference.type === 'TSExternalModuleReference')
          add(node.moduleReference.expression, node.importKind === 'type', false);
        break;
      case 'CallExpression':
        if (node.callee.type === 'Identifier' && node.callee.name === 'require' && node.arguments.length === 1)
          add(node.arguments[0]!, false, true);
        break;
    }
  });
  return refs;
}

/** Collects TypeScript sources under `dir` as POSIX paths relative to `rootDir`. */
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
      } else if (/\.(?:[cm]?ts|tsx)$/.test(e.name) && !/\.d\.[cm]?ts$/.test(e.name)) {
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

/**
 * Builds a runtime-only TS/TSX import graph (skipping erased `import type` /
 * `export type` edges) so changed-test selection matches what Bun and Vitest
 * actually load at test runtime.
 */
export function buildRuntimeImportGraph(opts: ImportGraphOptions): ImportGraph {
  const absRoot = resolve(opts.rootDir);
  const workspace = opts.workspace;
  const files = opts.sourceRoots
    ? opts.sourceRoots
        .flatMap((dir) => collectTsFiles(join(absRoot, dir)).map((file) => dir + '/' + file))
        .filter((file) => !opts.includeFile || opts.includeFile(file))
    : collectTsFiles(absRoot, opts.includeFile);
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
    for (const ref of extractImports(parseSource(src, file))) {
      if (ref.typeOnly) continue;
      // Keep a literal JSON import as a leaf, even if its file was deleted.
      // Resolve it lexically without reading data or walking fixture trees.
      const data = /^(\.\.?\/[^?#]+\.json)(?:[?#].*)?$/.exec(ref.specifier)?.[1];
      const target = data
        ? posix.join(posix.dirname(file), data)
        : (workspace?.get(ref.specifier) ?? resolveTsSpecifier(file, ref.specifier, known, opts.aliases));
      if (!target || target === file || target.startsWith('../')) continue;
      if (!known.has(target)) {
        if (!data) continue;
        known.add(target);
        importers.set(target, new Set());
        deps.set(target, new Set());
      }
      fileDeps.add(target);
      importers.get(target)!.add(file);
    }
  }
  return { files, deps, importers };
}

/** Returns every file in `graph` transitively affected by `changedFiles`
 * (each changed file itself, plus all direct and transitive importers). */
export function affectedFiles(graph: ImportGraph, changedFiles: Iterable<string>): Set<string> {
  // Set iteration includes later insertions, so each importer is visited once.
  const visited = new Set<string>();
  for (const raw of changedFiles) {
    const path = raw.replaceAll('\\', '/').replace(/^\.\//, '');
    if (graph.importers.has(path)) visited.add(path);
  }
  for (const file of visited) for (const importer of graph.importers.get(file) ?? []) visited.add(importer);
  return visited;
}
