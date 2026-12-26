// Shared types, timing constants, and pure geometry/row helpers for TermPane.

import type { Metrics } from '../atlas';
import type { Cells } from '../renderer';
import type { Row, Terminal } from '../terminal';
import type { AttachOptions, Display, StreamHandler } from '../../connection';
import type { LinkContext, RowText } from '../../links';

/** A formula in the terminal and the cells it covers. */
export interface ShownMath {
  cells: Cells[];
  tex: string;
  display: boolean;
  html: string;
  /** Sub-row vertical scroll offset in CSS pixels at the time of capture. */
  scrollOffset?: number;
}

/** How long the pointer rests on a formula before it is rendered (the hover
 * card it shows in waits HOVER_OPEN_MS more: 300 ms in all), how long it
 * stays after the pointer left it (so the pointer can reach the card), and
 * how long while the pointer is on its way there but stopped. */
export const MATH_SHOW_MS = 100;
export const MATH_LEAVE_MS = 250;
export const MATH_APPROACH_MS = 800;

/** A program may hold the screen still (synchronized output) this long. */
export const HOLD_MS = 1000;
// Only herdr-core and raw PTYs lack a checkpoint boundary. Their paint comes as output
// like any other, in as many frames as its size and the stream's credit
// make of it; drawn as it comes, it is the history running past before the
// screen stands. Nothing says where it ends, but it comes in bulk: so
// nothing is drawn until the bulk pauses, for PAINT_QUIET_MS after a paint
// that fits the stream's credit (it comes at once) and for
// PAINT_QUIET_LONG_MS after more than that (the next part waits for the
// credit returned). Frames under PAINT_BULK bytes are a program's own
// output (a spinner, a clock: an agent at work writes every few
// tens of milliseconds) and put the end off no further; PAINT_MAX_MS is the most a
// program that writes in bulk without a pause is waited for.
export const PAINT_QUIET_MS = 40;
export const PAINT_QUIET_LONG_MS = 250;
export const PAINT_MAX_MS = 600;
export const PAINT_BULK = 4096;
export const PAINT_ONE_CREDIT = 192 * 1024;
// An attach that is refused (a kept terminal whose shell the core is
// starting again answers unavailable for a moment, or busy under load) is
// tried again with exponential backoff and jitter so mounted panes never
// synchronize retries into a thundering herd.
export const ATTACH_RETRY_MIN_MS = 1000;
export const ATTACH_RETRY_MAX_MS = 8000;
export const ATTACH_RETRIES = 5;
export const ATTACH_BUSY_RETRIES = 12;
// A prelude (@workspace/terminal/preludes) that appears, changes or goes while the
// pane is attached is shown by attaching again: once, when its changes
// have paused this long.
export const PRELUDE_SETTLE_MS = 50;
// Input sent while the pane attaches again to show a prelude waits for the
// new stream, up to this many bytes.
export const SEND_QUEUE_MAX = 64 * 1024;
// After a pane resizes (or recovers from a collapsed width), re-verify once
// that the remote terminal core received and applied the settled size.
export const RESIZE_SETTLE_MS = 120;
// Trailing debounce for PTY resize RPCs during active layout drags or rapid
// consecutive resize bursts (prevents termcore from serializing full Snapshots
// on every intermediate column/row step).
export const RESIZE_DEBOUNCE_MS = 80;
export const RESIZE_BURST_MS = 100;
// Low-frequency, bounded drain budget for kept-alive hidden terminals so
// background output floods never starve visible 60fps panes (ack credit is
// deferred until bytes are actually drained, applying natural backpressure).
export const HIDDEN_DRAIN_INTERVAL_MS = 150;
export const HIDDEN_DRAIN_BUDGET_MS = 3;
export const HIDDEN_DRAIN_MAX_BYTES = 16 * 1024;
// Frame-budgeted visible VT parsing: small bursts under INLINE_FAST_MAX_*
// parse inline for 0-frame echo latency; larger bursts queue and drain at the
// top of TermPane.draw() under VISIBLE_PARSE_* while withholding credit.
export const INLINE_FAST_MAX_BYTES = 32 * 1024;
export const INLINE_FAST_MAX_MS = 4;
export const VISIBLE_PARSE_BUDGET_MS = 6;
export const VISIBLE_PARSE_MAX_BYTES = 128 * 1024;
// Synchronous catch-up budget when revealing a hidden pane; any excess moves
// to visibleQueue and drains within VISIBLE_PARSE_* per frame.
export const SHOW_SYNC_BUDGET_MS = 8;
export const SHOW_SYNC_MAX_BYTES = 64 * 1024;

/** Where a terminal's stream comes from: the hub's terminal protocol
 * (@workspace/terminal/connection), or a PTY of the hub host (plugins/machines/ui/AuthDialog.tsx). */
export interface TermLink {
  readonly connected: boolean;
  attach(o: AttachOptions, handler: StreamHandler): Promise<number>;
  write(stream: number, data: Uint8Array, automatic?: boolean): void;
  ack(stream: number, count: number): void;
  resize(stream: number, cols: number, rows: number): void;
  focus(stream: number, focused: boolean): void;
  /** Absent on links to no terminal core (the ssh login's PTY). */
  facts?(stream: number, display: Display): void;
  detach(stream: number): void;
}

/** What the pane shows over its canvas and asks of the page. */
export interface PaneOptions {
  m: string;
  address: string;
  connection: TermLink;
  /** Calls fn when the connection comes or goes. */
  onConnection(fn: (up: boolean) => void): () => void;
  /** Calls fn with the pid of the terminal's program now and whenever it
   * changes, undefined while the terminal is not live (setProgram). */
  onProgram?(fn: (pid: number | undefined, started?: number) => void): () => void;
  /** Keys of the page's keybindings: true when one ran. */
  appKey(ev: KeyboardEvent): boolean;
  /** A press in the terminal: it becomes the focused one. */
  activate(): void;
  linkContext(): LinkContext;
  /** Whether formulas under the pointer are shown. */
  mathHover(): boolean;
  /** terminal.copyOnSelect. */
  copyOnSelect(): boolean;
  /** terminal.scrollback: lines kept above the screen. */
  scrollback(): number;
  /** Lines above the screen an attach's first paint asks for; absent, as
   * many as the scrollback keeps. */
  history?(): number;
  /** Whether the pane sizes its terminal to its own size (absent: it does).
   * One that does not (a phone showing a terminal another client sizes)
   * shows the grid remoteSize() reports, attaches without a size, sends no
   * resize and tells the core nothing of its display; remeasure() takes a
   * change of either. */
  sizing?(): boolean;
  /** Files pasted: the text to paste (their paths, after uploading). */
  onPasteFiles?(files: File[]): Promise<string | undefined>;
  /** What the page pastes for a clipboard instead of its text (objects cut,
   * their paths: objectDrops.ts); undefined: the clipboard's own files or
   * text, as always. Drops on the pane are the page's (TerminalView). */
  onPasteData?(dt: DataTransfer): Promise<string | undefined> | undefined;
  /** A tooltip for what is under the pointer (a link), with its cells when known. */
  setTitle(title: string, cells?: readonly Cells[]): void;
  onMath?(m: ShownMath | undefined): void;
  /** Opens find here, with a query when one line is selected. */
  onFind(text?: string): void;
  /** The stream ended for good: the program's end, with how. */
  onClosed(reason: string, exitCode?: number): void;
  /** The terminal has another program after its stream ended for good
   * (setProgram): what onClosed showed goes, and the pane attaches again. */
  onReopen?(): void;
  onBell(): void;
  /** The program's title changed. */
  onTitle?(title: string): void;
  /** The view moved in the scrollback: rows above and below, rows shown. */
  onScroll?(bar: { total: number; offset: number; len: number }): void;
  /** The cell size in CSS pixels changed. */
  onCell?(cw: number, ch: number): void;
  /** Renderer in use. */
  onRenderer?(kind: 'webgl' | 'canvas'): void;
  /** The terminal is attached: input reaches its program. */
  onAttached?(): void;
  /** Stream attach failed permanently after exhausting retries. */
  onAttachFailed?(error: unknown): void;
  /** The terminal's last size reported by the machine's core, if known. */
  remoteSize?(): { cols: number; rows: number } | undefined;
  /** True for modal/overlay terminals (e.g. AuthDialog) that render on their
   * own 2D canvas rather than through the window's background shared WebGL2 canvas. */
  standalone?: boolean;
}

/** What a terminal's pane holds now. */
export interface PaneUsage {
  hidden: boolean;
  attached: boolean;
  renderer?: 'webgl' | 'canvas';
}

export interface PaneLink {
  cells: Cells[];
  link: { kind: 'url' | 'path'; text: string };
}

export const overPopover = (target: EventTarget | null | undefined) => !!(target as Element | null)?.closest?.('.math-popover');

/** A view laid over the terminal inside its host that takes the pointer
 * and the wheel itself (an agent's preview curtain, [data-term-overlay]):
 * what happens in it is not the terminal's. */
export const overOverlay = (target: EventTarget | null | undefined) => !!(target as Element | null)?.closest?.('[data-term-overlay]');

/** Whether (px, py) lies in the triangle a, b, c. */
export function inTriangle(px: number, py: number, a: [number, number], b: [number, number], c: [number, number]) {
  const side = (p: [number, number], q: [number, number]) => (q[0] - p[0]) * (py - p[1]) - (q[1] - p[1]) * (px - p[0]);
  const d1 = side(a, b);
  const d2 = side(b, c);
  const d3 = side(c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

export const cellsKey = (c: Cells[] | undefined) => (c ? c.map((x) => `${x.y}:${x.from}-${x.to}`).join(' ') : '');

/** A row's text with the column of each UTF-16 index, as links.ts reads rows. */
export function rowCols(r: Row | undefined): RowText {
  const colOf: number[] = [];
  let text = '';
  if (!r) return { text, colOf: [0] };
  const cols = r.codes.length;
  let writtenEnd = 0;
  for (let x = 0; x < cols; x++) {
    const w = r.wide[x];
    if (w === 2 || w === 3) continue;
    const code = r.codes[x];
    const s = r.text[x] ?? (code ? String.fromCodePoint(code) : ' ');
    for (let i = 0; i < s.length; i++) colOf.push(x);
    text += s;
    if (code !== 0 || r.text[x]) writtenEnd = text.length;
  }
  colOf.push(cols);
  return { text, colOf, wrap: r.wrap, writtenEnd };
}

/** The cell under a client position and the position in device pixels.
 * `py` includes `scrollOffsetPx` for selection/links/math hit-testing;
 * `rawPy` is the unshifted viewport pixel Y for TUI mouse reporting. */
export function cellAtClient(
  host: HTMLElement,
  metrics: Metrics | undefined,
  dpr: number,
  clientX: number,
  clientY: number,
  scrollOffsetPx = 0,
) {
  const r = host.getBoundingClientRect();
  const m = metrics ?? { cw: 8, ch: 16 };
  const px = (clientX - r.left) * dpr;
  const rawPy = (clientY - r.top) * dpr;
  const py = rawPy + scrollOffsetPx;
  return { col: Math.floor(px / m.cw), row: Math.floor(py / m.ch), px, py, rawPy };
}

export function clampCellCoord(c: { col: number; row: number }, term: Terminal | undefined, maxRows?: number) {
  const rows = Math.max(1, maxRows ?? term?.rows ?? 1);
  return { col: Math.max(0, Math.min(c.col, (term?.cols ?? 1) - 1)), row: Math.max(0, Math.min(c.row, rows - 1)) };
}
