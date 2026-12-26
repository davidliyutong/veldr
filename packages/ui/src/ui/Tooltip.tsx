import { isDomElement, isDomNode, isHtmlElement, useWindow, windowLocal } from '../window';
// The hint of a control: what it does, the key that does it, and why it
// cannot act now. It is the one way to show a hint; a native `title` is
// refused on DOM elements (renderer/scripts/kitRules.mjs), since the system draws
// it late, in its own look, never on keyboard focus or on touch screens, and
// with no room for a key or a reason.
//
// When it shows (TOOLTIP_TIMING):
// - the pointer resting on the trigger shows it after `delay`; leaving the
//   trigger hides it at once; moving within the trigger changes nothing;
// - once one has been shown and hidden, pointing at another trigger within
//   `cooldown` shows that one at once (running along a toolbar), and so
//   does pointing at another while one shows;
// - keyboard focus (focus-visible) shows it at once; Escape and pressing
//   the trigger hide it;
// - on touch screens a long press shows it and a tap anywhere hides it; a
//   tap still presses the trigger, a long press does not.
// One tooltip shows at a time.
//
// React Aria's useTooltipTrigger and useTooltip give the events and the
// ARIA wiring (aria-describedby on the trigger while it shows), driven by a
// trigger state of our own (Tip): React Stately's useTooltipTriggerState
// ties its cooldown to its close delay (max(500, closeDelay)), so a 600 ms
// cooldown would keep every tooltip 600 ms after the pointer left.
// useTooltipTrigger's own Escape listener (on the document,
// capturing, stopping the key) would take Escape from a terminal that has
// the keyboard while a tooltip shows under the pointer, so it gets no ref,
// which turns that listener off, and ours lets the key go on. The long press
// is ours too: React Aria's useLongPress rides on usePress, whose handlers
// stop the propagation of every press and click on the trigger, which would
// keep a row's or the page's own handlers from them.
import {
  cloneElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { mergeProps, mergeRefs, useOverlayPosition, useTooltip, useTooltipTrigger } from 'react-aria';
import type { TooltipTriggerState } from 'react-stately';
import { positionNativeHint } from '../lib/nativeHints';
import { disabledReasonText, type DisabledReason } from './disabled';
import { useOverlay } from './overlay';
import { exitDuration } from './presence';

/** When tooltips show and hide (ms). */
export const TOOLTIP_TIMING = {
  /** The pointer at rest on a trigger shows its tooltip after this. */
  delay: 500,
  /** For this long after a tooltip hid, another trigger's shows at once. */
  cooldown: 600,
  /** A touch held this long shows the tooltip (React Aria's useLongPress
   * threshold). */
  longPress: 500,
} as const;

/** How far a touch may move and still be a long press (px). */
const TOUCH_SLOP = 10;
/** How long after a long press ends a click of it may still come (ms). */
const LATE_CLICK = 100;

export type TooltipPlacement = 'top' | 'bottom' | 'left' | 'right';

export interface TooltipProps {
  /** What the trigger does or is. */
  content?: ReactNode;
  /** A key as it is shown ("⌘K"), beside the content. */
  shortcut?: string;
  /** The command whose key is shown (configureTooltips finds it). */
  command?: string;
  /** Why the trigger cannot act now, under the content; the trigger takes
   * disabledTriggerProps(reason) in place of `disabled`. */
  disabledReason?: DisabledReason;
  /** Where it shows, above by default; it flips when there is no room. */
  placement?: TooltipPlacement;
  /** The trigger: one element, a DOM element or a component that passes
   * the props and the ref it is given to one. */
  children: ReactElement;
}

let shortcutOf: (command: string) => string = () => '';

/** What the page tells the tooltips: the key of a command (the desktop UI's
 * keymap.ts keyHint). The kit cannot import the keymap, which brings the
 * plugins with it, while the Mobile PWA imports the kit; without it a
 * command shows no key. */
export function configureTooltips(config: { shortcut(command: string): string }): void {
  shortcutOf = (command) => config.shortcut(command);
}

type View = { phase: 'hidden' | 'exiting'; instant: false } | { phase: 'shown'; instant: boolean };
type Timer = ReturnType<typeof setTimeout>;
type Slot = { tip: Tip; phase: 'pending' | 'exiting'; timer: Timer } | { tip: Tip; phase: 'shown' };

const hidden = { phase: 'hidden', instant: false } as const;
type Tip = { open(immediate?: boolean): void; close(dispose?: boolean): void; render: (view: View) => void };
const tips = windowLocal((win) => {
  // One window, one hint. Replacing a trigger also cancels any delayed show.
  let slot: Slot | undefined;
  let cooldown: Timer | undefined;

  function replace(next?: Slot) {
    const old = slot;
    slot = next;
    if (!old) return;
    if (old.phase !== 'shown') clearTimeout(old.timer);
    if (old.phase !== 'pending' && old.tip !== next?.tip) old.tip.render(hidden);
  }

  class Tip {
    constructor(readonly render: (view: View) => void) {}

    open(immediate = false) {
      if (slot?.tip === this && (slot.phase === 'shown' || (slot.phase === 'pending' && !immediate))) return;
      const instant = cooldown !== undefined || slot?.phase === 'shown';
      const show = () => {
        clearTimeout(cooldown);
        cooldown = undefined;
        replace({ tip: this, phase: 'shown' });
        this.render({ phase: 'shown', instant });
      };
      if (immediate || instant) show();
      else replace({ tip: this, phase: 'pending', timer: setTimeout(show, TOOLTIP_TIMING.delay) });
    }

    close(dispose = false) {
      if (slot?.tip !== this) return;
      if (slot.phase === 'shown') {
        cooldown = setTimeout(() => {
          cooldown = undefined;
        }, TOOLTIP_TIMING.cooldown);
        const ms = dispose ? 0 : exitDuration(win?.document);
        if (ms > 0) {
          replace({ tip: this, phase: 'exiting', timer: setTimeout(() => replace(), ms) });
          this.render({ phase: 'exiting', instant: false });
          return;
        }
      } else if (slot.phase === 'exiting' && !dispose) return;
      replace();
    }
  }

  return Tip;
});
function useTip() {
  const Tip = tips(useWindow());
  const [view, setView] = useState<View>(hidden);
  const [tip] = useState(() => new Tip(setView));
  useEffect(() => () => tip.close(true), [tip]);
  return { view, tip };
}

/** Given to useTooltipTrigger in place of the trigger's ref: its Escape
 * listener does nothing without an element (see the header). */
const NO_REF: { current: null } = { current: null };

const hasContent = (n: ReactNode) => n !== undefined && n !== null && n !== false && n !== '';

/** Shows a hint for its one child, the trigger (see the header). */
export function Tooltip({ content, shortcut, command, disabledReason, placement = 'top', children }: TooltipProps) {
  const { tip, view } = useTip();
  const state: TooltipTriggerState = {
    isOpen: view.phase === 'shown',
    shouldSkipAnimation: view.instant,
    open: (immediate?: boolean) => tip.open(immediate),
    close: () => tip.close(),
  };
  const { triggerProps, tooltipProps } = useTooltipTrigger({}, state, NO_REF);
  const triggerRef = useRef<HTMLElement | null>(null);
  const childRef = (children.props as { ref?: Ref<HTMLElement> }).ref;
  const ref = useMemo(() => mergeRefs(childRef, triggerRef), [childRef]);
  const active = hasContent(content) || !!shortcut || !!command || disabledReason !== undefined;
  const touchProps = useTouchLongPress(tip, active);
  useEffect(() => {
    if (!active) tip.close();
  }, [active, tip]);
  if (!active) return children;
  const own = children.props as Record<string, unknown>;
  const props = mergeProps(own, triggerProps, touchProps) as Record<string, unknown>;
  props.ref = ref;
  // The trigger's own description stays beside the tooltip's.
  props['aria-describedby'] = [own['aria-describedby'], triggerProps['aria-describedby']].filter(Boolean).join(' ') || undefined;
  return (
    <>
      {cloneElement(children, props)}
      {view.phase !== 'hidden' && (
        <Bubble
          tip={tip}
          view={view}
          id={tooltipProps.id}
          triggerRef={triggerRef}
          placement={placement}
          content={content}
          shortcut={shortcut}
          command={command}
          disabledReason={disabledReason}
        />
      )}
    </>
  );
}

export interface TooltipTargetsProps {
  /** The place whose elements have hints (a grid). */
  container: RefObject<HTMLElement | null>;
  /** Which of its elements have one (its cells). */
  selector: string;
  /** An element's hint, read when the pointer comes to it; nothing shows
   * none (a cell whose text fits). */
  content(el: HTMLElement): ReactNode;
  placement?: TooltipPlacement;
  /** A touch held on an element shows its hint (default); false where a
   * long press is the element's own (a grid cell's menu). */
  longPress?: boolean;
}

/** The hints of many elements of one place (the cells of a grid of
 * hundreds, the links of a document), with one listener for them all
 * rather than a Tooltip each: the element matching selector that the
 * pointer rests on, or a touch holds, shows content(el) as a Tooltip would,
 * with the same timing and one at a time. Focus within an element shows
 * nothing (a hint for a control is a Tooltip); an element that takes the
 * keyboard itself (a link) shows its hint when focused from the keyboard,
 * as a Tooltip's trigger does, and is described by it while it shows. */
export function TooltipTargets({ container, selector, content, placement = 'top', longPress = true }: TooltipTargetsProps) {
  const { tip, view } = useTip();
  const [shown, setShown] = useState<{ seq: number; content: ReactNode }>();
  const anchor = useRef<HTMLElement | null>(null);
  const read = useRef(content);
  read.current = content;
  const id = useId();
  // The element is described by its hint while it shows (aria-describedby),
  // as a Tooltip's trigger is.
  const describing = view.phase === 'shown' ? shown?.seq : undefined;
  useEffect(() => {
    const el = anchor.current;
    if (describing === undefined || !el) return;
    const own = el.getAttribute('aria-describedby');
    el.setAttribute('aria-describedby', own ? `${own} ${id}` : id);
    return () => {
      const left = (el.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .filter((x) => x && x !== id)
        .join(' ');
      if (left) el.setAttribute('aria-describedby', left);
      else el.removeAttribute('aria-describedby');
    };
  }, [describing, id]);
  useEffect(() => {
    const root = container.current;
    if (!root) return;
    let seq = 0;
    let at: HTMLElement | null = null;
    const targetOf = (e: Event) => {
      const el = isDomElement(e.target) ? e.target.closest<HTMLElement>(selector) : null;
      return el && root.contains(el) ? el : null;
    };
    /** Takes el as the element whose hint shows (or none): what it says now. */
    const take = (el: HTMLElement | null): boolean => {
      at = el;
      tip.close();
      const c = el ? read.current(el) : undefined;
      if (!el || !hasContent(c)) return false;
      anchor.current = el;
      setShown({ seq: ++seq, content: c });
      return true;
    };
    const touch = touchHold();
    const over = (e: globalThis.PointerEvent) => {
      // The hover a touch emulates is no rest of a pointer.
      if (e.pointerType === 'touch') return;
      const el = targetOf(e);
      if (el !== at && take(el)) tip.open();
    };
    // Gone from the place (to what is not in it, or out of the window).
    const out = (e: globalThis.PointerEvent) => {
      if (isDomNode(e.relatedTarget) && root.contains(e.relatedTarget)) return;
      at = null;
      tip.close();
    };
    const down = (e: globalThis.PointerEvent) => {
      const el = targetOf(e);
      touch.start(
        e,
        el
          ? () => {
              if (!root.contains(el) || !take(el)) return;
              tip.open(true);
              dropLateClick(el);
            }
          : undefined,
      );
    };
    // The keyboard on an element with a hint (not within one): at once, as
    // a Tooltip's trigger focused from the keyboard.
    const focusIn = (e: FocusEvent) => {
      const el = isHtmlElement(e.target) && e.target.matches(selector) && root.contains(e.target) ? e.target : null;
      if (el && focusVisible(el) && take(el)) tip.open(true);
    };
    const focusOut = (e: FocusEvent) => {
      if (at === null || e.target !== at) return;
      at = null;
      tip.close();
    };
    const listeners = new (root.ownerDocument.defaultView?.AbortController ?? AbortController)();
    const { signal } = listeners;
    root.addEventListener('pointerover', over, { signal });
    root.addEventListener('pointerout', out, { signal });
    root.addEventListener('focusin', focusIn, { signal });
    root.addEventListener('focusout', focusOut, { signal });
    if (longPress) {
      root.addEventListener('pointerdown', down, { signal });
      root.addEventListener('pointermove', touch.move, { signal });
      root.addEventListener('pointerup', touch.cancel, { signal });
      root.addEventListener('pointercancel', touch.cancel, { signal });
    }
    return () => {
      listeners.abort();
      touch.cancel();
      tip.close();
    };
  }, [container, selector, tip, longPress]);
  if (view.phase === 'hidden' || !shown) return null;
  return (
    <Bubble
      key={shown.seq}
      tip={tip}
      view={view}
      id={id}
      triggerRef={anchor}
      placement={placement}
      content={shown.content}
      shortcut={undefined}
      command={undefined}
      disabledReason={undefined}
    />
  );
}

export interface ControlledTooltipProps {
  /** Shown while non-empty; hides when empty/undefined. */
  content?: ReactNode;
  /** Element the tooltip anchors to. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Changes when the anchor moves to a new target/rect while open so the
   * bubble remounts and re-measures its position (retained during exit fade). */
  anchorKey?: string | number;
  placement?: TooltipPlacement;
}

/** A tooltip driven by external state (e.g. a hovered terminal link) rather
 * than pointer listeners on a single trigger element. */
export function ControlledTooltip({ content, anchorRef, anchorKey, placement = 'top' }: ControlledTooltipProps) {
  const { tip, view } = useTip();
  const [shown, setShown] = useState<{ content: ReactNode; key: string | number | undefined }>();
  const id = useId();
  const active = hasContent(content);
  useEffect(() => {
    if (active) {
      setShown({ content, key: anchorKey });
      tip.open(true);
    } else {
      tip.close();
    }
  }, [active, content, anchorKey, tip]);
  if (view.phase === 'hidden' || !shown || !hasContent(shown.content)) return null;
  return (
    <Bubble
      key={shown.key}
      tip={tip}
      view={view}
      id={id}
      triggerRef={anchorRef}
      placement={placement}
      content={shown.content}
      shortcut={undefined}
      command={undefined}
      disabledReason={undefined}
    />
  );
}

/** Whether an element has the keyboard's focus (not a click's): the
 * browser's own :focus-visible, as the kit's focus ring. */
function focusVisible(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return false;
  }
}

/** The tooltip itself, mounted only while it shows or fades out (placing
 * one keeps observers and listeners). */
function Bubble({
  tip,
  view,
  id,
  triggerRef,
  placement,
  content,
  shortcut,
  command,
  disabledReason,
}: {
  tip: Tip;
  view: View;
  id: string | undefined;
  triggerRef: { current: HTMLElement | null };
  placement: TooltipPlacement;
  content: ReactNode;
  shortcut: string | undefined;
  command: string | undefined;
  disabledReason: DisabledReason | undefined;
}) {
  const document = useWindow()?.document;

  const overlayRef = useRef<HTMLDivElement>(null);
  const { overlayProps, placement: side } = useOverlayPosition({
    targetRef: triggerRef,
    overlayRef,
    placement,
    offset: 6,
    containerPadding: 8,
    isOpen: true,
    onClose: () => tip.close(),
  });
  const posStyle = overlayProps.style;
  const posTop = posStyle?.top;
  const posBottom = posStyle?.bottom;
  const posLeft = posStyle?.left;
  const posRight = posStyle?.right;
  const posMaxHeight = posStyle?.maxHeight;
  // React Aria owns normal placement. Recheck it when React Aria repositions
  // or content changes, and keep the subscription alive while the hint fades out.
  useLayoutEffect(() => {
    const el = overlayRef.current;
    const trigger = triggerRef.current;
    if (!el || !trigger) return;
    return positionNativeHint(el, trigger);
  }, [triggerRef, side, posTop, posBottom, posLeft, posRight, posMaxHeight, content, shortcut, command, disabledReason]);
  const { tooltipProps } = useTooltip({ id });
  // In the stack, so that it is drawn above the overlay its trigger is in
  // (a button of a dialog): the tooltip layer alone lies under dialogs. It
  // takes no Escape, no press and never the keyboard.
  const overlay = useOverlay<HTMLDivElement>({
    layer: 'tooltip',
    trigger: triggerRef,
    onClose: () => tip.close(),
    escape: false,
    closeOnOutside: false,
    returnFocus: false,
  });
  const bubbleRef = useMemo(() => mergeRefs(overlayRef, overlay.ref), [overlay.ref]);
  const showing = view.phase === 'shown';
  useEffect(() => {
    if (!showing) return;
    // Escape hides without taking the key: whoever has the keyboard (a
    // terminal, a dialog) still gets it. A press anywhere hides (a tap
    // elsewhere after a long press).
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') tip.close();
    };
    const onDown = () => tip.close();
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [showing, tip]);
  // Read when it shows, so it is the key bound now.
  const key = shortcut || (command ? shortcutOf(command) : '');
  const reason = disabledReason === undefined ? undefined : disabledReasonText(disabledReason);
  const label = hasContent(content) ? content : reason;
  const below = hasContent(content) ? reason : undefined;
  if (!hasContent(label) && !key) return null;
  return createPortal(
    <div
      {...mergeProps(tooltipProps, overlayProps)}
      ref={bubbleRef}
      className="ui-tooltip"
      data-float="hint"
      data-placement={side ?? placement}
      data-instant={view.instant || undefined}
      data-exiting={view.phase === 'exiting' || undefined}
      style={overlayProps.style}
    >
      <span className="ui-tooltip-line">
        {hasContent(label) && <span className="ui-tooltip-label">{label}</span>}
        {key && <kbd className="ui-tooltip-key">{key}</kbd>}
      </span>
      {below && <span className="ui-tooltip-reason">{below}</span>}
    </div>,
    document.body,
  );
}

/** A touch held on the trigger shows its tooltip; one that moves, ends or
 * is taken by the browser (a scroll) before does nothing. */
function touchHold() {
  type Pointer = Pick<globalThis.PointerEvent, 'pointerId' | 'clientX' | 'clientY' | 'isPrimary' | 'pointerType'>;
  let press: { id: number; x: number; y: number; timer: Timer } | undefined;
  function cancel() {
    if (press) clearTimeout(press.timer);
    press = undefined;
  }
  return {
    cancel,
    start(e: Pointer, show?: () => void) {
      cancel();
      if (!show || e.pointerType !== 'touch' || !e.isPrimary) return;
      press = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        timer: setTimeout(() => {
          press = undefined;
          show();
        }, TOOLTIP_TIMING.longPress),
      };
    },
    move(e: Pointer) {
      if (press && e.pointerId === press.id && Math.hypot(e.clientX - press.x, e.clientY - press.y) > TOUCH_SLOP) cancel();
    },
  };
}

function useTouchLongPress(tip: Tip, active: boolean) {
  const [touch] = useState(touchHold);
  useEffect(() => touch.cancel, [touch, active]);
  return {
    onPointerDown(e: PointerEvent) {
      const target = e.currentTarget;
      touch.start(e, () => {
        if (!target.isConnected) return;
        tip.open(true);
        dropLateClick(target);
      });
    },
    onPointerMove: touch.move,
    onPointerUp: touch.cancel,
    onPointerCancel: touch.cancel,
  };
}

/** A long press that showed a tooltip is no press of the trigger: the click
 * a browser may still send when the touch ends is dropped before any
 * handler sees it, and so is the context menu a long press may open. */
function dropLateClick(target: Element) {
  const owner = target.ownerDocument.defaultView;
  if (!owner) return;
  const drop = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    end();
  };
  const noMenu = (e: Event) => e.preventDefault();
  let timer: Timer | undefined;
  const end = () => {
    clearTimeout(timer);
    owner.removeEventListener('click', drop, true);
    target.removeEventListener('contextmenu', noMenu);
    owner.removeEventListener('pointerdown', end, true);
    owner.removeEventListener('pointerup', later, true);
    owner.removeEventListener('pointercancel', later, true);
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(end, LATE_CLICK);
  };
  owner.addEventListener('click', drop, true);
  target.addEventListener('contextmenu', noMenu);
  // A new touch is a new press; the late click comes soon after the end.
  owner.addEventListener('pointerdown', end, true);
  owner.addEventListener('pointerup', later, true);
  owner.addEventListener('pointercancel', later, true);
}
