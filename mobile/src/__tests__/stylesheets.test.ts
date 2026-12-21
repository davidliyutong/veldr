// The stylesheets the app loads, its own and the web UI's it imports
// (docs/features/53-mobile-pwa.md#visual-design): a touch screen leaves the
// last tapped element in :hover, so every hover style applies only where a
// pointer hovers (`@media (hover: hover)`), and a tapped button or row does
// not stay lit.
import { createRequire } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { uncommented, unguardedHovers } from '@workspace/ui/testing/stylesheets';

// The tests run in mobile/ (pnpm -C mobile test).
const MOBILE = process.cwd();
const REPO = resolve(MOBILE, '..');
const ENTRY = resolve(MOBILE, 'src/main.tsx');

const IMPORT = /(?:import|export)\s*(?:[^'"]*?from\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const CANDIDATES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

function resolveImport(from: string, spec: string): string | undefined {
  if (spec.startsWith('@workspace/')) return createRequire(from).resolve(spec);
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

describe('the stylesheets the app loads', () => {
  const sheets = loadedStylesheets();

  it('are found from the entry: the app’s own and the web UI’s', () => {
    expect(sheets.map((p) => relative(REPO, p))).toEqual(
      expect.arrayContaining([
        'mobile/src/ui/page.css',
        'packages/ui/src/styles/controls.css',
        'packages/ui/src/ui/ui.css',
        'packages/session-views/src/conversation/conversation.css',
        'packages/session-views/src/terminalPreview/terminalPreview.css',
      ]),
    );
  });

  it('style hover only where a pointer hovers', () => {
    for (const file of sheets) {
      expect(unguardedHovers(readFileSync(file, 'utf8')), relative(REPO, file)).toEqual([]);
    }
  });

  it('size the kit’s icon buttons for a finger by where they are: a bar’s a bar high, the others a touch control', () => {
    const css = (path: string) => uncommented(readFileSync(resolve(REPO, path), 'utf8'));
    /** The custom properties the rule of selector sets (the one that names it in its list). */
    const vars = (text: string, selector: string) => {
      const m = Array.from(text.matchAll(/([^{}]+)\{([^{}]*)\}/g)).find((r) =>
        r[1]!
          .split(',')
          .map((s) => s.trim())
          .includes(selector),
      );
      return Object.fromEntries(
        (m?.[2] ?? '')
          .split(';')
          .map((d) => d.split(':').map((s) => s.trim()))
          .filter(([k]) => k?.startsWith('--')),
      );
    };
    // The kit's button is as large as these say (packages/ui/src/ui/ui.css).
    const kit = css('packages/ui/src/ui/ui.css');
    expect(kit).toMatch(/\.ui-icon-button \{[^}]*width: var\(--ui-icon-button-size\);[^}]*height: var\(--ui-icon-button-size\);/);
    expect(kit).toMatch(/\.ui-icon-button > :is\(svg, img, \.lucide\) \{[^}]*width: var\(--ui-icon-button-icon\);/);
    const bar = { '--ui-icon-button-size': 'var(--touch-bar)', '--ui-icon-button-icon': 'var(--ic)' };
    const control = { '--ui-icon-button-size': 'var(--touch-ctl)', '--ui-icon-button-icon': 'var(--ic)' };
    expect(vars(css('mobile/src/ui/appBar.css'), '.m-bar-row .ui-icon-button[data-size]')).toEqual(bar);
    expect(vars(css('mobile/src/styles/dialog.css'), '.modal.dialog .modal-head .ui-icon-button[data-size]')).toEqual(bar);
    for (const place of ['.m-content', '.m-hint', '.m-session-error']) {
      expect(vars(css('mobile/src/ui/page.css'), `${place} .ui-icon-button[data-size]`)).toEqual(control);
    }
    expect(vars(css('mobile/src/ui/notices.css'), '.m-notice .ui-icon-button[data-size]')).toEqual(control);
  });

  it('flags only positive hover selectors outside the guard', () => {
    expect(
      unguardedHovers(`
      /* ignored:hover {} */
      a:hover, b { color: red }
      @media (hover: hover) { @supports (display: grid) { c:hover {} } }
      d:not(:hover) {}
      @media (pointer: coarse) { e:hover {} }
    `),
    ).toEqual(['a:hover', 'e:hover']);
  });
});
