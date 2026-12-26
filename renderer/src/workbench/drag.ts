import { commandWindow, inWindow, isDomElement } from '@workspace/ui/window';
// Measure the threshold on screen. The macOS menu bar can move the page
// under a stationary pointer. Drop targets use viewport coordinates.
import type { DropZone } from '../core/layout';
import { DragClass } from '@workspace/ui/dragClass';
import { errorText } from '../lib/api';
import { useStore } from '../state/store';
import { hideDropHint, showDropHint } from '@workspace/ui/DropTarget';

export { DragClass };

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DragOps<T> {
  /** Text of the ghost that follows the pointer. */
  label: string;
  /** Optional dynamic ghost text and detach badge styling for the current target. */
  ghost?(target: T | undefined): { label: string; detach?: boolean };
  /** What a drop at this point would do; undefined when nothing. */
  find(x: number, y: number, screen?: { screenX: number; screenY: number }): T | undefined;
  /** Where the marker goes and its data-zone (styling) for a target, or undefined for no in-window marker. */
  marker(target: T): { box: Box; zone: string } | undefined;
  /** What releasing on a target does, in a line under the ghost; none for
   * what the marker says alone (a slot between tabs). */
  describe?(target: T): string | undefined;
  drop(target: T): Promise<unknown>;
  /** Toast text for a failed drop (default: the error). */
  failed?(error: string): string;
  /** Called once the pointer moved far enough for a drag to begin. */
  begin?(): void;
  /** Called once a drag that began ends, with its committed target, if any. */
  end?(target: T | undefined): void;
}

/** The pointer position a drag starts from. */
export interface DragStart {
  clientX: number;
  clientY: number;
  screenX: number;
  screenY: number;
  pointerId: number;
  currentTarget?: EventTarget | null;
}

/** Pixels the pointer must move on the screen before a drag begins. */
const DRAG_THRESHOLD = 6;

/** Whether the pointer moved far enough from where it was pressed. */
function dragBegins(start: { screenX: number; screenY: number }, now: { screenX: number; screenY: number }): boolean {
  return Math.hypot(now.screenX - start.screenX, now.screenY - start.screenY) >= DRAG_THRESHOLD;
}

type Axis = 'x' | 'y';

/** Lists a drag scrolls when the pointer is held near their ends, and the
 * way each scrolls: the sidebar's up and down, the tab bar's strip
 * sideways. */
const SCROLLERS: ReadonlyArray<{ selector: string; axis: Axis }> = [
  { selector: '.sidebar-scroll', axis: 'y' },
  { selector: '.tabbar > .tabbar-tabs', axis: 'x' },
];
/** How near an end (pixels) the pointer scrolls a list. */
const EDGE = 32;
/** The most a list scrolls per step (every 16 ms). */
const EDGE_STEP = 18;

/** How far a list in rect scrolls along axis per step for a pointer at
 * x, y: back (negative) near its start (top, left), on near its end,
 * faster nearer the end (and just beyond it); 0 elsewhere or beside the
 * list. */
export function edgeScroll(
  rect: { left: number; right: number; top: number; bottom: number },
  x: number,
  y: number,
  axis: Axis = 'y',
): number {
  const [at, across, start, end, lo, hi] =
    axis === 'y' ? [y, x, rect.top, rect.bottom, rect.left, rect.right] : [x, y, rect.left, rect.right, rect.top, rect.bottom];
  if (across < lo || across > hi || at < start - EDGE || at > end + EDGE) return 0;
  const step = (d: number) => Math.ceil(Math.min(1, (EDGE - d) / EDGE) * EDGE_STEP);
  if (at < start + EDGE) return -step(Math.max(0, at - start));
  if (at > end - EDGE) return step(Math.max(0, end - at));
  return 0;
}

/** The list the pointer at x, y is held near an end of, and its axis. */
function scrollerAt(x: number, y: number) {
  for (const { selector, axis } of SCROLLERS)
    for (const el of commandWindow()?.document.querySelectorAll<HTMLElement>(selector)) {
      const by = edgeScroll(el.getBoundingClientRect(), x, y, axis);
      if (by) return { el, axis, by };
    }
}

/** The element under (x, y), looking past the fixed body::after cursor
 * shield active during a pointer drag. */
export function elementAtPoint(x: number, y: number, doc: Document | undefined = commandWindow()?.document): Element | null {
  if (!doc) return null;
  const hit = doc.elementFromPoint?.(x, y) ?? null;
  if (hit && hit !== doc.body) return hit;
  if (typeof doc.elementsFromPoint === 'function') {
    const stack = doc.elementsFromPoint(x, y);
    for (let i = 0; i < stack.length; i++) {
      const el = stack[i]!;
      if (el !== doc.body && el !== doc.documentElement) return el;
    }
  }
  return hit;
}

/** Whether a viewport point lies outside the browser/app window bounds,
 * signalling a tear-off drag into a standalone window. */
export function isOutsideWindow(x: number, y: number): boolean {
  return x < 0 || y < 0 || x > commandWindow().innerWidth || y > commandWindow().innerHeight;
}

/** The half of a pane a drop on an edge would fill. */
export function edgeBox(r: Box, zone: Exclude<DropZone, 'center'>): Box {
  switch (zone) {
    case 'left':
      return { left: r.left, top: r.top, width: r.width / 2, height: r.height };
    case 'right':
      return { left: r.left + r.width / 2, top: r.top, width: r.width / 2, height: r.height };
    case 'top':
      return { left: r.left, top: r.top, width: r.width, height: r.height / 2 };
    case 'bottom':
      return { left: r.left, top: r.top + r.height / 2, width: r.width, height: r.height / 2 };
  }
}

type Drag<T> =
  | { kind: 'pressed' }
  | {
      kind: 'dragging';
      at: PointerEvent;
      ghost: HTMLDivElement;
      marker: HTMLDivElement;
      capture?: Element;
      target?: T;
      frame?: number;
      pending?: PointerEvent;
      scrollPending: boolean;
      ghostText: string;
      ghostDetach: boolean;
      ghostHeight: number;
      ghostMeasured: boolean;
      markerBox?: Box;
      markerZone?: string;
      markerAnim?: Animation;
    }
  | { kind: 'ended' };

function transition<T>(state: Drag<T>, next: Exclude<Drag<T>, { kind: 'pressed' }>): Drag<T> {
  return state.kind === 'pressed' || next.kind === 'ended' ? next : state;
}

export function trackDrag<T>(ev: DragStart, ops: DragOps<T>) {
  let state: Drag<T> = { kind: 'pressed' };
  const capture = isDomElement(ev.currentTarget) ? ev.currentTarget : undefined;
  const owner = capture?.ownerDocument.defaultView ?? commandWindow();
  const listeners = new AbortController();

  function begin(at: PointerEvent) {
    const ghost = owner?.document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = ops.label;
    const marker = owner?.document.createElement('div');
    marker.className = 'drop-marker';
    marker.hidden = true;
    owner?.document.body.classList.add(DragClass.Dragging);
    owner?.document.body.append(marker, ghost);
    let captured;
    try {
      capture?.setPointerCapture(ev.pointerId);
      captured = capture;
    } catch {
      // Synthetic events can decline capture.
    }
    state = transition<T>(state, {
      kind: 'dragging',
      at,
      ghost,
      marker,
      capture: captured,
      scrollPending: false,
      ghostText: ops.label,
      ghostDetach: false,
      ghostHeight: 0,
      ghostMeasured: false,
    });
    ops.begin?.();
  }

  function scheduleFrame(drag: Extract<Drag<T>, { kind: 'dragging' }>) {
    if (drag.frame !== undefined) return;
    drag.frame = owner.requestAnimationFrame(() => {
      drag.frame = undefined;
      if (state !== drag) return;
      const next = drag.pending;
      const scrolling = drag.scrollPending;
      drag.pending = undefined;
      drag.scrollPending = false;
      if (next) inWindow(owner, () => update(next, scrolling, true));
      else if (scrolling) inWindow(owner, () => update(drag.at, true, false));
    });
  }

  function update(e: PointerEvent, scroll = false, hasMove = true) {
    if (state.kind !== 'dragging') return;
    const drag = state;
    drag.at = e;
    const { ghost, marker } = drag;
    const { clientX: x, clientY: y, screenX, screenY } = e;
    const list = scrollerAt(x, y);
    if (scroll && !list) {
      if (!hasMove) return;
    } else if (scroll && list) {
      const { by } = list;
      if (list.axis === 'y') list.el.scrollTop += by;
      else list.el.scrollLeft += by;
    }
    const target = ops.find(x, y, { screenX, screenY });
    if (state !== drag) return;
    drag.target = target;
    ghost.style.transform = `translate(${x + 12}px, ${y + 8}px)`;
    const m = target !== undefined ? ops.marker(target) : undefined;
    if (!m) {
      if (!marker.hidden) {
        marker.hidden = true;
        drag.markerBox = undefined;
        drag.markerZone = undefined;
        drag.markerAnim?.cancel();
        drag.markerAnim = undefined;
      }
    } else {
      const { left, top, width, height } = m.box;
      if (drag.markerZone !== m.zone) {
        marker.dataset.zone = m.zone;
        drag.markerZone = m.zone;
      }
      const prev = drag.markerBox;
      const boxChanged = !prev || prev.left !== left || prev.top !== top || prev.width !== width || prev.height !== height;
      if (boxChanged) {
        marker.style.width = `${width}px`;
        marker.style.height = `${height}px`;
        marker.style.transform = `translate3d(${left}px, ${top}px, 0)`;
        if (marker.hidden) marker.hidden = false;
        else if (
          prev &&
          width > 0 &&
          height > 0 &&
          prev.width > 0 &&
          prev.height > 0 &&
          owner.document.documentElement.dataset.motion !== 'reduced' &&
          typeof marker.animate === 'function'
        ) {
          drag.markerAnim?.cancel();
          drag.markerAnim = marker.animate(
            [
              { transform: `translate3d(${prev.left}px, ${prev.top}px, 0) scale(${prev.width / width}, ${prev.height / height})` },
              { transform: `translate3d(${left}px, ${top}px, 0) scale(1, 1)` },
            ],
            { duration: 80, easing: 'ease-out' },
          );
        }
        drag.markerBox = { left, top, width, height };
      }
    }
    if (ops.ghost) {
      const g = ops.ghost(target);
      const detach = !!g.detach;
      if (g.label !== drag.ghostText) {
        ghost.textContent = g.label;
        drag.ghostText = g.label;
        drag.ghostMeasured = false;
      }
      if (detach !== drag.ghostDetach) {
        ghost.classList.toggle('detach', detach);
        drag.ghostDetach = detach;
        drag.ghostMeasured = false;
      }
    }
    const hint = target !== undefined && ops.describe?.(target);
    if (hint) {
      if (!drag.ghostMeasured) {
        drag.ghostHeight = ghost.offsetHeight;
        drag.ghostMeasured = true;
      }
      showDropHint(hint, x + 12, y + 12 + drag.ghostHeight, { at: true });
    } else hideDropHint();
    if (list) {
      drag.scrollPending = true;
      scheduleFrame(drag);
    }
  }

  function end(commit: boolean) {
    const prior = state;
    if (prior.kind === 'dragging') {
      if (prior.frame !== undefined) {
        owner.cancelAnimationFrame(prior.frame);
        prior.frame = undefined;
      }
      prior.scrollPending = false;
      const pending = prior.pending;
      prior.pending = undefined;
      if (commit && pending) inWindow(owner, () => update(pending));
    }
    const settled = state;
    state = transition<T>(settled, { kind: 'ended' });
    listeners.abort();
    if (settled.kind !== 'dragging') return;
    if (settled.frame !== undefined) owner.cancelAnimationFrame(settled.frame);
    settled.markerAnim?.cancel();
    try {
      settled.capture?.releasePointerCapture(ev.pointerId);
    } catch {
      // Already released.
    }
    const target = commit ? settled.target : undefined;
    ops.end?.(target);
    hideDropHint();
    settled.ghost.remove();
    settled.marker.remove();
    owner?.document.body.classList.remove(DragClass.Dragging);
    owner.addEventListener('click', swallow, true);
    setTimeout(() => owner.removeEventListener('click', swallow, true), 0);
    if (target !== undefined)
      ops.drop(target).catch((e) => {
        const error = errorText(e);
        useStore.getState().toast(ops.failed ? ops.failed(error) : error, undefined, undefined, 'error');
      });
  }
  const swallow = (e: Event) => {
    e.stopPropagation();
    e.preventDefault();
  };
  const { signal } = listeners;
  owner.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerId !== ev.pointerId) return;
      if (state.kind === 'pressed') {
        if (!dragBegins(ev, e)) return;
        begin(e);
        update(e);
        return;
      }
      if (state.kind !== 'dragging') return;
      state.pending = e;
      scheduleFrame(state);
    },
    { signal },
  );
  owner.addEventListener('pointerup', (e) => e.pointerId === ev.pointerId && end(true), { signal });
  owner.addEventListener('pointercancel', (e) => e.pointerId === ev.pointerId && end(false), { signal });
  owner.addEventListener('blur', () => end(false), { signal });
  owner.addEventListener('pagehide', () => end(false), { signal });
  owner.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape') return;
      swallow(e);
      end(false);
    },
    { capture: true, signal },
  );
}
