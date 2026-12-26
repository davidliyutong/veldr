// @vitest-environment jsdom
//
// Hidden keepMounted gating invariants for UsagePanel:
// 1. Background useUsage mutations (snapshots, cost, remaining, tab) trigger
//    0 re-renders of UsagePanel while PanelShownContext is false.
// 2. Pricing setting changes while hidden do NOT call fetchCost(); they mark
//    pricingDirtyRef and flush once when panelShown transitions false -> true.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../views/OverviewView', () => ({ OverviewView: () => null }));
vi.mock('../views/ProviderView', () => ({ ProviderView: () => null }));

import { PanelShownContext } from '@workspace/ui';
import { useSettings } from '@host/settings';
import { withPlugins, flushMicrotasks } from '@test/plugins';
import { inPanel } from '@test/panel';
import { usagePlugin } from '..';
import { UsagePanel } from '../UsagePanel';
import { setView, useUsage } from '../state';
import { account, costReport, costRow, now, snapshot } from './fixtures';

withPlugins([usagePlugin]);

const ui = withTestRoot();

describe('UsagePanel hidden gating', () => {
  beforeEach(() => {
    useUsage.setState({
      snapshot: snapshot([account('claude:a', [30, 50])], now),
      cost: costReport({ rows: [costRow('claude', 'opus', 2.5)] }),
      tab: 'overview',
      remaining: false,
    });
  });

  afterEach(async () => {
    await ui.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips hidden re-renders on useUsage updates and defers pricing fetchCost until shown', async () => {
    const costFetches: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input);
      if (url.includes('/cost')) {
        costFetches.push(url);
        return new Response(JSON.stringify(costReport({ rows: [costRow('claude', 'opus', 5.0)] })), { status: 200 });
      }
      return new Response(JSON.stringify(snapshot([account('claude:a', [40, 60])], now + 10)), { status: 200 });
    });

    let renders = 0;
    const draw = (shown: boolean) =>
      createElement(
        PanelShownContext.Provider,
        { value: shown },
        createElement(Profiler, { id: 'usage-hidden', onRender: () => void (renders += 1) }, inPanel(UsagePanel)),
      );

    await ui.renderAsync(draw(true));
    await flushMicrotasks();

    // Hide UsagePanel.
    await ui.renderAsync(draw(false));
    await flushMicrotasks();
    renders = 0;
    costFetches.length = 0;

    // Background useUsage mutations and pricing setting updates cause 0 renders and 0 cost fetches while hidden.
    await act(async () => {
      useUsage.setState({
        snapshot: snapshot([account('claude:a', [77, 88])], now + 60),
        remaining: true,
      });
      setView({ tab: 'claude' });
      useSettings.setState((s) => ({
        values: {
          ...s.values,
          'pricing.prices': { value: { 'claude-opus': { input: 15, output: 75 } }, source: 'global' } as never,
          'usage.providers.claude': { value: false, source: 'global' },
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
  });
});
