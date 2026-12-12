// The text of an element's tooltip in a test (web/src/ui/Tooltip.tsx), read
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
