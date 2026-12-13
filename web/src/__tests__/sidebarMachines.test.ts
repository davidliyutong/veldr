// @vitest-environment jsdom
//
// The sidebar folds disabled machines, renames a machine in place, in its
// header, shows the workspaces of the machines followed, offers to start a
// terminal core that failed, and says why a machine is never connected.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn: connMock }));

import { useStore } from '../state/store';
import { FakeHub, settle } from './fakeTerms';
import type { MachineState } from '../lib/machine';
import * as L from '../workbench/layout';
import { Sidebar } from '../components/Sidebar';
import { tooltipText } from './tooltipText';
import { deployTask, deployTaskId } from '../components/DeployProgress';
import { summarize, tasks } from '../ui';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Sidebar machines', () => {
  let host: HTMLDivElement;
  let root: Root;
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
    Promise.resolve(new Response(JSON.stringify({ managed: false, running: true }), { status: 200 })),
  );

  beforeEach(async () => {
    // A machine's fold is kept by the browser: each test starts without one.
    localStorage.clear();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockClear();
    connMock.retry.mockClear();
    connMock.stop.mockClear();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'disabled' } as unknown as MachineState]);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(Sidebar)));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    useStore.getState().setRenaming(undefined);
    vi.unstubAllGlobals();
  });

  it('offers to start the terminal core where it failed, except read-only', async () => {
    const hub = new FakeHub();
    await act(async () => {
      hub.install();
      await settle();
    });
    const start = () => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Start Terminal Service');
    await act(async () =>
      useStore.getState().setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState]),
    );
    // Not followed yet: the machine's terminals are one click away.
    expect(host.textContent).toContain('Show its terminals');
    await act(async () =>
      Array.from(host.querySelectorAll<HTMLElement>('.ws-item'))
        .find((e) => e.textContent === 'Show its terminals')!
        .click(),
    );
    await act(settle);
    expect(useStore.getState().machineId).toBe('gpu');
    expect(host.textContent).toContain('The machine is not connected.');
    await act(async () => start()!.click());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu/hc/start');
    await act(async () => useStore.getState().setViewOnly(true));
    expect(start()).toBeUndefined();
  });

  it('lists the workspaces of a followed machine with their agents', async () => {
    const hub = new FakeHub();
    hub.machine('gpu', [FakeHub.term('t1', { agent: 'claude', agent_status: 'blocked' }), FakeHub.term('t2')], {
      version: 2,
      workspaces: [
        { id: 'aaaaaaaa', name: 'api', cwd: '/srv/api', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 },
        {
          id: 'bbbbbbbb',
          name: 'web',
          cwd: '',
          tabs: [
            { root: { terminal: 't2' }, focused: 't2' },
            { root: { terminal: 't3' }, focused: 't3' },
          ],
          selected: 0,
        },
      ],
      selected: 1,
    });
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState]);
    });
    await act(async () => useStore.getState().selectMachine('gpu'));
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);
    const items = Array.from(host.querySelectorAll<HTMLElement>('.ws-item[data-ws-id]'));
    expect(items.map((e) => e.querySelector('.ellipsis')?.textContent)).toEqual(['api', 'web']);
    // The second workspace is selected; t3 is gone, so web has one tab.
    expect(items[1].classList.contains('selected')).toBe(true);
    expect(items[0].querySelector('.dot-blocked')).not.toBeNull();
    expect(host.querySelector('.inbox')?.textContent).toContain('claude');
    await act(async () => items[0].click());
    await act(settle);
    expect(hub.layout('gpu')?.selected).toBe(0);
  });

  it('moves between the agents with the arrows, one Tab stop, and shows one with Enter', async () => {
    const hub = new FakeHub();
    hub.machine(
      'gpu',
      [FakeHub.term('t1', { agent: 'claude', agent_status: 'blocked' }), FakeHub.term('t2', { agent: 'codex', agent_status: 'done' })],
      {
        version: 2,
        workspaces: [
          { id: 'aaaaaaaa', name: 'api', cwd: '', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 },
          { id: 'bbbbbbbb', name: 'web', cwd: '', tabs: [{ root: { terminal: 't2' }, focused: 't2' }], selected: 0 },
        ],
        selected: 0,
      },
    );
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState]);
    });
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);
    // The kit's List: its rows are the Tab stops.
    const agents = () => [...host.querySelectorAll<HTMLElement>('.inbox [role="row"][data-sel-id]')];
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
    expect(hub.layout('gpu')?.selected).toBe(1);
  });

  it('names workspaces without a name after their folder, keeps rows quiet and renames them in place', async () => {
    const hub = new FakeHub();
    const tab = (t: string) => ({ root: { terminal: t }, focused: t });
    hub.machine('gpu', [FakeHub.term('t1'), FakeHub.term('t2'), FakeHub.term('t3'), FakeHub.term('t4', { cwd: '/home/u/notes' })], {
      version: 2,
      workspaces: [
        { id: 'aaaaaaaa', name: '', cwd: '/home/u/src/website', tabs: [tab('t1'), tab('t2')], selected: 0 },
        { id: 'bbbbbbbb', name: 'Workspace', cwd: '/home/u', tabs: [tab('t3')], selected: 0 },
        { id: 'cccccccc', name: 'notes', cwd: '/home/u/notes', tabs: [tab('t4')], selected: 0 },
      ],
      selected: 0,
    });
    await act(async () => {
      hub.install();
      useStore
        .getState()
        .setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    });
    await act(async () => useStore.getState().selectMachine('gpu'));
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);
    const items = () => Array.from(host.querySelectorAll<HTMLElement>('.ws-item[data-ws-id]'));
    expect(items().map((e) => e.querySelector('.ws-name')?.textContent)).toEqual(['website', '~', 'notes']);
    // No tab count in the row; the tooltip has it with the directory.
    expect(items()[0].textContent).toBe('1website');
    // The name's tooltip (not the row's: the arrows going through the rows show none).
    expect(tooltipText(items()[0].querySelector<HTMLElement>('.ws-name')!)).toBe(
      'website · ~/src/website · 2 tabs\nDouble-click to rename · drag to reorder · ⌘/Ctrl- or Shift-click to select several',
    );
    expect(tooltipText(items()[1].querySelector<HTMLElement>('.ws-name')!)).toContain('~ · 1 tab');
    expect(items()[0].title).toBe('');
    // Renamed in place: the field starts with the name shown and has no
    // placeholder; an emptied name gives the folder's back.
    const rename = async (id: string, value: string) => {
      await act(async () => useStore.getState().setRenaming({ kind: 'workspace', m: 'gpu', id }));
      const input = host.querySelector<HTMLInputElement>('.ws-item input')!;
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
    const tab = (t: string) => ({ root: { terminal: t }, focused: t });
    hub.machine('gpu', [FakeHub.term('t1', { cwd: '/tmp/other' }), FakeHub.term('t2', { cwd: '/home/u/dynamic' })], {
      version: 2,
      workspaces: [
        { id: 'fixedws1', name: '', cwd: '/home/u/projects/veldr', tabs: [tab('t1')], selected: 0 },
        { id: 'freews01', name: '', cwd: '', tabs: [tab('t2')], selected: 0 },
      ],
      selected: 0,
    });
    await act(async () => {
      hub.install();
      useStore
        .getState()
        .setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    });
    await act(async () => useStore.getState().selectMachine('gpu'));
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);
    const names = () => Array.from(host.querySelectorAll<HTMLElement>('.ws-item[data-ws-id] .ws-name')).map((e) => e.textContent);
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
      {
        version: 2,
        workspaces: [
          {
            id: 'aaaaaaaa',
            name: 'api',
            cwd: '/srv/api',
            tabs: [
              { root: { terminal: 't1' }, focused: 't1' },
              { root: { terminal: 't2' }, focused: 't2' },
            ],
            selected: 0,
          },
        ],
        selected: 0,
      },
    );
    await act(async () => {
      hub.install();
      useStore.getState().setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState]);
    });
    await act(async () => useStore.getState().selectMachine('gpu'));
    await act(async () => hub.model.subscribe('gpu'));
    await act(settle);

    const wsRow = () => host.querySelector<HTMLElement>('.ws-item[data-ws-id="aaaaaaaa"]')!;
    expect(wsRow().querySelector('.dot-blocked')).not.toBeNull();
    expect(host.querySelectorAll('.inbox-item')).toHaveLength(2);

    // Muting tab 0 (blocked) hides its blue dot from the workspace and inbox; tab 1 (done) remains.
    await act(async () => hub.model.mutate('gpu', (l) => L.muteTab(l, 'aaaaaaaa', 0, true)));
    await act(settle);
    expect(wsRow().querySelector('.dot-blocked')).toBeNull();
    expect(wsRow().querySelector('.dot-done')).not.toBeNull();
    expect(host.querySelectorAll('.inbox-item')).toHaveLength(1);

    // Muting the workspace hides all unread/attention dots on it and in the inbox.
    await act(async () => hub.model.mutate('gpu', (l) => L.muteWorkspace(l, 'aaaaaaaa', true)));
    await act(settle);
    expect(wsRow().querySelector('.dot')).toBeNull();
    expect(wsRow().querySelector('.ws-muted')).not.toBeNull();
    expect(host.querySelectorAll('.inbox-item')).toHaveLength(0);

    // Unmuting the workspace and tab restores the blue dot and inbox items.
    await act(async () => hub.model.mutate('gpu', (l) => L.muteTab(L.muteWorkspace(l, 'aaaaaaaa', false), 'aaaaaaaa', 0, false)));
    await act(settle);
    expect(wsRow().querySelector('.dot-blocked')).not.toBeNull();
    expect(host.querySelectorAll('.inbox-item')).toHaveLength(2);
  });

  it('folds disabled machines until opened, and unfolds them once enabled', async () => {
    const head = () => host.querySelector<HTMLElement>('.machine-head')!;
    const enable = () => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Enable Machine');
    expect(host.querySelector('.machine-body')).toBeNull();
    expect(enable()).toBeUndefined();
    await act(async () => head().click());
    expect(enable()).toBeDefined();
    await act(async () => head().click());
    expect(host.querySelector('.machine-body')).toBeNull();

    const setStatus = (status: string) =>
      act(async () => useStore.getState().setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status } as unknown as MachineState]));
    await setStatus('connecting');
    expect(host.querySelector('.machine-body')).not.toBeNull();
    // Folding an enabled machine sticks while it connects.
    await act(async () => head().click());
    await setStatus('ready');
    expect(host.querySelector('.machine-body')).toBeNull();
    await act(async () => head().click());
    await setStatus('disabled');
    expect(host.querySelector('.machine-body')).toBeNull();
  });

  it('shows what a connecting machine is doing as a long task, with a bar its upload fills', async () => {
    const set = (deploy: MachineState['deploy'], status = 'connecting') =>
      act(async () =>
        useStore.getState().setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', status, deploy } as unknown as MachineState]),
      );
    const status = () => host.querySelector<HTMLElement>('.machine-status')!;
    const task = () => host.querySelector<HTMLElement>('.machine-status .ui-task');
    const bar = () => task()?.querySelector<HTMLElement>('[role=progressbar]');
    // Before a deploy step (the ssh handshake): the state's one line, Stop under it.
    await set(undefined);
    expect(task()).toBeNull();
    expect(status().textContent).toContain(t('machine.connecting'));
    expect([...status().querySelectorAll('.machine-status-actions button')].map((x) => x.textContent)).toEqual([t('sidebar.stop')]);
    await set({ step: 'probe' });
    expect(task()?.textContent).toContain('Checking the machine…');
    expect(task()?.dataset.indeterminate).toBe('true');
    // The step says what it does: no line of the state above it.
    expect(status().textContent).not.toContain(t('machine.connecting'));
    // The machine's Stop ends it, at the end of its first line: the task has
    // no Cancel of its own, and no bar of actions holds Stop again.
    expect(task()?.querySelector('[data-action="cancel"]')).toBeNull();
    const stop = task()!.querySelector<HTMLButtonElement>('.ui-task-head [data-deploy-stop]')!;
    expect(stop.getAttribute('aria-label')).toBe(t('sidebar.stop'));
    expect(status().querySelector('.machine-status-actions')).toBeNull();
    await act(async () => stop.click());
    expect(connMock.stop).toHaveBeenCalledWith('gpu');
    await set({ step: 'upload', sent: 3 << 20, total: 12 << 20 });
    expect(task()?.textContent).toContain('Uploading the node…');
    expect(task()?.textContent).toContain(t('ui.task.amount', { done: '3.0 MB', total: '12.0 MB' }));
    expect(bar()?.getAttribute('aria-valuenow')).toBe('25');
    expect(task()!.querySelector<HTMLElement>('.ui-task-fill')!.style.width).toBe('25%');
    // The next step is a task of its own: the upload's speed does not stay.
    await set({ step: 'install' });
    expect(task()?.dataset.indeterminate).toBe('true');
    expect(tasks().find((x) => x.id === deployTaskId('gpu'))?.speed).toBeUndefined();
    // Connected (or not deploying), it goes, from the window's tasks too.
    await set(undefined, 'ready');
    expect(task()).toBeNull();
    expect(tasks().some((x) => x.id === deployTaskId('gpu'))).toBe(false);
  });

  it('keeps a deploying machine’s task while nothing shows it', async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () =>
      useStore.getState().setMachines([
        {
          id: 'gpu',
          label: 'gpu',
          kind: 'ssh',
          status: 'connecting',
          deploy: { step: 'upload', sent: 1, total: 4 },
        } as unknown as MachineState,
      ]),
    );
    expect(deployTask(useStore.getState().machines.gpu!)).toMatchObject({ done: 1, total: 4, unit: 'bytes' });
    expect(tasks().find((x) => x.id === deployTaskId('gpu'))?.percent).toBe(25);
    expect(summarize(tasks()).running).toBe(1);
    await act(async () => useStore.getState().setMachines([]));
    expect(tasks().some((x) => x.id === deployTaskId('gpu'))).toBe(false);
  });

  it('shows why a machine with a refused target is never connected, without a retry', async () => {
    await act(async () =>
      useStore
        .getState()
        .setMachines([
          { id: 'gpu', label: 'gpu', kind: 'ssh', status: 'error', code: 'invalid_target', enabled: true } as unknown as MachineState,
        ]),
    );
    expect(host.querySelector('.machine-status')?.textContent).toContain('never connected');
    expect(tooltipText(host.querySelector<HTMLElement>('.machine-label')!)).toContain('never connected');
    expect(Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Retry')).toBeUndefined();
    // Another error keeps its retry.
    await act(async () =>
      useStore.getState().setMachines([
        {
          id: 'gpu',
          label: 'gpu',
          kind: 'ssh',
          status: 'error',
          error: 'ssh: connection refused',
          enabled: true,
        } as unknown as MachineState,
      ]),
    );
    expect(host.querySelector('.machine-status')?.textContent).toContain('connection refused');
    // Cut to two lines; its card holds it whole.
    const error = host.querySelector<HTMLButtonElement>('.machine-status [data-machine-error]')!;
    expect(error.textContent).toBe('ssh: connection refused');
    await act(async () => error.click());
    expect(document.querySelector('.sidebar-error-full')?.textContent).toBe('ssh: connection refused');
    await act(async () => error.click());
    const btns = Array.from(host.querySelectorAll<HTMLButtonElement>('.machine-status-actions button'));
    expect(btns.map((b) => b.textContent)).toEqual(['Retry', 'Disable', 'Copy Error']);
    // Quick Disable beside Retry disables an offline machine directly without confirmation.
    const { useDialog } = await import('../dialog');
    useDialog.setState({ current: undefined });
    await act(async () => btns[1].click());
    expect(useDialog.getState().current).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/m/gpu/enabled',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: false }) }),
    );
    // Neither Retry nor Disable is offered read-only (Copy Error stays available).
    await act(async () => useStore.getState().setViewOnly(true));
    expect(Array.from(host.querySelectorAll('.machine-status-actions button')).map((b) => b.textContent)).toEqual(['Copy Error']);
    await act(async () => useStore.getState().setViewOnly(false));
  });

  it('says the local machine needs Linux or macOS where no agent runs on it', async () => {
    await act(async () =>
      useStore.getState().setMachines([
        {
          id: 'local',
          label: 'pc (local)',
          kind: 'local',
          status: 'error',
          code: 'local_unsupported',
          enabled: true,
        } as unknown as MachineState,
      ]),
    );
    expect(host.querySelector('.machine-status')?.textContent).toContain('needs Linux or macOS');
    expect(host.querySelectorAll('.machine-status-actions button')).toHaveLength(0);
  });

  it('offers Sign in only where the hub keeps an ssh login, and says what to do elsewhere', async () => {
    const machine = { id: 'gpu', label: 'gpu', kind: 'ssh', status: 'auth_required', enabled: true } as unknown as MachineState;
    await act(async () => useStore.getState().setMachines([machine]));
    const buttons = () => Array.from(host.querySelectorAll('.machine-status-actions button')).map((b) => b.textContent);
    expect(buttons()).toEqual(['Sign in…', 'Retry', 'Disable']);
    await act(async () => useStore.setState({ sshLogin: false }));
    expect(buttons()).toEqual(['Retry', 'Disable']);
    expect(host.querySelector('.machine-status')?.textContent).toContain('ssh-add');
    await act(async () => useStore.setState({ sshLogin: true }));
  });

  it('renames a machine in its header', async () => {
    await act(async () => useStore.getState().setRenaming({ kind: 'machine', m: 'gpu', id: 'gpu' }));
    const input = host.querySelector<HTMLInputElement>('.machine-head input');
    expect(input?.value).toBe('gpu');
    input!.value = '  GPU box ';
    await act(async () => input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(useStore.getState().renaming).toBeUndefined();
    expect(host.querySelector('.machine-head input')).toBeNull();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/m/gpu/label');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ label: 'GPU box' }) });
  });

  it('offers Stop while connecting, Retry/Stop/Disable/Copy Error while auto-retrying, and Retry/Disable once stopped', async () => {
    const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('.machine-status-actions button')).map((b) => b.textContent);
    const set = (m: Partial<MachineState>) =>
      act(async () =>
        useStore.getState().setMachines([{ id: 'gpu', label: 'gpu', kind: 'ssh', enabled: true, ...m } as unknown as MachineState]),
      );

    // Connecting: Stop only (no Retry/Disable intervention).
    await set({ status: 'connecting' });
    expect(buttons()).toEqual(['Stop']);
    await act(async () => host.querySelector<HTMLButtonElement>('.machine-status-actions button')!.click());
    expect(connMock.stop).toHaveBeenCalledWith('gpu');

    // Auto-retrying after error: Retry (immediate wake), Stop, Disable, and Copy Error alongside retrying notice.
    connMock.stop.mockClear();
    connMock.retry.mockClear();
    await set({ status: 'error', retrying: true, error: 'ssh: connection refused' });
    expect(buttons()).toEqual(['Retry', 'Stop', 'Disable', 'Copy Error']);
    expect(host.querySelector('.machine-status')?.textContent).toContain('Retrying automatically…');
    expect(host.querySelector('.machine-status')?.textContent).toContain('connection refused');
    await act(async () => host.querySelectorAll<HTMLButtonElement>('.machine-status-actions button')[0].click());
    expect(connMock.retry).toHaveBeenCalledWith('gpu');
    await act(async () => host.querySelectorAll<HTMLButtonElement>('.machine-status-actions button')[1].click());
    expect(connMock.stop).toHaveBeenCalledWith('gpu');

    // View only hides Stop/Retry/Disable while keeping Copy Error when an error message exists.
    await act(async () => useStore.getState().setViewOnly(true));
    expect(buttons()).toEqual(['Copy Error']);
    await act(async () => useStore.getState().setViewOnly(false));

    // Once interrupted (stopped: true): shows Stopped + Retry, Disable, and Copy Error choices.
    connMock.retry.mockClear();
    await set({ status: 'error', stopped: true, error: 'ssh: connection refused' });
    expect(host.querySelector('.machine-status')?.textContent).toContain('Stopped');
    expect(host.querySelector('.machine-status')?.textContent).toContain('connection refused');
    expect(buttons()).toEqual(['Retry', 'Disable', 'Copy Error']);
    await act(async () => host.querySelectorAll<HTMLButtonElement>('.machine-status-actions button')[0].click());
    expect(connMock.retry).toHaveBeenCalledWith('gpu');
  });
});
