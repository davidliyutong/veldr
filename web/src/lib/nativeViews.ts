// Window-scoped rAF placement & [data-float] occlusion coordinator for native
// Electron WebContentsView surfaces (Browser tabs and isolated-origin VS Code
// panes). Builds on SlotTracker's frame-sync model so every native view calls
// `place(viewId, rect | null)` at most once per animation frame and hides
// whenever any visible floating layer (`[data-float]`) intersects its slot.

import type { ViewRect } from '../host';
import { measureElementRect, slotTrackerFor, type SlotHandle, type SlotRect } from '../vt/slotTracker';

export interface FloatBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** True when a slot rectangle intersects a floating overlay's bounding box. */
export function rectsIntersect(slot: ViewRect, float: FloatBounds): boolean {
  return slot.x < float.right && slot.x + slot.width > float.left && slot.y < float.bottom && slot.y + slot.height > float.top;
}

function sameViewRect(a: ViewRect | null, b: ViewRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isFloatVisible(el: HTMLElement): boolean {
  if (!el.isConnected || el.hasAttribute('hidden')) return false;
  const view = el.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    const style = view.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

/** Measures all currently visible `[data-float]` elements in `doc`. */
export function visibleFloatRects(doc: Document): FloatBounds[] {
  const out: FloatBounds[] = [];
  const nodes = doc.querySelectorAll<HTMLElement>('[data-float]');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i]!;
    if (!isFloatVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
  }
  return out;
}

function nodeContainsFloat(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  return el.hasAttribute('data-float') || el.querySelector('[data-float]') !== null;
}

export interface NativeSlotOptions {
  /** Called at most once per animation frame with the viewport CSS rect, or
   * `null` when hidden, collapsed, not yet created, or occluded by `[data-float]`. */
  place(rect: ViewRect | null): void;
  /** True once the underlying native view exists in the main process. */
  ready?: boolean;
  /** Logical visibility (false when pane is kept hidden in the background). */
  visible?: boolean;
}

export interface NativeSlotHandle {
  setReady(ready: boolean): void;
  setVisible(visible: boolean): void;
  nudge(): void;
  dispose(): void;
}

interface TrackedSlot {
  readonly key: string;
  readonly el: HTMLElement;
  readonly place: (rect: ViewRect | null) => void;
  ready: boolean;
  visible: boolean;
  lastPlaced: ViewRect | null;
  hasPlaced: boolean;
  slotHandle: SlotHandle;
}

/** Coordinates rAF-batched native view placement and `[data-float]` occlusion
 * for a single Document / Window. */
export class NativeViewCoordinator {
  private readonly slots = new Map<string, TrackedSlot>();
  private readonly trackedFloats = new Set<HTMLElement>();
  private readonly win: (Window & typeof globalThis) | undefined;
  private bodyMo?: MutationObserver;
  private floatAttrMo?: MutationObserver;
  private floatRo?: ResizeObserver;
  private offFrame?: () => void;
  private raf?: number;
  private observingFloats = false;
  private disposed = false;

  constructor(readonly doc: Document) {
    this.win = (doc.defaultView as (Window & typeof globalThis) | null) ?? (typeof window !== 'undefined' ? window : undefined);
  }

  private scheduleRaf(cb: FrameRequestCallback): number {
    if (this.win && typeof this.win.requestAnimationFrame === 'function') return this.win.requestAnimationFrame(cb);
    return requestAnimationFrame(cb);
  }

  private cancelRaf(id: number): void {
    if (this.win && typeof this.win.cancelAnimationFrame === 'function') this.win.cancelAnimationFrame(id);
    else cancelAnimationFrame(id);
  }

  private dpr(): number {
    return this.win?.devicePixelRatio || 1;
  }

  private startObserving(): void {
    if (this.observingFloats || this.disposed) return;
    this.observingFloats = true;

    const tracker = slotTrackerFor(this.doc);
    this.offFrame = tracker.onFrame((changed) => {
      if (changed && this.slots.size > 0) this.flushNow();
    });

    if (typeof ResizeObserver !== 'undefined') {
      this.floatRo = new ResizeObserver(() => this.scheduleFlush());
    }
    if (typeof MutationObserver !== 'undefined') {
      this.floatAttrMo = new MutationObserver(() => this.scheduleFlush());
      this.bodyMo = new MutationObserver((records) => {
        let relevant = false;
        for (const rec of records) {
          if (rec.type === 'attributes') {
            relevant = true;
            break;
          }
          for (let i = 0; i < rec.addedNodes.length; i++) {
            if (nodeContainsFloat(rec.addedNodes[i]!)) {
              relevant = true;
              break;
            }
          }
          if (relevant) break;
          for (let i = 0; i < rec.removedNodes.length; i++) {
            const n = rec.removedNodes[i]!;
            if (nodeContainsFloat(n) || (n.nodeType === 1 && this.trackedFloats.has(n as HTMLElement))) {
              relevant = true;
              break;
            }
          }
          if (relevant) break;
        }
        if (relevant) {
          this.refreshFloatObservers();
          this.scheduleFlush();
        }
      });
      const root = this.doc.body ?? this.doc.documentElement;
      if (root) {
        this.bodyMo.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-float'],
        });
      }
      this.refreshFloatObservers();
    }
  }

  private stopObserving(): void {
    if (!this.observingFloats) return;
    this.observingFloats = false;
    this.offFrame?.();
    this.offFrame = undefined;
    this.bodyMo?.disconnect();
    this.bodyMo = undefined;
    this.floatAttrMo?.disconnect();
    this.floatAttrMo = undefined;
    this.floatRo?.disconnect();
    this.floatRo = undefined;
    this.trackedFloats.clear();
  }

  private refreshFloatObservers(): void {
    if (!this.observingFloats) return;
    const current = new Set<HTMLElement>(this.doc.querySelectorAll<HTMLElement>('[data-float]'));
    let changed = false;
    for (const el of this.trackedFloats) {
      if (!current.has(el)) {
        this.trackedFloats.delete(el);
        this.floatRo?.unobserve(el);
        changed = true;
      }
    }
    for (const el of current) {
      if (!this.trackedFloats.has(el)) {
        this.trackedFloats.add(el);
        this.floatRo?.observe(el);
        changed = true;
      }
    }
    if (changed && this.floatAttrMo) {
      this.floatAttrMo.disconnect();
      for (const el of this.trackedFloats) {
        this.floatAttrMo.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
      }
    }
  }

  register(key: string, el: HTMLElement, opts: NativeSlotOptions): NativeSlotHandle {
    const prev = this.slots.get(key);
    if (prev) this.removeEntry(prev, false);

    if (this.slots.size === 0) this.startObserving();

    const tracker = slotTrackerFor(this.doc);
    const entry: TrackedSlot = {
      key,
      el,
      place: opts.place,
      ready: opts.ready ?? false,
      visible: opts.visible ?? true,
      lastPlaced: null,
      hasPlaced: false,
      slotHandle: null as unknown as SlotHandle,
    };

    entry.slotHandle = tracker.register(`native:${key}`, el, {
      visible: entry.visible,
      onChange: (_rect: SlotRect | null) => {
        if (this.slots.get(key) === entry) this.scheduleFlush();
      },
    });

    this.slots.set(key, entry);
    this.refreshFloatObservers();
    this.scheduleFlush();

    return {
      setReady: (ready: boolean) => {
        if (entry.ready === ready) return;
        entry.ready = ready;
        this.scheduleFlush();
      },
      setVisible: (visible: boolean) => {
        if (entry.visible === visible) return;
        entry.visible = visible;
        entry.slotHandle.setVisible(visible);
        this.scheduleFlush();
      },
      nudge: () => {
        if (this.slots.get(key) !== entry) return;
        entry.slotHandle.nudge();
        this.scheduleFlush();
      },
      dispose: () => {
        if (this.slots.get(key) !== entry) return;
        this.removeEntry(entry, true);
      },
    };
  }

  private removeEntry(entry: TrackedSlot, hideIfShown: boolean): void {
    this.slots.delete(entry.key);
    entry.slotHandle.dispose();
    if (hideIfShown && entry.lastPlaced !== null) {
      entry.lastPlaced = null;
      entry.hasPlaced = true;
      entry.place(null);
    }
    if (this.slots.size === 0) {
      this.stopObserving();
      if (this.raf !== undefined) {
        this.cancelRaf(this.raf);
        this.raf = undefined;
      }
    }
  }

  scheduleFlush(): void {
    if (this.disposed || this.raf !== undefined || this.slots.size === 0) return;
    this.raf = this.scheduleRaf(() => {
      this.raf = undefined;
      this.flushNow();
    });
  }

  /** Performs one batched DOM measurement of all active `[data-float]` overlays
   * and native view slots, then calls `place(rect | null)` only for slots whose
   * effective placement changed. */
  flushNow(): void {
    if (this.disposed) return;
    if (this.raf !== undefined) {
      this.cancelRaf(this.raf);
      this.raf = undefined;
    }
    if (this.slots.size === 0) return;

    this.refreshFloatObservers();

    // Phase 1: batched DOM reads (floats + slots).
    const floats = visibleFloatRects(this.doc);
    const dpr = this.dpr();
    const updates: Array<{ entry: TrackedSlot; next: ViewRect | null }> = [];

    for (const entry of this.slots.values()) {
      let next: ViewRect | null = null;
      if (entry.ready && entry.visible && !entry.el.closest('[hidden], .pane.kept')) {
        const m = measureElementRect(entry.el, dpr);
        if (m) {
          const candidate: ViewRect = { x: m.left, y: m.top, width: m.width, height: m.height };
          const occluded = floats.some((f) => rectsIntersect(candidate, f));
          if (!occluded) next = candidate;
        }
      }
      if (!sameViewRect(entry.lastPlaced, next) || (!entry.hasPlaced && next !== null)) {
        updates.push({ entry, next });
      }
    }

    // Phase 2: commit placement updates.
    for (const { entry, next } of updates) {
      entry.lastPlaced = next;
      entry.hasPlaced = true;
      entry.place(next);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.raf !== undefined) {
      this.cancelRaf(this.raf);
      this.raf = undefined;
    }
    this.stopObserving();
    for (const entry of [...this.slots.values()]) {
      entry.slotHandle.dispose();
    }
    this.slots.clear();
  }
}

const coordinators = new WeakMap<Document, NativeViewCoordinator>();

/** Returns the per-Document NativeViewCoordinator, creating it lazily. */
export function nativeViewsFor(doc: Document = document): NativeViewCoordinator {
  let c = coordinators.get(doc);
  if (!c) {
    c = new NativeViewCoordinator(doc);
    coordinators.set(doc, c);
  }
  return c;
}

/** Schedules a rAF placement pass on `doc`'s NativeViewCoordinator if active. */
export function nudgeNativeViews(doc: Document = document): void {
  coordinators.get(doc)?.scheduleFlush();
}

/** Flushes pending native view placements synchronously (primarily for tests). */
export function flushNativeViews(doc: Document = document): void {
  coordinators.get(doc)?.flushNow();
}

/** Disposes and clears the coordinator for `doc` (tests / window teardown). */
export function resetNativeViews(doc: Document = document): void {
  const c = coordinators.get(doc);
  if (c) {
    c.dispose();
    coordinators.delete(doc);
  }
}
