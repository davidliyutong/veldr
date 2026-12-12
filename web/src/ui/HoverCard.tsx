// A hover card: what there is to know about the thing the pointer rests on
// (a machine's load, a usage item's spending, a chat's context, a formula's
// source, a connection's error), drawn by the caller as a live tree that
// keeps updating while it shows (docs/features/52-ui-components.md#overlays).
//
// When it shows:
// - the mouse resting HOVER_OPEN_MS on the trigger opens it, and its being
//   away from both the trigger and the card for HOVER_CLOSE_MS closes it
//   (useHoverOpen), so the pointer crosses from the trigger to the card;
// - a press pins it: a click (or Enter, Space) on a trigger that has no
//   action of its own, or a press in the card. Pinned, it stays until
//   Escape, a press outside it or its close button, and has the keyboard;
//   the trigger's next press closes it;
// - a trigger with an action of its own (its onClick, or `hasAction` for one
//   in a row that acts: a hash that opens its commit, a status item that
//   opens its panel) keeps its press for it, which closes the card; Alt+Down
//   on it opens the card pinned (aria-keyshortcuts), and so does the
//   caller's handle (show(): a row's menu item, for a trigger the keyboard
//   does not reach itself);
// - keyboard focus alone never opens it: a card shown as Tab passes would
//   cover what Tab goes to next and start its live content for every
//   control passed; the keyboard opens it on purpose, as above;
// - touch has no hover: a tap on a trigger with no action of its own opens it
//   pinned, the next closes it
//   (docs/features/52-ui-components.md#on-touch-screens); one with an action
//   keeps its tap, and its card opens from its menu (the handle);
// - Escape: hovered, only while the keyboard is in it or on its trigger
//   (the stack's 'focused', so a terminal keeps its Escape); pinned, always.
// One card at a time: one the pointer opens closes the others the pointer
// opened, and one pinned closes every other.
//
// What a trigger may be besides its one child:
// - a point or a box (`anchor`), for a trigger that is no element (a
//   formula in a terminal's cells): the caller says when the pointer comes
//   to it and leaves it (the handle's enter() and leave()), the card does
//   the rest, opening beside the box and flipping around it as around an
//   element;
// - every element that matches a selector (`triggers`), one card for all of
//   them (the sidebar's machine rows): the content is told which (`trigger`),
//   and the page is watched for them, so their owner renders nothing of it;
// - `modifier`: it opens only while ⌘ (macOS) or Ctrl (elsewhere) is held
//   with the pointer on the trigger: at once when the key goes down there,
//   HOVER_MODIFIER_OPEN_MS after the pointer comes holding it; letting the
//   key go closes it unless the pointer is on the card or on its way there.
//   The trigger's press stays its own (a ⌘-click selects rows) and closes it;
// - `corridor`: the pointer may cross other triggers, and other cards'
//   triggers, on its way to the card: while it moves toward the card inside
//   the triangle from where it left its trigger to the card's near edge
//   (inCorridor), the card neither closes nor gives way to another trigger's
//   until the pointer rests there HOVER_SWITCH_MS.
//
// It is a Popover in the overlay stack's tooltip layer, which hints and cards
// share (docs/features/52-ui-components.md#overlays), raised above the
// overlay its trigger is in (a dialog); it plays its exit, then leaves the
// page. Its head, when it has a title or can move elsewhere, holds Pin as
// Panel and Open in Pane (the caller moves its content there; the card
// closes) and Close.
import {
  cloneElement,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { mergeProps, mergeRefs } from 'react-aria';
import { PanelRight, SquareArrowOutUpLeft, X } from 'lucide-react';
import { t } from '../i18n/kit';
import { IconButton } from './IconButton';
import { Popover, type PopoverPlacement } from './Popover';
import { HOVER_CLOSE_MS, HOVER_OPEN_MS, useHoverOpen } from './useHoverOpen';

/** The key that opens the card of a focused trigger, pinned. */
const CARD_KEY = 'Alt+ArrowDown';

/** How long the pointer rests on a trigger holding the modifier before its
 * card opens: shorter than a plain rest's, the key saying it is meant. */
export const HOVER_MODIFIER_OPEN_MS = 80;

/** How long the pointer rests on another trigger, on its way to an open
 * card, before that trigger's card takes its place. */
export const HOVER_SWITCH_MS = 180;

/** What a card's content is told. */
export interface HoverCardState {
  /** Whether it stays when the pointer leaves (a press pinned it). */
  pinned: boolean;
  close(): void;
  /** Which of `triggers` it is about (its key); none for a card of one
   * trigger. */
  trigger?: string;
}

/** What the caller may do to a card (HoverCardProps.handle). */
export interface HoverCardHandle {
  /** Opens it pinned, with the keyboard in it; with `triggers`, about the
   * one of that key. */
  show(trigger?: string): void;
  close(): void;
  /** The pointer came to the trigger (a point's: see `anchor`): it opens
   * as the pointer's rest opens it. */
  enter(): void;
  /** The pointer left the trigger: it closes unless the pointer reaches
   * the card. */
  leave(): void;
}

/** Every element that matches `selector` is a trigger of one card, told
 * apart by its key (a machine's id); `key` gives none for an element that
 * is no trigger now. */
export interface HoverTriggers {
  selector: string;
  key(el: Element): string | undefined;
}

export interface HoverCardProps {
  /** What it shows: mounted only while it shows, and live meanwhile; a
   * function is told whether it is pinned, how to close it and which
   * trigger it is about. */
  content: ReactNode | ((card: HoverCardState) => ReactNode);
  /** Its accessible name. */
  label: string;
  /** Its head's title. */
  title?: ReactNode | ((card: HoverCardState) => ReactNode);
  /** Shows Pin as Panel: the caller shows the content as a panel (of the
   * trigger it is about). */
  onPinAsPanel?(trigger?: string): void;
  /** Shows Open in Pane: the caller shows the content in a pane. */
  onOpenInPane?(trigger?: string): void;
  /** The trigger acts when pressed (see the header): by default when it
   * has an onClick of its own, or opens only with the modifier. */
  hasAction?: boolean;
  /** 'bottom start' by default; a status bar's card opens upward. */
  placement?: PopoverPlacement;
  /** No card now (nothing to show): it closes and does not open. */
  disabled?: boolean;
  onOpenChange?(open: boolean): void;
  /** Opens and closes it from elsewhere (a menu item). */
  handle?: Ref<HoverCardHandle>;
  className?: string;
  /** A point of the window it is anchored to, or a box of it (width,
   * height), for a trigger that is no element (see the header); then it has
   * no child. */
  anchor?: { x: number; y: number; width?: number; height?: number };
  /** The elements of the page that are its triggers (see the header); then
   * it has no child. */
  triggers?: HoverTriggers;
  /** It opens only while ⌘ (macOS) or Ctrl is held (see the header). */
  modifier?: boolean;
  /** The pointer's way to it is kept (see the header). */
  corridor?: boolean;
  /** The trigger: one element, a DOM element or a component that passes
   * the props and the ref it is given to one. */
  children?: ReactElement;
}

/** A point of the window, in CSS pixels. */
export interface Point {
  x: number;
  y: number;
}

/** A rectangle's edges, in CSS pixels. */
export interface Edges {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function inTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const side = (p1: Point, p2: Point, p3: Point) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = side(p, a, b);
  const d2 = side(p, b, c);
  const d3 = side(p, c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

/** Whether the pointer at pt is on its way from origin (where it left its
 * trigger) to a card: on the card or in the gap of `pad` around it, or in
 * the triangle from origin to the card's edge that faces it. */
export function inCorridor(pt: Point, origin: Point, card: Edges, pad = 10): boolean {
  if (card.right <= card.left || card.bottom <= card.top) return false;
  if (pt.x >= card.left - pad && pt.x <= card.right + pad && pt.y >= card.top - pad && pt.y <= card.bottom + pad) return true;
  let a: Point;
  let b: Point;
  if (origin.x <= card.left)
    [a, b] = [
      { x: card.left, y: card.top - pad },
      { x: card.left, y: card.bottom + pad },
    ];
  else if (origin.x >= card.right)
    [a, b] = [
      { x: card.right, y: card.top - pad },
      { x: card.right, y: card.bottom + pad },
    ];
  else if (origin.y >= card.bottom)
    [a, b] = [
      { x: card.left - pad, y: card.bottom },
      { x: card.right + pad, y: card.bottom },
    ];
  else if (origin.y <= card.top)
    [a, b] = [
      { x: card.left - pad, y: card.top },
      { x: card.right + pad, y: card.top },
    ];
  else return false;
  return inTriangle(pt, origin, a, b);
}

/** How far a point is from a rectangle (0 inside it). */
function distance(p: Point, r: Edges): number {
  const dx = Math.max(r.left - p.x, 0, p.x - r.right);
  const dy = Math.max(r.top - p.y, 0, p.y - r.bottom);
  return Math.hypot(dx, dy);
}

/** Whether a move from prev to pt went toward a card, give or take a jitter. */
const towards = (prev: Point | undefined, pt: Point, card: Edges) => !prev || distance(pt, card) <= distance(prev, card) + 2;

const isMac = () => typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
/** ⌘ on macOS, ⌘ or Ctrl elsewhere (a keyboard of either kind). */
const modifierHeld = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac() ? e.metaKey : e.metaKey || e.ctrlKey);
const isModifierKey = (key: string) => key === 'Meta' || (!isMac() && key === 'Control');

const modifierWatchers = new Set<() => void>();

/** Calls fn when a card opens for ⌘ (Ctrl) held over its trigger: the key
 * held was for the card, not a gesture of its own (the key hints',
 * keyHints.ts). Returns the stop. */
export function onModifierCard(fn: () => void): () => void {
  modifierWatchers.add(fn);
  return () => void modifierWatchers.delete(fn);
}

function modifierCardOpened() {
  for (const fn of [...modifierWatchers]) fn();
}

interface Card {
  pinned(): boolean;
  close(): void;
  /** The pointer is on its way to it (its corridor). */
  aiming(): boolean;
}

/** The cards open now, of every trigger of the page. */
const cards = new Set<Card>();

/** Before a card opens: the other cards the pointer opened close, and
 * every other when it opens pinned. */
function claim(me: Card, pinned: boolean) {
  for (const c of [...cards]) if (c !== me && (pinned || !c.pinned())) c.close();
}

/** Whether the pointer is on its way to another card than me. */
const aimingElsewhere = (me: Card) => [...cards].some((c) => c !== me && c.aiming());

/** A trigger the pointer is on: its key ('' for the child) and element. */
interface Hit {
  key: string;
  el: Element;
}

interface Controller extends Card {
  set(open: boolean): void;
  /** Opened by the pointer's rest (useHoverOpen), or closed by its leaving. */
  hover(open: boolean): void;
  /** Opened by the pointer on a trigger the page is watched for. */
  watch(hit: Hit): void;
  /** Pins it, opening it if it is not; takeKeyboard moves the keyboard in. */
  pin(takeKeyboard: boolean, hit?: Hit): void;
}

/** A card about its trigger (see the header). */
export function HoverCard(props: HoverCardProps) {
  const {
    content,
    label,
    title,
    onPinAsPanel,
    onOpenInPane,
    hasAction,
    placement = 'bottom start',
    disabled = false,
    onOpenChange,
    handle,
    className,
    anchor: point,
    triggers,
    modifier = false,
    corridor = false,
    children,
    // What a wrapper gave it for the trigger (a Tooltip around it).
    ...passed
  } = props as HoverCardProps & Record<string, unknown>;
  // The page is watched for the pointer: on triggers, with the key, or on
  // its way to the card.
  const watched = !!triggers || modifier || corridor;
  const id = useId();
  const [open, setOpen] = useState(false);
  // Where the keyboard goes as it opens: in when pinned, nowhere when the
  // pointer's rest opened it.
  const [focus, setFocus] = useState<'container' | 'none'>('none');
  // The child, and what the card is anchored to (the child, or the trigger
  // of `triggers` it is about).
  const childRef = useRef<HTMLElement | null>(null);
  const anchorRef = useRef<Element | null>(null);
  const [current, setCurrent] = useState<string | undefined>();
  // Watched: whether the pointer opened it (unpinned).
  const [watchHover, setWatchHover] = useState(false);
  const w = useRef({
    last: undefined as Point | undefined,
    origin: undefined as Point | undefined,
    hit: undefined as Hit | undefined,
    overCard: false,
    aiming: false,
    openTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    closeTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    switchTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    deferTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    over: false,
  });
  const now = useRef({ open: false, pinned: false, disabled, onOpenChange, cancel: () => {}, keep: () => {} });
  const clearWatch = () => {
    const s = w.current;
    for (const k of ['openTimer', 'closeTimer', 'switchTimer', 'deferTimer'] as const) {
      clearTimeout(s[k]);
      s[k] = undefined;
    }
  };
  const [card] = useState<Controller>(() => {
    const c: Controller = {
      pinned: () => now.current.pinned,
      aiming: () => now.current.open && !now.current.pinned && w.current.aiming,
      close() {
        now.current.cancel();
        clearWatch();
        w.current.aiming = false;
        c.set(false);
      },
      set(next) {
        const n = now.current;
        if (n.open === next) return;
        n.open = next;
        if (next) cards.add(c);
        else cards.delete(c);
        setOpen(next);
        n.onOpenChange?.(next);
      },
      hover(next) {
        if (next) {
          if (now.current.disabled) return;
          // On its way to another card: this one waits until the pointer
          // rests here.
          if (aimingElsewhere(c)) {
            clearTimeout(w.current.deferTimer);
            w.current.deferTimer = setTimeout(() => {
              w.current.deferTimer = undefined;
              if (w.current.over) c.hover(true);
            }, HOVER_SWITCH_MS);
            return;
          }
          claim(c, false);
          setFocus('none');
        }
        c.set(next);
      },
      watch(hit) {
        if (now.current.disabled) return;
        if (aimingElsewhere(c)) {
          clearTimeout(w.current.deferTimer);
          w.current.deferTimer = setTimeout(() => {
            w.current.deferTimer = undefined;
            if (w.current.hit?.key === hit.key) c.watch(w.current.hit);
          }, HOVER_SWITCH_MS);
          return;
        }
        claim(c, false);
        anchorRef.current = hit.el;
        setCurrent(hit.key);
        if (!now.current.open) setFocus('none');
        setWatchHover(true);
        c.set(true);
      },
      pin(takeKeyboard, hit) {
        const n = now.current;
        if (n.disabled) return;
        claim(c, true);
        n.keep();
        clearWatch();
        if (hit) {
          anchorRef.current = hit.el;
          setCurrent(hit.key);
        }
        setWatchHover(false);
        n.pinned = true;
        if (!n.open) {
          setFocus(takeKeyboard ? 'container' : 'none');
          c.set(true);
        } else if (takeKeyboard) {
          (anchorRef.current?.ownerDocument ?? document).getElementById(id)?.focus({ preventScroll: true });
        }
      },
    };
    return c;
  });
  const hover = useHoverOpen(open, card.hover);
  const hovered = watched ? watchHover : hover.hover;
  const pinned = open && !hovered;
  Object.assign(now.current, { pinned, disabled, onOpenChange, cancel: hover.cancel, keep: hover.pin });
  useEffect(() => {
    if (!open) setWatchHover(false);
  }, [open]);

  useEffect(
    () => () => {
      cards.delete(card);
      clearWatch();
    },
    [card],
  );
  useEffect(() => {
    if (disabled) card.close();
  }, [disabled, card]);

  /** The trigger of `triggers` of a key, found in the page. */
  const find = (key: string): Hit | undefined => {
    if (!triggers) return undefined;
    for (const el of document.querySelectorAll(triggers.selector)) if (triggers.key(el) === key) return { key, el };
    return undefined;
  };
  useImperativeHandle(
    handle,
    () => ({
      show: (key?: string) => card.pin(true, key !== undefined ? find(key) : undefined),
      close: () => card.close(),
      enter() {
        w.current.over = true;
        hover.anchor.onPointerEnter({ pointerType: 'mouse' });
      },
      leave() {
        w.current.over = false;
        hover.anchor.onPointerLeave({ pointerType: 'mouse' });
      },
    }),
    // find reads triggers when called.
    [card, hover.anchor, triggers],
  );

  // Watched: the pointer on the triggers, the modifier, the way to the card.
  const current_ = useRef(current);
  current_.current = current;
  const latest = useRef({ triggers, modifier, corridor, id });
  latest.current = { triggers, modifier, corridor, id };
  useEffect(() => {
    if (!watched) return;
    const s = w.current;
    const cardEl = () => document.getElementById(latest.current.id);
    const hitOf = (target: EventTarget | null): Hit | undefined => {
      if (!(target instanceof Element)) return undefined;
      const tr = latest.current.triggers;
      if (tr) {
        const el = target.closest(tr.selector);
        const key = el ? tr.key(el) : undefined;
        return el && key !== undefined ? { key, el } : undefined;
      }
      const el = childRef.current;
      return el && el.contains(target) ? { key: '', el } : undefined;
    };
    const scheduleClose = () => {
      clearTimeout(s.closeTimer);
      s.closeTimer = setTimeout(() => {
        s.closeTimer = undefined;
        if (!s.overCard && !now.current.pinned) card.close();
      }, HOVER_CLOSE_MS);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      const prev = s.last;
      const pt = { x: e.clientX, y: e.clientY };
      s.last = pt;
      const st = now.current;
      const box = cardEl();
      if (box && e.target instanceof Node && box.contains(e.target)) {
        s.overCard = true;
        s.aiming = false;
        clearTimeout(s.closeTimer);
        clearTimeout(s.switchTimer);
        s.closeTimer = s.switchTimer = undefined;
        return;
      }
      s.overCard = false;
      const hit = hitOf(e.target);
      s.hit = hit;
      // Not while a button is held (a drag, a ⌘-click selecting rows).
      if (e.buttons) {
        clearTimeout(s.openTimer);
        s.openTimer = undefined;
        return;
      }
      if (st.open && st.pinned) return;
      const rect = st.open && box ? box.getBoundingClientRect() : undefined;
      s.aiming = !!(latest.current.corridor && rect && s.origin && inCorridor(pt, s.origin, rect) && towards(prev, pt, rect));
      const held = !latest.current.modifier || modifierHeld(e);
      if (hit && held) {
        clearTimeout(s.closeTimer);
        s.closeTimer = undefined;
        if (!st.open) {
          s.origin = pt;
          if (!s.openTimer) {
            s.openTimer = setTimeout(
              () => {
                s.openTimer = undefined;
                if (s.hit?.key !== hit.key) return;
                if (latest.current.modifier) modifierCardOpened();
                card.watch(s.hit);
              },
              latest.current.modifier ? HOVER_MODIFIER_OPEN_MS : HOVER_OPEN_MS,
            );
          }
          return;
        }
        if (hit.key === current_.current) {
          clearTimeout(s.switchTimer);
          s.switchTimer = undefined;
          s.origin = pt;
          return;
        }
        // Another trigger: on the way to the card it waits for the pointer
        // to rest there; else it takes the card's place at once.
        clearTimeout(s.switchTimer);
        s.switchTimer = undefined;
        if (s.aiming) {
          s.switchTimer = setTimeout(() => {
            s.switchTimer = undefined;
            if (s.hit?.key === hit.key) {
              s.origin = s.last;
              card.watch(s.hit);
            }
          }, HOVER_SWITCH_MS);
        } else {
          s.origin = pt;
          card.watch(hit);
        }
        return;
      }
      clearTimeout(s.openTimer);
      clearTimeout(s.switchTimer);
      s.openTimer = s.switchTimer = undefined;
      // Off the triggers: it closes, later each time while on its way.
      if (st.open && (s.aiming || !s.closeTimer)) scheduleClose();
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const tr = latest.current.triggers;
      if (tr && e.key === 'ArrowDown' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.defaultPrevented) {
        const hit = hitOf(e.target);
        if (hit) {
          e.preventDefault();
          card.pin(true, hit);
        }
        return;
      }
      if (!latest.current.modifier || !isModifierKey(e.key) || now.current.pinned || !s.hit) return;
      clearTimeout(s.openTimer);
      s.openTimer = undefined;
      if (s.hit.key === current_.current && now.current.open) return;
      const r = s.hit.el.getBoundingClientRect();
      s.origin = s.last ?? { x: r.left, y: (r.top + r.bottom) / 2 };
      modifierCardOpened();
      card.watch(s.hit);
    };
    const onKeyUp = (e: globalThis.KeyboardEvent) => {
      if (!latest.current.modifier || !isModifierKey(e.key)) return;
      clearTimeout(s.openTimer);
      s.openTimer = undefined;
      const st = now.current;
      if (!st.open || st.pinned || s.overCard) return;
      // On its way to the card: the grace of a pointer leaving.
      if (s.aiming) scheduleClose();
      else card.close();
    };
    const onDown = (e: PointerEvent) => {
      // A press on a trigger is the trigger's (it selects, it opens).
      if (now.current.open && !now.current.pinned && hitOf(e.target)) card.close();
    };
    const onBlur = () => {
      s.hit = undefined;
      clearWatch();
      if (now.current.open && !now.current.pinned) card.close();
    };
    document.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      clearWatch();
    };
    // clearWatch only touches the ref.
  }, [watched, card]);

  // A trigger of `triggers` says which card is about it.
  useEffect(() => {
    const el = anchorRef.current;
    if (!triggers || !open || !el) return;
    el.setAttribute('aria-details', id);
    return () => el.removeAttribute('aria-details');
  }, [triggers, open, current, id]);

  // The card's root, listened to whole (its edges and scroll bar too).
  const events = useRef<CardEvents>({ enter: () => {}, leave: () => {}, press: () => {} });
  events.current = watched
    ? {
        enter: () => {
          w.current.overCard = true;
          w.current.aiming = false;
          clearTimeout(w.current.closeTimer);
          w.current.closeTimer = undefined;
        },
        leave: () => {
          w.current.overCard = false;
          if (now.current.open && !now.current.pinned) {
            clearTimeout(w.current.closeTimer);
            w.current.closeTimer = setTimeout(() => {
              w.current.closeTimer = undefined;
              if (!w.current.overCard && !now.current.pinned) card.close();
            }, HOVER_CLOSE_MS);
          }
        },
        press: () => {
          if (now.current.open && !now.current.pinned) card.pin(false);
        },
      }
    : {
        enter: hover.anchor.onPointerEnter,
        leave: hover.anchor.onPointerLeave,
        press: () => {
          if (now.current.open && !now.current.pinned) card.pin(false);
        },
      };

  const own = (children?.props ?? {}) as Record<string, unknown>;
  const action = hasAction ?? (modifier || typeof own.onClick === 'function');
  const { ref: passedRef, ...rest } = passed as { ref?: Ref<HTMLElement> };
  const childOwnRef = own.ref as Ref<HTMLElement> | undefined;
  const setChild = useMemo(
    () =>
      mergeRefs(childOwnRef, passedRef, (el: HTMLElement | null) => {
        childRef.current = el;
        if (!triggers && !point) anchorRef.current = el;
      }),
    [childOwnRef, passedRef, triggers, point],
  );
  const ours = disabled
    ? {}
    : {
        ...(watched
          ? {}
          : {
              onPointerEnter: (e: ReactPointerEvent) => {
                w.current.over = true;
                hover.anchor.onPointerEnter(e);
              },
              onPointerLeave: (e: ReactPointerEvent) => {
                w.current.over = false;
                hover.anchor.onPointerLeave(e);
              },
            }),
        onClick() {
          if (action || (now.current.open && now.current.pinned)) card.close();
          else card.pin(true);
        },
        onKeyDown(e: KeyboardEvent) {
          if (e.defaultPrevented || e.key !== 'ArrowDown' || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          e.preventDefault();
          card.pin(true);
        },
        ...(action
          ? { 'aria-keyshortcuts': CARD_KEY, 'aria-details': open ? id : undefined }
          : { 'aria-haspopup': 'dialog' as const, 'aria-expanded': open, 'aria-controls': open ? id : undefined }),
      };
  let trigger: ReactNode = null;
  if (children) {
    const merged = mergeProps(own, rest, ours) as Record<string, unknown>;
    merged.ref = setChild;
    trigger = cloneElement(children, merged);
  }

  const state: HoverCardState = { pinned, close: card.close, trigger: triggers ? current : undefined };
  const shownTitle = typeof title === 'function' ? title(state) : title;
  const head =
    title !== undefined || onPinAsPanel || onOpenInPane ? (
      <div className="ui-hover-card-head">
        <div className="ui-hover-card-title">{shownTitle}</div>
        {onPinAsPanel && (
          <IconButton
            icon={PanelRight}
            label={t('ui.hoverCard.pinAsPanel')}
            data-hover-card-action="panel"
            onPress={() => {
              onPinAsPanel(state.trigger);
              card.close();
            }}
          />
        )}
        {onOpenInPane && (
          <IconButton
            icon={SquareArrowOutUpLeft}
            label={t('ui.hoverCard.openInPane')}
            data-hover-card-action="pane"
            onPress={() => {
              onOpenInPane(state.trigger);
              card.close();
            }}
          />
        )}
        <IconButton icon={X} label={t('ui.hoverCard.close')} data-hover-card-action="close" onPress={() => card.close()} />
      </div>
    ) : null;

  return (
    <>
      {trigger}
      <Popover
        open={open && !disabled && (!triggers || current !== undefined)}
        anchor={point ?? anchorRef}
        onClose={() => card.close()}
        placement={placement}
        label={label}
        focus={focus}
        escape={pinned ? true : 'focused'}
        layer="tooltip"
        id={id}
        className={`ui-hover-card ${className ?? ''}`.trim()}
        data-pinned={pinned ? '' : undefined}
      >
        <Body events={events}>
          {head}
          {typeof content === 'function' ? content(state) : content}
        </Body>
      </Popover>
    </>
  );
}

interface CardEvents {
  enter(e: PointerEvent): void;
  leave(e: PointerEvent): void;
  press(): void;
}

/** The card's content. It listens on the card's root itself, so the
 * pointer on its border or scroll bar is on the card; and keeps its
 * pointer presses from the trigger's row (a marquee), as the popover does
 * its clicks. */
function Body({ events, children }: { events: RefObject<CardEvents>; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current?.closest<HTMLElement>('.ui-hover-card');
    if (!root) return;
    const enter = (e: PointerEvent) => events.current.enter(e);
    const leave = (e: PointerEvent) => events.current.leave(e);
    const press = () => events.current.press();
    root.addEventListener('pointerenter', enter);
    root.addEventListener('pointerleave', leave);
    root.addEventListener('pointerdown', press);
    return () => {
      root.removeEventListener('pointerenter', enter);
      root.removeEventListener('pointerleave', leave);
      root.removeEventListener('pointerdown', press);
    };
  }, [events]);
  return (
    <div ref={ref} className="ui-hover-card-body" onPointerDown={stop}>
      {children}
    </div>
  );
}

const stop = (e: ReactPointerEvent) => e.stopPropagation();
