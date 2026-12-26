// Settings a browser sets over for itself (docs/features/13): a panel's
// button that shows hidden files, follows the focused terminal or searches
// ignored files, or a status bar item hidden from the status bar's menu.
// The setting's row in Settings says "Overridden in this browser", with
// this browser's value and a way back to the setting, so the setting never
// looks ignored. A plugin registers what its panel sets over
// (registerLocalOverride) and says when it changed (localOverridesChanged);
// a status bar item names the setting that shows it (StatusWidgetDef.setting).

import { create } from 'zustand';
import { usePluginList } from './registry';
import type { SettingValue } from '../core/settings';
import { useStore } from '../state/store';

/** What this browser sets over a setting. */
export interface LocalOverride {
  /** The setting it stands over. */
  key: string;
  /** This browser's value, or undefined while it has none (the setting
   * applies). */
  value(): SettingValue | undefined;
  /** Drops this browser's value: the setting applies again. */
  reset(): void;
}

const useOverrides = create<{ list: readonly LocalOverride[]; rev: number }>(() => ({ list: [], rev: 0 }));

/** Adds an override; returns a function that removes it. */
export function registerLocalOverride(o: LocalOverride): () => void {
  useOverrides.setState((s) => ({ list: [...s.list, o], rev: s.rev + 1 }));
  return () => useOverrides.setState((s) => ({ list: s.list.filter((x) => x !== o), rev: s.rev + 1 }));
}

/** Says that an override's value changed (a panel's button was pressed). */
export function localOverridesChanged(): void {
  useOverrides.setState((s) => ({ rev: s.rev + 1 }));
}

/** Calls fn when an override changed (to apply a reset). */
export const onLocalOverridesChanged = (fn: () => void): (() => void) => useOverrides.subscribe(fn);

/** The status bar items hidden in this browser whose setting shows them. */
function statusOverrides(
  hidden: readonly string[] = useStore.getState().hiddenStatusWidgets,
  plugins: readonly { readonly statusItems?: readonly { readonly id: string; readonly setting?: string }[] }[] = usePluginList.getState()
    .list,
): LocalOverride[] {
  if (!hidden.length) return [];
  return plugins
    .flatMap((p) => p.statusItems ?? [])
    .flatMap((w) =>
      w.setting && hidden.includes(w.id)
        ? [{ key: w.setting, value: () => false, reset: () => useStore.getState().setStatusWidgetVisible(w.id, true) }]
        : [],
    );
}

const same = (a: SettingValue, b: SettingValue | undefined) => JSON.stringify(a) === JSON.stringify(b);

/** This browser's value of setting key and how to drop it, while it
 * differs from current (the setting's value where it applies). */
export function localOverride(
  key: string,
  current: SettingValue | undefined,
  overrides: readonly LocalOverride[] = useOverrides.getState().list,
  hidden: readonly string[] = useStore.getState().hiddenStatusWidgets,
  plugins: readonly { readonly statusItems?: readonly { readonly id: string; readonly setting?: string }[] }[] = usePluginList.getState()
    .list,
  _rev?: number,
): { value: SettingValue; reset(): void } | undefined {
  for (const o of [...overrides, ...statusOverrides(hidden, plugins)]) {
    if (o.key !== key) continue;
    const v = o.value();
    if (v !== undefined && !same(v, current)) return { value: v, reset: o.reset };
  }
  return undefined;
}

/** localOverride, kept current. */
export function useLocalOverride(key: string, current: SettingValue | undefined) {
  const rev = useOverrides((s) => s.rev);
  const list = useOverrides((s) => s.list);
  const hidden = useStore((s) => s.hiddenStatusWidgets);
  const plugins = usePluginList((s) => s.list);
  return localOverride(key, current, list, hidden, plugins, rev);
}
