// @vitest-environment jsdom
//
// P0 & P4 React Profiler render-count assertions:
// (a) a single terminal event re-renders only its own pane (no sibling panes or tab bar);
// (b) dragging the sidebar (and split dividers) triggers zero pane re-renders and zero
//     store/localStorage writes during pointermove;
// (c) streaming Markdown keeps its DOM tree mounted without unmounting code blocks;
// (d) high-frequency updates (dictation rms, git readAt, sub-row scroll) stay isolated;
// (e) React Compiler pilot on SearchPanel skips untouched TreeRow re-renders;
// (f) P0 perf.ts long-task & frame distribution collectors and Settings -> Performance tab.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const counters = new Map<string, number>();
const bump = (key: string) => counters.set(key, (counters.get(key) ?? 0) + 1);
const countOf = (key: string) => counters.get(key) ?? 0;

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), ws: null } }));

vi.mock('../components/TerminalView', () => ({
  TerminalView: ({ addr }: { addr: string }) => {
    bump(`term:${addr}`);
    return createElement('div', { className: 'mock-term', 'data-addr': addr });
  },
}));

vi.mock('../components/PaneHeader', async (orig) => {
  const mod = await orig<typeof import('../components/PaneHeader')>();
  const Orig = mod.PaneHeader;
  return {
    ...mod,
    PaneHeader: (props: ComponentProps<typeof Orig>) =>
      createElement(Profiler, { id: `header:${props.pane}`, onRender: (id) => bump(id) }, createElement(Orig, props)),
  };
});

vi.mock('../components/tree/TreeRow', async (orig) => {
  const mod = await orig<typeof import('../components/tree/TreeRow')>();
  const Orig = mod.TreeRow;
  return {
    ...mod,
    TreeRow: (props: ComponentProps<typeof Orig>) =>
      createElement(Profiler, { id: `treerow:${props.title ?? props.label}`, onRender: (id) => bump(id) }, createElement(Orig, props)),
  };
});

import { Workspace } from '../components/Workspace';
import { Sidebar } from '../components/Sidebar';
import { RightBar } from '../components/RightBar';
import { Markdown } from '../markdown/Markdown';
import { DictationHud } from '../plugins/ai/DictationHud';
import { useDictation } from '../plugins/ai/dictation';
import * as dictationTargets from '../plugins/ai/targets';
import { useGit, useRepoBranch } from '../plugins/git/state';
import { SearchPanel } from '../plugins/search/SearchPanel';
import * as searchState from '../plugins/search/state';
import { setSearch, useSearch } from '../plugins/search/state';
import { Performance } from '../components/settings/Performance';
import { useScrollView } from '../lib/windowed';
import { recordFrameDuration, recordLongTask, renderMetrics, resetPerfMetrics } from '../perf';
import { useStore } from '../state/store';
import { useSettings } from '../settings';
import { definePlugins } from '../plugins/registry';
import type { MachineState } from '../lib/machine';
import * as L from '../workbench/layout';
import * as actionsMod from '../actions';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function pointerEvent(type: string, init: MouseEventInit = {}): Event {
  const Ctor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  return new Ctor(type, { bubbles: true, cancelable: true, button: 0, ...init });
}

const machine = (id: string, label = id): MachineState => ({
  id,
  label,
  kind: 'local',
  enabled: true,
  status: 'ready',
  updated_at: 0,
  info: { version: '1', hostname: label, os: 'darwin', arch: 'arm64', home: '/home/u', user: 'u' },
});

function twoTabLayout(): L.Layout {
  return {
    version: 2,
    workspaces: [
      {
        id: 'w1w1w1w1',
        name: 'Workspace',
        cwd: '/home/u',
        tabs: [
          {
            name: 'Main',
            root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 't1' }, { terminal: 't2' }] },
            focused: 't1',
          },
          {
            name: 'Other',
            root: { terminal: 't3' },
            focused: 't3',
          },
        ],
        selected: 0,
      },
    ],
    selected: 0,
  };
}

let host: HTMLDivElement;
let root: Root;
let hub: FakeHub;

beforeEach(() => {
  counters.clear();
  resetPerfMetrics();
  useSearch.setState({
    query: '',
    regex: false,
    caseSensitive: false,
    wholeWord: false,
    include: '',
    exclude: '',
    details: false,
    scope: undefined,
    result: undefined,
    busy: false,
    error: undefined,
    collapsed: {},
    cursor: undefined,
  });
  definePlugins([]);
  useSettings.setState({ loaded: true, values: {} });
  useStore.setState({
    machineId: 'm',
    machines: { m: machine('m', 'local') },
    order: ['m'],
    sidebarOpen: true,
    sidebarWidth: 260,
    panel: undefined,
    panelWidth: 320,
    viewOnly: false,
  });
  hub = new FakeHub();
  hub.machine(
    'm',
    [FakeHub.term('t1', { cwd: '/home/u' }), FakeHub.term('t2', { cwd: '/home/u' }), FakeHub.term('t3', { cwd: '/home/u' })],
    twoTabLayout(),
  );
  hub.install();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function mountWorkspace(withShell = false) {
  await act(async () => {
    hub.model.subscribe('m');
    await settle();
  });
  await act(async () => {
    const ws = createElement(Profiler, { id: 'workspace', onRender: () => bump('workspace') }, createElement(Workspace));
    if (withShell) {
      root.render(
        createElement(
          'div',
          { className: 'app', style: { '--sidebar-w': '260px' } as React.CSSProperties },
          createElement(Sidebar),
          ws,
          createElement(RightBar),
        ),
      );
    } else {
      root.render(ws);
    }
  });
  await act(async () => settle());
}

describe('P0 render-count isolation', () => {
  it('(a) a single terminal event re-renders only its own pane (no sibling panes, no TabBar, and zero renders on duplicate state)', async () => {
    await mountWorkspace(false);
    expect(host.querySelectorAll('.pane')).toHaveLength(2);
    expect(host.querySelectorAll('.tab[role="tab"]')).toHaveLength(2);

    // Spy on Workspace body (selectedWorkspace) and the tab labels (tabCaption) alongside per-pane Profilers.
    const wsRenderSpy = vi.spyOn(L, 'selectedWorkspace');
    const tabLabelSpy = vi.spyOn(actionsMod, 'tabCaption');
    counters.clear();
    wsRenderSpy.mockClear();
    tabLabelSpy.mockClear();

    // Update t1's foreground process (does not alter explicit tab names or sibling panes).
    await act(async () => {
      hub.event('m', 'foreground', 't1', { pid: 501, argv: ['vim', 'main.ts'], cwd: '/home/u/proj' });
      await settle();
    });

    // Only t1's PaneHeader updates; sibling t2, other-tab t3, Workspace, and TabBar/TabItem do not re-render.
    expect(countOf('header:t1')).toBeGreaterThanOrEqual(1);
    expect(countOf('term:t1')).toBe(0);
    expect(countOf('header:t2')).toBe(0);
    expect(countOf('header:t3')).toBe(0);
    expect(countOf('term:t2')).toBe(0);
    expect(countOf('term:t3')).toBe(0);
    expect(wsRenderSpy).not.toHaveBeenCalled();
    expect(tabLabelSpy).not.toHaveBeenCalled();

    // Identical duplicate event / snapshot produces zero renders everywhere (structural sharing).
    counters.clear();
    wsRenderSpy.mockClear();
    tabLabelSpy.mockClear();
    await act(async () => {
      hub.event('m', 'foreground', 't1', { pid: 501, argv: ['vim', 'main.ts'], cwd: '/home/u/proj' });
      await settle();
    });
    expect(countOf('header:t1')).toBe(0);
    expect(countOf('header:t2')).toBe(0);
    expect(countOf('term:t1')).toBe(0);
    expect(countOf('term:t2')).toBe(0);
    expect(wsRenderSpy).not.toHaveBeenCalled();
    expect(tabLabelSpy).not.toHaveBeenCalled();
    expect(countOf('workspace')).toBe(0);
  });

  it('(b) dragging the sidebar updates CSS variables only during pointermove and triggers zero pane re-renders', async () => {
    await mountWorkspace(true);
    const appEl = host.querySelector<HTMLElement>('.app')!;
    const resizer = host.querySelector<HTMLElement>('.sidebar-resizer')!;
    expect(resizer).not.toBeNull();

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    counters.clear();
    setItemSpy.mockClear();

    await act(async () => {
      resizer.dispatchEvent(pointerEvent('pointerdown', { clientX: 260 }));
      for (let i = 1; i <= 20; i++) {
        window.dispatchEvent(pointerEvent('pointermove', { clientX: 260 + i * 4 }));
      }
    });

    // During pointermove: CSS variable moved directly on DOM, zero store commits,
    // zero localStorage writes, and zero Workspace/pane renders.
    expect(appEl.style.getPropertyValue('--sidebar-w')).toBe('340px');
    expect(useStore.getState().sidebarWidth).toBe(260);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(countOf('workspace')).toBe(0);
    expect(countOf('header:t1')).toBe(0);
    expect(countOf('header:t2')).toBe(0);
    expect(countOf('term:t1')).toBe(0);
    expect(countOf('term:t2')).toBe(0);

    // On pointerup: width commits once to the store while panes still experience zero re-renders.
    await act(async () => {
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 340 }));
    });
    expect(useStore.getState().sidebarWidth).toBe(340);
    expect(countOf('workspace')).toBe(0);
    expect(countOf('header:t1')).toBe(0);
    expect(countOf('header:t2')).toBe(0);
    expect(countOf('term:t1')).toBe(0);
    expect(countOf('term:t2')).toBe(0);
  });

  it('dragging a split divider updates --split-pos without re-rendering panes during pointermove', async () => {
    await mountWorkspace(false);
    const panesEl = host.querySelector<HTMLElement>('.tab-panes')!;
    const handle = host.querySelector<HTMLElement>('.split-handle')!;
    expect(handle).not.toBeNull();
    vi.spyOn(panesEl, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    counters.clear();
    await act(async () => {
      handle.dispatchEvent(pointerEvent('pointerdown', { clientX: 500, clientY: 300 }));
      for (let i = 1; i <= 15; i++) {
        window.dispatchEvent(pointerEvent('pointermove', { clientX: 500 + i * 10, clientY: 300 }));
      }
    });

    // CSS var moved directly without React renders during pointermove.
    expect(handle.style.getPropertyValue('--split-pos')).toBe('65%');
    expect(handle.classList.contains('dragging')).toBe(true);
    expect(countOf('workspace')).toBe(0);
    expect(countOf('header:t1')).toBe(0);
    expect(countOf('header:t2')).toBe(0);
    expect(countOf('term:t1')).toBe(0);
    expect(countOf('term:t2')).toBe(0);

    // Committing on pointerup writes the layout once.
    await act(async () => {
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 650, clientY: 300 }));
      await settle();
    });
    expect(handle.classList.contains('dragging')).toBe(false);
    const saved = hub.layout('m')?.workspaces[0].tabs[0].root;
    expect(saved && 'ratio' in saved ? saved.ratio : 0).toBeCloseTo(0.65, 2);
  });
});

describe('P1 stability & high-frequency isolation', () => {
  it('keeps Markdown DOM nodes mounted across streaming content updates', async () => {
    const base = 'Intro\n\n```ts\nconst x = 1;\n```\n\nTail';
    await act(async () => {
      root.render(createElement(Markdown, { text: base }));
    });
    // The code block's renderer loads lazily: wait a tick at a time inside
    // act, so the suspended resource resolves where React expects it.
    for (let i = 0; i < 120 && !host.querySelector('.md-code'); i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(host.querySelector('.md-code')).not.toBeNull();
    const codeBoxBefore = host.querySelector('.md-code');

    for (let i = 0; i < 5; i++) {
      await act(async () => {
        root.render(createElement(Markdown, { text: `${base} chunk-${i}` }));
      });
    }
    expect(host.querySelector('.md-code')).toBe(codeBoxBefore);
  });

  it('isolates dictation rms updates to DictationMeter using CSS transform without re-rendering DictationHud', async () => {
    useDictation.setState({ phase: 'listening', rms: 0.1, error: undefined });
    const hudBodySpy = vi.spyOn(dictationTargets, 'dictationTargetSpot');
    await act(async () => {
      root.render(createElement(DictationHud));
    });
    const watchSpy = vi.spyOn(dictationTargets, 'dictationTargetWatch');
    hudBodySpy.mockClear();
    watchSpy.mockClear();

    for (let i = 1; i <= 10; i++) {
      await act(async () => {
        useDictation.setState({ rms: i * 0.08 });
      });
    }
    // DictationHud itself did not re-render; only DictationMeter updated the bar's scaleX transform.
    expect(watchSpy).not.toHaveBeenCalled();
    const bar = document.body.querySelector<HTMLElement>('.ai-dictation-meter-fill');
    expect(bar).not.toBeNull();
    expect(bar?.style.transform).toMatch(/^scaleX\(/);
    await act(async () => {
      useDictation.setState({ phase: 'idle', rms: 0 });
    });
  });

  it('useRepoBranch ignores git readAt churn and only re-renders when branch changes', async () => {
    useGit.setState({
      repos: {
        'm\0/repo': {
          version: 1,
          refs: 1,
          readAt: 1,
          status: { branch: 'main', head: 'abcdef123456', ahead: 0, behind: 0, files: [], truncated: false },
        },
      },
    });
    function Probe() {
      const branch = useRepoBranch('m', '/repo');
      bump('branch-probe');
      return createElement('span', null, branch ?? '');
    }
    await act(async () => root.render(createElement(Probe)));
    expect(host.textContent).toBe('main');
    counters.clear();

    // Update readAt 5 times with same branch -> zero re-renders.
    for (let i = 2; i <= 6; i++) {
      await act(async () => {
        const cur = useGit.getState().repos['m\0/repo'];
        useGit.setState({ repos: { 'm\0/repo': { ...cur, readAt: i } } });
      });
    }
    expect(countOf('branch-probe')).toBe(0);

    // Changing branch triggers exactly 1 re-render.
    await act(async () => {
      const cur = useGit.getState().repos['m\0/repo'];
      useGit.setState({
        repos: { 'm\0/repo': { ...cur, status: { ...cur.status!, branch: 'feat/perf' }, readAt: 7 } },
      });
    });
    expect(countOf('branch-probe')).toBe(1);
    expect(host.textContent).toBe('feat/perf');
  });

  it('useScrollView skips state updates when sub-row scrolling keeps the same visible range', async () => {
    function ListProbe() {
      const view = useScrollView(200, 24, 4);
      return createElement('div', { className: 'list-probe', ref: view.ref, onScroll: view.onScroll }, `${view.top}:${view.height}`);
    }
    await act(async () =>
      root.render(createElement(Profiler, { id: 'scroll-probe', onRender: () => bump('scroll-probe') }, createElement(ListProbe))),
    );
    const el = host.querySelector<HTMLElement>('.list-probe')!;
    let top = 0;
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    counters.clear();

    // 10 sub-row scroll ticks within the same 24px row -> zero commits.
    for (let px = 1; px <= 10; px++) {
      top = px;
      await act(async () => void el.dispatchEvent(new Event('scroll')));
    }
    expect(countOf('scroll-probe')).toBe(0);

    // Crossing into a new row commits once.
    top = 48;
    await act(async () => void el.dispatchEvent(new Event('scroll')));
    expect(countOf('scroll-probe')).toBe(1);
  });
});

describe('P4 React Compiler pilot (SearchPanel)', () => {
  it('compiles SearchPanel with react/compiler-runtime and skips untouched TreeRow re-renders', async () => {
    // Prevent mount/option effects from issuing an unmocked live search fetch that clears seeded results under load.
    const runSpy = vi.spyOn(searchState, 'runSearch').mockResolvedValue(undefined);
    try {
      // Confirm Babel React Compiler transformed SearchPanel in this build/test pipeline.
      expect(SearchPanel.toString()).toMatch(/memo_cache_sentinel|_c\(/);

      const files = ['src/alpha.ts', 'src/beta.ts', 'src/gamma.ts'].map((path) => ({
        path,
        matches: [1, 2, 3].map((line) => ({
          line,
          col: 1,
          preview: `match ${path}:${line}`,
          ranges: [[0, 5]] as Array<[number, number]>,
        })),
      }));
      setSearch({
        query: 'match',
        cursor: 'f:src/alpha.ts',
        result: {
          m: 'm',
          key: 'match:/home/u',
          data: { dir: '/home/u', engine: 'rg', matchCount: 9, truncated: false, files },
        },
      });

      await act(async () => {
        root.render(createElement(SearchPanel));
      });
      expect(host.querySelectorAll('.search-row')).toHaveLength(12);

      // Toggling unrelated toolbar/filter states skips ALL 12 TreeRow re-renders.
      counters.clear();
      await act(async () => {
        setSearch({ details: true });
        setSearch({ caseSensitive: true });
        setSearch({ wholeWord: true });
        setSearch({ regex: true });
      });
      const optionRenders = Array.from(counters.entries())
        .filter(([k]) => k.startsWith('treerow:'))
        .reduce((sum, [, n]) => sum + n, 0);
      expect(optionRenders).toBe(0);

      // Moving cursor from file 0 to file 1 re-renders ONLY the 2 changed rows;
      // the other 10 untouched rows have 0 TreeRow renders.
      counters.clear();
      await act(async () => {
        setSearch({ cursor: 'f:src/beta.ts' });
      });
      // (A file's row is counted by its label: its path is its tooltip's.)
      expect(countOf('treerow:alpha.ts')).toBe(1);
      expect(countOf('treerow:beta.ts')).toBe(1);
      expect(countOf('treerow:gamma.ts')).toBe(0);
      const totalCursorRenders = Array.from(counters.entries())
        .filter(([k]) => k.startsWith('treerow:'))
        .reduce((sum, [, n]) => sum + n, 0);
      expect(totalCursorRenders).toBe(2);
    } finally {
      runSpy.mockRestore();
    }
  });
});

describe('P0 perf.ts metrics and Settings -> Performance tab', () => {
  it('computes long-task totals, frame timing percentiles/buckets, and renders them in Settings', async () => {
    recordLongTask(60, 100);
    recordLongTask(120, 300);
    for (const dt of [8, 12, 16, 16.5, 22, 35, 60]) recordFrameDuration(dt);

    const m = renderMetrics();
    expect(m.longTasks.count).toBe(2);
    expect(m.longTasks.totalMs).toBe(180);
    expect(m.longTasks.maxMs).toBe(120);
    expect(m.frames.count).toBe(7);
    expect(m.frames.dropped).toBe(3); // 22, 35, 60 > 20ms
    expect(m.frames.maxMs).toBe(60);
    expect(m.frames.p50Ms).toBe(16.5);
    expect(m.frames.buckets).toEqual({ fast: 4, ok: 1, slow: 1, jank: 1 });

    await act(async () => {
      root.render(createElement(Performance));
    });
    expect(host.textContent).toContain('180');
    expect(host.textContent).toContain('60');

    resetPerfMetrics();
    const after = renderMetrics();
    expect(after.longTasks.count).toBe(0);
    expect(after.frames.count).toBe(0);
  });
});
