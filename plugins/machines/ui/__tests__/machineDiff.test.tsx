// @vitest-environment jsdom
//
// Settings › Machine Differences (components/settings/MachineDiff.tsx): the
// settings machines have values of their own for, in the kit's Table, a
// column per such machine, each value back to the user's from its cell or
// its row's menu, a machine's column back to the user's after a
// confirmation (the bar's menu), values of machines that are gone listed to
// clear.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

import { useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { useDialog } from '@workspace/ui/dialogState';
import type { MachineState } from '@host/machine';
import { MachineDiffPage } from '../MachineDiff';
import { t } from '@host/i18n';
import { useSettings, type SettingDef } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';

const defs: SettingDef[] = [
  { key: 'history.capture', type: 'bool', default: false, scope: 'machine', section: 'history', order: 1 },
  { key: 'chat.maxLive', type: 'number', default: 4, scope: 'machine', section: 'chat', order: 2 },
  { key: 'appearance.theme', type: 'enum', enum: ['dark', 'light'], default: 'dark', scope: 'app', section: 'appearance', order: 3 },
];

const ui = withTestRoot();
let requests: { method: string; url: string; body?: unknown }[];

beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body && JSON.parse(String(init.body));
      requests.push({ method: init?.method ?? 'GET', url: String(url), body });
      const values = structuredClone(useSettings.getState().values);
      if (body?.machine && body.value === null) delete values[body.key].machines![body.machine];
      return Response.json({ values, problems: [], applied: body });
    }),
  );
  useStore.setState({ connected: true });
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
});

afterEach(async () => {
  await ui.unmount();
  vi.unstubAllGlobals();
});

describe('machine differences', () => {
  it("shows each machine's own values against the user's, and takes them back", async () => {
    await ui.renderAsync(createElement(MachineDiffPage));
    // Only the machines with values of their own, only the settings that have some.
    const grid = ui.host.querySelector<HTMLElement>('[role=grid]')!;
    expect([...grid.querySelectorAll('[role=columnheader]')].map((h) => h.textContent || h.getAttribute('aria-label'))).toEqual([
      t('settings.machines.diff.setting'),
      t('settings.scope.user'),
      'nus-ws-0',
      'nus-ws-1',
      t('ui.row.more'),
    ]);
    expect([...grid.querySelectorAll('[role=row][data-sel-id]')].map((r) => r.getAttribute('data-sel-id'))).toEqual([
      'history.capture',
      'chat.maxLive',
    ]);
    const cell = (key: string, m: string) => grid.querySelector<HTMLElement>(`[data-sel-id="${key}"] [data-machine="${m}"]`)!;
    expect(cell('chat.maxLive', 'b').textContent).toContain('8');
    expect(cell('chat.maxLive', 'a').hasAttribute('data-inherited')).toBe(true);
    expect(cell('chat.maxLive', 'a').textContent).toBe('—');
    // A row's own icon buttons are the inline size: giving the value to
    // other machines is one beside the value, which is text.
    const follow = cell('chat.maxLive', 'b').querySelector<HTMLButtonElement>('[data-follow-user]')!;
    expect(follow.getAttribute('data-size')).toBe('sm');
    const give = cell('chat.maxLive', 'b').querySelector<HTMLButtonElement>('[data-apply-to-others]')!;
    expect(give.classList.contains('ui-icon-button')).toBe(true);
    expect(give.getAttribute('data-size')).toBe('sm');
    expect(give.getAttribute('aria-label')).toBe(t('settings.machines.diff.applyTo', { value: '8' }));
    expect(give.getAttribute('aria-haspopup')).toBe('listbox');
    await act(async () => give.click());
    expect(document.querySelector('[role=listbox]')?.textContent).toContain('nus-ws-0');
    await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

    // One value back to the user's.
    await act(async () => follow.click());
    expect(requests.at(-1)).toMatchObject({
      method: 'PUT',
      url: '/api/backend/settings/machine',
      body: { key: 'chat.maxLive', machine: 'b', expected: 8, inherited: 4, value: null },
    });

    // A whole column. The override can stay unchanged while its parent changes.
    const reset = async (changeParent: boolean) => {
      await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-action="reset"]')!.click());
      const entries = useMenu.getState().menu!.entries as MenuItem[];
      expect(entries.map((e) => e.label)).toEqual([
        t('settings.machines.diff.resetMachine', { machine: 'nus-ws-0' }),
        t('settings.machines.diff.resetMachine', { machine: 'nus-ws-1' }),
      ]);
      await act(async () => {
        useMenu.setState({ menu: undefined });
        entries[0]!.run!();
      });
      const req = useDialog.getState().current;
      expect(req?.kind === 'confirm' && req.message).toContain('1');
      await act(async () => {
        if (changeParent) {
          const values = structuredClone(useSettings.getState().values);
          values['history.capture'] = { ...values['history.capture'], source: 'global', value: true };
          useSettings.setState({ values });
        }
        useDialog.setState({ current: undefined });
        if (req?.kind === 'confirm') req.resolve(true);
      });
    };
    const before = requests.length;
    await reset(true);
    expect(requests).toHaveLength(before);
    await reset(false);
    expect(requests.at(-1)).toMatchObject({
      method: 'PUT',
      url: '/api/backend/settings/machine',
      body: { key: 'history.capture', machine: 'a', expected: true, inherited: true, value: null },
    });

    // A machine the hub no longer has.
    expect(ui.host.querySelector('[data-orphan="gone"]')).not.toBeNull();
  });

  it('says so when every machine uses the user’s settings', async () => {
    useSettings.setState({ values: { 'history.capture': { value: false, source: 'default' } } });
    await ui.renderAsync(createElement(MachineDiffPage));
    expect(ui.host.querySelector('[role=grid]')).toBeNull();
    expect(ui.host.querySelector('.empty-note')).not.toBeNull();
  });

  it('opens a row’s setting and offers the same action in the menu', async () => {
    const opened: unknown[] = [];
    const open = useStore.getState().openSettings;
    useStore.setState({ openSettings: (v: unknown) => void opened.push(v) } as never);
    try {
      await ui.renderAsync(createElement(MachineDiffPage));
      const row = ui.host.querySelector<HTMLElement>('[role=row][data-sel-id="chat.maxLive"]')!;
      await act(async () => row.click());
      expect(opened).toEqual([{ page: 'chat', row: 'chat.maxLive' }]);
      await act(
        async () => void row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
      );
      const entries = useMenu.getState().menu!.entries as MenuItem[];
      expect(entries[0]!.label).toBe(t('settings.machines.diff.showSetting'));
      await act(async () => useMenu.setState({ menu: undefined }));
    } finally {
      await act(async () => useStore.setState({ openSettings: open } as never));
    }
  });
});
