// The text of an element's tooltip in a test (packages/ui/src/ui/Tooltip.tsx), read
// as keyboard focus shows it: at once, with no delay to wait for. An element
// that takes no focus (a badge) is made focusable for the moment; without
// the stylesheet's fade the tooltip is gone again when the element is left.
import { act } from 'react';
import { setInteractionModality } from 'react-aria';

/** The tooltip's text, or null when el shows none. */
export function tooltipText(el: HTMLElement): string | null {
  const tabindex = el.getAttribute('tabindex');
  if (tabindex === null) el.tabIndex = -1;
  try {
    act(() => {
      setInteractionModality('keyboard');
      el.focus();
    });
    const ids = el.getAttribute('aria-describedby')?.split(' ') ?? [];
    const tip = ids.map((id) => document.getElementById(id)).find((n) => n?.getAttribute('role') === 'tooltip');
    return tip?.textContent ?? null;
  } finally {
    act(() => el.blur());
    if (tabindex === null) el.removeAttribute('tabindex');
  }
}

// Read the actual provider in renderer integration tests.
export { useLocale } from 'react-aria';

export function pointer(el: EventTarget, type: string, init: PointerEventInit = {}) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, pointerType: 'mouse', ...init });
  return act(() => void el.dispatchEvent(event));
}

/** The overlay stack sees the press before the trigger's click. */
export function press(el: Element, pointerType = 'mouse') {
  act(() => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType }));
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
}

/** Enter or Space activates the focused button with a zero-detail click. */
export function keyPress(el: HTMLElement) {
  act(() => el.focus());
  act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 })));
}

export function key(k: string, init: KeyboardEventInit = {}, el: EventTarget = document.activeElement ?? document.body) {
  const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void el.dispatchEvent(event));
  return event;
}

export function wheelEvent(el: Element, deltaY: number, init: WheelEventInit = {}) {
  const event = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, ...init });
  act(() => void el.dispatchEvent(event));
  return event;
}
