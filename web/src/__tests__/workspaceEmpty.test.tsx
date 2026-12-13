// @vitest-environment jsdom
//
// Where the panes would be and nothing is yet (components/Workspace.tsx): no
// workspace, no open terminal, the machine not ready. Each is the kit's
// EmptyState, its one primary button naming the next step.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn: connMock }));
vi.mock('../components/TerminalView', () => ({ TerminalView: () => null }));
vi.mock('../components/PaneHeader', () => ({ PaneHeader: () => null }));

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { actions } from '../actions';
import { Workspace } from '../components/Workspace';
import { t } from '../i18n';
import { withKey } from '../commands/keymap';
import type { MachineState } from '../lib/machine';
import { useStore } from '../state/store';
import { FakeHub, settle } from './fakeTerms';
import '../commands/commands';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let hub: FakeHub;

const machine = (status: MachineState['status'], extra: Partial<MachineState> = {}): MachineState => ({
  id: 'local',
  label: 'mac',
  kind: 'local',
  status,
  enabled: true,
  updated_at: 0,
  ...extra,
});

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
  await act(async () => root.render(createElement(Workspace)));
  await act(async () => void (await settle()));
};

const empty = (kind: string) => host.querySelector<HTMLElement>(`[data-empty="${kind}"]`);
const primary = (kind: string) => empty(kind)?.querySelector<HTMLButtonElement>('.ui-empty-actions .primary');

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  await act(async () => useStore.getState().setViewOnly(false));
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
    // View only: what it is, and no button.
    await act(async () => useStore.getState().setViewOnly(true));
    expect(primary('workspaces')).toBeNull();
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
    await act(async () => useStore.getState().setMachines([machine('error', { code: 'auth_failed' })]));
    expect(primary('machine')!.textContent).toBe(t('workspace.machineSettings'));
    await act(async () => primary('machine')!.click());
    expect(settings).toHaveBeenCalledWith({ machine: 'local', page: 'machine' });
  });
});
