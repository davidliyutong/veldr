// A popover: a float anchored to an element (the button that opened it) or
// to a point (where the pointer was), the base of the kit's dropdowns,
// inline forms, hover cards and menus (docs/features/52-ui-components.md).
// It lies over the page in a portal on the body, in the overlay stack's
// popover layer (overlay.ts): Escape closes it, and so does a press outside
// it, its trigger and what was opened from it (a press on the trigger is
// the trigger's own: it toggles it); the keyboard then goes back where it
// was. React Aria places it (useOverlayPosition): below its anchor, start
// aligned, by default, flipped when there is no room, kept in the window;
// when what its anchor is in scrolls, it closes, since it would stay behind,
// except a popover holding a form (or keepOnScroll): what was typed would be
// lost, so it follows its anchor instead. It plays its exit, then leaves the
// page (Presence).
//
// The keyboard, when it opens (focus): its first field or control ('first')
// when it holds a form or was opened from the keyboard (usePopoverTrigger
// knows; whoever opens one otherwise says so), else the popover itself
// ('container'), so Escape and the keys of its content work without a
// control taking them; 'none' leaves it where it is (a hover card).
//
// Tab: a popover with a form (a field to type in) keeps the keyboard, and
// Tab goes round its controls (React Aria's focus manager, as Dialog), until
// Escape, a press outside or its own buttons close it. Any other popover
// sits in the tab order right after its trigger: Tab goes through its
// controls and, past the last, closes it and moves to what follows the
// trigger; Shift+Tab before the first closes it on the trigger. The
// keyboard put anywhere else outside it (a pane taking it) closes it too.
// Keys and presses in it are its own: they reach neither the page's
// shortcuts nor, through React, the trigger's row or list.
//
// usePopoverTrigger ties a button to one: it opens and closes it, says so
// (aria-expanded, aria-haspopup, aria-controls), and opens it on its first
// control when pressed from the keyboard (a click of detail 0).
import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { FocusScope, mergeRefs, useFocusManager, useOverlayPosition } from 'react-aria';
import { shownAs } from './folded';
import { escapeTop, useOverlay, type CloseReason } from './overlay';
import { Presence, PresenceContext } from './presence';

/** What a popover is anchored to: an element, or a point of the window
 * (CSS pixels from its top left corner), or a box of it from that point
 * (width and height: what is no element, a formula's rows in a terminal),
 * which it opens beside and flips around as it does an element. */
export type PopoverAnchor = RefObject<Element | null> | { x: number; y: number; width?: number; height?: number };

/** Why a popover closes: the stack's reasons (Escape, a press outside, a
 * command), the keyboard leaving it, or what its anchor is in scrolling. */
export type PopoverCloseReason = CloseReason | 'blur' | 'scroll';

/** Where it opens from its anchor (React Aria's placements; start and end
 * follow the writing direction). */
export type PopoverPlacement = 'bottom start' | 'bottom' | 'bottom end' | 'top start' | 'top' | 'top end' | 'start top' | 'end top';

/** Where the keyboard goes when it opens (see the header). */
export type PopoverFocus = 'first' | 'container' | 'none';

type Data = { [key: `data-${string}`]: string | undefined };

export interface PopoverProps extends Data {
  open: boolean;
  anchor: PopoverAnchor;
  onClose(reason: PopoverCloseReason): void;
  /** 'bottom start' by default. */
  placement?: PopoverPlacement;
  /** Its role: a dialog by default; a menu or a list its content draws as
   * one; 'none' for a hover card. */
  role?: 'dialog' | 'menu' | 'listbox' | 'none';
  /** Its accessible name. */
  label?: string;
  focus?: PopoverFocus;
  /** Whether a press outside closes it (default true). */
  closeOnOutside?: boolean;
  /** Whether Escape closes it: always (default), never, or 'focused', only
   * while the keyboard is in it or on its trigger (one the pointer's rest
   * opened, which leaves a terminal's Escape to the terminal). */
  escape?: boolean | 'focused';
  /** The element that opened it, when that is not its anchor (a row a
   * popover at the pointer is about): a press on it is not outside. */
  trigger?: RefObject<Element | null>;
  /** Its layer in the stack: the popovers' (default), or the hints' for a
   * hover card (HoverCard.tsx), which shares it with tooltips. */
  layer?: 'popover' | 'tooltip';
  /** Whether it follows its anchor when what the anchor is in scrolls,
   * rather than closing: by default while it holds a form (a field to type
   * in), whose text closing would lose. */
  keepOnScroll?: boolean;
  id?: string;
  className?: string;
  children: ReactNode;
}

type Spot = { x: number; y: number; width?: number; height?: number };
const isPoint = (a: PopoverAnchor): a is Spot => !('current' in a);

/** The gap between an element and the popover it anchors (px). */
const GAP = 4;
/** How near the window's edges it may come (px). */
const EDGE = 8;

/** Fields a form is typed into: a popover holding one keeps Tab. */
const FIELD =
  'form, textarea, select, [contenteditable]:not([contenteditable="false"]), input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="image"])';

const TABBABLE =
  'a[href], area[href], button, input:not([type="hidden"]), select, textarea, iframe, summary, [tabindex], [contenteditable]:not([contenteditable="false"])';

function tabbable(el: HTMLElement): boolean {
  if (el.tabIndex < 0 || el.matches(':disabled') || el.closest('[inert], [hidden]')) return false;
  const check = (el as HTMLElement & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
  return typeof check !== 'function' || check.call(el, { visibilityProperty: true });
}

/** What Tab reaches after from, among the controls of the region from is
 * in (the overlay it lies in, else the page outside every overlay), the
 * popover's own aside. */
function tabbableAfter(from: Element, popover: Element): HTMLElement | undefined {
  const region = from.closest('[data-float]');
  const scope = region ?? from.ownerDocument.body;
  const all = [...scope.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) => el === from || (!popover.contains(el) && !from.contains(el) && (region || !el.closest('[data-float]')) && tabbable(el)),
  );
  const at = all.indexOf(from as HTMLElement);
  if (at >= 0) return all[at + 1];
  // A trigger that takes no focus itself: the first control after it.
  return all.find((el) => from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/** A popover anchored to an element or a point, in the overlay stack (see
 * the header). */
export function Popover(props: PopoverProps) {
  return <Presence value={props.open}>{() => <Box {...props} />}</Presence>;
}

/** A point's popover is placed by the point and closes when the page
 * scrolls (the body holds it), or what its trigger is in. */
const BODY: RefObject<Element | null> = {
  get current() {
    return typeof document === 'undefined' ? null : document.body;
  },
};

type FocusManager = NonNullable<ReturnType<typeof useFocusManager>>;

/** Hands the focus manager of the FocusScope it is in to its owner. */
function ScopeHandle({ manager }: { manager: { current: FocusManager | undefined } }) {
  manager.current = useFocusManager() ?? undefined;
  return null;
}

function Box({
  anchor,
  onClose,
  placement = 'bottom start',
  role = 'dialog',
  label,
  focus,
  closeOnOutside = true,
  escape = true,
  trigger,
  layer = 'popover',
  keepOnScroll,
  id,
  className,
  children,
  open: _open,
  ...data
}: PopoverProps) {
  const point = isPoint(anchor) ? anchor : undefined;
  const element = point ? undefined : (anchor as RefObject<Element | null>);
  const triggerRef = trigger ?? element;
  // An anchor folded into a toolbar's "⋯" is placed at that "⋯" (folded.ts).
  const placedAt = useMemo<RefObject<Element | null> | undefined>(
    () =>
      element && {
        get current() {
          return shownAs(element.current);
        },
      },
    [element],
  );
  const closed = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Closed once, however many ways ask (Tab moving on, then the blur).
  const close = useRef((reason: PopoverCloseReason) => {
    if (closed.current) return;
    closed.current = true;
    onCloseRef.current(reason);
  }).current;
  const overlay = useOverlay<HTMLDivElement>({
    layer,
    trigger: triggerRef,
    onClose: (reason) => close(reason),
    closeOnOutside,
    escape,
  });
  const presence = useContext(PresenceContext);
  const box = useRef<HTMLDivElement | null>(null);
  const ref = useMemo(() => mergeRefs(box, overlay.ref), [overlay.ref]);
  const cycles = () => !!box.current?.querySelector(FIELD);
  // What its anchor is in scrolled: it follows (a form), or it closes.
  const follows = useRef<() => boolean>(() => false);
  follows.current = () => keepOnScroll ?? cycles();
  const reposition = useRef(() => {});
  const onScroll = useRef(() => {
    if (follows.current()) reposition.current();
    else close('scroll');
  }).current;
  const {
    overlayProps,
    placement: side,
    updatePosition,
  } = useOverlayPosition({
    targetRef: point ? (trigger ?? BODY) : placedAt!,
    overlayRef: box,
    placement,
    offset: point && !point.width && !point.height ? 0 : GAP,
    containerPadding: EDGE,
    shouldFlip: true,
    isOpen: presence !== 'closed',
    onClose: onScroll,
    getTargetRect: point ? () => pointRect(point) : undefined,
  });
  reposition.current = updatePosition;
  // The stack draws it at its layer's z-index, not React Aria's.
  const { zIndex: _z, ...style } = overlayProps.style ?? {};
  const manager = useRef<FocusManager | undefined>(undefined);

  useEffect(() => {
    const el = box.current;
    if (!el || (document.activeElement && el.contains(document.activeElement))) return;
    const mode = focus ?? (cycles() ? 'first' : 'container');
    if (mode === 'none') return;
    if (mode === 'first' && manager.current?.focusFirst({ tabbable: true })) return;
    el.focus({ preventScroll: true });
    // Once, as it opens.
  }, []);

  /** Tab past its last control (dir 1) or before its first (-1): it closes
   * and the keyboard goes on from its trigger. */
  const leave = (dir: 1 | -1) => {
    const from = triggerRef?.current;
    const to = from && box.current ? (dir > 0 ? tabbableAfter(from, box.current) : from) : undefined;
    if (to instanceof HTMLElement) to.focus({ preventScroll: true });
    close('blur');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Its keys stay in it, as a menu's and a list's do: no shortcuts of the
    // page while it has the keyboard, and none for the trigger's row or
    // list, whose handlers React would give them (a portal's events bubble
    // up the components).
    e.stopPropagation();
    const inside = box.current?.contains(e.target as Node) ?? false;
    if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      // The stack's listener on the document no longer sees it.
      e.preventDefault();
      escapeTop();
      return;
    }
    if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey || !inside) return;
    const m = manager.current;
    if (!m) return;
    e.preventDefault();
    const wrap = cycles();
    const opts = { tabbable: true, wrap };
    const next = e.shiftKey ? m.focusPrevious(opts) : m.focusNext(opts);
    if (next) return;
    if (wrap) box.current?.focus({ preventScroll: true });
    else leave(e.shiftKey ? -1 : 1);
  };

  return createPortal(
    <div
      {...data}
      ref={ref}
      id={id}
      className={`ui-popover ${className ?? ''}`.trim()}
      data-float=""
      {...overlay.props}
      role={role === 'none' ? undefined : role}
      aria-label={label}
      tabIndex={-1}
      data-placement={side ?? undefined}
      style={style}
      onKeyDown={onKeyDown}
      onBlur={(e) => {
        // The keyboard put elsewhere, out of it and of what it opened. Asked
        // where it is once the commit that moved it is over: an overlay
        // opened from it whose control has autoFocus takes the keyboard
        // before it registers as opened from it.
        if (!(e.relatedTarget instanceof Node)) return;
        queueMicrotask(() => {
          const at = document.activeElement;
          if (at && at !== document.body && !overlay.contains(at)) close('blur');
        });
      }}
      // Its presses are its own too (a row's click, a list's menu).
      onClick={stop}
      onDoubleClick={stop}
      onMouseDown={stop}
      onContextMenu={stop}
    >
      <FocusScope>
        <ScopeHandle manager={manager} />
        {children}
      </FocusScope>
    </div>,
    document.body,
  );
}

const stop = (e: MouseEvent) => e.stopPropagation();

function pointRect({ x, y, width = 0, height = 0 }: Spot): DOMRectReadOnly {
  return { x, y, left: x, top: y, right: x + width, bottom: y + height, width, height, toJSON: () => ({ x, y, width, height }) };
}

export interface PopoverTriggerOptions {
  /** What it opens (aria-haspopup): a dialog by default. */
  role?: 'dialog' | 'menu' | 'listbox';
  /** Called as it opens and closes. */
  onOpenChange?(open: boolean, reason?: PopoverCloseReason): void;
}

export interface PopoverTrigger<T extends HTMLElement> {
  open: boolean;
  setOpen(open: boolean): void;
  /** For a plain button. */
  triggerProps: {
    ref: RefObject<T | null>;
    'aria-haspopup': 'dialog' | 'menu' | 'listbox';
    'aria-expanded': boolean;
    'aria-controls': string | undefined;
    onClick(e: MouseEvent): void;
  };
  /** For an IconButton. */
  buttonProps: {
    ref: RefObject<T | null>;
    hasPopup: 'dialog' | 'menu' | 'listbox';
    expanded: boolean;
    controls: string | undefined;
    onPress(e: MouseEvent): void;
  };
  /** For the Popover it opens. */
  popoverProps: {
    open: boolean;
    anchor: RefObject<T | null>;
    id: string;
    role: 'dialog' | 'menu' | 'listbox';
    focus: PopoverFocus | undefined;
    onClose(reason: PopoverCloseReason): void;
  };
}

/** A button that opens and closes a popover (see the header). */
export function usePopoverTrigger<T extends HTMLElement = HTMLButtonElement>(options: PopoverTriggerOptions = {}): PopoverTrigger<T> {
  const { role = 'dialog', onOpenChange } = options;
  const [open, setOpenState] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const ref = useRef<T | null>(null);
  const id = useId();
  const change = useRef(onOpenChange);
  change.current = onOpenChange;
  const setOpen = (next: boolean, reason?: PopoverCloseReason) => {
    setOpenState(next);
    change.current?.(next, reason);
  };
  const toggle = (e: MouseEvent) => {
    // A click the keyboard made (Enter, Space) has no detail.
    setKeyboard(e.detail === 0);
    setOpen(!open);
  };
  const controls = open ? id : undefined;
  return {
    open,
    setOpen: (next) => setOpen(next),
    triggerProps: { ref, 'aria-haspopup': role, 'aria-expanded': open, 'aria-controls': controls, onClick: toggle },
    buttonProps: { ref, hasPopup: role, expanded: open, controls, onPress: toggle },
    popoverProps: {
      open,
      anchor: ref,
      id,
      role,
      focus: keyboard ? 'first' : undefined,
      onClose: (reason) => setOpen(false, reason),
    },
  };
}
