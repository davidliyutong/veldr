// @vitest-environment jsdom
//
// The end of the terminal history plugin's page in Settings: for the
// machine shown, the snapshots it keeps and their size, whether the
// terminal core's own restore_screen is on, and Clear, which asks first,
// is off with nothing to clear, and reads the list
// again once done.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

import { useStore } from '../../../../renderer/src/state/store';
import { useDialog } from '@workspace/ui/dialogState';
import { formatSize } from '@host/files';
import { HistorySettingsExtra, listTotals } from '../SettingsExtra';
import { parseList } from '../api';
import * as follow from '../follow';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import type { MachineState } from '@host/machine';

const gpu: MachineState = { id: 'gpu', label: 'gpu-box', kind: 'ssh', target: 'u@gpu', status: 'ready', enabled: true, updated_at: 0 };
const other: MachineState = { ...gpu, id: 'other', label: 'other-box', target: 'u@other' };

const LIST = {
  restoreScreen: true,
  terminals: [
    { terminal: 't1', pid: 2, at: 2000, lines: 10, bytes: 1000, cols: 80, rows: 24, previous: { pid: 1, at: 1000, bytes: 2048 } },
    // Only a previous generation.
    { terminal: 't2', pid: 0, at: 0, bytes: 0, previous: { pid: 5, at: 900, bytes: 24 } },
  ],
};

describe('the history plugin’s settings page', () => {
  const ui = withTestRoot();
  let requests: string[];
  let list: unknown;
  let pendingClear: Promise<Response> | undefined;

  beforeEach(() => {
    requests = [];
    list = LIST;
    pendingClear = undefined;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      requests.push(`${method} ${url}`);
      if (url === '/api/m/other/p/terminals/history' && method === 'GET') return Response.json(LIST);
      if (url === '/api/m/gpu/p/terminals/history' && method === 'GET') return Response.json(list);
      if (url === '/api/m/gpu/p/terminals/history?terminal=t2' && method === 'DELETE') {
        list = { ...LIST, terminals: LIST.terminals.slice(0, 1) };
        return Response.json({ removed: 1 });
      }
      if (url === '/api/m/gpu/p/terminals/history' && method === 'DELETE') {
        if (pendingClear) return pendingClear;
        list = { restoreScreen: true, terminals: [] };
        return Response.json({ removed: 2 });
      }
      return new Response('{"error":"offline"}', { status: 409 });
    });
    useStore.setState({ machines: { gpu, other }, order: ['gpu', 'other'], machineId: 'gpu' });
  });
  afterEach(() => {
    ui.unmount();
    useDialog.setState({ current: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function render(machine?: string) {
    await ui.renderAsync(createElement(HistorySettingsExtra, { machine }));
  }
  const q = (sel: string) => ui.host.querySelector<HTMLElement>(sel);
  const clearButton = () => q('button[data-action=clear]') as HTMLButtonElement;
  /** Whether Clear cannot act now (it says why in its hint). */
  const clearOff = () => clearButton().getAttribute('aria-disabled') === 'true';
  async function askToClear() {
    await act(async () => clearButton().click());
    const ask = useDialog.getState().current;
    if (ask?.kind !== 'confirm') throw new Error('expected a clear confirmation');
    return ask;
  }

  it('counts every generation the machine keeps and their size', () => {
    expect(listTotals(parseList(LIST))).toEqual({ count: 3, bytes: 1000 + 2048 + 24 });
  });

  it('says what the shown machine keeps and that its terminal core restores screens itself', async () => {
    await render();
    expect(requests).toEqual(['GET /api/m/gpu/p/terminals/history']);
    expect(q('[data-summary]')!.textContent).toBe(`gpu-box keeps 3 snapshots of terminal output, ${formatSize(1000 + 2048 + 24)} in all.`);
    expect(q('[data-restore-screen]')!.dataset.restoreScreen).toBe('on');
    expect(q('[data-restore-screen]')!.textContent).toContain('never changes the terminal core’s configuration file');
    expect(clearOff()).toBe(false);
    // A setting's row: its name, the summary as its description, Clear at its end, the terminals under it.
    expect(q('[data-history-saved].setting .setting-title')!.textContent).toBe('Saved Output');
    expect(q('[data-history-saved] .setting-desc [data-summary]')).not.toBeNull();
    expect(q('[data-history-saved] .setting-end [data-action=clear]')).not.toBeNull();
    expect([...ui.host.querySelectorAll('[data-history-terminal]')].map((r) => r.getAttribute('data-history-terminal'))).toEqual([
      't1',
      't2',
    ]);
    expect(q('[data-history-terminal="t1"] [data-action="clear-one"]')!.getAttribute('aria-label')).toBe('Clear the saved output of t1');
  });

  it('says when the terminal core does not restore screens, and has nothing to clear without snapshots', async () => {
    list = { restoreScreen: false, terminals: [] };
    await render();
    expect(q('[data-summary]')!.textContent).toBe('gpu-box keeps no snapshots.');
    expect(q('[data-restore-screen]')!.dataset.restoreScreen).toBe('off');
    expect(clearOff()).toBe(true);
  });

  it('says why it cannot list a machine that is not connected', async () => {
    list = undefined;
    vi.stubGlobal('fetch', async () => new Response('{"error":"offline"}', { status: 409 }));
    await render();
    expect(q('[data-summary]')!.textContent).toBe('The machine is not connected.');
    expect(clearOff()).toBe(true);
  });

  it('clears after asking, and reads the list again', async () => {
    await render();
    const ask = await askToClear();
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: 'Clear saved output?' });
    expect(ask.message).toContain('gpu-box');
    // Cancelled: nothing removed.
    await act(async () => ask.resolve(false));
    expect(requests.filter((r) => r.startsWith('DELETE'))).toEqual([]);

    const again = await askToClear();
    await act(async () => again.resolve(true));
    expect(requests).toEqual([
      'GET /api/m/gpu/p/terminals/history',
      'DELETE /api/m/gpu/p/terminals/history',
      'GET /api/m/gpu/p/terminals/history',
    ]);
    expect(q('[data-removed]')!.textContent).toBe('Removed the snapshots of 2 terminals.');
    expect(q('[data-summary]')!.textContent).toBe('gpu-box keeps no snapshots.');
    expect(clearOff()).toBe(true);
  });

  it('retires a confirmation on machine change, including a round trip before React renders', async () => {
    await render();
    const first = await askToClear();
    await act(async () => {
      useStore.setState({ machineId: 'other' });
      useStore.setState({ machineId: 'gpu' });
      first.resolve(true);
    });
    const second = await askToClear();
    await act(async () => useStore.setState({ machineId: 'other' }));
    expect(useDialog.getState().current).toBeUndefined();
    await act(async () => second.resolve(true));
    expect(requests.filter((r) => r.startsWith('DELETE'))).toEqual([]);
  });

  it.each([true, false])('a completed clear stays with its original page and machine (success %s)', async (success) => {
    const notified = vi.spyOn(follow, 'historyCleared');
    useStore.setState({ toasts: [] });
    let finish!: (reply: Response) => void;
    pendingClear = new Promise((resolve) => {
      finish = resolve;
    });
    await render('gpu');
    const pending = await askToClear();
    await act(async () => pending.resolve(true));
    expect(clearOff()).toBe(true);
    await render('other');
    expect(clearOff()).toBe(false);
    await act(async () => finish(success ? Response.json({ removed: 2 }) : Response.json({ error: 'offline' }, { status: 409 })));
    expect(notified.mock.calls).toEqual(success ? [['gpu']] : []);
    expect(requests).toEqual([
      'GET /api/m/gpu/p/terminals/history',
      'DELETE /api/m/gpu/p/terminals/history',
      'GET /api/m/other/p/terminals/history',
    ]);
    expect(q('[data-summary]')?.textContent).toContain('other-box keeps 3 snapshots');
    expect(q('[data-removed]')).toBeNull();
    if (success) {
      expect(useStore.getState().toasts).toEqual([]);
    } else {
      expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ kind: 'error', msg: 'The machine is not connected.' }));
    }
  });

  it('surfaces confirmed clearHistory failure via global toast when Settings unmounts mid-flight', async () => {
    useStore.setState({ toasts: [] });
    let finish!: (reply: Response) => void;
    pendingClear = new Promise((resolve) => {
      finish = resolve;
    });
    await render('gpu');
    const pending = await askToClear();
    await act(async () => pending.resolve(true));
    ui.unmount();
    await act(async () => finish(Response.json({ error: 'offline' }, { status: 409 })));
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ kind: 'error', msg: 'The machine is not connected.' }));
  });

  it("clears one terminal's snapshots from its row's menu, after asking", async () => {
    await render('gpu');
    const row = q('[data-history-terminal="t2"]')!;
    await act(
      async () => void row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
    );
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(items.map((i) => i.label)).toEqual(['Clear']);
    await act(async () => items[0]!.run!());
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: 'Clear this terminal’s saved output?' });
    // The page explicitly names gpu even when another machine gains focus.
    await act(async () => useStore.setState({ machineId: 'other' }));
    await act(async () => ask?.kind === 'confirm' && ask.resolve(true));
    expect(requests).toEqual([
      'GET /api/m/gpu/p/terminals/history',
      'DELETE /api/m/gpu/p/terminals/history?terminal=t2',
      'GET /api/m/gpu/p/terminals/history',
    ]);
    expect(q('[data-history-terminal="t2"]')).toBeNull();
  });
});
