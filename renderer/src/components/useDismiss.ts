import { isHtmlElement, useWindow } from '@workspace/ui/window';
import { useEffect, type RefObject } from 'react';
import { useOverlay } from '@workspace/ui/overlay';

/** Closes a popup on a press outside ref's element or on Escape, as a
 * popover of the overlay stack (ui/overlay.ts): Escape closes it when it is
 * the topmost, a press in an overlay opened from it is not outside, and the
 * keyboard goes back where it was when it opened. A press on owner's
 * element (the button that opens the popup, which toggles it itself) is not
 * outside. One the pointer's rest opened (hovered) closes on
 * Escape only while the keyboard is in it, so a terminal keeps its Escape. */
export function useDismiss(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  close: () => void,
  owner?: RefObject<HTMLElement | null>,
  hovered = false,
) {
  useOverlay({ layer: 'popover', open, onClose: () => close(), inside: ref, trigger: owner, escape: hovered ? 'focused' : true });
}

/** Gives the keyboard back to what had it (a terminal, a button) once a
 * popup or dialog that took it closes (open turns false or it unmounts),
 * unless the user has put it somewhere else meanwhile. */
export function useReturnFocus(open: boolean) {
  const document = useWindow()?.document;

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement;
    return () => {
      const now = document.activeElement;
      const lost = !now || now === document.body || !now.isConnected;
      if (lost && isHtmlElement(before) && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [open]);
}
