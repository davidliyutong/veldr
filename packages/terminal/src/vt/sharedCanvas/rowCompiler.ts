// Zero-allocation dirty-row compiler for SharedGLSlotRenderer: writes cell
// backgrounds into bgPixels and glyph instances into persistent RowInstanceBufs.

import {
  CURSOR_BAR,
  CURSOR_BLOCK,
  CURSOR_HOLLOW,
  CURSOR_UNDERLINE,
  LINE_OVERLINE,
  LINE_STRIKE,
  type MetricPartition,
  type SharedAtlas,
} from '../atlas';
import type { Look, Overlay } from '../renderer';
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
} from '../terminal';
import { STRIDE, STRIDE_F32, cellInsideRow, growRowBuf, hasAnyOnRow, type RowInstanceBuf } from './gl';

export function pushGlyphInstance(
  rb: RowInstanceBuf,
  atlas: SharedAtlas,
  glyphId: number,
  col: number,
  y: number,
  cw: number,
  ch: number,
  color: number,
  alpha255: number,
) {
  const i = rb.count;
  if (i >= rb.cap) growRowBuf(rb);
  rb.count = i + 1;
  const f = rb.f32;
  const u8 = rb.u8;
  const o = i * STRIDE_F32;
  const sx = atlas.slotX[glyphId];
  const sy = atlas.slotY[glyphId];
  const sw = atlas.slotW[glyphId];
  const sh = atlas.slotH[glyphId];
  f[o] = col * cw;
  f[o + 1] = y * ch;
  f[o + 2] = sw;
  f[o + 3] = sh;
  f[o + 4] = sx;
  f[o + 5] = sy;
  f[o + 6] = sw;
  f[o + 7] = sh;
  f[o + 8] = atlas.slotColored[glyphId];
  const b = i * STRIDE + 36;
  u8[b] = (color >> 16) & 0xff;
  u8[b + 1] = (color >> 8) & 0xff;
  u8[b + 2] = color & 0xff;
  u8[b + 3] = alpha255;
}

/** Zero-allocation compilation of one dirty row into bgPixels and persistent RowInstanceBuf. */
export function compileSlotRow(
  row: Row,
  y: number,
  cols: number,
  frame: Frame,
  look: Look,
  ov: Overlay,
  part: MetricPartition,
  atlas: SharedAtlas,
  bgPixels: Uint8Array,
  rb: RowInstanceBuf,
  ownR: number,
  ownG: number,
  ownB: number,
  ownA: number,
) {
  const m = part.m;
  const cw = m.cw;
  const ch = m.ch;
  const dfg = frame.colors.fg;
  const dbg = frame.colors.bg;
  const cur = frame.cursor;
  const cursorHere = cur.visible && cur.y === y && (ov.blinkOn || !cur.blinking || !ov.focused);
  const cursorColor = frame.colors.cursor >= 0 ? frame.colors.cursor : dfg;
  const sel = row.sel;
  const clear = (look.backgroundAlpha ?? 1) < 1;

  const matches = ov.matches;
  const hasMatches = hasAnyOnRow(matches, y);
  const hasHover = hasAnyOnRow(ov.hover, y);
  const hasMath = hasAnyOnRow(ov.math, y);

  const rowBase = y * cols * 4;
  rb.count = 0;

  for (let x = 0; x < cols; x++) {
    const flags = row.flags[x];
    let fg = row.fg[x] >= 0 ? row.fg[x] : dfg;
    let bg = row.bg[x] >= 0 ? row.bg[x] : dbg;
    let own = row.bg[x] < 0;
    if (flags & F_INVERSE) {
      const tmp = fg;
      fg = bg;
      bg = tmp;
      own = false;
    }
    if (hasMatches) {
      let rank = 0;
      for (let mi = 0; mi < matches.length; mi++) {
        const mt = matches[mi];
        if (mt.y !== y || x < mt.from || x >= mt.to) continue;
        const r = mt.current ? 2 : 1;
        if (r > rank) {
          rank = r;
          bg = mt.current ? look.matchCurrent : look.match;
          own = false;
        }
      }
    }
    if (sel && x >= sel[0] && x <= sel[1]) {
      bg = look.selection;
      own = false;
    }

    const o = rowBase + x * 4;
    if (clear && own) {
      bgPixels[o] = ownR;
      bgPixels[o + 1] = ownG;
      bgPixels[o + 2] = ownB;
      bgPixels[o + 3] = ownA;
    } else {
      bgPixels[o] = (bg >> 16) & 0xff;
      bgPixels[o + 1] = (bg >> 8) & 0xff;
      bgPixels[o + 2] = bg & 0xff;
      bgPixels[o + 3] = 255;
    }

    const wide = row.wide[x];
    if (wide === WIDE_TAIL) continue;
    if (wide === WIDE_HEAD) {
      if (cursorHere && cur.x === x && ov.focused && cur.style === 'block') {
        bgPixels[o] = (cursorColor >> 16) & 0xff;
        bgPixels[o + 1] = (cursorColor >> 8) & 0xff;
        bgPixels[o + 2] = cursorColor & 0xff;
        bgPixels[o + 3] = 255;
      }
      continue;
    }
    const span = wide === WIDE_WIDE ? Math.min(2, cols - x) : 1;
    const onCursor = cursorHere && (cur.x === x || (cur.wideTail && cur.x === x + 1));
    let textColor = fg;
    if (onCursor && ov.focused && cur.style === 'block') {
      const cr = (cursorColor >> 16) & 0xff;
      const cg = (cursorColor >> 8) & 0xff;
      const cb = cursorColor & 0xff;
      for (let i = 0; i < span; i++) {
        const co = rowBase + (x + i) * 4;
        bgPixels[co] = cr;
        bgPixels[co + 1] = cg;
        bgPixels[co + 2] = cb;
        bgPixels[co + 3] = 255;
      }
      textColor = dbg;
    }

    const alpha255 = flags & F_FAINT ? 128 : 255;
    const code = row.codes[x];
    if (code && !(flags & F_INVISIBLE) && code !== 0x20) {
      const grapheme = row.text[x];
      const bold = (flags & F_BOLD) !== 0;
      const italic = (flags & F_ITALIC) !== 0;
      const gid =
        grapheme !== undefined ? atlas.getGraphemeId(part, grapheme, span, bold, italic) : atlas.getCodeId(part, code, span, bold, italic);
      pushGlyphInstance(rb, atlas, gid, x, y, cw, ch, textColor, alpha255);
    }

    let ul = (flags >> UNDERLINE_SHIFT) & 7;
    if (!ul && hasHover && cellInsideRow(ov.hover, y, x)) ul = 1;
    if (!ul && hasMath && cellInsideRow(ov.math, y, x)) ul = 4;
    if (ul) {
      const ulColor = row.ul[x] >= 0 && !(flags & F_INVERSE) ? row.ul[x] : textColor;
      const lid = atlas.getLineId(part, ul, span);
      pushGlyphInstance(rb, atlas, lid, x, y, cw, ch, ulColor, alpha255);
    }
    if (flags & F_STRIKE) {
      const lid = atlas.getLineId(part, LINE_STRIKE, span);
      pushGlyphInstance(rb, atlas, lid, x, y, cw, ch, textColor, alpha255);
    }
    if (flags & F_OVERLINE) {
      const lid = atlas.getLineId(part, LINE_OVERLINE, span);
      pushGlyphInstance(rb, atlas, lid, x, y, cw, ch, textColor, alpha255);
    }
  }

  if (cursorHere && cur.x < cols && !(ov.focused && cur.style === 'block')) {
    const cStyle = !ov.focused
      ? CURSOR_HOLLOW
      : cur.style === 'bar'
        ? CURSOR_BAR
        : cur.style === 'underline'
          ? CURSOR_UNDERLINE
          : cur.style === 'hollow'
            ? CURSOR_HOLLOW
            : CURSOR_BLOCK;
    const onTail = cur.wideTail && cur.x > 0 && row.wide[cur.x - 1] === WIDE_WIDE && cStyle !== CURSOR_BAR;
    const col = onTail ? cur.x - 1 : cur.x;
    const span = row.wide[col] === WIDE_WIDE ? Math.min(2, cols - col) : 1;
    const cid = atlas.getCursorId(part, cStyle, look.cursorWidth, span);
    pushGlyphInstance(rb, atlas, cid, col, y, cw, ch, cursorColor, 255);
  }
}
