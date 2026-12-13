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
import { setTermModel, terms } from '../state/terms';
import { useSettings } from '../settings';
import { resetAccessForTests, useAccess, type CallerCapabilities } from '../access';
import {
  activePanels,
  activePlugins,
  adaptLegacyLeaf,
  definePlugins,
  describeView,
  ensurePluginLoaded,
  isCommandCapturedInEditor,
  isDetachedCommandAllowed,
  isSettingHiddenByPlugin,
  newTabGroups,
  onViewChange,
  onViewStatus,
  onWorkspaceIndicatorChange,
  openPanesForPlugin,
  pluginCommand,
  pluginHasSettingsPage,
  pluginHubEvent,
  pluginMenuEntries,
  pluginMessage,
  pluginOn,
  pluginSettingsKeywords,
  pluginSwitch,
  resolvePluginSettingsAlias,
  runBeforeDock,
  tryOpenWebLink,
  useActivePlugins,
  useWorkspaceDialogSections,
  useWorkspaceIndicators,
} from '../plugins/registry';
import {
  activateByEvent,
  FAULT_THRESHOLD,
  FileDecorationsService,
  FileExplorerService,
  FileOpenerService,
  FileWatchService,
  isPluginSuspended,
  pluginHost,
  QuickDiffService,
  resetPluginHost,
  resolveService,
  serviceRegistry,
} from '../plugins/platform';
import { filesPlugin } from '../plugins/files';
import { FakeHub, settle } from './fakeTerms';
import { lazyPlugin } from '../plugins/lazy';
import { RightBar } from '../components/RightBar';
import { PluginPane, TabIndicatorMark, ViewTitle } from '../components/PluginPane';
import { terminalHeaderItems } from '../components/PaneHeader';
import { ActionBar, fitActions, PINNED } from '../ui';
import { SettingsPage } from '../components/SettingsPage';
import { pluginSettingsPage, resolveSettingsPage, settingsPages } from '../components/settings/pages';
import { shownInRows } from '../components/settings/helpers';
import { searchPages } from '../components/settings/SettingsSearch';
import { commandEnabled, runCommand } from '../commands/keymap';
import '../commands/commands';
import { newTabMenu } from '../commands/menus';
import { fakeSettingsApi } from './fakeSettings';
import { isStatusWidget, NewTabGroup, type NewTabItem, type PluginDef } from '../plugins/api';
import { FILES_PLUGIN, SCRATCH_KIND, SCRATCH_STORAGE } from '../plugins/files/view';
import { WHITEBOARD_PLUGIN } from '../plugins/whiteboard/view';
import { appPlugins } from '../plugins';
import { isStandalonePage, matchStandaloneRoute, registerStandaloneRoute } from '../windowMode';
import { activeNativeFocus, registerNativeFocusProvider } from '../nativeFocus';
import { dispatchUiEvent, onUiEvent, startUiChannel } from '../lib/uiChannel';
import * as transport from '../lib/transport';
import { initDebugHandle, registerDebugHandle } from '../debugHandle';
import { APP_SLUG, storage } from '../brand';
import * as L from '../workbench/layout';
import { t } from '../i18n';
import { expectConsole } from './consoleGuard';
import { flushMicrotasks, withoutService, withPlugins } from './fixtures';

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
    vi.restoreAllMocks();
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
      'basket',
      'output',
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
    // A pane of an unknown plugin can only be closed.
    expect([...host.querySelectorAll('.plugin-pane-off button')].map((b) => b.textContent)).toEqual([t('command.pane.close')]);
    await act(async () => useStore.getState().setViewOnly(true));
    expect(host.querySelector('.plugin-pane-off button')).toBeNull();
    await act(async () => useStore.getState().setViewOnly(false));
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

  it('followSwitches activates eager and onStartupFinished lazy plugins toggled on from registered state', async () => {
    resetPluginHost();
    setValue('plugins.eager.enabled', false);
    setValue('plugins.lazyboot.enabled', false);
    const eagerActivate = vi.fn();
    const eagerDeactivate = vi.fn();
    const lazyActivate = vi.fn();
    const eager: PluginDef = {
      id: 'eager',
      title: 'plugins.gui.title',
      icon: Files,
      activate(ctx) {
        eagerActivate();
        ctx.onDeactivate(eagerDeactivate);
      },
    };
    let lazyLoads = 0;
    const lazyBoot = lazyPlugin(
      {
        id: 'lazyboot',
        title: 'plugins.gui.title',
        icon: Files,
        activationEvents: ['onStartupFinished'],
      },
      async () => {
        lazyLoads++;
        return {
          id: 'lazyboot',
          title: 'plugins.gui.title',
          icon: Files,
          activationEvents: ['onStartupFinished'],
          activate() {
            lazyActivate();
          },
        };
      },
    );
    definePlugins([eager, lazyBoot]);

    // Both start disabled -> state is 'registered', neither activated.
    expect(pluginHost.getState('eager')).toBe('registered');
    expect(pluginHost.getState('lazyboot')).toBe('registered');
    await activateByEvent('onStartupFinished');
    expect(eagerActivate).not.toHaveBeenCalled();
    expect(lazyActivate).not.toHaveBeenCalled();
    expect(lazyLoads).toBe(0);

    // Toggling both ON from 'registered' activates eager immediately and loads+activates lazyBoot.
    setValue('plugins.eager.enabled', true);
    setValue('plugins.lazyboot.enabled', true);
    await new Promise((r) => setTimeout(r, 0));
    expect(eagerActivate).toHaveBeenCalledTimes(1);
    expect(lazyLoads).toBe(1);
    expect(lazyActivate).toHaveBeenCalledTimes(1);

    // Toggling off deactivates; toggling back on re-activates.
    setValue('plugins.eager.enabled', false);
    expect(eagerDeactivate).toHaveBeenCalledTimes(1);
    setValue('plugins.eager.enabled', true);
    await new Promise((r) => setTimeout(r, 0));
    expect(eagerActivate).toHaveBeenCalledTimes(2);
  });

  it('buffers and replays hubEventTypes on lazy plugins, coalescing gui state per machine', async () => {
    let release!: (p: PluginDef) => void;
    const receivedGui: Array<{ m: string; seq: number }> = [];
    const receivedOther: number[] = [];
    const stub = lazyPlugin(
      {
        id: 'guistub',
        title: 'plugins.gui.title',
        icon: Files,
        hubEventTypes: ['gui', 'bridge.send'],
      },
      () =>
        new Promise<PluginDef>((r) => {
          release = r;
        }),
    );
    definePlugins([stub]);

    // Dispatch multiple gui events for machine 'a' and one for 'b', plus bridge.send before load resolves.
    pluginHubEvent('gui', { t: 'gui', state: { m: 'a', seq: 1 } });
    pluginHubEvent('gui', { t: 'gui', state: { m: 'b', seq: 10 } });
    pluginHubEvent('gui', { t: 'gui', state: { m: 'a', seq: 2 } });
    pluginHubEvent('bridge.send', { t: 'bridge.send', n: 42 });

    release({
      id: 'guistub',
      title: 'plugins.gui.title',
      icon: Files,
      hubEvents: {
        gui(msg) {
          const st = msg.state as { m: string; seq: number };
          receivedGui.push(st);
        },
        'bridge.send'(msg) {
          receivedOther.push(msg.n as number);
        },
      },
    });
    await new Promise((r) => setTimeout(r, 0));

    // Coalesced latest-per-machine for 'a' (seq 2 replaced seq 1 in place), preserved 'b', replayed bridge.send.
    expect(receivedGui).toEqual([
      { m: 'a', seq: 2 },
      { m: 'b', seq: 10 },
    ]);
    expect(receivedOther).toEqual([42]);

    // Subsequent events dispatch directly; turning plugin off suppresses dispatch.
    pluginHubEvent('bridge.send', { t: 'bridge.send', n: 99 });
    expect(receivedOther).toEqual([42, 99]);
    setValue('plugins.guistub.enabled', false);
    pluginHubEvent('bridge.send', { t: 'bridge.send', n: 100 });
    expect(receivedOther).toEqual([42, 99]);
  });

  it('tracks CommandDef detached and captureInEditor flags on eager and lazy plugins', () => {
    const stub = lazyPlugin(
      {
        id: 'cmdplug',
        title: 'plugins.gui.title',
        icon: Files,
        commands: {
          'cmdplug.reload': { detached: true },
          'cmdplug.focus': { detached: true, captureInEditor: true },
          'cmdplug.plain': {},
        },
      },
      () => new Promise<PluginDef>(() => {}),
    );
    definePlugins([stub]);
    expect(isDetachedCommandAllowed('cmdplug.reload')).toBe(true);
    expect(isDetachedCommandAllowed('cmdplug.focus')).toBe(true);
    expect(isDetachedCommandAllowed('cmdplug.plain')).toBe(false);
    expect(isCommandCapturedInEditor('cmdplug.focus')).toBe(true);
    expect(isCommandCapturedInEditor('cmdplug.reload')).toBe(false);

    // Disabling plugin stops editor key capture immediately.
    setValue('plugins.cmdplug.enabled', false);
    expect(isCommandCapturedInEditor('cmdplug.focus')).toBe(false);
  });

  it('runs beforeDock across active plugins with error isolation and without loading dormant lazy plugins', async () => {
    const warn = expectConsole(['warn']);
    const calls: string[] = [];
    let lazyLoads = 0;
    const p1: PluginDef = {
      id: 'dockok',
      title: 'plugins.gui.title',
      icon: Files,
      async beforeDock(m, leaves) {
        await Promise.resolve();
        calls.push(`${m}:${leaves.length}`);
      },
    };
    const p2: PluginDef = {
      id: 'dockerr',
      title: 'plugins.gui.title',
      icon: Files,
      async beforeDock() {
        throw new Error('reparent failed');
      },
    };
    const dormant = lazyPlugin({ id: 'dormant', title: 'plugins.gui.title', icon: Files }, async () => {
      lazyLoads++;
      return { id: 'dormant', title: 'plugins.gui.title', icon: Files };
    });
    definePlugins([p1, p2, dormant]);
    await runBeforeDock('m1', [{ terminal: 't1' }]);
    expect(calls).toEqual(['m1:1']);
    expect(lazyLoads).toBe(0);
    expect(warn.calls.length).toBeGreaterThan(0);
    warn.restore();
  });

  it('adapts legacy CodeLeaf views and counts open panes generically via legacyLeafKind', () => {
    const codeOwner: PluginDef = {
      id: 'extcode',
      title: 'plugins.gui.title',
      icon: Files,
      legacyLeafKind: 'code',
      paneViews: {
        code: {
          icon: Files,
          title: (_m, v) => `code:${String(v.folder ?? '')}`,
          component: () => createElement('div'),
        },
      },
    };
    definePlugins([codeOwner]);
    const leaf: L.Leaf = { code: { id: 'c1', folder: '/repo' } };
    expect(adaptLegacyLeaf(leaf)).toEqual({ id: 'c1', plugin: 'extcode', kind: 'code', folder: '/repo' });
    expect(adaptLegacyLeaf({ terminal: 't1' })).toBeUndefined();

    // Still adapts when plugin is disabled so PluginPane can render the disabled-plugin card.
    setValue('plugins.extcode.enabled', false);
    expect(adaptLegacyLeaf(leaf)).toEqual({ id: 'c1', plugin: 'extcode', kind: 'code', folder: '/repo' });

    const ws: L.Workspace = {
      id: 'w1',
      name: 'ws',
      cwd: '/repo',
      selected: 0,
      tabs: [
        {
          focused: 'code:c1',
          root: {
            split: 'horizontal',
            ratio: 0.5,
            children: [leaf, { view: { id: 'v1', plugin: 'extcode', kind: 'code', folder: '/other' } }],
          },
        },
      ],
    };
    const machines = { m1: { layout: { version: 2 as const, workspaces: [ws], selected: 0 } } };
    expect(openPanesForPlugin(codeOwner, machines)).toBe(2);
    expect(openPanesForPlugin('extcode', machines)).toBe(2);
  });

  it('collects pluginMenuEntries by the kind of object and routes tryOpenWebLink with error isolation', () => {
    const warn = expectConsole(['warn']);
    try {
      const p1: PluginDef = {
        id: 'menuone',
        title: 'plugins.gui.title',
        icon: Files,
        menus: {
          file: (ref, ctx) => [{ label: `open:${ref.path}:${ctx.line ?? ''}`, run: () => {} }],
          dir: (ref) => [{ label: `folder:${ref.path}`, run: () => {} }],
          machine: (ref, ctx) => (ctx.ready ? [{ label: `stop:${ctx.label}:${ref.m}`, run: () => {} }] : []),
        },
        openWebLink: (url) => url.startsWith('http://localhost'),
      };
      const p2: PluginDef = {
        id: 'menubad',
        title: 'plugins.gui.title',
        icon: Files,
        menus: {
          file: () => {
            throw new Error('menu boom');
          },
        },
        openWebLink: () => {
          throw new Error('link boom');
        },
      };
      definePlugins([p2, p1]);

      const fileItems = pluginMenuEntries({ kind: 'file', m: 'm1', path: '/a.ts' }, { line: 3 });
      expect(fileItems).toHaveLength(1);
      expect(fileItems[0]).toMatchObject({ label: 'open:/a.ts:3' });
      // Each kind has its own items: a folder's are not a file's.
      expect(pluginMenuEntries({ kind: 'dir', m: 'm1', path: '/src' }).map((e) => (e === 'sep' ? e : e.label))).toEqual(['folder:/src']);
      expect(pluginMenuEntries({ kind: 'terminal', m: 'm1', terminal: 't1' })).toEqual([]);
      expect(pluginMenuEntries({ kind: 'machine', m: 'm1' }, { label: 'box', ready: true })).toMatchObject([{ label: 'stop:box:m1' }]);
      expect(pluginMenuEntries({ kind: 'machine', m: 'm1' }, { label: 'box', ready: false })).toEqual([]);

      expect(tryOpenWebLink('http://localhost:3000', 'm1')).toBe(true);
      expect(tryOpenWebLink('https://example.com', 'm1')).toBe(false);
      expect(warn.calls.length).toBeGreaterThanOrEqual(2);

      setValue('plugins.menuone.enabled', false);
      expect(tryOpenWebLink('http://localhost:3000', 'm1')).toBe(false);
      expect(pluginMenuEntries({ kind: 'file', m: 'm1', path: '/a.ts' })).toEqual([]);
    } finally {
      warn.restore();
    }
  });

  it('pins a keepInNarrow header action: a terminal header too narrow for it folds the others, never it', async () => {
    const NormalBtn = () => createElement('button', { className: 'normal-btn' }, 'n');
    const PinnedBtn = () => createElement('button', { className: 'pinned-btn' }, 'p');
    const hdrPlugin: PluginDef = {
      id: 'hdrplug',
      title: 'plugins.gui.title',
      icon: Files,
      headerActions: [NormalBtn, { id: 'pin', component: PinnedBtn, keepInNarrow: true }],
    };
    definePlugins([hdrPlugin]);

    const items = terminalHeaderItems(activePlugins(), { m: 'm1', terminal: 't1', leaf: { terminal: 't1' } });
    expect(items.map((i) => [i.id, i.priority])).toEqual([
      ['hdrplug:0', 0],
      ['hdrplug:pin', PINNED],
    ]);
    // No room at all: the pinned one stays, the other goes into "⋯".
    const fit = fitActions(
      items,
      { avail: 0, full: new Map(items.map((i) => [i.id, 24])), least: new Map(), icon: 24, end: 0, gap: 0 },
      false,
    );
    expect([...fit.folded]).toEqual(['hdrplug:0']);
    // Both are drawn as the header's toolbar items.
    await act(async () => root.render(createElement(ActionBar, { label: 'header', items })));
    expect(host.querySelector('.pane-plugin-buttons .normal-btn')).not.toBeNull();
    expect(host.querySelector('.pane-plugin-buttons .pinned-btn')).not.toBeNull();
  });

  it('exposes useWorkspaceDialogSections and reactive useWorkspaceIndicators that clear on disable', async () => {
    const listeners = new Set<() => void>();
    let label: string | undefined = '2 presets';
    const emit = () => listeners.forEach((fn) => fn());

    const wsPlugin: PluginDef = {
      id: 'wsplug',
      title: 'plugins.gui.title',
      icon: Files,
      workspaceDialogSections: [
        {
          id: 'wsplug.sec',
          component: () => createElement('div', { className: 'ws-sec' }, 'section'),
        },
      ],
      workspaceIndicator: {
        get: (m, ws) => (m === 'm1' && ws === 'w1' && label ? { label, icon: Files, tone: 'accent' } : undefined),
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    };
    definePlugins([wsPlugin]);

    function Probe() {
      const sections = useWorkspaceDialogSections();
      const indicators = useWorkspaceIndicators('m1', 'w1');
      return createElement(
        'div',
        null,
        createElement('span', { className: 'sec-count' }, String(sections.length)),
        createElement('span', { className: 'ind-labels' }, indicators.map((i) => `${i.label}:${i.tone ?? ''}`).join(',')),
      );
    }

    await act(async () => root.render(createElement(Probe)));
    expect(host.querySelector('.sec-count')?.textContent).toBe('1');
    expect(host.querySelector('.ind-labels')?.textContent).toBe('2 presets:accent');

    await act(async () => {
      label = '3 presets';
      emit();
    });
    expect(host.querySelector('.ind-labels')?.textContent).toBe('3 presets:accent');

    // Disabling the plugin removes both dialog sections and workspace indicators immediately.
    await act(async () => setValue('plugins.wsplug.enabled', false));
    expect(host.querySelector('.sec-count')?.textContent).toBe('0');
    expect(host.querySelector('.ind-labels')?.textContent).toBe('');
  });

  it('applies declarative plugin settings metadata (aliases, hasPage, extraScope, hiddenKeys, keywords)', () => {
    let available = false;
    const dynPlugin: PluginDef = {
      id: 'dynset',
      title: 'plugins.gui.title',
      icon: Files,
      settings: {
        section: 'dynSection',
        aliases: ['dynLegacy'],
        keywords: ['magicword'],
        hiddenKeys: ['dynSection.secret'],
        hasPage: () => available,
      },
    };
    const machineOnlyExtra: PluginDef = {
      id: 'mextra',
      title: 'plugins.gui.title',
      icon: Files,
      settings: {
        section: 'mSection',
        extra: () => createElement('div'),
        extraScope: 'machine',
      },
    };
    definePlugins([dynPlugin, machineOnlyExtra]);

    expect(resolvePluginSettingsAlias('dynLegacy')).toBe('dynSection');
    expect(resolveSettingsPage('dynLegacy')).toBe('dynSection');
    expect(isSettingHiddenByPlugin('dynSection.secret')).toBe(true);
    expect(shownInRows({ key: 'dynSection.secret', section: 'dynSection', type: 'string', default: '', scope: 'app', order: 0 })).toBe(
      false,
    );
    expect(pluginSettingsKeywords('dynSection')).toEqual(['magicword']);

    expect(pluginHasSettingsPage(dynPlugin)).toBe(false);
    expect(pluginSettingsPage(dynPlugin, [], [])).toBeUndefined();
    // extraScope: 'machine' does NOT create an empty user-scope page when no user defs exist.
    expect(pluginSettingsPage(machineOnlyExtra, [], [])).toBeUndefined();

    available = true;
    expect(pluginHasSettingsPage(dynPlugin)).toBe(true);
    expect(pluginSettingsPage(dynPlugin, [], [])).toBe('dynSection');

    const pages = settingsPages({ shown: [], all: [], plugins: [dynPlugin, machineOnlyExtra], core: [], machine: false });
    expect(pages.some((p) => p.id === 'dynSection')).toBe(true);
    expect(pages.some((p) => p.id === 'mSection')).toBe(false);

    const found = searchPages(pages, [dynPlugin], { core: [], plugins: [dynPlugin], allSections: [] }, 'magicword');
    expect(found.map((r) => r.page)).toContain('dynSection');
  });

  it('passes effectiveViewOnly and honors extraScope on SettingsPage machine-scope CurrentExtra', async () => {
    const seen: Array<{ viewOnly: boolean; machine?: string }> = [];
    const extraPlugin: PluginDef = {
      id: 'mscope',
      title: 'plugins.gui.title',
      icon: Files,
      settings: {
        section: 'mscope',
        extraScope: 'machine',
        extra: (p) => {
          seen.push({ viewOnly: p.viewOnly, machine: p.machine });
          return createElement('div', { 'data-mscope-extra': String(p.viewOnly) }, 'extra');
        },
      },
    };
    definePlugins([extraPlugin]);
    useStore.setState({
      viewOnly: false,
      order: ['box'],
      machines: { box: { id: 'box', label: 'Box', kind: 'ssh', status: 'ready' } as never },
      settingsTab: { active: true, view: { page: 'mscope', machine: 'box' } },
    });
    useSettings.setState({
      viewOnly: false,
      sections: [{ id: 'mscope', domain: 'plugins', order: 1, plugin: 'mscope' }],
      defs: [{ key: 'mscope.opt', section: 'mscope', type: 'bool', default: true, scope: 'machine', order: 0 }],
      values: {},
      problems: [],
    });
    useAccess.setState({
      loaded: true,
      rev: 1,
      capabilities: {
        rev: 1,
        user: 'u',
        client: 'remote',
        deviceClass: 'desktop',
        level: 'operate',
        canAdmin: false,
        operations: {},
        viewOperations: [],
        machines: { box: { level: 'view', tags: [], canView: true, canOperate: false, canAdmin: false } },
        workspaces: {},
        plugins: {},
      },
    });
    try {
      await act(async () => root.render(createElement(SettingsPage)));
      expect(seen.at(-1)).toEqual({ viewOnly: true, machine: 'box' });
      expect(host.querySelector('[data-mscope-extra="true"]')).not.toBeNull();

      // In user scope, extraScope: 'machine' does NOT render CurrentExtra.
      seen.length = 0;
      await act(async () => useStore.setState({ settingsTab: { active: true, view: { page: 'mscope' } } }));
      expect(seen).toHaveLength(0);
      expect(host.querySelector('[data-mscope-extra]')).toBeNull();
    } finally {
      await act(async () => {
        root.render(null);
        resetAccessForTests();
        useStore.setState({ settingsTab: undefined, order: [], machines: {} });
      });
    }
  });

  it("gives a lazy plugin's status bar items their folding priority before it loads", () => {
    const stub = lazyPlugin(
      {
        id: 'lazystatus',
        title: 'plugins.gui.title',
        icon: Files,
        statusWidgets: [
          { id: 'lazystatus.a', title: 'plugins.gui.title', priority: 40 },
          { id: 'lazystatus.b', title: 'plugins.gui.title' },
        ],
      },
      async () => ({ id: 'lazystatus', title: 'plugins.gui.title', icon: Files }),
    );
    const items = (stub.statusItems ?? []).filter(isStatusWidget);
    expect(items.map((i) => [i.id, i.priority])).toEqual([
      ['lazystatus.a', 40],
      ['lazystatus.b', undefined],
    ]);
  });

  it('forwards lazyPlugin stubs for headerActions, workspaceDialogSections, openWebLink, and liveViews', async () => {
    const Pinned = () => createElement('button', { className: 'lazy-pinned' }, 'p');
    const Sec = () => createElement('div', { className: 'lazy-ws-sec' }, 's');
    const stub = lazyPlugin(
      {
        id: 'lazymeta',
        title: 'plugins.gui.title',
        icon: Files,
        liveViews: true,
        headerActions: [{ id: 'lazymeta.pin', keepInNarrow: true }],
        workspaceDialogSections: [{ id: 'lazymeta.sec' }],
        openWebLink: (url) => url.startsWith('http://127.0.0.1'),
      },
      async () => ({
        id: 'lazymeta',
        title: 'plugins.gui.title',
        icon: Files,
        liveViews: true,
        headerActions: [{ id: 'lazymeta.pin', component: Pinned, keepInNarrow: true }],
        workspaceDialogSections: [{ id: 'lazymeta.sec', component: Sec }],
        openWebLink: (url) => url.startsWith('http://127.0.0.1'),
      }),
    );
    definePlugins([stub]);
    expect(stub.liveViews).toBe(true);
    expect(tryOpenWebLink('http://127.0.0.1:8080', 'm1')).toBe(true);
    expect(tryOpenWebLink('https://example.org', 'm1')).toBe(false);

    function LazyProbe() {
      const sections = useWorkspaceDialogSections();
      const items = terminalHeaderItems(useActivePlugins(), { m: 'm1', terminal: 't1', leaf: { terminal: 't1' } });
      return createElement(
        'div',
        null,
        createElement('span', { 'data-pinned': items.map((i) => String(i.priority === PINNED)).join() }),
        createElement(ActionBar, { label: 'header', items }),
        sections.map(({ section }) =>
          createElement(section.component, {
            key: section.id,
            m: 'm1',
            viewOnly: false,
            onStateChange: () => {},
            onSubmit: () => {},
            onCancel: () => {},
          }),
        ),
      );
    }

    await act(async () => {
      root.render(createElement(LazyProbe));
      await flushMicrotasks();
    });
    // The stub's entry keeps its pin (keepInNarrow) once the plugin loads.
    expect(host.querySelector('[data-pinned]')?.getAttribute('data-pinned')).toBe('true');
    expect(host.querySelector('.pane-plugin-buttons .lazy-pinned')).not.toBeNull();
    expect(host.querySelector('.lazy-ws-sec')).not.toBeNull();
  });

  it('supports windowMode standalone routes, nativeFocus, uiChannel, debugHandle, and conn.onEvent/onUnhandledEvent', async () => {
    // 1. windowMode standalone routes (direct + via PluginDef.standaloneRoutes).
    const offRoute = registerStandaloneRoute({
      id: 'direct',
      match: (path) => {
        const m = path.match(/^\/standalone\/([^/]+)$/);
        return m ? { id: m[1]! } : undefined;
      },
      load: async () => () => createElement('div'),
    });
    expect(matchStandaloneRoute('/standalone/abc', '')?.params).toEqual({ id: 'abc' });
    expect(isStandalonePage('/standalone/abc', '')).toBe(true);
    expect(isStandalonePage('/other', '')).toBe(false);
    offRoute();
    expect(isStandalonePage('/standalone/abc', '')).toBe(false);

    const routePlugin: PluginDef = {
      id: 'rtplug',
      title: 'plugins.gui.title',
      icon: Files,
      standaloneRoutes: [
        {
          id: 'rtplug.win',
          match: (p) => (p === '/rt/1' ? { id: '1' } : undefined),
          load: async () => () => createElement('div'),
        },
      ],
    };
    definePlugins([routePlugin]);
    expect(isStandalonePage('/rt/1', '')).toBe(true);
    definePlugins([files, git]);
    expect(isStandalonePage('/rt/1', '')).toBe(false);

    // 2. nativeFocus provider lifecycle.
    let focused = false;
    const synced = vi.fn();
    const offFocus = registerNativeFocusProvider({
      keyContext: () => (focused ? 'vscode' : undefined),
      syncFocusedPane: synced,
    });
    expect(activeNativeFocus()).toBeUndefined();
    focused = true;
    const active = activeNativeFocus();
    expect(active?.context).toBe('vscode');
    active?.syncFocusedPane?.();
    expect(synced).toHaveBeenCalledTimes(1);
    offFocus();
    expect(activeNativeFocus()).toBeUndefined();

    // 3. debugHandle preserves pre-registered plugin handles across initDebugHandle.
    const handleKey = `__${APP_SLUG}`;
    const prevHandle = (window as unknown as Record<string, unknown>)[handleKey];
    delete (window as unknown as Record<string, unknown>)[handleKey];
    try {
      const offDbg = registerDebugHandle('pluginVal', 123);
      initDebugHandle({ coreVal: 456 });
      const dbg = (window as unknown as Record<string, Record<string, unknown>>)[handleKey];
      expect(dbg.pluginVal).toBe(123);
      expect(dbg.coreVal).toBe(456);
      offDbg();
      expect('pluginVal' in dbg).toBe(false);
      expect(dbg.coreVal).toBe(456);
    } finally {
      if (prevHandle === undefined) delete (window as unknown as Record<string, unknown>)[handleKey];
      else (window as unknown as Record<string, unknown>)[handleKey] = prevHandle;
    }

    // 4. uiChannel dispatch + startUiChannel WebSocket lifecycle.
    const warn = expectConsole(['warn']);
    const uiMsgs: Record<string, unknown>[] = [];
    const offUi1 = onUiEvent('webApps', (m) => uiMsgs.push(m));
    const offUi2 = onUiEvent('webApps', () => {
      throw new Error('ui boom');
    });
    dispatchUiEvent({ t: 'webApps', rev: 1 });
    expect(uiMsgs).toEqual([{ t: 'webApps', rev: 1 }]);
    expect(warn.calls.length).toBeGreaterThan(0);
    warn.restore();
    offUi2();

    const sockets: Array<{
      url: string;
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((e: MessageEvent) => void) | null;
      onclose: (() => void) | null;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const openSpy = vi.spyOn(transport, 'openChannel').mockImplementation((path: string) => {
      const sock = {
        url: path,
        readyState: 1,
        onopen: null as (() => void) | null,
        onmessage: null as ((e: MessageEvent) => void) | null,
        onclose: null as (() => void) | null,
        send: vi.fn(),
        close: vi.fn(),
      };
      sockets.push(sock);
      return sock as unknown as WebSocket;
    });
    let realConnToClose: { close(): void } | undefined;
    try {
      const stopUi = startUiChannel({ reconnectMs: 10 });
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.url).toBe('/api/ui/ws');
      sockets[0]!.onmessage?.({ data: JSON.stringify({ t: 'webApps', rev: 2 }) } as MessageEvent);
      sockets[0]!.onmessage?.({ data: 'not-json' } as MessageEvent);
      expect(uiMsgs).toEqual([
        { t: 'webApps', rev: 1 },
        { t: 'webApps', rev: 2 },
      ]);
      stopUi();
      expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
      offUi1();

      // 5. Real conn.onEvent and Listener.onUnhandledEvent dispatch.
      const { conn: realConn } = await vi.importActual<typeof import('../lib/conn')>('../lib/conn');
      realConnToClose = realConn;
      const unhandled: Array<{ type: string; msg: Record<string, unknown> }> = [];
      const subscribed: Record<string, unknown>[] = [];
      const offConnEv = realConn.onEvent('custom.ev', (m) => subscribed.push(m));
      const beforeCount = sockets.length;
      realConn.start({
        onMachines: () => {},
        onMachine: () => {},
        onAgent: () => {},
        onConnection: () => {},
        onDownload: () => {},
        onUnhandledEvent: (type, msg) => unhandled.push({ type, msg }),
      });
      expect(sockets.length).toBeGreaterThan(beforeCount);
      sockets[beforeCount]!.onmessage?.({ data: JSON.stringify({ t: 'custom.ev', x: 7 }) } as MessageEvent);
      realConn.flushIncoming();
      expect(unhandled).toEqual([{ type: 'custom.ev', msg: { t: 'custom.ev', x: 7 } }]);
      expect(subscribed).toEqual([{ t: 'custom.ev', x: 7 }]);
      offConnEv();
    } finally {
      realConnToClose?.close();
      openSpy.mockRestore();
    }
  });
});

describe('files eager shell latency-safety and static import closure', () => {
  it('keeps heavy editor/explorer/watch modules and CSS out of the static import closure of plugins/files/index.ts', async () => {
    const fsModule = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync(p: string, enc: 'utf8'): string;
      realpathSync(p: string): string;
    };
    const graph = (await import(/* @vite-ignore */ fs.realpathSync('scripts/imports.mjs'))) as {
      imports(text: string): Array<{ spec: string; dynamic: boolean }>;
      resolveModule(file: string, spec: string): string | null;
      resolveStylesheet(file: string, spec: string): string | null;
    };

    const srcRoot = fs.realpathSync('src');
    const entry = fs.realpathSync('src/plugins/files/index.ts');
    const visited = new Set<string>();
    const stylesheets = new Set<string>();
    const externalSpecs = new Set<string>();
    const queue = [entry];

    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const text = fs.readFileSync(file, 'utf8');
      for (const imp of graph.imports(text)) {
        if (imp.dynamic) continue;
        if (!imp.spec.startsWith('.')) {
          externalSpecs.add(imp.spec);
          continue;
        }
        const css = graph.resolveStylesheet(file, imp.spec);
        if (css) {
          stylesheets.add(css.slice(srcRoot.length + 1).replace(/\\/g, '/'));
          continue;
        }
        const mod = graph.resolveModule(file, imp.spec);
        if (mod && !visited.has(mod)) queue.push(mod);
      }
    }

    const closure = [...visited].map((p) => p.slice(srcRoot.length + 1).replace(/\\/g, '/'));
    const allStatic = [...closure, ...stylesheets, ...externalSpecs];
    const forbidden = [
      /monaco/i,
      /FilesPanel/,
      /EditorPane/,
      /ComparePane/,
      /ScratchPane/,
      /PropertiesDialog/,
      /^plugins\/files\/ops\.ts$/,
      /^plugins\/files\/tree\.ts$/,
      /^plugins\/files\/upload\.ts$/,
      /^plugins\/files\/gone\.ts$/,
      /^plugins\/files\/files\.css$/,
      /MarkdownBody/,
    ];
    for (const pattern of forbidden) {
      expect(
        allStatic.filter((p) => pattern.test(p)),
        `static closure of plugins/files/index.ts must not match ${pattern}`,
      ).toEqual([]);
    }
  });

  it('mutates layout synchronously on first FileOpenerService.openEditor call without loading FileExplorerService', async () => {
    const prevTerms = terms;
    const prevStore = {
      machines: useStore.getState().machines,
      order: useStore.getState().order,
      machineId: useStore.getState().machineId,
      viewOnly: useStore.getState().viewOnly,
    };
    const hub = new FakeHub();
    hub.machine('a', [FakeHub.term('t1', { cwd: '/work' })], {
      version: 2,
      workspaces: [{ id: 'w1', name: '', cwd: '/work', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
      selected: 0,
    });
    hub.install();
    useStore.setState({
      machines: { a: { id: 'a', label: 'a', kind: 'local', status: 'ready', enabled: true, info: { home: '/home/u' } } as never },
      order: ['a'],
      viewOnly: false,
    });
    useStore.getState().selectMachine('a');
    hub.model.subscribe('a');
    await settle();

    definePlugins([filesPlugin]);
    try {
      const opener = serviceRegistry.peek(FileOpenerService);
      expect(opener).toBeDefined();
      expect(serviceRegistry.peek(FileExplorerService)).toBeUndefined();

      // Cold context menus work eagerly via FileOpenerService before FileExplorerService loads.
      const menu = opener!.fileMenuEntries?.('a', ['/work/foo.ts'], { root: '/work', omitOpen: true }) ?? [];
      const labels = menu.filter((e) => e !== 'sep').map((e) => e.label);
      expect(labels).toContain(t('files.openToSide'));
      expect(labels).toContain(t('files.openInTerminal'));
      expect(labels).toContain(t('files.revealInExplorer'));
      expect(serviceRegistry.peek(FileExplorerService)).toBeUndefined();

      const opening = opener!.openEditor('a', '/work/foo.ts', { preview: true });
      // Frame 0: layout must already contain the editor pane synchronously before any microtask/await.
      const views = L.pluginViews(hub.model.layout('a')!.workspaces[0], 'files', 'editor');
      expect(views.map((v) => v.view.path)).toEqual(['/work/foo.ts']);
      // Explorer chunk must still be unloaded: opening a file never blocks on or triggers loadExplorer().
      expect(serviceRegistry.peek(FileExplorerService)).toBeUndefined();
      await opening;
      expect(serviceRegistry.peek(FileExplorerService)).toBeUndefined();
    } finally {
      definePlugins([]);
      resetPluginHost();
      setTermModel(prevTerms);
      useStore.setState(prevStore);
    }
  });

  it('restores explorer services, FileProperties overlay, and FilesPanel after files OFF -> ON cycle', async () => {
    resetPluginHost();
    useSettings.setState({ values: {} });
    definePlugins([filesPlugin]);
    const panelHost = document.createElement('div');
    document.body.append(panelHost);
    const panelRoot = createRoot(panelHost);
    try {
      // First load: resolve FileExplorerService and confirm services are active.
      const exp1 = await resolveService(FileExplorerService);
      expect(exp1).toBeDefined();
      expect(serviceRegistry.peek(FileDecorationsService)).toBeDefined();
      expect(serviceRegistry.peek(QuickDiffService)).toBeDefined();
      expect(serviceRegistry.peek(FileWatchService)).toBeDefined();

      // Disable files: all services tear down cleanly.
      setValue('plugins.files.enabled', false);
      expect(serviceRegistry.peek(FileOpenerService)).toBeUndefined();
      expect(serviceRegistry.peek(FileExplorerService)).toBeUndefined();
      expect(serviceRegistry.peek(FileDecorationsService)).toBeUndefined();
      expect(serviceRegistry.peek(QuickDiffService)).toBeUndefined();
      expect(serviceRegistry.peek(FileWatchService)).toBeUndefined();

      // Re-enable files: FileOpenerService returns immediately; mounting FilesPanelShell
      // restores FileExplorerService, FileDecorationsService, QuickDiffService, and FileWatchService
      // even though module-level React.lazy has already resolved once.
      setValue('plugins.files.enabled', true);
      expect(serviceRegistry.peek(FileOpenerService)).toBeDefined();
      expect(serviceRegistry.peek(FileExplorerService)).toBeUndefined();

      const PanelComp = filesPlugin.panels![0]!.component;
      await act(async () => {
        panelRoot.render(createElement(PanelComp));
        await flushMicrotasks();
      });
      await settle();

      expect(serviceRegistry.peek(FileExplorerService)).toBeDefined();
      expect(serviceRegistry.peek(FileDecorationsService)).toBeDefined();
      expect(serviceRegistry.peek(QuickDiffService)).toBeDefined();
      expect(serviceRegistry.peek(FileWatchService)).toBeDefined();
    } finally {
      act(() => panelRoot.unmount());
      panelHost.remove();
      useSettings.setState({ values: {} });
      definePlugins([]);
      resetPluginHost();
    }
  });

  it('does not activate filesPlugin in standalone routes and defers SCRATCH_STORAGE until onStartupFinished', async () => {
    withoutService(FileOpenerService);
    resetPluginHost();
    useSettings.setState({ values: {} });
    const prevScratch = storage.get(SCRATCH_STORAGE);
    storage.set(SCRATCH_STORAGE, JSON.stringify({ 'm1\ns1': 'draft note' }));
    const offRoute = registerStandaloneRoute({
      id: 'test-standalone',
      match: () => ({ ok: '1' }),
      load: async () => () => null,
    });
    try {
      definePlugins([filesPlugin]);
      // Standalone window: filesPlugin must NOT activate at all.
      expect(pluginHost.getState('files')).toBe('registered');
      expect(serviceRegistry.peek(FileOpenerService)).toBeUndefined();
      offRoute();

      // Normal window: definePlugins activates FileOpenerService, but does not run
      // scratch follower before onStartupFinished; disabling before onStartupFinished skips it.
      definePlugins([filesPlugin]);
      expect(serviceRegistry.peek(FileOpenerService)).toBeDefined();
      setValue('plugins.files.enabled', false);
      await activateByEvent('onStartupFinished');
      expect(serviceRegistry.peek(FileOpenerService)).toBeUndefined();
    } finally {
      offRoute();
      if (prevScratch === null) storage.remove(SCRATCH_STORAGE);
      else storage.set(SCRATCH_STORAGE, prevScratch);
      useSettings.setState({ values: {} });
      definePlugins([]);
      resetPluginHost();
    }
  });
});

describe('plugin lifecycle regressions (suspended UX, lazy replay & access subscriptions)', () => {
  afterEach(() => {
    resetAccessForTests();
    useSettings.setState({ values: {} });
    definePlugins([]);
    resetPluginHost();
    vi.restoreAllMocks();
  });

  it('shows Resume UI in PluginPane when suspended, trips circuit breaker on repeated render crashes, and updates ViewTitle/TabIndicatorMark on disable/suspend', async () => {
    const errors = expectConsole(['error']);
    let crash = true;
    const useGoneSpy = vi.fn(() => 'deleted');
    const useIndSpy = vi.fn(() => ({ color: '#ff0000', title: 'work' }));
    const flaky: PluginDef = {
      id: 'flakypane',
      title: 'plugins.gui.title',
      icon: Files,
      paneViews: {
        box: {
          icon: Files,
          title: () => 'Box',
          useGone: useGoneSpy,
          useTabIndicator: useIndSpy,
          component: () => {
            if (crash) throw new Error('pane exploded');
            return createElement('div', { className: 'box-ok' }, 'recovered');
          },
        },
      },
    };
    definePlugins([flaky]);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const view: L.PluginView = { id: 'v1', plugin: 'flakypane', kind: 'box' };
    try {
      await act(async () => {
        root.render(
          createElement(
            'div',
            null,
            createElement(PluginPane, { m: 'm1', pane: 'view:v1', view, focused: true }),
            createElement(ViewTitle, { m: 'm1', view, className: 'vt', tooltip: (g) => g ?? 'ok', children: 'Box' }),
            createElement(TabIndicatorMark, { m: 'm1', view }),
          ),
        );
      });
      expect(host.querySelector('.tab-profile-dot')).not.toBeNull();
      expect(host.querySelector('.vt.is-gone')).not.toBeNull();

      // Repeated Retry clicks trip PluginFaultTracker because PluginPane passes pluginId.
      for (let i = 1; i < FAULT_THRESHOLD; i++) {
        const retryBtn = host.querySelector<HTMLButtonElement>('.plugin-error button');
        expect(retryBtn).not.toBeNull();
        await act(async () => retryBtn!.click());
      }
      expect(isPluginSuspended('flakypane')).toBe(true);
      // Suspended PluginPane shows suspended message + Resume (NOT "Turn on"),
      // and ViewTitle / TabIndicatorMark clear gone/dot immediately.
      expect(host.querySelector('[data-plugin-suspended="flakypane"]')).not.toBeNull();
      expect(host.textContent).toContain(t('plugins.resume'));
      expect(host.querySelector('.plugin-pane-off')).toBeNull();
      expect(host.querySelector('.tab-profile-dot')).toBeNull();
      expect(host.querySelector('.vt.is-gone')).toBeNull();

      // Resume restores the pane cleanly once the fault clears.
      crash = false;
      const resumeBtn = host.querySelector<HTMLButtonElement>('[data-plugin-suspended="flakypane"] button[data-plugin-resume]')!;
      await act(async () => resumeBtn.click());
      expect(isPluginSuspended('flakypane')).toBe(false);
      expect(host.querySelector('.box-ok')?.textContent).toBe('recovered');
      expect(host.querySelector('.tab-profile-dot')).not.toBeNull();

      // Disabling via setting also stops ViewTitle / TabIndicatorMark immediately.
      await act(async () => setValue('plugins.flakypane.enabled', false));
      expect(host.querySelector('.tab-profile-dot')).toBeNull();
      expect(host.querySelector('.vt.is-gone')).toBeNull();
      expect(errors.calls.length).toBeGreaterThanOrEqual(FAULT_THRESHOLD);
    } finally {
      act(() => root.unmount());
      host.remove();
      errors.restore();
    }
  });

  it('guards lazyPlugin buffered replay against disabled plugins, awaits activate() before hubEvents replay, and preserves baseline+latest gui snapshots', async () => {
    const order: string[] = [];
    const seenGui: Array<{ m: string; windows: number[] }> = [];
    let resolveLoad!: (p: PluginDef) => void;
    const guiStub = lazyPlugin(
      {
        id: 'gui',
        title: 'plugins.gui.title',
        icon: Files,
        enableSetting: 'gui.enabled',
        activationEvents: ['onStartupFinished'],
        hubEventTypes: ['gui'],
      },
      () => new Promise<PluginDef>((r) => (resolveLoad = r)),
    );
    definePlugins([guiStub]);

    // Three gui snapshots arrive for m1 while ./gui is loading:
    // baseline (empty), intermediate ([1]), latest ([1, 2]).
    pluginHubEvent('gui', { t: 'gui', state: { m: 'm1', phase: 'ready', windows: [] } });
    pluginHubEvent('gui', { t: 'gui', state: { m: 'm1', phase: 'ready', windows: [{ id: 1 }] } });
    pluginHubEvent('gui', { t: 'gui', state: { m: 'm1', phase: 'ready', windows: [{ id: 1 }, { id: 2 }] } });

    const activating = pluginHost.activate('gui');
    resolveLoad({
      id: 'gui',
      title: 'plugins.gui.title',
      icon: Files,
      enableSetting: 'gui.enabled',
      activationEvents: ['onStartupFinished'],
      activate() {
        order.push('activate');
      },
      hubEvents: {
        gui(msg) {
          const st = msg.state as { m: string; windows: Array<{ id: number }> };
          order.push(`gui:${st.windows.map((w) => w.id).join(',')}`);
          seenGui.push({ m: st.m, windows: st.windows.map((w) => w.id) });
        },
      },
    });
    await activating;

    // activate() MUST run before buffered hubEvents replay, and baseline ([]) + latest ([1, 2])
    // are both delivered so unseen-window diffing detects windows 1 and 2.
    expect(order).toEqual(['activate', 'gui:', 'gui:1,2']);
    expect(seenGui).toEqual([
      { m: 'm1', windows: [] },
      { m: 'm1', windows: [1, 2] },
    ]);

    // Disabled-in-flight test: buffered onMessage / hubEvents must NOT deliver if plugin turns off while loading.
    const dropped: unknown[] = [];
    let resolveDisabled!: (p: PluginDef) => void;
    const disStub = lazyPlugin(
      {
        id: 'lateoff',
        title: 'plugins.gui.title',
        icon: Files,
        receivesMessages: true,
        hubEventTypes: ['late.ev'],
      },
      () => new Promise<PluginDef>((r) => (resolveDisabled = r)),
    );
    definePlugins([disStub]);
    pluginMessage('lateoff', 'm1', { n: 1 });
    pluginHubEvent('late.ev', { t: 'late.ev', n: 2 });
    setValue('plugins.lateoff.enabled', false);
    resolveDisabled({
      id: 'lateoff',
      title: 'plugins.gui.title',
      icon: Files,
      onMessage: (_m, d) => dropped.push(d),
      hubEvents: { 'late.ev': (msg) => dropped.push(msg) },
    });
    await ensurePluginLoaded('lateoff');
    await flushMicrotasks();
    expect(dropped).toEqual([]);
  });

  it('catches throwing stub aboutTitle inside safeInvoke instead of evaluating fallback eagerly', () => {
    const warn = expectConsole(['warn']);
    const stub = lazyPlugin(
      {
        id: 'badabout',
        title: 'plugins.gui.title',
        icon: Files,
        paneViews: {
          v: {
            icon: Files,
            title: () => 'ok',
            aboutTitle: () => {
              throw new Error('about boom');
            },
          },
        },
      },
      () => new Promise<PluginDef>(() => {}),
    );
    definePlugins([stub]);
    expect(describeView('m1', { id: '1', plugin: 'badabout', kind: 'v' }).aboutTitle).toBe('badabout');
    expect(warn.calls.length).toBeGreaterThan(0);
    warn.restore();
  });

  it('notifies onViewStatus on access capability changes and detaches disabled plugin subscriptions', () => {
    let statusSubCount = 0;
    let viewSubCount = 0;
    let indSubCount = 0;
    const p: PluginDef = {
      id: 'files',
      title: 'plugins.gui.title',
      icon: Files,
      viewStatus: {
        status: () => 'working',
        subscribe: () => {
          statusSubCount++;
          return () => statusSubCount--;
        },
      },
      paneViews: {
        v: {
          icon: Files,
          title: () => 't',
          subscribe: () => {
            viewSubCount++;
            return () => viewSubCount--;
          },
          component: () => null,
        },
      },
      workspaceIndicator: {
        get: () => undefined,
        subscribe: () => {
          indSubCount++;
          return () => indSubCount--;
        },
      },
    };
    definePlugins([p]);
    const statusNotified = vi.fn();
    const viewNotified = vi.fn();
    const indNotified = vi.fn();
    const off1 = onViewStatus(statusNotified);
    const off2 = onViewChange(viewNotified);
    const off3 = onWorkspaceIndicatorChange(indNotified);
    try {
      expect([statusSubCount, viewSubCount, indSubCount]).toEqual([1, 1, 1]);

      // Access revocation for 'files' notifies onViewStatus/onViewChange/onWorkspaceIndicatorChange
      // and detaches all three subscriptions.
      useAccess.setState({
        capabilities: {
          rev: 2,
          user: 'u',
          client: 'remote',
          deviceClass: 'desktop',
          level: 'view',
          canAdmin: false,
          operations: {},
          viewOperations: ['terminal'],
          machines: {},
          workspaces: {},
          plugins: {
            files: { level: 'view', tags: [], canView: true, canOperate: false, canAdmin: false, operation: 'files' },
          },
        },
      });
      expect(statusNotified).toHaveBeenCalledTimes(1);
      expect(viewNotified).toHaveBeenCalledTimes(1);
      expect(indNotified).toHaveBeenCalledTimes(1);
      expect([statusSubCount, viewSubCount, indSubCount]).toEqual([0, 0, 0]);
    } finally {
      off1();
      off2();
      off3();
    }
  });
});
