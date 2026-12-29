// @vitest-environment jsdom
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connMock = vi.hoisted(() => ({ setTheme: () => {}, api: () => Promise.resolve({}), retry: vi.fn(), stop: vi.fn() }));
vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: connMock }));

import type { PairingSnapshot, PendingPairRequest } from '../accessApi';
import { writePersistent } from '@workspace/ui/persistentState';
import { useDialog } from '@workspace/ui/dialogState';
import { isMac } from '@workspace/input/keys';
import { PairingTab } from '../PairingTab';
import type { PairCodesSnapshot, PairCodeView } from '../remoteApi';
import type { PairedDevicesSnapshot } from '../devicesApi';
import { DevicesTab } from '../DevicesTab';
import { filterAndSort } from '../table';
import { useStore } from '../../../../renderer/src/state/store';

const ui = withTestRoot();

beforeEach(() => {
  useStore.setState({ machines: {}, order: [] });
});

afterEach(async () => {
  await ui.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string) => ui.host.querySelector<T>(sel);
const qa = (sel: string) => [...ui.host.querySelectorAll<HTMLElement>(sel)];
/** A table's rows (the kit's Table under data-table), by their keys. */
const tableRows = (table: string) => qa(`[data-table="${table}"] [role="row"][data-sel-id]`);
const rowOf = (table: string, key: string) => tableRows(table).find((r) => r.getAttribute('data-sel-id') === key) ?? null;
/** A row's first cell: a click there is the row's. */
const cellOf = (table: string, key: string) => rowOf(table, key)!.querySelector<HTMLElement>('[role="gridcell"]')!;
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
  // Without a sort, the rows' own order.
  expect(filterAndSort(rows, '', (r) => r.n, null, { v: (r) => r.v }).map((r) => r.n)).toEqual(['b', 'a', 'c']);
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
  const picked = (table: string) =>
    tableRows(table)
      .filter((r) => r.getAttribute('aria-selected') === 'true')
      .map((r) => r.getAttribute('data-sel-id'));
  const bar = (table: string) => q(`[data-table="${table}"] .ui-selection-bar`);
  const barButtons = (table: string) => [...(bar(table)?.querySelectorAll<HTMLButtonElement>('.ui-selection-actions button') ?? [])];
  const labels = (items: Array<{ label: string }>) => items.map((e) => e.label);
  const menuOn = async (el: Element) => {
    const { isItem, useMenu } = await import('@workspace/ui/contextMenu');
    await act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    return useMenu.getState().menu!.entries.filter(isItem);
  };
  const closeMenu = async () => {
    const { closeMenu: close } = await import('@workspace/ui/contextMenu');
    act(() => close(false));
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

  it('revokes several devices after one question naming them; a device’s menu copies what names it', async () => {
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
    // A prototype key is not a column. Use the initial sort for both the rows and the question.
    writePersistent('remote.table.devices.sort', { key: '__proto__', dir: 'desc' });
    await ui.renderAsync(createElement(DevicesTab, { devices, onChanged }));
    expect(labels(await menuOn(rowOf('devices', 'd1')!))).toEqual(['Copy Name', 'Copy Public Key', 'Copy Device ID', 'Revoke…', 'Select']);
    await closeMenu();
    await click(cellOf('devices', 'd2'), mod);
    expect(picked('devices')).toEqual(['d2', 'd1']);
    const items = await menuOn(rowOf('devices', 'd2')!);
    expect(labels(items)).toEqual(['Copy 2 Public Keys', 'Revoke 2 Devices…', 'Select']);
    await act(async () => items[1]!.run!());
    const ask = await answer(true);
    expect(ask).toMatchObject({ danger: true, title: 'Revoke 2 devices?' });
    expect(ask?.kind === 'confirm' && ask.message).toContain('Laptop, Phone');
    await vi.waitFor(() =>
      expect(calls.map((c) => `${c.method} ${c.url}`).sort()).toEqual(['DELETE /api/devices/d1', 'DELETE /api/devices/d2']),
    );
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('approves several pairing requests, and withdraws several codes, after one question each', async () => {
    const calls = stubCalls();
    const req = (id: string, deviceName: string): PendingPairRequest => ({
      id,
      pubkey: `${id}-key-0123456789abcdef`,
      deviceName,
      deviceClass: 'desktop',
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    });
    const code = (id: string): PairCodeView => ({
      id,
      user: 'owner',
      deviceClass: 'mobile',
      issuedBy: 'owner',
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
      state: 'waiting',
    });
    const access: PairingSnapshot = {
      rev: 1,
      readOnly: false,
      limits: { maxPendingPairRequests: 16, pairRequestTtlMs: 86_400_000 },
      pendingPairRequests: [req('r1', 'Mac mini'), req('r2', 'Pixel')],
    };
    const codes: PairCodesSnapshot = { rev: 1, codes: [code('c1'), code('c2')], limits: { max: 8, ttlMs: 600_000 } };
    const onPair = vi.fn();
    await ui.renderAsync(
      createElement(PairingTab, {
        status: undefined,
        codes,
        access,
        onPair,
        onError: () => {},
        onChanged: () => {},
      }),
    );
    await click(cellOf('requests', 'r1'));
    await click(cellOf('requests', 'r2'), { shiftKey: true });
    const items = await menuOn(rowOf('requests', 'r2')!);
    expect(labels(items)).toEqual(['Approve 2 Devices…', 'Reject 2 Requests…', 'Copy 2 Public Keys', 'Select']);
    await act(async () => items[0]!.run!());
    const ask = await answer(true);
    expect(ask).toMatchObject({ title: 'Approve 2 devices?' });
    expect(ask?.kind === 'confirm' && ask.message).toContain('full control of the Hub');
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.url.endsWith('/approve')).map((c) => [c.url, c.body])).toEqual([
        ['/api/access/pair-requests/r1/approve', {}],
        ['/api/access/pair-requests/r2/approve', {}],
      ]),
    );

    // An open code is withdrawn from its menu or the bar; the empty space pairs a device.
    expect(labels(await menuOn(rowOf('codes', 'c1')!))).toEqual(['Withdraw', 'Select']);
    await closeMenu();
    const blank = await menuOn(q('[data-table="codes"] [data-collection-rows]')!);
    expect(labels(blank)).toEqual(['Pair a Device', 'Refresh']);
    await act(async () => blank[0]!.run!());
    expect(onPair).toHaveBeenCalled();
    await closeMenu();
    await click(cellOf('codes', 'c1'));
    await click(cellOf('codes', 'c2'), mod);
    await act(async () =>
      barButtons('codes')
        .find((b) => b.dataset.action === 'withdraw')!
        .click(),
    );
    const withdraw = await answer(true);
    expect(withdraw).toMatchObject({ danger: true, title: 'Withdraw 2 codes?' });
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'DELETE' && c.url.includes('/c'))).toHaveLength(2));
  });

  it('toasts device revocation and pairing request errors and still refreshes when tab unmounts mid-flight', async () => {
    useStore.setState({ toasts: [] });
    let finishRevoke!: (res: Response) => void;
    let finishApprove!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE' && String(url).startsWith('/api/devices/')) {
          return new Promise<Response>((resolve) => {
            finishRevoke = resolve;
          });
        }
        if (init?.method === 'POST' && String(url).endsWith('/approve')) {
          return new Promise<Response>((resolve) => {
            finishApprove = resolve;
          });
        }
        return Response.json({ rev: 2 });
      }),
    );

    const onChangedDevices = vi.fn();
    const devices: PairedDevicesSnapshot = {
      hubId: 'hub',
      pubkey: 'pk',
      rev: 1,
      readOnly: false,
      maxDevices: 8,
      online: [],
      devices: [{ id: 'd1', name: 'Phone', user: 'alice', deviceClass: 'mobile', pubkey: 'pk1', createdAt: 1, lastSeen: 2 }],
    };
    await ui.renderAsync(createElement(DevicesTab, { devices, onChanged: onChangedDevices }));
    const items = await menuOn(rowOf('devices', 'd1')!);
    const revokeItem = items.find((i) => i.label === 'Revoke…')!;
    await closeMenu();
    await act(async () => revokeItem.run!());
    await answer(true);
    // Unmount DevicesTab (sub-tab switch / Settings close) while DELETE is in flight.
    await ui.unmount();
    await act(async () => finishRevoke(Response.json({ error: 'failed' }, { status: 500 })));
    await vi.waitFor(() => expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error' }));

    // PairingTab request approve succeeds after unmount -> onChanged still fires.
    const onChangedPairing = vi.fn();
    const access: PairingSnapshot = {
      rev: 1,
      readOnly: false,
      limits: { maxPendingPairRequests: 16, pairRequestTtlMs: 86_400_000 },
      pendingPairRequests: [
        {
          id: 'r1',
          pubkey: 'r1-key-0123456789abcdef',
          deviceName: 'Mac mini',
          deviceClass: 'desktop',
          createdAt: 1,
          expiresAt: Date.now() + 60_000,
        },
      ],
    };
    await ui.renderAsync(
      createElement(PairingTab, {
        status: undefined,
        codes: { rev: 1, codes: [], limits: { max: 8, ttlMs: 600_000 } },
        access,
        onPair: () => {},
        onError: () => {},
        onChanged: onChangedPairing,
      }),
    );
    await act(async () => q<HTMLButtonElement>('[data-table="requests"] [data-action="approve"]')!.click());
    await answer(true);
    await ui.unmount();
    await act(async () => finishApprove(Response.json({ rev: 2 })));
    await vi.waitFor(() => expect(onChangedPairing).toHaveBeenCalledTimes(1));
  });
});
