// The stylesheets the portal loads, its own and the web UI's
// (docs/features/52-ui-components.md#the-cloud-portal). The colors, shadows,
// font sizes and radii of its own are checked with the web UI's and the
// Mobile PWA's (backend/scripts/css-tokens.ts); here: what it loads, that a
// touched element never stays lit (hover only where a pointer hovers), that
// sizes follow the pointer, and that its components style nothing inline.
// @ts-expect-error The portal's program has no Node types; its tests run in Node.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { uncommented, unguardedHovers } from '@workspace/ui/testing/stylesheets';

/** The portal's sources, by their path from here. */
const sources = import.meta.glob<string>(['../**/*.ts', '../**/*.tsx', '!../__tests__/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
/** A stylesheet's text, by its path from here (Vite gives tests none). */
const stylesheet = (path: string): string =>
  readFileSync(path.startsWith('@workspace/') ? new URL(import.meta.resolve(path)) : new URL(path, import.meta.url), 'utf8');

const ENTRY = '../main.tsx';
const CSS_IMPORT = /^import '([^']+\.css)';$/gm;

/** The stylesheets the entry imports, in order, by their path from here. */
const loaded = Array.from(sources[ENTRY]!.matchAll(CSS_IMPORT), (m) =>
  m[1]!.startsWith('@workspace/') ? m[1]! : `../${m[1]!.replace(/^\.\//, '')}`,
);
const own = (path: string) => path.startsWith('../styles/');

describe('the stylesheets the portal loads', () => {
  it('are the web UI’s tokens, controls and kit, never its page base, then the portal’s own', () => {
    expect(loaded).toEqual(
      expect.arrayContaining([
        '@workspace/ui/tokens.css',
        '@workspace/ui/styles/vars.css',
        '@workspace/ui/styles/controls.css',
        '@workspace/ui/styles/ui.css',
      ]),
    );
    for (const path of loaded) expect(stylesheet(path).length, path).toBeGreaterThan(0);
    // The web UI's base.css keeps its page from scrolling.
    expect(loaded).not.toContain('../../../../renderer/src/styles/base.css');
    // The portal's own come last, over the kit's; only the entry loads any.
    expect(loaded.slice(-2)).toEqual(['../styles/base.css', '../styles/portal.css']);
    expect(loaded.slice(0, -2).every((p) => p.startsWith('@workspace/ui/'))).toBe(true);
    const others = Object.entries(sources).filter(([path, text]) => path !== ENTRY && /^import '[^']+\.css';$/m.test(text));
    expect(others.map(([path]) => path)).toEqual([]);
  });

  it('style hover only where a pointer hovers', () => {
    for (const path of loaded) expect(unguardedHovers(stylesheet(path)), path).toEqual([]);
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
});
