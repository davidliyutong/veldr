// @vitest-environment jsdom
//
// The monitor's status bar hover card: a click pins it, and Pin as Panel
// shows the Task Manager of the machine and closes the card.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { readyMachine, seedMachines } from '@test/hub';
import { useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { resetOverlays } from '@workspace/ui/overlay';
import { MonitorStatusItem } from '../StatusItem';
import { useMonitor } from '../state';

const ui = withTestRoot();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 404 })),
  );
  seedMachines([readyMachine('gpu', { label: 'GPU Server', platform: 'linux/amd64', info: null })], 'gpu');
  useStore.getState().setPanel(undefined);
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
