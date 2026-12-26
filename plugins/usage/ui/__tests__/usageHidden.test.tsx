// @vitest-environment jsdom
//
// Hidden keepMounted gating invariants for UsagePanel (including real child views):
// 1. Background useUsage, useStore.machines, and useSettings mutations trigger
//    0 re-renders of UsagePanel and its mounted OverviewView / ProviderView /
//    AccountCard / Unavailable / SpendHead subtrees while PanelShownContext is false.
// 2. Pricing setting changes while hidden do NOT call fetchCost(); they mark
//    pricingDirtyRef and flush once when panelShown transitions false -> true.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler } from 'react';
import { withTestRoot } from '@test/teardown';
import { readyMachine, seedMachines } from '@test/hub';

import { PanelShownContext } from '@workspace/ui';
import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { withPlugins, flushMicrotasks } from '@test/plugins';
import { inPanel } from '@test/panel';
import { usagePlugin } from '..';
import { UsagePanel } from '../UsagePanel';
import { setView, useUsage } from '../state';
import { account, costReport, costRow, now, snapshot } from './fixtures';

withPlugins([usagePlugin]);

const ui = withTestRoot();

function initialAccounts() {
  return [
    account('claude:a', [30, 50], { email: 'a@example.com' }),
    account('claude:b', [40, 60], { email: 'b@example.com' }),
    account('antigravity:ag1', [25, 45], {
      issues: [{ machine: 'local', status: 'stale', code: 'not_running', cli: true }],
    }),
  ];
}

describe('UsagePanel hidden gating', () => {
  beforeEach(() => {
    seedMachines([readyMachine('local', { kind: 'local', label: 'Local' })], 'local');
    useUsage.setState({
      snapshot: snapshot(initialAccounts(), now),
      cost: costReport({ rows: [costRow('claude', 'opus', 2.5)] }),
      tab: 'overview',
      remaining: false,
      metric: 'spend',
    });
  });

  afterEach(async () => {
    await ui.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips hidden re-renders across real OverviewView & ProviderView subtrees and defers pricing fetchCost until shown', async () => {
    const costFetches: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input);
      if (url.includes('/cost')) {
        costFetches.push(url);
        return new Response(JSON.stringify(costReport({ rows: [costRow('claude', 'opus', 5.0)] })), { status: 200 });
      }
      return new Response(JSON.stringify(snapshot(initialAccounts(), now + 10)), { status: 200 });
    });

    let renders = 0;
    const draw = (shown: boolean) =>
      createElement(
        PanelShownContext.Provider,
        { value: shown },
        createElement(Profiler, { id: 'usage-hidden', onRender: () => void (renders += 1) }, inPanel(UsagePanel)),
      );

    // 1. Mount real OverviewView (Spend, AccountRow, SpendHead, MetricSwitch).
    await ui.renderAsync(draw(true));
    await flushMicrotasks();
    expect(ui.host.querySelector('.usage-spend')).not.toBeNull();

    // Hide UsagePanel on OverviewView.
    await ui.renderAsync(draw(false));
    await flushMicrotasks();
    renders = 0;
    costFetches.length = 0;

    // Background useUsage, useStore.machines, and useSettings mutations cause 0 renders and 0 cost fetches while hidden.
    await act(async () => {
      useUsage.setState({
        snapshot: snapshot([account('claude:a', [77, 88]), account('claude:b', [66, 70])], now + 60),
        cost: costReport({ rows: [costRow('claude', 'opus', 9.0)] }),
        remaining: true,
        metric: 'tokens',
      });
      useStore.getState().setMachines([readyMachine('local', { kind: 'local', label: 'Local Renamed' })]);
      useSettings.setState((s) => ({
        values: {
          ...s.values,
          'pricing.prices': { value: { 'claude-opus': { input: 15, output: 75 } }, source: 'global' } as never,
          'usage.thresholds': { value: [70, 90], source: 'global' } as never,
          'usage.providers.deepseek': { value: false, source: 'global' } as never,
        },
      }));
    });
    await flushMicrotasks();

    expect(renders).toBe(0);
    expect(costFetches).toHaveLength(0);

    // Show UsagePanel: reconciles to latest state AND flushes deferred pricing fetchCost once.
    await ui.renderAsync(draw(true));
    await flushMicrotasks();
    expect(renders).toBeGreaterThanOrEqual(1);
    expect(costFetches.length).toBeGreaterThanOrEqual(1);

    // 2. Switch to ProviderView tabs (MergedSummaryBar + AccountCard + WindowRow + ProviderSpend + Unavailable) and hide.
    await act(async () => {
      useUsage.setState({ snapshot: snapshot(initialAccounts(), now + 120), tab: 'claude' });
    });
    await flushMicrotasks();
    expect(ui.host.querySelector('[data-merged-summary="claude"]')).not.toBeNull();

    await ui.renderAsync(draw(false));
    await flushMicrotasks();
    renders = 0;
    await act(async () => {
      useUsage.setState({
        snapshot: snapshot(initialAccounts(), now + 180),
        cost: costReport({ rows: [costRow('claude', 'opus', 12.0)] }),
        remaining: false,
        metric: 'spend',
      });
      useStore.getState().setMachines([readyMachine('local', { kind: 'local', label: 'Local 2' })]);
      useSettings.setState((s) => ({
        values: { ...s.values, 'usage.thresholds': { value: [60, 85], source: 'global' } as never },
      }));
    });
    await flushMicrotasks();
    expect(renders).toBe(0);

    // Also test Antigravity ProviderView with Unavailable mounted.
    await ui.renderAsync(draw(true));
    await act(async () => setView({ tab: 'antigravity' }));
    await flushMicrotasks();
    expect(ui.host.querySelector('[data-unavailable]')).not.toBeNull();

    await ui.renderAsync(draw(false));
    await flushMicrotasks();
    renders = 0;
    await act(async () => {
      useUsage.setState({ snapshot: { ...snapshot(initialAccounts(), now + 240), offline: true } });
      useSettings.setState((s) => ({
        values: { ...s.values, 'usage.antigravityCli': { value: true, source: 'global' } as never },
      }));
    });
    await flushMicrotasks();
    expect(renders).toBe(0);
  });
});
