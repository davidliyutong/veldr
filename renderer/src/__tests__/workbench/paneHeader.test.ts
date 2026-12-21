// @vitest-environment jsdom
//
// A pane's header: its terminal's title, agent and folder, plugin header
// buttons and folding, and buttons that act on its own pane, whichever has
// the focus.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { withTestRoot } from '@test/teardown';
import { mockActionWidths } from '@test/panel';

import { useWindowUI, useStore } from '../../state/store';
import { terms } from '../../state/terms';
import { terminalTitle } from '../../lib/machine';
import { PaneHeader } from '../../components/PaneHeader';
import { mountResidents } from '../../plugin-host/platform/resident';
import { registerTerminalPrograms } from '../../plugin-host/terminals';
import * as rowKeys from '../../platform/rowKeys';
import * as L from '../../core/layout';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { FakeHub, readyMachine, settle } from '../fakeTerms';
import { splitLayout } from '../layoutFixtures';
import { definePlugins, PANEL_VIEW } from '../../plugin-host/registry';
import type { PluginDef, TerminalHeaderProps } from '../../plugin-host/api';
import { Files } from 'lucide-react';
import { t } from '../../i18n';
import { stubPlugin, withPlugins } from '../fixtures';
import { key, tooltipText } from '@workspace/ui/testing';

const headerButton = (label: string, onClick?: () => void) => (_p: TerminalHeaderProps) =>
  createElement('button', { type: 'button', 'aria-label': label, tabIndex: -1, onClick });

const pluginButtons = ['Action One', 'Action Two', 'Action Three'];
const DemoHeaderGroup = (_p: TerminalHeaderProps) =>
  createElement(
    Fragment,
    null,
    ...pluginButtons.map((label) => createElement('button', { key: label, type: 'button', 'aria-label': label, tabIndex: -1 })),
  );
const headerPlugin = stubPlugin('demo', {
  headerActions: [{ id: 'demo.terminal', priority: 5, component: DemoHeaderGroup }],
});

withPlugins([headerPlugin]);
beforeAll(() =>
  mountResidents((plan) =>
    registerTerminalPrograms(plan, {
      menu: () => [],
      unplaced: () => [],
      tabIcon: () => null,
      rename: (m, id) =>
        useStore.getState().setRenaming({
          kind: 'pane',
          m,
          id,
          save: (name) => void terms.call(m, 'terminal.label', { terminal: id, labels: { name } }),
        }),
    }),
  ),
);

describe('PaneHeader', () => {
  const paneButtons = ['Split Right', 'Split Down', 'Maximize Pane', 'More Pane Actions', 'Close Pane'];
  const writeText = vi.fn(async (_path: string) => {});
  let hub: FakeHub;
  const buttons = () => [...ui.host.querySelectorAll('button')];
  const render = (pane = 'p1', leaf: L.Leaf = { terminal: 'p1' }) =>
    ui.render(createElement(PaneHeader, { m: 'm', pane, leaf, ws: 'w1w1w1w1', focused: false, zoomed: false }));

  beforeEach(async () => {
    hub = new FakeHub();
    hub.machine(
      'm',
      [
        FakeHub.term('p1', { cwd: '/home/u/src', labels: { name: 'build' }, agent: 'claude', agent_status: 'working' }),
        FakeHub.term('p2', { cwd: '/tmp' }),
      ],
      splitLayout({ terminal: 'p1' }, { terminal: 'p2' }, { id: 'w1w1w1w1', name: 'one', focused: 'p2' }),
    );
    await hub.mount(readyMachine('m', { kind: 'local' }));
    writeText.mockClear();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    useMenu.setState({ menu: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const ui = withTestRoot();

  it("has its pane's own buttons, which act on that pane", async () => {
    await render();
    expect(ui.host.querySelector('.pane-title')?.textContent).toBe('build');
    expect(ui.host.querySelector('.pane-agent')?.textContent).toBe('claude');
    expect(ui.host.querySelector('.dot-working')).not.toBeNull();
    expect(ui.host.querySelector('.pane-cwd')?.textContent).toBe('~/src');
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([...pluginButtons, ...paneButtons]);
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
    expect(useWindowUI.getState().zoomed).toEqual({ m: 'm', pane: 'p1' });
    useStore.getState().setZoomed(undefined);
    // The menu's button has the pane's commands.
    await act(async () => buttons()[6].click());
    expect(useMenu.getState().menu?.entries.length).toBeGreaterThan(5);
  });

  it('focuses its terminal when pressed, renames it by a double click on its title and has its menu', async () => {
    await render();
    await act(async () => ui.host.querySelector('.pane-header')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await act(settle);
    expect(hub.layout('m')!.workspaces[0].tabs[0].focused).toBe('p1');
    // A click on the title only focuses; a double click renames, as tabs and workspaces.
    await act(async () => ui.host.querySelector<HTMLElement>('.pane-title')!.click());
    expect(ui.host.querySelector('.pane-title-edit')).toBeNull();
    await act(async () => ui.host.querySelector<HTMLElement>('.pane-title')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    const input = ui.host.querySelector<HTMLInputElement>('.pane-title-edit');
    expect(input?.value).toBe('build');
    input!.value = 'tests';
    await act(async () => input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(hub.calls.find((c) => c.method === 'terminal.label')?.params).toEqual({ terminal: 'p1', labels: { name: 'tests' } });
    await act(async () =>
      ui.host.querySelector('.pane-header')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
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
    const header = ui.host.querySelector<HTMLElement>('.pane-header')!;
    expect(header.getAttribute('role')).toBe('toolbar');
    expect(header.tabIndex).toBe(0);
    expect(buttons().every((b) => b.tabIndex === -1)).toBe(true);
    // The keyboard on the header makes its pane the focused one.
    await act(async () => header.focus());
    await settle();
    expect(hub.layout('m')!.workspaces[0].tabs[0].focused).toBe('p1');
    key('ArrowRight');
    expect(document.activeElement).toBe(ui.host.querySelector('.pane-title'));
    key('ArrowRight');
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Action One');
    key('End');
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Close Pane');
    key('Home');
    for (const shortcut of ['F2', 'Enter']) {
      key(shortcut);
      expect(useStore.getState().renaming).toMatchObject({ kind: 'pane', m: 'm', id: 'p1' });
      await act(async () => useStore.getState().setRenaming(undefined));
      header.focus();
    }
    key('F10', { shiftKey: true });
    expect(useMenu.getState().menu?.entries.length).toBeGreaterThan(0);
    useMenu.setState({ menu: undefined });
    // A press with the mouse focuses the pane, not the header.
    for (const target of [header, buttons()[0]]) {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      target.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
  });

  it('does not hijack Enter on a header button to rename on macOS', async () => {
    const orig = rowKeys.isRenameKey;
    vi.spyOn(rowKeys, 'isRenameKey').mockImplementation((e) => orig(e, true));
    try {
      await render();
      const header = ui.host.querySelector<HTMLElement>('.pane-header')!;
      await act(async () => header.focus());
      await settle();
      const btn = buttons()[0];
      act(() => btn.focus());
      expect(document.activeElement).toBe(btn);
      expect(key('Enter').defaultPrevented).toBe(false);
      expect(useStore.getState().renaming).toBeUndefined();
      // Enter on the title itself still renames on macOS.
      const title = ui.host.querySelector<HTMLElement>('.pane-title')!;
      act(() => title.focus());
      expect(key('Enter').defaultPrevented).toBe(true);
      expect(useStore.getState().renaming).toMatchObject({ kind: 'pane', m: 'm', id: 'p1' });
    } finally {
      await act(async () => useStore.getState().setRenaming(undefined));
    }
  });

  it('copies the full path with a confirmation toast when clicking the pane path subtitle', async () => {
    useStore.setState({ toasts: [] });
    await render();
    const cwd = ui.host.querySelector<HTMLElement>('.pane-cwd')!;
    expect(cwd.classList.contains('copyable')).toBe(true);
    expect(tooltipText(cwd)).toContain('/home/u/src');
    await act(async () => cwd.click());
    expect(writeText).toHaveBeenCalledWith('/home/u/src');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Copied /home/u/src');

    // Preview panes copy their full file path while displaying their parent directory.
    writeText.mockClear();
    useStore.setState({ toasts: [] });
    await render('preview:pv1', { preview: { id: 'pv1', path: '/home/u/src/notes.md' } });
    const prevCwd = ui.host.querySelector<HTMLElement>('.pane-cwd')!;
    expect(prevCwd.textContent).toBe('~/src');
    await act(async () => prevCwd.click());
    expect(writeText).toHaveBeenCalledWith('/home/u/src/notes.md');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe('Copied /home/u/src/notes.md');
  });

  it("opens the path's own menu on the path, not the pane's", async () => {
    await render();
    const cwd = ui.host.querySelector<HTMLElement>('.pane-cwd')!;
    await act(async () => void cwd.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const entries = useMenu.getState().menu!.entries.filter((e): e is { label: string; run?: () => void } => typeof e === 'object');
    // Without the File Explorer: Copy Path alone (with it, the explorer's menu of the folder).
    expect(entries.map((e) => e.label)).toEqual(['Copy Path']);
    await act(async () => entries[0].run!());
    expect(writeText).toHaveBeenCalledWith('/home/u/src');
  });

  it('says when the path could not be copied', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    useStore.setState({ toasts: [] });
    await render();
    await act(async () => ui.host.querySelector<HTMLElement>('.pane-cwd')!.click());
    await act(settle);
    expect(writeText).toHaveBeenCalledWith('/home/u/src');
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ msg: t('ui.copyFailed'), kind: 'error' });
  });

  it("folds the plugins' buttons by their priority into the pane's menu, a pinned one and Close staying", async () => {
    const plugin: PluginDef = {
      id: 'extra',
      title: 'plugins.gui.title',
      icon: Files,
      headerActions: [
        { id: 'low', component: headerButton('Low') },
        { id: 'pin', component: headerButton('Pinned'), keepInNarrow: true },
      ],
    };
    definePlugins([headerPlugin, plugin]);
    const resize = mockActionWidths();
    await render();
    const shown = () =>
      buttons()
        .filter((b) => !b.closest('[data-folded]'))
        .map((b) => b.getAttribute('aria-label'));
    expect(shown()).toEqual([...pluginButtons, 'Low', 'Pinned', ...paneButtons]);
    // 10 buttons of 24; at 200 the lowest priority, the last of equals
    // first, folds: Low, then the earlier plugin's.
    await resize(200);
    expect(shown()).toEqual(['Pinned', ...paneButtons]);
    // Folded, they stay mounted and keep the header's one Tab stop.
    expect(buttons().every((b) => b.tabIndex === -1)).toBe(true);
    await act(async () => ui.host.querySelector<HTMLElement>('[data-action-more]')!.click());
    const labels = useMenu.getState().menu!.entries.map((e) => (isItem(e) ? e.label : e));
    expect(labels.slice(0, 5)).toEqual([...pluginButtons, 'Low', 'sep']);
    // The pane's menu follows, with what folded of the pane's own.
    expect(labels).toContain('Split Right');
    useMenu.setState({ menu: undefined });
    // Narrower: the splits fold before Maximize, the pinned and Close stay.
    await resize(100);
    expect(shown()).toEqual(['Pinned', 'Maximize Pane', 'More Pane Actions', 'Close Pane']);
  });

  it("draws a panel shown as the pane with the panel's header: its actions, the pane's menu, Move to Sidebar, Close", async () => {
    const Declared = () => createElement('button', { type: 'button', 'aria-label': 'Declared' });
    const notes: PluginDef = {
      id: 'notes',
      title: 'plugins.gui.title',
      icon: Files,
      panels: [{ id: 'notes', title: 'plugins.gui.title', icon: Files, component: () => null, actions: Declared }],
    };
    definePlugins([headerPlugin, notes]);
    await render('view:n1', { view: { id: 'n1', plugin: 'notes', kind: PANEL_VIEW, panel: 'notes' } });
    expect(ui.host.querySelector('.pane-header .ui-panel-header-title')!.textContent).toBe(t('plugins.gui.title'));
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
    await act(async () => ui.host.querySelector<HTMLElement>('[data-action-more]')!.click());
    const labels = useMenu.getState().menu!.entries.map((e) => (isItem(e) ? e.label : e));
    // The pane's menu, the panel's own (none here) before it.
    expect(labels).toContain('Split Right');
  });
});
