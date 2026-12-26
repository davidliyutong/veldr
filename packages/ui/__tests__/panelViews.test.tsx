// @vitest-environment jsdom
//
// A panel's views (ui/PanelViews.tsx): each tab is a view that can leave
// the tabs for a section of its own, above or below the tab area, by a drag
// of the tab onto the panel's body or by its menu; a section's header has
// the view's actions, a chevron that folds it and a menu that moves it up,
// down or back to the tabs; a drag of the header onto the row of tabs puts
// it back. The arrangement, the heights and the folds are kept per panel in
// this browser, views it no longer has dropped.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useEffect, useState, type ReactNode } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { RefreshCw, Star } from 'lucide-react';

import { isItem, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { t } from '@workspace/ui/kit';
import { storage } from '@workspace/client-core/brand';
import {
  arrangement,
  createPanelHeaderStore,
  mergeViewHeader,
  moveView,
  PANEL_VIEW_STATE_KEY,
  PANEL_VIEWS_KEY,
  PanelActions,
  PanelActionsSlot,
  PanelHeader,
  PanelHeaderSlot,
  PanelShownContext,
  PanelViews,
  placeView,
  TAB_AREA,
  usePanelHeader,
  usePanelHeaderConfig,
  usePanelShown,
  type PanelHeaderStore,
  type PanelView,
} from '@workspace/ui';

describe('the arrangement', () => {
  const ids = ['a', 'b', 'c'];
  it('keeps the views the panel has, once each, the tab area first when not named', () => {
    expect(arrangement(undefined, ids)).toEqual([TAB_AREA]);
    expect(arrangement(['b'], ids)).toEqual([TAB_AREA, 'b']);
    expect(arrangement(['gone', 'b', 'b', 7, TAB_AREA, 'c', TAB_AREA], ids)).toEqual(['b', TAB_AREA, 'c']);
    expect(arrangement('nonsense', ids)).toEqual([TAB_AREA]);
  });
  it('leaves one view in the tabs at least', () => {
    expect(arrangement(['a', TAB_AREA, 'b', 'c'], ids)).toEqual(['a', TAB_AREA, 'b']);
  });
  it('places a view above or below a part, and moves a section past the tab area', () => {
    expect(placeView([TAB_AREA], 'b', TAB_AREA, 'below')).toEqual([TAB_AREA, 'b']);
    expect(placeView([TAB_AREA], 'b', TAB_AREA, 'above')).toEqual(['b', TAB_AREA]);
    expect(placeView([TAB_AREA, 'b', 'c'], 'c', 'b', 'above')).toEqual([TAB_AREA, 'c', 'b']);
    expect(placeView([TAB_AREA, 'b'], 'b', 'b', 'above')).toEqual([TAB_AREA, 'b']);
    expect(moveView([TAB_AREA, 'b'], 'b', -1)).toEqual(['b', TAB_AREA]);
    expect(moveView(['b', TAB_AREA], 'b', -1)).toEqual(['b', TAB_AREA]);
  });
  it('merges the tab shown’s header with the panel’s own', () => {
    const merged = mergeViewHeader(
      {
        actions: [{ id: 'v', label: 'V' }],
        menu: () => [{ label: 'view' }],
        scope: 'vs',
        filter: { value: '', onChange() {}, label: 'f' },
      },
      { actions: [{ id: 'p', label: 'P' }], menu: () => [{ label: 'panel' }], onNew() {}, newLabel: 'New Thing', scope: 'ps' },
      { tabs: undefined },
    );
    expect(merged.actions?.map((a) => a.id)).toEqual(['v', 'p']);
    expect(merged.menu?.().map((e) => (isItem(e) ? e.label : e))).toEqual(['view', 'sep', 'panel']);
    expect(merged.newLabel).toBe('New Thing');
    expect(merged.filter?.label).toBe('f');
    // With sections, the tab's scope and filter are the tab area's own.
    const stacked = mergeViewHeader({ scope: 'vs', filter: { value: '', onChange() {}, label: 'f' } }, { scope: 'ps' }, undefined);
    expect(stacked.scope).toBe('ps');
    expect(stacked.filter).toBeUndefined();
  });
});

describe('PanelViews', () => {
  const ui = withTestRoot();
  /** Each element's box, by a test's say (jsdom lays nothing out). */
  let boxes: Map<Element, { top: number; height: number }>;

  beforeEach(() => {
    storage.remove(PANEL_VIEWS_KEY);
    storage.remove(PANEL_VIEW_STATE_KEY);
    boxes = new Map();
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const b = boxes.get(this);
      // A toolbar has room for its buttons; what no test placed is nowhere.
      const width = b ? 300 : this.classList.contains('ui-action-bar') ? 1000 : 24;
      const top = b?.top ?? -1000;
      const height = b?.height ?? 0;
      return { width, height, top, left: 0, right: width, bottom: top + height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
  });
  afterEach(() => {
    ui.unmount();
    useMenu.setState({ menu: undefined });
    storage.remove(PANEL_VIEWS_KEY);
    storage.remove(PANEL_VIEW_STATE_KEY);
    vi.restoreAllMocks();
  });

  const seen: string[] = [];
  /** A view whose header has an action of its own and a menu. */
  function Body({ name, children }: { name: string; children?: ReactNode }) {
    usePanelHeader({
      actions: [{ id: `${name}.act`, label: `${name} action`, icon: Star, onPress: () => seen.push(`${name}.act`) }],
      menu: () => [{ label: `${name} item`, run: () => seen.push(`${name}.item`) }],
    });
    return createElement('div', { 'data-body': name }, children ?? `${name} content`);
  }
  const VIEWS: PanelView[] = [
    { id: 'changes', label: 'Changes', badge: 5, render: () => createElement(Body, { name: 'changes' }) },
    { id: 'history', label: 'History', render: () => createElement(Body, { name: 'history' }) },
    { id: 'stashes', label: 'Stashes', badge: 1, render: () => createElement(Body, { name: 'stashes' }) },
  ];

  function Header({ store }: { store: PanelHeaderStore }) {
    return createElement(PanelHeader, { ...usePanelHeaderConfig(store), title: 'Git' });
  }
  let chosen: string[] = [];
  function Panel({ views = VIEWS }: { views?: PanelView[] }) {
    const [store] = useState(createPanelHeaderStore);
    const [tab, setTab] = useState('changes');
    return createElement(
      'div',
      null,
      createElement(Header, { store }),
      createElement(
        PanelHeaderSlot.Provider,
        { value: store },
        createElement(PanelViews, {
          id: 'git',
          idBase: 'git',
          label: 'Git views',
          views,
          value: tab,
          onChange: (v: string) => {
            chosen.push(v);
            setTab(v);
          },
          header: { actions: [{ id: 'panel.refresh', label: 'Refresh', icon: RefreshCw }], menu: () => [{ label: 'Fetch' }] },
        }),
      ),
    );
  }
  const render = async (views?: PanelView[]) => {
    chosen = [];
    seen.length = 0;
    await ui.renderAsync(createElement(Panel, { views }));
  };

  const tabs = () => [...ui.host.querySelectorAll<HTMLElement>('[role="tab"]')].map((x) => x.dataset.value);
  const tab = (v: string) => ui.host.querySelector<HTMLElement>(`[role="tab"][data-value="${v}"]`)!;
  const parts = () => [...ui.host.querySelectorAll<HTMLElement>('[data-view-block]')];
  const order = () => parts().map((el) => el.dataset.viewBlock);
  const section = (v: string) => ui.host.querySelector<HTMLElement>(`section[data-view-block="${v}"]`)!;
  const rowLabels = (el: Element) =>
    [...el.querySelectorAll<HTMLElement>('button[aria-label]')]
      .filter((b) => !b.closest('[data-folded]'))
      .map((b) => b.getAttribute('aria-label'));
  const menuItem = (label: string) => useMenu.getState().menu?.entries.find((e): e is MenuItem => isItem(e) && e.label === label);
  const run = (label: string) =>
    act(async () => {
      const item = menuItem(label);
      expect(item, label).toBeTruthy();
      useMenu.setState({ menu: undefined });
      item!.run!();
    });
  const contextMenu = (el: Element) =>
    act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
  const stored = () => JSON.parse(storage.get(PANEL_VIEWS_KEY) ?? '{}') as Record<string, string[]>;
  const storedState = () =>
    JSON.parse(storage.get(PANEL_VIEW_STATE_KEY) ?? '{}') as Record<string, { sizes?: Record<string, number>; folded?: string[] }>;
  const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

  it('draws the tabs in the header, the tab shown’s actions before the panel’s, and its content alone', async () => {
    await render();
    const header = ui.host.querySelector('[data-panel-header]')!;
    expect(tabs()).toEqual(['changes', 'history', 'stashes']);
    expect(header.contains(tab('changes'))).toBe(true);
    expect(rowLabels(header.querySelector('.ui-panel-header-row')!)).toEqual(['changes action', 'Refresh', t('ui.more')]);
    expect(ui.host.querySelector('#git-panel-changes')!.getAttribute('role')).toBe('tabpanel');
    expect([...ui.host.querySelectorAll('[data-body]')].map((x) => x.getAttribute('data-body'))).toEqual(['changes']);
    // The "⋯": the view's menu, then the panel's.
    await act(async () => header.querySelector<HTMLElement>('[data-action-more]')!.click());
    expect((useMenu.getState().menu?.entries ?? []).map((e) => (isItem(e) ? e.label : e))).toEqual(['changes item', 'sep', 'Fetch']);
  });

  it('shows a tab in a section of its own below from its menu, then moves it up, down and back to the tabs', async () => {
    await render();
    await contextMenu(tab('history'));
    await run(t('ui.views.separate'));
    await flush();
    expect(order()).toEqual([TAB_AREA, 'history']);
    expect(stored()).toEqual({ git: [TAB_AREA, 'history'] });
    expect(tabs()).toEqual(['changes', 'stashes']);
    // Both show at once; the section's header has its name, count and actions.
    expect([...ui.host.querySelectorAll('[data-body]')].map((x) => x.getAttribute('data-body'))).toEqual(['changes', 'history']);
    const head = section('history').querySelector<HTMLElement>('.ui-panel-views-head')!;
    expect(head.querySelector('.ui-panel-views-toggle')!.textContent).toBe('History');
    expect(rowLabels(head)).toContain('history action');
    // The keyboard follows the view to its section.
    expect(document.activeElement).toBe(head.querySelector('.ui-panel-views-toggle'));
    // The tabs are the tab area's own now, so a section can stand above it;
    // the header's first row is still the tab shown's and the panel's.
    const header = ui.host.querySelector('[data-panel-header]')!;
    expect(header.contains(tab('changes'))).toBe(false);
    expect(parts()[0].contains(tab('changes'))).toBe(true);
    expect(rowLabels(header.querySelector('.ui-panel-header-row')!)).toEqual(['changes action', 'Refresh', t('ui.more')]);
    expect(section('history').querySelector('#git-panel-history')).toBeTruthy();

    // Its menu: the view's items, then Move Back to Tabs and Move Up.
    await act(async () => head.querySelector<HTMLElement>('[data-action-more]')!.click());
    expect((useMenu.getState().menu?.entries ?? []).map((e) => (isItem(e) ? e.label : e))).toEqual([
      'history item',
      'sep',
      t('ui.views.toTabs'),
      t('ui.views.moveUp'),
    ]);
    await run(t('ui.views.moveUp'));
    expect(order()).toEqual(['history', TAB_AREA]);
    await contextMenu(section('history').querySelector('.ui-panel-views-head')!);
    expect(menuItem(t('ui.views.moveUp'))).toBeUndefined();
    await run(t('ui.views.moveDown'));
    expect(order()).toEqual([TAB_AREA, 'history']);
    await contextMenu(section('history').querySelector('.ui-panel-views-head')!);
    await run(t('ui.views.toTabs'));
    await flush();
    expect(order()).toEqual([TAB_AREA]);
    expect(tabs()).toEqual(['changes', 'history', 'stashes']);
    // Back in the tabs it is the one shown, and has the keyboard.
    expect(chosen).toEqual(['history']);
    expect(tab('history').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('history'));
    expect(storage.get(PANEL_VIEWS_KEY)).toBeNull();
  });

  it('keeps one view in the tabs, saying why', async () => {
    storage.set(PANEL_VIEWS_KEY, JSON.stringify({ git: [TAB_AREA, 'history', 'stashes'] }));
    await render();
    await contextMenu(tab('changes'));
    const item = menuItem(t('ui.views.separate'))!;
    expect(item.disabled).toBe(true);
    expect(item.disabledReason).toEqual({ text: t('ui.views.lastTab') });
  });

  it('opens a tab’s menu from the keyboard', async () => {
    await render();
    await act(async () => void tab('changes').dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true })));
    expect(menuItem(t('ui.views.separate'))).toBeTruthy();
  });

  it('draws the arrangement kept, dropping views the panel does not have', async () => {
    storage.set(PANEL_VIEWS_KEY, JSON.stringify({ git: ['gone', 'stashes', TAB_AREA] }));
    await render();
    expect(order()).toEqual(['stashes', TAB_AREA]);
    expect(tabs()).toEqual(['changes', 'history']);
  });

  it('folds a section to its header, and keeps it folded', async () => {
    storage.set(PANEL_VIEWS_KEY, JSON.stringify({ git: [TAB_AREA, 'history'] }));
    await render();
    const toggle = () => section('history').querySelector<HTMLButtonElement>('.ui-panel-views-toggle')!;
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    await act(async () => toggle().click());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(section('history').hasAttribute('data-folded')).toBe(true);
    expect(section('history').querySelector('[data-body]')).toBeNull();
    expect(storedState().git.folded).toEqual(['history']);
    // Back in the tabs, its fold is forgotten.
    await contextMenu(section('history').querySelector('.ui-panel-views-head')!);
    await run(t('ui.views.toTabs'));
    expect(storage.get(PANEL_VIEW_STATE_KEY)).toBeNull();
  });

  describe('dragged', () => {
    const pointer = (type: string, target: EventTarget, x: number, y: number, pointerId = 1) =>
      act(
        async () =>
          void target.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId,
              clientX: x,
              clientY: y,
              screenX: x,
              screenY: y,
            }),
          ),
      );
    const frame = () => act(async () => new Promise<void>((r) => requestAnimationFrame(() => r())));
    const hint = () => document.querySelector<HTMLElement>('.ui-drop-hint');
    /** Lays the parts out from y = 100, each 200 high, the tabs' row (of
     * the header or the tab area) at 40 to 70. */
    const layOut = () => {
      parts().forEach((el, i) => boxes.set(el, { top: 100 + i * 200, height: 200 }));
      const row = ui.host.querySelector('[data-view-tabs]');
      if (row) boxes.set(row, { top: 40, height: 30 });
    };

    it('makes a tab a section where it is released, the target marked and the line saying so', async () => {
      await render();
      layOut();
      await pointer('pointerdown', tab('history'), 50, 50);
      // Under the threshold, nothing.
      await pointer('pointermove', window, 52, 52);
      expect(document.querySelector('.ui-panel-views-ghost')).toBeNull();
      await pointer('pointermove', window, 60, 260);
      expect(document.querySelector('.ui-panel-views-ghost')!.textContent).toBe('History');
      expect(parts()[0].dataset.viewDrop).toBe('below');
      expect(hint()!.hidden).toBe(false);
      expect(hint()!.textContent).toBe(t('ui.views.belowTabs'));
      await pointer('pointermove', window, 60, 120);
      await frame();
      expect(parts()[0].dataset.viewDrop).toBe('above');
      expect(hint()!.textContent).toBe(t('ui.views.aboveTabs'));
      // The release, and the click that follows it at once, which chooses
      // no tab.
      await act(async () => {
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: 60, clientY: 120 }));
        tab('stashes').click();
      });
      expect(chosen).toEqual([]);
      expect(document.querySelector('.ui-panel-views-ghost')).toBeNull();
      expect(hint()!.hidden).toBe(true);
      expect(order()).toEqual(['history', TAB_AREA]);
      expect(parts().some((el) => el.dataset.viewDrop)).toBe(false);
    });

    it('moves a section by its header, and puts it back on the row of tabs', async () => {
      storage.set(PANEL_VIEWS_KEY, JSON.stringify({ git: [TAB_AREA, 'history', 'stashes'] }));
      await render();
      layOut();
      const head = (v: string) => section(v).querySelector<HTMLElement>('.ui-panel-views-toggle')!;
      // Below itself or just above the next part changes nothing: no target.
      await pointer('pointerdown', head('history'), 50, 310);
      await pointer('pointermove', window, 50, 360);
      expect(parts()[1].dataset.viewDrop).toBeUndefined();
      expect(hint()?.hidden ?? true).toBe(true);
      // Above the next part is where it stands: no target either.
      await pointer('pointermove', window, 50, 590);
      await frame();
      expect(parts()[2].dataset.viewDrop).toBeUndefined();
      await pointer('pointermove', window, 50, 650);
      await frame();
      expect(parts()[2].dataset.viewDrop).toBe('below');
      expect(hint()!.textContent).toBe(t('ui.views.below', { name: 'Stashes' }));
      await pointer('pointerup', window, 50, 650);
      expect(order()).toEqual([TAB_AREA, 'stashes', 'history']);
      await flush();

      layOut();
      await pointer('pointerdown', head('stashes'), 50, 310);
      await pointer('pointermove', window, 50, 55);
      await frame();
      const row = ui.host.querySelector<HTMLElement>('[data-view-tabs]')!;
      expect(row.dataset.viewDrop).toBe('tabs');
      expect(hint()!.textContent).toBe(t('ui.views.dropToTabs'));
      await pointer('pointerup', window, 50, 55);
      expect(order()).toEqual([TAB_AREA, 'history']);
      expect(tabs()).toEqual(['changes', 'stashes']);
      expect(chosen).toEqual(['stashes']);
    });

    it('does nothing when Escape ends it', async () => {
      await render();
      layOut();
      await pointer('pointerdown', tab('history'), 50, 50);
      await pointer('pointermove', window, 60, 260);
      await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      expect(document.querySelector('.ui-panel-views-ghost')).toBeNull();
      await pointer('pointerup', window, 60, 260);
      expect(order()).toEqual([TAB_AREA]);
    });

    it('retires a drag when the order changes or its panel unmounts', async () => {
      const start = async () => {
        layOut();
        await pointer('pointerdown', tab('stashes'), 50, 50);
        await pointer('pointermove', window, 60, 260);
        await pointer('pointercancel', window, 60, 260, 2);
        expect(parts()[0].dataset.viewDrop).toBe('below');
      };
      await render();
      await start();
      const next = { git: ['history', TAB_AREA] };
      await act(async () => {
        storage.write(PANEL_VIEWS_KEY, next);
        window.dispatchEvent(new StorageEvent('storage'));
      });
      expect(order()).toEqual(next.git);
      expect(ui.host.querySelector('[data-view-drop]')).toBeNull();
      await pointer('pointerup', window, 60, 260);
      expect(stored()).toEqual(next);

      await start();
      await ui.renderAsync(null);
      expect(document.querySelector('.ui-panel-views-ghost')).toBeNull();
      expect(hint()!.hidden).toBe(true);
      await pointer('pointerup', window, 60, 260);
      expect(stored()).toEqual(next);
    });

    it('shares the height by the bar between two parts, and evenly on a double click', async () => {
      storage.set(PANEL_VIEWS_KEY, JSON.stringify({ git: [TAB_AREA, 'history'] }));
      await render();
      layOut();
      const sash = ui.host.querySelector<HTMLElement>('.ui-panel-views-sash')!;
      expect(parts().map((el) => el.style.flexGrow)).toEqual(['1', '1']);
      // A second pointer cannot move or commit the preview. Blur restores both shares.
      await pointer('pointerdown', sash, 50, 300);
      await pointer('pointermove', window, 50, 340, 2);
      expect(parts().map((el) => el.style.flexGrow)).toEqual(['1', '1']);
      await pointer('pointermove', window, 50, 350);
      await frame();
      await pointer('pointerup', window, 50, 350, 2);
      expect(parts().map((el) => el.style.flexGrow)).toEqual(['1.25', '0.75']);
      await act(async () => void window.dispatchEvent(new Event('blur')));
      await pointer('pointerup', window, 50, 350);
      expect(parts().map((el) => el.style.flexGrow)).toEqual(['1', '1']);
      expect(storage.get(PANEL_VIEW_STATE_KEY)).toBeNull();
      await pointer('pointerdown', sash, 50, 300);
      await pointer('pointermove', window, 50, 350);
      await pointer('pointerup', window, 50, 350);
      // 250 of 400 above the bar, 150 below.
      expect(storedState().git.sizes).toEqual({ [TAB_AREA]: 1.25, history: 0.75 });
      expect(parts().map((el) => el.style.flexGrow)).toEqual(['1.25', '0.75']);
      await act(async () => void sash.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
      expect(parts().map((el) => el.style.flexGrow)).toEqual(['1', '1']);
      expect(storage.get(PANEL_VIEW_STATE_KEY)).toBeNull();
    });
  });

  describe('keepMounted', () => {
    it('lazily retains visited tab views hidden/inert, toggles usePanelShown, isolates PanelActions, and still unmounts folded sections', async () => {
      const counts = new Map<string, { mounts: number; unmounts: number; shown: boolean }>();
      function TrackedBody({ name }: { name: string }) {
        const shown = usePanelShown();
        useEffect(() => {
          const entry = counts.get(name) ?? { mounts: 0, unmounts: 0, shown };
          entry.mounts++;
          counts.set(name, entry);
          return () => {
            entry.unmounts++;
          };
        }, [name]);
        useEffect(() => {
          const entry = counts.get(name);
          if (entry) entry.shown = shown;
        }, [name, shown]);
        usePanelHeader({
          actions: [{ id: `${name}.act`, label: `${name} action`, icon: Star, onPress: () => {} }],
        });
        return createElement(
          'div',
          { 'data-body': name, 'data-shown': String(shown) },
          createElement(PanelActions, null, createElement('button', { type: 'button', 'data-portal-action': name }, `${name} portal`)),
          `${name} content`,
        );
      }
      const views: PanelView[] = [
        { id: 'changes', label: 'Changes', render: () => createElement(TrackedBody, { name: 'changes' }) },
        { id: 'history', label: 'History', render: () => createElement(TrackedBody, { name: 'history' }) },
        { id: 'stashes', label: 'Stashes', render: () => createElement(TrackedBody, { name: 'stashes' }) },
      ];
      function KeptPanel({ parentShown = true }: { parentShown?: boolean }) {
        const [store] = useState(createPanelHeaderStore);
        const [slot, setSlot] = useState<HTMLElement | null>(null);
        const [tabVal, setTabVal] = useState('changes');
        return createElement(
          'div',
          null,
          createElement('div', { 'data-actions-slot': '', ref: setSlot }),
          createElement(Header, { store }),
          createElement(
            PanelShownContext.Provider,
            { value: parentShown },
            createElement(
              PanelHeaderSlot.Provider,
              { value: store },
              createElement(
                PanelActionsSlot.Provider,
                { value: slot },
                createElement(PanelViews, {
                  id: 'git',
                  idBase: 'git',
                  label: 'Git views',
                  views,
                  value: tabVal,
                  onChange: setTabVal,
                  keepMounted: true,
                }),
              ),
            ),
          ),
        );
      }

      await ui.renderAsync(createElement(KeptPanel));
      // Lazily mounts only the active tab initially.
      expect(counts.get('changes')).toEqual({ mounts: 1, unmounts: 0, shown: true });
      expect(counts.get('history')).toBeUndefined();
      expect(counts.get('stashes')).toBeUndefined();
      const changesBody = ui.host.querySelector('[data-body="changes"]')!;
      expect(ui.host.querySelector('[data-actions-slot] [data-portal-action="changes"]')).not.toBeNull();

      // Switching to history keeps changes mounted (hidden/inert, shown=false) and isolates PanelActions.
      await act(async () => tab('history').click());
      const changesPanel = ui.host.querySelector<HTMLElement>('#git-panel-changes')!;
      const historyPanel = ui.host.querySelector<HTMLElement>('#git-panel-history')!;
      expect(changesPanel.hidden).toBe(true);
      expect(changesPanel.hasAttribute('inert')).toBe(true);
      expect(changesPanel.getAttribute('aria-hidden')).toBe('true');
      expect(changesPanel.querySelector('[data-body="changes"]')).toBe(changesBody);
      expect(counts.get('changes')).toEqual({ mounts: 1, unmounts: 0, shown: false });
      expect(counts.get('history')).toEqual({ mounts: 1, unmounts: 0, shown: true });
      expect(historyPanel.hidden).toBe(false);
      expect(ui.host.querySelector('[data-actions-slot] [data-portal-action="changes"]')).toBeNull();
      expect(ui.host.querySelector('[data-actions-slot] [data-portal-action="history"]')).not.toBeNull();

      // Returning to changes preserves the exact DOM node and flips usePanelShown back to true.
      await act(async () => tab('changes').click());
      expect(ui.host.querySelector('[data-body="changes"]')).toBe(changesBody);
      expect(changesPanel.hidden).toBe(false);
      expect(historyPanel.hidden).toBe(true);
      expect(counts.get('changes')).toEqual({ mounts: 1, unmounts: 0, shown: true });
      expect(counts.get('history')).toEqual({ mounts: 1, unmounts: 0, shown: false });

      // When the parent panel itself is hidden, even the active tab sees usePanelShown() === false.
      await ui.renderAsync(createElement(KeptPanel, { parentShown: false }));
      expect(counts.get('changes')!.shown).toBe(false);
      await ui.renderAsync(createElement(KeptPanel, { parentShown: true }));
      expect(counts.get('changes')!.shown).toBe(true);

      // Separating and folding a section still unmounts the folded section body.
      await contextMenu(tab('history'));
      await run(t('ui.views.separate'));
      await flush();
      const toggle = section('history').querySelector<HTMLButtonElement>('.ui-panel-views-toggle')!;
      await act(async () => toggle.click());
      expect(section('history').querySelector('[data-body="history"]')).toBeNull();
    });
  });
});
