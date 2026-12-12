// The portal's two layouts (docs/features/52-ui-components.md#the-cloud-portal):
// a wide window gets the desktop app's settings page, a narrow one the
// phone's; the layout follows the width, and both offer the same commands.
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { CloudDevice, User } from '../api/index.ts';
import {
  ADMIN_USER,
  BASE_INFO,
  NORMAL_USER,
  PHONE,
  TEST_NOW,
  byText,
  click,
  commands,
  confirmDialog,
  dialog,
  installFetchMock,
  mountPortal,
  openRowCommands,
  pressEscape,
  row,
  runCommand,
  setInputValue,
  setViewport,
  until,
  type MountedPortal,
} from './testUtils.tsx';

let mounted: MountedPortal | null = null;
let restoreFetch: (() => void) | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  restoreFetch?.();
  restoreFetch = null;
});

const IPHONE: CloudDevice = {
  id: 'dev_phone',
  name: 'iPhone 16 Pro',
  deviceClass: 'mobile',
  pubkey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  revokedAt: null,
  lastSeenAt: TEST_NOW - 5_000,
  createdAt: TEST_NOW - 86_400_000,
};
const LAPTOP: CloudDevice = {
  id: 'dev_laptop',
  name: 'Old Laptop',
  deviceClass: 'desktop',
  pubkey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  revokedAt: TEST_NOW - 86_400_000,
  lastSeenAt: TEST_NOW - 86_400_000 * 30,
  createdAt: TEST_NOW - 86_400_000 * 60,
};

/** A Cloud with an admin signed in, two devices and two users. */
function installCloud() {
  let devices = [IPHONE, LAPTOP];
  const users: User[] = [ADMIN_USER, NORMAL_USER];
  const mock = installFetchMock(({ method, path }) => {
    if (method === 'GET' && path === '/api/info') return { json: BASE_INFO };
    if (method === 'GET' && path === '/api/auth/me') return { json: { user: ADMIN_USER, mfa_pending: false } };
    if (method === 'GET' && path === '/v1/devices') return { json: { devices } };
    if (method === 'POST' && path === '/v1/devices/dev_phone/revoke') {
      devices = devices.map((d) => (d.id === 'dev_phone' ? { ...d, revokedAt: TEST_NOW } : d));
      return { json: { ok: true } };
    }
    if (method === 'GET' && path === '/v1/hubs') return { json: { hubs: [] } };
    if (method === 'GET' && path === '/api/admin/users') return { json: { users, total: users.length } };
    return { status: 404, json: { error: 'not_found', message: 'not found' } };
  });
  restoreFetch = mock.restore;
  return mock;
}

const rowNames = () =>
  Array.from(mounted!.container.querySelectorAll('[role="row"][data-sel-id]')).map(
    (r) => r.querySelector('[role="gridcell"]')?.textContent,
  );

/** The commands each row offers, as its menu (wide) or sheet (narrow) lists them. */
async function commandsOf(names: readonly string[]) {
  const out: Record<string, [string, boolean][]> = {};
  for (const name of names) {
    await openRowCommands(name);
    out[name] = commands().map((c) => [c.label, c.disabled]);
    await pressEscape();
    expect(commands()).toEqual([]);
  }
  return out;
}

describe('the wide layout: the desktop app’s settings page', () => {
  it('draws grouped navigation, sortable tables, row menus and centered dialogs, and / reaches the filter', async () => {
    installCloud();
    mounted = await mountPortal('/settings/devices');
    await until(() => row('iPhone 16 Pro') !== undefined);
    expect(document.documentElement.dataset.layout).toBe('wide');

    // The navigation at the left, in groups, the place shown marked.
    const nav = mounted.container.querySelector('nav')!;
    expect(Array.from(nav.querySelectorAll('[role="group"]')).map((g) => g.querySelector('.portal-nav-heading')?.textContent)).toEqual([
      'Account',
      'Administration',
    ]);
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe('Devices');
    expect(mounted.container.querySelector('.portal-appbar')).toBeNull();

    // A table whose headers sort it; the newest seen first.
    expect(mounted.container.querySelector('[role="grid"]')).not.toBeNull();
    expect(rowNames()[0]).toContain('iPhone 16 Pro');
    await click(mounted.container.querySelector<HTMLElement>('[data-sort-column="name"]')!);
    expect(mounted.container.querySelector('[role="columnheader"][aria-sort="ascending"]')?.textContent).toBe('Device');
    expect(rowNames()[0]).toContain('iPhone 16 Pro');
    await click(mounted.container.querySelector<HTMLElement>('[data-sort-column="name"]')!);
    expect(rowNames()[0]).toContain('Old Laptop');

    // A state is a dot and its name; the row's main command shows on it.
    expect(row('Old Laptop')!.querySelector('[data-status="off"]')?.textContent).toBe('Revoked');
    expect(row('iPhone 16 Pro')!.querySelector('[data-primary="revoke"]')?.textContent).toBe('Revoke');
    expect(row('Old Laptop')!.querySelector('[data-primary]')).toBeNull();

    // A right click opens the row's menu; a command that cannot act says why.
    await act(async () => {
      row('Old Laptop')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    });
    expect(commands().map((c) => [c.label, c.disabled])).toEqual([
      ['Copy public key', false],
      ['Revoke…', true],
    ]);
    await pressEscape();

    // "/" puts the keyboard in the filter (not while a menu is open).
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    });
    const filter = mounted.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(document.activeElement).toBe(filter);
    expect(filter.getAttribute('aria-keyshortcuts')).toBe('/');
    await setInputValue(filter, 'laptop');
    expect(rowNames()).toEqual([expect.stringContaining('Old Laptop')]);
    await setInputValue(filter, '');

    // The row's own Revoke asks in a dialog, the keyboard on Cancel.
    await click(row('iPhone 16 Pro')!.querySelector<HTMLElement>('[data-primary="revoke"]')!);
    await until(() => dialog() !== null && document.activeElement?.textContent === 'Cancel');
    expect(dialog()!.textContent).toContain('Revoke iPhone 16 Pro?');
    await confirmDialog();
    await until(() => row('iPhone 16 Pro')?.textContent?.includes('Revoked') === true);
  });

  it('takes the first place for the home, the navigation being always at hand', async () => {
    installCloud();
    mounted = await mountPortal('/');
    await until(() => mounted!.container.querySelector('h1')?.textContent === 'Profile');
    expect(mounted.container.querySelector('[data-page="home"]')).toBeNull();
  });
});

describe('the narrow layout: the phone’s', () => {
  it('enters the places level by level from the home list, rows of two lines whose sheet has their commands', async () => {
    setViewport(PHONE);
    installCloud();
    mounted = await mountPortal('/');
    await until(() => mounted!.container.querySelector('[data-page="home"]') !== null);
    expect(document.documentElement.dataset.layout).toBe('narrow');
    expect(mounted.container.querySelector('nav')).toBeNull();

    // The home list: the groups of the navigation, then the preferences.
    const home = mounted.container.querySelector('[data-page="home"]')!;
    expect(Array.from(home.querySelectorAll('.portal-group-title')).map((h) => h.textContent)).toEqual([
      'Account',
      'Administration',
      'Preferences',
    ]);
    const place = (path: string) => home.querySelector<HTMLElement>(`[data-place="${path}"]`)!;
    expect(place('/settings/devices').querySelector('.ui-row-meta')?.textContent).toBe('Desktop apps and phones paired with the account');
    expect(place('/settings/security').querySelector('.ui-row-meta')?.textContent).toBe('Off');
    expect(place('/settings/profile').querySelector('.ui-row-meta')?.textContent).toBe('Admin User · admin@example.test');

    // A place is entered with a bar on top: back, its title.
    await click(place('/settings/devices').querySelector<HTMLElement>('.ui-row-main')!);
    await until(() => row('iPhone 16 Pro') !== undefined);
    expect(mounted.container.querySelector('.portal-appbar h1')?.textContent).toBe('Devices');
    expect(mounted.container.querySelector('[role="grid"]')).toBeNull();
    expect(row('iPhone 16 Pro')!.querySelector('.ui-row-meta')?.textContent).toBe('Active · Mobile · 5 seconds ago');
    expect(row('iPhone 16 Pro')!.querySelector('[data-status="ready"]')).not.toBeNull();

    // Its "⋯" opens the sheet of its commands, titled with its name.
    await openRowCommands('iPhone 16 Pro');
    expect(document.querySelector('.ui-sheet-title')?.textContent).toBe('iPhone 16 Pro');
    expect(commands().map((c) => [c.label, c.disabled])).toEqual([
      ['Copy public key', false],
      ['Revoke…', false],
    ]);
    // A command that asks closes the sheet and asks in a dialog.
    await runCommand('Revoke…');
    await until(() => dialog() !== null);
    expect(document.querySelector('.ui-sheet')).toBeNull();
    await confirmDialog();
    await until(() => row('iPhone 16 Pro')?.querySelector('.ui-row-meta')?.textContent?.startsWith('Revoked') === true);

    // A right click or a long press (the browser's context menu) opens the
    // sheet too; one that cannot act says why on its line.
    await act(async () => {
      row('Old Laptop')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(byText('.ui-sheet [data-action="revoke"]', 'This device is revoked already.')).toBeDefined();

    // Back to the home list.
    await pressEscape();
    expect(document.querySelector('.ui-sheet')).toBeNull();
    await click(mounted.container.querySelector<HTMLElement>('[data-back]')!);
    await until(() => mounted!.container.querySelector('[data-page="home"]') !== null);
  });

  it('keeps the theme and the language of this browser on the home list', async () => {
    setViewport(PHONE);
    installCloud();
    mounted = await mountPortal('/');
    await until(() => mounted!.container.querySelector('[data-page="home"]') !== null);
    expect(document.documentElement.dataset.theme).toBe('dark');
    await click(mounted.container.querySelector<HTMLElement>('[role="radio"][data-value="light"]')!);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem(Object.keys(localStorage).find((k) => k.endsWith('.theme'))!)).toBe('light');
    await click(mounted.container.querySelector<HTMLElement>('[role="radio"][data-value="system"]')!);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(Object.keys(localStorage).some((k) => k.endsWith('.theme'))).toBe(false);
    // The language: the tests choose English (mountPortal).
    expect(mounted.container.querySelector('button[aria-label="Language"]')?.textContent).toBe('English');
  });
});

describe('both layouts', () => {
  it('offer the same commands for the same rows: the wide menu and the narrow sheet', async () => {
    installCloud();
    mounted = await mountPortal('/settings/devices');
    await until(() => row('iPhone 16 Pro') !== undefined);
    const wideDevices = await commandsOf(['iPhone 16 Pro', 'Old Laptop']);
    mounted.unmount();
    mounted = await mountPortal('/admin/users');
    await until(() => row('alice@example.test') !== undefined);
    const wideUsers = await commandsOf(['admin@example.test', 'alice@example.test']);
    mounted.unmount();

    setViewport(PHONE);
    mounted = await mountPortal('/settings/devices');
    await until(() => row('iPhone 16 Pro') !== undefined);
    expect(await commandsOf(['iPhone 16 Pro', 'Old Laptop'])).toEqual(wideDevices);
    mounted.unmount();
    mounted = await mountPortal('/admin/users');
    await until(() => row('alice@example.test') !== undefined);
    expect(await commandsOf(['admin@example.test', 'alice@example.test'])).toEqual(wideUsers);
    expect(wideUsers['admin@example.test']!.every(([, disabled]) => disabled)).toBe(true);
    expect(wideUsers['alice@example.test']!.map(([label]) => label)).toEqual(['Make admin', 'Disable…', 'Reset 2FA…', 'Delete…']);
  });

  it('change with the window’s width, on the page shown', async () => {
    installCloud();
    mounted = await mountPortal('/settings/devices');
    await until(() => mounted!.container.querySelector('[data-rows="wide"]') !== null);
    await act(async () => setViewport({ width: 700 }));
    await until(() => mounted!.container.querySelector('[data-rows="narrow"]') !== null);
    expect(document.documentElement.dataset.layout).toBe('narrow');
    expect(mounted.container.querySelector('.portal-appbar h1')?.textContent).toBe('Devices');
    await act(async () => setViewport({ width: 1024 }));
    await until(() => mounted!.container.querySelector('[data-rows="wide"]') !== null);
    expect(document.documentElement.dataset.layout).toBe('wide');
  });

  it('open the account’s old tab links on their own pages', async () => {
    installCloud();
    mounted = await mountPortal('/settings?tab=devices');
    await until(() => row('iPhone 16 Pro') !== undefined);
    expect(mounted.container.querySelector('h1')?.textContent).toBe('Devices');
  });
});
