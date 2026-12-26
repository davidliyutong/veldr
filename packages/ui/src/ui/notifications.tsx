import { isHtmlElement, isDomNode, useWindow, windowLocal } from '../window';
// The window's notification area (the stack's top layer, overlay.ts): one
// region at the bottom right of each window, drawn above dialogs and usable
// while one is open, holding the requests that wait for an answer
// (RequestStack of RequestCard: an agent's approval, a vault read) above
// the toasts (ui/toast.ts). The page mounts one NotificationRegion per
// window with its toasts; a feature puts its request cards in it with a
// RequestStack, from wherever it renders.
//
// - It is the stack's while it shows something: drawn at the notification
//   layer, a press in it closes popovers under it but never a dialog, and
//   Escape is its own only while the keyboard is in it, so a terminal
//   behind it keeps its Escape.
// - Escape in it answers nothing and dismisses nothing: it gives the
//   keyboard back to what had it before it came in (a request is answered
//   by its buttons only, never implicitly; a toast leaves by its time or
//   its dismiss button). When what had the keyboard in it goes (a card
//   answered, a toast dismissed) the keyboard goes back the same way.
// - The toasts' time stops while the pointer or the keyboard is in the
//   region (onHold), cards included, so an Undo or an answer does not leave
//   while the user reaches for it.
// - Each toast is an edge float (data-float="edge": a native view gives way
//   to it), each stack of requests a plain one (a view under it hides).
//
// React Aria's useToastRegion is not used: it drives the toasts' timers
// through React Stately's queue, while the pause here must hold what ends
// with a toast (a closed pane's terminals, the store's ToastAction.hold).
// Its semantics are kept: a labelled region, programmatically focusable,
// marked as a top layer (data-react-aria-top-layer) for React Aria's
// overlays, pausing while hovered or focused within, the keyboard handed
// back. While it shows something it is one of the window's regions F6 goes
// through (useRegion), the last of them.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, CircleCheck, TriangleAlert, X } from 'lucide-react';
import { t } from '../i18n/kit';
import { IconButton, IconButtonSize } from './IconButton';
import { useFloatSurface, useOverlay } from './overlay';
import { exitDuration } from './presence';
import type { KitToast, KitToastKind } from './toast';
import { useHistoryShown } from './notifyHistory';
import { useRegion } from './useRegion';

type Data = { [key: `data-${string}`]: string | number | boolean | undefined };

// ---- the window's one region (a module: each window has its own) ----

const notificationState = windowLocal(() => {
  const state = { owner: undefined as object | undefined, requestSlot: null as HTMLElement | null, stacks: 0 };
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const fn of [...listeners]) fn();
  };
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  };

  function publishSlot(el: HTMLDivElement | null) {
    if (state.requestSlot === el) return;
    state.requestSlot = el;
    changed();
  }

  return { state, subscribe, changed, publishSlot };
});
export interface NotificationRegionProps {
  /** The window's toasts, oldest first: the newest is drawn at the bottom. */
  toasts: readonly KitToast[];
  /** A toast's dismiss button, and its action (which dismisses it too). */
  onDismiss(id: number): void;
  /** A toast's action is being taken (before onDismiss): the history
   * tells it apart from a dismissal (notifyHistory.ts). */
  onAction?(id: number): void;
  /** The pointer or the keyboard came into the region (true) or left it:
   * the toasts' time stops while it is in. */
  onHold?(held: boolean): void;
  /** The window has no status bar: the region sits in its very corner. */
  corner?: boolean;
}

/** The window's notification area; mount one per window. A second one
 * mounted while the first is draws nothing. */
export function NotificationRegion(props: NotificationRegionProps) {
  const { state, subscribe, changed, publishSlot } = notificationState(useWindow());
  const [me] = useState(() => ({}));
  const mine = useSyncExternalStore(
    subscribe,
    () => state.owner === undefined || state.owner === me,
    () => true,
  );
  const hasRequests = useSyncExternalStore(
    subscribe,
    () => state.stacks > 0,
    () => false,
  );
  // Claimed when free (after a first one went), given up when unmounted.
  useLayoutEffect(() => {
    if (state.owner === undefined) {
      state.owner = me;
      changed();
    }
  });
  useLayoutEffect(
    () => () => {
      if (state.owner !== me) return;
      state.owner = undefined;
      changed();
    },
    [me],
  );
  if (!mine) return null;
  return <RegionFrame {...props} requests={hasRequests} slot={publishSlot} />;
}

/** Requests waiting for an answer, as a group of the window's notification
 * area (RequestCard each), above its toasts. Rendered anywhere (a plugin's
 * overlay), it is drawn in the region; a page without one (a test) draws a
 * region of its own for it. Render it only while it has cards. */
export function RequestStack({ label, children, ...data }: { label: string; children: ReactNode } & Data) {
  const { state, subscribe, changed } = notificationState(useWindow());
  const floatRef = useFloatSurface<HTMLDivElement>();
  const slot = useSyncExternalStore(
    subscribe,
    () => state.requestSlot,
    () => null,
  );
  useLayoutEffect(() => {
    state.stacks++;
    changed();
    return () => {
      state.stacks--;
      changed();
    };
  }, []);
  const cards = <IconButtonSize.Provider value="sm">{children}</IconButtonSize.Provider>;
  if (slot)
    return createPortal(
      <div ref={floatRef} {...data} className="ui-request-stack" role="group" aria-label={label} data-float="">
        {cards}
      </div>,
      slot,
    );
  const group = (
    <div ref={floatRef} {...data} className="ui-request-stack" role="group" aria-label={label} data-float="">
      {cards}
    </div>
  );
  return <RegionFrame toasts={NO_TOASTS} onDismiss={() => {}} requests inline={group} />;
}

const NO_TOASTS: readonly KitToast[] = [];

const ICONS: Partial<Record<KitToastKind, typeof CircleAlert>> = {
  success: CircleCheck,
  warning: TriangleAlert,
  error: CircleAlert,
};

/** A toast drawn: the list's, or one gone from it that plays its exit. */
interface Drawn {
  toast: KitToast;
  /** When it left the list (Date.now()); undefined while in it. */
  left?: number;
}

/** The toasts to draw: the list's, and those that left it while their exit
 * plays (--ds-motion-exit, presence.tsx), each where it was; with reduced
 * motion, or no stylesheet, one that leaves is gone at once. */
function useLeaving(toasts: readonly KitToast[]): Drawn[] {
  const doc = useWindow()?.document;
  const [drawn, setDrawn] = useState<Drawn[]>(() => toasts.map((toast) => ({ toast })));
  const [seen, setSeen] = useState(toasts);
  if (seen !== toasts) {
    // Decided in the render that removes it, so it never vanishes for a frame.
    setSeen(toasts);
    const now = new Map(toasts.map((x) => [x.id, x]));
    const ms = exitDuration(doc);
    const at = Date.now();
    const next: Drawn[] = [];
    for (const d of drawn) {
      const live = now.get(d.toast.id);
      if (live) next.push({ toast: live });
      else if (d.left !== undefined) next.push(d);
      else if (ms > 0) next.push({ toast: d.toast, left: at });
    }
    const had = new Set(drawn.map((d) => d.toast.id));
    for (const x of toasts) if (!had.has(x.id)) next.push({ toast: x });
    setDrawn(next);
  }
  // The first exit to end removes all that ended by then.
  useEffect(() => {
    const left = drawn.flatMap((d) => (d.left === undefined ? [] : [d.left]));
    if (!left.length) return;
    const ms = exitDuration(doc);
    const timer = setTimeout(
      () => {
        const at = Date.now();
        setDrawn((cur) => cur.filter((d) => d.left === undefined || at - d.left < ms));
      },
      Math.max(0, Math.min(...left) + ms - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [drawn, doc]);
  return drawn;
}

function ToastView({
  toast,
  leaving,
  onDismiss,
  onAction,
}: {
  toast: KitToast;
  leaving: boolean;
  onDismiss(id: number): void;
  onAction?(id: number): void;
}) {
  const floatRef = useFloatSurface<HTMLDivElement>();
  const kind = toast.kind ?? 'info';
  const Icon = ICONS[kind];
  return (
    <div
      ref={floatRef}
      className="ui-toast"
      data-toast={toast.id}
      data-kind={kind}
      data-state={leaving ? 'closed' : 'open'}
      role={kind === 'error' ? 'alert' : 'status'}
      data-float="edge"
      {...(leaving ? { inert: true, 'aria-hidden': true } : {})}
    >
      {Icon && <Icon aria-hidden className="ui-toast-icon" />}
      <span className="ui-toast-msg">{toast.msg}</span>
      {toast.action && (
        <button
          type="button"
          className="sm"
          data-toast-action=""
          onClick={() => {
            onAction?.(toast.id);
            toast.action!.run();
            onDismiss(toast.id);
          }}
        >
          {toast.action.label}
        </button>
      )}
      <IconButton icon={X} label={t('toast.dismiss')} onPress={() => onDismiss(toast.id)} data-action="dismiss" />
    </div>
  );
}

const lost = (el: Element | null) => !el || el === el.ownerDocument.body || !el.isConnected;

function RegionFrame({
  toasts,
  onDismiss,
  onAction,
  onHold,
  corner,
  requests,
  slot,
  inline,
}: NotificationRegionProps & {
  /** It holds request cards. */
  requests: boolean;
  /** Told the element its request stacks go to (the window's region). */
  slot?: (el: HTMLDivElement | null) => void;
  /** A stack drawn in place (a region of a stack's own). */
  inline?: ReactNode;
}) {
  const document = useWindow()?.document;

  // The notification history shows where the toasts are: they give way to
  // it, their time stopped, and come back when it closes.
  const yielded = useHistoryShown();
  const shownToasts = yielded ? NO_TOASTS : toasts;
  const open = shownToasts.length > 0 || requests;
  const drawn = useLeaving(shownToasts);
  const region = useRef<HTMLElement | null>(null);
  // What had the keyboard before it came into the region.
  const outside = useRef<HTMLElement | null>(null);
  const hovered = useRef(false);
  const focused = useRef(false);
  const held = useRef(false);
  const hold = useRef(onHold);
  hold.current = onHold;

  const yieldedNow = useRef(yielded);
  yieldedNow.current = yielded;
  const update = () => {
    const now = hovered.current || focused.current || yieldedNow.current;
    if (now === held.current) return;
    held.current = now;
    hold.current?.(now);
  };

  /** Gives the keyboard back to what had it before; false when that is gone. */
  const giveBack = (): boolean => {
    const el = outside.current;
    outside.current = null;
    focused.current = false;
    update();
    if (!el || !el.isConnected) return false;
    el.focus({ preventScroll: true });
    return el.ownerDocument.activeElement === el;
  };

  const overlay = useOverlay<HTMLElement>({
    layer: 'notification',
    open,
    float: 'edge',
    escape: 'focused',
    onClose: (reason) => {
      if (reason !== 'escape') return;
      if (!giveBack()) {
        const active = document.activeElement;
        if (isHtmlElement(active) && region.current?.contains(active)) active.blur();
      }
    },
    returnFocus: () => giveBack(),
  });
  const regionProps = useRegion(region, { label: t('ui.notifications'), enabled: open });

  // The history opened or closed: the clocks stop or run again.
  useEffect(() => {
    update();
    // update reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yielded]);
  // Emptied: nothing is under the pointer or has the keyboard any more
  // (removed elements say neither), and the clocks run again.
  useEffect(() => {
    if (open) return;
    hovered.current = false;
    focused.current = false;
    update();
  }, [open]);
  // Gone while held: the clocks run again.
  useEffect(
    () => () => {
      if (held.current) hold.current?.(false);
    },
    [],
  );

  // What had the keyboard in it went (a card answered, a toast dismissed):
  // the keyboard goes back. Browsers do not all say that an element that
  // had the keyboard was removed.
  useEffect(() => {
    const el = region.current;
    if (!el || typeof MutationObserver === 'undefined') return;
    const watch = new MutationObserver(() => {
      if (!focused.current) return;
      const active = document.activeElement;
      // A toast that leaves is inert while its exit plays.
      const leaving = !!active?.closest('[inert]');
      if (active && el.contains(active) && !leaving) return;
      if (lost(active) || leaving) giveBack();
      else {
        focused.current = false;
        update();
      }
    });
    watch.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert'] });
    return () => watch.disconnect();
  }, []);

  const ref = (el: HTMLElement | null) => {
    region.current = el;
    overlay.ref(el);
  };

  return createPortal(
    <section
      ref={ref}
      className="ui-notifications"
      data-notifications=""
      data-corner={corner || undefined}
      data-float="edge"
      data-react-aria-top-layer="true"
      tabIndex={-1}
      {...regionProps}
      onMouseEnter={() => {
        hovered.current = true;
        update();
      }}
      onMouseLeave={() => {
        hovered.current = false;
        update();
      }}
      onFocus={(e) => {
        const from = e.relatedTarget;
        if (isHtmlElement(from) && !e.currentTarget.contains(from)) outside.current = from;
        focused.current = true;
        update();
      }}
      onBlur={(e) => {
        const to = e.relatedTarget;
        if (isDomNode(to) && e.currentTarget.contains(to)) return;
        focused.current = false;
        update();
        if (to) return;
        // Removed while it had the keyboard, or leaving (inert while its
        // exit plays): give it back.
        const target = e.target;
        queueMicrotask(() => {
          if ((!target.isConnected || !!target.closest('[inert]')) && lost(document.activeElement)) giveBack();
        });
      }}
    >
      <div className="ui-notify-requests" ref={slot}>
        {inline}
      </div>
      <IconButtonSize.Provider value="sm">
        <div className="ui-toasts" data-toasts="">
          {drawn.map(({ toast, left }) => (
            <ToastView key={toast.id} toast={toast} leaving={left !== undefined} onDismiss={onDismiss} onAction={onAction} />
          ))}
        </div>
      </IconButtonSize.Provider>
    </section>,
    document.body,
  );
}

/** Resets the region's module state (tests). */
export function resetNotifications(): void {
  const { state, changed } = notificationState();
  state.owner = undefined;
  state.requestSlot = null;
  state.stacks = 0;
  changed();
}
