// @vitest-environment jsdom
//
// Hidden keepMounted gating invariants for TaskManagerPanel:
// 1. Background useMonitor updates (e.g. from MonitorStatusItem polling) and
//    useTerms updates trigger 0 re-renders while PanelShownContext is false.
// 2. useWide ResizeObserver disconnects when hidden and reconnects on show.
// 3. Returning to shown reconciles synchronously to latest metrics/processes in 1 render.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler } from 'react';
import { PanelShownContext } from '@workspace/ui';
import { useTerms } from '../../../../renderer/src/state/terms';
import { inPanel } from '@test/panel';
import { useMonitor } from '../state';
import { TaskManagerPanel } from '../TaskManagerPanel';
import { host, root, monitorFixture } from './monitorFixture';

monitorFixture();

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

describe('TaskManagerPanel hidden gating', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips hidden re-renders on background useMonitor/useTerms updates, disconnects ResizeObserver, and reconciles on show', async () => {
    let activeObservers = 0;
    const OrigRO = globalThis.ResizeObserver;
    class TrackingRO {
      private observed = false;
      constructor(_cb: ResizeObserverCallback) {}
      observe() {
        if (!this.observed) {
          this.observed = true;
          activeObservers++;
        }
      }
      unobserve() {}
      disconnect() {
        if (this.observed) {
          this.observed = false;
          activeObservers--;
        }
      }
    }
    vi.stubGlobal('ResizeObserver', TrackingRO);

    try {
      let renders = 0;
      const draw = (shown: boolean) =>
        createElement(
          PanelShownContext.Provider,
          { value: shown },
          createElement(Profiler, { id: 'tm-hidden', onRender: () => void (renders += 1) }, inPanel(TaskManagerPanel)),
        );

      await act(async () => root.render(draw(true)));
      await settle();
      expect(activeObservers).toBeGreaterThanOrEqual(1);
      const observersWhileShown = activeObservers;

      // Hide TaskManagerPanel: useWide ResizeObserver disconnects.
      await act(async () => root.render(draw(false)));
      await settle();
      expect(activeObservers).toBeLessThan(observersWhileShown);

      // Simulate MonitorStatusItem polling updating useMonitor + useTerms mutations while hidden.
      renders = 0;
      await act(async () => {
        useMonitor.setState((s) => {
          const cur = s.machines.gpu;
          if (!cur?.metrics) return s;
          return {
            machines: {
              ...s.machines,
              gpu: {
                ...cur,
                metrics: { ...cur.metrics, cpu: { ...cur.metrics.cpu, usagePct: 91 } },
              },
            },
          };
        });
        useTerms.setState((s) => ({
          machines: {
            ...s.machines,
            gpu: { ...(s.machines.gpu ?? {}), terminals: { t99: { address: 't99', title: 'htop' } as never } } as never,
          },
        }));
      });
      expect(renders).toBe(0);

      // Show again with polling held pending: proves TaskManagerPanel reconciles
      // synchronously from useMonitor (91%) before any new poll response returns.
      const prevFetch = globalThis.fetch;
      vi.stubGlobal('fetch', () => new Promise(() => {}));
      try {
        await act(async () => root.render(draw(true)));
        expect(renders).toBeGreaterThanOrEqual(1);
        expect(activeObservers).toBe(observersWhileShown);
        expect(host.querySelector('[data-metric="cpu"]')?.textContent).toContain('91%');
      } finally {
        vi.stubGlobal('fetch', prevFetch);
      }
    } finally {
      vi.stubGlobal('ResizeObserver', OrigRO);
    }
  });
});
