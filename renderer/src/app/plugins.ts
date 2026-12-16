// The app's plugins, in the order the right sidebar, the status bar and
// the settings list them (plugin-host/api.ts). Heavy optional plugins register lightweight
// lazy shells backed by their package `plugins/<id>/ui/manifest.ts` so rail
// icons, menus, settings navigation, command predicates and pane titles stay
// in sync with each plugin's full implementation without pulling Monaco,
// Excalidraw, charts or feature panels into the initial JS entry bundle.
import { togglePanel } from '../components/RightBar';
import { registerProviderPanel } from '../ai/panels';
import type { PluginDef } from '../plugin-host/api';
import { mountResidents } from '../plugin-host/platform/resident';
import { builtins, builtinProviderPanels, builtinResidents } from '../plugin-host/builtins';
import { reserveSettingsPages } from '../plugin-host/settingsCatalog';
import { preparePlugins, reservePluginMessages } from '../plugin-host/registry';

export const appPlugins: readonly PluginDef[] = builtins;

const install = preparePlugins(appPlugins, (panel) => ({ run: () => togglePanel(panel.id) }));
const release = mountResidents(...builtinResidents, (plan) => {
  for (const panel of builtinProviderPanels) registerProviderPanel(plan, panel);
  reserveSettingsPages(plan, appPlugins);
  reservePluginMessages(
    plan,
    appPlugins.map((plugin) => plugin.id),
  );
  plan.publish(install);
});
if (import.meta.hot) import.meta.hot.dispose(release);
