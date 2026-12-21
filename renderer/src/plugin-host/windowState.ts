import { reader } from '../state/reader';
import { useStore as store } from '../state/store';
export { machinePreferences } from '../state/machinePreferences';
export { lastMachinePage, loadPref, savePref, panelPlace, panelShown, type SettingsView, type ToastKind } from '../state/store';
export const useStore = reader(store);
