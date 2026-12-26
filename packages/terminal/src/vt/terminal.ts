// One terminal emulated by libghostty-vt (module.ts): the program's output
// goes in with write, the screen comes out as rows of cells (update fills a
// Frame with the rows that changed), and the browser's keys, mouse, pastes
// and focus come out as the bytes the program asked for. Selections, find
// and hyperlinks are the library's too.

import type { SnapshotDecoder } from './snapshot';
import { NO_VALUE, OUT_OF_SPACE, SUCCESS, type Vt } from './runtime';
import { TerminalEncoders } from './terminal/encoders';
import { hyperlinkAt, refAt, screenOf } from './terminal/gridRef';
import { TerminalRenderState } from './terminal/renderState';
import { TerminalSearch } from './terminal/search';
import { TerminalSelection } from './terminal/selection';
import {
  F_BLINK,
  F_BOLD,
  F_FAINT,
  F_INVERSE,
  F_INVISIBLE,
  F_ITALIC,
  F_OVERLINE,
  F_STRIKE,
  MODS_ALT,
  MODS_CTRL,
  MODS_SHIFT,
  MODS_SUPER,
  UNDERLINE_SHIFT,
  WIDE_HEAD,
  WIDE_TAIL,
  WIDE_WIDE,
  flattenPasteNewlines,
  keyName,
  newFrame,
  newRow,
  palette256,
  rowText,
  type Cursor,
  type CursorStyle,
  type FindMatch,
  type Frame,
  type FrameColors,
  type KeyInput,
  type MouseAction,
  type MouseInput,
  type Row,
  type TerminalCallbacks,
  type TerminalColors,
} from './terminal/types';

export {
  F_BLINK,
  F_BOLD,
  F_FAINT,
  F_INVERSE,
  F_INVISIBLE,
  F_ITALIC,
  F_OVERLINE,
  F_STRIKE,
  MODS_ALT,
  MODS_CTRL,
  MODS_SHIFT,
  MODS_SUPER,
  NO_VALUE,
  UNDERLINE_SHIFT,
  WIDE_HEAD,
  WIDE_TAIL,
  WIDE_WIDE,
  flattenPasteNewlines,
  keyName,
  newFrame,
  newRow,
  palette256,
  rowText,
  type Cursor,
  type CursorStyle,
  type Frame,
  type FrameColors,
  type KeyInput,
  type MouseAction,
  type MouseInput,
  type Row,
  type TerminalCallbacks,
  type TerminalColors,
};

export class Terminal {
  cols: number;
  rows: number;
  private readonly t: number;
  /** Scratch memory for out-values (one block, reused). */
  private readonly scratch: number;
  private static readonly SCRATCH = 4096;
  private readonly renderState: TerminalRenderState;
  private readonly encoders: TerminalEncoders;
  private readonly selection: TerminalSelection;
  private readonly searcher: TerminalSearch;
  private cellW = 1;
  private cellH = 1;
  private boldIsBright = false;
  private disposed = false;
  /** True when cells, colors, cursor, or viewport may have changed since last update(). */
  private contentDirty = true;
  /** True when cell contents, colors, or grid changed (false for pure viewport scrolls). */
  private cellsDirty = true;
  /** True when selection changed since last update(). */
  private selectionDirty = false;
  private lastFrame?: Frame;
  private titleText = '';
  private inBuf = 0;
  private inCap = 0;
  // Hoisted scrollbar schema offsets & reusable objects (zero BigInt / low alloc).
  private readonly fnTermGet: (...args: number[]) => number;
  private readonly tdScrollbar: number;
  private readonly offSbTotal: number;
  private readonly offSbOffset: number;
  private readonly offSbLen: number;
  private readonly sbScratch = { total: 0, offset: 0, len: 0 };
  private lastBar?: { total: number; offset: number; len: number };

  constructor(
    private readonly vt: Vt,
    cols: number,
    rows: number,
    private cb: TerminalCallbacks = {},
    restore?: { decoder: SnapshotDecoder; prefix: Uint8Array },
  ) {
    this.cols = Math.max(1, Math.min(65535, Number.isFinite(cols) && Math.trunc(cols) > 0 ? Math.trunc(cols) : 1));
    this.rows = Math.max(1, Math.min(65535, Number.isFinite(rows) && Math.trunc(rows) > 0 ? Math.trunc(rows) : 1));
    this.t = restore
      ? restore.decoder.ready(restore.prefix)
      : vt.handle((slot) => vt.fn('ghostty_terminal_new')(0, slot, this.cols, this.rows));
    this.scratch = vt.alloc(Terminal.SCRATCH);
    if (restore) {
      this.get('COLS', this.scratch);
      this.cols = vt.dv().getUint16(this.scratch, true);
      this.get('ROWS', this.scratch);
      this.rows = vt.dv().getUint16(this.scratch, true);
      this.titleText = this.readString('TITLE');
    }
    this.renderState = new TerminalRenderState(vt, this.t, this.scratch);
    this.fnTermGet = vt.fn('ghostty_terminal_get');
    this.tdScrollbar = vt.enumValue('GhosttyTerminalData', 'SCROLLBAR');
    const SB = 'GhosttyTerminalScrollbar';
    this.offSbTotal = vt.off(SB, 'total');
    this.offSbOffset = vt.off(SB, 'offset');
    this.offSbLen = vt.off(SB, 'len');
    this.encoders = new TerminalEncoders(vt, this.t, this.scratch);
    this.selection = new TerminalSelection(
      vt,
      this.t,
      this.scratch,
      (name, value) => this.setOpt(name, value),
      (data, out) => this.get(data, out),
    );
    this.searcher = new TerminalSearch(vt, this.t, this.scratch);
    vt.register(this.t, {
      writePty: (data) => this.cb.reply?.(data),
      bell: () => this.cb.bell?.(),
      titleChanged: () => {
        this.titleText = this.readString('TITLE');
        this.cb.title?.(this.titleText);
      },
      clipboardWrite: (req) => this.clipboardWrite(req),
      colorScheme: () => this.cb.dark?.(),
      size: (out) => this.sizeReport(out),
      renderHold: (held) => this.cb.hold?.(held),
    });
    for (const opt of ['BELL', 'TITLE_CHANGED', 'CLIPBOARD_WRITE', 'RENDER_HOLD']) this.setOpt(opt, vt.callbackIndex[opt]);
    if (restore) {
      this.setWith('RESIZE_PULL_SCROLLBACK', 1, (dv, p) => dv.setUint8(p, 0));
      return;
    }
    // Only unreplicated terminals answer queries. A checkpoint's holder
    // owns those effects, even if several views have the terminal open.
    for (const opt of ['WRITE_PTY', 'COLOR_SCHEME', 'SIZE']) this.setOpt(opt, vt.callbackIndex[opt]);
    // Grapheme clusters take the width Unicode gives them (mode 2027), as
    // in Ghostty's application.
    const M = 'GhosttyTerminalModeConfig';
    this.setWith('MODE_DEFAULT', vt.size(M), (dv, p) => {
      dv.setUint16(p + vt.off(M, 'mode'), 2027, true);
      dv.setUint8(p + vt.off(M, 'value'), 1);
    });
  }

  /** A retained emulator now belongs to a new stream. */
  setCallbacks(callbacks: TerminalCallbacks) {
    this.cb = callbacks;
  }

  /** Only the saved terminal's primary scrollback crosses this boundary. */
  prependHistory(saved: Terminal) {
    if (saved.vt !== this.vt) throw new Error('terminal modules differ');
    this.x('vt_prepend_history')(this.t, saved.t);
    this.contentDirty = true;
    this.cellsDirty = true;
  }

  private x(name: string) {
    return this.vt.fn(name);
  }

  /** ghostty_terminal_set with a callback index or a pointer. */
  private setOpt(name: string, value: number) {
    const r = this.x('ghostty_terminal_set')(this.t, this.vt.enumValue('GhosttyTerminalOption', name), value);
    if (r !== SUCCESS) throw new Error(`libghostty-vt: terminal option ${name}: ${r}`);
  }

  /** Sets an option from a value written into scratch memory. */
  private setWith(name: string, size: number, write: (dv: DataView, p: number) => void) {
    const p = this.scratch;
    this.vt.u8().fill(0, p, p + size);
    write(this.vt.dv(), p);
    this.setOpt(name, p);
  }

  private get(data: string, out: number): number {
    return this.x('ghostty_terminal_get')(this.t, this.vt.enumValue('GhosttyTerminalData', data), out);
  }

  private readString(data: string): string {
    const p = this.scratch;
    return this.get(data, p) === SUCCESS ? this.vt.string(p) : '';
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const vt = this.vt;
    vt.unregister(this.t);
    this.searcher.dispose();
    this.selection.dispose();
    this.encoders.dispose();
    this.renderState.dispose();
    this.x('ghostty_terminal_free')(this.t);
    vt.free(this.scratch, Terminal.SCRATCH);
    if (this.inBuf) vt.free(this.inBuf, this.inCap);
    this.inBuf = 0;
    this.inCap = 0;
  }

  // ---- output and configuration ----

  /** Feeds the program's output. Callbacks run during the call. */
  write(data: Uint8Array) {
    if (!data.length || this.disposed) return;
    if (data.length > this.inCap) {
      if (this.inBuf) {
        this.vt.free(this.inBuf, this.inCap);
        this.inBuf = 0;
        this.inCap = 0;
      }
      const nextCap = Math.max(data.length, 64 * 1024);
      const nextBuf = this.vt.alloc(nextCap);
      this.inBuf = nextBuf;
      this.inCap = nextCap;
    }
    this.vt.u8().set(data, this.inBuf);
    this.x('ghostty_terminal_vt_write')(this.t, this.inBuf, data.length);
    this.contentDirty = true;
    this.cellsDirty = true;
  }

  /** Feeds text (tests). */
  writeText(text: string) {
    this.write(this.vt.encode(text));
  }

  /** Changes the grid; the cell size answers size reports and places the mouse. */
  resize(cols: number, rows: number, cellW = this.cellW, cellH = this.cellH) {
    if (this.disposed) return;
    const nextCols = Math.max(1, Math.min(65535, Number.isFinite(cols) && Math.trunc(cols) > 0 ? Math.trunc(cols) : this.cols));
    const nextRows = Math.max(1, Math.min(65535, Number.isFinite(rows) && Math.trunc(rows) > 0 ? Math.trunc(rows) : this.rows));
    const nextCellW = Math.max(1, Math.round(cellW));
    const nextCellH = Math.max(1, Math.round(cellH));
    const gridChanged = nextCols !== this.cols || nextRows !== this.rows;
    const cellChanged = nextCellW !== this.cellW || nextCellH !== this.cellH;
    if (!gridChanged && !cellChanged) return;
    const rc = this.x('ghostty_terminal_resize')(this.t, nextCols, nextRows, nextCellW, nextCellH);
    if (rc !== SUCCESS) throw new Error(`libghostty-vt: resize: ${rc}`);
    this.cols = nextCols;
    this.rows = nextRows;
    this.cellW = nextCellW;
    this.cellH = nextCellH;
    this.encoders.updateMouseSize(this.cols, this.rows, this.cellW, this.cellH);
    if (gridChanged) {
      this.contentDirty = true;
      this.cellsDirty = true;
    }
  }

  /** The colors programs see and use by default (OSC 10/11/4 answer them). */
  setColors(c: TerminalColors) {
    const rgb = (dv: DataView, p: number, v: number) => {
      dv.setUint8(p, (v >> 16) & 0xff);
      dv.setUint8(p + 1, (v >> 8) & 0xff);
      dv.setUint8(p + 2, v & 0xff);
    };
    this.setWith('COLOR_FOREGROUND', 3, (dv, p) => rgb(dv, p, c.fg));
    this.setWith('COLOR_BACKGROUND', 3, (dv, p) => rgb(dv, p, c.bg));
    this.setWith('COLOR_CURSOR', 3, (dv, p) => rgb(dv, p, c.cursor));
    const pal = palette256(c.palette);
    this.setWith('COLOR_PALETTE', 256 * 3, (dv, p) => pal.forEach((v, i) => rgb(dv, p + i * 3, v)));
    this.contentDirty = true;
    this.cellsDirty = true;
  }

  setBoldIsBright(on: boolean) {
    if (this.boldIsBright === on) return;
    this.boldIsBright = on;
    this.lastFrame = undefined;
    this.contentDirty = true;
    this.cellsDirty = true;
  }

  /** Lines kept above the screen; the library bounds history by bytes too. */
  setScrollback(lines: number) {
    const n = Math.max(0, Math.floor(lines));
    this.setWith('SCROLLBACK_MAX_LINES', 4, (dv, p) => dv.setUint32(p, n, true));
    // About 2 KiB a line.
    this.setWith('SCROLLBACK_MAX_BYTES', 4, (dv, p) => dv.setUint32(p, Math.min(0xffffffff, Math.max(1, n) * 2048), true));
    this.contentDirty = true;
    this.cellsDirty = true;
  }

  /** The cursor a program's reset (CSI 0 q) returns to. */
  setCursorDefaults(style: 'block' | 'bar' | 'underline', blink: boolean) {
    const v = this.vt.enumValue('GhosttyCursorStyle', style === 'bar' ? 'BAR' : style === 'underline' ? 'UNDERLINE' : 'BLOCK');
    this.setWith('DEFAULT_CURSOR_STYLE', 4, (dv, p) => dv.setInt32(p, v, true));
    this.setWith('DEFAULT_CURSOR_BLINK', 1, (dv, p) => dv.setUint8(p, blink ? 1 : 0));
    this.contentDirty = true;
    this.cellsDirty = true;
  }

  get title(): string {
    return this.titleText;
  }

  private sizeReport(out: number): boolean {
    const vt = this.vt;
    const dv = vt.dv();
    const t = 'GhosttySizeReportSize';
    dv.setUint16(out + vt.off(t, 'rows'), this.rows, true);
    dv.setUint16(out + vt.off(t, 'columns'), this.cols, true);
    dv.setUint32(out + vt.off(t, 'cell_width'), this.cellW, true);
    dv.setUint32(out + vt.off(t, 'cell_height'), this.cellH, true);
    return true;
  }

  private clipboardWrite(req: number) {
    const vt = this.vt;
    const dv = vt.dv();
    const W = 'GhosttyClipboardWrite';
    const contents = dv.getUint32(req + vt.off(W, 'contents'), true);
    const count = dv.getUint32(req + vt.off(W, 'contents_len'), true);
    const replyFn = dv.getUint32(req + vt.off(W, 'reply'), true);
    const C = 'GhosttyClipboardContent';
    let text: string | undefined;
    for (let i = 0; i < count; i++) {
      const c = contents + i * vt.size(C);
      const mime = vt.string(c + vt.off(C, 'mime'));
      if (!mime || mime.startsWith('text/plain')) {
        text = vt.string(c + vt.off(C, 'data'));
        break;
      }
    }
    const ok = text !== undefined && !!this.cb.clipboard?.(text);
    const R = 'GhosttyClipboardWriteReply';
    const reply = this.scratch;
    vt.u8().fill(0, reply, reply + vt.size(R));
    const rdv = vt.dv();
    rdv.setUint32(reply + vt.off(R, 'size'), vt.size(R), true);
    rdv.setInt32(reply + vt.off(R, 'result'), vt.enumValue('GhosttyClipboardWriteResult', ok ? 'SUCCESS' : 'DENIED'), true);
    vt.call(replyFn, req, reply);
  }

  // ---- state ----

  /** A terminal mode (DEC private unless ansi). */
  mode(value: number, ansi = false): boolean {
    const vt = this.vt;
    const p = this.scratch;
    const T = 'GhosttyTerminalModeConfig';
    vt.u8().fill(0, p, p + vt.size(T));
    vt.dv().setUint16(p + vt.off(T, 'mode'), (value & 0x7fff) | (ansi ? 0x8000 : 0), true);
    if (this.get('MODE', p) !== SUCCESS) return false;
    return vt.dv().getUint8(p + vt.off(T, 'value')) !== 0;
  }

  /** The program asked for mouse events. */
  get mouseTracking(): boolean {
    return this.get('MOUSE_TRACKING', this.scratch) === SUCCESS && this.vt.dv().getUint8(this.scratch) !== 0;
  }

  get altScreen(): boolean {
    return (
      this.get('ACTIVE_SCREEN', this.scratch) === SUCCESS &&
      this.vt.dv().getInt32(this.scratch, true) === this.vt.enumValue('GhosttyTerminalScreen', 'ALTERNATE')
    );
  }

  /** Reads scrollback position into `out` with zero BigInt and zero allocations. */
  readScrollbarInto(out: { total: number; offset: number; len: number }): { total: number; offset: number; len: number } {
    const p = this.scratch;
    if (this.fnTermGet(this.t, this.tdScrollbar, p) !== SUCCESS) {
      out.total = this.rows;
      out.offset = 0;
      out.len = this.rows;
      return out;
    }
    const dv = this.vt.dv();
    const oTot = p + this.offSbTotal;
    const oOff = p + this.offSbOffset;
    const oLen = p + this.offSbLen;
    out.total = dv.getUint32(oTot, true) + dv.getUint32(oTot + 4, true) * 0x100000000;
    out.offset = dv.getUint32(oOff, true) + dv.getUint32(oOff + 4, true) * 0x100000000;
    out.len = dv.getUint32(oLen, true) + dv.getUint32(oLen + 4, true) * 0x100000000;
    return out;
  }

  /** Scrollback position: total rows, the first row shown, rows shown. */
  scrollbar(): { total: number; offset: number; len: number } {
    const s = this.readScrollbarInto(this.sbScratch);
    const prev = this.lastBar;
    if (prev && prev.total === s.total && prev.offset === s.offset && prev.len === s.len) return prev;
    return (this.lastBar = { total: s.total, offset: s.offset, len: s.len });
  }

  /** Scrolls the view by rows (negative is up), or to the top or bottom. */
  scroll(by: number | 'top' | 'bottom') {
    const vt = this.vt;
    const T = 'GhosttyTerminalScrollViewport';
    const p = this.scratch;
    vt.u8().fill(0, p, p + vt.size(T));
    const dv = vt.dv();
    const tag = by === 'top' ? 'TOP' : by === 'bottom' ? 'BOTTOM' : 'DELTA';
    dv.setInt32(p + vt.off(T, 'tag'), vt.enumValue('GhosttyTerminalScrollViewportTag', tag), true);
    if (typeof by === 'number') dv.setInt32(p + vt.off(T, 'value'), Math.trunc(by), true);
    this.x('ghostty_terminal_scroll_viewport')(this.t, p);
    this.contentDirty = true;
  }

  /** The view shows the newest rows. */
  get atBottom(): boolean {
    const s = this.readScrollbarInto(this.sbScratch);
    return s.offset + s.len >= s.total;
  }

  /** The cursor's row on the active screen (0 at its top), whatever the view shows. */
  get cursorRow(): number {
    return this.get('CURSOR_Y', this.scratch) === SUCCESS ? this.vt.dv().getUint16(this.scratch, true) : 0;
  }

  /** The cursor's column on the active screen (0 at its left), whatever the view shows. */
  get cursorCol(): number {
    return this.get('CURSOR_X', this.scratch) === SUCCESS ? this.vt.dv().getUint16(this.scratch, true) : 0;
  }

  /** Clears the scrollback and, when no scroll margin restricts the primary
   * screen, scrolls the rows above the cursor off so its row becomes the first
   * (a shell's prompt stays where it is typed), as a terminal's Clear does
   * (xterm.js clear()). When a program has active scroll margins (DECSTBM or
   * DECLRMM), only scrollback is cleared so its screen layout and margins stay
   * intact. Only this emulator changes: nothing reaches the program. Returns
   * false on the alternate screen, a full-screen program's own, which it is
   * left to (as Ghostty does). */
  clearHistory(onlyScrollback = false): boolean {
    if (this.disposed || this.altScreen) return false;
    this.clearSelection();
    if (onlyScrollback) {
      this.x('vt_trim_history')(this.t, 0);
      this.contentDirty = true;
      this.cellsDirty = true;
      return true;
    }
    const y = this.cursorRow;
    const x = this.cursorCol;
    const origin = this.mode(6);
    const declrmm = this.mode(69);
    // libghostty-vt does not expose scroll margins via GhosttyTerminalData,
    // and we must not touch DECSC/DECRC (programs like apt use that slot) or
    // emit PTY replies. With DECOM off, CUD from row 0 clamps to the bottom
    // margin and CUU from the last row clamps to the top margin (same for
    // CUF/CUB when DECLRMM is enabled).
    this.writeText(`\x1b[?6l\x1b[1;1H\x1b[${this.rows}B`);
    const bottom = this.cursorRow;
    this.writeText(`\x1b[${this.rows};1H\x1b[${this.rows}A`);
    const top = this.cursorRow;
    let left = 0;
    let right = this.cols - 1;
    if (declrmm) {
      this.writeText(`\x1b[1;1H\x1b[${this.cols}C`);
      right = this.cursorCol;
      this.writeText(`\x1b[1;${this.cols}H\x1b[${this.cols}D`);
      left = this.cursorCol;
    }
    const fullScreen = top === 0 && bottom === this.rows - 1 && left === 0 && right === this.cols - 1;
    let seq = '';
    if (fullScreen && y > 0) seq += `\x1b[${y}S`;
    seq += '\x1b[3J';
    if (origin) seq += '\x1b[?6h';
    if (fullScreen) {
      seq += `\x1b[1;${x + 1}H`;
    } else {
      const row = (origin ? Math.max(0, y - top) : y) + 1;
      const col = (origin ? Math.max(0, x - left) : x) + 1;
      seq += `\x1b[${row};${col}H`;
    }
    this.writeText(seq);
    this.scroll('bottom');
    return true;
  }

  // ---- render state ----

  /** Brings a frame up to date: the rows that changed, the cursor, the colors.
   * Returns whether anything changed. */
  update(frame: Frame): boolean {
    // Fast path for selection drag/press/clear when terminal content has not changed:
    // diff ONLY per-row selection bounds so unaffected rows stay clean.
    if (!this.contentDirty && this.selectionDirty && this.lastFrame === frame && frame.cols === this.cols && frame.rows === this.rows) {
      this.selectionDirty = false;
      return this.renderState.updateSelectionOnly(frame);
    }
    const changed = this.renderState.update(frame, this.cols, this.rows, this.boldIsBright, this.lastFrame !== frame, this.cellsDirty);
    this.contentDirty = false;
    this.cellsDirty = false;
    this.selectionDirty = false;
    this.lastFrame = frame;
    return changed;
  }

  /** Lightweight plain-text extraction of `[startY, startY + count)` in SCREEN
   * coordinates via Ghostty's formatter without scrolling or updating render state. */
  screenRowsText(startY: number, count: number): string[] {
    if (this.disposed || count <= 0) return [];
    const sb = this.readScrollbarInto(this.sbScratch);
    const from = Math.max(0, Math.trunc(startY));
    const end = Math.min(sb.total - 1, from + count - 1);
    if (from > end) return [];
    const want = end - from + 1;
    const vt = this.vt;
    const S = 'GhosttySelection';
    const sel = this.scratch + 576;
    vt.u8().fill(0, sel, sel + vt.size(S));
    if (
      !refAt(vt, this.t, this.scratch, this.cols, this.rows, 0, from, sel + vt.off(S, 'start'), 'SCREEN') ||
      !refAt(vt, this.t, this.scratch, this.cols, this.rows, this.cols - 1, end, sel + vt.off(S, 'end'), 'SCREEN')
    ) {
      return [];
    }
    const fmt = vt.handle((s) => this.x('ghostty_formatter_terminal_new')(0, s, this.t));
    try {
      const opt = (name: string) => vt.enumValue('GhosttyFormatterOption', name);
      const v = this.scratch + 640;
      vt.dv().setInt32(v, vt.enumValue('GhosttyFormatterFormat', 'PLAIN'), true);
      this.x('ghostty_formatter_set')(fmt, opt('EMIT'), v);
      vt.dv().setUint8(v, 0);
      this.x('ghostty_formatter_set')(fmt, opt('UNWRAP'), v);
      this.x('ghostty_formatter_set')(fmt, opt('TRIM'), v);
      this.x('ghostty_formatter_set')(fmt, opt('SELECTION'), sel);
      const outPtr = this.scratch + 656;
      const outLen = this.scratch + 660;
      if (this.x('ghostty_formatter_format_alloc')(fmt, 0, outPtr, outLen) !== SUCCESS) return [];
      const p = vt.dv().getUint32(outPtr, true);
      const n = vt.dv().getUint32(outLen, true);
      const text = vt.decode(p, n);
      this.x('ghostty_free')(0, p, n);
      const lines = n > 0 ? text.split('\n').map((l) => l.trimEnd()) : [];
      while (lines.length < want) lines.push('');
      if (lines.length > want) lines.length = want;
      return lines;
    } finally {
      this.x('ghostty_formatter_free')(fmt);
    }
  }

  /** Searches scrollback natively via an isolated `GhosttySearch` instance and
   * returns SCREEN row indices containing `needle` without disturbing active find. */
  searchScreenRows(needle: string): number[] {
    if (this.disposed || !needle) return [];
    const vt = this.vt;
    const search = vt.handle((s) => this.x('ghostty_search_new')(0, s, this.t));
    try {
      const bytes = vt.encode(needle);
      const np = vt.copyIn(bytes);
      try {
        const strPtr = this.scratch + 16;
        vt.dv().setUint32(strPtr + vt.off('GhosttyString', 'ptr'), np, true);
        vt.dv().setUint32(strPtr + vt.off('GhosttyString', 'len'), bytes.length, true);
        this.x('ghostty_search_set')(search, vt.enumValue('GhosttySearchOption', 'NEEDLE'), strPtr);
      } finally {
        vt.free(np, Math.max(1, bytes.length));
      }
      this.x('ghostty_search_run')(search);
      const B = 'GhosttySelectionBuffer';
      const S = 'GhosttySelection';
      const buf = this.scratch + 704;
      vt.u8().fill(0, buf, buf + vt.size(B));
      const rc = this.x('ghostty_search_get')(search, vt.enumValue('GhosttySearchData', 'MATCHES'), buf);
      if (rc !== OUT_OF_SPACE) return [];
      const n = vt.dv().getUint32(buf + vt.off(B, 'len'), true);
      if (!n) return [];
      const size = n * vt.size(S);
      const arr = vt.alloc(size);
      const out: number[] = [];
      try {
        const d = vt.dv();
        d.setUint32(buf + vt.off(B, 'ptr'), arr, true);
        d.setUint32(buf + vt.off(B, 'cap'), n, true);
        if (this.x('ghostty_search_get')(search, vt.enumValue('GhosttySearchData', 'MATCHES'), buf) !== SUCCESS) return [];
        const count = vt.dv().getUint32(buf + vt.off(B, 'len'), true);
        const startOff = vt.off(S, 'start');
        const sSize = vt.size(S);
        for (let i = 0; i < count; i++) {
          const pt = screenOf(vt, this.t, this.scratch, arr + i * sSize + startOff);
          if (pt) out.push(pt.y);
        }
      } finally {
        vt.free(arr, size);
      }
      return out;
    } finally {
      this.x('ghostty_search_free')(search);
    }
  }

  // ---- input ----

  /** The bytes a key sends, empty for none. */
  encodeKey(k: KeyInput): Uint8Array {
    return this.encoders.encodeKey(k);
  }

  /** The bytes a mouse event sends to a program that asked for them. */
  encodeMouse(m: MouseInput): Uint8Array {
    return this.encoders.encodeMouse(m, this.cols, this.rows, this.cellW, this.cellH);
  }

  /** Whether the program asked for bracketed pastes (DEC mode 2004). */
  get bracketedPaste(): boolean {
    return this.mode(2004);
  }

  /** Pasted text as the program should get it: bracketed when it asked,
   * unsafe control characters replaced, newlines as returns otherwise
   * (or collapsed to spaces when `safeNewlines` is set). */
  encodePaste(text: string, o?: { safeNewlines?: boolean }): Uint8Array {
    return this.encoders.encodePaste(text, this.mode(2004), o);
  }

  /** The focus report a program that asked for one gets, else nothing. */
  encodeFocus(focused: boolean): Uint8Array {
    if (!this.mode(1004)) return new Uint8Array();
    return this.encoders.encodeFocus(focused);
  }

  // ---- hyperlinks and selection ----

  /** The OSC 8 hyperlink of a viewport cell. */
  hyperlinkAt(col: number, row: number): string | undefined {
    return hyperlinkAt(this.vt, this.t, this.scratch, this.cols, this.rows, col, row);
  }

  /** A press of the left button at a cell (pixel position within the
   * surface for click counting); double and triple clicks select words and
   * lines. timeMs is the event's time. */
  selectPress(col: number, row: number, px: number, py: number, timeMs: number) {
    if (this.selection.press(col, row, px, py, timeMs, this.cols, this.rows, this.cellW)) this.selectionDirty = true;
  }

  selectDrag(col: number, row: number, px: number, py: number) {
    if (this.selection.drag(col, row, px, py, this.cols, this.rows, this.cellW, this.cellH)) this.selectionDirty = true;
  }

  selectRelease(col: number, row: number) {
    this.selection.release(col, row, this.cols, this.rows);
  }

  /** The drag wants the view scrolled: -1 up, 1 down, 0 not. */
  get autoscroll(): number {
    return this.selection.autoscroll;
  }

  /** One autoscroll step of a drag past an edge, continuing at the cell. */
  selectAutoscroll(col: number, row: number, px: number, py: number) {
    const beforeOffset = this.readScrollbarInto(this.sbScratch).offset;
    this.selection.autoscrollTick(col, row, px, py, this.cols, this.rows, this.cellW, this.cellH);
    if (this.readScrollbarInto(this.sbScratch).offset !== beforeOffset) this.contentDirty = true;
    else this.selectionDirty = true;
  }

  selectAll() {
    if (this.selection.selectAll()) this.selectionDirty = true;
  }

  clearSelection() {
    this.selection.clear();
    this.selectionDirty = true;
  }

  get hasSelection(): boolean {
    return this.selection.hasSelection;
  }

  /** The selected text, soft-wrapped lines joined; undefined without a selection. */
  selectionText(): string | undefined {
    return this.selection.selectionText();
  }

  // ---- find ----

  /** Starts a search for text (ASCII letters ignore case) without running a
   * blocking full-scrollback scan; advance with findTick() or findFeed().
   * An empty needle ends the search. */
  findStart(needle: string) {
    this.searcher.start(needle);
  }

  /** Whether the active search has finished scanning all scrollback pages. */
  findComplete(): boolean {
    return this.searcher.complete();
  }

  /** Advances an incremental search within `budgetMs` (and at least one step,
   * up to `maxPages` scrollback pages per call). Returns true when complete. */
  findTick(budgetMs = 4, maxPages = 8): boolean {
    return this.searcher.tick(budgetMs, maxPages);
  }

  /** Incrementally feeds newly written terminal output into the active search
   * and advances within `budgetMs`. Returns true when complete. */
  findFeed(budgetMs = 4, maxPages = 4): boolean {
    return this.searcher.feed(budgetMs, maxPages);
  }

  /** Looks for text (ASCII letters ignore case) in the screen and the
   * scrollback synchronously; an empty needle ends the search. */
  find(needle: string) {
    this.searcher.find(needle);
  }

  /** Brings the search up to date with new output. */
  findRefresh() {
    this.searcher.refresh();
  }

  /** Selects the next older (1) or newer (-1) match, scrolling to it. */
  findStep(dir: 1 | -1): boolean {
    const ok = this.searcher.step(dir);
    if (ok) this.contentDirty = true;
    return ok;
  }

  /** How many matches there are and which one is selected (0 is the newest). */
  findState(): { total: number; selected: number | undefined } {
    return this.searcher.state();
  }

  /** The matches on the screen as cells per row, and which is the selected one. */
  findMatches(): FindMatch[] {
    return this.searcher.matches(this.cols, this.rows);
  }
}
