import { isHtmlElement } from '../window';
// The window's regions, which F6 goes through: the sidebar, the tab bar, the
// panes, the right panel, the rail, the dock, the status bar and the
// notification area, each a landmark of React Aria's (useLandmark), whose
// manager takes F6 (with any modifiers) in the document's capture phase
// wherever the keyboard is, terminals and editors included: F6 moves to the
// next region, Shift+F6 to the one before, Alt+F6 to the panes (the `main`
// region). The regions follow each other in the order of the document, not
// of registration, so a region the grid draws elsewhere keeps its place in
// the cycle by its place in the DOM (the dock after the right panel and the
// rail, before the status bar).
//
// What a region gets the keyboard back to:
// - what had it last in the region (React Aria remembers it);
// - else (the first visit, or that element gone) `initialFocus`, then the
//   region's first element Tab reaches, then the region itself;
// - what had it last but cannot take it now (in a pane kept hidden, inert)
//   is passed over the same way: React Aria would focus it and leave the
//   keyboard where it was, so the kit checks after React Aria's handler and
//   enters the region itself (followKeys).
// While a modal dialog is open F6 stays in it: it neither leaves the dialog
// nor reaches what is under it.
//
// A region that has nothing to visit (the notification area while empty) is
// registered with `enabled: false` and is not in the cycle.
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useLandmark } from 'react-aria';
import { openOverlays } from './overlay';

/** The landmark roles a region takes: one `main` (the panes) per window. */
export type RegionRole = 'navigation' | 'main' | 'region' | 'complementary' | 'contentinfo' | 'search';

export interface RegionOptions {
  /** The region's name, said by screen readers (and React Aria's check for
   * regions of one role). */
  label: string;
  /** Its landmark role; 'region' by default. */
  role?: RegionRole;
  /** What F6 gives the keyboard to when the region had none of it before:
   * an element, or true when it gave the keyboard itself (the focused
   * pane's view). Nothing: the region's first element Tab reaches. */
  initialFocus?: () => HTMLElement | boolean | null | undefined;
  /** False while the region has nothing to visit: it is left out of the
   * cycle. True by default. */
  enabled?: boolean;
}

/** What the region's element takes besides its ref: its role and name. */
export interface RegionProps {
  role?: RegionRole;
  'aria-label'?: string;
  'data-region'?: string;
}

/** A region as the kit's own check after React Aria's handler sees it. */
interface Region {
  el: HTMLElement;
  role: RegionRole;
  enter(): void;
}

const regions = new Set<Region>();

const TABBABLE =
  'button, [href], input, select, textarea, iframe, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

/** Whether el can take the keyboard now: on the page, not in a part hidden
 * or inert, not disabled. */
function usable(el: Element | null | undefined): el is HTMLElement {
  if (!isHtmlElement(el) || !el.isConnected) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  if (el.matches(':disabled')) return false;
  const visible = (el as HTMLElement & { checkVisibility?: () => boolean }).checkVisibility;
  return typeof visible === 'function' ? visible.call(el) : true;
}

/** Gives el the keyboard; whether it took it. */
function give(el: HTMLElement): boolean {
  el.focus();
  return el.ownerDocument.activeElement === el;
}

/** The keyboard into region el, at its start whichever way F6 went:
 * `initial`, else its first element Tab reaches, else el itself, focusable
 * while it has the keyboard. */
function enterRegion(el: HTMLElement, initial: RegionOptions['initialFocus']) {
  const doc = el.ownerDocument;
  const chosen = initial?.();
  if (chosen === true && el.contains(doc.activeElement)) return;
  if (isHtmlElement(chosen) && el.contains(chosen) && usable(chosen) && give(chosen)) return;
  const all = [...el.querySelectorAll<HTMLElement>(TABBABLE)].filter((c) => c.tabIndex >= 0 && usable(c));
  for (const c of all) if (give(c)) return;
  if (!el.hasAttribute('tabindex')) {
    el.setAttribute('tabindex', '-1');
    el.addEventListener('blur', () => el.removeAttribute('tabindex'), { once: true });
  }
  el.focus();
}

/** Registers the element of ref as a region of the window for F6 while it
 * is mounted (and enabled). Spread the returned props on that element. */
export function useRegion<T extends HTMLElement>(ref: RefObject<T | null>, options: RegionOptions): RegionProps {
  const { label, role = 'region', enabled = true } = options;
  const initial = useRef(options.initialFocus);
  initial.current = options.initialFocus;
  // The element, followed after each render: a region whose element is
  // replaced (another branch of its component) registers it again.
  const [el, setEl] = useState<T | null>(null);
  useLayoutEffect(() => {
    if (ref.current !== el) setEl(ref.current);
  });
  const target = useMemo(() => ({ current: enabled ? el : null }), [el, enabled]);
  const focus = useCallback(() => {
    if (target.current) enterRegion(target.current, initial.current);
  }, [target]);
  useLandmark({ role, 'aria-label': label, focus }, target);
  useLayoutEffect(() => {
    const node = target.current;
    if (!node) return;
    const region: Region = { el: node, role, enter: () => enterRegion(node, initial.current) };
    regions.add(region);
    const off = followKeys(node.ownerDocument.defaultView);
    return () => {
      regions.delete(region);
      off();
    };
  }, [target, role]);
  return enabled ? { role, 'aria-label': label, 'data-region': '' } : {};
}

/** Whether a key is the regions' (F6, with any modifiers): it never reaches
 * a terminal's program, also where no region is there to go to. */
export function isRegionKey(ev: Pick<KeyboardEvent, 'key'>): boolean {
  return ev.key === 'F6';
}

/** The regions of a document in its order. */
function ordered(doc: Document): Region[] {
  return [...regions]
    .filter((r) => r.el.ownerDocument === doc && r.el.isConnected)
    .sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}

/** The region F6 goes to from `from`, as React Aria's manager picks it. */
function nextRegion(doc: Document, from: Element | null, backward: boolean, main: boolean): Region | undefined {
  const list = ordered(doc);
  if (main) return list.find((r) => r.role === 'main');
  if (!list.length) return undefined;
  // The innermost region holding `from`: the last of those in document order.
  let at = -1;
  list.forEach((r, i) => {
    if (from && r.el.contains(from)) at = i;
  });
  const n = list.length;
  let i = at < 0 ? (backward ? n - 1 : 0) : at + (backward ? -1 : 1);
  for (let k = 0; k < n; k++, i += backward ? -1 : 1) {
    const r = list[((i % n) + n) % n];
    if (!r.el.closest('[aria-hidden="true"]')) return r;
  }
  return undefined;
}

/** Windows the kit follows F6 in, with how many regions each has. */
const followed = new Map<Window, { count: number; off(): void }>();

/** Follows F6 in a window while it has regions: a modal dialog keeps it, and
 * after React Aria's handler, a region it could not give the keyboard to
 * (what had it last there cannot take it now) is entered by the kit. */
function followKeys(win: Window | null): () => void {
  if (!win) return () => {};
  const had = followed.get(win);
  if (had) {
    had.count++;
  } else {
    const doc = win.document;
    const onKey = (ev: KeyboardEvent) => {
      if (!isRegionKey(ev) || ev.defaultPrevented) return;
      if (openOverlays('dialog') > 0) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      const before = doc.activeElement;
      // Runs after React Aria's listener on the document's capture phase,
      // which was there first.
      const after = (e: KeyboardEvent) => {
        if (e !== ev) return;
        doc.removeEventListener('keydown', after, true);
        if (!e.defaultPrevented || doc.activeElement !== before) return;
        nextRegion(doc, before, e.shiftKey, e.altKey)?.enter();
      };
      doc.addEventListener('keydown', after, true);
      win.setTimeout(() => doc.removeEventListener('keydown', after, true), 0);
    };
    win.addEventListener('keydown', onKey, true);
    followed.set(win, { count: 1, off: () => win.removeEventListener('keydown', onKey, true) });
  }
  return () => {
    const entry = followed.get(win);
    if (!entry || --entry.count > 0) return;
    entry.off();
    followed.delete(win);
  };
}
