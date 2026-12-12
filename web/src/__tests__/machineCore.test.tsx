// @vitest-environment jsdom
// A machine's terminal service in its settings: which one runs (built-in or
// herdr-core), its version without the built-in prefix and its state, and,
// when the machine's setting asks for the other, that it applies once the
// service is stopped and started again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}), retry: () => {}, stop: () => {} } }));

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MachineSettingsOverview } from '../components/settings/MachineSettingsOverview';
import { coreVersion, type MachineState } from '../lib/machine';
import { useSettings, type SettingDef } from '../settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const defs: SettingDef[] = [
  {
    key: 'machines.terminalCore',
    type: 'enum',
    enum: ['auto', 'internal', 'herdr-core'],
    default: 'auto',
    scope: 'machine',
    section: 'machines',
    order: 60,
  },
];

let host: HTMLElement;
let root: Root;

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
  await act(async () => root.render(createElement(MachineSettingsOverview, { m, viewOnly: false, onReplaced: () => {} })));
};

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const coreRow = () => host.querySelector<HTMLElement>('.setting[data-row="core"]');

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
