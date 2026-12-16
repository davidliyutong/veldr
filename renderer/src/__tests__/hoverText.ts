// The hint the pointer shows over an element (packages/ui/src/ui/Tooltip.tsx), for
// what keyboard focus cannot show it on: content of a list's row, whose
// focus goes to the row itself (the list's one stop).
import { pointer } from '@workspace/ui/testing';
import { act } from 'react';
import { vi } from 'vitest';
import { TOOLTIP_TIMING } from '@workspace/ui/Tooltip';

/** The hint the pointer resting on el shows (none: null). */
export function hoverText(el: Element): string | null {
  vi.useFakeTimers();
  try {
    pointer(el, 'pointermove');
    pointer(el, 'pointerover');
    act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.delay + 1));
    return document.querySelector('[role="tooltip"]')?.textContent ?? null;
  } finally {
    pointer(el, 'pointerout');
    act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.cooldown + 1000));
    vi.useRealTimers();
  }
}
