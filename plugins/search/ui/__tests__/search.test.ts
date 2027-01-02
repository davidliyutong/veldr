// @vitest-environment jsdom
//
// Project Search (plugins/search): the rows of a result (files, then
// their lines unless collapsed), the panel's search of the focused
// terminal's folder with the matches marked, its header (the options' icon
// toggles, the ignored files in its "⋯", the machine and folder in its
// scope row), the empty state and the empty space's menu, a new search
// cancelling the one in flight, and a line opening the file explorer's
// preview editor at its line and column, whether or not VS Code is on.

import { fillInput } from '@workspace/ui/testing/input';
import { searchManifest } from '../manifest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../../../renderer/src/lib/conn', () => ({
  conn: { setTheme: () => {}, send: () => {}, connected: true },
}));

import { t } from '@host/i18n';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { activeFindTarget, panelFindKey, resetFindTargets } from '@host/findTarget';
import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '@host/machine';
import * as L from '@host/layout';
import { FakeHub, settle } from '@test/hub';
import { unloadedPlugin, withPlugins } from '@test/plugins';
import { FileDecorationsService, FileExplorerService, serviceRegistry } from '../../../../renderer/src/plugin-host/platform';
import { filesPlugin } from '../../../files/ui';
import { searchPlugin } from '..';
import { vscodePlugin } from '../../../vscode/ui';
import { useSettings } from '@host/settings';
import { vscodeOn } from '@test/settings';
import { SearchPanel, DEBOUNCE_MS } from '../SearchPanel';
import { allResultsText, appendSearchPage, joinPath, matchesOf, paramsKey, resultRows, shortDir, splitPath, stepRow } from '../model';
import {
  cancelSearch,
  flushSearchPersistence,
  loadMore,
  openMatch,
  paramsFor,
  PERSIST_DEBOUNCE_MS,
  pushHistory,
  RESPECT_IGNORE_SETTING,
  runSearch,
  setSearch,
  useSearch,
} from '../state';
import type { SearchParams, SearchResult } from '../api';
import { inPanel } from '@test/panel';
import { readPersistent } from '@workspace/ui/persistentState';
import { tooltipText } from '@workspace/ui/testing';

withPlugins([filesPlugin, searchPlugin, vscodePlugin]);

const result: SearchResult = {
  engine: 'native',
  dir: '/home/u/w1',
  matchCount: 3,
  files: [
    {
      path: 'src/a.go',
      matches: [
        {
          line: 3,
          col: 6,
          preview: 'func Needle() {} // needle',
          ranges: [
            [5, 11],
            [20, 26],
          ],
        },
        { line: 9, col: 1, preview: 'needle', ranges: [[0, 6]] },
      ],
    },
    {
      path: 'b.md',
      matches: [{ line: 1, col: 3, preview: 'A needle', ranges: [[2, 8]] }],
    },
  ],
};

it('exposes its settings and service trigger before loading', () => {
  expect(unloadedPlugin(searchManifest)).toMatchObject({
    settings: { section: 'search' },
    activationEvents: ['onService:search'],
  });
});

describe('model', () => {
  it('lays out a result as files and their lines', () => {
    const rows = resultRows(result, {});
    expect(rows.map((r) => r.id)).toEqual(['f:src/a.go', 'm:0:src/a.go', 'm:1:src/a.go', 'f:b.md', 'm:0:b.md']);
    expect(resultRows(result, { 'src/a.go': true }).map((r) => r.id)).toEqual(['f:src/a.go', 'f:b.md', 'm:0:b.md']);
    expect(matchesOf(result.files[0])).toBe(3);
    expect(splitPath('src/lib/a.go')).toEqual({
      name: 'a.go',
      folder: 'src/lib',
    });
    expect(splitPath('a.go')).toEqual({ name: 'a.go', folder: '' });
    expect(joinPath('/home/u', 'a/b')).toBe('/home/u/a/b');
    expect(joinPath('/', 'etc/x')).toBe('/etc/x');
    expect(stepRow(rows, undefined, 1)).toBe('f:src/a.go');
    expect(stepRow(rows, 'm:0:b.md', 1)).toBe('m:0:b.md');
    expect(stepRow(rows, 'f:b.md', -1)).toBe('m:1:src/a.go');
    expect(shortDir('/home/u/w1', '/home/u')).toBe('~/w1');
    expect(shortDir('/home/uu', '/home/u')).toBe('/home/uu');
  });

  it('merges paginated results across split files and accumulates counts without duplicating lines', () => {
    const page1: SearchResult = {
      engine: 'native',
      dir: '/home/u/w1',
      matchCount: 2,
      truncated: true,
      reason: 'max_results',
      skippedLongLines: 1,
      nextCursor: { path: 'src/a.go', line: 3 },
      files: [
        {
          path: 'src/a.go',
          matches: [
            {
              line: 3,
              col: 6,
              preview: 'func Needle() {} // needle',
              ranges: [
                [5, 11],
                [20, 26],
              ],
            },
          ],
        },
      ],
    };
    const page2: SearchResult = {
      engine: 'native',
      dir: '/home/u/w1',
      matchCount: 2,
      skippedLongLines: 2,
      files: [
        {
          path: 'src/a.go',
          matches: [
            { line: 3, col: 6, preview: 'dup', ranges: [[0, 3]] },
            { line: 9, col: 1, preview: 'needle', ranges: [[0, 6]] },
          ],
        },
        {
          path: 'b.md',
          matches: [{ line: 1, col: 3, preview: 'A needle', ranges: [[2, 8]] }],
        },
      ],
    };
    const merged = appendSearchPage(page1, page2);
    expect(merged.files.map((f) => [f.path, f.matches.map((m) => m.line)])).toEqual([
      ['src/a.go', [3, 9]],
      ['b.md', [1]],
    ]);
    // Duplicate line 3 (1 range) is subtracted from page2's matchCount.
    expect(merged.matchCount).toBe(3);
    expect(merged.skippedLongLines).toBe(3);
    expect(merged.nextCursor).toBeUndefined();
    expect(merged.reason).toBe('long_line');
    expect(merged.truncated).toBe(true);
  });

  it('sends only the options that are on and distinguishes noIgnore in paramsKey', () => {
    setSearch({
      query: 'x',
      regex: false,
      caseSensitive: true,
      wholeWord: false,
      noIgnore: false,
      include: ' *.go ',
      exclude: '',
    });
    expect(paramsFor('/d')).toEqual({
      dir: '/d',
      query: 'x',
      caseSensitive: true,
      include: '*.go',
    });
    const kOff = paramsKey('a', paramsFor('/d'));
    expect(
      paramsKey('a', {
        dir: '/d',
        query: 'x',
        caseSensitive: true,
        include: '*.go',
        noIgnore: false,
      }),
    ).toBe(kOff);

    setSearch({ noIgnore: true });
    const pOn = paramsFor('/d');
    expect(pOn).toEqual({
      dir: '/d',
      query: 'x',
      caseSensitive: true,
      noIgnore: true,
      include: '*.go',
    });
    expect(paramsKey('a', pOn)).not.toBe(kOff);
  });

  it('syncs noIgnore from search.respectIgnoreFiles setting changes', () => {
    const prev = useSettings.getState().values;
    try {
      setSearch({ noIgnore: false });
      useSettings.setState({
        values: {
          ...prev,
          [RESPECT_IGNORE_SETTING]: { value: false, source: 'global' },
        },
      });
      expect(useSearch.getState().noIgnore).toBe(true);
      useSettings.setState({
        values: {
          ...prev,
          [RESPECT_IGNORE_SETTING]: { value: true, source: 'global' },
        },
      });
      expect(useSearch.getState().noIgnore).toBe(false);
    } finally {
      useSettings.setState({ values: prev });
      setSearch({ noIgnore: false });
    }
  });
});

describe('what is kept', () => {
  it('keeps the query and its options across reloads (debounced + pagehide flush), not the ignore files’ switch (a setting)', () => {
    vi.useFakeTimers();
    try {
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
      // Rapid keystrokes debounce localStorage writes instead of writing synchronously on every character.
      for (const q of ['n', 'ne', 'nee', 'need', 'needl', 'needle']) {
        setSearch({ query: q });
      }
      setSearch({ regex: true, include: '*.go', noIgnore: true });
      expect(setItemSpy).not.toHaveBeenCalled();

      // Advancing past the debounce window performs a single persisted write.
      vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(readPersistent('search.panel', {})).toMatchObject({
        query: 'needle',
        regex: true,
        include: '*.go',
      });
      expect(readPersistent('search.panel', {})).not.toHaveProperty('noIgnore');

      // Pending edits also flush immediately on pagehide so nothing is lost on reload.
      setItemSpy.mockClear();
      setSearch({ query: 'flushed-on-pagehide' });
      expect(setItemSpy).not.toHaveBeenCalled();
      window.dispatchEvent(new Event('pagehide'));
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(readPersistent('search.panel', {})).toMatchObject({ query: 'flushed-on-pagehide' });

      setSearch({ query: '', regex: false, include: '', noIgnore: false });
      flushSearchPersistence();
      setItemSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the panel', () => {
  let hub: FakeHub;
  const ui = withTestRoot();
  let requests: Array<{ p: SearchParams; signal?: AbortSignal }>;
  /** Answers held until released (a slow machine). */
  let hold: Promise<void> | undefined;
  let reply: SearchResult;
  const ws = () => hub.model.layout('a')!.workspaces[0];

  beforeEach(async () => {
    requests = [];
    hold = undefined;
    reply = result;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname === '/api/m/a/p/search/search' || url.pathname === '/api/m/b/p/search/search') {
        const p = JSON.parse(init!.body as string) as SearchParams;
        requests.push({ p, signal: init?.signal ?? undefined });
        if (hold) await hold;
        if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        if (p.query === '(')
          return new Response(
            JSON.stringify({
              error: 'bad_regex',
              message: 'bad_regex: missing )',
              detail: 'missing )',
            }),
            {
              status: 400,
            },
          );
        return new Response(JSON.stringify({ ...reply, dir: p.dir }));
      }
      return new Response('{}');
    });
    hub = new FakeHub();
    hub.machine('a', [FakeHub.term('s1', { cwd: '/home/u/w1' })], {
      version: 2,
      workspaces: [
        {
          id: 'w1',
          name: '',
          cwd: '/home/u/w1',
          tabs: [{ root: { terminal: 's1' }, focused: 's1' }],
          selected: 0,
        },
      ],
      selected: 0,
    });
    hub.install();
    const s = useStore.getState();
    s.setMachines([
      {
        id: 'a',
        label: 'a',
        kind: 'ssh',
        status: 'ready',
        info: { home: '/home/u' },
      } as unknown as MachineState,
    ]);
    s.selectMachine('a');
    hub.model.subscribe('a');
    await settle();
    useSearch.setState({
      query: '',
      regex: false,
      caseSensitive: false,
      wholeWord: false,
      noIgnore: false,
      include: '',
      exclude: '',
      scope: undefined,
      result: undefined,
      error: undefined,
      loadMoreError: undefined,
      busy: false,
      loadingMore: false,
      collapsed: {},
      cursor: undefined,
    });
  });
  afterEach(async () => {
    await ui.unmount();
    resetFindTargets();
    useMenu.setState({ menu: undefined });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('searches an explicit folder on the requested machine', async () => {
    const state = useStore.getState();
    state.setMachines([state.machines.a!, { ...state.machines.a!, id: 'b', label: 'b' }]);
    setSearch({ query: 'needle', scope: { m: 'b', dir: '/requested' } });
    await ui.renderAsync(inPanel(SearchPanel));
    await act(async () => {
      await vi.waitFor(() => expect(useSearch.getState().result?.m).toBe('b'));
    });
    expect(useSearch.getState().result).toMatchObject({
      m: 'b',
      dir: '/requested',
    });
  });
  it('invalidates only the searched folder on its machine, including changes during a read', async () => {
    const decorations = await serviceRegistry.resolve(FileDecorationsService);
    if (!decorations) throw new Error('missing decorations service');
    const subscribe = vi.fn<NonNullable<typeof decorations.onFileActivity>>(() => () => {});
    serviceRegistry.provide(FileDecorationsService, {
      ...decorations,
      onFileActivity: subscribe,
    });
    const [notify] = subscribe.mock.calls[0]!;
    setSearch({ query: 'needle' });
    await runSearch('a', '/d');
    notify('a', '/different/file.ts', true);
    notify('b', '/d/file.ts', true);
    expect(useSearch.getState().stale).toBe(false);
    const pending = runSearch('a', '/d', true);
    notify('a', '/d/file.ts', true);
    await pending;
    expect(useSearch.getState().stale).toBe(true);
    await runSearch('a', '/d');
    expect(requests).toHaveLength(3);
    expect(useSearch.getState().stale).toBe(false);
  });

  it('searches the focused terminal’s folder and marks the matches', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await ui.renderAsync(inPanel(SearchPanel));
    const input = ui.host.querySelector<HTMLInputElement>('.search-field input')!;
    expect(ui.host.querySelector<HTMLInputElement>('.search-dir')!.value).toBe('~/w1');
    await fillInput(input, 'needle');
    expect(requests).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(DEBOUNCE_MS);
    });
    vi.useRealTimers();
    await act(async () => settle());
    expect(requests.map((r) => r.p)).toEqual([{ dir: '/home/u/w1', query: 'needle' }]);
    const files = [...ui.host.querySelectorAll('[data-row="file"] .tree-label')].map((e) => e.textContent);
    expect(files).toEqual(['a.go', 'b.md']);
    const marks = [...ui.host.querySelectorAll('.search-match')][0].querySelectorAll('mark.match');
    expect([...marks].map((m) => m.textContent)).toEqual(['Needle', 'needle']);
    expect(ui.host.querySelector('.search-status')!.textContent).toContain('3');
    expect(ui.host.querySelector('.search-engine')!.textContent).toBe(t('search.engine.native'));
  });

  /** The items of the panel's "⋯" (its header's), opened. */
  const moreItems = async () => {
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action-more]')!.click());
    return (useMenu.getState().menu?.entries ?? []).filter(isItem);
  };

  it('toggles noIgnore from the search field, bypasses cache, re-runs immediately and updates engine status', async () => {
    setSearch({ query: 'needle' });
    await ui.renderAsync(inPanel(SearchPanel));
    await act(async () => settle());
    expect(requests.map((r) => r.p)).toEqual([{ dir: '/home/u/w1', query: 'needle' }]);
    const button = ui.host.querySelector<HTMLButtonElement>(`button[aria-label="${t('search.noIgnore')}"]`)!;
    await act(async () => button.click());
    await act(async () => settle());
    expect(useSearch.getState().noIgnore).toBe(true);
    expect(requests.map((r) => r.p)).toEqual([
      { dir: '/home/u/w1', query: 'needle' },
      { dir: '/home/u/w1', query: 'needle', noIgnore: true },
    ]);
    expect(ui.host.querySelector('.search-engine')!.textContent).toBe(t('search.engine.native.noIgnore'));
  });

  it('draws its match options as icon toggles named by their tooltips, and what it searches in its header’s scope row', async () => {
    await ui.renderAsync(inPanel(SearchPanel));
    const field = ui.host.querySelector<HTMLElement>('.search-field')!;
    const toggles = [...field.querySelectorAll<HTMLButtonElement>('button')];
    expect(toggles.map((b) => b.getAttribute('aria-label'))).toEqual([
      t('search.matchCase'),
      t('search.wholeWord'),
      t('search.regex'),
      t('search.noIgnore'),
    ]);
    expect(toggles.every((b) => b.classList.contains('ui-icon-button') && !b.hasAttribute('title'))).toBe(true);
    expect(tooltipText(toggles[2])).toBe(t('search.regex'));
    await act(async () => toggles[2].click());
    expect(useSearch.getState().regex).toBe(true);
    expect(toggles[2].getAttribute('aria-pressed')).toBe('true');
    // The machine, then the folder, in the header's third row.
    const tools = ui.host.querySelector<HTMLElement>('[data-panel-header] .ui-panel-header-tools')!;
    expect(tools.querySelector('.ui-scope')!.getAttribute('aria-label')).toBe(t('ui.scope.machine'));
    expect(tools.querySelector<HTMLInputElement>('.search-dir')!.value).toBe('~/w1');
    expect(tools.querySelector(`button[aria-label="${t('search.follow')}"]`)!.getAttribute('aria-pressed')).toBe('true');
  });

  it('says there are no results with an empty state, and its empty space’s menu expands, collapses and copies them all', async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: clipboard },
      configurable: true,
    });
    // The machine never answers: what is shown is the result set here.
    hold = new Promise(() => {});
    setSearch({
      query: 'none',
      result: {
        m: 'a',
        key: paramsKey('a', { dir: '/home/u/w1', query: 'none' }),
        data: { ...result, files: [], matchCount: 0 },
      },
    });
    await ui.renderAsync(inPanel(SearchPanel));
    const results = ui.host.querySelector<HTMLElement>('.search-results')!;
    expect(results.querySelector('.empty-note')?.textContent).toContain(t('search.noResults'));

    await act(async () =>
      setSearch({
        query: 'needle',
        result: {
          m: 'a',
          key: paramsKey('a', { dir: '/home/u/w1', query: 'needle' }),
          data: result,
        },
      }),
    );
    expect(results.querySelector('.empty-note')).toBeNull();
    const blank = async () => {
      await act(async () =>
        results.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 5,
            clientY: 5,
          }),
        ),
      );
      return (useMenu.getState().menu?.entries ?? []).filter(isItem);
    };
    let items = await blank();
    expect(items.slice(0, 3).map((i) => i.label)).toEqual([t('search.expandAll'), t('search.collapseAll'), t('search.menu.copyAll')]);
    await act(async () => items[1].run!());
    expect(Object.keys(useSearch.getState().collapsed).sort()).toEqual(['b.md', 'src/a.go']);
    expect(ui.host.querySelectorAll('.search-match')).toHaveLength(0);
    items = await blank();
    await act(async () => items[0].run!());
    expect(useSearch.getState().collapsed).toEqual({});
    await act(async () => items[2].run!());
    expect(clipboard).toHaveBeenLastCalledWith(allResultsText(result));
    expect(allResultsText(result)).toBe('src/a.go\n  3: func Needle() {} // needle\n  9: needle\n\nb.md\n  1: A needle');
    // The header's "⋯" is the same menu.
    expect((await moreItems()).map((i) => i.label).slice(0, 3)).toEqual(items.slice(0, 3).map((i) => i.label));
  });

  it('shows a warning when overlong lines were skipped', async () => {
    setSearch({
      query: 'needle',
      result: {
        m: 'a',
        key: paramsKey('a', { dir: '/home/u/w1', query: 'needle' }),
        data: {
          ...result,
          truncated: true,
          reason: 'long_line',
          skippedLongLines: 2,
        },
      },
    });
    await ui.renderAsync(inPanel(SearchPanel));
    const warnings = [...ui.host.querySelectorAll('.search-warning')].map((el) => el.textContent);
    expect(warnings).toEqual([t('search.truncated.long_line', { n: 2 })]);
  });

  it('cancels the search in flight for a new one, and says why one failed', async () => {
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    setSearch({ query: 'one' });
    const first = runSearch('a', '/d');
    setSearch({ query: 'two' });
    const second = runSearch('a', '/d');
    await settle();
    expect(requests.map((r) => r.p.query)).toEqual(['one', 'two']);
    expect(requests[0].signal?.aborted).toBe(true);
    expect(requests[1].signal?.aborted).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(useSearch.getState().result?.key).toContain('two');
    hold = undefined;
    setSearch({ query: '(' });
    await runSearch('a', '/d');
    // The engine's words (the failure's detail) after the code's text.
    expect(useSearch.getState().error).toBe(`${t('search.error.bad_regex')} — missing )`);
  });

  it('opens a line in the editor at its line and column without VS Code', async () => {
    await act(async () => openMatch('a', '/home/u/w1/src/a.go', 3, 6));
    await settle();
    const v = L.pluginViews(ws(), 'files', 'editor')[0].view;
    expect([v.path, v.line, v.col, v.preview]).toEqual(['/home/u/w1/src/a.go', 3, 6, true]);
    const first = v.reveal;
    // The same place again is asked for again (nextReveal is strictly monotonic).
    await act(async () => openMatch('a', '/home/u/w1/src/a.go', 3, 6));
    await settle();
    expect(L.pluginViews(ws(), 'files', 'editor')[0].view.reveal).not.toBe(first);
  });

  it('opens a line in the file explorer preview while VS Code is on too', async () => {
    vscodeOn();
    try {
      await act(async () => openMatch('a', '/home/u/w1/src/b.go', 9, 1));
      await settle();
      const v = L.pluginViews(ws(), 'files', 'editor')[0].view;
      expect([v.path, v.line, v.col, v.preview]).toEqual(['/home/u/w1/src/b.go', 9, 1, true]);
      expect(L.codeViews(ws())).toHaveLength(0);
    } finally {
      useSettings.setState((s) => {
        const { ['plugins.vscode.enabled']: _, ...values } = s.values;
        return { values };
      });
    }
  });

  it('registers FindTarget to focus query input and opens right-click context menu on file and match rows', async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: clipboard },
      configurable: true,
    });
    setSearch({
      query: 'needle',
      result: {
        m: 'a',
        key: paramsKey('a', { dir: '/home/u/w1', query: 'needle' }),
        data: result,
      },
    });
    await ui.renderAsync(inPanel(SearchPanel));
    await act(async () => {
      await vi.waitFor(() => expect(serviceRegistry.peek(FileExplorerService)).toBeDefined());
    });

    // FindTarget focuses and selects query input when focus is inside the search panel.
    const resultsEl = ui.host.querySelector<HTMLElement>('.search-results')!;
    await act(async () => resultsEl.focus());
    const target = activeFindTarget();
    expect(target?.id).toBe(panelFindKey('search'));
    await act(async () => target!.open());
    expect(document.activeElement).toBe(ui.host.querySelector('.search-field input'));

    // Right-click a file row: Open (at the file), the explorer's entries
    // for it (its own Open aside), Add to Exclude, Dismiss (no Copy Line).
    const fileRow = ui.host.querySelector<HTMLElement>('[data-row="file"]')!;
    await act(async () =>
      fileRow.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          clientX: 5,
          clientY: 5,
        }),
      ),
    );
    let items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    let labels = items.map((i) => i.label);
    expect(labels[0]).toBe(t('search.menu.open'));
    expect(labels.filter((l) => l === t('files.open'))).toHaveLength(1);
    for (const l of [t('files.openToSide'), t('files.copyPath'), t('files.copyRelativePath'), t('files.revealInExplorer')])
      expect(labels).toContain(l);
    expect(labels.slice(-2)).toEqual([t('search.menu.exclude'), t('search.menu.dismiss')]);
    expect(labels).not.toContain(t('search.menu.copyLine'));
    await act(async () => items.find((i) => i.label === t('files.copyPath'))!.run!());
    expect(clipboard).toHaveBeenCalledWith('/home/u/w1/src/a.go');
    await act(async () => items.find((i) => i.label === t('files.copyRelativePath'))!.run!());
    expect(clipboard).toHaveBeenLastCalledWith('src/a.go');

    // Right-click a match row: Copy Line too.
    const matchRow = ui.host.querySelector<HTMLElement>('.search-match')!;
    await act(async () =>
      matchRow.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          clientX: 5,
          clientY: 5,
        }),
      ),
    );
    items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    labels = items.map((i) => i.label);
    expect(labels.slice(0, 2)).toEqual([t('search.menu.open'), t('search.menu.copyLine')]);
    await act(async () => items.find((i) => i.label === t('search.menu.copyLine'))!.run!());
    expect(clipboard).toHaveBeenLastCalledWith('func Needle() {} // needle');

    // Dismiss takes the line (then the file) out of what is shown.
    const before = useSearch.getState().result!.data;
    await act(async () => items.find((i) => i.label === t('search.menu.dismiss'))!.run!());
    const after = useSearch.getState().result!.data;
    expect(after.matchCount).toBeLessThan(before.matchCount);
    expect(after.files.find((f) => f.path === 'src/a.go')?.matches.length ?? 0).toBe(
      before.files.find((f) => f.path === 'src/a.go')!.matches.length - 1,
    );

    await act(async () => items.find((i) => i.label === t('search.menu.exclude'))!.run!());
    expect(useSearch.getState().exclude).toBe('src/a.go');
    expect(useSearch.getState().details).toBe(true);
  });

  it('persists bounded query history and steps through it without breaking ArrowDown into results', async () => {
    setSearch({ query: '', history: [] });
    pushHistory('first');
    pushHistory('second');
    expect(useSearch.getState().history).toEqual(['second', 'first']);
    setSearch({
      query: 'draft',
      result: {
        m: 'a',
        key: paramsKey('a', { dir: '/home/u/w1', query: 'draft' }),
        data: result,
      },
    });
    await ui.renderAsync(inPanel(SearchPanel));
    const inp = ui.host.querySelector<HTMLInputElement>('.search-input')!;
    inp.focus();

    // Plain ArrowDown when not stepping history focuses the results list.
    await act(async () =>
      inp.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.activeElement).toBe(ui.host.querySelector('.search-results'));

    // ArrowUp from input steps into history, ArrowDown restores draft.
    inp.focus();
    await act(async () =>
      inp.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(useSearch.getState().query).toBe('second');
    await act(async () =>
      inp.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(useSearch.getState().query).toBe('first');
    await act(async () =>
      inp.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(useSearch.getState().query).toBe('second');
    await act(async () =>
      inp.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(useSearch.getState().query).toBe('draft');

    // Alt+ArrowUp / Alt+ArrowDown also navigate history.
    await act(async () =>
      inp.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(useSearch.getState().query).toBe('second');
    await act(async () =>
      inp.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(useSearch.getState().query).toBe('draft');
  });

  it('scroll-loads additional pages beyond 2000 matches without a hard-limit warning and recovers from page errors', async () => {
    const pages: SearchResult[] = [
      {
        engine: 'native',
        dir: '/home/u/w1',
        matchCount: 1500,
        truncated: true,
        reason: 'max_results',
        nextCursor: { path: 'src/a.go', line: 1500 },
        files: [
          {
            path: 'src/a.go',
            matches: Array.from({ length: 40 }, (_, i) => ({
              line: i + 1,
              col: 1,
              preview: `needle ${i + 1}`,
              ranges: [[0, 6]] as Array<[number, number]>,
            })),
          },
        ],
      },
      {
        engine: 'native',
        dir: '/home/u/w1',
        matchCount: 1000,
        files: [
          {
            path: 'src/a.go',
            matches: [{ line: 1501, col: 1, preview: 'needle 1501', ranges: [[0, 6]] }],
          },
          {
            path: 'src/b.go',
            matches: [{ line: 1, col: 1, preview: 'needle b', ranges: [[0, 6]] }],
          },
        ],
      },
    ];
    let failSecond = true;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (url.pathname === '/api/m/a/p/search/search') {
        const p = JSON.parse(init!.body as string) as SearchParams;
        requests.push({ p, signal: init?.signal ?? undefined });
        if (!p.cursor) return new Response(JSON.stringify(pages[0]));
        if (failSecond) {
          failSecond = false;
          return new Response(JSON.stringify({ error: 'busy', message: 'busy' }), { status: 503 });
        }
        return new Response(JSON.stringify(pages[1]));
      }
      return new Response('{}');
    });

    setSearch({ query: 'needle' });
    await ui.renderAsync(inPanel(SearchPanel));
    await act(async () => settle());

    // First page loaded with nextCursor: shows "+" summary and NO hard-limit truncation warning.
    expect(requests.map((r) => r.p)).toEqual([{ dir: '/home/u/w1', query: 'needle' }]);
    expect(ui.host.querySelector('.search-status')!.textContent).toContain(t('search.summary.more.oneFile', { matches: 1500 }));
    expect(ui.host.querySelector('.search-warning')).toBeNull();

    // Scrolling near the bottom requests page 2 with nextCursor; a failure keeps page 1 visible and shows Retry.
    const resultsEl = ui.host.querySelector<HTMLElement>('.search-results')!;
    Object.defineProperty(resultsEl, 'clientHeight', { value: 240, configurable: true });
    Object.defineProperty(resultsEl, 'scrollTop', { value: 600, configurable: true });
    await act(async () => {
      resultsEl.dispatchEvent(new Event('scroll'));
    });
    await act(async () => settle());
    expect(requests).toHaveLength(2);
    expect(requests[1].p.cursor).toEqual({ path: 'src/a.go', line: 1500 });
    expect(useSearch.getState().result?.data.matchCount).toBe(1500);
    expect(useSearch.getState().loadMoreError).toBe(t('search.error.busy'));
    const retryBtn = ui.host.querySelector<HTMLButtonElement>('.search-footer [data-action="retry"]')!;
    expect(retryBtn).toBeTruthy();

    // Clicking Retry loads page 2, merges split src/a.go, appends src/b.go, and exceeds 2000 total matches.
    await act(async () => retryBtn.click());
    await act(async () => settle());
    expect(requests).toHaveLength(3);
    expect(requests[2].p.cursor).toEqual({ path: 'src/a.go', line: 1500 });
    const final = useSearch.getState().result!.data;
    expect(final.matchCount).toBe(2500);
    expect(final.nextCursor).toBeUndefined();
    expect(final.files.map((f) => [f.path, f.matches.length])).toEqual([
      ['src/a.go', 41],
      ['src/b.go', 1],
    ]);
    expect(ui.host.querySelector('.search-status')!.textContent).toContain(t('search.summary', { matches: 2500, files: 2 }));
    expect(ui.host.querySelector('.search-footer')).toBeNull();
  });

  it('cancels an in-flight loadMore cleanly when cancelled or replaced by a new search', async () => {
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    reply = {
      ...result,
      truncated: true,
      reason: 'max_results',
      nextCursor: { path: 'b.md', line: 1 },
    };
    setSearch({
      query: 'needle',
      result: {
        m: 'a',
        dir: '/d',
        key: paramsKey('a', { dir: '/d', query: 'needle' }),
        params: { dir: '/d', query: 'needle' },
        data: reply,
      },
    });
    const more = loadMore(true);
    await settle();
    expect(useSearch.getState().loadingMore).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].p.cursor).toEqual({ path: 'b.md', line: 1 });

    // Cancelling aborts the in-flight page load while preserving already-loaded results.
    cancelSearch();
    expect(requests[0].signal?.aborted).toBe(true);
    expect(useSearch.getState().loadingMore).toBe(false);
    expect(useSearch.getState().result?.data.matchCount).toBe(3);
    release();
    await more;

    // A new query also aborts an in-flight loadMore.
    let release2!: () => void;
    hold = new Promise((r) => (release2 = r));
    const more2 = loadMore(true);
    await settle();
    expect(requests).toHaveLength(2);
    setSearch({ query: 'other' });
    const fresh = runSearch('a', '/d');
    await settle();
    expect(requests[1].signal?.aborted).toBe(true);
    release2();
    await Promise.all([more2, fresh]);
    expect(useSearch.getState().result?.key).toContain('other');
  });
});
