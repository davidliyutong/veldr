// @vitest-environment jsdom
//
// Wave 5C Workspace selector narrowing & explicit-dep ensureTabStop tests:
// 1. Layout changes on unrelated machines trigger zero TabView re-renders.
// 2. Closing a kept hidden pane on another machine still evicts it cleanly.
// 3. Terminal churn on an unrelated machine triggers zero TabItem re-renders.
// 4. Switching active tabs and toggling Settings tab keeps one roving tab stop.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), ws: null } }));
vi.mock('../../terminal/desktopView', () => ({
  registerTerminalRenderer: () => () => {},
  TerminalView: ({ terminal }: { terminal: string }) => createElement('div', { className: 'mock-term', 'data-term': terminal }),
}));
vi.mock('../../components/SettingsPage', () => ({
  SettingsPage: () => createElement('div', { className: 'mock-settings' }, 'settings'),
}));

import { TabView, Workspace } from '../../components/Workspace';
import * as L from '../../core/layout';
import { useSettings } from '../../core/settings';
import { definePlugins } from '../../plugin-host/registry';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { FakeHub, machineMap, readyMachine, settle } from '../fakeTerms';
import { layoutOf, termTab, workspaceOf } from '../layoutFixtures';

const ui = withTestRoot();
let hub: FakeHub;

beforeEach(() => {
  definePlugins([]);
  useSettings.setState({ loaded: true, values: {} });
  useStore.setState({
    machineId: 'mA',
    machines: machineMap(
      readyMachine('mA', { kind: 'local', label: 'Alpha', os: 'darwin', arch: 'arm64' }),
      readyMachine('mB', { kind: 'ssh', label: 'Beta', os: 'linux', arch: 'amd64' }),
    ),
    order: ['mA', 'mB'],
    settingsTab: undefined,
    renaming: undefined,
  });
  hub = new FakeHub();
  hub.machine(
    'mA',
    [FakeHub.term('ta1', { cwd: '/home/u' }), FakeHub.term('ta2', { cwd: '/home/u' })],
    layoutOf(workspaceOf([termTab('ta1', { name: 'One' }), termTab('ta2', { name: 'Two' })], { id: 'wsa11111', name: 'Alpha' })),
  );
  hub.machine(
    'mB',
    [FakeHub.term('tb1', { cwd: '/home/u' }), FakeHub.term('tb2', { cwd: '/home/u' })],
    layoutOf(workspaceOf([termTab('tb1', { name: 'B1' }), termTab('tb2', { name: 'B2' })], { id: 'wsb11111', name: 'Beta' })),
  );
  hub.install();
});

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
});

describe('Workspace TabView / TabItem selector narrowing & ensureTabStop deps', () => {
  it('triggers zero TabView re-renders when an unrelated machine layout changes, and still evicts closed hidden panes', async () => {
    await act(async () => {
      hub.model.subscribe('mA');
      hub.model.subscribe('mB');
      await settle();
    });
    const wsA = useTerms.getState().layouts.mA!.workspaces[0]!;
    const tabA0 = wsA.tabs[0]!;
    let tabViewRenders = 0;

    await ui.renderAsync(
      createElement(
        Profiler,
        { id: 'tabview', onRender: () => void tabViewRenders++ },
        createElement(TabView, { m: 'mA', ws: wsA.id, tab: tabA0 }),
      ),
    );
    await act(async () => settle());

    // Machine B has no panes mounted in TabView: mutating Machine B's layout triggers ZERO TabView renders!
    tabViewRenders = 0;
    await act(async () => {
      hub.model.mutate('mB', (l) => L.selectTab(l, 'wsb11111', 1));
      await settle();
    });
    expect(tabViewRenders).toBe(0);

    // Switch TabView to Machine B's tab 1, then back to Machine A's tab 0 so tb2 stays kept-hidden.
    const wsB = useTerms.getState().layouts.mB!.workspaces[0]!;
    await ui.renderAsync(
      createElement(
        Profiler,
        { id: 'tabview', onRender: () => void tabViewRenders++ },
        createElement(TabView, { m: 'mB', ws: wsB.id, tab: wsB.tabs[1]! }),
      ),
    );
    await ui.renderAsync(
      createElement(
        Profiler,
        { id: 'tabview', onRender: () => void tabViewRenders++ },
        createElement(TabView, { m: 'mA', ws: wsA.id, tab: tabA0 }),
      ),
    );
    expect(ui.host.querySelector('.pane.kept [data-term="tb2"]')).not.toBeNull();

    // Mutating an UNRELATED tab (tb1) on Machine B still leaves tb2's leaf identity intact -> ZERO TabView renders!
    tabViewRenders = 0;
    await act(async () => {
      hub.model.mutate('mB', (l) => L.renameTab(l, 'wsb11111', 0, 'Renamed B1'));
      await settle();
    });
    expect(tabViewRenders).toBe(0);

    // Closing the kept hidden pane tb2 on Machine B MUST still re-render TabView and evict it!
    await act(async () => {
      hub.model.mutate('mB', (l) => L.closePane(l, 'tb2'));
      await settle();
    });
    expect(tabViewRenders).toBeGreaterThanOrEqual(1);
    expect(ui.host.querySelector('.pane.kept [data-term="tb2"]')).toBeNull();
  });

  it('isolates TabItem from other-machine terminal churn and maintains one roving tab stop across tab and Settings switches', async () => {
    await act(async () => {
      hub.model.subscribe('mA');
      hub.model.subscribe('mB');
      await settle();
    });
    let wsRenders = 0;
    await ui.renderAsync(createElement(Profiler, { id: 'workspace', onRender: () => void wsRenders++ }, createElement(Workspace)));
    await act(async () => settle());

    const stops = () => [...ui.host.querySelectorAll<HTMLElement>('.tabbar-tabs .tab[tabindex="0"]')];
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.getAttribute('data-tab')).toBe('0');

    const tabPanesSpy = vi.spyOn(L, 'tabPanes');
    wsRenders = 0;
    tabPanesSpy.mockClear();

    // Terminal churn on Machine B triggers zero Workspace / TabItem / TabView re-renders on Machine A.
    await act(async () => {
      hub.event('mB', 'title', 'tb1', { title: 'Remote Build' });
      hub.event('mB', 'agent', 'tb1', { agent: 'codex', agent_status: 'blocked' });
      await settle();
    });
    expect(wsRenders).toBe(0);
    expect(tabPanesSpy.mock.calls.filter(([tb]) => tb.id.startsWith('ta'))).toHaveLength(0);

    // Switching active tab updates the tab stop via explicit-dep ensureTabStop.
    await act(async () => {
      hub.model.mutate('mA', (l) => L.selectTab(l, 'wsa11111', 1));
      await settle();
    });
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.getAttribute('data-tab')).toBe('1');

    // Opening Settings tab moves the active tab stop to #settings-tab; closing restores tab 1.
    await act(async () => {
      useStore.getState().openSettings('global');
    });
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.id).toBe('settings-tab');

    await act(async () => {
      useStore.getState().openSettings(false);
    });
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.getAttribute('data-tab')).toBe('1');
  });
});
