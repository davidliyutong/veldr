// Pointer dragging shared by panes, tabs and workspaces: a drag begins after
// the pointer moved a few pixels on the screen (so a click stays a click),
// shows a ghost with a label, a marker where the drop would land and, under
// the ghost, the kit's line of what releasing there does (describe;
// ui/DropTarget.tsx, as every drop target says it), and Escape cancels. The distance is measured on the screen, not in the page:
// in macOS full screen the menu bar slides down when the pointer nears the
// top and moves the page under a pointer that stands still. Held near the
// top or bottom edge of the sidebar's list, the pointer scrolls it, so a
// workspace or machine out of view can be reached; near either end of the
// tab bar's strip, it scrolls the strip, so can a tab out of view.

import { DragClass } from './dragClass';
import { errorText } from '../lib/api';
import { useStore } from '../state/store';
import { hideDropHint, showDropHint } from '../ui/DropTarget';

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
  /** Called once a drag that began ends, with whether it drops, before
   * the drop. */
  end?(dropped: boolean): void;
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
export const DRAG_THRESHOLD = 6;

/** Whether the pointer moved far enough from where it was pressed. */
export function dragBegins(start: { screenX: number; screenY: number }, now: { screenX: number; screenY: number }): boolean {
  return Math.hypot(now.screenX - start.screenX, now.screenY - start.screenY) >= DRAG_THRESHOLD;
}

type Axis = 'x' | 'y';

/** Lists a drag scrolls when the pointer is held near their ends, and the
 * way each scrolls: the sidebar's up and down, the tab bar's strip
 * sideways. */
const SCROLLERS: ReadonlyArray<{ selector: string; axis: Axis }> = [
  { selector: '.sidebar-scroll', axis: 'y' },
  { selector: '.tabbar > .tabs', axis: 'x' },
];
/** How near an end (pixels) the pointer scrolls a list. */
export const EDGE = 32;
/** The most a list scrolls per step (every 16 ms). */
export const EDGE_STEP = 18;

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
function scrollerAt(x: number, y: number): { el: HTMLElement; axis: Axis } | undefined {
  for (const { selector, axis } of SCROLLERS)
    for (const el of document.querySelectorAll<HTMLElement>(selector))
      if (edgeScroll(el.getBoundingClientRect(), x, y, axis)) return { el, axis };
  return undefined;
}

export function trackDrag<T>(ev: DragStart, ops: DragOps<T>) {
  let ghost: HTMLDivElement | undefined;
  let marker: HTMLDivElement | undefined;
  let target: T | undefined;
  let at = { x: ev.clientX, y: ev.clientY, screenX: ev.screenX, screenY: ev.screenY };
  let scroller: number | undefined;
  let scrollList: { el: HTMLElement; axis: Axis } | undefined;
  const captureEl = ev.currentTarget instanceof Element ? ev.currentTarget : undefined;
  let captured = false;

  /** Where a drop at the pointer would land, shown by the marker. */
  const update = () => {
    target = ops.find(at.x, at.y, { screenX: at.screenX, screenY: at.screenY });
    const m = target ? ops.marker(target) : undefined;
    marker!.hidden = !m;
    if (m) {
      const { box, zone } = m;
      Object.assign(marker!.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
      marker!.dataset.zone = zone;
    }
    if (ghost && ops.ghost) {
      const g = ops.ghost(target);
      ghost.textContent = g.label;
      ghost.classList.toggle('detach', !!g.detach);
    }
    const said = target && ops.describe?.(target);
    if (said && ghost) showDropHint(said, at.x + 12, at.y + 8 + ghost.offsetHeight + 4, { at: true });
    else hideDropHint();
  };
  const stopScroll = () => {
    if (scroller !== undefined) {
      cancelAnimationFrame(scroller);
      scroller = undefined;
    }
    scrollList = undefined;
  };
  /** Scrolls the list the pointer is held at the edge of, frame by frame,
   * the marker following what comes into view. */
  const autoScroll = () => {
    const list = scrollerAt(at.x, at.y);
    if (!list) {
      stopScroll();
      return;
    }
    scrollList = list;
    if (scroller !== undefined) return;
    const step = () => {
      scroller = undefined;
      const target = scrollList;
      const by = ghost && target ? edgeScroll(target.el.getBoundingClientRect(), at.x, at.y, target.axis) : 0;
      if (!by || !target) {
        scrollList = undefined;
        return;
      }
      if (target.axis === 'y') target.el.scrollTop += by;
      else target.el.scrollLeft += by;
      update();
      if (ghost) scroller = requestAnimationFrame(step);
    };
    scroller = requestAnimationFrame(step);
  };

  const move = (e: PointerEvent) => {
    if (e.pointerId !== ev.pointerId) return;
    if (!ghost) {
      if (!dragBegins(ev, e)) return;
      document.body.classList.add(DragClass.Dragging);
      ghost = document.createElement('div');
      ghost.className = 'drag-ghost';
      ghost.textContent = ops.label;
      marker = document.createElement('div');
      marker.className = 'drop-marker';
      document.body.append(marker, ghost);
      if (captureEl && typeof captureEl.setPointerCapture === 'function') {
        try {
          captureEl.setPointerCapture(ev.pointerId);
          captured = true;
        } catch {
          // Synthetic or already-released pointer events may decline capture.
        }
      }
      ops.begin?.();
    }
    at = { x: e.clientX, y: e.clientY, screenX: e.screenX, screenY: e.screenY };
    ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 8}px)`;
    update();
    autoScroll();
  };
  const end = (commit: boolean) => {
    stopScroll();
    if (captured && captureEl && typeof captureEl.releasePointerCapture === 'function') {
      try {
        captureEl.releasePointerCapture(ev.pointerId);
      } catch {
        // Already released.
      }
    }
    captured = false;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
    if (!ghost) return;
    ops.end?.(commit && !!target);
    hideDropHint();
    ghost.remove();
    marker?.remove();
    document.body.classList.remove(DragClass.Dragging);
    // The click that follows pointerup must not count as a click on the source.
    window.addEventListener('click', swallow, true);
    setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    if (commit && target)
      ops.drop(target).catch((e) => {
        const error = errorText(e);
        useStore.getState().toast(ops.failed ? ops.failed(error) : error, undefined, undefined, 'error');
      });
  };
  const swallow = (e: Event) => {
    e.stopPropagation();
    e.preventDefault();
  };
  const onUp = (e: PointerEvent) => e.pointerId === ev.pointerId && end(true);
  const onCancel = () => end(false);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    end(false);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
}
