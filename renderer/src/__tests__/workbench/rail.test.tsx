// @vitest-environment jsdom
//
// The rail (components/RightBar.tsx) with its two groups: the right
// sidebar's panels, a divider and the dock's at the bottom edge; its menu
// and drags that move a panel between them; its hints, the wheel over a
// group and its keys; and the one width of the right sidebar, whichever
// panel it shows (docs/features/04-layout-and-keyboard.md#the-rail-and-the-dock).

import { useSettings } from '../../core/settings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pointer } from '@workspace/ui/testing';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Files, GitBranch, Search } from 'lucide-react';

import { DOCK_HEIGHT, PANEL_WIDTH, panelPlace, useStore } from '../../state/store';
import { MAX_KEPT_PANELS, RightBar } from '../../components/RightBar';
import { definePlugins } from '../../plugin-host/registry';
import { usePanelShown } from '@workspace/ui';
import { railDropAt, RAIL_BOTTOM_ZONE } from '../../workbench/panelPanes';
import { isItem, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { configureTooltips, TOOLTIP_TIMING } from '@workspace/ui/Tooltip';
import { storage } from '@workspace/client-core/brand';
import { t, type MessageKey } from '../../i18n';
import type { PluginDef } from '../../plugin-host/api';
import { withPlugins } from '../fixtures';

/** A plugin with one panel of its id, named and shown by its view.panel command. */
const panelPlugin = (id: string, icon: PluginDef['icon']): PluginDef => ({
  id,
  title: 'plugins.gui.title',
  icon,
  panels: [
    {
      id,
      title: `command.view.panel.${id}` as MessageKey,
      icon,
      command: `view.panel.${id}`,
      component: () => createElement('div', { className: `${id}-body` }, id),
    },
  ],
});

const name = (id: string) => t(`command.view.panel.${id}` as MessageKey);

// The stylesheets, read as cssOwnership.test.ts reads them (the web UI has no
// Node types); the suite runs in web/.
const fsModule = 'node:fs';
const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };

function reset() {
  for (const k of ['panel', 'lastPanel', 'panelWidth', 'panelWidths', 'dock', 'dockHeight', 'panelPlaces', 'railOrder', 'hiddenRailPanels'])
    storage.remove(k);
  useStore.setState({
    panel: undefined,
    lastPanel: undefined,
    panelWidth: PANEL_WIDTH.def,
    dock: undefined,
    lastDock: undefined,
    dockHeight: DOCK_HEIGHT.def,
    dockMaximized: false,
    panelPlaces: {},
    lastPlace: 'right',
    railOrder: [],
    hiddenRailPanels: [],
    machineId: undefined,
  });
}

describe('the rail', () => {
  let host: HTMLDivElement;
  let root: Root;
  withPlugins([panelPlugin('files', Files), panelPlugin('git', GitBranch), panelPlugin('search', Search)]);

  beforeEach(() => {
    vi.useFakeTimers();
    reset();
    useMenu.setState({ menu: undefined });
    host = document.createElement('div');
    host.className = 'app';
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    // Out of every tooltip's cooldown.
    act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.cooldown + 500));
    vi.useRealTimers();
    configureTooltips({ shortcut: () => '' });
    useMenu.setState({ menu: undefined });
    reset();
  });

  const render = () => act(() => root.render(createElement(RightBar)));
  const button = (id: string) => host.querySelector<HTMLButtonElement>(`.rail-button[data-panel="${id}"]`)!;
  const group = (place: 'right' | 'bottom') =>
    [...host.querySelectorAll<HTMLElement>(`.rail-group[data-place="${place}"] .rail-button`)].map((b) => b.dataset.panel);
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  /** The pointer comes onto el from outside, or goes from el to `to`. */
  const enter = (el: Element, pointerType = 'mouse') => {
    pointer(el, 'pointermove', { pointerType });
    pointer(el, 'pointerover', { pointerType });
  };
  const move = (from: Element, to: Element) => {
    pointer(from, 'pointerout', { relatedTarget: to });
    pointer(to, 'pointerover', { relatedTarget: from });
  };
  const leave = (el: Element) => move(el, document.body);
  const menuLabels = () => (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
  const menuItem = (label: string) => (useMenu.getState().menu?.entries ?? []).find((e): e is MenuItem => isItem(e) && e.label === label)!;
  const rightClick = (el: Element) =>
    act(() => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));

  describe('its groups', () => {
    it('shows the panels at the bottom after a divider; their buttons toggle the dock, beside the right sidebar', () => {
      render();
      expect(group('right')).toEqual(['files', 'git', 'search']);
      expect(host.querySelector('.rail-divider')).toBeNull();
      act(() => useStore.getState().setPanelPlace('search', 'bottom'));
      expect(group('right')).toEqual(['files', 'git']);
      expect(group('bottom')).toEqual(['search']);
      const divider = host.querySelector('.rail-divider')!;
      expect(divider.getAttribute('role')).toBe('separator');
      expect(divider.nextElementSibling!.getAttribute('aria-label')).toBe(t('plugins.railBottom'));

      act(() => button('search').click());
      expect(useStore.getState()).toMatchObject({ dock: 'search', panel: undefined });
      expect(button('search').getAttribute('aria-pressed')).toBe('true');
      expect(button('search').classList.contains('active')).toBe(true);
      // One at the right and one at the bottom.
      act(() => button('files').click());
      expect(useStore.getState()).toMatchObject({ dock: 'search', panel: 'files' });
      expect(host.querySelector('aside.panel[data-panel="files"]')).not.toBeNull();
      act(() => button('search').click());
      expect(useStore.getState()).toMatchObject({ dock: undefined, panel: 'files' });
    });

    it('moves a panel to the bottom and back from its button’s menu, and up and down within its group', () => {
      act(() => useStore.getState().setPanelPlace('search', 'bottom'));
      render();
      rightClick(button('files'));
      expect(menuLabels().slice(0, 3)).toEqual([
        t('plugins.railHide', { name: name('files') }),
        t('plugins.railMoveDown'),
        t('plugins.railMoveToBottom'),
      ]);
      expect(menuLabels()).not.toContain(t('plugins.railMoveToRight'));
      act(() => menuItem(t('plugins.railMoveToBottom')).run!());
      expect(panelPlace('files')).toBe('bottom');
      expect(group('bottom')).toEqual(['files', 'search']);

      // At the bottom: Move to Right, and down within the dock's group.
      rightClick(button('files'));
      expect(menuLabels()).toContain(t('plugins.railMoveToRight'));
      expect(menuLabels()).not.toContain(t('plugins.railMoveUp'));
      act(() => menuItem(t('plugins.railMoveDown')).run!());
      expect(group('bottom')).toEqual(['search', 'files']);
      expect(group('right')).toEqual(['git']);
      rightClick(button('files'));
      act(() => menuItem(t('plugins.railMoveToRight')).run!());
      expect(group('right')).toEqual(['git', 'files']);
      expect(group('bottom')).toEqual(['search']);
    });

    it('starts the right sidebar’s group at the top edge and puts the divider and the dock’s group at the bottom edge', () => {
      act(() => useStore.getState().setPanelPlace('search', 'bottom'));
      render();
      const rail = host.querySelector<HTMLElement>('nav.panel-rail')!;
      // In the rail's column: the right group, then the divider and the bottom group.
      expect([...rail.children].map((el) => el.className)).toEqual(['rail-group', 'rail-divider', 'rail-group']);
      // rightbar.css: the column's free height goes above the divider.
      const css = readFileSync('src/styles/rightbar.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      expect(css).toMatch(/\.panel-rail \{[^}]*display: flex;[^}]*flex-direction: column;/);
      expect(css).toMatch(/\.rail-divider \{[^}]*margin: auto 0 2px;/);
    });
  });

  describe('a drag of a button', () => {
    /** Lays the rail out: its buttons 32 px high, 4 apart; the divider after
     * the right group's. */
    function layOut() {
      const box = (left: number, top: number, width: number, height: number) => () =>
        ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
      const rail = host.querySelector<HTMLElement>('.panel-rail')!;
      Object.defineProperty(rail, 'getBoundingClientRect', { configurable: true, value: box(1000, 0, 40, 600) });
      let y = 4;
      for (const el of rail.querySelectorAll<HTMLElement>('.rail-button, .rail-divider')) {
        const h = el.classList.contains('rail-divider') ? 1 : 32;
        Object.defineProperty(el, 'getBoundingClientRect', { configurable: true, value: box(1004, y, 32, h) });
        y += h + (el.classList.contains('rail-divider') ? 5 : 4);
      }
      return rail;
    }
    const drag = async (id: string, toY: number) => {
      const at = (type: string, target: EventTarget, clientY: number) =>
        act(
          () =>
            void target.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                button: 0,
                pointerId: 1,
                pointerType: 'mouse',
                clientX: 1020,
                clientY,
                screenX: 1020,
                screenY: clientY,
              }),
            ),
        );
      const from = button(id).getBoundingClientRect().top + 16;
      at('pointerdown', button(id), from);
      at('pointermove', window, toY);
      const ghost = document.querySelector('.drag-ghost')?.textContent;
      at('pointerup', window, toY);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      return ghost;
    };

    it('across the divider places its panel in that group, at the slot it is dropped on; along a group reorders it', async () => {
      act(() => useStore.getState().setPanelPlace('search', 'bottom'));
      render();
      // files 4–36, git 40–72, divider 76, search 82–114.
      layOut();
      expect(await drag('files', 106)).toBe(t('plugins.dragToBottom', { name: name('files') }));
      expect(panelPlace('files')).toBe('bottom');
      expect(group('bottom')).toEqual(['search', 'files']);
      expect(group('right')).toEqual(['git']);

      // git 4–36, divider 40, search 46–78, files 82–114: back above the divider.
      layOut();
      expect(await drag('search', 10)).toBe(t('plugins.dragToRight', { name: name('search') }));
      expect(group('right')).toEqual(['search', 'git']);
      expect(group('bottom')).toEqual(['files']);

      // Along the right group (search 4–36, git 40–72): no move of place.
      layOut();
      expect(await drag('search', 60)).toBe(name('search'));
      expect(group('right')).toEqual(['git', 'search']);
      expect(panelPlace('search')).toBe('right');
    });

    it('below the last button places the first panel at the bottom while none is there', () => {
      render();
      const rail = layOut();
      // files 4–36, git 40–72, search 76–108.
      expect(railDropAt(rail, 'files', 1020, 108 + RAIL_BOTTOM_ZONE + 1)).toMatchObject({
        kind: 'rail',
        place: 'bottom',
        index: 0,
        groupIds: [],
        // Marked at the rail's bottom edge (0–600), where the dock's group goes.
        box: { left: 1004, top: 600 - RAIL_BOTTOM_ZONE / 2 - 1, width: 32, height: 2 },
      });
      expect(railDropAt(rail, 'files', 1020, 100)).toMatchObject({ place: 'right', index: 3, groupIds: ['files', 'git', 'search'] });
      // Where it is already: nothing.
      expect(railDropAt(rail, 'files', 1020, 10)).toBeUndefined();
      // Off the rail: not the rail's.
      expect(railDropAt(rail, 'files', 500, 10)).toBeUndefined();
    });
  });

  describe('its hints, wheel and keys', () => {
    it('names each panel with the key of its command, beside the button', () => {
      configureTooltips({ shortcut: (c) => (c === 'view.panel.files' ? '⇧⌘E' : '') });
      act(() => useStore.getState().setPanel('files'));
      render();
      expect(button('files').hasAttribute('title')).toBe(false);
      enter(button('files'));
      wait(TOOLTIP_TIMING.delay);
      const tip = document.querySelector<HTMLElement>('[role=tooltip]')!;
      expect(tip.querySelector('.ui-tooltip-label')!.textContent).toBe(name('files'));
      expect(tip.querySelector('.ui-tooltip-key')!.textContent).toBe('⇧⌘E');
      expect(tip.dataset.placement).toBeDefined();
      leave(button('files'));
    });

    it.each(['standard', 'reversed'])('steps through the hovered tool group (%s)', (direction) => {
      const old = useSettings.getState().values;
      useSettings.setState({ values: { ...old, 'layout.swipeTools': { value: direction, source: 'global' } } });
      try {
        act(() => useStore.getState().setPanelPlace('search', 'bottom'));
        render();
        const wheel = (el: Element, deltaY: number) =>
          act(
            () =>
              void el.dispatchEvent(
                new WheelEvent('wheel', {
                  bubbles: true,
                  cancelable: true,
                  deltaY: direction === 'standard' ? deltaY : -deltaY,
                  deltaMode: 1,
                }),
              ),
          );
        wheel(button('git'), 3);
        expect(useStore.getState().panel).toBe('files');
        wheel(button('files'), 3);
        expect(useStore.getState().panel).toBe('git');
        // It stops at the end.
        wheel(button('git'), 3);
        expect(useStore.getState().panel).toBe('git');
        wheel(button('git'), -3);
        expect(useStore.getState().panel).toBe('files');
        // The bottom group's: the dock.
        wheel(button('search'), 3);
        expect(useStore.getState()).toMatchObject({ dock: 'search', panel: 'files' });
      } finally {
        act(() => useSettings.setState({ values: old }));
      }
    });

    it('is one Tab stop, the arrows, Home and End moving between its buttons across the divider', () => {
      act(() => {
        useStore.getState().setPanelPlace('search', 'bottom');
        useStore.getState().setPanel('git');
      });
      render();
      const stops = () =>
        [...host.querySelectorAll<HTMLElement>('.rail-button')].filter((b) => b.tabIndex === 0).map((b) => b.dataset.panel);
      expect(stops()).toEqual(['git']);
      act(() => button('git').focus());
      const key = (k: string) =>
        act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
      key('ArrowDown');
      expect(document.activeElement).toBe(button('search'));
      key('ArrowDown');
      expect(document.activeElement).toBe(button('files'));
      key('ArrowUp');
      expect(document.activeElement).toBe(button('search'));
      key('Home');
      expect(document.activeElement).toBe(button('files'));
      key('End');
      expect(document.activeElement).toBe(button('search'));
      expect(stops()).toEqual(['search']);
      // Enter or Space press it as a click.
      act(() => button('search').click());
      expect(useStore.getState().dock).toBe('search');
    });
  });

  describe('a button', () => {
    it('only hints at its panel while the pointer rests on it; a click shows the panel', () => {
      render();
      enter(button('git'));
      wait(TOOLTIP_TIMING.delay + 2000);
      expect(document.querySelector('[role=tooltip] .ui-tooltip-label')!.textContent).toBe(name('git'));
      // Nothing floats over the panes, nothing is mounted or shown.
      expect(host.querySelector('.git-body')).toBeNull();
      expect(host.querySelector('[data-float][data-panel]')).toBeNull();
      expect(useStore.getState().panel).toBeUndefined();
      leave(button('git'));
      act(() => button('git').click());
      expect(host.querySelector('aside.panel[data-panel="git"] .git-body')).not.toBeNull();
    });
  });

  describe('the right sidebar’s width', () => {
    const sash = () => host.querySelector<HTMLElement>('.panel-resizer')!;
    const at = (type: string, clientX: number, target: EventTarget = window) =>
      act(() => void target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX })));
    const drag = (dx: number) => {
      at('pointerdown', 1000, sash());
      at('pointermove', 1000 + dx);
      at('pointerup', 1000 + dx);
    };

    it('is one for every panel: switching panels keeps it, and a drag of the edge changes it for all', () => {
      expect(PANEL_WIDTH).toEqual({ def: 320, min: 260, max: 720 });
      act(() => useStore.getState().setPanel('files'));
      render();
      at('pointerdown', 1000, sash());
      expect(sash().hasAttribute('data-dragging')).toBe(true);
      at('pointermove', 950);
      at('pointermove', 900);
      act(() => void vi.advanceTimersToNextFrame());
      // Followed without a render; kept on release.
      expect(host.style.getPropertyValue('--panel-w')).toBe(`${PANEL_WIDTH.def + 100}px`);
      expect(useStore.getState().panelWidth).toBe(PANEL_WIDTH.def);
      at('pointerup', 900);
      expect(sash().hasAttribute('data-dragging')).toBe(false);
      expect(useStore.getState().panelWidth).toBe(PANEL_WIDTH.def + 100);
      expect(JSON.parse(storage.get('panelWidth')!)).toBe(PANEL_WIDTH.def + 100);
      // Another panel: the same width; none is kept per panel.
      act(() => button('git').click());
      expect(useStore.getState()).toMatchObject({ panel: 'git', panelWidth: PANEL_WIDTH.def + 100 });
      drag(60);
      expect(useStore.getState().panelWidth).toBe(PANEL_WIDTH.def + 40);
      act(() => button('files').click());
      expect(useStore.getState()).toMatchObject({ panel: 'files', panelWidth: PANEL_WIDTH.def + 40 });
      expect(storage.get('panelWidths')).toBeNull();

      // Blur or mid-drag panel close clears body.resizing so the cursor shield cannot stick.
      at('pointerdown', 1000, sash());
      expect(document.body.classList.contains('resizing')).toBe(true);
      act(() => void window.dispatchEvent(new Event('blur')));
      expect(document.body.classList.contains('resizing')).toBe(false);
      expect(sash().hasAttribute('data-dragging')).toBe(false);

      at('pointerdown', 1000, sash());
      expect(document.body.classList.contains('resizing')).toBe(true);
      act(() => useStore.getState().setPanel(undefined));
      expect(document.body.classList.contains('resizing')).toBe(false);
    });

    it('stays within its range, hides when dragged far right, and gets the default back on a double click', () => {
      const s = () => useStore.getState();
      s().setPanelWidth(100);
      expect(s().panelWidth).toBe(PANEL_WIDTH.min);
      s().setPanelWidth(1e6);
      expect(s().panelWidth).toBe(PANEL_WIDTH.max);
      s().setPanelWidth(PANEL_WIDTH.def);
      act(() => s().setPanel('git'));
      render();
      // Narrower than the least: held there.
      drag(PANEL_WIDTH.def - PANEL_WIDTH.min + 30);
      expect(s()).toMatchObject({ panel: 'git', panelWidth: PANEL_WIDTH.min });
      act(() => void sash().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
      expect(s().panelWidth).toBe(PANEL_WIDTH.def);
      // Far right: hidden, its width as it was.
      drag(PANEL_WIDTH.def);
      expect(s()).toMatchObject({ panel: undefined, panelWidth: PANEL_WIDTH.def });
    });

    it('comes back from the browser within its range, and a width kept per panel is dropped', async () => {
      storage.set('panelWidth', JSON.stringify(230));
      storage.set('panelWidths', JSON.stringify({ git: 500 }));
      storage.set('panel', JSON.stringify('git'));
      vi.resetModules();
      const fresh = await import('../../state/store');
      expect(fresh.useStore.getState()).toMatchObject({ panel: 'git', panelWidth: PANEL_WIDTH.min });
      expect(storage.get('panelWidths')).toBeNull();
      act(() => fresh.useStore.getState().setPanel('files'));
      expect(fresh.useStore.getState().panelWidth).toBe(PANEL_WIDTH.min);
      storage.set('panelWidth', JSON.stringify('wide'));
      vi.resetModules();
      expect((await import('../../state/store')).useStore.getState().panelWidth).toBe(PANEL_WIDTH.def);
    });
  });

  describe('PanelDef.keepMounted and usePanelShown', () => {
    it('preserves DOM, pauses polling when hidden, evicts on place change or disable, and bounds kept panels by LRU', () => {
      const stats = new Map<string, { mounts: number; unmounts: number; polls: number; shown: boolean }>();
      const keptPlugin = (id: string): PluginDef => ({
        id,
        title: 'plugins.gui.title',
        icon: Files,
        panels: [
          {
            id,
            title: 'plugins.gui.title',
            icon: Files,
            keepMounted: true,
            component: function KeptBody() {
              const shown = usePanelShown();
              useEffect(() => {
                const s = stats.get(id) ?? { mounts: 0, unmounts: 0, polls: 0, shown };
                s.mounts++;
                stats.set(id, s);
                return () => {
                  s.unmounts++;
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

      const ids = Array.from({ length: MAX_KEPT_PANELS + 1 }, (_, i) => `k${i}`);
      definePlugins(ids.map(keptPlugin));
      const oldValues = useSettings.getState().values;
      try {
        render();
        // Open k0: mounts once and polls while shown.
        act(() => useStore.getState().setPanel('k0'));
        const k0El = host.querySelector('.kept-k0')!;
        expect(k0El).not.toBeNull();
        expect(stats.get('k0')).toMatchObject({ mounts: 1, unmounts: 0, shown: true });
        wait(250);
        expect(stats.get('k0')!.polls).toBe(2);

        // Switch to k1: k0 stays mounted hidden/inert in .panel-kept and pauses polling.
        act(() => useStore.getState().setPanel('k1'));
        expect(host.querySelector('aside.panel[data-panel="k1"] .kept-k1')).not.toBeNull();
        expect(host.querySelector('aside.panel[data-panel="k0"]')).toBeNull();
        const k0Kept = host.querySelector<HTMLElement>('aside.panel-kept[data-panel-kept="k0"]')!;
        expect(k0Kept.hidden).toBe(true);
        expect(k0Kept.hasAttribute('inert')).toBe(true);
        expect(k0Kept.querySelector('.kept-k0')).toBe(k0El);
        expect(stats.get('k0')).toMatchObject({ mounts: 1, unmounts: 0, shown: false });
        const k0PollsBefore = stats.get('k0')!.polls;
        wait(300);
        expect(stats.get('k0')!.polls).toBe(k0PollsBefore);
        expect(stats.get('k1')!.polls).toBe(3);

        // Close right sidebar: no visible aside.panel or backdrop; both k0 & k1 stay hidden/paused.
        act(() => useStore.getState().setPanel(undefined));
        expect(host.querySelector('aside.panel')).toBeNull();
        expect(host.querySelector('.panel-backdrop')).toBeNull();
        expect(host.querySelector('.kept-k0')).toBe(k0El);
        const k1PollsBefore = stats.get('k1')!.polls;
        wait(300);
        expect(stats.get('k0')!.polls).toBe(k0PollsBefore);
        expect(stats.get('k1')!.polls).toBe(k1PollsBefore);

        // Returning to k0 reuses the exact DOM node and resumes polling.
        act(() => useStore.getState().setPanel('k0'));
        expect(host.querySelector('aside.panel[data-panel="k0"] .kept-k0')).toBe(k0El);
        expect(stats.get('k0')).toMatchObject({ mounts: 1, unmounts: 0, shown: true });
        wait(150);
        expect(stats.get('k0')!.polls).toBe(k0PollsBefore + 1);

        // Moving k0 to bottom evicts it from RightBar immediately (never double-mounts).
        act(() => useStore.getState().setPanelPlace('k0', 'bottom'));
        expect(stats.get('k0')!.unmounts).toBe(1);
        expect(host.querySelector('.kept-k0')).toBeNull();

        // Disabling k1 evicts it immediately.
        act(() =>
          useSettings.setState((st) => ({
            values: { ...st.values, 'plugins.k1.enabled': { value: false, source: 'global' } },
          })),
        );
        expect(stats.get('k1')!.unmounts).toBe(1);
        expect(host.querySelector('.kept-k1')).toBeNull();

        // Restore k0 to right and re-enable k1, then verify bounded LRU (MAX_KEPT_PANELS = 6).
        act(() => {
          useStore.getState().setPanelPlace('k0', 'right');
          useSettings.setState({ values: oldValues });
        });
        for (const id of ids) act(() => useStore.getState().setPanel(id));
        // Visiting 7 panels evicts the oldest (k0) and retains k1..k6.
        expect(host.querySelector('.kept-k0')).toBeNull();
        for (const id of ids.slice(1)) expect(host.querySelector(`.kept-${id}`)).not.toBeNull();
      } finally {
        act(() => useSettings.setState({ values: oldValues }));
      }
    });
  });
});
