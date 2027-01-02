// @vitest-environment jsdom
//
// The dock under the panes (components/Dock.tsx,
// docs/features/04-layout-and-keyboard.md#the-rail-and-the-dock): where
// panels are placed and what the browser keeps of it, the dock's header
// (Maximize, Move to Right, the tabs of the panels at the bottom), its
// height, a narrow window, Toggle Bottom Panel and its key, and the app's
// grid, which is the one it always was while no panel is at the bottom.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { withTestRoot } from '@test/teardown';
import { Files, GitBranch, Search } from 'lucide-react';
import { usePanelShown } from '@workspace/ui';
import { definePlugins } from '../../plugin-host/registry';

import { DOCK_HEIGHT, panelPlace, panelShown, placeRailId, useStore } from '../../state/store';
import { appGrid, Dock, WorkbenchPanels } from '../../components/Dock';
import { RightBar } from '../../components/RightBar';
import { commandDisabledReason, commandEnabled, handleKey, runCommand } from '../../commands/keymap';
import { useKeys } from '../../commands/keybindings';
import '../../commands/commands';
import { disabledReasonText } from '@workspace/ui/disabled';
import { isItem, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { storage } from '@workspace/client-core/brand';
import { t, type MessageKey } from '../../i18n';
import type { PluginDef } from '../../plugin-host/api';
import registry from '../../../../spec/generated/registry.json';
import { withPlugins } from '../fixtures';

// The stylesheets, read as cssOwnership.test.ts reads them (the web UI has no
// Node types).
const fsModule = 'node:fs';
const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };

/** A plugin with one panel of its id, named by the command that shows it. */
const panelPlugin = (id: string, icon: PluginDef['icon']): PluginDef => ({
  id,
  title: 'plugins.gui.title',
  icon,
  panels: [
    { id, title: `command.view.panel.${id}` as MessageKey, icon, component: () => createElement('div', { className: `${id}-body` }, id) },
  ],
});

const KEPT = ['panel', 'lastPanel', 'dock', 'dockHeight', 'panelPlaces', 'railOrder', 'hiddenRailPanels'];

function reset() {
  for (const k of KEPT) storage.remove(k);
  useStore.setState({
    panel: undefined,
    lastPanel: undefined,
    dock: undefined,
    lastDock: undefined,
    dockHeight: DOCK_HEIGHT.def,
    dockMaximized: false,
    panelPlaces: {},
    lastPlace: 'right',
    railOrder: [],
    hiddenRailPanels: [],
  });
}

const saved = (key: string) => JSON.parse(storage.get(key) ?? 'undefined');

describe('the dock', () => {
  const ui = withTestRoot();
  withPlugins([panelPlugin('files', Files), panelPlugin('git', GitBranch), panelPlugin('search', Search)]);

  beforeEach(() => {
    reset();
  });
  afterEach(() => {
    ui.unmount();
    vi.unstubAllGlobals();
    reset();
  });

  /** The dock in the app's grid element, as App.tsx draws it. */
  const renderDock = () => ui.render(createElement('div', { className: 'app' }, createElement(Dock)));
  const dockLabels = () =>
    [...ui.host.querySelectorAll<HTMLElement>('.dock-head .ui-panel-header-actions button')].map((b) => b.getAttribute('aria-label'));
  const press = (label: string) => act(() => ui.host.querySelector<HTMLElement>(`.dock-head [aria-label="${label}"]`)!.click());

  describe('editor companion on a narrow window', () => {
    const companion = panelPlugin('files', Files);
    companion.panels![0].editorExtensions = ['tex'];
    withPlugins([companion, panelPlugin('git', GitBranch)]);

    beforeEach(() => {
      const wasOpen = useStore.getState().sidebarOpen;
      const savedOpen = storage.get('sidebarOpen');
      useStore.setState({ sidebarOpen: true });
      return () => {
        useStore.setState({ sidebarOpen: wasOpen });
        if (savedOpen == null) storage.remove('sidebarOpen');
        else storage.set('sidebarOpen', savedOpen);
      };
    });

    it.each(['right', 'bottom'] as const)('keeps the %s reader mounted while editing, including across Escape and resize', (place) => {
      const query = Object.assign(new EventTarget(), { matches: true });
      vi.stubGlobal('matchMedia', () => query);
      const s = useStore.getState();
      s.setPanelPlace('files', place);
      s.setPanelPlace('git', place === 'right' ? 'bottom' : 'right');
      s.setPanel('git');
      s.setPanel('files');
      const focusSource = vi.fn();
      ui.render(<WorkbenchPanels focusSource={focusSource} />);
      const swap = () => ui.host.querySelector<HTMLButtonElement>('.companion-switch');
      const reader = ui.host.querySelector('.files-body')!;
      const frame = reader.closest('.panel, .dock')!;
      expect(swap()?.textContent).toBe(t('preview.source'));
      expect(frame.hasAttribute('inert')).toBe(false);
      act(() => swap()!.click());
      expect(useStore.getState().sidebarOpen).toBe(false);
      expect(focusSource).toHaveBeenCalledTimes(1);
      expect(frame.hasAttribute('inert')).toBe(true);
      expect(frame.hasAttribute('data-region')).toBe(false);
      expect(ui.host.querySelector('.panel-backdrop, .dock-backdrop')).toBeNull();
      act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(reader.isConnected).toBe(true);
      act(() => swap()!.click());
      expect(frame.hasAttribute('inert')).toBe(false);
      expect(ui.host.querySelector('.files-body')).toBe(reader);
      act(() => swap()!.click());
      query.matches = false;
      act(() => void query.dispatchEvent(new Event('change')));
      expect(swap()).toBeNull();
      expect(ui.host.querySelector('[inert]')).toBeNull();
      query.matches = true;
      act(() => void query.dispatchEvent(new Event('change')));
      expect(frame.hasAttribute('inert')).toBe(false);
      expect(ui.host.querySelector('.files-body')).toBe(reader);
      act(() => swap()!.click());
      act(() => s.setPanel('git'));
      expect(swap()).toBeNull();
      expect(frame.hasAttribute('inert')).toBe(true);
      expect(ui.host.querySelector('.git-body')!.closest('[inert]')).toBeNull();
      act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(ui.host.querySelector('.git-body')).toBeNull();
      expect(frame.hasAttribute('inert')).toBe(false);
      expect(swap()?.textContent).toBe(t('preview.source'));
    });
  });

  describe('placing panels', () => {
    it('keeps every panel at the right until one is placed at the bottom; a panel shown goes along, and one is shown on each side', () => {
      const s = () => useStore.getState();
      expect(panelPlace('git')).toBe('right');
      s().setPanel('git');
      s().setPanelPlace('git', 'bottom');
      expect(s()).toMatchObject({ panelPlaces: { git: 'bottom' }, panel: undefined, dock: 'git', lastPlace: 'bottom' });
      expect(saved('panelPlaces')).toEqual({ git: 'bottom' });
      expect(saved('dock')).toBe('git');
      expect(saved('panel')).toBeNull();
      // Whoever shows it shows it where it is placed.
      s().setPanel('git');
      expect(s()).toMatchObject({ panel: undefined, dock: 'git' });
      // One at the right and one at the bottom, together.
      s().setPanel('files');
      expect(s()).toMatchObject({ panel: 'files', dock: 'git', lastPlace: 'right' });
      expect(panelShown('files') && panelShown('git')).toBe(true);
      // A panel not shown only changes its place.
      s().setPanelPlace('search', 'bottom');
      expect(s()).toMatchObject({ panel: 'files', dock: 'git' });
      // Back at the right, shown in the sidebar in place of the other.
      s().setPanelPlace('git', 'right');
      expect(s()).toMatchObject({ panelPlaces: { search: 'bottom' }, panel: 'git', dock: undefined });
      expect(saved('panelPlaces')).toEqual({ search: 'bottom' });
      expect(saved('dock')).toBeNull();
      // setDock of a panel at the right shows it at the right.
      s().setDock('files');
      expect(s()).toMatchObject({ panel: 'files', dock: undefined });
    });

    it('keeps the dock’s height within its range, and is maximized only while the dock shows', () => {
      const s = () => useStore.getState();
      s().setDockHeight(50);
      expect(s().dockHeight).toBe(DOCK_HEIGHT.min);
      expect(saved('dockHeight')).toBe(DOCK_HEIGHT.min);
      s().setDockHeight(1e6);
      expect(s().dockHeight).toBe(DOCK_HEIGHT.max);
      s().setDockMaximized(true);
      expect(s().dockMaximized).toBe(false);
      s().setPanelPlace('git', 'bottom');
      s().setDock('git');
      s().setDockMaximized(true);
      expect(s().dockMaximized).toBe(true);
      // Hidden, it is restored: shown again, so are the panes.
      s().setDock(undefined);
      expect(s().dockMaximized).toBe(false);
    });

    it('comes back from the browser each panel where it is placed, the dock with its panel and height', async () => {
      storage.set('panelPlaces', JSON.stringify({ git: 'bottom', files: 'right', search: 'sideways', '': 'bottom' }));
      storage.set('dock', JSON.stringify('git'));
      storage.set('dockHeight', JSON.stringify(300));
      // The right sidebar's panel is at the bottom now: not shown at the right.
      storage.set('panel', JSON.stringify('git'));
      vi.resetModules();
      const fresh = await import('../../state/store');
      expect(fresh.useStore.getState()).toMatchObject({
        panelPlaces: { git: 'bottom' },
        dock: 'git',
        lastDock: 'git',
        panel: undefined,
        dockHeight: 300,
        dockMaximized: false,
        lastPlace: 'bottom',
      });
      // A dock saved with a panel at the right, a height out of range.
      storage.set('dock', JSON.stringify('files'));
      storage.set('dockHeight', JSON.stringify('tall'));
      storage.set('panel', JSON.stringify('files'));
      vi.resetModules();
      const again = (await import('../../state/store')).useStore.getState();
      expect(again).toMatchObject({ dock: undefined, panel: 'files', dockHeight: DOCK_HEIGHT.def, lastPlace: 'right' });
    });

    it('places a panel in a slot of a group of the rail, from that group or the other', () => {
      const full = ['a', 'b', 'c', 'd', 'e'];
      // Within the group: as moveRailId.
      expect(placeRailId(full, ['a', 'b', 'c'], 'a', 3)).toEqual(['b', 'c', 'a', 'd', 'e']);
      // From the other group: before the item at the slot, or after the last.
      expect(placeRailId(full, ['d', 'e'], 'a', 0)).toEqual(['b', 'c', 'a', 'd', 'e']);
      expect(placeRailId(full, ['d', 'e'], 'a', 1)).toEqual(['b', 'c', 'd', 'a', 'e']);
      expect(placeRailId(full, ['d', 'e'], 'b', 2)).toEqual(['a', 'c', 'd', 'e', 'b']);
      // Into a group that shows none: at the end.
      expect(placeRailId(full, [], 'b', 0)).toEqual(['a', 'c', 'd', 'e', 'b']);
    });
  });

  describe('its header and height', () => {
    it('shows the panel at the bottom under its header: Maximize, Move to Right, Open in Pane and Hide', () => {
      renderDock();
      expect(ui.host.querySelector('.dock')).toBeNull();
      act(() => {
        useStore.getState().setPanelPlace('git', 'bottom');
        useStore.getState().setDock('git');
      });
      const dock = ui.host.querySelector<HTMLElement>('section.dock[data-panel="git"]')!;
      expect(dock.querySelector('.git-body')).not.toBeNull();
      expect(dock.querySelector('.dock-head .ui-panel-header-title')!.textContent).toBe(t('command.view.panel.git'));
      expect(dockLabels()).toEqual([t('ui.panel.maximize'), t('ui.panel.moveToRight'), t('ui.panel.openInPane'), t('ui.panel.hide')]);
      // Not over the panes: no float for native views to give way to.
      expect(dock.hasAttribute('data-float')).toBe(false);

      press(t('ui.panel.maximize'));
      expect(useStore.getState().dockMaximized).toBe(true);
      expect(ui.host.querySelector(`.dock-head [aria-label="${t('ui.panel.maximize')}"]`)!.getAttribute('aria-pressed')).toBe('true');
      expect(ui.host.querySelector('.dock')!.hasAttribute('data-float')).toBe(true);
      // Maximized, its height is not dragged.
      expect(ui.host.querySelector('.dock-resizer')).toBeNull();
      press(t('ui.panel.maximize'));
      expect(useStore.getState().dockMaximized).toBe(false);

      press(t('ui.panel.moveToRight'));
      expect(useStore.getState()).toMatchObject({ panelPlaces: {}, dock: undefined, panel: 'git' });
      expect(ui.host.querySelector('.dock')).toBeNull();

      act(() => {
        useStore.getState().setPanelPlace('git', 'bottom');
        useStore.getState().setDock('git');
      });
      press(t('ui.panel.hide'));
      expect(useStore.getState().dock).toBeUndefined();
      expect(ui.host.querySelector('.dock')).toBeNull();
    });

    it('drags its height by its top edge, hides when dragged far down, and gets the default back on a double click', () => {
      vi.useFakeTimers();
      try {
        useStore.getState().setPanelPlace('git', 'bottom');
        useStore.getState().setDock('git');
        renderDock();
        const app = ui.host.querySelector<HTMLElement>('.app')!;
        const sash = () => ui.host.querySelector<HTMLElement>('.dock-resizer')!;
        const at = (type: string, clientY: number, target: EventTarget = window) =>
          act(
            () => void target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientY })),
          );

        const setPropSpy = vi.spyOn(app.style, 'setProperty');
        at('pointerdown', 500, sash());
        at('pointermove', 450);
        at('pointermove', 400);
        // Coalesced to one rAF write per frame.
        expect(setPropSpy).toHaveBeenCalledTimes(0);
        act(() => void vi.advanceTimersToNextFrame());
        expect(setPropSpy).toHaveBeenCalledTimes(1);
        // Followed without a render; kept on release.
        expect(app.style.getPropertyValue('--dock-h')).toBe(`${DOCK_HEIGHT.def + 100}px`);
        expect(useStore.getState().dockHeight).toBe(DOCK_HEIGHT.def);
        expect(sash().hasAttribute('data-dragging')).toBe(true);
        // Sub-pixel move that rounds to the same integer skips DOM writes.
        at('pointermove', 400.2);
        act(() => void vi.advanceTimersToNextFrame());
        expect(setPropSpy).toHaveBeenCalledTimes(1);
        at('pointerup', 400);
        expect(useStore.getState().dockHeight).toBe(DOCK_HEIGHT.def + 100);
        expect(saved('dockHeight')).toBe(DOCK_HEIGHT.def + 100);
        expect(sash().hasAttribute('data-dragging')).toBe(false);

        act(() => void sash().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
        expect(useStore.getState().dockHeight).toBe(DOCK_HEIGHT.def);

        // Far down: hidden, its height as it was.
        at('pointerdown', 500, sash());
        at('pointermove', 900);
        at('pointerup', 900);
        expect(useStore.getState()).toMatchObject({ dock: undefined, dockHeight: DOCK_HEIGHT.def });

        // Blur mid-drag cancels cleanly, clears body.resizing-row, and ignores foreign pointerIds.
        act(() => useStore.getState().setDock('git'));
        at('pointerdown', 500, sash());
        expect(document.body.classList.contains('resizing-row')).toBe(true);
        // Foreign pointerId is ignored.
        act(() => void window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 99, clientY: 400 })));
        expect(document.body.classList.contains('resizing-row')).toBe(true);
        act(() => void window.dispatchEvent(new Event('blur')));
        expect(document.body.classList.contains('resizing-row')).toBe(false);
        expect(sash().hasAttribute('data-dragging')).toBe(false);

        // Unmounting mid-drag (e.g. dock hides) removes body.resizing-row so the cursor shield never sticks.
        at('pointerdown', 500, sash());
        expect(document.body.classList.contains('resizing-row')).toBe(true);
        act(() => useStore.getState().setDock(undefined));
        expect(document.body.classList.contains('resizing-row')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('on a narrow window lies over the panes: a press beside it or Escape hides it; on a wide one Escape is the panes’', () => {
      let narrow = true;
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: narrow && q.includes('max-width: 760px'), media: q }));
      useStore.getState().setPanelPlace('git', 'bottom');
      useStore.getState().setDock('git');
      renderDock();
      const backdrop = ui.host.querySelector<HTMLElement>('.dock-backdrop')!;
      expect(backdrop.hasAttribute('data-float')).toBe(true);
      act(() => backdrop.click());
      expect(useStore.getState().dock).toBeUndefined();

      act(() => useStore.getState().setDock('git'));
      act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(useStore.getState().dock).toBeUndefined();

      narrow = false;
      act(() => useStore.getState().setDock('git'));
      act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(useStore.getState().dock).toBe('git');

      // narrow.css: across the panes' width, over them, the grid without its row.
      const css = readFileSync('src/styles/narrow.css', 'utf8');
      const media = css.slice(css.indexOf('@media (max-width: 760px)'));
      expect(media).toMatch(
        /\.dock \{[^}]*position: fixed;[^}]*left: 0;[^}]*right: var\(--rail-w, 0\);[^}]*z-index: var\(--ds-layer-content-float\);/,
      );
      expect(media).toMatch(/\.app\.with-dock \{[^}]*grid-template-areas: 'main rail' 'status status';/);
    });
  });

  describe('its tabs', () => {
    const tabs = () => [...ui.host.querySelectorAll<HTMLElement>('.dock-head [role="tab"]')];
    const tabNames = () => tabs().map((b) => b.textContent);
    const tab = (id: string) => ui.host.querySelector<HTMLElement>(`.dock-head [role="tab"][data-value="${id}"]`)!;
    const name = (id: string) => t(`command.view.panel.${id}` as MessageKey);
    const menuLabels = () => (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
    const menuItem = (label: string) =>
      (useMenu.getState().menu?.entries ?? []).find((e): e is MenuItem => isItem(e) && e.label === label)!;
    afterEach(() => useMenu.setState({ menu: undefined }));

    it('name the panels at the bottom, in the rail’s order, in the title’s place while two or more are there', () => {
      act(() => {
        useStore.getState().setPanelPlace('git', 'bottom');
        useStore.getState().setDock('git');
      });
      renderDock();
      // One: its title, no tabs.
      expect(tabs()).toEqual([]);
      expect(ui.host.querySelector('.dock-head .ui-panel-header-title')!.textContent).toBe(name('git'));
      expect(ui.host.querySelector('.dock-body')!.hasAttribute('role')).toBe(false);

      act(() => useStore.getState().setPanelPlace('search', 'bottom'));
      expect(tabNames()).toEqual([name('git'), name('search')]);
      const list = ui.host.querySelector<HTMLElement>('.dock-head [role="tablist"]')!;
      expect(list.getAttribute('aria-label')).toBe(t('plugins.railBottom'));
      // In the first row in the title's place, before its actions, which keep theirs.
      const row = list.closest<HTMLElement>('.ui-panel-header-row')!;
      expect(row.querySelector('.ui-panel-header-title')).toBeNull();
      expect(row.querySelector('.ui-panel-header-actions')).not.toBeNull();
      expect(dockLabels()).toEqual([t('ui.panel.maximize'), t('ui.panel.moveToRight'), t('ui.panel.openInPane'), t('ui.panel.hide')]);
      expect(tab('git').getAttribute('aria-selected')).toBe('true');
      expect(tab('search').getAttribute('aria-selected')).toBe('false');
      // The body is the shown tab's panel.
      const body = ui.host.querySelector<HTMLElement>('.dock-body')!;
      expect(body.getAttribute('role')).toBe('tabpanel');
      expect(body.getAttribute('aria-labelledby')).toBe(tab('git').id);
      expect(tab('git').getAttribute('aria-controls')).toBe(body.id);

      // The rail's order.
      act(() => useStore.getState().setRailOrder(['search', 'git', 'files']));
      expect(tabNames()).toEqual([name('search'), name('git')]);
      // One hidden from the rail is not named, unless it is the one shown.
      act(() => useStore.getState().setRailPanelVisible('search', false));
      expect(tabs()).toEqual([]);
      act(() => {
        useStore.getState().setRailPanelVisible('search', true);
        useStore.getState().setRailPanelVisible('git', false);
      });
      expect(tabNames()).toEqual([name('search'), name('git')]);
    });

    it('show the panel pressed, step with the arrows and the wheel, and have the rail button’s menu', () => {
      act(() => {
        useStore.getState().setPanelPlace('git', 'bottom');
        useStore.getState().setPanelPlace('search', 'bottom');
        useStore.getState().setDock('git');
      });
      renderDock();
      act(() => tab('search').click());
      expect(useStore.getState().dock).toBe('search');
      expect(ui.host.querySelector('section.dock')!.getAttribute('data-panel')).toBe('search');
      expect(ui.host.querySelector('.dock-body .search-body')).not.toBeNull();
      expect(tab('search').getAttribute('aria-selected')).toBe('true');
      // The arrows move the panel shown, and the keyboard with it.
      act(() => tab('search').focus());
      act(() => void tab('search').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })));
      expect(useStore.getState().dock).toBe('git');
      expect(document.activeElement).toBe(tab('git'));
      // The wheel over them steps through them.
      act(() => void tab('git').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 3, deltaMode: 1 })));
      expect(useStore.getState().dock).toBe('search');

      // A tab's menu is its rail button's.
      act(
        () =>
          void tab('search').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })),
      );
      expect(menuLabels()).toEqual([
        t('plugins.railHide', { name: name('search') }),
        t('plugins.railMoveUp'),
        t('plugins.railMoveToRight'),
        name('files'),
        name('git'),
        name('search'),
      ]);
      act(() => menuItem(t('plugins.railMoveUp')).run!());
      expect(tabNames()).toEqual([name('search'), name('git')]);
      act(
        () => void tab('git').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })),
      );
      act(() => menuItem(t('plugins.railMoveToRight')).run!());
      // One left at the bottom: its title again.
      expect(useStore.getState()).toMatchObject({ panelPlaces: { search: 'bottom' }, dock: 'search' });
      expect(tabs()).toEqual([]);
      expect(ui.host.querySelector('.dock-head .ui-panel-header-title')!.textContent).toBe(name('search'));
    });
  });

  describe('Toggle Bottom Panel', () => {
    it('runs only while a panel is at the bottom, says why not, and brings back the panel the dock showed last', () => {
      const s = () => useStore.getState();
      expect(commandEnabled('view.toggleDock')).toBe(false);
      expect(disabledReasonText(commandDisabledReason('view.toggleDock')!)).toBe(t('menu.disabled.noBottomPanel'));
      s().setPanelPlace('git', 'bottom');
      s().setPanelPlace('search', 'bottom');
      expect(commandEnabled('view.toggleDock')).toBe(true);
      // The first at the bottom, none shown before.
      runCommand('view.toggleDock');
      expect(s().dock).toBe('git');
      runCommand('view.toggleDock');
      expect(s().dock).toBeUndefined();
      s().setDock('search');
      runCommand('view.toggleDock');
      expect(s().dock).toBeUndefined();
      runCommand('view.toggleDock');
      expect(s().dock).toBe('search');
      // The right sidebar goes on its own.
      runCommand('view.togglePanel');
      expect(s()).toMatchObject({ panel: 'files', dock: 'search' });
      // Every panel at the bottom: the right sidebar has none to show.
      s().setPanelPlace('files', 'bottom');
      expect(commandEnabled('view.togglePanel')).toBe(false);
      expect(disabledReasonText(commandDisabledReason('view.togglePanel')!)).toBe(t('menu.disabled.noRightPanel'));
    });

    it('steps Next and Previous Sidebar Tool through the group shown last', () => {
      const s = () => useStore.getState();
      s().setPanelPlace('git', 'bottom');
      s().setPanelPlace('search', 'bottom');
      // The right sidebar shown last: its own group, files alone.
      s().setPanel('files');
      runCommand('view.panel.next');
      expect(s()).toMatchObject({ panel: 'files', dock: undefined });
      // The dock shown last: through the bottom group, around the end.
      s().setPanel('git');
      runCommand('view.panel.next');
      expect(s().dock).toBe('search');
      runCommand('view.panel.next');
      expect(s().dock).toBe('git');
      runCommand('view.panel.previous');
      expect(s().dock).toBe('search');
      expect(s().panel).toBe('files');
    });

    it('is ⌘J on macOS and Ctrl+Shift+J on Windows and Linux, from every context a terminal’s included; Open in VS Code has no key', () => {
      const keys = (platform: 'mac' | 'windows' | 'linux', command: string) =>
        (registry.keybindings[platform] as { key: string; command: string }[]).filter((b) => b.command === command).map((b) => b.key);
      expect(keys('mac', 'view.toggleDock')).toEqual(['cmd+j']);
      expect(keys('windows', 'view.toggleDock')).toEqual(['ctrl+shift+j']);
      expect(keys('linux', 'view.toggleDock')).toEqual(['ctrl+shift+j']);
      for (const p of ['mac', 'windows', 'linux'] as const) {
        expect(keys(p, 'code.open')).toEqual([]);
        // No other command has them, and the old pair is free.
        for (const b of registry.keybindings[p] as { key: string; command: string }[]) {
          if (b.key === (p === 'mac' ? 'cmd+j' : 'ctrl+shift+j')) expect(b.command).toBe('view.toggleDock');
          expect(['cmd+alt+j', 'alt+shift+j']).not.toContain(b.key);
        }
      }
      // Bound for the main window, a terminal that has the keyboard included.
      expect(registry.commands.find((c) => c.id === 'view.toggleDock')!.when).toBe('terminal');
    });

    it('runs on its key while a terminal has the keyboard, which keeps the key while no panel is at the bottom', () => {
      const s = () => useStore.getState();
      const key = useKeys.getState().effective.find((b) => b.command === 'view.toggleDock')!.key;
      expect(['cmd+j', 'ctrl+shift+j']).toContain(key);
      const press = () => {
        const ev = new KeyboardEvent('keydown', {
          key: key === 'cmd+j' ? 'j' : 'J',
          code: 'KeyJ',
          metaKey: key === 'cmd+j',
          ctrlKey: key !== 'cmd+j',
          shiftKey: key !== 'cmd+j',
          cancelable: true,
        });
        return { taken: handleKey(ev, 'shell'), cancelled: ev.defaultPrevented };
      };
      // Nothing at the bottom: the terminal's.
      expect(press()).toEqual({ taken: false, cancelled: false });
      s().setPanelPlace('git', 'bottom');
      expect(press()).toEqual({ taken: true, cancelled: true });
      expect(s().dock).toBe('git');
      expect(press().taken).toBe(true);
      expect(s().dock).toBeUndefined();
    });
  });

  describe('with no panel at the bottom', () => {
    it('leaves the app’s grid as it was: no dock, no divider, the same class and variables', () => {
      const base = { sidebarOpen: true, sidebarWidth: 260, panelShown: true, panelWidth: 320, rail: true };
      expect(appGrid(base)).toEqual({
        className: 'app ',
        style: { '--sidebar-w': '260px', '--panel-w': '320px', '--panel-px': '320px', '--rail-w': 'var(--ds-size-rail)' },
      });
      expect(appGrid({ ...base, sidebarOpen: false, panelShown: false, rail: false })).toEqual({
        className: 'app no-sidebar',
        style: { '--sidebar-w': '260px', '--panel-w': '0px', '--panel-px': '320px', '--rail-w': '0px' },
      });
      // Only while the dock shows.
      expect(appGrid({ ...base, dock: { height: 240, maximized: false } })).toEqual({
        className: 'app  with-dock',
        style: {
          '--sidebar-w': '260px',
          '--panel-w': '320px',
          '--panel-px': '320px',
          '--rail-w': 'var(--ds-size-rail)',
          '--dock-h': '240px',
        },
      });
      expect(appGrid({ ...base, dock: { height: 240, maximized: true } }).className).toBe('app  with-dock dock-max');

      ui.render(createElement('div', { className: 'app' }, createElement(RightBar), createElement(Dock)));
      // The rail as it was: one column of the panels, no divider, no dock.
      const rail = ui.host.querySelector<HTMLElement>('nav.panel-rail')!;
      expect(rail.querySelector('.rail-divider, [data-place="bottom"]')).toBeNull();
      expect([...rail.querySelectorAll<HTMLElement>('.rail-button')].map((b) => b.dataset.panel)).toEqual(['files', 'git', 'search']);
      expect(ui.host.querySelector('.dock, .dock-backdrop')).toBeNull();
      // A panel shown at the right brings none either.
      act(() => useStore.getState().setPanel('git'));
      expect(ui.host.querySelector('.dock, .rail-divider')).toBeNull();

      // The base grid in app.css is untouched; the dock's rules all hang on .with-dock.
      // The suite runs in web/.
      const read = (f: string) => readFileSync(`src/styles/${f}`, 'utf8');
      const app = read('app.css');
      expect(app).toContain(
        [
          '.app {',
          '  display: grid;',
          '  grid-template-columns: var(--sidebar-w, 20rem) minmax(0, 1fr) var(--panel-w, 0) var(--rail-w, 0);',
          '  grid-template-rows: minmax(0, 1fr) var(--h-status);',
          "  grid-template-areas: 'sidebar main panel rail' 'status status status status';",
          '  height: 100%;',
          '}',
        ].join('\n'),
      );
      expect(app).not.toContain('dock');
      const dock = read('dock.css').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const rule of dock.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
        if (/grid-template|grid-row/.test(rule[2])) expect(rule[1].trim()).toMatch(/^\.app\.(with-dock|dock-max)/);
      }
    });
  });

  describe('keepMounted panels in the dock', () => {
    it('preserves DOM, pauses polling on hide/switch, keeps DockTabs focus on ArrowRight, and never double-mounts when moved to right', () => {
      vi.useFakeTimers();
      try {
        const stats = new Map<string, { mounts: number; active: number; maxActive: number; polls: number; shown: boolean }>();
        const keptPlugin = (id: string, icon: PluginDef['icon']): PluginDef => ({
          id,
          title: 'plugins.gui.title',
          icon,
          panels: [
            {
              id,
              title: `command.view.panel.${id}` as MessageKey,
              icon,
              keepMounted: true,
              component: function KeptDockBody() {
                const shown = usePanelShown();
                useEffect(() => {
                  const s = stats.get(id) ?? { mounts: 0, active: 0, maxActive: 0, polls: 0, shown };
                  s.mounts++;
                  s.active++;
                  s.maxActive = Math.max(s.maxActive, s.active);
                  stats.set(id, s);
                  return () => {
                    s.active--;
                  };
                }, []);
                useEffect(() => {
                  const s = stats.get(id);
                  if (s) s.shown = shown;
                  if (!shown) return;
                  const timer = setInterval(() => {
                    const cur = stats.get(id);
                    if (cur) cur.polls++;
                  }, 100);
                  return () => clearInterval(timer);
                }, [shown]);
                return createElement('div', { className: `kept-${id}`, 'data-shown': String(shown) }, id);
              },
            },
          ],
        });
        definePlugins([keptPlugin('git', GitBranch), keptPlugin('search', Search)]);
        const s = useStore.getState();
        s.setPanelPlace('git', 'bottom');
        s.setPanelPlace('search', 'bottom');
        s.setDock('git');
        ui.render(createElement('div', { className: 'app' }, createElement(WorkbenchPanels, { focusSource: () => {} })));

        const gitEl = ui.host.querySelector('.kept-git')!;
        expect(gitEl).not.toBeNull();
        expect(stats.get('git')).toMatchObject({ mounts: 1, active: 1, maxActive: 1, shown: true });
        act(() => void vi.advanceTimersByTime(250));
        expect(stats.get('git')!.polls).toBe(2);

        // Switch via ArrowRight on DockTabs: focus follows to search tab, git stays mounted & paused.
        const tab = (id: string) => ui.host.querySelector<HTMLElement>(`.dock-head [role="tab"][data-value="${id}"]`)!;
        act(() => tab('git').focus());
        act(() => void tab('git').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })));
        expect(useStore.getState().dock).toBe('search');
        expect(document.activeElement).toBe(tab('search'));
        expect(ui.host.querySelector('.dock-body .kept-search')).not.toBeNull();
        const gitKept = ui.host.querySelector<HTMLElement>('[data-panel-kept="git"]')!;
        expect(gitKept.hidden).toBe(true);
        expect(gitKept.hasAttribute('inert')).toBe(true);
        expect(gitKept.querySelector('.kept-git')).toBe(gitEl);
        expect(stats.get('git')!.shown).toBe(false);
        const gitPollsBefore = stats.get('git')!.polls;
        act(() => void vi.advanceTimersByTime(300));
        expect(stats.get('git')!.polls).toBe(gitPollsBefore);
        expect(stats.get('search')!.polls).toBe(3);

        // Closing the dock leaves no .dock or .dock-backdrop while keeping visited bodies mounted & paused.
        act(() => useStore.getState().setDock(undefined));
        expect(ui.host.querySelector('.dock')).toBeNull();
        expect(ui.host.querySelector('.dock-backdrop')).toBeNull();
        expect(ui.host.querySelector('.kept-git')).toBe(gitEl);
        const searchPollsBefore = stats.get('search')!.polls;
        act(() => void vi.advanceTimersByTime(300));
        expect(stats.get('git')!.polls).toBe(gitPollsBefore);
        expect(stats.get('search')!.polls).toBe(searchPollsBefore);

        // Re-opening git reuses the same DOM node and resumes polling.
        act(() => useStore.getState().setDock('git'));
        expect(ui.host.querySelector('.dock-body .kept-git')).toBe(gitEl);
        expect(stats.get('git')).toMatchObject({ mounts: 1, active: 1, shown: true });
        act(() => void vi.advanceTimersByTime(150));
        expect(stats.get('git')!.polls).toBe(gitPollsBefore + 1);

        // Moving git from bottom to right evicts it from Dock without ever double-mounting.
        act(() => useStore.getState().setPanelPlace('git', 'right'));
        expect(ui.host.querySelector('aside.panel[data-panel="git"] .kept-git')).not.toBeNull();
        expect(ui.host.querySelectorAll('.kept-git')).toHaveLength(1);
        expect(stats.get('git')!.active).toBe(1);
        expect(stats.get('git')!.maxActive).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
