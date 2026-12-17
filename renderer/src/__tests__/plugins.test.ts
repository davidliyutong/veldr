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

import { mountResidents } from '../plugin-host/platform/resident';
import { affectedPanes, preparePluginSwitch } from '../plugin-host/switch';
import { evidence } from '../platform/diagnosticEvidence';
import { moveRailId, orderRailItems, useStore } from '../state/store';
import { useTerms } from '../state/terms';
import { useSettings } from '../core/settings';
import {
  activePanels,
  activePlugins,
  adaptLegacyLeaf,
  definePlugins,
  preparePlugins,
  describeView,
  ensurePluginLoaded,
  isCommandCapturedInEditor,
  isDetachedCommandAllowed,
  isSettingHiddenByPlugin,
  newTabGroups,
  onViewChange,
  onViewStatus,
  onWorkspaceIndicatorChange,
  pluginCommand,
  pluginHasSettingsPage,
  pluginHubEvent,
  pluginMenuEntries,
  pluginSelectionMenu,
  pluginPaletteItems,
  paneView,
  workspaceCreated,
  pluginMessage,
  registerCoreMessages,
  pluginOn,
  pluginSettingsKeywords,
  pluginSwitch,
  pluginSwitchesOn,
  resolvePluginSettingsAlias,
  tryOpenWebLink,
  updateBuiltin,
  updatePanelCommand,
  updatePaneBody,
  useActivePlugins,
  usePluginList,
  useWorkspaceDialogSections,
  useWorkspaceIndicators,
} from '../plugin-host/registry';
import { activateByEvent, FAULT_THRESHOLD, isPluginSuspended, pluginHost, resetPluginHost } from '../plugin-host/platform';
import { isItem } from '@workspace/ui/contextMenu';
import { lazyPlugin, manifestBase } from '../plugin-host/lazy';
import { RightBar } from '../components/RightBar';
import { PluginPane, TabIndicatorMark, ViewTitle } from '../components/PluginPane';
import { terminalHeaderItems } from '../components/PaneHeader';
import { ActionBar, fitActions, PINNED } from '@workspace/ui';
import { SettingsPage } from '../components/SettingsPage';
import { pluginSettingsPage, resolveSettingsPage, settingsPages } from '../plugin-host/settingsCatalog';
import { shownInRows } from '../components/settings/helpers';
import { searchPages } from '../components/settings/SettingsSearch';
import '../commands/commands';
import { commandEnabled, runCommand } from '../commands/keymap';
import { newTabMenu } from '../commands/menus';
import { fakeSettingsApi } from './fakeSettings';
import { NewTabGroup, type NewTabItem, type PluginDef } from '../plugin-host/api';
import { FILES_PLUGIN, SCRATCH_KIND } from '../../../plugins/files/ui/view';
import { WHITEBOARD_PLUGIN } from '../../../plugins/whiteboard/ui/view';
import { appPlugins } from '../app/plugins';
import { followStandalonePage, isStandalonePage, matchStandaloneRoute, registerStandaloneRoute } from '../platform/windowMode';
import { activeNativeFocus, registerNativeFocusProvider } from '../platform/nativeFocus';
import { dispatchUiEvent, onUiEvent, startUiChannel } from '../lib/uiChannel';
import * as transport from '../host/transport';
import { watchInspectionPanels, watchInspectionPlugins } from '../../../plugins/inspection/ui/inspectionState';
import { initDebugHandle, registerDebugHandle } from '../platform/debugHandle';
import { APP_SLUG } from '@workspace/client-core/brand';
import * as L from '../core/layout';
import { t } from '../i18n';
import { expectConsole } from './consoleGuard';
import { flushMicrotasks, withPlugins } from './fixtures';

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

  it('applies inherited, per-machine and always-on switches', () => {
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

  it('keeps a machine override distinct from the same inherited value and fences a replaced SSH destination', async () => {
    const settings = useSettings.getState();
    const previous = useStore.getState();
    const key = 'plugins.git.enabled';
    const choice = { id: 'git', scope: 'machine' as const, enabled: true };
    const gpu = {
      id: 'gpu',
      label: 'GPU',
      kind: 'ssh' as const,
      target: 'user@box',
      enabled: true,
      status: 'ready' as const,
      updated_at: 0,
    };
    useStore.setState({ connected: true, machines: { gpu } });
    useSettings.setState({
      loaded: true,

      defs: [{ key, scope: 'remote-machine', owner: 'backend', type: 'bool', default: true, section: 'plugins', order: 1 }],
      values: { [key]: { value: true, source: 'global' } },
    });
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return Response.json({
        applied: { key, machine: 'gpu' },
        values: { [key]: { value: true, source: 'global', machines: body.value === null ? {} : { gpu: body.value } } },
      });
    });
    const invalidate = vi.fn();
    const off = watchInspectionPlugins('gpu', invalidate);
    try {
      const listing = () => pluginSwitchesOn('gpu')?.find((p) => p.id === 'git');
      expect(listing()).toMatchObject({ enabled: true, inherited: true, override: null });
      expect(preparePluginSwitch({ id: 'git', enabled: false }, 'gpu')).toBeUndefined();
      const disable = preparePluginSwitch({ ...choice, enabled: false }, 'gpu')!;
      const previousTerms = useTerms.getState();
      try {
        const root = { view: { id: 'diff', plugin: 'git', kind: 'diff' } };
        const ws = { id: 'repo', name: 'Repo', cwd: '/', selected: 0, tabs: [{ root, focused: 'view:diff' }] };
        useTerms.setState({ machines: { gpu: { terminals: {}, layout: { version: 2, selected: 0, workspaces: [ws] } } } });
        expect(await disable()).toBe(false);
        expect(send).not.toHaveBeenCalled();
      } finally {
        useTerms.setState(previousTerms);
      }
      const stale = preparePluginSwitch(choice, 'gpu')!;
      useStore.setState({ machines: { gpu: { ...gpu, target: 'other' } } });
      useStore.setState({ machines: { gpu } });
      expect(await stale()).toBe(false);
      expect(send).not.toHaveBeenCalled();
      const onlyGit = vi.fn();
      const release = watchInspectionPlugins('gpu', onlyGit, 'git');
      try {
        setValue('plugins.files.enabled', false);
        expect(onlyGit).not.toHaveBeenCalled();
      } finally {
        release();
      }
      invalidate.mockClear();
      const original = preparePluginSwitch(choice, 'gpu')!;
      definePlugins([files, git]);
      expect(invalidate).toHaveBeenCalledOnce();
      expect(await original()).toBe(false);
      expect(send).not.toHaveBeenCalled();
      invalidate.mockClear();
      expect(await preparePluginSwitch(choice, 'gpu')!()).toBe(true);
      expect(invalidate).toHaveBeenCalledOnce();
      expect(listing()).toMatchObject({ enabled: true, inherited: true, override: true });
      expect(await preparePluginSwitch({ ...choice, enabled: null }, 'gpu')!()).toBe(true);
      expect(listing()).toMatchObject({ enabled: true, override: null });
      // The owner must still verify an apparently redundant reset.
      expect(await preparePluginSwitch({ ...choice, enabled: null }, 'gpu')!()).toBe(true);
      expect(send.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual(
        [
          [null, true],
          [true, null],
          [null, null],
        ].map(([expected, value]) => [
          '/api/backend/settings/machine',
          { key, machine: 'gpu', expected, value, inherited: true, destination: { kind: 'ssh', target: 'user@box' } },
        ]),
      );
    } finally {
      off();
      send.mockRestore();
      useSettings.setState(settings, true);
      useStore.setState(previous, true);
    }
  });

  it('lists plugin switches and tracks overrides on the bound machine', () => {
    const settings = useSettings.getState();
    useSettings.setState({ loaded: true, values: { 'plugins.git.enabled': { value: false, source: 'global', machines: { gpu: true } } } });
    const invalidate = vi.fn();
    const off = watchInspectionPlugins('gpu', invalidate);
    try {
      expect(pluginSwitchesOn('gpu')).toContainEqual({ id: 'git', enabled: true, suspended: false, switchable: true });
      expect(pluginSwitchesOn('local')?.find((p) => p.id === 'git')).toMatchObject({ enabled: false });
      setValue('plugins.git.enabled', false);
      expect(invalidate).toHaveBeenCalledOnce();
    } finally {
      off();
      useSettings.setState(settings);
    }
  });

  it('retires inspection targets on a panel round trip and detaches the watcher', () => {
    const invalidated = vi.fn();
    const off = watchInspectionPanels('a', invalidated);
    try {
      useStore.setState({ panel: 'files' });
      useStore.setState({ panel: undefined });
      expect(invalidated).toHaveBeenCalledTimes(2);
      const override = (machine: string) =>
        useSettings.setState({ values: { 'plugins.git.enabled': { value: true, source: 'global', machines: { [machine]: false } } } });
      override('b');
      expect(invalidated).toHaveBeenCalledTimes(2);
      override('a');
      override('b');
      expect(invalidated).toHaveBeenCalledTimes(4);
    } finally {
      off();
    }
    useStore.setState({ panel: 'git' });
    setValue('plugins.git.enabled', false);
    expect(invalidated).toHaveBeenCalledTimes(4);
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
    const [{ filesPlugin }, { whiteboardPlugin }] = await Promise.all([
      import('../../../plugins/files/ui'),
      import('../../../plugins/whiteboard/ui'),
    ]);
    definePlugins(appPlugins.map((p) => (p.id === FILES_PLUGIN ? filesPlugin : p.id === WHITEBOARD_PLUGIN ? whiteboardPlugin : p)));
    expect(group()).toEqual([SCRATCH_KIND, WHITEBOARD_PLUGIN]);
  });

  it('catches up eager and startup plugins when enabled or reinstalled after startup', async () => {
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

    definePlugins([eager, lazyBoot]);
    await flushMicrotasks();
    expect(eagerDeactivate).toHaveBeenCalledTimes(2);
    expect(eagerActivate).toHaveBeenCalledTimes(3);
    expect(lazyActivate).toHaveBeenCalledTimes(2);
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
    const row = { value: true, source: 'global' as const, machines: { m2: true } };
    const layouts = { ...machines, m2: machines.m1 };
    expect(affectedPanes(codeOwner, row, false, undefined, layouts).size).toBe(2);
    expect(affectedPanes(codeOwner, row, false, 'm2', layouts).size).toBe(2);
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

    const catalog = { shown: [], all: [], plugins: [dynPlugin, machineOnlyExtra], core: [] };
    const pages = settingsPages(catalog);
    expect(pages.some((p) => p.id === 'dynSection')).toBe(true);
    expect(pages.some((p) => p.id === 'mSection')).toBe(false);
    expect(settingsPages({ ...catalog, machine: { kind: 'ssh' } }).map((p) => p.id)).toEqual(['machine', 'mSection']);

    const found = searchPages(pages, [dynPlugin], { core: [], plugins: [dynPlugin], allSections: [] }, 'magicword');
    expect(found.map((r) => r.page)).toContain('dynSection');
  });

  it('honors extraScope on SettingsPage machine-scope CurrentExtra', async () => {
    const seen: Array<{ machine?: string }> = [];
    const extraPlugin: PluginDef = {
      id: 'mscope',
      title: 'plugins.gui.title',
      icon: Files,
      settings: {
        section: 'mscope',
        extraScope: 'machine',
        extra: (p) => {
          seen.push({ machine: p.machine });
          return createElement('div', { 'data-mscope-extra': p.machine }, 'extra');
        },
      },
    };
    definePlugins([extraPlugin]);
    useStore.setState({
      order: ['box'],
      machines: { box: { id: 'box', label: 'Box', kind: 'ssh', status: 'ready' } as never },
      settingsTab: { active: true, view: { page: 'mscope', machine: 'box' } },
    });
    useSettings.setState({
      sections: [{ id: 'mscope', domain: 'plugins', order: 1, plugin: 'mscope' }],
      defs: [{ key: 'mscope.opt', section: 'mscope', type: 'bool', default: true, scope: 'machine', order: 0 }],
      values: {},
      problems: [],
    });
    try {
      await act(async () => root.render(createElement(SettingsPage)));
      expect(seen.at(-1)).toEqual({ machine: 'box' });
      expect(host.querySelector('[data-mscope-extra="box"]')).not.toBeNull();

      // In user scope, extraScope: 'machine' does NOT render CurrentExtra.
      seen.length = 0;
      await act(async () => useStore.setState({ settingsTab: { active: true, view: { page: 'mscope' } } }));
      expect(seen).toHaveLength(0);
      expect(host.querySelector('[data-mscope-extra]')).toBeNull();
    } finally {
      await act(async () => {
        root.render(null);
        useStore.setState({ settingsTab: undefined, order: [], machines: {} });
      });
    }
  });

  it('keeps widget order and folding priority when lazy components bind by id', async () => {
    const manifest = {
      id: 'lazystatus',
      title: 'plugins.gui.title',
      icon: Files,
      statusWidgets: [
        { id: 'lazystatus.a', title: 'plugins.gui.title', priority: 40 },
        { id: 'lazystatus.b', title: 'plugins.gui.title' },
      ],
    } as const;
    const A = () => null;
    const B = () => null;
    const stub = lazyPlugin(manifest, async () => manifestBase(manifest, { widgets: { 'lazystatus.b': B, 'lazystatus.a': A } }));
    definePlugins([stub]);
    expect(stub.statusItems?.map((i) => [i.id, i.priority])).toEqual([
      ['lazystatus.a', 40],
      ['lazystatus.b', undefined],
    ]);
    const real = await ensurePluginLoaded(stub.id);
    expect(real?.statusItems).toEqual([
      { ...manifest.statusWidgets[0], component: A },
      { ...manifest.statusWidgets[1], component: B },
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

  it('keeps a re-registered message handler and ignores the first popup loader after replacement', async () => {
    const receive = vi.fn();
    const offFirst = mountResidents((plan) => registerCoreMessages(plan, 'popup', receive));
    const offNext = mountResidents((plan) => registerCoreMessages(plan, 'popup', receive));
    offFirst();
    const old = () => null;
    const next = () => null;
    let resolve!: (component: typeof old) => void;
    const loading = new Promise<typeof old>((done) => {
      resolve = done;
    });
    const route = {
      id: 'popup',
      match: (path: string) => (path === '/popup' ? { id: 'one' } : undefined),
      load: vi.fn().mockReturnValueOnce(loading).mockResolvedValue(next),
    };
    const show = vi.fn();
    const remove = registerStandaloneRoute(route);
    const stop = followStandalonePage('popup', '/popup', '', Promise.resolve(), show);
    let removeNext: (() => void) | undefined;
    try {
      pluginMessage('popup', 'm', 1);
      expect(receive).toHaveBeenCalledExactlyOnceWith('m', 1);
      await flushMicrotasks();
      removeNext = registerStandaloneRoute(route);
      remove();
      await flushMicrotasks();
      expect(show).toHaveBeenCalledExactlyOnceWith({ component: next, params: { id: 'one' } });
      resolve(old);
      await flushMicrotasks();
      expect(show).toHaveBeenCalledTimes(1);
      removeNext();
      await flushMicrotasks();
      expect(show).toHaveBeenLastCalledWith(null);
    } finally {
      stop();
      remove();
      removeNext?.();
      offNext();
    }
  });

  it('skips a subscription retired in the same frame and ignores disposal from the old group', () => {
    const receive = vi.fn();
    let remove: () => void = () => {};
    const retire = onUiEvent('sample', () => remove());
    remove = onUiEvent('sample', receive);
    dispatchUiEvent({ t: 'sample' });
    expect(receive).not.toHaveBeenCalled();
    retire();
    const stale = onUiEvent('sample', receive);
    const current = onUiEvent('sample', receive);
    try {
      remove();
      stale();
      dispatchUiEvent({ t: 'sample' });
      expect(receive).toHaveBeenCalledTimes(1);
    } finally {
      current();
    }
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
    active?.syncFocusedPane?.();
    expect(synced).toHaveBeenCalledTimes(1);
    expect(activeNativeFocus()).toBeUndefined();

    // 3. debugHandle preserves pre-registered plugin handles across initDebugHandle.
    const handleKey = `__${APP_SLUG}`;
    const prevHandle = (window as unknown as Record<string, unknown>)[handleKey];
    delete (window as unknown as Record<string, unknown>)[handleKey];
    try {
      const previous = registerDebugHandle('pluginVal', 123);
      const offDbg = registerDebugHandle('pluginVal', 123);
      previous();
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
        onUnhandledEvent: (type, msg) => unhandled.push({ type, msg }),
      });
      expect(sockets.length).toBeGreaterThan(beforeCount);
      sockets[beforeCount]!.onmessage?.({ data: JSON.stringify({ t: 'custom.ev', x: 7 }) } as MessageEvent);
      realConn.flushIncoming();
      expect(unhandled).toEqual([{ type: 'custom.ev', msg: { t: 'custom.ev', x: 7 } }]);
      expect(subscribed).toEqual([{ t: 'custom.ev', x: 7 }]);
      const download = { t: 'download', id: 'item', state: 'done' };
      sockets[beforeCount]!.onmessage?.({ data: JSON.stringify(download) } as MessageEvent);
      realConn.flushIncoming();
      expect(unhandled.at(-1)).toEqual({ type: 'download', msg: download });
      offConnEv();
    } finally {
      realConnToClose?.close();
      openSpy.mockRestore();
    }
  });
});

describe('plugin lifecycle regressions (suspended UX, lazy replay & subscriptions)', () => {
  afterEach(() => {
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

  it('publishes only after activation and drains both channels in arrival order even during activation', async () => {
    const seen: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = { id: 'deferred', title: 'plugins.gui.title', icon: Files } as const;
    const activate = vi.fn(async () => {
      seen.push('activating');
      await gate;
      seen.push('ready');
    });
    const real: PluginDef = {
      ...base,
      activate,
      hubEvents: { update: (e) => seen.push(e.seq) },
      onMessage: (_m, data) => seen.push(data),
    };
    const load = vi.fn(async () => real);
    const stub = lazyPlugin({ ...base, receivesMessages: true, hubEventTypes: ['update'] }, load);
    definePlugins([stub]);
    const ui = ensurePluginLoaded(base.id);
    const host = pluginHost.activate(base.id);
    pluginHubEvent('update', { seq: 1 });
    pluginMessage(base.id, 'm', 2);
    await flushMicrotasks();
    pluginMessage(base.id, 'm', 3);
    expect(seen).toEqual(['activating']);
    expect(activePlugins()[0]).toBe(stub);
    release();
    expect(await host).toBe(true);
    expect(await ui).toBe(real);
    expect(load).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['activating', 'ready', 1, 2, 3]);
    expect(activePlugins()[0]).toBe(real);
  });

  it('preparing a same-id stub leaves the current loader intact, and re-registering the same object invalidates its old import', async () => {
    const base = { id: 'again', title: 'plugins.gui.title', icon: Files } as const;
    const loaders: ((p: PluginDef) => void)[] = [];
    const stale = vi.fn();
    const current = vi.fn();
    const stub = lazyPlugin({ ...base, receivesMessages: true }, () => new Promise<PluginDef>((resolve) => loaders.push(resolve)));
    definePlugins([stub]);
    const unused = vi.fn(async () => base);
    lazyPlugin(base, unused);
    pluginMessage(base.id, 'm', 1);
    definePlugins([stub]);
    const result = ensurePluginLoaded(base.id);
    pluginMessage(base.id, 'm', 2);
    expect(loaders).toHaveLength(2);
    expect(unused).not.toHaveBeenCalled();
    loaders[0]!({ ...base, onMessage: stale });
    await flushMicrotasks();
    expect(stale).not.toHaveBeenCalled();
    expect(activePlugins()[0]).toBe(stub);
    const real = { ...base, onMessage: current };
    loaders[1]!(real);
    expect(await result).toBe(real);
    expect(current.mock.calls).toEqual([['m', 2]]);
  });

  it('discards events from a failed activation and publishes once after retry', async () => {
    const seen: unknown[] = [];
    const base = { id: 'retryplugin', title: 'plugins.gui.title', icon: Files } as const;
    const activate = vi.fn().mockRejectedValueOnce(new Error('start failed')).mockResolvedValue(undefined);
    const real: PluginDef = { ...base, activate, onMessage: (_m, data) => seen.push(data) };
    const stub = lazyPlugin({ ...base, receivesMessages: true }, async () => real);
    definePlugins([stub]);
    const warn = expectConsole(['warn']);
    try {
      pluginMessage(base.id, 'm', 1);
      await expect(ensurePluginLoaded(base.id)).rejects.toThrow('start failed');
      await flushMicrotasks();
      expect(activePlugins()[0]).toBe(stub);
      expect(seen).toEqual([]);
      // Cancelling a retry must not surface the earlier failure again.
      const retry = ensurePluginLoaded(base.id);
      pluginHost.deactivate(base.id);
      await expect(retry).resolves.toBeUndefined();
      expect(pluginHost.faults.lastError(base.id)?.message).toBe('start failed');
      pluginMessage(base.id, 'm', 2);
      expect(await ensurePluginLoaded(base.id)).toBe(real);
      expect(seen).toEqual([2]);
      expect(activate).toHaveBeenCalledTimes(3);
    } finally {
      warn.restore();
    }
  });

  it.each(['register', 'switch', 'resume'])('a retained command is invalid after %s even when the definition is reused', async (mode) => {
    const run = vi.fn();
    const owner: PluginDef = {
      id: 'retained',
      title: 'plugins.gui.title',
      icon: Files,
      commands: { 'retained.go': { run, enabled: () => true, shown: () => true } },
    };
    definePlugins([owner]);
    if (mode === 'switch') {
      setValue('plugins.retained.enabled', false);
      setValue('plugins.retained.enabled', true);
    }
    const old = pluginCommand('retained.go')!;
    expect(old.shown?.()).toBe(true);
    if (mode === 'register') definePlugins([owner]);
    else if (mode === 'switch') {
      setValue('plugins.retained.enabled', false);
      setValue('plugins.retained.enabled', true);
    } else {
      pluginHost.suspend(owner.id);
      await pluginHost.resume(owner.id);
    }
    old.run();
    expect(run).not.toHaveBeenCalled();
    expect(old.enabled?.([])).toBe(false);
    expect(old.shown?.()).toBe(false);
    pluginCommand('retained.go')!.run();
    expect(run).toHaveBeenCalledOnce();
  });

  it('keeps actions held across a successful lazy publish but drops their pending work after a switch', async () => {
    const run = vi.fn();
    const tab = vi.fn();
    const base = { id: 'heldlazy', title: 'plugins.gui.title', icon: Files } as const;
    const item = { id: 'heldlazy.tab', title: base.title, icon: Files };
    const stub = lazyPlugin({ ...base, newTabItems: [item], commands: { 'heldlazy.go': {} } }, async () => ({
      ...base,
      newTabItems: () => [{ ...item, run: tab }],
      commands: { 'heldlazy.go': { run } },
    }));
    definePlugins([stub]);
    const cmd = pluginCommand('heldlazy.go', [])!;
    const held = newTabGroups('m')[0]![0]!;
    const unaffected = newTabGroups('other')[0]![0]!;
    held.run('other', 'ws');
    held.run('m', 'ws');
    const values = useSettings.getState().values;
    useSettings.setState({ values: { ...values, 'plugins.heldlazy.enabled': { value: true, source: 'global', machines: { m: false } } } });
    useSettings.setState({ values });
    await ensurePluginLoaded(stub.id);
    await flushMicrotasks();
    expect(tab).not.toHaveBeenCalled();
    cmd.run();
    held.run('m', 'ws');
    unaffected.run('other', 'ws');
    await flushMicrotasks();
    expect(run).toHaveBeenCalledOnce();
    expect(tab).toHaveBeenCalledExactlyOnceWith('other', 'ws');
    cmd.run();
    unaffected.run('other', 'ws');
    setValue('plugins.heldlazy.enabled', false);
    setValue('plugins.heldlazy.enabled', true);
    await flushMicrotasks();
    expect(run).toHaveBeenCalledOnce();
    expect(tab).toHaveBeenCalledOnce();
  });

  it('retires open menus, pane actions, palette entries and new-tab choices with the original registration', () => {
    const hit = vi.fn();
    const nested = () => [{ label: 'group', submenu: [{ label: 'action', run: hit }] }];
    const owner: PluginDef = {
      id: 'held',
      title: 'plugins.gui.title',
      icon: Files,
      menus: { machine: nested },
      selectionMenu: nested,
      paneViews: { editor: { title: () => '', icon: Files, component: () => null, startRename: hit, menu: nested } },
      newTabItems: () => [{ id: 'held.new', title: 'plugins.gui.title', icon: Files, run: hit }],
      paletteItems: () => [{ id: 'held.first', label: 'first', run: hit }],
      commands: { 'held.open': { run: hit, submenu: nested } },
    };
    const capture = () => {
      const view = { id: 'v', plugin: 'held', kind: 'editor' };
      const pane = paneView('held', 'editor').def!;
      const entries = [
        pluginMenuEntries({ kind: 'machine', m: 'm' })[0],
        pluginSelectionMenu(() => undefined)[0],
        pluginCommand('held.open')!.submenu!()[0],
        pane.menu!('m', view)[0],
      ];
      const palette = pluginPaletteItems()[0]!;
      const tab = newTabGroups('m')[0]![0]!;
      return () => {
        for (const parent of entries) {
          const child = isItem(parent) && parent.submenu?.[0];
          if (!child || !isItem(child)) throw Error('missing action');
          child.run?.();
        }
        pane.startRename!('m', view);
        tab.run('m', 'workspace');
        palette.run();
      };
    };
    definePlugins([owner]);
    const stale = capture();
    definePlugins([owner]);
    stale();
    expect(hit).not.toHaveBeenCalled();
    capture()();
    expect(hit).toHaveBeenCalledTimes(7);
  });

  it.each(['event', 'workspace'])('stops %s delivery to a retired registration', (kind) => {
    const later = vi.fn();
    const b: PluginDef = {
      id: 'second',
      title: 'plugins.gui.title',
      icon: Files,
      hubEvents: { update: later },
      workspaceCreated: later,
    };
    const replace = () => definePlugins([b]);
    definePlugins([
      {
        id: 'first',
        title: 'plugins.gui.title',
        icon: Files,
        hubEvents: { update: replace },
        workspaceCreated: replace,
      },
      b,
    ]);
    const dispatch = () => (kind === 'event' ? pluginHubEvent('update', {}) : workspaceCreated('m', 'ws'));
    dispatch();
    expect(later).not.toHaveBeenCalled();
    dispatch();
    expect(later).toHaveBeenCalledOnce();
  });

  it('publishes only valid edits received during the current generated import', async () => {
    const base = { id: 'inflight', title: 'plugins.gui.title', icon: Files } as const;
    const original = vi.fn(),
      retired = vi.fn(),
      latest = vi.fn();
    const loaders: Array<(def: PluginDef) => void> = [];
    const component = () => null;
    const stub = lazyPlugin(
      { ...base, panels: [base], commands: { 'inflight.go': {} } },
      () => new Promise<PluginDef>((resolve) => loaders.push(resolve)),
    );
    const real = { ...base, panels: [{ ...base, component }], commands: { 'inflight.go': { run: original } } };
    definePlugins([stub]);
    const abandoned = ensurePluginLoaded(base.id);
    updateBuiltin(stub, { component: () => null });
    updateBuiltin(stub, { commands: { go: retired } });
    definePlugins([stub]);
    const current = ensurePluginLoaded(base.id);
    updateBuiltin(stub, { commands: { go: latest } });
    updateBuiltin(stub, { commands: { go: null } });
    loaders[0]!(real);
    expect(await abandoned).toBeUndefined();
    expect(activePlugins()[0]).toBe(stub);
    loaders[1]!(real);
    expect(await current).toBe(activePlugins()[0]);
    expect(activePlugins()[0].panels![0].component).toBe(component);
    pluginCommand('inflight.go')!.run();
    expect(latest).toHaveBeenCalledOnce();
    expect(original).not.toHaveBeenCalled();
    expect(retired).not.toHaveBeenCalled();
  });

  it('keeps generated command edits atomic across panel rollback and ignores a retired stub', async () => {
    const base = { id: 'generated', title: 'plugins.gui.title', icon: Files } as const;
    const first = vi.fn(),
      latest = vi.fn(),
      ignored = vi.fn();
    const panel = { ...base, component: () => null };
    const makeStub = () =>
      lazyPlugin({ ...base, panels: [base], commands: { 'generated.go': {}, 'generated.other': {} } }, async () => ({
        ...base,
        panels: [panel],
        commands: { 'generated.go': { run: first }, 'generated.other': { run: first } },
      }));
    const stub = makeStub();
    definePlugins([stub]);
    await ensurePluginLoaded(base.id);
    const stale = pluginCommand('generated.go')!;
    updateBuiltin(stub, { commands: { go: ignored } });
    stale.run();
    expect(first).toHaveBeenCalledOnce();
    updateBuiltin(stub, {
      component: () => {
        throw Error('bad panel');
      },
    });
    updateBuiltin(stub, { commands: { go: latest, other: latest } });
    stale.run();
    expect(first).toHaveBeenCalledOnce();
    const root = createRoot(document.createElement('div'), { onCaughtError: () => {} });
    try {
      await act(async () => root.render(createElement(activePlugins()[0].panels![0].component)));
      expect(activePlugins()[0].panels![0].component).toBe(panel.component);
      pluginCommand('generated.go')!.run();
      expect(latest).toHaveBeenCalledOnce();
      updateBuiltin(stub, { component: () => null });
      const mounted = activePlugins()[0].panels![0].component;
      await act(async () => root.render(createElement(mounted)));
      updateBuiltin(stub, { commands: { go: latest, other: first } });
      expect(activePlugins()[0].panels![0].component).toBe(mounted);
      definePlugins([makeStub()]);
      await ensurePluginLoaded(base.id);
      updateBuiltin(stub, { commands: { go: ignored, other: ignored } });
      pluginCommand('generated.go')!.run();
      expect(first).toHaveBeenCalledTimes(2);
      expect(ignored).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('commits a pending panel on its first live mount after re-enabling, ignoring a superseded mount', async () => {
    const panel = { id: 'pendingview', title: 'plugins.gui.title', icon: Files, component: () => null } as const;
    const first = vi.fn(),
      retired = vi.fn(),
      latest = vi.fn();
    const owner: PluginDef = { ...panel, panels: [panel], commands: { 'pendingview.go': { run: first } } };
    definePlugins([owner]);
    const old = updatePanelCommand(owner, panel.id, () => null, 'pendingview.go', retired);
    const next = updatePanelCommand(old, panel.id, () => null, 'pendingview.go', latest);
    setValue('plugins.pendingview.enabled', false);
    setValue('plugins.pendingview.enabled', true);
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(createElement(old.panels![0].component)));
      pluginCommand('pendingview.go')!.run();
      expect(first).toHaveBeenCalledOnce();
      await act(async () => root.render(createElement(next.panels![0].component)));
      pluginCommand('pendingview.go')!.run();
      expect(latest).toHaveBeenCalledOnce();
      expect(retired).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('swaps a panel and command together without changing the working view or rerunning lifecycle hooks', async () => {
    const oldRun = vi.fn();
    const start = vi.fn();
    const stop = vi.fn();
    const panel = { id: 'live', title: 'plugins.gui.title', icon: Files, component: () => null } as const;
    const owner: PluginDef = {
      ...panel,
      panels: [panel],
      commands: { 'live.go': { run: oldRun } },
      activate: start,
      deactivate: stop,
      paneViews: { editor: { icon: Files, title: () => '', component: () => null } },
    };
    definePlugins([owner]);
    await pluginHost.activate(owner.id);
    const stale = pluginCommand('live.go')!;
    const run = vi.fn();
    const next = updatePanelCommand(owner, 'live', () => null, 'live.go', run);
    expect(next).not.toBe(owner);
    expect(updatePanelCommand(next, 'missing', () => null, 'live.go', oldRun)).toBe(next);
    expect(updatePanelCommand(owner, 'live', () => null, 'live.go', oldRun)).toBe(owner);
    stale.run();
    expect(oldRun).not.toHaveBeenCalled();
    pluginCommand('live.go')!.run();
    expect(oldRun).toHaveBeenCalledOnce();
    oldRun.mockClear();
    expect(run).not.toHaveBeenCalled();
    const mount = createRoot(document.createElement('div'));
    try {
      await act(async () => mount.render(createElement(next.panels![0].component)));
      pluginCommand('live.go')!.run();
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => mount.unmount());
    }
    const last = updatePanelCommand(next, 'live', () => null, 'live.go', run);
    expect(activePlugins()).toEqual([last]);
    expect(activePanels()).toHaveLength(1);
    expect(last.paneViews).toBe(owner.paneViews);
    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(oldRun).not.toHaveBeenCalled();
    definePlugins([]);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('rolls back only the failed slot while other views and their commands are being replaced', async () => {
    const id = 'multiview';
    const panel = { id, title: 'plugins.gui.title', icon: Files, component: () => null } as const;
    const original = vi.fn(),
      next = vi.fn();
    const subscribe = vi.fn(() => () => {});
    const pane = { icon: Files, title: () => 'pane', component: () => null, subscribe };
    let owner: PluginDef = { ...panel, panels: [panel], commands: { 'multiview.go': { run: original } }, paneViews: { a: pane, b: pane } };
    const changed = (p: PluginDef) => {
      owner = p;
    };
    definePlugins([owner]);
    const off = onViewChange(() => {});
    const root = createRoot(document.createElement('div'), { onCaughtError: () => {} });
    const mount = async (kind: string) =>
      act(async () =>
        root.render(
          createElement(owner.paneViews![kind].component, { m: 'm', pane: 'view:p', view: { id: 'p', plugin: id, kind }, focused: true }),
        ),
      );
    try {
      owner = updatePanelCommand(owner, id, () => null, 'multiview.go', next, changed);
      const panelTrial = owner.panels![0].component;
      updatePaneBody(owner, 'a', () => null, changed);
      const working = owner.paneViews!.a.component;
      updatePaneBody(
        owner,
        'b',
        () => {
          throw Error('bad pane');
        },
        changed,
      );
      await mount('a');
      await mount('b');
      expect(owner.paneViews!.a.component).toBe(working);
      expect(owner.paneViews!.b.component).toBe(pane.component);
      expect(owner.panels![0].component).toBe(panelTrial);
      pluginCommand('multiview.go')!.run();
      expect(original).toHaveBeenCalledOnce();
      await act(async () => root.render(createElement(panelTrial)));
      pluginCommand('multiview.go')!.run();
      expect(next).toHaveBeenCalledOnce();
      expect(subscribe).toHaveBeenCalledTimes(2);
    } finally {
      off();
      await act(async () => root.unmount());
    }
  });

  it('bounds the combined lazy queue and asks its owner for one snapshot after overflow', async () => {
    const seen: unknown[] = [];
    const base = { id: 'bounded', title: 'plugins.gui.title', icon: Files } as const;
    const stub = lazyPlugin({ ...base, receivesMessages: true, hubEventTypes: ['update'] }, async () => ({
      ...base,
      onMessage: (_m, data) => seen.push(data),
      hubEvents: { update: (e) => seen.push(e.seq) },
      onMessageGap: () => seen.push('resync'),
    }));
    definePlugins([stub]);
    for (let i = 0; i < 72; i++) {
      if (i % 2) pluginHubEvent('update', { seq: i });
      else pluginMessage(base.id, 'm', i);
    }
    await ensurePluginLoaded(base.id);
    pluginMessage(base.id, 'm', 72);
    expect(seen).toEqual([...Array.from({ length: 64 }, (_, i) => i), 'resync', 72]);
  });

  it('discards buffered messages and events on disable during load', async () => {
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

  it('owns window routes and panel commands for exactly one catalog installation', () => {
    const toggle = vi.fn();
    const panel = { ...files.panels![0], command: 'show.files' };
    const owner: PluginDef = {
      ...files,
      panels: [panel],
      standaloneRoutes: [
        {
          id: 'tool',
          match: (path) => (path === '/tool' ? { id: 'tool' } : undefined),
          load: async () => () => null,
        },
      ],
    };
    const mount = preparePlugins([owner], () => ({ run: toggle }));
    const releaseOld = mount();
    const old = pluginCommand('show.files')!;
    const release = mount();
    releaseOld();
    old.run();
    expect(toggle).not.toHaveBeenCalled();
    const before = matchStandaloneRoute('/tool', '')?.route;
    expect(before).toBeDefined();
    expect(() => definePlugins([owner, { ...git, standaloneRoutes: owner.standaloneRoutes }])).toThrow('duplicate standalone route');
    expect(() => definePlugins([owner, { ...git, panels: [panel] }])).toThrow('duplicate panel');
    expect(() =>
      definePlugins([{ ...owner, statusItems: [{ id: 'app.pane', title: 'plugins.gui.title', component: () => null }] }]),
    ).toThrow('duplicate status widget');
    const controls = { 'appearance.example': () => null };
    expect(() =>
      definePlugins([
        { ...owner, settings: { section: 'first', controls } },
        { ...git, settings: { section: 'second', controls } },
      ]),
    ).toThrow('duplicate settings control');
    expect(() => definePlugins([owner, { ...git, commands: { 'show.files': { run } } }])).toThrow('duplicate command');
    expect(matchStandaloneRoute('/tool', '')?.route).toBe(before);
    const current = pluginCommand('show.files')!;
    current.run();
    expect(toggle).toHaveBeenCalledOnce();
    release();
    release();
    current.run();
    expect(toggle).toHaveBeenCalledOnce();
    expect(pluginHost.lifetime(owner.id)).toBeUndefined();
    expect(matchStandaloneRoute('/tool', '')).toBeUndefined();
    expect(usePluginList.getState().list).toEqual([]);
  });

  it('rejects a lazy settings alias change before activation can take over a deep link', async () => {
    const activate = vi.fn();
    const meta = { id: 'routeowner', title: 'plugins.gui.title', icon: Files } as const;
    const stub = lazyPlugin({ ...meta, settings: { section: 'demo', aliases: ['original'] } }, async () => ({
      ...meta,
      settings: { section: 'demo', aliases: ['another'] },
      activate,
    }));
    definePlugins([stub]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await pluginHost.activate(meta.id)).toBe(false);
      expect(activate).not.toHaveBeenCalled();
      expect(resolvePluginSettingsAlias('original')).toBe('demo');
      expect(resolvePluginSettingsAlias('another')).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('publishes the latest list requested during teardown without starting superseded entries', () => {
    const last = { id: 'replacement', title: 'plugins.gui.title', icon: Files, activate: vi.fn() } as const;
    const stale = { ...last, id: 'intermediate', activate: vi.fn() };
    definePlugins([
      {
        ...last,
        id: 'first',
        activate: vi.fn(),
        deactivate() {
          definePlugins([{ ...stale, id: 'skipped' }]);
          definePlugins([last]);
        },
      },
    ]);
    definePlugins([stale]);
    expect(stale.activate).not.toHaveBeenCalled();
    expect(last.activate).toHaveBeenCalledOnce();
    expect(usePluginList.getState().list).toEqual([last]);
    expect(activePlugins()).toEqual([last]);
    expect(pluginHost.getState('intermediate')).toBeUndefined();
  });

  it('waits for eager activation without handing an old caller the replacement', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const owner = { id: 'prepared', title: 'plugins.gui.title', icon: Files, activate: () => gate } as const;
    definePlugins([owner]);
    const pending = ensurePluginLoaded(owner.id);
    definePlugins([{ ...owner, activate: undefined }]);
    finish();
    expect(await pending).toBeUndefined();
  });

  it('retains an unrelated subscription and retires each listener and registration independently', async () => {
    const callbacks: (() => void)[] = [];
    const cleanup = vi.fn();
    const fixed: PluginDef = {
      id: 'fixed',
      title: 'plugins.gui.title',
      icon: Files,
      paneViews: {
        fixed: {
          icon: Files,
          title: () => '',
          component: () => null,
          subscribe(fn) {
            callbacks.push(fn);
            return cleanup;
          },
        },
      },
    };
    const base = { id: 'latepane', title: 'plugins.gui.title', icon: Files } as const;
    const lazy = lazyPlugin(base, async () => base);
    definePlugins([fixed, lazy]);
    const before = onViewChange.resources();
    evidence.setEnabled(true);
    evidence.clear();
    const listener = vi.fn();
    const first = onViewChange(listener);
    const second = onViewChange(listener);
    try {
      await ensurePluginLoaded(base.id);
      expect(callbacks).toHaveLength(1);
      expect(onViewChange.resources()).toMatchObject({ subscriptions: before.subscriptions + 1, listeners: before.listeners + 2 });
      expect(cleanup).not.toHaveBeenCalled();
      first();
      first();
      listener.mockClear();
      callbacks[0]();
      expect(listener).toHaveBeenCalledOnce();
      definePlugins([fixed]);
      expect(callbacks).toHaveLength(2);
      expect(cleanup).toHaveBeenCalledOnce();
      listener.mockClear();
      callbacks[0]();
      callbacks[0]();
      expect(listener).not.toHaveBeenCalled();
      const timeline = evidence.snapshot().steps.filter((step) => step.scenario === 'plugin-subscription');
      const late = timeline.find((step) => step.phase === 'discarded');
      expect(late).toBeDefined();
      const chain = timeline.filter((step) => step.action === late?.action);
      expect(chain.map((step) => step.phase)).toEqual(['start', 'invalidated', 'discarded']);
      expect(chain.map((step) => step.parent)).toEqual([undefined, chain[0].seq, chain[1].seq]);
      expect(JSON.stringify(timeline)).not.toContain(fixed.id);
      callbacks[1]();
      expect(listener).toHaveBeenCalledOnce();
    } finally {
      first();
      second();
      evidence.setEnabled(false);
    }
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(onViewChange.resources()).toMatchObject({
      listeners: before.listeners,
      subscriptions: before.subscriptions,
      released: before.released + 2,
      discarded: before.discarded + 2,
      cleanupFailures: before.cleanupFailures,
    });
  });

  it('releases the subscription returned after a synchronous plugin replacement', () => {
    const stop = vi.fn();
    const owner = { id: 'during', title: 'plugins.gui.title', icon: Files } as const;
    const current = vi.fn(() => () => {});
    const next = { ...owner, workspaceIndicator: { get: () => undefined, subscribe: current } };
    definePlugins([
      {
        ...owner,
        workspaceIndicator: {
          get: () => undefined,
          subscribe() {
            definePlugins([next]);
            return stop;
          },
        },
      },
    ]);
    const off = onWorkspaceIndicatorChange(() => {});
    try {
      expect(stop).toHaveBeenCalledOnce();
      expect(current).toHaveBeenCalledOnce();
    } finally {
      off();
    }
  });

  it('notifies onViewStatus and detaches subscriptions when a plugin is disabled', () => {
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

      setValue('plugins.files.enabled', false);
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
