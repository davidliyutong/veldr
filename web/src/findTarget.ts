// Focused-surface FindTarget registry: routes Cmd/Ctrl+F (find.open),
// Cmd/Ctrl+G (find.next) and Shift+Cmd/Ctrl+G (find.previous) to whichever
// surface owns the user's attention right now, following VS Code's focus model.
//
// Resolution order:
//   0. An explicit preferred target (e.g. a shortcut forwarded from a native
//      WebContentsView whose OS focus left document.activeElement stale).
//   1. The active target whose DOM container (or closest [data-find-scope])
//      contains document.activeElement — deepest DOM ancestor wins, then
//      highest priority.
//   2. The active right-sidebar panel target when focus is inside the rightbar
//      (.panel[data-panel] / [data-panel]).
//   3. The currently focused workspace pane's registered target (`pane:<m>:<pane>`).
//   4. The active settings tab target (`settings`) when the settings tab is shown.

import { useEffect, useRef, type RefObject } from 'react';
import { getDetachedCurrent, isDetachedWindow, shownTabs } from './workbench/detachedWindow';
import { useStore } from './state/store';
import { useTerms } from './state/terms';
import * as L from './workbench/layout';

/** One searchable surface registered for Cmd+F / Cmd+G / Shift+Cmd+G. */
export interface FindTarget {
  id: string;
  open(seed?: string): void;
  /** Opens find with its replace row, where text can be replaced (an
   * editor's). */
  replace?(seed?: string): void;
  next?(): void;
  previous?(): void;
  close?(): void;
  isActive(): boolean;
  priority?: number;
}

/** Handlers passed to `useFindTarget`. */
export interface FindTargetHandlers {
  open(seed?: string): void;
  replace?(seed?: string): void;
  next?(): void;
  previous?(): void;
  close?(): void;
  priority?: number;
}

interface Entry {
  target: FindTarget;
  container?: () => HTMLElement | null;
  order: number;
}

const entries = new Map<string, Entry>();
let nextOrder = 1;

/** Target explicitly preferred for the duration of a synchronous dispatch
 * (e.g. a shortcut forwarded from an Electron native WebContentsView). */
let preferredId: string | undefined;

/** Native embedded view target currently holding OS focus outside the host DOM. */
let nativeFocusedId: string | undefined;

/** Canonical FindTarget id for a workspace pane. */
export const paneFindKey = (m: string, pane: string): string => `pane:${m}:${pane}`;

/** Canonical FindTarget id for a right-sidebar panel. */
export const panelFindKey = (panelId: string): string => `panel:${panelId}`;

/** Canonical FindTarget id for the in-app Settings tab. */
export const SETTINGS_FIND_KEY = 'settings';

/** Registers a FindTarget (replacing any prior registration with the same id).
 * Returns a disposer that removes only this registration. */
export function registerFindTarget(target: FindTarget, container?: HTMLElement | null | (() => HTMLElement | null)): () => void {
  const getEl = typeof container === 'function' ? container : container ? () => container : undefined;
  const entry: Entry = { target, container: getEl, order: nextOrder++ };
  entries.set(target.id, entry);
  return () => {
    if (entries.get(target.id) === entry) entries.delete(target.id);
    if (nativeFocusedId === target.id) nativeFocusedId = undefined;
  };
}

/** Records a native embedded view target as holding OS focus (cleared when
 * host DOM regains focus or the target unmounts). */
export function setNativeFindTarget(id: string | undefined): void {
  nativeFocusedId = id;
}

/** Runs `fn` while preferring `id` as the active FindTarget (when active). */
export function withPreferredFindTarget<T>(id: string | undefined, fn: () => T): T {
  const prev = preferredId;
  preferredId = id;
  try {
    return fn();
  } finally {
    preferredId = prev;
  }
}

/** Clears all registered targets and focus overrides (for tests). */
export function resetFindTargets(): void {
  entries.clear();
  preferredId = undefined;
  nativeFocusedId = undefined;
  nextOrder = 1;
}

/** Depth of `el` in the DOM tree, used to prefer nested targets (e.g. a PDF
 * view inside a Preview pane) over their enclosing containers. */
function domDepth(el: HTMLElement): number {
  let d = 0;
  let cur: Node | null = el;
  while (cur.parentNode) {
    d++;
    cur = cur.parentNode;
  }
  return d;
}

/** Picks the higher-precedence active entry from `list` by priority then recency. */
function pickBestEntry(list: Entry[]): Entry | undefined {
  let best: Entry | undefined;
  for (const e of list) {
    if (!e.target.isActive()) continue;
    if (!best) {
      best = e;
      continue;
    }
    const pa = e.target.priority ?? 0;
    const pb = best.target.priority ?? 0;
    if (pa > pb || (pa === pb && e.order > best.order)) best = e;
  }
  return best;
}

/** Active entry matching an exact id, or any active entry whose DOM container
 * lives inside `paneEl` (for child views mounted inside a pane, e.g. PdfView
 * inside PreviewPane). */
function entryForIdOrPane(id: string, paneEl?: Element | null): Entry | undefined {
  const direct = entries.get(id);
  const candidates: Entry[] = [];
  if (direct && direct.target.isActive()) candidates.push(direct);
  if (paneEl) {
    for (const e of entries.values()) {
      if (e === direct || !e.target.isActive()) continue;
      const el = e.container?.();
      if (el && paneEl.contains(el)) candidates.push(e);
    }
  }
  if (!candidates.length) return undefined;
  // Prefer deeper container inside the pane (child view over outer pane), then priority.
  let best = candidates[0];
  let bestDepth = best.container?.() ? domDepth(best.container()!) : -1;
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i];
    const d = c.container?.() ? domDepth(c.container()!) : -1;
    const pc = c.target.priority ?? 0;
    const pb = best.target.priority ?? 0;
    if (pc > pb || (pc === pb && (d > bestDepth || (d === bestDepth && c.order > best.order)))) {
      best = c;
      bestDepth = d;
    }
  }
  return best;
}

/** The currently focused workspace pane's `(m, pane)` from store/layout state. */
function focusedWorkspacePane(): { m: string; pane: string } | undefined {
  if (isDetachedWindow()) {
    const det = getDetachedCurrent();
    if (!det) return undefined;
    const layout = useTerms.getState().machines[det.m]?.layout;
    const ws = layout?.workspaces.find((w) => w.id === det.wsId);
    const tab = ws?.tabs[det.tabIndex];
    const pane = tab?.focused || undefined;
    return pane && tab && L.leafOf(tab.root, pane) ? { m: det.m, pane } : undefined;
  }
  const s = useStore.getState();
  if (s.settingsTab?.active) return undefined;
  const m = s.machineId;
  const layout = m ? useTerms.getState().machines[m]?.layout : undefined;
  if (!m || !layout) return undefined;
  const ws = L.selectedWorkspace(layout);
  if (!ws) return undefined;
  const visible = shownTabs(m, ws);
  const entry = visible.find((x) => x.i === ws.selected) ?? visible[0];
  const pane = entry?.tb.focused || undefined;
  return pane && entry && L.leafOf(entry.tb.root, pane) ? { m, pane } : undefined;
}

/** Locates the DOM element of a workspace pane by `(m, pane)`. */
function paneElement(m: string, pane: string): Element | null {
  if (typeof document === 'undefined') return null;
  for (const el of document.querySelectorAll('.pane[data-pane]')) {
    if (el.getAttribute('data-m') === m && el.getAttribute('data-pane') === pane) return el;
  }
  return null;
}

export interface ActiveFindMatch {
  target: FindTarget;
  container: HTMLElement | null;
}

const toMatch = (entry: Entry | undefined, fallbackContainer?: Element | null): ActiveFindMatch | undefined =>
  entry
    ? {
        target: entry.target,
        container: entry.container?.() ?? (fallbackContainer instanceof HTMLElement ? fallbackContainer : null),
      }
    : undefined;

/** Resolves the FindTarget and its DOM container that should handle Find right
 * now, or undefined when no registered surface applies. */
export function activeFindMatch(): ActiveFindMatch | undefined {
  // 0a. Explicit synchronous preference (forwarded native WebContentsView shortcut).
  if (preferredId) {
    const hit = entries.get(preferredId);
    if (hit?.target.isActive()) return toMatch(hit);
  }

  // 0b. Native embedded view currently holding OS focus outside the host DOM.
  if (nativeFocusedId) {
    const hit = entries.get(nativeFocusedId);
    if (hit?.target.isActive()) return toMatch(hit);
  }

  const activeEl = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;

  // 1. Target whose registered container (or closest [data-find-scope]) contains activeEl.
  if (activeEl) {
    let best: Entry | undefined;
    let bestDepth = -1;
    for (const e of entries.values()) {
      if (!e.target.isActive()) continue;
      const el = e.container?.();
      if (!el || !el.contains(activeEl)) continue;
      const depth = domDepth(el);
      const pe = e.target.priority ?? 0;
      const pb = best ? (best.target.priority ?? 0) : -Infinity;
      if (!best || depth > bestDepth || (depth === bestDepth && (pe > pb || (pe === pb && e.order > best.order)))) {
        best = e;
        bestDepth = depth;
      }
    }
    if (best) return toMatch(best);

    // Also inspect closest [data-find-scope] attribute on ancestors of activeEl.
    let scopeEl: Element | null = activeEl.closest('[data-find-scope]');
    while (scopeEl) {
      const id = scopeEl.getAttribute('data-find-scope');
      if (id) {
        const hit = entries.get(id);
        if (hit?.target.isActive()) return toMatch(hit, scopeEl);
      }
      scopeEl = scopeEl.parentElement?.closest('[data-find-scope]') ?? null;
    }

    // If activeEl is inside a workspace pane chrome (e.g. .pane-header)
    // outside a child's own container, match that pane's registered target(s).
    const domPane = activeEl.closest('.pane[data-pane], .pane-header[data-pane]');
    if (domPane) {
      const m = domPane.getAttribute('data-m');
      const pane = domPane.getAttribute('data-pane');
      if (m && pane) {
        const paneBox = domPane.closest('.pane[data-pane]') ?? paneElement(m, pane);
        const hit = entryForIdOrPane(paneFindKey(m, pane), paneBox);
        if (hit) return toMatch(hit, paneBox);
      }
    }

    // 2. Active right-sidebar panel target if focus is inside the rightbar.
    const panelEl = activeEl.closest('.panel[data-panel], [data-panel]');
    if (panelEl) {
      const panelId = panelEl.getAttribute('data-panel') || useStore.getState().panel;
      if (panelId) {
        const byId = entries.get(panelFindKey(panelId));
        if (byId?.target.isActive()) return toMatch(byId, panelEl);
      }
      const inPanel: Entry[] = [];
      for (const e of entries.values()) {
        const el = e.container?.();
        if (el && panelEl.contains(el)) inPanel.push(e);
      }
      const bestPanel = pickBestEntry(inPanel);
      if (bestPanel) return toMatch(bestPanel, panelEl);
    }
  }

  // 3. Currently focused workspace pane's registered target.
  const focused = focusedWorkspacePane();
  if (focused) {
    const paneBox = paneElement(focused.m, focused.pane);
    const hit = entryForIdOrPane(paneFindKey(focused.m, focused.pane), paneBox);
    if (hit) return toMatch(hit, paneBox);
  }

  // 4. Active settings tab target when settings tab is shown.
  if (!isDetachedWindow() && useStore.getState().settingsTab?.active) {
    const settingsEl = typeof document !== 'undefined' ? document.querySelector('.settings-panel') : null;
    const direct = entries.get(SETTINGS_FIND_KEY);
    if (direct?.target.isActive()) return toMatch(direct, settingsEl);
    if (settingsEl) {
      const inSettings: Entry[] = [];
      for (const e of entries.values()) {
        const el = e.container?.();
        if (el && settingsEl.contains(el)) inSettings.push(e);
      }
      const bestSettings = pickBestEntry(inSettings);
      if (bestSettings) return toMatch(bestSettings, settingsEl);
    }
  }

  return undefined;
}

/** Resolves the FindTarget that should handle Find right now, or undefined when
 * no registered surface applies (callers may fall back to terminal search). */
export function activeFindTarget(): FindTarget | undefined {
  return activeFindMatch()?.target;
}

/** Registers a React surface as a FindTarget while mounted. Handlers stay fresh
 * via a ref so re-renders do not churn the registry; `active` controls whether
 * the target accepts Find right now. Also marks the container with
 * `data-find-scope={key}` when available. */
export function useFindTarget(key: string, containerRef: RefObject<HTMLElement | null>, handlers: FindTargetHandlers, active = true): void {
  const ref = useRef({ handlers, active });
  ref.current = { handlers, active };

  useEffect(() => {
    const el = containerRef.current;
    const prevAttr = el?.getAttribute('data-find-scope') ?? null;
    if (el && !prevAttr) el.setAttribute('data-find-scope', key);

    const target: FindTarget = {
      id: key,
      open: (seed?: string) => ref.current.handlers.open(seed),
      get replace() {
        return ref.current.handlers.replace;
      },
      get next() {
        return ref.current.handlers.next;
      },
      get previous() {
        return ref.current.handlers.previous;
      },
      get close() {
        return ref.current.handlers.close;
      },
      isActive: () => ref.current.active,
      get priority() {
        return ref.current.handlers.priority;
      },
    };
    const dispose = registerFindTarget(target, () => containerRef.current);
    return () => {
      dispose();
      if (el && !prevAttr && el.getAttribute('data-find-scope') === key) el.removeAttribute('data-find-scope');
    };
  }, [key, containerRef]);
}
