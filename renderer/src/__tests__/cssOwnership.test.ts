// Every class a component names is styled where it renders.
//
// A stylesheet reaches the page with the chunk that imports it: the bundler
// splits CSS by chunk and injects a lazy chunk's CSS only when that chunk
// loads. A component that names classes of a stylesheet only another lazy
// chunk imports renders unstyled until (or unless) that other chunk loads,
// which jsdom tests never notice: the Settings page's chat hosts rendered as
// one run-on line until a chat pane had been opened.
//
// Loaded for a module M (guaranteed): the stylesheets M's own static import
// chain imports, plus those guaranteed for every module that imports M
// (statically or with import()), the entry's being the global ones.
//
// - A class M names that some stylesheet defines must be defined by one
//   guaranteed for M.
// - A class M names in a namespace some stylesheet styles (`ai-…`, `chat-…`)
//   but that no stylesheet defines is a missing style or a structural hook:
//   those that exist are listed in spec/allowlists/css-unstyled-classes.json,
//   which may only shrink. A new hook takes a data-* attribute instead.
// - The kit's controls (packages/ui/src/ui) are used through its components: their
//   class names and native selects outside it are listed in
//   spec/allowlists/css-kit-classes.json, which may only shrink.
// - Each plugin's CSS class prefixes (`<pluginId>-` plus declared short
//   prefixes) belong exclusively to that plugin: core modules and other plugins
//   must not name them (spec/allowlists/plugin-core-css.json, shrink-only).
import { describe, expect, it } from 'vitest';

// Node's file system and the graph script, without their types in the
// browser project; the tests run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as {
  readFileSync(p: string, enc: 'utf8'): string;
  realpathSync(p: string): string;
  existsSync(p: string): boolean;
};

interface UnifiedAllowlist {
  schema: 1;
  name: string;
  entries: Array<{ key: string; reason?: string }>;
}

function readAllowlistKeys(name: string): string[] {
  const path = fs.realpathSync(`../spec/allowlists/${name}.json`);
  const parsed = JSON.parse(fs.readFileSync(path, 'utf8')) as UnifiedAllowlist;
  if (parsed.schema !== 1 || parsed.name !== name || !Array.isArray(parsed.entries)) {
    throw new Error(`Invalid unified allowlist ${name}`);
  }
  return parsed.entries.map((e) => e.key);
}
const graph = (await import(/* @vite-ignore */ fs.realpathSync('scripts/imports.mjs'))) as {
  sources(dir: string): string[];
  analyzeSource(text: string, file: string): { imports: Array<{ spec: string; dynamic: boolean }>; nativeSelect: boolean };
  resolveModule(file: string, spec: string): string | null;
  resolveStylesheet(file: string, spec: string): string | null;
};

it('distinguishes lazy edges inside expressions from comments, strings and type queries', () => {
  const source = [
    "import type { A } from './types'; export { type A } from './types';",
    "type Query = import('./types').A;",
    "export { type B, value } from './mixed';",
    'const hint = "import(\'./text\')";',
    'const label = <span>{`value ${import(/* chunk */ `./panel`)}`}</span>;',
  ].join('\n');
  expect(graph.analyzeSource(source, 'example.tsx').imports).toEqual([
    { spec: './mixed', dynamic: false },
    { spec: './panel', dynamic: true },
  ]);
});

const SRC = fs.realpathSync('src');
const packages = fs.realpathSync('../plugins');
const shared = fs.realpathSync('../packages');
const rel = (p: string) =>
  (p.startsWith(shared)
    ? 'packages/' + p.slice(shared.length + 1)
    : p.startsWith(packages)
      ? 'plugins/' + p.slice(packages.length + 1)
      : p.slice(SRC.length + 1)
  ).replace(/\\/g, '/');
const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, '');
const join = (dir: string, spec: string) => {
  const parts = dir.split(/[\\/]/);
  for (const s of spec.split('/')) {
    if (s === '..') parts.pop();
    else if (s && s !== '.') parts.push(s);
  }
  return parts.join('/');
};

/** Classes named where the element renders, a template's part before an
 * interpolation being a prefix (`st-${status}`). */
interface Named {
  name: string;
  prefix: boolean;
}

function scanExpression(s: string, start: number, end: number, out: Named[]) {
  let i = start;
  while (i < end) {
    const c = s[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < end && s[j] !== c) j += s[j] === '\\' ? 2 : 1;
      for (const name of s.slice(i + 1, j).split(/\s+/)) out.push({ name, prefix: false });
      i = j + 1;
    } else if (c === '`') i = scanTemplate(s, i + 1, out);
    else if (c === '/' && s[i + 1] === '/') while (i < end && s[i] !== '\n') i++;
    else i++;
  }
}

/** Scans a template literal from just after its backtick; returns the index
 * after its closing one. */
function scanTemplate(s: string, start: number, out: Named[]): number {
  let quasi = '';
  let afterExpression = false;
  const flush = (beforeExpression: boolean) => {
    const parts = quasi.split(/\s+/);
    parts.forEach((name, k) => {
      if (!name) return;
      // Glued to the interpolation before it: a suffix, not a class.
      if (k === 0 && afterExpression && !/^\s/.test(quasi)) return;
      const glued = k === parts.length - 1 && beforeExpression && !/\s$/.test(quasi);
      out.push({ name, prefix: glued });
    });
    quasi = '';
  };
  let i = start;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      quasi += s[i + 1];
      i += 2;
    } else if (c === '`') {
      flush(false);
      return i + 1;
    } else if (c === '$' && s[i + 1] === '{') {
      flush(true);
      const end = closingBrace(s, i + 2);
      scanExpression(s, i + 2, end, out);
      i = end + 1;
      afterExpression = true;
    } else {
      quasi += c;
      i++;
    }
  }
  return i;
}

/** The index of the brace closing the block that starts at start. */
function closingBrace(s: string, start: number): number {
  let depth = 1;
  let j = start;
  while (j < s.length) {
    const d = s[j];
    if (d === '{') depth++;
    else if (d === '}' && --depth === 0) return j;
    else if (d === "'" || d === '"') {
      let k = j + 1;
      while (k < s.length && s[k] !== d) k += s[k] === '\\' ? 2 : 1;
      j = k;
    } else if (d === '`') {
      j = scanTemplate(s, j + 1, []) - 1;
    }
    j++;
  }
  return s.length;
}

/** The classes a module's className attributes and props name. */
function classesNamed(text: string): Named[] {
  const out: Named[] = [];
  for (const m of text.matchAll(/\bclassName\s*[=:]\s*/g)) {
    const i = m.index! + m[0].length;
    const c = text[i];
    if (c === '"' || c === "'") {
      const j = text.indexOf(c, i + 1);
      for (const name of text.slice(i + 1, j).split(/\s+/)) out.push({ name, prefix: false });
    } else if (c === '`') scanTemplate(text, i + 1, out);
    else if (c === '{') scanExpression(text, i + 1, closingBrace(text, i + 1), out);
  }
  return out.filter((n) => /^-?[_a-zA-Z][\w-]*$/.test(n.name));
}

interface Module {
  nativeSelect: boolean;
  /** Run-time imports, static and dynamic. */
  deps: string[];
  staticDeps: string[];
  importers: string[];
  stylesheets: string[];
  text: string;
}

const files = graph.sources(SRC).map((f) => fs.realpathSync(f));
const known = new Set(files);
const modules = new Map<string, Module>();
for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  const staticDeps: string[] = [];
  const stylesheets: string[] = [];
  const all: string[] = [];
  const { imports, nativeSelect } = graph.analyzeSource(text, f);
  for (const { spec, dynamic } of imports) {
    const resolved = graph.resolveModule(f, spec);
    const target = resolved ? fs.realpathSync(resolved) : null;
    if (target && known.has(target)) {
      all.push(target);
      if (!dynamic) staticDeps.push(target);
    }
    const sheet = dynamic ? null : graph.resolveStylesheet(f, spec);
    if (sheet) stylesheets.push(fs.realpathSync(sheet));
  }
  modules.set(f, { nativeSelect, deps: all, staticDeps, importers: [], stylesheets, text });
}

const ENTRY = fs.realpathSync(`${SRC}/app/main.tsx`);
const reachable = new Set<string>();
for (const stack = [ENTRY]; stack.length;) {
  const m = stack.pop()!;
  if (reachable.has(m)) continue;
  reachable.add(m);
  for (const d of modules.get(m)!.deps) {
    modules.get(d)!.importers.push(m);
    stack.push(d);
  }
}

/** A stylesheet and the ones it @imports. */
const sheetCache = new Map<string, string[]>();
function withImports(sheet: string): string[] {
  const cached = sheetCache.get(sheet);
  if (cached) return cached;
  const out = [sheet];
  sheetCache.set(sheet, out);
  const text = fs.readFileSync(sheet, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of text.matchAll(/@import\s+(?:url\()?['"]([^'"]+)['"]/g)) {
    const path = graph.resolveStylesheet(sheet, m[1]) ?? join(dirOf(sheet), m[1]);
    if (fs.existsSync(path)) out.push(...withImports(fs.realpathSync(path)));
  }
  return out;
}

const ownCache = new Map<string, Set<string>>();
function ownSheets(m: string): Set<string> {
  const cached = ownCache.get(m);
  if (cached) return cached;
  const out = new Set<string>();
  const seen = new Set<string>();
  for (const stack = [m]; stack.length;) {
    const x = stack.pop()!;
    if (seen.has(x)) continue;
    seen.add(x);
    const mod = modules.get(x)!;
    for (const s of mod.stylesheets) for (const t of withImports(s)) out.add(t);
    stack.push(...mod.staticDeps);
  }
  ownCache.set(m, out);
  return out;
}

const guaranteedCache = new Map<string, Set<string>>();
function guaranteed(m: string): Set<string> {
  const cached = guaranteedCache.get(m);
  if (cached) return cached;
  let shared: Set<string> | undefined;
  if (m !== ENTRY)
    for (const i of modules.get(m)!.importers) {
      const g = guaranteed(i);
      shared = shared ? new Set([...shared].filter((s) => g.has(s))) : new Set(g);
    }
  const out = new Set([...ownSheets(m), ...(shared ?? [])]);
  guaranteedCache.set(m, out);
  return out;
}

/** Every class a selector of any stylesheet names, and where. */
const definedIn = new Map<string, Set<string>>();
const sheets = new Set<string>(withImports(fs.realpathSync(`${SRC}/styles/index.css`)));
for (const m of modules.values()) for (const s of m.stylesheets) for (const t of withImports(s)) sheets.add(t);
for (const sheet of sheets) {
  const text = fs
    .readFileSync(sheet, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(['"])(?:\\.|(?!\1).)*\1/g, '""');
  for (const m of text.matchAll(/([^{};]*)\{/g)) {
    if (m[1].trim().startsWith('@')) continue;
    for (const k of m[1].matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
      if (!definedIn.has(k[1])) definedIn.set(k[1], new Set());
      definedIn.get(k[1])!.add(sheet);
    }
  }
}

function definers(n: Named): Set<string> {
  if (!n.prefix) return definedIn.get(n.name) ?? new Set();
  const out = new Set<string>();
  for (const [name, where] of definedIn) if (name.startsWith(n.name)) for (const s of where) out.add(s);
  return out;
}

const label = (n: Named) => `${n.name}${n.prefix ? '*' : ''}`;

// Named where a stylesheet another module imports styles them in context
// only (inside that module's own elements), not as the named element's style.
const STYLED_ELSEWHERE_ON_PURPOSE: Record<string, string> = {
  'components/Sidebar.tsx: st-*': "the inbox row's status hook; monitor's and chat's st-* rules are scoped to their own parents",
  'plugins/remoteaccess/ui/ui.tsx: info':
    "the plain callout (callout.info is the default look); vault's .info styles its outcome tags only",
  'components/tree/Section.tsx: tree-section': "a section's structural hook; databases.css styles its own navigator's sections only",
  'components/tree/Section.tsx: open': "a section's open state; git.css and databases.css style their own sections only",
  'components/tree/Section.tsx: section-body': "a section's body hook; databases.css styles its own navigator's sections only",
  'plugins/git/ui/History.tsx: all': 'a scope value compared in className, not a class',
};

describe('stylesheets', () => {
  it('style every class a component names where it renders', () => {
    expect(reachable.size).toBeGreaterThan(300);
    const bad: string[] = [];
    for (const f of files) {
      if (!reachable.has(f)) continue;
      const loaded = guaranteed(f);
      const seen = new Set<string>();
      for (const n of classesNamed(modules.get(f)!.text)) {
        const key = `${rel(f)}: ${label(n)}`;
        if (seen.has(key) || STYLED_ELSEWHERE_ON_PURPOSE[key]) continue;
        seen.add(key);
        const where = definers(n);
        if (where.size && ![...where].some((s) => loaded.has(s))) bad.push(`${key} (only in ${[...where].map(rel).join(', ')})`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('list every unstyled class of a styled namespace', () => {
    const baseline = readAllowlistKeys('css-unstyled-classes');
    const names = [...definedIn.keys()];
    const found = new Set<string>();
    for (const f of files) {
      if (!reachable.has(f)) continue;
      for (const n of classesNamed(modules.get(f)!.text)) {
        if (definers(n).size) continue;
        const ns = n.name.includes('-') ? n.name.slice(0, n.name.lastIndexOf('-') + 1) : '';
        if (ns && names.some((k) => k.startsWith(ns))) found.add(`${rel(f)}: ${label(n)}`);
      }
    }
    // New entries need a style (or a data-* hook); styled or removed ones
    // leave the list.
    expect([...found].filter((k) => !baseline.includes(k)).sort()).toEqual([]);
    expect(baseline.filter((k) => !found.has(k)).sort()).toEqual([]);
  });

  it('use the kit for its controls', () => {
    // An icon button or a popover drawn by hand with the kit's class would
    // pick its own size and skip the stack.
    const KIT = new Set(['segmented', 'switch', 'spin', 'setting-check', 'ui-icon-button', 'ui-popover']);
    const baseline = readAllowlistKeys('css-kit-classes');
    const found = new Set<string>();
    for (const f of files) {
      const name = rel(f);
      if (name.startsWith('packages/ui/src/ui/')) continue;
      const text = modules.get(f)!.text;
      const uses = new Set(
        classesNamed(text)
          .filter((n) => !n.prefix && KIT.has(n.name))
          .map((n) => n.name),
      );
      if (modules.get(f)!.nativeSelect) uses.add('<select>');
      for (const u of uses) found.add(`${name}: ${u}`);
    }
    // A file may drop a use (and must then leave the list), never add one.
    expect([...found].filter((k) => !baseline.includes(k)).sort()).toEqual([]);
    expect(baseline.filter((k) => !found.has(k)).sort()).toEqual([]);
  });

  it('keep plugin CSS class prefixes exclusive to their owning plugin', () => {
    const THEME_OVERRIDE_SHEETS = new Set(['styles/material.css', 'styles/narrow.css']);
    const SHARED_CORE_CSS_CLASSES = new Set(['ai-logo', 'chat-agent', 'chat-side-pill', 'chat-state']);
    const EXTRA_PREFIXES: Readonly<Record<string, readonly string[]>> = {
      browser: ['forwards-', 'webapps-'],
      databases: ['db-'],
      files: ['qd-'],
      transfers: ['transfer-'],
      vscode: ['code-'],
    };

    const coreClasses = new Set<string>();
    const pluginClasses = new Map<string, Set<string>>();
    for (const [cls, where] of definedIn) {
      for (const s of where) {
        const sRel = rel(s);
        if (THEME_OVERRIDE_SHEETS.has(sRel)) continue;
        const m = sRel.match(/^plugins\/([^/]+)\//);
        if (m && m[1] !== 'platform') {
          if (!pluginClasses.has(cls)) pluginClasses.set(cls, new Set());
          pluginClasses.get(cls)!.add(m[1]!);
        } else if (sRel.startsWith('styles/')) {
          if (SHARED_CORE_CSS_CLASSES.has(cls)) coreClasses.add(cls);
        } else {
          coreClasses.add(cls);
        }
      }
    }

    const pluginIds = new Set<string>();
    for (const owners of pluginClasses.values()) for (const o of owners) pluginIds.add(o);

    const prefixOwner = new Map<string, string>();
    for (const id of pluginIds) {
      for (const pfx of [`${id}-`, ...(EXTRA_PREFIXES[id] ?? [])]) {
        if ([...pluginClasses.entries()].some(([cls, owners]) => cls.startsWith(pfx) && owners.has(id))) {
          prefixOwner.set(pfx, id);
        }
      }
    }

    const baseline = readAllowlistKeys('plugin-core-css');
    const found = new Set<string>();
    for (const f of files) {
      if (!reachable.has(f)) continue;
      const fRel = rel(f);
      const pm = fRel.match(/^plugins\/([^/]+)\//);
      const fileOwner = pm && pm[1] !== 'platform' ? pm[1] : undefined;
      for (const n of classesNamed(modules.get(f)!.text)) {
        if (coreClasses.has(n.name)) continue;
        const multi = (pluginClasses.get(n.name)?.size ?? 0) > 1;
        if (multi) continue;
        for (const [pfx, owner] of prefixOwner) {
          if (n.name.startsWith(pfx) && owner !== fileOwner) {
            found.add(`renderer/src/${fRel} -> ${n.name}`);
            break;
          }
        }
      }
    }

    expect([...found].filter((k) => !baseline.includes(k)).sort()).toEqual([]);
    expect(baseline.filter((k) => !found.has(k)).sort()).toEqual([]);
  });
});
