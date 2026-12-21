import { mainWindow } from '@workspace/client-core/window';
// Window-scoped rAF slot-rect synchronizer shared by offscreen-composited
// surfaces (shared WebGL2 terminal panes, and reusable by native WebContentsView
// browser/VS Code slots). Coalesces ResizeObserver, window resize, scroll, and
// ancestor layout style/class changes into at most one batched DOM read per
// animation frame so sibling slots stay in lockstep with zero layout thrash.

/** A visible slot's rectangle in viewport CSS pixels plus the window's DPR. */
export interface SlotRect {
  left: number;
  top: number;
  width: number;
  height: number;
  dpr: number;
}

export interface SlotRegistration {
  /** Whether the slot is logically shown (false for kept-alive hidden panes). */
  visible?: boolean;
  /** Called when the slot's measured viewport rect changes (or becomes null). */
  onChange(rect: SlotRect | null): void;
  /** Optional immediate callback when this slot's own ResizeObserver fires
   * (lets terminal panes update their PTY grid without waiting a frame). */
  onResize?(): void;
}

export interface SlotHandle {
  /** Updates whether this slot is logically visible on screen. */
  setVisible(visible: boolean): void;
  /** Schedules a re-measurement on the next animation frame. */
  nudge(): void;
  /** Measures this slot synchronously right now and emits onChange if changed. */
  measureNow(): SlotRect | null;
  /** Last measured rect, or null when hidden, collapsed, or disconnected. */
  readonly rect: SlotRect | null;
  /** Unregisters the slot and disconnects its observers. */
  dispose(): void;
}

/** A slot's rectangle in device pixels. */
export interface DeviceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The device pixels the browser paints a slot's element at: it snaps each
 * edge of a box to the nearest device pixel, so the size is the distance
 * between the rounded edges. Rounding the size itself instead falls a pixel
 * short whenever the fractions of the position and the size add up past a
 * half (a split at 0.5 of an odd width, a pane between two splits), and
 * whatever is behind the slot shows through that strip as a hairline. */
export function deviceRect(r: SlotRect): DeviceRect {
  const x = Math.round(r.left * r.dpr);
  const y = Math.round(r.top * r.dpr);
  return { x, y, width: Math.round((r.left + r.width) * r.dpr) - x, height: Math.round((r.top + r.height) * r.dpr) - y };
}

/** True when two slot rects cover the same device pixels. */
export function sameSlotRect(a: SlotRect | null, b: SlotRect | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.dpr !== b.dpr) return false;
  const da = deviceRect(a);
  const db = deviceRect(b);
  return da.x === db.x && da.y === db.y && da.width === db.width && da.height === db.height;
}

/** Measures an element's viewport rect; null if disconnected or collapsed (< 1px). */
export function measureElementRect(el: HTMLElement, dpr: number): SlotRect | null {
  if (!el.isConnected) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  return { left: r.left, top: r.top, width: r.width, height: r.height, dpr };
}

interface SlotEntry {
  readonly id: string;
  readonly el: HTMLElement;
  visible: boolean;
  rect: SlotRect | null;
  readonly onChange: (rect: SlotRect | null) => void;
  readonly onResize?: () => void;
  ro?: ResizeObserver;
  mo?: MutationObserver;
}

/** Coordinates slot rectangle tracking for one Document / Window. */
export class SlotTracker {
  private readonly slots = new Map<string, SlotEntry>();
  private readonly frameListeners = new Set<(changed: boolean) => void>();
  private readonly resizeListeners = new Set<() => void>();
  private readonly win: (Window & typeof globalThis) | undefined;
  private readonly rootRo?: ResizeObserver;
  private readonly appMo?: MutationObserver;
  private raf?: number;
  private windowResizePending = false;
  private lastWinW = 0;
  private lastWinH = 0;
  private lastDpr = 1;
  private disposed = false;

  constructor(readonly doc: Document) {
    this.win = (doc.defaultView as (Window & typeof globalThis) | null) ?? (typeof mainWindow() !== 'undefined' ? mainWindow() : undefined);
    this.lastWinW = this.win?.innerWidth ?? 0;
    this.lastWinH = this.win?.innerHeight ?? 0;
    this.lastDpr = this.win?.devicePixelRatio || 1;
    if (this.win) {
      this.win.addEventListener('resize', this.onWinResize, { passive: true });
      this.win.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    }
    if (typeof ResizeObserver !== 'undefined' && doc.documentElement) {
      this.rootRo = new ResizeObserver(() => this.scheduleSync());
      this.rootRo.observe(doc.documentElement);
    }
    // Watch layout root (.app / .detached-app) style/class changes (e.g. CSS
    // variable sidebar/panel drags) without watching subtree mutations.
    if (typeof MutationObserver !== 'undefined') {
      this.appMo = new MutationObserver(() => this.scheduleSync());
      this.observeLayoutRoot();
    }
  }

  private observeLayoutRoot() {
    if (!this.appMo) return;
    const root = this.doc.querySelector('.app, .detached-app');
    if (root) this.appMo.observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
  }

  private dpr(): number {
    return this.win?.devicePixelRatio || 1;
  }

  private scheduleRaf(cb: FrameRequestCallback): number {
    if (this.win && typeof this.win.requestAnimationFrame === 'function') return this.win.requestAnimationFrame(cb);
    return requestAnimationFrame(cb);
  }

  private cancelRaf(id: number): void {
    if (this.win && typeof this.win.cancelAnimationFrame === 'function') this.win.cancelAnimationFrame(id);
    else cancelAnimationFrame(id);
  }

  private onWinResize = () => {
    this.windowResizePending = true;
    this.scheduleSync();
  };

  private onScroll = () => {
    if (this.slots.size > 0) this.scheduleSync();
  };

  /** Registers an element as a tracked slot. */
  register(id: string, el: HTMLElement, opts: SlotRegistration): SlotHandle {
    const existing = this.slots.get(id);
    if (existing) this.teardownEntry(existing);
    // Re-check layout root in case the app mounted after tracker construction.
    this.observeLayoutRoot();

    const entry: SlotEntry = {
      id,
      el,
      visible: opts.visible ?? true,
      rect: null,
      onChange: opts.onChange,
      onResize: opts.onResize,
    };

    if (typeof ResizeObserver !== 'undefined') {
      entry.ro = new ResizeObserver(() => {
        if (this.disposed || this.slots.get(id) !== entry) return;
        entry.onResize?.();
        this.scheduleSync();
      });
      entry.ro.observe(el);
      const tabPanes = el.closest?.('.tab-panes');
      if (tabPanes && tabPanes !== el) entry.ro.observe(tabPanes);
    }

    if (typeof MutationObserver !== 'undefined') {
      entry.mo = new MutationObserver(() => {
        if (!this.disposed) this.scheduleSync();
      });
      const pane = el.closest?.('.pane');
      if (pane) entry.mo.observe(pane, { attributes: true, attributeFilter: ['style', 'class'] });
      const tabPanes = el.closest?.('.tab-panes');
      if (tabPanes) entry.mo.observe(tabPanes, { attributes: true, attributeFilter: ['hidden', 'style', 'class'] });
    }

    this.slots.set(id, entry);
    if (entry.visible) {
      entry.rect = measureElementRect(el, this.dpr());
      if (entry.rect) entry.onChange(entry.rect);
      this.scheduleSync();
    }

    const handle: SlotHandle = {
      setVisible: (visible: boolean) => {
        if (entry.visible === visible) return;
        entry.visible = visible;
        if (!visible) {
          if (entry.rect !== null) {
            entry.rect = null;
            entry.onChange(null);
          }
          this.scheduleSync();
        } else {
          const next = measureElementRect(entry.el, this.dpr());
          if (!sameSlotRect(entry.rect, next)) {
            entry.rect = next;
            entry.onChange(next);
          }
          this.scheduleSync();
        }
      },
      nudge: () => this.scheduleSync(),
      measureNow: () => {
        const next = entry.visible ? measureElementRect(entry.el, this.dpr()) : null;
        if (!sameSlotRect(entry.rect, next)) {
          entry.rect = next;
          entry.onChange(next);
        }
        return entry.rect;
      },
      get rect() {
        return entry.rect;
      },
      dispose: () => {
        if (this.slots.get(id) !== entry) return;
        this.slots.delete(id);
        this.teardownEntry(entry);
        if (entry.rect !== null) {
          entry.rect = null;
          entry.onChange(null);
        }
        this.scheduleSync();
      },
    };
    return handle;
  }

  private teardownEntry(entry: SlotEntry) {
    entry.ro?.disconnect();
    entry.mo?.disconnect();
  }

  /** Subscribes to be called once per animation frame after all slots sync. */
  onFrame(fn: (changed: boolean) => void): () => void {
    this.frameListeners.add(fn);
    return () => this.frameListeners.delete(fn);
  }

  /** Subscribes to deduplicated, rAF-coalesced window resize notifications. */
  onWindowResize(fn: () => void): () => void {
    this.resizeListeners.add(fn);
    return () => this.resizeListeners.delete(fn);
  }

  /** Schedules a single batched measurement on the next animation frame. */
  scheduleSync() {
    if (this.disposed || this.raf !== undefined) return;
    this.raf = this.scheduleRaf(() => {
      this.raf = undefined;
      this.syncNow();
    });
  }

  /** Measures all registered slots synchronously in one batch read phase and
   * notifies listeners whose rects changed. Returns true if anything changed. */
  syncNow(): boolean {
    if (this.disposed) return false;
    const dpr = this.dpr();
    const winW = this.win?.innerWidth ?? 0;
    const winH = this.win?.innerHeight ?? 0;
    const winChanged = this.windowResizePending || winW !== this.lastWinW || winH !== this.lastWinH || dpr !== this.lastDpr;
    this.windowResizePending = false;
    this.lastWinW = winW;
    this.lastWinH = winH;
    this.lastDpr = dpr;

    if (winChanged) {
      for (const fn of this.resizeListeners) fn();
    }

    // Phase 1: batched DOM reads (no writes interleaved).
    const changed: SlotEntry[] = [];
    for (const entry of this.slots.values()) {
      const next = entry.visible ? measureElementRect(entry.el, dpr) : null;
      if (!sameSlotRect(entry.rect, next)) {
        entry.rect = next;
        changed.push(entry);
      }
    }

    // Phase 2: notify changed slots.
    for (const entry of changed) entry.onChange(entry.rect);

    const anyChanged = changed.length > 0 || winChanged;
    for (const fn of this.frameListeners) fn(anyChanged);
    return anyChanged;
  }

  /** Number of currently registered slots. */
  get size(): number {
    return this.slots.size;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.raf !== undefined) {
      this.cancelRaf(this.raf);
      this.raf = undefined;
    }
    if (this.win) {
      this.win.removeEventListener('resize', this.onWinResize);
      this.win.removeEventListener('scroll', this.onScroll, { capture: true });
    }
    this.rootRo?.disconnect();
    this.appMo?.disconnect();
    for (const entry of this.slots.values()) this.teardownEntry(entry);
    this.slots.clear();
    this.frameListeners.clear();
    this.resizeListeners.clear();
  }
}

const trackers = new WeakMap<Document, SlotTracker>();

/** Returns the per-window SlotTracker for `doc`, creating it on first use. */
export function slotTrackerFor(doc: Document = mainWindow()?.document): SlotTracker {
  let tracker = trackers.get(doc);
  if (!tracker) {
    tracker = new SlotTracker(doc);
    trackers.set(doc, tracker);
  }
  return tracker;
}

/** Disposes and removes the SlotTracker for `doc` (tests / window teardown). */
export function resetSlotTracker(doc: Document = mainWindow()?.document): void {
  const tracker = trackers.get(doc);
  if (tracker) {
    tracker.dispose();
    trackers.delete(doc);
  }
}
