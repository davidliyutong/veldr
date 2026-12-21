// Standalone secondary window route registry (e.g. /m/:m/gui/:id popup windows
// that render outside <App /> without hosting workspaces or plugin panes).
// Kept as a pure leaf so main.tsx, seen.ts, and notify.ts can detect standalone
// pages without importing feature/plugin modules.

import type { ComponentType } from 'react';

export interface StandaloneRoute<P extends Record<string, string> = Record<string, string>> {
  /** Unique route identifier (e.g. 'gui'). */
  id: string;
  /** Returns matched route params when the URL belongs to this standalone page, else undefined. */
  match(pathname: string, search: string): P | undefined;
  /** Whether bootstrap should preload the bundled terminal font (default false). */
  preloadFont?: boolean;
  /** Lazily loads the standalone page's root React component. */
  load(): Promise<ComponentType<P>>;
}

export interface MatchedStandaloneRoute<P extends Record<string, string> = Record<string, string>> {
  route: StandaloneRoute<P>;
  params: P;
}

const routes: StandaloneRoute<Record<string, string>>[] = [];
const routeListeners = new Set<() => void>();
function notifyRoutes() {
  for (const notify of [...routeListeners]) notify();
}

/** Registers a standalone page route (replaces any existing route with the same id).
 * Returns an unregister function. */
export function registerStandaloneRoute<P extends Record<string, string>>(route: StandaloneRoute<P>): () => void {
  const erased = { ...route } as unknown as StandaloneRoute<Record<string, string>>;
  const idx = routes.findIndex((r) => r.id === erased.id);
  if (idx >= 0) routes[idx] = erased;
  else routes.push(erased);
  notifyRoutes();
  return () => {
    const at = routes.indexOf(erased);
    if (at < 0) return;
    routes.splice(at, 1);
    notifyRoutes();
  };
}

/** Matches a pathname and search query (defaulting to current `location`) against
 * registered standalone page routes. */
export function matchStandaloneRoute(
  pathname: string = typeof location !== 'undefined' ? location.pathname : '',
  search: string = typeof location !== 'undefined' ? location.search : '',
): MatchedStandaloneRoute | undefined {
  for (const route of routes) {
    const params = route.match(pathname, search);
    if (params) return { route, params };
  }
  return undefined;
}

/** True when the current (or provided) URL matches any registered standalone
 * secondary page, which owns its own title and hosts no workspace panes. */
export function isStandalonePage(pathname?: string, search?: string): boolean {
  return matchStandaloneRoute(pathname, search) !== undefined;
}

/** A secondary window stays bound to its original route and URL. A loader
 * may settle after the route has been removed or replaced, or after teardown. */
export function followStandalonePage(
  id: string,
  pathname: string,
  search: string,
  settings: Promise<unknown>,
  show: (page: { component: ComponentType<Record<string, string>>; params: Record<string, string> } | null) => void,
): () => void {
  let current: StandaloneRoute | undefined;
  let live = true;
  let queued = false;
  let mounted = false;
  const refresh = () => {
    queued = false;
    if (!live) return;
    const match = matchStandaloneRoute(pathname, search);
    if (!match || match.route.id !== id) {
      current = undefined;
      mounted = false;
      show(null);
      return;
    }
    if (current === match.route) return;
    current = match.route;
    const valid = () => live && current === match.route && matchStandaloneRoute(pathname, search)?.route === current;
    void Promise.all([settings, Promise.resolve().then(() => (valid() ? match.route.load() : undefined))]).then(
      ([, component]) => {
        if (!valid() || !component) return;
        mounted = true;
        show({ component, params: match.params });
      },
      () => {
        if (valid() && !mounted) show(null);
      },
    );
  };
  const schedule = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(refresh);
  };
  routeListeners.add(schedule);
  refresh();
  return () => {
    live = false;
    routeListeners.delete(schedule);
  };
}
