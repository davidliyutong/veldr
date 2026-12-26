// @vitest-environment jsdom
import { act } from 'react';
import { withTestRoot } from '@test/teardown';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { summarize, tasks } from '@workspace/ui';
import { useDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { machineState, type MachineStateOptions } from '@test/hub';
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';
import { useStore } from '../../../../renderer/src/state/store';
import { deployTaskId, installDeployProgress } from '../DeployProgress';
import { currentDialog } from '../dialogState';
import { MachineStatus } from '../MachineStatus';

const conn = vi.hoisted(() => ({
  retry: vi.fn(),
  stop: vi.fn(),
  setTheme: () => {},
}));
vi.mock('../../../../renderer/src/lib/conn', () => ({ conn }));

const initial = useStore.getState();
const ui = withTestRoot();
beforeAll(() => mountResidents(installDeployProgress));
beforeEach(() => {
  useStore.setState({ connected: true, sshLogin: true });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}')),
  );
});
afterEach(async () => {
  await ui.unmount();
  useStore.setState(initial, true);
  vi.unstubAllGlobals();
  conn.stop.mockClear();
  conn.retry.mockClear();
});

const machine = (patch: MachineStateOptions & { id?: string } = {}) => {
  const { id = 'gpu', ...rest } = patch;
  return machineState(id, { status: 'connecting', info: null, ...rest });
};
const show = (patch: MachineStateOptions & { id?: string }, backendError?: string) =>
  act(async () => {
    const m = machine(patch);
    useStore.getState().setMachines([m]);
    ui.draw(<MachineStatus m={m} backendError={backendError} />);
  });
const buttons = () => [...ui.host.querySelectorAll<HTMLButtonElement>('.machine-status-actions button')];
const labels = () => buttons().map((b) => b.textContent);
const press = (name: string) =>
  act(async () =>
    buttons()
      .find((b) => b.textContent === name)!
      .click(),
  );
const task = () => tasks().find((item) => item.id === deployTaskId('gpu'));

it('offers terminal service recovery', async () => {
  await show({ status: 'ready' }, 'machine_offline');
  expect(ui.host.textContent).toContain('The machine is not connected.');
  await press('Start Terminal Service');
  expect(fetch).toHaveBeenCalledWith('/api/m/gpu/hc/start', expect.objectContaining({ method: 'POST' }));
});

it('offers SSH sign-in only when enabled', async () => {
  const auth = { status: 'auth_required' } as const;
  await show(auth);
  expect(labels()).toEqual(['Sign in…', 'Retry', 'Disable']);
  await press('Sign in…');
  expect(currentDialog()).toMatchObject({ kind: 'login', machine: 'gpu' });
  await act(async () => useStore.setState({ sshLogin: false }));
  await show(auth);
  expect(labels()).toEqual(['Retry', 'Disable']);
  expect(ui.host.textContent).toContain('ssh-add');
});

it('offers enable for a disabled machine and no retry for a refused target', async () => {
  await show({ status: 'disabled', enabled: false });
  expect(labels()).toEqual(['Enable Machine']);
  await show({ status: 'error', code: 'invalid_target' });
  expect(ui.host.textContent).toContain('never connected');
  expect(labels()).not.toContain('Retry');
  await show({
    id: 'local',
    kind: 'local',
    status: 'error',
    code: 'local_unsupported',
  });
  expect(ui.host.textContent).toContain('needs Linux or macOS');
  expect(labels()).toEqual([]);
});

it('keeps the full error available while retrying and after stopping', async () => {
  const failure = {
    status: 'error',
    error: 'ssh: connection refused',
  } as const;
  await show({ ...failure, recovery: 'retrying' });
  expect(labels()).toEqual(['Retry', 'Stop', 'Disable', 'Copy Error']);
  expect(ui.host.textContent).toContain('Retrying automatically…');
  await press('Retry');
  await press('Stop');
  expect(conn.retry).toHaveBeenCalledWith('gpu');
  expect(conn.stop).toHaveBeenCalledWith('gpu');
  await show({ ...failure, recovery: 'stopped' });
  expect(ui.host.textContent).toContain('Stopped');
  expect(labels()).toEqual(['Retry', 'Disable', 'Copy Error']);
  await press('Retry');
  expect(conn.retry).toHaveBeenCalledTimes(2);
  await show({ ...failure, recovery: 'stopped' });
  const error = ui.host.querySelector<HTMLButtonElement>('[data-machine-error]')!;
  expect(error.textContent).toBe(failure.error);
  await act(async () => error.click());
  expect(document.querySelector('.sidebar-error-full')?.textContent).toBe(failure.error);
  await act(async () => error.click());
  expect(labels()).toEqual(['Retry', 'Disable', 'Copy Error']);
  await press('Disable');
  expect(useDialog.getState().current).toBeUndefined();
  expect(fetch).toHaveBeenCalledWith(
    '/api/m/gpu/enabled',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ before: true, after: false }),
    }),
  );
});

it('moves Stop into the deployment task and replaces upload progress on each step', async () => {
  await show({});
  expect(ui.host.querySelector('.ui-task')).toBeNull();
  expect(ui.host.textContent).toContain(t('machine.connecting'));
  expect(labels()).toEqual(['Stop']);
  await press('Stop');
  expect(conn.stop).toHaveBeenCalledWith('gpu');
  await show({ deploy: { step: 'probe' } });
  const progress = () => ui.host.querySelector<HTMLElement>('.ui-task')!;
  expect(progress().textContent).toContain('Checking the machine…');
  expect(progress().dataset.indeterminate).toBe('true');
  expect(ui.host.textContent).not.toContain(t('machine.connecting'));
  expect(progress().querySelector('[data-action="cancel"]')).toBeNull();
  expect(labels()).toEqual([]);
  const stop = progress().querySelector<HTMLButtonElement>('.ui-task-head [data-deploy-stop]')!;
  expect(stop.getAttribute('aria-label')).toBe(t('machine.sidebar.stop'));
  await act(async () => stop.click());
  expect(conn.stop).toHaveBeenCalledTimes(2);
  await show({ deploy: { step: 'upload', sent: 3 << 20, total: 12 << 20 } });
  expect(progress().textContent).toContain('Uploading the node…');
  expect(progress().textContent).toContain(t('ui.task.amount', { done: '3.0 MB', total: '12.0 MB' }));
  expect(progress().querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('25');
  expect(progress().querySelector<HTMLElement>('.ui-task-fill')!.style.transform).toBe('scaleX(0.25)');
  await show({ deploy: { step: 'install' } });
  expect(progress().dataset.indeterminate).toBe('true');
  expect(task()?.speed).toBeUndefined();
  await show({ status: 'ready' });
  expect(ui.host.querySelector('.ui-task')).toBeNull();
  expect(task()).toBeUndefined();
});

it('tracks the upload even when no status view is mounted', () => {
  const s = useStore.getState();
  s.setMachines([machine({ deploy: { step: 'upload', sent: 1, total: 4 } })]);
  expect(task()).toMatchObject({
    done: 1,
    total: 4,
    unit: 'bytes',
    percent: 25,
  });
  expect(summarize(tasks()).running).toBe(1);
  s.setMachines([]);
  expect(task()).toBeUndefined();
});
