import { mainWindow } from '@workspace/client-core/window';
// Stream attachment, backoff retries, first-paint deferral, prelude reattach
// & input queue, program reopen, scroll memory, and credit acks for TermPane.

import { displayColors, type Appearance } from '../appearance';
import { clientScope, clientScopeSignal } from '@workspace/client-core/clientScope';
import { retryDelay } from '@workspace/client-core/retry';
import { onPrelude, preludeOf, type Prelude } from '../../preludes';
import { FrameKind, type SyncKind } from '@workspace/hub-contract/terminal';
import type { Display } from '../../connection';
import { CORE_ENDED, TermError } from '../../protocol';
import type { Metrics } from '../atlas';
import { programCopied, userInput } from '../clipboard';
import type { Vt } from '../module';
import { hexColor, type Renderer } from '../renderer';
import { TerminalReplica, type ReplicaOptions } from './replica';
import { Terminal, newFrame, type Frame, type TerminalCallbacks } from '../terminal';
import { ANCHOR_ROWS, type Place } from '../scrollMemory';
import { prependPrelude, restorePaneScroll, restorePlace, savePaneScroll } from './prelude';
import {
  ATTACH_BUSY_RETRIES,
  ATTACH_RETRIES,
  ATTACH_RETRY_MAX_MS,
  ATTACH_RETRY_MIN_MS,
  HIDDEN_DRAIN_BUDGET_MS,
  HIDDEN_DRAIN_INTERVAL_MS,
  HIDDEN_DRAIN_MAX_BYTES,
  INLINE_FAST_MAX_BYTES,
  INLINE_FAST_MAX_MS,
  PAINT_BULK,
  PAINT_MAX_MS,
  PAINT_ONE_CREDIT,
  PAINT_QUIET_LONG_MS,
  PAINT_QUIET_MS,
  PRELUDE_SETTLE_MS,
  SEND_QUEUE_MAX,
  SHOW_SYNC_BUDGET_MS,
  SHOW_SYNC_MAX_BYTES,
  VISIBLE_PARSE_BUDGET_MS,
  VISIBLE_PARSE_MAX_BYTES,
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
  getScrollOffsetPx(): number;
  resetScrollOffset(): void;
  onHistoryProgress(): void;
  resetCursorAndBlink(): void;
  resetHold(): void;
  onHold(held: boolean): void;
  schedule(): void;
}

const RESIZE_WATCH_MS = 1000;
const RESIZE_REDRAW_MAX_MS = 2000;

// A resize can cause an inline program to erase and reprint its entire transcript.
// This gates presentation only. The VT still consumes and acknowledges ordered data.
type ResizePaint = { place?: Place; total: number; limit: number } & ({ kind: 'watch' } | { kind: 'redraw'; timer: number });

type Program = { pid: number; started?: number };
type PendingInput = { chunks: Uint8Array[]; size: number };
type StreamOwner =
  | { kind: 'attaching'; retaining: boolean; input?: PendingInput; unacked: number }
  | { kind: 'attached'; stream: number; program?: Program; unacked: number };
type Attachment =
  | { kind: 'idle' | 'offline' | 'exhausted' | 'disposed' }
  | { kind: 'backoff'; timer: number }
  | StreamOwner
  | { kind: 'ended'; program?: Program; coreEnded: boolean };

type QueuedStreamEvent =
  | { kind: 'raw'; bytes: Uint8Array }
  | { kind: 'output'; payload: Uint8Array; syncKind: SyncKind }
  | { kind: 'deferred'; seq: bigint; bytes: Uint8Array; ackBytes: number }
  | { kind: 'resized'; cols: number; rows: number };

/** Ensures queued chunks never retain a backing slab larger than the chunk
 * (e.g. a 128 KiB PortSocket raw batch buffer from Wave 4B binary view mode). */
function ownBytes(data: Uint8Array): Uint8Array {
  return data.buffer.byteLength > data.byteLength ? data.slice() : data;
}

function ownEvent(ev: QueuedStreamEvent): QueuedStreamEvent {
  if (ev.kind === 'raw') {
    const bytes = ownBytes(ev.bytes);
    return bytes === ev.bytes ? ev : { kind: 'raw', bytes };
  }
  if (ev.kind === 'output') {
    const payload = ownBytes(ev.payload);
    return payload === ev.payload ? ev : { kind: 'output', payload, syncKind: ev.syncKind };
  }
  if (ev.kind === 'deferred') {
    const bytes = ownBytes(ev.bytes);
    return bytes === ev.bytes ? ev : { kind: 'deferred', seq: ev.seq, bytes, ackBytes: ev.ackBytes };
  }
  return ev;
}

function eventBytes(ev: QueuedStreamEvent): number {
  if (ev.kind === 'raw') return ev.bytes.byteLength;
  if (ev.kind === 'output') return ev.payload.byteLength;
  if (ev.kind === 'deferred') return ev.bytes.byteLength;
  return 0;
}

// Shared round-robin hidden-pane drain scheduler: caps total CPU time and bytes
// spent ingesting ALL hidden keptTerminals combined so background floods never
// starve visible 60fps terminals.
const hiddenDrainQueue = new Set<PaneStreamController>();
let hiddenDrainTimer: number | undefined;

function scheduleHiddenDrain(ctrl: PaneStreamController) {
  hiddenDrainQueue.add(ctrl);
  if (hiddenDrainTimer !== undefined) return;
  hiddenDrainTimer = mainWindow().setTimeout(runHiddenDrainTick, HIDDEN_DRAIN_INTERVAL_MS);
}

function unscheduleHiddenDrain(ctrl: PaneStreamController) {
  hiddenDrainQueue.delete(ctrl);
  if (hiddenDrainQueue.size === 0 && hiddenDrainTimer !== undefined) {
    mainWindow().clearTimeout(hiddenDrainTimer);
    hiddenDrainTimer = undefined;
  }
}

function runHiddenDrainTick() {
  hiddenDrainTimer = undefined;
  if (hiddenDrainQueue.size === 0) return;
  const start = performance.now();
  let totalBytes = 0;
  let steps = 0;
  const touched = new Set<PaneStreamController>();
  const ring = [...hiddenDrainQueue];
  let idx = 0;
  while (ring.length > 0) {
    if (steps > 0 && (totalBytes >= HIDDEN_DRAIN_MAX_BYTES || performance.now() - start >= HIDDEN_DRAIN_BUDGET_MS)) {
      break;
    }
    if (idx >= ring.length) idx = 0;
    const ctrl = ring[idx];
    if (!hiddenDrainQueue.has(ctrl)) {
      ring.splice(idx, 1);
      continue;
    }
    const remaining = Math.max(1, HIDDEN_DRAIN_MAX_BYTES - totalBytes);
    const bytes = ctrl.drainHiddenStep(remaining);
    touched.add(ctrl);
    totalBytes += bytes;
    steps++;
    if (!ctrl.hasHiddenPending()) {
      hiddenDrainQueue.delete(ctrl);
      ring.splice(idx, 1);
    } else {
      idx++;
    }
  }
  for (const ctrl of touched) ctrl.flushHiddenAck();
  if (hiddenDrainQueue.size > 0 && hiddenDrainTimer === undefined) {
    hiddenDrainTimer = mainWindow().setTimeout(runHiddenDrainTick, HIDDEN_DRAIN_INTERVAL_MS);
  }
}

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
  private replica?: TerminalReplica;
  private resizePaint?: ResizePaint;
  // Only unsequenced hc streams need to infer the end of their initial paint.
  private rawPaint?: 'viewed' | { bytes: number; timer?: number; end: number; limit: number };
  // Frame-budgeted FIFO queue for visible panes when burst output exceeds the
  // inline fast-path budget or history is still decoding (ack is withheld until consumed).
  private visibleQueue: QueuedStreamEvent[] = [];
  private visibleHead = 0;
  private visibleQueueBytes = 0;
  private frameParseMs = 0;
  private frameParseBytes = 0;
  // Bounded-budget FIFO queue for hidden kept-alive panes (ack is deferred until drained).
  private hiddenQueue: QueuedStreamEvent[] = [];
  private hiddenHead = 0;
  private deliverQueued?: (ev: QueuedStreamEvent, deferAck: boolean, suppressSchedule: boolean) => boolean;
  private failCurrentStream?: (err: unknown) => void;

  get visibleQueuedBytes() {
    return this.visibleQueueBytes;
  }
  get visibleQueuedCount() {
    return this.visibleQueue.length - this.visibleHead;
  }
  get hiddenQueuedCount() {
    return this.hiddenQueue.length - this.hiddenHead;
  }

  private get initialPaint() {
    return this.replica ? !this.replica.ready : this.phase.kind === 'attaching' || typeof this.rawPaint === 'object';
  }
  get painting() {
    return this.initialPaint || this.resizePaint?.kind === 'redraw' || (!!this.resizePaint?.place && this.loadingHistory);
  }
  get orderedGrid() {
    return !!this.replica || (this.phase.kind === 'attaching' && this.phase.retaining);
  }
  get loadingHistory() {
    return !!this.replica?.loadingHistory;
  }
  get ready() {
    return this.phase.kind === 'attached' && (!this.replica || this.replica.ready);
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

  constructor(
    private readonly h: PaneStreamHost,
    private readonly replicaOpts?: ReplicaOptions,
  ) {}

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
    // The incremental decoder owns the history budget until FINISH.
    if (!this.loadingHistory) term.setScrollback(this.h.o.scrollback());
    this.refreshDisplay();
  }

  refreshDisplay() {
    // The core answers programs' color and size queries itself, from what
    // the viewer that sizes the terminal told it last.
    if (!this.sizes()) {
      this.sentDisplay = '';
    } else if (this.stream !== undefined) {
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

  /** Synchronously completes any in-flight time-sliced snapshot history decode.
   * Returns true if a decoding phase was flushed. */
  flushHistory(): boolean {
    if (!this.replica?.loadingHistory) return false;
    try {
      const flushed = this.replica.flushHistory();
      if (flushed && !this.inactive) this.ack();
      return flushed;
    } catch (e) {
      this.failCurrentStream?.(e);
      return false;
    }
  }

  /** Synchronously completes any in-flight history decode and drains all queued
   * visible events so user reads (copy, search, selection, scroll, resize,
   * reattach) always observe committed bytes. */
  flushVisibleSync(): void {
    if (this.inactive) return;
    let drained = false;
    while (!this.inactive) {
      let progressed = false;
      if (this.flushHistory()) {
        progressed = true;
        drained = true;
      }
      if (this.hasVisiblePending() && !this.inactive) {
        const deliver = this.deliverQueued;
        if (!deliver) {
          this.clearVisibleQueue();
        } else {
          while (this.hasVisiblePending() && !this.inactive) {
            const ev = this.popVisible();
            drained = true;
            progressed = true;
            if (!deliver(ev, true, true)) break;
          }
        }
      }
      if (!progressed) break;
    }
    this.frameParseMs = 0;
    this.frameParseBytes = 0;
    // Interactive reads, scrolling and selection take precedence over an old anchor.
    if (this.cancelResizePaint()) drained = true;
    if (drained && !this.inactive) {
      this.ack();
      if (!this.h.isHidden() && !this.painting) this.h.schedule();
    }
  }

  /** A deliberate repaint can buffer keystrokes only until this specific attempt settles. */
  reattach(): boolean {
    if (this.phase.kind !== 'attached' || this.inactive) return false;
    this.flushVisibleSync();
    if (this.phase.kind !== 'attached' || this.inactive) return false;
    const { stream } = this.phase;
    this.clearQueues();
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
    const prelude = preludeOf(this.h.o.m, this.h.o.address);
    const resume = !bufferInput && prelude === this.preludeShown ? this.replica?.cursor : undefined;
    const keepInput = bufferInput && !this.replica;
    this.noteScroll();
    this.clearQueues();
    this.replica?.dispose();
    this.replica = undefined;
    let owner: StreamOwner | undefined = {
      kind: 'attaching',
      retaining: !!resume,
      input: keepInput ? { chunks: [], size: 0 } : undefined,
      unacked: 0,
    };
    this.transition(owner);
    const active = () => !this.inactive && this.phase === owner;
    this.cancelRawPaint();
    this.h.resetHold();
    this.preludeShown = prelude;
    const effects = () => active() && (!this.replica || this.replica.ready);
    const callbacks: TerminalCallbacks = {
      // Only herdr-core and stand-alone PTYs can need a client's reply.
      reply: (data) => !this.replica && effects() && owner?.kind === 'attached' && link.write(owner.stream, data, true),
      bell: () => effects() && !this.initialPaint && !this.h.isHidden() && this.h.o.onBell(),
      title: (s) => effects() && this.h.o.onTitle?.(s),
      clipboard: (text) => effects() && programCopied(this.h.o.m, text),
      dark: () => this.h.getAppearance().theme === 'dark',
      hold: (held) => {
        if (effects()) this.h.onHold(held);
      },
    };
    const install = (next: Terminal) => {
      this.h.getTerm()?.dispose();
      this.h.setTerm(next);
      const metrics = this.h.getMetrics();
      if (metrics) next.resize(next.cols, next.rows, metrics.cw, metrics.ch);
      this.configure(next);
      // A replacement reuses the last painted frame until the new viewport is ready.
      if (!this.resizePaint) this.h.setFrame(newFrame(next.cols, next.rows));
      this.h.resetScrollOffset();
      this.h.resetCursorAndBlink();
      this.h.getRenderer()?.invalidate();
    };
    // Negotiate before allocating a terminal. Keep the last rendered frame
    // intact through the first complete checkpoint or a short replay.
    let raw: Terminal | undefined;
    const legacy = () => {
      if (!raw) {
        const { cols, rows } = this.h.getGrid();
        this.rawPaint = { bytes: 0, end: 0, limit: 0 };
        raw = new Terminal(vt, cols, rows, callbacks);
        install(raw);
        if (prelude) prependPrelude(vt, raw, prelude, this.h.o.scrollback());
      }
      return raw;
    };

    let announced = false;
    const announce = () => {
      if (announced || !active() || !this.ready) return;
      announced = true;
      if (this.replica && this.h.getFocused()) this.send(this.h.getTerm()!.encodeFocus(true), false);
      this.h.o.onAttached?.();
      if (preludeOf(this.h.o.m, this.h.o.address) !== this.preludeShown) this.preludeChanged();
    };
    const broken = (e: unknown) => {
      if (!active()) return;
      this.clearQueues();
      this.replica?.dispose();
      this.replica = undefined;
      const stream = this.stream;
      this.retry(failures, e);
      if (stream !== undefined) link.detach(stream);
    };
    this.failCurrentStream = broken;
    const deliverEvent = (ev: QueuedStreamEvent, deferAck: boolean, suppressSchedule: boolean): boolean => {
      if (!active()) return false;
      if (ev.kind === 'resized') {
        if (this.replica) {
          broken(new Error('terminal: unsequenced resize'));
          return false;
        }
        this.h.resetScrollOffset();
        const term = legacy();
        term.resize(ev.cols, ev.rows);
        if (this.rawPaint === 'viewed') this.watchResize(term);
        if (!this.h.isHidden() && !suppressSchedule) this.h.schedule();
        return true;
      }
      try {
        if (ev.kind === 'deferred') {
          if (!this.replica) throw new Error('terminal: inconsistent stream format');
          this.replica.acceptDeferred(ev.seq, ev.bytes);
          announce();
          if (active()) this.output(ev.ackBytes, deferAck, suppressSchedule);
          return active();
        }
        if (ev.kind === 'output' && this.replica) {
          const wasLoadingHistory = this.replica.loadingHistory;
          if (ev.syncKind === FrameKind.Grid) this.h.resetScrollOffset();
          this.replica.accept(ev.syncKind, ev.payload);
          if (ev.syncKind === FrameKind.Grid && this.replica?.ready) this.watchResize(this.h.getTerm()!);
          announce();
          // Output chunks accepted while loadingHistory was true are buffered by
          // TerminalReplica with withheld credit until deferred drain or sync flush.
          if (active() && !(ev.syncKind === FrameKind.Output && wasLoadingHistory)) {
            this.output(ev.payload.byteLength, deferAck, suppressSchedule);
          }
          return active();
        }
        if (ev.kind === 'raw' && !this.replica) {
          legacy().write(ev.bytes);
          if (active()) this.output(ev.bytes.byteLength, deferAck, suppressSchedule);
          return active();
        }
        throw new Error('terminal: inconsistent stream format');
      } catch (e) {
        broken(e);
        return false;
      }
    };
    this.deliverQueued = deliverEvent;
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
          sync: resume ?? true,
          ...(sizes ? { display: this.sentDisplayOf() } : {}),
        },
        {
          synchronized: (epoch) => {
            if (!active()) return;
            if (owner?.kind === 'attaching') owner.input = undefined;
            if (resume) this.h.getTerm()!.setCallbacks(callbacks);
            this.replica = new TerminalReplica(
              vt,
              epoch,
              {
                current: () => this.h.getTerm()!,
                begin: () => {
                  this.noteScroll();
                  this.h.resetHold();
                },
                install: (decoder, prefix) => {
                  const restored = new Terminal(vt, 1, 1, callbacks, { decoder, prefix });
                  const previous = this.h.getTerm();
                  if (announced && previous && (previous.cols !== restored.cols || previous.rows !== restored.rows)) {
                    this.watchResize(previous);
                  }
                  install(restored);
                  this.h.onHold(restored.mode(2026));
                  this.h.o.onTitle?.(restored.title);
                  this.h.schedule();
                },
                complete: (restored) => {
                  const term = this.h.getTerm()!;
                  this.configure(term);
                  if (restored && prelude) prependPrelude(vt, term, prelude, this.h.o.scrollback());
                  if (restored) {
                    this.h.resetScrollOffset();
                    restorePaneScroll(this.h.o.m, this.h.o.address, term, this.h.getFrame());
                    if (this.resizePaint) this.watchResize(term);
                  } else {
                    this.h.onHold(term.mode(2026));
                    this.h.o.onTitle?.(term.title);
                  }
                  this.h.getRenderer()?.invalidate();
                  this.h.schedule();
                },
                onHistoryProgress: () => {
                  if (active() && !this.h.isHidden() && !this.painting) this.h.onHistoryProgress();
                },
                onDeferredOutput: (chunks) => {
                  if (!active() || chunks.length === 0) return;
                  const events: QueuedStreamEvent[] = chunks.map((chunk) => ({
                    kind: 'deferred',
                    seq: chunk.seq,
                    bytes: chunk.bytes,
                    ackBytes: chunk.ackBytes,
                  }));
                  if (this.h.isHidden() || this.hasHiddenPending()) {
                    this.prependHidden(events);
                  } else {
                    this.prependVisible(events);
                    this.h.schedule();
                  }
                },
                onFlushedPendingAck: (ackBytes) => {
                  if (!active() || ackBytes <= 0) return;
                  const phase = this.phase;
                  if (phase.kind !== 'attached' && phase.kind !== 'attaching') return;
                  phase.unacked += ackBytes;
                },
                onError: (e) => broken(e),
              },
              resume,
              this.replicaOpts,
            );
          },
          output: (data, kind) => {
            if (!active()) return;
            const ev: QueuedStreamEvent =
              kind === undefined ? { kind: 'raw', bytes: data } : { kind: 'output', payload: data, syncKind: kind };
            if (this.h.isHidden() || this.hasHiddenPending()) {
              this.enqueueHidden(ev);
              return;
            }
            // Keep acking Snapshot chunks while loadingHistory is true so multi-chunk
            // checkpoints never stall on viewer credit.
            if (kind === FrameKind.Snapshot && !this.hasVisiblePending()) {
              const ok = deliverEvent(ev, true, false);
              if (ok) this.ack();
              return;
            }
            const len = data.byteLength;
            const canFastPath =
              !this.hasVisiblePending() &&
              !this.loadingHistory &&
              len <= INLINE_FAST_MAX_BYTES &&
              this.frameParseBytes + len <= INLINE_FAST_MAX_BYTES &&
              this.frameParseMs < INLINE_FAST_MAX_MS;
            if (canFastPath) {
              const t0 = performance.now();
              const ok = deliverEvent(ev, true, false);
              this.frameParseMs += performance.now() - t0;
              this.frameParseBytes += len;
              if (ok) this.ack();
              return;
            }
            this.enqueueVisible(ev);
            this.h.schedule();
          },
          resized: (cols, rows) => {
            if (!active()) return;
            const ev: QueuedStreamEvent = { kind: 'resized', cols, rows };
            if (this.h.isHidden() || this.hasHiddenPending()) {
              this.enqueueHidden(ev);
              return;
            }
            if (this.hasVisiblePending()) {
              this.enqueueVisible(ev);
              this.h.schedule();
              return;
            }
            deliverEvent(ev, false, false);
          },
          closed: (reason, exitCode) => {
            // The link can close and reuse the number before attach resolves,
            // even after disposal. No stream is left for that reply to detach.
            const current = active();
            if (current && !this.inactive) {
              // Synchronously drain pending history, visibleQueue, and hiddenQueue
              // before finalizing EOF so exit text and replica cursor are preserved.
              this.flushAllOnClose();
            }
            this.clearQueues();
            owner = undefined;
            if (!current || this.phase.kind === 'idle' || this.phase.kind === 'backoff' || this.phase.kind === 'exhausted') return;
            if (reason !== 'disconnected' || !this.replica?.cursor) {
              this.replica?.dispose();
              this.replica = undefined;
            }
            if (reason === 'resync') return this.retry(failures, new TermError('unavailable'));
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
          if (!this.replica) {
            legacy();
            this.awaitRawPaint();
          }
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
          this.refreshDisplay();
          // What was typed while it attached again for a prelude.
          if (queued)
            for (const bytes of queued) {
              if (!active()) return;
              link.write(s, bytes);
            }
          if (!active()) return;
          announce();
        },
        (e) => {
          if (active()) this.retry(failures, e);
        },
      );
    return true;
  }

  private retry(failures: number, e: unknown) {
    this.cancelRawPaint();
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
  }

  private watchResize(term: Terminal) {
    if (this.h.isHidden() || this.resizePaint?.kind === 'redraw') return;
    const bar = term.scrollbar();
    this.resizePaint = undefined;
    if (term.altScreen || bar.total < 2 * bar.len) return;
    const place = bar.offset + bar.len >= bar.total ? undefined : { ...bar, rows: term.screenRowsText(bar.offset, ANCHOR_ROWS) };
    this.resizePaint = { kind: 'watch', place, total: bar.total, limit: performance.now() + RESIZE_WATCH_MS };
  }

  private cancelResizePaint(): boolean {
    const paint = this.resizePaint;
    this.resizePaint = undefined;
    if (paint?.kind !== 'redraw') return false;
    mainWindow().clearTimeout(paint.timer);
    return true;
  }

  private observeResizePaint(paint: ResizePaint) {
    const term = this.h.getTerm();
    const now = performance.now();
    if (!term || term.altScreen || (paint.kind === 'watch' && now > paint.limit)) {
      this.cancelResizePaint();
      return;
    }
    const { total, len, offset } = term.scrollbar();
    // Measure after reflow. A single write may refill the entire history
    // but still evict a reader's viewport to the bottom.
    if (paint.kind === 'watch' && paint.total - total < len && !(paint.place && offset + len >= total)) return;
    if (paint.kind === 'redraw' && (paint.total === total || now >= paint.limit)) return;
    const limit = paint.kind === 'watch' ? now + RESIZE_REDRAW_MAX_MS : paint.limit;
    this.cancelResizePaint();
    const quiet = total === len ? PAINT_MAX_MS : PAINT_QUIET_LONG_MS;
    const timer = mainWindow().setTimeout(
      () => {
        this.resizePaint = undefined;
        const current = this.h.getTerm();
        if (paint.place && current) restorePlace(paint.place, current, this.h.getFrame());
        this.h.schedule();
      },
      Math.max(0, Math.min(quiet, limit - now)),
    );
    this.resizePaint = { kind: 'redraw', place: paint.place, total, limit, timer };
  }

  private output(bytes: number, deferAck = false, suppressSchedule = false) {
    const phase = this.phase;
    if (phase.kind !== 'attached' && phase.kind !== 'attaching') return;
    phase.unacked += bytes;
    if (this.resizePaint && !this.loadingHistory) this.observeResizePaint(this.resizePaint);
    if (!this.painting && !this.h.isHidden()) {
      if (!suppressSchedule) this.h.schedule();
      return;
    }
    // History needs credit to finish painting; hidden panes ack only after
    // draining their bounded slice (never synchronously in onmessage).
    if (!deferAck) this.ack();
    if (!this.replica) this.awaitRawPaint(bytes);
  }

  /** True when visible-pane burst events are queued for frame-budgeted draining. */
  hasVisiblePending(): boolean {
    return this.visibleHead < this.visibleQueue.length;
  }

  /** True when hidden-pane output or resize events are still queued. */
  hasHiddenPending(): boolean {
    return this.hiddenHead < this.hiddenQueue.length;
  }

  private enqueueVisible(ev: QueuedStreamEvent) {
    const owned = ownEvent(ev);
    this.visibleQueue.push(owned);
    this.visibleQueueBytes += eventBytes(owned);
  }

  private prependVisible(events: QueuedStreamEvent[]) {
    if (events.length === 0) return;
    const owned = events.map(ownEvent);
    let added = 0;
    for (let i = 0; i < owned.length; i++) added += eventBytes(owned[i]!);
    if (this.visibleHead < this.visibleQueue.length) {
      const rest = this.visibleHead === 0 ? this.visibleQueue : this.visibleQueue.slice(this.visibleHead);
      this.visibleQueue = owned.concat(rest);
    } else {
      this.visibleQueue = owned;
    }
    this.visibleHead = 0;
    this.visibleQueueBytes += added;
  }

  private popVisible(): QueuedStreamEvent {
    const ev = this.visibleQueue[this.visibleHead++]!;
    this.visibleQueueBytes = Math.max(0, this.visibleQueueBytes - eventBytes(ev));
    if (this.visibleHead === this.visibleQueue.length) {
      this.visibleQueue.length = 0;
      this.visibleHead = 0;
      this.visibleQueueBytes = 0;
    } else if (this.visibleHead >= 64 && this.visibleHead * 2 >= this.visibleQueue.length) {
      this.visibleQueue = this.visibleQueue.slice(this.visibleHead);
      this.visibleHead = 0;
    }
    return ev;
  }

  private takeVisibleEvents(): QueuedStreamEvent[] {
    if (this.visibleHead >= this.visibleQueue.length) {
      this.visibleQueue.length = 0;
      this.visibleHead = 0;
      this.visibleQueueBytes = 0;
      return [];
    }
    const items = this.visibleHead === 0 ? this.visibleQueue.slice() : this.visibleQueue.slice(this.visibleHead);
    this.visibleQueue.length = 0;
    this.visibleHead = 0;
    this.visibleQueueBytes = 0;
    return items;
  }

  private clearVisibleQueue() {
    this.visibleQueue.length = 0;
    this.visibleHead = 0;
    this.visibleQueueBytes = 0;
  }

  private enqueueHidden(ev: QueuedStreamEvent) {
    this.hiddenQueue.push(ownEvent(ev));
    scheduleHiddenDrain(this);
  }

  private prependHidden(events: QueuedStreamEvent[]) {
    if (events.length === 0) return;
    const owned = events.map(ownEvent);
    if (this.hiddenHead < this.hiddenQueue.length) {
      const rest = this.hiddenHead === 0 ? this.hiddenQueue : this.hiddenQueue.slice(this.hiddenHead);
      this.hiddenQueue = owned.concat(rest);
    } else {
      this.hiddenQueue = owned;
    }
    this.hiddenHead = 0;
    scheduleHiddenDrain(this);
  }

  private popHidden(): QueuedStreamEvent {
    const ev = this.hiddenQueue[this.hiddenHead++]!;
    if (this.hiddenHead === this.hiddenQueue.length) {
      this.hiddenQueue.length = 0;
      this.hiddenHead = 0;
    } else if (this.hiddenHead >= 64 && this.hiddenHead * 2 >= this.hiddenQueue.length) {
      this.hiddenQueue = this.hiddenQueue.slice(this.hiddenHead);
      this.hiddenHead = 0;
    }
    return ev;
  }

  private clearHiddenQueue() {
    this.hiddenQueue.length = 0;
    this.hiddenHead = 0;
    unscheduleHiddenDrain(this);
  }

  private clearQueues() {
    this.cancelResizePaint();
    this.clearVisibleQueue();
    this.clearHiddenQueue();
    this.frameParseMs = 0;
    this.frameParseBytes = 0;
    this.deliverQueued = undefined;
  }

  /** Drains queued visible chunks at the top of TermPane.draw() within the
   * per-frame time and byte budgets. Resets inline fast-path accounting each
   * frame, returns credit only after consuming each chunk, and returns true
   * when more queued events remain for the next frame. */
  drainVisible(budgetMs = VISIBLE_PARSE_BUDGET_MS, maxBytes = VISIBLE_PARSE_MAX_BYTES): boolean {
    this.frameParseMs = 0;
    this.frameParseBytes = 0;
    if (!this.hasVisiblePending() || this.inactive || this.h.isHidden()) return false;
    const deliver = this.deliverQueued;
    if (!deliver) {
      this.clearVisibleQueue();
      return false;
    }
    const start = performance.now();
    let drainedBytes = 0;
    let steps = 0;
    while (this.hasVisiblePending()) {
      const front = this.visibleQueue[this.visibleHead]!;
      const frontBytes = eventBytes(front);
      if (steps > 0) {
        if (drainedBytes >= maxBytes || performance.now() - start >= budgetMs) break;
        if (front.kind !== 'raw' && frontBytes > 0 && drainedBytes + frontBytes > maxBytes) break;
      }
      let toDeliver: QueuedStreamEvent;
      let consumed = 0;
      const remaining = Math.max(1, maxBytes - drainedBytes);
      if (front.kind === 'raw' && front.bytes.byteLength > remaining) {
        const slice = front.bytes.subarray(0, remaining);
        front.bytes = front.bytes.subarray(remaining);
        this.visibleQueueBytes = Math.max(0, this.visibleQueueBytes - slice.byteLength);
        toDeliver = { kind: 'raw', bytes: slice };
        consumed = slice.byteLength;
      } else {
        toDeliver = this.popVisible();
        consumed = frontBytes;
      }
      const ok = deliver(toDeliver, true, true);
      drainedBytes += consumed;
      steps++;
      if (!ok) break;
    }
    if (!this.inactive) this.ack();
    return this.hasVisiblePending() && !this.inactive && !this.h.isHidden();
  }

  /** Drains one queued chunk (slicing oversized raw chunks to `maxBytes`)
   * during a low-frequency hidden drain tick. Returns bytes drained. */
  drainHiddenStep(maxBytes: number): number {
    if (!this.hasHiddenPending() || !this.deliverQueued || this.inactive) {
      this.clearHiddenQueue();
      return 0;
    }
    const ev = this.hiddenQueue[this.hiddenHead]!;
    let toDeliver: QueuedStreamEvent;
    let drainedBytes = 0;
    if (ev.kind === 'raw' && ev.bytes.byteLength > maxBytes) {
      const slice = ev.bytes.subarray(0, maxBytes);
      ev.bytes = ev.bytes.subarray(maxBytes);
      toDeliver = { kind: 'raw', bytes: slice };
      drainedBytes = slice.byteLength;
    } else {
      toDeliver = this.popHidden();
      drainedBytes = eventBytes(toDeliver);
    }
    if (!this.deliverQueued(toDeliver, true, true)) return drainedBytes;
    return drainedBytes;
  }

  /** Sends batched credit ack for bytes drained during a hidden tick. */
  flushHiddenAck() {
    if (!this.inactive) this.ack();
  }

  /** Moves any pending visibleQueue items ahead of hiddenQueue (strict FIFO)
   * when transitioning from visible to hidden. */
  onHidden() {
    this.cancelResizePaint();
    this.frameParseMs = 0;
    this.frameParseBytes = 0;
    if (!this.hasVisiblePending()) return;
    const pending = this.takeVisibleEvents();
    this.prependHidden(pending);
  }

  /** Synchronously drains up to SHOW_SYNC_BUDGET_MS / SHOW_SYNC_MAX_BYTES when
   * transitioning back to visible, then moves any remaining hiddenQueue backlog
   * into visibleQueue to catch up smoothly at 6ms/frame. */
  onShown() {
    unscheduleHiddenDrain(this);
    if (!this.hasHiddenPending()) {
      if (this.hasVisiblePending() && !this.inactive) this.h.schedule();
      return;
    }
    const deliver = this.deliverQueued;
    if (!deliver || this.inactive) {
      this.clearHiddenQueue();
      return;
    }
    const start = performance.now();
    let drainedBytes = 0;
    let steps = 0;
    while (this.hasHiddenPending()) {
      if (steps > 0 && (drainedBytes >= SHOW_SYNC_MAX_BYTES || performance.now() - start >= SHOW_SYNC_BUDGET_MS)) {
        break;
      }
      const front = this.hiddenQueue[this.hiddenHead]!;
      const frontBytes = eventBytes(front);
      if (front.kind !== 'raw' && frontBytes > 0 && drainedBytes + frontBytes > SHOW_SYNC_MAX_BYTES) {
        break;
      }
      let toDeliver: QueuedStreamEvent;
      let consumed = 0;
      const remaining = Math.max(1, SHOW_SYNC_MAX_BYTES - drainedBytes);
      if (front.kind === 'raw' && front.bytes.byteLength > remaining) {
        const slice = front.bytes.subarray(0, remaining);
        front.bytes = front.bytes.subarray(remaining);
        toDeliver = { kind: 'raw', bytes: slice };
        consumed = slice.byteLength;
      } else {
        toDeliver = this.popHidden();
        consumed = frontBytes;
      }
      if (!deliver(toDeliver, true, true)) break;
      drainedBytes += consumed;
      steps++;
    }
    if (this.hasHiddenPending() && !this.inactive) {
      while (this.hasHiddenPending()) {
        this.enqueueVisible(this.popHidden());
      }
    }
    if (!this.inactive) {
      this.ack();
      if (this.hasVisiblePending()) this.h.schedule();
    }
  }

  private flushAllOnClose() {
    unscheduleHiddenDrain(this);
    let drainedVisible = false;
    while (!this.inactive) {
      let progressed = false;
      try {
        if (this.replica?.flushHistory()) {
          progressed = true;
          if (!this.h.isHidden()) drainedVisible = true;
        }
      } catch {
        // Closing anyway; ignore corrupt tail on teardown.
      }
      const deliver = this.deliverQueued;
      if (this.hasVisiblePending()) {
        if (!deliver) {
          this.clearVisibleQueue();
        } else {
          while (this.hasVisiblePending() && !this.inactive) {
            const ev = this.popVisible();
            progressed = true;
            if (!this.h.isHidden()) drainedVisible = true;
            if (!deliver(ev, true, true)) break;
          }
        }
      }
      if (this.hasHiddenPending()) {
        if (!deliver) {
          this.clearHiddenQueue();
        } else {
          while (this.hasHiddenPending() && !this.inactive) {
            const ev = this.popHidden();
            progressed = true;
            if (!this.h.isHidden()) drainedVisible = true;
            if (!deliver(ev, true, true)) break;
          }
        }
      }
      if (!progressed) break;
    }
    if ((this.cancelResizePaint() || drainedVisible) && !this.inactive && !this.h.isHidden()) this.h.schedule();
  }

  private cancelRawPaint() {
    if (typeof this.rawPaint === 'object') mainWindow().clearTimeout(this.rawPaint.timer);
    this.rawPaint = undefined;
  }

  private awaitRawPaint(bytes = 0) {
    const paint = this.rawPaint;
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
        if (this.inactive || this.rawPaint !== paint) return;
        this.rawPaint = 'viewed';
        const term = this.h.getTerm();
        this.h.resetScrollOffset();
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
    return !this.inactive && (this.ready || (this.phase.kind === 'attaching' && !!this.phase.input));
  }

  /** Sends bytes to the program. */
  send(bytes: Uint8Array, user = true) {
    if (!bytes.length || !this.canSend()) return;
    if (user) {
      if (this.cancelResizePaint()) this.h.schedule();
      userInput();
      const term = this.h.getTerm();
      if (term && (!term.atBottom || this.h.getScrollOffsetPx() > 0)) {
        this.h.resetScrollOffset();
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
    try {
      this.replica?.flushHistory();
    } catch {
      // Ignore corrupt tail while saving scroll position on teardown.
    }
    // Disposal can follow the switch. Remember the old view under its own key.
    savePaneScroll(
      this.h.o.m,
      this.h.o.address,
      this.h.getTerm(),
      this.replica?.ready ?? this.rawPaint === 'viewed',
      this.h.getFrame(),
      this.scope,
    );
  }

  dispose = () => {
    if (this.phase.kind === 'disposed') return;
    this.visit.removeEventListener('abort', this.dispose);
    this.clearQueues();
    this.noteScroll();
    const stream = this.stream;
    this.transition({ kind: 'disposed' });
    if (stream !== undefined) this.h.o.connection.detach(stream);
    this.replica?.dispose();
    this.replica = undefined;
    this.offConnection();
    this.offPrelude();
    this.offProgram();
    this.h.clearResizeVerify();
    mainWindow().clearTimeout(this.preludeTimer);
    this.cancelRawPaint();
  };
}
