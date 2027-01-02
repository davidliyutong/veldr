// @vitest-environment jsdom
//
// Wave 5C Sidebar selector isolation & explicit-dep ensureTabStop tests:
// 1. Terminal churn on Machine B triggers zero re-renders of Sidebar and
//    Machine A's workspace rows.
// 2. Switching machineId from Machine A to Machine B leaves Sidebar and
//    unrelated Machine C untouched while keeping a single roving tab stop.
// 3. Updating Machine B's MachineState leaves Sidebar and Machine A untouched.

import { install as installInbox } from '../../../../plugins/agents/ui/window';
import { installMachineSidebar } from '../../../../plugins/machines/ui/sidebar';
import { mountResidents } from '../../plugin-host/platform/resident';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

const renderCounts = vi.hoisted(() => ({ sidebar: 0 }));

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), ws: null } }));
vi.mock('../../components/SidebarPanels', () => ({
  SidebarPanels: () => {
    renderCounts.sidebar += 1;
    return null;
  },
}));

import * as registryMod from '../../plugin-host/registry';
import { Sidebar } from '../../components/Sidebar';
import { useStore } from '../../state/store';
import { FakeHub, readyMachine, settle } from '../fakeTerms';
import { layoutOf, termTab, workspaceOf } from '../layoutFixtures';

const ui = withTestRoot();
let hub: FakeHub;

beforeAll(() => mountResidents(installMachineSidebar, installInbox));

beforeEach(() => {
  renderCounts.sidebar = 0;
  localStorage.clear();
  useStore.setState({
    connected: true,
    order: [],
    machines: {},
    machineId: undefined,
    renaming: undefined,
  });
  hub = new FakeHub();
  hub.machine(
    'mA',
    [FakeHub.term('ta1', { cwd: '/home/u/alpha' })],
    layoutOf([workspaceOf([termTab('ta1')], { id: 'wsa11111', name: 'alpha', cwd: '/home/u/alpha' })]),
  );
  hub.machine(
    'mB',
    [FakeHub.term('tb1', { cwd: '/home/u/beta' })],
    layoutOf([workspaceOf([termTab('tb1')], { id: 'wsb11111', name: 'beta', cwd: '/home/u/beta' })]),
  );
  hub.machine(
    'mC',
    [FakeHub.term('tc1', { cwd: '/home/u/gamma' })],
    layoutOf([workspaceOf([termTab('tc1')], { id: 'wsc11111', name: 'gamma', cwd: '/home/u/gamma' })]),
  );
  hub.install();
  const s = useStore.getState();
  s.setMachines([
    readyMachine('mA', { label: 'Alpha', home: '/home/u' }),
    readyMachine('mB', { label: 'Beta', home: '/home/u' }),
    readyMachine('mC', { label: 'Gamma', home: '/home/u' }),
  ]);
  s.selectMachine('mA');
});

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
});

async function mountSidebar() {
  await act(async () => {
    hub.model.subscribe('mA');
    hub.model.subscribe('mB');
    hub.model.subscribe('mC');
    await settle();
  });
  await ui.renderAsync(createElement(Sidebar));
  await act(async () => settle());
}

describe('Sidebar narrowed selectors & explicit-dep ensureTabStop', () => {
  it('isolates Machine A WorkspaceItems and Sidebar from terminal churn on Machine B', async () => {
    await mountSidebar();

    const wsA = ui.host.querySelector<HTMLElement>('.ws-item[data-m="mA"][data-ws-id="wsa11111"]');
    const wsB = ui.host.querySelector<HTMLElement>('.ws-item[data-m="mB"][data-ws-id="wsb11111"]');
    expect(wsA).not.toBeNull();
    expect(wsB).not.toBeNull();

    // useWorkspaceIndicators runs inside WorkspaceItem's render body (never in a selector).
    const wsItemSpy = vi.spyOn(registryMod, 'useWorkspaceIndicators');
    renderCounts.sidebar = 0;
    wsItemSpy.mockClear();

    // High-frequency terminal events on Machine B (title, foreground, agent_status).
    await act(async () => {
      hub.event('mB', 'foreground', 'tb1', { pid: 900, argv: ['cargo', 'test'], cwd: '/home/u/beta/sub' });
      hub.event('mB', 'title', 'tb1', { title: 'cargo test' });
      hub.event('mB', 'agent', 'tb1', { agent: 'claude', agent_status: 'working' });
      await settle();
    });

    // Machine B's workspace updated its dot, while Sidebar itself and Machine A/C WorkspaceItems had ZERO renders.
    expect(ui.host.querySelector('.ws-item[data-m="mB"] .dot-working')).not.toBeNull();
    expect(renderCounts.sidebar).toBe(0);
    expect(wsItemSpy.mock.calls.filter(([m]) => m === 'mA')).toHaveLength(0);
    expect(wsItemSpy.mock.calls.filter(([m]) => m === 'mC')).toHaveLength(0);
    expect(wsItemSpy.mock.calls.filter(([m]) => m === 'mB').length).toBeGreaterThanOrEqual(1);
  });

  it('isolates Sidebar and Machine A from Machine B state updates and keeps one tab stop across machine switches', async () => {
    await mountSidebar();

    // Initial tab stop lands on selected workspace of mA.
    const stops = () => [...ui.host.querySelectorAll<HTMLElement>('.sidebar-scroll [data-nav][tabindex="0"]')];
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.dataset.nav).toBe('w:mA:wsa11111');

    const wsItemSpy = vi.spyOn(registryMod, 'useWorkspaceIndicators');
    renderCounts.sidebar = 0;
    wsItemSpy.mockClear();

    // Updating Machine B's state in useStore does not re-render Sidebar or Machine A/C.
    await act(async () => {
      useStore.getState().upsertMachine(readyMachine('mB', { label: 'Beta Renamed', home: '/home/u' }));
    });
    expect(renderCounts.sidebar).toBe(0);
    expect(ui.host.querySelector('.machine[data-machine="mB"] .machine-label')?.textContent).toBe('Beta Renamed');
    expect(wsItemSpy.mock.calls.filter(([m]) => m === 'mA')).toHaveLength(0);
    expect(wsItemSpy.mock.calls.filter(([m]) => m === 'mC')).toHaveLength(0);

    // Switching machineId from mA -> mB does not re-render Sidebar or unrelated Machine C,
    // and updates the roving tab stop to mB's selected workspace.
    renderCounts.sidebar = 0;
    wsItemSpy.mockClear();
    await act(async () => {
      useStore.getState().selectMachine('mB');
    });
    expect(renderCounts.sidebar).toBe(0);
    expect(wsItemSpy.mock.calls.filter(([m]) => m === 'mC')).toHaveLength(0);
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.dataset.nav).toBe('w:mB:wsb11111');
  });
});
