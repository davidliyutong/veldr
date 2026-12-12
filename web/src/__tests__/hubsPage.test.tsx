// @vitest-environment jsdom
// Settings › Paired Hubs (components/hubs/HubsPage.tsx): the kit's List of
// this computer's hub and the paired ones, each row with its connection,
// its background notifications and its one next step (switch to it, or
// connect again); Remove, the address and the rest are in the row's menu,
// whose disabled items say why (view only), and Refresh in the empty
// space's.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeMenu, isItem, useMenu } from '../contextMenu';
import { useDialog } from '../dialog';
import { createDesktopHost, setHostForTest } from '../host';
import type { DesktopShell, HubListSnapshot, PairedHubSummary } from '../host/contract';
import { HubsPage } from '../components/hubs/HubsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  act(() => closeMenu(false));
  await act(async () => root.unmount());
  host.remove();
  setHostForTest(undefined);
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
  const shell: Partial<DesktopShell> = {
    mode: 'local',
    hubs: {
      list: async () => snapshot,
      pairSsh: async () => ({ ok: false, error: 'ssh_failed' }),
      remove: async (id) => (asked.push(`remove ${id}`), true),
      switchWindowHub: async (id) => (asked.push(`switch ${id}`), true),
      reconnect: async (id) => (asked.push(`reconnect ${id}`), true),
      setNotifications: async ({ hubId, enabled }) => (asked.push(`notify ${hubId} ${enabled}`), true),
      onStatus: () => () => {},
      onPairProgress: () => () => {},
    } as DesktopShell['hubs'],
  };
  setHostForTest(createDesktopHost(shell));
  return asked;
}

const rowOf = (id: string) =>
  [...host.querySelectorAll<HTMLElement>('[role="row"][data-sel-id]')].find((r) => r.getAttribute('data-sel-id') === id) ?? null;
const menuOn = async (el: Element) => {
  await act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  return useMenu.getState().menu!.entries.filter(isItem);
};
const render = async (viewOnly = false) => {
  await act(async () => root.render(createElement(HubsPage, { viewOnly, visit: 0, section: () => null })));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};

describe('Settings › Paired Hubs', () => {
  it('lists this computer and the paired hubs, each with its next step on the row and the rest in its menu', async () => {
    const asked = shellWith({
      activeHubId: 'local',
      devicePubkey: '',
      hubs: [hub('lab'), hub('office', { state: 'disconnected', notifications: false })],
    });
    await render();
    expect([...host.querySelectorAll('[role="row"][data-sel-id]')].map((r) => r.getAttribute('data-sel-id'))).toEqual([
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
    // Removing asks first: pairing again needs an administrator.
    await act(async () => items.at(-1)!.run!());
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: 'Remove Lab Box?' });
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await vi.waitFor(() => expect(asked).toContain('remove lab'));
  });

  it('says why a view-only page cannot remove a hub or change its notifications, and refreshes from the empty space', async () => {
    shellWith({ activeHubId: 'local', devicePubkey: '', hubs: [hub('lab')] });
    await render(true);
    const items = await menuOn(rowOf('lab')!);
    const remove = items.find((e) => e.label === 'Remove')!;
    expect(remove.disabled).toBe(true);
    expect(remove.disabledReason).toBe('viewOnly');
    expect(items.find((e) => e.label === 'Copy Address')?.disabled).toBeFalsy();
    act(() => closeMenu(false));
    expect(rowOf('lab')?.querySelector('[role="switch"]')?.getAttribute('aria-disabled')).toBe('true');

    const blank = await menuOn(host.querySelector('[data-collection-rows]')!);
    expect(blank.map((e) => e.label)).toEqual(['Refresh']);
  });
});
