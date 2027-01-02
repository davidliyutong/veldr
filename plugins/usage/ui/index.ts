// The AI usage plugin (docs/features/29-ai-usage.md): its panel in the right
// sidebar, its status bar items (the accounts' tightest window, and the
// session of the agent in the focused pane), its settings page (the
// providers' settings on pages of their own), and the hub's snapshots
// (/ws plugin messages). The hub's side is plugins/usage.
import { create } from 'zustand';
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { UnpricedModelsService, type UnpricedModelsState } from '@host/services';
import { usageManifest } from './manifest';
import type { CostReport, UsageSnapshot } from './model';
import { UsageSessionItem } from './SessionItem';
import { UsageSettings } from './SettingsPage';
import { bindSessionReads } from './session';
import { bindReports, applySnapshot, fetchSnapshot, useUsage } from './state';
import { UsageStatusItem } from './StatusItem';
import { UsagePanel } from './UsagePanel';
import { bindUsageWork } from './work';
import './usage.css';

function unpricedModelsOf(cost?: CostReport): readonly string[] {
  const all = new Set<string>();
  for (const m of Object.values(cost?.machines ?? {})) {
    for (const entry of m.unpriced ?? []) {
      const slash = entry.indexOf('/');
      const model = slash >= 0 ? entry.slice(slash + 1) : entry;
      if (model) all.add(model);
    }
  }
  return [...all].sort();
}

function sameModels(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export const usagePlugin: PluginDef = {
  ...manifestBase(usageManifest, {
    widgets: { 'usage.session': UsageSessionItem, usage: UsageStatusItem },
    layout: UsageSettings,
  }),
  activate(ctx) {
    bindReports(ctx);
    bindSessionReads(ctx);
    ctx.onDeactivate(bindUsageWork(ctx.signal));
    const useUnpriced = create<UnpricedModelsState>(() => ({ models: unpricedModelsOf(useUsage.getState().cost) }));
    ctx.onDeactivate(
      useUsage.subscribe((next, prev) => {
        if (next.cost === prev.cost) return;
        const models = unpricedModelsOf(next.cost);
        if (!sameModels(useUnpriced.getState().models, models)) useUnpriced.setState({ models });
      }),
    );
    ctx.services.provide(UnpricedModelsService, { useUnpriced });
  },
  panels: [{ ...usageManifest.panels[0], component: UsagePanel }],
  onMessageGap: () => void fetchSnapshot(),
  onMessage(_m, data) {
    if (data && typeof data === 'object') applySnapshot(data as UsageSnapshot);
  },
};
