// @vitest-environment jsdom
//
// A pane's header: its terminal's title, agent and folder (VS Code's
// folder), and buttons that act on its own pane, whichever has the focus.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));
const command = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock('../plugins/vscode/bridge', () => ({
  bridge: { command: (...a: unknown[]) => command(...a) },
  hasFrame: () => false,
  noteFocusedTerminal: () => {},
  resetBridgeState: () => {},
  sendTarget: () => undefined,
}));

import { useStore } from '../state/store';
import { terminalTitle, type MachineState } from '../lib/machine';
import { PaneHeader } from '../components/PaneHeader';
import * as rowKeys from '../rowKeys';
import * as L from '../workbench/layout';
import { isItem, useMenu } from '../contextMenu';
import { FakeHub, settle } from './fakeTerms';
import { vscodePlugin } from '../plugins/vscode';
import { definePlugins, PANEL_VIEW } from '../plugins/registry';
import type { PluginDef, TerminalHeaderProps } from '../plugins/api';
import { Files } from 'lucide-react';
import { t } from '../i18n';
import { vscodeOn } from './fakeSettings';
import { withPlugins } from './fixtures';
import { tooltipText } from './tooltipText';

// VS Code is a plugin, off by default: these tests have it on.
withPlugins([vscodePlugin]);
beforeEach(() => vscodeOn());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('PaneHeader', () => {
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  const buttons = () => [...host.querySelectorAll('button')];
  const render = (pane = 'p1', leaf: L.Leaf = { terminal: 'p1' }) =>
    act(async () => root.render(createElement(PaneHeader, { m: 'm', pane, leaf, ws: 'w1w1w1w1', focused: false, zoomed: false })));

  beforeEach(async () => {
    command.mockClear();
    hub = new FakeHub();
    hub.machine(
      'm',
      [
        FakeHub.term('p1', { cwd: '/home/u/src', labels: { name: 'build' }, agent: 'claude', agent_status: 'working' }),
        FakeHub.term('p2', { cwd: '/tmp' }),
      ],
      {
        version: 2,
        workspaces: [
          {
            id: 'w1w1w1w1',
            name: 'one',
            cwd: '',
            tabs: [{ root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 'p1' }, { terminal: 'p2' }] }, focused: 'p2' }],
            selected: 0,
          },
        ],
        selected: 0,
      },
    );
    hub.install();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'm', label: 'm', kind: 'local', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    s.selectMachine('m');
    hub.model.subscribe('m');
    await settle();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("has its pane's own buttons, which act on that pane", async () => {
    await render();
    expect(host.querySelector('.pane-title')?.textContent).toBe('build');
    expect(host.querySelector('.pane-agent')?.textContent).toBe('claude');
    expect(host.querySelector('.dot-working')).not.toBeNull();
    expect(host.querySelector('.pane-cwd')?.textContent).toBe('~/src');
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Open in VS Code',
      'Show Changes in VS Code',
      'Open Git Graph',
      'Split Right',
      'Split Down',
      'Maximize Pane',
      'More Pane Actions',
      'Close Pane',
    ]);
    await act(async () => buttons()[4].click());
    await act(settle);
    // The split starts in p1's folder and goes below p1.
    expect(hub.calls.find((c) => c.method === 'terminal.run')?.params).toEqual({
      keep: true,
      cwd: '/home/u/src',
      workspace: 'w1w1w1w1',
      display: expect.any(Object),
    });
    expect(hub.layout('m')!.workspaces[0].tabs[0].root).toMatchObject({
      children: [{ split: 'vertical', children: [{ terminal: 'p1' }, { terminal: 't1' }] }, { terminal: 'p2' }],
    });
    await act(async () => buttons()[5].click());
    expect(useStore.getState().zoomed).toEqual({ m: 'm', pane: 'p1' });
    useStore.getState().setZoomed(undefined);
    // The changes open in VS Code beside p1, for p1's folder.
    await act(async () => buttons()[1].click());
    await act(settle);
    expect(command).toHaveBeenLastCalledWith('m', expect.any(String), '/home/u/src', { cmd: 'openDiff', repo: '/home/u/src' }, true);
    const [view] = L.codeViews(L.parseLayout(hub.layout('m')).workspaces[0]);
    expect(L.parseLayout(hub.layout('m')).workspaces[0].tabs[0].root).toMatchObject({
      children: [{ split: 'vertical', children: [{ split: 'horizontal', children: [{ terminal: 'p1' }, { code: view.view }] }, {}] }, {}],
    });
    // The menu's button has the pane's commands.
    await act(async () => buttons()[6].click());
    expect(useMenu.getState().menu?.entries.length).toBeGreaterThan(5);
  });

  it("names a VS Code pane by its folder and has VS Code's buttons", async () => {
    hub.model.mutate('m', (l) => L.splitPane(l, 'p2', 'vertical', { code: { id: 'c1', folder: '/home/u/src/app' } }));
    await render('code:c1', { code: { id: 'c1', folder: '/home/u/src/app' } });
    expect(host.querySelector('.pane-title')?.textContent).toBe('app');
    // The pane header every plugin pane has: its folder's name and path
    // (VS Code's own body puts Reload among the actions, codePanes.test.ts).
    expect(tooltipText(host.querySelector<HTMLElement>('.pane-title')!)).toBe('VS Code · /home/u/src/app');
    expect(host.querySelector('.pane-cwd')?.textContent).toBe('~/src/app');
    expect(host.querySelector('.code-icon')).not.toBeNull();
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Split Right',
      'Split Down',
      'Maximize Pane',
      'More Pane Actions',
      'Close Pane',
    ]);
    await act(async () => buttons()[4].click());
    await act(settle);
    expect(L.findLeaf(L.parseLayout(hub.layout('m')), 'code:c1')).toBeNull();
    expect(hub.calls.filter((c) => c.method === 'terminal.kill')).toEqual([]);
  });

  it('keeps keyboard focus in the terminal when a button is pressed', async () => {
    await render();
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    buttons()[0].dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it('focuses its terminal when pressed, renames it by a double click on its title and has its menu', async () => {
    await render();
    await act(async () => host.querySelector('.pane-header')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await act(settle);
    expect(hub.layout('m')!.workspaces[0].tabs[0].focused).toBe('p1');
    // A click on the title only focuses; a double click renames, as tabs and workspaces.
    await act(async () => host.querySelector<HTMLElement>('.pane-title')!.click());
    expect(host.querySelector('.pane-title-edit')).toBeNull();
    await act(async () => host.querySelector<HTMLElement>('.pane-title')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    const input = host.querySelector<HTMLInputElement>('.pane-title-edit');
    expect(input?.value).toBe('build');
    input!.value = 'tests';
    await act(async () => input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(hub.calls.find((c) => c.method === 'terminal.label')?.params).toEqual({ terminal: 'p1', labels: { name: 'tests' } });
    await act(async () =>
      host.querySelector('.pane-header')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    );
    expect(useMenu.getState().menu?.entries.length).toBeGreaterThan(0);
  });

  it("names a terminal by its pane's name first, also in tabs and lists", () => {
    const r = { address: 't1', title: 'zsh', name: 'srv', labels: { name: 'build' } };
    expect(terminalTitle(r, 't1')).toBe('build');
    expect(terminalTitle({ ...r, labels: {} }, 't1')).toBe('srv');
    expect(terminalTitle({ address: 't1', title: 'zsh' }, 't1')).toBe('zsh');
    expect(terminalTitle(undefined, 't1')).toBe('t1');
  });

  it('is a toolbar for the keyboard: one Tab stop, arrows, F2 or Enter to rename, the menu key, Escape', async () => {
    await render();
    const header = host.querySelector<HTMLElement>('.pane-header')!;
    expect(header.getAttribute('role')).toBe('toolbar');
    expect(header.tabIndex).toBe(0);
    expect(buttons().every((b) => b.tabIndex === -1)).toBe(true);
    // The keyboard on the header makes its pane the focused one.
    await act(async () => header.focus());
    await settle();
    expect(hub.layout('m')!.workspaces[0].tabs[0].focused).toBe('p1');
    const key = (k: string, o: KeyboardEventInit = {}) =>
      act(
        async () =>
          void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o })),
      );
    await key('ArrowRight');
    expect(document.activeElement).toBe(host.querySelector('.pane-title'));
    await key('ArrowRight');
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Open in VS Code');
    await key('End');
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Close Pane');
    await key('Home');
    await key('F2');
    expect(useStore.getState().renaming).toEqual({ kind: 'pane', m: 'm', id: 'p1' });
    await act(async () => useStore.getState().setRenaming(undefined));
    header.focus();
    await key('Enter');
    expect(useStore.getState().renaming).toEqual({ kind: 'pane', m: 'm', id: 'p1' });
    await act(async () => useStore.getState().setRenaming(undefined));
    header.focus();
    await key('F10', { shiftKey: true });
    expect(useMenu.getState().menu?.entries.length).toBeGreaterThan(0);
    useMenu.setState({ menu: undefined });
    // A press with the mouse focuses the pane, not the header.
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    header.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it('does not hijack Enter on a header button to rename on macOS', async () => {
    const orig = rowKeys.isRenameKey;
    vi.spyOn(rowKeys, 'isRenameKey').mockImplementation((e) => orig(e, true));
    try {
      await render();
      const header = host.querySelector<HTMLElement>('.pane-header')!;
      await act(async () => header.focus());
      await settle();
      const btn = buttons()[0];
      act(() => btn.focus());
      expect(document.activeElement).toBe(btn);
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      await act(async () => void btn.dispatchEvent(enter));
      expect(enter.defaultPrevented).toBe(false);
      expect(useStore.getState().renaming).toBeUndefined();
      // Enter on the title itself still renames on macOS.
      const title = host.querySelector<HTMLElement>('.pane-title')!;
      act(() => title.focus());
      const titleEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      await act(async () => void title.dispatchEvent(titleEnter));
      expect(titleEnter.defaultPrevented).toBe(true);
      expect(useStore.getState().renaming).toEqual({ kind: 'pane', m: 'm', id: 'p1' });
    } finally {
      await act(async () => useStore.getState().setRenaming(undefined));
      vi.restoreAllMocks();
    }
  });

  it('has no commands when view only', async () => {
    useStore.getState().setViewOnly(true);
    await render();
    expect(host.querySelector('.pane-title')?.textContent).toBe('build');
    expect(buttons()).toHaveLength(0);
  });

  it('copies the full path with a confirmation toast when clicking the pane path subtitle', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    useStore.setState({ toasts: [] });
    await render();
    const cwd = host.querySelector<HTMLElement>('.pane-cwd')!;
    expect(cwd.classList.contains('copyable')).toBe(true);
    expect(tooltipText(cwd)).toContain('/home/u/src');
    await act(async () => cwd.click());
    expect(writeText).toHaveBeenCalledWith('/home/u/src');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Copied /home/u/src');

    // Preview panes copy their full file path while displaying their parent directory.
    writeText.mockClear();
    useStore.setState({ toasts: [] });
    await render('preview:pv1', { preview: { id: 'pv1', path: '/home/u/src/notes.md' } });
    const prevCwd = host.querySelector<HTMLElement>('.pane-cwd')!;
    expect(prevCwd.textContent).toBe('~/src');
    await act(async () => prevCwd.click());
    expect(writeText).toHaveBeenCalledWith('/home/u/src/notes.md');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Copied /home/u/src/notes.md');
  });

  it("opens the path's own menu on the path, not the pane's", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await render();
    const cwd = host.querySelector<HTMLElement>('.pane-cwd')!;
    await act(async () => void cwd.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const entries = useMenu.getState().menu!.entries.filter((e): e is { label: string; run?: () => void } => typeof e === 'object');
    // Without the File Explorer: Copy Path alone (with it, the explorer's menu of the folder).
    expect(entries.map((e) => e.label)).toEqual(['Copy Path']);
    await act(async () => entries[0].run!());
    expect(writeText).toHaveBeenCalledWith('/home/u/src');
  });

  it('says when the path could not be copied', async () => {
    const writeText = vi.fn(() => Promise.reject(new Error('denied')));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    useStore.setState({ toasts: [] });
    await render();
    await act(async () => host.querySelector<HTMLElement>('.pane-cwd')!.click());
    await act(settle);
    expect(writeText).toHaveBeenCalledWith('/home/u/src');
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ msg: t('ui.copyFailed'), kind: 'error' });
  });

  it("folds the plugins' buttons by their priority into the pane's menu, a pinned one and Close staying", async () => {
    const button = (label: string) => (_p: TerminalHeaderProps) =>
      createElement('button', { type: 'button', 'aria-label': label, tabIndex: -1 });
    const plugin: PluginDef = {
      id: 'extra',
      title: 'plugins.gui.title',
      icon: Files,
      headerActions: [
        { id: 'low', component: button('Low') },
        { id: 'pin', component: button('Pinned'), keepInNarrow: true },
      ],
    };
    definePlugins([vscodePlugin, plugin]);
    let bar = 1000;
    let observers: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: ResizeObserverCallback) {
          observers.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {
          observers = observers.filter((o) => o !== this.cb);
        }
      },
    );
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const h = this as HTMLElement;
      const w = h.classList.contains('ui-action-bar')
        ? bar
        : h.dataset.ghostIcon !== undefined
          ? 24
          : h.classList.contains('ui-action-custom') || h.classList.contains('ui-action-end')
            ? 24 * h.querySelectorAll('button').length
            : 0;
      return { width: w, height: 24, top: 0, left: 0, right: w, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      await render();
      const shown = () =>
        buttons()
          .filter((b) => !b.closest('[data-folded]'))
          .map((b) => b.getAttribute('aria-label'));
      expect(shown()).toEqual([
        'Open in VS Code',
        'Show Changes in VS Code',
        'Open Git Graph',
        'Low',
        'Pinned',
        'Split Right',
        'Split Down',
        'Maximize Pane',
        'More Pane Actions',
        'Close Pane',
      ]);
      // 10 buttons of 24; at 200 the lowest priority, the last of equals
      // first, folds: Low, then VS Code's.
      await act(async () => {
        bar = 200;
        for (const cb of [...observers]) cb([], {} as ResizeObserver);
      });
      expect(shown()).toEqual(['Pinned', 'Split Right', 'Split Down', 'Maximize Pane', 'More Pane Actions', 'Close Pane']);
      // Folded, they stay mounted and keep the header's one Tab stop.
      expect(buttons().every((b) => b.tabIndex === -1)).toBe(true);
      await act(async () => host.querySelector<HTMLElement>('[data-action-more]')!.click());
      const labels = useMenu.getState().menu!.entries.map((e) => (isItem(e) ? e.label : e));
      expect(labels.slice(0, 5)).toEqual(['Open in VS Code', 'Show Changes in VS Code', 'Open Git Graph', 'Low', 'sep']);
      // The pane's menu follows, with what folded of the pane's own.
      expect(labels).toContain('Split Right');
      useMenu.setState({ menu: undefined });
      // Narrower: the splits fold before Maximize, the pinned and Close stay.
      await act(async () => {
        bar = 100;
        for (const cb of [...observers]) cb([], {} as ResizeObserver);
      });
      expect(shown()).toEqual(['Pinned', 'Maximize Pane', 'More Pane Actions', 'Close Pane']);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("draws a panel shown as the pane with the panel's header: its actions, the pane's menu, Move to Sidebar, Close", async () => {
    const Declared = () => createElement('button', { type: 'button', 'aria-label': 'Declared' });
    const notes: PluginDef = {
      id: 'notes',
      title: 'plugins.gui.title',
      icon: Files,
      panels: [{ id: 'notes', title: 'plugins.gui.title', icon: Files, component: () => null, actions: Declared }],
    };
    definePlugins([vscodePlugin, notes]);
    await render('view:n1', { view: { id: 'n1', plugin: 'notes', kind: PANEL_VIEW, panel: 'notes' } });
    expect(host.querySelector('.pane-header .ui-panel-header-title')!.textContent).toBe(t('plugins.gui.title'));
    // One row: the panel's actions, then the pane's (they fold the same way).
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Declared',
      'Split Right',
      'Split Down',
      'Maximize Pane',
      t('ui.more'),
      t('ui.panel.moveBack'),
      'Close Pane',
    ]);
    // One Tab stop: the header's.
    expect(buttons().every((b) => b.tabIndex === -1)).toBe(true);
    await act(async () => host.querySelector<HTMLElement>('[data-action-more]')!.click());
    const labels = useMenu.getState().menu!.entries.map((e) => (isItem(e) ? e.label : e));
    // The pane's menu, the panel's own (none here) before it.
    expect(labels).toContain('Split Right');
  });
});
