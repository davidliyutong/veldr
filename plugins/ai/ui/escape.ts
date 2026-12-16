// The AI assistant's floats (the result card, the batch review) in the
// overlay stack (ui/overlay.ts): popovers a press outside leaves open (the
// work they are about goes on beside them), drawn at the stack's popover
// layer above those opened before. Escape closes them wherever the keyboard
// is (a terminal, a composer, an editor) when they are on top: the one
// opened last, the next press the one under it; a list, menu or dialog the
// keyboard is in (the card's language list) takes its own Escape first.
// Closed with the keyboard in it, the float gives the keyboard back to what
// had it when it opened: the place of the selection it is about, the button
// that opened it.
import { useOverlay, type Overlay } from '@workspace/ui/overlay';

/** Registers an AI float while active; onEscape when Escape closes it. Its
 * root takes the returned ref and props. */
export function useAiFloat<T extends HTMLElement = HTMLDivElement>(active: boolean, onEscape: () => void): Overlay<T> {
  return useOverlay<T>({
    layer: 'popover',
    open: active,
    closeOnOutside: false,
    onClose: (reason) => {
      if (reason === 'escape') onEscape();
    },
  });
}
