// Zero-dependency, CSP-strict VT100/ANSI terminal screen emulator for Mobile PWA.
//
// Terminal-hosted coding agents (Claude Code, Codex, Gemini CLI, OpenCode) and
// interactive shells emit full-screen ANSI cursor positioning, alternate screen
// switches, synchronized output markers, and 16/256/24-bit SGR colors. Rendering
// raw bytes in `<pre>` produces unreadable escape codes; this emulator maintains
// a true 2D screen grid + primary scrollback buffer and projects styled runs
// using CSS classes (`vt-fg-0..15`, `vt-bg-0..15`, `vt-b`, `vt-d`, `vt-i`,
// `vt-u`, `vt-inv`) — 100% compliant with `style-src 'self'` CSP!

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

interface Cell {
  ch: string;
  /** 1 for normal cell, 2 for wide-char lead cell, 0 for wide-char continuation cell. */
  width: 0 | 1 | 2;
  /** Packed style bits for fast comparison. */
  attr: number;
}

const DEFAULT_ATTR = packAttr(-1, -1, false, false, false, false, false);

// Attr bit layout (32-bit int):
//   bits 0..4: fg (0..15, 16 = default)
//   bits 5..9: bg (0..15, 16 = default)
//   bit 10: bold, bit 11: dim, bit 12: italic, bit 13: underline, bit 14: inverse
function packAttr(fg: number, bg: number, bold: boolean, dim: boolean, italic: boolean, underline: boolean, inverse: boolean): number {
  const f = fg >= 0 && fg <= 15 ? fg : 16;
  const b = bg >= 0 && bg <= 15 ? bg : 16;
  return (
    f | (b << 5) | (bold ? 1 << 10 : 0) | (dim ? 1 << 11 : 0) | (italic ? 1 << 12 : 0) | (underline ? 1 << 13 : 0) | (inverse ? 1 << 14 : 0)
  );
}

function attrToClassName(attr: number): string {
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

function quantizeRgbToAnsi16(r: number, g: number, b: number): number {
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

function quantize256ToAnsi16(n: number): number {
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
function charCellWidth(cp: number): 1 | 2 {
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

function blankCell(attr = DEFAULT_ATTR): Cell {
  return { ch: ' ', width: 1, attr };
}

function makeRow(cols: number, attr = DEFAULT_ATTR): Cell[] {
  const row: Cell[] = new Array(cols);
  for (let i = 0; i < cols; i++) row[i] = blankCell(attr);
  return row;
}

function cloneRow(row: readonly Cell[]): Cell[] {
  return row.map((c) => ({ ch: c.ch, width: c.width, attr: c.attr }));
}

type ParserState = 'normal' | 'esc' | 'csi' | 'osc' | 'osc_esc' | 'dcs' | 'dcs_esc' | 'charset';

interface SavedCursor {
  row: number;
  col: number;
  wrapNext: boolean;
  fg: number;
  bg: number;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

export class VtScreen {
  cols: number;
  rows: number;
  private readonly maxScrollback: number;

  private grid: Cell[][];
  private scrollback: Cell[][] = [];
  private altGrid: Cell[][] | null = null;
  private savedMain: { grid: Cell[][]; cursor: SavedCursor } | null = null;
  private inAlt = false;

  private row = 0;
  private col = 0;
  private wrapNext = false;
  private scrollTop = 0;
  private scrollBottom: number;

  private fg = -1;
  private bg = -1;
  private bold = false;
  private dim = false;
  private italic = false;
  private underline = false;
  private inverse = false;
  private curAttr = DEFAULT_ATTR;

  private savedCursor: SavedCursor | null = null;
  private state: ParserState = 'normal';
  private csiBuf = '';
  private title = '';
  private oscBuf = '';

  constructor(cols = 80, rows = 24, maxScrollback = 400) {
    this.cols = Math.max(10, Math.min(500, Math.trunc(cols)));
    this.rows = Math.max(4, Math.min(200, Math.trunc(rows)));
    this.maxScrollback = Math.max(0, maxScrollback);
    this.scrollBottom = this.rows - 1;
    this.grid = Array.from({ length: this.rows }, () => makeRow(this.cols));
  }

  get terminalTitle(): string {
    return this.title;
  }

  get cursorRow(): number {
    return this.row;
  }

  get cursorCol(): number {
    return this.col;
  }

  get isAlternateScreen(): boolean {
    return this.inAlt;
  }

  reset(): void {
    this.inAlt = false;
    this.altGrid = null;
    this.savedMain = null;
    this.scrollback = [];
    this.grid = Array.from({ length: this.rows }, () => makeRow(this.cols));
    this.row = 0;
    this.col = 0;
    this.wrapNext = false;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.resetStyle();
    this.savedCursor = null;
    this.state = 'normal';
    this.csiBuf = '';
    this.oscBuf = '';
  }

  resize(cols: number, rows: number): void {
    const nextCols = Math.max(10, Math.min(500, Math.trunc(cols)));
    const nextRows = Math.max(4, Math.min(200, Math.trunc(rows)));
    if (nextCols === this.cols && nextRows === this.rows) return;

    const resizeGrid = (src: Cell[][]): Cell[][] => {
      const dst: Cell[][] = [];
      for (let r = 0; r < nextRows; r++) {
        const old = src[r];
        const line = makeRow(nextCols);
        if (old) {
          const limit = Math.min(old.length, nextCols);
          for (let c = 0; c < limit; c++) line[c] = old[c]!;
          if (limit > 0 && line[limit - 1]!.width === 2) line[limit - 1] = blankCell(line[limit - 1]!.attr);
        }
        dst.push(line);
      }
      return dst;
    };

    this.grid = resizeGrid(this.grid);
    if (this.savedMain) this.savedMain.grid = resizeGrid(this.savedMain.grid);
    if (this.altGrid) this.altGrid = resizeGrid(this.altGrid);

    this.cols = nextCols;
    this.rows = nextRows;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.row = Math.min(this.row, this.rows - 1);
    this.col = Math.min(this.col, this.cols - 1);
    this.wrapNext = false;
  }

  write(chunk: string): void {
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i);

      if (this.state === 'osc') {
        if (code === 0x07) {
          this.finishOsc();
          this.state = 'normal';
        } else if (code === 0x1b) {
          this.state = 'osc_esc';
        } else if (this.oscBuf.length < 512) {
          this.oscBuf += chunk[i]!;
        }
        continue;
      }
      if (this.state === 'osc_esc') {
        if (code === 0x5c) {
          // ST (ESC \)
          this.finishOsc();
          this.state = 'normal';
        } else {
          this.state = 'normal';
          i--;
        }
        continue;
      }
      if (this.state === 'dcs') {
        if (code === 0x07) this.state = 'normal';
        else if (code === 0x1b) this.state = 'dcs_esc';
        continue;
      }
      if (this.state === 'dcs_esc') {
        this.state = code === 0x5c ? 'normal' : 'dcs';
        continue;
      }
      if (this.state === 'charset') {
        this.state = 'normal';
        continue;
      }
      if (this.state === 'esc') {
        this.handleEsc(chunk[i]!);
        continue;
      }
      if (this.state === 'csi') {
        if (code >= 0x40 && code <= 0x7e) {
          this.handleCsi(chunk[i]!, this.csiBuf);
          this.csiBuf = '';
          this.state = 'normal';
        } else if (this.csiBuf.length < 128) {
          this.csiBuf += chunk[i]!;
        }
        continue;
      }

      // Normal state
      if (code === 0x1b) {
        this.state = 'esc';
        continue;
      }
      if (code === 0x0d) {
        // CR
        this.col = 0;
        this.wrapNext = false;
        continue;
      }
      if (code === 0x0a || code === 0x0b || code === 0x0c) {
        // LF / VT / FF
        this.lineFeed();
        continue;
      }
      if (code === 0x08) {
        // BS
        if (this.wrapNext) {
          this.wrapNext = false;
        } else if (this.col > 0) {
          this.col--;
        }
        continue;
      }
      if (code === 0x09) {
        // TAB
        this.wrapNext = false;
        const nextStop = Math.min(this.cols - 1, (Math.floor(this.col / 8) + 1) * 8);
        this.col = nextStop;
        continue;
      }
      if (code < 0x20 || code === 0x7f) {
        // Ignore other C0 control chars (BEL, NUL, SO, SI, etc.)
        continue;
      }

      // Handle surrogate pairs cleanly for emoji / astral Unicode characters.
      let cp = code;
      let ch = chunk[i]!;
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < chunk.length) {
        const low = chunk.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          ch = chunk.slice(i, i + 2);
          i++;
        }
      }
      // Combining diacritical marks / variation selectors: skip advancing cursor.
      if ((cp >= 0x0300 && cp <= 0x036f) || cp === 0xfe0f || cp === 0xfe0e || cp === 0x200d) {
        continue;
      }
      this.putChar(ch, charCellWidth(cp));
    }
  }

  private putChar(ch: string, width: 1 | 2): void {
    if (this.wrapNext) {
      this.col = 0;
      this.wrapNext = false;
      this.lineFeed();
    }
    if (width === 2 && this.col === this.cols - 1) {
      // Wide char doesn't fit on the last column: blank it and wrap.
      this.grid[this.row]![this.col] = blankCell(this.curAttr);
      this.col = 0;
      this.lineFeed();
    }

    const line = this.grid[this.row]!;
    // Clear split wide characters if overwriting half of one.
    if (line[this.col]!.width === 0 && this.col > 0) {
      line[this.col - 1] = blankCell(line[this.col - 1]!.attr);
    } else if (line[this.col]!.width === 2 && this.col + 1 < this.cols) {
      line[this.col + 1] = blankCell(line[this.col + 1]!.attr);
    }

    line[this.col] = { ch, width, attr: this.curAttr };
    if (width === 2 && this.col + 1 < this.cols) {
      if (line[this.col + 1]!.width === 2 && this.col + 2 < this.cols) {
        line[this.col + 2] = blankCell(line[this.col + 2]!.attr);
      }
      line[this.col + 1] = { ch: '', width: 0, attr: this.curAttr };
    }

    if (this.col + width >= this.cols) {
      this.col = this.cols - 1;
      this.wrapNext = true;
    } else {
      this.col += width;
    }
  }

  private lineFeed(): void {
    this.wrapNext = false;
    if (this.row === this.scrollBottom) {
      this.scrollUp(1);
    } else if (this.row < this.rows - 1) {
      this.row++;
    }
  }

  private scrollUp(count: number): void {
    const n = Math.max(1, Math.min(count, this.scrollBottom - this.scrollTop + 1));
    for (let i = 0; i < n; i++) {
      const removed = this.grid.splice(this.scrollTop, 1)[0]!;
      if (!this.inAlt && this.scrollTop === 0 && this.scrollBottom === this.rows - 1 && this.maxScrollback > 0) {
        this.scrollback.push(removed);
        if (this.scrollback.length > this.maxScrollback) this.scrollback.shift();
      }
      this.grid.splice(this.scrollBottom, 0, makeRow(this.cols, this.curAttr));
    }
  }

  private scrollDown(count: number): void {
    const n = Math.max(1, Math.min(count, this.scrollBottom - this.scrollTop + 1));
    for (let i = 0; i < n; i++) {
      this.grid.splice(this.scrollBottom, 1);
      this.grid.splice(this.scrollTop, 0, makeRow(this.cols, this.curAttr));
    }
  }

  private handleEsc(ch: string): void {
    switch (ch) {
      case '[':
        this.state = 'csi';
        this.csiBuf = '';
        return;
      case ']':
        this.state = 'osc';
        this.oscBuf = '';
        return;
      case 'P': // DCS
      case '_': // APC
      case '^': // PM
        this.state = 'dcs';
        return;
      case '(':
      case ')':
      case '*':
      case '+':
        this.state = 'charset';
        return;
      case '7': // DECSC
        this.saveCursor();
        this.state = 'normal';
        return;
      case '8': // DECRC
        this.restoreCursor();
        this.state = 'normal';
        return;
      case 'D': // IND
        this.lineFeed();
        this.state = 'normal';
        return;
      case 'E': // NEL
        this.col = 0;
        this.lineFeed();
        this.state = 'normal';
        return;
      case 'M': // RI (reverse index)
        this.wrapNext = false;
        if (this.row === this.scrollTop) this.scrollDown(1);
        else if (this.row > 0) this.row--;
        this.state = 'normal';
        return;
      case 'c': // RIS (full reset)
        this.reset();
        return;
      default:
        this.state = 'normal';
    }
  }

  private finishOsc(): void {
    const semi = this.oscBuf.indexOf(';');
    if (semi > 0) {
      const code = this.oscBuf.slice(0, semi);
      if (code === '0' || code === '2') {
        this.title = this.oscBuf.slice(semi + 1).trim();
      }
    }
    this.oscBuf = '';
  }

  private handleCsi(final: string, raw: string): void {
    const privatePrefix = raw.startsWith('?') ? '?' : raw.startsWith('>') ? '>' : '';
    const body = privatePrefix ? raw.slice(1) : raw;
    const params = body === '' ? [] : body.split(';').map((p) => (p === '' ? 0 : Number.parseInt(p, 10) || 0));
    const p1 = (def = 1) => (params[0] && params[0] > 0 ? params[0] : def);
    const p2 = (def = 1) => (params[1] && params[1] > 0 ? params[1] : def);

    if (privatePrefix === '?') {
      if (final === 'h' || final === 'l') {
        const enable = final === 'h';
        for (const mode of params) {
          if (mode === 1049 || mode === 1047 || mode === 47) {
            this.setAltScreen(enable, mode === 1049);
          }
        }
      }
      return;
    }
    if (privatePrefix) return;

    switch (final) {
      case 'A': // CUU
        this.wrapNext = false;
        this.row = Math.max(this.scrollTop, this.row - p1(1));
        return;
      case 'B': // CUD
      case 'e':
        this.wrapNext = false;
        this.row = Math.min(this.scrollBottom, this.row + p1(1));
        return;
      case 'C': // CUF
      case 'a':
        this.wrapNext = false;
        this.col = Math.min(this.cols - 1, this.col + p1(1));
        return;
      case 'D': // CUB
        this.wrapNext = false;
        this.col = Math.max(0, this.col - p1(1));
        return;
      case 'E': // CNL
        this.wrapNext = false;
        this.row = Math.min(this.scrollBottom, this.row + p1(1));
        this.col = 0;
        return;
      case 'F': // CPL
        this.wrapNext = false;
        this.row = Math.max(this.scrollTop, this.row - p1(1));
        this.col = 0;
        return;
      case 'G': // CHA
      case '`':
        this.wrapNext = false;
        this.col = Math.max(0, Math.min(this.cols - 1, p1(1) - 1));
        return;
      case 'd': // VPA
        this.wrapNext = false;
        this.row = Math.max(0, Math.min(this.rows - 1, p1(1) - 1));
        return;
      case 'H': // CUP
      case 'f': // HVP
        this.wrapNext = false;
        this.row = Math.max(0, Math.min(this.rows - 1, p1(1) - 1));
        this.col = Math.max(0, Math.min(this.cols - 1, p2(1) - 1));
        return;
      case 'J': {
        // ED
        const mode = params[0] ?? 0;
        if (mode === 0) {
          this.eraseInRow(this.row, this.col, this.cols);
          for (let r = this.row + 1; r < this.rows; r++) this.grid[r] = makeRow(this.cols, this.curAttr);
        } else if (mode === 1) {
          for (let r = 0; r < this.row; r++) this.grid[r] = makeRow(this.cols, this.curAttr);
          this.eraseInRow(this.row, 0, this.col + 1);
        } else if (mode === 2 || mode === 3) {
          for (let r = 0; r < this.rows; r++) this.grid[r] = makeRow(this.cols, this.curAttr);
          if (mode === 3) this.scrollback = [];
        }
        return;
      }
      case 'K': {
        // EL
        const mode = params[0] ?? 0;
        if (mode === 0) this.eraseInRow(this.row, this.col, this.cols);
        else if (mode === 1) this.eraseInRow(this.row, 0, this.col + 1);
        else if (mode === 2) this.eraseInRow(this.row, 0, this.cols);
        return;
      }
      case 'X': // ECH
        this.eraseInRow(this.row, this.col, Math.min(this.cols, this.col + p1(1)));
        return;
      case 'L': {
        // IL (insert lines)
        if (this.row < this.scrollTop || this.row > this.scrollBottom) return;
        const n = Math.min(p1(1), this.scrollBottom - this.row + 1);
        for (let i = 0; i < n; i++) {
          this.grid.splice(this.scrollBottom, 1);
          this.grid.splice(this.row, 0, makeRow(this.cols, this.curAttr));
        }
        return;
      }
      case 'M': {
        // DL (delete lines)
        if (this.row < this.scrollTop || this.row > this.scrollBottom) return;
        const n = Math.min(p1(1), this.scrollBottom - this.row + 1);
        for (let i = 0; i < n; i++) {
          this.grid.splice(this.row, 1);
          this.grid.splice(this.scrollBottom, 0, makeRow(this.cols, this.curAttr));
        }
        return;
      }
      case 'P': {
        // DCH (delete chars)
        const n = Math.min(p1(1), this.cols - this.col);
        const line = this.grid[this.row]!;
        line.splice(this.col, n);
        for (let i = 0; i < n; i++) line.push(blankCell(this.curAttr));
        return;
      }
      case '@': {
        // ICH (insert chars)
        const n = Math.min(p1(1), this.cols - this.col);
        const line = this.grid[this.row]!;
        for (let i = 0; i < n; i++) {
          line.splice(this.col, 0, blankCell(this.curAttr));
          line.pop();
        }
        return;
      }
      case 'S': // SU
        this.scrollUp(p1(1));
        return;
      case 'T': // SD
        this.scrollDown(p1(1));
        return;
      case 'r': {
        // DECSTBM (scroll region)
        const top = Math.max(0, Math.min(this.rows - 1, p1(1) - 1));
        const bottom = Math.max(top, Math.min(this.rows - 1, (params[1] && params[1] > 0 ? params[1] : this.rows) - 1));
        this.scrollTop = top;
        this.scrollBottom = bottom;
        this.row = 0;
        this.col = 0;
        this.wrapNext = false;
        return;
      }
      case 's':
        this.saveCursor();
        return;
      case 'u':
        this.restoreCursor();
        return;
      case 'm':
        this.applySgr(params.length === 0 ? [0] : params);
        return;
    }
  }

  private eraseInRow(r: number, start: number, end: number): void {
    const line = this.grid[r];
    if (!line) return;
    const from = Math.max(0, start);
    const to = Math.min(this.cols, end);
    for (let c = from; c < to; c++) line[c] = blankCell(this.curAttr);
  }

  private setAltScreen(enable: boolean, saveCursor: boolean): void {
    if (enable && !this.inAlt) {
      if (saveCursor) this.saveCursor();
      this.savedMain = {
        grid: this.grid.map(cloneRow),
        cursor: this.snapshotCursor(),
      };
      this.inAlt = true;
      this.grid = Array.from({ length: this.rows }, () => makeRow(this.cols));
      this.row = 0;
      this.col = 0;
      this.wrapNext = false;
      this.scrollTop = 0;
      this.scrollBottom = this.rows - 1;
    } else if (!enable && this.inAlt) {
      this.inAlt = false;
      if (this.savedMain) {
        this.grid = this.savedMain.grid;
        this.applySavedCursor(this.savedMain.cursor);
        this.savedMain = null;
      } else {
        this.grid = Array.from({ length: this.rows }, () => makeRow(this.cols));
      }
      this.scrollTop = 0;
      this.scrollBottom = this.rows - 1;
      if (saveCursor) this.restoreCursor();
    }
  }

  private snapshotCursor(): SavedCursor {
    return {
      row: this.row,
      col: this.col,
      wrapNext: this.wrapNext,
      fg: this.fg,
      bg: this.bg,
      bold: this.bold,
      dim: this.dim,
      italic: this.italic,
      underline: this.underline,
      inverse: this.inverse,
    };
  }

  private applySavedCursor(s: SavedCursor): void {
    this.row = Math.max(0, Math.min(this.rows - 1, s.row));
    this.col = Math.max(0, Math.min(this.cols - 1, s.col));
    this.wrapNext = s.wrapNext;
    this.fg = s.fg;
    this.bg = s.bg;
    this.bold = s.bold;
    this.dim = s.dim;
    this.italic = s.italic;
    this.underline = s.underline;
    this.inverse = s.inverse;
    this.repackAttr();
  }

  private saveCursor(): void {
    this.savedCursor = this.snapshotCursor();
  }

  private restoreCursor(): void {
    if (this.savedCursor) this.applySavedCursor(this.savedCursor);
  }

  private resetStyle(): void {
    this.fg = -1;
    this.bg = -1;
    this.bold = false;
    this.dim = false;
    this.italic = false;
    this.underline = false;
    this.inverse = false;
    this.curAttr = DEFAULT_ATTR;
  }

  private repackAttr(): void {
    this.curAttr = packAttr(this.fg, this.bg, this.bold, this.dim, this.italic, this.underline, this.inverse);
  }

  private applySgr(params: readonly number[]): void {
    for (let i = 0; i < params.length; i++) {
      const code = params[i] ?? 0;
      if (code === 0) {
        this.resetStyle();
      } else if (code === 1) {
        this.bold = true;
      } else if (code === 2) {
        this.dim = true;
      } else if (code === 3) {
        this.italic = true;
      } else if (code === 4) {
        this.underline = true;
      } else if (code === 7) {
        this.inverse = true;
      } else if (code === 22) {
        this.bold = false;
        this.dim = false;
      } else if (code === 23) {
        this.italic = false;
      } else if (code === 24) {
        this.underline = false;
      } else if (code === 27) {
        this.inverse = false;
      } else if (code >= 30 && code <= 37) {
        this.fg = code - 30;
      } else if (code === 39) {
        this.fg = -1;
      } else if (code >= 40 && code <= 47) {
        this.bg = code - 40;
      } else if (code === 49) {
        this.bg = -1;
      } else if (code >= 90 && code <= 97) {
        this.fg = code - 90 + 8;
      } else if (code >= 100 && code <= 107) {
        this.bg = code - 100 + 8;
      } else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = params[i + 1];
        if (mode === 5 && i + 2 < params.length) {
          const idx = quantize256ToAnsi16(params[i + 2] ?? 0);
          if (isFg) this.fg = idx;
          else this.bg = idx;
          i += 2;
        } else if (mode === 2 && i + 4 < params.length) {
          const idx = quantizeRgbToAnsi16(params[i + 2] ?? 0, params[i + 3] ?? 0, params[i + 4] ?? 0);
          if (isFg) this.fg = idx;
          else this.bg = idx;
          i += 4;
        }
      }
    }
    this.repackAttr();
  }

  /** Renders scrollback (primary screen only) + active screen into styled text runs. */
  renderLines(): VtRenderLine[] {
    const combined: Array<{ row: readonly Cell[]; isCursorRow: boolean }> = [];
    if (!this.inAlt) {
      for (const line of this.scrollback) {
        combined.push({ row: line, isCursorRow: false });
      }
    }
    // Trim trailing completely blank lines below the cursor on primary screen.
    let lastVisible = this.rows - 1;
    if (!this.inAlt) {
      while (lastVisible > this.row && isBlankRow(this.grid[lastVisible]!)) {
        lastVisible--;
      }
    }
    for (let r = 0; r <= lastVisible; r++) {
      combined.push({ row: this.grid[r]!, isCursorRow: r === this.row });
    }

    return combined.map((entry, idx) => ({
      key: idx,
      isCursorRow: entry.isCursorRow,
      runs: encodeRowRuns(entry.row, entry.isCursorRow ? this.col : -1),
    }));
  }

  /** Plain text snapshot of the screen (handy for tests and accessibility). */
  toPlainText(): string {
    return this.renderLines()
      .map((line) => line.runs.map((r) => r.text).join(''))
      .join('\n');
  }
}

function isBlankRow(row: readonly Cell[]): boolean {
  for (let i = 0; i < row.length; i++) {
    const c = row[i]!;
    if (c.width === 0) continue;
    if (c.ch !== ' ' || c.attr !== DEFAULT_ATTR) return false;
  }
  return true;
}

function encodeRowRuns(row: readonly Cell[], cursorCol: number): VtRun[] {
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
