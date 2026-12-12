// A finger held on a row opens its actions (a sheet), as a right click
// opens a row's menu on the desktop: held LONG_PRESS_MS without moving, or
// the browser's own context menu (Android's long press, a mouse's right
// button). The tap that ends a long press opens nothing. Holds to confirm
// are explicit buttons, never rows, so a row's long press is always its
// menu, or its check mark where it has none or its list selects
// (docs/features/53-mobile-pwa.md#selecting-rows). A press that starts on
// one of the row's own controls (its "⋯", Approve) is that control's: its
// hold, or its hint (the kit's Tooltip shows a control's on a long press).
import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react';
import { LONG_PRESS_MS } from '../terminal/gestures.ts';
import { hintSeen } from './GestureHint.tsx';

/** How far a finger may move and still hold (px). */
const SLOP_PX = 10;

/** Whether a press on target is one of a row's own controls, not the row:
 * a control in it other than the row's own button (the kit's ListRow
 * `.ui-row-main`). */
function onControl(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target.closest('button, a, input, select, textarea, [role="button"]') : null;
  return !!el && !el.classList.contains('ui-row-main');
}

export interface LongPressHandlers {
  readonly onPointerDown: (e: PointerEvent) => void;
  readonly onPointerMove: (e: PointerEvent) => void;
  readonly onPointerUp: () => void;
  readonly onPointerCancel: () => void;
  readonly onPointerLeave: () => void;
  readonly onContextMenu: (e: MouseEvent) => void;
  readonly onClickCapture: (e: MouseEvent) => void;
}

/** The handlers that call onLong when the row is held; none when onLong
 * is undefined. */
export function useLongPress(onLong: (() => void) | undefined): Partial<LongPressHandlers> {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  // The click the long press ends with opens nothing.
  const fired = useRef(false);
  const latest = useRef(onLong);
  latest.current = onLong;
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!onLong) return {};
  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    start.current = null;
  };
  const fire = () => {
    cancel();
    fired.current = true;
    // The gesture is known now: its hint goes.
    hintSeen('rowHold');
    latest.current?.();
  };
  return {
    onPointerDown: (e) => {
      if (e.button !== 0 || onControl(e.target)) return;
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      clearTimeout(timer.current);
      timer.current = setTimeout(fire, LONG_PRESS_MS);
    },
    onPointerMove: (e) => {
      const s = start.current;
      if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > SLOP_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onContextMenu: (e) => {
      e.preventDefault();
      if (!fired.current && !onControl(e.target)) fire();
    },
    onClickCapture: (e) => {
      if (!fired.current) return;
      fired.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}
