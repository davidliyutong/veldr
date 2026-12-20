// Selection gesture state machine and plain-text formatter backed by libghostty-vt.

import { SUCCESS, type Vt } from '../runtime';
import { refAt } from './gridRef';

export class TerminalSelection {
  private gesture = 0;
  private readonly gestureEvents: Record<string, number> = {};

  constructor(
    private readonly vt: Vt,
    private readonly t: number,
    private readonly scratch: number,
    private readonly setOpt: (name: string, value: number) => void,
    private readonly getData: (data: string, out: number) => number,
  ) {}

  dispose() {
    const x = (n: string) => this.vt.fn(n);
    if (this.gesture) x('ghostty_selection_gesture_free')(this.gesture, this.t);
    for (const e of Object.values(this.gestureEvents)) x('ghostty_selection_gesture_event_free')(e);
  }

  private gestureEvent(type: 'PRESS' | 'RELEASE' | 'DRAG' | 'AUTOSCROLL_TICK'): number {
    const vt = this.vt;
    if (!this.gesture) this.gesture = vt.handle((s) => vt.fn('ghostty_selection_gesture_new')(0, s));
    let e = this.gestureEvents[type];
    if (!e) {
      e = vt.handle((s) => vt.fn('ghostty_selection_gesture_event_new')(0, s, vt.enumValue('GhosttySelectionGestureEventType', type)));
      this.gestureEvents[type] = e;
    }
    return e;
  }

  private gestureSet(ev: number, opt: string, size: number, write: (d: DataView, p: number) => void) {
    const vt = this.vt;
    const p = this.scratch + 512;
    vt.u8().fill(0, p, p + size);
    write(vt.dv(), p);
    vt.fn('ghostty_selection_gesture_event_set')(ev, vt.enumValue('GhosttySelectionGestureEventOption', opt), p);
  }

  private geometry(ev: number, cols: number, rows: number, cellW: number, cellH: number) {
    const vt = this.vt;
    const G = 'GhosttySelectionGestureGeometry';
    this.gestureSet(ev, 'GEOMETRY', vt.size(G), (d, p) => {
      d.setUint32(p + vt.off(G, 'columns'), cols, true);
      d.setUint32(p + vt.off(G, 'cell_width'), cellW, true);
      d.setUint32(p + vt.off(G, 'padding_left'), 0, true);
      d.setUint32(p + vt.off(G, 'screen_height'), rows * cellH, true);
    });
  }

  private position(ev: number, px: number, py: number) {
    const vt = this.vt;
    const S = 'GhosttySurfacePosition';
    this.gestureSet(ev, 'POSITION', vt.size(S), (d, p) => {
      d.setFloat64(p + vt.off(S, 'x'), px, true);
      d.setFloat64(p + vt.off(S, 'y'), py, true);
    });
  }

  private ref(ev: number, col: number, row: number, cols: number, rows: number): boolean {
    const vt = this.vt;
    const ref = this.scratch + 448;
    if (!refAt(vt, this.t, this.scratch, cols, rows, col, row, ref)) return false;
    const G = 'GhosttyGridRef';
    const bytes = vt.u8().slice(ref, ref + vt.size(G));
    this.gestureSet(ev, 'REF', vt.size(G), (_d, p) => vt.u8().set(bytes, p));
    return true;
  }

  /** Applies a gesture event; installs the selection it gives. */
  private applyGesture(ev: number): boolean {
    const vt = this.vt;
    const sel = this.scratch + 576;
    const S = 'GhosttySelection';
    vt.u8().fill(0, sel, sel + vt.size(S));
    const r = vt.fn('ghostty_selection_gesture_event')(this.gesture, this.t, ev, sel);
    if (r !== SUCCESS) return false;
    this.setOpt('SELECTION', sel);
    return true;
  }

  press(col: number, row: number, px: number, py: number, timeMs: number, cols: number, rows: number, cellW: number): boolean {
    const ev = this.gestureEvent('PRESS');
    if (!this.ref(ev, col, row, cols, rows)) return false;
    this.position(ev, px, py);
    this.gestureSet(ev, 'TIME_NS', 8, (d, p) => d.setBigUint64(p, BigInt(Math.round(timeMs * 1e6)), true));
    this.gestureSet(ev, 'REPEAT_INTERVAL_NS', 8, (d, p) => d.setBigUint64(p, 500_000_000n, true));
    this.gestureSet(ev, 'REPEAT_DISTANCE', 8, (d, p) => d.setFloat64(p, Math.max(4, cellW / 2), true));
    // A single press only anchors; it ends the previous selection.
    if (!this.applyGesture(ev)) this.setOpt('SELECTION', 0);
    return true;
  }

  drag(col: number, row: number, px: number, py: number, cols: number, rows: number, cellW: number, cellH: number): boolean {
    const ev = this.gestureEvent('DRAG');
    if (!this.ref(ev, col, row, cols, rows)) return false;
    this.position(ev, px, py);
    this.geometry(ev, cols, rows, cellW, cellH);
    this.applyGesture(ev);
    return true;
  }

  release(col: number, row: number, cols: number, rows: number) {
    const ev = this.gestureEvent('RELEASE');
    this.ref(ev, col, row, cols, rows);
    this.vt.fn('ghostty_selection_gesture_event')(this.gesture, this.t, ev, 0);
  }

  /** The drag wants the view scrolled: -1 up, 1 down, 0 not. */
  get autoscroll(): number {
    if (!this.gesture) return 0;
    const vt = this.vt;
    const p = this.scratch;
    if (
      vt.fn('ghostty_selection_gesture_get')(this.gesture, this.t, vt.enumValue('GhosttySelectionGestureData', 'AUTOSCROLL'), p) !== SUCCESS
    )
      return 0;
    const v = vt.dv().getInt32(p, true);
    return v === vt.enumValue('GhosttySelectionGestureAutoscroll', 'UP')
      ? -1
      : v === vt.enumValue('GhosttySelectionGestureAutoscroll', 'DOWN')
        ? 1
        : 0;
  }

  /** One autoscroll step of a drag past an edge, continuing at the cell. */
  autoscrollTick(col: number, row: number, px: number, py: number, cols: number, rows: number, cellW: number, cellH: number) {
    const vt = this.vt;
    const ev = this.gestureEvent('AUTOSCROLL_TICK');
    this.position(ev, px, py);
    this.geometry(ev, cols, rows, cellW, cellH);
    const C = 'GhosttyPointCoordinate';
    this.gestureSet(ev, 'VIEWPORT', vt.size(C), (d, p) => {
      d.setUint16(p + vt.off(C, 'x'), Math.max(0, Math.min(col, cols - 1)), true);
      d.setUint32(p + vt.off(C, 'y'), Math.max(0, Math.min(row, rows - 1)), true);
    });
    this.applyGesture(ev);
  }

  selectAll(): boolean {
    const vt = this.vt;
    const sel = this.scratch + 576;
    vt.u8().fill(0, sel, sel + vt.size('GhosttySelection'));
    if (vt.fn('ghostty_terminal_select_all')(this.t, sel) === SUCCESS) {
      this.setOpt('SELECTION', sel);
      return true;
    }
    return false;
  }

  clear() {
    this.setOpt('SELECTION', 0);
    if (this.gesture) this.vt.fn('ghostty_selection_gesture_reset')(this.gesture, this.t);
  }

  get hasSelection(): boolean {
    const p = this.scratch + 576;
    return this.getData('SELECTION', p) === SUCCESS;
  }

  /** The selected text, soft-wrapped lines joined; undefined without a selection. */
  selectionText(): string | undefined {
    const vt = this.vt;
    const sel = this.scratch + 576;
    if (this.getData('SELECTION', sel) !== SUCCESS) return undefined;
    const x = (n: string) => vt.fn(n);
    const fmt = vt.handle((s) => x('ghostty_formatter_terminal_new')(0, s, this.t));
    try {
      const opt = (name: string) => vt.enumValue('GhosttyFormatterOption', name);
      const v = this.scratch + 640;
      vt.dv().setInt32(v, vt.enumValue('GhosttyFormatterFormat', 'PLAIN'), true);
      x('ghostty_formatter_set')(fmt, opt('EMIT'), v);
      vt.dv().setUint8(v, 1);
      x('ghostty_formatter_set')(fmt, opt('UNWRAP'), v);
      x('ghostty_formatter_set')(fmt, opt('TRIM'), v);
      x('ghostty_formatter_set')(fmt, opt('SELECTION'), sel);
      const outPtr = this.scratch + 656;
      const outLen = this.scratch + 660;
      if (x('ghostty_formatter_format_alloc')(fmt, 0, outPtr, outLen) !== SUCCESS) return undefined;
      const p = vt.dv().getUint32(outPtr, true);
      const n = vt.dv().getUint32(outLen, true);
      const text = vt.decode(p, n);
      x('ghostty_free')(0, p, n);
      return text;
    } finally {
      x('ghostty_formatter_free')(fmt);
    }
  }
}
