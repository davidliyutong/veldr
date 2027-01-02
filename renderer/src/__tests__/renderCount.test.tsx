// @vitest-environment jsdom
//
// P0 React Profiler render-count assertions:
// (a) a single terminal event re-renders only its own pane (no sibling panes or tab bar);
// (b) dragging the sidebar (and split dividers) triggers zero pane re-renders and zero
//     store/localStorage writes during pointermove;
// (c) streaming Markdown keeps its DOM tree mounted without unmounting code blocks;
// (d) sub-row scroll stays isolated;
// (e) P0 perf.ts long-task & frame distribution collectors.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler, type ComponentProps } from 'react';
import { withTestRoot } from '@test/teardown';

const counters = new Map<string, number>();
const bump = (key: string) => counters.set(key, (counters.get(key) ?? 0) + 1);
const countOf = (key: string) => counters.get(key) ?? 0;

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), ws: null } }));

vi.mock('../terminal/desktopView', () => ({
  registerTerminalRenderer: () => () => {},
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

import { TabView, Workspace } from '../components/Workspace';
import { Sidebar } from '../components/Sidebar';
import { RightBar } from '../components/RightBar';
import { Dock } from '../components/Dock';
import { Inbox } from '../../../plugins/agents/ui/Inbox';
import { Files, GitBranch } from 'lucide-react';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { useScrollView } from '@workspace/ui/windowed';
import { recordFrameDuration, recordLongTask, renderMetrics, resetPerfMetrics } from '../platform/perf';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import { useSettings } from '../core/settings';
import { definePlugins } from '../plugin-host/registry';
import type { PluginDef } from '../plugin-host/api';
import * as L from '../core/layout';
import * as actionsMod from '../actions';
import { FakeHub, machineMap, readyMachine, settle } from './fakeTerms';
import { layoutOf, splitTab, termTab, workspaceOf } from './layoutFixtures';

function pointerEvent(type: string, init: MouseEventInit = {}): Event {
  const Ctor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  return new Ctor(type, { bubbles: true, cancelable: true, button: 0, ...init });
}

function twoTabLayout(): L.Layout {
  return layoutOf(
    workspaceOf([splitTab({ terminal: 't1' }, { terminal: 't2' }, { focused: 't1', name: 'Main' }), termTab('t3', { name: 'Other' })], {
      id: 'w1w1w1w1',
      name: 'Workspace',
      cwd: '/home/u',
    }),
  );
}

const ui = withTestRoot();
let hub: FakeHub;

beforeEach(() => {
  counters.clear();
  resetPerfMetrics();
  definePlugins([]);
  useSettings.setState({ loaded: true, values: {} });
  useStore.setState({
    machineId: 'm',
    machines: machineMap(readyMachine('m', { kind: 'local', label: 'local', os: 'darwin', arch: 'arm64' })),
    order: ['m'],
    sidebarOpen: true,
    sidebarWidth: 260,
    panel: undefined,
    panelWidth: 320,
  });
  hub = new FakeHub();
  hub.machine(
    'm',
    [FakeHub.term('t1', { cwd: '/home/u' }), FakeHub.term('t2', { cwd: '/home/u' }), FakeHub.term('t3', { cwd: '/home/u' })],
    twoTabLayout(),
  );
  hub.install();
});

afterEach(async () => {
  await ui.unmount();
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
      ui.draw(
        createElement(
          'div',
          { className: 'app', style: { '--sidebar-w': '260px' } as React.CSSProperties },
          createElement(Sidebar),
          ws,
          createElement(RightBar),
        ),
      );
    } else {
      ui.draw(ws);
    }
  });
  await act(async () => settle());
}

describe('P0 render-count isolation', () => {
  it('(a) a single terminal event re-renders only its own pane (no sibling panes, no TabBar, and zero renders on duplicate state)', async () => {
    await mountWorkspace(false);
    expect(ui.host.querySelectorAll('.pane')).toHaveLength(2);
    expect(ui.host.querySelectorAll('.tab[role="tab"]')).toHaveLength(2);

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
    const appEl = ui.host.querySelector<HTMLElement>('.app')!;
    const resizer = ui.host.querySelector<HTMLElement>('.sidebar-resizer')!;
    expect(resizer).not.toBeNull();

    vi.useFakeTimers();
    try {
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
      const setPropSpy = vi.spyOn(appEl.style, 'setProperty');
      counters.clear();
      setItemSpy.mockClear();

      await act(async () => {
        resizer.dispatchEvent(pointerEvent('pointerdown', { clientX: 260 }));
        for (let i = 1; i <= 20; i++) {
          window.dispatchEvent(pointerEvent('pointermove', { clientX: 260 + i * 4 }));
        }
      });

      expect(resizer.hasAttribute('data-dragging')).toBe(true);
      // All 20 pointermove events within a frame coalesce into a single rAF DOM write.
      expect(setPropSpy).toHaveBeenCalledTimes(0);
      await act(async () => {
        vi.advanceTimersToNextFrame();
      });
      expect(setPropSpy).toHaveBeenCalledTimes(1);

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
      expect(resizer.hasAttribute('data-dragging')).toBe(false);
      expect(useStore.getState().sidebarWidth).toBe(340);
      expect(countOf('workspace')).toBe(0);
      expect(countOf('header:t1')).toBe(0);
      expect(countOf('header:t2')).toBe(0);
      expect(countOf('term:t1')).toBe(0);
      expect(countOf('term:t2')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('dragging a split divider updates --split-pos without re-rendering panes during pointermove', async () => {
    await mountWorkspace(false);
    const panesEl = ui.host.querySelector<HTMLElement>('.tab-panes')!;
    const handle = ui.host.querySelector<HTMLElement>('.split-handle')!;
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

    // The divider is local, including on pointerup.
    const revision = hub.machines.get('m')!.version;
    await act(async () => {
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 650, clientY: 300 }));
      await settle();
    });
    expect(handle.classList.contains('dragging')).toBe(false);
    expect(hub.machines.get('m')!.version).toBe(revision);
    const saved = hub.model.layout('m')?.workspaces[0].tabs[0].root;
    expect(saved && 'ratio' in saved ? saved.ratio : 0).toBeCloseTo(0.65, 2);
  });
});

describe('P1 stability & high-frequency isolation', () => {
  it('keeps Markdown DOM nodes mounted across streaming content updates', async () => {
    const base = 'Intro\n\n```ts\nconst x = 1;\n```\n\nTail';
    await act(async () => {
      ui.draw(createElement(Markdown, { text: base }));
    });
    // The code block's renderer loads lazily: wait a tick at a time inside
    // act, so the suspended resource resolves where React expects it.
    for (let i = 0; i < 120 && !ui.host.querySelector('.md-code'); i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(ui.host.querySelector('.md-code')).not.toBeNull();
    const codeBoxBefore = ui.host.querySelector('.md-code');

    for (let i = 0; i < 5; i++) {
      await act(async () => {
        ui.draw(createElement(Markdown, { text: `${base} chunk-${i}` }));
      });
    }
    expect(ui.host.querySelector('.md-code')).toBe(codeBoxBefore);
  });

  it('useScrollView skips state updates when sub-row scrolling keeps the same visible range', async () => {
    function ListProbe() {
      const view = useScrollView(200, 24, 4);
      return createElement('div', { className: 'list-probe', ref: view.ref, onScroll: view.onScroll }, `${view.top}:${view.height}`);
    }
    await ui.renderAsync(createElement(Profiler, { id: 'scroll-probe', onRender: () => bump('scroll-probe') }, createElement(ListProbe)));
    const el = ui.host.querySelector<HTMLElement>('.list-probe')!;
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

describe('P0 perf.ts metrics', () => {
  it('computes long-task totals, frame timing percentiles/buckets, and resets cleanly', () => {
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

    resetPerfMetrics();
    const after = renderMetrics();
    expect(after.longTasks.count).toBe(0);
    expect(after.frames.count).toBe(0);
  });
});

describe('Wave 2A state narrowing & rAF batching', () => {
  it('triggers zero Workspace, RightBar, and Dock renders on unrelated setting edits', async () => {
    const plugin = (id: string, icon: PluginDef['icon']): PluginDef => ({
      id,
      title: 'plugins.gui.title',
      icon,
      panels: [{ id, title: 'plugins.gui.title', icon, component: () => createElement('div', null, id) }],
    });
    const noPanelPlugin: PluginDef = { id: 'nopanel', title: 'plugins.gui.title', icon: Files };
    definePlugins([plugin('files', Files), plugin('git', GitBranch), noPanelPlugin]);
    useStore.getState().setPanelPlace('git', 'bottom');
    useStore.getState().setPanel('files');
    useStore.getState().setDock('git');

    await act(async () => {
      hub.model.subscribe('m');
      await settle();
    });
    await act(async () => {
      ui.draw(
        createElement(
          'div',
          { className: 'app' },
          createElement(Profiler, { id: 'workspace', onRender: () => bump('workspace') }, createElement(Workspace)),
          createElement(Profiler, { id: 'rightbar', onRender: () => bump('rightbar') }, createElement(RightBar)),
          createElement(Profiler, { id: 'dock', onRender: () => bump('dock') }, createElement(Dock)),
        ),
      );
    });
    await act(async () => settle());
    const wsBodySpy = vi.spyOn(L, 'selectedWorkspace');
    counters.clear();
    wsBodySpy.mockClear();

    for (const [key, value] of [
      ['terminal.fontSize', 15],
      ['notifications.sound', false],
      ['editor.wordWrap', true],
      ['git.autoFetch', 5],
    ] as const) {
      await act(async () => {
        useSettings.setState((st) => ({ values: { ...st.values, [key]: { value, source: 'global' } } }));
      });
    }

    expect(countOf('workspace')).toBe(0);
    expect(wsBodySpy).not.toHaveBeenCalled();
    expect(countOf('rightbar')).toBe(0);
    expect(countOf('dock')).toBe(0);

    // Toggling a non-panel plugin leaves Workspace body, RightBar, and Dock untouched.
    await act(async () => {
      useSettings.setState((st) => ({
        values: { ...st.values, 'plugins.nopanel.enabled': { value: false, source: 'global' } },
      }));
    });
    expect(wsBodySpy).not.toHaveBeenCalled();
    expect(countOf('rightbar')).toBe(0);
    expect(countOf('dock')).toBe(0);

    // Turning off a panel plugin's enable switch updates RightBar cleanly without re-rendering Workspace.
    await act(async () => {
      useSettings.setState((st) => ({
        values: { ...st.values, 'plugins.files.enabled': { value: false, source: 'global' } },
      }));
    });
    expect(countOf('rightbar')).toBeGreaterThanOrEqual(1);
    expect(wsBodySpy).not.toHaveBeenCalled();
  });

  it('coalesces rapid /api/v1/term metadata bursts per frame and triggers zero TabView/Inbox renders when status is unchanged', async () => {
    await act(async () => {
      hub.model.subscribe('m');
      await settle();
    });
    const layout = useTerms.getState().layouts.m!;
    const ws = layout.workspaces[0];
    const tab = ws.tabs[0];
    await act(async () => {
      ui.draw(
        createElement(
          'div',
          null,
          createElement(Profiler, { id: 'tabview', onRender: () => bump('tabview') }, createElement(TabView, { m: 'm', ws: ws.id, tab })),
          createElement(Profiler, { id: 'inbox', onRender: () => bump('inbox') }, createElement(Inbox)),
        ),
      );
    });
    await act(async () => settle());

    vi.useFakeTimers();
    let storePublishes = 0;
    const unsub = useTerms.subscribe(() => {
      storePublishes++;
    });
    const tabPanesSpy = vi.spyOn(L, 'tabPanes');
    try {
      const layoutsBefore = useTerms.getState().layouts;
      counters.clear();
      tabPanesSpy.mockClear();

      // Burst of 10 metadata updates across foreground, title, cwd, labels, and turn in one frame.
      await act(async () => {
        for (let i = 0; i < 5; i++) {
          hub.event('m', 'foreground', 't1', { pid: 600 + i, argv: ['node', `step-${i}.js`], cwd: `/home/u/dir-${i}` });
          hub.event('m', 'title', 't1', { title: `Build ${i}` });
        }
      });

      // Deferred until next animation frame (zero synchronous storm).
      expect(storePublishes).toBe(0);
      await act(async () => {
        vi.advanceTimersToNextFrame();
      });

      // All 10 updates coalesced into a single publish; layouts identity preserved;
      // TabView itself and Inbox do not re-render (only t1's PaneHeader updates once).
      expect(storePublishes).toBe(1);
      expect(useTerms.getState().layouts).toBe(layoutsBefore);
      expect(useTerms.getState().machines.m.terminals.t1.title).toBe('Build 4');
      expect(tabPanesSpy).not.toHaveBeenCalled();
      expect(countOf('header:t1')).toBe(1);
      expect(countOf('header:t2')).toBe(0);
      expect(countOf('inbox')).toBe(0);

      // Duplicate metadata event with identical payload triggers zero publishes even after a frame.
      storePublishes = 0;
      counters.clear();
      tabPanesSpy.mockClear();
      await act(async () => {
        hub.event('m', 'title', 't1', { title: 'Build 4' });
        vi.advanceTimersToNextFrame();
      });
      expect(storePublishes).toBe(0);
      expect(tabPanesSpy).not.toHaveBeenCalled();
      expect(countOf('header:t1')).toBe(0);
      expect(countOf('inbox')).toBe(0);
    } finally {
      unsub();
      vi.useRealTimers();
    }
  });
});
