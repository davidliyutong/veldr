// @vitest-environment jsdom
//
// The status bar's hover cards (the kit's HoverCard): the monitor's, whose
// click pins it and whose Pin as Panel shows the Task Manager of the
// machine; the AI usage item's, whose click keeps showing the panel and
// whose card a press pins; each card closes as it moves its content to a
// panel.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

import { MonitorStatusItem } from '../../../../plugins/monitor/ui/StatusItem';
import { useMonitor } from '../../../../plugins/monitor/ui/state';
import { UsageStatusItem } from '../../../../plugins/usage/ui/StatusItem';
import { useUsage } from '../../../../plugins/usage/ui/state';
import { useSettings } from '../../core/settings';
import { useStore } from '../../state/store';
import { HOVER_OPEN_MS } from '@workspace/ui';
import { resetOverlays } from '@workspace/ui/overlay';

const ui = withTestRoot();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 404 })),
  );
  useStore.setState({
    order: ['gpu'],
    machineId: 'gpu',
    panel: undefined,
    machines: {
      gpu: { id: 'gpu', label: 'GPU Server', kind: 'ssh', status: 'ready', platform: 'linux/amd64', enabled: true, updated_at: 0 },
    },
  });
  useMonitor.setState({ machines: {} });
});

afterEach(() => {
  ui.unmount();
  resetOverlays();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const card = () => document.querySelector<HTMLElement>('.ui-hover-card');

describe('the monitor’s status card', () => {
  it('pins on a click, and its Pin as Panel shows the Task Manager of the machine', async () => {
    useSettings.setState({ values: { 'monitor.statusBar': { value: true, source: 'global' } } });
    await ui.renderAsync(createElement(MonitorStatusItem));
    const item = ui.host.querySelector<HTMLButtonElement>('.monitor-status-item')!;
    expect(item.getAttribute('aria-haspopup')).toBe('dialog');
    await act(async () => item.click());
    expect(card()!.dataset.pinned).toBe('');
    expect(card()!.querySelector('.ui-hover-card-title')!.textContent).toContain('GPU Server');
    await act(async () => card()!.querySelector<HTMLButtonElement>('[data-hover-card-action="panel"]')!.click());
    expect(useStore.getState().panel).toBe('monitor');
    expect(card()).toBeNull();
  });
});

describe('the AI usage status card', () => {
  it('shows on a rest, keeps the click for the panel, and pins on a press in it', async () => {
    const now = Date.now() / 1000;
    useSettings.setState({ values: { 'usage.statusBar': { value: true, source: 'global' } } as never });
    useUsage.setState({
      remaining: false,
      cost: undefined,
      snapshot: {
        at: now,
        accounts: [
          {
            key: 'claude:a',
            provider: 'claude',
            email: 'a@example.com',
            machines: ['gpu'],
            windows: [{ kind: 'session', usedPct: 40, resetsAt: now + 3600, windowSec: 18000 }],
          },
        ],
      } as never,
    });
    await ui.renderAsync(createElement(UsageStatusItem));
    const item = ui.host.querySelector<HTMLButtonElement>('.usage-status-item')!;
    expect(item.getAttribute('aria-keyshortcuts')).toBe('Alt+ArrowDown');
    await act(async () => void item.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })));
    await act(async () => void vi.advanceTimersByTime(HOVER_OPEN_MS));
    expect(card()!.querySelector('[data-account="claude:a"]')).not.toBeNull();
    expect(card()!.dataset.pinned).toBeUndefined();
    await act(async () => void card()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(card()!.dataset.pinned).toBe('');
    // Its own press still shows the panel, and closes the card.
    await act(async () => item.click());
    expect(useStore.getState().panel).toBe('usage');
    expect(card()).toBeNull();
  });
});
