// The part of the screen the app has: the visual viewport, which the soft
// keyboard shortens. The shell (styles/base.css) is as high as it and placed
// where it is, so that a page's input and the bars over the keyboard sit
// right above the keyboard, the content between them shortens and the page
// itself never scrolls. Without visualViewport the shell is 100dvh.
import { useEffect } from 'react';

/** How much shorter than the window the visual viewport is when a keyboard,
 * not the browser's bars, takes the difference. */
export const KEYBOARD_MIN_PX = 120;

/** What trackViewport reads of the window. */
export interface ViewportWindow {
  readonly innerHeight: number;
  readonly visualViewport?:
    (Pick<VisualViewport, 'height' | 'offsetTop'> & Pick<EventTarget, 'addEventListener' | 'removeEventListener'>) | null;
}

/** Sets --vv-height and --vv-top on root, and data-keyboard="open" while a
 * keyboard takes part of the screen, on every change of the visual
 * viewport; returns the stop. */
export function trackViewport(win: ViewportWindow, root: HTMLElement): () => void {
  const vv = win.visualViewport;
  if (!vv) return () => {};
  const update = () => {
    root.style.setProperty('--vv-height', `${Math.round(vv.height)}px`);
    root.style.setProperty('--vv-top', `${Math.round(vv.offsetTop)}px`);
    if (win.innerHeight - vv.height > KEYBOARD_MIN_PX) root.dataset.keyboard = 'open';
    else delete root.dataset.keyboard;
  };
  update();
  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  return () => {
    vv.removeEventListener('resize', update);
    vv.removeEventListener('scroll', update);
    root.style.removeProperty('--vv-height');
    root.style.removeProperty('--vv-top');
    delete root.dataset.keyboard;
  };
}

/** Keeps the shell on the visual viewport while the app is mounted. */
export function useViewport(): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    return trackViewport(window, document.documentElement);
  }, []);
}
