// CSS custom property consistency checker (backend/scripts/css-tokens.ts):
// comment/string stripping, declaration & var() parsing, allowlist handling,
// failure reporting, the strict stylesheets of the Mobile PWA and the Cloud
// Portal, and live verification against the repository's renderer/src,
// mobile/src and cloud/web/src.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  extractDefs,
  extractLiterals,
  extractRefs,
  extractStrict,
  extractSystemQueries,
  hasColorLiteral,
  isLiteralSize,
  run,
  scanCssTokens,
  stripCommentsAndStrings,
} from './css-tokens.ts';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'css-tokens-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

test('stripCommentsAndStrings preserves line numbers and ignores comments/strings', () => {
  const css = [
    '/* --fake-def: 1; var(--fake-ref) */',
    '.a {',
    '  content: "var(--in-double) \'--also-fake\'";',
    "  content: 'var(--in-single) \\'escaped\\'';",
    '  color: var(--real-ref);',
    '}',
  ].join('\n');
  const stripped = stripCommentsAndStrings(css);
  expect(stripped.split('\n')).toHaveLength(css.split('\n').length);
  expect([...extractDefs(css)]).toEqual([]);
  expect(extractRefs(css)).toEqual([{ name: '--real-ref', line: 5, hasFallback: false }]);
});

test('extractDefs finds standard declarations and @property rules', () => {
  const css = `
    :root { --bg: #000; --fg-dim: #aaa; }
    @property --progress { syntax: '<percentage>'; inherits: false; initial-value: 0%; }
    .box { --local-pad: 8px; color: var(--bg); }
  `;
  expect([...extractDefs(css)].sort()).toEqual(['--bg', '--fg-dim', '--local-pad', '--progress']);
});

test('extractRefs captures nested var() fallbacks and line numbers', () => {
  const css = ['.a {', '  color: var(--primary);', '  background: var(--outer, var(--inner, #fff));', '}'].join('\n');
  expect(extractRefs(css)).toEqual([
    { name: '--primary', line: 2, hasFallback: false },
    { name: '--outer', line: 3, hasFallback: true },
    { name: '--inner', line: 3, hasFallback: true },
  ]);
});

test('scanCssTokens resolves cross-file definitions, runtime vars, and monaco vars', () => {
  const root = makeFixture({
    'packages/ui/src/tokens.css': ':root { --ds-color-background: #0a0a0a; }\n',
    'renderer/src/styles/base.css': ':root { --bg: var(--ds-color-background); }\n',
    'renderer/src/components/pane.css': [
      '.pane {',
      '  background: var(--term-bg, var(--bg));',
      '  left: var(--split-pos);',
      '  color: var(--vscode-menu-foreground);',
      '}',
    ].join('\n'),
  });
  const report = run(root);
  expect(report.files).toBe(3);
  expect(report.violations).toEqual([]);
});

test('scanCssTokens catches undefined custom properties with and without fallbacks', () => {
  const root = makeFixture({
    'renderer/src/styles/base.css': ':root { --error: #f85149; --warning: #cca700; }\n',
    'renderer/src/components/bad.css': [
      '.bad {',
      '  color: var(--warn, #d29922);',
      '  border-color: var(--danger);',
      '  background: var(--error);',
      '}',
    ].join('\n'),
  });
  const report = scanCssTokens(root);
  expect(report.violations).toEqual([
    { file: 'renderer/src/components/bad.css', line: 2, name: '--warn', hasFallback: true },
    { file: 'renderer/src/components/bad.css', line: 3, name: '--danger', hasFallback: false },
  ]);
  expect(() => run(root)).toThrow(/renderer\/src\/components\/bad\.css:2: undefined CSS custom property --warn/);
});

test('isLiteralSize tells literal lengths from tokens, keywords and shapes', () => {
  for (const v of ['12.5px', '9px', '0.85em', '1rem', '0 2px 2px 0', 'calc(var(--fs-sm) + 1px)', '3px !important'])
    expect(isLiteralSize(v)).toBe(true);
  for (const v of [
    'var(--fs-sm)',
    'calc(var(--fs-xl) * 1.25)',
    'var(--radius, 6px)',
    '0 var(--radius-xs) var(--radius-xs) 0',
    'inherit',
    '0',
    '50%',
    '999px',
    'var(--fs-md) !important',
  ])
    expect(isLiteralSize(v)).toBe(false);
});

test('extractLiterals reports font sizes and radii outside the token files, with lines', () => {
  const css = [
    '.a {',
    '  font-size: 12.5px;',
    '  border-top-left-radius: 3px;',
    '  padding: 3px;',
    '}',
    '.b { border-radius: var(--radius); }',
  ].join('\n');
  expect(extractLiterals(css, 'renderer/src/plugin-host/x/x.css')).toEqual([
    { file: 'renderer/src/plugin-host/x/x.css', line: 2, property: 'font-size', value: '12.5px' },
    { file: 'renderer/src/plugin-host/x/x.css', line: 3, property: 'border-top-left-radius', value: '3px' },
  ]);
  expect(extractLiterals(':root { font-size: 13px; }', 'renderer/src/styles/base.css')).toEqual([]);
  expect(extractLiterals('h1 { font-size: 1.85em; }', 'packages/session-views/src/markdown/markdown.css')).toEqual([]);
  expect(extractLiterals('h1 { border-radius: 0.2em; }', 'packages/session-views/src/markdown/markdown.css')).toHaveLength(1);
});

test('run fails on a literal font size', () => {
  const root = makeFixture({ 'renderer/src/components/odd.css': '.odd {\n  font-size: 9px;\n}\n' });
  expect(() => run(root)).toThrow(/renderer\/src\/components\/odd\.css:2: literal font-size: 9px/);
});

test('stylesheets key on the appearance settings, never on the system’s reduced motion or contrast', () => {
  const css =
    '.a { color: red; }\n/* @media (prefers-reduced-motion: reduce) */\n@media (prefers-reduced-motion: reduce) {\n  .a { animation: none; }\n}\n@media screen and (prefers-contrast: more) {}\n@media (hover: hover) {}\n';
  expect(extractSystemQueries(css, 'renderer/src/x.css').map((v) => [v.line, v.query])).toEqual([
    [3, 'prefers-reduced-motion'],
    [6, 'prefers-contrast'],
  ]);
  expect(extractSystemQueries(":root[data-motion='reduced'] .a { animation: none; }", 'renderer/src/x.css')).toEqual([]);
  const root = makeFixture({ 'mobile/src/odd.css': '\n@media (prefers-reduced-motion: reduce) {\n  .odd { animation: none; }\n}\n' });
  expect(() => run(root)).toThrow(/mobile\/src\/odd\.css:2: @media \(prefers-reduced-motion\) \(key on :root\[data-motion='reduced'\]/);
});

test('hasColorLiteral tells colors of a stylesheet’s own from tokens and keywords', () => {
  for (const v of [
    '#fff',
    '#0a0a0a80',
    'rgba(0, 0, 0, 0.4)',
    'hsl(0 0% 50%)',
    'oklch(0.7 0.1 200)',
    'white',
    'var(--x, red)',
    '1px solid Black',
  ])
    expect([v, hasColorLiteral(v)]).toEqual([v, true]);
  for (const v of [
    'var(--bg)',
    'transparent',
    'currentColor',
    'inherit',
    'color-mix(in srgb, var(--accent) 16%, transparent)',
    '1px solid var(--ds-color-red)',
    'ui-spin 1s linear infinite',
    'nowrap',
  ])
    expect([v, hasColorLiteral(v)]).toEqual([v, false]);
});

test('extractStrict reports colors, shadows and backdrop filters of a stylesheet’s own, with lines', () => {
  const css = [
    '.a {',
    '  color: var(--fg);',
    '  background: #000;',
    '  box-shadow: 0 1px 2px var(--shadow);',
    '  backdrop-filter: blur(8px);',
    '  --mine: rgb(1, 2, 3);',
    '  box-shadow: none;',
    '}',
  ].join('\n');
  expect(extractStrict(css, 'mobile/src/ui/x.css').map((v) => [v.line, v.what, v.property])).toEqual([
    [3, 'color', 'background'],
    [4, 'shadow', 'box-shadow'],
    [5, 'backdrop-filter', 'backdrop-filter'],
    [6, 'color', '--mine'],
  ]);
});

test('the Mobile PWA’s and the Cloud Portal’s stylesheets are strict, the web UI’s are not', () => {
  const root = makeFixture({
    'packages/ui/src/tokens.css': ':root { --ds-color-background: #0a0a0a; }\n',
    'renderer/src/components/menu.css': '.menu { box-shadow: 0 8px 24px #000; }\n',
    'mobile/src/ui/home.css': '.home {\n  background: var(--ds-color-background);\n  color: white;\n}\n',
    'cloud/web/src/styles/portal.css': '.card {\n  box-shadow: 0 1px 2px var(--shadow);\n  font-size: 14px;\n}\n',
  });
  const report = scanCssTokens(root);
  expect(report.files).toBe(4);
  expect(report.violations.map((v) => v.name)).toEqual(['--shadow']);
  expect(report.strict.map((v) => `${v.file}:${v.line}`)).toEqual(['mobile/src/ui/home.css:3', 'cloud/web/src/styles/portal.css:2']);
  expect(report.literals.map((v) => `${v.file}:${v.line}`)).toEqual(['cloud/web/src/styles/portal.css:3']);
  expect(() => run(root)).toThrow(/mobile\/src\/ui\/home\.css:3: color of its own: color: white/);
});

test('repository renderer/src, mobile/src and cloud/web/src stylesheets pass the CSS token check', () => {
  const repoRoot = join(import.meta.dir, '..', '..');
  const report = run(repoRoot);
  expect(report.files).toBeGreaterThan(20);
  expect(report.violations).toEqual([]);
  expect(report.strict).toEqual([]);
});
