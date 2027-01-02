import { settings as connections } from '../machines/settings.ts';
import { REMOTE } from './remote.ts';
import type { Module } from './settings/index.ts';
import { enableSetting, toggles, type Switchable } from './toggles.ts';
import { UI } from './ui/index.ts';

export type StoreModule = Switchable & { settings?: Module };

// Section and namespace are presentation details. A plugin can contribute
// to a shared section (for example provider purposes) and own its switch.
export function pluginSettingKeys(feature: StoreModule): string[] {
  const keys = new Set(Object.keys(feature.settings?.settings ?? {}));
  const key = enableSetting(feature);
  if (key) keys.add(key);
  return [...keys].sort();
}

export const catalogModules = (catalog: readonly { declarations(): StoreModule }[]) => hubModules(catalog.map((p) => p.declarations()));

export function hubModules(features: readonly StoreModule[]): Module[] {
  // The machine manager keeps reconnecting after the management plugin leaves.
  return [UI, connections, toggles(features), ...features.flatMap((f) => (f.settings ? [f.settings] : [])), REMOTE];
}
