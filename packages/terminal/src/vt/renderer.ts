// Draws a terminal's frame (terminal.ts): WebGL2 via the window's shared
// canvas and per-terminal offscreen FBOs (sharedCanvas.ts), or per-pane
// Canvas 2D as fallback when WebGL2 is unavailable or disabled.
//
// What a row looks like (background per cell, and glyphs: text, shapes,
// lines, cursor) is worked out by drawRow (used by Canvas 2D and tests) or
// compiled directly into persistent typed arrays with numeric glyph IDs in
// SharedGLSlotRenderer; only rows that changed are processed.
//
// Under a see-through window material (materials.ts) the terminal's own
// background (cells without a color of their own, and the margins) is drawn
// at the opacity the look says, on a surface with an alpha channel; colors
// programs gave cells, the selection, matches and the cursor stay opaque.

import { Atlas, type GlyphSpec, isShape, sameMetrics, type Metrics, textPad } from './atlas';
import { createSharedRenderer } from './sharedCanvas';
import {
  F_BOLD,
  F_FAINT,
  F_INVERSE,
  F_INVISIBLE,
  F_ITALIC,
  F_OVERLINE,
  F_STRIKE,
  UNDERLINE_SHIFT,
  WIDE_HEAD,
  WIDE_TAIL,
  WIDE_WIDE,
  type Frame,
  type Row,
} from './terminal';

/** Colors the renderer adds to the terminal's: selection and find matches. */
export interface Look {
  selection: number;
  match: number;
  matchCurrent: number;
  /** The bar and underline cursors' thickness, CSS pixels. */
  cursorWidth: number;
  /** How opaque the terminal's own background is drawn, 0 to 1 (1 when
   * absent); below 1 only on a translucent renderer. */
  backgroundAlpha?: number;
}

/** A range of cells in a row: columns [from, to). */
export interface Cells {
  y: number;
  from: number;
  to: number;
}

/** What is drawn over the terminal's own content. */
export interface Overlay {
  focused: boolean;
  /** The blinking cursor's visible phase. */
  blinkOn: boolean;
  matches: Array<Cells & { current: boolean }>;
  /** A link under the pointer, underlined. */
  hover?: Cells[];
  /** A formula shown rendered, dotted underneath. */
  math?: Cells[];
}

export interface GlyphDraw {
  col: number;
  span: number;
  glyph: GlyphSpec;
  color: number;
  alpha: number;
}

export interface RowDraw {
  /** Background of each cell, 0xRRGGBB; CLEAR for the terminal's own
   * background drawn see-through. */
  bg: Int32Array;
  glyphs: GlyphDraw[];
}

/** A cell of the terminal's own background while it is drawn see-through
 * (Look.backgroundAlpha below 1). */
export const CLEAR = -1;

export function hexColor(css: string): number {
  const m = /^#?([0-9a-f]{6})/i.exec(css);
  return m ? parseInt(m[1], 16) : 0;
}

export function cssColor(n: number): string {
  return `#${(n & 0xffffff).toString(16).padStart(6, '0')}`;
}

function luminance(n: number): number {
  return (0.2126 * ((n >> 16) & 0xff) + 0.7152 * ((n >> 8) & 0xff) + 0.0722 * (n & 0xff)) / 255;
}

/** The renderer's colors for a theme: the selection setting, amber matches
 * (dimmer on dark backgrounds so text keeps its contrast). */
export function lookOf(selection: string, background: string, cursorWidth = 1, backgroundAlpha = 1): Look {
  const dark = luminance(hexColor(background)) < 0.5;
  return {
    selection: hexColor(selection),
    match: dark ? 0x5c4813 : 0xfff2b3,
    matchCurrent: dark ? 0x9a6a00 : 0xffc94d,
    cursorWidth,
    backgroundAlpha,
  };
}

/** The terminal's own background as a CSS color at the look's opacity. */
export function backgroundStyle(bg: number, look: Look): string {
  const a = look.backgroundAlpha ?? 1;
  return a >= 1 ? cssColor(bg) : `rgba(${(bg >> 16) & 0xff}, ${(bg >> 8) & 0xff}, ${bg & 0xff}, ${a})`;
}

function inside(cells: Cells[] | undefined, y: number, x: number): boolean {
  if (!cells) return false;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c.y === y && x >= c.from && x < c.to) return true;
  }
  return false;
}

/** Fills `out` (reusing its Int32Array and glyphs array) with a row's backgrounds and glyphs. */
export function drawRowInto(row: Row, y: number, frame: Frame, look: Look, ov: Overlay, out?: RowDraw): RowDraw {
  const cols = row.codes.length;
  const { fg: dfg, bg: dbg } = frame.colors;
  const bgs = out && out.bg.length === cols ? out.bg : new Int32Array(cols);
  const glyphs = out ? out.glyphs : [];
  glyphs.length = 0;
  const cur = frame.cursor;
  const cursorHere = cur.visible && cur.y === y && (ov.blinkOn || !cur.blinking || !ov.focused);
  const cursorColor = frame.colors.cursor >= 0 ? frame.colors.cursor : dfg;
  const matches = ov.matches;
  let hasMatches = false;
  for (let i = 0; i < matches.length; i++) {
    if (matches[i].y === y) {
      hasMatches = true;
      break;
    }
  }
  const sel = row.sel;
  const clear = (look.backgroundAlpha ?? 1) < 1;
  for (let x = 0; x < cols; x++) {
    const flags = row.flags[x];
    let fg = row.fg[x] >= 0 ? row.fg[x] : dfg;
    let bg = row.bg[x] >= 0 ? row.bg[x] : dbg;
    // Whether the cell shows the terminal's own background.
    let own = row.bg[x] < 0;
    if (flags & F_INVERSE) {
      const tmp = fg;
      fg = bg;
      bg = tmp;
      own = false;
    }
    // The selection over the current match over other matches.
    if (hasMatches) {
      let rank = 0;
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        if (m.y !== y || x < m.from || x >= m.to) continue;
        const r = m.current ? 2 : 1;
        if (r > rank) {
          rank = r;
          bg = m.current ? look.matchCurrent : look.match;
          own = false;
        }
      }
    }
    if (sel && x >= sel[0] && x <= sel[1]) {
      bg = look.selection;
      own = false;
    }
    bgs[x] = clear && own ? CLEAR : bg;
    const wide = row.wide[x];
    if (wide === WIDE_TAIL) continue;
    if (wide === WIDE_HEAD) {
      if (cursorHere && cur.x === x && ov.focused && cur.style === 'block') bgs[x] = cursorColor;
      continue;
    }
    const span = wide === WIDE_WIDE ? Math.min(2, cols - x) : 1;
    const onCursor = cursorHere && (cur.x === x || (cur.wideTail && cur.x === x + 1));
    let textColor = fg;
    if (onCursor && ov.focused && cur.style === 'block') {
      // A block cursor shows the cell's text in the background color.
      for (let i = 0; i < span; i++) bgs[x + i] = cursorColor;
      textColor = dbg;
    }
    const alpha = flags & F_FAINT ? 0.5 : 1;
    const code = row.codes[x];
    if (code && !(flags & F_INVISIBLE) && code !== 0x20) {
      const text = row.text[x] ?? String.fromCodePoint(code);
      const glyph: GlyphSpec = isShape(text)
        ? { kind: 'shape', text }
        : { kind: 'text', text, bold: !!(flags & F_BOLD), italic: !!(flags & F_ITALIC) };
      glyphs.push({ col: x, span, glyph, color: textColor, alpha });
    }
    let ul = (flags >> UNDERLINE_SHIFT) & 7;
    if (!ul && inside(ov.hover, y, x)) ul = 1;
    if (!ul && inside(ov.math, y, x)) ul = 4;
    if (ul)
      glyphs.push({
        col: x,
        span,
        glyph: { kind: 'line', style: ul },
        color: row.ul[x] >= 0 && !(flags & F_INVERSE) ? row.ul[x] : textColor,
        alpha,
      });
    if (flags & F_STRIKE) glyphs.push({ col: x, span, glyph: { kind: 'line', style: 'strike' }, color: textColor, alpha });
    if (flags & F_OVERLINE) glyphs.push({ col: x, span, glyph: { kind: 'line', style: 'overline' }, color: textColor, alpha });
  }
  if (cursorHere && cur.x < cols && !(ov.focused && cur.style === 'block')) {
    const cStyle = ov.focused ? cur.style : 'hollow';
    const onTail = cur.wideTail && cur.x > 0 && row.wide[cur.x - 1] === WIDE_WIDE && cStyle !== 'bar';
    const col = onTail ? cur.x - 1 : cur.x;
    const span = row.wide[col] === WIDE_WIDE ? Math.min(2, cols - col) : 1;
    glyphs.push({
      col,
      span,
      glyph: { kind: 'cursor', style: cStyle, width: look.cursorWidth },
      color: cursorColor,
      alpha: 1,
    });
  }
  if (out) {
    out.bg = bgs;
    return out;
  }
  return { bg: bgs, glyphs };
}

/** A row's backgrounds and glyphs. */
export function drawRow(row: Row, y: number, frame: Frame, look: Look, ov: Overlay): RowDraw {
  return drawRowInto(row, y, frame, look, ov);
}

export interface Renderer {
  readonly kind: 'webgl' | 'canvas';
  /** True when backed by the window's shared WebGL2 canvas (no per-pane canvas/context). */
  readonly shared?: boolean;
  /** Whether the surface has an alpha channel, which a look's
   * backgroundAlpha below 1 needs; fixed for Canvas 2D at creation. */
  readonly translucent: boolean;
  /** Draws the frame; rows not in frame.dirty are drawn as before unless
   * invalidate() was called. Clears frame.dirty. */
  render(frame: Frame, look: Look, ov: Overlay): void;
  /** Everything is drawn again at the next render (overlay, colors, metrics). */
  invalidate(): void;
  /** Forces the glyph atlas to clear (e.g. after a webfont finishes loading). */
  invalidateAtlas?(): void;
  setMetrics(m: Metrics): void;
  /** The pane's size in device pixels. */
  resize(width: number, height: number): void;
  /** Optional coordinated rAF scheduler (shared WebGL2 mode). */
  scheduleFrame?(cb: () => void): () => void;
  /** Optional visibility toggle (shared WebGL2 mode releases FBO on hide while keeping buffers/slot). */
  setVisible?(visible: boolean): void;
  /** Optional sub-row vertical pixel offset (device pixels, 0 <= px < ch) for smooth scrolling without redrawing FBO. */
  setScrollOffset?(px: number): void;
  /** Optional WebGL context loss/restore hooks (shared WebGL2 mode). */
  onContextEvents?(onRestore: () => void, onPermanentLoss?: () => void): void;
  dispose(): void;
}

export interface RendererOptions {
  /** Host element tracked as a slot in shared WebGL2 mode. */
  host?: HTMLElement;
  /** Optional immediate ResizeObserver hook for the slot. */
  onResize?: (entry?: ResizeObserverEntry) => void;
  /** Lazily creates a per-pane 2D canvas if WebGL2 falls back to Canvas 2D. */
  ensureCanvas?: () => HTMLCanvasElement;
}

/** Creates a renderer: shared WebGL2 slot renderer by default, falling back to
 * per-pane Canvas 2D when WebGL2 is unavailable or Canvas 2D is requested. */
export function createRenderer(
  canvas: HTMLCanvasElement | null,
  prefer: 'webgl' | 'canvas' = 'webgl',
  translucent = false,
  opts?: RendererOptions,
): Renderer {
  if (prefer === 'webgl') {
    const slotTarget = opts?.host ?? canvas?.parentElement ?? canvas;
    if (slotTarget) {
      const shared = createSharedRenderer(slotTarget, { onResize: opts?.onResize });
      if (shared) return shared;
    }
  }
  const target = canvas ?? opts?.ensureCanvas?.();
  if (!target) throw new Error('no canvas');
  return new CanvasRenderer(target, translucent);
}

/** Per-pane Canvas 2D fallback renderer (used when WebGL2 is unavailable or for standalone modals). */
class CanvasRenderer implements Renderer {
  readonly kind = 'canvas' as const;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly atlas = new Atlas();
  private rows: RowDraw[] = [];
  private dirtyScratch = new Int32Array(64);
  private all = true;
  private m?: Metrics;
  private width = 0;
  private height = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    readonly translucent: boolean,
  ) {
    const ctx = canvas.getContext('2d', { alpha: translucent });
    if (!ctx) throw new Error('no canvas');
    this.ctx = ctx;
  }

  invalidate() {
    this.all = true;
  }

  invalidateAtlas() {
    this.atlas.reset();
    this.all = true;
  }

  setMetrics(m: Metrics) {
    if (sameMetrics(this.m, m)) return;
    this.m = m;
    this.atlas.setMetrics(m);
    this.all = true;
  }

  resize(width: number, height: number) {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;
    this.all = true;
  }

  render(frame: Frame, look: Look, ov: Overlay) {
    if (!this.m) return;
    if (this.rows.length !== frame.rows) {
      this.rows.length = frame.rows;
      this.all = true;
    }
    const all = this.all;
    if (!all && frame.dirty.size === 0) return;
    this.all = false;
    const gen = this.atlas.generation;

    if (this.dirtyScratch.length < frame.rows) {
      this.dirtyScratch = new Int32Array(Math.max(frame.rows, this.dirtyScratch.length * 2));
    }
    const ys = this.dirtyScratch;
    let yLen = 0;
    if (all) {
      for (let y = 0; y < frame.rows; y++) ys[yLen++] = y;
    } else {
      for (const y of frame.dirty) {
        if (y >= 0 && y < frame.rows) ys[yLen++] = y;
      }
    }
    frame.dirty.clear();

    const { cw, ch } = this.m;
    const ctx = this.ctx;
    const own = backgroundStyle(frame.colors.bg, look);
    // What is painted see-through goes over nothing, not over what was there.
    const fill = (style: string, x: number, y: number, w: number, h: number) => {
      if (this.translucent) ctx.clearRect(x, y, w, h);
      ctx.fillStyle = style;
      ctx.fillRect(x, y, w, h);
    };
    if (all) fill(own, 0, 0, this.width, this.height);
    for (let i = 0; i < yLen; i++) {
      const y = ys[i];
      const r = (this.rows[y] = drawRowInto(frame.lines[y], y, frame, look, ov, this.rows[y]));
      const top = y * ch;
      // Backgrounds in runs of one color, then the margin right of the grid.
      let x = 0;
      while (x < r.bg.length) {
        let e = x + 1;
        while (e < r.bg.length && r.bg[e] === r.bg[x]) e++;
        fill(r.bg[x] === CLEAR ? own : cssColor(r.bg[x]), x * cw, top, (e - x) * cw, ch);
        x = e;
      }
      fill(own, r.bg.length * cw, top, this.width - r.bg.length * cw, ch);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, top, this.width, ch);
      ctx.clip();
      for (let gi = 0; gi < r.glyphs.length; gi++) {
        const g = r.glyphs[gi];
        const s = this.atlas.get(g.glyph, g.span, cssColor(g.color));
        ctx.globalAlpha = g.alpha;
        ctx.drawImage(this.atlas.canvas, s.x, s.y, s.w, s.h, g.col * cw, top, s.w, s.h);
      }
      ctx.restore();
    }
    // The bottom margin below the grid.
    if (!all) fill(own, 0, frame.rows * ch, this.width, this.height - frame.rows * ch);
    // The atlas started over while drawing: draw everything again from it.
    if (this.atlas.generation !== gen) this.all = true;
  }

  dispose() {}
}

/** Rows as runs of neighbors, [first, count], in order. */
export function rowRuns(ys: Iterable<number>): [number, number][] {
  const sorted = [...ys].sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (const y of sorted) {
    const last = out[out.length - 1];
    if (last && y === last[0] + last[1]) last[1]++;
    else if (!last || y >= last[0] + last[1]) out.push([y, 1]);
  }
  return out;
}

/** A new canvas in the place of one: a canvas keeps the kind of context it
 * was first asked for, so drawing with Canvas 2D after WebGL needs another. */
export function replaceCanvas(old: HTMLCanvasElement): HTMLCanvasElement {
  const fresh = old.cloneNode(false) as HTMLCanvasElement;
  old.replaceWith(fresh);
  return fresh;
}

export { textPad };
