// Checks that every CSS custom property referenced via var(--name) under
// renderer/src/**/*.css, mobile/src/**/*.css and cloud/web/src/**/*.css is
// defined in tokens.css, base.css,
// any scanned stylesheet, or the explicit allowlist of runtime JS-injected /
// third-party properties; and that font sizes and corner radii come from the
// design tokens (docs/features/24-design-tokens.md): outside the token files
// a `font-size` or `border-*radius` names its lengths through var(), apart
// from keywords, the shapes of a circle and a pill, and LITERAL_ALLOWLIST.
// The Mobile PWA's and the Cloud Portal's stylesheets (STRICT_ROOTS) draw
// with the design language alone: no color of their own (a hexadecimal, a
// color function or a named color, in any declaration), no shadow and no
// backdrop filter. No stylesheet asks the system for reduced motion or more
// contrast itself: it keys on <html data-motion> and <html data-contrast>,
// which the appearance settings set (their "system" value following the
// system), so a choice made in settings is never overridden.
//
//   bun backend/scripts/css-tokens.ts --check
//   bun backend/scripts/css-tokens.ts --check --root <repo-root>
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';

export const CSS_ROOT = 'renderer/src';

/** Where the stylesheets the check reads are: the web UI's, and the Mobile
 * PWA's and the Cloud Portal's, which draw with the web UI's tokens. */
export const CSS_ROOTS: readonly string[] = [
  CSS_ROOT,
  'packages/ui/src',
  'packages/session-views/src',
  'plugins',
  'mobile/src',
  'cloud/web/src',
];

/** Stylesheets that define no color, shadow or backdrop filter of their own:
 * the Mobile PWA's, the narrow form of the same product (docs/features/53-mobile-pwa.md),
 * and the Cloud Portal's, drawn in both forms (docs/features/52-ui-components.md#the-cloud-portal). */
export const STRICT_ROOTS: readonly string[] = ['mobile/src', 'cloud/web/src'];

/** Custom properties written at runtime by JS/TS via inline styles or
 * element.style.setProperty, rather than declared statically in CSS. */
export const RUNTIME_VARS: ReadonlySet<string> = new Set([
  '--ai-zone-card-max',
  '--desktop-zoom',
  // The dock's height (renderer/src/components/Dock.tsx appGrid, its sash).
  '--dock-h',
  // How long a hold-to-confirm takes (packages/ui/src/ui/HoldButton.tsx, the menu's held items).
  '--hold-ms',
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
  // The Mobile PWA's shell on the visual viewport (mobile/src/app/viewport.ts).
  '--vv-height',
  '--vv-top',
  '--window-opacity',
]);

/** Custom property prefixes injected by embedded third-party libraries
 * (Monaco Editor's StandaloneThemeService). */
export const EXTERNAL_PREFIXES: readonly string[] = ['--vscode-'];

/** Per-file scoped allowlist (empty — all stylesheets use canonical design tokens). */
export const FILE_ALLOWLIST: Readonly<Record<string, ReadonlySet<string>>> = {};

/** The stylesheets that define the tokens, where literal values belong. */
export const TOKEN_FILES: ReadonlySet<string> = new Set(['packages/ui/src/tokens.css', 'renderer/src/styles/base.css']);

/** The properties whose lengths come from the tokens: the type scale and
 * the radii. */
export const TOKEN_PROPERTY = /^(font-size|border(-[a-z]+)*-radius)$/;

/** Values that are no size of their own: keywords, and a radius that makes
 * a circle or a pill whatever the element's size. */
const NOT_A_SIZE = /^(inherit|initial|unset|revert|revert-layer|smaller|larger|0|50%|999px)$/;

/** Literal values a file may use, and why. */
export const LITERAL_ALLOWLIST: Readonly<Record<string, { property: RegExp; value: RegExp; why: string }>> = {
  'packages/session-views/src/markdown/markdown.css': {
    property: /^font-size$/,
    value: /^\d*\.?\d+em$/,
    why: "a document's type scale (headings, code, notes), relative to the text it is set in: a chat's, a preview's",
  },
  'packages/session-views/src/conversation/conversation.css': {
    property: /^font-size$/,
    value: /^0\.95em$/,
    why: 'a monospace run (a path, a command) inside text of any size, a little smaller to match its height',
  },
};

export interface CssLiteralViolation {
  file: string;
  line: number;
  property: string;
  value: string;
}

/** A value without its var() references (nested ones included). */
function withoutVars(value: string): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    if (value.startsWith('var(', i)) {
      let depth = 0;
      for (; i < value.length; i++) {
        if (value[i] === '(') depth++;
        else if (value[i] === ')' && --depth === 0) break;
      }
      i++;
      continue;
    }
    out += value[i];
    i++;
  }
  return out;
}

/** Whether a value of a token property is a literal size: a length (or a
 * percentage) outside var(). calc() of tokens with plain numbers is not. */
export function isLiteralSize(value: string): boolean {
  const v = value.replace(/!important\s*$/, '').trim();
  if (NOT_A_SIZE.test(v)) return false;
  return /(^|[^\w.-])(\d*\.?\d+)(px|r?em|pt|pc|%|vh|vw|vmin|vmax|ch|ex|cm|mm|in|q)\b/i.test(withoutVars(v));
}

/** Declarations of token properties whose values are literal sizes. */
export function extractLiterals(css: string, relFile: string): CssLiteralViolation[] {
  if (TOKEN_FILES.has(relFile)) return [];
  const allowed = LITERAL_ALLOWLIST[relFile];
  const out: CssLiteralViolation[] = [];
  const cleaned = stripCommentsAndStrings(css);
  for (const m of cleaned.matchAll(/(?:^|[{;])\s*([a-z-]+)\s*:\s*([^;{}]*)/g)) {
    const property = m[1]!;
    const value = m[2]!.trim();
    if (!TOKEN_PROPERTY.test(property) || !isLiteralSize(value)) continue;
    if (allowed?.property.test(property) && allowed.value.test(value)) continue;
    const at = m.index! + m[0].indexOf(property);
    out.push({ file: relFile, line: cleaned.slice(0, at).split('\n').length, property, value });
  }
  return out;
}

export interface CssStrictViolation {
  file: string;
  line: number;
  property: string;
  value: string;
  /** What the declaration has of its own: a color, a shadow, a backdrop filter. */
  what: 'color' | 'shadow' | 'backdrop-filter';
}

/** The CSS named colors (CSS Color 4), which a strict stylesheet does not use. */
const NAMED_COLORS: ReadonlySet<string> = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood ' +
    'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray ' +
    'darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
    'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue ' +
    'firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew ' +
    'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
    'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray ' +
    'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue ' +
    'mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred ' +
    'midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
    'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple ' +
    'rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue ' +
    'slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white ' +
    'whitesmoke yellow yellowgreen'
  ).split(' '),
);

const COLOR_FUNCTION = /(^|[^\w-])(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const HEX_COLOR = /#[0-9a-f]{3,8}\b/i;
const SHADOW_PROPERTY = /^(box-shadow|text-shadow|-webkit-box-shadow)$/;
const BACKDROP_PROPERTY = /^(-webkit-)?backdrop-filter$/;

/** Whether a declaration's value has a color of its own: a hexadecimal, a
 * color function or a named color, its var() names aside. */
export function hasColorLiteral(value: string): boolean {
  if (HEX_COLOR.test(value) || COLOR_FUNCTION.test(value)) return true;
  for (const m of value.matchAll(/-*[a-z][a-z0-9-]*/gi)) {
    if (m[0].startsWith('--')) continue;
    if (NAMED_COLORS.has(m[0].toLowerCase())) return true;
  }
  return false;
}

/** The declarations of a strict stylesheet that have a color, a shadow or a
 * backdrop filter of their own. */
export function extractStrict(css: string, relFile: string): CssStrictViolation[] {
  const out: CssStrictViolation[] = [];
  const cleaned = stripCommentsAndStrings(css);
  for (const m of cleaned.matchAll(/(?:^|[{;])\s*(-*[a-z][a-z0-9-]*)\s*:\s*([^;{}]*)/gi)) {
    const property = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    let what: CssStrictViolation['what'] | null = null;
    if (BACKDROP_PROPERTY.test(property) && value !== 'none') what = 'backdrop-filter';
    else if (SHADOW_PROPERTY.test(property) && value !== 'none') what = 'shadow';
    else if (hasColorLiteral(value)) what = 'color';
    if (!what) continue;
    const at = m.index! + m[0].indexOf(m[1]!);
    out.push({ file: relFile, line: cleaned.slice(0, at).split('\n').length, property, value, what });
  }
  return out;
}

export interface CssSystemQueryViolation {
  file: string;
  line: number;
  query: string;
}

/** The system's reduced motion and contrast, asked in a media query. */
const SYSTEM_QUERY = /@media[^{]*\((prefers-reduced-motion|prefers-contrast)\b[^)]*\)/g;

/** The media queries of a stylesheet that ask the system for reduced motion
 * or more contrast, which the appearance settings decide instead. */
export function extractSystemQueries(css: string, relFile: string): CssSystemQueryViolation[] {
  const cleaned = stripCommentsAndStrings(css);
  return [...cleaned.matchAll(SYSTEM_QUERY)].map((m) => ({
    file: relFile,
    line: cleaned.slice(0, m.index).split('\n').length,
    query: m[1]!,
  }));
}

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
  literals: CssLiteralViolation[];
  strict: CssStrictViolation[];
  systemQueries: CssSystemQueryViolation[];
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
  if (!existsSync(dir)) return out;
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

/** Scans all CSS files under each of cssRoots (below root) and reports
 * undefined custom properties, literal sizes and, under STRICT_ROOTS, a
 * stylesheet's own colors, shadows and backdrop filters. */
export function scanCssTokens(root: string, cssRoots: readonly string[] = CSS_ROOTS): CssTokenReport {
  const files = cssRoots.flatMap((r) => walkCss(join(root, r)));
  const contents = files.map((file) => ({
    rel: relative(root, file).replace(/\\/g, '/'),
    text: readFileSync(file, 'utf8'),
  }));

  const definitions = new Set<string>();
  for (const { text } of contents) {
    for (const name of extractDefs(text)) definitions.add(name);
  }

  const violations: CssTokenViolation[] = [];
  const literals: CssLiteralViolation[] = [];
  const strict: CssStrictViolation[] = [];
  const systemQueries: CssSystemQueryViolation[] = [];
  for (const { rel, text } of contents) {
    for (const ref of extractRefs(text)) {
      if (!isAllowedVar(ref.name, rel, definitions)) {
        violations.push({ file: rel, line: ref.line, name: ref.name, hasFallback: ref.hasFallback });
      }
    }
    literals.push(...extractLiterals(text, rel));
    if (STRICT_ROOTS.some((r) => rel.startsWith(`${r}/`))) strict.push(...extractStrict(text, rel));
    systemQueries.push(...extractSystemQueries(text, rel));
  }

  return { files: files.length, definitions, violations, literals, strict, systemQueries };
}

/** Checks CSS custom property references and token properties under root;
 * throws with all violations if any. */
export function run(root: string): CssTokenReport {
  const report = scanCssTokens(root);
  const problems: string[] = [];
  if (report.violations.length > 0) {
    const lines = report.violations.map((v) => `  ${v.file}:${v.line}: undefined CSS custom property ${v.name}`);
    problems.push(`found ${report.violations.length} undefined CSS custom property reference(s):\n${lines.join('\n')}`);
  }
  if (report.literals.length > 0) {
    const lines = report.literals.map(
      (v) => `  ${v.file}:${v.line}: literal ${v.property}: ${v.value} (use a token: var(--fs-*), var(--radius*))`,
    );
    problems.push(`found ${report.literals.length} literal font size(s) or radius(es):\n${lines.join('\n')}`);
  }
  if (report.strict.length > 0) {
    const lines = report.strict.map(
      (v) => `  ${v.file}:${v.line}: ${v.what} of its own: ${v.property}: ${v.value} (use the design tokens)`,
    );
    problems.push(
      `found ${report.strict.length} color(s), shadow(s) or backdrop filter(s) of a strict stylesheet's own:\n${lines.join('\n')}`,
    );
  }
  if (report.systemQueries.length > 0) {
    const lines = report.systemQueries.map(
      (v) =>
        `  ${v.file}:${v.line}: @media (${v.query}) (key on :root[data-${v.query === 'prefers-contrast' ? "contrast='high'" : "motion='reduced'"}], which the settings set)`,
    );
    problems.push(
      `found ${report.systemQueries.length} media quer(ies) asking the system what the appearance settings decide:\n${lines.join('\n')}`,
    );
  }
  if (problems.length) throw new Error(problems.join('\n'));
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
