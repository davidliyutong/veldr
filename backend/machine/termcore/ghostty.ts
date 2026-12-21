// A read-only replica of the holder's terminal. The node can serve reads,
// history observers and checkpoints at exactly the cursor it has forwarded,
// without round-trips to the holder or executing any terminal effects.
import { readFileSync } from 'node:fs';
import wasm from '../../../packages/terminal/src/vt/ghostty-vt.wasm' with { type: 'file' };
import { NO_VALUE, SUCCESS, vtFromBytes, type Vt } from '../../../packages/terminal/src/vt/runtime.ts';
import { CONTINUATION_LIMIT, snapshot, SnapshotDecoder } from '../../../packages/terminal/src/vt/snapshot.ts';
import { refAt } from '../../../packages/terminal/src/vt/terminal/gridRef.ts';

const MAX_OSC = 4096;
const STATUS = Buffer.from('7501;');
const MAX_LINES = 2000;
const SCRATCH = 512;
let loaded: Vt | undefined;

function check(code: number): void {
  if (code !== SUCCESS) throw new Error(`terminal: Ghostty error ${code}`);
}

export class GhosttyGrid {
  private readonly vt: Vt;
  private t: number;
  private readonly scratch: number;
  private osc?: Buffer;
  cols: number;
  rows: number;

  constructor(cols: number, rows: number, state?: Uint8Array) {
    const vt = (this.vt = loaded ??= vtFromBytes(readFileSync(wasm)));
    this.cols = cols;
    this.rows = rows;
    this.scratch = vt.alloc(SCRATCH);
    this.t = 0;
    try {
      if (state) {
        const decoder = new SnapshotDecoder(vt, true);
        try {
          this.t = decoder.decode(state);
        } finally {
          decoder.dispose();
        }
        this.cols = this.number('COLS', true);
        this.rows = this.number('ROWS', true);
        // Only OSC 7501 has application metadata beyond the VT state.
        const p = vt.alloc(MAX_OSC + 2);
        try {
          if (vt.fn('ghostty_terminal_continuation_buf')(this.t, p, MAX_OSC + 2, this.scratch) === SUCCESS) {
            const n = vt.dv().getUint32(this.scratch, true);
            const suffix = vt.u8().subarray(p, p + n);
            if (suffix[0] === 27 && suffix[1] === 93) this.osc = Buffer.from(suffix.subarray(2));
          }
        } finally {
          vt.free(p, MAX_OSC + 2);
        }
      } else {
        this.t = vt.handle((slot) => vt.fn('ghostty_terminal_new')(0, slot, cols, rows));
        const mode = 'GhosttyTerminalModeConfig';
        vt.u8().fill(0, this.scratch, this.scratch + vt.size(mode));
        vt.dv().setUint16(this.scratch + vt.off(mode, 'mode'), 2027, true);
        vt.dv().setUint8(this.scratch + vt.off(mode, 'value'), 1);
        this.set('MODE_DEFAULT');
        this.set('CONTINUATION_MAX_BYTES', CONTINUATION_LIMIT);
      }
      this.set('SCROLLBACK_MAX_BYTES', 4 << 20);
      this.set('SCROLLBACK_MAX_LINES', MAX_LINES);
    } catch (e) {
      this.dispose();
      throw e;
    }
  }

  dispose() {
    if (this.t) this.vt.fn('ghostty_terminal_free')(this.t);
    this.t = 0;
    this.vt.free(this.scratch, SCRATCH);
  }

  private set(option: string, value?: number) {
    if (value !== undefined) this.vt.dv().setUint32(this.scratch, value, true);
    check(this.vt.fn('ghostty_terminal_set')(this.t, this.vt.enumValue('GhosttyTerminalOption', option), this.scratch));
  }

  private get(name: string) {
    return this.vt.fn('ghostty_terminal_get')(this.t, this.vt.enumValue('GhosttyTerminalData', name), this.scratch);
  }

  private number(name: string, short = false) {
    check(this.get(name));
    return short ? this.vt.dv().getUint16(this.scratch, true) : this.vt.dv().getUint32(this.scratch, true);
  }

  string(name: 'TITLE' | 'PWD') {
    return this.get(name) === SUCCESS ? this.vt.string(this.scratch) : '';
  }

  resize(cols: number, rows: number) {
    if (cols === this.cols && rows === this.rows) return false;
    const reflow = this.vt.fn('vt_resize')(this.t, cols, rows);
    if (reflow < 0) check(reflow);
    this.cols = cols;
    this.rows = rows;
    return reflow === 1;
  }

  // Ghostty finds the boundaries, even for cancellation, strings embedded in
  // another control sequence, or a split across the holder checkpoint.
  feed(bytes: Uint8Array, onStatus: (payload: string) => void) {
    if (!bytes.length) return;
    const vt = this.vt;
    const p = vt.copyIn(bytes);
    const stop = this.scratch;
    const field = (name: string) => stop + vt.off('GhosttyTerminalWriteStop', name);
    const start = vt.enumValue('GhosttyTerminalBoundary', 'OSC_START');
    const end = vt.enumValue('GhosttyTerminalBoundary', 'OSC_END');
    vt.dv().setUint32(field('size'), vt.size('GhosttyTerminalWriteStop'), true);
    try {
      let at = 0;
      while (at < bytes.length) {
        const rc = vt.fn('ghostty_terminal_vt_write_until')(this.t, p + at, bytes.length - at, start | end, stop);
        if (rc !== NO_VALUE) check(rc);
        const view = vt.dv();
        const n = view.getUint32(field('consumed'), true);
        const reached = view.getUint32(field('reached'), true);
        const next = at + n;
        if (this.osc) {
          const part = bytes.subarray(at, reached & end ? next - 1 : next);
          const combined = this.osc.length + part.length <= MAX_OSC ? Buffer.concat([this.osc, part]) : undefined;
          // Only the application's OSC 7501 payload needs a copy. The
          // library owns every terminal property, including title and PWD.
          const prefix = Math.min(combined?.length ?? 0, STATUS.length);
          this.osc = combined?.subarray(0, prefix).equals(STATUS.subarray(0, prefix)) ? combined : undefined;
          if (this.osc && reached & end) {
            const why = view.getUint32(field('end'), true);
            if (
              this.osc.length >= STATUS.length &&
              (why === vt.enumValue('GhosttyTerminalStringEnd', 'BEL') || why === vt.enumValue('GhosttyTerminalStringEnd', 'ST_ESC'))
            )
              onStatus(this.osc.toString('utf8', STATUS.length));
            this.osc = undefined;
          }
        }
        if (reached & start) this.osc = Buffer.alloc(0);
        at = next;
      }
    } finally {
      vt.free(p, bytes.length);
    }
  }

  snapshot(history: number) {
    return snapshot(this.vt, this.t, history >= MAX_LINES ? Infinity : history);
  }

  /** Finished programs allow only text reads. The formatter emits physical
   * rows, trimming empty rows at the end, so retain the real screen offset. */
  finalText() {
    const above = Math.min(MAX_LINES, this.number('SCROLLBACK_ROWS'));
    const lines = this.format(above).toString().split('\n');
    return { above, lines };
  }

  paint(history: number): Buffer {
    const screen = this.format(history, true);
    if (!history || this.number('ACTIVE_SCREEN') !== this.vt.enumValue('GhosttyTerminalScreen', 'ALTERNATE')) return screen;
    // The archive is replayed as a single primary scrollback. Read the
    // shell underneath the TUI without feeding the live parser any bytes.
    const select = this.vt.fn('vt_format_screen');
    select(this.t, 0);
    try {
      const shell = this.format(history, true);
      return Buffer.concat([shell, Buffer.from('\r\n'), screen]);
    } finally {
      select(this.t, 1);
    }
  }

  format(history = 0, styled = false): Buffer {
    const vt = this.vt;
    const p = this.scratch;
    const rows = this.rows;
    const above = this.number('SCROLLBACK_ROWS');
    const first = above - Math.min(history, above, MAX_LINES);
    const sel = p + 32;
    vt.u8().fill(0, sel, sel + vt.size('GhosttySelection'));
    const ref = (col: number, row: number, key: string) =>
      refAt(vt, this.t, p, this.cols, above + rows, col, row, sel + vt.off('GhosttySelection', key), 'SCREEN');
    if (!ref(0, first, 'start') || !ref(this.cols - 1, above + rows - 1, 'end')) throw new Error('terminal: invalid viewport');
    const fmt = vt.handle((slot) => vt.fn('ghostty_formatter_terminal_new')(0, slot, this.t));
    try {
      const set = (name: string, ptr: number) =>
        check(vt.fn('ghostty_formatter_set')(fmt, vt.enumValue('GhosttyFormatterOption', name), ptr));
      set('SELECTION', sel);
      if (styled) {
        vt.dv().setUint32(p, vt.enumValue('GhosttyFormatterFormat', 'VT'), true);
        set('EMIT', p);
      }
      return Buffer.from(vt.bytesOut((ptr, n) => vt.fn('ghostty_formatter_format_alloc')(fmt, 0, ptr, n), 8 << 20).buffer);
    } finally {
      vt.fn('ghostty_formatter_free')(fmt);
    }
  }
}
