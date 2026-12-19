import { mainWindow } from '@workspace/client-core/window';
// Stream attachment, backoff retries, first-paint deferral, prelude reattach
// & input queue, program reopen, scroll memory, and credit acks for TermPane.

import { displayColors, type Appearance } from '../appearance';
import { clientScope, clientScopeSignal } from '@workspace/client-core/clientScope';
import { retryDelay } from '@workspace/client-core/retry';
import { onPrelude, preludeOf, type Prelude } from '../../preludes';
import type { Display } from '../../connection';
import { CORE_ENDED, TermError } from '../../protocol';
import type { Metrics } from '../atlas';
import { programCopied, userInput } from '../clipboard';
import type { Vt } from '../module';
import { hexColor, type Renderer } from '../renderer';
import { Terminal, newFrame, type Frame } from '../terminal';
import { replayPrelude, restorePaneScroll, savePaneScroll } from './prelude';
import {
  ATTACH_BUSY_RETRIES,
  ATTACH_RETRIES,
  ATTACH_RETRY_MAX_MS,
  ATTACH_RETRY_MIN_MS,
  PAINT_BULK,
  PAINT_MAX_MS,
  PAINT_ONE_CREDIT,
  PAINT_QUIET_LONG_MS,
  PAINT_QUIET_MS,
  PRELUDE_SETTLE_MS,
  SEND_QUEUE_MAX,
  type PaneOptions,
} from './types';

export interface PaneStreamHost {
  readonly o: PaneOptions;
  getVt(): Vt | undefined;
  getTerm(): Terminal | undefined;
  setTerm(term: Terminal | undefined): void;
  getFrame(): Frame;
  setFrame(frame: Frame): void;
  getRenderer(): Renderer | undefined;
  getMetrics(): Metrics | undefined;
  getAppearance(): Appearance;
  getGrid(): { cols: number; rows: number };
  getSentGrid(): { cols: number; rows: number };
  setSentGrid(grid: { cols: number; rows: number }): void;
  sendResize(stream: number, cols: number, rows: number): void;
  scheduleResizeVerify(): void;
  clearResizeVerify(): void;
  isDisposed(): boolean;
  isHidden(): boolean;
  isFocused(): boolean;
  getFocused(): boolean;
  onFocusChange(): void;
  resetCursorAndBlink(): void;
  resetHold(): void;
  onHold(held: boolean): void;
  schedule(): void;
}

type Program = { pid: number; started?: number };
type PendingInput = { chunks: Uint8Array[]; size: number };
type StreamOwner =
  { kind: 'attaching'; input?: PendingInput; unacked: number } | { kind: 'attached'; stream: number; program?: Program; unacked: number };
type Attachment =
  | { kind: 'idle' | 'offline' | 'exhausted' | 'disposed' }
  | { kind: 'backoff'; timer: number }
  | StreamOwner
  | { kind: 'ended'; program?: Program; coreEnded: boolean };

// @state terminal-pane-stream | Client visit and mounted terminal | Stream closure, core exit or unmount | Reconnect or await a different program | Detach the viewer and drop pending input | Terminal pane
// @state-input client-scope | A change of hub ends the old attachment even when stream IDs repeat
// @state-input terminal-prelude | A different history snapshot requires a new emulator
// @state-input terminal-scroll | Restore this terminal's position after its first paint
export class PaneStreamController {
  private readonly scope = clientScope();
  private readonly visit = clientScopeSignal();
  private phase: Attachment = { kind: 'idle' };
  private program?: Program;
  private sentDisplay = '';
  private preludeShown?: Prelude;
  private preludeTimer?: number;
  // The last frame can remain visible after the stream has ended.
  private paint: 'empty' | 'viewed' | { bytes: number; timer?: number; end: number; limit: number } = 'empty';

  get painting() {
    return typeof this.paint === 'object';
  }
  get stream() {
    return this.phase.kind === 'attached' ? this.phase.stream : undefined;
  }

  private transition(next: Attachment) {
    if (this.phase.kind === 'backoff') mainWindow().clearTimeout(this.phase.timer);
    if (this.phase.kind === 'attaching') this.phase.input = undefined;
    this.phase = next;
  }

  private offConnection: () => void = () => {};
  private offPrelude: () => void = () => {};
  private offProgram: () => void = () => {};

  constructor(private readonly h: PaneStreamHost) {}

  start() {
    this.visit.addEventListener('abort', this.dispose, { once: true });
    this.offConnection = this.h.o.onConnection((up) => {
      if (!up) return;
      if (this.phase.kind === 'ended') return this.reopen(true);
      if (this.phase.kind === 'offline') this.transition({ kind: 'idle' });
      this.retryAttach();
    });
    this.offPrelude = onPrelude(this.h.o.m, this.h.o.address, () => this.preludeChanged());
    this.offProgram = this.h.o.onProgram?.((pid, started) => this.setProgram(pid, started)) ?? (() => {});
  }

  /** The terminal's colors, scrollback and cursor from the settings. */
  configure(term: Terminal) {
    const a = this.h.getAppearance();
    const c = a.colors;
    term.setColors({
      fg: hexColor(c.foreground),
      bg: hexColor(c.background),
      cursor: hexColor(c.cursor),
      palette: c.palette.map(hexColor),
    });
    term.setBoldIsBright(a.boldIsBright);
    term.setCursorDefaults(a.cursorStyle, a.cursorBlink);
    term.setScrollback(this.h.o.scrollback());
    // The core answers programs' color and size queries itself, from what
    // the viewer that sizes the terminal told it last.
    if (this.stream !== undefined && this.sizes()) {
      const d = this.display();
      const key = JSON.stringify(d);
      if (key !== this.sentDisplay) {
        this.sentDisplay = key;
        this.h.o.connection.facts?.(this.stream, d);
      }
    }
  }

  /** The display an attach sends, recorded as the one the core has. */
  private sentDisplayOf(): Display {
    const d = this.display();
    this.sentDisplay = JSON.stringify(d);
    return d;
  }

  /** What the core answers this terminal's programs with: the theme's
   * colors and the cell size in pixels. */
  private display(): Display {
    const d = displayColors(this.h.getAppearance().colors);
    const metrics = this.h.getMetrics();
    if (metrics) d.cell = [Math.max(1, Math.round(metrics.cw)), Math.max(1, Math.round(metrics.ch))];
    return d;
  }

  /** Whether the pane sizes its terminal (PaneOptions.sizing). */
  private sizes(): boolean {
    return this.h.o.sizing?.() !== false;
  }

  retryAttach() {
    if (this.phase.kind === 'exhausted' || this.phase.kind === 'backoff') this.transition({ kind: 'idle' });
    this.attach();
  }

  attach() {
    if (this.phase.kind === 'idle') this.begin();
  }

  /** A deliberate repaint can buffer keystrokes only until this specific attempt settles. */
  reattach(): boolean {
    if (this.phase.kind !== 'attached' || this.inactive) return false;
    const { stream } = this.phase;
    this.transition({ kind: 'idle' });
    this.h.o.connection.detach(stream);
    return this.begin(0, true);
  }

  private get inactive() {
    return this.visit.aborted || this.h.isDisposed() || this.phase.kind === 'disposed';
  }

  private begin(failures = 0, bufferInput = false): boolean {
    const vt = this.h.getVt();
    const grid = this.h.getGrid();
    const link = this.h.o.connection;
    if (this.inactive || !vt || !grid.cols || !link.connected) return false;
    let owner: StreamOwner | undefined = { kind: 'attaching', input: bufferInput ? { chunks: [], size: 0 } : undefined, unacked: 0 };
    this.transition(owner);
    const active = () => !this.inactive && this.phase === owner;
    // A new emulator per attach: the first paint brings the screen and its
    // history, and the view goes back where it was (scrollMemory.ts).
    this.noteScroll();
    this.cancelPaint();
    this.paint = { bytes: 0, end: 0, limit: 0 };
    this.h.resetHold();
    this.h.getTerm()?.dispose();
    // What a prelude written into it would answer, report or ring is dropped.
    let replaying = false;
    const term = new Terminal(vt, grid.cols, grid.rows, {
      reply: (data) => !replaying && active() && owner?.kind === 'attached' && link.write(owner.stream, data, true),
      // Not for a bell of the history painted, nor of a terminal not shown.
      bell: () => !this.painting && !this.h.isHidden() && this.h.o.onBell(),
      title: (s) => !replaying && this.h.o.onTitle?.(s),
      clipboard: (text) => !replaying && programCopied(this.h.o.m, text),
      dark: () => this.h.getAppearance().theme === 'dark',
      hold: (held) => {
        if (!replaying) this.h.onHold(held);
      },
    });
    const metrics = this.h.getMetrics();
    if (metrics) term.resize(grid.cols, grid.rows, metrics.cw, metrics.ch);
    this.configure(term);
    this.h.setTerm(term);
    this.h.setFrame(newFrame(grid.cols, grid.rows));
    this.h.resetCursorAndBlink();
    this.h.getRenderer()?.invalidate();
    this.preludeShown = preludeOf(this.h.o.m, this.h.o.address);
    if (this.preludeShown) {
      replaying = true;
      try {
        replayPrelude(term, this.preludeShown);
      } finally {
        replaying = false;
      }
    }
    // A pane that does not size its terminal attaches without a size, which
    // both terminal cores take as a viewer that leaves the size as it is
    // (docs/features/22-terminal-protocol.md), and tells nothing of its
    // display.
    const sizes = this.sizes();
    const attachCols = sizes ? grid.cols : 0;
    const attachRows = sizes ? grid.rows : 0;
    this.h.setSentGrid({ cols: attachCols, rows: attachRows });
    link
      .attach(
        {
          machine: this.h.o.m,
          terminal: this.h.o.address,
          cols: attachCols,
          rows: attachRows,
          history: this.h.o.history?.() ?? this.h.o.scrollback(),
          ...(sizes ? { display: this.sentDisplayOf() } : {}),
        },
        {
          output: (data) => {
            if (!active()) return;
            term.write(data);
            if (active()) this.output(data.length);
          },
          resized: (cols, rows) => {
            if (!active()) return;
            term.resize(cols, rows);
            if (!this.h.isHidden()) this.h.schedule();
          },
          closed: (reason, exitCode) => {
            // The link can close and reuse the number before attach resolves,
            // even after disposal. No stream is left for that reply to detach.
            const current = active();
            owner = undefined;
            if (!current) return;
            const program = this.phase.kind === 'attached' ? (this.phase.program ?? this.program) : this.program;
            this.transition(
              reason === 'disconnected' ? { kind: 'offline' } : { kind: 'ended', program, coreEnded: CORE_ENDED.has(reason) },
            );
            this.h.setSentGrid({ cols: 0, rows: 0 });
            this.h.clearResizeVerify();
            if (reason === 'disconnected') return;
            this.h.o.onClosed(reason, exitCode);
            // Another program may be known already.
            this.reopen();
          },
        },
      )
      .then(
        (s) => {
          if (owner?.kind !== 'attaching') return;
          if (!active()) return link.detach(s);
          const queued = owner.input?.chunks;
          owner = { kind: 'attached', stream: s, program: this.program, unacked: owner.unacked };
          this.transition(owner);
          this.ack();
          this.awaitPaint();
          const curGrid = this.h.getGrid();
          const sentGrid = this.h.getSentGrid();
          const sizing = this.sizes();
          if (sizing && (curGrid.cols !== sentGrid.cols || curGrid.rows !== sentGrid.rows)) {
            this.h.sendResize(s, curGrid.cols, curGrid.rows);
            this.h.getRenderer()?.invalidate();
            this.h.schedule();
          }
          if (sizing) this.h.scheduleResizeVerify();
          const focusedNow = this.h.isFocused();
          if (focusedNow !== this.h.getFocused()) {
            this.h.onFocusChange();
          } else if (this.h.getFocused()) {
            link.focus(s, true);
          }
          // The theme or font may have changed while attaching.
          if (sizing && JSON.stringify(this.display()) !== this.sentDisplay) this.configure(term);
          // What was typed while it attached again for a prelude.
          if (queued)
            for (const bytes of queued) {
              if (!active()) return;
              link.write(s, bytes);
            }
          if (!active()) return;
          this.h.o.onAttached?.();
          // A prelude that changed while attaching is shown by attaching again.
          if (preludeOf(this.h.o.m, this.h.o.address) !== this.preludeShown) this.preludeChanged();
        },
        (e) => {
          if (!active()) return;
          this.cancelPaint();
          const max = e instanceof TermError && e.kind === 'busy' ? ATTACH_BUSY_RETRIES : ATTACH_RETRIES;
          if (failures >= max) {
            this.transition({ kind: 'exhausted' });
            this.h.o.onAttachFailed?.(e);
            return;
          }
          const base = Math.min(ATTACH_RETRY_MAX_MS, ATTACH_RETRY_MIN_MS * 2 ** failures);
          const timer = mainWindow().setTimeout(() => {
            this.transition({ kind: 'idle' });
            this.begin(failures + 1);
          }, retryDelay(base));
          this.transition({ kind: 'backoff', timer });
        },
      );
    return true;
  }

  private output(bytes: number) {
    const phase = this.phase;
    if (phase.kind !== 'attached' && phase.kind !== 'attaching') return;
    phase.unacked += bytes;
    if (!this.painting && !this.h.isHidden()) return this.h.schedule();
    // History needs credit to finish painting. Hidden panes never draw.
    this.ack();
    this.awaitPaint(bytes);
  }

  private cancelPaint() {
    if (typeof this.paint === 'object') mainWindow().clearTimeout(this.paint.timer);
    this.paint = 'empty';
  }

  private awaitPaint(bytes = 0) {
    const paint = this.paint;
    if (typeof paint !== 'object') return;
    const now = performance.now();
    if (!paint.limit) paint.end = paint.limit = now + PAINT_MAX_MS;
    else if (!bytes) return;
    if (bytes) {
      paint.bytes += bytes;
      const quiet = paint.bytes > PAINT_ONE_CREDIT ? PAINT_QUIET_LONG_MS : PAINT_QUIET_MS;
      // Bulk can defer the first paint. A spinner can only bring it forward.
      paint.end = bytes >= PAINT_BULK ? Math.min(paint.limit, now + quiet) : Math.min(paint.end, now + PAINT_QUIET_MS);
    }
    mainWindow().clearTimeout(paint.timer);
    paint.timer = mainWindow().setTimeout(
      () => {
        if (this.inactive || this.paint !== paint) return;
        this.paint = 'viewed';
        const term = this.h.getTerm();
        restorePaneScroll(this.h.o.m, this.h.o.address, term, this.h.getFrame());
        if (this.h.getFocused() && term) this.send(term.encodeFocus(true), false);
        this.h.getRenderer()?.invalidate();
        this.h.schedule();
      },
      Math.max(0, paint.end - now),
    );
  }

  /** The terminal's prelude appeared, changed or went: once its changes
   * paused, an attached pane attaches again to show what it is now. */
  private preludeChanged() {
    if (this.h.isDisposed()) return;
    mainWindow().clearTimeout(this.preludeTimer);
    this.preludeTimer = mainWindow().setTimeout(() => {
      if (preludeOf(this.h.o.m, this.h.o.address) === this.preludeShown) return;
      this.reattach();
    }, PRELUDE_SETTLE_MS);
  }

  setProgram(pid: number | undefined, started?: number) {
    this.program = pid === undefined ? undefined : { pid, started };
    const phase = this.phase;
    if (phase.kind === 'attached') phase.program ??= this.program;
    else if (phase.kind === 'ended') this.reopen();
    else if (this.program && (phase.kind === 'backoff' || phase.kind === 'exhausted')) this.retryAttach();
  }

  private reopen(reconnected = false) {
    const phase = this.phase;
    if (this.inactive || phase.kind !== 'ended') return;
    // A kept shell may reuse the same pid after the core restarts.
    if (reconnected && phase.coreEnded) phase.program = undefined;
    const current = this.program,
      ended = phase.program;
    if (
      !current ||
      (ended &&
        current.pid === ended.pid &&
        (current.started === undefined || ended.started === undefined || current.started === ended.started))
    )
      return;
    this.transition({ kind: 'idle' });
    this.h.o.onReopen?.();
    this.attach();
  }

  canSend(): boolean {
    return !this.inactive && (this.phase.kind === 'attached' || (this.phase.kind === 'attaching' && !!this.phase.input));
  }

  /** Sends bytes to the program. */
  send(bytes: Uint8Array, user = true) {
    if (!bytes.length || !this.canSend()) return;
    if (user) {
      userInput();
      const term = this.h.getTerm();
      if (term && !term.atBottom) {
        term.scroll('bottom');
        this.h.schedule();
      }
    }
    const phase = this.phase;
    if (phase.kind === 'attached') return this.h.o.connection.write(phase.stream, bytes);
    if (phase.kind !== 'attaching' || !phase.input || phase.input.size + bytes.length > SEND_QUEUE_MAX) return;
    phase.input.chunks.push(bytes.slice());
    phase.input.size += bytes.length;
  }

  ack() {
    const phase = this.phase;
    if (phase.kind !== 'attached' || !phase.unacked) return;
    const bytes = phase.unacked;
    phase.unacked = 0;
    this.h.o.connection.ack(phase.stream, bytes);
  }

  noteScroll() {
    // Disposal can follow the switch. Remember the old view under its own key.
    savePaneScroll(this.h.o.m, this.h.o.address, this.h.getTerm(), this.paint === 'viewed', this.h.getFrame(), this.scope);
  }

  dispose = () => {
    if (this.phase.kind === 'disposed') return;
    this.visit.removeEventListener('abort', this.dispose);
    this.noteScroll();
    const stream = this.stream;
    this.transition({ kind: 'disposed' });
    if (stream !== undefined) this.h.o.connection.detach(stream);
    this.offConnection();
    this.offPrelude();
    this.offProgram();
    this.h.clearResizeVerify();
    mainWindow().clearTimeout(this.preludeTimer);
    this.cancelPaint();
  };
}
