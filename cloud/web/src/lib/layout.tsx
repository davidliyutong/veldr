// The portal's two layouts (docs/features/52-ui-components.md#the-cloud-portal):
// a wide window gets the desktop app's settings page (grouped navigation at
// the left, tables, menus, centered dialogs), a narrow one the phone's (a
// home list entered level by level, rows of two lines, sheets). The layout
// follows the window's width only; sizes follow the pointer (styles/base.css,
// `pointer: coarse`), so an iPad held sideways gets the wide layout at a
// finger's size. The layout is <html data-layout>, which the stylesheets key
// on, and useLayout() for what draws differently.
import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from 'react';

export type Layout = 'wide' | 'narrow';

/** The widest a narrow window is: the web UI's own narrow width
 * (renderer/src/styles/narrow.css), so the portal and the desktop app change
 * their layout at the same width. */
export const NARROW_MAX_PX = 760;
/** The windows that get the wide layout. */
export const WIDE_QUERY = `(min-width: ${NARROW_MAX_PX + 1}px)`;

const query = (): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(WIDE_QUERY) : null;

/** The layout of the window as it is now. */
export function currentLayout(): Layout {
  const q = query();
  if (q) return q.matches ? 'wide' : 'narrow';
  return typeof window !== 'undefined' && window.innerWidth <= NARROW_MAX_PX ? 'narrow' : 'wide';
}

function subscribe(fn: () => void): () => void {
  const q = query();
  if (q) {
    q.addEventListener('change', fn);
    return () => q.removeEventListener('change', fn);
  }
  window.addEventListener('resize', fn);
  return () => window.removeEventListener('resize', fn);
}

const LayoutContext = createContext<Layout>('wide');

/** Follows the window's width and marks the page with the layout. */
export function LayoutProvider({ children }: { children: ReactNode }) {
  const layout = useSyncExternalStore(subscribe, currentLayout, () => 'wide' as const);
  useEffect(() => {
    document.documentElement.dataset.layout = layout;
  }, [layout]);
  return <LayoutContext.Provider value={layout}>{children}</LayoutContext.Provider>;
}

export function useLayout(): Layout {
  return useContext(LayoutContext);
}
