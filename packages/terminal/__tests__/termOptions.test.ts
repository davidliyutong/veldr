import { describe, expect, it } from 'vitest';
import { isCjkText, loadTermFont, monoCssFontFamily, termCjkFontFamily, termFontFamily, uiCssFontFamily } from '@workspace/terminal/fonts';
import { Atlas, measureCell } from '@workspace/terminal/vt/atlas';
import { lookOf } from '@workspace/terminal/vt/renderer';

describe('terminal look', () => {
  it('takes the selection from the settings and dims matches on dark backgrounds', () => {
    const dark = lookOf('#3b4a6b', '#0a0a0a');
    const light = lookOf('#b6d4fe', '#ffffff');
    expect(dark.selection).toBe(0x3b4a6b);
    expect(light.selection).toBe(0xb6d4fe);
    expect(dark.match).toBeLessThan(light.match);
  });
});

describe('terminal font', () => {
  it('uses only the fallbacks until the bundled font is loaded', async () => {
    // jsdom has no FontFace, like a browser where the font cannot load.
    expect(await loadTermFont(400)).toBe(false);
    expect(termFontFamily(400)).not.toContain('JetBrains Mono');
  });
  it('puts the chosen family first', () => {
    expect(termFontFamily(400, 'Fira Code')).toMatch(/^"Fira Code", /);
    expect(termFontFamily(400, '"My Font", monospace')).toMatch(/^"My Font", monospace, /);
    expect(termFontFamily(400, '  ')).toBe(termFontFamily(400));
  });
  it('keeps custom CJK font separate behind Latin fonts and routes CJK glyphs in the atlas', () => {
    const stack = termFontFamily(400, 'Fira Code', 'LXGW WenKai Mono');
    expect(stack).toMatch(/^"Fira Code", /);
    expect(stack.indexOf('"Fira Code"')).toBeLessThan(stack.indexOf('"LXGW WenKai Mono"'));
    expect(stack.indexOf('"LXGW WenKai Mono"')).toBeLessThan(stack.indexOf('"Noto Sans Mono CJK SC"'));
    expect(termFontFamily(400, '', 'PingFang SC')).toMatch(/^"SF Mono", .*"PingFang SC", "Noto Sans Mono CJK SC"/);

    expect(termCjkFontFamily(400, 'Fira Code', '')).toBeUndefined();
    const cjkStack = termCjkFontFamily(400, 'Fira Code', 'Songti SC')!;
    expect(cjkStack).toMatch(/^"Songti SC", "Fira Code", /);

    expect(isCjkText('A')).toBe(false);
    expect(isCjkText('hello 123')).toBe(false);
    expect(isCjkText('中')).toBe(true);
    expect(isCjkText('あ')).toBe(true);
    expect(isCjkText('한')).toBe(true);
    expect(isCjkText('，')).toBe(true);

    // UI font stack: Latin-only defaults precede custom CJK so macOS -apple-system cannot shadow it.
    expect(uiCssFontFamily('', '')).toBe('');
    expect(uiCssFontFamily('Inter', '')).toMatch(/^"Inter", -apple-system/);
    const uiBoth = uiCssFontFamily('Inter', 'LXGW WenKai');
    expect(uiBoth.indexOf('"Inter"')).toBeLessThan(uiBoth.indexOf('"LXGW WenKai"'));
    expect(uiBoth.indexOf('"LXGW WenKai"')).toBeLessThan(uiBoth.indexOf('-apple-system'));
    const uiCjkOnly = uiCssFontFamily('', 'Songti SC');
    expect(uiCjkOnly.indexOf("'Helvetica Neue'")).toBeLessThan(uiCjkOnly.indexOf('"Songti SC"'));
    expect(uiCjkOnly.indexOf('"Songti SC"')).toBeLessThan(uiCjkOnly.indexOf('-apple-system'));

    expect(monoCssFontFamily('', '')).toBe('');
    const monoBoth = monoCssFontFamily('Iosevka', 'Sarasa Mono SC');
    expect(monoBoth.indexOf('"Iosevka"')).toBeLessThan(monoBoth.indexOf('"Sarasa Mono SC"'));
    expect(monoBoth.indexOf('"Sarasa Mono SC"')).toBeLessThan(monoBoth.indexOf("'PingFang SC'"));
  });
  it('measures terminal cells from the Latin font and draws CJK glyphs with cjkFamily in Atlas', () => {
    const fontsUsed: Array<{ font: string; text: string }> = [];
    const fakeCtx = {
      font: '',
      fillStyle: '',
      textBaseline: '',
      measureText: (text: string) => {
        fontsUsed.push({ font: fakeCtx.font, text });
        return { width: 8, fontBoundingBoxAscent: 11, fontBoundingBoxDescent: 3 };
      },
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      rect: () => {},
      clip: () => {},
      fillText: (text: string) => {
        fontsUsed.push({ font: fakeCtx.font, text });
      },
      getImageData: () => ({ data: new Uint8ClampedArray(16) }),
    } as unknown as CanvasRenderingContext2D;

    const metrics = measureCell(
      fakeCtx,
      { fontFamily: 'Fira Code', cjkFontFamily: 'LXGW WenKai', fontSize: 14, fontWeight: 400, lineHeight: 1.1 },
      1,
    );
    expect(fontsUsed[0]).toEqual({ font: `400 14px ${metrics.family}`, text: 'W' });
    expect(metrics.cjkFamily).toMatch(/^"LXGW WenKai", "Fira Code", /);

    // Exercise Atlas glyph font selection with a mocked 2D context.
    const origOffscreen = globalThis.OffscreenCanvas;
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return fakeCtx;
      }
    };
    try {
      const atlas = new Atlas(256);
      atlas.setMetrics(metrics);
      fontsUsed.length = 0;
      atlas.get({ kind: 'text', text: 'A', bold: false, italic: false }, 1);
      atlas.get({ kind: 'text', text: '中', bold: false, italic: false }, 2);
      expect(fontsUsed[0].font).toBe(`400 14px ${metrics.family}`);
      expect(fontsUsed[1].font).toBe(`400 14px ${metrics.cjkFamily}`);
    } finally {
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    }
  });
});
