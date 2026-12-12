// @vitest-environment jsdom
//
// What a panel acts on (state/panelScope.ts usePanelScope) and the kit's
// scope selector that shows it (ui/ScopeSelector.tsx): following the pane
// (the machine shown for the sidebar's panel, its own pane's for a panel in
// a pane) unless pinned, each instance pinned on its own and kept in this
// browser, a pin whose machine is gone following again; the selector's
// first option follows and shows what, the others pin, the wheel steps.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {} } }));

import { loadPref, useStore } from '../state/store';
import { FakeHub, settle } from './fakeTerms';
import type { MachineState } from '../lib/machine';
import { panelScopeKey, SIDEBAR, usePanelScope, type PanelScope } from '../state/panelScope';
import { FOLLOW, ScopeSelector } from '../ui/ScopeSelector';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let hub: FakeHub;

const machine = (id: string) => ({ id, label: id.toUpperCase(), kind: 'ssh', status: 'ready' }) as unknown as MachineState;

beforeEach(async () => {
  localStorage.clear();
  useStore.setState({ panelScopes: {} });
  hub = new FakeHub();
  hub.machine('m', [FakeHub.term('t1')], {
    version: 2,
    workspaces: [
      { id: 'mw1mw1mw', name: 'one', cwd: '', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 },
      { id: 'mw2mw2mw', name: 'two', cwd: '', tabs: [], selected: 0 },
    ],
    selected: 1,
  });
  hub.machine('n', [], {
    version: 2,
    workspaces: [
      {
        id: 'nw1nw1nw',
        name: 'there',
        cwd: '',
        tabs: [{ root: { view: { id: 'tm', plugin: 'monitor', kind: 'panel', panel: 'monitor' } }, focused: 'view:tm' }],
        selected: 0,
      },
    ],
    selected: 0,
  });
  hub.install();
  useStore.getState().setMachines([machine('m'), machine('n')]);
  useStore.getState().selectMachine('m');
  hub.model.subscribe('m');
  hub.model.subscribe('n');
  await settle();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/** Draws usePanelScope of a panel's instance; the latest result. */
function probe(panel: string, instance?: string) {
  const seen: { current?: PanelScope } = {};
  function Probe() {
    seen.current = usePanelScope(panel, instance);
    return null;
  }
  act(() => root.render(createElement(Probe)));
  return seen;
}

describe('usePanelScope', () => {
  it('follows the machine shown and its workspace in the sidebar, until pinned', async () => {
    const s = probe('monitor');
    expect(s.current).toMatchObject({ following: true, m: 'm', ws: 'mw2mw2mw', followed: { m: 'm', ws: 'mw2mw2mw' }, pinned: undefined });
    await act(async () => useStore.getState().setWorkspace('mw1mw1mw'));
    expect(s.current).toMatchObject({ m: 'm', ws: 'mw1mw1mw' });
    await act(async () => s.current!.pin({ m: 'n' }));
    expect(s.current).toMatchObject({ following: false, m: 'n', ws: undefined, followed: { m: 'm' } });
    // The machine shown changes; the pinned panel stays.
    await act(async () => useStore.getState().selectMachine('n'));
    expect(s.current).toMatchObject({ following: false, m: 'n' });
    await act(async () => s.current!.pin(undefined));
    expect(s.current).toMatchObject({ following: true, m: 'n' });
  });

  it('keeps each instance’s pin in this browser, and follows again when the machine pinned is gone', async () => {
    const s = probe('monitor', SIDEBAR);
    await act(async () => s.current!.pin({ m: 'n', repo: '/src' }));
    expect(loadPref('panelScopes', {})).toEqual({ [panelScopeKey('monitor', SIDEBAR)]: { m: 'n', repo: '/src' } });
    expect(s.current).toMatchObject({ m: 'n', repo: '/src' });
    // Another instance of the same panel is its own.
    const other = probe('monitor', 'view:elsewhere');
    expect(other.current).toMatchObject({ following: true, pinned: undefined });
    await act(async () => useStore.getState().setMachines([machine('m')]));
    const again = probe('monitor', SIDEBAR);
    expect(again.current).toMatchObject({ following: true, m: 'm', pinned: { m: 'n', repo: '/src' } });
  });

  it('follows its own pane’s machine and workspace when opened in a pane', () => {
    const s = probe('monitor', 'view:tm');
    expect(s.current).toMatchObject({ following: true, m: 'n', ws: 'nw1nw1nw', followed: { m: 'n', ws: 'nw1nw1nw' } });
  });
});

describe('the scope selector', () => {
  const options = [
    { value: 'm', label: 'M' },
    { value: 'n', label: 'N' },
  ];
  function Selector({ changes }: { changes: Array<string | undefined> }) {
    const [pinned, setPinned] = useState<string>();
    return createElement(ScopeSelector<string>, {
      options,
      pinned,
      followed: 'm',
      label: 'Machine',
      onChange: (v: string | undefined) => {
        changes.push(v);
        setPinned(v);
      },
    });
  }
  const button = () => host.querySelector<HTMLButtonElement>('.ui-scope')!;
  const rows = () => [...document.body.querySelectorAll<HTMLElement>('.picker-row')].map((r) => r.textContent);

  it('shows what it follows, pins to an option and follows again', async () => {
    const changes: Array<string | undefined> = [];
    await act(async () => root.render(createElement(Selector, { changes })));
    expect(button().textContent).toBe('M');
    expect(button().getAttribute('aria-label')).toBe('Machine');
    await act(async () => button().click());
    expect(rows()).toEqual([`${t('ui.scope.follow')}M`, 'M', 'N']);
    await act(async () => document.body.querySelector<HTMLElement>('[data-value="n"]')!.click());
    expect(changes).toEqual(['n']);
    expect(button().textContent).toBe('N');
    await act(async () => button().click());
    await act(async () => document.body.querySelector<HTMLElement>(`[data-value="${FOLLOW}"]`)!.click());
    expect(changes).toEqual(['n', undefined]);
    expect(button().textContent).toBe('M');
  });

  it('steps with the wheel from following to each option', async () => {
    const changes: Array<string | undefined> = [];
    await act(async () => root.render(createElement(Selector, { changes })));
    const wheel = () =>
      act(() => void button().dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, bubbles: true, cancelable: true })));
    await wheel();
    await wheel();
    await wheel();
    expect(changes).toEqual(['m', 'n']);
  });
});
