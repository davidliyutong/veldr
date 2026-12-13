// @vitest-environment jsdom
//
// The file explorer's panel (plugins/files): the tree's rows, its root
// following the focused terminal, expanding, the filter, the keyboard, the
// context menu's changes (the hub's routes they call), polling, and
// view-only pages.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../monaco', () => ({ createEditor: vi.fn(), loadMonaco: vi.fn() }));

import { useStore } from '../../../state/store';
import type { MachineState } from '../../../lib/machine';
import { useMenu, isItem, type MenuItem } from '../../../contextMenu';
import { useDialog } from '../../../dialog';
import { isRenameKey, renameKeyHint } from '../../../rowKeys';
import { t } from '../../../i18n';
import { followedDir } from '../../../state/panelScope';
import { FilesPanel } from '../FilesPanel';
import { errorText as filesErrorText, FilesError } from '../api';
import {
  compileFilter,
  crumbs,
  excluded,
  FILTER_SEARCH_MS,
  filterHighlight,
  flushKeptTrees,
  forgetPageTreeMemory,
  fromSettings,
  getScrollMemory,
  poll,
  polledDirs,
  relativePath,
  resetTreeMemory,
  setFilter,
  setFilterRegex,
  setHidden,
  setScrollMemory,
  showRoot,
  shownDirs,
  sortEntries,
  topmost,
  treeRows,
  useTree,
  MAX_EXPANDED,
  MAX_POLLED,
  MAX_TREE_MEMORY,
  type SortOrder,
  type TreeState,
} from '../tree';
import { useSettings } from '../../../settings';
import { readPersistent } from '../../../lib/persistentState';
import {
  badName,
  busy,
  BUSY_AFTER_MS,
  copyInto,
  fileMenuEntries,
  menuFor,
  moveInto,
  openFileMenu,
  openFolderInExplorer,
  rename,
  revealInExplorer,
  trash,
} from '../ops';
import { movedTo, resetMoves, sameFile } from '../moved';
import { registerQuickDiff } from '../quickDiff';
import { actions } from '../../../actions';
import { withPlugins } from '../../../__tests__/fixtures';
import { filesPlugin } from '../index';
import { MAX_BACKOFF_MS, startPolling } from '../poller';
import { closeProperties, selectionText, useProperties } from '../properties';
import { decorationsOf, registerFileDecorations } from '../decorations';
import { GONE_GRACE_MS, SETTLE_MS, watchMessage } from '../gone';
import { FakeHub, settle } from '../../../__tests__/fakeTerms';
import type { RemoteStat } from '../../../lib/files';
import { inPanel } from '../../../__tests__/inPanel';
import * as L from '../../../workbench/layout';
import { tooltipText } from '../../../__tests__/tooltipText';

// The explorer is on (Reveal in Explorer asks).
withPlugins([filesPlugin]);

const f = (name: string, extra: Partial<RemoteStat> = {}): RemoteStat => ({
  name,
  size: 1,
  mode: 0o644,
  mtime: 1,
  is_dir: false,
  ...extra,
});
const d = (name: string) => f(name, { is_dir: true });

/** The machine's files, by directory. */
let tree: Record<string, RemoteStat[]>;
let mtimes: Record<string, number>;
/** Directories whose listing fails. */
let failList: Set<string>;
/** Directories whose listing waits for the promise (hold). */
let held = new Map<string, Promise<void>>();
/** Holds directory p's listings until the function returned is called. */
const hold = (p: string): (() => void) => {
  let release!: () => void;
  held.set(p, new Promise((r) => (release = r)));
  return () => {
    held.delete(p);
    release();
  };
};
/** Answers of the plugin's changes, by action, instead of {paths: []}. */
let answers: Record<string, (body: unknown) => { status: number; json: unknown }>;
const calls: Array<{ method: string; url: string; body?: unknown }> = [];

function stubFetch() {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://x');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url: url.pathname + url.search, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname === '/api/m/m/list') {
      const p = url.searchParams.get('path')!;
      const gate = held.get(p);
      if (gate) await gate;
      if (failList.has(p)) return json({ error: 'io', message: 'input/output error' }, 500);
      if (!tree[p]) return json({ error: 'no such directory' }, 404);
      return json({ dir: { name: p, path: p, is_dir: true }, entries: tree[p] });
    }
    if (url.pathname === '/api/m/m/p/files/stat') {
      return json({
        entries: (body as { paths: string[] }).paths.map((p) => ({
          path: p,
          exists: !!tree[p],
          is_dir: !!tree[p],
          size: 0,
          mtime: mtimes[p] ?? 1,
        })),
      });
    }
    if (url.pathname === '/api/m/m/p/files/find') {
      if (answers.find) {
        const a = answers.find(url.searchParams);
        return json(a.json, a.status);
      }
      const dir = url.searchParams.get('dir') ?? '/';
      const query = url.searchParams.get('query') ?? '';
      const regex = url.searchParams.get('regex') === '1';
      const hidden = url.searchParams.get('hidden') === '1';
      const rawEx = url.searchParams.has('exclude') ? url.searchParams.getAll('exclude') : [];
      const ex = rawEx.length === 1 && rawEx[0] === '' ? [] : rawEx;
      const compiled = compileFilter(query, regex);
      if (compiled.error) return json({ error: 'bad_regex', message: compiled.error }, 400);
      const matches: Array<{ path: string; rel: string; name: string; is_dir?: boolean }> = [];
      const walkFind = (cur: string, relBase: string) => {
        for (const e of tree[cur] ?? []) {
          if ((!hidden && e.name.startsWith('.')) || excluded(ex, e.name)) continue;
          const full = cur === '/' ? `/${e.name}` : `${cur}/${e.name}`;
          const rel = relBase ? `${relBase}/${e.name}` : e.name;
          const ok = compiled.re
            ? compiled.re.test(e.name) || (compiled.matchPath && compiled.re.test(rel))
            : compiled.matchPath
              ? rel.toLowerCase().includes(compiled.needle)
              : e.name.toLowerCase().includes(compiled.needle);
          if (ok) matches.push({ path: full, rel, name: e.name, ...(e.is_dir ? { is_dir: true } : {}) });
          if (e.is_dir) walkFind(full, rel);
        }
      };
      if (compiled.active) walkFind(dir, '');
      return json({ matches });
    }
    const action = url.pathname.replace('/api/m/m/p/files/', '');
    if (answers[action]) {
      const a = answers[action](body);
      return json(a.json, a.status);
    }
    if (url.pathname.startsWith('/api/m/m/p/files/')) return json({ paths: [] });
    return json({});
  });
}

const changes = () =>
  calls.filter((c) => c.method === 'POST' && !c.url.endsWith('/stat')).map((c) => [c.url.replace('/api/m/m/p/files/', ''), c.body]);
const lists = (p?: string) =>
  calls.filter((c) => c.url.startsWith('/api/m/m/list') && (!p || c.url.endsWith(new URLSearchParams({ path: p }).toString()))).length;

describe('a long change', () => {
  it('says that it runs once it ran a second, until it ends', async () => {
    vi.useFakeTimers();
    try {
      useStore.setState({ toasts: [] });
      let end!: () => void;
      const done = busy(
        () => 'Copying x…',
        () => new Promise<void>((r) => (end = r)),
      );
      await vi.advanceTimersByTimeAsync(BUSY_AFTER_MS - 1);
      expect(useStore.getState().toasts).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(useStore.getState().toasts.map((x) => x.msg)).toEqual(['Copying x…']);
      end();
      await done;
      expect(useStore.getState().toasts).toEqual([]);
      // A quick one says nothing.
      await busy(
        () => 'quick',
        async () => {},
      );
      await vi.advanceTimersByTimeAsync(BUSY_AFTER_MS * 2);
      expect(useStore.getState().toasts).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('offers Cancel on cancellable busy toasts and aborts copy without an error toast', async () => {
    vi.useFakeTimers();
    try {
      useStore.setState({ toasts: [] });
      let gotSignal: AbortSignal | undefined;
      vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
        // Whether the name is taken there: it is not.
        if (input.endsWith('/stat'))
          return new Response(JSON.stringify({ entries: [] }), { headers: { 'Content-Type': 'application/json' } });
        gotSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      });
      const done = copyInto('m', ['/a/big'], '/b');
      await vi.advanceTimersByTimeAsync(BUSY_AFTER_MS);
      const toast = useStore.getState().toasts[0];
      expect(toast?.action?.label).toBe(t('files.busy.cancel'));
      toast!.action!.run();
      await done;
      expect(gotSignal?.aborted).toBe(true);
      expect(useStore.getState().toasts).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('openFolderInExplorer opens the folder directly as root, not its parent', () => {
    useTree.setState({ m: 'm', root: '/other', follow: true, dirs: {}, expanded: {} });
    openFolderInExplorer('m', '/home/u/.veldr/collab-config');
    expect(useTree.getState().root).toBe('/home/u/.veldr/collab-config');
    expect(useTree.getState().follow).toBe(false);
  });
});

describe('file tree rows', () => {
  const state = (over: Partial<TreeState>): TreeState => ({
    follow: true,
    hidden: false,
    filter: '',
    filterRegex: false,
    expanded: {},
    dirs: {},
    mtimes: {},
    selection: [],
    root: '/r',
    ...over,
  });

  it('lists folders first, by name as people sort, without hidden files unless shown', () => {
    const dirs = { '/r': { entries: [f('b10'), f('b2'), d('z'), f('.env'), d('a')] }, '/r/a': { entries: [f('x')] } };
    expect(treeRows(state({ dirs })).map((r) => r.name)).toEqual(['a', 'z', 'b2', 'b10']);
    const rows = treeRows(state({ dirs, hidden: true, expanded: { '/r/a': true } }));
    expect(rows.map((r) => [r.path, r.depth])).toEqual([
      ['/r/a', 0],
      ['/r/a/x', 1],
      ['/r/z', 0],
      ['/r/.env', 0],
      ['/r/b2', 0],
      ['/r/b10', 0],
    ]);
  });

  it('filters names, keeping the folders that lead to a match', () => {
    const dirs = {
      '/r': { entries: [d('src'), d('docs'), f('main.go')] },
      '/r/src': { entries: [f('app.go'), f('util.ts')] },
      '/r/docs': { entries: [f('readme.md')] },
    };
    expect(treeRows(state({ dirs, filter: '.GO' })).map((r) => [r.path, r.expanded])).toEqual([
      ['/r/src', true],
      ['/r/src/app.go', false],
      ['/r/main.go', false],
    ]);
  });

  it('shows the row of a new file being named in its folder', () => {
    const dirs = { '/r': { entries: [d('a')] }, '/r/a': { entries: [f('x')] } };
    const rows = treeRows(state({ dirs, expanded: { '/r/a': true }, edit: { kind: 'file', path: '/r/a' } }));
    expect(rows.map((r) => [r.path, r.creating])).toEqual([
      ['/r/a', undefined],
      ['/r/a', 'file'],
      ['/r/a/x', undefined],
    ]);
  });

  it('has paths for the breadcrumb, relative paths and the topmost of a selection', () => {
    expect(crumbs('/home/u/src/app', '/home/u')).toEqual([
      ['/home/u', '~'],
      ['/home/u/src', 'src'],
      ['/home/u/src/app', 'app'],
    ]);
    expect(crumbs('/etc/ssh')).toEqual([
      ['/', '/'],
      ['/etc', 'etc'],
      ['/etc/ssh', 'ssh'],
    ]);
    expect(relativePath('/r', '/r/a/b')).toBe('a/b');
    expect(relativePath('/r', '/r')).toBe('.');
    expect(relativePath('/r', '/other')).toBe('/other');
    expect(topmost(['/r/a', '/r/a/b', '/r/c'])).toEqual(['/r/a', '/r/c']);
    expect(badName('a/b')).toBeDefined();
    expect(badName('..')).toBeDefined();
    expect(badName('ok.txt')).toBeUndefined();
  });

  it('polls the root and the expanded folders below it, at most MAX_POLLED', () => {
    const dirs: TreeState['dirs'] = { '/r': { entries: [] }, '/r/a': { entries: [] }, '/other': { entries: [] } };
    const expanded: TreeState['expanded'] = { '/r/a': true, '/other': true, '/r/unlisted': true };
    expect(polledDirs(state({ dirs, expanded }))).toEqual(['/r', '/r/a']);
    for (let i = 0; i < 300; i++) {
      dirs[`/r/d${i}`] = { entries: [] };
      expanded[`/r/d${i}`] = true;
    }
    expect(polledDirs(state({ dirs, expanded }))).toHaveLength(MAX_POLLED);
  });

  it('shows (and polls) only the folders not in a collapsed or hidden one', () => {
    const dirs: TreeState['dirs'] = {};
    for (const p of ['/r', '/r/a', '/r/a/b', '/r/c/d', '/r/.git', '/r/.git/x', '/r/e']) dirs[p] = { entries: [] };
    // /r/c is collapsed, /r/.git hidden.
    const expanded: TreeState['expanded'] = {
      '/r/a': true,
      '/r/a/b': true,
      '/r/c/d': true,
      '/r/.git': true,
      '/r/.git/x': true,
      '/r/e': true,
    };
    expect(shownDirs(state({ expanded }))).toEqual(['/r', '/r/a', '/r/a/b', '/r/e']);
    expect(polledDirs(state({ dirs, expanded }))).toEqual(['/r', '/r/a', '/r/a/b', '/r/e']);
    expect(shownDirs(state({ expanded, hidden: true }))).toEqual(['/r', '/r/a', '/r/a/b', '/r/.git', '/r/.git/x', '/r/e']);
  });

  it('polls one at a time, and less often after failures', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let fail = false;
      let done = () => {};
      const stop = startPolling(1000, () => {
        calls++;
        if (fail) return Promise.reject(new Error('offline'));
        return new Promise<void>((r) => (done = r));
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(1);
      // Still running: no other poll starts.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(1);
      done();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(2);
      // Failures double the wait: 2 s, then 4 s.
      fail = true;
      done();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(1999);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(4);
      await vi.advanceTimersByTimeAsync(3999);
      expect(calls).toBe(4);
      fail = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(5);
      done();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(6);
      stop();
      done();
      await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);
      expect(calls).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('merges decorations of providers', () => {
    const off1 = registerFileDecorations((_m, dir) => (dir === '/r' ? { a: { color: 'red', badge: 'M' } } : undefined));
    const off2 = registerFileDecorations(() => ({ a: { badge: 'U' } }));
    expect(decorationsOf('m', '/r')).toEqual({ a: { color: 'red', badge: 'U' } });
    off1();
    off2();
    expect(decorationsOf('m', '/r')).toEqual({});
  });

  it('sorts in the order set', () => {
    const entries = [f('b.txt', { mtime: 3 }), d('z'), f('a.md', { mtime: 5 }), d('c'), f('a10.txt', { mtime: 1 })];
    const names = (o: SortOrder) => sortEntries(entries, o).map((e) => e.name);
    expect(names('default')).toEqual(['c', 'z', 'a.md', 'a10.txt', 'b.txt']);
    expect(names('mixed')).toEqual(['a.md', 'a10.txt', 'b.txt', 'c', 'z']);
    expect(names('filesFirst')).toEqual(['a.md', 'a10.txt', 'b.txt', 'c', 'z']);
    expect(names('type')).toEqual(['c', 'z', 'a.md', 'a10.txt', 'b.txt']);
    expect(names('modified')).toEqual(['c', 'z', 'a.md', 'b.txt', 'a10.txt']);
  });

  it('leaves out the names excluded, and does not poll in excluded folders', () => {
    const exclude = ['.git', '**/node_modules', '*.pyc', '[Tt]humbs.db', 'x?'];
    for (const [name, out] of [
      ['.git', true],
      ['node_modules', true],
      ['a.pyc', true],
      ['thumbs.db', true],
      ['xy', true],
      ['xyz', false],
      ['.github', false],
      ['a.pyc.txt', false],
    ] as const)
      expect(excluded(exclude, name), name).toBe(out);
    const dirs = { '/r': { entries: [d('node_modules'), d('src'), f('Thumbs.db')] }, '/r/node_modules': { entries: [f('x')] } };
    const s = state({ dirs, exclude, expanded: { '/r/node_modules': true, '/r/src': true } });
    expect(treeRows(s).map((r) => r.name)).toEqual(['src']);
    expect(shownDirs(s)).toEqual(['/r', '/r/src']);
  });

  it('takes its switches from the settings unless this browser chose', () => {
    const values = useSettings.getState().values;
    try {
      localStorage.clear();
      useSettings.setState({
        values: {
          ...values,
          'files.showHidden': { value: true, source: 'global' },
          'files.followFocus': { value: false, source: 'global' },
        },
      });
      expect(fromSettings()).toMatchObject({ hidden: true, follow: false, sort: 'default' });
      expect(useTree.getState()).toMatchObject({ hidden: true, follow: false });
      setHidden(false);
      useSettings.setState({ values: { ...useSettings.getState().values, 'files.sortOrder': { value: 'mixed', source: 'global' } } });
      expect(useTree.getState()).toMatchObject({ hidden: false, follow: false, sort: 'mixed' });
    } finally {
      localStorage.clear();
      useSettings.setState({ values });
    }
  });

  it('uses platform-native rename keys: Enter on macOS and F2 on Windows/Linux', () => {
    expect(renameKeyHint(true)).toBe('↩');
    expect(renameKeyHint(false)).toBe('F2');
    expect(isRenameKey({ key: 'Enter' }, true)).toBe(true);
    expect(isRenameKey({ key: 'F2' }, true)).toBe(false);
    expect(isRenameKey({ key: 'F2' }, false)).toBe(true);
    expect(isRenameKey({ key: 'Enter' }, false)).toBe(false);
    expect(isRenameKey({ key: 'Enter', metaKey: true }, true)).toBe(false);
  });

  it('tells a refusal from read-only file system errors', () => {
    expect(filesErrorText(new FilesError('forbidden', 'not allowed'))).toBe(t('files.error.forbidden'));
    expect(filesErrorText(new FilesError('read_only_fs', 'EROFS: read-only file system'))).toBe(t('files.error.read_only_fs'));
    expect(filesErrorText(new FilesError('read_only', 'EROFS: read-only file system'))).toBe(t('files.error.read_only_fs'));
  });
});

describe('FilesPanel', () => {
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  const rows = () => [...host.querySelectorAll<HTMLElement>('.files-row')].map((r) => r.dataset.path ?? '(new)');
  const row = (p: string) => host.querySelector<HTMLElement>(`.files-row[data-path="${p}"]`)!;
  const treeEl = () => host.querySelector<HTMLElement>('.files-tree')!;
  const key = (k: string, o: KeyboardEventInit = {}) =>
    act(async () => {
      treeEl().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...o }));
    });
  const flush = () => act(async () => settle());
  /** Opens a tab of its own for a new terminal in cwd. */
  const openTab = async (id: string, cwd: string) => {
    const rec = FakeHub.term(id, { cwd });
    hub.machines.get('m')!.terminals.push(rec);
    await act(async () => {
      hub.event('m', 'created', id, rec);
      hub.model.mutate('m', (l) => {
        const ws = l.workspaces[0];
        return { ...l, workspaces: [{ ...ws, tabs: [...ws.tabs, { root: { terminal: id }, focused: id }], selected: ws.tabs.length }] };
      });
    });
    await flush();
  };
  /** Makes el scroll as a browser does, clientHeight high: its scroll
   * position stays within its rows (layout clamps it when they get shorter,
   * before a read of it returns), and a scroll event follows each move. */
  const scrollLikeBrowser = (el: HTMLElement, clientHeight: number) => {
    let top = 0;
    const move = (v: number) => {
      const height = parseFloat(el.querySelector<HTMLElement>('.files-rows')!.style.height) || 0;
      const was = top;
      top = Math.max(0, Math.min(v, height - clientHeight));
      if (top !== was) setTimeout(() => el.dispatchEvent(new Event('scroll')));
    };
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => {
        move(top);
        return top;
      },
      set: move,
    });
    // Layout happens whether or not anything reads the position.
    new MutationObserver(() => move(top)).observe(el, { subtree: true, childList: true, attributes: true });
  };
  /** The height of a row of the tree. */
  const rowHeight = () => parseFloat(host.querySelector<HTMLElement>('.files-rows')!.style.height) / treeRows(useTree.getState()).length;
  const menuItem = (label: string) => useMenu.getState().menu?.entries.find((e): e is MenuItem => isItem(e) && e.label === label);
  const confirm = async (ok: boolean) => {
    const req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    await act(async () => (req as { resolve(ok: boolean): void }).resolve(ok));
    await flush();
  };

  beforeEach(async () => {
    tree = {
      '/home/u/src': [d('lib'), f('main.go'), f('.hidden')],
      '/home/u/src/lib': [f('a.go'), f('b.go')],
      '/home/u': [d('src')],
    };
    mtimes = {};
    failList = new Set();
    held = new Map();
    answers = {};
    calls.length = 0;
    resetMoves();
    stubFetch();
    hub = new FakeHub();
    hub.machine('m', [FakeHub.term('p1', { cwd: '/home/u/src' })], {
      version: 2,
      workspaces: [{ id: 'w1w1w1w1', name: 'one', cwd: '', tabs: [{ root: { terminal: 'p1' }, focused: 'p1' }], selected: 0 }],
      selected: 0,
    });
    hub.install();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    s.selectMachine('m');
    hub.model.subscribe('m');
    await settle();
    useTree.setState({
      m: undefined,
      root: undefined,
      follow: true,
      hidden: false,
      filter: '',
      filterRegex: false,
      filterSearch: undefined,
      expanded: {},
      dirs: {},
      mtimes: {},
      selection: [],
      clipboard: undefined,
      edit: undefined,
      cursor: undefined,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(inPanel(FilesPanel)));
    await flush();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    resetTreeMemory();
    host.remove();
    useMenu.setState({ menu: undefined });
    useDialog.setState({ current: undefined });
    vi.unstubAllGlobals();
  });

  it("is rooted at the focused terminal's directory, and expands folders", async () => {
    expect(followedDir()).toBe('/home/u/src');
    expect(useTree.getState().root).toBe('/home/u/src');
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/main.go']);
    expect([...host.querySelectorAll('.path-bar-crumb')].map((b) => b.textContent)).toEqual(['~', 'src']);
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/lib/a.go', '/home/u/src/lib/b.go', '/home/u/src/main.go']);
    // Hidden files on.
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('files.showHidden')}"]`)!.click());
    expect(rows()).toContain('/home/u/src/.hidden');
    // A crumb roots the tree there and stops following.
    await act(async () => host.querySelectorAll<HTMLButtonElement>('.path-bar-crumb')[0].click());
    await flush();
    expect(useTree.getState()).toMatchObject({ root: '/home/u', follow: false });
    expect(rows()[0]).toBe('/home/u/src');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => setFilter('zzz'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(FILTER_SEARCH_MS)));
    expect(host.textContent).toContain(t('files.noMatch'));
  });

  it('moves with the keyboard and renames with F2', async () => {
    await key('ArrowDown');
    expect(useTree.getState().cursor).toBe('/home/u/src/lib');
    await key('ArrowRight');
    await flush();
    expect(rows()).toHaveLength(4);
    await key('ArrowDown');
    expect(useTree.getState().selection).toEqual(['/home/u/src/lib/a.go']);
    await key('ArrowDown', { shiftKey: true });
    expect(useTree.getState().selection).toEqual(['/home/u/src/lib/a.go', '/home/u/src/lib/b.go']);
    await key('ArrowLeft');
    expect(useTree.getState().cursor).toBe('/home/u/src/lib');
    await key('ArrowLeft');
    expect(rows()).toHaveLength(2);
    await key('ArrowDown');
    await key('F2');
    const input = host.querySelector<HTMLInputElement>('.files-row input')!;
    expect(input.value).toBe('main.go');
    await act(async () => {
      input.value = 'app.go';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    expect(changes()).toEqual([['rename', { path: '/home/u/src/main.go', to: '/home/u/src/app.go' }]]);
  });

  it('moves to the trash with Delete, and deletes for good with Shift+Delete after asking', async () => {
    await key('End');
    await key('Delete');
    await flush();
    expect(changes()).toEqual([['trash', { paths: ['/home/u/src/main.go'] }]]);
    await key('Delete', { shiftKey: true });
    await confirm(false);
    expect(changes()).toHaveLength(1);
    await key('Delete', { shiftKey: true });
    await confirm(true);
    expect(changes()[1]).toEqual(['remove', { paths: ['/home/u/src/main.go'] }]);
  });

  it("offers the context menu's changes, which call the hub", async () => {
    await act(async () => {
      row('/home/u/src/main.go').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 }));
    });
    expect(menuItem(t('files.rename'))).toBeDefined();
    await act(async () => menuItem(t('files.copy'))!.run!());
    expect(useTree.getState().clipboard).toEqual({ m: 'm', paths: ['/home/u/src/main.go'], cut: false });
    // Paste into a folder.
    await act(async () => {
      row('/home/u/src/lib').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await act(async () => menuItem(t('files.paste'))!.run!());
    await flush();
    expect(changes()).toEqual([['copy', { paths: ['/home/u/src/main.go'], dir: '/home/u/src/lib' }]]);
    // A new folder in it, named in the tree.
    await act(async () => menuItem(t('files.newFolder'))!.run!());
    await flush();
    const input = host.querySelector<HTMLInputElement>('.files-row.editing input')!;
    await act(async () => {
      input.value = 'pkg';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    expect(changes()[1]).toEqual(['mkdir', { path: '/home/u/src/lib/pkg' }]);
    // Cut and paste is a move.
    await act(async () => {
      row('/home/u/src/main.go').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await act(async () => menuItem(t('files.cut'))!.run!());
    await key('ArrowUp');
    await act(async () => treeEl().dispatchEvent(new Event('paste', { bubbles: true, cancelable: true })));
    await flush();
    expect(changes()[2]).toEqual(['move', { paths: ['/home/u/src/main.go'], dir: '/home/u/src/lib' }]);
    expect(useTree.getState().clipboard).toBeUndefined();
    // Delete Permanently asks first.
    await act(async () => {
      row('/home/u/src/main.go').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await act(async () => menuItem(t('files.deletePermanently'))!.run!());
    await confirm(true);
    expect(changes()[3]).toEqual(['remove', { paths: ['/home/u/src/main.go'] }]);
  });

  it("says in a row's tooltip (the kit's, no native title) what it takes, which a viewer is not told", async () => {
    expect(row('/home/u/src/main.go').hasAttribute('title')).toBe(false);
    expect(tooltipText(row('/home/u/src/main.go'))).toBe(t('files.fileHint', { path: '/home/u/src/main.go' }));
    expect(tooltipText(row('/home/u/src/lib'))).toBe(t('files.folderHint', { path: '/home/u/src/lib' }));
    await act(async () => useStore.getState().setViewOnly(true));
    expect(tooltipText(row('/home/u/src/main.go'))).toBe('/home/u/src/main.go');
  });

  it('keeps New File and Select in its header, its view in the "⋯" and the empty space’s menu, the machine and folder in its scope row', async () => {
    const header = host.querySelector<HTMLElement>('[data-panel-header]')!;
    // The fixed group: New File ("+") and Select; the panel's own actions
    // (New Folder, Collapse Folders, hidden files, following, Refresh)
    // before them, folding by priority into the "⋯", whose menu has them.
    const labels = [...header.querySelectorAll<HTMLButtonElement>('.ui-action-bar button')].map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual([
      t('files.newFolder'),
      t('files.collapseAll'),
      t('files.showHidden'),
      t('files.follow'),
      t('files.refresh'),
      t('files.newFile'),
      t('ui.selection.select'),
      t('ui.more'),
    ]);
    expect(header.querySelector(`button[aria-label="${t('files.follow')}"]`)!.getAttribute('aria-pressed')).toBe('true');
    const view = [t('files.refresh'), t('files.collapseAll'), t('files.showHidden'), t('files.follow')];
    await act(async () => header.querySelector<HTMLButtonElement>('[data-action-more]')!.click());
    const more = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((i) => i.label);
    for (const l of view) expect(more).toContain(l);
    await act(async () => treeEl().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    for (const l of view) expect(menuItem(l)).toBeDefined();
    await act(async () => menuItem(t('files.showHidden'))!.run!());
    expect(rows()).toContain('/home/u/src/.hidden');
    // The scope row: the machine (following), then the folder's crumbs.
    const tools = header.querySelector<HTMLElement>('.ui-panel-header-tools')!;
    expect(tools.querySelector('.ui-scope')!.textContent).toBe('m');
    expect([...tools.querySelectorAll('.path-bar-crumb')].map((b) => b.textContent)).toEqual(['~', 'src']);
    // New File: a row to name it in, in the folder shown.
    await act(async () => header.querySelector<HTMLButtonElement>(`button[aria-label="${t('files.newFile')}"]`)!.click());
    expect(useTree.getState().edit).toEqual({ kind: 'file', path: '/home/u/src' });
  });

  it('checks rows without opening them in the selection mode, its bar acting on them, Escape ending it', async () => {
    const opened = () => L.pluginViews(hub.model.layout('m')!.workspaces[0], 'files', 'editor').length;
    const select = () => host.querySelector<HTMLButtonElement>('[data-select-toggle]')!;
    await act(async () => select().click());
    expect(select().getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelectorAll('.files-row .tree-check')).toHaveLength(2);
    await act(async () => row('/home/u/src/main.go').click());
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    // Checked, not previewed, not expanded.
    expect(useTree.getState().selection.sort()).toEqual(['/home/u/src/lib', '/home/u/src/main.go']);
    expect(opened()).toBe(0);
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/main.go']);
    expect(row('/home/u/src/main.go').querySelector('.tree-check')!.getAttribute('data-check')).toBe('on');
    const bar = host.querySelector<HTMLElement>('.files-panel .ui-selection-bar')!;
    expect(bar.textContent).toContain(t('ui.selection.count', { n: 2 }));
    expect(bar.querySelector(`button[aria-label="${t('files.trash')}"]`)).not.toBeNull();
    // A press on the empty space keeps what is checked.
    await act(async () => treeEl().click());
    expect(useTree.getState().selection).toHaveLength(2);
    // Select All, with every row shown checked, unchecks them, then checks
    // them all again; Escape ends the mode, unchecked.
    await act(async () => bar.querySelector<HTMLInputElement>('[data-select-all]')!.click());
    expect(useTree.getState().selection).toHaveLength(0);
    await act(async () => host.querySelector<HTMLInputElement>('.files-panel [data-select-all]')!.click());
    expect(useTree.getState().selection).toHaveLength(2);
    await key('Escape');
    expect(select().getAttribute('aria-pressed')).toBe('false');
    expect(useTree.getState().selection).toEqual([]);
    expect(host.querySelector('.files-row .tree-check')).toBeNull();
  });

  it('draws placeholder rows while the folder is first listed', async () => {
    await act(async () => root.unmount());
    resetTreeMemory();
    useTree.setState({ m: undefined, root: undefined, dirs: {}, expanded: {} });
    const release = hold('/home/u/src');
    root = createRoot(host);
    await act(async () => root.render(inPanel(FilesPanel)));
    expect(host.querySelector('[data-placeholder-rows]')).not.toBeNull();
    expect(treeEl().getAttribute('aria-busy')).toBe('true');
    release();
    await flush();
    expect(host.querySelector('[data-placeholder-rows]')).toBeNull();
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/main.go']);
  });

  it('opens Properties in a popover anchored on the row', async () => {
    await act(async () => row('/home/u/src/main.go').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await act(async () => menuItem(t('files.properties'))!.run!());
    expect(useProperties.getState().req?.anchor).toBe(row('/home/u/src/main.go'));
    closeProperties();
  });

  it('offers no changes when view only', async () => {
    await act(async () => useStore.getState().setViewOnly(true));
    const labels = menuFor('m', ['/home/u/src/main.go'], () => false)
      .filter(isItem)
      .map((e) => e.label);
    expect(labels).toContain(t('files.copyPath'));
    for (const l of ['files.rename', 'files.trash', 'files.deletePermanently', 'files.newFile', 'files.cut', 'files.paste'] as const) {
      expect(labels).not.toContain(t(l));
    }
    await key('ArrowDown');
    await key('Delete');
    await key('F2');
    expect(changes()).toEqual([]);
    expect(host.querySelector('.files-row input')).toBeNull();
  });

  it('lists a folder again when a poll sees it changed', async () => {
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    await act(async () => poll());
    await flush();
    // The first poll sets the times and lists once more (the listing may be older).
    const after = lists();
    await act(async () => poll());
    await flush();
    expect(lists()).toBe(after);
    tree['/home/u/src/lib'] = [...tree['/home/u/src/lib'], f('c.go')];
    mtimes['/home/u/src/lib'] = 2;
    await act(async () => poll());
    await flush();
    expect(rows()).toContain('/home/u/src/lib/c.go');
    // A folder removed is dropped.
    delete tree['/home/u/src/lib'];
    await act(async () => poll());
    await flush();
    expect(useTree.getState().expanded['/home/u/src/lib']).toBeUndefined();
  });

  it('asks for the times in the body of a POST', async () => {
    await act(async () => poll());
    const stat = calls.find((c) => c.url.startsWith('/api/m/m/p/files/stat'))!;
    expect(stat).toMatchObject({ method: 'POST', url: '/api/m/m/p/files/stat', body: { paths: ['/home/u/src'] } });
  });

  it('keeps a folder listed when listing it again fails, and tries again', async () => {
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    await act(async () => poll());
    await flush();
    mtimes['/home/u/src/lib'] = 2;
    failList.add('/home/u/src/lib');
    await act(async () => poll());
    await flush();
    expect(rows()).toContain('/home/u/src/lib/a.go');
    expect(useTree.getState().dirs['/home/u/src/lib'].error).toBeTruthy();
    // The time is recorded only once a listing succeeds: the next poll lists again.
    expect(useTree.getState().mtimes['/home/u/src/lib']).not.toBe(2);
    const before = lists('/home/u/src/lib');
    failList.clear();
    tree['/home/u/src/lib'] = [...tree['/home/u/src/lib'], f('c.go')];
    await act(async () => poll());
    await flush();
    expect(lists('/home/u/src/lib')).toBe(before + 1);
    expect(rows()).toContain('/home/u/src/lib/c.go');
    expect(useTree.getState().mtimes['/home/u/src/lib']).toBe(2);
    await act(async () => poll());
    await flush();
    expect(lists('/home/u/src/lib')).toBe(before + 1);
  });

  it('says nothing of a listing that failed once, and why one failed again or left nothing to show', async () => {
    const note = () => host.querySelector('[role="alert"] .ui-error-body')?.textContent;
    await act(async () => poll());
    await flush();
    // The root changes (an archive unpacked into it) and its listing fails
    // once: the entries stay, without a word.
    mtimes['/home/u/src'] = 2;
    failList.add('/home/u/src');
    await act(async () => poll());
    await flush();
    expect(rows()).toContain('/home/u/src/main.go');
    expect(note()).toBeUndefined();
    // Again: it says why, the entries still there.
    await act(async () => poll());
    await flush();
    expect(rows()).toContain('/home/u/src/main.go');
    expect(note()).toBe(t('error.io'));
    // Once it answers, the error goes: the folder unchanged since is listed
    // again, as a failed listing forgot its time.
    failList.clear();
    await act(async () => poll());
    await flush();
    expect(note()).toBeUndefined();
    expect(useTree.getState().mtimes['/home/u/src']).toBe(2);
    // A listing started otherwise (Refresh) that fails is tried again by the next poll.
    failList.add('/home/u/src');
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('files.refresh')}"]`)!.click());
    await flush();
    failList.clear();
    const before = lists('/home/u/src');
    await act(async () => poll());
    await flush();
    expect(lists('/home/u/src')).toBe(before + 1);
    expect(useTree.getState().dirs['/home/u/src'].error).toBeUndefined();
  });

  it('polls a folder whose first listing failed, and an empty one', async () => {
    failList.add('/home/u/src/lib');
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/main.go']);
    failList.clear();
    await act(async () => poll());
    await flush();
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/lib/a.go', '/home/u/src/lib/b.go', '/home/u/src/main.go']);
    // Emptied, then filled again: still polled.
    tree['/home/u/src/lib'] = [];
    mtimes['/home/u/src/lib'] = 2;
    await act(async () => poll());
    await flush();
    expect(useTree.getState().dirs['/home/u/src/lib'].entries).toEqual([]);
    tree['/home/u/src/lib'] = [f('out.txt')];
    mtimes['/home/u/src/lib'] = 3;
    await act(async () => poll());
    await flush();
    expect(rows()).toContain('/home/u/src/lib/out.txt');
  });

  it('says that an empty root is empty', async () => {
    tree['/home/u/src'] = [];
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('files.refresh')}"]`)!.click());
    await flush();
    expect(host.textContent).toContain(t('files.emptyDir'));
  });

  it('refreshes the folders shown, not every folder seen', async () => {
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    await act(async () => row('/home/u/src/lib').click()); // collapsed again
    await flush();
    calls.length = 0;
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('files.refresh')}"]`)!.click());
    await flush();
    expect(lists()).toBe(1);
    expect(lists('/home/u/src')).toBe(1);
  });

  it('keeps what is below a new root only, and clears the selection', async () => {
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    await act(async () =>
      useTree.setState((s) => ({ dirs: { ...s.dirs, '/elsewhere': { entries: [] } }, mtimes: { '/elsewhere': 1, '/home/u/src': 1 } })),
    );
    await key('End');
    expect(useTree.getState().selection).toEqual(['/home/u/src/main.go']);
    // The root moves (a crumb): what was selected is no longer acted on.
    await act(async () => host.querySelectorAll<HTMLButtonElement>('.path-bar-crumb')[0].click());
    await flush();
    const s = useTree.getState();
    expect(s).toMatchObject({ root: '/home/u', selection: [], cursor: undefined });
    expect(Object.keys(s.dirs).sort()).toEqual(['/home/u', '/home/u/src/lib']);
    expect(Object.keys(s.mtimes)).toEqual([]);
    await key('Delete');
    await flush();
    expect(changes()).toEqual([]);
    // Many folders opened elsewhere: the oldest outside the root are forgotten.
    const expanded: TreeState['expanded'] = {};
    for (let i = 0; i < MAX_EXPANDED + 10; i++) expanded[`/other/d${i}`] = true;
    await act(async () => useTree.setState({ expanded: { ...expanded, '/home/u/x': true } }));
    await act(async () => showRoot('m', '/home'));
    const kept = Object.keys(useTree.getState().expanded);
    expect(kept).toHaveLength(MAX_EXPANDED);
    expect(kept).toContain('/home/u/x');
    expect(kept).not.toContain('/other/d0');
  });

  it('acts on a selection of several rows: opens its files, and takes what applies to them all', async () => {
    const open = vi.spyOn(actions, 'openView').mockResolvedValue('view:x');
    try {
      await act(async () => row('/home/u/src/lib').click());
      await flush();
      await act(async () =>
        useTree.setState({
          selection: ['/home/u/src/lib/a.go', '/home/u/src/main.go', '/home/u/src/lib'],
          cursor: '/home/u/src/main.go',
        }),
      );
      await key('Enter');
      await flush();
      expect(open.mock.calls.map((c) => c[1].path)).toEqual(['/home/u/src/lib/a.go', '/home/u/src/main.go']);
      const isDir = (p: string) => p === '/home/u/src/lib';
      const labels = menuFor('m', ['/home/u/src/main.go', '/home/u/src/lib'], isDir)
        .filter(isItem)
        .map((e) => e.label);
      for (const l of [
        'files.open',
        'files.openToSide',
        'files.cut',
        'files.copy',
        'files.copyPath',
        'files.download',
        'files.trash',
        'files.newFile',
      ] as const)
        expect(labels).toContain(t(l));
      for (const l of ['files.quickLook', 'files.openInTerminal', 'files.rename'] as const) expect(labels).not.toContain(t(l));
    } finally {
      open.mockRestore();
    }
  });

  it('counts the rows selected under the tree once there are several, and shows their Properties', async () => {
    const status = () => host.querySelector<HTMLElement>('.files-status');
    expect(status()).toBeNull();
    await act(async () => useTree.setState({ selection: ['/home/u/src/main.go'] }));
    expect(status()).toBeNull();
    // lib/a.go is in a collapsed folder: not shown, not counted.
    await act(async () => useTree.setState({ selection: ['/home/u/src/main.go', '/home/u/src/lib', '/home/u/src/lib/a.go'] }));
    expect(status()?.getAttribute('role')).toBe('status');
    expect(status()?.textContent).toBe(selectionText({ files: 1, folders: 1 }));
    answers.usage = (b) => ({
      status: 200,
      json: {
        items: (b as { paths: string[] }).paths.map((path) => ({ path, exists: true, size: 1, mtime: 1 })),
        files: 3,
        dirs: 1,
        links: 0,
        others: 0,
        size: 3,
        disk: 0,
        skipped: 0,
        unreadable: 0,
      },
    });
    try {
      await act(async () =>
        status()!
          .querySelector<HTMLButtonElement>(`button[aria-label="${t('files.properties')}"]`)!
          .click(),
      );
      await flush();
      expect(changes().at(-1)).toEqual(['usage', { paths: ['/home/u/src/main.go', '/home/u/src/lib'] }]);
    } finally {
      closeProperties();
    }
  });

  it('asks before moving to the trash when the setting says so', async () => {
    const values = useSettings.getState().values;
    await act(async () => useSettings.setState({ values: { ...values, 'files.confirmTrash': { value: true, source: 'global' } } }));
    try {
      let done!: Promise<unknown>;
      await act(async () => {
        done = trash('m', ['/home/u/src/main.go']);
      });
      await flush();
      expect((useDialog.getState().current as { title?: string })?.title).toBe(t('files.confirm.trashTitle'));
      await confirm(false);
      await act(async () => void (await done));
      expect(changes()).toEqual([]);
      await act(async () => {
        done = trash('m', ['/home/u/src/main.go']);
      });
      await flush();
      await confirm(true);
      await act(async () => void (await done));
      expect(changes()).toEqual([['trash', { paths: ['/home/u/src/main.go'] }]]);
    } finally {
      await act(async () => useSettings.setState({ values }));
    }
  });

  it('offers Open Changes for a file version control marks as changed', async () => {
    const opened: string[] = [];
    let offDiff!: () => void;
    let offDeco!: () => void;
    await act(async () => {
      offDiff = registerQuickDiff({ follow: () => () => {}, original: async () => undefined, openChanges: (_m, p) => opened.push(p) });
      offDeco = registerFileDecorations((_m, dir) =>
        dir === '/home/u/src' ? { 'main.go': { badge: 'M' }, lib: { badge: '•' } } : undefined,
      );
    });
    try {
      const item = (p: string) =>
        menuFor('m', [p], () => false).find((e): e is MenuItem => isItem(e) && e.label === t('files.openChangesItem'));
      expect(item('/home/u/src/lib/a.go')).toBeUndefined();
      item('/home/u/src/main.go')!.run!();
      expect(opened).toEqual(['/home/u/src/main.go']);
    } finally {
      await act(async () => {
        offDeco();
        offDiff();
      });
    }
  });

  it('shares its file entries and reveals a path in the tree', async () => {
    const labels = fileMenuEntries('m', ['/home/u/src/lib/b.go'])
      .filter(isItem)
      .map((e) => e.label);
    expect(labels).toEqual(
      [
        'files.open',
        'files.openToSide',
        'files.quickLook',
        'files.openInTerminal',
        'files.copyPath',
        'files.copyRelativePath',
        'files.download',
        'files.revealInExplorer',
      ].map((k) => t(k as Parameters<typeof t>[0])),
    );
    expect(
      fileMenuEntries('m', ['/a', '/b'], { reveal: false })
        .filter(isItem)
        .map((e) => e.label),
    ).not.toContain(t('files.quickLook'));
    await act(async () => useStore.getState().setPanel(undefined));
    await act(async () => revealInExplorer('m', '/home/u/src/lib/b.go'));
    await flush();
    expect(useStore.getState().panel).toBe('files');
    expect(useTree.getState()).toMatchObject({ root: '/home/u/src', cursor: '/home/u/src/lib/b.go', selection: ['/home/u/src/lib/b.go'] });
    expect(rows()).toContain('/home/u/src/lib/b.go');
    // Outside the root: the tree stops following and shows its folder.
    await act(async () => revealInExplorer('m', '/home/u/src'));
    await flush();
    expect(useTree.getState()).toMatchObject({ root: '/home/u', follow: false, selection: ['/home/u/src'] });
  });

  it('pastes into the root when the cursor is not a row', async () => {
    await key('End');
    await key('c', { metaKey: true, ctrlKey: true });
    await act(async () => useTree.setState({ cursor: '/elsewhere/gone', selection: [] }));
    const kev = new KeyboardEvent('keydown', { key: 'v', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => treeEl().dispatchEvent(kev));
    expect(kev.defaultPrevented).toBe(false);
    await act(async () => treeEl().dispatchEvent(new Event('paste', { bubbles: true, cancelable: true })));
    await flush();
    expect(changes()).toEqual([['copy', { paths: ['/home/u/src/main.go'], dir: '/home/u/src' }]]);
  });

  it('draws file-type icons, indent guides and the filter’s match', async () => {
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    expect(row('/home/u/src/lib').querySelector('svg.file-icon')?.getAttribute('data-icon')).toBe('folder.lib');
    expect(row('/home/u/src/main.go').querySelector('svg.file-icon')?.getAttribute('data-icon')).toBe('go');
    expect(row('/home/u/src/lib/a.go').querySelectorAll('.tree-guide')).toHaveLength(1);
    await act(async () => setFilter('ai'));
    expect(row('/home/u/src/main.go').querySelector('mark')?.textContent).toBe('ai');
  });

  it('pages, selects all and goes to a row by typing its name', async () => {
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    await key('PageDown');
    expect(useTree.getState().cursor).toBe('/home/u/src/main.go');
    await key('a', { metaKey: true, ctrlKey: false });
    await key('a', { ctrlKey: true, metaKey: false });
    expect(useTree.getState().selection).toEqual([
      '/home/u/src/lib',
      '/home/u/src/lib/a.go',
      '/home/u/src/lib/b.go',
      '/home/u/src/main.go',
    ]);
    await key('b');
    expect(useTree.getState()).toMatchObject({ cursor: '/home/u/src/lib/b.go', selection: ['/home/u/src/lib/b.go'] });
  });

  it('clears the selection with Escape after the clipboard and the filter, and with a click on empty space', async () => {
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    await key('a', { metaKey: true, ctrlKey: false });
    await key('a', { ctrlKey: true, metaKey: false });
    await act(async () => useTree.setState({ clipboard: { m: 'm', paths: ['/home/u/src/main.go'], cut: false } }));
    await key('Escape');
    expect(useTree.getState().clipboard).toBeUndefined();
    expect(useTree.getState().selection).toHaveLength(4);
    await key('Escape');
    expect(useTree.getState().selection).toEqual([]);
    // The keyboard stays on its row.
    expect(useTree.getState().cursor).toBeDefined();
    // Ctrl+Space adds the keyboard's row, and takes it out again.
    await key(' ', { ctrlKey: true });
    expect(useTree.getState().selection).toEqual([useTree.getState().cursor]);
    await act(async () =>
      row('/home/u/src/main.go').dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true, ctrlKey: true })),
    );
    expect(useTree.getState().selection.length).toBeGreaterThan(0);
    await act(async () => treeEl().dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(useTree.getState().selection).toEqual([]);
  });

  it('selects the rows a band dragged from empty space covers, and Escape puts the selection back', async () => {
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    const el = treeEl();
    Object.defineProperty(el, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
    const height = Number.parseFloat(row('/home/u/src/lib').style.height);
    const at = (type: string, target: EventTarget, y: number) =>
      act(
        async () =>
          void target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 150, clientY: y })),
      );
    const shown = rows();
    // From below the last row up into the second one.
    await at('pointerdown', el, shown.length * height + 30);
    await at('pointermove', window, height * 1.5);
    expect(useTree.getState().selection).toEqual(shown.slice(1));
    expect(host.querySelector('.ui-marquee')).not.toBeNull();
    await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(useTree.getState().selection).toEqual(['/home/u/src/lib']);
    expect(host.querySelector('.ui-marquee')).toBeNull();
    // A press on a row drags the row, not a band.
    await at('pointerdown', row('/home/u/src/main.go'), 5);
    await at('pointermove', window, 80);
    await at('pointerup', window, 80);
    expect(useTree.getState().selection).toEqual(['/home/u/src/lib']);
  });

  it('keeps a cut on the clipboard until it is moved', async () => {
    const main = '/home/u/src/main.go';
    await key('End');
    await key('x', { metaKey: true, ctrlKey: true });
    // The move fails: the clipboard stays.
    answers.move = () => ({ status: 400, json: { error: 'failed', message: 'cross-device' } });
    await act(async () => row('/home/u/src/lib').click());
    await act(async () => treeEl().dispatchEvent(new Event('paste', { bubbles: true, cancelable: true })));
    await flush();
    expect(changes()).toEqual([['move', { paths: [main], dir: '/home/u/src/lib' }]]);
    expect(useTree.getState().clipboard).toEqual({ m: 'm', paths: [main], cut: true });
    // Some fail: those stay.
    await act(async () => useTree.setState({ clipboard: { m: 'm', paths: [main, '/home/u/src/.hidden'], cut: true } }));
    answers.move = () => ({ status: 200, json: { paths: ['/home/u/src/lib/main.go'], failed: { '/home/u/src/.hidden': 'exists' } } });
    await act(async () => treeEl().dispatchEvent(new Event('paste', { bubbles: true, cancelable: true })));
    await flush();
    expect(useTree.getState().clipboard).toEqual({ m: 'm', paths: ['/home/u/src/.hidden'], cut: true });
  });

  /** The editors' and previews' paths in m's layout, by pane. */
  const shownPaths = () =>
    Object.fromEntries(
      hub.model
        .layout('m')!
        .workspaces[0].tabs.map((tb) => tb.root as { view?: { id: string; path?: string }; preview?: { id: string; path: string } })
        .flatMap((r) => (r.view?.path ? [[r.view.id, r.view.path]] : r.preview ? [[r.preview.id, r.preview.path]] : [])),
    );
  const openViews = async () => {
    await act(async () =>
      hub.model.mutate('m', (l) => ({
        ...l,
        workspaces: [
          {
            ...l.workspaces[0],
            tabs: [
              l.workspaces[0].tabs[0],
              { root: { view: { id: 'ed1', plugin: 'files', kind: 'editor', path: '/home/u/src/main.go' } }, focused: 'view:ed1' },
              { root: { view: { id: 'ed2', plugin: 'files', kind: 'editor', path: '/home/u/src/lib/a.go' } }, focused: 'view:ed2' },
              { root: { preview: { id: 'pv1', path: '/home/u/src/lib/b.go' } }, focused: 'preview:pv1' },
              {
                root: { view: { id: 'db1', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/home/u/src/lib/c.db' } },
                focused: 'view:db1',
              },
              {
                root: {
                  view: { id: 'cmp1', plugin: 'files', kind: 'compare', left: '/home/u/src/main.go', right: '/home/u/src/lib/a.go' },
                },
                focused: 'view:cmp1',
              },
            ],
          },
        ],
      })),
    );
    await flush();
  };
  const lastToast = () => useStore.getState().toasts.at(-1);

  it('moves the editors and previews of a renamed or moved file along, and offers to undo it', async () => {
    await openViews();
    await act(async () => useStore.setState({ toasts: [] }));
    await act(async () => rename('m', '/home/u/src/main.go', 'app.go'));
    await flush();
    expect(shownPaths()).toMatchObject({ ed1: '/home/u/src/app.go', ed2: '/home/u/src/lib/a.go' });
    // Two files compared: the side of the file renamed goes along.
    const compared = () => (hub.model.layout('m')!.workspaces[0].tabs.at(-1)!.root as { view: { left: string; right: string } }).view;
    expect(compared()).toMatchObject({ left: '/home/u/src/app.go', right: '/home/u/src/lib/a.go' });
    // Text an editor kept for the old path is its own still (the pane's save writes the new one).
    expect(movedTo('m', '/home/u/src/main.go')).toBe('/home/u/src/app.go');
    expect(sameFile('m', '/home/u/src/main.go', '/home/u/src/app.go')).toBe(true);
    expect(lastToast()?.msg).toBe(t('files.renamed', { from: 'main.go', to: 'app.go' }));
    await act(async () => lastToast()!.action!.run());
    await flush();
    expect(changes().at(-1)).toEqual(['rename', { path: '/home/u/src/app.go', to: '/home/u/src/main.go' }]);
    expect(shownPaths().ed1).toBe('/home/u/src/main.go');

    // A folder moved: what is open below it moves too; Undo moves it back.
    answers.move = () => ({ status: 200, json: { paths: ['/home/u/lib'] } });
    await act(async () => moveInto('m', ['/home/u/src/lib'], '/home/u'));
    await flush();
    // A SQLite file's pane of the database viewer moves too.
    expect(shownPaths()).toMatchObject({ ed2: '/home/u/lib/a.go', pv1: '/home/u/lib/b.go', db1: '/home/u/lib/c.db' });
    expect(compared().right).toBe('/home/u/lib/a.go');
    expect(lastToast()?.msg).toBe(t('files.moved', { what: 'lib', dir: 'u' }));
    await act(async () => lastToast()!.action!.run());
    await flush();
    expect(changes().at(-1)).toEqual(['rename', { path: '/home/u/lib', to: '/home/u/src/lib' }]);
    expect(shownPaths()).toMatchObject({ ed2: '/home/u/src/lib/a.go', pv1: '/home/u/src/lib/b.go', db1: '/home/u/src/lib/c.db' });
  });

  it('offers to put back what it moved to the trash, also with a node that has no untrash', async () => {
    await act(async () => useStore.setState({ toasts: [] }));
    const inTrash = '/home/u/.local/share/Trash/files/main.go';
    answers.trash = () => ({ status: 200, json: { paths: [inTrash] } });
    await act(async () => trash('m', ['/home/u/src/main.go']));
    await flush();
    expect(lastToast()?.msg).toBe(t('files.trashed', { what: 'main.go' }));
    await act(async () => lastToast()!.action!.run());
    await flush();
    expect(changes().at(-1)).toEqual(['untrash', { paths: [inTrash], dests: ['/home/u/src/main.go'] }]);
    // A node of an earlier release: moved back by name.
    answers.untrash = () => ({ status: 400, json: { error: 'outdated', message: 'old node' } });
    await act(async () => trash('m', ['/home/u/src/main.go']));
    await flush();
    await act(async () => lastToast()!.action!.run());
    await flush();
    expect(changes().slice(-2)).toEqual([
      ['untrash', { paths: [inTrash], dests: ['/home/u/src/main.go'] }],
      ['rename', { path: inTrash, to: '/home/u/src/main.go' }],
    ]);
    // An Undo that fails says so.
    answers.untrash = () => ({ status: 409, json: { error: 'exists', message: 'taken' } });
    await act(async () => trash('m', ['/home/u/src/main.go']));
    await flush();
    await act(async () => lastToast()!.action!.run());
    await flush();
    expect(lastToast()?.kind).toBe('error');
  });

  it('duplicates a row, copies its name, cancels a cut, and offers the root’s path and download on the background', async () => {
    const labels = (entries: ReturnType<typeof menuFor>) => entries.filter(isItem).map((e) => e.label);
    const main = '/home/u/src/main.go';
    const item = (entries: ReturnType<typeof menuFor>, label: string) => entries.filter(isItem).find((e) => e.label === label)!;
    let menu = menuFor('m', [main], () => false);
    await act(async () => item(menu, t('files.duplicate')).run!());
    await flush();
    expect(changes().at(-1)).toEqual(['copy', { paths: [main], dir: '/home/u/src' }]);
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await act(async () => item(menu, t('files.copyName')).run!());
    expect(writeText).toHaveBeenCalledWith('main.go');
    await act(async () => useTree.setState({ clipboard: { m: 'm', paths: [main], cut: true } }));
    menu = menuFor('m', [main], () => false);
    await act(async () => item(menu, t('files.cancelCut')).run!());
    expect(useTree.getState().clipboard).toBeUndefined();
    const background = menuFor('m', [], () => true);
    expect(labels(background)).toEqual(expect.arrayContaining([t('files.copyPath'), t('files.downloadFolder')]));
    await act(async () => item(background, t('files.copyPath')).run!());
    expect(writeText).toHaveBeenLastCalledWith('/home/u/src');
  });

  it("offers an open file's actions on its tab, its pane's header and its media", async () => {
    await openViews();
    const labels = (entries: ReturnType<typeof openFileMenu>) => entries.filter(isItem).map((e) => e.label);
    const menu = filesPlugin.paneViews!.editor.menu!('m', { id: 'ed1', plugin: 'files', kind: 'editor', path: '/home/u/src/main.go' });
    expect(labels(menu)).toEqual([
      t('files.openInTerminal'),
      t('files.revealInExplorer'),
      t('files.copyPath'),
      t('files.copyRelativePath'),
      t('files.download'),
      t('files.renameFile'),
      t('files.properties'),
    ]);
    // Copy Relative Path counts from the explorer's root (or a workspace's folder) that holds the file.
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await act(async () => menu.filter(isItem).find((e) => e.label === t('files.copyRelativePath'))!.run!());
    expect(writeText).toHaveBeenCalledWith('main.go');
    expect(lastToast()?.msg).toBe(t('ui.copied'));
    // Outside every such folder there is no relative path.
    expect(labels(openFileMenu('m', '/etc/hosts'))).not.toContain(t('files.copyRelativePath'));
    // Rename File… names it in the explorer's tree.
    await act(async () => menu.filter(isItem).find((e) => e.label === t('files.renameFile'))!.run!());
    expect(useTree.getState().edit).toEqual({ kind: 'rename', path: '/home/u/src/main.go' });
    // View only: nothing that changes or runs anything.
    await act(async () => useStore.getState().setViewOnly(true));
    expect(labels(openFileMenu('m', '/home/u/src/main.go'))).toEqual([
      t('files.revealInExplorer'),
      t('files.copyPath'),
      t('files.copyRelativePath'),
      t('files.download'),
      t('files.properties'),
    ]);
  });

  it('auto-reveals, highlights and scrolls to the active editor file within the root', async () => {
    tree['/home/u/src/lib/deep'] = [f('target.ts')];
    tree['/home/u/src/lib'] = [d('deep'), f('a.go'), f('b.go')];
    const items = Array.from({ length: 30 }, (_, i) => f(`z${i}.txt`));
    tree['/home/u/src'] = [d('lib'), ...items, f('main.go')];
    await act(async () => showRoot('m', '/home/u'));
    await act(async () => showRoot('m', '/home/u/src'));
    await flush();

    const el = treeEl();
    Object.defineProperty(el, 'clientHeight', { value: 110, configurable: true });

    // Switch to a tab showing a nested editor file: parent dirs expand, row is highlighted & scrolled into view.
    await act(async () =>
      hub.model.mutate('m', (l) => ({
        ...l,
        workspaces: [
          {
            ...l.workspaces[0],
            tabs: [
              l.workspaces[0].tabs[0],
              {
                root: { view: { id: 'ed1', plugin: 'files', kind: 'editor', path: '/home/u/src/lib/deep/target.ts' } },
                focused: 'view:ed1',
              },
              { root: { view: { id: 'ed2', plugin: 'files', kind: 'editor', path: '/home/u/src/main.go' } }, focused: 'view:ed2' },
              { root: { view: { id: 'ed3', plugin: 'files', kind: 'editor', path: '/etc/hosts' } }, focused: 'view:ed3' },
            ],
            selected: 1,
          },
        ],
      })),
    );
    await flush();
    await flush();

    expect(useTree.getState().expanded['/home/u/src/lib']).toBe(true);
    expect(useTree.getState().expanded['/home/u/src/lib/deep']).toBe(true);
    expect(useTree.getState().selection).toEqual(['/home/u/src/lib/deep/target.ts']);
    expect(row('/home/u/src/lib/deep/target.ts').dataset.active).toBe('true');
    expect(row('/home/u/src/lib/deep/target.ts').className).toContain('active');

    // Switch to another editor tab further down the list: scrolls into view and moves highlight.
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 2));
    await flush();
    expect(useTree.getState().selection).toEqual(['/home/u/src/main.go']);
    expect(row('/home/u/src/main.go').dataset.active).toBe('true');
    expect(el.scrollTop).toBeGreaterThan(0);

    // An editor file outside the current root does not hijack the root.
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 3));
    await flush();
    expect(useTree.getState().root).toBe('/home/u/src');
    expect(useTree.getState().follow).toBe(true);

    // If the user later navigates root into an ancestor of that active file, it auto-reveals.
    tree['/etc'] = [f('hosts')];
    await act(async () => showRoot('m', '/etc'));
    await flush();
    expect(useTree.getState().selection).toEqual(['/etc/hosts']);
    expect(row('/etc/hosts').dataset.active).toBe('true');
  });

  it('persists and restores File Explorer UI state across tab and panel switches', async () => {
    const many = Array.from({ length: 40 }, (_, i) => f(`f${String(i).padStart(2, '0')}.txt`));
    tree['/home/u/src'] = [d('lib'), ...many, f('main.go')];
    tree['/home/u/other'] = [f('o.txt')];
    await act(async () => showRoot('m', '/home/u'));
    await act(async () => showRoot('m', '/home/u/src'));
    await flush();

    await act(async () => row('/home/u/src/lib').click());
    await flush();
    await act(async () => setFilter('f2'));
    await key('End');
    const selectedBefore = useTree.getState().selection;
    expect(selectedBefore).toEqual(['/home/u/src/f29.txt']);

    // Simulate user scrolling in the tree.
    const el = treeEl();
    Object.defineProperty(el, 'scrollHeight', { value: 2000, configurable: true });
    el.scrollTop = 180;
    await act(async () => el.dispatchEvent(new Event('scroll', { bubbles: true })));

    // 1) Unmount and remount on the same root (e.g. panel switch or pane-mounted explorer tab switch).
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(inPanel(FilesPanel)));
    await flush();
    expect(useTree.getState()).toMatchObject({
      expanded: { '/home/u/src/lib': true },
      selection: selectedBefore,
      cursor: '/home/u/src/f29.txt',
      filter: 'f2',
    });
    expect(treeEl().scrollTop).toBe(180);

    // 2) Switch to a terminal tab in a different directory, then switch back to the first tab.
    await openTab('p2', '/home/u/other');
    expect(useTree.getState().root).toBe('/home/u/other');
    expect(useTree.getState().selection).toEqual([]);
    expect(useTree.getState().filter).toBe('');

    // Switch back to Tab 0 (/home/u/src): expanded dirs, selection, cursor, filter and scroll are restored.
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 0));
    await flush();
    expect(useTree.getState()).toMatchObject({
      root: '/home/u/src',
      expanded: { '/home/u/src/lib': true },
      selection: selectedBefore,
      cursor: '/home/u/src/f29.txt',
      filter: 'f2',
    });
    expect(treeEl().scrollTop).toBe(180);
  });

  it('keeps the expanded folders and the scroll of each root across a reload, without the folders that went', async () => {
    tree['/home/u/src'] = [d('lib'), d('old'), f('main.go')];
    tree['/home/u/src/old'] = [f('x.txt')];
    await act(async () => showRoot('m', '/home/u'));
    await act(async () => showRoot('m', '/home/u/src'));
    await flush();
    await act(async () => row('/home/u/src/lib').click());
    await act(async () => row('/home/u/src/old').click());
    await flush();
    setScrollMemory('m', '/home/u/src', 42);
    flushKeptTrees();
    const keptOf = (k: string) =>
      new Map(readPersistent<Array<[string, { expanded: string[]; scrollTop: number }]>>('files.tree', [])).get(k);
    expect(keptOf('m\u0000/home/u/src')).toEqual({ expanded: ['/home/u/src/lib', '/home/u/src/old'], scrollTop: 42 });
    // Another root shown, then the page reloads, and old is gone meanwhile.
    await act(async () => showRoot('m', '/home/u'));
    await act(async () => root.unmount());
    forgetPageTreeMemory();
    delete tree['/home/u/src/old'];
    tree['/home/u/src'] = [d('lib'), f('main.go')];
    useTree.setState({ m: 'n', root: '/elsewhere', expanded: {}, dirs: {}, mtimes: {}, selection: [], cursor: undefined });
    root = createRoot(host);
    await act(async () => root.render(inPanel(FilesPanel)));
    await act(async () => showRoot('m', '/home/u/src'));
    await flush();
    await flush();
    expect(useTree.getState().expanded).toEqual({ '/home/u/src/lib': true });
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/lib/a.go', '/home/u/src/lib/b.go', '/home/u/src/main.go']);
    expect(getScrollMemory('m', '/home/u/src')).toBe(42);
    flushKeptTrees();
    expect(keptOf('m\u0000/home/u/src')?.expanded).toEqual(['/home/u/src/lib']);
    // At most MAX_TREE_MEMORY roots are kept, the oldest shown going first.
    for (let i = 0; i < MAX_TREE_MEMORY; i++) await act(async () => showRoot('m', `/r${i}`));
    flushKeptTrees();
    const roots = readPersistent<Array<[string, unknown]>>('files.tree', []).map(([k]) => k);
    expect(roots).toHaveLength(MAX_TREE_MEMORY);
    expect(roots).not.toContain('m\u0000/home/u');
    // The root shown is kept once it changes or another is shown.
    expect(roots.slice(-2)).toEqual([`m\u0000/r${MAX_TREE_MEMORY - 3}`, `m\u0000/r${MAX_TREE_MEMORY - 2}`]);
  });

  it('remembers where the user scrolled a directory, not where the browser clamped it under the next one', async () => {
    tree['/home/u/src'] = Array.from({ length: 80 }, (_, i) => f(`f${String(i).padStart(2, '0')}.txt`));
    tree['/home/u/other'] = Array.from({ length: 20 }, (_, i) => f(`o${String(i).padStart(2, '0')}.txt`));
    await act(async () => showRoot('m', '/home/u'));
    await act(async () => showRoot('m', '/home/u/src'));
    await flush();
    const el = treeEl();
    scrollLikeBrowser(el, 200);

    el.scrollTop = 700;
    await flush();
    expect(el.scrollTop).toBe(700);

    // Another tab's terminal is in a shorter directory: its rows cannot
    // reach 700, so the browser clamps the position under them.
    await openTab('p2', '/home/u/other');
    expect(useTree.getState().root).toBe('/home/u/other');
    expect(treeEl()).toBe(el);
    expect(el.scrollTop).toBe(0);
    el.scrollTop = 150;
    await flush();

    // Back, the directory's listing comes after the browser clamped the
    // other's 150 to 0 under its missing rows (and told so with a scroll
    // event); once listed, it is where the user left it.
    let release = hold('/home/u/src');
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 0));
    await flush();
    expect(useTree.getState().root).toBe('/home/u/src');
    expect(el.scrollTop).toBe(0);
    release();
    await flush();
    expect(el.scrollTop).toBe(700);
    release = hold('/home/u/other');
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 1));
    await flush();
    expect(el.scrollTop).toBe(0);
    release();
    await flush();
    expect(el.scrollTop).toBe(150);
  });

  it('restores the scroll position once the rows reach it, and does not take the clamped restore for the user’s', async () => {
    tree['/home/u/src'] = [d('lib'), ...Array.from({ length: 30 }, (_, i) => f(`f${String(i).padStart(2, '0')}.txt`))];
    tree['/home/u/src/lib'] = Array.from({ length: 50 }, (_, i) => f(`l${String(i).padStart(2, '0')}.txt`));
    tree['/home/u/other'] = [f('o.txt')];
    await act(async () => showRoot('m', '/home/u'));
    await act(async () => showRoot('m', '/home/u/src'));
    await flush();
    await act(async () => row('/home/u/src/lib').click());
    await flush();
    const el = treeEl();
    scrollLikeBrowser(el, 200);
    const h = rowHeight();
    // Below what the directory's own 31 rows can show in a view 200 high.
    const top = 29 * h;
    el.scrollTop = top;
    await flush();
    expect(el.scrollTop).toBe(top);

    await openTab('p2', '/home/u/other');
    // Back, with lib's listing late: the directory's rows alone do not
    // reach the position; the tree waits for lib's.
    const release = hold('/home/u/src/lib');
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 0));
    await flush();
    expect(useTree.getState().dirs['/home/u/src']?.entries).toHaveLength(31);
    expect(el.scrollTop).toBeLessThan(top);
    release();
    await flush();
    expect(el.scrollTop).toBe(top);

    // lib got shorter meanwhile: the restore stops at the end of the rows,
    // and the directory still remembers where the user had it.
    tree['/home/u/src/lib'] = [f('a.go'), f('b.go')];
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 1));
    await flush();
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 0));
    await flush();
    expect(el.scrollTop).toBe(33 * h - 200);
    expect(getScrollMemory('m', '/home/u/src')).toBe(top);
  });

  it('searches filenames across the whole project including unexpanded folders and supports regex', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    tree['/home/u/src/lib'] = [d('nested'), f('a.go'), f('b.go')];
    tree['/home/u/src/lib/nested'] = [f('DeepTarget42.ts'), f('other.txt')];

    // Before expanding /home/u/src/lib, typing a filter finds DeepTarget42.ts across the whole project.
    await act(async () => setFilter('deeptarget'));
    await advance(FILTER_SEARCH_MS);
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/lib/nested', '/home/u/src/lib/nested/DeepTarget42.ts']);
    expect(row('/home/u/src/lib/nested/DeepTarget42.ts').querySelector('mark')?.textContent).toBe('DeepTarget');

    // Toggle regex mode via the button inside the filter field.
    const rxBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('files.regex')}"]`)!;
    expect(rxBtn.getAttribute('aria-pressed')).toBe('false');
    await act(async () => rxBtn.click());
    expect(rxBtn.getAttribute('aria-pressed')).toBe('true');

    await act(async () => setFilter('^(main\\.go|deeptarget\\d+\\.ts)$'));
    await advance(FILTER_SEARCH_MS);
    expect(rows()).toEqual(['/home/u/src/lib', '/home/u/src/lib/nested', '/home/u/src/lib/nested/DeepTarget42.ts', '/home/u/src/main.go']);
    expect(filterHighlight('DeepTarget42.ts', '\\d+', true)).toEqual([[10, 12]]);
    // Zero-length regex does not loop forever.
    expect(filterHighlight('abc', '.*', true)).toEqual([[0, 3]]);
    expect(filterHighlight('abc', '^', true)).toBeUndefined();

    // Invalid regex surfaces an inline error without hanging or crashing.
    await act(async () => setFilter('[unclosed'));
    await advance(0);
    expect(rows()).toEqual([]);
    expect(host.querySelector('.files-filter-field')?.classList.contains('error')).toBe(true);
    expect(host.textContent).toContain(t('files.error.bad_regex'));

    // Switching tabs remembers both filter and regex toggle per root.
    await act(async () => setFilter('\\.go$'));
    await advance(FILTER_SEARCH_MS);
    expect(rows()).toContain('/home/u/src/lib/a.go');
    const rec = FakeHub.term('p2', { cwd: '/home/u/other' });
    hub.machines.get('m')!.terminals.push(rec);
    await act(async () => {
      hub.event('m', 'created', 'p2', rec);
      hub.model.mutate('m', (l) => {
        const ws = l.workspaces[0];
        return { ...l, workspaces: [{ ...ws, tabs: [...ws.tabs, { root: { terminal: 'p2' }, focused: 'p2' }], selected: ws.tabs.length }] };
      });
    });
    await advance(0);
    expect(useTree.getState()).toMatchObject({ root: '/home/u/other', filter: '', filterRegex: false });
    await act(async () => actions.selectTab('m', 'w1w1w1w1', 0));
    await advance(0);
    expect(useTree.getState()).toMatchObject({ root: '/home/u/src', filter: '\\.go$', filterRegex: true });
    await act(async () => {
      setFilter('');
      setFilterRegex(false);
    });
  });

  it('localizes filter search errors and does not fall back to local rows when server rejects bad_regex', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    // 1. Server returns a structured FilesError (offline): shows localized message, not raw English prose.
    answers.find = () => ({ status: 503, json: { error: 'offline', message: 'raw server offline prose' } });
    await act(async () => setFilter('main'));
    await advance(FILTER_SEARCH_MS);
    expect(host.querySelector('[role="alert"] .ui-error-body')?.textContent).toBe(t('files.error.offline'));
    expect(host.textContent).not.toContain('raw server offline prose');

    // 2. Pattern valid in JS RegExp (lookahead) but rejected by server RE2 as bad_regex:
    // must NOT show local walk() rows above the error alert.
    answers.find = () => ({ status: 400, json: { error: 'bad_regex', message: 'invalid or unsupported Perl syntax' } });
    await act(async () => {
      setFilterRegex(true);
      setFilter('(?=main)');
    });
    await advance(FILTER_SEARCH_MS);
    expect(host.querySelector('[role="alert"] .ui-error-body')?.textContent).toBe(t('files.error.bad_regex'));
    expect(rows()).toEqual([]);

    // 3. Matched leaf directory in whole-project filter mode does not show an expanded chevron when previously expanded.
    answers.find = () => ({ status: 200, json: { matches: [{ path: '/home/u/src/lib', rel: 'lib', name: 'lib', is_dir: true }] } });
    await act(async () => {
      useTree.setState((s) => ({ expanded: { ...s.expanded, '/home/u/src/lib': true } }));
      setFilterRegex(false);
      setFilter('lib');
    });
    await advance(FILTER_SEARCH_MS);
    expect(rows()).toEqual(['/home/u/src/lib']);
    const libRow = treeRows(useTree.getState()).find((r) => r.path === '/home/u/src/lib');
    expect(libRow?.expanded).toBe(false);

    await act(async () => setFilter(''));
  });

  it('auto-refreshes after FilesPanel remounts following while-closed disk changes, updates active filterSearch, and clears deleted root ghost rows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    // Seed initial mtime for /home/u/src via initial watch snapshot.
    await act(async () => {
      watchMessage('m', { t: 'watch', path: '/home/u/src', state: 'watching' });
      watchMessage('m', { t: 'change', path: '/home/u/src', exists: true, size: 64, mtime: 1, rev: 0 });
    });
    await advance(0);
    expect(useTree.getState().mtimes['/home/u/src']).toBe(1);

    // 1. Close FilesPanel, add a file on disk (mtime advances to 2), and reopen FilesPanel.
    await act(async () => root.unmount());
    tree['/home/u/src'] = [...tree['/home/u/src'], f('added_while_closed.go')];
    mtimes['/home/u/src'] = 2;
    root = createRoot(host);
    await act(async () => root.render(inPanel(FilesPanel)));
    await act(async () => {
      watchMessage('m', { t: 'watch', path: '/home/u/src', state: 'watching' });
      watchMessage('m', { t: 'change', path: '/home/u/src', exists: true, size: 96, mtime: 2, rev: 0 });
    });
    await advance(SETTLE_MS);
    expect(rows()).toContain('/home/u/src/added_while_closed.go');

    // 2. Active recursive filterSearch refreshes automatically when an external file is created via push watch.
    await act(async () => setFilter('fresh_match'));
    await advance(FILTER_SEARCH_MS);
    expect(useTree.getState().filterSearch?.loading).toBe(false);
    expect(rows()).toEqual([]);
    tree['/home/u/src/lib'] = [...tree['/home/u/src/lib'], f('fresh_match.go')];
    mtimes['/home/u/src'] = 3;
    await act(async () => {
      watchMessage('m', { t: 'change', path: '/home/u/src', exists: true, size: 128, mtime: 3, rev: 1 });
    });
    // Confirming stat returns size: 0 vs event's size: 128, so gone.ts doubles settle wait before firing externalFilterTimer (300ms).
    await advance(SETTLE_MS);
    await advance(SETTLE_MS * 2);
    await advance(300);
    expect(rows()).toContain('/home/u/src/lib/fresh_match.go');
    await act(async () => setFilter(''));

    // 3. External deletion of root while push-watched removes ghost rows and shows missing error.
    delete tree['/home/u/src'];
    await act(async () => {
      watchMessage('m', { t: 'change', path: '/home/u/src', exists: false, size: 0, mtime: 0 });
    });
    await advance(GONE_GRACE_MS);
    expect(rows()).toEqual([]);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
});
