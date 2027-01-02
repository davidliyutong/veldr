// The design tokens' generator: parsing, the generated CSS, its
// determinism, what it refuses, and the check make check runs; and the
// contrast the repository's high-contrast colors reach.
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CSS_OUT, HEADER, SOURCE, generate, parse, run, type Color } from './tokens.ts';
import { createTestRepo } from './test-repo.ts';

const sample = `{
  "color": {
    "background": { "light": "#ffffff", "dark": "#0a0a0a" },
    "borderStrong": { "light": "#d4d4d4", "dark": { "hex": "#ffffff", "alpha": 0.14 } }
  },
  "status": { "working": { "light": "#eab308", "dark": "#eab308" } },
  "git": { "added": { "light": "#587c0c", "dark": "#81b88b" } },
  "chart": { "blue": { "light": "#2e7de9", "dark": "#7aa2f7" } },
  "fileIcon": { "lightBlue": { "light": "#2b6cb0", "dark": "#5aa3e0" } },
  "syntax": { "keyword": { "light": "#7847bd", "dark": "#bb9af7" } },
  "themes": [
    { "id": "first", "accent": { "light": "#3a63c8", "dark": "#7aa2f7" }, "onAccent": { "light": "#ffffff", "dark": "#0a0a0a" } },
    { "id": "second", "accent": { "light": "#005fb8", "dark": "#0078d4" }, "onAccent": { "light": "#fffffe", "dark": "#fffffd" } }
  ],
  "materials": [
    { "id": "solid" },
    { "id": "frost", "mac": "under-window", "windows": "acrylic", "chrome": 0.5 }
  ],
  "terminal": {
    "light": { "background": "#ffffff", "foreground": "#0a0a0a", "cursor": "#0a0a0a", "selection": "#b6d4fe", "palette": [
      "#000001", "#000002", "#000003", "#000004", "#000005", "#000006", "#000007", "#000008",
      "#000009", "#00000a", "#00000b", "#00000c", "#00000d", "#00000e", "#00000f", "#000010"] },
    "dark": { "background": "#0a0a0a", "foreground": "#f0f0f0", "cursor": "#f0f0f0", "selection": "#3b4a6b", "palette": [
      "#100001", "#100002", "#100003", "#100004", "#100005", "#100006", "#100007", "#100008",
      "#100009", "#10000a", "#10000b", "#10000c", "#10000d", "#10000e", "#10000f", "#100010"] }
  },
  "metric": { "rowHeight": 26, "radius": 6 },
  "size": { "toolbar": 28 },
  "touch": { "root": 16, "size": { "row": 44, "keyCap": 40 } },
  "font": { "root": 13, "portalRoot": 15, "size": { "base": 13, "small": 11 } },
  "layer": { "contentFloat": 40, "tooltip": 100 },
  "motion": {
    "enter": 140,
    "exit": 100,
    "easing": { "enter": "cubic-bezier(0.2, 0, 0, 1)", "exit": "cubic-bezier(0.4, 0, 1, 1)" }
  },
  "density": { "roomy": { "toolbar": 39 } },
  "contrast": { "high": { "color": { "borderStrong": { "light": "#6b6b6b", "dark": "#8a8a8a" } } } }
}`;

test('parse', () => {
  const t = parse(sample);
  expect(t.color.background).toEqual({ light: { rgb: 0xffffff, alpha: 1 }, dark: { rgb: 0x0a0a0a, alpha: 1 } });
  expect(t.color.borderStrong!.dark).toEqual({ rgb: 0xffffff, alpha: 0.14 });
  expect([t.metric.rowHeight, t.font.size.base, t.size.toolbar]).toEqual([26, 13, 28]);
  expect(t.touch).toEqual({ root: 16, size: { row: 44, keyCap: 40 } });
  expect(t.terminal.dark.palette[15]!.rgb).toBe(0x100010);
  expect(t.materials).toEqual([{ id: 'solid' }, { id: 'frost', mac: 'under-window', windows: 'acrylic', chrome: 0.5 }]);
  expect([t.layer, t.motion, t.density]).toEqual([
    { contentFloat: 40, tooltip: 100 },
    { duration: { enter: 140, exit: 100 }, easing: { enter: 'cubic-bezier(0.2, 0, 0, 1)', exit: 'cubic-bezier(0.4, 0, 1, 1)' } },
    { roomy: { toolbar: 39 } },
  ]);
  expect(t.contrast.high!.color.borderStrong).toEqual({ light: { rgb: 0x6b6b6b, alpha: 1 }, dark: { rgb: 0x8a8a8a, alpha: 1 } });
});

test('generate', () => {
  const files = generate(sample);
  for (let i = 0; i < 20; i++) expect(generate(sample)).toEqual(files);
  const css = files[CSS_OUT]!;
  for (const s of [
    `/* ${HEADER} */\n:root {\n`,
    '  --ds-color-background: #0a0a0a;\n',
    '  --ds-color-border-strong: rgba(255, 255, 255, 0.14);\n',
    '  --ds-status-working: #eab308;\n',
    '  --ds-terminal-ansi-15: #100010;\n',
    '  --ds-metric-row-height: 26px;\n',
    '  --ds-font-size-base: 1rem;\n',
    '  --ds-font-size-small: 0.8462rem;\n',
    '  --ds-size-toolbar: 2.1538rem;\n',
    // The Cloud Portal's root under a mouse, larger than the desktop's root
    // the rems are of.
    '  --ds-font-portal-root: 15px;\n',
    // Touch sizes are in rem of the touch root, which the pages that use
    // them set as their root font size.
    '  --ds-touch-root: 16px;\n',
    '  --ds-touch-row: 2.75rem;\n',
    '  --ds-touch-key-cap: 2.5rem;\n',
    '  --ds-git-added: #81b88b;\n',
    '  --ds-chart-blue: #7aa2f7;\n',
    '  --ds-file-icon-light-blue: #5aa3e0;\n',
    '  --ds-syntax-keyword: #bb9af7;\n',
    ':root {\n  --ds-accent: #7aa2f7;\n  --ds-on-accent: #0a0a0a;\n',
    ":root[data-theme='light'] {\n  --ds-accent: #3a63c8;\n  --ds-on-accent: #ffffff;\n  --ds-color-background: #ffffff;\n  --ds-color-border-strong: #d4d4d4;\n",
    ":root[data-accent='second'] {\n  --ds-accent: #0078d4;\n  --ds-on-accent: #fffffd;\n}\n",
    ":root[data-accent='second'][data-theme='light'] {\n  --ds-accent: #005fb8;\n  --ds-on-accent: #fffffe;\n}\n",
  ])
    expect(css).toContain(s);
  // Lengths are written once: the light theme changes only colors (a
  // density writes its own size).
  for (const v of ['--ds-metric-radius', '--ds-size-toolbar: 2.1538rem', '--ds-font-size-base', '--ds-touch-row'])
    expect(css.split(v).length - 1).toBe(1);
  // The first theme is the default: it has no selector of its own.
  expect(css).not.toContain("data-accent='first'");
  // So is the first material, the window's own background; another gives
  // its chrome's share.
  expect(css).toContain(":root[data-material='frost'] {\n  --ds-material-chrome: 0.5;\n}\n");
  expect(css).not.toContain("data-material='solid'");
  // Layers and durations are the same in both themes; reduced motion takes
  // the durations away.
  for (const s of [
    '  --ds-layer-content-float: 40;\n',
    '  --ds-layer-tooltip: 100;\n',
    '  --ds-motion-enter: 140ms;\n',
    '  --ds-motion-exit: 100ms;\n',
    '  --ds-motion-easing-enter: cubic-bezier(0.2, 0, 0, 1);\n',
    '  --ds-motion-easing-exit: cubic-bezier(0.4, 0, 1, 1);\n',
  ])
    expect(css.split(s).length - 1).toBe(1);
  expect(css).toContain(":root[data-motion='reduced'] {\n  --ds-motion-enter: 0ms;\n  --ds-motion-exit: 0ms;\n}\n");
  // A density overrides the base's sizes in the same rem.
  expect(css).toContain(":root[data-density='roomy'] {\n  --ds-size-toolbar: 3rem;\n}\n");
  // A contrast's colors win over the theme's: its dark ones come after the
  // light theme's block, which is as specific, and its light ones are more
  // specific than both.
  const dark = ":root[data-contrast='high'] {\n  --ds-color-border-strong: #8a8a8a;\n}\n";
  const light = ":root[data-contrast='high'][data-theme='light'] {\n  --ds-color-border-strong: #6b6b6b;\n}\n";
  expect(css.indexOf(dark)).toBeGreaterThan(css.indexOf(":root[data-theme='light'] {\n"));
  expect(css.indexOf(light)).toBeGreaterThan(css.indexOf(dark));
});

test('refuses', () => {
  const edits: Record<string, [string, string]> = {
    'short color': ['"#ffffff", "dark": "#0a0a0a" }', '"#fff", "dark": "#0a0a0a" }'],
    'upper case color': ['"#eab308", "dark"', '"#EAB308", "dark"'],
    'not a color': ['"#eab308", "dark"', '"yellow", "dark"'],
    'alpha out of range': ['"alpha": 0.14', '"alpha": 1.4'],
    'missing alpha': [', "alpha": 0.14', ''],
    'missing theme': ['{ "light": "#eab308", "dark": "#eab308" }', '{ "light": "#eab308" }'],
    'unknown field': ['"metric":', '"shadow": {}, "metric":'],
    'short palette': ['"#00000f", "#000010"]', '"#00000f"]'],
    'token name': ['"rowHeight"', '"row-height"'],
    'negative metric': ['"radius": 6', '"radius": -6'],
    'no terminal': ['"light": { "background": "#ffffff", "foreground"', '"other": { "background": "#ffffff", "foreground"'],
    'no themes': ['"themes": [', '"themes": [], "x": ['],
    'theme twice': ['"id": "second"', '"id": "first"'],
    'theme no accent': ['"id": "second", "accent"', '"id": "second", "other"'],
    'no font root': ['"root": 13, ', ''],
    'no portal root': ['"portalRoot": 15, ', ''],
    'zero portal root': ['"portalRoot": 15', '"portalRoot": 0'],
    'no materials': ['"materials": [', '"materials": [], "x": ['],
    'material twice': ['"id": "frost"', '"id": "solid"'],
    'opaque material with a backdrop': ['{ "id": "solid" }', '{ "id": "solid", "windows": "mica" }'],
    'material without chrome': [', "chrome": 0.5', ''],
    'chrome out of range': ['"chrome": 0.5', '"chrome": 1.5'],
    'unknown vibrancy': ['"mac": "under-window"', '"mac": "liquid"'],
    'unknown backdrop': ['"windows": "acrylic"', '"windows": "glass"'],
    'negative size': ['"toolbar": 28', '"toolbar": -28'],
    'negative touch size': ['"row": 44', '"row": -44'],
    'no touch root': ['"root": 16, ', ''],
    'unknown touch field': ['"touch": { "root": 16,', '"touch": { "root": 16, "density": 2,'],
    'no layers': ['"contentFloat": 40, "tooltip": 100', ''],
    'fractional layer': ['"tooltip": 100', '"tooltip": 100.5'],
    'layers on one level': ['"tooltip": 100', '"tooltip": 40'],
    'stacked layer too close below the next': ['"tooltip": 100', '"tooltip": 100, "popover": 199'],
    'negative layer': ['"contentFloat": 40', '"contentFloat": -40'],
    'no motion': ['"enter": 140,\n    "exit": 100,', ''],
    'zero motion': ['"exit": 100', '"exit": 0'],
    'no motion easing': ['"easing": { "enter": "cubic-bezier(0.2, 0, 0, 1)", "exit": "cubic-bezier(0.4, 0, 1, 1)" }', '"easing": {}'],
    'invalid motion easing': ['"cubic-bezier(0.2, 0, 0, 1)"', '"spring(1, 2)"'],
    'out-of-range bezier x': ['"cubic-bezier(0.2, 0, 0, 1)"', '"cubic-bezier(1.2, 0, 0, 1)"'],
    'density of an unknown size': ['"roomy": { "toolbar": 39 }', '"roomy": { "row": 30 }'],
    'density of an inherited name': ['"roomy": { "toolbar": 39 }', '"roomy": { "toString": 30 }'],
    'density without sizes': ['"roomy": { "toolbar": 39 }', '"roomy": {}'],
    'negative density': ['"toolbar": 39', '"toolbar": -39'],
    'density name': ['"roomy":', '"roomy-er":'],
    'contrast of an unknown color': ['"color": { "borderStrong"', '"color": { "outline"'],
    'contrast without colors': [
      '"high": { "color": { "borderStrong": { "light": "#6b6b6b", "dark": "#8a8a8a" } } }',
      '"high": { "color": {} }',
    ],
    'contrast in one theme': ['{ "light": "#6b6b6b", "dark": "#8a8a8a" }', '{ "light": "#6b6b6b" }'],
    'unknown contrast field': ['"high": { "color"', '"high": { "metric": {}, "color"'],
    'contrast name': ['"high":', '"very-high":'],
  };
  for (const [name, [from, to]] of Object.entries(edits)) {
    const data = sample.replace(from, to);
    expect([name, data === sample]).toEqual([name, false]);
    expect(() => generate(data)).toThrow();
  }
});

test('check', () => {
  const repo = createTestRepo({ [SOURCE]: sample }, { prefix: 'tokens-', dirs: [dirname(CSS_OUT)] });
  const css = repo.path(CSS_OUT);
  // Nothing generated yet: stale, and the check writes nothing.
  expect(() => run(repo.root, true)).toThrow(CSS_OUT);
  expect(existsSync(css)).toBe(false);
  run(repo.root, false);
  run(repo.root, true);
  // An edited generated file is stale, and so is one behind the tokens.
  const fresh = repo.read(CSS_OUT);
  repo.write(CSS_OUT, fresh + '\n');
  expect(() => run(repo.root, true)).toThrow(CSS_OUT);
  expect(repo.read(CSS_OUT)).toBe(fresh + '\n');
  run(repo.root, false);
  repo.write(SOURCE, sample.replace('"radius": 6', '"radius": 8'));
  expect(() => run(repo.root, true)).toThrow();
});

// The repository's tokens parse and its generated files are current.
/** c drawn over the opaque bg. */
const over = (c: Color, bg: Color): number =>
  [16, 8, 0].reduce((rgb, s) => rgb | (Math.round(((c.rgb >> s) & 0xff) * c.alpha + ((bg.rgb >> s) & 0xff) * (1 - c.alpha)) << s), 0);

/** WCAG 2's relative luminance of an opaque color. */
function luminance(rgb: number): number {
  const [r, g, b] = [16, 8, 0].map((s) => {
    const v = ((rgb >> s) & 0xff) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG 2's contrast ratio of c against the opaque bg. */
function ratio(c: Color, bg: Color): number {
  const [x, y] = [luminance(over(c, bg)), luminance(bg.rgb)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

test('contrast ratio', () => {
  const black = { rgb: 0, alpha: 1 };
  const white = { rgb: 0xffffff, alpha: 1 };
  expect(ratio(white, black)).toBe(21);
  expect(ratio(black, black)).toBe(1);
  expect(ratio({ rgb: 0x595959, alpha: 1 }, white)).toBeCloseTo(7, 1);
  // A see-through color is measured as it shows on the background.
  expect(ratio({ rgb: 0xffffff, alpha: 0 }, black)).toBe(1);
});

// High contrast lifts secondary text to 7:1 against the background (WCAG
// 1.4.6, level AAA) and borders to 3:1 (1.4.11), in both themes, and only
// raises what the standard contrast gives.
test('high contrast', () => {
  const t = parse(readFileSync(join(import.meta.dir, '..', '..', SOURCE), 'utf8'));
  const high = t.contrast.high!.color;
  for (const theme of ['light', 'dark'] as const) {
    const bg = t.color.background![theme];
    for (const [name, least] of [
      ['muted', 7],
      ['faint', 7],
      ['border', 3],
      ['borderStrong', 3],
    ] as const) {
      const r = ratio(high[name]![theme], bg);
      expect(r, `${theme} ${name}`).toBeGreaterThanOrEqual(least);
      expect(r, `${theme} ${name}`).toBeGreaterThan(ratio(t.color[name]![theme], bg));
    }
    // The order of emphasis stays: muted over faint, a strong border over
    // a border.
    expect(ratio(high.muted![theme], bg)).toBeGreaterThan(ratio(high.faint![theme], bg));
    expect(ratio(high.borderStrong![theme], bg)).toBeGreaterThan(ratio(high.border![theme], bg));
  }
});
