// @vitest-environment jsdom
// Settings › Remote Access › Users & Access and Devices (components/remote):
// pickers and tables name users as people know them (the id beside), every
// table filters and sorts by its columns (aria-sort), and tags are typed as
// chips (TagChips.tsx) that a grant joins into its selector.
import { act, createElement, type FormEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../lib/conn', () => ({ conn: connMock }));

import { resetAccessForTests } from '../access';
import type { AccessAdminSnapshot, AccessUser, PendingPairRequest } from '../accessApi';
import { useDialog } from '../dialog';
import { isMac } from '../keys';
import { PairingTab } from '../components/remote/PairingTab';
import type { PairCodesSnapshot, PairCodeView } from '../components/remote/remoteApi';
import type { PairedDevicesSnapshot } from '../components/hubs/devicesApi';
import { DevicesTab } from '../components/remote/DevicesTab';
import { filterAndSort } from '../components/remote/table';
import { splitTags, TagChips, useChips } from '../components/remote/TagChips';
import { AccessTab, UsersAccess } from '../components/remote/UsersAccess';
import { useStore } from '../state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  resetAccessForTests();
  useStore.setState({ viewOnly: false, machines: {}, order: [] });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.querySelectorAll('.picker').forEach((p) => p.remove());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const qa = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)];
const type = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const key = async (el: HTMLElement, k: string) => {
  let prevented = false;
  await act(async () => {
    const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    prevented = ev.defaultPrevented;
  });
  return prevented;
};

const user = (id: string, name: string, extra: Partial<AccessUser> = {}): AccessUser => ({
  id,
  name,
  defaultLevel: null,
  disabled: false,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const snapshot = (o: Partial<AccessAdminSnapshot> = {}): AccessAdminSnapshot => ({
  rev: 1,
  readOnly: false,
  users: [
    user('alice', 'Alice Chen', { defaultLevel: 'operate' }),
    user('bob', 'Bob Ma', { defaultLevel: 'view' }),
    user('carol', '', { defaultLevel: 'admin', disabled: true }),
  ],
  grants: [
    { subject: '*', tag: '*', level: 'view' },
    { subject: 'alice', tag: 'gpu,prod', level: 'admin' },
  ],
  resourceTags: [],
  pendingPairRequests: [],
  limits: { maxPendingPairRequests: 16, pairRequestTtlMs: 86_400_000 },
  ...o,
});

async function renderAccess(tab: AccessTab, snap = snapshot(), onChanged = () => {}) {
  await act(async () => root.render(createElement(UsersAccess, { snapshot: snap, tab, onTab: () => {}, onError: () => {}, onChanged })));
}

const rowIds = (attr: string) => qa(`[${attr}]`).map((r) => r.getAttribute(attr));

describe('Users & Access: names', () => {
  it('lists every user and the users by display name in the subject picker, with the id beside', async () => {
    await renderAccess(AccessTab.Grants);
    // The form starts at every user.
    expect(q('[data-field="subject"] .picker-button')?.textContent).toContain('Every user');
    await act(async () => q<HTMLButtonElement>('[data-field="subject"] .picker-button')!.click());
    const options = [...document.querySelectorAll<HTMLElement>('.picker [role=option]')];
    expect(options.map((o) => o.querySelector('.picker-label')?.textContent)).toEqual(['Every user', 'Alice Chen', 'Bob Ma', 'carol']);
    expect(options[1]!.querySelector('.picker-description')?.textContent).toBe('alice');
    // A user without a display name has no id repeated beside it.
    expect(options[3]!.querySelector('.picker-description')).toBeNull();
    // The grants name their subjects too, every user as such, and show a selector's tags apart.
    expect(q('[data-grant-row="alice:gpu,prod"] .access-who-name')?.textContent).toBe('Alice Chen');
    expect(q('[data-grant-row="*:*"] .access-who-name')?.textContent).toBe('Every user');
    expect(qa('[data-grant-row="alice:gpu,prod"] .access-badge.tag').map((b) => b.textContent)).toEqual(['gpu', 'prod']);
  });

  it('names machines in the resource picker and a device’s user in the devices list', async () => {
    useStore.getState().setMachines([{ id: 'gpu-1', label: 'GPU Box', kind: 'ssh', status: 'ready', enabled: true, updated_at: 0 }]);
    await renderAccess(AccessTab.Tags);
    expect(q('[data-field="resource"] .picker-button')?.textContent).toContain('GPU Box');
    expect(q('[data-resource-tag-row="machine:gpu-1"] .access-who-name')?.textContent).toBe('GPU Box');

    const devices: PairedDevicesSnapshot = {
      hubId: 'hub',
      pubkey: 'pk',
      rev: 1,
      readOnly: false,
      maxDevices: 8,
      online: [],
      devices: [{ id: 'd1', name: 'Phone', user: 'alice', deviceClass: 'mobile', pubkey: 'pk1', createdAt: 1, lastSeen: 2 }],
    };
    await act(async () => root.render(createElement(DevicesTab, { devices, users: snapshot().users, onChanged: () => {} })));
    expect(q('[data-device-id="d1"] .access-who-name')?.textContent).toBe('Alice Chen');
    // Its user shows on the Users tab, found and selected.
    await act(async () => q<HTMLButtonElement>('[data-device-id="d1"] button.access-who-name')!.click());
    expect(useStore.getState().settingsTab?.view).toEqual({ page: 'remote', row: 'access/users' });
    await renderAccess(AccessTab.Users);
    expect(q<HTMLInputElement>('[data-table="users"] input, .access-filter input')?.value ?? '').toBe('alice');
    expect(q('[data-user-row="alice"]')?.getAttribute('aria-selected')).toBe('true');
    // The filter is the page's (session storage): the next tests start without it.
    sessionStorage.clear();
  });
});

describe('Users & Access: filter and sort', () => {
  it('filters the users by name, id or level and sorts them by a column', async () => {
    await renderAccess(AccessTab.Users);
    // By name at first, ascending.
    expect(q('[data-table="users"] th[data-sort="name"]')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowIds('data-user-row')).toEqual(['alice', 'bob', 'carol']);

    const filter = q<HTMLInputElement>('.access-filter input')!;
    await type(filter, 'ali');
    expect(rowIds('data-user-row')).toEqual(['alice']);
    await type(filter, 'admin');
    expect(rowIds('data-user-row')).toEqual(['carol']);
    await type(filter, 'nobody');
    expect(rowIds('data-user-row')).toEqual([]);
    expect(host.textContent).toContain('Nothing matches “nobody”.');
    // Escape clears it.
    await key(filter, 'Escape');
    expect(rowIds('data-user-row')).toEqual(['alice', 'bob', 'carol']);

    // The same header again turns the order round; another sorts by its column.
    await act(async () => q<HTMLButtonElement>('th[data-sort="name"] button')!.click());
    expect(q('th[data-sort="name"]')?.getAttribute('aria-sort')).toBe('descending');
    expect(rowIds('data-user-row')).toEqual(['carol', 'bob', 'alice']);
    await act(async () => q<HTMLButtonElement>('th[data-sort="level"] button')!.click());
    expect(q('th[data-sort="level"]')?.getAttribute('aria-sort')).toBe('ascending');
    expect(q('th[data-sort="name"]')?.getAttribute('aria-sort')).toBe('none');
    expect(rowIds('data-user-row')).toEqual(['bob', 'alice', 'carol']);
  });

  it('sorts grants with every user first and filters them by the subject’s name', async () => {
    await renderAccess(AccessTab.Grants);
    expect(rowIds('data-grant-row')).toEqual(['*:*', 'alice:gpu,prod']);
    await type(q<HTMLInputElement>('.access-filter input')!, 'chen');
    expect(rowIds('data-grant-row')).toEqual(['alice:gpu,prod']);
  });

  it('keeps ties in their order and compares numbers as numbers', () => {
    const rows = [
      { n: 'b', v: 10 },
      { n: 'a', v: 9 },
      { n: 'c', v: 10 },
    ];
    const sorted = filterAndSort(rows, '', (r) => r.n, { key: 'v', dir: 'asc' }, { v: (r) => r.v });
    expect(sorted.map((r) => r.n)).toEqual(['a', 'b', 'c']);
    const desc = filterAndSort(rows, '', (r) => r.n, { key: 'v', dir: 'desc' }, { v: (r) => r.v });
    expect(desc.map((r) => r.n)).toEqual(['b', 'c', 'a']);
  });
});

describe('Users & Access: tags as chips', () => {
  function Chips({ onSubmit }: { onSubmit(tags: string[]): void }) {
    const chips = useChips(['gpu']);
    return createElement(
      'form',
      {
        onSubmit: (e: FormEvent) => {
          e.preventDefault();
          onSubmit(chips.all());
        },
      },
      createElement(TagChips, { id: 'chips', chips, label: 'Tags' }),
    );
  }

  const chipTexts = () => qa('[data-chip]').map((c) => c.getAttribute('data-chip'));

  it('adds a chip on Enter, a comma or a space, removes the last with Backspace and one with its ×', async () => {
    const submitted = vi.fn();
    await act(async () => root.render(createElement(Chips, { onSubmit: submitted })));
    const input = q<HTMLInputElement>('#chips')!;
    expect(chipTexts()).toEqual(['gpu']);

    await type(input, 'prod');
    expect(await key(input, 'Enter')).toBe(true);
    expect(chipTexts()).toEqual(['gpu', 'prod']);
    expect(input.value).toBe('');

    // A pasted list: what a separator ends becomes chips, the rest is still typed; no repeats.
    await type(input, 'a, b gpu c');
    expect(chipTexts()).toEqual(['gpu', 'prod', 'a', 'b']);
    expect(input.value).toBe('c');

    // Submitting takes what is typed as one more.
    await act(async () => q('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(submitted).toHaveBeenLastCalledWith(['gpu', 'prod', 'a', 'b', 'c']);

    await type(input, '');
    expect(await key(input, 'Backspace')).toBe(true);
    expect(chipTexts()).toEqual(['gpu', 'prod', 'a']);

    const remove = q<HTMLButtonElement>('[data-chip="prod"] button')!;
    expect(remove.getAttribute('aria-label')).toBe('Remove prod');
    await act(async () => remove.click());
    expect(chipTexts()).toEqual(['gpu', 'a']);

    // Enter with nothing typed is the form's (not prevented).
    expect(await key(input, 'Enter')).toBe(false);
  });

  it('splits text into tags without repeats', () => {
    expect(splitTags(' gpu,prod  gpu ,, x ')).toEqual(['gpu', 'prod', 'x']);
  });

  it('saves a grant of no tags as every resource and one of several as their conjunction', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ rev: 2 }), { status: 200 });
      }),
    );
    const onChanged = vi.fn();
    await renderAccess(AccessTab.Grants, snapshot(), onChanged);
    const submit = () => act(async () => q('.access-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await submit();
    await vi.waitFor(() => expect(bodies).toEqual([{ subject: '*', tag: '*', level: 'view' }]));

    await type(q<HTMLInputElement>('#access-grant-tag')!, 'gpu prod');
    await submit();
    await vi.waitFor(() => expect(bodies[1]).toEqual({ subject: '*', tag: 'gpu,prod', level: 'view' }));
    // Saved: the chips start over.
    await vi.waitFor(() => expect(qa('[data-chip]')).toHaveLength(0));
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
});

describe('Users & Access: a user’s row', () => {
  it('renames a user in place (double-click or its menu), whose menu also copies the id and shows the grants', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return new Response(JSON.stringify({ rev: 2, user: user('bob', 'Robert Ma') }), { status: 200 });
      }),
    );
    const onChanged = vi.fn();
    const onTab = vi.fn();
    await act(async () =>
      root.render(createElement(UsersAccess, { snapshot: snapshot(), tab: AccessTab.Users, onTab, onError: () => {}, onChanged })),
    );
    await act(async () => {
      q('[data-user-row="bob"] .access-who-name')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    const field = q<HTMLInputElement>('[data-user-row="bob"] input')!;
    expect(field.value).toBe('Bob Ma');
    await type(field, 'Robert Ma');
    await key(field, 'Enter');
    await vi.waitFor(() => expect(calls).toEqual([{ url: '/api/access/users/bob', method: 'PATCH', body: { name: 'Robert Ma' } }]));
    expect(onChanged).toHaveBeenCalled();

    const { closeMenu, isItem, useMenu } = await import('../contextMenu');
    await act(async () => {
      q('[data-user-row="alice"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const items = useMenu.getState().menu!.entries.filter(isItem);
    expect(items.map((e) => e.label)).toEqual(['Rename…', 'Copy User ID', 'Show Devices', 'Show Grants', 'Disable', 'Delete user']);
    await act(async () => items[3]!.run!());
    expect(onTab).toHaveBeenCalledWith(AccessTab.Grants);
    act(() => closeMenu(false));
  });
});

describe('Remote Access: rows selected together', () => {
  // The tables' sort and filter are kept (table.tsx useTableView): each test starts afresh.
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  const mod = isMac ? { metaKey: true } : { ctrlKey: true };
  const click = (el: Element, init: MouseEventInit = {}) =>
    act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })));
  const picked = (attr: string) => qa(`[${attr}][aria-selected="true"]`).map((r) => r.getAttribute(attr));
  const menu = async (el: Element) => {
    const { isItem, useMenu } = await import('../contextMenu');
    await act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    return useMenu.getState().menu!.entries.filter(isItem);
  };
  const answer = async (yes: boolean) => {
    const ask = useDialog.getState().current;
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(yes);
    });
    return ask;
  };
  /** The hub answering every change, and what it was asked. */
  const stubCalls = () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return new Response(JSON.stringify({ rev: 2 }), { status: 200 });
      }),
    );
    return calls;
  };

  it('selects users with clicks, counts what each action applies to, and deletes several after one question', async () => {
    const calls = stubCalls();
    const onChanged = vi.fn();
    await renderAccess(AccessTab.Users, snapshot(), onChanged);
    await click(q('[data-user-row="alice"] td')!);
    expect(picked('data-user-row')).toEqual(['alice']);
    // One alone shows no bar; Shift takes the rows between.
    expect(q('.access-selection')).toBeNull();
    await click(q('[data-user-row="carol"] td')!, { shiftKey: true });
    expect(picked('data-user-row')).toEqual(['alice', 'bob', 'carol']);
    const bar = q('.access-selection')!;
    expect([...bar.querySelectorAll('.ui-selection-actions button')].map((b) => b.textContent?.trim())).toEqual([
      'Disable 2 Users…',
      // One of them applies: no count.
      'Enable',
      'Delete 3 Users…',
    ]);
    // ⌘/Ctrl takes one out; a control in a row stays the row's.
    await click(q('[data-user-row="bob"] td')!, mod);
    expect(picked('data-user-row')).toEqual(['alice', 'carol']);
    await click(q('[data-user-row="bob"] [data-action="toggle-disabled"]')!);
    expect(picked('data-user-row')).toEqual(['alice', 'carol']);
    await answer(false);

    // A right click on one of them acts on both, counted.
    const items = await menu(q('[data-user-row="carol"]')!);
    expect(items.map((e) => e.label)).toEqual(['Disable', 'Enable', 'Copy 2 User IDs', 'Delete 2 Users…']);
    await act(async () => items.at(-1)!.run!());
    const ask = await answer(true);
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: 'Delete 2 users?' });
    expect(ask?.kind === 'confirm' && ask.message).toContain('Alice Chen, carol');
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/access/users/alice', '/api/access/users/carol']),
    );
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('leaves a key a row’s control takes to it (a picker opening on ↓)', async () => {
    await renderAccess(AccessTab.Users);
    await click(q('[data-user-row="alice"] td')!);
    const picker = q<HTMLButtonElement>('[data-user-row="alice"] .picker-button')!;
    await act(async () => picker.focus());
    await key(picker, 'ArrowDown');
    expect(picker.getAttribute('aria-expanded')).toBe('true');
    expect(picked('data-user-row')).toEqual(['alice']);
  });

  it('drops the rows a filter hides from the selection', async () => {
    await renderAccess(AccessTab.Users);
    await click(q('[data-user-row="alice"] td')!);
    await click(q('[data-user-row="bob"] td')!, { shiftKey: true });
    expect(picked('data-user-row')).toEqual(['alice', 'bob']);
    await type(q<HTMLInputElement>('.access-filter input')!, 'ali');
    expect(picked('data-user-row')).toEqual(['alice']);
    await type(q<HTMLInputElement>('.access-filter input')!, '');
    expect(picked('data-user-row')).toEqual(['alice']);
  });

  it('deletes several grants after one question naming what each subject loses', async () => {
    const calls = stubCalls();
    await renderAccess(AccessTab.Grants);
    const rows = qa('[data-grant-row]');
    await click(rows[0]!.querySelector('td')!);
    await click(rows[1]!.querySelector('td')!, { shiftKey: true });
    await act(async () => q<HTMLButtonElement>('.access-selection button.danger')!.click());
    const ask = await answer(true);
    expect(ask).toMatchObject({ title: 'Delete 2 grants?' });
    expect(ask?.kind === 'confirm' && ask.message).toContain('Alice Chen: Admin on gpu,prod');
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(2));
  });

  it('revokes several devices after one question naming them and their users; a device’s menu copies what names it', async () => {
    const calls = stubCalls();
    const onChanged = vi.fn();
    const devices: PairedDevicesSnapshot = {
      hubId: 'hub',
      pubkey: 'pk',
      rev: 1,
      readOnly: false,
      maxDevices: 8,
      online: [],
      devices: [
        { id: 'd1', name: 'Phone', user: 'alice', deviceClass: 'mobile', pubkey: 'pk1', createdAt: 1, lastSeen: 2 },
        { id: 'd2', name: 'Laptop', user: 'bob', deviceClass: 'desktop', pubkey: 'pk2', createdAt: 1, lastSeen: 3 },
      ],
    };
    await act(async () => root.render(createElement(DevicesTab, { devices, users: snapshot().users, onChanged })));
    expect((await menu(q('[data-device-id="d1"]')!)).map((e) => e.label)).toEqual([
      'Copy Name',
      'Copy Public Key',
      'Copy Device ID',
      'Revoke…',
    ]);
    await click(q('[data-device-id="d2"] td')!, mod);
    expect(picked('data-device-id')).toEqual(['d2', 'd1']);
    const items = await menu(q('[data-device-id="d2"]')!);
    expect(items.map((e) => e.label)).toEqual(['Copy 2 Public Keys', 'Revoke 2 Devices…']);
    await act(async () => items.at(-1)!.run!());
    const ask = await answer(true);
    expect(ask).toMatchObject({ danger: true, title: 'Revoke 2 devices?' });
    expect(ask?.kind === 'confirm' && ask.message).toContain('Laptop (Bob Ma), Phone (Alice Chen)');
    await vi.waitFor(() =>
      expect(calls.map((c) => `${c.method} ${c.url}`).sort()).toEqual(['DELETE /api/devices/d1', 'DELETE /api/devices/d2']),
    );
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('approves several pairing requests, each for its row’s user, and withdraws several codes, after one question each', async () => {
    const calls = stubCalls();
    const req = (id: string, deviceName: string): PendingPairRequest => ({
      id,
      pubkey: `${id}-key-0123456789abcdef`,
      deviceName,
      deviceClass: 'desktop',
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    });
    const code = (id: string, user: string): PairCodeView => ({
      id,
      user,
      deviceClass: 'mobile',
      issuedBy: 'admin',
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
      state: 'waiting',
    });
    const access = snapshot({ pendingPairRequests: [req('r1', 'Mac mini'), req('r2', 'Pixel')] });
    const codes: PairCodesSnapshot = { rev: 1, codes: [code('c1', 'alice'), code('c2', 'bob')], limits: { max: 8, ttlMs: 600_000 } };
    await act(async () =>
      root.render(
        createElement(PairingTab, {
          status: undefined,
          codes,
          access,
          onPair: () => {},
          onError: () => {},
          onChanged: () => {},
        }),
      ),
    );
    await click(q('[data-pair-request-row="r1"] td')!);
    await click(q('[data-pair-request-row="r2"] td')!, { shiftKey: true });
    const items = await menu(q('[data-pair-request-row="r2"]')!);
    expect(items.map((e) => e.label)).toEqual(['Approve 2 Devices…', 'Reject 2 Requests…', 'Copy 2 Public Keys']);
    await act(async () => items[0]!.run!());
    const ask = await answer(true);
    expect(ask).toMatchObject({ title: 'Approve 2 devices?' });
    // Each by its key, for the user its row chose (the first active one).
    expect(ask?.kind === 'confirm' && ask.message).toContain('for Alice Chen');
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.url.endsWith('/approve')).map((c) => [c.url, c.body])).toEqual([
        ['/api/access/pair-requests/r1/approve', { user: 'alice' }],
        ['/api/access/pair-requests/r2/approve', { user: 'alice' }],
      ]),
    );

    await click(q('[data-pair-code-row="c1"] td')!);
    await click(q('[data-pair-code-row="c2"] td')!, mod);
    await act(async () =>
      q<HTMLButtonElement>('[data-table="codes"]')!
        .parentElement!.querySelector<HTMLButtonElement>('.access-selection button.danger')!
        .click(),
    );
    const withdraw = await answer(true);
    expect(withdraw).toMatchObject({ danger: true, title: 'Withdraw 2 codes?' });
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'DELETE' && c.url.includes('/c'))).toHaveLength(2));
  });
});
