// @vitest-environment jsdom
// Settings › Paired Hubs (plugins/remoteaccess/ui/HubsPage.tsx): the kit's List of
// this computer's hub and the paired ones, each row with its connection,
// its background notifications and its one next step (switch to it, or
// connect again); Remove, the address and the rest are in the row's menu,
// and Refresh in the empty
// space's.
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import { useDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { useStore } from '../../../../renderer/src/state/store';
import { installHubShell } from '@test/desktop';
import type { HubListSnapshot, PairedHubSummary } from '@workspace/desktop-contract';
import { HubsPage } from '../HubsPage';

const ui = withTestRoot();
let uninstall: (() => void) | undefined;

afterEach(async () => {
  act(() => closeMenu(false));
  await ui.unmount();
  uninstall?.();
  uninstall = undefined;
  vi.restoreAllMocks();
});

const hub = (id: string, extra: Partial<PairedHubSummary> = {}): PairedHubSummary => ({
  id,
  name: id === 'lab' ? 'Lab Box' : 'Office',
  address: { kind: 'ssh', target: `dev@${id}` },
  pubkey: '11'.repeat(32),
  notifications: true,
  build: '2.0.0',
  apiVersion: 1,
  supportedAddress: true,
  state: 'connected',
  ...extra,
});

/** A desktop shell with paired hubs, recording what was asked of it. */
function shellWith(snapshot: HubListSnapshot) {
  const asked: string[] = [];
  uninstall = installHubShell(snapshot, {
    remove: async (id) => (asked.push(`remove ${id}`), true),
    switchWindowHub: async (id) => (asked.push(`switch ${id}`), true),
    reconnect: async (id) => (asked.push(`reconnect ${id}`), true),
    setNotifications: async ({ hubId, enabled }) => (asked.push(`notify ${hubId} ${enabled}`), true),
  }).uninstall;
  return asked;
}

const rowOf = (id: string) =>
  [...ui.host.querySelectorAll<HTMLElement>('[role="row"][data-sel-id]')].find((r) => r.getAttribute('data-sel-id') === id) ?? null;
const menuOn = async (el: Element) => {
  await act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  return useMenu.getState().menu!.entries.filter(isItem);
};
const render = async () => {
  await ui.renderAsync(createElement(HubsPage));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};

describe('Settings › Paired Hubs', () => {
  it('keeps a readable address available to copy while the catalog is incomplete', async () => {
    shellWith({ activeHubId: 'local', devicePubkey: '', catalogError: true, hubs: [hub('lab', { state: 'disconnected' })] });
    await render();
    expect(ui.host.textContent).toContain('hubs.json');
    expect(ui.host.textContent).not.toContain('Update desktop app');
    const row = rowOf('lab')!;
    expect(row.textContent).toContain('dev@lab');
    expect(row.querySelector('[data-action="next"],[role="switch"]')).toBeNull();
    expect((await menuOn(row)).map((e) => e.label)).toEqual(['Copy Address']);
  });

  it('lists this computer and the paired hubs, each with its next step on the row and the rest in its menu', async () => {
    const asked = shellWith({
      activeHubId: 'local',
      devicePubkey: '',
      hubs: [hub('lab'), hub('office', { state: 'disconnected', notifications: false })],
    });
    await render();
    expect([...ui.host.querySelectorAll('[role="row"][data-sel-id]')].map((r) => r.getAttribute('data-sel-id'))).toEqual([
      'local',
      'lab',
      'office',
    ]);
    // The hub shown is the current row; it has no next step.
    expect(rowOf('local')?.getAttribute('aria-current')).toBe('true');
    expect(rowOf('local')?.querySelector('[data-action="next"]')).toBeNull();
    // A connected hub offers to switch to it, a disconnected one to connect again; Remove is not on the row.
    expect(rowOf('lab')?.querySelector('[data-action="next"]')?.textContent).toBe('Switch to It');
    expect(rowOf('office')?.querySelector('[data-action="next"]')?.textContent).toBe('Retry');
    expect(rowOf('lab')?.textContent).not.toContain('Remove');
    await act(async () => rowOf('office')!.querySelector<HTMLButtonElement>('[data-action="next"]')!.click());
    expect(asked).toEqual(['reconnect office']);

    const items = await menuOn(rowOf('lab')!);
    expect(items.map((e) => e.label)).toEqual(['Switch to It', 'Turn Background Notifications Off', 'Copy Address', 'Remove']);
    await act(async () => items.at(-1)!.run!());
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: 'Remove Lab Box?' });
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await vi.waitFor(() => expect(asked).toContain('remove lab'));
    const blank = await menuOn(ui.host.querySelector('[data-collection-rows]')!);
    expect(blank.map((e) => e.label)).toEqual(['Refresh']);
  });

  it('aborts removal on cancel and surfaces an error toast when the shell refuses removal', async () => {
    const asked: string[] = [];
    uninstall = installHubShell(
      { activeHubId: 'local', devicePubkey: '', hubs: [hub('lab')] },
      {
        remove: async (id) => {
          asked.push(`remove ${id}`);
          return false;
        },
      },
    ).uninstall;
    useStore.setState({ toasts: [] });
    await render();

    const items = await menuOn(rowOf('lab')!);
    await act(async () => items.at(-1)!.run!());
    let ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: t('hubs.removeTitle', { hub: 'Lab Box' }) });
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(false);
    });
    expect(asked).toEqual([]);

    await act(async () => items.at(-1)!.run!());
    ask = useDialog.getState().current;
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await vi.waitFor(() => expect(asked).toEqual(['remove lab']));
    await vi.waitFor(() =>
      expect(useStore.getState().toasts.some((toast) => toast.msg === t('hubs.failed.remove', { hub: 'Lab Box' }))).toBe(true),
    );
  });
});
