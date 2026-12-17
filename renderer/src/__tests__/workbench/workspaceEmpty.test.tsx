// @vitest-environment jsdom
//
// Where the panes would be and nothing is yet (components/Workspace.tsx): no
// workspace, no open terminal, the machine not ready. Each is the kit's
// EmptyState, its one primary button naming the next step.

import { afterEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../../lib/conn', () => ({ conn: connMock }));
vi.mock('../../terminal/desktopView', () => ({ registerTerminalRenderer: () => () => {}, TerminalView: () => null }));
vi.mock('../../components/PaneHeader', () => ({ PaneHeader: () => null }));

import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { actions } from '../../actions';
import { Workspace } from '../../components/Workspace';
import { t } from '../../i18n';
import { withKey } from '../../commands/keymap';
import { transitionMachineConnection, type MachineConnectionState, type MachineState, type MachineStateBase } from '../../lib/machine';
import { useStore } from '../../state/store';
import { FakeHub, settle } from '../fakeTerms';
import '../../commands/commands';

const ui = withTestRoot();
let hub: FakeHub;

const machine = (status: MachineState['status'], extra: Partial<MachineStateBase> & Partial<MachineConnectionState> = {}): MachineState => {
  const { status: _status, code, error, failure, recovery, deploy, transport, ...base } = extra;
  const init: MachineState = {
    id: 'local',
    label: 'mac',
    kind: 'local',
    status: 'ready',
    enabled: true,
    updated_at: 0,
    ...base,
  };
  if (status === 'connecting')
    return transitionMachineConnection(init, deploy ? { status: 'connecting', deploy } : { status: 'connecting' });
  if (status === 'auth_required')
    return transitionMachineConnection(init, error !== undefined ? { status: 'auth_required', error } : { status: 'auth_required' });
  if (status === 'error') {
    if (code !== undefined) return transitionMachineConnection(init, { status: 'error', code });
    return transitionMachineConnection(init, {
      status: 'error',
      recovery: recovery ?? 'stopped',
      ...(error !== undefined ? { error } : {}),
      ...(failure !== undefined ? { failure } : {}),
    });
  }
  if (status === 'ready')
    return transitionMachineConnection(init, transport !== undefined ? { status: 'ready', transport } : { status: 'ready' });
  return transitionMachineConnection(init, { status });
};

/** The workspace of machine m; subscribed, its terminal core answers with
 * layout (a default one when none), else the page waits for it. */
const show = async (m: MachineState, layout?: unknown, subscribe = true) => {
  hub = new FakeHub();
  hub.machine('local', [], layout);
  hub.install();
  useStore.getState().setMachines([m]);
  useStore.getState().selectMachine('local');
  if (subscribe) hub.model.subscribe('local');
  await settle();
  await ui.renderAsync(createElement(Workspace));
  await act(async () => void (await settle()));
};

const empty = (kind: string) => ui.host.querySelector<HTMLElement>(`[data-empty="${kind}"]`);
const primary = (kind: string) => empty(kind)?.querySelector<HTMLButtonElement>('.ui-empty-actions .primary');

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
});

describe('empty workspace states', () => {
  it('no workspace: says so, and its button makes one', async () => {
    const make = vi.spyOn(actions, 'newWorkspace').mockResolvedValue(undefined as never);
    await show(machine('ready'), { version: 2, workspaces: [], selected: 0 });
    const state = empty('workspaces')!;
    expect(state.querySelector('.empty-note .ui-empty-title')?.textContent).toBe(t('workspace.none', { machine: 'mac' }));
    expect(state.querySelector('.empty-state')).toBeNull();
    expect(primary('workspaces')!.textContent).toBe(withKey(t('command.workspace.new'), 'workspace.new'));
    await act(async () => primary('workspaces')!.click());
    expect(make).toHaveBeenCalledWith('local');
  });

  it('no open terminal: says so, and its button opens a tab', async () => {
    const open = vi.spyOn(actions, 'newTab').mockResolvedValue(undefined as never);
    await show(machine('ready'), {
      version: 2,
      workspaces: [{ id: 'wwwwwwww', name: '', cwd: '/home/u', tabs: [], selected: 0 }],
      selected: 0,
    });
    expect(empty('tabs')!.querySelector('.ui-empty-title')?.textContent).toBe(t('workspace.noTabs'));
    expect(primary('tabs')!.textContent).toBe(withKey(t('command.tab.new'), 'tab.new'));
    await act(async () => primary('tabs')!.click());
    expect(open).toHaveBeenCalledWith('local', 'wwwwwwww');
  });

  it('the machine not ready: what it waits for, and where to look when it is stuck', async () => {
    // Connecting: it moves on by itself, no button.
    await show(machine('connecting'), undefined, false);
    expect(empty('machine')!.querySelector('.ui-empty-title')?.textContent).toContain('mac');
    expect(empty('machine')!.querySelector('[role="status"], .spinner, .ui-spinner')).not.toBeNull();
    expect(primary('machine')).toBeNull();
    // Failed: Open Machine Settings opens the machine's page.
    const settings = vi.spyOn(useStore.getState(), 'openSettings');
    useStore.setState({ openSettings: settings });
    await act(async () => useStore.getState().setMachines([machine('error', { code: 'invalid_target' })]));
    expect(primary('machine')!.textContent).toBe(t('workspace.machineSettings'));
    await act(async () => primary('machine')!.click());
    expect(settings).toHaveBeenCalledWith({ machine: 'local', page: 'machine' });
  });
});
