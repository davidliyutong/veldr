// @vitest-environment jsdom
//
// Status bar items that react to the mouse: the AI usage item shows a
// hover card (the kit's) of its accounts, tightest first, on hover. (Uploads and downloads open
// from a press, not on hover: transfers.test.ts.)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { useStore } from '../state/store';
import { useSettings } from '../settings';
import { HOVER_CLOSE_MS, HOVER_OPEN_MS } from '../ui/useHoverOpen';
import { UsageStatusItem } from '../plugins/usage/StatusItem';
import { applySnapshot, setView, useUsage } from '../plugins/usage/state';
import type { UsageAccount, UsageSnapshot } from '../plugins/usage/model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function pointer(el: Element, type: 'pointerover' | 'pointerout', pointerType = 'mouse', related: Element | null = null) {
  const e = new MouseEvent(type, { bubbles: true, relatedTarget: related });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  act(() => void el.dispatchEvent(e));
}
const enter = (el: Element, pointerType = 'mouse') => pointer(el, 'pointerover', pointerType);
const leave = (el: Element, pointerType = 'mouse') => pointer(el, 'pointerout', pointerType);
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('usage status item on hover', () => {
  const now = Math.floor(Date.now() / 1000);
  const account = (key: string, pct: number): UsageAccount => ({
    key,
    provider: key.split(':')[0],
    status: 'ok',
    machines: ['local'],
    seenAt: now,
    windows: [{ kind: 'session', usedPct: pct, resetsAt: now + 3600, windowSec: 18000 }],
  });
  const item = () => host.querySelector<HTMLButtonElement>('.usage-status-item')!;
  const card = () => document.querySelector('.usage-hover');

  beforeEach(async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
    useSettings.setState({ values: {}, viewOnly: false });
    useUsage.setState({ snapshot: undefined, cost: undefined });
    setView({ remaining: false });
    useStore.getState().setPanel(undefined);
    await act(async () => root.render(createElement(UsageStatusItem)));
    const snap: UsageSnapshot = {
      updatedAt: now,
      refresh: 'adaptive',
      interval: 1800,
      polling: false,
      accounts: [account('codex:a', 40), account('claude:b', 85), account('grok:c', 60)],
      machines: {},
      status: {},
    };
    await act(async () => applySnapshot(snap));
  });

  it('shows the accounts, tightest first, and hides after leaving', () => {
    expect(item().hasAttribute('title')).toBe(false);
    enter(item());
    wait(HOVER_OPEN_MS + 1);
    const c = card()!;
    expect(c.getAttribute('role')).toBe('dialog');
    expect(item().getAttribute('aria-details')).toBe(c.id);
    const keys = [...c.querySelectorAll<HTMLElement>('[data-account]')].map((r) => r.dataset.account);
    expect(keys).toEqual(['claude:b', 'grok:c', 'codex:a']);
    expect(c.textContent).toContain('85% used');
    leave(item());
    wait(HOVER_CLOSE_MS + 1);
    expect(card()).toBeNull();
    expect(item().hasAttribute('aria-details')).toBe(false);
  });

  it("adds today's spend only once the cost report is loaded", async () => {
    enter(item());
    wait(HOVER_OPEN_MS + 1);
    expect(card()!.querySelector('.usage-hover-today')).toBeNull();
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    await act(async () =>
      useUsage.setState({
        cost: {
          generatedAt: now,
          days: 90,
          weekHours: 168,
          monthHours: 750,
          machines: {},
          rows: [
            {
              day,
              provider: 'claude',
              model: 'm',
              machine: 'local',
              input: 1500,
              cached: 0,
              cacheWrite: 0,
              output: 0,
              requests: 1,
              cost: 12.5,
              priced: true,
            },
          ],
        },
      }),
    );
    expect(card()!.querySelector('.usage-hover-today')!.textContent).toContain('$12.50');
  });

  it('still toggles the panel on a click', () => {
    enter(item());
    wait(HOVER_OPEN_MS + 1);
    act(() => item().click());
    expect(useStore.getState().panel).toBe('usage');
    expect(card()).toBeNull();
  });
});
