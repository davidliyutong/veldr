// @vitest-environment jsdom
//
// Panels of the right sidebar as panes: the pane draws the panel, a drop
// places it where a pane would go (a pane's middle splits it), Open in
// Pane splits it beside the focused pane, Move to Sidebar takes it back,
// and a panel shows where the user has it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Files } from 'lucide-react';

import { actions } from '../../actions';
import { panelScopeKey, SIDEBAR } from '../../state/panelInstance';
import { useStore } from '../../state/store';
import type { MachineState } from '../../lib/machine';
import * as L from '../../core/layout';
import { FakeHub, settle } from '../fakeTerms';
import { definePlugins, describeView, PANEL_VIEW } from '../../plugin-host/registry';
import { PluginPane } from '../../components/PluginPane';
import { droppedPanel, moveToSidebar, openPanelInPane, panelOfView, showPanel, startPanelDrag } from '../../workbench/panelPanes';
import { openPaneMenu, paneMenu } from '../../commands/menus';
import { PaneHeader } from '../../components/PaneHeader';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import { noteFocus, resetHistory } from '../../core/paneHistory';
import { recentDirectory } from '../../workbench/panelScope';
import type { PanelDef, PluginDef } from '../../plugin-host/api';
import type { DropTarget } from '../../workbench/paneDrag';
import { t } from '../../i18n';

const panel: PanelDef = {
  id: 'files',
  title: 'plugins.gui.title',
  icon: Files,
  component: () => createElement('div', { className: 'files-body' }, 'tree'),
};
const plugin: PluginDef = { id: 'files', title: 'plugins.gui.title', icon: Files, panels: [panel] };

let hub: FakeHub;
const layout = () => hub.model.layout('a')!;
const tab = (i = 0) => layout().workspaces[0].tabs[i];
const shape = (node: L.Node): unknown =>
  L.isSplit(node)
    ? [node.split, shape(node.children[0]), shape(node.children[1])]
    : L.isPluginLeaf(node)
      ? `${node.view.kind}:${String(node.view.panel)}`
      : L.paneKey(node);
const rect = new DOMRect(0, 0, 100, 100);

beforeEach(async () => {
  definePlugins([plugin]);
  hub = new FakeHub();
  hub.machine('a', [FakeHub.term('s1', { cwd: '/home/u' }), FakeHub.term('s2', { cwd: '/home/u/proj' })], {
    version: 2,
    workspaces: [
      {
        id: 'w1',
        name: '',
        cwd: '',
        tabs: [
          { root: { terminal: 's1' }, focused: 's1' },
          { root: { terminal: 's2' }, focused: 's2' },
        ],
        selected: 0,
      },
    ],
    selected: 0,
  });
  hub.install();
  const s = useStore.getState();
  s.setConnected(true);
  s.setMachines([{ id: 'a', label: 'a', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
  s.selectMachine('a');
  s.setPanel(undefined);
  hub.model.subscribe('a');
  await settle();
});

afterEach(() => {
  definePlugins([]);
});

describe('a panel as a pane', () => {
  const leaf = (): L.PluginLeaf => ({ view: { id: 'p1', plugin: 'files', kind: PANEL_VIEW, panel: 'files' } });

  it('draws the panel and is named after it', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root: Root = createRoot(host);
    const view = leaf().view;
    await act(async () => root.render(createElement(PluginPane, { m: 'a', pane: 'view:p1', view, focused: false })));
    expect(host.querySelector('.panel-pane .files-body')?.textContent).toBe('tree');
    expect(describeView('a', view).title).toBe(t('plugins.gui.title'));
    expect(panelOfView(view)).toBe(panel);
    // A panel this version does not have says so.
    await act(async () =>
      root.render(createElement(PluginPane, { m: 'a', pane: 'view:p1', view: { ...view, panel: 'gone' }, focused: false })),
    );
    expect(host.querySelector('.plugin-pane-off')?.textContent).toContain(t('plugins.viewUnknown'));
    act(() => root.unmount());
    host.remove();
  });

  it('is placed where it is dropped, a pane’s middle splitting it', () => {
    const at = (tg: DropTarget) => shape(L.selectedTab(droppedPanel(layout(), leaf(), tg))!.root);
    expect(at({ kind: 'pane', pane: 's1', zone: 'left', rect })).toEqual(['horizontal', 'panel:files', 's1']);
    expect(at({ kind: 'pane', pane: 's1', zone: 'bottom', rect })).toEqual(['vertical', 's1', 'panel:files']);
    expect(at({ kind: 'pane', pane: 's1', zone: 'center', rect })).toEqual(['horizontal', 's1', 'panel:files']);
    // Onto the other tab: beside its focused pane, which it shows.
    const onTab = droppedPanel(layout(), leaf(), { kind: 'tab', ws: 'w1', focused: 's2', rect });
    expect(shape(onTab.workspaces[0].tabs[1].root)).toEqual(['horizontal', 's2', 'panel:files']);
    expect(onTab.workspaces[0].selected).toBe(1);
    expect(onTab.workspaces[0].tabs[1].focused).toBe('view:p1');
    // The new-tab button: a tab of its own.
    const own = droppedPanel(layout(), leaf(), { kind: 'newTab', ws: 'w1', rect });
    expect(own.workspaces[0].tabs.map((x) => shape(x.root))).toEqual(['s1', 's2', 'panel:files']);
    // Its pane in the tab shown moves instead of a second one opening.
    const twice = droppedPanel(
      L.splitPane(layout(), 's1', 'horizontal', leaf()),
      leaf(),
      { kind: 'pane', pane: 's1', zone: 'top', rect },
      'view:p1',
    );
    expect(shape(twice.workspaces[0].tabs[0].root)).toEqual(['vertical', 'panel:files', 's1']);
    const replaced = L.setViewFields(twice, 'view:p1', { panel: 'other' });
    expect(droppedPanel(replaced, leaf(), { kind: 'newTab', ws: 'w1', rect }, 'view:p1')).toBe(replaced);
  });

  it('commits a panel drag only while both the source and the marked tab survive', () => {
    const target = document.createElement('div');
    target.className = 'tab';
    Object.assign(target.dataset, { m: 'a', ws: 'w1', tab: '1', tabPane: 's2' });
    const original = document.elementFromPoint;
    document.elementFromPoint = () => target;
    const pointer = (type: string) => window.dispatchEvent(new PointerEvent(type, { pointerId: 7, clientX: 20, screenX: 20 }));
    const begin = () => {
      startPanelDrag({ pointerId: 7, clientX: 0, clientY: 0, screenX: 0, screenY: 0 }, panel);
      pointer('pointermove');
      expect(document.querySelector('.drop-marker')?.hasAttribute('hidden')).toBe(false);
    };
    const s = useStore.getState();
    const scope = panelScopeKey(panel.id, SIDEBAR);
    s.setPanel(panel.id);
    try {
      for (const change of [
        () => definePlugins([plugin]),
        () => {
          s.setConnected(!s.connected);
          s.setConnected(s.connected);
        },
        () => s.setPanelScope(scope, { m: 'a', ws: 'w1' }),
        () => hub.model.mutate('a', (l) => L.closePane(l, 's2')),
      ]) {
        begin();
        change();
        const before = layout();
        pointer('pointerup');
        expect(layout()).toBe(before);
        expect(useStore.getState().panel).toBe(panel.id);
      }
      Object.assign(target.dataset, { tab: '0', tabPane: 's1' });
      begin();
      pointer('pointerup');
      expect(shape(tab().root)).toEqual(['horizontal', 's1', 'panel:files']);
      expect(useStore.getState().panel).toBeUndefined();
    } finally {
      pointer('pointercancel');
      s.setPanelScope(scope, s.panelScopes[scope]);
      document.elementFromPoint = original;
    }
  });

  it('opens in a pane beside the focused one, leaving the sidebar; Move to Sidebar takes it back', async () => {
    useStore.getState().setPanel('files');
    const open = vi.spyOn(actions, 'openView').mockResolvedValueOnce('');
    await openPanelInPane(panel);
    open.mockRestore();
    expect(useStore.getState().panel).toBe('files');
    await openPanelInPane(panel);
    expect(shape(tab().root)).toEqual(['horizontal', 's1', 'panel:files']);
    expect(useStore.getState().panel).toBeUndefined();
    // Again: the same pane.
    hub.model.mutate('a', (l) => L.focusPane(l, 's1'));
    await openPanelInPane(panel);
    expect(shape(tab().root)).toEqual(['horizontal', 's1', 'panel:files']);
    const key = tab().focused;
    expect(key).toMatch(/^view:/);
    // Shown where the user has it: its pane in the tab shown.
    hub.model.mutate('a', (l) => L.focusPane(l, 's1'));
    showPanel('files');
    expect(tab().focused).toBe(key);
    expect(useStore.getState().panel).toBeUndefined();
    // Its pane's menu takes it back to the sidebar.
    const labels = paneMenu('a', key).map((e) => (e === 'sep' ? e : e.label));
    expect(labels[0]).toBe(t('plugins.moveToSidebar'));
    const view = (L.findLeaf(layout(), key) as L.PluginLeaf).view;
    const close = vi.spyOn(actions, 'closePane').mockResolvedValueOnce(undefined);
    await moveToSidebar('a', key, view);
    close.mockRestore();
    expect(useStore.getState().panel).toBeUndefined();
    await moveToSidebar('a', key, view);
    await settle();
    expect(shape(tab().root)).toBe('s1');
    expect(useStore.getState().panel).toBe('files');
    // Without a pane in the tab shown, the sidebar shows it.
    useStore.getState().setPanel(undefined);
    showPanel('files');
    expect(useStore.getState().panel).toBe('files');
  });

  it('draws one header row: the panel’s and the pane’s actions, the pane’s menu opening under its “⋯”', async () => {
    await openPanelInPane(panel);
    const key = tab().focused;
    const view = (L.findLeaf(layout(), key) as L.PluginLeaf).view;
    const host = document.createElement('div');
    document.body.append(host);
    const root: Root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement(
            'div',
            { className: 'pane' },
            createElement(PaneHeader, { m: 'a', pane: key, leaf: { view }, ws: 'w1', focused: true, zoomed: false }),
            createElement(PluginPane, { m: 'a', pane: key, view, focused: true }),
          ),
        ),
      );
      const header = host.querySelector<HTMLElement>('.pane-header')!;
      const labels = [...header.querySelectorAll<HTMLButtonElement>('button')]
        .filter((b) => !b.closest('.ui-action-measure'))
        .map((b) => b.getAttribute('aria-label'));
      // The pane's splits and Maximize are items of the panel's own row,
      // before its fixed group; no toolbar of the pane's beside it.
      expect(labels).toEqual(
        expect.arrayContaining([t('command.pane.splitRight'), t('command.pane.splitDown'), t('command.pane.zoom'), t('ui.panel.moveBack')]),
      );
      expect(labels.indexOf(t('command.pane.splitRight'))).toBeLessThan(labels.indexOf(t('ui.panel.moveBack')));
      expect(header.querySelectorAll('.ui-action-bar')).toHaveLength(1);
      expect(header.querySelector('.pane-actions')).toBeNull();
      expect(host.querySelector('.panel-pane-head')).toBeNull();
      // pane.actions (the menu key on the header) opens its menu under the "⋯".
      const more = header.querySelector('[data-action-more]')!;
      vi.spyOn(more, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 0, 24, 24));
      act(() => openPaneMenu('a', key));
      expect(useMenu.getState().menu?.trigger).toBe(more);
      expect(useMenu.getState().menu?.entries.filter(isItem)[0].label).toBe(t('plugins.moveToSidebar'));
      act(() => closeMenu(false));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('follows the terminal focused last while a pane without a directory has the focus', async () => {
    resetHistory();
    expect(recentDirectory()).toBeUndefined();
    noteFocus({ m: 'a', pane: 's2' });
    noteFocus({ m: 'a', pane: 's1' });
    noteFocus({ m: 'b', pane: 'x' });
    expect(recentDirectory()).toBe('/home/u');
    noteFocus({ m: 'a', pane: 's2' });
    hub.model.mutate('a', (l) => droppedPanel(l, leaf(), { kind: 'newTab', ws: 'w1', rect }));
    noteFocus({ m: 'a', pane: 'view:p1' });
    expect(recentDirectory()).toBe('/home/u/proj');
    resetHistory();
  });
});
