import { isDomElement, isDomNode, useWindow } from '../window';
// Hover leaves keyboard focus with the trigger. Pinning asks the overlay
// stack to handle Escape even when focus is elsewhere. A trigger with an
// action keeps its click and offers Alt+Down to pin the card.
// Watched triggers can share a card. A pointer moving toward it through
// another row keeps the original target until it rests on that row.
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
export const HOVER_OPEN_MS = 200;
export const HOVER_CLOSE_MS = 300;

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

const sameHit = (a?: Hit, b?: Hit) => a?.el === b?.el && a?.key === b?.key;

type CardView = { kind: 'closed' | 'hover'; key?: string } | { kind: 'pinned'; key?: string; focus: 'none' | 'container' };
type Delay = { kind: 'open' | 'switch' | 'close' | 'defer'; timer: ReturnType<typeof setTimeout> };

/** A card about its trigger (see the header). */
export function HoverCard(props: HoverCardProps) {
  const window = useWindow();
  const document = window?.document;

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
  const [view, setView] = useState<CardView>({ kind: 'closed' });
  const open = view.kind !== 'closed';
  const pinned = view.kind === 'pinned';
  const current = view.key;
  const childRef = useRef<HTMLElement | null>(null);
  const anchorRef = useRef<Element | null>(null);
  const w = useRef({
    last: undefined as Point | undefined,
    origin: undefined as Point | undefined,
    hit: undefined as Hit | undefined,
    overCard: false,
    aiming: false,
    pending: undefined as Delay | undefined,
  });
  const latest = useRef({ triggers, modifier, corridor, id });
  latest.current = { triggers, modifier, corridor, id };
  const now = useRef({ view, disabled, onOpenChange });
  now.current.disabled = disabled;
  now.current.onOpenChange = onOpenChange;
  const [card] = useState(() => {
    const s = w.current;
    const n = now.current;
    function cancel() {
      clearTimeout(s.pending?.timer);
      s.pending = undefined;
    }
    function after(kind: Delay['kind'], ms: number, run: () => void) {
      cancel();
      s.pending = {
        kind,
        timer: setTimeout(() => {
          s.pending = undefined;
          run();
        }, ms),
      };
    }
    function transition(next: CardView) {
      cancel();
      const wasOpen = n.view.kind !== 'closed';
      const isOpen = next.kind !== 'closed';
      if (!isOpen) s.aiming = false;
      if (!wasOpen && !isOpen) return;
      n.view = next;
      setView(next);
      if (wasOpen === isOpen) return;
      if (isOpen) cards.add(c);
      else cards.delete(c);
      n.onOpenChange?.(isOpen);
    }
    const hitOf = (target: EventTarget | null): Hit | undefined => {
      if (!isDomElement(target) || !target.isConnected) return undefined;
      const tr = latest.current.triggers;
      if (tr) {
        const el = target.closest(tr.selector);
        const key = el ? tr.key(el) : undefined;
        return el && key !== undefined ? { key, el } : undefined;
      }
      const el = childRef.current;
      return el && el.contains(target) ? { key: '', el } : undefined;
    };
    function show(hit?: Hit) {
      if (n.disabled || n.view.kind === 'pinned') return;
      // A list can remove or recycle the row while the pointer is still.
      if (hit && (!sameHit(hit, s.hit) || !sameHit(hit, hitOf(hit.el)))) return leave();
      if (aimingElsewhere(c)) {
        after('defer', HOVER_SWITCH_MS, () => show(hit));
        return;
      }
      claim(c, false);
      if (hit) anchorRef.current = hit.el;
      transition({ kind: 'hover', key: hit?.key });
    }
    function close() {
      // Keep the previous content mounted through the exit animation.
      transition({ kind: 'closed', key: n.view.key });
    }
    function enter() {
      cancel();
      if (n.view.kind === 'closed') after('open', HOVER_OPEN_MS, () => show());
    }
    function leave() {
      cancel();
      if (n.view.kind === 'hover') after('close', HOVER_CLOSE_MS, close);
    }
    const c = {
      hitOf,
      cancel,
      after,
      show,
      enter,
      leave,
      close,
      pinned: () => n.view.kind === 'pinned',
      aiming: () => n.view.kind === 'hover' && s.aiming,
      pin(takeKeyboard: boolean, hit?: Hit) {
        if (n.disabled) return;
        claim(c, true);
        if (hit) anchorRef.current = hit.el;
        const focus = takeKeyboard ? 'container' : 'none';
        if (n.view.kind !== 'closed' && takeKeyboard)
          (anchorRef.current?.ownerDocument ?? document).getElementById(id)?.focus({ preventScroll: true });
        transition({ kind: 'pinned', key: hit?.key ?? n.view.key, focus: n.view.kind === 'closed' ? focus : 'none' });
      },
    };
    return c;
  });

  useEffect(
    () => () => {
      cards.delete(card);
      card.cancel();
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
      show(key?: string) {
        const hit = key !== undefined ? find(key) : undefined;
        if (triggers && !hit) return;
        card.pin(true, hit);
      },
      close: () => card.close(),
      enter: card.enter,
      leave: card.leave,
    }),
    [card, triggers],
  );

  useEffect(() => {
    if (!watched) return;
    const s = w.current;
    const cardEl = () => document.getElementById(latest.current.id);
    const { hitOf } = card;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      const prev = s.last;
      const pt = { x: e.clientX, y: e.clientY };
      s.last = pt;
      const st = now.current.view;
      const box = cardEl();
      if (box && isDomNode(e.target) && box.contains(e.target)) {
        s.hit = undefined;
        s.overCard = true;
        s.aiming = false;
        card.cancel();
        return;
      }
      s.overCard = false;
      const hit = hitOf(e.target);
      const changed = !sameHit(hit, s.hit);
      s.hit = e.buttons ? undefined : hit;
      if (st.kind === 'pinned') return;
      if (e.buttons) return card.cancel();
      const rect = st.kind === 'hover' && box ? box.getBoundingClientRect() : undefined;
      s.aiming = !!(latest.current.corridor && rect && s.origin && inCorridor(pt, s.origin, rect) && towards(prev, pt, rect));
      if (hit && (!latest.current.modifier || modifierHeld(e))) {
        if (st.kind === 'closed') {
          s.origin = pt;
          if (changed || !s.pending)
            card.after('open', latest.current.modifier ? HOVER_MODIFIER_OPEN_MS : HOVER_OPEN_MS, () => card.show(hit));
        } else if (hit.key === st.key && hit.el === anchorRef.current) {
          card.cancel();
          s.origin = pt;
        } else {
          const switchTo = () => {
            s.origin = s.last;
            card.show(hit);
          };
          if (s.aiming) card.after('switch', HOVER_SWITCH_MS, switchTo);
          else switchTo();
        }
        return;
      }
      if (s.aiming || s.pending?.kind !== 'close') card.leave();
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
      if (!latest.current.modifier || !isModifierKey(e.key) || card.pinned() || !s.hit) return;
      card.cancel();
      if (now.current.view.kind === 'hover' && s.hit.key === now.current.view.key && s.hit.el === anchorRef.current) return;
      const r = s.hit.el.getBoundingClientRect();
      s.origin = s.last ?? { x: r.left, y: (r.top + r.bottom) / 2 };
      card.show(s.hit);
    };
    const onKeyUp = (e: globalThis.KeyboardEvent) => {
      if (!latest.current.modifier || !isModifierKey(e.key) || modifierHeld(e)) return;
      card.cancel();
      const st = now.current.view;
      if (st.kind !== 'hover' || s.overCard) return;
      // On its way to the card: the grace of a pointer leaving.
      if (s.aiming) card.leave();
      else card.close();
    };
    const onDown = (e: PointerEvent) => {
      // A press on a trigger is the trigger's (it selects, it opens).
      s.hit = undefined;
      if (s.pending?.kind !== 'close') card.cancel();
      if (now.current.view.kind === 'hover' && hitOf(e.target)) card.close();
    };
    const onBlur = () => {
      s.hit = undefined;
      card.cancel();
      if (now.current.view.kind === 'hover') card.close();
    };
    document.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      card.cancel();
    };
  }, [watched, card]);

  // A trigger of `triggers` says which card is about it.
  useEffect(() => {
    const el = anchorRef.current;
    if (!triggers || !open || !el) return;
    el.setAttribute('aria-details', id);
    return () => el.removeAttribute('aria-details');
  }, [triggers, open, view, id]);

  // The card's root, listened to whole (its edges and scroll bar too).
  const events = useRef<CardEvents>({ enter: () => {}, leave: () => {}, press: () => {} });
  events.current = {
    enter: (e) => {
      if (!watched && e.pointerType !== 'mouse') return;
      w.current.overCard = true;
      w.current.aiming = false;
      card.cancel();
    },
    leave: (e) => {
      if (!watched && e.pointerType !== 'mouse') return;
      w.current.overCard = false;
      card.leave();
    },
    press: () => {
      if (now.current.view.kind === 'hover') card.pin(false);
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
                if (e.pointerType === 'mouse') card.enter();
              },
              onPointerLeave: (e: ReactPointerEvent) => {
                if (e.pointerType === 'mouse') card.leave();
              },
            }),
        onClick() {
          if (action || card.pinned()) card.close();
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
        focus={view.kind === 'pinned' ? view.focus : 'none'}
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
