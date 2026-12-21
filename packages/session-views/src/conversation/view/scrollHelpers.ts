import { isDomElement } from '@workspace/ui/window';
// Pure scroll-anchor geometry and DOM lookup helpers for the virtualized conversation timeline.
import type { SavedScrollState } from '@workspace/conversation/scrollState';

/** Legacy constant retained for saved-scroll compatibility. */
export const SHOWN_ITEMS = 300;

/** How close to the end (CSS pixels) the list counts as at its end. */
export const END_SLACK = 24;

/** The room (CSS pixels) above an item the minimap shows at the list's top. */
export const REVEAL_TOP_MARGIN = 12;

/** How long a restored scroll position stays anchored against async lazy-render
 * height shifts (Markdown, KaTeX, Shiki) after the last resize. */
export const RESTORE_SETTLE_MS = 600;

/** Proximity to top/bottom edge (px) that auto-triggers on-demand history paging. */
export const AUTO_LOAD_MARGIN = 300;

/** Upper bound on items kept mounted to preserve an active text selection anchor. */
export const MAX_SELECTION_PIN_SPAN = 500;

/** Whether a list scrolled so is at its end, where it stays as items come. */
export function stickToEnd(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= END_SLACK;
}

/** Whether a list that held at its end still does after a scroll: a move up
 * leaves it however small (a slow swipe moves a few pixels at a time, and
 * new output would pull it back before it got past END_SLACK), but not the
 * browser's clamp when the content got shorter, which leaves it at its very
 * end; a list away from its end comes back within END_SLACK of it. */
export function holdsEnd(wasAtEnd: boolean, movedUp: boolean, scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  if (wasAtEnd && movedUp) return scrollHeight - scrollTop - clientHeight <= 1;
  return stickToEnd(scrollTop, scrollHeight, clientHeight);
}

/** Whether a list the user moved up off its end (leftByUser) is back at it
 * after a scroll: only when the user brought it back down within END_SLACK
 * of the end (down: the user's last wheel or swipe went down, or the scroll
 * went down by the user's move, the scrollbar or a key). Neither the slack
 * alone nor the scroll's direction does: the move's own scroll is within the
 * slack at first, and output followed to the end in the frame of the move
 * takes the list further down than a slow move takes it up, so that scroll
 * goes down. */
export function backAtEnd(down: boolean, scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return down && stickToEnd(scrollTop, scrollHeight, clientHeight);
}

export function itemIdAtPointer(target: EventTarget | null, list: HTMLElement | null, clientY: number): string | undefined {
  const el = isDomElement(target) ? target : null;
  const direct = el?.closest<HTMLElement>('[data-item]')?.getAttribute('data-item');
  if (direct) return direct;
  if (!list) return undefined;
  let bestId: string | undefined;
  let bestDist = Infinity;
  const kids = list.children;
  for (let i = 0; i < kids.length; i++) {
    const node = kids[i] as HTMLElement;
    const id = node.getAttribute('data-item');
    if (!id) continue;
    const r = node.getBoundingClientRect();
    if (r.height <= 0) continue;
    if (clientY >= r.top && clientY <= r.bottom) return id;
    const dist = clientY < r.top ? r.top - clientY : clientY - r.bottom;
    if (dist < bestDist) {
      bestDist = dist;
      bestId = id;
    }
  }
  return bestId;
}

export function findItemEl(list: HTMLElement, id: string): HTMLElement | undefined {
  const nodes = list.querySelectorAll<HTMLElement>('[data-item]');
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].getAttribute('data-item') === id) return nodes[i];
  }
  return undefined;
}

/** Finds the first visible `[data-item]` element in the scroll container via
 * binary search on `list.children` (O(log N) layout queries). Returns empty
 * object when layout geometry is unavailable (e.g. jsdom). */
export function findAnchorItem(el: HTMLElement, list: HTMLElement | null): { anchorItemId?: string; anchorOffset?: number } {
  if (!list || !list.children.length) return {};
  const viewRect = el.getBoundingClientRect();
  const kids = list.children;
  let lo = 0;
  let hi = kids.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = (kids[mid] as HTMLElement).getBoundingClientRect();
    if (rect.height === 0 && rect.bottom === 0 && viewRect.top === 0) return {};
    if (rect.bottom > viewRect.top + 1) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (found < 0) return {};
  for (let i = found; i < Math.min(kids.length, found + 4); i++) {
    const node = kids[i] as HTMLElement;
    const id = node.getAttribute('data-item');
    if (!id) continue;
    const rect = node.getBoundingClientRect();
    if (rect.height > 0) return { anchorItemId: id, anchorOffset: rect.top - viewRect.top };
  }
  return {};
}

/** Applies a saved non-atEnd scroll position to `el`, preferring the anchored
 * item when rendered with non-zero layout geometry and falling back to
 * `saved.scrollTop`. Returns the resulting scrollTop applied. */
export function applySavedScroll(el: HTMLElement, list: HTMLElement | null, saved: SavedScrollState): number {
  if (saved.anchorItemId && list) {
    const target = findItemEl(list, saved.anchorItemId);
    if (target) {
      const itemRect = target.getBoundingClientRect();
      if (itemRect.height > 0) {
        const viewTop = el.getBoundingClientRect().top;
        const delta = itemRect.top - viewTop - (saved.anchorOffset ?? 0);
        if (Math.abs(delta) > 0.5) el.scrollTop += delta;
        return el.scrollTop;
      }
    }
  }
  el.scrollTop = saved.scrollTop;
  return el.scrollTop;
}
