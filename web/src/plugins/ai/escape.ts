// One Escape for the AI assistant's floats: the result card and the
// dictation HUD each close on Escape wherever the keyboard is (a terminal,
// a composer, an editor), and a press closes only the one opened last; the
// next press the one under it. A list, menu or dialog the keyboard is in
// (the card's language list) takes its own Escape first.
import { useEffect, useRef } from 'react';

interface Layer {
  onEscape(): void;
}

const layers: Layer[] = [];

/** Floats with an Escape of their own. */
const OWN_ESCAPE = '.picker, .context-menu, .monaco-menu, .modal-backdrop, .palette-backdrop';

function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
  const top = layers[layers.length - 1];
  if (!top) return;
  if (e.target instanceof Element && e.target.closest(OWN_ESCAPE)) return;
  e.preventDefault();
  e.stopPropagation();
  top.onEscape();
}

/** While active, Escape calls onEscape when this is the float opened
 * last. */
export function useEscapeLayer(active: boolean, onEscape: () => void): void {
  const cb = useRef(onEscape);
  cb.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const layer: Layer = { onEscape: () => cb.current() };
    layers.push(layer);
    if (layers.length === 1) window.addEventListener('keydown', onKeyDown, true);
    return () => {
      const i = layers.indexOf(layer);
      if (i >= 0) layers.splice(i, 1);
      if (!layers.length) window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [active]);
}
