// Lightweight, bounded in-node VT & OSC state tracker per live terminal:
// parses OSC 0/2 (window title), OSC 7 (cwd), and OSC 7501 (program status,
// records, reported flag, and turn counter), maintains a bounded screen +
// scrollback snapshot for `terminal.read` and `terminal.attach` first paint,
// and resolves the foreground process via `backend/machine/sys/proc.ts`.
import { readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import type { Foreground, Status } from '#shared/proto/hc/types.ts';
import { argvOf, cwdOf, parentOf, tpgidOf } from '../sys/proc.ts';

const MAX_SCROLLBACK_LINES = 2000;
const MAX_SCROLLBACK_BYTES = 512 * 1024;
const MAX_OSC_BYTES = 4096;
const MAX_CSI_BYTES = 128;
const MAX_STATUS_RECORDS = 32;
const MAX_FIELD_LEN = 512;
// Only persistent switches. Replaying cursor saves or screen switches as
// ordinary modes would overwrite the state we are restoring.
const paintModes = new Set([1, 9, 25, 1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 1016, 2004, 2026, 9001]);
// DEC Special Graphics charset (0x60..0x7e), matching libghostty-vt.
const DEC_GRAPHICS = '◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·';

const ParseMode = {
  Ground: 0,
  Esc: 1,
  EscIntermediate: 2,
  Csi: 3,
  Osc: 4,
  OscEsc: 5,
  StringSkip: 6,
  StringSkipEsc: 7,
} as const;
type ParseMode = (typeof ParseMode)[keyof typeof ParseMode];

export interface StatusSnapshot {
  status: Status | null;
  status_ms: number | null;
  records: Record<string, Status>;
  reported: boolean;
  turn: number;
}

export interface VtFeedDelta {
  titleChanged?: string;
  cwdChanged?: string;
  statusChanged?: StatusSnapshot;
}

export interface ParsedOsc7501 {
  scope: string | null;
  clear: boolean;
  status: Status | null;
}

interface GridState {
  lines: string[][];
  pendingWrap: boolean;
  autoWrap: boolean;
  originMode: boolean;
  insertMode: boolean;
  scrollTop: number;
  scrollBottom: number;
  // A wrapped row continues on the next row after this many cells.
  wraps: WeakMap<string[], number>;
  row: number;
  col: number;
  savedRow: number;
  savedCol: number;
  savedWrap: boolean;
  savedOrigin: boolean;
}

const blankRow = (cols: number): string[] => new Array<string>(cols).fill(' ');
const makeGrid = (cols: number, rows: number): GridState => ({
  pendingWrap: false,
  autoWrap: true,
  originMode: false,
  insertMode: false,
  scrollTop: 0,
  scrollBottom: Math.max(0, rows - 1),
  wraps: new WeakMap(),
  lines: Array.from({ length: rows }, () => blankRow(cols)),
  row: 0,
  col: 0,
  savedRow: 0,
  savedCol: 0,
  savedWrap: false,
  savedOrigin: false,
});
const makeTabStops = (cols: number, prev?: Uint8Array): Uint8Array => {
  const stops = new Uint8Array(cols);
  const keep = prev ? Math.min(prev.length, cols) : 0;
  for (let i = 0; i < keep; i++) stops[i] = prev![i]!;
  for (let i = keep; i < cols; i++) stops[i] = i > 0 && i % 8 === 0 ? 1 : 0;
  return stops;
};
const clampField = (s: string): string => (s.length > MAX_FIELD_LEN ? s.slice(0, MAX_FIELD_LEN) : s);
const clampDim = (n: number, fallback: number): number => Math.max(1, Math.min(65535, Math.trunc(n) || fallback));

// Erasing either half of a wide glyph clears both cells.
function erase(row: string[], start: number, end: number) {
  if (start >= end) return;
  if (row[start] === '') start--;
  if (row[end] === '') end++;
  row.fill(' ', Math.max(0, start), Math.min(row.length, end));
}

function trimLine(row: readonly string[]): string {
  let end = row.length;
  while (end > 0 && row[end - 1] === ' ') end--;
  return end === 0 ? '' : row.slice(0, end).join('');
}

function wrappedText(row: readonly string[], wrapLen: number): string {
  return wrapLen <= 0 ? '' : row.slice(0, Math.min(wrapLen, row.length)).join('');
}

function stringToCells(text: string): string[] {
  const cells: string[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    const width = code < 128 ? 1 : Bun.stringWidth(ch);
    if (code >= 128 && cells.length > 0) {
      let at = cells.length - 1;
      if (cells[at] === '') at--;
      const prev = cells[at];
      if (prev && (!width || code === 0x20e3 || (code >= 0x1f3fb && code <= 0x1f3ff) || prev.endsWith('\u200d'))) {
        const cluster = prev + ch;
        const wasWide = cells[at + 1] === '';
        cells[at] = cluster;
        if (!wasWide && Bun.stringWidth(cluster) >= 2) cells.push('');
        continue;
      }
      if (!width) continue;
    }
    cells.push(ch);
    if (width === 2) cells.push('');
  }
  return cells;
}

/** Parses OSC 7 `file://<host><path>` into a decoded absolute path, or null. */
export function parseOsc7Cwd(payload: string): string | null {
  if (!payload.startsWith('file://')) return null;
  const slash = payload.indexOf('/', 'file://'.length);
  if (slash < 0) return null;
  const rawPath = payload.slice(slash);
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // keep rawPath
  }
  return decoded.startsWith('/') && !decoded.includes('\0') && decoded.length <= 4096 ? decoded : null;
}

/** Parses an OSC 7501 payload (`state=working;app=...` or JSON object). */
export function parseOsc7501(raw: string): ParsedOsc7501 | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'clear') return { scope: null, clear: true, status: null };

  let kv: Record<string, unknown> = {};
  if (trimmed.startsWith('{')) {
    try {
      const obj: unknown = JSON.parse(trimmed);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      kv = obj as Record<string, unknown>;
    } catch {
      return null;
    }
  } else {
    for (const part of trimmed.split(';')) {
      const p = part.trim();
      if (!p) continue;
      const eq = p.indexOf('=');
      if (eq < 0) {
        if (p === 'clear') return { scope: null, clear: true, status: null };
        continue;
      }
      const k = p.slice(0, eq).trim().toLowerCase();
      if (k) kv[k] = p.slice(eq + 1).trim();
    }
  }

  const str = (key: string): string | undefined => (typeof kv[key] === 'string' ? clampField(kv[key] as string) : undefined);
  const scope = str('scope') ?? str('id') ?? str('key') ?? null;
  const stateRaw = str('state');
  if (stateRaw === undefined) return null;
  if (stateRaw === '' || stateRaw === 'clear') return { scope: scope || null, clear: true, status: null };

  const status: Status = { state: stateRaw };
  const kind = str('kind');
  const app = str('app');
  const title = str('title');
  const msg = str('msg') ?? str('message');
  if (kind !== undefined) status.kind = kind || null;
  if (app !== undefined) status.app = app;
  if (title !== undefined) status.title = title;
  if (msg !== undefined) status.msg = msg;

  const rawProg = kv.progress;
  if (typeof rawProg === 'number' && Number.isFinite(rawProg)) status.progress = rawProg;
  else if (typeof rawProg === 'string' && rawProg !== '') {
    const n = Number(rawProg);
    if (Number.isFinite(n)) status.progress = n;
  } else if (rawProg === null || rawProg === '') {
    status.progress = null;
  }
  return { scope: scope || null, clear: false, status };
}

/** Bounded virtual terminal + OSC tracker for one managed terminal. */
export class VtTracker {
  cols: number;
  rows: number;
  title: string;
  cwd: string;
  /** The program reported its directory (OSC 7): it, not the process's, is the terminal's. */
  cwdReported = false;
  private readonly switches = new Map<number, boolean>();
  private bytesFed = 0;
  private resized = false;

  private primary: GridState;
  // Mode 47 keeps the alternate grid across visits. Keep at most one,
  // whether visible or parked, and never add its rows to scrollback.
  private alt: GridState | null = null;
  private parked: GridState | null = null;
  private readonly scrollback: string[] = [];
  private readonly scrollbackWrap: boolean[] = [];
  private historyStart = 0;
  private historyCount = 0;
  private scrollbackBytes = 0;
  private tabStops: Uint8Array;
  private lnm = false;
  private g0DecGfx = false;
  private g1DecGfx = false;
  private useG1 = false;
  private lastGraphic = '';
  private mode: ParseMode = ParseMode.Ground;
  private escInter = '';
  private csiBuf = '';
  private oscBuf = '';
  private oscDropped = false;
  private readonly utf8 = new TextDecoder('utf-8', { fatal: false });

  private _status: Status | null = null;
  private _statusMs: number | null = null;
  private _records: Record<string, Status> = {};
  private _reported = false;
  private _turn = 0;

  constructor(cols: number, rows: number, initial: { title?: string; cwd?: string } = {}) {
    this.cols = clampDim(cols, 80);
    this.rows = clampDim(rows, 24);
    this.primary = makeGrid(this.cols, this.rows);
    this.tabStops = makeTabStops(this.cols);
    this.title = initial.title ?? '';
    this.cwd = initial.cwd ?? '';
  }

  get altScreen(): boolean {
    return this.alt !== null;
  }

  statusSnapshot(): StatusSnapshot {
    const records: Record<string, Status> = {};
    for (const [k, v] of Object.entries(this._records)) records[k] = { ...v };
    return {
      status: this._status ? { ...this._status } : null,
      status_ms: this._statusMs,
      records,
      reported: this._reported,
      turn: this._turn,
    };
  }

  /** Resizes the virtual screen grid, clamping cursor coordinates. */
  resize(cols: number, rows: number): void {
    const nextCols = clampDim(cols, this.cols);
    const nextRows = clampDim(rows, this.rows);
    if (nextCols === this.cols && nextRows === this.rows) return;
    if (this.bytesFed) this.resized = true;
    this.cols = nextCols;
    this.rows = nextRows;
    this.tabStops = makeTabStops(nextCols, this.tabStops);
    this.resizeGrid(this.primary, nextCols, nextRows);
    const alternate = this.alt ?? this.parked;
    if (alternate) this.resizeGrid(alternate, nextCols, nextRows);
  }

  private resizeGrid(g: GridState, cols: number, rows: number): void {
    const oldRows = g.lines.length;
    const resized: string[][] = [];
    let cursor = -1;
    let start = 0;
    let count = 0;
    // Even a very narrow resize retains at most one screen of cell arrays.
    // Retire rows before the cursor and discard overflow below it.
    const append = (line: string[]) => {
      if (count - start === rows) {
        if (start === cursor) return;
        const removed = resized[start % rows]!;
        if (g === this.primary) {
          const wrapLen = g.wraps.get(removed);
          this.pushScrollback(wrapLen !== undefined ? wrappedText(removed, wrapLen) : trimLine(removed), wrapLen !== undefined);
        }
        start++;
      }
      resized[count++ % rows] = line;
    };
    let column = 0;
    let pending = false;
    let used = oldRows;
    while (used > g.row + 1 && !trimLine(g.lines[used - 1]!)) used--;

    const srcLines: string[][] = [];
    let cursorRow = g.row;
    if (g === this.primary && this.historyCount > 0) {
      const pulled: Array<{ line: string; wrapped: boolean }> = [];
      if (rows > oldRows && g.row === oldRows - 1) {
        let want = rows - oldRows;
        while (want > 0 && this.historyCount > 0) {
          const item = this.popScrollback();
          if (!item) break;
          pulled.push(item);
          want--;
        }
      }
      // Pull any soft-wrapped prefix continuing into the topmost row so reflow unwraps whole lines.
      while (this.historyCount > 0 && this.peekScrollbackWrap()) {
        const item = this.popScrollback();
        if (!item) break;
        pulled.push(item);
      }
      for (let i = pulled.length - 1; i >= 0; i--) {
        const item = pulled[i]!;
        const cells = stringToCells(item.line);
        if (item.wrapped) g.wraps.set(cells, cells.length);
        srcLines.push(cells);
      }
      cursorRow += pulled.length;
    }
    for (let r = 0; r < used; r++) srcLines.push(g.lines[r]!);

    let out = blankRow(cols);
    let x = 0;
    const wrap = () => {
      g.wraps.set(out, x);
      append(out);
      out = blankRow(cols);
      x = 0;
    };
    for (let r = 0; r < srcLines.length; r++) {
      const old = srcLines[r]!;
      const continued = g === this.primary ? g.wraps.get(old) : undefined;
      let length = continued ?? old.length;
      if (continued === undefined) while (length && old[length - 1] === ' ') length--;
      const caret = r === cursorRow ? g.col + Number(g.pendingWrap) : -1;
      length = Math.max(length, caret);
      for (let c = 0; c <= length; c++) {
        const wide = old[c + 1] === '';
        // A two-cell glyph cannot fit in a one-column terminal. Ghostty
        // keeps a blank in its place, preserving the next glyph's position.
        const cell = wide && cols === 1 ? ' ' : old[c];
        const width = wide && cols > 1 ? 2 : 1;
        if (c < length && cell !== '' && x + width > cols && g === this.primary && x) wrap();
        if (c === caret) {
          cursor = count;
          column = Math.min(x, cols - 1);
          pending = x === cols && g.autoWrap;
        }
        if (c === length || cell === '' || cell === undefined || x + width > cols) continue;
        out[x++] = cell;
        if (width === 2) out[x++] = '';
      }
      if (continued === undefined || r === srcLines.length - 1) {
        append(out);
        out = blankRow(cols);
        x = 0;
      }
    }
    g.lines = Array.from({ length: rows }, (_, i) => (i < count - start ? resized[(start + i) % rows]! : blankRow(cols)));
    g.row = Math.max(0, cursor - start);
    g.col = column;
    g.pendingWrap = pending;
    g.scrollTop = 0;
    g.scrollBottom = Math.max(0, rows - 1);
    g.savedRow = Math.min(g.savedRow, rows - 1);
    g.savedWrap = g.savedWrap && g.savedCol === cols - 1;
    g.savedCol = Math.min(g.savedCol, cols - 1);
  }

  private active(): GridState {
    return this.alt ?? this.primary;
  }

  /** Feeds raw PTY bytes into the VT & OSC parser and returns state deltas. */
  feed(chunk: Uint8Array): VtFeedDelta {
    const delta: VtFeedDelta = {};
    if (chunk.byteLength === 0) return delta;
    this.bytesFed += chunk.byteLength;
    const text = this.utf8.decode(chunk, { stream: true });

    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      if (this.mode === ParseMode.Ground) this.handleGround(ch, code);
      else if (this.mode === ParseMode.Esc) this.handleEsc(ch, code);
      else if (this.mode === ParseMode.EscIntermediate) {
        if (code === 0x1b) {
          this.escInter = '';
          this.mode = ParseMode.Esc;
        } else if (code === 0x18 || code === 0x1a) {
          this.escInter = '';
          this.mode = ParseMode.Ground;
        } else if (code < 0x20) {
          this.handleControl(this.active(), code);
        } else if (code >= 0x20 && code <= 0x2f) {
          if (this.escInter.length < 4) this.escInter += ch;
        } else {
          if (this.escInter === '(') this.g0DecGfx = ch === '0';
          else if (this.escInter === ')') this.g1DecGfx = ch === '0';
          this.escInter = '';
          this.mode = ParseMode.Ground;
        }
      } else if (this.mode === ParseMode.Csi) {
        if (code === 0x18 || code === 0x1a || code === 0x1b) {
          this.csiBuf = '';
          this.mode = code === 0x1b ? ParseMode.Esc : ParseMode.Ground;
        } else if (code < 0x20) {
          this.handleControl(this.active(), code);
        } else if (code >= 0x40 && code <= 0x7e) {
          this.executeCsi(this.csiBuf, ch);
          this.csiBuf = '';
          this.mode = ParseMode.Ground;
        } else if (this.csiBuf.length < MAX_CSI_BYTES) {
          this.csiBuf += ch;
        }
      } else if (this.mode === ParseMode.Osc) {
        if (code === 0x07) {
          this.finishOsc(delta);
          this.mode = ParseMode.Ground;
        } else if (code === 0x1b) this.mode = ParseMode.OscEsc;
        else if (code === 0x18 || code === 0x1a) {
          this.oscBuf = '';
          this.oscDropped = false;
          this.mode = ParseMode.Ground;
        } else if (!this.oscDropped) {
          if (this.oscBuf.length + 1 > MAX_OSC_BYTES) {
            this.oscBuf = '';
            this.oscDropped = true;
          } else this.oscBuf += ch;
        }
      } else if (this.mode === ParseMode.OscEsc) {
        if (ch === '\\') {
          this.finishOsc(delta);
          this.mode = ParseMode.Ground;
        } else {
          this.oscBuf = '';
          this.oscDropped = false;
          this.mode = ParseMode.Esc;
          if (code !== 0x1b) this.handleEsc(ch, code);
        }
      } else if (this.mode === ParseMode.StringSkip) {
        // DCS, SOS, PM and APC end on ST (ESC \), CAN or SUB — never BEL.
        if (code === 0x18 || code === 0x1a) this.mode = ParseMode.Ground;
        else if (code === 0x1b) this.mode = ParseMode.StringSkipEsc;
      } else if (this.mode === ParseMode.StringSkipEsc) {
        if (ch === '\\') this.mode = ParseMode.Ground;
        else {
          this.mode = ParseMode.Esc;
          if (code !== 0x1b) this.handleEsc(ch, code);
        }
      }
    }
    return delta;
  }

  private handleControl(g: GridState, code: number): void {
    if (code === 0x0d) {
      g.pendingWrap = false;
      g.col = 0;
    } else if (code === 0x0a || code === 0x0b || code === 0x0c) {
      g.pendingWrap = false;
      if (this.lnm) g.col = 0;
      this.lineFeed(g);
    } else if (code === 0x08) {
      g.pendingWrap = false;
      g.col = Math.max(0, g.col - 1);
    } else if (code === 0x09) {
      this.tabForward(g, 1);
    } else if (code === 0x0e) {
      this.useG1 = true;
    } else if (code === 0x0f) {
      this.useG1 = false;
    }
  }

  private tabForward(g: GridState, count: number): void {
    if (g.pendingWrap) return;
    for (let n = 0; n < count; n++) {
      let next = this.cols - 1;
      for (let c = g.col + 1; c < this.cols; c++) {
        if (this.tabStops[c]) {
          next = c;
          break;
        }
      }
      g.col = next;
      if (g.col >= this.cols - 1) break;
    }
  }

  private tabBackward(g: GridState, count: number): void {
    if (g.pendingWrap) return;
    for (let n = 0; n < count; n++) {
      let prev = 0;
      for (let c = g.col - 1; c >= 0; c--) {
        if (this.tabStops[c]) {
          prev = c;
          break;
        }
      }
      g.col = prev;
      if (g.col === 0) break;
    }
  }

  private insertBlankChars(row: string[], col: number, count: number): void {
    if (count <= 0) return;
    const n = Math.min(count, this.cols - col);
    if (row[col] === '') erase(row, col, col + 1);
    if (row[this.cols - n] === '') erase(row, this.cols - n, this.cols);
    row.splice(col, 0, ...blankRow(n));
    row.length = this.cols;
  }

  private writeGraphic(g: GridState, ch: string, width: number): void {
    if (width > this.cols) {
      // A two-cell glyph cannot fit in a one-column terminal. Ghostty writes a
      // blank placeholder cell (wrapping first if pending) and sets pendingWrap.
      if (g.pendingWrap) {
        g.wraps.set(g.lines[g.row]!, this.cols);
        g.col = 0;
        this.lineFeed(g);
      }
      g.lines[g.row]![0] = ' ';
      g.col = 0;
      g.pendingWrap = g.autoWrap;
      return;
    }
    if (g.pendingWrap || g.col + width > this.cols) {
      if (!g.autoWrap && width > 1) return;
      g.wraps.set(g.lines[g.row]!, g.pendingWrap ? this.cols : g.col);
      g.col = 0;
      this.lineFeed(g);
    }
    const row = g.lines[g.row]!;
    if (g.insertMode) this.insertBlankChars(row, g.col, width);
    if (row[g.col] === '' && g.col > 0) row[g.col - 1] = ' ';
    if (row[g.col + width] === '') row[g.col + width] = ' ';
    row[g.col] = ch;
    if (width === 2) row[g.col + 1] = '';
    g.col += width;
    g.pendingWrap = g.autoWrap && g.col === this.cols;
    g.col = Math.min(g.col, this.cols - 1);
  }

  private handleGround(ch: string, code: number): void {
    const g = this.active();
    if (code === 0x1b) {
      this.mode = ParseMode.Esc;
      return;
    }
    if (code < 0x20) {
      this.handleControl(g, code);
      return;
    }
    if (code === 0x7f) return;
    if (code < 128) {
      if (code >= 0x60 && code <= 0x7e && (this.useG1 ? this.g1DecGfx : this.g0DecGfx)) {
        ch = DEC_GRAPHICS[code - 0x60]!;
      }
      this.lastGraphic = ch;
      this.writeGraphic(g, ch, 1);
      return;
    }
    let width = Bun.stringWidth(ch);
    const line = g.lines[g.row]!;
    let at = g.pendingWrap ? g.col : g.col - 1;
    if (line[at] === '') at--;
    const prev = line[at];
    if (prev && (!width || code === 0x20e3 || (code >= 0x1f3fb && code <= 0x1f3ff) || prev.endsWith('\u200d'))) {
      if (prev.length + ch.length > MAX_FIELD_LEN) return;
      const cluster = prev + ch;
      const wasWide = line[at + 1] === '';
      if (wasWide || Bun.stringWidth(cluster) < 2) {
        line[at] = cluster;
        return;
      }
      // A presentation selector or enclosing keycap can widen the preceding cell.
      // Repaint it through the same wrap and continuation logic as a wide glyph.
      line[at] = ' ';
      g.col = at;
      g.pendingWrap = false;
      ch = cluster;
      width = 2;
    } else {
      if (!width) return;
      this.lastGraphic = ch;
    }
    this.writeGraphic(g, ch, width);
  }

  private handleEsc(ch: string, code: number): void {
    const g = this.active();
    if (code === 0x1b) return;
    if (code === 0x18 || code === 0x1a) {
      this.mode = ParseMode.Ground;
      return;
    }
    if (code < 0x20) {
      this.handleControl(g, code);
      return;
    }
    if (ch === '[') {
      this.csiBuf = '';
      this.mode = ParseMode.Csi;
    } else if (ch === ']') {
      this.oscBuf = '';
      this.oscDropped = false;
      this.mode = ParseMode.Osc;
    } else if (ch === 'P' || ch === 'X' || ch === '^' || ch === '_') {
      this.mode = ParseMode.StringSkip;
    } else if (ch === '7') {
      this.saveCursor(g);
      this.mode = ParseMode.Ground;
    } else if (ch === '8') {
      this.restoreCursor(g);
      this.mode = ParseMode.Ground;
    } else if (ch === 'D') {
      g.pendingWrap = false;
      this.lineFeed(g);
      this.mode = ParseMode.Ground;
    } else if (ch === 'E') {
      g.pendingWrap = false;
      g.col = 0;
      this.lineFeed(g);
      this.mode = ParseMode.Ground;
    } else if (ch === 'H') {
      this.tabStops[g.col] = 1;
      this.mode = ParseMode.Ground;
    } else if (ch === 'M') {
      g.pendingWrap = false;
      if (g.row === g.scrollTop) this.scrollDown(g, 1);
      else if (g.row > 0) g.row--;
      this.mode = ParseMode.Ground;
    } else if (ch === 'c') {
      this.switches.clear();
      this.alt = null;
      this.parked = null;
      this.clearHistory();
      this.primary = makeGrid(this.cols, this.rows);
      this.tabStops = makeTabStops(this.cols);
      this.lnm = false;
      this.g0DecGfx = false;
      this.g1DecGfx = false;
      this.useG1 = false;
      this.lastGraphic = '';
      this.mode = ParseMode.Ground;
    } else if (code >= 0x20 && code <= 0x2f) {
      this.escInter = ch;
      this.mode = ParseMode.EscIntermediate;
    } else {
      this.mode = ParseMode.Ground;
    }
  }

  private lineFeed(g: GridState): void {
    if (g.row === g.scrollBottom) this.scrollUp(g, 1);
    else if (g.row < this.rows - 1) g.row++;
  }

  private scrollUp(g: GridState, count: number): void {
    const top = g.scrollTop;
    const bottom = g.scrollBottom;
    const height = bottom - top + 1;
    const n = Math.min(count, height);
    const fullTop = top === 0 && g === this.primary;
    const fullScreen = top === 0 && bottom === this.rows - 1;
    for (let i = 0; i < n; i++) {
      const removed = fullScreen ? g.lines.shift()! : g.lines.splice(top, 1)[0]!;
      const wrapLen = g.wraps.get(removed);
      if (fullTop) {
        this.pushScrollback(wrapLen !== undefined ? wrappedText(removed, wrapLen) : trimLine(removed), wrapLen !== undefined);
      }
      g.wraps.delete(removed);
      removed.fill(' ');
      if (fullScreen) g.lines.push(removed);
      else g.lines.splice(bottom, 0, removed);
    }
  }

  private scrollDown(g: GridState, count: number): void {
    const top = g.scrollTop;
    const bottom = g.scrollBottom;
    const height = bottom - top + 1;
    const n = Math.min(count, height);
    const fullScreen = top === 0 && bottom === this.rows - 1;
    for (let i = 0; i < n; i++) {
      const removed = fullScreen ? g.lines.pop()! : g.lines.splice(bottom, 1)[0]!;
      g.wraps.delete(removed);
      removed.fill(' ');
      if (fullScreen) g.lines.unshift(removed);
      else g.lines.splice(top, 0, removed);
    }
  }

  private pushScrollback(line: string, wrapped = false): void {
    const bytes = Buffer.byteLength(line, 'utf8') + 1;
    while (this.historyCount && (this.historyCount === MAX_SCROLLBACK_LINES || this.scrollbackBytes + bytes > MAX_SCROLLBACK_BYTES)) {
      const dropped = this.scrollback[this.historyStart]!;
      this.scrollbackBytes -= Buffer.byteLength(dropped, 'utf8') + 1;
      this.scrollback[this.historyStart] = '';
      this.scrollbackWrap[this.historyStart] = false;
      this.historyStart = (this.historyStart + 1) % MAX_SCROLLBACK_LINES;
      this.historyCount--;
    }
    if (bytes > MAX_SCROLLBACK_BYTES) return;
    const idx = (this.historyStart + this.historyCount) % MAX_SCROLLBACK_LINES;
    this.scrollback[idx] = line;
    this.scrollbackWrap[idx] = wrapped;
    this.historyCount++;
    this.scrollbackBytes += bytes;
  }

  private peekScrollbackWrap(): boolean {
    if (!this.historyCount) return false;
    const idx = (this.historyStart + this.historyCount - 1) % MAX_SCROLLBACK_LINES;
    return this.scrollbackWrap[idx] === true;
  }

  private popScrollback(): { line: string; wrapped: boolean } | null {
    if (!this.historyCount) return null;
    const idx = (this.historyStart + this.historyCount - 1) % MAX_SCROLLBACK_LINES;
    const line = this.scrollback[idx]!;
    const wrapped = this.scrollbackWrap[idx] === true;
    this.scrollback[idx] = '';
    this.scrollbackWrap[idx] = false;
    this.historyCount--;
    this.scrollbackBytes = Math.max(0, this.scrollbackBytes - (Buffer.byteLength(line, 'utf8') + 1));
    return { line, wrapped };
  }

  private clearHistory() {
    this.scrollback.length = 0;
    this.scrollbackWrap.length = 0;
    this.historyStart = this.historyCount = this.scrollbackBytes = 0;
  }

  private saveCursor(g: GridState) {
    g.savedRow = g.row;
    g.savedCol = g.col;
    g.savedWrap = g.pendingWrap;
    g.savedOrigin = g.originMode;
  }

  private restoreCursor(g: GridState) {
    g.row = Math.min(g.savedRow, this.rows - 1);
    g.col = Math.min(g.savedCol, this.cols - 1);
    g.pendingWrap = g.savedWrap && g.col === this.cols - 1;
    g.originMode = g.savedOrigin;
  }

  private switchScreen(mode: number, on: boolean) {
    const from = this.active();
    if (on) {
      if (mode === 1049 && !this.alt) this.saveCursor(this.primary);
      this.alt = mode === 1049 ? makeGrid(this.cols, this.rows) : (this.alt ?? this.parked ?? makeGrid(this.cols, this.rows));
      this.parked = null;
    } else {
      if (!this.alt) return;
      this.parked = mode === 1047 ? null : this.alt;
      this.alt = null;
      if (mode === 1049) {
        this.restoreCursor(this.primary);
        return;
      }
    }
    const to = this.active();
    to.row = from.row;
    to.col = from.col;
    to.pendingWrap = from.pendingWrap;
    to.autoWrap = from.autoWrap;
  }

  private executeCsi(raw: string, final: string): void {
    const g = this.active();
    // Parse VT500 CSI structure: optional private prefix (<=>?), parameter bytes (0-9;:),
    // optional intermediate bytes (0x20..0x2f). Never strip private prefixes or
    // intermediates onto unrelated standard CSI handlers (e.g. Kitty `CSI > 1 u` vs `CSI u`).
    let idx = 0;
    let prefix = '';
    if (idx < raw.length) {
      const c = raw.charCodeAt(idx);
      if (c >= 0x3c && c <= 0x3f) {
        prefix = raw[idx++]!;
      }
    }
    const paramStart = idx;
    while (idx < raw.length) {
      const c = raw.charCodeAt(idx);
      if (c >= 0x30 && c <= 0x3b) idx++;
      else break;
    }
    const paramStr = raw.slice(paramStart, idx);
    const interStart = idx;
    while (idx < raw.length) {
      const c = raw.charCodeAt(idx);
      if (c >= 0x20 && c <= 0x2f) idx++;
      else return; // Malformed byte inside CSI.
    }
    const inter = raw.slice(interStart);

    if (prefix === '?' && inter === '') {
      if (final === 'h' || final === 'l') {
        const on = final === 'h';
        for (const m of paramStr.split(';').map((s) => Number.parseInt(s, 10))) {
          const grid = this.active();
          if (m === 1049 || m === 1047 || m === 47) this.switchScreen(m, on);
          else if (m === 1048) {
            if (on) this.saveCursor(grid);
            else this.restoreCursor(grid);
          } else if (m === 6) {
            grid.originMode = on;
            grid.row = on ? grid.scrollTop : 0;
            grid.col = 0;
            grid.pendingWrap = false;
          } else if (m === 7) {
            grid.autoWrap = on;
            grid.pendingWrap = false;
          } else if (paintModes.has(m)) {
            // Mouse protocols take precedence in the order the program set them.
            this.switches.delete(m);
            this.switches.set(m, on);
          }
        }
      }
      return;
    }
    if (prefix === '' && inter === '!' && final === 'p') {
      // DECSTR: soft terminal reset (preserves current cursor position).
      g.scrollTop = 0;
      g.scrollBottom = Math.max(0, this.rows - 1);
      g.originMode = false;
      g.autoWrap = true;
      g.insertMode = false;
      g.savedRow = 0;
      g.savedCol = 0;
      g.savedWrap = false;
      g.savedOrigin = false;
      this.g0DecGfx = false;
      this.g1DecGfx = false;
      this.useG1 = false;
      return;
    }
    if (prefix !== '' || inter !== '') return;

    const nums = paramStr === '' ? [] : paramStr.split(';').map((s) => (s === '' ? 0 : Number.parseInt(s, 10) || 0));
    const p1 = (def: number) => (nums[0] && nums[0] > 0 ? nums[0] : def);
    const p2 = (def: number) => (nums[1] && nums[1] > 0 ? nums[1] : def);
    const row = g.lines[g.row]!;

    if (final === 'J' && nums[0] === 3) {
      if (g === this.primary) this.clearHistory();
      return;
    }
    if ('ABCDEFG`adefHJKLMP@XSTru'.includes(final)) g.pendingWrap = false;
    if (final === 'h' || final === 'l') {
      const on = final === 'h';
      for (const m of nums) {
        if (m === 4) g.insertMode = on;
        else if (m === 20) this.lnm = on;
      }
    } else if (final === 'A') {
      const minRow = g.row >= g.scrollTop ? g.scrollTop : 0;
      g.row = Math.max(minRow, g.row - p1(1));
    } else if (final === 'B' || final === 'e') {
      const maxRow = g.row <= g.scrollBottom ? g.scrollBottom : this.rows - 1;
      g.row = Math.min(maxRow, g.row + p1(1));
    } else if (final === 'C' || final === 'a') {
      g.col = Math.min(this.cols - 1, g.col + p1(1));
    } else if (final === 'D') {
      g.col = Math.max(0, g.col - p1(1));
    } else if (final === 'E') {
      const maxRow = g.row <= g.scrollBottom ? g.scrollBottom : this.rows - 1;
      g.row = Math.min(maxRow, g.row + p1(1));
      g.col = 0;
    } else if (final === 'F') {
      const minRow = g.row >= g.scrollTop ? g.scrollTop : 0;
      g.row = Math.max(minRow, g.row - p1(1));
      g.col = 0;
    } else if (final === 'G' || final === '`') {
      g.col = Math.max(0, Math.min(this.cols - 1, p1(1) - 1));
    } else if (final === 'd') {
      const targetRow = g.originMode ? Math.min(g.scrollBottom, g.scrollTop + p1(1) - 1) : Math.min(this.rows - 1, p1(1) - 1);
      g.row = Math.max(0, targetRow);
    } else if (final === 'H' || final === 'f') {
      const targetRow = g.originMode ? Math.min(g.scrollBottom, g.scrollTop + p1(1) - 1) : Math.min(this.rows - 1, p1(1) - 1);
      g.row = Math.max(0, targetRow);
      g.col = Math.max(0, Math.min(this.cols - 1, p2(1) - 1));
    } else if (final === 'I') {
      this.tabForward(g, p1(1));
    } else if (final === 'Z') {
      this.tabBackward(g, p1(1));
    } else if (final === 'g') {
      const mode = nums[0] ?? 0;
      if (mode === 0) this.tabStops[g.col] = 0;
      else if (mode === 3) this.tabStops.fill(0);
    } else if (final === 'b') {
      if (this.lastGraphic) {
        const repeat = Math.min(p1(1), this.cols * this.rows);
        const w = this.lastGraphic.codePointAt(0)! < 128 ? 1 : Bun.stringWidth(this.lastGraphic);
        if (w > 0) for (let i = 0; i < repeat; i++) this.writeGraphic(g, this.lastGraphic, w);
      }
    } else if (final === 'r') {
      const top = Math.max(0, p1(1) - 1);
      const bottom = Math.min(this.rows - 1, (nums[1] && nums[1] > 0 ? nums[1] : this.rows) - 1);
      if (top < bottom) {
        g.scrollTop = top;
        g.scrollBottom = bottom;
        g.row = g.originMode ? top : 0;
        g.col = 0;
      }
    } else if (final === 'J') {
      const mode = nums[0] ?? 0;
      if (mode === 0) {
        g.wraps.delete(row);
        erase(row, g.col, this.cols);
        for (let r = g.row + 1; r < this.rows; r++) g.lines[r] = blankRow(this.cols);
      } else if (mode === 1) {
        for (let r = 0; r < g.row; r++) g.lines[r] = blankRow(this.cols);
        erase(row, 0, g.col + 1);
      } else if (mode === 2) {
        for (let r = 0; r < this.rows; r++) g.lines[r] = blankRow(this.cols);
      }
    } else if (final === 'K') {
      const mode = nums[0] ?? 0;
      if (mode !== 1) g.wraps.delete(row);
      const start = mode === 0 ? g.col : 0;
      const end = mode === 1 ? Math.min(g.col + 1, this.cols) : this.cols;
      erase(row, start, end);
    } else if (final === 'L') {
      if (g.row >= g.scrollTop && g.row <= g.scrollBottom) {
        const n = Math.min(p1(1), g.scrollBottom - g.row + 1);
        for (let i = 0; i < n; i++) {
          const removed = g.lines.splice(g.scrollBottom, 1)[0]!;
          g.wraps.delete(removed);
          g.lines.splice(g.row, 0, blankRow(this.cols));
        }
      }
    } else if (final === 'M') {
      if (g.row >= g.scrollTop && g.row <= g.scrollBottom) {
        const n = Math.min(p1(1), g.scrollBottom - g.row + 1);
        const removed = g.lines.splice(g.row, n);
        for (const r of removed) g.wraps.delete(r);
        for (let i = 0; i < n; i++) g.lines.splice(g.scrollBottom - n + 1 + i, 0, blankRow(this.cols));
      }
    } else if (final === 'P') {
      g.wraps.delete(row);
      const n = Math.min(p1(1), this.cols - g.col);
      erase(row, g.col, g.col + n);
      row.splice(g.col, n);
      for (let i = 0; i < n; i++) row.push(' ');
    } else if (final === '@') {
      this.insertBlankChars(row, g.col, p1(1));
    } else if (final === 'X') {
      g.wraps.delete(row);
      erase(row, g.col, Math.min(this.cols, g.col + p1(1)));
    } else if (final === 'S') {
      this.scrollUp(g, p1(1));
    } else if (final === 'T') {
      // CSI Ps;Ps;Ps;Ps;Ps T is highlight mouse tracking, not Scroll Down.
      if (nums.length <= 1) this.scrollDown(g, p1(1));
    } else if (final === 's') {
      this.saveCursor(g);
    } else if (final === 'u') {
      this.restoreCursor(g);
    }
  }

  private finishOsc(delta: VtFeedDelta): void {
    const raw = this.oscBuf;
    const dropped = this.oscDropped;
    this.oscBuf = '';
    this.oscDropped = false;
    if (dropped || !raw) return;
    const semi = raw.indexOf(';');
    if (semi < 0) return;
    const code = raw.slice(0, semi);
    const payload = raw.slice(semi + 1);

    if (code === '0' || code === '2') {
      const next = clampField(payload);
      if (next !== this.title) {
        this.title = next;
        delta.titleChanged = next;
      }
    } else if (code === '7') {
      const cwd = parseOsc7Cwd(payload);
      if (cwd) this.cwdReported = true;
      if (cwd && cwd !== this.cwd) {
        this.cwd = cwd;
        delta.cwdChanged = cwd;
      }
    } else if (code === '7501') {
      const parsed = parseOsc7501(payload);
      if (parsed) this.applyStatus(parsed, delta);
    }
  }

  private applyStatus(parsed: ParsedOsc7501, delta: VtFeedDelta): void {
    const prevState = this._status?.state ?? '';
    this._reported = true;
    this._statusMs = Date.now();
    if (parsed.scope) {
      if (parsed.clear || !parsed.status) delete this._records[parsed.scope];
      else {
        if (!(parsed.scope in this._records) && Object.keys(this._records).length >= MAX_STATUS_RECORDS) {
          const oldest = Object.keys(this._records)[0];
          if (oldest) delete this._records[oldest];
        }
        this._records[parsed.scope] = parsed.status;
      }
    } else if (parsed.clear || !parsed.status) {
      this._status = null;
    } else {
      this._status = parsed.status;
      if (parsed.status.state === 'done' && prevState !== 'done') this._turn++;
    }
    delta.statusChanged = this.statusSnapshot();
  }

  /** Visible screen lines joined by `\n`, each line right-trimmed. */
  screenText(): string {
    const lines = this.active().lines.map(trimLine);
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
  }

  /** Screen text optionally preceded by up to `historyLines` from scrollback. */
  readText(historyLines?: number): string {
    const screen = this.screenText();
    if (!historyLines || historyLines < 1 || this.alt !== null || !this.historyCount) return screen;
    const count = Math.min(Math.trunc(historyLines), this.historyCount);
    const start = (this.historyStart + this.historyCount - count) % MAX_SCROLLBACK_LINES;
    const lines = this.scrollback.slice(start, start + count);
    if (lines.length < count) lines.push(...this.scrollback.slice(0, count - lines.length));
    const hist = lines.map((l) => l.trimEnd()).join('\n');
    return screen ? `${hist}\n${screen}` : hist;
  }

  // The next live frame can complete a sequence or code point. Never put
  // synthetic bytes between its prefix and the rest of the PTY output.
  private pendingStart(raw: Buffer): number {
    if (this.mode !== ParseMode.Ground) {
      const end = this.mode === ParseMode.OscEsc || this.mode === ParseMode.StringSkipEsc ? raw.length - 2 : raw.length - 1;
      return Math.max(0, raw.lastIndexOf(0x1b, end));
    }
    let start = raw.length - 1;
    while (start >= 0 && (raw[start]! & 0xc0) === 0x80) start--;
    const lead = raw[start] ?? 0;
    const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    return raw.length - start < width ? start : raw.length;
  }

  // The ring can start mid-update, or contain output from a different
  // geometry. Keep its styling and scrollback, repairing only divergent rows.
  private repairPaint(replay: VtTracker): string {
    const grid = this.active();
    const seen = replay.active();
    let patch = '';
    for (let row = 0; row < this.rows; row++) {
      const text = trimLine(grid.lines[row]!);
      if (text !== trimLine(seen.lines[row]!)) patch += `\x1b[${row + 1};1H\x1b[2K${text}`;
    }
    const margins =
      grid.scrollTop !== seen.scrollTop || grid.scrollBottom !== seen.scrollBottom
        ? `\x1b[${grid.scrollTop + 1};${grid.scrollBottom + 1}r`
        : '';
    if (
      !patch &&
      !margins &&
      grid.originMode === seen.originMode &&
      grid.row === seen.row &&
      grid.col === seen.col &&
      grid.pendingWrap === seen.pendingWrap
    )
      return '';
    const origin = grid.originMode ? '\x1b[?6h' : '';
    const top = grid.originMode ? grid.scrollTop : 0;
    // CUP cancels pending wrap. Print the last glyph again so the next
    // printable character goes to the next line, including after a wide cell.
    const line = grid.lines[grid.row]!;
    const col = grid.pendingWrap && line[grid.col] === '' ? grid.col - 1 : grid.col;
    const last = grid.pendingWrap ? line[col] : '';
    return `\x1b[?6l${margins}${patch ? '\x1b[0m' + patch : ''}${origin}\x1b[${grid.row - top + 1};${col + 1}H${last}`;
  }

  buildInitialPaint(rawBytes: Buffer, titleFallback: string, history?: number): Buffer {
    const parts: Buffer[] = [Buffer.from([0x18])];
    const end = this.pendingStart(rawBytes);
    const raw = rawBytes.subarray(0, end);
    const truncated = this.bytesFed > rawBytes.length;
    if (rawBytes.length && (truncated || this.resized)) {
      const replay = new VtTracker(this.cols, this.rows);
      replay.feed(raw);
      if (this.alt && !replay.alt) parts.push(Buffer.from('\x1b[?1049h'));
      parts.push(raw, Buffer.from(this.repairPaint(replay)));
    } else if (rawBytes.length) parts.push(raw);
    else {
      const text = this.readText(history);
      if (text) parts.push(Buffer.from(text.replace(/\n/g, '\r\n'), 'utf8'));
    }
    if (truncated) {
      for (const [mode, on] of this.switches) {
        if (mode !== 9001) parts.push(Buffer.from(`\x1b[?${mode}${on ? 'h' : 'l'}`));
      }
    }
    const title = this.title || titleFallback;
    if (title) parts.push(Buffer.from(`\x1b]2;${title}\x07`, 'utf8'));
    parts.push(Buffer.from(this.switches.get(9001) ? '\x1b[?9001h' : '\x1b[?9001l', 'utf8'));
    if (this._reported && this._status?.state) {
      const kvs = [`state=${this._status.state}`];
      if (this._status.app) kvs.push(`app=${this._status.app}`);
      if (this._status.title) kvs.push(`title=${this._status.title}`);
      if (this._status.msg) kvs.push(`msg=${this._status.msg}`);
      parts.push(Buffer.from(`\x1b]7501;${kvs.join(';')}\x1b\\`, 'utf8'));
    }
    parts.push(rawBytes.subarray(end));
    return Buffer.concat(parts);
  }
}

function linuxCmdline(pid: number): string[] | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length === 0) return null;
    const parts = raw.toString('utf8').split('\0');
    while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

function linuxTpgid(pid: number): number | null {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = s.lastIndexOf(')');
    if (close < 0) return null;
    const tpgid = Number(
      s
        .slice(close + 1)
        .trim()
        .split(/\s+/)[5],
    );
    return Number.isInteger(tpgid) && tpgid > 0 ? tpgid : null;
  } catch {
    return null;
  }
}

/** Resolves the terminal's current foreground process safely via `sys/proc.ts`
 * (and `/proc` on Linux). Returns `null` when unavailable. */
export function resolveForeground(
  rootPid: number | null | undefined,
  fallbackCwd: string,
  fallbackArgv: string[] | null = null,
): Foreground | null {
  if (!rootPid || rootPid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const tpgid = linuxTpgid(rootPid);
      const fgPid = tpgid && parentOf(tpgid) ? tpgid : rootPid;
      const info = parentOf(fgPid);
      if (!info) return null;
      const argv = linuxCmdline(fgPid) ?? (fgPid === rootPid ? fallbackArgv : [info.name]);
      let cwd = fallbackCwd;
      try {
        cwd = readlinkSync(`/proc/${fgPid}/cwd`);
      } catch {
        // keep fallbackCwd
      }
      return { pid: fgPid, name: info.name, argv, cwd };
    }
    if (process.platform === 'darwin') {
      // The leader of the terminal's foreground process group, as herdr-core
      // reports it: a shell's job, else the program the terminal runs (not
      // a short-lived child of it, such as a script's sleep).
      const root = parentOf(rootPid);
      if (!root) return null;
      const tpgid = tpgidOf(rootPid);
      const leader = tpgid !== null ? parentOf(tpgid) : null;
      const fgPid = tpgid !== null && leader ? tpgid : rootPid;
      const fgName = (fgPid === rootPid ? root : leader!).name;
      const argv =
        argvOf(fgPid) ?? (fgPid === rootPid && fallbackArgv?.length ? [...fallbackArgv] : [fgName || basename(fallbackArgv?.[0] ?? '')]);
      return { pid: fgPid, name: fgName, argv, cwd: cwdOf(fgPid) ?? fallbackCwd };
    }
  } catch {
    return null;
  }
  return null;
}

/** The working directory of a terminal's program (the shell): Linux's
 * /proc/<pid>/cwd, macOS's libproc; null when it cannot be read. */
export function processCwd(pid: number | null | undefined): string | null {
  if (!pid || pid <= 0) return null;
  try {
    if (process.platform === 'linux') return readlinkSync(`/proc/${pid}/cwd`);
    if (process.platform === 'darwin') return cwdOf(pid);
  } catch {
    // gone
  }
  return null;
}

function sameArgv(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Whether two foreground snapshots refer to the same process, argv and directory. */
export const sameForeground = (a: Foreground | null, b: Foreground | null): boolean =>
  !a || !b ? a === b : a.pid === b.pid && a.name === b.name && a.cwd === b.cwd && sameArgv(a.argv, b.argv);
