// @vitest-environment jsdom
//
// The whiteboard plugin's right sidebar panel, under the kit's header: every
// board of the hub with when it changed and the workspaces it belongs to, a
// filter by title and all boards or those of the workspace it follows (the
// header's third row: the shown one, or its pane's), opening in a tab, a new board (the header's "+"), renames by
// the title route (the pencil, or F2 on a row) and deletes after a
// confirmation; several selected (the header's Select, or Ctrl and Shift)
// and deleted at once; the empty space's menu (New, Sort); the list follows
// the hub's broadcasts; a viewer only lists and opens.
import { dispatchInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { actions } from '../../../../renderer/src/actions';
import { t } from '@host/i18n';
import { storage } from '@workspace/client-core/brand';
import { useDialog } from '@workspace/ui/dialogState';
import { useStore } from '../../../../renderer/src/state/store';
import { useTerms } from '../../../../renderer/src/state/terms';
import type * as L from '@host/layout';
import type { WhiteboardSummary } from '../api';
import { applyWhiteboardMessage, copyTitle, useWhiteboards } from '../state';
import { closeMenu, useMenu, isItem } from '@workspace/ui/contextMenu';
import { FILTER_PERSIST_MS, PANEL_FILTER_KEY, PANEL_HERE_ONLY_KEY, WhiteboardsPanel } from '../WhiteboardsPanel';
import { readPersistent } from '@workspace/ui/persistentState';
import { hoverText } from '@test/hover';
import { inPanel } from '@test/panel';
import { PanelInstance } from '@host/panelScope';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function typeInto(input: HTMLInputElement, value: string): void {
  act(() => {
    dispatchInput(input, value);
  });
}

function press(target: Element, key: string): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

describe('whiteboards panel', () => {
  let host: HTMLDivElement;
  let root: Root;
  let boards: Record<string, WhiteboardSummary>;
  let calls: Array<{ method: string; url: string; body?: unknown }>;
  /** Hold each read of the list until the test lets it answer (with the boards as they were when it was asked). */
  let holdList: boolean;
  let listHolds: Array<() => void>;
  const now = Date.now();

  const summary = (
    id: string,
    title: string,
    updatedAt: number,
    workspaces: WhiteboardSummary['workspaces'] = [],
    version = 3,
  ): WhiteboardSummary => ({
    id,
    title,
    version,
    revision: version,
    bindingsVersion: 1,
    bytes: 64,
    createdAt: 1000,
    updatedAt,
    workspaces,
  });

  beforeEach(() => {
    useWhiteboards.setState({ boards: {}, order: [], loaded: false, deleted: {}, lastChange: {}, opened: {} });
    useStore.setState({
      machineId: 'local',
      machines: {
        local: { id: 'local', label: 'Local', kind: 'local', state: 'connected' } as never,
        gpu: { id: 'gpu', label: 'GPU Box', kind: 'ssh', state: 'connected' } as never,
      },
    });
    const local: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        { id: 'ws-a', name: 'Frontend', cwd: '/repo/a', selected: 0, tabs: [] },
        { id: 'ws-b', name: 'Backend', cwd: '/repo/b', selected: 0, tabs: [] },
      ],
    };
    const gpu: L.Layout = { version: 2, selected: 0, workspaces: [{ id: 'ml', name: 'Training', cwd: '/ml', selected: 0, tabs: [] }] };
    useTerms.setState({ machines: { local: { layout: local } as never, gpu: { layout: gpu } as never } });
    boards = {
      alpha: summary('alpha', 'Alpha', now - 60_000, [{ machine: 'local', workspace: 'ws-a' }]),
      beta: summary('beta', 'Beta', now - 3_600_000, [
        { machine: 'gpu', workspace: 'ml' },
        { machine: 'local', workspace: 'ws-b' },
      ]),
      gamma: summary('gamma', '', now - 86_400_000, []),
    };
    calls = [];
    holdList = false;
    listHolds = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ method, url, ...(body ? { body } : {}) });
        if (url === '/api/p/whiteboard/boards' && method === 'GET') {
          const res = jsonResponse({ boards: Object.values(boards).sort((a, b) => b.updatedAt - a.updatedAt) });
          if (holdList) await new Promise<void>((r) => listHolds.push(r));
          return res;
        }
        if (url === '/api/p/whiteboard/boards' && method === 'POST') {
          const id = `copy${Object.keys(boards).length}`;
          boards[id] = summary(id, String(body?.title ?? ''), now, (body?.workspaces ?? []) as WhiteboardSummary['workspaces'], 1);
          return jsonResponse({ ...boards[id], data: body?.data });
        }
        const m = /^\/api\/p\/whiteboard\/boards\/([^/]+)(\/title)?$/.exec(url);
        const b = m && boards[m[1]];
        if (!m || !b) return jsonResponse({ error: 'not_found' }, 404);
        if (method === 'PUT' && m[2]) {
          boards[b.id] = { ...b, title: String(body?.title), revision: b.revision + 1, updatedAt: now };
          return jsonResponse(boards[b.id]);
        }
        if (method === 'DELETE') {
          delete boards[b.id];
          return jsonResponse({ ok: true, id: b.id });
        }
        if (method === 'GET') return jsonResponse({ ...b, data: { elements: [{ id: 'e1' }], appState: {}, files: {} } });
        return jsonResponse({ error: 'not_found' }, 404);
      }),
    );
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    closeMenu(false);
    useDialog.setState({ current: undefined });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // The panel under its header, as the sidebar draws it.
  async function render(): Promise<void> {
    await act(async () => root.render(inPanel(WhiteboardsPanel)));
    await settle();
  }

  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-board-id]')];
  const titles = () => rows().map((r) => r.querySelector('.ui-row-title .ellipsis')?.textContent);
  /** A board's row of the list (the kit's, which holds its content). */
  const rowOf = (id: string) => host.querySelector<HTMLElement>(`[data-board-id="${id}"]`)!.closest<HTMLElement>('[role="row"]')!;
  const scope = (v: 'all' | 'here') => host.querySelector<HTMLButtonElement>(`[data-whiteboard-scope] [role="radio"][data-value="${v}"]`)!;
  const filter = () => host.querySelector<HTMLInputElement>('input[aria-label="Filter by title"]')!;
  const items = () => (useMenu.getState().menu?.entries ?? []).filter(isItem);
  const click = (el: Element, o: MouseEventInit = {}) =>
    act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...o })));
  const menuAt = (el: Element) =>
    act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));

  it('lists every board, the latest changed first, with when and the workspaces it belongs to', async () => {
    await render();
    // Its rows can be selected together.
    const grid = host.querySelector('[role="grid"]')!;
    expect(grid.getAttribute('aria-label')).toBe('Whiteboards');
    expect(grid.getAttribute('aria-multiselectable')).toBe('true');
    expect(titles()).toEqual(['Alpha', 'Beta', 'Untitled Whiteboard']);
    const metas = rows().map((r) => r.querySelector('.ui-row-meta')?.textContent);
    expect(metas[0]).toMatch(/minute.*· Frontend$/);
    expect(metas[1]).toMatch(/hour.*· GPU Box \/ Training \+1$/);
    expect(metas[2]).toMatch(/· No workspaces$/);
    // Its title's hint, under the pointer: the title and every workspace.
    expect(hoverText(rowOf('beta').querySelector<HTMLElement>('.ui-row-title .ellipsis > span')!)).toBe(
      'Beta · GPU Box / Training · Backend',
    );
  });

  it('filters by title and, as this browser keeps it, shows all boards or the shown workspace’s', async () => {
    await render();
    typeInto(filter(), 'ALP');
    expect(titles()).toEqual(['Alpha']);
    typeInto(filter(), 'untitled');
    expect(titles()).toEqual(['Untitled Whiteboard']);
    typeInto(filter(), 'zzz');
    expect(host.querySelector('.empty-note')?.textContent).toBe('No whiteboards match.');
    typeInto(filter(), '');
    expect(titles()).toHaveLength(3);

    // All or this workspace: a fixed pair, side by side.
    expect(scope('all').getAttribute('aria-checked')).toBe('true');
    await act(async () => scope('here').click());
    expect(titles()).toEqual(['Alpha']);
    expect(storage.get(PANEL_HERE_ONLY_KEY)).toBe('1');
    // Another workspace shown: its boards.
    await act(async () =>
      useTerms.setState((s) => ({
        machines: { ...s.machines, local: { layout: { ...s.machines.local!.layout!, selected: 1 } } as never },
      })),
    );
    expect(titles()).toEqual(['Beta']);

    // The choice is kept for the next time the panel opens.
    act(() => root.unmount());
    root = createRoot(host);
    await render();
    expect(scope('here').getAttribute('aria-checked')).toBe('true');
    await act(async () => scope('all').click());
    expect(titles()).toHaveLength(3);
    expect(storage.get(PANEL_HERE_ONLY_KEY)).toBe('0');
  });

  it('opens a board in a tab of the shown workspace, its tab if it has one, and makes a new one bound to that workspace', async () => {
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:x');
    await render();
    await click(rowOf('beta'));
    expect(openView).toHaveBeenCalledTimes(1);
    const [m, view, opts] = openView.mock.calls[0];
    expect([m, view]).toEqual(['local', { plugin: 'whiteboard', kind: 'board', boardId: 'beta' }]);
    expect(opts?.tab).toBe(true);
    expect(opts?.reuse?.({ id: 'v', plugin: 'whiteboard', kind: 'board', boardId: 'beta' })).toBe(true);
    expect(opts?.reuse?.({ id: 'v', plugin: 'whiteboard', kind: 'board', boardId: 'alpha' })).toBe(false);

    // Arrow keys move between the rows.
    const first = rowOf('alpha');
    act(() => first.focus());
    press(first, 'ArrowDown');
    expect(document.activeElement).toBe(rowOf('beta'));

    await act(async () => host.querySelector<HTMLButtonElement>('[data-panel-header] button[aria-label="New Whiteboard"]')!.click());
    await settle();
    expect(calls.at(-1)).toEqual({
      method: 'POST',
      url: '/api/p/whiteboard/boards',
      body: { workspaces: [{ machine: 'local', workspace: 'ws-a' }] },
    });
    expect(openView.mock.calls.at(-1)?.slice(0, 2)).toEqual(['local', { plugin: 'whiteboard', kind: 'board', boardId: 'copy3' }]);
  });

  it('in a pane, follows that pane’s machine and workspace, not the ones shown', async () => {
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:x');
    // A pane of gpu's workspace shows the panel; local stays the machine shown.
    const gpu: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'ml',
          name: 'Training',
          cwd: '/ml',
          selected: 0,
          tabs: [{ id: 'wb1', root: { view: { id: 'wb1', plugin: 'whiteboard', kind: 'panel' } }, focused: 'view:wb1' }],
        },
      ],
    };
    useTerms.setState((s) => ({ machines: { ...s.machines, gpu: { layout: gpu } as never } }));
    await act(async () => root.render(createElement(PanelInstance.Provider, { value: 'view:wb1' }, inPanel(WhiteboardsPanel))));
    await settle();
    await act(async () => scope('here').click());
    expect(titles()).toEqual(['Beta']);
    // Its machine's bindings are named without the machine; the others' with it.
    expect(rows()[0]!.querySelector('.ui-row-meta')?.textContent).toMatch(/· Training \+1$/);
    await click(rowOf('beta'));
    expect(openView.mock.calls.at(-1)?.slice(0, 2)).toEqual(['gpu', { plugin: 'whiteboard', kind: 'board', boardId: 'beta' }]);

    await act(async () => host.querySelector<HTMLButtonElement>('[data-panel-header] button[aria-label="New Whiteboard"]')!.click());
    await settle();
    expect(calls.at(-1)?.body).toEqual({ workspaces: [{ machine: 'gpu', workspace: 'ml' }] });
    expect(openView.mock.calls.at(-1)?.[0]).toBe('gpu');
    act(() => scope('all').click());
  });

  it('renames in place by the title route (the pencil, or F2), Escape keeps the title', async () => {
    await render();
    await act(async () => rowOf('alpha').querySelector<HTMLButtonElement>('button[aria-label="Rename Alpha"]')!.click());
    let input = rowOf('alpha').querySelector<HTMLInputElement>('.whiteboard-row-rename')!;
    expect(document.activeElement).toBe(input);
    typeInto(input, '  Alpha 2 ');
    press(input, 'Enter');
    await settle();
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([
      { method: 'PUT', url: '/api/p/whiteboard/boards/alpha/title', body: { title: 'Alpha 2' } },
    ]);
    expect(titles()[0]).toBe('Alpha 2');
    expect(rowOf('alpha').querySelector('.whiteboard-row-rename')).toBeNull();

    // F2 on a row; Escape leaves the title as it was.
    const beta = rowOf('beta');
    act(() => beta.focus());
    press(beta, 'F2');
    input = rowOf('beta').querySelector<HTMLInputElement>('.whiteboard-row-rename')!;
    typeInto(input, 'Nope');
    press(input, 'Escape');
    await settle();
    expect(titles()).toContain('Beta');
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(1);
  });

  it('duplicates a board with its scene and workspaces, titled as a copy, and selects the copy', async () => {
    await render();
    const duplicate = async (id: string) => {
      await menuAt(rowOf(id));
      const item = items().find((e) => e.label === 'Duplicate')!;
      await act(async () => item.run!());
      await settle();
    };
    await duplicate('alpha');
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      {
        method: 'POST',
        url: '/api/p/whiteboard/boards',
        body: {
          title: 'Alpha copy',
          data: { elements: [{ id: 'e1' }], appState: {}, files: {} },
          workspaces: [{ machine: 'local', workspace: 'ws-a' }],
        },
      },
    ]);
    expect(titles()).toContain('Alpha copy');
    expect([...host.querySelectorAll('[role="row"][aria-selected="true"]')].map((r) => r.getAttribute('data-sel-id'))).toEqual(['copy3']);
    await duplicate('alpha');
    expect(titles()).toContain('Alpha copy 2');
    await duplicate('gamma');
    expect(titles()).toContain('Untitled Whiteboard copy');
  });

  it('cuts a long title so the hub keeps the copy’s suffix', () => {
    const long = 'x'.repeat(120);
    expect(copyTitle(long, new Set())).toBe('x'.repeat(115) + ' copy');
    expect(copyTitle(long, new Set(['x'.repeat(115) + ' copy']))).toBe('x'.repeat(113) + ' copy 2');
  });

  it('deletes a board once the user confirms', async () => {
    await render();
    const del = () => rowOf('gamma').querySelector<HTMLButtonElement>('button[aria-label="Delete Untitled Whiteboard"]')!;
    await act(async () => del().click());
    let req = useDialog.getState().current as {
      kind: string;
      resolve(ok: boolean): void;
    };
    expect(req.kind).toBe('confirm');
    await act(async () => req.resolve(false));
    await settle();
    expect(titles()).toHaveLength(3);

    await act(async () => del().click());
    req = useDialog.getState().current as {
      kind: string;
      resolve(ok: boolean): void;
    };
    await act(async () => req.resolve(true));
    await settle();
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([{ method: 'DELETE', url: '/api/p/whiteboard/boards/gamma' }]);
    expect(titles()).toEqual(['Alpha', 'Beta']);
  });

  it('selects boards with Ctrl and Shift without opening them, and deletes them after one question', async () => {
    await render();
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:x');
    const opened = openView.mock.calls.length;
    const picked = () => host.querySelectorAll('[role="row"][aria-selected="true"]');
    // jsdom is no Mac: Ctrl toggles; Shift takes the rows from the last one clicked.
    await click(rowOf('alpha'), { ctrlKey: true });
    await click(rowOf('gamma'), { shiftKey: true });
    expect(openView.mock.calls).toHaveLength(opened);
    expect(picked()).toHaveLength(3);
    await click(rowOf('beta'), { ctrlKey: true });
    const bar = host.querySelector('.ui-selection-bar')!;
    expect(bar.textContent).toContain('2 selected');
    await act(async () => [...bar.querySelectorAll('button')].find((b) => b.textContent === 'Delete 2 Whiteboards…')!.click());
    const req = useDialog.getState().current as {
      kind: string;
      title: string;
      message: string;
      resolve(ok: boolean): void;
    };
    expect(req).toMatchObject({
      kind: 'confirm',
      title: 'Delete 2 whiteboards?',
      danger: true,
    });
    expect(req.message).toContain('“Alpha”');
    expect(req.message).toContain('“Untitled Whiteboard”');
    await act(async () => req.resolve(true));
    await settle();
    expect(
      calls
        .filter((c) => c.method === 'DELETE')
        .map((c) => c.url)
        .sort(),
    ).toEqual(['/api/p/whiteboard/boards/alpha', '/api/p/whiteboard/boards/gamma']);
    expect(titles()).toEqual(['Beta']);
    // A double click on the title's text renames; with Shift it does not.
    const title = rowOf('beta').querySelector<HTMLElement>('.ui-row-title .ellipsis')!;
    await act(async () => void title.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, shiftKey: true })));
    expect(host.querySelector('.whiteboard-row-rename')).toBeNull();
    await act(async () => void title.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(host.querySelector<HTMLInputElement>('.whiteboard-row-rename')!.value).toBe('Beta');
  });

  it('selects in the selection mode without side effects: a click checks a row, Done ends it', async () => {
    const openView = vi.spyOn(actions, 'openView').mockResolvedValue('view:x');
    await render();
    const toggle = host.querySelector<HTMLButtonElement>('[data-panel-header] [data-select-toggle]')!;
    expect(toggle.getAttribute('aria-label')).toBe('Select');
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    // Each row has its check box; the bar says Select All by its name.
    expect(host.querySelectorAll('[data-check]')).toHaveLength(3);
    expect(host.querySelector('.ui-selection-bar')!.textContent).toContain('Select all');
    await click(rowOf('alpha'));
    await click(rowOf('beta'));
    expect(openView).not.toHaveBeenCalled();
    expect(host.querySelector('.ui-selection-bar')!.textContent).toContain('2 selected');
    // Its rows' own buttons are the bar's meanwhile.
    expect(host.querySelector('.whiteboard-row-actions')).toBeNull();
    await click(rowOf('beta'));
    expect(host.querySelector('.ui-selection-bar')!.textContent).toContain('1 selected');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-selection-done]')!.click());
    expect(host.querySelector('[data-check]')).toBeNull();
    expect(host.querySelector('[role="row"][aria-selected="true"]')).toBeNull();
    // A row's menu enters it too (the way in on touch screens).
    await menuAt(rowOf('gamma'));
    await act(async () => items().find((e) => e.label === 'Select')!.run!());
    expect(host.querySelectorAll('[data-check]')).toHaveLength(3);
    expect([...host.querySelectorAll('[role="row"][aria-selected="true"]')].map((r) => r.getAttribute('data-sel-id'))).toEqual(['gamma']);
  });

  it('offers New and the order in the empty space’s menu and the header’s "⋯"', async () => {
    boards.alpha = { ...boards.alpha, title: 'Omega' };
    await render();
    expect(titles()).toEqual(['Omega', 'Beta', 'Untitled Whiteboard']);
    await menuAt(host.querySelector('[role="grid"]')!);
    expect(items().map((e) => e.label)).toEqual(['New Whiteboard', 'Sort']);
    const sort = items().find((e) => e.label === 'Sort')!;
    expect(sort.submenu!.filter(isItem).map((e) => e.label)).toEqual(['By Last Change', 'By Title']);
    await act(async () => sort.submenu!.filter(isItem)[1].run!());
    expect(titles()).toEqual(['Beta', 'Omega', 'Untitled Whiteboard']);
    // The header's "⋯" offers the same.
    await act(async () => closeMenu(false));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action-more]')!.click());
    expect(items().map((e) => e.label)).toEqual(['New Whiteboard', 'Sort']);
    await act(async () =>
      items()
        .find((e) => e.label === 'Sort')!
        .submenu!.filter(isItem)[0].run!(),
    );
    expect(titles()).toEqual(['Omega', 'Beta', 'Untitled Whiteboard']);
  });

  it('says there are no boards with New as the next step', async () => {
    boards = {};
    await render();
    expect(host.querySelector('.empty-note')!.textContent).toContain('No whiteboards yet.');
    expect(host.querySelector('.empty-note button[data-action="new-board"]')!.textContent).toBe('New Whiteboard');
  });

  it('keeps the title a read of the list brings when a stored scene is announced while it is under way', async () => {
    await render();
    holdList = true;
    try {
      // Another device renames Beta while someone draws on it: its scene is stored during the read.
      boards.beta = { ...boards.beta, title: 'Beta Prime', revision: boards.beta.revision + 1, updatedAt: now };
      await act(async () => applyWhiteboardMessage({ t: 'changed', kind: 'renamed', boardId: 'beta', version: 3, updatedAt: now }));
      await settle();
      expect(listHolds).toHaveLength(1);
      await act(async () => applyWhiteboardMessage({ t: 'changed', kind: 'updated', boardId: 'beta', version: 4, updatedAt: now + 1 }));
      await act(async () => listHolds.shift()!());
      await settle();
      expect(titles()).toContain('Beta Prime');
      expect(titles()).not.toContain('Beta');
    } finally {
      holdList = false;
      await act(async () => {
        for (const answer of listHolds.splice(0)) answer();
      });
      await settle();
    }
  });

  it('lists a board created and drawn on while the list is first read', async () => {
    holdList = true;
    try {
      await render();
      expect(listHolds).toHaveLength(1);
      // Created meanwhile: the first read may be older, so the list is read again.
      boards.delta = summary('delta', 'Delta', now + 2, [], 1);
      await act(async () => applyWhiteboardMessage({ t: 'changed', kind: 'created', boardId: 'delta', version: 1 }));
      await act(async () => listHolds.shift()!());
      await settle();
      expect(listHolds).toHaveLength(1);
      // Drawn on while that read is under way: its scene is stored.
      await act(async () => applyWhiteboardMessage({ t: 'changed', kind: 'updated', boardId: 'delta', version: 2, updatedAt: now + 3 }));
      await act(async () => listHolds.shift()!());
      await settle();
      expect(titles()).toContain('Delta');
    } finally {
      holdList = false;
      await act(async () => {
        for (const answer of listHolds.splice(0)) answer();
      });
      await settle();
    }
  });

  it('follows the hub’s broadcasts: stored scenes, renames, deletions, new boards', async () => {
    await render();
    let before = calls.length;
    boards.beta = { ...boards.beta, title: 'Beta Prime', revision: boards.beta.revision + 1, updatedAt: now };
    // A rename's broadcast carries no title: the list is read again.
    await act(async () => applyWhiteboardMessage({ t: 'changed', kind: 'renamed', boardId: 'beta', version: 3, updatedAt: now }));
    await settle();
    expect(calls.slice(before)).toEqual([{ method: 'GET', url: '/api/p/whiteboard/boards' }]);
    expect(titles()).toEqual(['Beta Prime', 'Alpha', 'Untitled Whiteboard']);
    before = calls.length;
    delete boards.alpha;
    act(() => applyWhiteboardMessage({ t: 'changed', kind: 'deleted', boardId: 'alpha' }));
    // A deletion does not ask the hub again.
    expect(calls.length).toBe(before);
    expect(titles()).toEqual(['Beta Prime', 'Untitled Whiteboard']);
    boards.delta = summary('delta', 'Delta', now + 1, [], 1);
    await act(async () => applyWhiteboardMessage({ t: 'changed', kind: 'created', boardId: 'delta', version: 1 }));
    await settle();
    expect(titles()).toEqual(['Delta', 'Beta Prime', 'Untitled Whiteboard']);
    // A stored scene (every second while someone draws) moves the board up without reading the list.
    before = calls.length;
    await act(async () =>
      applyWhiteboardMessage({ t: 'changed', kind: 'updated', boardId: 'gamma', version: boards.gamma.version + 1, updatedAt: now + 2 }),
    );
    await settle();
    expect(calls.length).toBe(before);
    expect(titles()).toEqual(['Untitled Whiteboard', 'Delta', 'Beta Prime']);
  });

  it('debounces filter localStorage persistence and flushes on pagehide', async () => {
    await render();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    try {
      const input = host.querySelector<HTMLInputElement>(`input[aria-label="${t('whiteboard.panel.filter')}"]`)!;
      expect(input).not.toBeNull();
      for (const q of ['a', 'al', 'alp', 'alph', 'alpha']) {
        typeInto(input, q);
      }
      // Typing rapidly triggers zero synchronous localStorage writes.
      expect(setItemSpy).not.toHaveBeenCalled();

      // After debounce delay, a single write persists the final query.
      act(() => {
        vi.advanceTimersByTime(FILTER_PERSIST_MS);
      });
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(readPersistent(PANEL_FILTER_KEY, '')).toBe('alpha');

      // Pending filter changes flush immediately on pagehide.
      setItemSpy.mockClear();
      typeInto(input, 'beta');
      expect(setItemSpy).not.toHaveBeenCalled();
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(readPersistent(PANEL_FILTER_KEY, '')).toBe('beta');

      typeInto(input, '');
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
    } finally {
      setItemSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
