// @vitest-environment jsdom
//
// The sidebar folds disabled machines, renames a machine in place, in its
// header, and shows the workspaces of the machines followed.

import { install as installInbox } from '../../../../plugins/agents/ui/window';
import { installMachineSidebar } from '../../../../plugins/machines/ui/sidebar';
import { mountResidents } from '../../plugin-host/platform/resident';
import { startMachineRename } from '../../plugin-host/machineSidebar';
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

import { actions } from '../../actions';
import { useStore } from '../../state/store';
import { FakeHub, machineState, readyMachine, settle } from '../fakeTerms';
import { layoutOf, termTab, workspaceOf } from '../layoutFixtures';
import type { MachineState } from '../../lib/machine';
import * as L from '../../core/layout';
import { Sidebar } from '../../components/Sidebar';
import { tooltipText } from '@workspace/ui/testing';

describe('Sidebar machines', () => {
  const ui = withTestRoot();
  const gpu = readyMachine('gpu', { info: null });

  beforeAll(() => mountResidents(installMachineSidebar, installInbox));
  beforeEach(async () => {
    // A machine's fold is kept by the browser: each test starts without one.
    localStorage.clear();
    const s = useStore.getState();
    s.setConnected(true);
    s.setMachines([machineState('gpu', { status: 'disabled', info: null })]);

    await ui.renderAsync(createElement(Sidebar));
  });
  afterEach(async () => {
    await ui.unmount();
    useStore.getState().setRenaming(undefined);
    vi.unstubAllGlobals();
  });

  it('lists the workspaces of a followed machine with their agents', async () => {
    const hub = new FakeHub();
    hub.machine(
      'gpu',
      [FakeHub.term('t1', { agent: 'claude', agent_status: 'blocked' }), FakeHub.term('t2')],
      layoutOf(
        [
          workspaceOf([termTab('t1')], { id: 'aaaaaaaa', name: 'api', cwd: '/srv/api' }),
          workspaceOf([termTab('t2'), termTab('t3')], { id: 'bbbbbbbb', name: 'web' }),
        ],
        1,
      ),
    );
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([gpu]);
    });
    const show = [...ui.host.querySelectorAll<HTMLElement>('.ws-item')].find((e) => e.textContent === 'Show its terminals');
    await act(async () => show!.click());
    await act(settle);
    expect(useStore.getState().machineId).toBe('gpu');
    expect(hub.model.isSubscribed('gpu')).toBe(true);
    const items = Array.from(ui.host.querySelectorAll<HTMLElement>('.ws-item[data-ws-id]'));
    expect(items.map((e) => e.querySelector('.ellipsis')?.textContent)).toEqual(['api', 'web']);
    // The second workspace is selected; t3 is gone, so web has one tab.
    expect(items[1].classList.contains('selected')).toBe(true);
    expect(items[0].querySelector('.dot-blocked')).not.toBeNull();
    expect(ui.host.querySelector('.inbox')?.textContent).toContain('claude');
    await act(async () => items[0].click());
    await act(settle);
    expect(hub.model.layout('gpu')?.selected).toBe(0);
  });

  it('moves between the agents with the arrows, one Tab stop, and shows one with Enter', async () => {
    const hub = new FakeHub();
    hub.machine(
      'gpu',
      [FakeHub.term('t1', { agent: 'claude', agent_status: 'blocked' }), FakeHub.term('t2', { agent: 'codex', agent_status: 'done' })],
      layoutOf([
        workspaceOf([termTab('t1')], { id: 'aaaaaaaa', name: 'api' }),
        workspaceOf([termTab('t2')], { id: 'bbbbbbbb', name: 'web' }),
      ]),
    );
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([gpu]);
    });
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);
    // The kit's List: its rows are the Tab stops.
    const agents = () => [...ui.host.querySelectorAll<HTMLElement>('.inbox [role="row"][data-sel-id]')];
    expect(agents().map((a) => a.tabIndex)).toEqual([0, -1]);
    await act(async () => agents()[0].focus());
    const key = (k: string) =>
      act(
        async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })),
      );
    await key('ArrowDown');
    expect(document.activeElement).toBe(agents()[1]);
    expect(agents().map((a) => a.tabIndex)).toEqual([-1, 0]);
    await key('Home');
    expect(document.activeElement).toBe(agents()[0]);
    await key('End');
    await key('Enter');
    await act(settle);
    expect(hub.model.layout('gpu')?.selected).toBe(1);
  });

  it('names workspaces without a name after their folder, keeps rows quiet and renames them in place', async () => {
    const hub = new FakeHub();
    hub.machine(
      'gpu',
      [FakeHub.term('t1'), FakeHub.term('t2'), FakeHub.term('t3'), FakeHub.term('t4', { cwd: '/home/u/notes' })],
      layoutOf([
        workspaceOf([termTab('t1'), termTab('t2')], { id: 'aaaaaaaa', name: '', cwd: '/home/u/src/website' }),
        workspaceOf([termTab('t3')], { id: 'bbbbbbbb', name: 'Workspace', cwd: '/home/u' }),
        workspaceOf([termTab('t4')], { id: 'cccccccc', name: 'notes', cwd: '/home/u/notes' }),
      ]),
    );
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([readyMachine('gpu', { home: '/home/u' })]);
    });
    await act(async () => useStore.getState().selectMachine('gpu'));
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);
    const items = () => Array.from(ui.host.querySelectorAll<HTMLElement>('.ws-item[data-ws-id]'));
    expect(items().map((e) => e.querySelector('.ws-name')?.textContent)).toEqual(['website', '~', 'notes']);
    // No tab count in the row; the tooltip has it with the directory.
    expect(items()[0].textContent).toBe('1website');
    // The name's tooltip (not the row's: the arrows going through the rows show none).
    expect(tooltipText(items()[0].querySelector<HTMLElement>('.ws-name')!)).toBe('website · ~/src/website · 2 tabs');
    expect(tooltipText(items()[1].querySelector<HTMLElement>('.ws-name')!)).toContain('~ · 1 tab');
    expect(items()[0].title).toBe('');
    // Renamed in place: the field starts with the name shown and has no
    // placeholder; an emptied name gives the folder's back.
    const rename = async (id: string, value: string) => {
      await act(async () => actions.startWorkspaceRename('gpu', id));
      const input = ui.host.querySelector<HTMLInputElement>('.ws-item input')!;
      expect(input.placeholder).toBe('');
      input.value = value;
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      await act(settle);
    };
    await rename('aaaaaaaa', 'site');
    expect(hub.layout('gpu')?.workspaces[0].name).toBe('site');
    await rename('cccccccc', '');
    expect(hub.layout('gpu')?.workspaces[2].name).toBe('');
    expect(items().map((e) => e.querySelector('.ws-name')?.textContent)).toEqual(['site', '~', 'notes']);
  });

  it('prioritizes fixed workspace path basename even when its only terminal cds elsewhere', async () => {
    const hub = new FakeHub();
    hub.machine(
      'gpu',
      [FakeHub.term('t1', { cwd: '/tmp/other' }), FakeHub.term('t2', { cwd: '/home/u/dynamic' })],
      layoutOf([
        workspaceOf([termTab('t1')], { id: 'fixedws1', name: '', cwd: '/home/u/projects/veldr' }),
        workspaceOf([termTab('t2')], { id: 'freews01', name: '' }),
      ]),
    );
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([readyMachine('gpu', { home: '/home/u' })]);
    });
    await act(async () => useStore.getState().selectMachine('gpu'));
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);
    const names = () => Array.from(ui.host.querySelectorAll<HTMLElement>('.ws-item[data-ws-id] .ws-name')).map((e) => e.textContent);
    // Fixed-path workspace stays 'veldr' despite t1 being in /tmp/other; unpinned follows 'dynamic'.
    expect(names()).toEqual(['veldr', 'dynamic']);

    // Explicit manual rename still takes precedence over fixed path.
    await act(async () => hub.model.mutate('gpu', (l) => L.renameWorkspace(l, 'fixedws1', 'Custom')));
    await act(settle);
    expect(names()).toEqual(['Custom', 'dynamic']);

    // Clearing the fixed path falls back to dynamic terminal cwd.
    await act(async () => hub.model.mutate('gpu', (l) => L.editWorkspace(l, 'fixedws1', '', '')));
    await act(settle);
    expect(names()).toEqual(['other', 'dynamic']);
  });

  it('hides blue unread dots on muted workspaces/tabs and in the inbox, restoring when unmuted', async () => {
    const hub = new FakeHub();
    hub.machine(
      'gpu',
      [FakeHub.term('t1', { agent: 'claude', agent_status: 'blocked' }), FakeHub.term('t2', { agent: 'codex', agent_status: 'done' })],
      layoutOf(workspaceOf([termTab('t1'), termTab('t2')], { id: 'aaaaaaaa', name: 'api', cwd: '/srv/api' })),
    );
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([gpu]);
    });
    await act(async () => useStore.getState().selectMachine('gpu'));
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);

    const wsRow = () => ui.host.querySelector<HTMLElement>('.ws-item[data-ws-id="aaaaaaaa"]')!;
    expect(wsRow().querySelector('.dot-blocked')).not.toBeNull();
    expect(ui.host.querySelectorAll('.inbox-item')).toHaveLength(2);

    // Muting tab 0 (blocked) hides its blue dot from the workspace and inbox; tab 1 (done) remains.
    await act(async () => hub.model.mutate('gpu', (l) => L.muteTab(l, 'aaaaaaaa', 0, true)));
    await act(settle);
    expect(wsRow().querySelector('.dot-blocked')).toBeNull();
    expect(wsRow().querySelector('.dot-done')).not.toBeNull();
    expect(ui.host.querySelectorAll('.inbox-item')).toHaveLength(1);

    // Muting the workspace hides all unread/attention dots on it and in the inbox.
    await act(async () => hub.model.mutate('gpu', (l) => L.muteWorkspace(l, 'aaaaaaaa', true)));
    await act(settle);
    expect(wsRow().querySelector('.dot')).toBeNull();
    expect(wsRow().querySelector('.ws-muted')).not.toBeNull();
    expect(ui.host.querySelectorAll('.inbox-item')).toHaveLength(0);

    // Unmuting the workspace and tab restores the blue dot and inbox items.
    await act(async () => hub.model.mutate('gpu', (l) => L.muteTab(L.muteWorkspace(l, 'aaaaaaaa', false), 'aaaaaaaa', 0, false)));
    await act(settle);
    expect(wsRow().querySelector('.dot-blocked')).not.toBeNull();
    expect(ui.host.querySelectorAll('.inbox-item')).toHaveLength(2);
  });

  it('folds disabled machines until opened, and unfolds them once enabled', async () => {
    const head = () => ui.host.querySelector<HTMLElement>('.machine-head')!;
    expect(ui.host.querySelector('.machine-body')).toBeNull();
    await act(async () => head().click());
    expect(ui.host.querySelector('.machine-body')).not.toBeNull();
    await act(async () => head().click());
    expect(ui.host.querySelector('.machine-body')).toBeNull();

    const setStatus = (status: Exclude<MachineState['status'], 'error'>) =>
      act(async () => useStore.getState().setMachines([machineState('gpu', { status, info: null })]));
    await setStatus('connecting');
    expect(ui.host.querySelector('.machine-body')).not.toBeNull();
    // Folding an enabled machine sticks while it connects.
    await act(async () => head().click());
    await setStatus('ready');
    expect(ui.host.querySelector('.machine-body')).toBeNull();
    await act(async () => head().click());
    await setStatus('disabled');
    expect(ui.host.querySelector('.machine-body')).toBeNull();
  });

  it('shows the refusal reason in the header and renames the machine in place', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}')),
    );
    await act(async () => useStore.getState().upsertMachine(machineState('gpu', { status: 'error', code: 'invalid_target', info: null })));
    expect(tooltipText(ui.host.querySelector<HTMLElement>('.machine-label')!)).toContain('never connected');
    await act(async () => startMachineRename('gpu'));
    const input = ui.host.querySelector<HTMLInputElement>('.machine-head input');
    expect(input?.value).toBe('gpu');
    input!.value = '  GPU box ';
    await act(async () => input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(useStore.getState().renaming).toBeUndefined();
    expect(ui.host.querySelector('.machine-head input')).toBeNull();
    expect(fetch).toHaveBeenCalledWith(
      '/api/m/gpu/label',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ before: 'gpu', after: 'GPU box' }) }),
    );
  });
});
