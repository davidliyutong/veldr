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
import type { AccessAdminSnapshot, AccessUser } from '../accessApi';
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
