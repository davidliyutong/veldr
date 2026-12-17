// @vitest-environment jsdom
//
// Custom prices editor (plugins/pricing/ui/PricesEditor.tsx): parsing,
// serialization, validation, sorting, add/remove with Undo, and unpriced model
// suggestions delivered via UnpricedModelsService.
import { fillInput } from '@workspace/ui/testing/input';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { withTestRoot } from '@test/teardown';
import { fakeSettingsApi } from '@test/settings';
import { withPlugins } from '@test/plugins';
import { t } from '@host/i18n';
import { UnpricedModelsService, type UnpricedModelsState } from '@host/services';
import { serviceRegistry } from '../../../../renderer/src/plugin-host/platform/services';
import { SettingsPage } from '../../../../renderer/src/components/SettingsPage';
import {
  applySettings,
  builtinDefaults,
  setSetting,
  useSettings,
  type SettingDef,
  type SettingState,
} from '../../../../renderer/src/core/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { MAX_PRICES } from '../../shared/contract.ts';
import { pricingPlugin } from '..';
import { parsePrices, rowProblem, serializePrices } from '../PricesEditor';

const pricingDefs: SettingDef[] = [
  {
    key: 'pricing.prices',
    type: 'list',
    item: 'string',
    default: [],
    scope: 'app',
    section: 'pricing',
    group: 'pricingCustom',
    order: 10,
  },
  {
    key: 'pricing.url',
    type: 'string',
    default: '',
    scope: 'app',
    section: 'pricing',
    group: 'pricingUpdates',
    order: 20,
    advanced: true,
  },
  {
    key: 'pricing.autoUpdate',
    type: 'bool',
    default: false,
    scope: 'app',
    section: 'pricing',
    group: 'pricingUpdates',
    order: 21,
  },
  { key: 'plugins.pricing.enabled', type: 'bool', default: true, scope: 'app', section: 'plugins', order: 39 },
];

const state = (): Record<string, SettingState> => {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
};

describe('PricesEditor', () => {
  withPlugins([pricingPlugin]);
  const ui = withTestRoot();
  const q = <T extends Element = HTMLElement>(s: string) => ui.host.querySelector<T>(s);
  const pricesRow = () => q('[data-key="pricing.prices"]')!;
  const priceHeads = () => [...pricesRow().querySelectorAll('[role="columnheader"] .ellipsis')].map((e) => e.textContent);
  const cell = (r: number, c: string) => pricesRow().querySelectorAll<HTMLInputElement>(`input[data-column="${c}"]`)[r]!;
  const enter = async (el: HTMLInputElement) =>
    act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const savedPrices = () => useSettings.getState().values['pricing.prices']?.value;
  const menuOn = async (el: Element) => {
    await act(
      async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
    );
    return (useMenu.getState().menu?.entries ?? []).filter(isItem);
  };

  const open = async (values = state()) => {
    useSettings.setState({
      loaded: true,
      defs: pricingDefs,
      sections: [
        { id: 'plugins', order: 65 },
        { id: 'pricing', order: 79, domain: 'ai', plugin: 'pricing' },
      ],
      values,
      problems: [],
      file: '',
    });
    await ui.renderAsync(createElement(SettingsPage));
    await act(async () => useStore.getState().openSettings({ page: 'pricing' }));
  };

  beforeEach(() => {
    useStore.setState({ toasts: [] });
    fakeSettingsApi();
    const existing = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/p/pricing') return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      return existing(url, init);
    });
  });

  afterEach(async () => {
    await act(async () => useStore.setState({ toasts: [] }));
    await act(async () => useStore.getState().openSettings(false));
    await ui.unmount();
    applySettings({ values: state(), problems: [] });
    vi.unstubAllGlobals();
  });

  it('parses, validates, and serializes price lines', () => {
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
    expect(rowProblem(row('', '1', '2'), [])).toBe('pricing.prices.error.model');
    expect(rowProblem(row('a b', '1', '2'), [])).toBe('pricing.prices.error.modelChars');
    expect(rowProblem(row('a', '1', '2'), [row('a', '1', '2')])).toBe('pricing.prices.error.twice');
    expect(rowProblem(row('a', '1', ''), [])).toBe('pricing.prices.error.required');
    expect(rowProblem(row('a', '-1', '2'), [])).toBe('pricing.prices.error.number');
    expect(rowProblem(row('a', '1', '2'), [])).toBeUndefined();

    expect(serializePrices([row('a', '1', '2', '0.1'), row('', '', ''), row('b', '1', '2', '', '1.25')])).toEqual([
      'a 1 0.1 2',
      'b 1 1 2 1.25',
    ]);
    expect(serializePrices([row('a', '1', '')])).toBeUndefined();
    expect(serializePrices([row('a', '1', '2'), row('a', '1', '2')])).toBeUndefined();
    expect(serializePrices([row('a b', '1', '2')])).toBeUndefined();
    expect(serializePrices([row('a', '-1', '2')])).toBeUndefined();
    expect(serializePrices(parsePrices(['a 1e3\u0085.125 2']))).toEqual(['a 1e3 .125 2']);
    expect(serializePrices([row('a', '0x12', '2')])).toBeUndefined();
    expect(serializePrices([row('a', '10001', '2')])).toBeUndefined();
    expect(serializePrices(Array.from({ length: 51 }, (_, i) => row(`m${i}`, '1', '2')))).toBeUndefined();
  });

  it('edits prices in place and suggests unpriced models via UnpricedModelsService', async () => {
    const useUnpriced = create<UnpricedModelsState>(() => ({ models: ['kimi-k9', 'grok-5', 'invalid model'] }));
    const reg = serviceRegistry.provide(UnpricedModelsService, { useUnpriced });
    try {
      const values = state();
      values['pricing.prices'] = { value: ['grok-5 3 0.75 9'], source: 'global' };
      await open(values);

      expect(pricesRow().querySelector('[role="grid"]')?.getAttribute('aria-label')).toBe(t('pricing.prices.table'));
      expect(priceHeads()).toEqual(['Model', 'Input', 'Output', 'Cache read', 'Cache write']);
      expect(['model', 'input', 'output', 'cached', 'cacheWrite'].map((c) => cell(0, c).value)).toEqual(['grok-5', '3', '9', '0.75', '']);
      expect(cell(0, 'cacheWrite').placeholder).toBe(t('pricing.prices.cacheWrite.placeholder'));

      // Edit in place
      await fillInput(cell(0, 'output'), '12');
      await enter(cell(0, 'output'));
      expect(savedPrices()).toEqual(['grok-5 3 0.75 12']);

      // Unpriced model suggestion (already priced and invalid model names filtered out)
      const offers = [...pricesRow().querySelectorAll('.pricing-suggest')].map((e) => e.textContent);
      expect(offers).toEqual(['kimi-k9']);
      await act(async () => pricesRow().querySelector<HTMLButtonElement>('.pricing-suggest')!.click());
      expect(cell(1, 'model').value).toBe('kimi-k9');
      expect(document.activeElement).toBe(cell(1, 'input'));

      // Incomplete row shows problem and does not save
      await fillInput(cell(1, 'input'), '2');
      await enter(cell(1, 'input'));
      expect(pricesRow().querySelector('[data-price-problem] [data-problem]')?.textContent).toBe(t('pricing.prices.error.required'));
      expect(pricesRow().querySelector('.pricing-problem-row')?.textContent).toBe('kimi-k9: ');
      expect(cell(1, 'model').getAttribute('aria-invalid')).toBe('true');
      expect(savedPrices()).toEqual(['grok-5 3 0.75 12']);

      await fillInput(cell(1, 'output'), '8');
      await enter(cell(1, 'output'));
      expect(savedPrices()).toEqual(['grok-5 3 0.75 12', 'kimi-k9 2 2 8']);
      expect(pricesRow().querySelector('[data-price-problem]')).toBeNull();

      // Remove via row context menu
      const items = await menuOn(cell(0, 'model').closest('[role="row"]')!);
      expect(items.map((i) => i.label)).toEqual([t('pricing.prices.remove', { model: 'grok-5' })]);
      await act(async () => items[0]!.run!());
      expect(savedPrices()).toEqual(['kimi-k9 2 2 8']);
    } finally {
      await act(async () => reg.dispose());
    }
  });

  it('shows no unpriced suggestions when UnpricedModelsService is absent', async () => {
    const values = state();
    values['pricing.prices'] = { value: ['grok-5 3 0.75 9'], source: 'global' };
    await open(values);
    expect(pricesRow().querySelectorAll('.pricing-suggest')).toHaveLength(0);
  });

  it('sorts without jumping while editing and adds a row from blank space', async () => {
    const values = state();
    values['pricing.prices'] = { value: ['b-model 5 5 5', 'a-model 1 1 9', 'c-model 3 3 3'], source: 'global' };
    await open(values);
    const models = () => [...pricesRow().querySelectorAll<HTMLInputElement>('input[data-column="model"]')].map((i) => i.value);
    expect(models()).toEqual(['b-model', 'a-model', 'c-model']);

    const sortBy = async (column: string) =>
      act(async () => pricesRow().querySelector<HTMLButtonElement>(`[data-sort-column="${column}"]`)!.click());
    await sortBy('model');
    expect(models()).toEqual(['a-model', 'b-model', 'c-model']);
    await sortBy('output');
    expect(models()).toEqual(['c-model', 'b-model', 'a-model']);
    await sortBy('output');
    expect(models()).toEqual(['a-model', 'b-model', 'c-model']);

    // Rename while sorted does not re-sort mid-edit
    await fillInput(cell(0, 'model'), 'z-model');
    expect(models()).toEqual(['z-model', 'b-model', 'c-model']);
    expect(savedPrices()).toEqual(['b-model 5 5 5', 'a-model 1 1 9', 'c-model 3 3 3']);

    // Blank menu adds a new row at the end and focuses model input
    const body = pricesRow().querySelector('[data-collection-rows]')!;
    const blank = await menuOn(body);
    expect(blank[0]?.label).toBe(t('pricing.prices.add'));
    await act(async () => blank[0]!.run!());
    expect(models()).toEqual(['z-model', 'b-model', 'c-model', '']);
    expect(document.activeElement).toBe(cell(3, 'model'));
  });

  it('removes a price with Delete and restores it via Undo', async () => {
    const values = state();
    values['pricing.prices'] = { value: ['a-model 1 1 1', 'b-model 2 2 2'], source: 'global' };
    await open(values);
    const row = cell(1, 'model').closest<HTMLElement>('[role="row"]')!;
    await act(async () => {
      row.focus();
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    });
    expect(savedPrices()).toEqual(['a-model 1 1 1']);

    const undo = useStore.getState().toasts.find((toast) => toast.kind === 'undo')?.action;
    expect(undo).toBeDefined();
    await act(async () => {
      undo!.run();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(savedPrices()).toEqual(['a-model 1 1 1', 'b-model 2 2 2']);
  });

  it('restores only deleted rows on Undo without overwriting later edits, duplicating, or exceeding MAX_PRICES', async () => {
    const values = state();
    values['pricing.prices'] = { value: ['a-model 1 1 1', 'b-model 2 2 2'], source: 'global' };
    await open(values);

    const deleteRow = async (idx: number) => {
      const row = cell(idx, 'model').closest<HTMLElement>('[role="row"]')!;
      await act(async () => {
        row.focus();
        row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      });
      return [...useStore.getState().toasts].reverse().find((toast) => toast.kind === 'undo')?.action;
    };
    const runUndo = async (action: { run(): void } | undefined) => {
      expect(action).toBeDefined();
      await act(async () => {
        action!.run();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // Delete b-model, then save edits to a-model and add c-model; Undo merges b-model back without clobbering them.
    const undoEdit = await deleteRow(1);
    expect(savedPrices()).toEqual(['a-model 1 1 1']);
    await act(async () => void (await setSetting('pricing.prices', ['a-model 9 9 9', 'c-model 3 3 3'])));
    await runUndo(undoEdit);
    expect(savedPrices()).toEqual(['a-model 9 9 9', 'b-model 2 2 2', 'c-model 3 3 3']);

    // If b-model was already re-added before Undo, Undo does not duplicate or overwrite it.
    const undoDup = await deleteRow(1);
    expect(savedPrices()).toEqual(['a-model 9 9 9', 'c-model 3 3 3']);
    await act(async () => void (await setSetting('pricing.prices', ['a-model 9 9 9', 'b-model 7 7 7', 'c-model 3 3 3'])));
    await runUndo(undoDup);
    expect(savedPrices()).toEqual(['a-model 9 9 9', 'b-model 7 7 7', 'c-model 3 3 3']);

    // If the table is already at MAX_PRICES, Undo fails and reports the full error toast.
    const undoFull = await deleteRow(1);
    const full = Array.from({ length: MAX_PRICES }, (_, i) => `m${i} 1 1 1`);
    await act(async () => void (await setSetting('pricing.prices', full)));
    await runUndo(undoFull);
    expect(savedPrices()).toEqual(full);
    expect(
      useStore
        .getState()
        .toasts.some((toast) => toast.kind === 'error' && toast.msg.includes(t('pricing.prices.full', { max: MAX_PRICES }))),
    ).toBe(true);
  });

  it('merges Undo against the latest saved prices after the editor unmounts', async () => {
    const values = state();
    values['pricing.prices'] = { value: ['a-model 1 1 1', 'b-model 2 2 2'], source: 'global' };
    await open(values);

    const row = cell(1, 'model').closest<HTMLElement>('[role="row"]')!;
    await act(async () => {
      row.focus();
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    });
    expect(savedPrices()).toEqual(['a-model 1 1 1']);
    const undo = [...useStore.getState().toasts].reverse().find((toast) => toast.kind === 'undo')?.action;
    expect(undo).toBeDefined();

    // Close the settings page so PricesEditor unmounts, then save newer values elsewhere.
    await act(async () => useStore.getState().openSettings(false));
    expect(q('[data-prices-editor]')).toBeNull();
    await act(async () => void (await setSetting('pricing.prices', ['a-model 9 9 9', 'c-model 3 3 3'])));

    await act(async () => {
      undo!.run();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(savedPrices()).toEqual(['a-model 9 9 9', 'b-model 2 2 2', 'c-model 3 3 3']);
  });

  it('restores deleted rows to drafts on Undo when an incomplete row prevented saving', async () => {
    const values = state();
    values['pricing.prices'] = { value: ['a-model 1 1 1', 'b-model 2 2 2'], source: 'global' };
    await open(values);
    const models = () => [...pricesRow().querySelectorAll<HTMLInputElement>('input[data-column="model"]')].map((i) => i.value);
    const deleteRow = async (idx: number) => {
      const row = cell(idx, 'model').closest<HTMLElement>('[role="row"]')!;
      await act(async () => {
        row.focus();
        row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      });
      return [...useStore.getState().toasts].reverse().find((toast) => toast.kind === 'undo')?.action;
    };
    const runUndo = async (action: { run(): void } | undefined) => {
      expect(action).toBeDefined();
      await act(async () => {
        action!.run();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // Add an incomplete draft row (only model name filled).
    await act(async () => pricesRow().querySelector<HTMLButtonElement>('[data-prices-add]')!.click());
    await fillInput(cell(2, 'model'), 'x-model');

    // Deleting b-model cannot save while x-model is incomplete; Undo must still restore b-model to drafts.
    const undoSaved = await deleteRow(1);
    expect(savedPrices()).toEqual(['a-model 1 1 1', 'b-model 2 2 2']);
    expect(models()).toEqual(['a-model', 'x-model']);
    await runUndo(undoSaved);
    expect(models()).toEqual(['a-model', 'b-model', 'x-model']);
    expect(savedPrices()).toEqual(['a-model 1 1 1', 'b-model 2 2 2']);

    // Completing x-model and saving preserves the restored b-model row.
    await fillInput(cell(2, 'input'), '4');
    await fillInput(cell(2, 'output'), '8');
    await enter(cell(2, 'output'));
    expect(savedPrices()).toEqual(['a-model 1 1 1', 'b-model 2 2 2', 'x-model 4 4 8']);
  });

  it('restores a deleted incomplete draft row on Undo without reporting pricing.prices.full', async () => {
    const values = state();
    values['pricing.prices'] = { value: ['a-model 1 1 1', 'b-model 2 2 2'], source: 'global' };
    await open(values);
    const models = () => [...pricesRow().querySelectorAll<HTMLInputElement>('input[data-column="model"]')].map((i) => i.value);

    await act(async () => pricesRow().querySelector<HTMLButtonElement>('[data-prices-add]')!.click());
    await fillInput(cell(2, 'model'), 'x-model');

    const row = cell(2, 'model').closest<HTMLElement>('[role="row"]')!;
    await act(async () => {
      row.focus();
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    });
    expect(models()).toEqual(['a-model', 'b-model']);
    const undo = [...useStore.getState().toasts].reverse().find((toast) => toast.kind === 'undo')?.action;
    expect(undo).toBeDefined();

    await act(async () => {
      undo!.run();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(models()).toEqual(['a-model', 'b-model', 'x-model']);
    expect(savedPrices()).toEqual(['a-model 1 1 1', 'b-model 2 2 2']);
    expect(useStore.getState().toasts.some((toast) => toast.kind === 'error')).toBe(false);
  });

  it('refuses Undo after the connection changes and reports a stale-undo error', async () => {
    const wasConnected = useStore.getState().connected;
    await act(async () => useStore.setState({ connected: true }));
    try {
      const values = state();
      values['pricing.prices'] = { value: ['a-model 1 1 1', 'b-model 2 2 2'], source: 'global' };
      await open(values);

      const row = cell(1, 'model').closest<HTMLElement>('[role="row"]')!;
      await act(async () => {
        row.focus();
        row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      });
      expect(savedPrices()).toEqual(['a-model 1 1 1']);
      const undo = [...useStore.getState().toasts].reverse().find((toast) => toast.kind === 'undo')?.action;
      expect(undo).toBeDefined();

      // Simulate a reconnect invalidating the captured write generation.
      await act(async () => useStore.setState({ connected: false }));
      await act(async () => useStore.setState({ connected: true }));

      await act(async () => {
        undo!.run();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(savedPrices()).toEqual(['a-model 1 1 1']);
      expect(useStore.getState().toasts.some((toast) => toast.kind === 'error' && toast.msg.includes(t('pricing.prices.undoStale')))).toBe(
        true,
      );
    } finally {
      await act(async () => useStore.setState({ connected: wasConnected }));
    }
  });
});
