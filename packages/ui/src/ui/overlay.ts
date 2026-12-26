import { isDomNode, useWindow, windowLocal, inWindow } from '../window';
// The overlay stack: every menu, popover, picker, dialog and card drawn
// over the page registers here while it is open, with its layer (the five
// of the tokens, --ds-layer-*: content floats, tooltips and hover cards,
// popovers, dialogs, notifications; dragging draws above them all). The
// stack alone says which is on top:
//
// - Escape closes the topmost, one per press: a tooltip never (a hover card
//   of its layer when it asks), a notification (and a popover or card the
//   pointer's rest opened) only while the keyboard is in it, and none under
//   a dialog that does not close on
//   Escape. Pressed in an overlay, the key is the
//   overlay's own first (a field clears, a submenu closes) and reaches the
//   stack as it bubbles; pressed anywhere else (a terminal, an editor), the
//   stack takes it before anything else sees it.
// - The keyboard then goes back to what had it when that overlay opened, if
//   it was in the overlay or nowhere (not when the user put it elsewhere
//   meanwhile); else to the overlay it was opened from, else to the page's
//   fallback (the focused pane).
// - A press outside closes popovers, never a dialog nor what lies under one;
//   one opened from inside another (a submenu, a list in a popover) counts
//   as inside it, and a press on the button that opened one is its own (it
//   toggles it).
// - Each is drawn above those opened before it in its layer, and above the
//   overlay it was opened from (a list in a dialog above the dialog): the
//   stack writes its z-index from the layer's variable.
// - Each is marked data-float, so native views (the browser's, VS Code's)
//   can account for it. Passive hints yield to the views (lib/nativeViews.ts).
//
// A module, not a React context: imperative overlays mount roots of their
// own (Picker's pick()), and each window (the detached tab's) has its own.
// React Aria's useOverlay/useInteractOutside are not used for this: they
// close on the press's end and swallow it, count no right press, and keep a
// stack of their own; our presses close on the way down and go on to what
// they press, as they always did.
import { useContext, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { PresenceContext } from './presence';

/** The layers overlays register in, bottom to top. */
export type OverlayLayer = 'tooltip' | 'popover' | 'dialog' | 'notification';

/** Why the stack closes an overlay: Escape, a press outside, or Close Pane
 * or Close Tab while a dialog is on top (dialogClose.ts). */
export type CloseReason = 'escape' | 'outside' | 'command';

const RANK: Record<OverlayLayer, number> = { tooltip: 1, popover: 2, dialog: 3, notification: 4 };

/** The most overlays drawn one above the other in a layer; more stay at the
 * top one. backend/scripts/tokens.ts (STACK_DEPTH) keeps each layer more
 * than this below the next. */
const DEPTH = 99;

export interface OverlayOptions {
  layer: OverlayLayer;
  /** Asked to close: by Escape while on top, a press outside (a popover),
   * Close Pane or Close Tab (a dialog). */
  onClose(reason: CloseReason): void;
  /** Registered while true and mounted (default), and not while the
   * Presence it is drawn in plays its exit. */
  open?: boolean;
  /** The element that opened it: a press on it is not outside (it toggles
   * the overlay itself), and an overlay it lies in is this one's parent. */
  trigger?: RefObject<Element | null>;
  inside?: RefObject<Element | null>;
  /** Whether a press outside closes it: by default popovers do. */
  closeOnOutside?: boolean;
  /** Whether Escape closes it when it is on top: true (popovers, dialogs),
   * false, or 'focused': only while the keyboard is in it or on its trigger
   * (notifications, and a popover the pointer's rest opened, which leaves a
   * terminal's Escape to the terminal). In the tooltip layer it is false
   * unless set (a hover card sets it). */
  escape?: boolean | 'focused';
  /** Where the keyboard goes when it closes while in it: by default what
   * had it when it opened; a function to put it somewhere else (dictation
   * gives it to its target), which returns false when it could not; false
   * to leave it. */
  returnFocus?: false | (() => boolean | void);
  /** data-float's value: "edge" for a float native views give way to
   * rather than hide behind (a toast). */
  float?: '' | 'edge';
}

interface Entry {
  readonly id: number;
  readonly layer: OverlayLayer;
  /** The layer it is drawn in: its own, or its parent's when higher. */
  readonly drawn: OverlayLayer;
  /** Its place among the overlays drawn in that layer. */
  readonly order: number;
  readonly parent: Entry | undefined;
  readonly opts: { current: OverlayOptions };
  readonly returnTo: Element | null;
  element: HTMLElement | null;
  floatEl?: HTMLElement | null;
  offFloat?: () => void;
  reason?: CloseReason;
}

const stacks = windowLocal((window) => {
  const document = window?.document;
  let entries: Entry[] = [];
  let nextId = 1;
  const watchers = new Set<() => void>();
  const floatCounts = new Map<HTMLElement, number>();
  const floatSet = new Set<HTMLElement>();
  const floatWatchers = new Set<() => void>();

  function notifyFloats() {
    for (const fn of [...floatWatchers]) fn();
  }

  function registerFloat(el: HTMLElement): () => void {
    if (el.dataset.float === 'hint') return () => {};
    const prev = floatCounts.get(el) ?? 0;
    floatCounts.set(el, prev + 1);
    if (prev === 0) {
      floatSet.add(el);
      notifyFloats();
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const cur = floatCounts.get(el) ?? 0;
      if (cur <= 1) {
        floatCounts.delete(el);
        if (floatSet.delete(el)) notifyFloats();
      } else {
        floatCounts.set(el, cur - 1);
      }
    };
  }

  function watchFloats(fn: () => void): () => void {
    floatWatchers.add(fn);
    return () => void floatWatchers.delete(fn);
  }

  function registeredFloats(): ReadonlySet<HTMLElement> {
    return floatSet;
  }

  function syncFloat(e: Entry, el: HTMLElement | null) {
    const next = el && el.dataset.float !== 'hint' ? el : null;
    if (e.floatEl === next) return;
    e.offFloat?.();
    e.offFloat = undefined;
    e.floatEl = next;
    if (next) e.offFloat = registerFloat(next);
  }

  const above = (a: Entry, b: Entry) => RANK[a.drawn] - RANK[b.drawn] || a.order - b.order || a.id - b.id;
  const topDown = () => [...entries].sort((a, b) => above(b, a));

  const own = (e: Entry): Array<Element | null | undefined> => [e.element, e.opts.current.inside?.current];
  const within = (e: Entry, node: unknown): boolean => isDomNode(node) && own(e).some((el) => !!el && el.contains(node));
  /** In it, on its trigger, or in an overlay opened from it. */
  const inFamily = (e: Entry, node: Node): boolean =>
    within(e, node) || !!e.opts.current.trigger?.current?.contains(node) || entries.some((c) => c.parent === e && inFamily(c, node));

  /** Whether node lies in an open overlay. */
  function insideOverlay(node: unknown): boolean {
    return entries.some((e) => within(e, node));
  }

  function changed() {
    for (const fn of [...watchers]) fn();
  }

  /** How many overlays are open, of a layer or in all. */
  function openOverlays(layer?: OverlayLayer): number {
    return layer ? entries.filter((e) => e.layer === layer).length : entries.length;
  }

  /** Calls fn whenever an overlay opens or closes; returns the stop. */
  function watchOverlays(fn: () => void): () => void {
    watchers.add(fn);
    return () => void watchers.delete(fn);
  }

  function paint(e: Entry) {
    if (e.element) e.element.style.zIndex = overlayZ(e.drawn, e.order);
  }

  function close(e: Entry, reason: CloseReason) {
    e.reason = reason;
    e.opts.current.onClose(reason);
  }

  /** Closes the topmost overlay Escape closes; false when none. */
  function escapeTop(): boolean {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    const holds = (e: Entry) => within(e, active) || (isDomNode(active) && !!e.opts.current.trigger?.current?.contains(active));
    for (const e of topDown()) {
      const o = e.opts.current;
      // A hint never; a hover card, of the same layer, when it says so.
      if (e.layer === 'tooltip' && o.escape !== true && o.escape !== 'focused') continue;
      const focusedOnly = e.layer === 'notification' ? o.escape !== true && o.escape !== false : o.escape === 'focused';
      if (focusedOnly && !holds(e)) continue;
      if (o.escape === false) {
        // Nothing under a dialog closes in its place.
        if (e.layer === 'dialog') return false;
        continue;
      }
      close(e, 'escape');
      return true;
    }
    return false;
  }

  /** Closes the topmost overlay of a layer (the dialog on top, for Close
   * Pane and Close Tab); false when none is open. */
  function closeTop(layer: OverlayLayer, reason: CloseReason = 'command'): boolean {
    const top = topDown().find((e) => e.layer === layer);
    if (!top) return false;
    close(top, reason);
    return true;
  }

  const escapeKey = (ev: KeyboardEvent) => ev.key === 'Escape' && !ev.defaultPrevented && !ev.isComposing && ev.keyCode !== 229;

  // Escape pressed outside every overlay: the stack's before anyone's.
  function onKeyCapture(ev: KeyboardEvent) {
    if (!escapeKey(ev) || insideOverlay(ev.target)) return;
    if (!escapeTop()) return;
    ev.preventDefault();
    ev.stopPropagation();
  }

  // Escape pressed in an overlay that left it alone.
  function onKeyBubble(ev: KeyboardEvent) {
    if (!escapeKey(ev) || !insideOverlay(ev.target)) return;
    if (escapeTop()) ev.preventDefault();
  }

  let lastPress: { target: EventTarget | null; dismissed: boolean } | undefined;

  function onPointerDown(ev: Event) {
    const target = isDomNode(ev.target) ? ev.target : null;
    const out: Entry[] = [];
    for (const e of topDown()) {
      // A dialog takes the presses: what lies under it stays.
      if (e.layer === 'dialog') break;
      if (!(e.opts.current.closeOnOutside ?? e.layer === 'popover')) continue;
      if (target && inFamily(e, target)) continue;
      out.push(e);
    }
    for (const e of out) close(e, 'outside');
    lastPress = { target: ev.target, dismissed: out.length > 0 };
  }

  /** Whether the press that put the pointer down on target closed overlays
   * (a list over a dialog): the same press then does not close the dialog
   * under them too. Asked once per press. */
  function dismissedByPress(target: EventTarget | null): boolean {
    const hit = !!lastPress?.dismissed && lastPress.target === target;
    lastPress = undefined;
    return hit;
  }

  function listen(on: boolean) {
    if (typeof window === 'undefined') return;
    if (on) {
      window.addEventListener('keydown', onKeyCapture, true);
      document.addEventListener('keydown', onKeyBubble);
      document.addEventListener('pointerdown', onPointerDown, true);
    } else {
      window.removeEventListener('keydown', onKeyCapture, true);
      document.removeEventListener('keydown', onKeyBubble);
      document.removeEventListener('pointerdown', onPointerDown, true);
    }
  }

  function focusOn(el: Element | null | undefined): boolean {
    if (
      !el ||
      !('focus' in el) ||
      typeof el.focus !== 'function' ||
      !el.isConnected ||
      el === el.ownerDocument.body ||
      el.closest('[inert]')
    )
      return false;
    el.focus({ preventScroll: true });
    return el.ownerDocument.activeElement === el;
  }

  function giveBackFocus(e: Entry) {
    const o = e.opts.current;
    if (e.reason === 'outside' || o.returnFocus === false || typeof document === 'undefined') return;
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected;
    if (!lost && !within(e, active)) return;
    if (typeof o.returnFocus === 'function' && o.returnFocus() !== false) return;
    if (focusOn(e.returnTo)) return;
    const parent = e.parent && entries.includes(e.parent) ? e.parent : undefined;
    if (parent && focusOn(parent.element)) return;
    inWindow(window, () => focusFallback?.());
  }

  function register(e: Entry) {
    if (!entries.length) listen(true);
    entries.push(e);
    paint(e);
    syncFloat(e, e.element);
    changed();
  }

  function unregister(e: Entry) {
    const i = entries.indexOf(e);
    if (i < 0) return;
    entries.splice(i, 1);
    syncFloat(e, null);
    if (!entries.length) listen(false);
    changed();
    giveBackFocus(e);
  }

  /** The overlay a new one of layer opens from: the topmost open one its
   * trigger is in, else the one it is drawn inside, else the one the keyboard
   * was in when it opened (read in the render that opened it: a control of
   * its own with autoFocus takes the keyboard before it registers), else the
   * one the keyboard is in. A notification opens from nothing but its
   * trigger. */
  function parentFor(layer: OverlayLayer, probes: Array<Element | null | undefined>): Entry | undefined {
    const order = topDown();
    for (const probe of layer === 'notification' ? probes.slice(0, 1) : probes) {
      const found = probe && order.find((e) => within(e, probe));
      if (found) return found;
    }
    return undefined;
  }

  function entryFor(opts: { current: OverlayOptions }, returnTo: Element | null, element: HTMLElement | null): Entry {
    const layer = opts.current.layer;
    const active = typeof document === 'undefined' ? null : document.activeElement;
    const parent = parentFor(layer, [opts.current.trigger?.current, element, opts.current.inside?.current, returnTo, active]);
    const drawn = parent && RANK[parent.drawn] > RANK[layer] ? parent.drawn : layer;
    const order = entries.reduce((n, e) => (e.drawn === drawn ? Math.max(n, e.order + 1) : n), 0);
    return { id: nextId++, layer, drawn, order, parent, opts, returnTo, element };
  }

  /** Clears the stack (tests). */
  function resetOverlays(): void {
    if (entries.length) listen(false);
    for (const e of entries) {
      e.offFloat = undefined;
      e.floatEl = null;
    }
    entries = [];
    lastPress = undefined;
    const hadFloats = floatSet.size > 0;
    floatCounts.clear();
    floatSet.clear();
    changed();
    if (hadFloats) notifyFloats();
  }

  return {
    insideOverlay,
    openOverlays,
    watchOverlays,
    escapeTop,
    closeTop,
    dismissedByPress,
    resetOverlays,
    entryFor,
    register,
    unregister,
    paint,
    inFamily,
    registerFloat,
    notifyFloats,
    watchFloats,
    registeredFloats,
    syncFloat,
  };
});

let focusFallback: (() => void) | undefined;
/** Where the keyboard goes when an overlay that had it closes and what had
 * it before is gone (the page's focused pane); returns the stop. */
export function setOverlayFocusFallback(fn: (() => void) | undefined): () => void {
  focusFallback = fn;
  return () => {
    if (focusFallback === fn) focusFallback = undefined;
  };
}

/** The z-index an overlay is drawn at: its layer's, raised by its order. */
export function overlayZ(layer: OverlayLayer, order = 0): string {
  const base = `var(--ds-layer-${layer})`;
  return order > 0 ? `calc(${base} + ${Math.min(order, DEPTH)})` : base;
}

export const insideOverlay = (node: unknown) =>
  stacks(isDomNode(node) ? (node.ownerDocument?.defaultView ?? undefined) : undefined).insideOverlay(node);
export const openOverlays = (layer?: OverlayLayer) => stacks().openOverlays(layer);
export const watchOverlays = (fn: () => void) => stacks().watchOverlays(fn);
export const escapeTop = () => stacks().escapeTop();
export const closeTop = (layer: OverlayLayer, reason?: CloseReason) => stacks().closeTop(layer, reason);
export const dismissedByPress = (target: EventTarget | null) => stacks().dismissedByPress(target);
export const resetOverlays = () => stacks().resetOverlays();

/** Registers a non-hint floating element with its owning window's float
 * registry so NativeViewCoordinator tracks occlusion without observing
 * document.body subtrees. Returns an idempotent disposer. */
export const registerFloat = (el: HTMLElement): (() => void) => stacks(el.ownerDocument?.defaultView ?? undefined).registerFloat(el);

/** Notifies a window's float watchers (e.g. after toggling visibility on an
 * already-registered float). */
export const notifyFloats = (win?: Window): void => stacks(win).notifyFloats();

/** Subscribes to float registry changes for `win`; returns the unsubscribe. */
export const watchFloats = (win: Window | undefined, fn: () => void): (() => void) => stacks(win).watchFloats(fn);

/** Currently registered non-hint float elements in `win`. */
export const registeredFloats = (win?: Window): ReadonlySet<HTMLElement> => stacks(win).registeredFloats();

/** Registers a non-overlay `[data-float]` element in its window's float
 * registry while mounted and `active` (default true). */
export function useFloatSurface<T extends HTMLElement = HTMLDivElement>(active = true): (el: T | null) => void {
  const elRef = useRef<T | null>(null);
  const activeRef = useRef(active);
  const regRef = useRef<{ el: T; off: () => void } | undefined>(undefined);
  const sync = useRef(() => {
    const target = activeRef.current ? elRef.current : null;
    if (regRef.current?.el === target) return;
    regRef.current?.off();
    regRef.current = undefined;
    if (target) regRef.current = { el: target, off: registerFloat(target) };
  }).current;
  useLayoutEffect(() => {
    activeRef.current = active;
    sync();
  }, [active, sync]);
  useLayoutEffect(
    () => () => {
      regRef.current?.off();
      regRef.current = undefined;
    },
    [],
  );
  return useRef((el: T | null) => {
    if (elRef.current === el) return;
    elRef.current = el;
    sync();
  }).current;
}
export interface OverlayProps {
  /** Always set; optional to the type so that a root may name it too (a
   * portal's root says data-float itself, theme.test.ts). */
  'data-float'?: string;
  'data-overlay': OverlayLayer;
  'data-state': 'open' | 'closed';
  inert?: boolean;
}

export interface Overlay<T extends HTMLElement> {
  /** For the overlay's root element: the stack draws it at its z-index. */
  ref: (el: T | null) => void;
  /** For the overlay's root element too: data-float, its layer and its
   * state for the shared enter and exit (ui.css), inert while it leaves. */
  props: OverlayProps;
  /** Registered: open, and not leaving. */
  open: boolean;
  /** Whether node is in it, on its trigger or in an overlay opened from it
   * (where a press is not outside it). */
  contains(node: Node | null | undefined): boolean;
}

/** Registers an overlay in the stack while it is open (opts.open, and its
 * Presence not closing). */
export function useOverlay<T extends HTMLElement = HTMLDivElement>(options: OverlayOptions): Overlay<T> {
  const target = useWindow();
  const document = target?.document;
  const { entryFor, register, unregister, paint, inFamily, syncFloat } = stacks(target);
  const presence = useContext(PresenceContext);
  const open = (options.open ?? true) && presence !== 'closed';
  const opts = useRef(options);
  opts.current = options;
  // What had the keyboard when it opened, read before anything inside
  // (an autoFocus field) takes it.
  const [returnTo, setReturnTo] = useState<Element | null>(() => (open && typeof document !== 'undefined' ? document.activeElement : null));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setReturnTo(typeof document === 'undefined' ? null : document.activeElement);
  }
  const element = useRef<T | null>(null);
  const entry = useRef<Entry | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) return;
    const e = entryFor(opts, returnTo, element.current);
    entry.current = e;
    register(e);
    return () => {
      entry.current = undefined;
      unregister(e);
    };
    // returnTo is set in the render that opens it.
  }, [open]);
  const ref = useRef((el: T | null) => {
    element.current = el;
    // Native views leave a hole for it, whether or not it spread props.
    if (el && !el.hasAttribute('data-float')) el.setAttribute('data-float', opts.current.float ?? '');
    const e = entry.current;
    if (e) {
      e.element = el;
      if (el) paint(e);
      syncFloat(e, el);
    }
  }).current;
  const contains = useRef((node: Node | null | undefined): boolean => {
    if (!node) return false;
    const e = entry.current;
    return e ? inFamily(e, node) : !!element.current?.contains(node);
  }).current;
  return {
    ref,
    open,
    contains,
    props: {
      'data-float': options.float ?? '',
      'data-overlay': options.layer,
      'data-state': open ? 'open' : 'closed',
      ...(open ? {} : { inert: true }),
    },
  };
}
