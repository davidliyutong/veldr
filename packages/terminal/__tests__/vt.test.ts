// The terminal emulator (libghostty-vt as WebAssembly) loaded in Node:
// output to cells, colors and attributes, wide characters and graphemes,
// resizing, the terminal's answers through the callback path, encoders,
// selections and find.

import screenVectors from '../../../spec/vectors/terminal-screen.json';
import keyTable from '../../../spec/vectors/vt-keys.json';
import { describe, expect, it } from 'vitest';
import { trampolines, vtFromBytes } from '@workspace/terminal/vt/module';
import { keyInput, type KeyOptions } from '@workspace/terminal/vt/input';
import { compileFindQuery, findTextMatches } from '@workspace/client-core/textFind';
import { setFindOptions, useFind } from '@workspace/terminal/vt/find';
import { CLEAR, createRenderer, drawRow, type Overlay } from '@workspace/terminal/vt/renderer';
import { compileSlotRow } from '../src/vt/sharedCanvas/rowCompiler';
import { makeRowBuf } from '../src/vt/sharedCanvas/gl';
import {
  F_BOLD,
  F_FAINT,
  F_INVERSE,
  F_ITALIC,
  F_STRIKE,
  MODS_ALT,
  MODS_CTRL,
  MODS_SHIFT,
  Terminal,
  UNDERLINE_SHIFT,
  WIDE_HEAD,
  WIDE_TAIL,
  WIDE_WIDE,
  keyName,
  newFrame,
  palette256,
  rowText,
  type TerminalCallbacks,
} from '@workspace/terminal/vt/terminal';

// Node's file system, without its types in the browser project.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: URL): Uint8Array<ArrayBuffer> };
const vt = vtFromBytes(fs.readFileSync(new URL('../src/vt/ghostty-vt.wasm', import.meta.url)));
const ansi = [
  0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff,
  0xff00ff, 0x00ffff, 0xffffff,
];

function term(cols = 20, rows = 5, cb: TerminalCallbacks = {}) {
  const t = new Terminal(vt, cols, rows, cb);
  t.setColors({ fg: 0xf0f0f0, bg: 0x0a0a0a, cursor: 0xf0f0f0, palette: ansi });
  t.setScrollback(1000);
  return t;
}

function frameOf(t: Terminal) {
  const f = newFrame(t.cols, t.rows);
  t.update(f);
  return f;
}

const text = (s: string) => new TextDecoder().decode(new TextEncoder().encode(s));
const str = (b: Uint8Array) => new TextDecoder().decode(b);

describe('terminal screen vectors', () => {
  for (const { input, text, resize, resized, steps } of screenVectors) {
    it(JSON.stringify([input, steps]), () => {
      for (const split of [true, false]) {
        const t = term(10, 5);
        let frame = newFrame(t.cols, t.rows);
        const read = () => {
          t.update(frame);
          return frame.lines
            .map((row) => rowText(row).trimEnd())
            .join('\n')
            .trimEnd();
        };
        const apply = (action: string | number) => {
          if (typeof action === 'number') {
            t.resize(action, 5);
            frame = newFrame(t.cols, t.rows);
          } else {
            const bytes = new TextEncoder().encode(action);
            if (split) for (const byte of bytes) t.write(Uint8Array.of(byte));
            else t.write(bytes);
          }
        };
        try {
          apply(input);
          expect(read()).toBe(text);
          if (resize) {
            apply(resize);
            expect(read()).toBe(resized);
          }
          for (const step of steps ?? []) {
            apply(step.action);
            expect(read()).toBe(step.text);
          }
        } finally {
          t.dispose();
        }
      }
    });
  }
});

describe('wasm module', () => {
  it('frees all a terminal took, its input buffer too', () => {
    const t = term();
    const free = vt.free.bind(vt);
    t.write(new Uint8Array(100_000).fill(0x41));
    // What the terminal holds is freed by dispose: watch for its input buffer.
    const inBuf = (t as unknown as { inBuf: number; inCap: number }).inBuf;
    const inCap = (t as unknown as { inBuf: number; inCap: number }).inCap;
    expect(inBuf).not.toBe(0);
    const freed: [number, number][] = [];
    vt.free = (p: number, n: number) => (freed.push([p, n]), free(p, n));
    try {
      t.dispose();
    } finally {
      vt.free = free;
    }
    expect(freed).toContainEqual([inBuf, inCap]);
  });

  it('turns JavaScript functions into wasm functions a table takes', () => {
    const calls: number[] = [];
    const [f] = trampolines([{ params: ['i32', 'i32'], results: ['i32'], fn: (a: number, b: number) => (calls.push(a, b), a + b) }]);
    const table = new WebAssembly.Table({ element: 'anyfunc', initial: 1 });
    table.set(0, f as never);
    expect((table.get(0) as (a: number, b: number) => number)(2, 3)).toBe(5);
    expect(calls).toEqual([2, 3]);
  });

  it('reads struct layouts and enums from the library', () => {
    expect(vt.size('GhosttyString')).toBe(8);
    expect(vt.enumValue('GhosttyKey', 'ARROW_UP')).toBeGreaterThan(0);
  });
});

describe('Terminal', () => {
  it('writes text into cells with colors and attributes', () => {
    const t = term();
    t.writeText('ab\x1b[1;31mR\x1b[0;3;4mi\x1b[0;7mv\x1b[0;2;9mf\x1b[38;2;1;2;3mt\x1b[48;5;21mb\x1b[0m');
    const f = frameOf(t);
    const r = f.lines[0];
    expect(rowText(r).trimEnd()).toBe('abRivftb');
    expect(r.fg[0]).toBe(-1);
    expect(r.flags[2] & F_BOLD).toBeTruthy();
    expect(r.fg[2]).toBe(ansi[1]);
    expect(r.flags[3] & F_ITALIC).toBeTruthy();
    expect((r.flags[3] >> UNDERLINE_SHIFT) & 7).toBe(1);
    expect(r.flags[4] & F_INVERSE).toBeTruthy();
    expect(r.flags[5] & F_FAINT && r.flags[5] & F_STRIKE).toBeTruthy();
    expect(r.fg[6]).toBe(0x010203);
    expect(r.bg[7]).toBe(palette256(ansi)[21]);
    expect(f.colors.bg).toBe(0x0a0a0a);
    expect(f.colors.palette[1]).toBe(ansi[1]);
    expect(f.dirty.has(0)).toBe(true);
    t.dispose();
  });

  it('shows bold text in the bright colors when asked', () => {
    const t = term();
    t.setBoldIsBright(true);
    t.writeText('\x1b[1;32mx\x1b[0;32my');
    const r = frameOf(t).lines[0];
    expect(r.fg[0]).toBe(ansi[10]);
    expect(r.fg[1]).toBe(ansi[2]);
    t.dispose();
  });

  it('keeps wide characters and grapheme clusters', () => {
    const t = term();
    t.writeText('中文 é 👍🏽');
    const r = frameOf(t).lines[0];
    expect(r.wide[0]).toBe(WIDE_WIDE);
    expect(r.wide[1]).toBe(WIDE_TAIL);
    expect(String.fromCodePoint(r.codes[2])).toBe('文');
    expect(r.text[5]).toBe(text('é'));
    expect(r.text[7]).toBe('👍🏽');
    expect(rowText(r).trimEnd()).toBe('中文 é 👍🏽');
    t.dispose();
  });

  it('reflows soft-wrapped lines when the width changes', () => {
    const t = term(10, 3);
    t.writeText('0123456789abcde');
    let f = frameOf(t);
    expect(f.lines[0].wrap).toBe(true);
    expect(rowText(f.lines[1]).trimEnd()).toBe('abcde');
    t.resize(20, 3);
    f = frameOf(t);
    expect(f.cols).toBe(20);
    expect(rowText(f.lines[0]).trimEnd()).toBe('0123456789abcde');
    t.dispose();
  });

  it('answers the program through the reply callback', () => {
    const replies: string[] = [];
    const t = term(20, 5, { reply: (d) => replies.push(str(d)) });
    t.writeText('\x1b[c\x1b[3;4H\x1b[6n\x1b]11;?\x07');
    expect(replies[0]).toMatch(/^\x1b\[\?[\d;]+c$/);
    expect(replies).toContain('\x1b[3;4R');
    expect(replies.some((r) => r.startsWith('\x1b]11;rgb:0a0a/0a0a/0a0a'))).toBe(true);
    t.dispose();
  });

  it('reports the bell, the title and the color scheme', () => {
    const got: string[] = [];
    const t = term(20, 5, {
      bell: () => got.push('bell'),
      title: (s) => got.push(`title:${s}`),
      dark: () => true,
      reply: (d) => got.push(str(d)),
    });
    t.writeText('\x07\x1b]2;hello\x07\x1b[?996n');
    expect(got).toEqual(['bell', 'title:hello', '\x1b[?997;1n']);
    expect(t.title).toBe('hello');
    t.dispose();
  });

  it('gives OSC 52 writes to the clipboard policy', () => {
    const copies: string[] = [];
    let allow = true;
    const t = term(20, 5, { clipboard: (s) => (copies.push(s), allow) });
    t.writeText(`\x1b]52;c;${btoa('copied')}\x07`);
    allow = false;
    t.writeText(`\x1b]52;c;${btoa('again')}\x07`);
    expect(copies).toEqual(['copied', 'again']);
    t.dispose();
  });

  it('places the cursor and follows its style', () => {
    const t = term();
    t.writeText('abc\x1b[5 q');
    const f = frameOf(t);
    expect(f.cursor).toMatchObject({ x: 3, y: 0, visible: true, style: 'bar', blinking: true });
    t.writeText('\x1b[?25l');
    t.update(f);
    expect(f.cursor.visible).toBe(false);
    t.dispose();
  });

  it('scrolls the view through the scrollback', () => {
    const t = term(10, 3);
    for (let i = 0; i < 10; i++) t.writeText(`line${i}\r\n`);
    expect(t.atBottom).toBe(true);
    const before = t.scrollbar();
    expect(before.total).toBeGreaterThan(before.len);
    t.scroll(-2);
    expect(t.scrollbar().offset).toBe(before.offset - 2);
    expect(rowText(frameOf(t).lines[0]).trimEnd()).toBe('line6');
    t.scroll('bottom');
    expect(t.atBottom).toBe(true);
    t.dispose();
  });

  it('selects by gestures and copies the text', () => {
    const t = term(20, 3);
    t.resize(20, 3, 10, 20);
    t.writeText('hello world\r\nsecond');
    t.selectPress(0, 0, 1, 1, 1000);
    t.selectDrag(4, 0, 48, 1);
    t.selectRelease(4, 0);
    expect(t.selectionText()).toBe('hello');
    expect(frameOf(t).lines[0].sel).toEqual([0, 4]);
    // A double click selects a word.
    t.selectPress(7, 0, 71, 1, 5000);
    t.selectRelease(7, 0);
    t.selectPress(7, 0, 71, 1, 5100);
    expect(t.selectionText()).toBe('world');
    t.clearSelection();
    expect(t.selectionText()).toBeUndefined();
    t.dispose();
  });

  it('finds text, ignoring case, and steps through matches', () => {
    const t = term(20, 4);
    t.writeText('Foo bar\r\nfoo\r\nbaz FOO');
    t.find('foo');
    expect(t.findState().total).toBe(3);
    expect(t.findStep(1)).toBe(true);
    expect(t.findState().selected).toBe(0);
    const m = t.findMatches();
    expect(m).toHaveLength(3);
    expect(m.find((x) => x.current)).toMatchObject({ y: 2, from: 4, to: 7 });
    t.find('');
    expect(t.findMatches()).toEqual([]);
    t.dispose();
  });

  it('reads hyperlinks of cells', () => {
    const t = term();
    t.writeText('\x1b]8;;https://example.com/x\x1b\\link\x1b]8;;\x1b\\ plain');
    expect(t.hyperlinkAt(1, 0)).toBe('https://example.com/x');
    expect(t.hyperlinkAt(6, 0)).toBeUndefined();
    expect(frameOf(t).lines[0].link[0]).toBe(1);
    t.dispose();
  });

  it('clears the scrollback and the rows above the cursor (Clear), sends nothing, and leaves the alternate screen alone', () => {
    const replies: string[] = [];
    const t = term(20, 5, { reply: (d) => replies.push(str(d)) });
    for (let i = 0; i < 12; i++) t.writeText(`line ${i}\r\n`);
    t.writeText('$ ab');
    t.scroll(-3);
    expect(t.cursorRow).toBe(4);
    expect(t.clearHistory()).toBe(true);
    let f = frameOf(t);
    // The prompt's row is the first, the cursor still after it, nothing kept above.
    expect(f.lines.map((r) => rowText(r).trimEnd())).toEqual(['$ ab', '', '', '', '']);
    expect(f.cursor).toMatchObject({ x: 4, y: 0 });
    expect(t.scrollbar()).toEqual({ total: 5, offset: 0, len: 5 });
    t.writeText('c\r\nnext');
    f = frameOf(t);
    expect(f.lines.slice(0, 2).map((r) => rowText(r).trimEnd())).toEqual(['$ abc', 'next']);
    expect(replies).toEqual([]);
    // A full-screen program's screen is its own.
    t.writeText('\x1b[?1049h\x1b[3;1Hmenu');
    expect(t.clearHistory()).toBe(false);
    expect(rowText(frameOf(t).lines[2]).trimEnd()).toBe('menu');
    t.dispose();
  });

  it('selects the screen and the scrollback (Select All)', () => {
    const t = term(20, 3);
    for (let i = 0; i < 6; i++) t.writeText(`row ${i}\r\n`);
    t.selectAll();
    expect(t.hasSelection).toBe(true);
    expect(t.selectionText()).toContain('row 0');
    expect(t.selectionText()).toContain('row 5');
    t.dispose();
  });
});

describe('encoders', () => {
  it('names keys as libghostty does', () => {
    expect(keyName('KeyA')).toBe('A');
    expect(keyName('ArrowUp')).toBe('ARROW_UP');
    expect(keyName('Digit1')).toBe('DIGIT_1');
    expect(keyName('NumpadAdd')).toBe('NUMPAD_ADD');
    expect(keyName('F12')).toBe('F12');
    expect(keyName('BracketLeft')).toBe('BRACKET_LEFT');
  });

  it('encodes keys for the modes the program set', () => {
    const t = term();
    const key = (code: string, mods = 0, textIn = '', unshifted = 0) =>
      str(t.encodeKey({ action: 'press', code, mods, text: textIn, unshifted, consumed: textIn && mods & MODS_SHIFT ? MODS_SHIFT : 0 }));
    expect(key('ArrowUp')).toBe('\x1b[A');
    t.writeText('\x1b[?1h');
    expect(key('ArrowUp')).toBe('\x1bOA');
    expect(key('KeyC', MODS_CTRL, 'c', 0x63)).toBe('\x03');
    t.writeText('\x1b[>1u');
    expect(key('KeyC', MODS_CTRL, 'c', 0x63)).toBe('\x1b[99;5u');
    expect(key('Enter', MODS_SHIFT)).toBe('\x1b[13;2u');
    t.dispose();
  });

  it('encodes mouse events in the format the program asked for', () => {
    const t = term(80, 24);
    t.resize(80, 24, 10, 20);
    expect(t.mouseTracking).toBe(false);
    t.writeText('\x1b[?1000h\x1b[?1006h');
    expect(t.mouseTracking).toBe(true);
    expect(str(t.encodeMouse({ action: 'press', button: 1, mods: 0, x: 25, y: 45 }))).toBe('\x1b[<0;3;3M');
    expect(str(t.encodeMouse({ action: 'release', button: 1, mods: 0, x: 25, y: 45 }))).toBe('\x1b[<0;3;3m');
    expect(str(t.encodeMouse({ action: 'press', button: 4, mods: 0, x: 5, y: 5 }))).toBe('\x1b[<64;1;1M');
    t.dispose();
  });

  it('brackets pastes only when the program asked', () => {
    const t = term();
    expect(t.bracketedPaste).toBe(false);
    expect(str(t.encodePaste('a\nb\x1bc'))).toBe('a\rb c');
    // Safe-newlines mode collapses line breaks to spaces when bracketed paste is off, never emitting \r.
    expect(str(t.encodePaste('a\nb\r\nc\x1bd', { safeNewlines: true }))).toBe('a b c d');
    t.writeText('\x1b[?2004h');
    expect(t.bracketedPaste).toBe(true);
    expect(str(t.encodePaste('a\nb'))).toBe('\x1b[200~a\nb\x1b[201~');
    expect(str(t.encodePaste('a\nb', { safeNewlines: true }))).toBe('\x1b[200~a\nb\x1b[201~');
    t.writeText('\x1b[?2004l');
    expect(t.bracketedPaste).toBe(false);
    t.dispose();
  });

  it('reports focus only to programs that asked', () => {
    const t = term();
    expect(t.encodeFocus(true).length).toBe(0);
    t.writeText('\x1b[?1004h');
    expect(str(t.encodeFocus(true))).toBe('\x1b[I');
    expect(str(t.encodeFocus(false))).toBe('\x1b[O');
    expect(MODS_ALT).toBe(4);
    t.dispose();
  });
});

describe('key table (testdata/vt-keys.json)', () => {
  const table = keyTable as {
    rows: Array<{ name: string; event: Record<string, unknown>; options?: KeyOptions; bytes: Record<string, string> | null }>;
  };
  const modes: Record<string, string> = { legacy: '', app: '\x1b[?1h\x1b=', kitty: '\x1b[>1u' };
  for (const row of table.rows) {
    it(row.name, () => {
      const ev = row.event;
      const like = {
        key: '',
        code: '',
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        repeat: false,
        isComposing: false,
        keyCode: 0,
        ...ev,
        getModifierState: (k: string) => k === 'AltGraph' && !!ev.altGraph,
      };
      const k = keyInput(like as never, { mac: false, ...row.options });
      if (row.bytes === null) return expect(k).toBeUndefined();
      expect(k).toBeDefined();
      for (const [mode, want] of Object.entries(row.bytes)) {
        const t = term();
        t.writeText(modes[mode]);
        expect(str(t.encodeKey(k!)), mode).toBe(want);
        t.dispose();
      }
    });
  }
});

describe('drawRow', () => {
  const look = { selection: 0x334455, match: 0x5c4813, matchCurrent: 0x9a6a00, cursorWidth: 1 };
  const ov = (o: Partial<Overlay> = {}): Overlay => ({ focused: true, blinkOn: true, matches: [], ...o });
  const frameWith = (text: string, cols = 20) => {
    const t = term(cols, 3);
    t.writeText(text);
    const f = newFrame(t.cols, t.rows);
    t.update(f);
    return { t, f };
  };
  const glyphs = (d: ReturnType<typeof drawRow>) =>
    d.glyphs.map((g) => ({ col: g.col, span: g.span, ...g.glyph, color: g.color, alpha: g.alpha }));

  it('gives cells their colors and glyphs: inverse, invisible, faint, wide, shapes', () => {
    const { t, f } = frameWith('\x1b[31ma\x1b[7mb\x1b[0m\x1b[8mc\x1b[0m\x1b[2md\x1b[0m中─\x1b[1;3me\x1b[0m\r\n');
    const d = drawRow(f.lines[0], 0, f, look, ov());
    const bg = 0x0a0a0a;
    const fg = 0xf0f0f0;
    // b keeps a's red and turns it around.
    expect([...d.bg.slice(0, 8)]).toEqual([bg, ansi[1], bg, bg, bg, bg, bg, bg]);
    expect(glyphs(d)).toEqual([
      { col: 0, span: 1, kind: 'text', text: 'a', bold: false, italic: false, color: ansi[1], alpha: 1 },
      // Inverse: the text in the background color.
      { col: 1, span: 1, kind: 'text', text: 'b', bold: false, italic: false, color: bg, alpha: 1 },
      // c is invisible; d is faint.
      { col: 3, span: 1, kind: 'text', text: 'd', bold: false, italic: false, color: fg, alpha: 0.5 },
      { col: 4, span: 2, kind: 'text', text: '中', bold: false, italic: false, color: fg, alpha: 1 },
      { col: 6, span: 1, kind: 'shape', text: '─', color: fg, alpha: 1 },
      { col: 7, span: 1, kind: 'text', text: 'e', bold: true, italic: true, color: fg, alpha: 1 },
    ]);
    t.dispose();
  });

  it('draws underlines in their color, strikethrough and overline', () => {
    const { t, f } = frameWith('\x1b[4:3;58;2;1;2;3mu\x1b[0m\x1b[9ms\x1b[0m\x1b[53mo\x1b[0m');
    const lines = glyphs(drawRow(f.lines[0], 0, f, look, ov())).filter((g) => g.kind === 'line');
    expect(lines).toEqual([
      { col: 0, span: 1, kind: 'line', style: 3, color: 0x010203, alpha: 1 },
      { col: 1, span: 1, kind: 'line', style: 'strike', color: 0xf0f0f0, alpha: 1 },
      { col: 2, span: 1, kind: 'line', style: 'overline', color: 0xf0f0f0, alpha: 1 },
    ]);
    t.dispose();
  });

  it('highlights the selection over the current match over other matches', () => {
    const { t, f } = frameWith('abcdefgh');
    const matches = [
      { y: 0, from: 0, to: 4, current: false },
      { y: 0, from: 2, to: 6, current: true },
    ];
    f.lines[0].sel = [5, 6];
    const d = drawRow(f.lines[0], 0, f, look, ov({ matches }));
    expect([...d.bg.slice(0, 8)]).toEqual([
      look.match,
      look.match,
      look.matchCurrent,
      look.matchCurrent,
      look.matchCurrent,
      look.selection,
      look.selection,
      0x0a0a0a,
    ]);
    t.dispose();
  });

  // Under a see-through material the terminal's own background is CLEAR,
  // drawn at the look's opacity; a color of the cell's own, an inverse cell,
  // the selection, matches and a block cursor stay opaque.
  it('leaves the terminal’s own background see-through', () => {
    const { t, f } = frameWith('\x1b[44ma\x1b[0m\x1b[7mb\x1b[0mcdefgh');
    f.lines[0].sel = [3, 3];
    const matches = [{ y: 0, from: 4, to: 5, current: false }];
    const clear = { ...look, backgroundAlpha: 0.7 };
    const d = drawRow(f.lines[0], 0, f, clear, ov({ matches }));
    expect([...d.bg.slice(0, 10)]).toEqual([ansi[4], 0xf0f0f0, CLEAR, look.selection, look.match, CLEAR, CLEAR, CLEAR, 0xf0f0f0, CLEAR]);
    // Opaque, it is the background's color as ever.
    expect(drawRow(f.lines[0], 0, f, { ...look, backgroundAlpha: 1 }, ov({ matches })).bg[2]).toBe(0x0a0a0a);
    t.dispose();
  });

  it('draws the cursor as the terminal and the focus want it', () => {
    const { t, f } = frameWith('ab');
    // A focused block: the cell in the cursor color, its text in the background color.
    let d = drawRow(f.lines[0], 0, f, look, ov());
    expect(d.bg[2]).toBe(0xf0f0f0);
    // Without the focus: a hollow box.
    d = drawRow(f.lines[0], 0, f, look, ov({ focused: false }));
    expect(d.bg[2]).toBe(0x0a0a0a);
    expect(glyphs(d).pop()).toMatchObject({ col: 2, kind: 'cursor', style: 'hollow' });
    // A bar, and nothing in the blink's off phase.
    t.writeText('\x1b[5 q');
    t.update(f);
    expect(glyphs(drawRow(f.lines[0], 0, f, look, ov())).pop()).toMatchObject({ kind: 'cursor', style: 'bar', width: 1 });
    // As thick as the settings ask.
    expect(glyphs(drawRow(f.lines[0], 0, f, { ...look, cursorWidth: 2.5 }, ov())).pop()).toMatchObject({ width: 2.5 });
    expect(glyphs(drawRow(f.lines[0], 0, f, look, ov({ blinkOn: false }))).some((g) => g.kind === 'cursor')).toBe(false);
    t.dispose();
  });

  it('underlines a hovered link and dots a formula', () => {
    const { t, f } = frameWith('see x and y');
    const d = drawRow(f.lines[0], 0, f, look, ov({ hover: [{ y: 0, from: 4, to: 5 }], math: [{ y: 0, from: 10, to: 11 }] }));
    expect(glyphs(d).filter((g) => g.kind === 'line')).toEqual([
      { col: 4, span: 1, kind: 'line', style: 1, color: 0xf0f0f0, alpha: 1 },
      { col: 10, span: 1, kind: 'line', style: 4, color: 0xf0f0f0, alpha: 1 },
    ]);
    t.dispose();
  });
});

// Canvas 2D paints the terminal's own background at the look's opacity on a
// canvas with an alpha channel, clearing what it paints over first; opaque,
// it paints as ever on a canvas without one.
describe('Canvas 2D renderer', () => {
  type Op = [string, ...unknown[]];
  /** A 2D context that records what is painted, and the canvas it belongs to. */
  const recorder = () => {
    const ops: Op[] = [];
    const ctx = {
      fillStyle: '',
      globalAlpha: 1,
      font: '',
      textBaseline: '',
      clearRect: (...a: unknown[]) => ops.push(['clear', ...a]),
      fillRect: (...a: unknown[]) => ops.push(['fill', ctx.fillStyle, ...a]),
      drawImage: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      rect: () => {},
      clip: () => {},
      fillText: () => {},
      measureText: () => ({ width: 8, fontBoundingBoxAscent: 11, fontBoundingBoxDescent: 3 }),
      getImageData: () => ({ data: new Uint8ClampedArray(16) }),
    };
    const options: unknown[] = [];
    const canvas = {
      width: 0,
      height: 0,
      getContext: (_kind: string, o: unknown) => (options.push(o), ctx),
    } as unknown as HTMLCanvasElement;
    return { ops, options, canvas, ctx };
  };
  const metrics = { cw: 8, ch: 16, fontPx: 13, family: 'monospace', weight: 400 as const, baseline: 12, dpr: 1 };
  const look = { selection: 0x334455, match: 0x5c4813, matchCurrent: 0x9a6a00, cursorWidth: 1 };
  const ov: Overlay = { focused: false, blinkOn: true, matches: [] };

  const draw = (translucent: boolean, backgroundAlpha: number) => {
    const atlasCtx = recorder().ctx;
    const g = globalThis as { OffscreenCanvas?: unknown };
    const orig = g.OffscreenCanvas;
    g.OffscreenCanvas = class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return atlasCtx;
      }
    };
    try {
      const r = recorder();
      const renderer = createRenderer(r.canvas, 'canvas', translucent);
      renderer.setMetrics(metrics);
      renderer.resize(4 * 8 + 3, 2 * 16 + 5);
      const t = term(4, 2);
      t.writeText('\x1b[44ma\x1b[0mb');
      const f = newFrame(4, 2);
      t.update(f);
      renderer.render(f, { ...look, backgroundAlpha }, ov);
      t.dispose();
      return { renderer, ...r };
    } finally {
      g.OffscreenCanvas = orig;
    }
  };

  it('paints the terminal’s own background see-through', () => {
    const { renderer, ops, options } = draw(true, 0.5);
    expect([renderer.kind, renderer.translucent, options]).toEqual(['canvas', true, [{ alpha: true }]]);
    const own = 'rgba(10, 10, 10, 0.5)';
    const blue = `#${ansi[4].toString(16).padStart(6, '0')}`;
    // Everything, then row 0: its blue cell, its own background, the margin.
    expect(ops.slice(0, 10)).toEqual([
      ['clear', 0, 0, 35, 37],
      ['fill', own, 0, 0, 35, 37],
      ['clear', 0, 0, 8, 16],
      ['fill', blue, 0, 0, 8, 16],
      ['clear', 8, 0, 24, 16],
      ['fill', own, 8, 0, 24, 16],
      ['clear', 32, 0, 3, 16],
      ['fill', own, 32, 0, 3, 16],
      ['clear', 0, 16, 32, 16],
      ['fill', own, 0, 16, 32, 16],
    ]);
  });

  it('paints as ever when opaque', () => {
    const { renderer, ops, options } = draw(false, 1);
    expect([renderer.translucent, options]).toEqual([false, [{ alpha: false }]]);
    expect(ops.some(([op]) => op === 'clear')).toBe(false);
    expect(ops.slice(0, 2)).toEqual([
      ['fill', '#0a0a0a', 0, 0, 35, 37],
      ['fill', `#${ansi[4].toString(16).padStart(6, '0')}`, 0, 0, 8, 16],
    ]);
  });
});

describe('vt/find matching helpers', () => {
  it('supports case sensitivity, whole word, regex, invalid regex handling, and zero-width safety', () => {
    const sample = 'Foo foo foobar FOO foo.';
    expect(findTextMatches('文件 其他文件 文件。', '文件', { wholeWord: true })).toEqual([
      { start: 0, end: 2 },
      { start: 8, end: 10 },
    ]);
    expect(findTextMatches(sample, 'foo')).toHaveLength(5);
    expect(findTextMatches(sample, 'foo', { caseSensitive: true })).toHaveLength(3);
    expect(findTextMatches(sample, 'foo', { wholeWord: true })).toHaveLength(4);
    expect(findTextMatches(sample, 'foo', { caseSensitive: true, wholeWord: true })).toHaveLength(2);
    expect(findTextMatches(sample, 'foo(?:bar)?', { regex: true })).toHaveLength(5);
    expect(findTextMatches('😀 a', '(?=😀)|a', { regex: true, wholeWord: true })).toEqual([{ start: 3, end: 4 }]);
    expect(findTextMatches(sample, '^', { regex: true })).toEqual([]);
    expect(findTextMatches('ab', 'a*', { regex: true })).toEqual([{ start: 0, end: 1 }]);

    const bad = compileFindQuery('[unterminated', { regex: true });
    expect(bad.re).toBeUndefined();
    expect(bad.error).toBeTruthy();

    setFindOptions({ caseSensitive: true, regex: true });
    expect(useFind.getState().caseSensitive).toBe(true);
    expect(useFind.getState().regex).toBe(true);
    setFindOptions({ caseSensitive: false, regex: false });
  });
});

describe('screen-text fidelity, narrow screens, real transcripts, and boundary regressions', () => {
  type Action = string | [number, number];

  function screenOf(cols: number, rows: number, actions: readonly Action[], split = false): string {
    const t = term(cols, rows);
    let f = newFrame(t.cols, t.rows);
    try {
      for (const act of actions) {
        if (typeof act === 'string') {
          const bytes = new TextEncoder().encode(act);
          if (split) {
            for (const byte of bytes) t.write(Uint8Array.of(byte));
          } else {
            t.write(bytes);
          }
        } else {
          t.resize(act[0], act[1]);
          f = newFrame(t.cols, t.rows);
        }
      }
      t.update(f);
      const lines = f.lines.map((r) => rowText(r).trimEnd());
      while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      return lines.join('\n');
    } finally {
      t.dispose();
    }
  }

  // Matches the exact real program transcripts & dimensions verified on VtTracker
  // in backend/machine/termcore/vt.test.ts.
  const transcripts: Array<{ name: string; cols: number; rows: number; actions: Action[]; expected: string }> = [
    {
      name: 'vim/less alt-screen + DECSTBM + RI',
      cols: 20,
      rows: 5,
      actions: [
        '$ vim notes.txt\r\n',
        '\x1b[?1049h\x1b[2J\x1b[1;1H' +
          'line 1\r\nline 2\r\nline 3\r\nline 4\r\n' +
          '\x1b[7m-- NORMAL --\x1b[27m' +
          '\x1b[1;4r\x1b[4;1H\r\nline 5' +
          '\x1b[1;1H\x1bMline 0',
      ],
      expected: 'line 0\nline 2\nline 3\nline 4\n-- NORMAL --',
    },
    {
      name: 'tmux/htop box-drawing + REP + DECSTBM',
      cols: 18,
      rows: 5,
      actions: [
        '\x1b[2J\x1b[1;1H' +
          '\x1b[1;36mCPU\x1b[0m [\x1b[32m|\x1b[4b\x1b[0m   50%]\r\n' +
          '\x1b(0lq\x1b[15bk\x1b(B\r\n' +
          'PID  CMD\r\n' +
          '101  node\r\n' +
          '\x1b[7m[0] main  12:00   \x1b[0m' +
          '\x1b[3;4r\x1b[4;1H\r\n102  bun',
      ],
      expected: 'CPU [|||||   50%]\n┌────────────────┐\n101  node\n102  bun\n[0] main  12:00',
    },
    {
      name: 'git diff ANSI colors + OSC 8 link',
      cols: 18,
      rows: 5,
      actions: [
        '\x1b[1mdiff --git a/x b/x\x1b[0m\r\n' +
          '\x1b[36m@@ -1,2 +1,2 @@\x1b[0m\r\n' +
          '\x1b[31m-old value foo bar\x1b[0m\r\n' +
          '\x1b[32m+new value \x1b]8;;https://example.com\x1b\\baz\x1b]8;;\x1b\\ qux\x1b[0m',
      ],
      expected: 'diff --git a/x b/x\n@@ -1,2 +1,2 @@\n-old value foo bar\n+new value baz qux',
    },
    {
      name: 'codex/claude TUI kitty kbd + sync + OSC 133 + CJK',
      cols: 16,
      rows: 5,
      actions: [
        '\x1b]133;A\x07\x1b[>1u\x1b[?2026h' +
          '╭─\x1b[1mAgent\x1b[0m─\x1b[6b╮\r\n' +
          '│ ⠋ 思考中...\x1b[16G│\r\n' +
          '│ 已完成检查中文显示│\r\n' +
          '╰─\x1b[12b╯' +
          '\x1b[?2026l\x1b[<1u\x1b_app-meta\x07ignored\x1b\\\x1b]133;D;0\x07',
      ],
      expected: '╭─Agent───────╮\n│ ⠋ 思考中...  │\n│ 已完成检查中文\n显示│\n╰─────────────╯',
    },
    {
      name: 'shell readline IRM + ICH/ECH + tabs',
      cols: 20,
      rows: 3,
      actions: ['$ echo helo\x1b[10G\x1b[4hl\x1b[4l\x1b[12G world\x1b[13G\x1b[1@\x1b[13G!\r\na\tb\tc\x1b[1G\x1b[2X'],
      expected: '$ echo hell !world\n        b       c',
    },
  ];

  for (const tc of transcripts) {
    it(`transcript parity: ${tc.name}`, () => {
      for (const split of [false, true]) {
        expect(screenOf(tc.cols, tc.rows, tc.actions, split)).toBe(tc.expected);
      }
    });
  }

  it('matches narrow-screen wrapping, wide chars on cols=1..3, rows=1, and 1x1 resize round-trip', () => {
    expect(screenOf(1, 5, ['a中b'])).toBe('a\n\nb');
    expect(screenOf(1, 5, ['中b'])).toBe('\nb');
    expect(screenOf(1, 5, ['\x1b[?7la中'])).toBe('');
    expect(screenOf(2, 5, ['a中b文c'])).toBe('a\n中\nb\n文\nc');
    expect(screenOf(3, 5, ['ab中文c'])).toBe('ab\n中\n文c');
    expect(screenOf(5, 1, ['hello\r\nworld'])).toBe('world');
    expect(screenOf(10, 5, ['hello world', [1, 1], [10, 5]])).toBe('hello worl\nd');
    expect(screenOf(10, 5, ['L1\r\nL2\r\nL3\r\nL4\r\nL5', [10, 2], [10, 5]])).toBe('L1\nL2\nL3\nL4\nL5');
    // Selection and find work cleanly on 1x1 and 2x3 narrow grids.
    const t = term(2, 3);
    t.resize(2, 3, 10, 20);
    t.writeText('a中b');
    t.selectAll();
    expect(t.selectionText()).toBe('a中b');
    t.find('中');
    expect(t.findState().total).toBe(1);
    t.resize(1, 1, 10, 20);
    expect(t.cols).toBe(1);
    expect(t.rows).toBe(1);
    t.dispose();
  });

  it('preserves grapheme clusters larger than 256 UTF-8 bytes without blanking the cell', () => {
    const t = term(10, 2);
    // 64+ 4-byte Unicode variation selectors exceed the 256-byte scratch fast path.
    const cluster = 'a' + '\u{E0100}'.repeat(100);
    t.writeText(cluster + 'Z');
    const f = frameOf(t);
    expect(f.lines[0].text[0]).toBeTruthy();
    expect(f.lines[0].text[0]!.startsWith('a')).toBe(true);
    expect(new TextEncoder().encode(f.lines[0].text[0]!).length).toBeGreaterThan(256);
    expect(rowText(f.lines[0]).trimEnd().startsWith('a')).toBe(true);
    expect(rowText(f.lines[0]).trimEnd().endsWith('Z')).toBe(true);
    t.dispose();
  });

  it('clearHistory preserves DECSTBM scroll region, DECOM origin mode, screen layout, and DECSC slot', () => {
    const replies: string[] = [];
    const t = term(10, 5, { reply: (d) => replies.push(str(d)) });
    for (let i = 0; i < 8; i++) t.writeText(`hist${i}\r\n`);
    // Populate screen with a header on row 1 and a status line on row 5, save a
    // program cursor slot via DECSC, then activate DECSTBM 2..4 and DECOM.
    t.writeText('\x1b[2J\x1b[1;1HHDR\r\nL1\r\nL2\r\nL3\r\nSTATUS');
    t.writeText('\x1b[1;6H\x1b7');
    t.writeText('\x1b[2;4r\x1b[?6h\x1b[3;1H$ ab');
    expect(t.scrollbar().total).toBeGreaterThan(5);

    expect(t.clearHistory()).toBe(true);
    let f = frameOf(t);
    expect(f.lines.map((r) => rowText(r).trimEnd())).toEqual(['HDR', 'L1', 'L2', '$ ab', 'STATUS']);
    expect(f.cursor).toMatchObject({ x: 4, y: 3 });
    expect(t.scrollbar()).toEqual({ total: 5, offset: 0, len: 5 });
    expect(t.mode(6)).toBe(true);
    expect(replies).toEqual([]);

    // CSI 1;1H must still address the top of the scroll region (absolute row 1), not row 0.
    t.writeText('\x1b[1;1H');
    expect(t.cursorRow).toBe(1);
    expect(t.cursorCol).toBe(0);

    // Scrolling inside the region must keep row 1 header and row 5 status intact.
    t.writeText('\x1b[3;1H\r\nN1\r\nN2\r\nN3');
    f = frameOf(t);
    expect(f.lines.map((r) => rowText(r).trimEnd())).toEqual(['HDR', 'N1', 'N2', 'N3', 'STATUS']);

    // DECRC must still restore the program's saved cursor slot untouched.
    t.writeText('\x1b8');
    expect(t.cursorRow).toBe(0);
    expect(t.cursorCol).toBe(5);
    expect(t.mode(6)).toBe(false);

    // With DECOM off and cursor outside the scroll region, clearHistory restores absolute cursor and keeps margins.
    expect(t.clearHistory()).toBe(true);
    expect(t.cursorRow).toBe(0);
    expect(t.cursorCol).toBe(5);
    expect(t.mode(6)).toBe(false);
    expect(replies).toEqual([]);
    t.dispose();
  });

  it('updates mouse encoder geometry when only cellW/cellH change and clamps invalid dimensions', () => {
    const t = term(20, 5);
    t.writeText('\x1b[?1000h\x1b[?1006h');
    t.resize(20, 5, 10, 20);
    expect(str(t.encodeMouse({ action: 'press', button: 1, mods: 0, x: 25, y: 45 }))).toBe('\x1b[<0;3;3M');
    // Same cols/rows, doubled cell size (e.g. DPR or font zoom change): cell coordinates must rescale.
    t.resize(20, 5, 20, 40);
    expect(str(t.encodeMouse({ action: 'press', button: 1, mods: 0, x: 25, y: 45 }))).toBe('\x1b[<0;2;2M');
    // Zero/negative dimensions clamp cleanly without crashing wasm.
    t.resize(0, -3);
    expect(t.cols).toBe(20);
    expect(t.rows).toBe(5);
    t.dispose();
  });

  it('keeps Terminal input buffer consistent if wasm allocation fails during write()', () => {
    const t = term(10, 2);
    t.writeText('ok');
    const origAlloc = vt.alloc.bind(vt);
    vt.alloc = () => {
      throw new Error('simulated OOM');
    };
    try {
      expect(() => t.write(new Uint8Array(128 * 1024).fill(0x41))).toThrow('simulated OOM');
    } finally {
      vt.alloc = origAlloc;
    }
    // Subsequent write and dispose recover without writing to a freed pointer or double-freeing.
    t.writeText('!');
    expect(rowText(frameOf(t).lines[0]).trimEnd()).toBe('ok!');
    t.dispose();
  });

  it('paints focused block cursor on WIDE_HEAD and spans full wide glyph for hollow/underline cursor on WIDE_TAIL', () => {
    const look = { selection: 0x334455, match: 0x5c4813, matchCurrent: 0x9a6a00, cursorWidth: 1 };
    const stubAtlas = () => {
      const calls: Array<{ kind: string; span: number }> = [];
      return {
        calls,
        slotX: new Float32Array(16),
        slotY: new Float32Array(16),
        slotW: new Float32Array(16).fill(8),
        slotH: new Float32Array(16).fill(16),
        slotColored: new Uint8Array(16),
        getCodeId: () => 1,
        getGraphemeId: () => 2,
        getLineId: () => 3,
        getCursorId: (_part: unknown, style: number, _w: number, span: number) => {
          calls.push({ kind: `cursor:${style}`, span });
          return 4;
        },
      };
    };
    const part = { m: { cw: 8, ch: 16, fontPx: 13, family: 'monospace', weight: 400 as const, baseline: 12, dpr: 1 } };

    // 1. Focused block cursor on WIDE_HEAD spacer cell (col 4 of 5-col row after wrapping '中').
    {
      const t = term(5, 2);
      t.writeText('1234中\x1b[1;5H');
      const f = frameOf(t);
      expect(f.lines[0].wide[4]).toBe(WIDE_HEAD);
      const ov: Overlay = { focused: true, blinkOn: true, matches: [] };
      const d = drawRow(f.lines[0], 0, f, look, ov);
      expect(d.bg[4]).toBe(0xf0f0f0);

      const bgPixels = new Uint8Array(5 * 2 * 4);
      const rb = makeRowBuf(16);
      const atlas = stubAtlas();
      compileSlotRow(f.lines[0], 0, 5, f, look, ov, part as never, atlas as never, bgPixels, rb, 0, 0, 0, 255);
      expect([bgPixels[4 * 4], bgPixels[4 * 4 + 1], bgPixels[4 * 4 + 2], bgPixels[4 * 4 + 3]]).toEqual([0xf0, 0xf0, 0xf0, 255]);
      t.dispose();
    }

    // 2. Unfocused hollow cursor on WIDE_TAIL covers both cells (col 0, span 2) in both renderers.
    {
      const t = term(5, 2);
      t.writeText('中文\x1b[1;2H');
      const f = frameOf(t);
      expect(f.cursor).toMatchObject({ x: 1, y: 0, wideTail: true });
      const ov: Overlay = { focused: false, blinkOn: true, matches: [] };
      const d = drawRow(f.lines[0], 0, f, look, ov);
      expect(d.glyphs.find((g) => g.glyph.kind === 'cursor')).toMatchObject({
        col: 0,
        span: 2,
        glyph: { kind: 'cursor', style: 'hollow' },
      });

      const bgPixels = new Uint8Array(5 * 2 * 4);
      const rb = makeRowBuf(16);
      const atlas = stubAtlas();
      compileSlotRow(f.lines[0], 0, 5, f, look, ov, part as never, atlas as never, bgPixels, rb, 0, 0, 0, 255);
      expect(atlas.calls).toContainEqual({ kind: 'cursor:3', span: 2 });
      // Last instance is the cursor placed at col 0 * cw = 0.
      expect(rb.f32[(rb.count - 1) * 10]).toBe(0);
      t.dispose();
    }
  });

  it('refreshes wasm memory views safely across memory growth during burst output', () => {
    // Use an isolated wasm instance so memory growth is deterministic.
    const freshVt = vtFromBytes(fs.readFileSync(new URL('../src/vt/ghostty-vt.wasm', import.meta.url)));
    const beforeBytes = freshVt.x.memory.buffer.byteLength;
    const t = new Terminal(freshVt, 80, 24);
    t.setColors({ fg: 0xf0f0f0, bg: 0x0a0a0a, cursor: 0xf0f0f0, palette: ansi });
    t.setScrollback(5000);
    const line = '0123456789abcdef中文😀 \x1b]8;;https://example.com/grow\x1b\\link\x1b]8;;\x1b\\\r\n';
    const chunk = new TextEncoder().encode(line.repeat(250));
    for (let i = 0; i < 16; i++) t.write(chunk);
    const afterBytes = freshVt.x.memory.buffer.byteLength;
    expect(afterBytes).toBeGreaterThan(beforeBytes);

    const f = newFrame(80, 24);
    t.update(f);
    expect(rowText(f.lines[0]).trimEnd()).toContain('中文😀');
    expect(t.hyperlinkAt(23, 0)).toBe('https://example.com/grow');
    t.find('中文😀');
    expect(t.findState().total).toBeGreaterThan(1000);
    t.selectAll();
    expect(t.selectionText()?.length).toBeGreaterThan(10_000);
    expect(str(t.encodeKey({ action: 'press', code: 'ArrowUp', mods: 0 }))).toBe('\x1b[A');
    t.dispose();
  });
});
