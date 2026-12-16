// The switches of the features that can be turned off, in the section
// "plugins".
import { bool, defineModule, type Module, type Setting } from './settings/index.ts';

/** What the switches depend on of a feature (FeatureDef's members). */
export interface Switchable {
  /** Lower-case letters and digits, as in routes, settings and the UI. */
  id: string;
  /** A setting of its own (no switch here), or false: always on. */
  toggle?: string | false;
  /** Off unless the user turns it on. */
  defaultOff?: boolean;
}

/** The setting that turns a feature on, or undefined for an always-on feature. */
export function enableSetting(f: Switchable): string | undefined {
  return f.toggle === false ? undefined : (f.toggle ?? `plugins.${f.id}.enabled`);
}

/** The module of the features' switches, in their order: each feature
 * without a setting of its own gets plugins.<id>.enabled (on unless
 * defaultOff). */
export function toggles(features: readonly Switchable[]): Module {
  const settings: Record<string, Setting> = {};
  let order = 0;
  for (const feature of features) {
    const key = enableSetting(feature);
    if (key === undefined) continue;
    order += 10;
    if (feature.toggle === undefined) settings[key] = bool({ owner: 'backend', default: !feature.defaultOff, section: 'plugins', order });
  }
  return Object.keys(settings).length > 0 ? defineModule({ sections: [{ id: 'plugins', order: 60, domain: 'plugins' }], settings }) : {};
}
