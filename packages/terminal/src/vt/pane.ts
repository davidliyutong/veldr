import { windowOf } from '@workspace/client-core/window';
// One terminal of a machine's terminal core in the page: the hub's stream
// feeds libghostty-vt (terminal.ts), whose screen a renderer draws
// (renderer.ts), and the browser's keys, text, pastes, mouse and focus go
// back as the bytes the program asked for (input.ts). Output is
// acknowledged to the hub once it was drawn, so a busy program runs at the
// speed the page draws. A managed holder owns replies to terminal queries.
//
// Selections, find, links (OSC 8 and URLs or paths in the text), formulas
// under the pointer and programs' clipboard writes (clipboard.ts) are
// coordinated through controllers under vt/pane/; plugins/terminals/ui/TerminalView.tsx
// shows what goes over the canvas.

import type { Appearance } from './appearance';
import { forgetProgramClipboard } from './clipboard';
import { textInput } from './input';
import { loadVt, type Vt } from './module';
import { PaneFindController } from './pane/findController';
import { PaneHoverMathController } from './pane/hoverMath';
import { PaneInputController } from './pane/inputController';
import { PanePointerController } from './pane/pointerController';
import { PaneStreamController } from './pane/streamController';
import {
  HOLD_MS,
  MATH_APPROACH_MS,
  MATH_LEAVE_MS,
  MATH_SHOW_MS,
  cellAtClient,
  rowCols,
  type PaneLink,
  type PaneOptions,
  type PaneUsage,
  type ShownMath,
  type TermLink,
} from './pane/types';
import { PaneViewportController } from './pane/viewportController';
import { cssColor, type Cells, type Overlay, type Renderer } from './renderer';
import { newFrame, type Frame, type KeyInput, type Terminal } from './terminal';
import { activeRows } from './terminal/types';

export { MATH_APPROACH_MS, MATH_LEAVE_MS, MATH_SHOW_MS, rowCols, type PaneOptions, type PaneUsage, type ShownMath, type TermLink };

const panes = new Set<TermPane>();

/** The page's terminal panes, shown and kept. */
export function paneUsage(): PaneUsage[] {
  return [...panes].map((p) => p.usage);
}

export class TermPane {
  private vt?: Vt;
  term?: Terminal;
  private frame: Frame = newFrame(1, 1);
  private raf?: number;
  private cancelDraw?: () => void;
  private disposed = false;
  private blinkOn = true;
  /** Where the cursor was last drawn (cursorMoved). */
  private cursorX = -1;
  private cursorY = -1;
  private cursorVis = false;
  private cursorBlink = false;
  private blinkTimer?: number;
  private held = false;
  private heldSince = 0;
  private holdTimer?: number;
  /** Kept while its tab is not shown: output is taken, nothing is drawn or measured. */
  private hidden = false;
  /** True while setShown(true) is running viewport.restoreOnShow(). */
  private restoringOnShow = false;
  private overlay: Overlay = { focused: false, blinkOn: true, matches: [] };
  private lastBarTotal = -1;
  private lastBarOffset = -1;
  private lastBarLen = -1;
  private readonly barScratch = { total: 0, offset: 0, len: 0 };
  /** Sub-row vertical scroll offset in integer device pixels (0 <= px < ch). */
  private scrollOffsetPx = 0;
  /** True after a row-crossing scroll until draw() renders the matching FBO. */
  private scrollCompositeDeferred = false;
  /** The terminal's background the host was given last (paintHostBackground). */
  private hostBg = -1;
  /** Ends the pane's event listeners. */
  private readonly listeners = new AbortController();

  private readonly input: PaneInputController;
  private readonly hoverMath: PaneHoverMathController;
  private readonly pointer: PanePointerController;
  private readonly find: PaneFindController;
  private readonly viewport: PaneViewportController;
  private readonly streamCtrl: PaneStreamController;

  constructor(
    private readonly host: HTMLElement,
    canvas: HTMLCanvasElement | null,
    textarea: HTMLTextAreaElement,
    private readonly o: PaneOptions,
    appearance: Appearance,
  ) {
    this.input = new PaneInputController({
      host,
      textarea,
      o,
      getTerm: () => this.term,
      getFrame: () => this.frame,
      getMetrics: () => this.viewport.metrics,
      getAppearance: () => this.viewport.appearance,
      getDpr: () => this.viewport.dpr,
      getScrollOffsetPx: () => this.scrollOffsetPx,
      getStream: () => this.streamCtrl.stream,
      flushHistory: () => this.streamCtrl.flushVisibleSync(),
      send: (bytes, user) => this.send(bytes, user),
      paste: (text, opts) => this.paste(text, opts),
      type: (text) => this.type(text),
      selectAll: () => this.selectAll(),
      hideMath: () => this.hideMath(),
      onFocusTransition: (f) => this.onFocusTransition(f),
      schedule: () => this.schedule(),
    });
    this.hoverMath = new PaneHoverMathController({
      host,
      o,
      getFrame: () => this.frame,
      getTerm: () => this.term,
      isDisposed: () => this.disposed,
      cellAt: (x, y) => cellAtClient(this.host, this.viewport.metrics, this.viewport.dpr, x, y, this.scrollOffsetPx),
      getScrollOffsetCss: () => this.scrollOffsetCss,
      setHoverOverlay: (cells) => {
        const prev = this.overlay.hover;
        this.overlay = { ...this.overlay, hover: cells };
        this.markCellsDirty(prev, cells);
      },
      setMathOverlay: (cells) => {
        const prev = this.overlay.math;
        this.overlay = { ...this.overlay, math: cells };
        this.markCellsDirty(prev, cells);
      },
    });
    this.pointer = new PanePointerController({
      host,
      o,
      hoverMath: this.hoverMath,
      getTerm: () => this.term,
      getFrame: () => this.frame,
      getMetrics: () => this.viewport.metrics,
      getDpr: () => this.viewport.dpr,
      getScrollOffsetPx: () => this.scrollOffsetPx,
      setScrollOffsetPx: (px, deferComposite) => this.setScrollOffsetPx(px, deferComposite),
      resetScrollOffset: () => this.resetScrollOffset(),
      supportsSmoothScroll: () => typeof this.viewport.renderer?.setScrollOffset === 'function',
      flushHistory: () => this.streamCtrl.flushVisibleSync(),
      focus: () => this.focus(),
      send: (bytes, user) => this.send(bytes, user),
      paste: (text, opts) => this.paste(text, opts),
      copySelection: () => this.copySelection(),
      pasteClipboard: () => this.input.pasteClipboard(),
      openFind: () => this.openFind(),
      selectAll: () => this.selectAll(),
      clearHistory: () => this.clearHistory(),
      linkAt: (col, row) => this.linkAt(col, row),
      schedule: () => this.schedule(),
    });
    this.find = new PaneFindController({
      m: o.m,
      address: o.address,
      getTerm: () => this.term,
      isDisposed: () => this.disposed,
      isHidden: () => this.hidden,
      flushHistory: () => this.streamCtrl.flushVisibleSync(),
      resetScrollOffset: () => this.resetScrollOffset(),
      onFind: (text) => this.o.onFind(text),
      setOverlayMatches: (matches, schedule) => {
        const prev = this.overlay.matches;
        this.overlay = { ...this.overlay, matches };
        this.markCellsDirty(prev, matches, schedule);
      },
      schedule: () => this.schedule(),
    });
    this.viewport = new PaneViewportController(
      {
        host,
        o,
        getVt: () => this.vt,
        getTerm: () => this.term,
        isDisposed: () => this.disposed,
        isHidden: () => this.hidden,
        getStream: () => this.streamCtrl.stream,
        orderedGrid: () => {
          const term = this.term;
          const g = this.viewport.grid;
          const gridChanged = !!term && (g.cols !== term.cols || g.rows !== term.rows);
          if (gridChanged && (!this.restoringOnShow || !this.streamCtrl.orderedGrid)) {
            this.streamCtrl.flushVisibleSync();
          }
          return this.streamCtrl.orderedGrid;
        },
        onAttachNeeded: () => this.streamCtrl.retryAttach(),
        configureTerm: (term) => this.streamCtrl.configure(term),
        resetScrollOffset: () => this.resetScrollOffset(),
        redrawNow: () => this.redrawNow(),
        cancelScheduledDraw: () => this.cancelScheduledDraw(),
        schedule: () => this.schedule(),
      },
      canvas,
      appearance,
    );
    this.streamCtrl = new PaneStreamController({
      o,
      getVt: () => this.vt,
      getTerm: () => this.term,
      setTerm: (term) => {
        this.term = term;
      },
      getFrame: () => this.frame,
      setFrame: (frame) => {
        this.frame = frame;
      },
      getRenderer: () => this.viewport.renderer,
      getMetrics: () => this.viewport.metrics,
      getAppearance: () => this.viewport.appearance,
      getGrid: () => this.viewport.grid,
      getSentGrid: () => this.viewport.sentGrid,
      setSentGrid: (grid) => {
        this.viewport.sentGrid = grid;
      },
      sendResize: (s, cols, rows) => this.viewport.sendResize(s, cols, rows),
      scheduleResizeVerify: () => this.viewport.scheduleResizeVerify(),
      clearResizeVerify: () => this.viewport.clearResizeVerify(),
      isDisposed: () => this.disposed,
      isHidden: () => this.hidden,
      isFocused: () => this.input.isFocused(),
      getFocused: () => this.input.focused,
      onFocusChange: () => this.input.onFocusChange(),
      getScrollOffsetPx: () => this.scrollOffsetPx,
      resetScrollOffset: () => this.resetScrollOffset(),
      onHistoryProgress: () => this.reportScroll(),
      resetCursorAndBlink: () => {
        this.cursorX = -1;
        this.cursorY = -1;
        this.cursorVis = false;
        this.cursorBlink = false;
        this.startBlink();
      },
      resetHold: () => {
        this.held = false;
        this.cancelHoldTimer();
      },
      onHold: (held) => this.onHold(held),
      schedule: () => this.schedule(),
    });

    this.viewport.start();
    this.streamCtrl.start();
    this.find.start();
    panes.add(this);
    this.input.install(this.listeners.signal);
    this.pointer.install(this.listeners.signal);
    // The compositor can discard a background canvas without losing the
    // WebGL context. An idle TUI might never send another dirty row.
    const visible = () => {
      if (this.disposed || this.hidden || host.ownerDocument.hidden) return;
      this.cancelScheduledDraw();
      this.viewport.measureSize();
      this.renderer?.invalidate();
      this.schedule();
    };
    host.ownerDocument.addEventListener('visibilitychange', visible, { signal: this.listeners.signal });
    windowOf(host).addEventListener('pageshow', visible, { signal: this.listeners.signal });
    void loadVt().then((vt) => {
      if (this.disposed) return;
      this.vt = vt;
      this.setAppearance(this.viewport.appearance);
    });
  }

  private get renderer(): Renderer | undefined {
    return this.viewport.renderer;
  }

  /** Current sub-row vertical scroll offset in CSS pixels (for DOM overlays). */
  get scrollOffsetCss(): number {
    return this.scrollOffsetPx > 0 ? this.scrollOffsetPx / this.viewport.dpr : 0;
  }

  private setScrollOffsetPx(px: number, deferComposite = false) {
    const safe = Number.isFinite(px) ? px : 0;
    const m = this.viewport.metrics;
    const maxPx = m && this.renderer?.setScrollOffset ? Math.max(0, m.ch - 1) : 0;
    const next = Math.min(maxPx, Math.max(0, Math.round(safe)));
    if (deferComposite) this.scrollCompositeDeferred = true;
    if (next === this.scrollOffsetPx) return;
    this.scrollOffsetPx = next;
    if (!this.scrollCompositeDeferred) {
      this.renderer?.setScrollOffset?.(next);
      this.input.placeTextarea();
      this.reportScroll();
    }
  }

  private resetScrollOffset() {
    if (this.scrollOffsetPx === 0 && !this.scrollCompositeDeferred) return;
    this.scrollOffsetPx = 0;
    this.scrollCompositeDeferred = false;
    this.renderer?.setScrollOffset?.(0);
    this.input.placeTextarea();
    this.reportScroll();
  }

  // ---- appearance, size, and stream ----

  /** Updates scrollback limit without flushing the glyph atlas or redrawing. */
  setScrollback(lines: number) {
    if (!this.streamCtrl.loadingHistory) this.term?.setScrollback(lines);
  }

  /** Updates macOS Option-as-Meta key handling without redrawing. */
  setOptionIsMeta(on: boolean) {
    this.viewport.setOptionIsMeta(on);
  }

  setAppearance(a: Appearance, opts?: { forceMetrics?: boolean }) {
    this.viewport.setAppearance(a, opts);
  }

  /** Attaches to the terminal once its grid is known and the connection is up. */
  attach() {
    this.streamCtrl.attach();
  }

  /** Measures the grid again: the terminal's own size changed, or whether
   * the pane sizes it (PaneOptions.sizing). */
  remeasure() {
    this.streamCtrl.flushVisibleSync();
    this.viewport.measureSize(true);
    this.streamCtrl.refreshDisplay();
  }

  /** Attaches again with a new emulator, for a first paint that asks for
   * PaneOptions.history() lines now; the view stays on the rows it showed
   * (scrollMemory.ts). Returns whether it attaches again. */
  reattach(): boolean {
    return this.streamCtrl.reattach();
  }

  /** The pid of the terminal's program, as its record says (onProgram). */
  setProgram(pid: number | undefined, started?: number) {
    this.streamCtrl.setProgram(pid, started);
  }

  /** Whether input reaches the terminal's program now. */
  get attached(): boolean {
    return this.streamCtrl.ready;
  }

  /** Shows the pane again, or keeps it while its tab is not shown. */
  setShown(shown: boolean) {
    if (this.hidden === !shown || this.disposed) return;
    this.hidden = !shown;
    this.startBlink();
    if (shown) {
      this.streamCtrl.onShown();
      this.restoringOnShow = true;
      try {
        this.viewport.restoreOnShow();
      } finally {
        this.restoringOnShow = false;
      }
      this.find.onShown();
      return;
    }
    this.cancelScheduledDraw();
    this.find.cancelRaf();
    this.cancelHoldTimer();
    this.hideMath();
    this.streamCtrl.onHidden();
    this.streamCtrl.ack();
    this.viewport.releaseOnHide();
  }

  /** What the pane holds, for the settings' Performance page. */
  get usage(): PaneUsage {
    return { hidden: this.hidden, attached: this.streamCtrl.ready, renderer: this.hidden ? undefined : this.renderer?.kind };
  }

  // ---- drawing ----

  private onHold(held: boolean) {
    if (this.held === held) return;
    this.held = held;
    this.heldSince = performance.now();
    if (!held) {
      this.cancelHoldTimer();
      this.schedule();
    }
  }

  private cancelScheduledDraw() {
    if (this.raf !== undefined) {
      cancelAnimationFrame(this.raf);
      this.raf = undefined;
    }
    if (this.cancelDraw) {
      this.cancelDraw();
      this.cancelDraw = undefined;
    }
  }

  private schedule() {
    if (this.raf !== undefined || this.cancelDraw || this.disposed) return;
    if (this.hidden) {
      this.streamCtrl.ack();
      return;
    }
    if (!this.streamCtrl.painting && !this.streamCtrl.hasVisiblePending() && this.renderer && this.waitForHold()) return;
    if (this.renderer?.scheduleFrame) {
      this.cancelDraw = this.renderer.scheduleFrame(() => {
        this.cancelDraw = undefined;
        this.draw();
      });
      return;
    }
    if (!this.renderer) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = undefined;
      this.draw();
    });
  }

  private cancelHoldTimer() {
    windowOf(this.host).clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
  }

  /** A held screen needs one deadline. Output still returns credit. */
  private waitForHold(): boolean {
    if (!this.held) return false;
    const left = HOLD_MS - (performance.now() - this.heldSince);
    if (left <= 0) return false;
    this.streamCtrl.ack();
    this.holdTimer ??= windowOf(this.host).setTimeout(() => {
      this.holdTimer = undefined;
      this.schedule();
    }, Math.ceil(left));
    return true;
  }

  /** Synchronously redraws the full screen into the current renderer (used on WebGL context restore). */
  private redrawNow() {
    if (this.disposed || this.hidden || this.streamCtrl.painting || !this.term || !this.renderer) return;
    this.renderer.invalidate();
    this.draw();
  }

  private draw() {
    if (this.hidden) return this.streamCtrl.ack();
    const moreVisible = this.streamCtrl.drainVisible();
    if (this.disposed) return;
    const term = this.term;
    // Nothing is drawn, the output is taken: its credit goes back, so a
    // hidden terminal (which has no renderer) keeps up with its program.
    if (!term || this.streamCtrl.painting || this.hidden) {
      this.streamCtrl.ack();
      if (moreVisible && !this.hidden && !this.disposed) this.schedule();
      return;
    }
    const r = this.renderer;
    if (!r) return;
    if (this.waitForHold()) {
      if (moreVisible && !this.disposed) this.schedule();
      return;
    }
    const changed = term.update(this.frame);
    const reducedMotion = this.host.ownerDocument?.documentElement?.dataset?.motion === 'reduced';
    if (this.scrollOffsetPx !== 0 && (this.frame.overscanBelow === 0 || term.altScreen || term.atBottom || reducedMotion)) {
      this.scrollOffsetPx = 0;
    }
    // Sync compositor scroll offset atomically alongside the freshly updated FBO
    // so deferred row-crossing scrolls never present old pixels at the new offset.
    this.scrollCompositeDeferred = false;
    r.setScrollOffset?.(this.scrollOffsetPx);
    this.cursorMoved();
    if (changed) this.find.onTerminalChanged();
    this.overlay.focused = this.input.focused;
    this.overlay.blinkOn = this.blinkOn;
    r.render(this.frame, this.viewport.look, this.overlay);
    this.paintHostBackground(this.frame.colors.bg);
    if ('contextLost' in r && (r as { contextLost: boolean }).contextLost) {
      this.viewport.fallbackToCanvas();
    }
    this.streamCtrl.ack();
    this.input.placeTextarea();
    this.reportScroll();
    if (moreVisible && !this.hidden && !this.disposed) this.schedule();
  }

  /** Gives the host the terminal's own background (--term-bg), which a
   * program may change: avoids fractional-pixel hairlines around the canvas. */
  private paintHostBackground(bg: number) {
    if (bg === this.hostBg) return;
    this.hostBg = bg;
    this.host.style.setProperty('--term-bg', cssColor(bg));
  }

  private reportScroll() {
    const term = this.term;
    if (!term) return;
    const bar = term.readScrollbarInto(this.barScratch);
    const m = this.viewport.metrics;
    const frac = m && m.ch > 0 && this.scrollOffsetPx > 0 ? this.scrollOffsetPx / m.ch : 0;
    const effectiveOffset = bar.offset + frac;
    if (bar.total === this.lastBarTotal && effectiveOffset === this.lastBarOffset && bar.len === this.lastBarLen) return;
    this.lastBarTotal = bar.total;
    this.lastBarOffset = effectiveOffset;
    this.lastBarLen = bar.len;
    this.o.onScroll?.({ total: bar.total, offset: effectiveOffset, len: bar.len });
  }

  /** Marks only rows touched by previous or next overlay cell spans dirty. */
  private markCellsDirty(prev: Cells[] | undefined, next: Cells[] | undefined, schedule = true) {
    const rows = activeRows(this.frame);
    let marked = false;
    if (prev) {
      for (let i = 0; i < prev.length; i++) {
        const y = prev[i].y;
        if (y >= 0 && y < rows) {
          this.frame.dirty.add(y);
          marked = true;
        }
      }
    }
    if (next) {
      for (let i = 0; i < next.length; i++) {
        const y = next[i].y;
        if (y >= 0 && y < rows) {
          this.frame.dirty.add(y);
          marked = true;
        }
      }
    }
    if (schedule && marked) this.schedule();
  }

  /** A blinking cursor stays lit while it moves, as in other terminals. */
  private cursorMoved() {
    const c = this.frame.cursor;
    if (c.x === this.cursorX && c.y === this.cursorY && c.visible === this.cursorVis && c.blinking === this.cursorBlink) return;
    this.cursorX = c.x;
    this.cursorY = c.y;
    this.cursorVis = c.visible;
    this.cursorBlink = c.blinking;
    this.startBlink();
    this.frame.dirty.add(c.y);
  }

  private startBlink() {
    windowOf(this.host).clearInterval(this.blinkTimer);
    this.blinkTimer = undefined;
    this.blinkOn = true;
    const c = this.frame.cursor;
    if (!this.input.focused || this.hidden || !c.visible || !c.blinking) return;
    this.blinkTimer = windowOf(this.host).setInterval(() => {
      this.blinkOn = !this.blinkOn;
      this.frame.dirty.add(this.frame.cursor.y);
      this.schedule();
    }, 600);
  }

  private onFocusTransition(focused: boolean) {
    if (this.streamCtrl.stream !== undefined) this.o.connection.focus(this.streamCtrl.stream, focused);
    if (this.term) this.send(this.term.encodeFocus(focused), false);
    this.startBlink();
    this.frame.dirty.add(this.frame.cursor.y);
    this.schedule();
  }

  // ---- input, selection, links, and find ----

  focus() {
    this.input.focus();
  }

  canSend(): boolean {
    return this.streamCtrl.canSend();
  }

  send(bytes: Uint8Array, user = true) {
    this.streamCtrl.send(bytes, user);
  }

  /** Whether the program currently has bracketed paste mode (2004) enabled. */
  get bracketedPaste(): boolean {
    return this.term?.bracketedPaste ?? false;
  }

  /** Pastes text as the program asked for pastes (bracketed or not). */
  paste(text: string, o?: { safeNewlines?: boolean }) {
    if (this.term && text) this.send(this.term.encodePaste(text, o));
  }

  /** Types text as an input method commits it. */
  type(text: string) {
    if (text) this.send(textInput(text));
  }

  /** Sends a key as the program's modes ask for it, as a key pressed in the
   * terminal does (a key of a page's own, a modifier held on screen).
   * Returns whether it sent anything. */
  key(k: KeyInput): boolean {
    const term = this.term;
    if (!term) return false;
    const bytes = term.encodeKey(k);
    if (!bytes.length) return false;
    this.hideMath();
    forgetProgramClipboard();
    if (term.hasSelection) {
      term.clearSelection();
      this.schedule();
    }
    this.send(bytes);
    return true;
  }

  /** Turns the wheel by whole lines (negative: up) at a client position, as
   * the mouse's wheel does there (a finger dragged on a touch screen). */
  wheel(lines: number, clientX: number, clientY: number) {
    this.pointer.wheel(lines, clientX, clientY);
  }

  /** Selects text from a client position (a touch held, moved, lifted). */
  select(phase: 'press' | 'drag' | 'release', clientX: number, clientY: number) {
    this.pointer.select(phase, clientX, clientY);
  }

  /** Ends the selection. */
  clearSelection() {
    this.pointer.clearSelection();
  }

  /** Selects the screen and the scrollback (the menu's Select All). */
  selectAll() {
    this.streamCtrl.flushVisibleSync();
    const term = this.term;
    if (!term) return;
    forgetProgramClipboard();
    term.selectAll();
    this.schedule();
  }

  /** Only local history can be erased from a replica. The next delta can
   * depend on every active row and even a partially accepted CSI. */
  clearHistory(): boolean {
    this.streamCtrl.flushVisibleSync();
    const term = this.term;
    if (this.streamCtrl.loadingHistory || !term?.clearHistory(this.streamCtrl.orderedGrid)) return false;
    this.resetScrollOffset();
    this.hideMath();
    this.renderer?.invalidate();
    this.schedule();
    return true;
  }

  /** Where the view is in the scrollback: rows above and below, rows shown. */
  scrollbar(): { total: number; offset: number; len: number } | undefined {
    return this.term?.scrollbar();
  }

  /** Copies the selection (the menu's Copy). */
  copySelection() {
    this.input.copySelection();
  }

  selectionText(): string | undefined {
    this.streamCtrl.flushVisibleSync();
    return this.term?.selectionText();
  }

  /** The visible rows on screen as text (excluding any overscan row), trailing blanks trimmed. */
  screenText(): string {
    return this.frame.lines
      .slice(0, this.frame.rows)
      .map((r) => rowCols(r).text.trimEnd())
      .join('\n');
  }

  /** Scrolls the view to a row of the scrollback (the scrollbar). */
  scrollTo(offset: number) {
    this.pointer.scrollTo(offset);
  }

  /** Opens find with the selection as the query when it is one short line. */
  openFind() {
    this.streamCtrl.flushVisibleSync();
    this.find.openFind();
  }

  /** Retries stream attachment after a permanent attach failure. */
  retryAttach() {
    this.streamCtrl.retryAttach();
  }

  /** Typing, clicking and scrolling move on from a formula. */
  hideMath() {
    this.hoverMath.hideMath();
  }

  private linkAt(col: number, row: number): PaneLink | undefined {
    return this.hoverMath.linkAt(col, row);
  }

  // ---- teardown ----

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    panes.delete(this);
    this.streamCtrl.dispose();
    this.find.dispose();
    this.hoverMath.dispose();
    this.pointer.dispose();
    this.cancelScheduledDraw();
    this.cancelHoldTimer();
    windowOf(this.host).clearInterval(this.blinkTimer);
    this.input.dispose();
    this.listeners.abort();
    this.viewport.dispose();
    this.term?.dispose();
    this.term = undefined;
  }
}
