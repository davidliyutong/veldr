// @vitest-environment jsdom

import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { withTestRoot } from '@test/teardown';
import { mockActionWidths } from '@test/panel';
import { Files, Inbox, RefreshCw, Star } from 'lucide-react';

const openPanelInPane = vi.fn(async () => {});
const startPanelDrag = vi.fn();
vi.mock('../../workbench/panelPanes', async (orig) => ({
  ...(await orig<typeof import('../../workbench/panelPanes')>()),
  openPanelInPane: (...a: unknown[]) => openPanelInPane(...(a as [])),
  startPanelDrag: (...a: unknown[]) => startPanelDrag(...(a as [])),
}));

import { isItem, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { useSettings } from '../../core/settings';
import { definePlugins } from '../../plugin-host/registry';
import type { PluginDef } from '../../plugin-host/api';
import { RightBar } from '../../components/RightBar';
import {
  PanelActions,
  PanelHeader,
  usePanelHeader,
  useSelectionMode,
  type PanelHeaderProps,
  type PanelTab,
  type SelectionModeControl,
} from '@workspace/ui';
import { fakeSettingsApi } from '../fakeSettings';
import { key, tooltipText, wheelEvent } from '@workspace/ui/testing';

describe('PanelHeader', () => {
  let resize: ReturnType<typeof mockActionWidths>;
  let rowWidth: number;
  const tabWidths: Record<string, number> = { changes: 80, history: 60, stashes: 70, remotes: 80 };
  beforeEach(() => {
    rowWidth = 1000;
    resize = mockActionWidths((el) => {
      if (el.classList.contains('ui-panel-tabs')) return rowWidth;
      if (el.classList.contains('ui-panel-tab')) return tabWidths[el.dataset.value!] ?? 50;
      if (el.closest('.ui-action-measure') && el.classList.contains('ui-icon-button')) return 24;
    });
  });
  afterEach(() => {
    useMenu.setState({ menu: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const ui = withTestRoot();
  const { render } = ui;
  const rowButtons = () =>
    [...ui.host.querySelectorAll<HTMLElement>('.ui-panel-header-row button')]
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
    expect(ui.host.querySelector('.ui-panel-header-title')!.textContent).toBe('Explorer');
    expect(rowButtons()).toEqual([
      'Refresh',
      'New File',
      t('ui.selection.select'),
      t('ui.more'),
      t('ui.panel.openInPane'),
      t('ui.panel.hide'),
    ]);
    // One size for "+" wherever it is: the kit's icon button, a toolbar's.
    const plus = ui.host.querySelector<HTMLElement>('[aria-label="New File"]')!;
    expect(plus.className).toBe('ui-icon-button');
    expect(plus.dataset.size).toBe('md');
    await act(async () => plus.click());
    await act(async () => ui.host.querySelector<HTMLElement>('[data-select-toggle]')!.click());
    expect(mode!.on).toBe(true);
    // More: the panel's blank-area menu.
    await act(async () => ui.host.querySelector<HTMLElement>('[data-action-more]')!.click());
    expect(menuLabels()).toEqual(['Show Hidden Files']);
    await act(async () => ui.host.querySelector<HTMLElement>(`[aria-label="${t('ui.panel.hide')}"]`)!.click());
    expect(calls).toEqual(['new', 'hide']);
    // Narrow: its own action folds into More, before the panel's menu; the
    // fixed group stays.
    await resize(130);
    expect(rowButtons()).toEqual(['New File', t('ui.selection.select'), t('ui.more'), t('ui.panel.openInPane'), t('ui.panel.hide')]);
    await act(async () => ui.host.querySelector<HTMLElement>('[data-action-more]')!.click());
    expect(menuLabels()).toEqual(['Refresh', 'sep', 'Show Hidden Files']);
    // As a pane: Move to Sidebar and Close.
    await render(createElement(PanelHeader, { title: 'Explorer', onMoveBack: () => {}, onHide: () => {}, hideLabel: 'Close Pane' }));
    expect(rowButtons()).toEqual([t('ui.panel.moveBack'), 'Close Pane']);
  });

  const TABS: PanelTab[] = [
    { value: 'changes', label: 'Changes', icon: Files, badge: 3 },
    { value: 'history', label: 'History', hint: 'History details' },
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
    await render(<Tabbed />);
    const tabs = [...ui.host.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(ui.host.querySelector('[role="tablist"]')!.getAttribute('aria-label')).toBe('Views');
    expect(tabs.map((x) => x.querySelector('.ui-panel-tab-label')!.textContent)).toEqual(['Changes', 'History', 'Stashes', 'Remotes']);
    expect(tabs.map((x) => x.querySelector('.ui-panel-tab-badge')?.textContent ?? null)).toEqual(['3', null, null, '12']);
    expect(tabs.map((x) => x.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false']);
    expect(tabs.map((x) => x.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(tabs[0].getAttribute('aria-controls')).toBe('git-panel-changes');
    expect(tabs[0].id).toBe('git-tab-changes');
    expect(tooltipText(tabs[1])).toBe('History details');
    expect(tooltipText(tabs[0])).toBeNull();
    expect(tabs[1].textContent).toBe('History');
    await act(async () => tabs[2].click());
    expect(ui.host.querySelector('[aria-selected="true"]')!.getAttribute('data-value')).toBe('stashes');
  });

  it('switches tabs with the arrows, Home and End, and with the wheel over the row', async () => {
    const changes: string[] = [];
    await render(<Tabbed onChange={(v) => changes.push(v)} />);
    const tab = (v: string) => ui.host.querySelector<HTMLElement>(`[data-value="${v}"]`)!;
    act(() => tab('changes').focus());
    key('ArrowRight');
    expect(document.activeElement).toBe(tab('history'));
    expect(tab('history').getAttribute('aria-selected')).toBe('true');
    key('End');
    expect(document.activeElement).toBe(tab('remotes'));
    key('ArrowRight');
    expect(document.activeElement).toBe(tab('changes'));
    key('ArrowLeft');
    expect(document.activeElement).toBe(tab('remotes'));
    key('Home');
    expect(document.activeElement).toBe(tab('changes'));
    expect(changes).toEqual(['history', 'remotes', 'changes', 'remotes', 'changes']);
    // A notch of the wheel down is the next tab; at the end it stops.
    const row = ui.host.querySelector<HTMLElement>('.ui-panel-tabs')!;
    const wheel = (deltaY: number) => wheelEvent(row, deltaY, { deltaMode: 1 });
    expect(wheel(1).defaultPrevented).toBe(true);
    expect(tab('history').getAttribute('aria-selected')).toBe('true');
    wheel(-1);
    wheel(-1);
    expect(tab('changes').getAttribute('aria-selected')).toBe('true');
  });

  it('puts the tabs that do not fit in a "⋯" at the row’s end, never the one shown', async () => {
    const changes: string[] = [];
    await render(<Tabbed onChange={(v) => changes.push(v)} />);
    const folded = () => [...ui.host.querySelectorAll<HTMLElement>('[role="tab"][data-folded]')].map((x) => x.dataset.value);
    expect(folded()).toEqual([]);
    expect(ui.host.querySelector('[data-tabs-more]')).toBeNull();
    // 290 wide with the "⋯": the last two go.
    rowWidth = 200;
    await resize();
    expect(folded()).toEqual(['stashes', 'remotes']);
    const more = ui.host.querySelector<HTMLElement>('[data-tabs-more]')!;
    expect(more.getAttribute('aria-label')).toBe(t('ui.panel.moreTabs'));
    await act(async () => more.click());
    expect(menuLabels()).toEqual(['Stashes', 'Remotes (12)']);
    await act(async () => (useMenu.getState().menu!.entries[1] as MenuItem).run!());
    expect(changes).toEqual(['remotes']);
    // The one shown stays; another goes in its place.
    expect(folded()).toEqual(['history', 'stashes']);
    rowWidth = 1000;
    await resize();
    expect(folded()).toEqual([]);
  });

  it('draws rows 2 and 3 only when given, the tabs giving way to the selection bar', async () => {
    await render(createElement(PanelHeader, { title: 'Ports' }));
    expect(ui.host.querySelector('.ui-panel-tabs')).toBeNull();
    expect(ui.host.querySelector('.ui-panel-header-tools')).toBeNull();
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
    expect(ui.host.querySelector('.ui-panel-tabs')).not.toBeNull();
    expect(ui.host.querySelector('.ui-panel-header-tools [data-scope]')).not.toBeNull();
    const field = ui.host.querySelector<HTMLInputElement>('.ui-panel-header-filter')!;
    expect(field.getAttribute('aria-label')).toBe('Filter');
    await fillInput(field, 'ssh');
    expect(typed).toEqual(['ssh']);
    // Selecting: the list's selection bar takes the tabs' row.
    await render(createElement(WithMode, { key: 'selecting', title: 'Ports', tabs, start: true }));
    expect(ui.host.querySelector('.ui-panel-tabs')).toBeNull();
  });
});

describe('the right sidebar’s header', () => {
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
    useStore.getState().setPanel('notes');
    openPanelInPane.mockClear();
    startPanelDrag.mockClear();
  });
  afterEach(() => {
    definePlugins([]);
    useStore.getState().setPanel(undefined);
  });
  const ui = withTestRoot();
  const labels = () =>
    [...ui.host.querySelectorAll<HTMLElement>('.panel-head .ui-panel-header-row button')].map((b) => b.getAttribute('aria-label'));

  it('draws the panel’s title, its actions, its body’s, Open in Pane and Hide, in one line', async () => {
    await ui.render(<RightBar />);
    const head = ui.host.querySelector<HTMLElement>('aside.panel .panel-head')!;
    const title = head.querySelector<HTMLElement>('.ui-panel-header-title')!;
    expect(title.textContent).toBe(t('plugins.gui.title'));
    expect(labels()).toEqual(['Declared', 'Slotted', 'New Note', t('ui.panel.openInPane'), t('ui.panel.hide')]);
    // The body's slot content is in the header, not the body.
    expect(ui.host.querySelector('.notes-body button')).toBeNull();
    // The title drags onto the panes.
    expect(title.dataset.draggable).toBe('');
    act(() => void title.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })));
    expect(startPanelDrag).toHaveBeenCalledTimes(1);
    expect((startPanelDrag.mock.calls[0] as unknown[])[1]).toMatchObject({ id: 'notes' });
    await act(async () => head.querySelector<HTMLElement>(`[aria-label="${t('ui.panel.openInPane')}"]`)!.click());
    expect(openPanelInPane).toHaveBeenCalledTimes(1);
    await act(async () => head.querySelector<HTMLElement>(`[aria-label="${t('ui.panel.hide')}"]`)!.click());
    expect(useStore.getState().panel).toBeUndefined();
    expect(ui.host.querySelector('aside.panel')).toBeNull();
  });
});
