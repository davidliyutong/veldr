// @vitest-environment jsdom
//
// A panel's header (ui/PanelHeader.tsx), the same wherever it is drawn:
// one line of the title and the actions in a fixed order (the panel's own,
// New, Select, More, Open in Pane or Move to Sidebar, Hide); a row of tabs
// with their text, a count, one shown, those that do not fit in a "⋯", the
// wheel and the arrows switching them; a row of the scope and a filter;
// rows 2 and 3 only when given, the tabs giving way to the selection bar.
// The right sidebar draws it from the panel's data (RightBar): its title
// dragged onto the panes, its declared actions, what its body puts in the
// slot or says with usePanelHeader, Open in Pane and Hide.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Files, Inbox, RefreshCw, Star } from 'lucide-react';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));
const openPanelInPane = vi.fn(async () => {});
const startPanelDrag = vi.fn();
vi.mock('../workbench/panelPanes', async (orig) => ({
  ...(await orig<typeof import('../workbench/panelPanes')>()),
  openPanelInPane: (...a: unknown[]) => openPanelInPane(...(a as [])),
  startPanelDrag: (...a: unknown[]) => startPanelDrag(...(a as [])),
}));

import { isItem, useMenu, type MenuItem } from '../contextMenu';
import { t } from '../i18n';
import { useStore } from '../state/store';
import { useSettings } from '../settings';
import { definePlugins } from '../plugins/registry';
import type { PluginDef } from '../plugins/api';
import { RightBar } from '../components/RightBar';
import {
  PanelActions,
  PanelHeader,
  usePanelHeader,
  useSelectionMode,
  type PanelHeaderProps,
  type PanelTab,
  type SelectionModeControl,
} from '../ui';
import { fakeSettingsApi } from './fakeSettings';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The mocked layout: the tab row's width, each tab's by its value. */
const layout = { bar: 1000, row: 1000, tab: {} as Record<string, number> };
let observers: ResizeObserverCallback[] = [];

function widthOf(el: Element): number {
  const h = el as HTMLElement;
  if (h.classList.contains('ui-action-bar')) return layout.bar;
  if (h.classList.contains('ui-panel-tabs')) return layout.row;
  if (h.classList.contains('ui-panel-tab')) return layout.tab[h.dataset.value!] ?? 50;
  if (h.closest('.ui-action-measure') && h.classList.contains('ui-icon-button')) return 24;
  if (h.classList.contains('ui-action-custom') || h.classList.contains('ui-action-end'))
    return h.childElementCount ? 24 * h.querySelectorAll('button').length : 0;
  return 0;
}

describe('PanelHeader', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    observers = [];
    layout.bar = 1000;
    layout.row = 1000;
    layout.tab = {};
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
      const w = widthOf(this);
      return { width: w, height: 24, top: 0, left: 0, right: w, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useMenu.setState({ menu: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const render = (el: ReactElement) => act(() => root.render(el));
  const resize = (o: Partial<typeof layout>) =>
    act(() => {
      Object.assign(layout, o);
      for (const cb of [...observers]) cb([], {} as ResizeObserver);
    });
  const rowButtons = () =>
    [...host.querySelectorAll<HTMLElement>('.ui-panel-header-row button')]
      .filter((b) => !b.closest('[data-folded]'))
      .map((b) => b.getAttribute('aria-label'));
  const menuLabels = () => (useMenu.getState().menu?.entries ?? []).map((e) => (isItem(e) ? e.label : e));

  /** A header with a selection mode of its own. */
  function WithMode(props: Omit<PanelHeaderProps, 'selection'> & { start?: boolean; out?: (m: SelectionModeControl) => void }) {
    const mode = useSelectionMode(props.start);
    props.out?.(mode);
    return createElement(PanelHeader, { ...props, selection: mode });
  }

  it('draws its line in the fixed order: own actions, New, Select, More, Open in Pane or Move to Sidebar, Hide', async () => {
    const calls: string[] = [];
    let mode: SelectionModeControl | undefined;
    await render(
      createElement(WithMode, {
        title: 'Explorer',
        actions: [{ id: 'refresh', label: 'Refresh', icon: RefreshCw, onPress: () => calls.push('refresh') }],
        onNew: () => calls.push('new'),
        newLabel: 'New File',
        menu: () => [{ label: 'Show Hidden Files', run: () => calls.push('hidden') }],
        onOpenInPane: () => calls.push('pane'),
        onHide: () => calls.push('hide'),
        out: (m) => (mode = m),
      }),
    );
    expect(host.querySelector('.ui-panel-header-title')!.textContent).toBe('Explorer');
    expect(rowButtons()).toEqual([
      'Refresh',
      'New File',
      t('ui.selection.select'),
      t('ui.more'),
      t('ui.panel.openInPane'),
      t('ui.panel.hide'),
    ]);
    // One size for "+" wherever it is: the kit's icon button, a toolbar's.
    const plus = host.querySelector<HTMLElement>('[aria-label="New File"]')!;
    expect(plus.className).toBe('ui-icon-button');
    expect(plus.dataset.size).toBe('md');
    await act(async () => plus.click());
    await act(async () => host.querySelector<HTMLElement>('[data-select-toggle]')!.click());
    expect(mode!.on).toBe(true);
    // More: the panel's blank-area menu.
    await act(async () => host.querySelector<HTMLElement>('[data-action-more]')!.click());
    expect(menuLabels()).toEqual(['Show Hidden Files']);
    await act(async () => host.querySelector<HTMLElement>(`[aria-label="${t('ui.panel.hide')}"]`)!.click());
    expect(calls).toEqual(['new', 'hide']);
    // Narrow: its own action folds into More, before the panel's menu; the
    // fixed group stays.
    await resize({ bar: 130 });
    expect(rowButtons()).toEqual(['New File', t('ui.selection.select'), t('ui.more'), t('ui.panel.openInPane'), t('ui.panel.hide')]);
    await act(async () => host.querySelector<HTMLElement>('[data-action-more]')!.click());
    expect(menuLabels()).toEqual(['Refresh', 'sep', 'Show Hidden Files']);
    // As a pane: Move to Sidebar and Close.
    await render(createElement(PanelHeader, { title: 'Explorer', onMoveBack: () => {}, onHide: () => {}, hideLabel: 'Close Pane' }));
    expect(rowButtons()).toEqual([t('ui.panel.moveBack'), 'Close Pane']);
  });

  it('drags by its title', async () => {
    const down = vi.fn();
    await render(createElement(PanelHeader, { title: 'Explorer', titleDrag: { hint: 'Drag me', onPointerDown: down } }));
    const title = host.querySelector<HTMLElement>('.ui-panel-header-title')!;
    expect(title.dataset.draggable).toBe('');
    act(() => void title.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })));
    expect(down).toHaveBeenCalledTimes(1);
  });

  const TABS: PanelTab[] = [
    { value: 'changes', label: 'Changes', icon: Files, badge: 3 },
    { value: 'history', label: 'History' },
    { value: 'stashes', label: 'Stashes', icon: Inbox },
    { value: 'remotes', label: 'Remotes', icon: Star, badge: 12 },
  ];

  /** A header with its tabs, the value kept here. */
  function Tabbed({ start = 'changes', onChange }: { start?: string; onChange?: (v: string) => void }) {
    const [value, setValue] = useState(start);
    return createElement(PanelHeader, {
      title: 'Source Control',
      tabs: {
        items: TABS,
        value,
        label: 'Views',
        idBase: 'git',
        onChange: (v) => {
          onChange?.(v);
          setValue(v);
        },
      },
    });
  }

  it('draws tabs with their text and counts, one shown, on a row of their own', async () => {
    await render(createElement(Tabbed));
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(host.querySelector('[role="tablist"]')!.getAttribute('aria-label')).toBe('Views');
    expect(tabs.map((x) => x.querySelector('.ui-panel-tab-label')!.textContent)).toEqual(['Changes', 'History', 'Stashes', 'Remotes']);
    expect(tabs.map((x) => x.querySelector('.ui-panel-tab-badge')?.textContent ?? null)).toEqual(['3', null, null, '12']);
    expect(tabs.map((x) => x.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false']);
    expect(tabs.map((x) => x.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(tabs[0].getAttribute('aria-controls')).toBe('git-panel-changes');
    expect(tabs[0].id).toBe('git-tab-changes');
    // Every tab has its text: none is an icon alone.
    for (const x of tabs) expect(x.querySelector('.ui-panel-tab-label')!.textContent).not.toBe('');
    await act(async () => tabs[2].click());
    expect(host.querySelector('[aria-selected="true"]')!.getAttribute('data-value')).toBe('stashes');
  });

  it('says more of a tab in its tooltip when it has a hint, and nothing when not', async () => {
    await render(
      createElement(PanelHeader, {
        title: 'AI Usage',
        tabs: {
          items: [
            { value: 'overview', label: 'Overview' },
            { value: 'claude', label: 'Claude', hint: 'Claude · 61% left' },
          ],
          value: 'overview',
          label: 'Services',
          onChange: () => {},
        },
      }),
    );
    const [overview, claude] = [...host.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tooltipText(claude)).toBe('Claude · 61% left');
    expect(tooltipText(overview)).toBeNull();
    // The tooltip leaves the tab its name.
    expect(claude.textContent).toBe('Claude');
  });

  it('switches tabs with the arrows, Home and End, and with the wheel over the row', async () => {
    const changes: string[] = [];
    await render(createElement(Tabbed, { onChange: (v) => changes.push(v) }));
    const tab = (v: string) => host.querySelector<HTMLElement>(`[data-value="${v}"]`)!;
    act(() => tab('changes').focus());
    const key = (k: string) =>
      act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
    await key('ArrowRight');
    expect(document.activeElement).toBe(tab('history'));
    expect(tab('history').getAttribute('aria-selected')).toBe('true');
    await key('End');
    expect(document.activeElement).toBe(tab('remotes'));
    await key('ArrowRight');
    expect(document.activeElement).toBe(tab('changes'));
    await key('ArrowLeft');
    expect(document.activeElement).toBe(tab('remotes'));
    await key('Home');
    expect(document.activeElement).toBe(tab('changes'));
    expect(changes).toEqual(['history', 'remotes', 'changes', 'remotes', 'changes']);
    // A notch of the wheel down is the next tab; at the end it stops.
    const row = host.querySelector<HTMLElement>('.ui-panel-tabs')!;
    const wheel = (deltaY: number) => {
      const ev = new WheelEvent('wheel', { deltaY, deltaMode: 1, bubbles: true, cancelable: true });
      act(() => void row.dispatchEvent(ev));
      return ev;
    };
    expect(wheel(1).defaultPrevented).toBe(true);
    expect(tab('history').getAttribute('aria-selected')).toBe('true');
    wheel(-1);
    wheel(-1);
    expect(tab('changes').getAttribute('aria-selected')).toBe('true');
  });

  it('puts the tabs that do not fit in a "⋯" at the row’s end, never the one shown', async () => {
    layout.tab = { changes: 80, history: 60, stashes: 70, remotes: 80 };
    const changes: string[] = [];
    await render(createElement(Tabbed, { onChange: (v) => changes.push(v) }));
    const folded = () => [...host.querySelectorAll<HTMLElement>('[role="tab"][data-folded]')].map((x) => x.dataset.value);
    expect(folded()).toEqual([]);
    expect(host.querySelector('[data-tabs-more]')).toBeNull();
    // 290 wide with the "⋯": the last two go.
    await resize({ row: 200 });
    expect(folded()).toEqual(['stashes', 'remotes']);
    const more = host.querySelector<HTMLElement>('[data-tabs-more]')!;
    expect(more.getAttribute('aria-label')).toBe(t('ui.panel.moreTabs'));
    await act(async () => more.click());
    expect(menuLabels()).toEqual(['Stashes', 'Remotes (12)']);
    await act(async () => (useMenu.getState().menu!.entries[1] as MenuItem).run!());
    expect(changes).toEqual(['remotes']);
    // The one shown stays; another goes in its place.
    expect(folded()).toEqual(['history', 'stashes']);
    await resize({ row: 1000 });
    expect(folded()).toEqual([]);
  });

  it('draws rows 2 and 3 only when given, the tabs giving way to the selection bar', async () => {
    await render(createElement(PanelHeader, { title: 'Ports' }));
    expect(host.querySelector('.ui-panel-tabs')).toBeNull();
    expect(host.querySelector('.ui-panel-header-tools')).toBeNull();
    const typed: string[] = [];
    const tabs = { items: TABS, value: 'changes', label: 'Views', onChange: () => {} };
    await render(
      createElement(WithMode, {
        title: 'Ports',
        tabs,
        scope: createElement('span', { 'data-scope': '' }, 'box'),
        filter: { value: '', label: 'Filter', onChange: (v) => typed.push(v) },
      }),
    );
    expect(host.querySelector('.ui-panel-tabs')).not.toBeNull();
    expect(host.querySelector('.ui-panel-header-tools [data-scope]')).not.toBeNull();
    const field = host.querySelector<HTMLInputElement>('.ui-panel-header-filter')!;
    expect(field.getAttribute('aria-label')).toBe('Filter');
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(field, 'ssh');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(typed).toEqual(['ssh']);
    // Selecting: the list's selection bar takes the tabs' row.
    await render(createElement(WithMode, { key: 'selecting', title: 'Ports', tabs, start: true }));
    expect(host.querySelector('.ui-panel-tabs')).toBeNull();
  });
});

describe('the right sidebar’s header', () => {
  let host: HTMLDivElement;
  let root: Root;

  const Declared = () => createElement('button', { type: 'button', 'aria-label': 'Declared' });
  function Body() {
    usePanelHeader({ onNew: () => useStore.setState({ toasts: [] }), newLabel: 'New Note' });
    return createElement(
      'div',
      { className: 'notes-body' },
      createElement(PanelActions, null, createElement('button', { type: 'button', 'aria-label': 'Slotted' })),
    );
  }
  const notes: PluginDef = {
    id: 'notes',
    title: 'plugins.gui.title',
    icon: Files,
    panels: [{ id: 'notes', title: 'plugins.gui.title', icon: Files, component: Body, actions: Declared }],
  };

  beforeEach(() => {
    fakeSettingsApi();
    useSettings.setState({ values: {} });
    definePlugins([notes]);
    useStore.getState().setViewOnly(false);
    useStore.getState().setPanel('notes');
    openPanelInPane.mockClear();
    startPanelDrag.mockClear();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    definePlugins([]);
    useStore.getState().setPanel(undefined);
  });

  const labels = () =>
    [...host.querySelectorAll<HTMLElement>('.panel-head .ui-panel-header-row button')].map((b) => b.getAttribute('aria-label'));

  it('draws the panel’s title, its actions, its body’s, Open in Pane and Hide, in one line', async () => {
    await act(async () => root.render(createElement(RightBar)));
    const head = host.querySelector<HTMLElement>('aside.panel .panel-head')!;
    expect(head.querySelector('.ui-panel-header-title')!.textContent).toBe(t('plugins.gui.title'));
    expect(labels()).toEqual(['Declared', 'Slotted', 'New Note', t('ui.panel.openInPane'), t('ui.panel.hide')]);
    // The body's slot content is in the header, not the body.
    expect(host.querySelector('.notes-body button')).toBeNull();
    // The title drags onto the panes.
    const title = head.querySelector<HTMLElement>('.ui-panel-header-title')!;
    act(() => void title.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })));
    expect(startPanelDrag).toHaveBeenCalledTimes(1);
    expect((startPanelDrag.mock.calls[0] as unknown[])[1]).toMatchObject({ id: 'notes' });
    await act(async () => head.querySelector<HTMLElement>(`[aria-label="${t('ui.panel.openInPane')}"]`)!.click());
    expect(openPanelInPane).toHaveBeenCalledTimes(1);
    await act(async () => head.querySelector<HTMLElement>(`[aria-label="${t('ui.panel.hide')}"]`)!.click());
    expect(useStore.getState().panel).toBeUndefined();
    expect(host.querySelector('aside.panel')).toBeNull();
  });

  it('neither opens in a pane nor drags while view only', async () => {
    useStore.getState().setViewOnly(true);
    await act(async () => root.render(createElement(RightBar)));
    expect(labels()).not.toContain(t('ui.panel.openInPane'));
    const title = host.querySelector<HTMLElement>('.panel-head .ui-panel-header-title')!;
    act(() => void title.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })));
    expect(startPanelDrag).not.toHaveBeenCalled();
    act(() => useStore.getState().setViewOnly(false));
  });
});
