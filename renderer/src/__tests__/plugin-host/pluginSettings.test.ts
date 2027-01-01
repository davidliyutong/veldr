// @vitest-environment jsdom
//
// Plugins' settings pages: a section the hub says is a plugin's (or a
// plugin names) is listed under the plugins in the settings tab, the
// Plugins page opens it from the plugin's row, the page starts with the
// plugin and its switch and says when the plugin is off, ends with the
// plugin's extra component, and the search still finds its settings.

import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { Box } from 'lucide-react';

import { SettingsPage } from '../../components/SettingsPage';
import { builtinDefaults, useSettings, type SettingDef, type SettingState } from '../../core/settings';
import { useStore } from '../../state/store';
import { allPlugins, definePlugins, pluginSection, sectionPlugin } from '../../plugin-host/registry';
import { lazyPlugin } from '../../plugin-host/lazy';
import { FAULT_THRESHOLD, isPluginSuspended, resetPluginHost } from '../../plugin-host/platform';
import type { PluginDef } from '../../plugin-host/api';
import type { MachineState } from '../../lib/machine';
import { t } from '../../i18n';
import { fakeHubPlugins, fakeSettingsApi } from '../fakeSettings';
import { appPlugins } from '../../app/plugins';

const defs: SettingDef[] = [
  { owner: 'ui', key: 'terminal.cursorBlink', type: 'bool', default: true, scope: 'app', section: 'terminal', order: 60 },
  { owner: 'backend', key: 'plugins.usage.enabled', type: 'bool', default: true, scope: 'app', section: 'plugins', order: 40 },
  {
    owner: 'backend',
    key: 'usage.refresh',
    type: 'enum',
    enum: ['manual', 'adaptive'],
    default: 'adaptive',
    scope: 'app',
    section: 'usage',
    order: 10,
  },
  { owner: 'backend', key: 'usage.claudeKeychain', type: 'bool', default: true, scope: 'app', section: 'usage', order: 60 },
  // A machine's own setting of a plugin's section.
  { owner: 'backend', key: 'files.thing', type: 'bool', default: true, scope: 'machine', section: 'filesx', order: 10 },
];

/** A plugin whose page has no settings, only its extra. */
const Extra = () => createElement('button', { className: 'demo-extra' }, 'Export…');
const demo: PluginDef = {
  id: 'demo',
  title: 'plugins.transfers.title',
  icon: Box,
  enableSetting: null,
  settings: { section: 'demo', extra: Extra },
};

const state = (): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
};

const machines: MachineState[] = [
  { id: 'gpu', label: 'gpu-box', kind: 'ssh', target: 'u@gpu', status: 'ready', enabled: true, updated_at: 0 },
];

describe("plugins' settings pages", () => {
  const ui = withTestRoot();
  const saved = [...appPlugins];
  const nav = () => [...ui.host.querySelectorAll<HTMLButtonElement>('.settings-nav button')];
  const navButton = (label: string) => nav().find((b) => b.textContent === label)!;

  beforeEach(async () => {
    fakeHubPlugins();
    fakeSettingsApi();
    definePlugins([...saved, demo]);
    useSettings.setState({
      loaded: true,
      defs,
      sections: [
        { id: 'terminal', order: 30, domain: 'terminal' },
        { id: 'plugins', order: 60, domain: 'plugins' },
        { id: 'usage', order: 78, domain: 'ai', plugin: 'usage' },
        { id: 'filesx', order: 67, domain: 'plugins', plugin: 'files' },
      ],
      values: state(),
      problems: [],
      file: '',
    });
    useStore.getState().setMachines(machines);

    await ui.renderAsync(createElement(SettingsPage));
    await act(async () => useStore.getState().openSettings({ page: 'terminal' }));
  });
  afterEach(async () => {
    await act(async () => useStore.getState().openSettings(false));
    await ui.unmount();
    resetPluginHost();
    definePlugins(saved);
    useSettings.setState({ values: state(), problems: [] });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('knows which plugin a section belongs to, either way round', () => {
    const usage = allPlugins().find((p) => p.id === 'usage')!;
    expect(pluginSection(usage)).toBe('usage');
    expect(sectionPlugin('usage')).toBe('usage');
    expect(sectionPlugin('filesx')).toBe('files');
    expect(sectionPlugin('demo')).toBe('demo');
    expect(sectionPlugin('terminal')).toBeUndefined();
  });

  it('updates the plugin menu without losing the open page', async () => {
    expect(ui.host.querySelector('[data-domain="plugins"] [data-page="usage"]')).not.toBeNull();
    await act(async () => navButton('Plugin management').click());
    const row = ui.host.querySelector('[data-plugins-page] [data-plugin="usage"]')!;
    const open = row.querySelector<HTMLButtonElement>('[data-plugin-settings]')!;
    expect(open.getAttribute('aria-label')).toBe(t('plugins.page.settings', { plugin: t('usage.title') }));
    // Plugins without a page of settings have no button.
    expect(ui.host.querySelector('[data-plugins-page] [data-plugin="git"] [data-plugin-settings]')).toBeNull();
    await act(async () => open.click());
    expect(ui.host.querySelector('.settings-page-title')?.textContent).toBe(t('usage.title'));
    await act(async () => vi.dynamicImportSettled());
    expect(ui.host.querySelector('[data-key="usage.claudeKeychain"]')).not.toBeNull();
    const header = () => ui.host.querySelector<HTMLElement>('.plugin-header[data-plugin="usage"]')!;
    expect(header().querySelector('[data-plugin-off]')).toBeNull();
    await act(async () => header().querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(useSettings.getState().values['plugins.usage.enabled']?.value).toBe(false);
    expect(header().querySelector('[data-plugin-off]')?.textContent).toBe(t('plugins.page.off', { plugin: t('usage.title') }));
    expect(navButton(t('usage.title'))).toBeUndefined();
    await act(async () => header().querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(navButton(t('usage.title'))).toBeDefined();
    expect(ui.host.querySelector('[data-key="usage.claudeKeychain"]')).not.toBeNull();
  });

  it("ends a plugin's page with its extra, also a page of nothing else", async () => {
    await act(async () => navButton(t('plugins.transfers.title')).click());
    expect(ui.host.querySelector('.settings-page-title')?.textContent).toBe(t('plugins.transfers.title'));
    expect(ui.host.querySelector('.demo-extra')?.textContent).toBe('Export…');
    // Always on: no off note, "Always on" for a switch.
    expect(ui.host.querySelector('.plugin-header[data-plugin="demo"]')?.textContent).toContain(t('plugins.page.always'));
    await act(async () => navButton('Plugin management').click());
    expect(ui.host.querySelector('[data-plugins-page] [data-plugin="demo"] [data-plugin-settings]')).not.toBeNull();
  });

  it("finds a plugin's settings by search", async () => {
    const input = ui.host.querySelector<HTMLInputElement>('.settings-search input')!;
    await fillInput(input, 'keychain');
    expect([...ui.host.querySelectorAll('.settings-section h3')].map((h) => h.textContent)).toEqual([t('settings.section.usage')]);
    expect(ui.host.querySelector('[data-key="usage.claudeKeychain"]')).not.toBeNull();
  });

  it('shows a working Settings gear button for gui even when its backend section omits plugin metadata', async () => {
    await act(async () => {
      useSettings.setState((s) => ({
        defs: [
          ...s.defs,
          { key: 'gui.enabled', type: 'bool', default: true, owner: 'backend', scope: 'remote-machine', section: 'gui', order: 10 },
        ],
        sections: [...s.sections, { id: 'gui', order: 70, advanced: true }],
      }));
    });
    await act(async () => navButton('Plugin management').click());
    const guiRow = ui.host.querySelector('[data-plugins-page] [data-plugin="gui"]')!;
    const gear = guiRow.querySelector<HTMLButtonElement>('[data-plugin-settings]');
    expect(gear).not.toBeNull();
    await act(async () => gear!.click());
    expect(ui.host.querySelector('.settings-page-title')?.textContent).toBe(t('settings.section.gui'));
    expect(ui.host.querySelector('[data-key="gui.enabled"]')).not.toBeNull();
    // PluginHeader omits duplicate switch since gui.enabled is already rendered in the section rows.
    expect(ui.host.querySelector('.plugin-header[data-plugin="gui"] [role="switch"]')).toBeNull();
  });

  it("lists a plugin's sections under a heading in a machine's scope", async () => {
    await act(async () => useStore.getState().openSettings({ machine: 'gpu' }));
    expect(nav()[0]?.textContent).toBe(t('settings.machine.overview'));
    expect(navButton(t('files.title'))).toBeDefined();
    expect(nav().some((button) => button.dataset.page === 'demo')).toBe(false);
    expect(ui.host.querySelector('.settings-nav-heading')?.textContent).toBe(t('settings.domain.plugins'));
    await act(async () => navButton(t('files.title')).click());
    // No switch in a machine's scope: the switch is the User setting.
    expect(ui.host.querySelector('.plugin-header[data-plugin="files"] [role="switch"]')).toBeNull();
    expect(ui.host.querySelector('[data-key="files.thing"]')).not.toBeNull();
    await act(async () => {
      useSettings.setState((s) => ({
        values: { ...s.values, 'plugins.files.enabled': { value: true, source: 'global', machines: { gpu: false } } },
      }));
    });
    expect(navButton(t('files.title'))).toBeUndefined();
    expect(ui.host.querySelector('.plugin-header[data-plugin="files"] [data-plugin-off]')).not.toBeNull();
  });

  it('contains crashing plugin settings layout, extra, and custom control inside PluginSettingsBoundary and supports suspended recovery', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    let crashLayout = true;
    const BadLayout = () => {
      if (crashLayout) throw new Error('layout boom');
      return createElement('div', { className: 'ok-layout' }, 'Recovered layout');
    };
    const BadExtra = () => {
      throw new Error('extra boom');
    };
    const BadControl = () => {
      throw new Error('control boom');
    };

    const badLayoutPlugin: PluginDef = {
      id: 'badlayout',
      title: 'plugins.gui.title',
      icon: Box,
      enableSetting: null,
      settings: { section: 'badlayout', layout: BadLayout },
    };
    const badExtraPlugin: PluginDef = {
      id: 'badextra',
      title: 'plugins.transfers.title',
      icon: Box,
      enableSetting: null,
      settings: { section: 'badextra', extra: BadExtra },
    };
    const badControlPlugin: PluginDef = {
      id: 'badctrl',
      title: 'files.title',
      icon: Box,
      enableSetting: null,
      settings: { section: 'badctrl', controls: { 'badctrl.custom': BadControl } },
    };

    definePlugins([...saved, badLayoutPlugin, badExtraPlugin, badControlPlugin]);
    useSettings.setState((s) => ({
      defs: [
        ...s.defs,
        { owner: 'backend', key: 'badlayout.flag', type: 'bool', default: true, scope: 'app', section: 'badlayout', order: 10 },
        { owner: 'backend', key: 'badextra.flag', type: 'bool', default: true, scope: 'app', section: 'badextra', order: 10 },
        { owner: 'backend', key: 'badctrl.custom', type: 'string', default: 'x', scope: 'app', section: 'badctrl', order: 10 },
        { owner: 'backend', key: 'badctrl.normal', type: 'bool', default: false, scope: 'app', section: 'badctrl', order: 20 },
      ],
      sections: [
        ...s.sections,
        { id: 'badlayout', order: 80, plugin: 'badlayout' },
        { id: 'badextra', order: 81, plugin: 'badextra' },
        { id: 'badctrl', order: 82, plugin: 'badctrl' },
      ],
    }));

    // 1. Crashing layout is isolated; Settings nav stays alive; 5 faults trip circuit breaker into suspended recovery UI.
    await act(async () => useStore.getState().openSettings({ page: 'badlayout' }));
    expect(ui.host.querySelector('.settings-nav')).not.toBeNull();
    expect(ui.host.querySelector('.plugin-error')?.textContent).toContain('layout boom');
    for (let i = 1; i < FAULT_THRESHOLD; i++) {
      expect(isPluginSuspended('badlayout')).toBe(false);
      await act(async () => ui.host.querySelector<HTMLButtonElement>('.plugin-error button')!.click());
    }
    expect(isPluginSuspended('badlayout')).toBe(true);
    const suspended = ui.host.querySelector('[data-plugin-suspended="badlayout"]')!;
    expect(suspended).not.toBeNull();
    expect(suspended.textContent).toContain(t('plugins.suspended', { plugin: t('plugins.gui.title') }));
    expect(suspended.querySelector('button')?.textContent).toContain(t('plugins.resume'));

    crashLayout = false;
    await act(async () => suspended.querySelector<HTMLButtonElement>('button')!.click());
    expect(isPluginSuspended('badlayout')).toBe(false);
    expect(ui.host.querySelector('.ok-layout')?.textContent).toBe('Recovered layout');

    // 2. Crashing extra is isolated while section header and setting rows keep rendering.
    await act(async () => useStore.getState().openSettings({ page: 'badextra' }));
    expect(ui.host.querySelector('[data-key="badextra.flag"]')).not.toBeNull();
    expect(ui.host.querySelector('.plugin-error')?.textContent).toContain('extra boom');

    // 3. Crashing custom setting control is isolated while sibling setting rows keep rendering.
    await act(async () => useStore.getState().openSettings({ page: 'badctrl' }));
    expect(ui.host.querySelector('[data-key="badctrl.custom"] .plugin-error')?.textContent).toContain('control boom');
    expect(ui.host.querySelector('[data-key="badctrl.normal"] [role=switch]')).not.toBeNull();
  });

  it('does not load disabled or plain-settings lazy plugins when browsing their Settings section', async () => {
    const plainLoad = vi.fn(async () => ({
      id: 'plainlazy',
      title: 'plugins.gui.title' as const,
      icon: Box,
      settings: { section: 'plainlazy' },
    }));
    const plainStub = lazyPlugin({ id: 'plainlazy', title: 'plugins.gui.title', icon: Box, settings: { section: 'plainlazy' } }, plainLoad);
    const implementation: PluginDef = {
      id: 'dislazy',
      title: 'plugins.gui.title',
      icon: Box,
      settings: { section: 'dislazy', layout: () => createElement('div', { className: 'loaded-settings' }) },
    };
    let finish!: (value: PluginDef) => void;
    const first = new Promise<PluginDef>((resolve) => {
      finish = resolve;
    });
    const disLoad = vi.fn(async () => implementation).mockReturnValueOnce(first);
    const disStub = lazyPlugin(
      {
        id: 'dislazy',
        title: 'plugins.gui.title',
        icon: Box,
        settings: { section: 'dislazy', hasLayout: true, hasExtra: true, controlKeys: ['dislazy.opt'] },
      },
      disLoad,
    );
    await act(async () => {
      definePlugins([...saved, plainStub, disStub]);
      useSettings.setState((s) => ({
        defs: [
          ...s.defs,
          { owner: 'backend', key: 'plugins.dislazy.enabled', type: 'bool', default: false, scope: 'app', section: 'plugins', order: 41 },
          { owner: 'backend', key: 'plainlazy.opt', type: 'bool', default: true, scope: 'app', section: 'plainlazy', order: 10 },
          { owner: 'backend', key: 'dislazy.opt', type: 'bool', default: true, scope: 'app', section: 'dislazy', order: 10 },
        ],
        sections: [...s.sections, { id: 'plainlazy', order: 83, plugin: 'plainlazy' }, { id: 'dislazy', order: 84, plugin: 'dislazy' }],
        values: { ...s.values, 'plugins.dislazy.enabled': { value: false, source: 'default' } },
      }));
    });

    await act(async () => useStore.getState().openSettings({ page: 'plainlazy' }));
    await act(async () => useStore.getState().openSettings({ page: 'dislazy' }));
    expect(plainLoad).not.toHaveBeenCalled();
    expect(disLoad).not.toHaveBeenCalled();
    const enabled = (value: boolean) =>
      act(async () => {
        useSettings.setState((s) => ({
          values: { ...s.values, 'plugins.dislazy.enabled': { value, source: 'global' } },
        }));
      });
    expect(ui.host.querySelector('[data-key="dislazy.opt"] [role="switch"]')).not.toBeNull();
    expect(ui.host.querySelector('.plugin-error')).toBeNull();
    await enabled(true);
    expect(disLoad).toHaveBeenCalledTimes(1);
    await enabled(false);
    await act(async () => finish(implementation));
    expect(ui.host.querySelector('.loaded-settings')).toBeNull();
    await enabled(true);
    expect(disLoad).toHaveBeenCalledTimes(2);
    expect(ui.host.querySelector('.loaded-settings')).not.toBeNull();
    expect(ui.host.querySelector('.plugin-error')).toBeNull();
  });
});
