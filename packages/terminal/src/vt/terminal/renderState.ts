// Render-state reader for libghostty-vt: updates a Frame in place with dirty
// rows, colors, cursor, selection diffs, graphemes, and resolved cell styles.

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
  bitsOf,
  cursorStyles,
  newRow,
  type BitSpec,
  type Frame,
  type Row,
  type StyleInfo,
} from './types';

export class TerminalRenderState {
  private readonly rs: number;
  private readonly iter: number;
  private readonly cells: number;
  /** Reused per-row style cache to avoid per-row Map allocations. */
  private readonly rowStyles = new Map<number, StyleInfo>();
  private readonly bits: Record<string, BitSpec>;
  private readonly flagBits: Array<[number, BitSpec]>;
  private readonly ulBits: BitSpec;

  constructor(
    private readonly vt: Vt,
    private readonly t: number,
    private readonly scratch: number,
  ) {
    const f = (n: string) => vt.fn(n);
    this.rs = vt.handle((slot) => f('ghostty_render_state_new')(0, slot));
    this.iter = vt.handle((slot) => f('ghostty_render_state_row_iterator_new')(0, slot));
    this.cells = vt.handle((slot) => f('ghostty_render_state_row_cells_new')(0, slot));
    this.bits = {
      tag: vt.bits('GhosttyCell', 'content_tag'),
      content: vt.bits('GhosttyCell', 'content'),
      style: vt.bits('GhosttyCell', 'style_id'),
      wide: vt.bits('GhosttyCell', 'wide'),
      link: vt.bits('GhosttyCell', 'hyperlink'),
    };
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
  }

  dispose() {
    this.vt.fn('ghostty_render_state_row_cells_free')(this.cells);
    this.vt.fn('ghostty_render_state_row_iterator_free')(this.iter);
    this.vt.fn('ghostty_render_state_free')(this.rs);
  }

  /** Brings a frame up to date: dirty rows, cursor, and colors. */
  update(frame: Frame, cols: number, rows: number, boldIsBright: boolean, full: boolean): boolean {
    const vt = this.vt;
    const x = (n: string) => vt.fn(n);
    x('ghostty_render_state_update')(this.rs, this.t);
    const p = this.scratch;
    const dv = () => vt.dv();
    const RD = (n: string) => vt.enumValue('GhosttyRenderStateData', n);
    x('ghostty_render_state_get')(this.rs, RD('DIRTY'), p);
    const dirty = dv().getInt32(p, true);
    let changed = full || dirty !== vt.enumValue('GhosttyRenderStateDirty', 'FALSE');
    if (frame.cols !== cols || frame.rows !== rows) {
      frame.cols = cols;
      frame.rows = rows;
      frame.lines = Array.from({ length: rows }, () => newRow(cols));
      frame.dirty.clear();
      full = true;
      changed = true;
    }
    // Colors.
    const C = 'GhosttyRenderStateColors';
    vt.u8().fill(0, p, p + vt.size(C));
    dv().setUint32(p + vt.off(C, 'size'), vt.size(C), true);
    x('ghostty_render_state_get')(this.rs, RD('COLORS'), p);
    const rgbAt = (q: number) => {
      const u = vt.u8();
      return (u[q] << 16) | (u[q + 1] << 8) | u[q + 2];
    };
    const colors = frame.colors;
    const bg = rgbAt(p + vt.off(C, 'background'));
    const fg = rgbAt(p + vt.off(C, 'foreground'));
    const cursor = dv().getUint8(p + vt.off(C, 'cursor_has_value')) ? rgbAt(p + vt.off(C, 'cursor')) : -1;
    const palOff = p + vt.off(C, 'palette');
    let paletteChanged = colors.palette.length !== 256;
    const pal = colors.palette.length === 256 ? colors.palette : new Array<number>(256);
    for (let i = 0; i < 256; i++) {
      const v = rgbAt(palOff + i * 3);
      if (pal[i] !== v) {
        pal[i] = v;
        paletteChanged = true;
      }
    }
    if (paletteChanged || colors.fg !== fg || colors.bg !== bg || colors.cursor !== cursor) {
      colors.fg = fg;
      colors.bg = bg;
      colors.cursor = cursor;
      colors.palette = pal;
      full = true;
      changed = true;
    }
    // Cursor (update in place to avoid per-frame object allocation).
    const K = 'GhosttyRenderStateCursor';
    vt.u8().fill(0, p, p + vt.size(K));
    dv().setUint32(p + vt.off(K, 'size'), vt.size(K), true);
    x('ghostty_render_state_get')(this.rs, RD('CURSOR'), p);
    const d = dv();
    const inView = d.getUint8(p + vt.off(K, 'viewport_has_value')) !== 0;
    const nx = inView ? d.getUint16(p + vt.off(K, 'viewport_x'), true) : 0;
    const ny = inView ? d.getUint16(p + vt.off(K, 'viewport_y'), true) : 0;
    const nVis = inView && d.getUint8(p + vt.off(K, 'visible')) !== 0;
    const nBlink = d.getUint8(p + vt.off(K, 'blinking')) !== 0;
    const nStyle = cursorStyles[d.getInt32(p + vt.off(K, 'visual_style'), true)] ?? 'block';
    const nWideTail = inView && d.getUint8(p + vt.off(K, 'wide_tail')) !== 0;
    const c = frame.cursor;
    if (c.x !== nx || c.y !== ny || c.visible !== nVis || c.blinking !== nBlink || c.style !== nStyle || c.wideTail !== nWideTail) {
      if (c.y < frame.rows) frame.dirty.add(c.y);
      if (ny < frame.rows) frame.dirty.add(ny);
      c.x = nx;
      c.y = ny;
      c.visible = nVis;
      c.blinking = nBlink;
      c.style = nStyle;
      c.wideTail = nWideTail;
      changed = true;
    }
    if (!changed) return false;
    // Rows.
    const slot = this.scratch + 64;
    dv().setUint32(slot, this.iter, true);
    x('ghostty_render_state_get')(this.rs, RD('ROW_ITERATOR'), slot);
    const ypos = this.scratch + 72;
    // Dirty rows are relative to the previous frame. New storage and a
    // changed palette also need the rows the program did not touch.
    const next = x(full ? 'ghostty_render_state_row_iterator_next' : 'ghostty_render_state_row_iterator_next_dirty');
    let row = 0;
    while (next(this.iter, ypos)) {
      const y = full ? row++ : dv().getUint16(ypos, true);
      if (y >= frame.rows) continue;
      this.readRow(frame.lines[y], frame.colors.palette, boldIsBright);
      frame.dirty.add(y);
    }
    x('ghostty_render_state_clean')(this.rs);
    return true;
  }

  /** Diffs ONLY selection bounds per row so selection drags mark only affected rows dirty. */
  updateSelectionOnly(frame: Frame): boolean {
    const vt = this.vt;
    const x = (n: string) => vt.fn(n);
    x('ghostty_render_state_update')(this.rs, this.t);
    const slot = this.scratch + 64;
    vt.dv().setUint32(slot, this.iter, true);
    x('ghostty_render_state_get')(this.rs, vt.enumValue('GhosttyRenderStateData', 'ROW_ITERATOR'), slot);
    const nextRow = x('ghostty_render_state_row_iterator_next');
    const rowGet = x('ghostty_render_state_row_get');
    const rrSel = vt.enumValue('GhosttyRenderStateRowData', 'SELECTION');
    const S = 'GhosttyRenderStateRowSelection';
    const selSize = vt.size(S);
    const offSize = vt.off(S, 'size');
    const offStart = vt.off(S, 'start_x');
    const offEnd = vt.off(S, 'end_x');
    const base = this.scratch + 128;
    let changed = false;
    let y = 0;
    while (nextRow(this.iter)) {
      if (y < frame.rows) {
        vt.u8().fill(0, base, base + selSize);
        vt.dv().setUint32(base + offSize, selSize, true);
        const has = rowGet(this.iter, rrSel, base) === SUCCESS;
        const row = frame.lines[y];
        if (has) {
          const d = vt.dv();
          const sx = d.getUint16(base + offStart, true);
          const ex = d.getUint16(base + offEnd, true);
          if (!row.sel) {
            row.sel = [sx, ex];
            frame.dirty.add(y);
            changed = true;
          } else if (row.sel[0] !== sx || row.sel[1] !== ex) {
            row.sel[0] = sx;
            row.sel[1] = ex;
            frame.dirty.add(y);
            changed = true;
          }
        } else if (row.sel !== null) {
          row.sel = null;
          frame.dirty.add(y);
          changed = true;
        }
      }
      y++;
    }
    x('ghostty_render_state_clean')(this.rs);
    return changed;
  }

  private readRow(row: Row, pal: number[], boldIsBright: boolean) {
    const vt = this.vt;
    const x = (n: string) => vt.fn(n);
    const RR = (n: string) => vt.enumValue('GhosttyRenderStateRowData', n);
    const base = this.scratch + 128;
    // Selection.
    const S = 'GhosttyRenderStateRowSelection';
    vt.u8().fill(0, base, base + vt.size(S));
    vt.dv().setUint32(base + vt.off(S, 'size'), vt.size(S), true);
    if (x('ghostty_render_state_row_get')(this.iter, RR('SELECTION'), base) === SUCCESS) {
      const d = vt.dv();
      const sx = d.getUint16(base + vt.off(S, 'start_x'), true);
      const ex = d.getUint16(base + vt.off(S, 'end_x'), true);
      if (row.sel) {
        row.sel[0] = sx;
        row.sel[1] = ex;
      } else {
        row.sel = [sx, ex];
      }
    } else row.sel = null;
    // Soft wrap.
    row.wrap = false;
    if (x('ghostty_render_state_row_get')(this.iter, RR('RAW'), base) === SUCCESS) {
      const raw = vt.dv().getBigUint64(base, true);
      if (vt.fn64('ghostty_row_get')(raw, vt.enumValue('GhosttyRowData', 'WRAP'), base + 8) === SUCCESS)
        row.wrap = vt.dv().getUint8(base + 8) !== 0;
    }
    // Cells.
    if (x('ghostty_render_state_row_get')(this.iter, RR('CELLS_RAW'), base) !== SUCCESS) return;
    const ptr = vt.dv().getUint32(base, true);
    const len = Math.min(vt.dv().getUint32(base + 4, true), row.codes.length);
    const cellsSlot = base + 16;
    vt.dv().setUint32(cellsSlot, this.cells, true);
    let cellsReady = false;
    const b = this.bits;
    const tagCp = vt.enumValue('GhosttyCellContentTag', 'CODEPOINT');
    const tagGrapheme = vt.enumValue('GhosttyCellContentTag', 'CODEPOINT_GRAPHEME');
    const tagBgPal = vt.enumValue('GhosttyCellContentTag', 'BG_COLOR_PALETTE');
    const styles = this.rowStyles;
    styles.clear();
    const select = (col: number) => {
      if (!cellsReady) {
        x('ghostty_render_state_row_get')(this.iter, RR('CELLS'), cellsSlot);
        cellsReady = true;
      }
      x('ghostty_render_state_row_cells_select')(this.cells, col);
    };
    for (let i = 0; i < len; i++) {
      const d = vt.dv();
      const lo = d.getUint32(ptr + i * 8, true);
      const hi = d.getUint32(ptr + i * 8 + 4, true);
      const tag = bitsOf(lo, hi, b.tag.lsb, b.tag.width);
      const content = bitsOf(lo, hi, b.content.lsb, b.content.width);
      const styleId = bitsOf(lo, hi, b.style.lsb, b.style.width);
      row.wide[i] = bitsOf(lo, hi, b.wide.lsb, b.wide.width);
      row.link[i] = bitsOf(lo, hi, b.link.lsb, b.link.width);
      row.text[i] = undefined;
      row.codes[i] = 0;
      if (tag === tagCp || tag === tagGrapheme) {
        row.codes[i] = content & 0x1fffff;
        if (tag === tagGrapheme) {
          select(i);
          row.text[i] = this.graphemes();
        }
      }
      let st: StyleInfo | undefined;
      if (styleId) {
        st = styles.get(styleId);
        if (!st) {
          select(i);
          st = this.style(pal);
          styles.set(styleId, st);
        }
      }
      let fg = st ? st.fg : -1;
      if (st && boldIsBright && st.flags & F_BOLD && st.fgIndex >= 0 && st.fgIndex < 8) fg = pal[st.fgIndex + 8];
      row.fg[i] = fg;
      row.ul[i] = st ? st.ul : -1;
      row.flags[i] = st ? st.flags : 0;
      if (tag === tagBgPal) row.bg[i] = pal[content & 0xff];
      else if (tag !== tagCp && tag !== tagGrapheme)
        row.bg[i] = ((content & 0xff) << 16) | (((content >> 8) & 0xff) << 8) | ((content >> 16) & 0xff);
      else row.bg[i] = st ? st.bg : -1;
    }
    for (let i = len; i < row.codes.length; i++) {
      row.codes[i] = 0;
      row.text[i] = undefined;
      row.wide[i] = 0;
      row.fg[i] = row.bg[i] = row.ul[i] = -1;
      row.flags[i] = 0;
      row.link[i] = 0;
    }
  }

  /** The grapheme cluster of the selected cell, or undefined if unreadable. */
  private graphemes(): string | undefined {
    const vt = this.vt;
    const buf = this.scratch + 1024;
    const B = 'GhosttyBuffer';
    const data = buf + 16;
    const cap = 256;
    const offPtr = vt.off(B, 'ptr');
    const offCap = vt.off(B, 'cap');
    const offLen = vt.off(B, 'len');
    const cellData = vt.enumValue('GhosttyRenderStateRowCellsData', 'GRAPHEMES_UTF8');
    const d = vt.dv();
    d.setUint32(buf + offPtr, data, true);
    d.setUint32(buf + offCap, cap, true);
    d.setUint32(buf + offLen, 0, true);
    let r = vt.fn('ghostty_render_state_row_cells_get')(this.cells, cellData, buf);
    if (r === OUT_OF_SPACE) {
      const need = vt.dv().getUint32(buf + offLen, true);
      if (need === 0 || need > 64 * 1024) return undefined;
      const big = vt.alloc(need);
      try {
        const d2 = vt.dv();
        d2.setUint32(buf + offPtr, big, true);
        d2.setUint32(buf + offCap, need, true);
        d2.setUint32(buf + offLen, 0, true);
        r = vt.fn('ghostty_render_state_row_cells_get')(this.cells, cellData, buf);
        if (r !== SUCCESS) return undefined;
        return vt.decode(big, vt.dv().getUint32(buf + offLen, true));
      } finally {
        vt.free(big, need);
      }
    }
    if (r !== SUCCESS) return undefined;
    return vt.decode(data, vt.dv().getUint32(buf + offLen, true));
  }

  /** The selected cell's style, its colors resolved through the palette. */
  private style(pal: number[]): StyleInfo {
    const vt = this.vt;
    const p = this.scratch + 1536;
    const T = 'GhosttyStyle';
    vt.u8().fill(0, p, p + vt.size(T));
    vt.fn('ghostty_render_state_row_cells_get')(this.cells, vt.enumValue('GhosttyRenderStateRowCellsData', 'STYLE'), p);
    const d = vt.dv();
    const tagPal = vt.enumValue('GhosttyStyleColorTag', 'PALETTE');
    const tagRgb = vt.enumValue('GhosttyStyleColorTag', 'RGB');
    const color = (field: string): [number, number] => {
      const q = p + vt.off(T, field);
      const tag = d.getUint8(q);
      if (tag === tagPal) {
        const idx = d.getUint8(q + 1);
        return [pal[idx], idx];
      }
      if (tag === tagRgb) return [(d.getUint8(q + 1) << 16) | (d.getUint8(q + 2) << 8) | d.getUint8(q + 3), -1];
      return [-1, -1];
    };
    const raw = d.getUint16(p + vt.off(T, 'flags'), true);
    let flags = 0;
    for (const [bit, at] of this.flagBits) if (bitsOf(raw, 0, at.lsb, at.width)) flags |= bit;
    flags |= bitsOf(raw, 0, this.ulBits.lsb, this.ulBits.width) << UNDERLINE_SHIFT;
    const [fg, fgIndex] = color('fg_color');
    return { fg, fgIndex, bg: color('bg_color')[0], ul: color('underline_color')[0], flags };
  }
}
