// @vitest-environment jsdom
// A machine's page in the settings (components/settings/MachineSettingsOverview.tsx):
// its rows are setting rows; the connection's actions are one ActionBar
// that offers what the machine's state allows.  the SSH host is edited in the kit's Combobox, which
// offers the hosts of the hub host's ssh configuration as one types; the
// terminal service's actions say why they cannot run while the machine is
// not connected.
import { dispatchInput, fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const conn = vi.hoisted(() => ({
  setTheme: () => {},
  api: () => Promise.resolve({}),
  retry: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('../../../../renderer/src/lib/conn', () => ({ conn }));

import { act } from 'react';
import { withTestRoot } from '@test/teardown';
import { useStore } from '@host/windowState';
import { connectionActions } from '../connectionActions';
import { MachineSettingsOverview } from '../MachineSettingsOverview';
import { machineActions } from '../actions';
import { t } from '@host/i18n';
import type { MachineState } from '@host/machine';
import { useSettings } from '@host/settings';
import { hoverText } from '@test/hover';
import { machineState, type MachineStateOptions } from '@test/hub';

const ui = withTestRoot();

const machine = (over: MachineStateOptions = {}): MachineState =>
  machineState('gpu', { label: 'gpu-box', target: 'u@gpu', info: null, ...over });

const render = async (m: MachineState) => {
  await act(async () => {
    useStore.getState().setConnected(true);
    useStore.getState().setMachines([m]);
    useSettings.setState({
      loaded: true,
      defs: [],
      sections: [],
      values: {},
      problems: [],
      file: '',
    } as never);
  });
  await ui.renderAsync(<MachineSettingsOverview m={m} onReplaced={() => {}} />);
};

const row = (name: string) => ui.host.querySelector<HTMLElement>(`.setting[data-row="${name}"]`)!;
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
});

afterEach(() => {
  vi.unstubAllGlobals();
  conn.retry.mockClear();
  conn.stop.mockClear();
});

describe('a machine’s page', () => {
  it('keeps a draft tied to the original name through live updates and submits only once', async () => {
    const rename = vi.spyOn(machineActions, 'renameMachine').mockResolvedValue(undefined);
    try {
      await render(machine());
      const input = row('name').querySelector('input')!;
      await act(async () => {
        input.focus();
        dispatchInput(input, 'My GPU');
      });
      await render(machine({ label: 'Other name' }));
      expect(input.value).toBe('My GPU');
      await act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      await act(async () => input.blur());
      expect(rename).toHaveBeenCalledExactlyOnceWith('gpu', 'gpu-box', 'My GPU');
      expect(input.value).toBe('Other name');
    } finally {
      rename.mockRestore();
    }
  });

  it('offers the connection’s actions its state allows, in one bar', async () => {
    const actions = (status: MachineState['status'], sshLogin = true) =>
      connectionActions(machine({ status }), { sshLogin }).map((a) => a.id);
    expect(actions('error')).toEqual(['retry', 'disable']);
    expect(actions('disabled')).toEqual(['enable']);
    expect(actions('auth_required')).toContain('authenticate');
    expect(actions('auth_required', false)).not.toContain('authenticate');

    const bar = () => row('status').querySelector<HTMLElement>('[role="toolbar"]')!;
    const press = (action: string) => act(async () => bar().querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click());
    await render(machine());
    expect(bar().getAttribute('aria-label')).toBe(t('settings.machines.machine.status'));
    expect(actionIds(bar())).toEqual(['disable']);
    await render(machine({ status: 'connecting' }));
    expect(actionIds(bar())).toEqual(['stop']);
    await press('stop');
    expect(conn.stop).toHaveBeenCalledWith('gpu');

    const failure = { status: 'error' as const, error: 'timed out' };
    await render(machine({ ...failure, recovery: 'retrying' }));
    expect(actionIds(bar())).toEqual(['retry', 'stop', 'disable']);
    expect(row('status').textContent).toContain('Retrying automatically…');
    await render(machine({ ...failure, recovery: 'stopped' }));
    expect(row('status').textContent).toContain('Stopped');
    expect(actionIds(bar())).toEqual(['retry', 'disable']);
    await press('retry');
    expect(conn.retry).toHaveBeenCalledWith('gpu');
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
    await fillInput(field, 'la');
    expect(field.getAttribute('aria-expanded')).toBe('true');
    const options = [...document.querySelectorAll('[role="listbox"] [role="option"]')];
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining('lab')]);
    // Tab completes the first host that matches.
    await act(
      async () =>
        void field.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            bubbles: true,
            cancelable: true,
          }),
        ),
    );
    expect(field.value).toBe('lab');
  });

  it('still renders the terminal service row and no_space details when m.hc.kind is undefined', async () => {
    await render(
      machine({
        status: 'ready',
        hc: {
          state: 'error',
          code: 'no_space',
          error: {
            code: 'no_space',
            detail: 'ENOSPC: no space left on device',
          },
        },
      }),
    );
    const coreRow = row('core');
    expect(coreRow).toBeTruthy();
    expect(coreRow.textContent).toContain(t('backend.no_space'));
    expect(coreRow.textContent).toContain('ENOSPC: no space left on device');
  });
});
