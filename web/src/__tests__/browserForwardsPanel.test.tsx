// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Port Forwards right-hand panel (`ForwardsPanel.tsx`):
// - Defaults to current machine with toggle to All machines.
// - Row display: machine:remotePort -> localhost:localPort, label, auto/manual
//   badge, machine online status.
// - Actions: copy URL, change local port (incl. 409 port_in_use), rename,
//   convert auto -> manual, stop, plus Open in Browser / Open in OS Browser
//   for probed http(s) ports only.
// - Adding a forward grants that port on the client; its machine is chosen in
//   the app's searchable list (components/Picker.tsx), not a native select.
// - Read-only banner and disabled mutations when `available === false`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { t } from '../i18n';
import { createDesktopHost, setHostForTest, type RemoteForward, type RemoteForwardsChangedEvent } from '../host';
import { machineStatusLabel, type MachineState } from '../lib/machine';
import { useStore } from '../state/store';
import { useDialog } from '../dialog';
import { inPanel } from './inPanel';
import { ForwardsPanel, groupForwardsByHub } from '../plugins/browser/ForwardsPanel';
import { forwardGranted, resetGrants, useForwards, type Forward } from '../plugins/browser/api';
import { resetFrames } from '../plugins/browser/frames';
import { click, fakeBrowserApi, flush, json } from './browserHarness';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | undefined;
let root: Root | undefined;

async function mountPanel() {
  hostEl = document.createElement('div');
  document.body.append(hostEl);
  root = createRoot(hostEl);
  await act(async () => root!.render(inPanel(ForwardsPanel)));
  await flush();
  return hostEl;
}

/** The add form's machine: the app's picker button, and the list it opens. */
const machineButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('[data-testid="forwards-add-form"] .picker-button')!;
const machineRows = () =>
  [...document.body.querySelectorAll<HTMLElement>('.picker .picker-row')].map((r) => ({
    label: r.querySelector('.picker-label')?.textContent,
    description: r.querySelector('.picker-description')?.textContent,
    status: r.querySelector('.mstatus')?.className,
  }));
const keyOn = (target: Element | null, key: string) =>
  act(async () => {
    target?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

function setInput(el: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  resetFrames();
  resetGrants();
  useForwards.setState({ forwards: [], available: undefined, rev: 0 });
  const s = useStore.getState();
  s.setViewOnly(false);
  s.setMachines([
    { id: 'a', label: 'Box A', kind: 'ssh', status: 'ready' } as unknown as MachineState,
    { id: 'b', label: 'Box B', kind: 'ssh', status: 'offline' } as unknown as MachineState,
  ]);
  s.selectMachine('a');
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  hostEl?.remove();
  root = undefined;
  hostEl = undefined;
  setHostForTest(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Port Forwards right panel', () => {
  it('defaults to current machine and switches cleanly to All machines', async () => {
    const forwards: Forward[] = [
      { m: 'a', port: 3000, local: 3000, created: '', connections: 1, mode: 'auto', label: 'Web UI' },
      { m: 'b', port: 5432, local: 15432, created: '', connections: 0, mode: 'manual', label: 'Postgres' },
    ];
    fakeBrowserApi({ forwards: () => json({ forwards, available: true, rev: 1 }) });

    const el = await mountPanel();
    expect(el.querySelector('[data-testid="forward-row-a-3000"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="forward-row-b-5432"]')).toBeNull();
    expect(el.textContent).toContain('Box A:3000 → localhost:3000');
    expect(el.textContent).toContain('Web UI');
    expect(el.textContent).toContain(t('browser.forwardsPanel.modeAuto'));

    await click(el.querySelector('[role="radio"][data-value="all"]'));
    expect(el.querySelector('[data-testid="forward-row-a-3000"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="forward-row-b-5432"]')).not.toBeNull();
    expect(el.textContent).toContain('Box B:5432 → localhost:15432');
    expect(el.textContent).toContain(t('browser.forwardsPanel.modeManual'));
    expect(el.querySelector('[data-testid="forward-row-a-3000"] .ms-ready')).not.toBeNull();
    expect(el.querySelector('[data-testid="forward-row-b-5432"] .ms-offline')).not.toBeNull();
  });

  it('shows Open in Browser and Open in OS Browser only for probed http(s) ports, and copies URL', async () => {
    const forwards: Forward[] = [
      { m: 'a', port: 3000, local: 41000, created: '', connections: 0, mode: 'auto' },
      { m: 'a', port: 5432, local: 5432, created: '', connections: 0, mode: 'manual' },
    ];
    fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      listening: () =>
        json({
          ports: [
            { port: 3000, process: 'vite', protocol: 'http' },
            { port: 5432, process: 'postgres', protocol: 'other' },
          ],
        }),
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    const el = await mountPanel();
    const httpRow = el.querySelector('[data-testid="forward-row-a-3000"]')!;
    const tcpRow = el.querySelector('[data-testid="forward-row-a-5432"]')!;

    expect(httpRow.querySelector(`[aria-label="${t('browser.forwardsPanel.openBrowser')}"]`)).not.toBeNull();
    expect(httpRow.querySelector(`[aria-label="${t('browser.forwardsPanel.openOsBrowser')}"]`)).not.toBeNull();
    expect(tcpRow.querySelector(`[aria-label="${t('browser.forwardsPanel.openBrowser')}"]`)).toBeNull();
    expect(tcpRow.querySelector(`[aria-label="${t('browser.forwardsPanel.openOsBrowser')}"]`)).toBeNull();

    await click(httpRow.querySelector(`[aria-label="${t('browser.forwardsPanel.copyUrl')}"]`));
    expect(writeText).toHaveBeenCalledWith('http://localhost:41000');

    await click(httpRow.querySelector(`[aria-label="${t('browser.forwardsPanel.openOsBrowser')}"]`));
    expect(open).toHaveBeenCalledWith('http://localhost:41000/', '_blank', 'noopener,noreferrer');
  });

  it('supports change local port (with 409 port_in_use handling), rename, convert to manual, and stop', async () => {
    let forwards: Forward[] = [{ m: 'a', port: 3000, local: 3000, created: '', connections: 0, mode: 'auto' }];
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards, available: true, rev: 1 }),
      setForward: (port, body) => {
        if (body.local === 9999) {
          return json({ error: 'port_in_use', message: 'busy' }, 409);
        }
        forwards = forwards.map((f) =>
          f.port === port
            ? {
                ...f,
                local: typeof body.local === 'number' ? body.local : f.local,
                label: body.label === null ? undefined : typeof body.label === 'string' ? body.label : f.label,
                mode: (body.mode as 'auto' | 'manual' | undefined) ?? f.mode,
              }
            : f,
        );
        return json(forwards.find((f) => f.port === port));
      },
      stop: (port) => {
        forwards = forwards.filter((f) => f.port !== port);
        return json({ ok: true });
      },
    });

    const el = await mountPanel();
    const row = () => el.querySelector('[data-testid="forward-row-a-3000"]')!;

    // 1. Change local port -> 409 port_in_use shows inline alert and keeps old port 3000.
    await click(row().querySelector(`[aria-label="${t('browser.forwardsPanel.changeLocal')}"]`));
    setInput(row().querySelector<HTMLInputElement>('input')!, '9999');
    await act(async () => {
      row()
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(el.querySelector('[data-testid="forwards-error"]')?.textContent).toBe(t('browser.error.port_in_use', { port: 9999 }));
    expect(row().textContent).toContain('localhost:3000');

    // 2. Change local port -> free port 4123 succeeds.
    setInput(row().querySelector<HTMLInputElement>('input')!, '4123');
    await act(async () => {
      row()
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(el.querySelector('[data-testid="forwards-error"]')).toBeNull();
    expect(row().textContent).toContain('localhost:4123');

    // 3. Rename label.
    await click(row().querySelector(`[aria-label="${t('browser.forwardsPanel.rename')}"]`));
    setInput(row().querySelector<HTMLInputElement>('input')!, 'API Server');
    await act(async () => {
      row()
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(row().textContent).toContain('API Server');

    // 4. Convert auto -> manual.
    await click(row().querySelector(`[aria-label="${t('browser.forwardsPanel.toManual')}"]`));
    await flush();
    expect(row().textContent).toContain(t('browser.forwardsPanel.modeManual'));
    expect(row().querySelector(`[aria-label="${t('browser.forwardsPanel.toManual')}"]`)).toBeNull();

    // 5. Stop forward: a kept one asks first.
    await click(row().querySelector(`[aria-label="${t('browser.forwardsPanel.stop')}"]`));
    const ask = useDialog.getState().current as { kind: string; message: string; resolve(ok: boolean): void };
    expect(ask.kind).toBe('confirm');
    expect(ask.message).toContain('localhost:4123');
    await act(async () => ask.resolve(true));
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/m/a/p/browser/forwards/3000')).toBe(true);
    expect(forwardGranted('a', 3000)).toBe(false);
    expect(el.querySelector('[data-testid="forward-row-a-3000"]')).toBeNull();
  });

  it('adds a manual forward from the panel and grants that port only after the hub accepts it', async () => {
    let failAdd = true;
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [], available: true, rev: 1 }),
      setForward: (port, body) =>
        failAdd
          ? json({ error: 'port_in_use', message: 'busy' }, 409)
          : json({
              m: 'a',
              port,
              local: (body.local as number | undefined) ?? port,
              mode: 'manual',
              label: body.label,
              created: '',
              connections: 0,
            }),
    });
    const el = await mountPanel();

    expect(forwardGranted('a', 8080)).toBe(false);
    const form = el.querySelector<HTMLFormElement>('[data-testid="forwards-add-form"]')!;
    setInput(form.querySelector<HTMLInputElement>(`[aria-label="${t('browser.forwardsPanel.remotePort')}"]`)!, '8080');
    setInput(form.querySelector<HTMLInputElement>(`[aria-label="${t('browser.forwardsPanel.localPort')}"]`)!, '18080');
    setInput(form.querySelector<HTMLInputElement>(`[aria-label="${t('browser.forwardsPanel.label')}"]`)!, 'Dashboard');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    // Failed forward must NOT prematurely grant the port.
    expect(forwardGranted('a', 8080)).toBe(false);
    expect(el.querySelector('[data-testid="forwards-add-error"]')?.textContent).toBe(t('browser.error.port_in_use', { port: 18080 }));

    // Once accepted by the hub, the port is granted and shown.
    failAdd = false;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(forwardGranted('a', 8080)).toBe(true);
    expect(calls.some((c) => c.method === 'PUT' && c.url === '/api/m/a/p/browser/forwards/8080')).toBe(true);
    expect(el.querySelector('[data-testid="forward-row-a-8080"]')?.textContent).toContain('localhost:18080');
  });

  it('keeps the machine the user chose in the add form while the main view shows another remote machine', async () => {
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [], available: true, rev: 1 }),
      setForward: (port) => json({ m: 'b', port, local: port, mode: 'manual', created: '', connections: 0 }),
    });
    const el = await mountPanel();
    const chosen = () => machineButton(el).textContent;
    expect(el.querySelector('select')).toBeNull();
    expect(machineButton(el).getAttribute('aria-label')).toBe(t('browser.forwardsPanel.machine'));

    // Until the user chooses, the form follows the main view's machine.
    expect(chosen()).toBe('Box A');
    act(() => useStore.getState().selectMachine('b'));
    await flush();
    expect(chosen()).toBe('Box B');
    act(() => useStore.getState().selectMachine('a'));
    await flush();
    expect(chosen()).toBe('Box A');

    // Chosen with the keyboard: an arrow opens the list at the machine shown,
    // each machine with its status, and Enter chooses.
    machineButton(el).focus();
    await keyOn(machineButton(el), 'ArrowDown');
    expect(machineButton(el).getAttribute('aria-expanded')).toBe('true');
    expect(machineRows()).toEqual([
      { label: 'Box A', description: t('machine.ready'), status: 'mstatus ms-ready' },
      { label: 'Box B', description: machineStatusLabel(useStore.getState().machines.b), status: 'mstatus ms-offline' },
    ]);
    expect(document.body.querySelector('.picker-row.active .picker-label')?.textContent).toBe('Box A');
    await keyOn(document.activeElement, 'ArrowDown');
    await keyOn(document.activeElement, 'Enter');
    expect(document.body.querySelector('.picker')).toBeNull();
    expect(document.activeElement).toBe(machineButton(el));

    // The user's choice stays, also when the main view's state changes.
    expect(chosen()).toBe('Box B');
    act(() => useStore.getState().selectMachine('a'));
    await flush();
    expect(chosen()).toBe('Box B');

    const form = el.querySelector<HTMLFormElement>('[data-testid="forwards-add-form"]')!;
    setInput(form.querySelector<HTMLInputElement>(`[aria-label="${t('browser.forwardsPanel.remotePort')}"]`)!, '9000');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(calls.some((c) => c.method === 'PUT' && c.url === '/api/m/b/p/browser/forwards/9000')).toBe(true);
    expect(forwardGranted('b', 9000)).toBe(true);
    expect(chosen()).toBe('Box B');
  });

  it('shows a read-only view and hides mutating actions when forwards are unavailable (non-same-host client)', async () => {
    fakeBrowserApi({
      forwards: () =>
        json({ forwards: [{ m: 'a', port: 3000, local: 3000, created: '', connections: 0, mode: 'manual' }], available: false, rev: 1 }),
    });
    const el = await mountPanel();

    expect(el.querySelector('[data-testid="forwards-readonly"]')?.textContent).toBe(t('browser.forwardsPanel.readOnly'));
    expect(el.querySelector('[data-testid="forwards-add-form"]')).toBeNull();
    const row = el.querySelector('[data-testid="forward-row-a-3000"]')!;
    expect(row.querySelector(`[aria-label="${t('browser.forwardsPanel.copyUrl')}"]`)).not.toBeNull();
    expect(row.querySelector(`[aria-label="${t('browser.forwardsPanel.stop')}"]`)).toBeNull();
    expect(row.querySelector(`[aria-label="${t('browser.forwardsPanel.changeLocal')}"]`)).toBeNull();
  });

  it('groups forwards by Hub with local first, sorted hub labels, and sorted machine/port rows', () => {
    const groups = groupForwardsByHub(
      [
        { hubId: 'hub-z', m: 'b', port: 4000, local: 4000, created: '', connections: 0 },
        { hubId: 'hub-a', m: 'local', port: 8080, local: 18080, created: '', connections: 0 },
        { hubId: 'hub-a', m: 'local', port: 3000, local: 13000, created: '', connections: 0 },
        { m: 'b', port: 4000, local: 4000, created: '', connections: 0 },
        { m: 'a', port: 3000, local: 3000, created: '', connections: 0 },
      ],
      { 'hub-a': 'Alpha Lab', 'hub-z': 'Zeta GPU' },
    );
    expect(groups.map((g) => ({ hubId: g.hubId, hubLabel: g.hubLabel }))).toEqual([
      { hubId: 'local', hubLabel: undefined },
      { hubId: 'hub-a', hubLabel: 'Alpha Lab' },
      { hubId: 'hub-z', hubLabel: 'Zeta GPU' },
    ]);
    expect(groups[0].forwards.map((f) => `${f.m}:${f.port}`)).toEqual(['a:3000', 'b:4000']);
    expect(groups[1].forwards.map((f) => `${f.m}:${f.port}`)).toEqual(['local:3000', 'local:8080']);
    expect(groups[2].forwards.map((f) => `${f.m}:${f.port}`)).toEqual(['b:4000']);
  });

  it('delegates to host().forwards and renders named Hub group headings in remote mode', async () => {
    const remoteForwards = [
      { hubId: 'hub-lab', m: 'local', port: 3000, local: 13000, mode: 'manual' as const, created: '', connections: 1 },
      { hubId: 'hub-gpu', m: 'b', port: 8888, local: 18888, mode: 'auto' as const, created: '', connections: 0 },
    ];
    setHostForTest(
      createDesktopHost({
        mode: 'remote',
        hubs: {
          list: async () => ({
            activeHubId: 'hub-lab',
            devicePubkey: 'aa'.repeat(32),
            hubs: [
              {
                id: 'hub-lab',
                name: 'Lab Server',
                address: { kind: 'ssh', target: 'lab' },
                pubkey: 'bb'.repeat(32),
                notifications: true,
                supportedAddress: true,
                state: 'connected',
              },
              {
                id: 'hub-gpu',
                name: 'GPU Cluster',
                address: { kind: 'ssh', target: 'gpu' },
                pubkey: 'cc'.repeat(32),
                notifications: true,
                supportedAddress: true,
                state: 'connected',
              },
            ],
          }),
          pairSsh: async () => ({ ok: false, error: 'unavailable' }),
          remove: async () => true,
          switchWindowHub: async () => true,
          reconnect: async () => true,
          setNotifications: async () => true,
          onStatus: () => () => {},
        },
        forwards: {
          open: async () => ({ ok: true, forward: remoteForwards[0] }),
          set: async () => ({ ok: true, forward: remoteForwards[0] }),
          stop: async () => true,
          list: async () => ({ ok: true, available: true, rev: 2, forwards: remoteForwards }),
          onChanged: () => () => {},
        },
      }),
    );
    const s = useStore.getState();
    s.setMachines([
      { id: 'local', label: 'Lab Host', kind: 'local', status: 'ready' } as unknown as MachineState,
      { id: 'b', label: 'GPU Node', kind: 'ssh', status: 'ready' } as unknown as MachineState,
    ]);
    s.selectMachine('local');

    const el = await mountPanel();
    await click(el.querySelector('[role="radio"][data-value="all"]'));
    const headings = [...el.querySelectorAll('.forwards-group-head')].map((n) => n.textContent);
    expect(headings).toEqual(['GPU Cluster', 'Lab Server']);
    // Remote mode allows selecting the remote Hub's own `local` machine in Add Forward form.
    await click(machineButton(el));
    expect(machineRows().map((r) => r.label)).toEqual(['Lab Host', 'GPU Node']);
    await keyOn(document.activeElement, 'Escape');
  });

  it('routes browserApi.{forwards,ensure,set,stop} through host().forwards in remote mode for local and ssh machines and updates on onChanged', async () => {
    const openCalls: Array<{ m: string; port: number; label?: string; mode?: string }> = [];
    const setCalls: Array<{ m: string; port: number; label?: string | null; mode?: string }> = [];
    const stopCalls: Array<{ m: string; port: number }> = [];
    let onChangedCb: ((ev: RemoteForwardsChangedEvent) => void) | undefined;

    const localFwd: RemoteForward = {
      hubId: 'hub-lab',
      m: 'local',
      port: 3000,
      local: 13000,
      created: '2026-01-01T00:00:00Z',
      connections: 0,
      mode: 'auto',
    };
    const sshFwd: RemoteForward = {
      hubId: 'hub-lab',
      m: 'b',
      port: 8888,
      local: 18888,
      created: '2026-01-01T00:00:00Z',
      connections: 1,
      mode: 'manual',
      label: 'Jupyter',
    };

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/forwards')) {
        throw new Error(`remote mode forwards must not hit Hub HTTP: ${url}`);
      }
      return new Response(JSON.stringify({ ports: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchSpy);

    setHostForTest(
      createDesktopHost({
        mode: 'remote',
        forwards: {
          open: async (args) => {
            openCalls.push(args);
            return { ok: true, forward: args.m === 'local' ? localFwd : sshFwd };
          },
          set: async (args) => {
            setCalls.push(args);
            return { ok: true, forward: { ...sshFwd, label: args.label ?? undefined } };
          },
          stop: async (args) => {
            stopCalls.push(args);
            return true;
          },
          list: async () => ({ ok: true, available: true, rev: 1, forwards: [localFwd, sshFwd] }),
          onChanged: (fn) => {
            onChangedCb = fn;
            return () => {
              onChangedCb = undefined;
            };
          },
        },
      }),
    );

    const s = useStore.getState();
    s.setMachines([
      { id: 'local', label: 'Lab Host', kind: 'local', status: 'ready' } as unknown as MachineState,
      { id: 'b', label: 'GPU Node', kind: 'ssh', status: 'ready' } as unknown as MachineState,
    ]);
    s.selectMachine('local');

    // Both the remote Hub's `local` machine and `ssh` machine require local loopback forwarding.
    const { browserApi, forwardGranted, grantForward, isRemote, pageView } = await import('../plugins/browser/api');
    expect(isRemote('local')).toBe(true);
    expect(isRemote('b')).toBe(true);
    expect(pageView('local', 'http://localhost:3000/app')).toEqual({
      url: 'http://localhost:3000/app',
      m: 'local',
      port: 3000,
    });

    // All browserApi forward calls go through host().forwards, never HTTP fetch.
    const listed = await browserApi.forwards();
    expect(listed.available).toBe(true);
    expect(listed.forwards).toHaveLength(2);
    expect((await browserApi.ensure('local', 3000)).local).toBe(13000);
    expect((await browserApi.ensure('b', 8888, { mode: 'manual', label: 'Jupyter' })).local).toBe(18888);
    expect((await browserApi.set('b', 8888, { label: 'Updated' })).label).toBe('Updated');
    expect((await browserApi.stop('local', 3000)).ok).toBe(true);
    expect(openCalls).toHaveLength(2);
    expect(setCalls).toEqual([{ m: 'b', port: 8888, label: 'Updated' }]);
    expect(stopCalls).toEqual([{ m: 'local', port: 3000 }]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Mounting ForwardsPanel subscribes to host().forwards.onChanged and handles `stopped`.
    grantForward('local', 3000);
    await mountPanel();
    expect(onChangedCb).toBeDefined();
    await act(async () => {
      onChangedCb!({ hubId: 'hub-lab', rev: 2, forwards: [sshFwd], stopped: [{ m: 'local', port: 3000 }] });
    });
    expect(useForwards.getState().forwards).toEqual([sshFwd]);
    expect(useForwards.getState().rev).toBe(2);
    expect(forwardGranted('local', 3000)).toBe(false);
  });
});
