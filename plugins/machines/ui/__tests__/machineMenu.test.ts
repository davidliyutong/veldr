// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workingCopies, fileCopyUri } from '@host/documents';
import { machineActions } from '../actions';
import { useStore } from '@host/windowState';
import type { MachineState } from '@host/machine';
import { useDialog } from '@workspace/ui/dialogState';
import { isItem, tidy, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { expectConsole } from '@test/console';
import { machineState, readyMachine, seedMachines } from '@test/hub';
import { flushMicrotasks } from '@test/plugins';
import '../../../../renderer/src/commands/commands';
import { installMachineSidebar } from '../sidebar';
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';
import { machineMenu, machinesMenu } from '@host/owned/machines';

const connMock = vi.hoisted(() => ({
  setTheme: () => {},
  retry: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: connMock }));
const fetchMock = vi.fn<(_url: string, _init?: RequestInit) => Promise<Response>>();
const find = (items: MenuEntry[], label: string) => items.filter(isItem).find((item) => item.label === label)!;

describe('machineMenu', () => {
  beforeEach(() => mountResidents(installMachineSidebar));
  beforeEach(() => {
    useStore.getState().setConnected(true);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('{}'));
  });
  afterEach(() => {
    useDialog.setState({ current: undefined });
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });
  const labels = (entries: MenuEntry[]) => entries.map((e) => (isItem(e) ? e.label : '-'));
  const ssh = (status: MachineState['status']): MachineState => machineState('gpu', { status, info: null });

  it('moves a machine up or down among the machines, and puts it back when the hub refuses', async () => {
    expectConsole(['warn']);
    seedMachines([readyMachine('local', { label: 'gpu', kind: 'local', info: null }), ssh('ready')]);
    expect(find(machineMenu('local'), 'Move Up').disabled).toBe(true);
    expect(find(machineMenu('gpu'), 'Move Down').disabled).toBe(true);
    find(machineMenu('gpu'), 'Move Up').run!();
    expect(useStore.getState().order).toEqual(['gpu', 'local']);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/machines/order');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'PUT',
      body: JSON.stringify({
        before: ['local', 'gpu'],
        after: ['gpu', 'local'],
      }),
    });

    fetchMock.mockImplementation(() => Promise.resolve(new Response('{"error":"invalid"}', { status: 400 })));
    find(machineMenu('gpu'), 'Move Down').run!();
    expect(useStore.getState().order).toEqual(['local', 'gpu']);
    await vi.waitFor(() => expect(useStore.getState().order).toEqual(['gpu', 'local']));
  });

  it('disables a connected machine after asking, and enables a disabled one', async () => {
    useStore.getState().setMachines([ssh('ready')]);
    const entries = machineMenu('gpu');
    expect(labels(tidy(entries))).toEqual([
      'New Workspace…',
      '-',
      'Machine Settings…',
      'Rename Machine',
      'Copy SSH Host',
      '-',
      'Troubleshooting',
      'Disable Machine…',
      '-',
      'Remove Machine…',
    ]);
    find(entries, 'Disable Machine…').run!();
    const req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    if (req?.kind !== 'confirm') throw new Error('no dialog');
    req.resolve(true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu/enabled');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'PUT',
      body: JSON.stringify({ before: true, after: false }),
    });
    // The dialog offers to stop the terminal core too, unchecked.
    expect(req.check).toBe('Also stop its terminal service (ends every terminal there)');
    expect(req.checked).toBe(false);

    // Checked: the terminal core stops first, then the machine is disabled.
    fetchMock.mockClear();
    useDialog.setState({ current: undefined });
    find(machineMenu('gpu'), 'Disable Machine…').run!();
    const again = useDialog.getState().current;
    if (again?.kind !== 'confirm') throw new Error('no dialog');
    again.resolve(true, true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/m/gpu/hc/stop', '/api/m/gpu/enabled']);

    // Already-offline machines disable directly without asking.
    for (const status of ['error', 'auth_required', 'connecting'] as const) {
      fetchMock.mockClear();
      useDialog.setState({ current: undefined });
      useStore.getState().setMachines([ssh(status)]);
      find(machineMenu('gpu'), 'Disable Machine…').run!();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(useDialog.getState().current).toBeUndefined();
      expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu/enabled');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({
        method: 'PUT',
        body: JSON.stringify({ before: true, after: false }),
      });
    }

    // A menu opened during automatic retry cannot stop a later dial.
    seedMachines([machineState('gpu', { status: 'error', recovery: 'retrying', info: null })]);
    const stale = find(machineMenu('gpu'), 'Stop');
    const retry = find(machinesMenu(['gpu']), 'Retry');
    seedMachines([ssh('ready')]);
    seedMachines([machineState('gpu', { status: 'error', recovery: 'retrying', info: null })]);
    stale.run!();
    retry.run!();
    expect(connMock.stop).not.toHaveBeenCalled();
    expect(connMock.retry).not.toHaveBeenCalled();
    find(machineMenu('gpu'), 'Stop').run!();
    find(machinesMenu(['gpu']), 'Retry').run!();
    expect(connMock.stop).toHaveBeenCalledWith('gpu');
    expect(connMock.retry).toHaveBeenCalledWith('gpu');

    // Enabling does not ask.
    fetchMock.mockClear();
    useDialog.setState({ current: undefined });
    useStore.getState().setMachines([ssh('disabled')]);
    const off = machineMenu('gpu');
    expect(labels(tidy(off))).toEqual([
      'New Workspace…',
      '-',
      'Machine Settings…',
      'Rename Machine',
      'Copy SSH Host',
      '-',
      'Enable Machine',
      '-',
      'Remove Machine…',
    ]);
    expect((off[0] as MenuItem).disabled).toBe(true);
    find(off, 'Enable Machine').run!();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      body: JSON.stringify({ before: false, after: true }),
    });
    expect(useDialog.getState().current).toBeUndefined();

    // A machine whose stored target the hub refuses is never connected:
    // rename and remove only.
    seedMachines([machineState('gpu', { status: 'error', code: 'invalid_target', info: null })]);
    expect(labels(tidy(machineMenu('gpu')))).toEqual([
      'New Workspace…',
      '-',
      'Machine Settings…',
      'Rename Machine',
      'Copy SSH Host',
      '-',
      'Remove Machine…',
    ]);
    // Nor is the local machine where no agent runs on it (Windows).
    seedMachines([machineState('local', { label: 'gpu', kind: 'local', status: 'error', code: 'local_unsupported', info: null })]);
    expect(labels(tidy(machineMenu('local')))).toEqual(['New Workspace…', '-', 'Machine Settings…', 'Rename Machine']);
    // Machine Settings… opens the settings in the machine's scope.
    useStore.getState().setMachines([ssh('ready')]);
    find(machineMenu('gpu'), 'Machine Settings…').run!();
    expect(useStore.getState().settingsTab).toEqual({
      view: { machine: 'gpu' },
      active: true,
    });
    useStore.getState().openSettings(false);
  });

  it('starts, restarts and stops the terminal core, asking before ending programs, one action at a time', async () => {
    let release: () => void = () => {};
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((r) => {
          release = () => r(new Response('{}', { status: 200 }));
        }),
    );
    useStore.getState().setMachines([ssh('ready')]);
    // The terminal service's actions are under Troubleshooting.
    const service = (label: string) => find(find(machineMenu('gpu'), 'Troubleshooting').submenu!, label);
    const start = service('Start Terminal Service');
    expect(start.disabled).toBe(false);
    start.run!();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]).toEqual(['/api/m/gpu/hc/start', { method: 'POST' }]);
    // While it runs, the menu's actions are off and another does nothing.
    expect(service('Restart Terminal Service…').disabled).toBe(true);
    release();
    await vi.waitFor(() => expect(service('Start Terminal Service').disabled).toBe(false));

    service('Stop Terminal Service (Ends All Terminals)…').run!();
    await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('confirm'));
    const ask = useDialog.getState().current;
    if (ask?.kind !== 'confirm') throw new Error('no dialog');
    expect(ask.title).toBe('Stop the terminal service of gpu?');
    ask.resolve(false);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    useDialog.setState({ current: undefined });

    service('Restart Terminal Service…').run!();
    await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('confirm'));
    const again = useDialog.getState().current;
    if (again?.kind === 'confirm') again.resolve(true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe('/api/m/gpu/hc/restart');
    const finishRestart = release;
    useStore.getState().setMachines([ssh('error')]);
    expect(service('Start Terminal Service').disabled).toBe(true);
    useStore.getState().setMachines([ssh('ready')]);
    service('Start Terminal Service').run!();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    finishRestart();
    await flushMicrotasks();
    expect(service('Start Terminal Service').disabled).toBe(true);
    release();
    await flushMicrotasks();
    expect(service('Start Terminal Service').disabled).toBe(false);
  });

  it.each(['machine reconnect', 'plugin replacement'])('retires a stop confirmation after %s', async (change) => {
    const store = useStore.getState();
    const original = ssh('ready');
    store.setMachines([original]);
    const stopping = machineActions.terminalCore('gpu', 'stop');
    const ask = useDialog.getState().current;
    if (ask?.kind !== 'confirm') throw new Error('no dialog');
    const release = change === 'plugin replacement' ? mountResidents(installMachineSidebar) : undefined;
    try {
      if (!release) {
        store.setMachines([ssh('error')]);
        store.setMachines([original]);
      }
      ask.resolve(true);
      await stopping;
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      release?.();
    }
  });

  it('reviews drafts before removal and releases only the confirmed versions on success', async () => {
    seedMachines([readyMachine('gpu', { kind: 'ssh' })]);
    const drafts = ['first', 'second'].map((name) => {
      const path = '/folder/' + name;
      const { copy } = workingCopies.acquire({ m: 'gpu', uri: fileCopyUri('gpu', path), name, path }, 'view:' + name);
      copy.updateContent({ dirty: true, hydrated: true });
      return copy;
    });
    try {
      const removing = machineActions.removeMachine('gpu');
      const question = useDialog.getState().current;
      if (question?.kind !== 'confirm') throw new Error('no confirmation');
      expect(question.message).toContain('/folder/first');
      expect(question.message).toContain('/folder/second');
      drafts[1].updateContent({ dirty: true, hydrated: true });
      question.resolve(true, false);
      await removing;
      expect(drafts[0].disposed).toBe(true);
      expect(drafts[1].dirty).toBe(true);
      useStore.getState().setMachines([]);
      expect(workingCopies.canSave(drafts[1])).toBe(false);
      expect(workingCopies.get(fileCopyUri('gpu', '/folder/second'))).toBeUndefined();
    } finally {
      workingCopies.reset();
    }
  });

  it('removes an SSH machine after asking, and reports why it could not', async () => {
    expectConsole(['warn']);
    const toast = vi.spyOn(useStore.getState(), 'toast');
    const saved = (status: MachineState['status']) => machineState('gpu', { status, target: 'u@gpu', info: null });
    // The local machine keeps its name and stays.
    seedMachines([readyMachine('local', { label: 'mac', kind: 'local', info: null })]);
    expect(labels(machineMenu('local'))).not.toContain('Remove Machine…');
    expect(labels(machineMenu('local'))).toContain('Rename Machine');

    for (const status of ['ready', 'disabled'] as const) {
      useStore.getState().setMachines([saved(status)]);
      expect(labels(machineMenu('gpu')).slice(-2)).toEqual(['-', 'Remove Machine…']);
      expect(labels(machineMenu('gpu'))).toContain('Rename Machine');
    }
    const remove = machineMenu('gpu').find((e) => isItem(e) && e.label === 'Remove Machine…') as MenuItem;
    expect(remove.danger).toBe(true);

    // Declining sends nothing.
    remove.run!();
    let req = useDialog.getState().current;
    expect(req?.kind === 'confirm' && req.message).toContain('u@gpu');
    if (req?.kind === 'confirm') req.resolve(false);
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    useDialog.setState({ current: undefined });
    remove.run!();
    req = useDialog.getState().current;
    if (req?.kind === 'confirm') req.resolve(true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'DELETE' });
    await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('Removed gpu.'));

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'save', detail: 'read-only file system' }), { status: 500 }));
    useDialog.setState({ current: undefined });
    remove.run!();
    req = useDialog.getState().current;
    if (req?.kind === 'confirm') req.resolve(true);
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith(
        'Could not remove gpu: the machines file could not be saved (read-only file system).',
        undefined,
        undefined,
        'error',
      ),
    );

    // Every code of the hub is translated.
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unknown' }), { status: 404 }));
    useDialog.setState({ current: undefined });
    remove.run!();
    req = useDialog.getState().current;
    if (req?.kind === 'confirm') req.resolve(true);
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith('Could not remove gpu: the machine is no longer there.', undefined, undefined, 'error'),
    );
  });

  it('renames an SSH machine in place, and says why it could not', async () => {
    expectConsole(['warn']);
    const toast = vi.spyOn(useStore.getState(), 'toast');
    useStore.getState().setMachines([ssh('ready')]);
    (machineMenu('gpu').find((e) => isItem(e) && e.label === 'Rename Machine') as MenuItem).run!();
    expect(useStore.getState().renaming).toMatchObject({
      kind: 'machine',
      m: 'gpu',
      id: 'gpu',
    });
    useStore.getState().setRenaming(undefined);

    // An unchanged or empty name sends nothing.
    await machineActions.renameMachine('gpu', 'gpu', 'gpu');
    await machineActions.renameMachine('gpu', 'gpu', '');
    expect(fetchMock).not.toHaveBeenCalled();
    await machineActions.renameMachine('gpu', 'gpu', 'GPU box');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu/label');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'PUT',
      body: JSON.stringify({ before: 'gpu', after: 'GPU box' }),
    });

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'label_taken' }), { status: 409 }));
    await machineActions.renameMachine('gpu', 'gpu', 'robot');
    expect(toast).toHaveBeenLastCalledWith('Could not rename gpu: another machine has this name.', undefined, undefined, 'error');
    // A hub it cannot reach.
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await machineActions.renameMachine('gpu', 'gpu', 'robot');
    expect(toast).toHaveBeenLastCalledWith('Could not reach the Hub.', undefined, undefined, 'error');
  });
});
