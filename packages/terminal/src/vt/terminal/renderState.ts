// Render-state reader for libghostty-vt: updates a Frame in place with dirty
// rows, overscan below, colors, cursor, selection diffs, graphemes, Row.Id /
// rowHashes for GPU scroll-blit, and page-serial cached cell styles.

import { OUT_OF_SPACE, SUCCESS, type Vt } from '../runtime';
import {
  F_BLINK,
  F_BOLD,
  F_FAINT,
  F_INVERSE,
  F_INVISIBLE,
  F_ITALIC,
  F_OVERLINE,
  F_STRIKE,
  UNDERLINE_SHIFT,
  WIDE_TAIL,
  activeRows,
  bitsOf,
  cursorStyles,
  detectRowShift,
  newRow,
  type BitSpec,
  type Frame,
  type Row,
  type StyleInfo,
} from './types';

type Fn = (...args: number[]) => number;
type BigFn = (...args: (number | bigint)[]) => number;

interface WrapBitLayout {
  /** Byte offset within the 8-byte GhosttyRow (0 for lo u32, 4 for hi u32). */
  wordOffset: 0 | 4;
  mask: number;
}

const wrapBitCache = new WeakMap<Vt, WrapBitLayout | null>();

/** Discovers the single bit used by `GhosttyRowData.WRAP` once per `Vt` module
 * so hot row reads avoid `BigInt` allocations and `ghostty_row_get` WASM calls. */
function resolveWrapBit(vt: Vt, scratch: number): WrapBitLayout | null {
  if (wrapBitCache.has(vt)) return wrapBitCache.get(vt)!;
  const rowGet64 = vt.fn64('ghostty_row_get');
  const wrapEnum = vt.enumValue('GhosttyRowData', 'WRAP');
  let found = -1;
  for (let b = 0; b < 64; b++) {
    vt.dv().setUint8(scratch, 0);
    if (rowGet64(1n << BigInt(b), wrapEnum, scratch) === SUCCESS && vt.dv().getUint8(scratch) !== 0) {
      if (found >= 0) {
        wrapBitCache.set(vt, null);
        return null;
      }
      found = b;
    }
  }
  const layout: WrapBitLayout | null = found >= 0 ? { wordOffset: found >= 32 ? 4 : 0, mask: (1 << (found & 31)) >>> 0 } : null;
  wrapBitCache.set(vt, layout);
  return layout;
}

function finalizeRowHash(frame: Frame, y: number, h1: number, h2: number, sel: [number, number] | null) {
  const sx = sel ? sel[0] + 1 : 0;
  const ex = sel ? sel[1] + 1 : 0;
  const o = y * 2;
  frame.rowHashes[o] = Math.imul(h1 ^ sx ^ (ex << 16), 0x01000193) >>> 0;
  frame.rowHashes[o + 1] = Math.imul(h2 ^ ((ex * 31) ^ sx), 0x85ebca6b) >>> 0;
}

export class TerminalRenderState {
  private readonly rs: number;
  private readonly iter: number;
  private readonly cells: number;

  /** Page-scoped style cache: cleared only at update() start and when Row.Id page serial changes. */
  private readonly rowStyles = new Map<number, StyleInfo>();
  private lastPageLo = -1;
  private lastPageHi = -1;

  /** Reusable scratch buffers for zero-allocation pure-scroll row rotation and hashing. */
  private rowBaseHashes = new Uint32Array(0);
  private nextRowIds = new Uint32Array(0);
  private linesScratch: Row[] = [];
  private baseHashesScratch = new Uint32Array(0);

  // Hoisted WASM functions.
  private readonly fnUpdate: Fn;
  private readonly fnGet: Fn;
  private readonly fnSet: Fn;
  private readonly fnClean: Fn;
  private readonly fnIterNext: Fn;
  private readonly fnIterNextDirty: Fn;
  private readonly fnRowGet: Fn;
  private readonly fnCellsSelect: Fn;
  private readonly fnCellsGet: Fn;
  private readonly fnTermGet: Fn;
  private readonly fnRowGet64: BigFn;

  // Hoisted enum values.
  private readonly rdDirty: number;
  private readonly rdOverscan: number;
  private readonly rdColors: number;
  private readonly rdColorBg: number;
  private readonly rdColorFg: number;
  private readonly rdColorCursor: number;
  private readonly rdColorCursorHas: number;
  private readonly rdCursor: number;
  private readonly rdRowIter: number;
  private readonly dirtyFalse: number;
  private readonly dirtyFull: number;
  private readonly rrSelection: number;
  private readonly rrRaw: number;
  private readonly rrCells: number;
  private readonly rrCellsRaw: number;
  private readonly rrId: number;
  private readonly rowDataWrap: number;
  private readonly tagCp: number;
  private readonly tagGrapheme: number;
  private readonly tagBgPal: number;
  private readonly cellDataGraphemes: number;
  private readonly cellDataStyle: number;
  private readonly styleColorPal: number;
  private readonly styleColorRgb: number;
  private readonly tdScrollbar: number;
  private readonly tdCursorX: number;
  private readonly tdCursorY: number;

  // Hoisted struct sizes and field offsets.
  private readonly offOverscanAbove: number;
  private readonly offOverscanBelow: number;
  private readonly sizeColors: number;
  private readonly offColorsSize: number;
  private readonly offColorsBg: number;
  private readonly offColorsFg: number;
  private readonly offColorsCursor: number;
  private readonly offColorsCursorHas: number;
  private readonly offColorsPalette: number;
  private readonly sizeCursor: number;
  private readonly offCursorSize: number;
  private readonly offCursorViewportHas: number;
  private readonly offCursorViewportX: number;
  private readonly offCursorViewportY: number;
  private readonly offCursorVisible: number;
  private readonly offCursorBlinking: number;
  private readonly offCursorVisualStyle: number;
  private readonly offCursorWideTail: number;
  private readonly sizeSel: number;
  private readonly offSelSize: number;
  private readonly offSelStart: number;
  private readonly offSelEnd: number;
  private readonly offBufPtr: number;
  private readonly offBufCap: number;
  private readonly offBufLen: number;
  private readonly sizeStyle: number;
  private readonly offStyleFg: number;
  private readonly offStyleBg: number;
  private readonly offStyleUl: number;
  private readonly offStyleFlags: number;
  private readonly offSbTotal: number;
  private readonly offSbOffset: number;
  private readonly offSbLen: number;

  // Pre-specialized GhosttyCell bitfield shifts/masks + fallback BitSpecs.
  private readonly bits: { tag: BitSpec; content: BitSpec; style: BitSpec; wide: BitSpec; link: BitSpec };
  private readonly standardCellLayout: boolean;
  private readonly tagShift: number;
  private readonly tagMask: number;
  private readonly contentShift: number;
  private readonly contentMask: number;
  private readonly styleShiftLo: number;
  private readonly styleShiftHi: number;
  private readonly styleMask: number;
  private readonly wideShift: number;
  private readonly wideMask: number;
  private readonly linkShift: number;
  private readonly linkMask: number;

  // GhosttyStyleFlags layout & wrap bit layout.
  private readonly flagBits: Array<[number, BitSpec]>;
  private readonly ulBits: BitSpec;
  private readonly identityStyleFlags: boolean;
  private readonly wrapLayout: WrapBitLayout | null;

  /** Diagnostic counter incremented each time a GhosttyStyle is fetched across WASM. */
  styleFetches = 0;
  /** Diagnostic counter incremented each time the 256-entry palette is copied & diffed. */
  paletteDiffs = 0;

  constructor(
    private readonly vt: Vt,
    private readonly t: number,
    private readonly scratch: number,
  ) {
    const f = (n: string) => vt.fn(n);
    this.rs = vt.handle((slot) => f('ghostty_render_state_new')(0, slot));
    this.iter = vt.handle((slot) => f('ghostty_render_state_row_iterator_new')(0, slot));
    this.cells = vt.handle((slot) => f('ghostty_render_state_row_cells_new')(0, slot));

    // Hoist WASM functions.
    this.fnUpdate = f('ghostty_render_state_update');
    this.fnGet = f('ghostty_render_state_get');
    this.fnSet = f('ghostty_render_state_set');
    this.fnClean = f('ghostty_render_state_clean');
    this.fnIterNext = f('ghostty_render_state_row_iterator_next');
    this.fnIterNextDirty = f('ghostty_render_state_row_iterator_next_dirty');
    this.fnRowGet = f('ghostty_render_state_row_get');
    this.fnCellsSelect = f('ghostty_render_state_row_cells_select');
    this.fnCellsGet = f('ghostty_render_state_row_cells_get');
    this.fnTermGet = f('ghostty_terminal_get');
    this.fnRowGet64 = vt.fn64('ghostty_row_get');

    // Hoist enum values.
    const RD = (n: string) => vt.enumValue('GhosttyRenderStateData', n);
    this.rdDirty = RD('DIRTY');
    this.rdOverscan = RD('OVERSCAN');
    this.rdColors = RD('COLORS');
    this.rdColorBg = RD('COLOR_BACKGROUND');
    this.rdColorFg = RD('COLOR_FOREGROUND');
    this.rdColorCursor = RD('COLOR_CURSOR');
    this.rdColorCursorHas = RD('COLOR_CURSOR_HAS_VALUE');
    this.rdCursor = RD('CURSOR');
    this.rdRowIter = RD('ROW_ITERATOR');
    this.dirtyFalse = vt.enumValue('GhosttyRenderStateDirty', 'FALSE');
    this.dirtyFull = vt.enumValue('GhosttyRenderStateDirty', 'FULL');

    const RR = (n: string) => vt.enumValue('GhosttyRenderStateRowData', n);
    this.rrSelection = RR('SELECTION');
    this.rrRaw = RR('RAW');
    this.rrCells = RR('CELLS');
    this.rrCellsRaw = RR('CELLS_RAW');
    this.rrId = RR('ID');
    this.rowDataWrap = vt.enumValue('GhosttyRowData', 'WRAP');

    this.tagCp = vt.enumValue('GhosttyCellContentTag', 'CODEPOINT');
    this.tagGrapheme = vt.enumValue('GhosttyCellContentTag', 'CODEPOINT_GRAPHEME');
    this.tagBgPal = vt.enumValue('GhosttyCellContentTag', 'BG_COLOR_PALETTE');
    this.cellDataGraphemes = vt.enumValue('GhosttyRenderStateRowCellsData', 'GRAPHEMES_UTF8');
    this.cellDataStyle = vt.enumValue('GhosttyRenderStateRowCellsData', 'STYLE');
    this.styleColorPal = vt.enumValue('GhosttyStyleColorTag', 'PALETTE');
    this.styleColorRgb = vt.enumValue('GhosttyStyleColorTag', 'RGB');
    this.tdScrollbar = vt.enumValue('GhosttyTerminalData', 'SCROLLBAR');
    this.tdCursorX = vt.enumValue('GhosttyTerminalData', 'CURSOR_X');
    this.tdCursorY = vt.enumValue('GhosttyTerminalData', 'CURSOR_Y');

    // Hoist struct sizes & field offsets.
    this.offOverscanAbove = vt.off('GhosttyRenderStateOverscan', 'above');
    this.offOverscanBelow = vt.off('GhosttyRenderStateOverscan', 'below');

    const C = 'GhosttyRenderStateColors';
    this.sizeColors = vt.size(C);
    this.offColorsSize = vt.off(C, 'size');
    this.offColorsBg = vt.off(C, 'background');
    this.offColorsFg = vt.off(C, 'foreground');
    this.offColorsCursor = vt.off(C, 'cursor');
    this.offColorsCursorHas = vt.off(C, 'cursor_has_value');
    this.offColorsPalette = vt.off(C, 'palette');

    const K = 'GhosttyRenderStateCursor';
    this.sizeCursor = vt.size(K);
    this.offCursorSize = vt.off(K, 'size');
    this.offCursorViewportHas = vt.off(K, 'viewport_has_value');
    this.offCursorViewportX = vt.off(K, 'viewport_x');
    this.offCursorViewportY = vt.off(K, 'viewport_y');
    this.offCursorVisible = vt.off(K, 'visible');
    this.offCursorBlinking = vt.off(K, 'blinking');
    this.offCursorVisualStyle = vt.off(K, 'visual_style');
    this.offCursorWideTail = vt.off(K, 'wide_tail');

    const S = 'GhosttyRenderStateRowSelection';
    this.sizeSel = vt.size(S);
    this.offSelSize = vt.off(S, 'size');
    this.offSelStart = vt.off(S, 'start_x');
    this.offSelEnd = vt.off(S, 'end_x');

    const B = 'GhosttyBuffer';
    this.offBufPtr = vt.off(B, 'ptr');
    this.offBufCap = vt.off(B, 'cap');
    this.offBufLen = vt.off(B, 'len');

    const T = 'GhosttyStyle';
    this.sizeStyle = vt.size(T);
    this.offStyleFg = vt.off(T, 'fg_color');
    this.offStyleBg = vt.off(T, 'bg_color');
    this.offStyleUl = vt.off(T, 'underline_color');
    this.offStyleFlags = vt.off(T, 'flags');

    const SB = 'GhosttyTerminalScrollbar';
    this.offSbTotal = vt.off(SB, 'total');
    this.offSbOffset = vt.off(SB, 'offset');
    this.offSbLen = vt.off(SB, 'len');

    // Cell bitfield extraction layout.
    const tag = vt.bits('GhosttyCell', 'content_tag');
    const content = vt.bits('GhosttyCell', 'content');
    const style = vt.bits('GhosttyCell', 'style_id');
    const wide = vt.bits('GhosttyCell', 'wide');
    const link = vt.bits('GhosttyCell', 'hyperlink');
    this.bits = { tag, content, style, wide, link };
    this.standardCellLayout =
      tag.lsb + tag.width <= 32 &&
      content.lsb + content.width <= 32 &&
      style.lsb < 32 &&
      style.lsb + style.width > 32 &&
      wide.lsb >= 32 &&
      link.lsb >= 32;
    this.tagShift = tag.lsb;
    this.tagMask = (1 << tag.width) - 1;
    this.contentShift = content.lsb;
    this.contentMask = (1 << content.width) - 1;
    this.styleShiftLo = style.lsb;
    this.styleShiftHi = 32 - style.lsb;
    this.styleMask = (1 << style.width) - 1;
    this.wideShift = wide.lsb - 32;
    this.wideMask = (1 << wide.width) - 1;
    this.linkShift = link.lsb - 32;
    this.linkMask = (1 << link.width) - 1;

    const fb = (name: string) => vt.bits('GhosttyStyleFlags', name);
    this.flagBits = [
      [F_BOLD, fb('bold')],
      [F_ITALIC, fb('italic')],
      [F_FAINT, fb('faint')],
      [F_BLINK, fb('blink')],
      [F_INVERSE, fb('inverse')],
      [F_INVISIBLE, fb('invisible')],
      [F_STRIKE, fb('strikethrough')],
      [F_OVERLINE, fb('overline')],
    ];
    this.ulBits = fb('underline');
    this.identityStyleFlags =
      this.flagBits.every(([bit, at]) => at.width === 1 && 1 << at.lsb === bit) &&
      this.ulBits.lsb === UNDERLINE_SHIFT &&
      this.ulBits.width === 3;
    this.wrapLayout = resolveWrapBit(vt, scratch);

    // Enable 1-row below overscan for zero-WASM sub-pixel smooth scrolling.
    const optOverscan = vt.enumValue('GhosttyRenderStateOption', 'OVERSCAN');
    const dv = vt.dv();
    dv.setUint16(scratch + this.offOverscanAbove, 0, true);
    dv.setUint16(scratch + this.offOverscanBelow, 1, true);
    this.fnSet(this.rs, optOverscan, scratch);
  }

  dispose() {
    this.vt.fn('ghostty_render_state_row_cells_free')(this.cells);
    this.vt.fn('ghostty_render_state_row_iterator_free')(this.iter);
    this.vt.fn('ghostty_render_state_free')(this.rs);
  }

  /** Brings a frame up to date: dirty rows, overscan below, cursor, and colors. */
  update(frame: Frame, cols: number, rows: number, boldIsBright: boolean, full: boolean, contentWritten = true): boolean {
    const vt = this.vt;
    const p = this.scratch;
    this.fnUpdate(this.rs, this.t);

    this.fnGet(this.rs, this.rdDirty, p);
    const dirty = vt.dv().getInt32(p, true);
    this.fnGet(this.rs, this.rdOverscan, p);
    const below: 0 | 1 = vt.dv().getUint16(p + this.offOverscanBelow, true) ? 1 : 0;
    const capRows = rows + 1;
    const prevBelow = frame.overscanBelow;
    const prevActive = activeRows(frame);
    const totalRows = rows + below;

    if (
      frame.cols !== cols ||
      frame.rows !== rows ||
      frame.lines.length !== capRows ||
      frame.rowIds.length !== capRows * 4 ||
      frame.rowHashes.length !== capRows * 2
    ) {
      const sameCols = frame.cols === cols && frame.lines.length > 0;
      frame.cols = cols;
      frame.rows = rows;
      frame.overscanBelow = below;
      if (sameCols) {
        while (frame.lines.length < capRows) frame.lines.push(newRow(cols));
        if (frame.lines.length > capRows) frame.lines.length = capRows;
      } else {
        frame.lines = Array.from({ length: capRows }, () => newRow(cols));
      }
      frame.rowIds = new Uint32Array(capRows * 4);
      frame.rowHashes = new Uint32Array(capRows * 2);
      frame.hasRowIds = false;
      frame.dirty.clear();
      full = true;
    }

    if (this.rowBaseHashes.length !== capRows * 2) {
      this.rowBaseHashes = new Uint32Array(capRows * 2);
    }

    const overscanChanged = !full && prevBelow !== below;
    const belowFlippedOn = overscanChanged && below === 1;
    frame.overscanBelow = below;

    // Colors: always check cheap default fg/bg/cursor (OSC 10/11/12 may not set
    // DIRTY), but skip the 256-entry palette copy+diff unless FULL or uninitialized.
    const colors = frame.colors;
    const needPalette = full || dirty === this.dirtyFull || colors.palette.length !== 256;
    let bg: number;
    let fg: number;
    let cursor: number;
    let paletteChanged = false;
    let pal = colors.palette;
    if (needPalette) {
      this.paletteDiffs++;
      vt.u8().fill(0, p, p + this.sizeColors);
      vt.dv().setUint32(p + this.offColorsSize, this.sizeColors, true);
      this.fnGet(this.rs, this.rdColors, p);
      const u = vt.u8();
      bg = (u[p + this.offColorsBg] << 16) | (u[p + this.offColorsBg + 1] << 8) | u[p + this.offColorsBg + 2];
      fg = (u[p + this.offColorsFg] << 16) | (u[p + this.offColorsFg + 1] << 8) | u[p + this.offColorsFg + 2];
      cursor = u[p + this.offColorsCursorHas]
        ? (u[p + this.offColorsCursor] << 16) | (u[p + this.offColorsCursor + 1] << 8) | u[p + this.offColorsCursor + 2]
        : -1;
      const palOff = p + this.offColorsPalette;
      if (pal.length !== 256) {
        pal = new Array<number>(256);
        paletteChanged = true;
      }
      for (let i = 0; i < 256; i++) {
        const q = palOff + i * 3;
        const v = (u[q] << 16) | (u[q + 1] << 8) | u[q + 2];
        if (pal[i] !== v) {
          pal[i] = v;
          paletteChanged = true;
        }
      }
    } else {
      this.fnGet(this.rs, this.rdColorBg, p);
      this.fnGet(this.rs, this.rdColorFg, p + 4);
      this.fnGet(this.rs, this.rdColorCursorHas, p + 8);
      const u = vt.u8();
      bg = (u[p] << 16) | (u[p + 1] << 8) | u[p + 2];
      fg = (u[p + 4] << 16) | (u[p + 5] << 8) | u[p + 6];
      if (u[p + 8]) {
        this.fnGet(this.rs, this.rdColorCursor, p + 12);
        const u2 = vt.u8();
        cursor = (u2[p + 12] << 16) | (u2[p + 13] << 8) | u2[p + 14];
      } else {
        cursor = -1;
      }
    }

    let changed = full || overscanChanged || dirty !== this.dirtyFalse;
    if (paletteChanged || colors.fg !== fg || colors.bg !== bg || colors.cursor !== cursor) {
      colors.fg = fg;
      colors.bg = bg;
      colors.cursor = cursor;
      colors.palette = pal;
      full = true;
      changed = true;
    }

    // Cursor (updated in place; handles active cursor falling onto overscan.below).
    vt.u8().fill(0, p, p + this.sizeCursor);
    vt.dv().setUint32(p + this.offCursorSize, this.sizeCursor, true);
    this.fnGet(this.rs, this.rdCursor, p);
    const d = vt.dv();
    const inView = d.getUint8(p + this.offCursorViewportHas) !== 0;
    const rawVis = d.getUint8(p + this.offCursorVisible) !== 0;
    const nBlink = d.getUint8(p + this.offCursorBlinking) !== 0;
    const nStyle = cursorStyles[d.getInt32(p + this.offCursorVisualStyle, true)] ?? 'block';
    let nx = inView ? d.getUint16(p + this.offCursorViewportX, true) : 0;
    let ny = inView ? d.getUint16(p + this.offCursorViewportY, true) : 0;
    let nVis = inView && rawVis;
    let nWideTail = inView && d.getUint8(p + this.offCursorWideTail) !== 0;
    let cursorOnOverscan = false;

    const c = frame.cursor;
    const prevWideTail = c.wideTail;
    if (!inView && below === 1 && rawVis) {
      if (this.fnTermGet(this.t, this.tdScrollbar, p) === SUCCESS) {
        const d2 = vt.dv();
        const sbTotal = d2.getUint32(p + this.offSbTotal, true) + d2.getUint32(p + this.offSbTotal + 4, true) * 0x100000000;
        const sbOffset = d2.getUint32(p + this.offSbOffset, true) + d2.getUint32(p + this.offSbOffset + 4, true) * 0x100000000;
        const sbLen = d2.getUint32(p + this.offSbLen, true) + d2.getUint32(p + this.offSbLen + 4, true) * 0x100000000;
        if (this.fnTermGet(this.t, this.tdCursorY, p + 32) === SUCCESS && this.fnTermGet(this.t, this.tdCursorX, p + 36) === SUCCESS) {
          const d3 = vt.dv();
          const cy = d3.getUint16(p + 32, true);
          const cx = d3.getUint16(p + 36, true);
          if (sbTotal - sbLen + cy === sbOffset + rows) {
            nx = cx;
            ny = rows;
            nVis = true;
            // Preserve prior wideTail on idle frames while cursor stays at the
            // same overscan cell; recomputed from frame.lines[rows] when changed.
            nWideTail = c.y === rows && c.x === cx && c.visible ? prevWideTail : false;
            cursorOnOverscan = true;
          }
        }
      }
    }

    if (c.x !== nx || c.y !== ny || c.visible !== nVis || c.blinking !== nBlink || c.style !== nStyle || c.wideTail !== nWideTail) {
      if (c.y >= 0 && c.y < totalRows) frame.dirty.add(c.y);
      if (ny >= 0 && ny < totalRows) frame.dirty.add(ny);
      c.x = nx;
      c.y = ny;
      c.visible = nVis;
      c.blinking = nBlink;
      c.style = nStyle;
      c.wideTail = nWideTail;
      changed = true;
    }

    if (!changed) return false;

    // Reset page-scoped style cache once per update() (never retain across frames
    // because a page's refcounted StyleSet can reuse style IDs between frames).
    this.rowStyles.clear();
    this.lastPageLo = -1;
    this.lastPageHi = -1;

    const slot = this.scratch + 64;
    const ypos = this.scratch + 72;
    const idBase = this.scratch + 128;

    if (!full && dirty !== this.dirtyFull) {
      // Partial frame: only dirty rows.
      vt.dv().setUint32(slot, this.iter, true);
      this.fnGet(this.rs, this.rdRowIter, slot);
      let readOverscan = false;
      while (this.fnIterNextDirty(this.iter, ypos)) {
        const y = vt.dv().getUint16(ypos, true);
        if (y >= totalRows) continue;
        if (y === rows) readOverscan = true;
        this.readRowIdAndPage(frame.rowIds, y, idBase);
        this.readRow(frame, y, frame.lines[y], frame.colors.palette, boldIsBright);
        frame.dirty.add(y);
      }
      // When overscanBelow transitions 0 -> 1 on a non-FULL frame, guarantee
      // the newly active overscan row is read from WASM and marked dirty.
      if (belowFlippedOn && !readOverscan) {
        vt.dv().setUint32(slot, this.iter, true);
        this.fnGet(this.rs, this.rdRowIter, slot);
        let y = 0;
        while (this.fnIterNext(this.iter)) {
          if (y === rows) {
            this.readRowIdAndPage(frame.rowIds, rows, idBase);
            this.readRow(frame, rows, frame.lines[rows], frame.colors.palette, boldIsBright);
            frame.dirty.add(rows);
            break;
          }
          y++;
        }
      }
    } else if (!full && !contentWritten && frame.hasRowIds && frame.rowIds.length === capRows * 4) {
      // Pure viewport scroll (no PTY writes): probe Row.Ids first so unchanged
      // overlap rows can rotate in place without unpacking cells from WASM.
      if (this.nextRowIds.length !== capRows * 4) this.nextRowIds = new Uint32Array(capRows * 4);
      vt.dv().setUint32(slot, this.iter, true);
      this.fnGet(this.rs, this.rdRowIter, slot);
      let rIdx = 0;
      while (this.fnIterNext(this.iter)) {
        if (rIdx < totalRows) {
          this.readRowId(this.nextRowIds, rIdx, idBase);
        }
        rIdx++;
      }
      const delta = rIdx >= totalRows ? detectRowShift(frame.rowIds, this.nextRowIds, prevActive, totalRows) : 0;
      if (delta !== 0) {
        this.rotateFrameRows(frame, capRows, delta);
        vt.dv().setUint32(slot, this.iter, true);
        this.fnGet(this.rs, this.rdRowIter, slot);
        let y = 0;
        while (this.fnIterNext(this.iter)) {
          if (y < totalRows) {
            const oldY = y - delta;
            const prevOff = oldY * 4;
            const curOff = y * 4;
            const canReuse =
              oldY >= 0 &&
              oldY < prevActive &&
              frame.rowIds[prevOff] === this.nextRowIds[curOff] &&
              frame.rowIds[prevOff + 1] === this.nextRowIds[curOff + 1] &&
              frame.rowIds[prevOff + 2] === this.nextRowIds[curOff + 2] &&
              frame.rowIds[prevOff + 3] === this.nextRowIds[curOff + 3];
            if (!canReuse) {
              this.syncPageSerial(this.nextRowIds, y);
              this.readRow(frame, y, frame.lines[y], frame.colors.palette, boldIsBright);
            } else {
              this.readRowSelection(frame.lines[y], idBase);
              const o = y * 2;
              finalizeRowHash(frame, y, this.rowBaseHashes[o], this.rowBaseHashes[o + 1], frame.lines[y].sel);
            }
            frame.dirty.add(y);
          }
          y++;
        }
        frame.rowIds.set(this.nextRowIds.subarray(0, totalRows * 4));
      } else {
        this.readAllRows(frame, totalRows, boldIsBright, slot, idBase);
      }
    } else {
      this.readAllRows(frame, totalRows, boldIsBright, slot, idBase);
    }

    // Zero inactive overscan slot metadata when overscanBelow is 0 so stale
    // Row.Ids / hashes can never false-match on a later frame.
    if (below === 0) {
      const idOff = rows * 4;
      frame.rowIds[idOff] = 0;
      frame.rowIds[idOff + 1] = 0;
      frame.rowIds[idOff + 2] = 0;
      frame.rowIds[idOff + 3] = 0;
      const hOff = rows * 2;
      frame.rowHashes[hOff] = 0;
      frame.rowHashes[hOff + 1] = 0;
      this.rowBaseHashes[hOff] = 0;
      this.rowBaseHashes[hOff + 1] = 0;
      frame.dirty.delete(rows);
    }

    if (cursorOnOverscan && rows < totalRows) {
      const wt = frame.lines[rows].wide[nx] === WIDE_TAIL;
      if (frame.cursor.wideTail !== wt) {
        frame.cursor.wideTail = wt;
        frame.dirty.add(rows);
      }
    }

    this.fnClean(this.rs);
    return true;
  }

  /** Diffs ONLY selection bounds per row (including overscan row) so selection drags mark only affected rows dirty. */
  updateSelectionOnly(frame: Frame): boolean {
    const vt = this.vt;
    this.fnUpdate(this.rs, this.t);
    const slot = this.scratch + 64;
    vt.dv().setUint32(slot, this.iter, true);
    this.fnGet(this.rs, this.rdRowIter, slot);
    const base = this.scratch + 128;
    const totalRows = activeRows(frame);
    let changed = false;
    let y = 0;
    while (this.fnIterNext(this.iter)) {
      if (y < totalRows) {
        const row = frame.lines[y];
        if (this.readRowSelection(row, base)) {
          frame.dirty.add(y);
          if (this.rowBaseHashes.length >= totalRows * 2 && frame.rowHashes.length >= totalRows * 2) {
            const o = y * 2;
            finalizeRowHash(frame, y, this.rowBaseHashes[o], this.rowBaseHashes[o + 1], row.sel);
          }
          changed = true;
        }
      }
      y++;
    }
    this.fnClean(this.rs);
    return changed;
  }

  private readAllRows(frame: Frame, totalRows: number, boldIsBright: boolean, slot: number, idBase: number) {
    this.vt.dv().setUint32(slot, this.iter, true);
    this.fnGet(this.rs, this.rdRowIter, slot);
    let y = 0;
    while (this.fnIterNext(this.iter)) {
      if (y < totalRows) {
        this.readRowIdAndPage(frame.rowIds, y, idBase);
        this.readRow(frame, y, frame.lines[y], frame.colors.palette, boldIsBright);
        frame.dirty.add(y);
      }
      y++;
    }
    frame.hasRowIds = y >= totalRows;
  }

  private rotateFrameRows(frame: Frame, totalRows: number, delta: number) {
    if (this.linesScratch.length < totalRows) this.linesScratch.length = totalRows;
    if (this.baseHashesScratch.length < totalRows * 2) this.baseHashesScratch = new Uint32Array(totalRows * 2);
    const ls = this.linesScratch;
    const hs = this.baseHashesScratch;
    const bh = this.rowBaseHashes;
    for (let y = 0; y < totalRows; y++) {
      const src = (y - delta + totalRows) % totalRows;
      ls[y] = frame.lines[src];
      hs[y * 2] = bh[src * 2];
      hs[y * 2 + 1] = bh[src * 2 + 1];
    }
    for (let y = 0; y < totalRows; y++) {
      frame.lines[y] = ls[y];
      bh[y * 2] = hs[y * 2];
      bh[y * 2 + 1] = hs[y * 2 + 1];
    }
  }

  private readRowId(dest: Uint32Array, y: number, base: number) {
    const o = y * 4;
    if (this.fnRowGet(this.iter, this.rrId, base) === SUCCESS) {
      const d = this.vt.dv();
      dest[o] = d.getUint32(base, true);
      dest[o + 1] = d.getUint32(base + 4, true);
      dest[o + 2] = d.getUint32(base + 8, true);
      dest[o + 3] = d.getUint32(base + 12, true);
    } else {
      dest[o] = dest[o + 1] = dest[o + 2] = dest[o + 3] = 0;
    }
  }

  private syncPageSerial(rowIds: Uint32Array, y: number) {
    const o = y * 4;
    const pLo = rowIds[o];
    const pHi = rowIds[o + 1];
    if (pLo !== this.lastPageLo || pHi !== this.lastPageHi) {
      this.rowStyles.clear();
      this.lastPageLo = pLo;
      this.lastPageHi = pHi;
    }
  }

  private readRowIdAndPage(dest: Uint32Array, y: number, base: number) {
    this.readRowId(dest, y, base);
    this.syncPageSerial(dest, y);
  }

  /** Reads selection for the current iterator row; returns true if `row.sel` changed. */
  private readRowSelection(row: Row, base: number): boolean {
    const vt = this.vt;
    vt.u8().fill(0, base, base + this.sizeSel);
    vt.dv().setUint32(base + this.offSelSize, this.sizeSel, true);
    if (this.fnRowGet(this.iter, this.rrSelection, base) === SUCCESS) {
      const d = vt.dv();
      const sx = d.getUint16(base + this.offSelStart, true);
      const ex = d.getUint16(base + this.offSelEnd, true);
      if (!row.sel) {
        row.sel = [sx, ex];
        return true;
      }
      if (row.sel[0] !== sx || row.sel[1] !== ex) {
        row.sel[0] = sx;
        row.sel[1] = ex;
        return true;
      }
      return false;
    }
    if (row.sel !== null) {
      row.sel = null;
      return true;
    }
    return false;
  }

  private readRow(frame: Frame, y: number, row: Row, pal: number[], boldIsBright: boolean) {
    const vt = this.vt;
    const base = this.scratch + 128;
    // Selection.
    this.readRowSelection(row, base);
    // Soft wrap (zero-BigInt via cached GhosttyRow bit layout when available).
    row.wrap = false;
    if (this.fnRowGet(this.iter, this.rrRaw, base) === SUCCESS) {
      if (this.wrapLayout) {
        row.wrap = (vt.dv().getUint32(base + this.wrapLayout.wordOffset, true) & this.wrapLayout.mask) !== 0;
      } else {
        const raw = vt.dv().getBigUint64(base, true);
        if (this.fnRowGet64(raw, this.rowDataWrap, base + 8) === SUCCESS) row.wrap = vt.dv().getUint8(base + 8) !== 0;
      }
    }
    // Cells.
    if (this.fnRowGet(this.iter, this.rrCellsRaw, base) !== SUCCESS) return;
    const d0 = vt.dv();
    const ptr = d0.getUint32(base, true);
    const len = Math.min(d0.getUint32(base + 4, true), row.codes.length);
    const cellsSlot = base + 16;
    d0.setUint32(cellsSlot, this.cells, true);
    let cellsReady = false;
    const styles = this.rowStyles;
    const tagCp = this.tagCp;
    const tagGrapheme = this.tagGrapheme;
    const tagBgPal = this.tagBgPal;
    const select = (col: number) => {
      if (!cellsReady) {
        this.fnRowGet(this.iter, this.rrCells, cellsSlot);
        cellsReady = true;
      }
      this.fnCellsSelect(this.cells, col);
    };

    const codes = row.codes;
    const texts = row.text;
    const wides = row.wide;
    const fgs = row.fg;
    const bgs = row.bg;
    const uls = row.ul;
    const flagArr = row.flags;
    const links = row.link;

    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    let u32 = vt.u32();
    const baseIdx = ptr >>> 2;

    if (this.standardCellLayout) {
      const tagShift = this.tagShift;
      const tagMask = this.tagMask;
      const contentShift = this.contentShift;
      const contentMask = this.contentMask;
      const styleShiftLo = this.styleShiftLo;
      const styleShiftHi = this.styleShiftHi;
      const styleMask = this.styleMask;
      const wideShift = this.wideShift;
      const wideMask = this.wideMask;
      const linkShift = this.linkShift;
      const linkMask = this.linkMask;

      for (let i = 0; i < len; i++) {
        const idx = baseIdx + (i << 1);
        const lo = u32[idx];
        const hi = u32[idx + 1];
        const tag = (lo >>> tagShift) & tagMask;
        const content = (lo >>> contentShift) & contentMask;
        const styleId = ((lo >>> styleShiftLo) | (hi << styleShiftHi)) & styleMask;
        const wide = (hi >>> wideShift) & wideMask;
        const link = (hi >>> linkShift) & linkMask;
        wides[i] = wide;
        links[i] = link;
        texts[i] = undefined;
        let code = 0;
        let grapheme: string | undefined;
        if (tag === tagCp || tag === tagGrapheme) {
          code = content & 0x1fffff;
          if (tag === tagGrapheme) {
            select(i);
            grapheme = this.graphemes();
            texts[i] = grapheme;
            u32 = vt.u32();
          }
        }
        codes[i] = code;
        let st: StyleInfo | undefined;
        if (styleId) {
          st = styles.get(styleId);
          if (!st) {
            select(i);
            st = this.style(pal);
            styles.set(styleId, st);
            u32 = vt.u32();
          }
        }
        let fg = st ? st.fg : -1;
        const fl = st ? st.flags : 0;
        if (st && boldIsBright && fl & F_BOLD && st.fgIndex >= 0 && st.fgIndex < 8) fg = pal[st.fgIndex + 8];
        const ul = st ? st.ul : -1;
        let bg: number;
        if (tag === tagBgPal) bg = pal[content & 0xff];
        else if (tag !== tagCp && tag !== tagGrapheme)
          bg = ((content & 0xff) << 16) | (((content >> 8) & 0xff) << 8) | ((content >> 16) & 0xff);
        else bg = st ? st.bg : -1;
        fgs[i] = fg;
        uls[i] = ul;
        flagArr[i] = fl;
        bgs[i] = bg;
        h1 = Math.imul(h1 ^ code ^ (fl << 16) ^ (wide << 28) ^ (link << 30), 0x01000193);
        h2 = Math.imul(h2 ^ fg, 0x85ebca6b);
        h2 = Math.imul(h2 ^ bg, 0x01000193);
        h2 = Math.imul(h2 ^ ul, 0x27d4eb2d);
        if (grapheme !== undefined) {
          for (let j = 0; j < grapheme.length; j++) h1 = Math.imul(h1 ^ grapheme.charCodeAt(j), 0x01000193);
        }
      }
    } else {
      const b = this.bits;
      for (let i = 0; i < len; i++) {
        const idx = baseIdx + (i << 1);
        const lo = u32[idx];
        const hi = u32[idx + 1];
        const tag = bitsOf(lo, hi, b.tag.lsb, b.tag.width);
        const content = bitsOf(lo, hi, b.content.lsb, b.content.width);
        const styleId = bitsOf(lo, hi, b.style.lsb, b.style.width);
        const wide = bitsOf(lo, hi, b.wide.lsb, b.wide.width);
        const link = bitsOf(lo, hi, b.link.lsb, b.link.width);
        wides[i] = wide;
        links[i] = link;
        texts[i] = undefined;
        let code = 0;
        let grapheme: string | undefined;
        if (tag === tagCp || tag === tagGrapheme) {
          code = content & 0x1fffff;
          if (tag === tagGrapheme) {
            select(i);
            grapheme = this.graphemes();
            texts[i] = grapheme;
            u32 = vt.u32();
          }
        }
        codes[i] = code;
        let st: StyleInfo | undefined;
        if (styleId) {
          st = styles.get(styleId);
          if (!st) {
            select(i);
            st = this.style(pal);
            styles.set(styleId, st);
            u32 = vt.u32();
          }
        }
        let fg = st ? st.fg : -1;
        const fl = st ? st.flags : 0;
        if (st && boldIsBright && fl & F_BOLD && st.fgIndex >= 0 && st.fgIndex < 8) fg = pal[st.fgIndex + 8];
        const ul = st ? st.ul : -1;
        let bg: number;
        if (tag === tagBgPal) bg = pal[content & 0xff];
        else if (tag !== tagCp && tag !== tagGrapheme)
          bg = ((content & 0xff) << 16) | (((content >> 8) & 0xff) << 8) | ((content >> 16) & 0xff);
        else bg = st ? st.bg : -1;
        fgs[i] = fg;
        uls[i] = ul;
        flagArr[i] = fl;
        bgs[i] = bg;
        h1 = Math.imul(h1 ^ code ^ (fl << 16) ^ (wide << 28) ^ (link << 30), 0x01000193);
        h2 = Math.imul(h2 ^ fg, 0x85ebca6b);
        h2 = Math.imul(h2 ^ bg, 0x01000193);
        h2 = Math.imul(h2 ^ ul, 0x27d4eb2d);
        if (grapheme !== undefined) {
          for (let j = 0; j < grapheme.length; j++) h1 = Math.imul(h1 ^ grapheme.charCodeAt(j), 0x01000193);
        }
      }
    }

    for (let i = len; i < codes.length; i++) {
      codes[i] = 0;
      texts[i] = undefined;
      wides[i] = 0;
      fgs[i] = bgs[i] = uls[i] = -1;
      flagArr[i] = 0;
      links[i] = 0;
    }

    const ho = y * 2;
    this.rowBaseHashes[ho] = h1 >>> 0;
    this.rowBaseHashes[ho + 1] = h2 >>> 0;
    finalizeRowHash(frame, y, h1 >>> 0, h2 >>> 0, row.sel);
  }

  /** The grapheme cluster of the selected cell, or undefined if unreadable. */
  private graphemes(): string | undefined {
    const vt = this.vt;
    const buf = this.scratch + 1024;
    const data = buf + 16;
    const cap = 256;
    const d = vt.dv();
    d.setUint32(buf + this.offBufPtr, data, true);
    d.setUint32(buf + this.offBufCap, cap, true);
    d.setUint32(buf + this.offBufLen, 0, true);
    let r = this.fnCellsGet(this.cells, this.cellDataGraphemes, buf);
    if (r === OUT_OF_SPACE) {
      const need = vt.dv().getUint32(buf + this.offBufLen, true);
      if (need === 0 || need > 64 * 1024) return undefined;
      const big = vt.alloc(need);
      try {
        const d2 = vt.dv();
        d2.setUint32(buf + this.offBufPtr, big, true);
        d2.setUint32(buf + this.offBufCap, need, true);
        d2.setUint32(buf + this.offBufLen, 0, true);
        r = this.fnCellsGet(this.cells, this.cellDataGraphemes, buf);
        if (r !== SUCCESS) return undefined;
        return vt.decode(big, vt.dv().getUint32(buf + this.offBufLen, true));
      } finally {
        vt.free(big, need);
      }
    }
    if (r !== SUCCESS) return undefined;
    return vt.decode(data, vt.dv().getUint32(buf + this.offBufLen, true));
  }

  /** The selected cell's style, its colors resolved through the palette. */
  private style(pal: number[]): StyleInfo {
    this.styleFetches++;
    const vt = this.vt;
    const p = this.scratch + 1536;
    vt.u8().fill(0, p, p + this.sizeStyle);
    this.fnCellsGet(this.cells, this.cellDataStyle, p);
    const d = vt.dv();
    const tagPal = this.styleColorPal;
    const tagRgb = this.styleColorRgb;
    const resolveColor = (q: number): number => {
      const tag = d.getUint8(q);
      if (tag === tagPal) return pal[d.getUint8(q + 1)];
      if (tag === tagRgb) return (d.getUint8(q + 1) << 16) | (d.getUint8(q + 2) << 8) | d.getUint8(q + 3);
      return -1;
    };
    const fgQ = p + this.offStyleFg;
    const fgTag = d.getUint8(fgQ);
    let fg = -1;
    let fgIndex = -1;
    if (fgTag === tagPal) {
      fgIndex = d.getUint8(fgQ + 1);
      fg = pal[fgIndex];
    } else if (fgTag === tagRgb) {
      fg = (d.getUint8(fgQ + 1) << 16) | (d.getUint8(fgQ + 2) << 8) | d.getUint8(fgQ + 3);
    }
    const raw = d.getUint16(p + this.offStyleFlags, true);
    let flags: number;
    if (this.identityStyleFlags) {
      flags = raw & 0x7ff;
    } else {
      flags = 0;
      for (const [bit, at] of this.flagBits) if (bitsOf(raw, 0, at.lsb, at.width)) flags |= bit;
      flags |= bitsOf(raw, 0, this.ulBits.lsb, this.ulBits.width) << UNDERLINE_SHIFT;
    }
    return { fg, fgIndex, bg: resolveColor(p + this.offStyleBg), ul: resolveColor(p + this.offStyleUl), flags };
  }
}
