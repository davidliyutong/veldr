import { windowOf, mainWindow } from '@workspace/client-core/window';
// Resize, DPR tracking, cell metrics, appearance, and renderer/canvas lifecycle
// hooks for TermPane (shared WebGL2 slot or fallback Canvas 2D).

import { sameAppearanceVisual, type Appearance } from '../appearance';
import { measureCell, sameMetrics, type Metrics } from '../atlas';
import type { Vt } from '../module';
import { createRenderer, lookOf, replaceCanvas, type Look, type Renderer } from '../renderer';
import { slotTrackerFor } from '../slotTracker';
import type { Terminal } from '../terminal';
import { RESIZE_BURST_MS, RESIZE_DEBOUNCE_MS, RESIZE_SETTLE_MS, type PaneOptions } from './types';

export interface PaneViewportHost {
  readonly host: HTMLElement;
  readonly o: PaneOptions;
  getVt(): Vt | undefined;
  getTerm(): Terminal | undefined;
  isDisposed(): boolean;
  isHidden(): boolean;
  getStream(): number | undefined;
  orderedGrid(): boolean;
  beforeLocalResize?(): void;
  onAttachNeeded(): void;
  configureTerm(term: Terminal): void;
  resetScrollOffset(): void;
  redrawNow(): void;
  cancelScheduledDraw(): void;
  schedule(): void;
}

export class PaneViewportController {
  renderer?: Renderer;
  metrics?: Metrics;
  look: Look = { selection: 0x3b4a6b, match: 0x5c4813, matchCurrent: 0x9a6a00, cursorWidth: 1 };
  appearance: Appearance;
  dpr = 1;
  grid = { cols: 0, rows: 0 };
  /** The grid last sent to the core on the current attach/stream. */
  sentGrid = { cols: 0, rows: 0 };

  private canvas: HTMLCanvasElement | null;
  private ro?: ResizeObserver;
  private offWinResize: () => void = () => {};
  private dprQuery?: MediaQueryList;
  private lastPxW = 0;
  private lastPxH = 0;
  private lastMeasureDpr = 0;
  private deviceBox?: {
    w: number;
    h: number;
    dpr: number;
    rectW: number;
    rectH: number;
    clientW: number;
    clientH: number;
  };
  /** True while the host was shrunk to zero width or height. */
  private collapsed = false;
  private resizeVerifyTimer?: number;
  private resizeDebounceTimer?: number;
  private resizeDragEndListening = false;
  private pendingResizeForce = false;
  private lastResizeSentAt = -Infinity;
  private appearanceDirtyWhileHidden = false;
  private forceMetricsWhileHidden = false;
  private readonly measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  /** Rendering with Canvas 2D was asked for (no WebGL2, standalone modal, or unrecoverable context loss). */
  private preferCanvas = false;
  /** True when this pane lazily created its own fallback 2D <canvas>. */
  private ownCanvas = false;

  constructor(
    private readonly h: PaneViewportHost,
    canvas: HTMLCanvasElement | null,
    appearance: Appearance,
  ) {
    this.canvas = canvas;
    this.appearance = appearance;
    const mc = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : mainWindow()?.document.createElement('canvas');
    this.measureCtx = mc.getContext('2d') as CanvasRenderingContext2D;
    this.preferCanvas = !!h.o.standalone || /(?:^|[?&])renderer=canvas(?:&|$)/.test(location.search);
  }

  start() {
    this.ensureOwnResizeObserver();
    this.offWinResize = slotTrackerFor(this.h.host.ownerDocument ?? mainWindow()?.document).onWindowResize(() => this.measureSize());
  }

  private ensureOwnResizeObserver() {
    if (this.ro || this.h.isDisposed()) return;
    this.ro = new ResizeObserver((entries) => {
      const entry = entries?.[entries.length - 1];
      this.onHostResize(entry);
    });
    try {
      this.ro.observe(this.h.host, { box: 'device-pixel-content-box' });
    } catch {
      this.ro.observe(this.h.host);
    }
  }

  private disconnectOwnResizeObserver() {
    this.ro?.disconnect();
    this.ro = undefined;
  }

  private onHostResize(entry?: ResizeObserverEntry) {
    const dpBox = entry?.devicePixelContentBoxSize?.[0];
    if (dpBox) {
      const rect = this.h.host.getBoundingClientRect();
      this.deviceBox = {
        w: Math.max(0, Math.round(dpBox.inlineSize)),
        h: Math.max(0, Math.round(dpBox.blockSize)),
        dpr: windowOf(this.h.host).devicePixelRatio || 1,
        rectW: rect.width,
        rectH: rect.height,
        clientW: this.h.host.clientWidth,
        clientH: this.h.host.clientHeight,
      };
    } else {
      this.deviceBox = undefined;
    }
    this.measureSize();
  }

  /** Updates macOS Option-as-Meta key handling without redrawing. */
  setOptionIsMeta(on: boolean) {
    if (this.appearance.optionIsMeta === on) return;
    this.appearance = { ...this.appearance, optionIsMeta: on };
  }

  setAppearance(a: Appearance, opts?: { forceMetrics?: boolean }) {
    const forceMetrics = !!opts?.forceMetrics;
    const visualChanged = !sameAppearanceVisual(this.appearance, a);
    if (
      this.renderer &&
      !forceMetrics &&
      !visualChanged &&
      !this.appearanceDirtyWhileHidden &&
      !this.forceMetricsWhileHidden &&
      !this.h.isHidden()
    ) {
      this.appearance = a;
      return;
    }
    this.appearance = a;
    this.look = lookOf(a.colors.selection, a.colors.background, a.cursorWidth, a.backgroundAlpha);
    if (!this.h.getVt()) return;
    // Not shown: update emulator colors only when visual appearance changed;
    // cells and renderer are updated when shown again.
    if (this.h.isHidden()) {
      if (visualChanged) this.appearanceDirtyWhileHidden = true;
      if (forceMetrics) this.forceMetricsWhileHidden = true;
      const term = this.h.getTerm();
      if (term && visualChanged) this.h.configureTerm(term);
      return;
    }
    const needForceMetrics = forceMetrics || this.forceMetricsWhileHidden;
    this.appearanceDirtyWhileHidden = false;
    this.forceMetricsWhileHidden = false;

    const dpr = windowOf(this.h.host).devicePixelRatio || 1;
    if (dpr !== this.dpr || !this.dprQuery) {
      this.dpr = dpr;
      this.watchDpr();
    }
    const nextMetrics = measureCell(this.measureCtx, a, dpr);
    const metricsChanged = needForceMetrics || !sameMetrics(this.metrics, nextMetrics);
    this.metrics = nextMetrics;
    // Canvas 2D fixes its alpha channel at context creation; shared WebGL2
    // always carries an alpha channel and switches opacity without recreation.
    const translucent = a.backgroundAlpha < 1;
    if (this.renderer && !this.renderer.shared && this.renderer.translucent !== translucent) {
      this.renderer.dispose();
      this.renderer = undefined;
      if (this.canvas) this.canvas = replaceCanvas(this.canvas);
    }
    let created = false;
    if (!this.renderer) {
      this.renderer = createRenderer(
        this.preferCanvas ? this.ensureCanvas() : this.canvas,
        this.preferCanvas ? 'canvas' : 'webgl',
        translucent,
        {
          host: this.h.host,
          onResize: (entry) => this.onHostResize(entry),
          ensureCanvas: () => this.ensureCanvas(),
        },
      );
      if (this.renderer.shared) {
        this.removeOwnCanvas();
        // SlotTracker's shared ResizeObserver now delivers host resize entries.
        this.disconnectOwnResizeObserver();
      } else {
        this.ensureOwnResizeObserver();
      }
      this.renderer.onContextEvents?.(
        () => this.h.redrawNow(),
        () => this.fallbackToCanvas(),
      );
      this.h.o.onRenderer?.(this.renderer.kind);
      created = true;
    }
    if (created || metricsChanged) {
      if (needForceMetrics && !created) this.renderer.invalidateAtlas?.();
      this.renderer.setMetrics(this.metrics);
      this.h.resetScrollOffset();
      this.h.o.onCell?.(this.metrics.cw / dpr, this.metrics.ch / dpr);
    }
    const term = this.h.getTerm();
    if (term) this.h.configureTerm(term);
    this.measureSize(created || metricsChanged);
    this.renderer.invalidate();
    this.h.schedule();
  }

  /** The grid that fits the pane; a new one resizes the terminal and the
   * program's. A pane that does not size its terminal (PaneOptions.sizing)
   * has the terminal's own grid, as its core reports it, and resizes only
   * its emulator. */
  measureSize(force = false) {
    const m = this.metrics;
    if (this.h.isDisposed() || this.h.isHidden() || !m || !this.renderer) return;
    // A zoom changes the pixel ratio and the pane's size at once; the size
    // may be seen first. The cells are measured again for the new ratio
    // (setAppearance measures the size after them), so text stays sharp.
    if ((windowOf(this.h.host).devicePixelRatio || 1) !== this.dpr) return this.setAppearance(this.appearance, { forceMetrics: true });
    const { w, h } = this.hostDeviceSize();
    if (w <= 0 || h <= 0) {
      this.collapsed = true;
      this.lastPxW = 0;
      this.lastPxH = 0;
      return;
    }
    const wasCollapsed = this.collapsed;
    this.collapsed = false;
    const term = this.h.getTerm();
    // Deduplicate overlapping ResizeObserver and window.resize notifications.
    if (!force && !wasCollapsed && term && w === this.lastPxW && h === this.lastPxH && this.dpr === this.lastMeasureDpr) {
      return;
    }
    this.lastPxW = w;
    this.lastPxH = h;
    this.lastMeasureDpr = this.dpr;
    this.renderer.resize(w, h);
    if (!this.renderer.shared && this.canvas) {
      // Backing store matches exact physical pixels; CSS fills 100% of `.term-host`.
      if (this.canvas.style.width !== '100%') this.canvas.style.width = '100%';
      if (this.canvas.style.height !== '100%') this.canvas.style.height = '100%';
    }
    const sizes = this.h.o.sizing?.() !== false;
    const fixed = sizes ? undefined : this.h.o.remoteSize?.();
    // Not sizing it, and its size not known yet: nothing to attach with.
    if (!sizes && !(fixed && fixed.cols > 0 && fixed.rows > 0)) return;
    const cols = fixed ? fixed.cols : Math.max(2, Math.floor(w / m.cw));
    const rows = fixed ? fixed.rows : Math.max(1, Math.floor(h / m.ch));
    const changed = cols !== this.grid.cols || rows !== this.grid.rows;
    this.grid = { cols, rows };
    const ordered = this.h.orderedGrid();
    // On ordered streams a local estimate must not reflow the emulator
    // ahead of PTY output that still belongs to the previous grid.
    if (term && ordered) {
      term.resize(term.cols, term.rows, m.cw, m.ch);
    } else {
      if (term && (changed || cols !== term.cols || rows !== term.rows)) this.h.beforeLocalResize?.();
      term?.resize(cols, rows, m.cw, m.ch);
    }
    const localReflowed = changed && !ordered;
    if (changed) this.h.resetScrollOffset();
    if (localReflowed || wasCollapsed) this.renderer.invalidate();
    const stream = this.h.getStream();
    if (stream !== undefined && sizes) {
      if (changed || wasCollapsed || cols !== this.sentGrid.cols || rows !== this.sentGrid.rows) {
        this.requestResize(stream, cols, rows, wasCollapsed);
      }
    }
    if (stream === undefined) this.h.onAttachNeeded();
    // In shared WebGL2 mode, a sub-cell resize (or an ordered stream awaiting
    // remote Grid confirmation) already recomposites smoothly without redrawing glyphs.
    if (localReflowed || wasCollapsed || force || !this.renderer.shared) this.h.schedule();
  }

  private isBodyResizing(): boolean {
    const cl = this.h.host.ownerDocument?.body?.classList;
    return !!cl && (cl.contains('resizing') || cl.contains('resizing-row'));
  }

  /** Debounces PTY resize RPCs during live layout drags (body.resizing /
   * resizing-row) or rapid consecutive resize bursts, while sending discrete
   * single resizes immediately and flushing as soon as the drag ends. */
  private requestResize(stream: number, cols: number, rows: number, force: boolean) {
    const now = performance.now();
    const dragging = this.isBodyResizing();
    const inBurst = this.resizeDebounceTimer !== undefined || now - this.lastResizeSentAt < RESIZE_BURST_MS;
    if (dragging || (inBurst && !force)) {
      this.pendingResizeForce = this.pendingResizeForce || force;
      this.scheduleResizeDebounce();
      return;
    }
    this.clearResizeDebounce();
    this.lastResizeSentAt = now;
    this.sendResize(stream, cols, rows);
    this.scheduleResizeVerify();
  }

  private scheduleResizeDebounce() {
    const win = windowOf(this.h.host);
    win.clearTimeout(this.resizeDebounceTimer);
    if (!this.resizeDragEndListening) {
      this.resizeDragEndListening = true;
      win.addEventListener('pointerup', this.onResizeDragEnd);
      win.addEventListener('mouseup', this.onResizeDragEnd);
      win.addEventListener('pointercancel', this.onResizeDragEnd);
    }
    this.resizeDebounceTimer = win.setTimeout(() => this.flushPendingResize(false), RESIZE_DEBOUNCE_MS);
  }

  private clearResizeDebounce() {
    const win = windowOf(this.h.host);
    win.clearTimeout(this.resizeDebounceTimer);
    this.resizeDebounceTimer = undefined;
    this.pendingResizeForce = false;
    if (this.resizeDragEndListening) {
      this.resizeDragEndListening = false;
      win.removeEventListener('pointerup', this.onResizeDragEnd);
      win.removeEventListener('mouseup', this.onResizeDragEnd);
      win.removeEventListener('pointercancel', this.onResizeDragEnd);
    }
  }

  private onResizeDragEnd = () => {
    this.flushPendingResize(true);
  };

  private flushPendingResize(fromDragEnd: boolean) {
    const force = this.pendingResizeForce;
    this.clearResizeDebounce();
    if (this.h.isDisposed() || this.h.isHidden() || this.h.o.sizing?.() === false) return;
    const stream = this.h.getStream();
    if (stream === undefined) return;
    const { cols, rows } = this.grid;
    if (cols <= 0 || rows <= 0) return;
    if (force || cols !== this.sentGrid.cols || rows !== this.sentGrid.rows) {
      this.lastResizeSentAt = fromDragEnd ? -Infinity : performance.now();
      this.sendResize(stream, cols, rows);
      this.scheduleResizeVerify();
    } else if (fromDragEnd) {
      this.lastResizeSentAt = -Infinity;
    }
  }

  sendResize(stream: number, cols: number, rows: number) {
    this.clearResizeDebounce();
    this.sentGrid = { cols, rows };
    this.h.o.connection.resize(stream, cols, rows);
  }

  /** Re-checks the measured and remote grid once after a resize burst settles,
   * recovering if a narrow collapse or remote latency left the core behind. */
  scheduleResizeVerify() {
    windowOf(this.h.host).clearTimeout(this.resizeVerifyTimer);
    // A sequenced resize is already acknowledged by its grid mutation.
    // Another viewer may have legitimately changed the size since then.
    if (this.h.orderedGrid()) return;
    this.resizeVerifyTimer = windowOf(this.h.host).setTimeout(() => {
      this.resizeVerifyTimer = undefined;
      if (this.h.isDisposed() || this.h.isHidden() || this.h.o.sizing?.() === false) return;
      if (this.h.getStream() === undefined) return;
      this.measureSize();
      const stream = this.h.getStream();
      if (stream === undefined || this.grid.cols <= 0 || this.grid.rows <= 0) return;
      const remote = this.h.o.remoteSize?.();
      const remoteBehind =
        !!remote && remote.cols > 0 && remote.rows > 0 && (remote.cols !== this.grid.cols || remote.rows !== this.grid.rows);
      if (remoteBehind || this.grid.cols !== this.sentGrid.cols || this.grid.rows !== this.sentGrid.rows) {
        this.sendResize(stream, this.grid.cols, this.grid.rows);
        this.renderer?.invalidate();
        this.h.schedule();
      }
    }, RESIZE_SETTLE_MS);
  }

  clearResizeVerify() {
    windowOf(this.h.host).clearTimeout(this.resizeVerifyTimer);
    this.resizeVerifyTimer = undefined;
  }

  resetForShow() {
    this.lastPxW = 0;
    this.lastPxH = 0;
    this.deviceBox = undefined;
  }

  /** Re-shows a kept pane: reuses its shared WebGL2 slot renderer via
   * setVisible(true) without recreating buffers or re-uploading palette bytes,
   * and schedules a full draw before presenting so there is no blank flash. */
  restoreOnShow() {
    this.resetForShow();
    if (!this.h.getVt()) return;
    const dprChanged = (windowOf(this.h.host).devicePixelRatio || 1) !== this.dpr;
    if (
      this.renderer?.shared &&
      this.renderer.setVisible &&
      !this.appearanceDirtyWhileHidden &&
      !this.forceMetricsWhileHidden &&
      !dprChanged
    ) {
      this.renderer.setVisible(true);
      this.measureSize(true);
      this.renderer.invalidate();
      this.h.schedule();
      return;
    }
    if (this.renderer?.shared && this.renderer.setVisible) {
      this.renderer.setVisible(true);
    }
    this.setAppearance(this.appearance, { forceMetrics: this.forceMetricsWhileHidden || dprChanged });
  }

  releaseOnHide() {
    this.deviceBox = undefined;
    this.clearResizeDebounce();
    if (!this.renderer) return;
    if (this.renderer.shared && this.renderer.setVisible) {
      this.renderer.setVisible(false);
      return;
    }
    this.renderer.dispose();
    this.renderer = undefined;
    if (this.ownCanvas) {
      this.removeOwnCanvas();
    } else if (this.canvas) {
      // A caller-owned canvas keeps the context it gave up: replace it for next time.
      this.canvas = replaceCanvas(this.canvas);
      this.canvas.width = this.canvas.height = 0;
    }
  }

  fallbackToCanvas() {
    if (this.h.isDisposed() || this.preferCanvas) return;
    this.h.cancelScheduledDraw();
    this.renderer?.dispose();
    this.preferCanvas = true;
    this.renderer = undefined;
    this.ensureOwnResizeObserver();
    if (!this.ownCanvas && this.canvas) this.canvas = replaceCanvas(this.canvas);
    this.setAppearance(this.appearance, { forceMetrics: true });
  }

  dispose() {
    this.offWinResize();
    this.disconnectOwnResizeObserver();
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    this.clearResizeVerify();
    this.clearResizeDebounce();
    this.renderer?.dispose();
    this.removeOwnCanvas();
  }

  private ensureCanvas(): HTMLCanvasElement {
    if (this.canvas) {
      if (!this.canvas.isConnected) this.h.host.prepend(this.canvas);
      return this.canvas;
    }
    const doc = this.h.host.ownerDocument ?? mainWindow()?.document;
    const c = doc.createElement('canvas');
    c.className = 'term-canvas';
    this.h.host.prepend(c);
    this.canvas = c;
    this.ownCanvas = true;
    return c;
  }

  private removeOwnCanvas() {
    if (!this.ownCanvas || !this.canvas) return;
    this.canvas.remove();
    this.canvas = null;
    this.ownCanvas = false;
  }

  private watchDpr() {
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    this.dprQuery = undefined;
    if (this.h.isDisposed() || typeof windowOf(this.h.host).matchMedia !== 'function') return;
    this.dprQuery = windowOf(this.h.host).matchMedia(`(resolution: ${this.dpr}dppx)`);
    this.dprQuery.addEventListener('change', this.onDprChange);
  }

  private onDprChange = () => {
    if ((windowOf(this.h.host).devicePixelRatio || 1) !== this.dpr) this.setAppearance(this.appearance, { forceMetrics: true });
  };

  /** Exact physical backing-store size of `.term-host` in device pixels:
   * prefers `ResizeObserver`'s `devicePixelContentBoxSize` when fresh, then
   * `Math.round(rect * dpr)`, falling back to `clientWidth/Height * dpr` for
   * headless/jsdom hosts without layout geometry. */
  private hostDeviceSize(): { w: number; h: number } {
    const rect = this.h.host.getBoundingClientRect();
    const clientW = this.h.host.clientWidth;
    const clientH = this.h.host.clientHeight;
    const db = this.deviceBox;
    if (
      db &&
      db.dpr === this.dpr &&
      Math.abs(rect.width - db.rectW) < 0.01 &&
      Math.abs(rect.height - db.rectH) < 0.01 &&
      clientW === db.clientW &&
      clientH === db.clientH
    ) {
      return { w: db.w, h: db.h };
    }
    if (rect.width > 0 && rect.height > 0) {
      return {
        w: Math.max(0, Math.round(rect.width * this.dpr)),
        h: Math.max(0, Math.round(rect.height * this.dpr)),
      };
    }
    return {
      w: Math.max(0, Math.round(clientW * this.dpr)),
      h: Math.max(0, Math.round(clientH * this.dpr)),
    };
  }
}
