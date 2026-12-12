// @vitest-environment jsdom
//
// The AI usage plugin's settings page (plugins/usage/SettingsPage.tsx): its
// own settings, then a list of the providers saying whether each is on; a
// provider's row opens its settings, whose heading leads back; the search,
// a row the tab is opened at and view-only pages work as on any page.
// The prices are the kit's Table: a row per model under the columns'
// headings, its fields edited in place, rows removed from their menus.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}), retry: () => {} } }));

import { SettingsPage } from '../components/SettingsPage';
import { applySettings, builtinDefaults, useSettings, type SettingDef, type SettingState } from '../settings';
import { useStore } from '../state/store';
import { t } from '../i18n';
import { usagePlugin } from '../plugins/usage';
import { providerPages } from '../plugins/usage/SettingsPage';
import { parsePrices, serializePrices } from '../plugins/usage/PricesEditor';
import { useUsage } from '../plugins/usage/state';
import { isItem, useMenu } from '../contextMenu';
import { fakeSettingsApi } from './fakeSettings';
import { withPlugins } from './fixtures';

const usage = (key: string, type: SettingDef['type'], group: string, order: number, extra: Partial<SettingDef> = {}): SettingDef => ({
  key,
  type,
  default: type === 'bool' ? true : type === 'list' ? [] : 'adaptive',
  scope: 'app',
  section: 'usage',
  group,
  order,
  ...extra,
});

// As backend/features/usage declares them.
const defs: SettingDef[] = [
  usage('usage.refresh', 'enum', 'usageRefresh', 10, { enum: ['manual', 'adaptive'] }),
  usage('usage.statusBar', 'bool', 'usageAlerts', 18),
  usage('usage.statusBarWindow', 'enum', 'usageAlerts', 19, { default: 'auto', enum: ['auto', '5h', '7d', 'both'] }),
  usage('usage.statusBarProvider', 'enum', 'usageAlerts', 20, {
    default: 'auto',
    enum: ['auto', 'claude', 'codex', 'grok', 'antigravity', 'kimi'],
  }),
  usage('usage.prices', 'list', 'usageSpend', 24, { item: 'string' }),
  usage('usage.providers.claude', 'bool', 'usageClaude', 30),
  usage('usage.claudeKeychain', 'bool', 'usageClaude', 31),
  usage('usage.providers.codex', 'bool', 'usageCodex', 34),
  usage('usage.codexHomes', 'list', 'usageCodex', 35, { item: 'string' }),
  usage('usage.providers.opencode', 'bool', 'usageOpencode', 54),
  { key: 'plugins.usage.enabled', type: 'bool', default: true, scope: 'app', section: 'plugins', order: 40 },
];

const state = (): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
};

describe('the AI usage settings page', () => {
  withPlugins([usagePlugin]);
  let host: HTMLElement;
  let root: Root;
  const q = <T extends Element = HTMLElement>(s: string) => host.querySelector<T>(s);
  const providerRow = (p: string) => q<HTMLButtonElement>(`.provider-row[data-provider="${p}"]`)!;
  const shown = (key: string) => q(`[data-key="${key}"]`) !== null;
  /** A provider's row as it reads: its name and whether it is on. */
  const says = (p: string) => [...providerRow(p).querySelectorAll('span:not(.ai-logo):not(.provider-row-text)')].map((s) => s.textContent);
  // Whether it is read: its switch says so, and nothing beside it repeats it.
  const switchOf = (p: string) => providerRow(p).querySelector('[role="switch"]')?.getAttribute('aria-checked');

  const open = async (view: { page?: string; row?: string }, values = state(), viewOnly = false) => {
    useSettings.setState({
      loaded: true,
      viewOnly,
      defs,
      sections: [
        { id: 'plugins', order: 65 },
        { id: 'usage', order: 68, plugin: 'usage' },
      ],
      values,
      problems: [],
      file: '',
    });
    await act(async () => root.render(createElement(SettingsPage)));
    await act(async () => useStore.getState().openSettings(view));
  };

  beforeEach(() => {
    fakeSettingsApi();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => useStore.getState().openSettings(false));
    await act(async () => root.unmount());
    host.remove();
    useUsage.setState({ cost: undefined });
    applySettings({ values: state(), problems: [] });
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
    expect(
      shown('usage.refresh') &&
        shown('usage.statusBar') &&
        shown('usage.statusBarWindow') &&
        shown('usage.statusBarProvider') &&
        shown('usage.prices'),
    ).toBe(true);
    // The providers' own settings are on their pages.
    expect(shown('usage.providers.claude') || shown('usage.claudeKeychain') || shown('usage.codexHomes')).toBe(false);
    const groups = [...host.querySelectorAll('.settings-group')].map((h) => h.textContent);
    expect(groups).toEqual([
      t('settings.group.usageRefresh'),
      t('settings.group.usageAlerts'),
      t('settings.group.usageSpend'),
      t('settings.group.usageProviders'),
    ]);
    const rows = [...host.querySelectorAll<HTMLElement>('.provider-row')];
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
    expect(host.querySelectorAll('[data-usage-provider-page] .settings-group')).toHaveLength(0);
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
    const nav = [...host.querySelectorAll<HTMLButtonElement>('.settings-nav button, nav button')].find(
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
    // A setting of no provider (the spend's link to the prices): the list.
    await act(async () => useStore.getState().openSettings({ page: 'usage', row: 'usage.prices' }));
    expect(q('[data-usage-provider-page]')).toBeNull();
    expect(q('[data-key="usage.prices"]')?.classList.contains('asked')).toBe(true);
  });

  it('finds a provider’s settings by search, rows as on any page', async () => {
    await open({ page: 'usage' });
    const input = q<HTMLInputElement>('.settings-search input')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'keychain');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(shown('usage.claudeKeychain')).toBe(true);
    expect(q('.provider-row')).toBeNull();
    // Under "AI Usage › Claude": its page and its provider's group.
    expect(q('.settings-section [data-crumb]')?.textContent).toBe(` › ${t('settings.group.usageClaude')}`);
  });

  /** The prices' row, its table's headings and a cell's field (r: as shown). */
  const pricesRow = () => q('[data-key="usage.prices"]')!;
  const priceHeads = () => [...pricesRow().querySelectorAll('[role="columnheader"] .ellipsis')].map((e) => e.textContent);
  const cell = (r: number, c: string) => pricesRow().querySelectorAll<HTMLInputElement>(`input[data-column="${c}"]`)[r]!;
  const typeIn = async (el: HTMLInputElement, v: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const enter = async (el: HTMLInputElement) =>
    act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const savedPrices = () => useSettings.getState().values['usage.prices']?.value;
  /** The items of a menu opened on el (a right click). */
  const menuOn = async (el: Element) => {
    await act(
      async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
    );
    return (useMenu.getState().menu?.entries ?? []).filter(isItem);
  };

  it('edits the prices in a table of rows under the columns’ headings', async () => {
    const values = state();
    values['usage.prices'] = { value: ['grok-5 3 0.75 9'], source: 'global' };
    useUsage.setState({ cost: { machines: { m: { files: 1, unpriced: ['kimi-k9', 'grok-5'] } } } as never });
    await open({ page: 'usage' }, values);
    expect(pricesRow().querySelector('[role="grid"]')?.getAttribute('aria-label')).toBe(t('usage.prices.table'));
    expect(priceHeads()).toEqual(['Model', 'Input', 'Output', 'Cache read', 'Cache write']);
    // The stored "model input cached output" in its columns.
    expect(['model', 'input', 'output', 'cached', 'cacheWrite'].map((c) => cell(0, c).value)).toEqual(['grok-5', '3', '9', '0.75', '']);
    expect(cell(0, 'cacheWrite').placeholder).toBe(t('usage.prices.cacheWrite.placeholder'));

    // Edited in place.
    await typeIn(cell(0, 'output'), '12');
    await enter(cell(0, 'output'));
    expect(savedPrices()).toEqual(['grok-5 3 0.75 12']);

    // A model the spend found without a price is offered; the one with a
    // row is not.
    const offers = [...pricesRow().querySelectorAll('.prices-suggest')].map((e) => e.textContent);
    expect(offers).toEqual(['kimi-k9']);
    await act(async () => pricesRow().querySelector<HTMLButtonElement>('.prices-suggest')!.click());
    expect(cell(1, 'model').value).toBe('kimi-k9');
    expect(document.activeElement).toBe(cell(1, 'input'));
    // Incomplete: marked and said under the table, not saved.
    await typeIn(cell(1, 'input'), '2');
    await enter(cell(1, 'input'));
    expect(pricesRow().querySelector('[data-price-problem] [data-problem]')?.textContent).toBe(t('usage.prices.error.required'));
    expect(pricesRow().querySelector('.prices-problem-row')?.textContent).toBe('kimi-k9: ');
    expect(cell(1, 'model').getAttribute('aria-invalid')).toBe('true');
    expect(savedPrices()).toEqual(['grok-5 3 0.75 12']);
    await typeIn(cell(1, 'output'), '8');
    await enter(cell(1, 'output'));
    // Cache read left empty: the input price.
    expect(savedPrices()).toEqual(['grok-5 3 0.75 12', 'kimi-k9 2 2 8']);
    expect(pricesRow().querySelector('[data-price-problem] [data-problem]')).toBeNull();

    // Removed at once from the row's menu.
    const items = await menuOn(cell(0, 'model').closest('[role="row"]')!);
    expect(items.map((i) => i.label)).toEqual([t('usage.prices.remove', { model: 'grok-5' })]);
    await act(async () => items[0]!.run!());
    expect(savedPrices()).toEqual(['kimi-k9 2 2 8']);
  });

  it('sorts the prices by a column without moving a row while it is edited, and adds one from the empty space', async () => {
    const values = state();
    values['usage.prices'] = { value: ['b-model 5 5 5', 'a-model 1 1 9', 'c-model 3 3 3'], source: 'global' };
    await open({ page: 'usage' }, values);
    const models = () => [...pricesRow().querySelectorAll<HTMLInputElement>('input[data-column="model"]')].map((i) => i.value);
    expect(models()).toEqual(['b-model', 'a-model', 'c-model']);
    const sortBy = async (column: string) =>
      act(async () => pricesRow().querySelector<HTMLButtonElement>(`[data-sort-column="${column}"]`)!.click());
    await sortBy('model');
    expect(models()).toEqual(['a-model', 'b-model', 'c-model']);
    expect(pricesRow().querySelector('[role="columnheader"][aria-sort="ascending"]')?.textContent).toBe('Model');
    await sortBy('output');
    expect(models()).toEqual(['c-model', 'b-model', 'a-model']);
    await sortBy('output');
    expect(models()).toEqual(['a-model', 'b-model', 'c-model']);
    // Renamed while sorted: it stays where it is until a header is pressed.
    await typeIn(cell(0, 'model'), 'z-model');
    expect(models()).toEqual(['z-model', 'b-model', 'c-model']);
    // Sorting changes nothing saved.
    expect(savedPrices()).toEqual(['b-model 5 5 5', 'a-model 1 1 9', 'c-model 3 3 3']);

    // The table's empty space adds a row, last, its model's field focused.
    const body = pricesRow().querySelector('[data-collection-rows]')!;
    const blank = await menuOn(body);
    expect(blank[0]?.label).toBe(t('usage.prices.add'));
    await act(async () => blank[0]!.run!());
    expect(models()).toEqual(['z-model', 'b-model', 'c-model', '']);
    expect(document.activeElement).toBe(cell(3, 'model'));
  });

  it('removes a price with Delete on its row, with Undo', async () => {
    const values = state();
    values['usage.prices'] = { value: ['a-model 1 1 1', 'b-model 2 2 2'], source: 'global' };
    await open({ page: 'usage' }, values);
    const row = cell(1, 'model').closest<HTMLElement>('[role="row"]')!;
    await act(async () => {
      row.focus();
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    });
    expect(savedPrices()).toEqual(['a-model 1 1 1']);
  });

  it('shows the prices without a way to change them when view only', async () => {
    const values = state();
    values['usage.prices'] = { value: ['a-model 1 1 1'], source: 'global' };
    await open({ page: 'usage' }, values, true);
    expect(cell(0, 'model').disabled).toBe(true);
    expect(pricesRow().querySelector('[data-prices-add]')).toBeNull();
    expect(pricesRow().querySelector('[data-row-menu]')).toBeNull();
  });

  it('reads and writes the prices’ lines', () => {
    expect(parsePrices(['a 1 0.1 2', ' b  1 0.1 2 1.25 ', ''])).toEqual([
      { model: 'a', input: '1', output: '2', cached: '0.1', cacheWrite: '' },
      { model: 'b', input: '1', output: '2', cached: '0.1', cacheWrite: '1.25' },
    ]);
    const row = (model: string, input: string, output: string, cached = '', cacheWrite = '') => ({
      model,
      input,
      output,
      cached,
      cacheWrite,
    });
    expect(serializePrices([row('a', '1', '2', '0.1'), row('', '', ''), row('b', '1', '2', '', '1.25')])).toEqual([
      'a 1 0.1 2',
      'b 1 1 2 1.25',
    ]);
    expect(serializePrices([row('a', '1', '')])).toBeUndefined();
    expect(serializePrices([row('a', '1', '2'), row('a', '1', '2')])).toBeUndefined();
    expect(serializePrices([row('a b', '1', '2')])).toBeUndefined();
    expect(serializePrices([row('a', '-1', '2')])).toBeUndefined();
    expect(serializePrices([row('a', '1e3', '2')])).toBeUndefined();
    expect(serializePrices([row('a', '10001', '2')])).toBeUndefined();
    expect(serializePrices(Array.from({ length: 51 }, (_, i) => row(`m${i}`, '1', '2')))).toBeUndefined();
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

  it('shows a read-only hub’s settings without letting them change', async () => {
    await open({ page: 'usage' }, state(), true);
    expect(providerRow('opencode').querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
    await act(async () => providerRow('opencode').click());
    // The row's switch cannot act (disabled, or aria-disabled with its reason).
    const own = q<HTMLButtonElement>('[data-key="usage.providers.opencode"] [role="switch"]')!;
    expect(own.disabled || own.getAttribute('aria-disabled') === 'true').toBe(true);
  });
});
