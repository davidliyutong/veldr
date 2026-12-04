// Cell representation, ANSI-16 color quantization, character width, and CSS run encoding for VtScreen.

export interface VtStyle {
  /** Standard ANSI foreground index 0..15, or -1 for default. */
  readonly fg: number;
  /** Standard ANSI background index 0..15, or -1 for default. */
  readonly bg: number;
  readonly bold: boolean;
  readonly dim: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly inverse: boolean;
}

export interface VtRun {
  readonly text: string;
  readonly className: string;
}

export interface VtRenderLine {
  readonly key: number;
  readonly runs: readonly VtRun[];
  readonly isCursorRow: boolean;
}

export interface Cell {
  ch: string;
  /** 1 for normal cell, 2 for wide-char lead cell, 0 for wide-char continuation cell. */
  width: 0 | 1 | 2;
  /** Packed style bits for fast comparison. */
  attr: number;
}

export const DEFAULT_ATTR = packAttr(-1, -1, false, false, false, false, false);

// Attr bit layout (32-bit int):
//   bits 0..4: fg (0..15, 16 = default)
//   bits 5..9: bg (0..15, 16 = default)
//   bit 10: bold, bit 11: dim, bit 12: italic, bit 13: underline, bit 14: inverse
export function packAttr(
  fg: number,
  bg: number,
  bold: boolean,
  dim: boolean,
  italic: boolean,
  underline: boolean,
  inverse: boolean,
): number {
  const f = fg >= 0 && fg <= 15 ? fg : 16;
  const b = bg >= 0 && bg <= 15 ? bg : 16;
  return (
    f | (b << 5) | (bold ? 1 << 10 : 0) | (dim ? 1 << 11 : 0) | (italic ? 1 << 12 : 0) | (underline ? 1 << 13 : 0) | (inverse ? 1 << 14 : 0)
  );
}

export function attrToClassName(attr: number): string {
  if (attr === DEFAULT_ATTR) return '';
  const parts: string[] = [];
  const fg = attr & 31;
  const bg = (attr >> 5) & 31;
  if (fg < 16) parts.push(`vt-fg-${fg}`);
  if (bg < 16) parts.push(`vt-bg-${bg}`);
  if (attr & (1 << 10)) parts.push('vt-b');
  if (attr & (1 << 11)) parts.push('vt-d');
  if (attr & (1 << 12)) parts.push('vt-i');
  if (attr & (1 << 13)) parts.push('vt-u');
  if (attr & (1 << 14)) parts.push('vt-inv');
  return parts.join(' ');
}

/** Reference RGB palette for the 16 standard ANSI colors (used to quantize 256-color and truecolor). */
const ANSI16_RGB: readonly (readonly [number, number, number])[] = [
  [24, 24, 27], // 0 black
  [220, 68, 68], // 1 red
  [52, 199, 89], // 2 green
  [234, 179, 8], // 3 yellow
  [59, 130, 246], // 4 blue
  [192, 132, 252], // 5 magenta
  [34, 211, 238], // 6 cyan
  [212, 212, 216], // 7 white
  [113, 113, 122], // 8 bright black (gray)
  [248, 113, 113], // 9 bright red
  [74, 222, 128], // 10 bright green
  [250, 204, 21], // 11 bright yellow
  [96, 165, 250], // 12 bright blue
  [216, 180, 254], // 13 bright magenta
  [103, 232, 249], // 14 bright cyan
  [250, 250, 250], // 15 bright white
];

export function quantizeRgbToAnsi16(r: number, g: number, b: number): number {
  let best = 7;
  let bestDist = Infinity;
  for (let i = 0; i < ANSI16_RGB.length; i++) {
    const [cr, cg, cb] = ANSI16_RGB[i]!;
    const dr = r - cr;
    const dg = g - cg;
    const db = b - cb;
    const dist = dr * dr * 2 + dg * dg * 4 + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

export function quantize256ToAnsi16(n: number): number {
  if (n < 0) return -1;
  if (n < 16) return n;
  if (n < 232) {
    const idx = n - 16;
    const r = Math.floor(idx / 36) * 51;
    const g = (Math.floor(idx / 6) % 6) * 51;
    const b = (idx % 6) * 51;
    return quantizeRgbToAnsi16(r, g, b);
  }
  const gray = (n - 232) * 10 + 8;
  if (gray < 55) return 0;
  if (gray < 140) return 8;
  if (gray < 210) return 7;
  return 15;
}

/** Returns 2 for East Asian wide characters and emoji, 1 otherwise. */
export function charCellWidth(cp: number): 1 | 2 {
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function blankCell(attr = DEFAULT_ATTR): Cell {
  return { ch: ' ', width: 1, attr };
}

export function makeRow(cols: number, attr = DEFAULT_ATTR): Cell[] {
  const row: Cell[] = new Array(cols);
  for (let i = 0; i < cols; i++) row[i] = blankCell(attr);
  return row;
}

export function cloneRow(row: readonly Cell[]): Cell[] {
  return row.map((c) => ({ ch: c.ch, width: c.width, attr: c.attr }));
}

export function isBlankRow(row: readonly Cell[]): boolean {
  for (let i = 0; i < row.length; i++) {
    const c = row[i]!;
    if (c.width === 0) continue;
    if (c.ch !== ' ' || c.attr !== DEFAULT_ATTR) return false;
  }
  return true;
}

export function encodeRowRuns(row: readonly Cell[], cursorCol: number): VtRun[] {
  // Trim trailing unstyled spaces (preserving up to cursorCol if on cursor row).
  let end = row.length;
  while (end > 0) {
    const c = row[end - 1]!;
    if (end - 1 === cursorCol) break;
    if (c.width === 0) {
      end--;
      continue;
    }
    if (c.ch === ' ' && c.attr === DEFAULT_ATTR) end--;
    else break;
  }
  if (end === 0) return [];

  const runs: VtRun[] = [];
  let curCls = '';
  let curText = '';
  for (let i = 0; i < end; i++) {
    const c = row[i]!;
    if (c.width === 0) continue;
    let cls = attrToClassName(c.attr);
    if (i === cursorCol) cls = cls ? `${cls} vt-cursor` : 'vt-cursor';
    if (cls === curCls) {
      curText += c.ch;
    } else {
      if (curText) runs.push({ text: curText, className: curCls });
      curCls = cls;
      curText = c.ch;
    }
  }
  if (curText) runs.push({ text: curText, className: curCls });
  return runs;
}
