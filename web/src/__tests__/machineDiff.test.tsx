// @vitest-environment jsdom
//
// Settings › Machine Differences (components/settings/MachineDiff.tsx): the
// settings machines have values of their own for, a column per such
// machine, each value back to the user's from its cell, a machine's column
// back to the user's after a confirmation, values of machines that are gone
// listed to clear.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { useDialog } from '../dialog';
import type { MachineState } from '../lib/machine';
import { MachineDiffPage } from '../components/settings/MachineDiff';
import { useSettings, type SettingDef } from '../settings';
import { useStore } from '../state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const defs: SettingDef[] = [
  { key: 'history.capture', type: 'bool', default: false, scope: 'machine', section: 'history', order: 1 },
  { key: 'chat.maxLive', type: 'number', default: 4, scope: 'machine', section: 'chat', order: 2 },
  { key: 'appearance.theme', type: 'enum', enum: ['dark', 'light'], default: 'dark', scope: 'app', section: 'appearance', order: 3 },
];

let host: HTMLDivElement;
let root: Root;
let requests: { method: string; url: string }[];

beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ method: init?.method ?? 'GET', url: String(url) });
      return new Response(JSON.stringify({ values: useSettings.getState().values, problems: [] }), { status: 200 });
    }),
  );
  useStore
    .getState()
    .setMachines([
      { id: 'a', label: 'nus-ws-0', kind: 'ssh', status: 'ready' } as unknown as MachineState,
      { id: 'b', label: 'nus-ws-1', kind: 'ssh', status: 'ready' } as unknown as MachineState,
      { id: 'c', label: 'robot-0', kind: 'ssh', status: 'ready' } as unknown as MachineState,
    ]);
  useSettings.setState({
    loaded: true,
    defs,
    values: {
      'history.capture': { value: false, source: 'default', machines: { a: true, b: true, gone: true } },
      'chat.maxLive': { value: 4, source: 'default', machines: { b: 8 } },
      'appearance.theme': { value: 'dark', source: 'default' },
    },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('machine differences', () => {
  it("shows each machine's own values against the user's, and takes them back", async () => {
    await act(async () => root.render(createElement(MachineDiffPage, { viewOnly: false })));
    // Only the machines with values of their own, only the settings that have some.
    expect(Array.from(host.querySelectorAll('thead th[data-machine]')).map((th) => th.getAttribute('data-machine'))).toEqual(['a', 'b']);
    expect(Array.from(host.querySelectorAll('tbody tr')).map((tr) => tr.getAttribute('data-key'))).toEqual([
      'history.capture',
      'chat.maxLive',
    ]);
    expect(host.querySelector('tr[data-key="chat.maxLive"] td[data-machine="b"]')?.textContent).toContain('8');
    expect(host.querySelector('tr[data-key="chat.maxLive"] td:nth-child(3)')?.textContent).toBe('—');

    // One value back to the user's.
    await act(async () => host.querySelector<HTMLButtonElement>('tr[data-key="chat.maxLive"] td[data-machine="b"] button.icon')!.click());
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/settings?key=chat.maxLive&machine=b' });

    // A whole machine, after saying how many go.
    await act(async () => host.querySelector<HTMLButtonElement>('th[data-machine="a"] button.danger')!.click());
    const req = useDialog.getState().current;
    expect(req?.kind === 'confirm' && req.message).toContain('1');
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (req?.kind === 'confirm') req.resolve(true);
    });
    await vi.waitFor(() => expect(requests.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/settings?key=history.capture&machine=a' }));

    // A machine the hub no longer has.
    expect(host.querySelector('[data-orphan="gone"]')).not.toBeNull();
  });

  it('says so when every machine uses the user’s settings', async () => {
    useSettings.setState({ values: { 'history.capture': { value: false, source: 'default' } } });
    await act(async () => root.render(createElement(MachineDiffPage, { viewOnly: false })));
    expect(host.querySelector('table')).toBeNull();
    expect(host.querySelector('.empty-note')).not.toBeNull();
  });
});
