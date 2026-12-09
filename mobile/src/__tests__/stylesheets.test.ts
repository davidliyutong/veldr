// The stylesheets the app loads, its own and the web UI's it imports
// (docs/features/53-mobile-pwa.md#visual-design): a touch screen leaves the
// last tapped element in :hover, so every hover style applies only where a
// pointer hovers (`@media (hover: hover)`), and a tapped button or row does
// not stay lit.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The tests run in mobile/ (pnpm -C mobile test).
const MOBILE = process.cwd();
const REPO = resolve(MOBILE, '..');
const ENTRY = resolve(MOBILE, 'src/main.tsx');

const IMPORT = /(?:import|export)\s*(?:[^'"]*?from\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const CANDIDATES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

function resolveImport(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const base = resolve(dirname(from), spec.replace(/\?.*$/, ''));
  return CANDIDATES.map((ext) => base + ext).find((p) => existsSync(p) && statSync(p).isFile());
}

/** Every stylesheet of the repository reachable by relative imports from the app's entry. */
function loadedStylesheets(): string[] {
  const seen = new Set<string>();
  const sheets: string[] = [];
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    if (file.endsWith('.css')) {
      sheets.push(file);
      return;
    }
    if (!/\.tsx?$/.test(file)) return;
    for (const m of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const next = resolveImport(file, m[1] ?? m[2]!);
      if (next) walk(next);
    }
  };
  walk(ENTRY);
  return sheets.sort();
}

/** The selectors of a stylesheet's style rules with a positive `:hover`, with
 * the at-rules around each. */
function hoverRules(css: string): { selector: string; within: string[] }[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: { selector: string; within: string[] }[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === ';' || c === '}') {
      if (c === '}') stack.pop();
      start = i + 1;
    } else if (c === '{') {
      const prelude = text.slice(start, i).trim();
      stack.push(prelude);
      if (!prelude.startsWith('@')) {
        for (const selector of prelude.split(',').map((s) => s.trim())) {
          if (selector.replace(/:not\(:hover\)/g, '').includes(':hover')) out.push({ selector, within: stack.slice(0, -1) });
        }
      }
      start = i + 1;
    }
  }
  return out;
}

describe('the stylesheets the app loads', () => {
  const sheets = loadedStylesheets();

  it('are found from the entry: the app’s own and the web UI’s', () => {
    const names = sheets.map((p) => relative(REPO, p));
    expect(names).toEqual(expect.arrayContaining(['mobile/src/ui/page.css', 'web/src/styles/controls.css', 'web/src/ui/ui.css']));
    expect(names).toEqual(
      expect.arrayContaining(['web/src/conversation/conversation.css', 'web/src/components/terminalPreview/terminalPreview.css']),
    );
  });

  it('style hover only where a pointer hovers', () => {
    const bare = sheets.flatMap((file) =>
      hoverRules(readFileSync(file, 'utf8'))
        .filter((r) => !r.within.some((at) => /^@media\s*\(hover:\s*hover\)$/.test(at)))
        .map((r) => `${relative(REPO, file)}: ${r.selector}`),
    );
    expect(bare).toEqual([]);
  });

  it('finds a hover style outside the media query', () => {
    expect(hoverRules('a:hover { color: red }\n@media (hover: hover) { b:hover, c { color: red } }\nd:not(:hover) {}')).toEqual([
      { selector: 'a:hover', within: [] },
      { selector: 'b:hover', within: ['@media (hover: hover)'] },
    ]);
  });
});
