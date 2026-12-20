// @vitest-environment jsdom
// A machine's terminal service in its settings: which one runs (built-in or
// herdr-core), its version without the built-in prefix and its state, and,
// when the machine's setting asks for the other, that it applies once the
// service is stopped and started again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../renderer/src/lib/conn', () => ({
  conn: { setTheme: () => {}, api: () => Promise.resolve({}), retry: () => {}, stop: () => {} },
}));

import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { MachineSettingsOverview } from '../MachineSettingsOverview';
import { useStore } from '../../../../renderer/src/state/store';
import { coreVersion, type MachineState } from '@host/machine';
import { useSettings, type SettingDef } from '@host/settings';

const defs: SettingDef[] = [
  {
    owner: 'backend',
    key: 'machines.terminalCore',
    type: 'enum',
    enum: ['auto', 'internal', 'herdr-core'],
    default: 'auto',
    scope: 'machine',
    section: 'machines',
    order: 60,
  },
];

const ui = withTestRoot();

const machine = (hc: MachineState['hc']): MachineState => ({
  id: 'gpu',
  label: 'gpu-box',
  kind: 'ssh',
  target: 'u@gpu',
  status: 'ready',
  enabled: true,
  updated_at: 0,
  ...(hc ? { hc } : {}),
});

const render = async (m: MachineState, wanted?: string) => {
  useSettings.setState({
    loaded: true,
    defs,
    sections: [{ id: 'machines', order: 95, domain: 'system' }],
    values: { 'machines.terminalCore': { value: 'auto', source: 'default' } },
    machineValues: wanted ? { gpu: { 'machines.terminalCore': { value: wanted, source: 'file' } } } : {},
    problems: [],
    file: '/u/settings.json',
  } as never);
  await ui.renderAsync(createElement(MachineSettingsOverview, { m, onReplaced: () => {} }));
};

const coreRow = () => ui.host.querySelector<HTMLElement>('.setting[data-row="core"]');

describe('terminal service row', () => {
  it('shows the built-in service, its version without the prefix, and that it runs', async () => {
    await render(machine({ state: 'ready', version: 'internal-0.8.0', kind: 'internal' }));
    const r = coreRow()!;
    expect(r.querySelector('[data-kind]')?.textContent).toBe('Built-in');
    expect(r.textContent).toContain('0.8.0');
    expect(r.textContent).not.toContain('internal-');
    expect(r.querySelector('[data-status]')?.getAttribute('data-status')).toBe('running');
    expect(r.textContent).not.toContain('kept as a fallback');
  });

  it('marks herdr-core as the fallback', async () => {
    await render(machine({ state: 'ready', version: '0.1.22', kind: 'herdr-core' }));
    expect(coreRow()!.querySelector('[data-kind]')?.textContent).toBe('herdr-core');
    expect(coreRow()!.textContent).toContain('kept as a fallback');
  });

  it('still shows the row before a service answered so startup errors stay visible', async () => {
    await render(machine({ state: 'starting' }));
    const r = coreRow()!;
    expect(r).not.toBeNull();
    expect(r.querySelector('[data-kind]')).toBeNull();
    expect(r.querySelector('[data-status]')?.getAttribute('data-status')).toBe('busy');
  });

  it('versions drop only the built-in prefix', () => {
    expect([coreVersion('internal-1.2.3'), coreVersion('0.1.22'), coreVersion(undefined)]).toEqual(['1.2.3', '0.1.22', '']);
  });
});

describe('terminal occupancy', () => {
  const inspect = () => ui.host.querySelector<HTMLButtonElement>('[data-row="inventory"] button');
  const text = () => ui.host.querySelector('[data-row="inventory"] [role="status"]')?.textContent;
  const m = machine({ state: 'ready', kind: 'herdr-core' });
  const inventory = {
    host: 'host-id',
    instance: 'dev',
    state: 'legacy-occupied',
    live: 0,
    chatHosts: 1,
    chatActivity: 'busy',
    layoutVersion: 12,
  };
  const response = (info: unknown) => Response.json({ running: true, kind: 'herdr-core', inventory: info });
  function serveInventory(read: (url: string, init?: RequestInit) => Promise<Response>) {
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url === '/api/m/gpu/auth/secret' ? Promise.resolve(Response.json({ secrets: [], vault: 'unlocked' })) : read(url, init),
    );
  }
  const previous = useStore.getState();
  beforeEach(() => {
    useStore.setState({ connected: true, machines: { gpu: m } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    act(() => {
      useStore.setState({ connected: previous.connected, machines: previous.machines });
    });
  });
  it('reads only on demand and treats a hidden host as occupied even with zero visible terminals', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(inventory))
      .mockResolvedValueOnce(response(undefined))
      .mockResolvedValueOnce(response({ ...inventory, state: 'legacy-empty' }));
    serveInventory(fetch);
    await render(m);
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => inspect()!.click());
    expect(fetch).toHaveBeenCalledWith('/api/m/gpu/hc?inventory=1', expect.objectContaining({ cache: 'no-store' }));
    expect(text()).toContain('Chat busy');
    expect(text()).toContain('Host host-id');
    expect(text()).toContain('active programs');
    for (let i = 0; i < 2; i++) {
      await act(async () => inspect()!.click());
      expect(text()).toContain('Occupancy unknown');
      expect(text()).not.toContain('host-id');
    }
  });
  it('drops an in-flight observation across a reconnect', async () => {
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => {
      resolve = done;
    });
    const fetch = vi.fn(() => pending);
    serveInventory(fetch);
    await render(m);
    act(() => inspect()!.click());
    act(() => useStore.setState({ connected: false }));
    await act(async () => {
      useStore.setState({ connected: true });
      resolve(response(inventory));
    });
    expect(text()).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });
});
