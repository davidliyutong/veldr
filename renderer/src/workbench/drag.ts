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
  | { kind: 'dragging'; at: PointerEvent; ghost: HTMLDivElement; marker: HTMLDivElement; capture?: Element; target?: T; frame?: number }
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
    owner?.document.body.classList.add(DragClass.Dragging);
    owner?.document.body.append(marker, ghost);
    let captured;
    try {
      capture?.setPointerCapture(ev.pointerId);
      captured = capture;
    } catch {
      // Synthetic events can decline capture.
    }
    state = transition<T>(state, { kind: 'dragging', at, ghost, marker, capture: captured });
    ops.begin?.();
  }

  function update(e: PointerEvent, scroll = false) {
    if (state.kind !== 'dragging') return;
    const drag = state;
    drag.at = e;
    const { ghost, marker } = drag;
    const { clientX: x, clientY: y, screenX, screenY } = e;
    const list = scrollerAt(x, y);
    if (scroll && !list) return;
    if (scroll && list) {
      const { by } = list;
      if (list.axis === 'y') list.el.scrollTop += by;
      else list.el.scrollLeft += by;
    }
    const target = ops.find(x, y, { screenX, screenY });
    if (state !== drag) return;
    drag.target = target;
    ghost.style.transform = `translate(${x + 12}px, ${y + 8}px)`;
    const m = target !== undefined ? ops.marker(target) : undefined;
    marker.hidden = !m;
    if (m) {
      const { left, top, width, height } = m.box;
      Object.assign(marker.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
      marker.dataset.zone = m.zone;
    }
    if (ops.ghost) {
      const g = ops.ghost(target);
      ghost.textContent = g.label;
      ghost.classList.toggle('detach', !!g.detach);
    }
    const hint = target !== undefined && ops.describe?.(target);
    if (hint) showDropHint(hint, x + 12, y + 12 + ghost.offsetHeight, { at: true });
    else hideDropHint();
    if (list && drag.frame === undefined)
      drag.frame = owner.requestAnimationFrame(() => {
        drag.frame = undefined;
        inWindow(owner, () => update(drag.at, true));
      });
  }

  function end(commit: boolean) {
    const prior = state;
    state = transition<T>(prior, { kind: 'ended' });
    listeners.abort();
    if (prior.kind !== 'dragging') return;
    if (prior.frame !== undefined) owner.cancelAnimationFrame(prior.frame);
    try {
      prior.capture?.releasePointerCapture(ev.pointerId);
    } catch {
      // Already released.
    }
    const target = commit ? prior.target : undefined;
    ops.end?.(target);
    hideDropHint();
    prior.ghost.remove();
    prior.marker.remove();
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
      if (state.kind === 'pressed' && dragBegins(ev, e)) begin(e);
      update(e);
    },
    { signal },
  );
  owner.addEventListener('pointerup', (e) => e.pointerId === ev.pointerId && end(true), { signal });
  owner.addEventListener('pointercancel', () => end(false), { signal });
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
