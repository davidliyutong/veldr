// The switches of the features that can be turned off, in the section
// "plugins" (kernel/feature.ts enableSetting names each feature's switch).
import { bool, defineModule, type Module, type Setting } from './settings/index.ts';

/** What the switches depend on of a feature (FeatureDef's members). */
export interface Switchable {
  id: string;
  /** A setting of its own (no switch here), or false: always on. */
  toggle?: string | false;
  defaultOff?: boolean;
}

/** The module of the features' switches, in their order: each feature
 * without a setting of its own gets plugins.<id>.enabled (on unless
 * defaultOff). */
export function toggles(features: readonly Switchable[]): Module {
  const settings: Record<string, Setting> = {};
  features
    .filter((f) => f.toggle !== false)
    .forEach((f, i) => {
      const order = 10 * (i + 1);
      if (f.toggle === undefined)
        settings[`plugins.${f.id}.enabled`] = bool({ owner: 'backend', default: !f.defaultOff, section: 'plugins', order });
    });
  return Object.keys(settings).length > 0 ? defineModule({ sections: [{ id: 'plugins', order: 60, domain: 'plugins' }], settings }) : {};
}
