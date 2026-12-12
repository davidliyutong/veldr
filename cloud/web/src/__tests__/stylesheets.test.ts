// The stylesheets the portal loads, its own and the web UI's
// (docs/features/52-ui-components.md#the-cloud-portal). The colors, shadows,
// font sizes and radii of its own are checked with the web UI's and the
// Mobile PWA's (backend/scripts/css-tokens.ts); here: what it loads, that a
// touched element never stays lit (hover only where a pointer hovers), that
// sizes follow the pointer, and that its components style nothing inline.
// @ts-expect-error The portal's program has no Node types; its tests run in Node.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** The portal's sources, by their path from here. */
const sources = import.meta.glob<string>(['../**/*.ts', '../**/*.tsx', '!../__tests__/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
/** A stylesheet's text, by its path from here (Vite gives tests none). */
const stylesheet = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

const ENTRY = '../main.tsx';
const CSS_IMPORT = /^import '([^']+\.css)';$/gm;

/** The stylesheets the entry imports, in order, by their path from here. */
const loaded = Array.from(sources[ENTRY]!.matchAll(CSS_IMPORT), (m) => `../${m[1]!.replace(/^\.\//, '')}`);
const own = (path: string) => path.startsWith('../styles/');

const uncommented = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** The selectors of a stylesheet's style rules with a positive `:hover`,
 * with the at-rules around each. */
function hoverRules(css: string): { selector: string; within: string[] }[] {
  const text = uncommented(css);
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

describe('the stylesheets the portal loads', () => {
  it('are the web UI’s tokens, controls and kit, never its page base, then the portal’s own', () => {
    expect(loaded).toEqual(
      expect.arrayContaining([
        '../../../../web/src/tokens.css',
        '../../../../web/src/styles/vars.css',
        '../../../../web/src/styles/controls.css',
        '../../../../web/src/ui/ui.css',
      ]),
    );
    for (const path of loaded) expect(stylesheet(path).length, path).toBeGreaterThan(0);
    // The web UI's base.css keeps its page from scrolling.
    expect(loaded).not.toContain('../../../../web/src/styles/base.css');
    // The portal's own come last, over the kit's; only the entry loads any.
    expect(loaded.slice(-2)).toEqual(['../styles/base.css', '../styles/portal.css']);
    expect(loaded.slice(0, -2).every((p) => p.startsWith('../../../../web/src/'))).toBe(true);
    const others = Object.entries(sources).filter(([path, text]) => path !== ENTRY && /^import '[^']+\.css';$/m.test(text));
    expect(others.map(([path]) => path)).toEqual([]);
  });

  it('style hover only where a pointer hovers', () => {
    const bare = loaded.flatMap((path) =>
      hoverRules(stylesheet(path))
        .filter((r) => !r.within.some((at) => /^@media\s*\(hover:\s*hover\)$/.test(at)))
        .map((r) => `${path}: ${r.selector}`),
    );
    expect(bare).toEqual([]);
  });

  it('size the page by the pointer: the portal’s root under a mouse, the touch root and sizes under a finger', () => {
    const base = uncommented(stylesheet('../styles/base.css'));
    expect(base).toMatch(/:root \{[^}]*font-size: var\(--ds-font-portal-root\);/);
    const coarse = /@media \(pointer: coarse\) \{\s*:root \{([^}]*)\}/.exec(base)?.[1] ?? '';
    expect(coarse).toContain('font-size: var(--ds-touch-root);');
    expect(coarse).toContain('--h-row: var(--ds-touch-row);');
    expect(coarse).toContain('--ctl: var(--ds-touch-control);');
    // The CJK font of the desktop app.
    expect(base).toMatch(/font-family:[^;]*'PingFang SC'[^;]*'Noto Sans CJK SC'/);
    // The layout is chosen by the width alone, in one place (lib/layout.tsx
    // sets <html data-layout>): no stylesheet of the portal's asks for a
    // width, nor sizes by the viewport's height, which iOS reports wrong
    // under its bars.
    for (const path of loaded.filter(own)) {
      const css = uncommented(stylesheet(path));
      expect(css, path).not.toMatch(/@media[^{]*width/);
      expect(css, path).not.toMatch(/\d+vh\b/);
    }
  });

  it('are the only styles of the portal’s components: no inline style', () => {
    const components = Object.entries(sources).filter(([path]) => path.endsWith('.tsx'));
    expect(components.length).toBeGreaterThan(10);
    expect(components.filter(([, text]) => /\bstyle=\{/.test(text)).map(([path]) => path)).toEqual([]);
  });

  it('finds a hover style outside the media query', () => {
    expect(hoverRules('a:hover { color: red }\n@media (hover: hover) { b:hover, c { color: red } }\nd:not(:hover) {}')).toEqual([
      { selector: 'a:hover', within: [] },
      { selector: 'b:hover', within: ['@media (hover: hover)'] },
    ]);
  });
});
