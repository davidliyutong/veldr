import { isDomElement } from '../window';
// Opening an element's menu every way it is asked for: a right click (or
// Control-click on macOS, which the browser reports as one) at the
// pointer; the menu key or Shift+F10 at the element; a long press on a
// touch screen at the element (React Aria's useLongPress). The caller
// opens the menu: what `open` gets is what contextMenu.ts openMenu takes,
// whose preventDefault keeps the browser's own menu away only when there
// is a menu to show. Text fields inside the element keep their own menu.
//
// React Aria sees only touch presses: the mouse's presses and the keys
// reach the element as they would without the hook (a finger's tap is
// React Aria's press, whose click does not bubble past the element). The
// element's own handlers of the same events go with the hook's, chained,
// never in their place: React Aria ends a press on its click. Never on a
// terminal's pane, whose keys and presses are its program's
// (docs/features/52).

import { useRef, type HTMLAttributes, type KeyboardEvent, type MouseEvent, type PointerEvent, type SyntheticEvent } from 'react';
import { useLongPress } from 'react-aria';

/** Where and how a menu was asked for, as openMenu takes it. */
export interface MenuRequest {
  clientX: number;
  clientY: number;
  /** A right click (contextmenu), the keyboard, or a long press. */
  type: 'contextmenu' | 'keyboard' | 'longpress';
  preventDefault(): void;
  stopPropagation(): void;
}

export interface ContextMenuTriggerOptions {
  isDisabled?: boolean;
}

/** How long after a key or a long press opened the menu the browser's
 * contextmenu event of the same gesture opens no second one. */
const SAME_GESTURE_MS = 1000;

/** Where a menu opens from the keyboard or a long press: under the
 * element, a little in from its start (as the rows' menus, rowKeys.ts). */
function below(el: Element): { clientX: number; clientY: number } {
  const r = el.getBoundingClientRect();
  return { clientX: r.left + 8, clientY: r.bottom };
}

/** Whether an event comes from a text field, whose menu is the browser's. */
const inField = (e: SyntheticEvent) => isDomElement(e.target) && !!e.target.closest('input, textarea, [contenteditable]');

/** Props for an element whose menu opens by right click, the menu key or
 * Shift+F10, and a long press on touch screens; `open` opens it. */
export function useContextMenuTrigger<T extends HTMLElement = HTMLElement>(
  open: (at: MenuRequest) => void,
  o: ContextMenuTriggerOptions = {},
): HTMLAttributes<T> {
  // When a key or a long press opened the menu last.
  const opened = useRef(0);
  // Whether the press going on is a finger's: React Aria handles its events.
  const touching = useRef(false);
  const { longPressProps } = useLongPress({
    isDisabled: o.isDisabled,
    pointerType: 'touch',
    onLongPress(e) {
      opened.current = Date.now();
      open({ ...below(e.target as Element), type: 'longpress', preventDefault() {}, stopPropagation() {} });
    },
  });

  // React Aria's handlers of a press, called for touch presses alone; its
  // keyboard handling is left out (the keys below are the element's).
  const touchProps: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(longPressProps)) {
    if (name === 'onKeyDown' || name === 'onKeyUp') continue;
    if (typeof value !== 'function' || !name.startsWith('on')) {
      touchProps[name] = value;
      continue;
    }
    touchProps[name] = (e: SyntheticEvent) => {
      if (name === 'onPointerDown') touching.current = (e as PointerEvent).pointerType === 'touch';
      if (touching.current) (value as (e: SyntheticEvent) => void)(e);
    };
  }

  return {
    ...(touchProps as HTMLAttributes<T>),
    onContextMenu(e: MouseEvent<T>) {
      if (o.isDisabled || inField(e)) return;
      // The same gesture's: a long press (touch screens fire one too) or
      // the key that opened the menu already.
      if (touching.current || Date.now() - opened.current < SAME_GESTURE_MS) {
        e.preventDefault();
        return;
      }
      open({
        clientX: e.clientX,
        clientY: e.clientY,
        type: 'contextmenu',
        preventDefault: () => e.preventDefault(),
        stopPropagation: () => e.stopPropagation(),
      });
    },
    onKeyDown(e: KeyboardEvent<T>) {
      touching.current = false;
      if (o.isDisabled || inField(e) || !(e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) return;
      opened.current = Date.now();
      open({
        ...below(e.currentTarget),
        type: 'keyboard',
        preventDefault: () => e.preventDefault(),
        stopPropagation: () => e.stopPropagation(),
      });
    },
  };
}
