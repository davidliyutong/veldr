// Shared types, cell/style constants, and pure helpers for the libghostty-vt
// terminal wrapper (terminal.ts).

/** Style flags of a cell, as the renderer reads them. */
export const F_BOLD = 1;
export const F_ITALIC = 2;
export const F_FAINT = 4;
export const F_BLINK = 8;
export const F_INVERSE = 16;
export const F_INVISIBLE = 32;
export const F_STRIKE = 64;
export const F_OVERLINE = 128;
/** Underline style in bits 8-10: 0 none, 1 single, 2 double, 3 curly, 4 dotted, 5 dashed. */
export const UNDERLINE_SHIFT = 8;

export const WIDE_WIDE = 1;
/** The cell after a wide character, covered by it. */
export const WIDE_TAIL = 2;
/** A wide character that did not fit at a row's end wrapped; this cell is empty. */
export const WIDE_HEAD = 3;

/** One row of the screen. Colors are 0xRRGGBB, -1 for the terminal's default. */
export interface Row {
  /** The first codepoint of each cell, 0 for none. */
  codes: Uint32Array;
  /** The whole grapheme cluster where a cell has more than one codepoint. */
  text: Array<string | undefined>;
  wide: Uint8Array;
  fg: Int32Array;
  bg: Int32Array;
  /** Underline color, -1 for the text's. */
  ul: Int32Array;
  flags: Uint16Array;
  /** The cell is part of an OSC 8 hyperlink. */
  link: Uint8Array;
  /** Selected columns, both included. */
  sel: [number, number] | null;
  /** The row's text goes on in the next row (soft wrap). */
  wrap: boolean;
}

export type CursorStyle = 'block' | 'bar' | 'underline' | 'hollow';

export interface Cursor {
  x: number;
  y: number;
  /** Shown at all (the program may hide it), and in the viewport. */
  visible: boolean;
  blinking: boolean;
  style: CursorStyle;
  /** On the second cell of a wide character. */
  wideTail: boolean;
}

export interface FrameColors {
  fg: number;
  bg: number;
  /** The cursor's color, -1 for the foreground. */
  cursor: number;
  palette: number[];
}

/** The screen as the renderer draws it, updated in place.
 * `lines`, `rowIds`, and `rowHashes` are allocated with fixed capacity `rows + 1`
 * so toggling `overscanBelow` (`0 <-> 1`) never reallocates arrays; only rows
 * `[0, activeRows(frame))` are populated. */
export interface Frame {
  cols: number;
  rows: number;
  /** Whether an extra overscan row below the viewport is populated in `lines[rows]`. */
  overscanBelow: 0 | 1;
  lines: Row[];
  /** Rows changed since the renderer last drew them. */
  dirty: Set<number>;
  /** Ghostty row IDs (4 u32s per row: pageSerialLo, pageSerialHi, rowYLo, rowYHi). */
  rowIds: Uint32Array;
  /** Per-row 64-bit content+selection hashes (2 u32s per row) for scroll-blit diffing. */
  rowHashes: Uint32Array;
  /** True once `rowIds` and `rowHashes` have been populated from Ghostty render state. */
  hasRowIds: boolean;
  cursor: Cursor;
  colors: FrameColors;
}

/** Number of active rows currently populated in `frame.lines` (`rows + overscanBelow`). */
export const activeRows = (f: Pick<Frame, 'rows' | 'overscanBelow'>): number => f.rows + f.overscanBelow;

export function newRow(cols: number): Row {
  return {
    codes: new Uint32Array(cols),
    text: new Array(cols),
    wide: new Uint8Array(cols),
    fg: new Int32Array(cols).fill(-1),
    bg: new Int32Array(cols).fill(-1),
    ul: new Int32Array(cols).fill(-1),
    flags: new Uint16Array(cols),
    link: new Uint8Array(cols),
    sel: null,
    wrap: false,
  };
}

export function newFrame(cols: number, rows: number): Frame {
  const cap = rows + 1;
  return {
    cols,
    rows,
    overscanBelow: 0,
    lines: Array.from({ length: cap }, () => newRow(cols)),
    dirty: new Set(Array.from({ length: rows }, (_, i) => i)),
    rowIds: new Uint32Array(cap * 4),
    rowHashes: new Uint32Array(cap * 2),
    hasRowIds: false,
    cursor: { x: 0, y: 0, visible: false, blinking: false, style: 'block', wideTail: false },
    colors: { fg: 0xffffff, bg: 0, cursor: -1, palette: [] },
  };
}

/** The text of a row's cells [from, to), wide characters once. */
export function rowText(r: Row, from = 0, to = r.codes.length): string {
  let s = '';
  for (let x = from; x < to; x++) {
    if (r.wide[x] === WIDE_TAIL || r.wide[x] === WIDE_HEAD) continue;
    s += r.text[x] ?? (r.codes[x] ? String.fromCodePoint(r.codes[x]) : ' ');
  }
  return s;
}

/** A key as the encoder takes it (vt/input.ts makes it from a KeyboardEvent). */
export interface KeyInput {
  action: 'press' | 'repeat' | 'release';
  /** KeyboardEvent.code. */
  code: string;
  /** MODS_* bits. */
  mods: number;
  /** Modifiers the layout used to produce the text (Shift for "A"). */
  consumed?: number;
  /** The text the key types without Ctrl or Alt, "" for none. */
  text?: string;
  /** The key's character without Shift, 0 for none. */
  unshifted?: number;
  /** macOS: Option acts as Alt. */
  optionAsAlt?: boolean;
}

export const MODS_SHIFT = 1;
export const MODS_CTRL = 2;
export const MODS_ALT = 4;
export const MODS_SUPER = 8;

export type MouseAction = 'press' | 'release' | 'motion';

export interface MouseInput {
  action: MouseAction;
  /** 1 left, 2 right, 3 middle, 4/5 wheel up/down, 6/7 wheel left/right; 0 none (motion). */
  button: number;
  mods: number;
  /** Position in surface pixels (device pixels). */
  x: number;
  y: number;
  /** A button is held during the motion. */
  held?: boolean;
}

export interface TerminalColors {
  fg: number;
  bg: number;
  cursor: number;
  /** The 16 ANSI colors; the rest of the 256 are the standard cube and grays. */
  palette: number[];
}

export interface TerminalCallbacks {
  /** The terminal's own answers to the program (device attributes, cursor
   * position, colors, modes). */
  reply?(data: Uint8Array): void;
  bell?(): void;
  title?(title: string): void;
  /** A program writes the clipboard (OSC 52). True accepts it. */
  clipboard?(text: string): boolean;
  /** Whether the UI is dark, for CSI ? 996 n. */
  dark?(): boolean;
  /** Synchronized output began or ended. */
  hold?(held: boolean): void;
}

/** Collapses line breaks to spaces so non-bracketed terminal paste never emits
 * carriage returns (\r) that could execute unconfirmed commands. */
export function flattenPasteNewlines(text: string): string {
  return text.replace(/[ \t]*[\r\n]+[ \t]*/g, ' ').trim();
}

/** The 256 colors from 16: the 6x6x6 cube and 24 grays, as xterm has them. */
export function palette256(ansi: number[]): number[] {
  const out = ansi.slice(0, 16);
  const level = (v: number) => (v ? 55 + v * 40 : 0);
  for (let r = 0; r < 6; r++)
    for (let g = 0; g < 6; g++) for (let b = 0; b < 6; b++) out.push((level(r) << 16) | (level(g) << 8) | level(b));
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10;
    out.push((v << 16) | (v << 8) | v);
  }
  return out;
}

export const cursorStyles: CursorStyle[] = ['bar', 'block', 'underline', 'hollow'];

/** GhosttyKey's name for a KeyboardEvent.code ("ArrowUp" → "ARROW_UP"). */
export function keyName(code: string): string {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  if (code === 'OSLeft') return 'META_LEFT';
  if (code === 'OSRight') return 'META_RIGHT';
  return code.replace(/([a-z])([A-Z0-9])/g, '$1_$2').toUpperCase();
}

export interface StyleInfo {
  fg: number;
  bg: number;
  ul: number;
  flags: number;
  fgIndex: number;
}

export interface BitSpec {
  lsb: number;
  width: number;
}

export interface FindMatch {
  y: number;
  from: number;
  to: number;
  current: boolean;
}

/** Bits of a packed 64-bit value held as two 32-bit halves. */
export function bitsOf(lo: number, hi: number, lsb: number, width: number): number {
  let v: number;
  if (lsb >= 32) v = hi >>> (lsb - 32);
  else if (lsb + width <= 32) v = lo >>> lsb;
  else v = (lo >>> lsb) | (hi << (32 - lsb));
  return width >= 32 ? v >>> 0 : v & ((1 << width) - 1);
}

function eqRowId(a: Uint32Array, ai: number, b: Uint32Array, bi: number): boolean {
  const ao = ai * 4;
  const bo = bi * 4;
  return a[ao] === b[bo] && a[ao + 1] === b[bo + 1] && a[ao + 2] === b[bo + 2] && a[ao + 3] === b[bo + 3];
}

/** Detects a vertical shift `delta` between `prevIds` (`prevRows` active rows)
 * and `curIds` (`curRows` active rows, 4 u32s per row). `delta > 0` means
 * content moved DOWN (viewport scrolled up); `delta < 0` means content moved UP
 * (new lines / scroll down). Restricts comparisons strictly to overlap indices
 * where both `oldY = y - delta` is in `[0, prevRows)` and `y` is in `[0, curRows)`,
 * so `overscanBelow` transitions (`rows <-> rows + 1`) are detected as shifts.
 * Returns 0 when unchanged or when no shift covers enough of its overlap region. */
export function detectRowShift(prevIds: Uint32Array, curIds: Uint32Array, prevRows: number, curRows = prevRows): number {
  if (prevRows <= 0 || curRows <= 0) return 0;
  const minRows = Math.min(prevRows, curRows);
  if (minRows <= 1 && prevRows === curRows) return 0;
  if (prevIds.length < prevRows * 4 || curIds.length < curRows * 4) return 0;

  let samePos = 0;
  for (let y = 0; y < minRows; y++) {
    if (eqRowId(curIds, y, prevIds, y)) samePos++;
  }
  if (samePos > 0 && samePos * 2 >= minRows) return 0;

  const maxPos = curRows - 1;
  const maxNeg = prevRows - 1;
  const maxAbs = Math.max(maxPos, maxNeg);
  let bestD = 0;
  let bestMatched = samePos;

  for (let absD = 1; absD <= maxAbs; absD++) {
    if (absD <= maxPos) {
      const yEnd = Math.min(curRows, prevRows + absD);
      const overlap = yEnd - absD;
      if (overlap > 0) {
        let matched = 0;
        for (let y = absD; y < yEnd; y++) {
          if (eqRowId(curIds, y, prevIds, y - absD)) matched++;
        }
        if (matched === overlap && matched > samePos) return absD;
        if (matched >= Math.min(2, overlap) && matched * 2 >= overlap && matched > bestMatched) {
          bestMatched = matched;
          bestD = absD;
        }
      }
    }
    if (absD <= maxNeg) {
      const yEnd = Math.min(curRows, prevRows - absD);
      const overlap = yEnd;
      if (overlap > 0) {
        let matched = 0;
        for (let y = 0; y < yEnd; y++) {
          if (eqRowId(curIds, y, prevIds, y + absD)) matched++;
        }
        if (matched === overlap && matched > samePos) return -absD;
        if (matched >= Math.min(2, overlap) && matched * 2 >= overlap && matched > bestMatched) {
          bestMatched = matched;
          bestD = -absD;
        }
      }
    }
  }
  return bestD;
}
