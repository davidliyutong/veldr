// The file explorer's switches this browser sets over the settings
// files.followFocus and files.showHidden: the panel's buttons keep them as
// this browser's preferences (tree.ts), and the settings' rows say so with
// a way back (localOverrides.ts). Loaded with the plugin's shell
// (plugins/index.ts), so the rows say it before the panel is opened.
import { localOverridesChanged, registerLocalOverride } from '../../localOverrides';
import { loadPref, savePref } from '../../state/store';

/** This browser's keys of the switches. */
export const FOLLOW_PREF = 'files.follow';
export const HIDDEN_PREF = 'files.hidden';

const pref = (key: string) => (): boolean | undefined => loadPref<boolean | null>(key, null) ?? undefined;
const drop = (key: string) => () => {
  savePref(key, null);
  localOverridesChanged();
};

registerLocalOverride({ key: 'files.followFocus', value: pref(FOLLOW_PREF), reset: drop(FOLLOW_PREF) });
registerLocalOverride({ key: 'files.showHidden', value: pref(HIDDEN_PREF), reset: drop(HIDDEN_PREF) });
