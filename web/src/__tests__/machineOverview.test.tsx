// @vitest-environment jsdom
// A machine's page in the settings (components/settings/MachineSettingsOverview.tsx):
// its rows are setting rows; the connection's actions are one ActionBar
// that offers what the machine's state allows and, in view only, says why
// they cannot run; the SSH host is edited in the kit's Combobox, which
// offers the hosts of the hub host's ssh configuration as one types; the
// terminal service's actions say why they cannot run while the machine is
// not connected.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const conn = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn }));

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { connectionActions, MachineSettingsOverview } from '../components/settings/MachineSettingsOverview';
import { t } from '../i18n';
import type { MachineState } from '../lib/machine';
import { useSettings } from '../settings';
import { hoverText } from './hoverText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

const machine = (over: Partial<MachineState> = {}): MachineState => ({
  id: 'gpu',
  label: 'gpu-box',
  kind: 'ssh',
  target: 'u@gpu',
  status: 'ready',
  enabled: true,
  updated_at: 0,
  ...over,
});

const render = async (m: MachineState, viewOnly = false) => {
  await act(async () => {
    useSettings.setState({ loaded: true, defs: [], sections: [], values: {}, problems: [], file: '' } as never);
    root.render(createElement(MachineSettingsOverview, { m, viewOnly, onReplaced: () => {} }));
  });
};

const row = (name: string) => host.querySelector<HTMLElement>(`.setting[data-row="${name}"]`)!;
const actionIds = (el: Element) => [...el.querySelectorAll('[data-action]')].map((b) => b.getAttribute('data-action'));

beforeEach(() => {
  vi.stubGlobal('fetch', async (url: string) =>
    String(url) === '/api/ssh/hosts'
      ? new Response(
          JSON.stringify([
            { alias: 'lab', hostname: '10.0.0.5', user: 'u' },
            { alias: 'gpu2', hostname: '10.0.0.6' },
          ]),
          { status: 200 },
        )
      : new Response('{}', { status: 200 }),
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  conn.retry.mockClear();
});

describe('a machine’s page', () => {
  it('offers the connection’s actions its state allows, in one bar', async () => {
    expect(connectionActions(machine(), false, true).map((a) => a.id)).toEqual(['disable']);
    expect(connectionActions(machine({ status: 'disabled' }), false, true).map((a) => a.id)).toEqual(['enable']);
    expect(connectionActions(machine({ status: 'auth_required' }), false, true).map((a) => a.id)).toContain('authenticate');
    expect(connectionActions(machine({ status: 'auth_required' }), false, false).map((a) => a.id)).not.toContain('authenticate');

    await render(machine({ status: 'error' }));
    const bar = row('status').querySelector<HTMLElement>('[role="toolbar"]')!;
    expect(bar.getAttribute('aria-label')).toBe(t('settings.machine.status'));
    expect(actionIds(bar)).toEqual(['retry', 'disable']);
    await act(async () => bar.querySelector<HTMLButtonElement>('[data-action="retry"]')!.click());
    expect(conn.retry).toHaveBeenCalledWith('gpu');
  });

  it('says in view only why the connection and the terminal service cannot be changed', async () => {
    await render(machine({ status: 'error' }), true);
    const retry = row('status').querySelector<HTMLButtonElement>('[data-action="retry"]')!;
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    await act(async () => retry.click());
    expect(conn.retry).not.toHaveBeenCalled();
    expect(hoverText(retry)).toContain(t('ui.disabled.viewOnly'));
    // No field to rename it, no way to edit its host.
    expect(row('name').querySelector('input')).toBeNull();
    expect(row('target').querySelector('[data-edit-target]')).toBeNull();
  });

  it('says why the terminal service cannot be restarted while the machine is not connected', async () => {
    await render(machine({ status: 'connecting' }));
    const restart = row('troubleshooting').querySelector<HTMLButtonElement>('[data-action="restart"]')!;
    expect(restart.getAttribute('aria-disabled')).toBe('true');
    expect(hoverText(restart)).toContain(t('ui.disabled.offline'));
  });

  it('offers the ssh configuration’s hosts as the host is typed, and takes one', async () => {
    await render(machine());
    await act(async () => row('target').querySelector<HTMLButtonElement>('[data-edit-target]')!.click());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    const field = row('target').querySelector<HTMLInputElement>('input[role="combobox"]')!;
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('u@gpu');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(field, 'la');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(field.getAttribute('aria-expanded')).toBe('true');
    const options = [...document.querySelectorAll('[role="listbox"] [role="option"]')];
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining('lab')]);
    // Tab completes the first host that matches.
    await act(async () => void field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })));
    expect(field.value).toBe('lab');
  });

  it('still renders the terminal service row and no_space details when m.hc.kind is undefined', async () => {
    await render(
      machine({
        status: 'ready',
        hc: {
          state: 'error',
          code: 'no_space',
          error: { code: 'no_space', detail: 'ENOSPC: no space left on device' },
        },
      }),
    );
    const coreRow = row('core');
    expect(coreRow).toBeTruthy();
    expect(coreRow.textContent).toContain(t('backend.no_space'));
    expect(coreRow.textContent).toContain('ENOSPC: no space left on device');
  });
});
