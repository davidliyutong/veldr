import { mainWindow } from '@workspace/client-core/window';
// Glyphs drawn once into a canvas and reused: text in the terminal font (the
// browser falls back for characters the font lacks), box-drawing and block
// characters as shapes so borders join at any cell size, and the lines of
// underlines, strikethrough, overline and cursors. Both renderers use it:
// WebGL tints white glyphs in its shader; the Canvas 2D one keeps a glyph per
// color.

import { isCjkText, termCjkFontFamily, termFontFamily, type TermFontWeight } from '../fonts';

/** Cell geometry in device pixels and the font it comes from. */
export interface Metrics {
  cw: number;
  ch: number;
  fontPx: number;
  family: string;
  /** Font stack prioritizing the configured CJK font for CJK glyphs, when set. */
  cjkFamily?: string;
  weight: TermFontWeight;
  /** Baseline offset from a cell's top. */
  baseline: number;
  dpr: number;
}

/** Measures the cell of a font: the width of "W", the font's line height
 * times lineHeight, in whole device pixels. */
export function measureCell(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  o: { fontFamily: string; cjkFontFamily?: string; fontSize: number; fontWeight: TermFontWeight; lineHeight: number },
  dpr: number,
): Metrics {
  const family = termFontFamily(o.fontWeight, o.fontFamily, o.cjkFontFamily);
  const cjkFamily = termCjkFontFamily(o.fontWeight, o.fontFamily, o.cjkFontFamily);
  const fontPx = Math.round(o.fontSize * dpr);
  ctx.font = `${o.fontWeight} ${fontPx}px ${family}`;
  const m = ctx.measureText('W');
  const ascent = m.fontBoundingBoxAscent || fontPx * 0.95;
  const descent = m.fontBoundingBoxDescent || fontPx * 0.3;
  const cw = Math.max(1, Math.round(m.width || fontPx * 0.6));
  const ch = Math.max(1, Math.round((ascent + descent) * o.lineHeight));
  const baseline = Math.round((ch - (ascent + descent)) / 2 + ascent);
  return { cw, ch, fontPx, family, ...(cjkFamily ? { cjkFamily } : {}), weight: o.fontWeight, baseline, dpr };
}

/** What a glyph is. */
export type GlyphSpec =
  | { kind: 'text'; text: string; bold: boolean; italic: boolean }
  /** A box-drawing or block character. */
  | { kind: 'shape'; text: string }
  /** Underline styles 1-5, 'strike', 'overline'. */
  | { kind: 'line'; style: number | 'strike' | 'overline' }
  /** width: the bar's, underline's and hollow box's lines, CSS pixels. */
  | { kind: 'cursor'; style: 'bar' | 'underline' | 'hollow' | 'block'; width: number };

export function glyphKey(g: GlyphSpec, span: number): string {
  switch (g.kind) {
    case 'text':
      return `t${g.bold ? 1 : 0}${g.italic ? 1 : 0}${span}${g.text}`;
    case 'shape':
      return `s${span}${g.text}`;
    case 'line':
      return `l${span}${g.style}`;
    case 'cursor':
      return `c${span}${g.style}${g.width}`;
  }
}

/** Where a glyph is in the atlas, in pixels, and whether it has colors of its own (emoji). */
export interface Slot {
  x: number;
  y: number;
  w: number;
  h: number;
  colored: boolean;
}

// Line weights per box-drawing character: up, right, down, left.
// 1 light, 2 heavy, 3 double.
const box: Record<string, [number, number, number, number]> = {
  '─': [0, 1, 0, 1],
  '━': [0, 2, 0, 2],
  '│': [1, 0, 1, 0],
  '┃': [2, 0, 2, 0],
  '┌': [0, 1, 1, 0],
  '┐': [0, 0, 1, 1],
  '└': [1, 1, 0, 0],
  '┘': [1, 0, 0, 1],
  '├': [1, 1, 1, 0],
  '┤': [1, 0, 1, 1],
  '┬': [0, 1, 1, 1],
  '┴': [1, 1, 0, 1],
  '┼': [1, 1, 1, 1],
  '┏': [0, 2, 2, 0],
  '┓': [0, 0, 2, 2],
  '┗': [2, 2, 0, 0],
  '┛': [2, 0, 0, 2],
  '┣': [2, 2, 2, 0],
  '┫': [2, 0, 2, 2],
  '┳': [0, 2, 2, 2],
  '┻': [2, 2, 0, 2],
  '╋': [2, 2, 2, 2],
  '═': [0, 3, 0, 3],
  '║': [3, 0, 3, 0],
  '╔': [0, 3, 3, 0],
  '╗': [0, 0, 3, 3],
  '╚': [3, 3, 0, 0],
  '╝': [3, 0, 0, 3],
  '╠': [3, 3, 3, 0],
  '╣': [3, 0, 3, 3],
  '╦': [0, 3, 3, 3],
  '╩': [3, 3, 0, 3],
  '╬': [3, 3, 3, 3],
  '╴': [0, 0, 0, 1],
  '╵': [1, 0, 0, 0],
  '╶': [0, 1, 0, 0],
  '╷': [0, 0, 1, 0],
  '╸': [0, 0, 0, 2],
  '╹': [2, 0, 0, 0],
  '╺': [0, 2, 0, 0],
  '╻': [0, 0, 2, 0],
  '╼': [0, 2, 0, 1],
  '╽': [1, 0, 2, 0],
  '╾': [0, 1, 0, 2],
  '╿': [2, 0, 1, 0],
};
const rounded: Record<string, [number, number]> = { '╭': [1, 1], '╮': [-1, 1], '╯': [-1, -1], '╰': [1, -1] };
const quads: Record<string, number> = {
  '▖': 4,
  '▗': 8,
  '▘': 1,
  '▙': 13,
  '▚': 9,
  '▛': 7,
  '▜': 11,
  '▝': 2,
  '▞': 6,
  '▟': 14,
  '▌': 5,
  '▄': 12,
};

/** Whether a character is drawn as a shape rather than from the font. */
export function isShape(ch: string): boolean {
  if (box[ch] || rounded[ch] || quads[ch] !== undefined) return true;
  const code = ch.codePointAt(0)!;
  return ch.length === 1 && code >= 0x2580 && code <= 0x259f;
}

// Precomputed codepoint set for zero-allocation shape checks on the hot path.
const shapeCodes = new Set<number>([...Object.keys(box), ...Object.keys(rounded), ...Object.keys(quads)].map((c) => c.codePointAt(0)!));

/** Whether a single Unicode codepoint is drawn as a vector shape. */
export function isShapeCode(code: number): boolean {
  if (code < 0x2500 || code > 0x259f) return false;
  return code >= 0x2580 || shapeCodes.has(code);
}

/** Stable string key for a Metrics configuration (used to partition the shared atlas). */
export function metricsKey(m: Metrics): string {
  return `${m.cw}|${m.ch}|${m.fontPx}|${m.family}|${m.cjkFamily ?? ''}|${m.weight}|${m.baseline}|${m.dpr}`;
}

/** True when two Metrics have identical rasterization geometry and font stack. */
export function sameMetrics(a: Metrics | undefined, b: Metrics | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.cw === b.cw &&
    a.ch === b.ch &&
    a.fontPx === b.fontPx &&
    a.family === b.family &&
    a.cjkFamily === b.cjkFamily &&
    a.weight === b.weight &&
    a.baseline === b.baseline &&
    a.dpr === b.dpr
  );
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Draws a box-drawing or block character; false if it is not one. */
export function drawShape(ctx: Ctx2D, ch: string, x: number, y: number, w: number, h: number): boolean {
  const cx = x + Math.floor(w / 2);
  const cy = y + Math.floor(h / 2);
  const light = Math.max(1, Math.round(w / 9));
  const heavy = light * 2;
  const seg = box[ch];
  if (seg) {
    const [u, r, d, l] = seg;
    const line = (wt: number, horizontal: boolean, from: number, to: number) => {
      if (!wt) return;
      if (wt === 3) {
        const gap = light;
        if (horizontal) {
          ctx.fillRect(from, cy - gap - light + Math.ceil(light / 2), to - from, light);
          ctx.fillRect(from, cy + gap - Math.floor(light / 2), to - from, light);
        } else {
          ctx.fillRect(cx - gap - light + Math.ceil(light / 2), from, light, to - from);
          ctx.fillRect(cx + gap - Math.floor(light / 2), from, light, to - from);
        }
        return;
      }
      const t = wt === 2 ? heavy : light;
      if (horizontal) ctx.fillRect(from, cy - Math.floor(t / 2), to - from, t);
      else ctx.fillRect(cx - Math.floor(t / 2), from, t, to - from);
    };
    // Each half reaches past the center by half a line so joints close.
    const pad = Math.ceil(heavy / 2) + light;
    line(u, false, y, cy + (u === 3 ? pad : Math.ceil(light / 2)));
    line(d, false, cy - (d === 3 ? pad : Math.floor(light / 2)), y + h);
    line(l, true, x, cx + (l === 3 ? pad : Math.ceil(light / 2)));
    line(r, true, cx - (r === 3 ? pad : Math.floor(light / 2)), x + w);
    return true;
  }
  const rc = rounded[ch];
  if (rc) {
    const [dx, dy] = rc;
    const rad = Math.min(w, h) / 2;
    ctx.save();
    ctx.lineWidth = light;
    ctx.strokeStyle = ctx.fillStyle;
    ctx.beginPath();
    const ox = cx + (light % 2 ? 0.5 : 0);
    const oy = cy + (light % 2 ? 0.5 : 0);
    ctx.moveTo(ox, dy > 0 ? y + h : y);
    ctx.lineTo(ox, oy + dy * rad);
    ctx.arcTo(ox, oy, ox + dx * rad, oy, rad);
    ctx.lineTo(dx > 0 ? x + w : x, oy);
    ctx.stroke();
    ctx.restore();
    return true;
  }
  const code = ch.codePointAt(0)!;
  if (ch.length > 2 || code < 0x2580 || code > 0x259f) return false;
  const eighthW = (n: number) => Math.round((w * n) / 8);
  const eighthH = (n: number) => Math.round((h * n) / 8);
  switch (ch) {
    case '█':
      ctx.fillRect(x, y, w, h);
      return true;
    case '▀':
      ctx.fillRect(x, y, w, eighthH(4));
      return true;
    case '▔':
      ctx.fillRect(x, y, w, eighthH(1));
      return true;
    case '▕':
      ctx.fillRect(x + w - eighthW(1), y, eighthW(1), h);
      return true;
    case '▐':
      ctx.fillRect(x + eighthW(4), y, w - eighthW(4), h);
      return true;
    case '░':
    case '▒':
    case '▓': {
      ctx.save();
      ctx.globalAlpha = ch === '░' ? 0.25 : ch === '▒' ? 0.5 : 0.75;
      ctx.fillRect(x, y, w, h);
      ctx.restore();
      return true;
    }
  }
  // Lower eighths ▁..▇ (U+2581..U+2587) and left eighths ▉..▏ (U+2589..U+258F).
  if (code >= 0x2581 && code <= 0x2587) {
    const n = code - 0x2580;
    ctx.fillRect(x, y + h - eighthH(n), w, eighthH(n));
    return true;
  }
  if (code >= 0x2589 && code <= 0x258f) {
    const n = 0x2590 - code;
    ctx.fillRect(x, y, eighthW(n), h);
    return true;
  }
  const q = quads[ch];
  if (q !== undefined) {
    const hw = eighthW(4);
    const hh = eighthH(4);
    if (q & 1) ctx.fillRect(x, y, hw, hh);
    if (q & 2) ctx.fillRect(x + hw, y, w - hw, hh);
    if (q & 4) ctx.fillRect(x, y + hh, hw, h - hh);
    if (q & 8) ctx.fillRect(x + hw, y + hh, w - hw, h - hh);
    return true;
  }
  return false;
}

/** Draws an underline style, strikethrough, overline or cursor shape over a cell span. */
function drawLine(ctx: Ctx2D, g: Extract<GlyphSpec, { kind: 'line' | 'cursor' }>, x: number, y: number, w: number, m: Metrics) {
  const { ch, cw, baseline } = m;
  const thin = Math.max(1, Math.round(ch / 16));
  if (g.kind === 'cursor') {
    const thick = Math.max(1, Math.min(Math.round(g.width * m.dpr), Math.round(cw / 2)));
    if (g.style === 'block') ctx.fillRect(x, y, w, ch);
    else if (g.style === 'underline') ctx.fillRect(x, y + ch - thick, w, thick);
    else if (g.style === 'bar') ctx.fillRect(x, y, thick, ch);
    else {
      ctx.fillRect(x, y, w, thick);
      ctx.fillRect(x, y + ch - thick, w, thick);
      ctx.fillRect(x, y, thick, ch);
      ctx.fillRect(x + w - thick, y, thick, ch);
    }
    return;
  }
  if (g.style === 'strike') return ctx.fillRect(x, y + Math.round(ch / 2), w, thin);
  if (g.style === 'overline') return ctx.fillRect(x, y, w, thin);
  const uy = y + Math.min(baseline + thin, ch - thin);
  switch (g.style) {
    case 2:
      ctx.fillRect(x, uy, w, thin);
      ctx.fillRect(x, Math.min(uy + thin * 2, y + ch - thin), w, thin);
      return;
    case 3: {
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = thin;
      ctx.beginPath();
      for (let i = 0; i <= w; i += 1) ctx.lineTo(x + i, uy + Math.sin((i / (cw / 2)) * Math.PI) * thin);
      ctx.stroke();
      ctx.restore();
      return;
    }
    case 4:
    case 5: {
      const dash = g.style === 4 ? thin : thin * 3;
      for (let i = 0; i < w; i += dash * 2) ctx.fillRect(x + i, uy, Math.min(dash, w - i), thin);
      return;
    }
    default:
      ctx.fillRect(x, uy, w, thin);
  }
}

/** Extra width a text glyph's slot gets on its right, for italic and
 * glyphs a little wider than their cells. */
export function textPad(m: Metrics): number {
  return Math.ceil(m.cw / 3);
}

/** A canvas of glyphs packed in rows of cell height. */
export class Atlas {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly ctx: Ctx2D;
  private slots = new Map<string, Slot>();
  private shelfX = 0;
  private shelfY = 0;
  /** Part of the canvas drawn since the last take, [x0, y0, x1, y1]. */
  dirty: [number, number, number, number] | null = null;
  /** Counts resets: everything drawn from the atlas before is stale. */
  generation = 0;
  m!: Metrics;

  constructor(size = 1024) {
    this.canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(size, size)
        : Object.assign(mainWindow()?.document.createElement('canvas'), { width: size, height: size });
    // Drawn on the CPU on purpose: its pixels are read back after each
    // change (whether a glyph has color, the WebGL texture's upload), which
    // a canvas on the GPU would answer with a readback each time.
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true }) as Ctx2D;
  }

  get size(): number {
    return this.canvas.width;
  }

  /** New metrics (font, size, pixel ratio): every glyph is drawn again. */
  setMetrics(m: Metrics) {
    this.m = m;
    this.reset();
  }

  reset() {
    this.slots.clear();
    this.shelfX = 0;
    this.shelfY = 0;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.dirty = null;
    this.generation++;
  }

  /** The slot of a glyph spanning span cells, drawn in color (CSS) for the
   * Canvas 2D renderer or in white for tinting. */
  get(g: GlyphSpec, span: number, color = '#fff'): Slot {
    const key = color === '#fff' ? glyphKey(g, span) : `${color}|${glyphKey(g, span)}`;
    let s = this.slots.get(key);
    if (s) return s;
    const m = this.m;
    const w = span * m.cw + (g.kind === 'text' ? textPad(m) : 0);
    const h = m.ch;
    if (this.shelfX + w > this.canvas.width) {
      this.shelfX = 0;
      this.shelfY += h;
    }
    if (this.shelfY + h > this.canvas.height) {
      // Full: twice the size once, then start over.
      if (this.canvas.width < 4096) {
        const size = this.canvas.width * 2;
        this.canvas.width = size;
        this.canvas.height = size;
      }
      this.reset();
      return this.get(g, span, color);
    }
    const x = this.shelfX;
    const y = this.shelfY;
    this.shelfX += w;
    const ctx = this.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.fillStyle = color;
    let colored = false;
    if (g.kind === 'shape') drawShape(ctx, g.text, x, y, span * m.cw, h);
    else if (g.kind === 'line' || g.kind === 'cursor') drawLine(ctx, g, x, y, span * m.cw, m);
    else {
      const fontFamily = m.cjkFamily && isCjkText(g.text) ? m.cjkFamily : m.family;
      ctx.font = `${g.italic ? 'italic ' : ''}${g.bold ? 700 : m.weight} ${m.fontPx}px ${fontFamily}`;
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(g.text, x, y + m.baseline);
      // Emoji keep their own colors: any pixel that is not gray.
      if (color === '#fff' && mayBeColorEmojiText(g.text)) colored = hasColor(ctx, x, y, w, h);
    }
    ctx.restore();
    s = { x, y, w, h, colored };
    this.slots.set(key, s);
    const d = this.dirty;
    this.dirty = d ? [Math.min(d[0], x), Math.min(d[1], y), Math.max(d[2], x + w), Math.max(d[3], y + h)] : [x, y, x + w, y + h];
    return s;
  }
}

/** Whether a single Unicode codepoint may rasterize as a color emoji glyph.
 * Skips expensive 2D canvas `getImageData()` readbacks for Latin, Cyrillic,
 * Greek, Box Drawing, CJK Unified Ideographs, Kana, Hangul, etc. */
export function mayBeColorEmojiCode(code: number): boolean {
  if (code < 0x203c) return code === 0x00a9 || code === 0x00ae;
  if (code >= 0x1f000) return code <= 0x1ffff;
  if (code >= 0x3400) return false;
  if (code >= 0x3040 && code <= 0x3296) return false;
  if (code >= 0x2500 && code <= 0x259f) return false;
  return (
    code === 0x203c ||
    code === 0x2049 ||
    code === 0x2122 ||
    code === 0x2139 ||
    (code >= 0x2194 && code <= 0x21aa) ||
    (code >= 0x231a && code <= 0x23fa) ||
    code === 0x24c2 ||
    (code >= 0x25aa && code <= 0x27bf) ||
    code === 0x2934 ||
    code === 0x2935 ||
    (code >= 0x2b05 && code <= 0x2b55) ||
    code === 0x3030 ||
    code === 0x303d ||
    code === 0x3297 ||
    code === 0x3299
  );
}

/** Whether a grapheme cluster string may rasterize as a color emoji glyph. */
export function mayBeColorEmojiText(text: string): boolean {
  if (text.length === 1) return mayBeColorEmojiCode(text.charCodeAt(0));
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    if (cp === 0xfe0f || cp === 0x200d || cp === 0x20e3 || mayBeColorEmojiCode(cp)) return true;
    i += cp > 0xffff ? 2 : 1;
  }
  return false;
}

function hasColor(ctx: Ctx2D, x: number, y: number, w: number, h: number): boolean {
  const px = ctx.getImageData(x, y, w, h).data;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 32) continue;
    if (Math.abs(px[i] - px[i + 1]) > 24 || Math.abs(px[i + 1] - px[i + 2]) > 24) return true;
  }
  return false;
}

/** Numeric line-glyph styles (1..5 match Ghostty underline styles). */
export const LINE_STRIKE = 6;
export const LINE_OVERLINE = 7;

/** Numeric cursor-glyph styles. */
export const CURSOR_BLOCK = 0;
export const CURSOR_BAR = 1;
export const CURSOR_UNDERLINE = 2;
export const CURSOR_HOLLOW = 3;

const CURSOR_STYLE_NAMES = ['block', 'bar', 'underline', 'hollow'] as const;

const KIND_SHAPE = 1 << 24;
const KIND_LINE = 2 << 24;
const KIND_CURSOR = 3 << 24;

/** One metric partition inside a SharedAtlas (one shelf stream per distinct Metrics). */
export class MetricPartition {
  readonly key: string;
  readonly m: Metrics;
  /** Direct O(1) numeric glyph IDs for single-cell ASCII (regular/bold/italic). */
  readonly asciiIds = new Int32Array(512);
  /** Numeric glyph IDs for non-ASCII single codepoints, shapes, lines, cursors. */
  readonly packedIds = new Map<number, number>();
  /** Numeric glyph IDs for multi-codepoint grapheme clusters. */
  readonly graphemeIds = new Map<string, number>();
  /** Shelf bands `[y, y + h)` owned by this partition in the SharedAtlas canvas. */
  readonly shelves: Array<{ y: number; h: number }> = [];
  shelfX = 0;
  shelfY = -1;
  /** Active slot renderers retaining this metric partition (pruned on release to 0). */
  refCount = 0;

  constructor(key: string, m: Metrics) {
    this.key = key;
    this.m = m;
  }

  clear() {
    this.asciiIds.fill(0);
    this.packedIds.clear();
    this.graphemeIds.clear();
    this.shelves.length = 0;
    this.shelfX = 0;
    this.shelfY = -1;
  }
}

const INITIAL_SLOT_CAP = 1024;

/** Window-shared, metric-partitioned glyph atlas with numeric glyph IDs and
 * tight sub-rectangle dirty tracking for WebGL2 texSubImage2D uploads. */
export class SharedAtlas {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly ctx: Ctx2D;
  private readonly initialSize: number;
  private readonly partitions = new Map<string, MetricPartition>();
  /** Sorted, non-overlapping, coalesced free shelf bands below `nextShelfY`. */
  private readonly freeShelves: Array<{ y: number; h: number }> = [];
  private freeHeight = 0;
  private nextShelfY = 0;
  /** Number of allocated glyph IDs (valid IDs are 1..slotCount). */
  slotCount = 0;
  private slotCap = INITIAL_SLOT_CAP;
  slotX = new Uint16Array(INITIAL_SLOT_CAP);
  slotY = new Uint16Array(INITIAL_SLOT_CAP);
  slotW = new Uint16Array(INITIAL_SLOT_CAP);
  slotH = new Uint16Array(INITIAL_SLOT_CAP);
  slotColored = new Uint8Array(INITIAL_SLOT_CAP);
  /** Newly rasterized sub-rectangles packed as [x, y, w, h, ...] for texSubImage2D. */
  dirtyRects = new Int32Array(64 * 4);
  dirtyCount = 0;
  /** Incremented whenever the atlas clears or grows (existing numeric IDs become stale). */
  generation = 0;

  constructor(size = 1024, doc?: Document) {
    this.initialSize = size;
    this.canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(size, size)
        : Object.assign((doc ?? mainWindow()?.document).createElement('canvas'), { width: size, height: size });
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true }) as Ctx2D;
  }

  get size(): number {
    return this.canvas.width;
  }

  /** Number of distinct metric partitions currently registered. */
  get partitionCount(): number {
    return this.partitions.size;
  }

  /** Highest Y pixel currently occupied by shelves in the atlas. */
  get usedHeight(): number {
    return this.nextShelfY;
  }

  /** Returns (creating if absent) the partition for `m`. */
  partition(m: Metrics): MetricPartition {
    const key = metricsKey(m);
    let p = this.partitions.get(key);
    if (!p) {
      p = new MetricPartition(key, m);
      this.partitions.set(key, p);
    }
    return p;
  }

  /** Retains a partition for a live slot renderer; pair with `releasePartition()`. */
  acquirePartition(m: Metrics): MetricPartition {
    const p = this.partition(m);
    p.refCount++;
    return p;
  }

  /** Releases a previously acquired partition and reclaims its shelves once no slot uses it. */
  releasePartition(p: MetricPartition): void {
    if (p.refCount > 0) p.refCount--;
    if (p.refCount === 0 && this.partitions.get(p.key) === p) {
      this.partitions.delete(p.key);
      const released = p.shelves.slice();
      p.clear();
      if (this.partitions.size === 0) {
        this.shrinkToInitial();
      } else if (released.length > 0) {
        this.reclaimShelves(released);
      }
    }
  }

  /** Resets the atlas back to `initialSize` and initial typed-array capacities when idle. */
  private shrinkToInitial() {
    const init = this.initialSize;
    if (this.canvas.width !== init || this.canvas.height !== init) {
      this.canvas.width = init;
      this.canvas.height = init;
    }
    if (this.slotCap > INITIAL_SLOT_CAP) {
      this.slotCap = INITIAL_SLOT_CAP;
      this.slotX = new Uint16Array(INITIAL_SLOT_CAP);
      this.slotY = new Uint16Array(INITIAL_SLOT_CAP);
      this.slotW = new Uint16Array(INITIAL_SLOT_CAP);
      this.slotH = new Uint16Array(INITIAL_SLOT_CAP);
      this.slotColored = new Uint8Array(INITIAL_SLOT_CAP);
    }
    if (this.dirtyRects.length > 64 * 4) {
      this.dirtyRects = new Int32Array(64 * 4);
    }
    this.nextShelfY = 0;
    this.freeShelves.length = 0;
    this.freeHeight = 0;
    this.slotCount = 0;
    this.dirtyCount = 0;
    this.ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.generation++;
  }

  /** Inserts released shelf bands into `freeShelves`, coalesces adjacent bands,
   * and lowers `nextShelfY` for any tail bands touching the high-water mark. */
  private reclaimShelves(released: Array<{ y: number; h: number }>) {
    for (let i = 0; i < released.length; i++) {
      const b = released[i];
      if (b.h > 0) this.freeShelves.push({ y: b.y, h: b.h });
    }
    if (this.freeShelves.length === 0) return;
    this.freeShelves.sort((a, b) => a.y - b.y);
    let write = 0;
    for (let i = 1; i < this.freeShelves.length; i++) {
      const cur = this.freeShelves[write];
      const next = this.freeShelves[i];
      if (cur.y + cur.h >= next.y) {
        cur.h = Math.max(cur.y + cur.h, next.y + next.h) - cur.y;
      } else {
        this.freeShelves[++write] = next;
      }
    }
    this.freeShelves.length = write + 1;
    while (this.freeShelves.length > 0) {
      const last = this.freeShelves[this.freeShelves.length - 1];
      if (last.y + last.h >= this.nextShelfY) {
        this.nextShelfY = Math.min(this.nextShelfY, last.y);
        this.freeShelves.pop();
      } else {
        break;
      }
    }
    let totalFree = 0;
    for (let i = 0; i < this.freeShelves.length; i++) totalFree += this.freeShelves[i].h;
    this.freeHeight = totalFree;
  }

  /** Clears all cached glyphs across every partition and bumps generation. */
  reset() {
    for (const p of this.partitions.values()) p.clear();
    this.nextShelfY = 0;
    this.freeShelves.length = 0;
    this.freeHeight = 0;
    this.slotCount = 0;
    this.dirtyCount = 0;
    this.ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.generation++;
  }

  /** Marks the entire used region dirty (e.g. after WebGL texture recreation). */
  markAllDirty() {
    this.dirtyCount = 0;
    const h = Math.min(this.nextShelfY, this.canvas.height);
    if (h > 0) this.pushDirty(0, 0, this.canvas.width, h);
  }

  clearDirty() {
    this.dirtyCount = 0;
  }

  private pushDirty(x: number, y: number, w: number, h: number) {
    if (w <= 0 || h <= 0) return;
    if (this.dirtyCount > 0) {
      const prev = (this.dirtyCount - 1) * 4;
      // Coalesce horizontally adjacent glyphs added on the same shelf into one sub-rect.
      if (this.dirtyRects[prev + 1] === y && this.dirtyRects[prev + 3] === h && this.dirtyRects[prev] + this.dirtyRects[prev + 2] === x) {
        this.dirtyRects[prev + 2] += w;
        return;
      }
    }
    const idx = this.dirtyCount * 4;
    if (idx + 4 > this.dirtyRects.length) {
      const next = new Int32Array(this.dirtyRects.length * 2);
      next.set(this.dirtyRects);
      this.dirtyRects = next;
    }
    this.dirtyRects[idx] = x;
    this.dirtyRects[idx + 1] = y;
    this.dirtyRects[idx + 2] = w;
    this.dirtyRects[idx + 3] = h;
    this.dirtyCount++;
  }

  private ensureSlotCap(id: number) {
    if (id < this.slotCap) return;
    const cap = this.slotCap * 2;
    const growU16 = (a: Uint16Array) => {
      const n = new Uint16Array(cap);
      n.set(a);
      return n;
    };
    const growU8 = (a: Uint8Array) => {
      const n = new Uint8Array(cap);
      n.set(a);
      return n;
    };
    this.slotX = growU16(this.slotX);
    this.slotY = growU16(this.slotY);
    this.slotW = growU16(this.slotW);
    this.slotH = growU16(this.slotH);
    this.slotColored = growU8(this.slotColored);
    this.slotCap = cap;
  }

  /** Allocates space on partition `p`'s shelf; reuses free shelf bands (best-fit),
   * compacts in place when fragmented, or grows/resets the atlas if full. */
  private allocBox(p: MetricPartition, w: number, h: number): number {
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const clampedW = Math.min(w, cw);
    const clampedH = Math.min(h, ch);
    if (p.shelfY < 0 || p.shelfX + clampedW > cw) {
      let bestIdx = -1;
      let bestH = Infinity;
      for (let i = 0; i < this.freeShelves.length; i++) {
        const b = this.freeShelves[i];
        if (b.h >= clampedH && b.h < bestH) {
          bestH = b.h;
          bestIdx = i;
          if (b.h === clampedH) break;
        }
      }
      if (bestIdx >= 0) {
        const band = this.freeShelves[bestIdx];
        const y = band.y;
        if (band.h === clampedH) {
          this.freeShelves.splice(bestIdx, 1);
        } else {
          band.y += clampedH;
          band.h -= clampedH;
        }
        this.freeHeight -= clampedH;
        // Clear reused shelf pixels so old glyphs from released partitions never bleed.
        this.ctx?.clearRect(0, y, cw, clampedH);
        p.shelfY = y;
        p.shelfX = 0;
        p.shelves.push({ y, h: clampedH });
      } else if (this.nextShelfY + clampedH <= ch) {
        const y = this.nextShelfY;
        this.nextShelfY += clampedH;
        p.shelfY = y;
        p.shelfX = 0;
        p.shelves.push({ y, h: clampedH });
      } else {
        if (this.freeHeight >= ch * 0.25) {
          // Compact live partitions at the current size instead of growing the GPU texture.
          this.reset();
        } else {
          if (cw < 4096) {
            const next = cw * 2;
            this.canvas.width = next;
            this.canvas.height = next;
          }
          this.reset();
        }
        return this.allocBox(p, w, h);
      }
    }
    const x = p.shelfX;
    const y = p.shelfY;
    p.shelfX += clampedW;
    const id = ++this.slotCount;
    this.ensureSlotCap(id);
    this.slotX[id] = x;
    this.slotY[id] = y;
    this.slotW[id] = clampedW;
    this.slotH[id] = clampedH;
    this.slotColored[id] = 0;
    this.pushDirty(x, y, clampedW, clampedH);
    return id;
  }

  private rasterizeText(p: MetricPartition, text: string, span: number, bold: boolean, italic: boolean, checkColor: boolean): number {
    const m = p.m;
    const w = span * m.cw + textPad(m);
    const h = m.ch;
    const id = this.allocBox(p, w, h);
    const x = this.slotX[id];
    const y = this.slotY[id];
    const rw = this.slotW[id];
    const rh = this.slotH[id];
    const ctx = this.ctx;
    if (ctx) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, rw, rh);
      ctx.clip();
      ctx.fillStyle = '#fff';
      const fontFamily = m.cjkFamily && isCjkText(text) ? m.cjkFamily : m.family;
      ctx.font = `${italic ? 'italic ' : ''}${bold ? 700 : m.weight} ${m.fontPx}px ${fontFamily}`;
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(text, x, y + m.baseline);
      if (checkColor && hasColor(ctx, x, y, rw, rh)) this.slotColored[id] = 1;
      ctx.restore();
    }
    return id;
  }

  /** Numeric glyph ID for a single codepoint (text or vector shape). Zero allocation on hit. */
  getCodeId(p: MetricPartition, code: number, span: number, bold: boolean, italic: boolean): number {
    const isAscii = code >= 0x20 && code <= 0x7e;
    if (isAscii && span === 1) {
      const idx = ((bold ? 2 : 0) | (italic ? 1 : 0)) * 128 + code;
      let id = p.asciiIds[idx];
      if (id) return id;
      id = this.rasterizeText(p, String.fromCharCode(code), 1, bold, italic, false);
      p.asciiIds[idx] = id;
      return id;
    }
    const shape = isShapeCode(code);
    const key = shape
      ? KIND_SHAPE | (code & 0x1fffff) | (span > 1 ? 1 << 21 : 0)
      : (code & 0x1fffff) | (span > 1 ? 1 << 21 : 0) | (bold ? 1 << 22 : 0) | (italic ? 1 << 23 : 0);
    let id = p.packedIds.get(key);
    if (id !== undefined) return id;
    const text = String.fromCodePoint(code);
    if (shape) {
      const m = p.m;
      id = this.allocBox(p, span * m.cw, m.ch);
      const ctx = this.ctx;
      if (ctx) {
        const x = this.slotX[id];
        const y = this.slotY[id];
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, this.slotW[id], this.slotH[id]);
        ctx.clip();
        ctx.fillStyle = '#fff';
        drawShape(ctx, text, x, y, span * m.cw, m.ch);
        ctx.restore();
      }
    } else {
      id = this.rasterizeText(p, text, span, bold, italic, !isAscii && mayBeColorEmojiCode(code));
    }
    p.packedIds.set(key, id);
    return id;
  }

  /** Numeric glyph ID for a multi-codepoint grapheme cluster. */
  getGraphemeId(p: MetricPartition, text: string, span: number, bold: boolean, italic: boolean): number {
    const key = `${bold ? 1 : 0}${italic ? 1 : 0}${span}${text}`;
    let id = p.graphemeIds.get(key);
    if (id !== undefined) return id;
    id = this.rasterizeText(p, text, span, bold, italic, mayBeColorEmojiText(text));
    p.graphemeIds.set(key, id);
    return id;
  }

  /** Numeric glyph ID for underline (1..5), strike (LINE_STRIKE), or overline (LINE_OVERLINE). */
  getLineId(p: MetricPartition, style: number, span: number): number {
    const key = KIND_LINE | (style & 0xff) | (span > 1 ? 1 << 21 : 0);
    let id = p.packedIds.get(key);
    if (id !== undefined) return id;
    const m = p.m;
    id = this.allocBox(p, span * m.cw, m.ch);
    const ctx = this.ctx;
    if (ctx) {
      const x = this.slotX[id];
      const y = this.slotY[id];
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, this.slotW[id], this.slotH[id]);
      ctx.clip();
      ctx.fillStyle = '#fff';
      const specStyle = style === LINE_STRIKE ? 'strike' : style === LINE_OVERLINE ? 'overline' : style;
      drawLine(ctx, { kind: 'line', style: specStyle }, x, y, span * m.cw, m);
      ctx.restore();
    }
    p.packedIds.set(key, id);
    return id;
  }

  /** Numeric glyph ID for a cursor shape (CURSOR_BLOCK/BAR/UNDERLINE/HOLLOW). */
  getCursorId(p: MetricPartition, styleIdx: number, widthCss: number, span: number): number {
    const wq = Math.max(0, Math.min(0xffff, Math.round(widthCss * 16)));
    const key = KIND_CURSOR | ((styleIdx & 3) << 16) | wq | (span > 1 ? 1 << 21 : 0);
    let id = p.packedIds.get(key);
    if (id !== undefined) return id;
    const m = p.m;
    id = this.allocBox(p, span * m.cw, m.ch);
    const ctx = this.ctx;
    if (ctx) {
      const x = this.slotX[id];
      const y = this.slotY[id];
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, this.slotW[id], this.slotH[id]);
      ctx.clip();
      ctx.fillStyle = '#fff';
      drawLine(ctx, { kind: 'cursor', style: CURSOR_STYLE_NAMES[styleIdx] ?? 'block', width: widthCss }, x, y, span * m.cw, m);
      ctx.restore();
    }
    p.packedIds.set(key, id);
    return id;
  }
}
