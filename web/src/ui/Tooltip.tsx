// The hint of a control: what it does, the key that does it, and why it
// cannot act now. It is the one way to show a hint; a native `title` is
// refused on DOM elements (web/scripts/kitRules.mjs), since the system draws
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

type Phase = 'hidden' | 'shown' | 'exiting';
interface View {
  phase: Phase;
  /** Shown at once after another (no fade in). */
  instant: boolean;
}
type Timer = ReturnType<typeof setTimeout>;

// Shared by every tooltip of the page.
/** The tooltip shown now. */
let shown: Tip | undefined;
/** The tooltip fading out, gone at once when another shows. */
let fading: Tip | undefined;
/** A tooltip hid less than the cooldown ago: the next shows at once. */
let warm = false;
let cooldownTimer: Timer | undefined;

function startCooldown() {
  warm = true;
  clearTimeout(cooldownTimer);
  cooldownTimer = setTimeout(() => {
    warm = false;
    cooldownTimer = undefined;
  }, TOOLTIP_TIMING.cooldown);
}

/** One trigger's tooltip: React Aria's TooltipTriggerState with our timing. */
class Tip {
  isOpen = false;
  private showTimer: Timer | undefined;
  private exitTimer: Timer | undefined;
  private readonly render: (view: View) => void;

  constructor(render: (view: View) => void) {
    this.render = render;
  }

  open(immediate = false) {
    this.cancelPending();
    if (this.isOpen) return;
    const quick = warm || (shown !== undefined && shown !== this);
    if (immediate || quick) this.show(quick);
    else
      this.showTimer = setTimeout(() => {
        this.showTimer = undefined;
        this.show(false);
      }, TOOLTIP_TIMING.delay);
  }

  close() {
    this.cancelPending();
    if (!this.isOpen) return;
    this.isOpen = false;
    if (shown === this) shown = undefined;
    startCooldown();
    // As the overlays: what the stylesheet's fade lasts (the motion tokens'
    // exit), none with reduced motion or without the stylesheet (a test).
    const ms = exitDuration();
    if (ms <= 0) return this.render({ phase: 'hidden', instant: false });
    this.render({ phase: 'exiting', instant: false });
    fading = this;
    this.exitTimer = setTimeout(() => this.gone(), ms);
  }

  /** Off the screen at once: a fade cut short, or replaced by another. */
  gone() {
    clearTimeout(this.exitTimer);
    this.exitTimer = undefined;
    this.isOpen = false;
    if (fading === this) fading = undefined;
    if (shown === this) shown = undefined;
    this.render({ phase: 'hidden', instant: false });
  }

  /** The trigger is unmounted. */
  dispose() {
    this.cancelPending();
    clearTimeout(this.exitTimer);
    if (fading === this) fading = undefined;
    if (shown === this) {
      shown = undefined;
      startCooldown();
    }
    this.isOpen = false;
  }

  private show(instant: boolean) {
    if (shown && shown !== this) shown.gone();
    if (fading && fading !== this) fading.gone();
    clearTimeout(this.exitTimer);
    this.exitTimer = undefined;
    if (fading === this) fading = undefined;
    shown = this;
    this.isOpen = true;
    warm = false;
    clearTimeout(cooldownTimer);
    cooldownTimer = undefined;
    this.render({ phase: 'shown', instant });
  }

  private cancelPending() {
    clearTimeout(this.showTimer);
    this.showTimer = undefined;
  }
}

/** Given to useTooltipTrigger in place of the trigger's ref: its Escape
 * listener does nothing without an element (see the header). */
const NO_REF: { current: null } = { current: null };

const hasContent = (n: ReactNode) => n !== undefined && n !== null && n !== false && n !== '';

/** Shows a hint for its one child, the trigger (see the header). */
export function Tooltip({ content, shortcut, command, disabledReason, placement = 'top', children }: TooltipProps) {
  const [view, setView] = useState<View>({ phase: 'hidden', instant: false });
  const [tip] = useState(() => new Tip(setView));
  useEffect(() => () => tip.dispose(), [tip]);
  const state: TooltipTriggerState = {
    isOpen: view.phase === 'shown',
    shouldSkipAnimation: view.instant,
    open: (immediate?: boolean) => tip.open(immediate),
    close: () => tip.close(),
  };
  const { triggerProps, tooltipProps } = useTooltipTrigger({}, state, NO_REF);
  const touchProps = useTouchLongPress(tip);
  const triggerRef = useRef<HTMLElement | null>(null);
  const childRef = (children.props as { ref?: Ref<HTMLElement> }).ref;
  const ref = useMemo(() => mergeRefs(childRef, triggerRef), [childRef]);
  const active = hasContent(content) || !!shortcut || !!command || disabledReason !== undefined;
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
  const [view, setView] = useState<View>({ phase: 'hidden', instant: false });
  const [tip] = useState(() => new Tip(setView));
  const [shown, setShown] = useState<{ seq: number; content: ReactNode }>();
  const anchor = useRef<HTMLElement | null>(null);
  const read = useRef(content);
  read.current = content;
  const id = useId();
  useEffect(() => () => tip.dispose(), [tip]);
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
    let press: { id: number; x: number; y: number; timer: Timer } | undefined;
    const targetOf = (e: Event) => {
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>(selector) : null;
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
    const cancel = () => {
      if (press) clearTimeout(press.timer);
      press = undefined;
    };
    const over = (e: globalThis.PointerEvent) => {
      // The hover a touch emulates is no rest of a pointer.
      if (e.pointerType === 'touch') return;
      const el = targetOf(e);
      if (el !== at && take(el)) tip.open();
    };
    // Gone from the place (to what is not in it, or out of the window).
    const out = (e: globalThis.PointerEvent) => {
      if (e.relatedTarget instanceof Node && root.contains(e.relatedTarget)) return;
      at = null;
      tip.close();
    };
    const down = (e: globalThis.PointerEvent) => {
      cancel();
      if (!longPress || e.pointerType !== 'touch' || !e.isPrimary) return;
      const el = targetOf(e);
      if (!el) return;
      press = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        timer: setTimeout(() => {
          press = undefined;
          if (!take(el)) return;
          tip.open(true);
          dropLateClick(el);
        }, TOOLTIP_TIMING.longPress),
      };
    };
    const move = (e: globalThis.PointerEvent) => {
      if (press && e.pointerId === press.id && Math.hypot(e.clientX - press.x, e.clientY - press.y) > TOUCH_SLOP) cancel();
    };
    // The keyboard on an element with a hint (not within one): at once, as
    // a Tooltip's trigger focused from the keyboard.
    const focusIn = (e: FocusEvent) => {
      const el = e.target instanceof HTMLElement && e.target.matches(selector) && root.contains(e.target) ? e.target : null;
      if (el && focusVisible(el) && take(el)) tip.open(true);
    };
    const focusOut = (e: FocusEvent) => {
      if (at === null || e.target !== at) return;
      at = null;
      tip.close();
    };
    root.addEventListener('pointerover', over);
    root.addEventListener('pointerout', out);
    root.addEventListener('pointerdown', down);
    root.addEventListener('pointermove', move);
    root.addEventListener('pointerup', cancel);
    root.addEventListener('pointercancel', cancel);
    root.addEventListener('focusin', focusIn);
    root.addEventListener('focusout', focusOut);
    return () => {
      cancel();
      tip.close();
      root.removeEventListener('pointerover', over);
      root.removeEventListener('pointerout', out);
      root.removeEventListener('pointerdown', down);
      root.removeEventListener('pointermove', move);
      root.removeEventListener('pointerup', cancel);
      root.removeEventListener('pointercancel', cancel);
      root.removeEventListener('focusin', focusIn);
      root.removeEventListener('focusout', focusOut);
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
  const [view, setView] = useState<View>({ phase: 'hidden', instant: false });
  const [tip] = useState(() => new Tip(setView));
  const [shown, setShown] = useState<{ content: ReactNode; key: string | number | undefined }>();
  const id = useId();
  useEffect(() => () => tip.dispose(), [tip]);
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
  // React Aria owns normal placement. Recheck it after a reposition and
  // whenever a native view moves, including while the hint fades out.
  useLayoutEffect(() => {
    const el = overlayRef.current;
    const trigger = triggerRef.current;
    if (!el || !trigger) return;
    return positionNativeHint(el, trigger);
  });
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
function useTouchLongPress(tip: Tip) {
  const press = useRef<{ id: number; x: number; y: number; timer: Timer } | undefined>(undefined);
  const cancel = () => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = undefined;
  };
  useEffect(
    () => () => {
      if (press.current) clearTimeout(press.current.timer);
    },
    [],
  );
  return {
    onPointerDown(e: PointerEvent) {
      cancel();
      if (e.pointerType !== 'touch' || !e.isPrimary) return;
      const target = e.currentTarget;
      press.current = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        timer: setTimeout(() => {
          press.current = undefined;
          tip.open(true);
          dropLateClick(target);
        }, TOOLTIP_TIMING.longPress),
      };
    },
    onPointerMove(e: PointerEvent) {
      const p = press.current;
      if (p && e.pointerId === p.id && Math.hypot(e.clientX - p.x, e.clientY - p.y) > TOUCH_SLOP) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
  };
}

/** A long press that showed a tooltip is no press of the trigger: the click
 * a browser may still send when the touch ends is dropped before any
 * handler sees it, and so is the context menu a long press may open. */
function dropLateClick(target: Element) {
  const drop = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    end();
  };
  const noMenu = (e: Event) => e.preventDefault();
  let timer: Timer | undefined;
  const end = () => {
    clearTimeout(timer);
    window.removeEventListener('click', drop, true);
    target.removeEventListener('contextmenu', noMenu);
    window.removeEventListener('pointerdown', end, true);
    window.removeEventListener('pointerup', later, true);
    window.removeEventListener('pointercancel', later, true);
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(end, LATE_CLICK);
  };
  window.addEventListener('click', drop, true);
  target.addEventListener('contextmenu', noMenu);
  // A new touch is a new press; the late click comes soon after the end.
  window.addEventListener('pointerdown', end, true);
  window.addEventListener('pointerup', later, true);
  window.addEventListener('pointercancel', later, true);
}
