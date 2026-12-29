// React subscription and effective user visibility adapter for workOwner.
// Separates three concerns:
//   1. Component subscription (useWhenShown, gated by shown for keepMounted views)
//   2. Effective user visibility (mounted && shown && isPageVisible())
//   3. User receipt (owner.dismiss(key) once shown or acknowledged)
import { useLayoutEffect, useSyncExternalStore } from 'react';
import { usePanelShown, useWhenShown } from '@workspace/ui/PanelHeader';
import { isPageVisible, onVisibilityChange } from '@workspace/ui/scheduler';
import type { WorkOwner, WorkState } from './workOwner';

export interface WorkVisibility<K extends string = string> {
  /** Whether at least one view showing key is currently mounted, shown, and in a visible window. */
  isVisible(key: K): boolean;
  /** Current number of effectively visible views showing key. */
  count(key: K): number;
  /** Marks key effectively visible until the returned cleanup runs (idempotent). */
  enter(key: K): () => void;
  /** Subscribes to effective visibility count transitions for any key. */
  onChange(fn: (key: K, visibleCount: number) => void): () => void;
}

export interface UseWorkOptions<K extends string = string> {
  /** Visibility tracker shared with adapters (toastUnhandledErrors, bridgeTaskProgress). */
  readonly visibility?: WorkVisibility<K>;
  /** Override view shown state (defaults to usePanelShown(); panes pass paneShown). */
  readonly shown?: boolean;
}

const subscribePageVisibility = (onChange: () => void) => onVisibilityChange(() => onChange());

function usePageVisible(): boolean {
  return useSyncExternalStore(subscribePageVisibility, isPageVisible, () => true);
}

/** Tracks effective user visibility (mounted && shown && pageVisible) per work key. */
export function createWorkVisibility<K extends string = string>(): WorkVisibility<K> {
  const counts = new Map<K, number>();
  const listeners = new Set<(key: K, visibleCount: number) => void>();

  function notify(key: K, next: number) {
    for (const fn of [...listeners]) if (listeners.has(fn)) fn(key, next);
  }

  function enter(key: K): () => void {
    let active = true;
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    notify(key, next);
    return () => {
      if (!active) return;
      active = false;
      const cur = counts.get(key) ?? 0;
      const updated = Math.max(0, cur - 1);
      if (updated === 0) counts.delete(key);
      else counts.set(key, updated);
      notify(key, updated);
    };
  }

  return {
    isVisible: (key) => (counts.get(key) ?? 0) > 0,
    count: (key) => counts.get(key) ?? 0,
    enter,
    onChange(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

/** Tracks effective user visibility (mounted && shown && pageVisible) for a work key
 * without subscribing to a WorkOwner store. */
export function useWorkVisibility<K extends string>(
  visibility: WorkVisibility<K> | undefined,
  key: K | undefined,
  shownOverride?: boolean,
): boolean {
  const panelShown = usePanelShown();
  const shown = shownOverride ?? panelShown;
  const pageVisible = usePageVisible();
  const effectiveVisible = key !== undefined && shown && pageVisible;

  useLayoutEffect(() => {
    if (!visibility || !effectiveVisible || key === undefined) return;
    return visibility.enter(key);
  }, [visibility, effectiveVisible, key]);

  return effectiveVisible;
}

/** Subscribes a view to a WorkOwner entry while accurately tracking effective
 * visibility across keepMounted panels, panes, and hidden windows. */
export function useWork<K extends string, T, E>(
  owner: WorkOwner<K, T, E>,
  key: K | undefined,
  opts?: UseWorkOptions<K>,
): WorkState<T, E> | undefined {
  const panelShown = usePanelShown();
  const shown = opts?.shown ?? panelShown;
  const pageVisible = usePageVisible();
  const visibility = opts?.visibility;
  const effectiveVisible = key !== undefined && shown && pageVisible;

  useLayoutEffect(() => {
    if (!visibility || !effectiveVisible || key === undefined) return;
    return visibility.enter(key);
  }, [visibility, effectiveVisible, key]);

  return useWhenShown(owner, (state) => (key === undefined ? undefined : state[key]), shown);
}
