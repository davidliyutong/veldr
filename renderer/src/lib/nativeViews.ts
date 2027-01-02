import { commandWindow, isHtmlElement } from '@workspace/ui/window';
// Window-scoped rAF placement & [data-float] occlusion coordinator for native
// Electron WebContentsView surfaces (Browser tabs and isolated-origin VS Code
// panes). Builds on SlotTracker's frame-sync model so every native view calls
// `place(viewId, rect | null)` at most once per animation frame and hides
// whenever a blocking floating layer (`[data-float]`) intersects its slot.
// A float at the window's edge that only tells something and goes by itself
// (`data-float="edge"`: a toast) does not hide a view: the view gives way to
// it, keeping the larger part of its slot beside the float, and so stays
// loaded and on screen for as long as the float shows.

import { useLayoutEffect, useRef } from 'react';
import { publishNativeRects } from '@workspace/ui/nativeHints';
import { registeredFloats, watchFloats } from '@workspace/ui/overlay';
import type { ViewRect } from '../host';
import { measureElementRect, slotTrackerFor, type SlotHandle } from '@workspace/terminal/vt/slotTracker';

export interface FloatBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  /** A `data-float="edge"` float: a native view gives way instead of hiding. */
  readonly edge?: boolean;
}

/** The value of `data-float` of a float native views give way to. */
export const EDGE_FLOAT = 'edge';

/** A view keeps at least this share of its slot beside an edge float; a
 * float that leaves less hides it, as any other float does. */
export const EDGE_FLOAT_MIN_SHARE = 0.5;

/** True when a slot rectangle intersects a floating overlay's bounding box. */
export function rectsIntersect(slot: ViewRect, float: FloatBounds): boolean {
  return slot.x < float.right && slot.x + slot.width > float.left && slot.y < float.bottom && slot.y + slot.height > float.top;
}

/** The part of a slot a native view keeps beside an edge float over it: the
 * largest of what is above, below, left and right of the float; the slot
 * itself when the float is not over it, null when less than
 * EDGE_FLOAT_MIN_SHARE of the slot is left. */
export function besideFloat(slot: ViewRect, float: FloatBounds): ViewRect | null {
  if (!rectsIntersect(slot, float)) return slot;
  const right = slot.x + slot.width;
  const bottom = slot.y + slot.height;
  const parts: ViewRect[] = [
    { x: slot.x, y: slot.y, width: slot.width, height: float.top - slot.y },
    { x: slot.x, y: float.bottom, width: slot.width, height: bottom - float.bottom },
    { x: slot.x, y: slot.y, width: float.left - slot.x, height: slot.height },
    { x: float.right, y: slot.y, width: right - float.right, height: slot.height },
  ];
  let best: ViewRect | null = null;
  for (const part of parts) {
    if (part.width <= 0 || part.height <= 0) continue;
    if (!best || part.width * part.height > best.width * best.height) best = part;
  }
  if (!best || best.width * best.height < slot.width * slot.height * EDGE_FLOAT_MIN_SHARE) return null;
  return best;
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

function isBlockingOrEdgeFloat(node: Node): node is HTMLElement {
  return isHtmlElement(node) && node.hasAttribute('data-float') && node.dataset.float !== 'hint';
}

/** Collects active non-hint floats in `doc`: registered floats from the window's
 * overlay/float registry plus direct `document.body` children carrying
 * `[data-float]` (safety net for third-party body portals and direct-DOM tests). */
function collectFloats(doc: Document, win?: Window): Set<HTMLElement> {
  const out = new Set<HTMLElement>();
  const owner = win ?? (doc.defaultView as Window | null) ?? undefined;
  for (const el of registeredFloats(owner)) {
    if (el.ownerDocument === doc && el.isConnected && el.dataset.float !== 'hint') out.add(el);
  }
  const body = doc.body;
  if (body) {
    const children = body.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      if (isBlockingOrEdgeFloat(child)) out.add(child);
    }
  }
  return out;
}

function measureFloats(nodes: Iterable<HTMLElement>): FloatBounds[] {
  const out: FloatBounds[] = [];
  for (const el of nodes) {
    if (el.dataset.float === 'hint' || !isFloatVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      const edge = el.getAttribute('data-float') === EDGE_FLOAT;
      out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, ...(edge ? { edge } : {}) });
    }
  }
  return out;
}

/** Measures all currently visible blocking/edge `[data-float]` elements in `doc`. */
export function visibleFloatRects(doc: Document): FloatBounds[] {
  return measureFloats(collectFloats(doc));
}

type Place = (rect: ViewRect | null) => void;

interface TrackedSlot {
  readonly key: string;
  readonly el: HTMLElement;
  readonly place: Place;
  lastPlaced: ViewRect | null;
  readonly slotHandle: SlotHandle;
}

interface PendingHide {
  readonly place: Place;
  readonly lastPlaced: ViewRect;
}

/** Coordinates rAF-batched native view placement and `[data-float]` occlusion
 * for a single Document / Window. */
export class NativeViewCoordinator {
  private readonly slots = new Map<string, TrackedSlot>();
  /** Views removed during the current React commit whose hide (`place(null)`)
   * is coalesced into a pre-paint microtask so incoming views in the same tab
   * switch are placed BEFORE outgoing views hide (eliminating empty-frame gaps). */
  private readonly pendingHides = new Map<string, PendingHide>();
  private readonly trackedFloats = new Set<HTMLElement>();
  private readonly win: (Window & typeof globalThis) | undefined;
  private bodyChildMo?: MutationObserver;
  private floatAttrMo?: MutationObserver;
  private floatRo?: ResizeObserver;
  private offFloats?: () => void;
  private offFrame?: () => void;
  private raf?: number;
  private microScheduled = false;
  private observingFloats = false;
  private disposed = false;

  constructor(readonly doc: Document) {
    this.win =
      (doc.defaultView as (Window & typeof globalThis) | null) ?? (typeof commandWindow() !== 'undefined' ? commandWindow() : undefined);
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

    this.offFloats = watchFloats(this.win, () => {
      this.refreshFloatObservers();
      this.scheduleFlush();
    });

    if (typeof ResizeObserver !== 'undefined') {
      this.floatRo = new ResizeObserver(() => this.scheduleFlush());
    }
    if (typeof MutationObserver !== 'undefined') {
      this.floatAttrMo = new MutationObserver(() => this.scheduleFlush());
      // Shallow safety net on direct body children only (zero subtree cost):
      // catches third-party body portals and direct-DOM tests without observing #root.
      this.bodyChildMo = new MutationObserver((records) => {
        let relevant = false;
        for (const rec of records) {
          for (let i = 0; i < rec.addedNodes.length; i++) {
            if (isBlockingOrEdgeFloat(rec.addedNodes[i]!)) {
              relevant = true;
              break;
            }
          }
          if (relevant) break;
          for (let i = 0; i < rec.removedNodes.length; i++) {
            const n = rec.removedNodes[i]!;
            if (isBlockingOrEdgeFloat(n) || (isHtmlElement(n) && this.trackedFloats.has(n))) {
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
      if (this.doc.body) {
        this.bodyChildMo.observe(this.doc.body, { childList: true, subtree: false });
      }
    }
    this.refreshFloatObservers();
  }

  private stopObserving(): void {
    if (!this.observingFloats) return;
    this.observingFloats = false;
    this.offFrame?.();
    this.offFrame = undefined;
    this.offFloats?.();
    this.offFloats = undefined;
    this.bodyChildMo?.disconnect();
    this.bodyChildMo = undefined;
    this.floatAttrMo?.disconnect();
    this.floatAttrMo = undefined;
    this.floatRo?.disconnect();
    this.floatRo = undefined;
    this.trackedFloats.clear();
  }

  private refreshFloatObservers(current = collectFloats(this.doc, this.win)): Set<HTMLElement> {
    if (!this.observingFloats) return current;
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
        this.floatAttrMo.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden', 'data-float'] });
      }
    }
    return current;
  }

  register(key: string, el: HTMLElement, place: Place) {
    const pending = this.pendingHides.get(key);
    this.pendingHides.delete(key);
    const prev = this.slots.get(key);
    // Capture any active placement before removing `prev` so re-registering the
    // same view key (even with a fresh `place` closure from React) still hides
    // the native view if the next flush resolves to `null` (occluded / hidden / 0x0).
    const prevPlaced = prev?.lastPlaced ?? pending?.lastPlaced ?? null;
    if (prev) this.removeEntry(prev, false);

    if (this.slots.size === 0) this.startObserving();

    // SlotTracker reports a single frame after all its measurements.
    // Initial placement runs in the microtask below, before the first frame.
    const slotHandle = slotTrackerFor(this.doc).register(`native:${key}`, el, { onChange() {} });
    const entry: TrackedSlot = { key, el, place, lastPlaced: prevPlaced, slotHandle };
    this.slots.set(key, entry);
    this.refreshFloatObservers();
    this.scheduleMicroFlush();

    return {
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
      const prevPlaced = entry.lastPlaced;
      entry.lastPlaced = null;
      this.pendingHides.set(entry.key, { place: entry.place, lastPlaced: prevPlaced });
      this.scheduleMicroFlush();
    }
    if (this.slots.size === 0) {
      this.stopObserving();
      if (this.raf !== undefined) {
        this.cancelRaf(this.raf);
        this.raf = undefined;
      }
    }
  }

  private scheduleMicroFlush(): void {
    if (this.disposed || this.microScheduled) return;
    if (this.slots.size === 0 && this.pendingHides.size === 0) return;
    this.microScheduled = true;
    queueMicrotask(() => {
      this.microScheduled = false;
      if (!this.disposed) this.flushNow();
    });
  }

  scheduleFlush(): void {
    if (this.disposed || this.raf !== undefined || (this.slots.size === 0 && this.pendingHides.size === 0)) return;
    this.raf = this.scheduleRaf(() => {
      this.raf = undefined;
      this.flushNow();
    });
  }

  /** Performs one batched DOM measurement of all active `[data-float]` overlays
   * and native view slots, then commits shows/moves BEFORE hides so tab switches
   * between native views never expose a blank frame. */
  flushNow(): void {
    if (this.disposed) return;
    if (this.raf !== undefined) {
      this.cancelRaf(this.raf);
      this.raf = undefined;
    }
    if (this.slots.size === 0 && this.pendingHides.size === 0) return;

    const shows: Array<{ entry: TrackedSlot; next: ViewRect }> = [];
    const hides: Array<{ entry: TrackedSlot }> = [];

    if (this.slots.size > 0) {
      const currentFloats = this.refreshFloatObservers();

      // Phase 1: batched DOM reads (floats + slots).
      const floats = measureFloats(currentFloats);
      const dpr = this.dpr();

      for (const entry of this.slots.values()) {
        let next: ViewRect | null = null;
        if (!entry.el.closest('[hidden], .pane.kept')) {
          const m = measureElementRect(entry.el, dpr);
          if (m) {
            const slot: ViewRect = { x: m.left, y: m.top, width: m.width, height: m.height };
            const occluded = floats.some((f) => !f.edge && rectsIntersect(slot, f));
            if (!occluded) {
              // The view gives way to each edge float over it in turn.
              next = slot;
              for (const f of floats) {
                if (!f.edge || !next) continue;
                next = besideFloat(next, f);
              }
            }
          }
        }
        if (!sameViewRect(entry.lastPlaced, next)) {
          if (next !== null) shows.push({ entry, next });
          else hides.push({ entry });
        }
      }
    }

    // Phase 2: commit shows/moves FIRST, then hides, then unmounted pending hides.
    for (const { entry, next } of shows) {
      if (this.slots.get(entry.key) !== entry) continue;
      entry.lastPlaced = next;
      entry.place(next);
    }
    for (const { entry } of hides) {
      if (this.slots.get(entry.key) !== entry) continue;
      entry.lastPlaced = null;
      entry.place(null);
    }
    const changed = shows.length || hides.length || this.pendingHides.size;
    if (this.pendingHides.size > 0) {
      for (const [key, pending] of [...this.pendingHides]) {
        if (this.pendingHides.get(key) !== pending) continue;
        this.pendingHides.delete(key);
        pending.place(null);
      }
    }
    if (changed) {
      const views: ViewRect[] = [];
      for (const { lastPlaced } of this.slots.values()) if (lastPlaced) views.push(lastPlaced);
      publishNativeRects(this.doc, views);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.microScheduled = false;
    if (this.raf !== undefined) {
      this.cancelRaf(this.raf);
      this.raf = undefined;
    }
    this.stopObserving();
    if (this.pendingHides.size > 0) {
      const toHide = [...this.pendingHides.values()];
      this.pendingHides.clear();
      for (const { place } of toHide) place(null);
    }
    for (const entry of [...this.slots.values()]) {
      entry.slotHandle.dispose();
    }
    this.slots.clear();
    publishNativeRects(this.doc, []);
  }
}

const coordinators = new WeakMap<Document, NativeViewCoordinator>();

/** Returns the per-Document NativeViewCoordinator, creating it lazily. */
export function nativeViewsFor(doc: Document = commandWindow()?.document): NativeViewCoordinator {
  let c = coordinators.get(doc);
  if (!c) {
    c = new NativeViewCoordinator(doc);
    coordinators.set(doc, c);
  }
  return c;
}

// Only a ready view in a mounted slot owns a registration. Losing that
// registration queues a hide behind incoming views. A view first adopted
// without a slot needs an explicit hide because there is no cleanup yet.
interface NativeViewSlot {
  namespace: string;
  frame: string;
  viewId: string;
  port: { place(id: string, rect: ViewRect | null): void };
  // Replacing a slot can keep the same frame id. Track the actual mount.
  shown: object | undefined;
  ready: boolean;
  slotElement(frame: string): HTMLElement | undefined;
}
export function useNativeViewSlot({ namespace, frame, viewId, port, shown, ready, slotElement }: NativeViewSlot) {
  const key = namespace + ':' + viewId;
  const prior = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = prior.current;
    prior.current = undefined;
    if (!ready) return;
    const el = shown && slotElement(frame);
    if (!el) {
      if (previous !== key) port.place(viewId, null);
      return;
    }
    prior.current = key;
    return nativeViewsFor(el.ownerDocument).register(key, el, (rect) => port.place(viewId, rect)).dispose;
  }, [key, frame, viewId, port, shown, ready, slotElement]);
}

/** Schedules a rAF placement pass on `doc`'s NativeViewCoordinator if active. */
export function nudgeNativeViews(doc: Document = commandWindow()?.document): void {
  coordinators.get(doc)?.scheduleFlush();
}

/** Flushes pending native view placements synchronously (primarily for tests). */
export function flushNativeViews(doc: Document = commandWindow()?.document): void {
  coordinators.get(doc)?.flushNow();
}

/** Disposes and clears the coordinator for `doc` (tests / window teardown). */
export function resetNativeViews(doc: Document = commandWindow()?.document): void {
  const c = coordinators.get(doc);
  if (c) {
    c.dispose();
    coordinators.delete(doc);
  }
}
