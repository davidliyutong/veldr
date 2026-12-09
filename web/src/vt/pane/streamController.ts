// Stream attachment, backoff retries, first-paint deferral, prelude reattach
// & input queue, program reopen, scroll memory, and credit acks for TermPane.

import { displayColors, type Appearance } from '../appearance';
import { retryDelay } from '../../lib/retry';
import { onPrelude, preludeOf, type Prelude } from '../../state/preludes';
import type { Display } from '../../term/connection';
import { CORE_ENDED, TermError } from '../../term/protocol';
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

export class PaneStreamController {
  stream?: number;
  /** An attach's first paint is on its way: nothing is drawn. */
  painting = false;

  /** The display facts the core has for the stream (JSON), to send changes only. */
  private sentDisplay = '';
  private attaching = false;
  private attachFailures = 0;
  private attachTimer?: number;
  /** Output bytes written but not yet acknowledged. */
  private unacked = 0;
  /** The emulator's first paint is over and the view went back where it
   * was: from then on where its view is counts (noteScroll). */
  private viewed = false;
  /** When the first paint is taken to be over (performance.now()). */
  private paintEnd = 0;
  private paintBytes = 0;
  private paintTimer?: number;
  /** The prelude the emulator was given (state/preludes.ts): another one
   * is shown by attaching again. */
  private preludeShown?: Prelude;
  private preludeTimer?: number;
  /** A prelude is being written into the emulator: what it answers,
   * reports or rings is not the program's. */
  private replaying = false;
  /** Input sent while the pane attaches again for a prelude, and its size:
   * sent on the new stream once it is there (send). */
  private queue?: Uint8Array[];
  private queued = 0;
  /** The stream ended for good (the program's end): nothing attaches until
   * the terminal has another program (setProgram). */
  private closedFor = false;
  /** The stream closed because the core or host ended (rather than the program
   * exiting): after reconnect a restarted kept shell may reuse the same pid. */
  private closedByCore = false;
  /** The stream ended because the connection or backend dropped: waits for
   * onConnection(true) rather than retrying on program updates while away. */
  private disconnected = false;
  /** The pid of the terminal's program while its record says it is live
   * (setProgram); the program the stream was attached to; the one whose
   * stream ended for good. */
  private program?: number;
  private streamProgram?: number;
  private endedProgram?: number;

  private offConnection: () => void = () => {};
  private offPrelude: () => void = () => {};
  private offProgram: () => void = () => {};

  constructor(private readonly h: PaneStreamHost) {}

  start() {
    this.offConnection = this.h.o.onConnection((up) => {
      if (!up) return;
      // The connection or the machine's terminals are back: a new round
      // of attempts. A pane closed by core/host shutdown forgets endedProgram
      // so a restarted kept shell that reused the same pid still reopens.
      this.disconnected = false;
      if (this.closedFor && this.closedByCore) this.endedProgram = undefined;
      this.attachFailures = 0;
      window.clearTimeout(this.attachTimer);
      this.attachTimer = undefined;
      this.reopen();
      this.attach();
    });
    this.offPrelude = onPrelude(this.h.o.m, this.h.o.address, () => this.preludeChanged());
    this.offProgram = this.h.o.onProgram?.((pid) => this.setProgram(pid)) ?? (() => {});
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
    if (this.stream !== undefined && !this.h.o.viewOnly() && this.sizes()) {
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

  canRetryAfterResize(): boolean {
    return this.stream === undefined && !this.attaching && !this.closedFor && !this.disconnected && this.attachFailures > 0;
  }

  retryAttachNow() {
    this.attachFailures = 0;
    window.clearTimeout(this.attachTimer);
    this.attachTimer = undefined;
    this.attach();
  }

  /** Attaches to the terminal once its grid is known and the connection is up. */
  attach() {
    const vt = this.h.getVt();
    const grid = this.h.getGrid();
    if (this.h.isDisposed() || this.stream !== undefined || this.attaching || !vt || !grid.cols || this.closedFor) return;
    if (!this.h.o.connection.connected) return;
    this.attaching = true;
    // A new emulator per attach: the first paint brings the screen and its
    // history, and the view goes back where it was (scrollMemory.ts).
    this.noteScroll();
    this.viewed = false;
    this.h.resetHold();
    this.h.getTerm()?.dispose();
    // What a prelude written into it would answer, report or ring is dropped.
    const term = new Terminal(vt, grid.cols, grid.rows, {
      reply: (data) =>
        !this.replaying && this.stream !== undefined && !this.h.o.viewOnly() && this.h.o.connection.write(this.stream, data, true),
      // Not for a bell of the history painted, nor of a terminal not shown.
      bell: () => !this.painting && !this.h.isHidden() && this.h.o.onBell(),
      title: (s) => !this.replaying && this.h.o.onTitle?.(s),
      clipboard: (text) => !this.replaying && !this.h.o.viewOnly() && programCopied(this.h.o.m, text),
      dark: () => this.h.getAppearance().theme === 'dark',
      hold: (held) => {
        if (!this.replaying) this.h.onHold(held);
      },
    });
    const metrics = this.h.getMetrics();
    if (metrics) term.resize(grid.cols, grid.rows, metrics.cw, metrics.ch);
    this.configure(term);
    this.h.setTerm(term);
    this.h.setFrame(newFrame(grid.cols, grid.rows));
    this.h.resetCursorAndBlink();
    this.h.getRenderer()?.invalidate();
    window.clearTimeout(this.paintTimer);
    this.paintTimer = undefined;
    this.painting = true;
    this.preludeShown = preludeOf(this.h.o.m, this.h.o.address);
    if (this.preludeShown) {
      this.replaying = true;
      try {
        replayPrelude(term, this.preludeShown);
      } finally {
        this.replaying = false;
      }
    }
    this.paintBytes = 0;
    let paintLimit = 0;
    const ensurePaintLimit = () => {
      if (!paintLimit) {
        paintLimit = performance.now() + PAINT_MAX_MS;
        this.awaitPaint(paintLimit);
      }
      return paintLimit;
    };
    const observe = this.h.o.viewOnly();
    // A pane that does not size its terminal attaches without a size, which
    // both terminal cores take as a viewer that leaves the size as it is
    // (docs/features/22-terminal-protocol.md), and tells nothing of its
    // display.
    const sizes = this.sizes();
    const attachCols = sizes ? grid.cols : 0;
    const attachRows = sizes ? grid.rows : 0;
    this.h.setSentGrid({ cols: attachCols, rows: attachRows });
    this.h.o.connection
      .attach(
        {
          machine: this.h.o.m,
          terminal: this.h.o.address,
          cols: attachCols,
          rows: attachRows,
          history: this.h.o.history?.() ?? this.h.o.scrollback(),
          observe,
          ...(sizes ? { display: this.sentDisplayOf() } : {}),
        },
        {
          output: (data) => {
            if (this.h.getTerm() !== term) return;
            term.write(data);
            this.unacked += data.length;
            if (!this.painting) {
              // Kept-alive hidden terminals immediately return credit without scheduling a rAF.
              if (this.h.isHidden()) {
                this.ack();
                return;
              }
              return this.h.schedule();
            }
            const limit = ensurePaintLimit();
            // Credit is returned at once: the rest of the paint waits for it.
            this.ack();
            this.paintBytes += data.length;
            const now = performance.now();
            // Bulk puts the end off; a program's own small output only brings it nearer.
            const quiet = now + (this.paintBytes > PAINT_ONE_CREDIT ? PAINT_QUIET_LONG_MS : PAINT_QUIET_MS);
            this.awaitPaint(data.length >= PAINT_BULK ? Math.min(limit, quiet) : Math.min(this.paintEnd, now + PAINT_QUIET_MS));
          },
          resized: (cols, rows) => {
            if (this.h.getTerm() !== term) return;
            term.resize(cols, rows);
            if (!this.h.isHidden()) this.h.schedule();
          },
          closed: (reason, exitCode) => {
            if (this.h.getTerm() !== term) return;
            this.stream = undefined;
            this.h.setSentGrid({ cols: 0, rows: 0 });
            this.h.clearResizeVerify();
            this.unacked = 0;
            this.dropQueue();
            const program = this.streamProgram ?? this.program;
            this.streamProgram = undefined;
            if (reason === 'disconnected') {
              this.disconnected = true;
              return; // attached again when the connection is back
            }
            this.closedFor = true;
            this.closedByCore = CORE_ENDED.has(reason);
            this.endedProgram = program;
            this.h.o.onClosed(reason, exitCode);
            // Another program may be known already.
            this.reopen();
          },
        },
      )
      .then(
        (s) => {
          this.attaching = false;
          if (this.h.isDisposed() || this.h.getTerm() !== term) return this.h.o.connection.detach(s);
          this.disconnected = false;
          this.attachFailures = 0;
          this.stream = s;
          this.streamProgram = this.program;
          if (this.painting) ensurePaintLimit();
          const curGrid = this.h.getGrid();
          const sentGrid = this.h.getSentGrid();
          const sizing = !observe && this.sizes();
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
            this.h.o.connection.focus(s, true);
          }
          // The theme or font may have changed while attaching.
          if (sizing && JSON.stringify(this.display()) !== this.sentDisplay) this.configure(term);
          // What was typed while it attached again for a prelude.
          const queue = this.queue ?? [];
          this.dropQueue();
          for (const bytes of queue) this.h.o.connection.write(s, bytes);
          this.h.o.onAttached?.();
          // A prelude that changed while attaching is shown by attaching again.
          if (preludeOf(this.h.o.m, this.h.o.address) !== this.preludeShown) this.preludeChanged();
        },
        (e) => {
          this.attaching = false;
          // What was typed for it goes: the stream may come much later, or never.
          this.dropQueue();
          // No first paint comes: the remembered view waits for the next
          // emulator, which an empty one must not take.
          if (this.h.getTerm() === term) {
            window.clearTimeout(this.paintTimer);
            this.painting = false;
          }
          const busy = e instanceof TermError && e.kind === 'busy';
          const maxRetries = busy ? ATTACH_BUSY_RETRIES : ATTACH_RETRIES;
          if (this.h.isDisposed()) return;
          if (++this.attachFailures > maxRetries) {
            this.h.o.onAttachFailed?.(e);
            return;
          }
          const base = Math.min(ATTACH_RETRY_MAX_MS, ATTACH_RETRY_MIN_MS * 2 ** Math.min(this.attachFailures - 1, 3));
          window.clearTimeout(this.attachTimer);
          this.attachTimer = window.setTimeout(() => this.attach(), retryDelay(base));
        },
      );
  }

  /** Manually retries attaching after a permanent attach failure. */
  retryAttach() {
    if (this.h.isDisposed() || this.closedFor) return;
    window.clearTimeout(this.attachTimer);
    this.attachFailures = 0;
    this.attach();
  }

  /** Ends the first paint at a time (performance.now()), unless more of it comes first. */
  private awaitPaint(at: number) {
    this.paintEnd = at;
    window.clearTimeout(this.paintTimer);
    this.paintTimer = window.setTimeout(
      () => {
        if (this.h.isDisposed() || !this.painting) return;
        this.painting = false;
        this.viewed = true;
        restorePaneScroll(this.h.o.m, this.h.o.address, this.h.getTerm(), this.h.getFrame());
        // A program that asked to be told has the focus again: it was told
        // of its loss when the pane before this one lost it, and the paint
        // brought the mode this emulator answers by.
        const term = this.h.getTerm();
        if (this.h.getFocused() && term) this.send(term.encodeFocus(true), false);
        this.h.getRenderer()?.invalidate();
        this.h.schedule();
      },
      Math.max(0, at - performance.now()),
    );
  }

  /** The terminal's prelude appeared, changed or went: once its changes
   * paused, an attached pane attaches again to show what it is now. */
  private preludeChanged() {
    if (this.h.isDisposed()) return;
    window.clearTimeout(this.preludeTimer);
    this.preludeTimer = window.setTimeout(() => {
      if (preludeOf(this.h.o.m, this.h.o.address) === this.preludeShown) return;
      this.reattach();
    }, PRELUDE_SETTLE_MS);
  }

  /** Attaches again with a new emulator (a prelude to show, more history
   * asked for): input sent meanwhile waits for the new stream. Returns
   * whether it attaches again. */
  reattach(): boolean {
    if (this.h.isDisposed() || this.closedFor || this.attaching || this.stream === undefined) return false;
    this.h.o.connection.detach(this.stream);
    this.stream = undefined;
    this.unacked = 0;
    this.queue = [];
    this.queued = 0;
    this.attach();
    if (!this.attaching) this.dropQueue();
    return this.attaching;
  }

  private dropQueue() {
    this.queue = undefined;
    this.queued = 0;
  }

  /** The pid of the terminal's program, as its record says (onProgram). */
  setProgram(pid: number | undefined) {
    this.program = pid;
    // Attached before the record was known: the stream is the program's.
    if (pid !== undefined && this.stream !== undefined && this.streamProgram === undefined) this.streamProgram = pid;
    if (this.closedFor) return this.reopen();
    // A kept terminal that answered unavailable while its shell restarted
    // may have exhausted its attach retries before the new program arrived.
    if (pid !== undefined && !this.disconnected && this.stream === undefined && !this.attaching && this.attachFailures > 0) {
      this.retryAttachNow();
    }
  }

  private reopen() {
    const pid = this.program;
    if (this.h.isDisposed() || !this.closedFor || pid === undefined || pid === this.endedProgram) return;
    this.closedFor = false;
    this.closedByCore = false;
    this.endedProgram = undefined;
    this.attachFailures = 0;
    this.h.o.onReopen?.();
    this.attach();
  }

  /** Whether send now delivers bytes, or holds them for a prelude reattach. */
  canSend(): boolean {
    return !this.h.isDisposed() && !this.h.o.viewOnly() && (this.stream !== undefined || !!this.queue);
  }

  /** Sends bytes to the program (not when view only). */
  send(bytes: Uint8Array, user = true) {
    if (!bytes.length || (this.stream === undefined && !this.queue) || this.h.o.viewOnly()) return;
    if (user) {
      userInput();
      const term = this.h.getTerm();
      if (term && !term.atBottom) {
        term.scroll('bottom');
        this.h.schedule();
      }
    }
    if (this.stream !== undefined) return this.h.o.connection.write(this.stream, bytes);
    if (!this.queue || this.queued + bytes.length > SEND_QUEUE_MAX) return;
    this.queue.push(bytes.slice());
    this.queued += bytes.length;
  }

  /** Returns the credit of the output drawn. */
  ack() {
    if (this.stream !== undefined && this.unacked > 0) this.h.o.connection.ack(this.stream, this.unacked);
    this.unacked = 0;
  }

  noteScroll() {
    savePaneScroll(this.h.o.m, this.h.o.address, this.h.getTerm(), this.viewed, this.h.getFrame());
  }

  dispose() {
    this.noteScroll();
    if (this.stream !== undefined) this.h.o.connection.detach(this.stream);
    this.stream = undefined;
    this.dropQueue();
    this.offConnection();
    this.offPrelude();
    this.offProgram();
    window.clearTimeout(this.preludeTimer);
    window.clearTimeout(this.paintTimer);
    window.clearTimeout(this.attachTimer);
  }
}
