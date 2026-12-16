// @vitest-environment jsdom
//
// The settings' search (components/settings/SettingsSearch.tsx): settings
// whose title matches come first, each run under "Page › Group"; what pages
// show besides rows (a core page's tabs, a plugin's extra) finds its page;
// and the rows of settings a panel's button sets over in this browser say
// so with a way back (localOverrides.ts), as do the machines' pages their
// links to each other (settings/MachinesArea.tsx).

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

import { t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import { localOverride, localOverridesChanged, registerLocalOverride } from '../../plugin-host/localOverrides';
import { mountResidents } from '../../plugin-host/platform/resident';
import { MachinesLinks } from '../../../../plugins/machines/ui/MachinesArea';
import {
  registerCoreControl,
  registerCorePage,
  registerSectionExtension,
  useCoreControls,
  useCorePages,
  settingsPages,
  type CorePage,
  type Page,
} from '../../plugin-host/settingsCatalog';
import { SettingRow } from '../../components/settings/SettingRow';
import { searchPages, searchRows, SettingsSearchResults } from '../../components/settings/SettingsSearch';
import type { PluginDef } from '../../plugin-host/api';
import { definePlugins } from '../../plugin-host/registry';
import { useSettings, type Section, type SettingDef } from '../../core/settings';
import { loadPref, savePref, useStore } from '../../state/store';
import { registerExplorerOverrides } from '../../../../plugins/files/ui/overrides';
import { DisposableStore } from '../../plugin-host/platform';

const sections: Section[] = [
  { id: 'appearance', order: 10, domain: 'general' },
  { id: 'terminal', order: 30, domain: 'terminal' },
  { id: 'files', order: 61, domain: 'plugins', plugin: 'files' },
  { id: 'vault', order: 68, domain: 'plugins', plugin: 'vault' },
  { id: 'remote', order: 80, domain: 'remote' },
];

const defs: SettingDef[] = [
  { key: 'appearance.uiFontSize', type: 'number', default: 13, scope: 'app', section: 'appearance', order: 5 },
  { key: 'terminal.lineHeight', type: 'number', default: 1.2, scope: 'app', section: 'terminal', group: 'text', order: 10 },
  { key: 'terminal.fontSize', type: 'number', default: 13, scope: 'app', section: 'terminal', group: 'text', order: 20 },
  { key: 'files.showHidden', type: 'bool', default: false, scope: 'app', section: 'files', order: 10, owner: 'ui' },
];

const icon = (() => null) as unknown as PluginDef['icon'];
const plugins: PluginDef[] = [
  { id: 'files', title: 'files.title', icon, settings: { section: 'files' } },
  {
    id: 'vault',
    title: 'plugins.vault.title',
    icon,
    settings: { section: 'vault', items: [{ label: 'vault.guard.title', keywords: ['Touch ID'] }] },
  },
];
const remote: CorePage = {
  id: 'remote',
  domain: 'remote',
  order: 80,
  label: () => t('settings.section.remote'),
  component: () => null,
  sections: ['remote'],
  items: [{ label: 'remote.tab.pairing', row: 'pairing' }],
};

const pages = (): Page[] => settingsPages({ shown: sections, all: sections, plugins, core: [remote] });
const ctx = { core: [remote], plugins, allSections: sections };

const ui = withTestRoot();

beforeEach(() => {
  useSettings.setState({ loaded: true, defs, sections, values: {}, problems: [] });
});

afterEach(async () => {
  await ui.unmount();
  useStore.setState({ hiddenStatusWidgets: [] });
  savePref('files.hidden', null);
});

describe('settings search', () => {
  it('lists the settings whose title matches first, then in the navigation’s order, in runs of one page and group', () => {
    const runs = searchRows(defs, pages(), (s) => s, 'font');
    expect(runs.map((r) => [r.page, r.group ?? '', r.defs.map((d) => d.key)])).toEqual([
      // "Font size": its title.
      ['terminal', 'text', ['terminal.fontSize']],
      // The interface's text size (its key's name) on General's page before
      // the line height (its description) on the Terminal's.
      ['appearance', '', ['appearance.uiFontSize']],
      ['terminal', 'text', ['terminal.lineHeight']],
    ]);
    expect(searchRows(defs, pages(), (s) => s, 'nothing like it')).toEqual([]);
  });

  it('keeps the latest registration of a descriptor when its previous owner is disposed', () => {
    const control = { id: 'example', matches: () => false, component: () => null };
    const page = { ...remote, id: 'example' };
    const extension = { items: [{ label: 'settings.section.terminal' as const, keywords: ['example keyword'] }] };
    const register = () =>
      mountResidents((plan) => {
        registerCorePage(plan, page);
        registerCoreControl(plan, control);
        registerSectionExtension(plan, 'terminal', extension);
      });
    const previous = register();
    const current = register();
    try {
      previous();
      expect(useCorePages.getState().list.filter((p) => p.id === page.id)).toHaveLength(1);
      expect(useCoreControls.getState().list.filter((p) => p.id === control.id)).toHaveLength(1);
      expect(searchPages(pages(), plugins, ctx, 'example keyword')).toHaveLength(1);
    } finally {
      current();
    }
    expect(searchPages(pages(), plugins, ctx, 'example keyword')).toHaveLength(0);
  });

  it('finds what pages show besides rows, named after their page', () => {
    const found = searchPages(pages(), plugins, ctx, 'touch id');
    expect(found).toEqual([
      // Not named by the query: found by its keyword.
      expect.objectContaining({ page: 'vault', label: t('vault.guard.title'), crumb: t('plugins.vault.title'), titled: false }),
    ]);
    const pairing = searchPages(pages(), plugins, ctx, t('remote.tab.pairing'));
    expect(pairing[0]).toMatchObject({ page: 'remote', row: 'pairing', crumb: t('settings.section.remote'), titled: true });
    // A page named by the query comes before an item found on it.
    const remotes = searchPages(pages(), plugins, ctx, t('settings.section.remote'));
    expect(remotes[0]).toMatchObject({ key: 'remote', titled: true });
    expect(remotes.slice(1).every((r) => r.page === 'remote' && !r.titled)).toBe(true);
  });

  it('shows each run under "Page › Group" and opens the page from it', async () => {
    const go = vi.fn();
    await ui.renderAsync(
      createElement(SettingsSearchResults, {
        query: 'font',
        pages: pages(),
        allSections: sections,
        allDefs: defs,
        defs,
        plugins,
        machine: undefined,
        labelCtx: ctx,
        onNavigate: go,
        onOpenShortcuts: () => {},
      }),
    );
    const headings = [...ui.host.querySelectorAll('.settings-section h3')].map((h) => h.textContent);
    expect(headings).toEqual([
      `${t('settings.section.terminal')} › ${t('settings.group.text')}`,
      t('settings.section.appearance'),
      `${t('settings.section.terminal')} › ${t('settings.group.text')}`,
    ]);
    // A run of one row opens its page at that row.
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.settings-section h3 button')!.click());
    expect(go).toHaveBeenCalledWith('terminal', 'terminal.fontSize');
  });
});

describe('settings overridden in this browser', () => {
  const row = (d: SettingDef) =>
    ui.renderAsync(createElement(SettingRow, { d, state: useSettings.getState().values[d.key], problems: [] }));

  it('says so on the row of a setting a panel’s button set over, with a way back', async () => {
    const overrides = new DisposableStore();
    registerExplorerOverrides({ onDeactivate: (fn) => overrides.addFn(fn) });
    onTestFinished(() => overrides.dispose());
    const d = defs.find((x) => x.key === 'files.showHidden')!;
    await row(d);
    expect(ui.host.querySelector('[data-local-override]')).toBeNull();
    // The explorer's button: this browser shows hidden files.
    savePref('files.hidden', true);
    await act(async () => localOverridesChanged());
    const note = ui.host.querySelector('[data-local-override]')!;
    expect(note.textContent).toContain(t('settings.localOverride', { value: t('settings.on') }));
    await act(async () => note.querySelector<HTMLButtonElement>('button')!.click());
    expect(loadPref('files.hidden', 'unset')).toBeNull();
    expect(ui.host.querySelector('[data-local-override]')).toBeNull();
  });

  it('says nothing while this browser’s value is the setting’s', () => {
    let v: boolean | undefined = true;
    const off = registerLocalOverride({ key: 'demo.flag', value: () => v, reset: () => (v = undefined) });
    expect(localOverride('demo.flag', true)).toBeUndefined();
    expect(localOverride('demo.flag', false)).toMatchObject({ value: true });
    localOverride('demo.flag', false)!.reset();
    expect(localOverride('demo.flag', false)).toBeUndefined();
    off();
  });

  it('counts a status bar item hidden here as its setting set over', () => {
    definePlugins([
      {
        id: 'demo',
        title: 'plugins.title',
        icon,
        statusItems: [{ id: 'demo.item', title: 'plugins.title', component: () => null, setting: 'demo.statusBar' }],
      } as unknown as PluginDef,
    ]);
    expect(localOverride('demo.statusBar', true)).toBeUndefined();
    useStore.setState({ hiddenStatusWidgets: ['demo.item'] });
    const o = localOverride('demo.statusBar', true)!;
    expect(o.value).toBe(false);
    // Hidden while the setting is off too: nothing to say.
    expect(localOverride('demo.statusBar', false)).toBeUndefined();
    o.reset();
    expect(useStore.getState().hiddenStatusWidgets).not.toContain('demo.item');
  });
});

describe('the machines’ area', () => {
  it('links each of its pages to the others', async () => {
    useStore
      .getState()
      .setMachines([
        { id: 'a', label: 'ws-0', kind: 'ssh', status: 'ready' } as unknown as MachineState,
        { id: 'b', label: 'ws-1', kind: 'ssh', status: 'ready' } as unknown as MachineState,
      ]);
    useSettings.setState({
      defs: [{ key: 'history.capture', type: 'bool', default: false, scope: 'machine', section: 'history', order: 1 }],
    });
    const links = () => [...ui.host.querySelectorAll<HTMLButtonElement>('[data-machines-links] button')].map((b) => b.dataset.link);
    await ui.renderAsync(createElement(MachinesLinks, { here: 'all' }));
    expect(links()).toEqual(['one', 'diff']);
    await ui.renderAsync(createElement(MachinesLinks, { here: 'diff' }));
    expect(links()).toEqual(['all', 'one']);
    await ui.renderAsync(createElement(MachinesLinks, { here: 'one', machine: 'a' }));
    expect(links()).toEqual(['all', 'one', 'diff']);
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-link="all"]')!.click());
    expect(useStore.getState().settingsTab?.view).toMatchObject({ page: 'machines' });
    expect(useStore.getState().settingsTab?.view.machine).toBeUndefined();
  });
});
