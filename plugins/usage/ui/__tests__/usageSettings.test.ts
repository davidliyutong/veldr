// @vitest-environment jsdom
//
// The AI usage plugin's settings page (plugins/usage/SettingsPage.tsx): its
// own settings, then a list of the providers saying whether each is on; a
// provider's row opens its settings, whose heading leads back; the search,
// the tab opens at the requested row.

import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

import { SettingsPage } from '../../../../renderer/src/components/SettingsPage';
import { builtinDefaults, useSettings, type SettingDef, type SettingState } from '../../../../renderer/src/core/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { t } from '@host/i18n';
import { usagePlugin } from '..';
import { providerPages } from '../SettingsPage';
import { useUsage } from '../state';
import { fakeSettingsApi } from '@test/settings';
import { withPlugins } from '@test/plugins';

const usage = (key: string, type: SettingDef['type'], group: string, order: number, extra: Partial<SettingDef> = {}): SettingDef => ({
  owner: 'backend',
  key,
  type,
  default: type === 'bool' ? true : type === 'list' ? [] : 'adaptive',
  scope: 'app',
  section: 'usage',
  group,
  order,
  ...extra,
});

// As plugins/usage declares them.
const defs: SettingDef[] = [
  usage('usage.refresh', 'enum', 'usageRefresh', 10, { enum: ['manual', 'adaptive'] }),
  usage('usage.statusBar', 'bool', 'usageAlerts', 18),
  usage('usage.statusBarWindow', 'enum', 'usageAlerts', 19, { default: 'auto', enum: ['auto', '5h', '7d', 'both'] }),
  usage('usage.statusBarProvider', 'enum', 'usageAlerts', 20, {
    default: 'auto',
    enum: ['auto', 'claude', 'codex', 'grok', 'antigravity', 'kimi'],
  }),
  usage('usage.providers.claude', 'bool', 'usageClaude', 30),
  usage('usage.claudeKeychain', 'bool', 'usageClaude', 31),
  usage('usage.providers.codex', 'bool', 'usageCodex', 34),
  usage('usage.codexHomes', 'list', 'usageCodex', 35, { item: 'string' }),
  usage('usage.providers.opencode', 'bool', 'usageOpencode', 54),
  { owner: 'backend', key: 'plugins.usage.enabled', type: 'bool', default: true, scope: 'app', section: 'plugins', order: 40 },
];

const state = (): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
};

describe('the AI usage settings page', () => {
  withPlugins([usagePlugin]);
  const ui = withTestRoot();
  const q = <T extends Element = HTMLElement>(s: string) => ui.host.querySelector<T>(s);
  const providerRow = (p: string) => q<HTMLButtonElement>(`.provider-row[data-provider="${p}"]`)!;
  const shown = (key: string) => q(`[data-key="${key}"]`) !== null;
  /** A provider's row as it reads: its name and whether it is on. */
  const says = (p: string) => [...providerRow(p).querySelectorAll('span:not(.ai-logo):not(.provider-row-text)')].map((s) => s.textContent);
  // Whether it is read: its switch says so, and nothing beside it repeats it.
  const switchOf = (p: string) => providerRow(p).querySelector('[role="switch"]')?.getAttribute('aria-checked');

  const open = async (view: { page: string; row?: string }, values = state()) => {
    useSettings.setState({
      loaded: true,
      defs,
      sections: [
        { id: 'plugins', order: 65 },
        { id: 'usage', order: 68, plugin: 'usage' },
      ],
      values,
      problems: [],
      file: '',
    });
    await ui.renderAsync(createElement(SettingsPage));
    await act(async () => useStore.getState().openSettings(view));
  };

  beforeEach(() => {
    fakeSettingsApi();
  });
  afterEach(async () => {
    await act(async () => useStore.getState().openSettings(false));
    await ui.unmount();
    useUsage.setState({ cost: undefined });
    useSettings.setState({ values: state(), problems: [] });
    vi.unstubAllGlobals();
  });

  it('groups each provider’s settings, its switch first', () => {
    expect(providerPages(defs).map((p) => [p.id, p.switch.key, p.defs.map((d) => d.key)])).toEqual([
      ['claude', 'usage.providers.claude', ['usage.providers.claude', 'usage.claudeKeychain']],
      ['codex', 'usage.providers.codex', ['usage.providers.codex', 'usage.codexHomes']],
      ['opencode', 'usage.providers.opencode', ['usage.providers.opencode']],
    ]);
  });

  it('lists the providers after the other settings, each saying whether it is on', async () => {
    const values = state();
    values['usage.providers.codex'] = { value: false, source: 'global' };
    values['usage.claudeKeychain'] = { value: false, source: 'global' };
    await open({ page: 'usage' }, values);
    expect(shown('usage.refresh') && shown('usage.statusBar') && shown('usage.statusBarWindow') && shown('usage.statusBarProvider')).toBe(
      true,
    );
    // The providers' own settings are on their pages.
    expect(shown('usage.providers.claude') || shown('usage.claudeKeychain') || shown('usage.codexHomes')).toBe(false);
    const groups = [...ui.host.querySelectorAll('.settings-group')].map((h) => h.textContent);
    expect(groups).toEqual([t('settings.group.usageRefresh'), t('settings.group.usageAlerts'), t('settings.group.usageProviders')]);
    const rows = [...ui.host.querySelectorAll<HTMLElement>('.provider-row')];
    expect(rows.map((r) => r.dataset.provider)).toEqual(['claude', 'codex', 'opencode']);
    expect(says('claude')).toEqual([t('usage.provider.claude')]);
    expect([switchOf('claude'), switchOf('codex')]).toEqual(['true', 'false']);
    expect(providerRow('codex').classList.contains('off')).toBe(true);
    // A changed setting of a provider marks its row, as a changed row is.
    expect(providerRow('claude').classList.contains('modified')).toBe(true);
    expect(providerRow('opencode').classList.contains('modified')).toBe(false);
  });

  it('opens a provider’s settings and goes back to the list', async () => {
    await open({ page: 'usage' });
    await act(async () => providerRow('claude').click());
    expect(q('[data-usage-provider-page]')?.getAttribute('data-usage-provider-page')).toBe('claude');
    // A page of its own: a Back button, the provider's name, and no header
    // of the plugin (its switch is on the first page).
    expect(q('[data-action="back"]')?.textContent?.trim()).toBe(t('aiProviders.back'));
    expect(q('.provider-page-title span:not(.ai-logo)')?.textContent).toBe(t('usage.provider.claude'));
    expect(q('[data-key="plugins.usage.enabled"], .plugin-header, .settings-plugin')).toBeNull();
    expect(shown('usage.providers.claude') && shown('usage.claudeKeychain')).toBe(true);
    expect(shown('usage.refresh') || shown('usage.codexHomes') || q('.provider-row') !== null).toBe(false);
    // The heading names the provider: no group heading of its own.
    expect(ui.host.querySelectorAll('[data-usage-provider-page] .settings-group')).toHaveLength(0);
    // Its switch, set here, shows in the list.
    await act(async () => q<HTMLButtonElement>('[data-key="usage.providers.claude"] [role="switch"]')!.click());
    await vi.waitFor(() => expect(useSettings.getState().values['usage.providers.claude']?.value).toBe(false));
    await act(async () => q<HTMLButtonElement>('[data-action="back"]')!.click());
    expect(q('[data-usage-provider-page]')).toBeNull();
    expect(switchOf('claude')).toBe('false');
  });

  it('shows the list again when AI Usage is chosen in the tab’s list', async () => {
    await open({ page: 'usage' });
    await act(async () => providerRow('codex').click());
    expect(q('[data-usage-provider-page]')?.getAttribute('data-usage-provider-page')).toBe('codex');
    const nav = [...ui.host.querySelectorAll<HTMLButtonElement>('.settings-nav button, nav button')].find(
      (b) => b.textContent?.trim() === t('settings.section.usage'),
    )!;
    await act(async () => nav.click());
    expect(q('[data-usage-provider-page]')).toBeNull();
    expect(providerRow('codex')).not.toBeNull();
  });

  it('opens at a provider’s setting on that provider’s page', async () => {
    await open({ page: 'usage', row: 'usage.codexHomes' });
    expect(q('[data-usage-provider-page]')?.getAttribute('data-usage-provider-page')).toBe('codex');
    expect(q('[data-key="usage.codexHomes"]')?.classList.contains('asked')).toBe(true);
    // A setting of no provider: returns to the list.
    await act(async () => useStore.getState().openSettings({ page: 'usage', row: 'usage.refresh' }));
    expect(q('[data-usage-provider-page]')).toBeNull();
    expect(q('[data-key="usage.refresh"]')?.classList.contains('asked')).toBe(true);
  });

  it('finds a provider’s settings by search, rows as on any page', async () => {
    await open({ page: 'usage' });
    const input = q<HTMLInputElement>('.settings-search input')!;
    await fillInput(input, 'keychain');
    expect(shown('usage.claudeKeychain')).toBe(true);
    expect(q('.provider-row')).toBeNull();
    // Under "AI Usage › Claude": its page and its provider's group.
    expect(q('.settings-section [data-crumb]')?.textContent).toBe(` › ${t('settings.group.usageClaude')}`);
  });

  it('toggles a provider directly from the first-level list without opening its sub-page', async () => {
    await open({ page: 'usage' });
    const sw = () => providerRow('codex').querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw().getAttribute('aria-checked')).toBe('true');
    await act(async () => sw().click());
    await vi.waitFor(() => expect(useSettings.getState().values['usage.providers.codex']?.value).toBe(false));
    expect(q('[data-usage-provider-page]')).toBeNull();
    expect(sw().getAttribute('aria-checked')).toBe('false');
    expect(providerRow('codex').classList.contains('off')).toBe(true);
  });
});
