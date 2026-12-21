import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { Settings } from '../settings/index.ts';
import {
  AGENTS,
  MAX_UNDO_CLOSE,
  MAX_WINDOW_OPACITY,
  MIN_UNDO_CLOSE,
  MIN_WINDOW_OPACITY,
  SCHEMES,
  TOKEN_COLORS,
  TOKEN_MATERIALS,
  TOKEN_THEMES,
  UI,
} from './index.ts';

const sorted = (l: readonly string[]) => l.every((s, i) => i === 0 || l[i - 1]! <= s);

describe('ui settings', () => {
  // Every color scheme and agent has a label in the UIs by its id; the
  // schemes' colors are tested by the web UI (schemes.test.ts).
  test('options', () => {
    expect(sorted(AGENTS)).toBe(true);
    expect(sorted(SCHEMES.slice(1))).toBe(true);
    expect(SCHEMES[0]).toBe('default');
  });

  // The color theme setting offers the design tokens' themes, the first by
  // default.
  test('color themes', () => {
    const d = UI.settings['appearance.colorTheme'];
    expect(d.enum).toEqual([...TOKEN_THEMES]);
    expect(d.default).toBe(TOKEN_THEMES[0]!);
  });

  // The window material setting offers the tokens' materials, the opaque
  // one by default; the opacity is a percentage.
  test('window materials', () => {
    const d = UI.settings['window.material'];
    expect(d.enum).toEqual([...TOKEN_MATERIALS]);
    expect(d.default).toBe(TOKEN_MATERIALS[0]!);
    expect(TOKEN_MATERIALS).toContain('glass');
    const o = new Settings('', { modules: [UI] }).definitions().find((d) => d.key === 'window.opacity');
    expect(o).toMatchObject({ default: 80, min: MIN_WINDOW_OPACITY, max: MAX_WINDOW_OPACITY, integer: true });
    expect(MAX_WINDOW_OPACITY).toBe(100);
  });

  test('undo close bounds', () => {
    const d = new Settings('', { modules: [UI] }).definitions().find((d) => d.key === 'layout.undoClose');
    expect(d).toMatchObject({ default: 5, min: MIN_UNDO_CLOSE, max: MAX_UNDO_CLOSE, integer: true, step: 1 });
  });

  // The store types the values of a module's keys.
  test('typed values', () => {
    const s = new Settings('', { modules: [UI] }).of(UI);
    const size: number = s.get('terminal.fontSize');
    const theme: 'system' | 'light' | 'dark' = s.get('appearance.theme');
    const muted: string[] = s.get('notifications.mutedAgents');
    expect([size, theme, muted]).toEqual([13, 'system', ['droid']]);
    // The base tokens by default; contrast and motion follow the system.
    const density: 'compact' | 'comfortable' = s.get('appearance.density');
    const contrast: 'system' | 'standard' | 'high' = s.get('appearance.contrast');
    const motion: 'system' | 'full' | 'reduced' = s.get('appearance.motion');
    const wheel: boolean = s.get('appearance.wheelSteps');
    expect([density, contrast, motion, wheel]).toEqual(['compact', 'system', 'system', true]);
    expect([s.get('appearance.uiFontFamily'), s.get('appearance.uiCjkFontFamily'), s.get('terminal.cjkFontFamily')]).toEqual(['', '', '']);
    expect(Object.values(UI.settings).every((d) => d.owner === 'ui')).toBe(true);
  });

  // The tokens read from spec/tokens.json are the values backend/scripts/tokens.ts
  // wrote into the web UI's CSS (packages/ui/src/tokens.css): the terminal's colors
  // of the dark (:root) and the light theme, and the color themes, the
  // default first (the only one without a selector of its own).
  test('tokens as tokens.css has them', () => {
    const css = readFileSync(join(REPO_ROOT, 'packages/ui/src/tokens.css'), 'utf8');
    const block = (selector: string) => {
      const start = css.indexOf(`${selector} {\n`);
      expect(start, selector).toBeGreaterThanOrEqual(0);
      return css.slice(start, css.indexOf('\n}\n', start));
    };
    for (const [theme, selector] of [
      ['dark', ':root'],
      ['light', ":root[data-theme='light']"],
    ] as const) {
      const b = block(selector);
      const v = (name: string) => new RegExp(`--ds-terminal-${name}: (#[0-9a-f]{6});`).exec(b)?.[1];
      expect(TOKEN_COLORS[theme]).toEqual({
        background: v('background')!,
        foreground: v('foreground')!,
        cursor: v('cursor')!,
        selection: v('selection')!,
        palette: Array.from({ length: 16 }, (_, i) => v(`ansi-${i}`)!),
      });
    }
    const accents = [...css.matchAll(/^:root\[data-accent='([^']+)'\] \{$/gm)].map((m) => m[1]!);
    expect(TOKEN_THEMES.slice(1)).toEqual(accents);
    expect(accents).not.toContain(TOKEN_THEMES[0]);
    const materials = [...css.matchAll(/^:root\[data-material='([^']+)'\] \{$/gm)].map((m) => m[1]!);
    expect(TOKEN_MATERIALS.slice(1)).toEqual(materials);
    // The densities but the base one (compact, the tokens' sizes) are the
    // tokens' densities; high contrast and reduced motion have their
    // blocks: the web UI sets these attributes from the settings.
    const [base, ...densities] = UI.settings['appearance.density'].enum!;
    expect(base).toBe('compact');
    expect([...css.matchAll(/^:root\[data-density='([^']+)'\] \{$/gm)].map((m) => m[1]!)).toEqual(densities);
    expect(UI.settings['appearance.contrast'].enum).toContain('high');
    expect(css).toContain(":root[data-contrast='high'] {\n");
    expect(UI.settings['appearance.motion'].enum).toContain('reduced');
    expect(css).toContain(":root[data-motion='reduced'] {\n");
  });

  // The agents offered are the registry's kinds.
  test('agents', () => {
    const registry = JSON.parse(readFileSync(join(REPO_ROOT, 'spec/generated/registry.json'), 'utf8')) as { agents: { id: string }[] };
    expect([...AGENTS]).toEqual(registry.agents.map((a) => a.id).sort());
    expect(UI.settings['notifications.mutedAgents'].options).toEqual([...AGENTS]);
  });
});
