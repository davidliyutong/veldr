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
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { useMenu, type MenuItem } from '../contextMenu';
import { useDialog } from '../dialog';
import type { MachineState } from '../lib/machine';
import { MachineDiffPage } from '../components/settings/MachineDiff';
import { t } from '../i18n';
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
    const grid = host.querySelector<HTMLElement>('[role=grid]')!;
    expect([...grid.querySelectorAll('[role=columnheader]')].map((h) => h.textContent || h.getAttribute('aria-label'))).toEqual([
      t('settings.diff.setting'),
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
    expect(give.getAttribute('aria-label')).toBe(t('settings.diff.applyTo', { value: '8' }));
    expect(give.getAttribute('aria-haspopup')).toBe('listbox');
    await act(async () => give.click());
    expect(document.querySelector('[role=listbox]')?.textContent).toContain('nus-ws-0');
    await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

    // One value back to the user's.
    await act(async () => follow.click());
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/settings?key=chat.maxLive&machine=b' });

    // A whole machine, from the bar's menu, after saying how many go.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="reset"]')!.click());
    const entries = useMenu.getState().menu!.entries as MenuItem[];
    expect(entries.map((e) => e.label)).toEqual([
      t('settings.diff.resetMachine', { machine: 'nus-ws-0' }),
      t('settings.diff.resetMachine', { machine: 'nus-ws-1' }),
    ]);
    await act(async () => {
      useMenu.setState({ menu: undefined });
      entries[0]!.run!();
    });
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
    expect(host.querySelector('[role=grid]')).toBeNull();
    expect(host.querySelector('.empty-note')).not.toBeNull();
  });

  it('opens a row’s setting, and in view only says why a value cannot be changed', async () => {
    const opened: unknown[] = [];
    const open = useStore.getState().openSettings;
    useStore.setState({ openSettings: (v: unknown) => void opened.push(v) } as never);
    try {
      await act(async () => root.render(createElement(MachineDiffPage, { viewOnly: true })));
      const row = host.querySelector<HTMLElement>('[role=row][data-sel-id="chat.maxLive"]')!;
      await act(async () => row.click());
      expect(opened).toEqual([{ page: 'chat', row: 'chat.maxLive' }]);
      // No way back to the user's value, and the value says why it cannot be given on.
      expect(row.querySelector('[data-follow-user]')).toBeNull();
      expect(row.querySelector('[data-apply-to-others]')?.getAttribute('aria-disabled')).toBe('true');
      expect(host.querySelector('[data-action="reset"]')?.getAttribute('aria-disabled')).toBe('true');
      // The row's menu: the setting, and following the user's value, unavailable with its reason.
      await act(
        async () => void row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
      );
      const entries = useMenu.getState().menu!.entries as MenuItem[];
      expect(entries[0]!.label).toBe(t('settings.diff.showSetting'));
      const follow = entries.find((e) => typeof e === 'object' && e.label === t('settings.followUser'))!;
      expect(follow.disabledReason).toBe('viewOnly');
      await act(async () => useMenu.setState({ menu: undefined }));
    } finally {
      await act(async () => useStore.setState({ openSettings: open } as never));
    }
  });
});
