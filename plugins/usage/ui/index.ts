// The AI usage plugin (docs/features/29-ai-usage.md): its panel in the right
// sidebar, its status bar items (the accounts' tightest window, and the
// session of the agent in the focused pane), its settings page (the
// providers' settings on pages of their own), and the hub's snapshots
// (/ws plugin messages). The hub's side is plugins/usage.
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { usageManifest } from './manifest';
import type { UsageSnapshot } from './model';
import { PricesEditor } from './PricesEditor';
import { UsageSessionItem } from './SessionItem';
import { UsageSettings } from './SettingsPage';
import { bindSessionReads } from './session';
import { bindReports, applySnapshot, fetchSnapshot } from './state';
import { UsageStatusItem } from './StatusItem';
import { UsagePanel } from './UsagePanel';
import './usage.css';

export const usagePlugin: PluginDef = {
  ...manifestBase(usageManifest, {
    widgets: { 'usage.session': UsageSessionItem, usage: UsageStatusItem },
    layout: UsageSettings,
    controls: { 'usage.prices': PricesEditor },
  }),
  activate(ctx) {
    bindReports(ctx);
    bindSessionReads(ctx);
  },
  panels: [{ ...usageManifest.panels[0], component: UsagePanel }],
  onMessageGap: () => void fetchSnapshot(),
  onMessage(_m, data) {
    if (data && typeof data === 'object') applySnapshot(data as UsageSnapshot);
  },
};
