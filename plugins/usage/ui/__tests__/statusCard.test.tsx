// @vitest-environment jsdom
//
// The AI usage status bar item: its hover card shows on a rest, pins on a
// press in it, and clicking the status item opens the panel and closes the
// card.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { readyMachine, seedMachines } from '@test/hub';
import { useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { HOVER_OPEN_MS } from '@workspace/ui';
import { resetOverlays } from '@workspace/ui/overlay';
import { UsageStatusItem } from '../StatusItem';
import { useUsage } from '../state';

const ui = withTestRoot();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 404 })),
  );
  seedMachines([readyMachine('gpu', { label: 'GPU Server', platform: 'linux/amd64', info: null })], 'gpu');
  useStore.getState().setPanel(undefined);
});

afterEach(() => {
  ui.unmount();
  resetOverlays();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const card = () => document.querySelector<HTMLElement>('.ui-hover-card');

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
