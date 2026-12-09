// @vitest-environment jsdom
//
// The plugin framework: plugins on and off by their setting, the right
// sidebar's rail and panels, commands that plugins run, their panes, their
// messages from the hub and their kinds of tab in the new-tab menu.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Files, GitBranch } from 'lucide-react';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { moveRailId, orderRailItems, useStore } from '../state/store';
import { useSettings } from '../settings';
import { resetAccessForTests, useAccess, type CallerCapabilities } from '../access';
import {
  activePanels,
  activePlugins,
  definePlugins,
  describeView,
  newTabGroups,
  pluginCommand,
  pluginMessage,
  pluginOn,
  pluginSwitch,
} from '../plugins/registry';
import { lazyPlugin } from '../plugins/lazy';
import { RightBar } from '../components/RightBar';
import { PluginPane } from '../components/PluginPane';
import { commandEnabled, runCommand } from '../keymap';
import '../commands';
import { newTabMenu } from '../menus';
import { fakeSettingsApi } from './fakeSettings';
import { NewTabGroup, type NewTabItem, type PluginDef } from '../plugins/api';
import { FILES_PLUGIN, SCRATCH_KIND } from '../plugins/files/view';
import { WHITEBOARD_PLUGIN } from '../plugins/whiteboard/view';
import { appPlugins } from '../plugins';
import { withPlugins } from './fixtures';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const run = vi.fn();
const messages: unknown[] = [];
const files: PluginDef = {
  id: 'files',
  title: 'plugins.gui.title',
  icon: Files,
  panels: [
    { id: 'files', title: 'plugins.gui.title', icon: Files, component: () => createElement('div', { className: 'files-body' }, 'tree') },
  ],
  paneViews: {
    editor: {
      icon: Files,
      title: (_m, v) => `edit ${String(v.path)}`,
      path: (_m, v) => String(v.path),
      component: () => createElement('div', { className: 'editor' }),
    },
  },
  commands: { 'test.run': { enabled: () => true, run } },
  onMessage: (_m, data) => messages.push(data),
};
const git: PluginDef = {
  id: 'git',
  title: 'plugins.transfers.title',
  icon: GitBranch,
  panels: [
    { id: 'git', title: 'plugins.transfers.title', icon: GitBranch, component: () => createElement('div', { className: 'git-body' }) },
  ],
};

const setValue = (key: string, value: boolean) =>
  useSettings.setState((s) => ({ values: { ...s.values, [key]: { value, source: 'global' } } }));

describe('plugins', () => {
  let host: HTMLDivElement;
  let root: Root;
  withPlugins([files, git]);

  beforeEach(() => {
    fakeSettingsApi();
    useSettings.setState({ values: {} });
    useStore.getState().setPanel(undefined);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    run.mockClear();
    messages.length = 0;
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  // A viewer's plugins of operations it may not use are off as if switched
  // off, and come back when its level rises.
  it('are off for a viewer whose level does not reach their operation', () => {
    const caps = (level: 'view' | 'operate'): CallerCapabilities => ({
      rev: 1,
      user: 'bob',
      client: 'remote',
      deviceClass: 'desktop',
      level,
      canAdmin: false,
      operations: {},
      viewOperations: ['hub', 'attention', 'chat', 'terminal'],
      machines: {},
      workspaces: {},
      plugins: { files: { level, tags: [], canView: true, canOperate: level === 'operate', canAdmin: false, operation: 'files' } },
    });
    try {
      useAccess.setState({ loaded: true, rev: 1, capabilities: caps('view') });
      expect(activePlugins().map((p) => p.id)).toEqual(['git']);
      useAccess.setState({ loaded: true, rev: 2, capabilities: caps('operate') });
      expect(activePlugins().map((p) => p.id)).toEqual(['files', 'git']);
    } finally {
      resetAccessForTests();
    }
  });

  it('are on unless their setting is false; the built-in ones are listed', () => {
    expect(appPlugins.map((p) => p.id)).toEqual([
      'transfers',
      'pdf',
      'gui',
      'vscode',
      'browser',
      'files',
      'search',
      'git',
      'monitor',
      'usage',
      'vault',
      'agents',
      'chat',
      'history',
      'ai',
      'whiteboard',
      'databases',
      'collab',
    ]);
    expect(pluginOn(git)).toBe(true);
    setValue('plugins.git.enabled', false);
    expect(pluginOn(git)).toBe(false);
    expect(activePanels().map((p) => p.id)).toEqual(['files']);
    // A plugin with a setting of its own, and one that is always on.
    const gui = appPlugins.find((p) => p.id === 'gui')!;
    setValue('gui.enabled', false);
    expect(pluginOn(gui)).toBe(false);
    expect(pluginSwitch(gui)).toBe(false);
    // Its setting is per machine: on while any machine has it on, the
    // switch (every machine without its own) staying off.
    useSettings.setState((s) => ({
      values: { ...s.values, 'gui.enabled': { value: false, source: 'global', machines: { gpu: true } } },
    }));
    expect(pluginOn(gui)).toBe(true);
    expect(pluginSwitch(gui)).toBe(false);
    expect(pluginOn(appPlugins.find((p) => p.id === 'transfers')!)).toBe(true);
    expect(() => definePlugins([files, files])).toThrow();
  });

  it('shows a rail button per panel, and a panel when one is pressed', async () => {
    await act(async () => root.render(createElement(RightBar)));
    const rail = () => [...host.querySelectorAll<HTMLButtonElement>('.rail-button')];
    expect(rail().map((b) => b.dataset.panel)).toEqual(['files', 'git']);
    expect(host.querySelector('.panel')).toBeNull();
    await act(async () => rail()[1].click());
    expect(useStore.getState().panel).toBe('git');
    expect(host.querySelector('.git-body')).not.toBeNull();
    await act(async () => rail()[1].click());
    expect(useStore.getState().panel).toBeUndefined();
    // Toggle Right Sidebar brings the last panel back, and hides it.
    expect(commandEnabled('view.togglePanel')).toBe(true);
    await act(async () => runCommand('view.togglePanel'));
    expect(useStore.getState().panel).toBe('git');
    await act(async () => runCommand('view.togglePanel'));
    expect(useStore.getState().panel).toBeUndefined();
    // A plugin turned off loses its panel.
    await act(async () => setValue('plugins.files.enabled', false));
    expect(rail().map((b) => b.dataset.panel)).toEqual(['git']);
  });

  it('runs the commands plugins add, and hands them their messages', () => {
    expect(pluginCommand('test.run')).toBeDefined();
    runCommand('test.run');
    expect(run).toHaveBeenCalledTimes(1);
    pluginMessage('files', 'm', { n: 1 });
    pluginMessage('nope', 'm', { n: 2 });
    expect(messages).toEqual([{ n: 1 }]);
    setValue('plugins.files.enabled', false);
    expect(pluginCommand('test.run')).toBeUndefined();
    pluginMessage('files', 'm', { n: 3 });
    expect(messages).toEqual([{ n: 1 }]);
  });

  it('draws a plugin pane by its kind, and says so while the plugin is off', async () => {
    const view = { id: 'v1', plugin: 'files', kind: 'editor', path: '/p/a.go' };
    expect(describeView('m', view)).toMatchObject({ title: 'edit /p/a.go', path: '/p/a.go' });
    await act(async () => root.render(createElement(PluginPane, { m: 'm', pane: 'view:v1', view, focused: false })));
    expect(host.querySelector('.editor')).not.toBeNull();
    await act(async () => setValue('plugins.files.enabled', false));
    expect(host.querySelector('.editor')).toBeNull();
    expect(host.textContent).toContain('Program Windows');
    expect(host.querySelector('.plugin-pane-off button')?.textContent).toContain('Turn On');
    await act(async () =>
      root.render(createElement(PluginPane, { m: 'm', pane: 'view:v2', view: { ...view, plugin: 'gone' }, focused: false })),
    );
    expect(host.textContent).toContain('gone');
    expect(host.querySelector('.plugin-pane-off button')).toBeNull();
  });

  it('customizes right sidebar rail order and icon visibility independently of disabling plugins', async () => {
    useStore.setState({ railOrder: [], hiddenRailPanels: [], panel: undefined });
    await act(async () => root.render(createElement(RightBar)));
    const rail = () => [...host.querySelectorAll<HTMLButtonElement>('.rail-button')];
    expect(rail().map((b) => b.dataset.panel)).toEqual(['files', 'git']);

    // Reorder via railOrder preference.
    await act(async () => useStore.getState().setRailOrder(['git', 'files']));
    expect(rail().map((b) => b.dataset.panel)).toEqual(['git', 'files']);

    // Hiding a rail icon removes its button without disabling its plugin or commands.
    await act(async () => useStore.getState().setRailPanelVisible('files', false));
    expect(rail().map((b) => b.dataset.panel)).toEqual(['git']);
    expect(pluginCommand('test.run')).toBeDefined();
    // Opening a hidden panel programmatically still shows its panel body.
    await act(async () => useStore.getState().setPanel('files'));
    expect(host.querySelector('.files-body')).not.toBeNull();

    // Hiding all icons still keeps the rail reachable for right-click customization.
    await act(async () => useStore.getState().setRailPanelVisible('git', false));
    expect(rail()).toHaveLength(0);
    expect(host.querySelector('.panel-rail')).not.toBeNull();
    expect(host.querySelector('.rail-customize')).toBeNull();

    // Resetting restores visibility and default order.
    await act(async () => {
      useStore.getState().showAllRailPanels();
      useStore.getState().resetRailOrder();
    });
    expect(rail().map((b) => b.dataset.panel)).toEqual(['files', 'git']);
  });

  it('activates an unfocused PluginPane on pointer or focus interaction in split mode', async () => {
    const view = { id: 'v1', plugin: 'files', kind: 'editor', path: '/p/a.go' };
    const onActivate = vi.fn();
    await act(async () =>
      root.render(createElement(PluginPane, { m: 'm', pane: 'view:v1', view, focused: false, shown: true, onActivate })),
    );
    const paneEl = host.querySelector<HTMLElement>('.plugin-pane')!;
    await act(async () => {
      paneEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onActivate).toHaveBeenCalledTimes(1);

    // Focusing an already-focused pane does not re-trigger onActivate.
    onActivate.mockClear();
    await act(async () =>
      root.render(createElement(PluginPane, { m: 'm', pane: 'view:v1', view, focused: true, shown: true, onActivate })),
    );
    await act(async () => {
      paneEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('moveRailId and orderRailItems reorder visible panels while preserving hidden panels in place', () => {
    const items = [{ id: 'files' }, { id: 'search' }, { id: 'git' }, { id: 'vault' }];
    expect(orderRailItems(items, ['git', 'files']).map((x) => x.id)).toEqual(['git', 'files', 'search', 'vault']);

    // search is hidden; visible = [files, git, vault]. Moving files past vault keeps search at index 1.
    expect(moveRailId(['files', 'search', 'git', 'vault'], ['files', 'git', 'vault'], 'files', 3)).toEqual([
      'git',
      'search',
      'vault',
      'files',
    ]);
    // Moving vault before files keeps search in place.
    expect(moveRailId(['files', 'search', 'git', 'vault'], ['files', 'git', 'vault'], 'vault', 0)).toEqual([
      'vault',
      'search',
      'files',
      'git',
    ]);
    // Adjacent no-op slots and unknown ids return unchanged order.
    expect(moveRailId(['files', 'git'], ['files', 'git'], 'files', 0)).toEqual(['files', 'git']);
    expect(moveRailId(['files', 'git'], ['files', 'git'], 'files', 1)).toEqual(['files', 'git']);
    expect(moveRailId(['files', 'git'], ['files', 'git'], 'missing', 0)).toEqual(['files', 'git']);
  });

  it('view.togglePanel respects railOrder and skips hiddenRailPanels (falling back if all are hidden)', () => {
    useStore.setState({ railOrder: ['git', 'files'], hiddenRailPanels: [], panel: undefined, lastPanel: undefined });
    runCommand('view.togglePanel');
    expect(useStore.getState().panel).toBe('git');
    runCommand('view.togglePanel');
    expect(useStore.getState().panel).toBeUndefined();

    // When the first ordered panel (git) is hidden and lastPanel was git, togglePanel opens visible files.
    useStore.setState({ hiddenRailPanels: ['git'], panel: undefined, lastPanel: 'git' });
    runCommand('view.togglePanel');
    expect(useStore.getState().panel).toBe('files');
    runCommand('view.togglePanel');
    expect(useStore.getState().panel).toBeUndefined();

    // When every panel icon is hidden, togglePanel falls back to ordered active panels.
    useStore.setState({ hiddenRailPanels: ['git', 'files'], panel: undefined, lastPanel: undefined });
    runCommand('view.togglePanel');
    expect(useStore.getState().panel).toBe('git');
    useStore.setState({ railOrder: [], hiddenRailPanels: [], panel: undefined, lastPanel: undefined });
  });

  it('view.panel.next and previous step through the rail’s tools in its order, around the ends; a hidden sidebar opens first', () => {
    useStore.setState({ railOrder: ['git', 'files'], hiddenRailPanels: [], panel: undefined, lastPanel: 'files' });
    runCommand('view.panel.next');
    expect(useStore.getState().panel).toBe('files');
    const order = orderRailItems(activePanels(), ['git', 'files']).map((p) => p.id);
    const at = (id: string) => order.indexOf(id);
    runCommand('view.panel.next');
    expect(useStore.getState().panel).toBe(order[(at('files') + 1) % order.length]);
    runCommand('view.panel.previous');
    expect(useStore.getState().panel).toBe('files');
    useStore.setState({ panel: order[0] });
    runCommand('view.panel.previous');
    expect(useStore.getState().panel).toBe(order[order.length - 1]);
    useStore.setState({ railOrder: [], hiddenRailPanels: [], panel: undefined, lastPanel: undefined });
  });

  it('catches lazy plugin chunk-load rejections cleanly and toasts on user-triggered actions', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    useStore.setState({ toasts: [] });
    const failing = lazyPlugin(
      {
        id: 'broken',
        title: 'plugins.gui.title',
        icon: Files,
        commands: { 'broken.run': {} },
        newTabItems: [{ id: 'broken.tab', title: 'plugins.gui.title', icon: Files }],
        receivesMessages: true,
        paneViews: { view: { icon: Files, title: () => 'Broken' } },
      },
      () => Promise.reject(new Error('chunk fetch failed')),
    );
    definePlugins([failing]);

    // User-triggered command failure catches and shows an error toast.
    failing.commands!['broken.run'].run();
    await new Promise((r) => setTimeout(r, 0));
    expect(useStore.getState().toasts.at(-1)?.kind).toBe('error');
    expect(useStore.getState().toasts.at(-1)?.msg).toContain('chunk fetch failed');

    // User-triggered new-tab item failure also catches and toasts.
    useStore.setState({ toasts: [] });
    failing.newTabItems!('local')[0].run('local', 'ws1');
    await new Promise((r) => setTimeout(r, 0));
    expect(useStore.getState().toasts.at(-1)?.kind).toBe('error');

    // Background message / menu preloads catch without toasting or unhandled rejections.
    useStore.setState({ toasts: [] });
    failing.onMessage!('local', { ping: 1 });
    failing.paneViews!.view.menu!('local', { id: 'v1', plugin: 'broken', kind: 'view' });
    await new Promise((r) => setTimeout(r, 0));
    expect(useStore.getState().toasts).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
  });

  it('puts new-tab items in a group per plugin, and the items naming a group of every plugin in one, where the first is', () => {
    const item = (id: string, group?: NewTabGroup): NewTabItem => ({
      id,
      title: 'plugins.gui.title',
      icon: Files,
      ...(group ? { group } : {}),
      run() {},
    });
    const plugin = (id: string, items: NewTabItem[], enableSetting?: string): PluginDef => ({
      id,
      title: 'plugins.gui.title',
      icon: Files,
      ...(enableSetting ? { enableSetting } : {}),
      newTabItems: () => items,
    });
    // Not loaded yet: its stub's item names the group.
    const later = lazyPlugin(
      {
        id: 'later',
        title: 'plugins.gui.title',
        icon: Files,
        newTabItems: [{ id: 'later.note', title: 'plugins.gui.title', icon: Files, group: NewTabGroup.Notes }],
      },
      () => new Promise<PluginDef>(() => {}),
    );
    definePlugins([
      plugin('a', [item('a1'), item('a2')]),
      plugin('b', [item('b1', NewTabGroup.Notes)], 'b.enabled'),
      plugin('c', [item('c1')]),
      later,
      plugin('d', [item('d1', NewTabGroup.Notes), item('d2')]),
    ]);
    const ids = () => newTabGroups('m').map((g) => g.map((i) => i.id));
    expect(ids()).toEqual([['a1', 'a2'], ['b1', 'later.note', 'd1'], ['c1'], ['d2']]);
    // The menu: Terminal, then a separator before each group.
    useStore.setState({ viewOnly: false });
    expect(newTabMenu('m', 'ws').map((e) => (e === 'sep' ? '|' : 'item'))).toEqual([
      'item',
      '|',
      'item',
      'item',
      '|',
      'item',
      'item',
      'item',
      '|',
      'item',
      '|',
      'item',
    ]);
    // A plugin off: the group stands where the first that is on puts it.
    setValue('b.enabled', false);
    expect(ids()).toEqual([['a1', 'a2'], ['c1'], ['later.note', 'd1'], ['d2']]);
  });

  it('shows the scratchpad and the whiteboard together in the new-tab menu, before and after their plugins load', async () => {
    definePlugins([...appPlugins]);
    const group = () =>
      newTabGroups('local')
        .find((g) => g.some((i) => i.id === SCRATCH_KIND))
        ?.map((i) => i.id);
    expect(group()).toEqual([SCRATCH_KIND, WHITEBOARD_PLUGIN]);
    const [{ filesPlugin }, { whiteboardPlugin }] = await Promise.all([import('../plugins/files'), import('../plugins/whiteboard')]);
    definePlugins(appPlugins.map((p) => (p.id === FILES_PLUGIN ? filesPlugin : p.id === WHITEBOARD_PLUGIN ? whiteboardPlugin : p)));
    expect(group()).toEqual([SCRATCH_KIND, WHITEBOARD_PLUGIN]);
  });
});
