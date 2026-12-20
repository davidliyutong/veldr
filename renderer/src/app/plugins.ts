// The app's plugins, in the order the right sidebar, the status bar and
// the settings list them (plugin-host/api.ts). Heavy optional plugins register lightweight
// lazy shells backed by their package `plugins/<id>/ui/manifest.ts` so rail
// icons, menus, settings navigation, command predicates and pane titles stay
// in sync with each plugin's full implementation without pulling Monaco,
// Excalidraw, charts or feature panels into the initial JS entry bundle.
import { hubPlugins, localParts } from '../core/hubPlugins.gen';
import { bindHubPlugin } from '../core/hubPlugins';
import { togglePanel } from '../components/RightBar';
import { registerProviderPanel } from '../ai/panels';
import type { PluginDef } from '../plugin-host/api';
import { mountResidents } from '../plugin-host/platform/resident';
import { builtins, builtinProviderPanels, builtinResidents, sourcePackageIds, sourceResidents } from '../plugin-host/builtins';
import { followPackages } from './packages';
import { reserveSettingsPages } from '../plugin-host/settingsCatalog';
import { preparePlugins, reservePluginMessages } from '../plugin-host/registry';

// Tests mount the source catalog in memory. In a Vite workbench the
// Hub still decides membership, even for live source edits.
const staticSources = import.meta.env.MODE === 'test';
export const appPlugins: readonly PluginDef[] = staticSources ? builtins : builtins.filter((p) => !sourcePackageIds.has(p.id));
for (const p of builtins) if (hubPlugins.has(p.id) || localParts.has(p.id)) bindHubPlugin(p);

const install = preparePlugins(appPlugins, (panel) => ({ run: () => togglePanel(panel.id) }));
const release = mountResidents(...builtinResidents, ...(staticSources ? sourceResidents.values() : []), (plan) => {
  for (const panel of builtinProviderPanels) registerProviderPanel(plan, panel);
  reserveSettingsPages(plan, appPlugins);
  reservePluginMessages(
    plan,
    appPlugins.map((plugin) => plugin.id),
  );
  plan.publish(install);
  plan.publish(() => followPackages(new Map(builtins.filter((p) => sourcePackageIds.has(p.id)).map((p) => [p.id, p])), sourceResidents));
});
if (import.meta.hot) import.meta.hot.dispose(release);
