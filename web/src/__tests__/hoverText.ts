// The hint the pointer shows over an element (web/src/ui/Tooltip.tsx), for
// what keyboard focus cannot show it on: content of a list's row, whose
// focus goes to the row itself (the list's one stop).
import { act } from 'react';
import { vi } from 'vitest';
import { TOOLTIP_TIMING } from '../ui/Tooltip';

/** The hint the pointer resting on el shows (none: null). */
export function hoverText(el: Element): string | null {
  vi.useFakeTimers();
  const pointer = (type: string) =>
    act(() => void el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, pointerType: 'mouse' })));
  try {
    pointer('pointermove');
    pointer('pointerover');
    act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.delay + 1));
    return document.querySelector('[role="tooltip"]')?.textContent ?? null;
  } finally {
    pointer('pointerout');
    act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.cooldown + 1000));
    vi.useRealTimers();
  }
}
