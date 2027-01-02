// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const shellRef = vi.hoisted(() => ({ current: undefined as unknown }));
const connHandlers = vi.hoisted(() => ({ current: undefined as Record<string, (...args: unknown[]) => unknown> | undefined }));
const openedChannels = vi.hoisted(
  () => [] as Array<{ path: string; onmessage?: (ev: MessageEvent) => void; onclose?: () => void; close: ReturnType<typeof vi.fn> }>,
);

vi.mock('../../host/desktop/bridge', () => ({
  readDesktopShell: () => shellRef.current,
}));
vi.mock('../../host/transport', () => ({
  openChannel: vi.fn((path: string) => {
    const ws = { path, close: vi.fn() } as {
      path: string;
      onmessage?: (ev: MessageEvent) => void;
      onclose?: () => void;
      close: ReturnType<typeof vi.fn>;
    };
    openedChannels.push(ws);
    return ws as unknown as WebSocket;
  }),
  wsURL: (p: string) => `ws://localhost${p}`,
}));
vi.mock('../../lib/conn', () => ({
  conn: {
    start: vi.fn((handlers: Record<string, (...args: unknown[]) => unknown>) => {
      connHandlers.current = handlers;
    }),
    setTheme: vi.fn(),
  },
}));
vi.mock('../../app/bootstrap', () => ({
  startBootstrap: () => ({}),
  retryFailedBootstrap: vi.fn(async () => {}),
  loadConfig: vi.fn(async () => {}),
}));
vi.mock('../../lib/files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/files')>()),
  listDir: vi.fn(async (_m: string, path: string) => ({
    dir: { path: path === '~' ? '/home/u' : path, is_dir: true },
    entries: [],
  })),
  formatSize: () => '0 B',
}));
vi.mock('../../terminal/desktopView', () => ({
  registerTerminalRenderer: () => () => {},
  TerminalView: ({ terminal }: { terminal: string }) => createElement('div', { className: 'mock-term' }, terminal),
}));

import { detachedRecordForTab, openDetachedTab, portalTabs, useDetachedTabs } from '../../workbench/detachedWindow';
import { isOutsideWindow } from '../../workbench/drag';
import { otherTab, visibleSlotToLayoutSlot } from '../../workbench/tabDrag';
import { tabMenu } from '../../commands/menus';
import { isItem } from '@workspace/ui/contextMenu';
import { Workspace } from '../../components/Workspace';
import { inWindow } from '@workspace/ui/window';
import { DetachedTabs } from '../../app/DetachedTabApp';
import { actions, current } from '../../actions';
import { commandEnabled } from '../../commands/keymap';
import { useSettings } from '../../core/settings';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import { FakeHub, machineMap, readyMachine } from '../fakeTerms';
import { layoutOf, termTab, workspaceOf } from '../layoutFixtures';
import { setUnsaved } from '../../state/panes';
import { workingCopies } from '../../editor/workingCopy';
import { confirmDialog, useDialog } from '@workspace/ui/dialogState';
import { updateBadge } from '../../attention/notify';
import { noteViewSeen } from '../../attention/seen';
import { t } from '../../i18n';
import { registerStandaloneRoute } from '../../platform/windowMode';
import { APP_NAME } from '@workspace/client-core/brand';
import * as L from '../../core/layout';
import { commands } from '../../commands/commands';

function tabLayout(count = 2): L.Layout {
  const tabs = Array.from({ length: count }, (_, i) => termTab('t' + (i + 1)));
  return layoutOf(workspaceOf(tabs, { id: 'ws1', name: 'demo', cwd: '/tmp' }));
}

async function setLiveLayout(initial: L.Layout) {
  const hub = new FakeHub();
  hub.machine(
    'local',
    ['t1', 't2', 't3'].map((address, i) => FakeHub.term(address, { title: ['zsh', 'vim', 'node'][i], cwd: '/tmp' })),
    L.sharedLayout(initial),
  );
  await hub.mount(readyMachine('local', { kind: 'local' }));
  return () => hub.model.layout('local')!;
}

describe('detached tab windows', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    shellRef.current = undefined;
    connHandlers.current = undefined;
    openedChannels.length = 0;
    window.history.replaceState({}, '', '/');
    vi.spyOn(window, 'focus').mockImplementation(() => {});

    await setLiveLayout(tabLayout());
    useSettings.setState({
      client: 'desktop',
      values: {},
    });
    useDetachedTabs.setState({ records: {} });
    useDialog.setState({ current: undefined });
    useStore.setState({
      machineId: 'local',
      order: ['local'],
      machines: machineMap(
        readyMachine('local', {
          label: 'Local',
          kind: 'local',
          platform: 'darwin/arm64',
          os: 'darwin',
          arch: 'arm64',
          info: { hostname: 'mac', version: '1' },
        }),
      ),
      toasts: [],
      renaming: undefined,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    workingCopies.reset();
    setUnsaved('local', 't1', undefined);
    setUnsaved('local', 't2', undefined);
    setUnsaved('local', 'view:ed1', undefined);
    useDetachedTabs.setState({ records: {} });
    useDialog.setState({ current: undefined });
    shellRef.current = undefined;
    window.history.replaceState({}, '', '/');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('detects when a drag point leaves the viewport', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    expect(isOutsideWindow(600, 400)).toBe(false);
    expect(isOutsideWindow(-1, 400)).toBe(true);
    expect(isOutsideWindow(1201, 400)).toBe(true);
    expect(isOutsideWindow(600, -5)).toBe(true);
    expect(isOutsideWindow(600, 805)).toBe(true);
  });

  it('offers Move to New Window in the tab context menu', () => {
    const entries = tabMenu('local', 'ws1', 0).filter(isItem);
    expect(entries.some((e) => e.label === t('menu.openInNewWindow'))).toBe(true);
  });

  it('opens a popup window in browsers and warns if blocked', async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const child = frame.contentWindow!;
    vi.spyOn(child, 'focus').mockImplementation(() => {});
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(child);
    try {
      expect(await openDetachedTab('local', 'ws1', 0)).toBe(true);
      expect(openSpy).toHaveBeenCalledWith('about:blank', expect.any(String), expect.stringContaining('popup'));
      await act(async () => root.render(createElement(DetachedTabs)));
      expect(child.document.querySelector('.detached-app')).toBeTruthy();
      expect(current()?.focused).toBe('t2');
      expect(inWindow(child, current)?.focused).toBe('t1');
      expect(await openDetachedTab('local', 'ws1', 0)).toBe(true);
      expect(openSpy).toHaveBeenCalledTimes(1);
    } finally {
      act(() => portalTabs().forEach((p) => p.dispose()));
      frame.remove();
    }
    openSpy.mockReturnValue(null);
    expect(await openDetachedTab('local', 'ws1', 1)).toBe(false);
    expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('window.popupBlocked'));
  });

  it('keeps child questions independent and cancels the right one after an asynchronous signal', async () => {
    const frames = [0, 1].map(() => document.body.appendChild(document.createElement('iframe')));
    const [a, b] = frames.map((f) => f.contentWindow!);
    const abort = new AbortController();
    const question = (target: Window, title: string, signal?: AbortSignal) =>
      inWindow(target, () => confirmDialog({ title, message: title, confirm: 'OK' }, signal));
    vi.spyOn(window, 'open').mockReturnValueOnce(a).mockReturnValueOnce(b);
    for (const child of [a, b]) vi.spyOn(child, 'focus').mockImplementation(() => {});
    try {
      await openDetachedTab('local', 'ws1', 0);
      await openDetachedTab('local', 'ws1', 1);
      expect(inWindow(a, current)?.focused).toBe('t1');
      expect(inWindow(b, current)?.focused).toBe('t2');
      await act(async () => root.render(createElement(DetachedTabs)));
      let first!: Promise<boolean>, second!: Promise<boolean>;
      await act(async () => {
        first = question(a, 'A', abort.signal);
        second = question(b, 'B');
        await import('../../components/Dialogs');
      });
      expect(useDialog.getState().current).toBeUndefined();
      expect(a.document.querySelector('[role=dialog]')?.getAttribute('aria-label')).toBe('A');
      expect(b.document.querySelector('[role=dialog]')?.getAttribute('aria-label')).toBe('B');
      await act(async () => inWindow(b, () => abort.abort()));
      expect(await first).toBe(false);
      expect(useDialog.forWindow(a).getState().current).toBeUndefined();
      expect(useDialog.forWindow(b).getState().current).toMatchObject({ kind: 'confirm', title: 'B' });
      await act(async () =>
        portalTabs()
          .find((p) => p.target === b)
          ?.dispose(),
      );
      expect(await second).toBe(false);
      expect(portalTabs().map((p) => p.panes)).toEqual([['t1']]);
    } finally {
      act(() => portalTabs().forEach((p) => p.dispose()));
      for (const frame of frames) frame.remove();
    }
  });
  it('closing a browser popup returns its whole tab to the main window and ends nothing', async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const child = frame.contentWindow!;
    vi.spyOn(child, 'focus').mockImplementation(() => {});
    vi.spyOn(window, 'open').mockReturnValue(child);
    const close = vi.spyOn(terms, 'closePresentations');
    try {
      await openDetachedTab('local', 'ws1', 0);
      await act(async () => root.render(createElement(DetachedTabs)));
      Object.defineProperty(child, 'closed', { value: true, configurable: true });
      await act(async () => {
        child.dispatchEvent(new Event('pagehide'));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(close).not.toHaveBeenCalled();
      expect(portalTabs()).toHaveLength(0);
      expect(useDetachedTabs.getState().records).toEqual({});
      expect(terms.layout('local')?.workspaces[0].tabs).toHaveLength(2);
    } finally {
      act(() => portalTabs().forEach((p) => p.dispose()));
      frame.remove();
    }
  });
  it('closing a native window returns its tab, whatever runs in it', async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const child = frame.contentWindow!;
    vi.spyOn(child, 'focus').mockImplementation(() => {});
    vi.spyOn(window, 'open').mockReturnValue(child);
    let request: (() => void) | undefined;
    const answer = vi.fn();
    const childShell = {
      detached: true,
      windows: { dock: vi.fn().mockResolvedValue(true) },
      setUnsaved: vi.fn(),
      onCloseRequest: (fn: () => void) => {
        request = fn;
        return () => {};
      },
      answerClose: answer,
    };
    shellRef.current = { windows: { openTab: async () => 'one', auxiliary: () => childShell } };
    const close = vi.spyOn(terms, 'closePresentations');
    try {
      await openDetachedTab('local', 'ws1', 0);
      await act(async () => root.render(createElement(DetachedTabs)));
      await act(async () => {
        request?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(childShell.windows.dock).toHaveBeenCalledOnce();
      expect(answer).toHaveBeenCalledWith('close');
      expect(close).not.toHaveBeenCalled();
      expect(portalTabs()).toHaveLength(0);
      expect(terms.layout('local')?.workspaces[0].tabs).toHaveLength(2);
    } finally {
      act(() => portalTabs().forEach((p) => p.dispose()));
      frame.remove();
    }
  });
  it("Close Tab in a detached window closes that window's tab", async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const child = frame.contentWindow!;
    vi.spyOn(child, 'focus').mockImplementation(() => {});
    vi.spyOn(window, 'open').mockReturnValue(child);
    const close = vi.spyOn(terms, 'closePresentations').mockResolvedValue(false);
    try {
      await openDetachedTab('local', 'ws1', 0);
      await act(async () => root.render(createElement(DetachedTabs)));
      await act(async () => {
        inWindow(child, () => commands['tab.close'].run());
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(close).toHaveBeenCalledWith('local', ['t1'], []);
    } finally {
      act(() => portalTabs().forEach((p) => p.dispose()));
      frame.remove();
    }
  });
  it('a native handoff veto keeps the whole tab and permits a later dock', async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const child = frame.contentWindow!;
    vi.spyOn(child, 'focus').mockImplementation(() => {});
    vi.spyOn(window, 'open').mockReturnValue(child);
    const dock = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const answer = vi.fn();
    const off = vi.fn();
    const childShell = { detached: true, windows: { dock }, setUnsaved: vi.fn(), onCloseRequest: () => off, answerClose: answer };
    shellRef.current = { windows: { openTab: async () => 'one', auxiliary: () => childShell } };
    try {
      await openDetachedTab('local', 'ws1', 0);
      await act(async () => root.render(createElement(DetachedTabs)));
      const [portal] = portalTabs();
      const before = terms.layout('local');
      await act(async () => {
        expect(await portal.dock?.()).toBe(false);
      });
      expect(terms.layout('local')).toBe(before);
      expect(child.document.querySelector('.mock-term')?.textContent).toBe('t1');
      expect(answer).not.toHaveBeenCalled();
      expect(portalTabs()[0] === portal).toBe(true);
      await act(async () => {
        expect(await portal.dock?.()).toBe(true);
      });
      expect(answer).toHaveBeenCalledWith('close');
      expect(off).toHaveBeenCalledOnce();
      expect(portalTabs()).toHaveLength(0);
    } finally {
      act(() => portalTabs().forEach((p) => p.dispose()));
      frame.remove();
    }
  });

  it('reveals a desktop detached window via windows.ready after pending stylesheet load and double-rAF without premature focus', async () => {
    const baseStyle = document.createElement('style');
    baseStyle.textContent = '.detached-ready { color: green; }';
    document.head.append(baseStyle);
    const linkStyle = document.createElement('link');
    linkStyle.rel = 'stylesheet';
    linkStyle.href = 'https://example.invalid/app.css';
    document.head.append(linkStyle);

    const frame = document.body.appendChild(document.createElement('iframe'));
    const child = frame.contentWindow!;
    const focusSpy = vi.spyOn(child, 'focus').mockImplementation(() => {});
    const pendingRafs: FrameRequestCallback[] = [];
    vi.spyOn(child, 'requestAnimationFrame').mockImplementation((cb) => {
      pendingRafs.push(cb);
      return pendingRafs.length;
    });
    vi.spyOn(child, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.spyOn(window, 'open').mockReturnValue(child);

    const readySpy = vi.fn();
    const childShell = {
      detached: true,
      windows: { dock: vi.fn().mockResolvedValue(true), isOverMain: vi.fn().mockResolvedValue(false), ready: readySpy },
      setUnsaved: vi.fn(),
      onCloseRequest: () => () => {},
      answerClose: vi.fn(),
    };
    shellRef.current = { windows: { openTab: async () => 'ready-tok', auxiliary: () => childShell } };

    try {
      expect(await openDetachedTab('local', 'ws1', 0)).toBe(true);
      // Desktop detached mount clones stylesheets without calling target.focus() prematurely.
      expect([...child.document.head.querySelectorAll('style')].map((s) => s.textContent)).toEqual(['.detached-ready { color: green; }']);
      const clonedLink = child.document.head.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
      expect(clonedLink).toBeTruthy();
      expect(clonedLink!.sheet).toBeNull();
      expect(focusSpy).not.toHaveBeenCalled();
      expect(readySpy).not.toHaveBeenCalled();

      await act(async () => root.render(createElement(DetachedTabs)));
      // Portal committed, waiting for pending <link rel="stylesheet"> to finish loading before rAF.
      expect(child.document.querySelector('.detached-app')).toBeTruthy();
      expect(pendingRafs).toHaveLength(0);
      expect(readySpy).not.toHaveBeenCalled();

      // Once stylesheet finishes loading, double-rAF gates windows.ready.
      await act(async () => void clonedLink!.dispatchEvent(new Event('load')));
      expect(pendingRafs).toHaveLength(1);
      expect(readySpy).not.toHaveBeenCalled();

      await act(async () => pendingRafs.shift()!(16));
      expect(pendingRafs).toHaveLength(1);
      expect(readySpy).not.toHaveBeenCalled();

      await act(async () => pendingRafs.shift()!(32));
      expect(readySpy).toHaveBeenCalledOnce();
    } finally {
      act(() => portalTabs().forEach((p) => p.dispose()));
      frame.remove();
      baseStyle.remove();
      linkStyle.remove();
    }
  });

  it('hides detached tabs from the main tab bar and shows Bring All Back when all are detached', async () => {
    const layout = tabLayout();
    expect(detachedRecordForTab('local', layout.workspaces[0].tabs[0])).toBeUndefined();

    useDetachedTabs.setState({
      records: { w1: { winId: 'w1', m: 'local', panes: ['t1'] } },
    });
    expect(detachedRecordForTab('local', layout.workspaces[0].tabs[0])?.winId).toBe('w1');

    act(() => root.render(createElement(Workspace)));
    const tabs = host.querySelectorAll('.tab');
    expect(tabs).toHaveLength(1);
    expect(tabs[0].getAttribute('data-tab')).toBe('1');

    act(() => {
      useDetachedTabs.setState({
        records: {
          w1: { winId: 'w1', m: 'local', panes: ['t1'] },
          w2: { winId: 'w2', m: 'local', panes: ['t2'] },
        },
      });
    });
    expect(host.querySelectorAll('.tab')).toHaveLength(0);
    expect(host.textContent).toContain(t('window.detachedCount', { n: 2 }));
    expect(host.textContent).toContain(t('window.bringAllBack'));
  });

  it('fixes main-window current(), onTabsKey, tabDrag slot mapping, and switchTab when tabs are detached', async () => {
    const getLayout = await setLiveLayout(tabLayout(3));
    // Detach tab 0 (t1); ws.selected is 0 in layout, tabs 1 (t2) and 2 (t3) remain visible.
    useDetachedTabs.setState({
      records: { w1: { winId: 'w1', m: 'local', panes: ['t1'] } },
    });

    // Main current() skips detached tab 0 and falls back to visible tab 1.
    expect(current()?.tabIndex).toBe(1);
    expect(current()?.focused).toBe('t2');

    // switchTab steps only across visible tabs [1, 2].
    actions.switchTab(1);
    expect(getLayout().workspaces[0].selected).toBe(2);
    actions.switchTab(1);
    expect(getLayout().workspaces[0].selected).toBe(1);
    actions.switchTab({ index: 0 });
    expect(getLayout().workspaces[0].selected).toBe(1);
    actions.switchTab({ last: true });
    expect(getLayout().workspaces[0].selected).toBe(2);

    // Workspace onTabsKey uses row.dataset.tab (layout index 1), not DOM index 0.
    act(() => root.render(createElement(Workspace)));
    const firstVisibleTab = host.querySelector<HTMLElement>('.tab[data-tab="1"]')!;
    expect(firstVisibleTab).not.toBeNull();
    act(() => {
      firstVisibleTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(getLayout().workspaces[0].selected).toBe(1);
    act(() => {
      firstVisibleTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    });
    expect(useStore.getState().renaming).toMatchObject({ kind: 'tab', m: 'local', ws: 'ws1', id: 't2' });

    // visibleSlotToLayoutSlot and otherTab handle gaps from detached tabs accurately.
    expect(visibleSlotToLayoutSlot(['1', '3'], 0)).toBe(1);
    expect(visibleSlotToLayoutSlot(['1', '3'], 1)).toBe(3);
    expect(visibleSlotToLayoutSlot(['1', '3'], 2)).toBe(4);
    expect(otherTab(1, 0, [1, 2])).toBe(2);
    expect(otherTab(1, 1, [1])).toBeUndefined();

    // When ALL workspace tabs are detached, current().tab is undefined so Cmd+W cannot mutate detached tabs.
    act(() => {
      useDetachedTabs.setState({
        records: {
          w1: { winId: 'w1', m: 'local', panes: ['t1'] },
          w2: { winId: 'w2', m: 'local', panes: ['t2'] },
          w3: { winId: 'w3', m: 'local', panes: ['t3'] },
        },
      });
    });
    expect(current()?.tab).toBeUndefined();
    expect(commandEnabled('pane.close')).toBe(false);
    expect(commandEnabled('tab.close')).toBe(false);
  });

  it('evicts detached panes from main-window keptPanes immediately', async () => {
    const getLayout = await setLiveLayout(tabLayout());
    act(() => root.render(createElement(Workspace)));
    expect(host.querySelectorAll('.pane.kept')).toHaveLength(0);
    act(() => {
      actions.selectTab('local', 'ws1', 1);
    });
    expect(getLayout().workspaces[0].selected).toBe(1);
    expect(host.querySelectorAll('.pane.kept')).toHaveLength(1);
    act(() => {
      useDetachedTabs.setState({ records: { w1: { winId: 'w1', m: 'local', panes: ['t1'] } } });
    });
    expect(host.querySelectorAll('.pane.kept')).toHaveLength(0);
  });

  it('guards badge and seen updates in standalone windows', () => {
    const offRoute = registerStandaloneRoute({
      id: 'standalone-test',
      match: (p) => {
        const hit = /^\/standalone\/(\d+)$/.exec(p);
        return hit ? { id: hit[1] } : undefined;
      },
      load: async () => () => null,
    });
    try {
      document.title = 'Standalone Window';
      window.history.replaceState({}, '', '/standalone/42');
      updateBadge(true);
      expect(document.title).toBe('Standalone Window');
      // noteViewSeen safely no-ops on secondary pages.
      expect(() => noteViewSeen()).not.toThrow();

      window.history.replaceState({}, '', '/');
      updateBadge(true);
      expect(document.title).toBe(APP_NAME);
    } finally {
      offRoute();
    }
  });

  it('syncs allowlisted html attributes and head stylesheets incrementally, ignoring body.resizing and html.select-scoped', async () => {
    const baseStyle = document.createElement('style');
    baseStyle.textContent = '.base { color: red; }';
    const monacoStyle = document.createElement('style');
    monacoStyle.className = 'monaco-colors';
    monacoStyle.textContent = '.mtk1 { color: blue; }';
    document.head.append(baseStyle, monacoStyle);
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.dataset.accent = 'teal';
    document.documentElement.dataset.titlebar = 'mac';
    document.documentElement.classList.add('select-scoped');
    document.body.classList.add('resizing', 'dragging');

    const frame = document.body.appendChild(document.createElement('iframe'));
    const child = frame.contentWindow!;
    vi.spyOn(child, 'focus').mockImplementation(() => {});
    vi.spyOn(window, 'open').mockReturnValue(child);
    try {
      expect(await openDetachedTab('local', 'ws1', 0)).toBe(true);
      const childHtml = child.document.documentElement;
      const childBody = child.document.body;

      // Initial sync copies allowlisted visual attributes and non-monaco sheets,
      // never data-titlebar, html.select-scoped, or body drag/resize classes.
      expect(childHtml.dataset.theme).toBe('dark');
      expect(childHtml.dataset.accent).toBe('teal');
      expect(childHtml.dataset.titlebar).toBeUndefined();
      expect(childHtml.classList.contains('select-scoped')).toBe(false);
      expect(childBody.className).toBe('');
      expect([...child.document.head.querySelectorAll('style')].map((s) => s.textContent)).toEqual(['.base { color: red; }']);

      const removeAttrSpy = vi.spyOn(childHtml, 'removeAttribute');
      const setAttrSpy = vi.spyOn(childHtml, 'setAttribute');

      // Transient body/html interaction classes never propagate or touch detached attributes.
      document.body.classList.remove('resizing', 'dragging');
      document.body.classList.add('resizing-row');
      document.documentElement.classList.remove('select-scoped');
      document.documentElement.classList.add('select-scoped');
      document.documentElement.dataset.fullscreen = 'true';
      await Promise.resolve();
      expect(childBody.className).toBe('');
      expect(childHtml.classList.contains('select-scoped')).toBe(false);
      expect(childHtml.dataset.fullscreen).toBeUndefined();
      expect(removeAttrSpy).not.toHaveBeenCalled();
      expect(setAttrSpy).not.toHaveBeenCalled();

      // Changing data-theme updates ONLY data-theme without wiping untouched attributes.
      document.documentElement.dataset.theme = 'light';
      await Promise.resolve();
      expect(childHtml.dataset.theme).toBe('light');
      expect(childHtml.dataset.accent).toBe('teal');
      expect(removeAttrSpy).not.toHaveBeenCalled();
      expect(setAttrSpy).toHaveBeenCalledTimes(1);
      expect(setAttrSpy).toHaveBeenCalledWith('data-theme', 'light');

      // Incremental <head> sync: adding, updating, and removing a <style> touches only that sheet.
      const extraStyle = document.createElement('style');
      extraStyle.textContent = '.extra { display: block; }';
      document.head.append(extraStyle);
      await Promise.resolve();
      expect([...child.document.head.querySelectorAll('style')].map((s) => s.textContent)).toEqual([
        '.base { color: red; }',
        '.extra { display: block; }',
      ]);

      extraStyle.textContent = '.extra { display: flex; }';
      await Promise.resolve();
      expect([...child.document.head.querySelectorAll('style')].map((s) => s.textContent)).toEqual([
        '.base { color: red; }',
        '.extra { display: flex; }',
      ]);

      extraStyle.remove();
      await Promise.resolve();
      expect([...child.document.head.querySelectorAll('style')].map((s) => s.textContent)).toEqual(['.base { color: red; }']);
    } finally {
      act(() => portalTabs().forEach((p) => p.dispose()));
      frame.remove();
      baseStyle.remove();
      monacoStyle.remove();
      delete document.documentElement.dataset.theme;
      delete document.documentElement.dataset.accent;
      delete document.documentElement.dataset.titlebar;
      delete document.documentElement.dataset.fullscreen;
      document.documentElement.classList.remove('select-scoped');
      document.body.classList.remove('resizing', 'resizing-row', 'dragging');
    }
  });
});
