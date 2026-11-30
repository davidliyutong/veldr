// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:5173/"}
//
// Port Forwards right-hand panel (`ForwardsPanel.tsx`):
// - Defaults to current machine with toggle to All machines.
// - Row display: machine:remotePort -> localhost:localPort, label, auto/manual
//   badge, machine online status.
// - Actions: copy URL, change local port (incl. 409 port_in_use), rename,
//   convert auto -> manual, stop, plus Open in Browser / Open in OS Browser
//   for probed http(s) ports only.
// - Adding a forward grants that port on the client.
// - Read-only banner and disabled mutations when `available === false`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { t } from '../i18n';
import type { MachineState } from '../lib/machine';
import { useStore } from '../state/store';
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
  await act(async () => root!.render(createElement(ForwardsPanel)));
  await flush();
  return hostEl;
}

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

    await click(el.querySelector('[data-testid="forwards-scope-all"]'));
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

    // 5. Stop forward.
    await click(row().querySelector(`[aria-label="${t('browser.forwardsPanel.stop')}"]`));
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

  it('groups forwards cleanly for per-Hub grouping readiness', () => {
    const groups = groupForwardsByHub([
      { m: 'b', port: 4000, local: 4000, created: '', connections: 0 },
      { m: 'a', port: 3000, local: 3000, created: '', connections: 0 },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].hubId).toBe('local');
    expect(groups[0].forwards.map((f) => `${f.m}:${f.port}`)).toEqual(['a:3000', 'b:4000']);
  });
});
