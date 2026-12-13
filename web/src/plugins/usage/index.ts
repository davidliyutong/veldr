// The AI usage plugin (docs/features/29-ai-usage.md): its panel in the right
// sidebar, its status bar items (the accounts' tightest window, and the
// session of the agent in the focused pane), its settings page (the
// providers' settings on pages of their own), and the hub's snapshots
// (/ws plugin messages). The hub's side is backend/features/usage.
import type { PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { usageManifest } from './manifest';
import type { UsageSnapshot } from './model';
import { PricesEditor } from './PricesEditor';
import { UsageSessionItem } from './SessionItem';
import { UsageSettings } from './SettingsPage';
import { applySnapshot } from './state';
import { UsageStatusItem } from './StatusItem';
import { UsagePanel } from './UsagePanel';
import './usage.css';

export const usagePlugin: PluginDef = {
  ...manifestBase(usageManifest),
  settings: manifestSettings(usageManifest.settings, {
    layout: UsageSettings,
    controls: { 'usage.prices': PricesEditor },
  }),
  panels: [{ ...usageManifest.panels[0], component: UsagePanel }],
  statusItems: [
    { ...usageManifest.statusWidgets[0], component: UsageSessionItem },
    { ...usageManifest.statusWidgets[1], component: UsageStatusItem },
  ],
  onMessage(_m, data) {
    if (data && typeof data === 'object') applySnapshot(data as UsageSnapshot);
  },
};
