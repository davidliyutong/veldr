import { settings as connections } from '../machines/settings.ts';
import { REMOTE } from './remote.ts';
import type { Module } from './settings/index.ts';
import { toggles, type Switchable } from './toggles.ts';
import { UI } from './ui/index.ts';

export type StoreModule = Switchable & { settings?: Module };

export const catalogModules = (catalog: readonly { declarations(): StoreModule }[]) => hubModules(catalog.map((p) => p.declarations()));

export function hubModules(features: readonly StoreModule[]): Module[] {
  // The machine manager keeps reconnecting after the management plugin leaves.
  return [UI, connections, toggles(features), ...features.flatMap((f) => (f.settings ? [f.settings] : [])), REMOTE];
}
