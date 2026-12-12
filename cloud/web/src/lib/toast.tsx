// The portal's toasts: the kit's (showToast, copyWithFeedback), drawn in the
// kit's notification area at the window's corner. Their time stops while
// the pointer or the keyboard is in the area, as the desktop app's.
import { useEffect, useSyncExternalStore } from 'react';
import { NotificationRegion } from '../../../../web/src/ui/notifications.tsx';
import { setToastSink, showToast, type KitToast, type KitToastAction, type KitToastKind } from '../../../../web/src/ui/toast.ts';

/** How long a toast stays when its caller names no time. */
export const TOAST_TTL = 4500;
/** The toasts shown at most at once: the oldest goes first. */
const MAX_TOASTS = 4;

interface Shown extends KitToast {
  /** Milliseconds it has left, and when it last started counting them. */
  left: number;
  since: number;
}

let toasts: Shown[] = [];
let held = false;
let nextId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
let snapshot: readonly KitToast[] = [];

function changed() {
  snapshot = toasts.map(({ id, msg, kind, action }) => ({ id, msg, kind, action }));
  for (const fn of [...listeners]) fn();
}

function arm(t: Shown) {
  clearTimeout(timers.get(t.id));
  t.since = Date.now();
  timers.set(
    t.id,
    setTimeout(() => dismiss(t.id), t.left),
  );
}

function dismiss(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  if (!toasts.some((t) => t.id === id)) return;
  toasts = toasts.filter((t) => t.id !== id);
  changed();
}

function hold(on: boolean) {
  if (held === on) return;
  held = on;
  for (const t of toasts) {
    if (on) {
      clearTimeout(timers.get(t.id));
      t.left = Math.max(0, t.left - (Date.now() - t.since));
    } else arm(t);
  }
}

function push(msg: string, action?: KitToastAction, ttl?: number, kind?: KitToastKind): number {
  const id = nextId++;
  const t: Shown = {
    id,
    msg,
    kind,
    action: action && { label: action.label, run: action.run },
    left: ttl ?? action?.ttl ?? TOAST_TTL,
    since: Date.now(),
  };
  while (toasts.length >= MAX_TOASTS) dismiss(toasts[0]!.id);
  toasts = [...toasts, t];
  if (!held) arm(t);
  changed();
  return id;
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** The window's notification area with the portal's toasts; it makes the
 * kit's toasts the portal's while it is mounted. */
export function PortalNotifications() {
  useEffect(() => {
    setToastSink(push);
    return () => {
      setToastSink(undefined);
      for (const t of toasts) clearTimeout(timers.get(t.id));
      timers.clear();
      toasts = [];
      held = false;
      changed();
    };
  }, []);
  const shown = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot,
  );
  return <NotificationRegion toasts={shown} onDismiss={dismiss} onHold={hold} corner />;
}

/** Says something done, or that it failed. */
export const notify = {
  success: (msg: string) => void showToast(msg, 'success'),
  error: (msg: string) => void showToast(msg, 'error'),
};
