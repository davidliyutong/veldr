// Hard CI boundary lint enforcing zero direct cross-plugin imports under
// web/src/plugins/<pluginId>/ and zero plugin imports from plugins/platform/.
//
// Allowed sibling imports under web/src/plugins/ for plugin code:
//   - ../platform and ../platform/*
//   - ../api, ../registry, ../lazy, ../monaco, ../monacoHooks, ../monacoLocales,
//     ../monacoMenu, ../saveKey
//   - intra-plugin files (./* or within the same <pluginId>/)
//   - parent app modules (../../...)
//   - external packages
//
// Usage:
//   bun backend/scripts/plugin-boundaries.ts --check
//   bun backend/scripts/plugin-boundaries.ts --check --root <repo-root>
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const PLUGINS_REL_ROOT = 'web/src/plugins';
export const PLATFORM_DIR = 'platform';

/** Shared host modules directly under web/src/plugins/ that plugins may import. */
export const ALLOWED_HOST_FILES: ReadonlySet<string> = new Set([
  'api',
  'registry',
  'lazy',
  'monaco',
  'monacoHooks',
  'monacoLocales',
  'monacoMenu',
  'saveKey',
]);

export interface ImportRef {
  specifier: string;
  line: number;
}

export interface BoundaryViolation {
  file: string;
  line: number;
  plugin: string;
  specifier: string;
  target: string;
  reason: string;
}

export interface BoundaryReport {
  files: number;
  plugins: string[];
  violations: BoundaryViolation[];
}

interface Token {
  kind: 'ident' | 'string' | 'punct' | 'other';
  value: string;
  line: number;
}

const REGEX_PREV_KEYWORDS = new Set([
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
const REGEX_PREV_PUNCT = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);

function canStartRegex(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === 'punct') return REGEX_PREV_PUNCT.has(prev.value);
  if (prev.kind === 'ident') return REGEX_PREV_KEYWORDS.has(prev.value);
  return false;
}

/** Lightweight JS/TS lexer that strips line/block comments, skips string &
 * template contents (scanning `${...}` expressions), skips regex literals, and
 * emits tokens with exact 1-based line numbers. */
function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  const len = src.length;
  let i = 0;
  let line = 1;
  // Stack of remaining template-expression brace depths for nested `${...}`.
  const templateBraceDepths: number[] = [];

  const readTemplateChunk = () => {
    while (i < len) {
      const c = src[i]!;
      if (c === '\\') {
        if (src[i + 1] === '\n') line++;
        i += 2;
        continue;
      }
      if (c === '\n') {
        line++;
        i++;
        continue;
      }
      if (c === '`') {
        i++;
        return;
      }
      if (c === '$' && src[i + 1] === '{') {
        i += 2;
        templateBraceDepths.push(0);
        return;
      }
      i++;
    }
  };

  while (i < len) {
    const ch = src[i]!;
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    const next = src[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    // Regex literal
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const c = src[j]!;
        if (c === '\n' || c === '\r') break;
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          j++;
          while (j < len && /[a-z]/i.test(src[j]!)) j++;
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        tokens.push({ kind: 'other', value: src.slice(i, j), line: startLine });
        i = j;
        continue;
      }
    }
    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      i++;
      let val = '';
      while (i < len) {
        const c = src[i]!;
        if (c === '\\') {
          if (i + 1 < len) {
            if (src[i + 1] === '\n') line++;
            val += src[i + 1]!;
            i += 2;
          } else {
            i++;
          }
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        if (c === '\n') line++;
        val += c;
        i++;
      }
      tokens.push({ kind: 'string', value: val, line: startLine });
      continue;
    }
    // Template literal
    if (ch === '`') {
      const startLine = line;
      i++;
      readTemplateChunk();
      tokens.push({ kind: 'other', value: '`', line: startLine });
      continue;
    }
    // Track closing brace of `${...}` template interpolation
    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]!++;
      } else if (ch === '}') {
        const depth = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (depth === 0) {
          templateBraceDepths.pop();
          i++;
          readTemplateChunk();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
      }
    }
    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      const startLine = line;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(src[i]!)) i++;
      tokens.push({ kind: 'ident', value: src.slice(start, i), line: startLine });
      continue;
    }
    // Single punctuation token
    tokens.push({ kind: 'punct', value: ch, line });
    i++;
  }
  return tokens;
}

/** Extracts all static, type-only, side-effect, re-export, dynamic `import()`,
 * `import('...').Type`, and `require()` module specifiers with exact 1-based lines. */
export function extractImports(src: string): ImportRef[] {
  const tokens = tokenize(src);
  const out: ImportRef[] = [];
  const n = tokens.length;

  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;
    const prev = tokens[i - 1];
    // Ignore property accesses like `obj.import(...)` or `obj.require(...)`.
    if (prev?.kind === 'punct' && prev.value === '.') continue;

    if (tok.kind === 'ident' && tok.value === 'require') {
      const t1 = tokens[i + 1];
      const t2 = tokens[i + 2];
      const t3 = tokens[i + 3];
      if (t1?.kind === 'punct' && t1.value === '(' && t2?.kind === 'string' && t3?.kind === 'punct' && t3.value === ')') {
        out.push({ specifier: t2.value, line: t2.line });
        i += 3;
      }
      continue;
    }

    if (tok.kind === 'ident' && tok.value === 'import') {
      const t1 = tokens[i + 1];
      if (!t1) continue;
      // import('...') or TS import('...').Foo
      if (t1.kind === 'punct' && t1.value === '(') {
        const t2 = tokens[i + 2];
        if (t2?.kind === 'string') {
          out.push({ specifier: t2.value, line: t2.line });
          i += 2;
        }
        continue;
      }
      // Side-effect import '...'
      if (t1.kind === 'string') {
        out.push({ specifier: t1.value, line: t1.line });
        i += 1;
        continue;
      }
      // import.meta
      if (t1.kind === 'punct' && t1.value === '.') continue;
      // Static import ... from '...' or import x = require('...')
      let braceDepth = 0;
      for (let j = i + 1; j < n; j++) {
        const cur = tokens[j]!;
        if (cur.kind === 'punct' && cur.value === '{') braceDepth++;
        else if (cur.kind === 'punct' && cur.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0) {
          if (cur.kind === 'ident' && cur.value === 'from') {
            const spec = tokens[j + 1];
            if (spec?.kind === 'string') {
              out.push({ specifier: spec.value, line: spec.line });
              i = j + 1;
            }
            break;
          }
          if (cur.kind === 'ident' && cur.value === 'require') {
            const lp = tokens[j + 1];
            const spec = tokens[j + 2];
            if (lp?.kind === 'punct' && lp.value === '(' && spec?.kind === 'string') {
              out.push({ specifier: spec.value, line: spec.line });
              i = j + 2;
            }
            break;
          }
          if (cur.kind === 'punct' && cur.value === ';') break;
          if (cur.kind === 'ident' && (cur.value === 'import' || cur.value === 'export') && j > i + 1) break;
        }
      }
      continue;
    }

    if (tok.kind === 'ident' && tok.value === 'export') {
      let j = i + 1;
      if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'type') j++;
      const head = tokens[j];
      if (!head) continue;
      // Only `export * ... from '...'` and `export { ... } from '...'` can re-export from a module.
      if (head.kind === 'punct' && head.value === '*') {
        // export * from '...' or export * as ns from '...'
        for (let k = j + 1; k < n; k++) {
          const cur = tokens[k]!;
          if (cur.kind === 'ident' && cur.value === 'from') {
            const spec = tokens[k + 1];
            if (spec?.kind === 'string') {
              out.push({ specifier: spec.value, line: spec.line });
              i = k + 1;
            }
            break;
          }
          if (cur.kind === 'punct' && cur.value === ';') break;
        }
      } else if (head.kind === 'punct' && head.value === '{') {
        let depth = 1;
        let k = j + 1;
        while (k < n && depth > 0) {
          const cur = tokens[k]!;
          if (cur.kind === 'punct' && cur.value === '{') depth++;
          else if (cur.kind === 'punct' && cur.value === '}') depth--;
          k++;
        }
        const after = tokens[k];
        const spec = tokens[k + 1];
        if (after?.kind === 'ident' && after.value === 'from' && spec?.kind === 'string') {
          out.push({ specifier: spec.value, line: spec.line });
          i = k + 1;
        }
      }
    }
  }

  return out;
}

function stripExt(name: string): string {
  return name.replace(/\.(?:[cm]?[jt]sx?|css)$/i, '');
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

/** Checks every `.ts`/`.tsx` file under `<root>/web/src/plugins/<pluginId>/`
 * and `<root>/web/src/plugins/platform/` for forbidden cross-plugin imports. */
export function checkPluginBoundaries(root: string): BoundaryReport {
  const pluginsRoot = resolve(root, PLUGINS_REL_ROOT);
  const violations: BoundaryViolation[] = [];
  let files = 0;

  let entries;
  try {
    entries = readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return { files: 0, plugins: [], violations: [] };
  }

  const pluginDirs = entries
    .filter((e) => e.isDirectory() && e.name !== PLATFORM_DIR && e.name !== 'node_modules')
    .map((e) => e.name)
    .sort();
  const pluginSet = new Set(pluginDirs);

  const checkDir = (owner: string, isPlatform: boolean) => {
    const dirPath = join(pluginsRoot, owner);
    let st;
    try {
      st = statSync(dirPath);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;

    for (const absFile of collectSourceFiles(dirPath)) {
      files++;
      const relFile = relative(root, absFile).replaceAll('\\', '/');
      const src = readFileSync(absFile, 'utf8');
      for (const ref of extractImports(src)) {
        const spec = ref.specifier;
        let absTarget: string;
        if (spec.startsWith('.')) {
          absTarget = resolve(dirname(absFile), spec);
        } else if (spec.startsWith(`${PLUGINS_REL_ROOT}/`)) {
          absTarget = resolve(root, spec);
        } else {
          continue;
        }
        const relToPlugins = relative(pluginsRoot, absTarget).replaceAll('\\', '/');
        // Imports outside web/src/plugins/ (e.g. ../../lib/*, ../../state/*) are allowed.
        if (relToPlugins === '' || relToPlugins.startsWith('..')) continue;

        const segments = relToPlugins.split('/');
        const top = segments[0]!;
        const topBase = stripExt(top);

        if (isPlatform) {
          if (top === PLATFORM_DIR) continue;
          if (pluginSet.has(top)) {
            violations.push({
              file: relFile,
              line: ref.line,
              plugin: PLATFORM_DIR,
              specifier: spec,
              target: relToPlugins,
              reason: `platform module must not import plugin '${top}'`,
            });
          } else if (segments.length === 1 && topBase === 'index') {
            violations.push({
              file: relFile,
              line: ref.line,
              plugin: PLATFORM_DIR,
              specifier: spec,
              target: relToPlugins,
              reason: `platform module must not import plugins entrypoint '${spec}'`,
            });
          }
          continue;
        }

        // Intra-plugin import
        if (top === owner) continue;
        // Platform contract/service import
        if (top === PLATFORM_DIR) continue;
        // Allowed shared host module directly under web/src/plugins/
        if (segments.length === 1 && ALLOWED_HOST_FILES.has(topBase)) continue;

        const reason = pluginSet.has(top)
          ? `forbidden cross-plugin import from '${owner}' to '${top}' (use plugins/platform services or shared web/src/lib)`
          : `forbidden sibling import '${spec}' under ${PLUGINS_REL_ROOT}/ (allowed: platform, ${[...ALLOWED_HOST_FILES].join(', ')})`;

        violations.push({
          file: relFile,
          line: ref.line,
          plugin: owner,
          specifier: spec,
          target: relToPlugins,
          reason,
        });
      }
    }
  };

  checkDir(PLATFORM_DIR, true);
  for (const pluginId of pluginDirs) checkDir(pluginId, false);

  return { files, plugins: pluginDirs, violations };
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
  const report = checkPluginBoundaries(root);
  if (report.violations.length > 0) {
    for (const v of report.violations) {
      console.error(`${v.file}:${v.line} -> ${v.specifier} (${v.reason})`);
    }
    console.error(`plugin-boundaries: ${report.violations.length} violation(s) across ${report.files} files`);
    process.exit(1);
  }
  console.log(`plugin-boundaries: checked ${report.files} files across ${report.plugins.length} plugins (0 violations)`);
}
