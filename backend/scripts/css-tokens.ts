// Checks that every CSS custom property referenced via var(--name) under
// web/src/**/*.css is defined in tokens.css, base.css, any scanned stylesheet,
// or the explicit allowlist of runtime JS-injected / third-party properties.
//
//   bun backend/scripts/css-tokens.ts --check
//   bun backend/scripts/css-tokens.ts --check --root <repo-root>
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';

export const CSS_ROOT = 'web/src';

/** Custom properties written at runtime by JS/TS via inline styles or
 * element.style.setProperty, rather than declared statically in CSS. */
export const RUNTIME_VARS: ReadonlySet<string> = new Set([
  '--ai-zone-card-max',
  '--desktop-zoom',
  '--panel-px',
  '--panel-w',
  '--rail-w',
  '--ref',
  '--sidebar-w',
  '--split-pos',
  '--term-bg',
  '--titlebar-inset-px',
  '--titlebar-min-h-px',
  '--titlebar-top-px',
  '--window-opacity',
]);

/** Custom property prefixes injected by embedded third-party libraries
 * (Monaco Editor's StandaloneThemeService). */
export const EXTERNAL_PREFIXES: readonly string[] = ['--vscode-'];

/** Per-file scoped fallback names retained for stylesheets edited in parallel. */
export const FILE_ALLOWLIST: Readonly<Record<string, ReadonlySet<string>>> = {
  'web/src/conversation/conversation.css': new Set(['--bg-soft', '--surface-2']),
};

export interface CssTokenRef {
  name: string;
  line: number;
  hasFallback: boolean;
}

export interface CssTokenViolation {
  file: string;
  line: number;
  name: string;
  hasFallback: boolean;
}

export interface CssTokenReport {
  files: number;
  definitions: Set<string>;
  violations: CssTokenViolation[];
}

/** Replaces CSS block comments and quoted string contents with spaces while
 * keeping every newline in place so reported line numbers stay exact. */
export function stripCommentsAndStrings(css: string): string {
  let out = '';
  let i = 0;
  const len = css.length;
  while (i < len) {
    const ch = css[i]!;
    if (ch === '/' && css[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < len && !(css[i] === '*' && css[i + 1] === '/')) {
        out += css[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < len) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ' ';
      i++;
      while (i < len) {
        const c = css[i]!;
        if (c === '\\' && i + 1 < len) {
          out += ' ';
          out += css[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        out += c === '\n' ? '\n' : ' ';
        i++;
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Extracts all custom property names declared in a stylesheet (`--name:` or `@property --name`). */
export function extractDefs(css: string): Set<string> {
  const cleaned = stripCommentsAndStrings(css);
  const defs = new Set<string>();
  for (const m of cleaned.matchAll(/(?:^|[\s{;])(--[A-Za-z0-9_-]+)\s*:/gm)) {
    defs.add(m[1]!);
  }
  for (const m of cleaned.matchAll(/@property\s+(--[A-Za-z0-9_-]+)/g)) {
    defs.add(m[1]!);
  }
  return defs;
}

/** Extracts every `var(--name...)` reference in a stylesheet with 1-based line numbers.
 * Nested fallbacks like `var(--a, var(--b))` yield both `--a` and `--b`. */
export function extractRefs(css: string): CssTokenRef[] {
  const cleaned = stripCommentsAndStrings(css);
  const refs: CssTokenRef[] = [];
  const lines = cleaned.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    for (const m of line.matchAll(/\bvar\(\s*(--[A-Za-z0-9_-]+)\s*(,?)/g)) {
      refs.push({ name: m[1]!, line: idx + 1, hasFallback: m[2] === ',' });
    }
  }
  return refs;
}

function walkCss(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkCss(full));
    else if (name.endsWith('.css')) out.push(full);
  }
  return out.sort();
}

export function isAllowedVar(name: string, relFile: string, defined: ReadonlySet<string>): boolean {
  if (defined.has(name)) return true;
  if (RUNTIME_VARS.has(name)) return true;
  if (EXTERNAL_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  const perFile = FILE_ALLOWLIST[relFile];
  if (perFile?.has(name)) return true;
  return false;
}

/** Scans all CSS files under `<root>/web/src` and reports undefined custom properties. */
export function scanCssTokens(root: string, cssRoot = CSS_ROOT): CssTokenReport {
  const startDir = join(root, cssRoot);
  const files = walkCss(startDir);
  const contents = files.map((file) => ({
    rel: relative(root, file).replace(/\\/g, '/'),
    text: readFileSync(file, 'utf8'),
  }));

  const definitions = new Set<string>();
  for (const { text } of contents) {
    for (const name of extractDefs(text)) definitions.add(name);
  }

  const violations: CssTokenViolation[] = [];
  for (const { rel, text } of contents) {
    for (const ref of extractRefs(text)) {
      if (!isAllowedVar(ref.name, rel, definitions)) {
        violations.push({ file: rel, line: ref.line, name: ref.name, hasFallback: ref.hasFallback });
      }
    }
  }

  return { files: files.length, definitions, violations };
}

/** Checks CSS custom property references under root; throws with all violations if any are undefined. */
export function run(root: string): CssTokenReport {
  const report = scanCssTokens(root);
  if (report.violations.length > 0) {
    const lines = report.violations.map((v) => `  ${v.file}:${v.line}: undefined CSS custom property ${v.name}`);
    throw new Error(`found ${report.violations.length} undefined CSS custom property reference(s):\n${lines.join('\n')}`);
  }
  return report;
}

if (import.meta.main) {
  const { values: o } = parseArgs({
    options: {
      check: { type: 'boolean' },
      root: { type: 'string', default: join(import.meta.dir, '..', '..') },
    },
  });
  try {
    run(o.root!);
  } catch (e) {
    console.error(`css-tokens: ${(e as Error).message}`);
    process.exit(1);
  }
}
