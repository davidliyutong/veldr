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
import { TerminalReplica } from './replica';
import { Terminal, newFrame, type Frame, type TerminalCallbacks } from '../terminal';
import { prependPrelude, restorePaneScroll, savePaneScroll } from './prelude';
import {
  ATTACH_BUSY_RETRIES,
  ATTACH_RETRIES,
  ATTACH_RETRY_MAX_MS,
  ATTACH_RETRY_MIN_MS,
  HIDDEN_DRAIN_BUDGET_MS,
  HIDDEN_DRAIN_INTERVAL_MS,
  HIDDEN_DRAIN_MAX_BYTES,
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
  getScrollOffsetPx(): number;
  resetScrollOffset(): void;
  onHistoryProgress(): void;
  resetCursorAndBlink(): void;
  resetHold(): void;
  onHold(held: boolean): void;
  schedule(): void;
}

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

type QueuedStreamEvent = { kind: 'output'; data: Uint8Array; syncKind?: SyncKind } | { kind: 'resized'; cols: number; rows: number };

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
  // Only unsequenced hc streams need to infer the end of their initial paint.
  private rawPaint?: 'viewed' | { bytes: number; timer?: number; end: number; limit: number };
  // Bounded-budget FIFO queue for hidden kept-alive panes (ack is deferred until drained).
  private hiddenQueue: QueuedStreamEvent[] = [];
  private hiddenHead = 0;
  private deliverQueued?: (ev: QueuedStreamEvent, deferAck: boolean, suppressSchedule: boolean) => boolean;
  private failCurrentStream?: (err: unknown) => void;

  get painting() {
    return this.replica ? !this.replica.ready : this.phase.kind === 'attaching' || typeof this.rawPaint === 'object';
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

  /** Synchronously completes any in-flight time-sliced snapshot history decode. */
  flushHistory(): void {
    if (!this.replica?.loadingHistory) return;
    try {
      this.replica.flushHistory();
    } catch (e) {
      this.failCurrentStream?.(e);
    }
  }

  /** A deliberate repaint can buffer keystrokes only until this specific attempt settles. */
  reattach(): boolean {
    if (this.phase.kind !== 'attached' || this.inactive) return false;
    this.flushHistory();
    if (this.phase.kind !== 'attached' || this.inactive) return false;
    const { stream } = this.phase;
    this.clearHiddenQueue();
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
    this.clearHiddenQueue();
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
      bell: () => effects() && !this.painting && !this.h.isHidden() && this.h.o.onBell(),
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
      this.h.setFrame(newFrame(next.cols, next.rows));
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
      this.clearHiddenQueue();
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
        legacy().resize(ev.cols, ev.rows);
        if (!this.h.isHidden() && !suppressSchedule) this.h.schedule();
        return true;
      }
      try {
        if (ev.syncKind !== undefined && this.replica) {
          if (ev.syncKind === FrameKind.Grid) this.h.resetScrollOffset();
          this.replica.accept(ev.syncKind, ev.data);
          announce();
        } else if (!this.replica && ev.syncKind === undefined) {
          legacy().write(ev.data);
        } else throw new Error('terminal: inconsistent stream format');
        if (active()) this.output(ev.data.length, deferAck, suppressSchedule);
        return active();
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
                  } else {
                    this.h.onHold(term.mode(2026));
                    this.h.o.onTitle?.(term.title);
                  }
                  this.h.getRenderer()?.invalidate();
                  this.h.schedule();
                },
                onHistoryProgress: () => {
                  if (active() && !this.h.isHidden()) this.h.onHistoryProgress();
                },
                onError: (e) => broken(e),
              },
              resume,
            );
          },
          output: (data, kind) => {
            if (!active()) return;
            if (this.h.isHidden() || this.hasHiddenPending()) {
              this.enqueueHidden({ kind: 'output', data, syncKind: kind });
              return;
            }
            deliverEvent({ kind: 'output', data, syncKind: kind }, false, false);
          },
          resized: (cols, rows) => {
            if (!active()) return;
            if (this.h.isHidden() || this.hasHiddenPending()) {
              this.enqueueHidden({ kind: 'resized', cols, rows });
              return;
            }
            deliverEvent({ kind: 'resized', cols, rows }, false, false);
          },
          closed: (reason, exitCode) => {
            // The link can close and reuse the number before attach resolves,
            // even after disposal. No stream is left for that reply to detach.
            const current = active();
            if (current && !this.inactive && this.hasHiddenPending()) {
              // Flush remaining queued output before closing so final exit text
              // and replica cursor position are preserved.
              this.flushHiddenQueue(true);
            }
            if (current && !this.inactive) {
              try {
                this.replica?.flushHistory();
              } catch {
                // Closing anyway; ignore corrupt tail on teardown.
              }
            }
            this.clearHiddenQueue();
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

  private output(bytes: number, deferAck = false, suppressSchedule = false) {
    const phase = this.phase;
    if (phase.kind !== 'attached' && phase.kind !== 'attaching') return;
    phase.unacked += bytes;
    if (!this.painting && !this.h.isHidden()) {
      if (!suppressSchedule) this.h.schedule();
      return;
    }
    // History needs credit to finish painting; hidden panes ack only after
    // draining their bounded slice (never synchronously in onmessage).
    if (!deferAck) this.ack();
    if (!this.replica) this.awaitRawPaint(bytes);
  }

  /** True when hidden-pane output or resize events are still queued. */
  hasHiddenPending(): boolean {
    return this.hiddenHead < this.hiddenQueue.length;
  }

  private enqueueHidden(ev: QueuedStreamEvent) {
    if (ev.kind === 'output' && ev.data.buffer.byteLength > ev.data.byteLength + 1024) {
      ev.data = ev.data.slice();
    }
    this.hiddenQueue.push(ev);
    scheduleHiddenDrain(this);
  }

  private clearHiddenQueue() {
    this.hiddenQueue.length = 0;
    this.hiddenHead = 0;
    this.deliverQueued = undefined;
    unscheduleHiddenDrain(this);
  }

  /** Drains one queued chunk (slicing oversized raw chunks to `maxBytes`)
   * during a low-frequency hidden drain tick. Returns bytes drained. */
  drainHiddenStep(maxBytes: number): number {
    if (!this.hasHiddenPending() || !this.deliverQueued || this.inactive) {
      this.clearHiddenQueue();
      return 0;
    }
    const ev = this.hiddenQueue[this.hiddenHead];
    let toDeliver: QueuedStreamEvent;
    let drainedBytes = 0;
    if (ev.kind === 'output' && ev.syncKind === undefined && ev.data.length > maxBytes) {
      const slice = ev.data.subarray(0, maxBytes);
      ev.data = ev.data.subarray(maxBytes);
      toDeliver = { kind: 'output', data: slice };
      drainedBytes = slice.length;
    } else {
      this.hiddenHead++;
      if (this.hiddenHead === this.hiddenQueue.length) {
        this.hiddenQueue.length = 0;
        this.hiddenHead = 0;
      } else if (this.hiddenHead >= 64 && this.hiddenHead * 2 >= this.hiddenQueue.length) {
        this.hiddenQueue = this.hiddenQueue.slice(this.hiddenHead);
        this.hiddenHead = 0;
      }
      toDeliver = ev;
      drainedBytes = ev.kind === 'output' ? ev.data.length : 0;
    }
    if (!this.deliverQueued(toDeliver, true, true)) return drainedBytes;
    return drainedBytes;
  }

  /** Sends batched credit ack for bytes drained during a hidden tick. */
  flushHiddenAck() {
    if (!this.inactive) this.ack();
  }

  /** Flushes all queued hidden events synchronously when transitioning back to
   * visible so tab switches immediately show fresh output with zero lost bytes. */
  onShown() {
    if (!this.hasHiddenPending()) return;
    this.flushHiddenQueue(true);
  }

  private flushHiddenQueue(suppressSchedule: boolean) {
    unscheduleHiddenDrain(this);
    const deliver = this.deliverQueued;
    if (!deliver) {
      this.hiddenQueue.length = 0;
      this.hiddenHead = 0;
      return;
    }
    while (this.hiddenHead < this.hiddenQueue.length) {
      const ev = this.hiddenQueue[this.hiddenHead++];
      if (!deliver(ev, true, suppressSchedule)) break;
    }
    this.hiddenQueue.length = 0;
    this.hiddenHead = 0;
    // Return credit immediately when painting or hidden; when visible and live,
    // the upcoming draw() will return credit once painted.
    if (this.painting || this.h.isHidden()) this.ack();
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
    this.clearHiddenQueue();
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
