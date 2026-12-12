// @vitest-environment jsdom
//
// Explorers drawn at once (the sidebar's and one in a pane: their panel
// instances, state/panelScope.ts) have a tree each (tree.ts treeOf): two
// pinned to different machines show both, each keeps its selection, its
// folders and its scroll, what one renames it selects, and what is cut in
// one is pasted in another of the same machine.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../monaco', () => ({ createEditor: vi.fn(), loadMonaco: vi.fn() }));

import { useStore } from '../../../state/store';
import type { MachineState } from '../../../lib/machine';
import type { RemoteStat } from '../../../lib/files';
import { isItem, useMenu, type MenuItem } from '../../../contextMenu';
import { t } from '../../../i18n';
import { PanelInstance, panelScopeKey } from '../../../state/panelScope';
import { FilesPanel } from '../FilesPanel';
import { allTrees, inTree, MAX_PANE_TREES, resetTreeMemory, SIDEBAR_TREE, treeOf, useTree, useUsedExplorer } from '../tree';
import { rename } from '../ops';
import { useShownDirs } from '../decorations';
import { withPlugins } from '../../../__tests__/fixtures';
import { filesPlugin } from '../index';
import { FakeHub, settle } from '../../../__tests__/fakeTerms';
import { inPanel } from '../../../__tests__/inPanel';

withPlugins([filesPlugin]);

const f = (name: string): RemoteStat => ({ name, size: 1, mode: 0o644, mtime: 1, is_dir: false });
const d = (name: string): RemoteStat => ({ name, size: 0, mode: 0o755, mtime: 1, is_dir: true });

/** Each machine's folders. */
const trees: Record<string, Record<string, RemoteStat[]>> = {};
const calls: Array<{ url: string; body?: unknown }> = [];

function stubFetch() {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://x');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: url.pathname + url.search, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
    const list = /^\/api\/m\/([^/]+)\/list$/.exec(url.pathname);
    if (list) {
      const p = url.searchParams.get('path')!;
      const entries = trees[list[1]]?.[p];
      return entries ? json({ dir: { name: p, path: p, is_dir: true }, entries }) : json({ error: 'no such directory' }, 404);
    }
    const stat = /^\/api\/m\/([^/]+)\/p\/files\/stat$/.exec(url.pathname);
    if (stat) {
      const m = stat[1];
      return json({
        entries: (body as { paths: string[] }).paths.map((p) => ({
          path: p,
          exists: !!trees[m]?.[p],
          is_dir: !!trees[m]?.[p],
          size: 0,
          mtime: 1,
        })),
      });
    }
    return json({ paths: [] });
  });
}

const PANE = 'view:explorer2';

describe('two explorers at once', () => {
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  const flush = () => act(async () => settle());
  const side = () => host.querySelector<HTMLElement>('[data-explorer="sidebar"]')!;
  const pane = () => host.querySelector<HTMLElement>('[data-explorer="pane"]')!;
  const rows = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('.files-row')].map((r) => r.dataset.path);
  const row = (el: HTMLElement, p: string) => el.querySelector<HTMLElement>(`.files-row[data-path="${p}"]`)!;

  beforeEach(async () => {
    trees.a = { '/home/a/src': [d('lib'), f('main.go')], '/home/a/src/lib': [f('x.go')], '/home/a': [d('src')] };
    trees.b = { '/home/b': [d('proj'), f('notes.md')], '/home/b/proj': [f('y.py')] };
    calls.length = 0;
    stubFetch();
    hub = new FakeHub();
    hub.machine('a', [FakeHub.term('p1', { cwd: '/home/a/src' })], {
      version: 2,
      workspaces: [{ id: 'w1w1w1w1', name: 'one', cwd: '', tabs: [{ root: { terminal: 'p1' }, focused: 'p1' }], selected: 0 }],
      selected: 0,
    });
    hub.machine('b', [FakeHub.term('q1', { cwd: '/home/b' })], {
      version: 2,
      workspaces: [{ id: 'w2w2w2w2', name: 'two', cwd: '', tabs: [{ root: { terminal: 'q1' }, focused: 'q1' }], selected: 0 }],
      selected: 0,
    });
    hub.install();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([
      { id: 'a', label: 'a', kind: 'ssh', status: 'ready', info: { home: '/home/a' } } as unknown as MachineState,
      { id: 'b', label: 'b', kind: 'ssh', status: 'ready', info: { home: '/home/b' } } as unknown as MachineState,
    ]);
    s.selectMachine('a');
    hub.model.subscribe('a');
    hub.model.subscribe('b');
    await settle();
    const fresh = {
      m: undefined,
      root: undefined,
      follow: true,
      hidden: false,
      filter: '',
      expanded: {},
      dirs: {},
      mtimes: {},
      selection: [],
    };
    useTree.setState(fresh);
    treeOf(PANE).store.setState({ ...fresh, clipboard: undefined, edit: undefined, cursor: undefined });
    useUsedExplorer.setState({ id: undefined, mounted: [] });
    // The explorer in a pane is pinned to machine b.
    s.setPanelScope(panelScopeKey('files', PANE), { m: 'b' });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement('div', { 'data-explorer': 'sidebar' }, inPanel(FilesPanel)),
          createElement('div', { 'data-explorer': 'pane' }, createElement(PanelInstance.Provider, { value: PANE }, inPanel(FilesPanel))),
        ),
      ),
    );
    await flush();
    await flush();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    useStore.getState().setPanelScope(panelScopeKey('files', PANE), undefined);
    inTree(treeOf(PANE), () => resetTreeMemory());
    resetTreeMemory();
    host.remove();
    useMenu.setState({ menu: undefined });
    vi.unstubAllGlobals();
  });

  it('shows each its own machine, and keeps its own selection and folders', async () => {
    expect(rows(side())).toEqual(['/home/a/src/lib', '/home/a/src/main.go']);
    expect(rows(pane())).toEqual(['/home/b/proj', '/home/b/notes.md']);
    expect(useTree.getState().m).toBe('a');
    expect(treeOf(PANE).store.getState().m).toBe('b');
    // Each lists its own machine's folders.
    expect(calls.some((c) => c.url.startsWith('/api/m/b/list'))).toBe(true);

    // A folder opened and a row selected in one change nothing in the other.
    await act(async () => row(pane(), '/home/b/proj').click());
    await flush();
    expect(rows(pane())).toEqual(['/home/b/proj', '/home/b/proj/y.py', '/home/b/notes.md']);
    expect(treeOf(PANE).store.getState().selection).toEqual(['/home/b/proj']);
    expect(useTree.getState().selection).toEqual([]);
    expect(rows(side())).toEqual(['/home/a/src/lib', '/home/a/src/main.go']);

    await act(async () => row(side(), '/home/a/src/main.go').click());
    await flush();
    expect(useTree.getState().selection).toEqual(['/home/a/src/main.go']);
    expect(treeOf(PANE).store.getState().selection).toEqual(['/home/b/proj']);
  });

  it('runs a menu and a rename in the explorer they came from', async () => {
    // The row's menu of the pane's explorer: its New File goes into its tree.
    await act(async () =>
      row(pane(), '/home/b/proj').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })),
    );
    const item = useMenu.getState().menu?.entries.find((e): e is MenuItem => isItem(e) && e.label === t('files.newFile'));
    await act(async () => item!.run!());
    await flush();
    expect(treeOf(PANE).store.getState().edit).toEqual({ kind: 'file', path: '/home/b/proj' });
    expect(useTree.getState().edit).toBeUndefined();
    await act(async () => inTree(treeOf(PANE), () => treeOf(PANE).store.setState({ edit: undefined })));

    // A rename asked in the pane's explorer selects the file there, after it
    // is listed again.
    trees.b['/home/b'] = [d('proj'), f('todo.md')];
    await act(async () => inTree(treeOf(PANE), () => void rename('b', '/home/b/notes.md', 'todo.md')));
    await flush();
    await flush();
    expect(treeOf(PANE).store.getState().selection).toEqual(['/home/b/todo.md']);
    expect(useTree.getState().selection).toEqual([]);
    // (New File opened the folder it was asked in.)
    expect(rows(pane())).toEqual(['/home/b/proj', '/home/b/proj/y.py', '/home/b/todo.md']);
  });

  it('shares what was cut or copied, and gives the decorations the explorer used last', async () => {
    await act(async () =>
      row(side(), '/home/a/src/main.go').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })),
    );
    const cut = useMenu.getState().menu?.entries.find((e): e is MenuItem => isItem(e) && e.label === t('files.cut'));
    await act(async () => cut!.run!());
    for (const tr of allTrees()) expect(tr.store.getState().clipboard).toEqual({ m: 'a', paths: ['/home/a/src/main.go'], cut: true });

    // The sidebar's was drawn first, so it was used first; a press in the
    // pane's makes its folders the ones decorations follow.
    expect(useUsedExplorer.getState().id).toBe(SIDEBAR_TREE);
    expect(useShownDirs.getState().m).toBe('a');
    await act(async () =>
      pane()
        .querySelector('.files-panel')!
        .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })),
    );
    await flush();
    expect(useUsedExplorer.getState().id).toBe(PANE);
    expect(useShownDirs.getState()).toMatchObject({ m: 'b', dirs: ['/home/b'] });
  });

  it('follows the machine of the pane it is in, unpinned', async () => {
    // An explorer in a pane of machine b's layout, while a is shown.
    await act(async () =>
      hub.model.mutate('b', (l) => ({
        ...l,
        workspaces: [
          {
            ...l.workspaces[0],
            tabs: [
              ...l.workspaces[0].tabs,
              { root: { view: { id: 'inb', plugin: 'files', kind: 'panel', panel: 'files' } }, focused: 'view:inb' },
            ],
          },
        ],
      })),
    );
    await flush();
    const el = document.createElement('div');
    document.body.append(el);
    const r = createRoot(el);
    try {
      await act(async () => r.render(createElement(PanelInstance.Provider, { value: 'view:inb' }, inPanel(FilesPanel))));
      await flush();
      await flush();
      expect(useStore.getState().machineId).toBe('a');
      expect(rows(el)).toEqual(['/home/b/proj', '/home/b/notes.md']);
      expect(rows(side())).toEqual(['/home/a/src/lib', '/home/a/src/main.go']);
    } finally {
      await act(async () => r.unmount());
      el.remove();
    }
  });

  it('tracks the locked background machine’s active terminal directory instead of falling back to home', async () => {
    // Move machine b's focused shell q1 into /home/b/proj while machine a stays shown.
    await act(async () =>
      hub.push({
        t: 'snapshot',
        m: 'b',
        terminals: [FakeHub.term('q1', { cwd: '/home/b/proj', foreground: { name: 'zsh', cwd: '/home/b/proj' } })],
      }),
    );
    await flush();
    await flush();
    expect(useStore.getState().machineId).toBe('a');
    expect(treeOf(PANE).store.getState().root).toBe('/home/b/proj');
    expect(rows(pane())).toEqual(['/home/b/proj/y.py']);
  });

  it('keeps the trees of a bounded number of panes', () => {
    for (let i = 0; i < MAX_PANE_TREES + 5; i++) treeOf(`view:extra${i}`);
    const ids = allTrees().map((tr) => tr.id);
    expect(ids).toContain(SIDEBAR_TREE);
    expect(ids.length).toBeLessThanOrEqual(MAX_PANE_TREES + 1);
    expect(ids).toContain(`view:extra${MAX_PANE_TREES + 4}`);
  });
});
