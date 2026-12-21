// What lies over what comes from the five layers of the tokens
// (--ds-layer-content-float, -tooltip, -popover, -dialog, -notification,
// and -drag above them; docs/features/52-ui-components.md): a stylesheet or
// an inline style of the web UI or the Mobile PWA says no z-index above 10
// of its own. Up to 10 is a component's own stacking (a sticky head over its
// rows, a handle over a pane); anything floating takes its layer's variable,
// and the overlay stack (ui/overlay.ts) raises one over another. No
// allowlist.
import { describe, expect, it } from 'vitest';

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as {
  readFileSync(p: string, enc: 'utf8'): string;
  readdirSync(p: string, o: { recursive: true }): string[];
  existsSync(p: string): boolean;
};

/** The largest number a z-index value names of its own: what is left once
 * the variables it names are taken out. */
function ownZ(value: string): number {
  const bare = value.replace(/var\(\s*--[\w-]+\s*(?:,[^)]*)?\)/g, '');
  const numbers = bare.match(/-?\d+(?:\.\d+)?/g) ?? [];
  return numbers.reduce((max, n) => Math.max(max, Math.abs(Number(n))), 0);
}

const MAX = 10;
const ROOTS = ['src', '../packages/ui/src', '../packages/session-views/src', '../plugins', '../mobile/src', '../cloud/web/src'];

function files(ext: RegExp): string[] {
  return ROOTS.flatMap((root) =>
    fs.existsSync(root)
      ? fs
          .readdirSync(root, { recursive: true })
          .map((f) => `${root}/${f.replace(/\\/g, '/')}`)
          .filter((f) => ext.test(f) && !f.includes('/__tests__/') && !f.includes('/node_modules/'))
      : [],
  );
}

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

describe('the layers', () => {
  it('reads the number a z-index names of its own', () => {
    expect(ownZ('5')).toBe(5);
    expect(ownZ('var(--ds-layer-popover)')).toBe(0);
    expect(ownZ('calc(var(--ds-layer-drag) + 1)')).toBe(1);
    expect(ownZ('calc(var(--ds-layer-content-float) - 1)')).toBe(1);
    expect(ownZ('95')).toBe(95);
    expect(ownZ('calc(var(--x, 90) + 12)')).toBe(12);
  });

  it('leaves no z-index above 10 in a stylesheet', () => {
    const css = files(/\.css$/);
    expect(css.length).toBeGreaterThan(50);
    const bad: string[] = [];
    for (const f of css) {
      const text = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
      for (const m of text.matchAll(/(?:^|[;{\s])z-index\s*:\s*([^;}]+)/g)) {
        if (ownZ(m[1]!) > MAX) bad.push(`${f}:${lineOf(text, m.index!)}: z-index: ${m[1]!.trim()}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('leaves no z-index above 10 in an inline style', () => {
    const sources = files(/\.tsx?$/);
    expect(sources.length).toBeGreaterThan(100);
    const bad: string[] = [];
    for (const f of sources) {
      const text = fs.readFileSync(f, 'utf8');
      // style={{ zIndex: 95 }}, el.style.zIndex = '95', setProperty('z-index', '95').
      const forms = [/\bzIndex\s*[:=]\s*([^,;}\n]+)/g, /['"]z-index['"]\s*,\s*([^)\n]+)/g];
      for (const re of forms) {
        for (const m of text.matchAll(re)) {
          if (ownZ(m[1]!) > MAX) bad.push(`${f}:${lineOf(text, m.index!)}: ${m[0].trim()}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
