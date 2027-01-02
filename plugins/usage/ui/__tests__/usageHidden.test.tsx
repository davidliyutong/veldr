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
import { useDialog } from '@workspace/ui/dialogState';
import { fillInput } from '@workspace/ui/testing/input';
import { t } from '@host/i18n';
import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { withPlugins, flushMicrotasks } from '@test/plugins';
import { inPanel } from '@test/panel';
import { usagePlugin } from '..';
import { DeepseekKey } from '../DeepseekKey';
import { UsagePanel } from '../UsagePanel';
import { setView, useUsage } from '../state';
import { usageWork } from '../work';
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
    useStore.setState({ connected: true, toasts: [] });
    useSettings.setState({ values: {} });
    useDialog.setState({ current: undefined });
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
    usageWork.retire();
    useDialog.setState({ current: undefined });
    useStore.setState({ toasts: [] });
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

  it('Unavailable.readOnce completes agyReadNow after switching sub-tabs or hiding the keepMounted panel', async () => {
    const calls: string[] = [];
    let releaseSetting!: () => void;
    const settingGate = new Promise<void>((resolve) => {
      releaseSetting = resolve;
    });
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/api/backend/settings' && init?.method === 'PUT') {
        await settingGate;
        return new Response(JSON.stringify({ defsRev: 1, values: { 'usage.antigravityCli': { value: true, source: 'global' } } }), {
          status: 200,
        });
      }
      if (url.endsWith('/agy-read')) return Response.json({ queued: true, at: now }, { status: 202 });
      if (url.includes('/cost')) return Response.json(costReport({ rows: [] }));
      return Response.json(snapshot(initialAccounts(), now));
    });

    const draw = (shown: boolean) => createElement(PanelShownContext.Provider, { value: shown }, inPanel(UsagePanel));
    useUsage.setState({ tab: 'antigravity' });
    await ui.renderAsync(draw(true));
    await flushMicrotasks();

    await act(async () => {
      ui.host.querySelector<HTMLButtonElement>('.usage-unavailable-actions button.sm')!.click();
    });
    const req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');

    // Switch sub-tab away from Antigravity (unmounting Unavailable) and hide the keepMounted panel before confirming.
    await act(async () => setView({ tab: 'overview' }));
    await ui.renderAsync(draw(false));
    await flushMicrotasks();
    expect(ui.host.querySelector('[data-unavailable]')).toBeNull();

    await act(async () => {
      useDialog.setState({ current: undefined });
      if (req?.kind === 'confirm') req.resolve(true, true);
      await flushMicrotasks();
    });
    expect(calls).toContain('PUT /api/backend/settings');
    expect(calls).not.toContain('POST /api/m/local/p/usage/agy-read');

    await act(async () => {
      releaseSetting();
      await flushMicrotasks();
      await flushMicrotasks();
    });
    expect(calls).toContain('POST /api/m/local/p/usage/agy-read');
    expect(useStore.getState().toasts.some((x) => x.msg === t('usage.agy.started', { machine: 'Local' }))).toBe(true);
  });

  it('toasts manual refresh failures when keepMounted UsagePanel is hidden without hidden re-renders', async () => {
    let resolveRefresh!: (r: Response) => void;
    const refreshPromise = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input);
      if (url.startsWith('/api/p/usage/refresh')) return refreshPromise;
      if (url.includes('/cost')) return Response.json(costReport({ rows: [] }));
      return Response.json(snapshot(initialAccounts(), now));
    });

    let renders = 0;
    const draw = (shown: boolean) =>
      createElement(
        PanelShownContext.Provider,
        { value: shown },
        createElement(Profiler, { id: 'usage-refresh-hidden', onRender: () => void (renders += 1) }, inPanel(UsagePanel)),
      );

    await ui.renderAsync(draw(true));
    await flushMicrotasks();

    await act(async () => {
      ui.host.querySelector<HTMLButtonElement>('[data-action="usage.refresh"]')!.click();
    });
    // Hide the keepMounted panel while refreshNow is still in flight.
    await ui.renderAsync(draw(false));
    await flushMicrotasks();
    renders = 0;

    await act(async () => {
      resolveRefresh(Response.json({ error: 'rate_limited' }, { status: 429 }));
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(renders).toBe(0);
    expect(useStore.getState().toasts.some((x) => x.kind === 'error')).toBe(true);

    // Returning to visible reconciles the inline error state.
    await ui.renderAsync(draw(true));
    await flushMicrotasks();
    expect(ui.host.querySelector('.error-state, [role="alert"]')).not.toBeNull();
  });

  it('DeepseekKey isolates per-machine saves and toasts failures when switched away or unmounted', async () => {
    seedMachines([readyMachine('local', { kind: 'local', label: 'Local' }), readyMachine('box', { kind: 'ssh', label: 'Box' })], 'local');
    let resolveLocalPut!: (r: Response) => void;
    const localPut = new Promise<Response>((resolve) => {
      resolveLocalPut = resolve;
    });
    const puts: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PUT' && url.includes('/deepseek-key')) {
        puts.push({ url, body: JSON.parse(String(init.body)) });
        if (url.includes('/local/')) return localPut;
        return new Response(null, { status: 204 });
      }
      if (url === '/api/m/local/p/usage/deepseek-key') return Response.json({ saved: true });
      if (url === '/api/m/box/p/usage/deepseek-key') return Response.json({ saved: false });
      return Response.json({});
    });

    await ui.renderAsync(createElement(DeepseekKey));
    await flushMicrotasks();

    // Start saving on 'local'.
    const keyInput = () => ui.host.querySelector<HTMLInputElement>('[data-deepseek] input[type="password"]')!;
    await fillInput(keyInput(), 'sk-local');
    await act(async () => {
      ui.host.querySelector<HTMLButtonElement>('[data-deepseek-save]')!.click();
    });

    // Switch machine selector to 'box' and type a draft for 'box' while 'local' PUT is still in flight.
    const machineBtn = ui.host.querySelector<HTMLButtonElement>(
      `[data-deepseek] .picker-button[aria-label="${t('usage.deepseek.machine')}"]`,
    )!;
    await act(async () => machineBtn.click());
    const boxOpt = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((el) => el.textContent?.includes('Box'))!;
    await act(async () => boxOpt.click());
    await flushMicrotasks();
    await fillInput(keyInput(), 'sk-box-draft');

    // Reject 'local' PUT while viewing 'box' -> error toast fires for 'local' and 'box' UI is completely unaffected.
    await act(async () => {
      resolveLocalPut(Response.json({ error: 'forbidden' }, { status: 403 }));
      await flushMicrotasks();
      await flushMicrotasks();
    });
    expect(useStore.getState().toasts.some((x) => x.kind === 'error')).toBe(true);
    expect(keyInput().value).toBe('sk-box-draft');
    expect(ui.host.querySelector('[data-deepseek-status]')?.getAttribute('data-deepseek-status')).toBe('none');
    expect(ui.host.querySelector('.usage-footnote')).toBeNull();

    // Confirmed remove on 'box' still runs after unmounting DeepseekKey.
    await act(async () => {
      ui.host.querySelector<HTMLButtonElement>('[data-deepseek-save]')!.click();
      await flushMicrotasks();
    });
    expect(ui.host.querySelector('[data-deepseek-status]')?.getAttribute('data-deepseek-status')).toBe('saved');
    await act(async () => {
      ui.host.querySelector<HTMLButtonElement>('[data-deepseek-remove]')!.click();
    });
    const confirmReq = useDialog.getState().current;
    expect(confirmReq?.kind).toBe('confirm');
    await ui.unmount();
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (confirmReq?.kind === 'confirm') confirmReq.resolve(true);
      await flushMicrotasks();
    });
    expect(puts).toContainEqual({ url: '/api/m/box/p/usage/deepseek-key', body: { key: '' } });
  });
});
