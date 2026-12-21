import { commandWindow } from '@workspace/ui/window';
// Where a small form opened from a menu goes (the vault's New Group, Move to
// Group, Who May Read): menus run their items once they closed, so the
// form is anchored where the item was pressed when that was a moment ago,
// else under what has the keyboard (the row or button the menu gave it back
// to), else under the element the caller names.
import type { PopoverAnchor } from '@workspace/ui';

/** A press this recent ran the item (ms). */
const RECENT_MS = 1500;

let last: { x: number; y: number; at: number } | undefined;
let watching = false;

/** Starts remembering where the pointer last pressed (once per window). */
export function watchPresses(): void {
  if (watching || typeof commandWindow() === 'undefined') return;
  watching = true;
  commandWindow().addEventListener(
    'pointerdown',
    (e) => {
      last = { x: e.clientX, y: e.clientY, at: Date.now() };
    },
    { capture: true, passive: true },
  );
}

/** The anchor of a form opened now: the element given, else the press that
 * just ran a menu's item, else what has the keyboard. */
export function anchorNow(el?: Element | null): PopoverAnchor {
  if (el?.isConnected) return { current: el };
  if (last && Date.now() - last.at < RECENT_MS) return { x: last.x, y: last.y };
  const active = typeof commandWindow()?.document !== 'undefined' ? commandWindow()?.document.activeElement : null;
  if (active && active !== commandWindow()?.document.body) return { current: active };
  return { x: Math.round(commandWindow().innerWidth / 2), y: Math.round(commandWindow().innerHeight / 3) };
}
