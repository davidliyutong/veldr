// @vitest-environment jsdom
//
// Settings › AI (plugins/providers/ui): the providers' list and pages, the shared
// model boxes, the one picker that chooses a purpose's provider and model
// together, and how a provider's failure reads.

import { emitReconnect } from '@host/reconnect';
import { dispatchInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../../../renderer/src/lib/conn', () => ({
  conn: { setTheme: () => {}, retry: vi.fn() },
}));

import { setLocale, t } from '../../../../renderer/src/i18n';
import { AiPage } from '../AiPage';
import { ModelChecklist } from '../ModelChecklist';
import { ModelPicker } from '../ModelPicker';
import { providersWork } from '../work';
import { providerCommands } from '../commands';
import { installDiscovery } from '../discovery';
import { purposeTitle } from '@host/aiLabels';
import {
  beginModelsLoad,
  beginModelsRefresh,
  discoveredModels,
  failModels,
  invalidateProviderModels,
  modelKey,
  ProviderError,
  providerErrorText,
  providersApi,
  providersMessage,
  receiveModels,
  useProviders,
} from '@host/owned/providers';
import { ProviderPanels } from '../ProviderPanels';
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';
import { registerProviderPanel } from '@host/providerPanels';
import { StatusBadge } from '@workspace/ui';
import type { ProviderModelsResponse, ProviderView, ProvidersResponse } from '../../shared/contract.ts';
import type { MachineState } from '@host/machine';
import { useSettings } from '@host/settings';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { useDialog } from '@workspace/ui/dialogState';
import { useStore } from '../../../../renderer/src/state/store';
import { machineState, seedMachines, settle } from '@test/hub';
import { agent, testProvider } from '@test/providers';
import { stubPlugin, withPlugins } from '@test/plugins';
import { tooltipText } from '@workspace/ui/testing';

const ui = withTestRoot();
let calls: { method: string; url: string; body?: unknown }[];
let list: ProvidersResponse;

const api = (o: Partial<ProviderView> & { id: string }): ProviderView =>
  testProvider({
    type: 'openai',
    name: o.id,
    caps: ['text'],
    baseUrl: 'https://api.openai.com/v1',
    modelRevision: 'source',
    key: { set: true, hint: 'sk-…abcd' },
    ...o,
  });

beforeEach(() => {
  // The page's tab and the provider open are remembered: each test starts afresh.
  localStorage.clear();
  setLocale('en');
  calls = [];
  list = {
    rev: 1,
    providers: [api({ id: 'work', name: 'Work' }), agent('claude', { caps: ['chat:claude', 'text'] })],
    purposes: [
      {
        id: 'ai.commit',
        plugin: 'ai',
        needs: 'text',
        key: 'purpose.ai.commit',
        value: '',
        allowDefault: true,
        allowLast: false,
      },
      {
        id: 'chat.claude',
        plugin: 'chat',
        needs: 'chat:claude',
        key: 'purpose.chat.claude',
        value: 'claude/',
        allowDefault: true,
        allowLast: true,
      },
    ],
    addable: [
      { type: 'openai' },
      { type: 'anthropic' },
      { type: 'openai-compatible' },
      { type: 'agent', kind: 'claude', exists: true },
      { type: 'local' },
    ],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url: String(url), body });
      const u = String(url);
      if (u === '/api/p/providers' && method === 'GET') return Response.json(list);
      if (u === '/api/p/providers' && method === 'POST') {
        const { name, type } = body as Pick<ProviderView, 'name' | 'type'>;
        return Response.json(api({ id: 'local-llm', name, type, key: { set: false } }));
      }
      if (u.endsWith('/models') && method === 'GET') {
        const entry = list.providers.find((p) => p.id === u.split('/').at(-2));
        const ids = new Set(['gpt-5-mini', 'gpt-5', ...(entry?.manualModels ?? []), ...(entry?.visibleModels ?? [])]);
        return Response.json({ models: [...ids].map((id) => ({ id })), discoveredCount: 2 });
      }
      if (method === 'POST' && u.includes('/models?')) return Response.json({ models: [{ id: 'new' }], discoveredCount: 1 });
      if (method === 'PUT' && u.includes('/work/key?'))
        return Response.json(api({ id: 'work', editRevision: 'rotated', modelRevision: 'new-source' }));
      if (method === 'PATCH') {
        const id = u.split('?')[0]!.split('/').pop()!;
        const cur = list.providers.find((p) => p.id === id)!;
        if (new URL(u, 'http://localhost').searchParams.get('expectedRevision') !== cur.editRevision)
          return Response.json({ error: 'provider_changed' }, { status: 409 });
        const saved = {
          ...cur,
          ...(body as object),
          editRevision: cur.editRevision === 'before' ? 'after' : 'restored',
        };
        list.providers = list.providers.map((p) => (p.id === id ? saved : p));
        return Response.json(saved);
      }
      if (u === '/api/backend/settings' && method === 'PUT') return Response.json({ defsRev: 0, values: useSettings.getState().values });
      return Response.json({});
    }),
  );
  useSettings.setState({
    values: {},
    loaded: true,
  });
});

afterEach(async () => {
  await ui.unmount();
  providersWork.retire();
  document.querySelectorAll('.picker').forEach((e) => e.remove());
  useStore.setState({ toasts: [] });
  useDialog.setState({ current: undefined });
  useStore.getState().openSettings(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flush = async () => {
  await act(settle);
  await act(settle);
};

function type(input: HTMLInputElement, value: string) {
  dispatchInput(input, value);
}

async function renderPage(row?: string, visit = 0) {
  if (row) useStore.getState().openSettings({ page: 'aiproviders', row });
  await ui.renderAsync(createElement(AiPage, { visit, section: () => null }));
  await flush();
}

async function renderPicker(value: string, canAdd = false) {
  await act(async () => useProviders.getState().load());
  const onChange = vi.fn();
  await ui.renderAsync(createElement(ModelPicker, { purpose: list.purposes[0]!, value, canAdd, onChange }));
  await flush();
  return onChange;
}

async function announceChange() {
  await act(async () => {
    providersMessage({ t: 'changed', rev: list.rev });
    await settle();
  });
  await flush();
}

it('sends the version displayed and ignores late receipts when another window already replaced the entry', async () => {
  const previous = api({ id: 'work', editRevision: 'first' });
  const current = api({
    id: 'work',
    editRevision: 'latest',
    name: 'Replacement',
  });
  list.providers = [current];
  useProviders.setState({ loaded: true, providers: [current] });
  await providerCommands.remove(previous);
  expect(calls[0]).toMatchObject({
    method: 'DELETE',
    url: '/api/p/providers/work?expectedRevision=first',
  });
  useProviders.getState().put({ ...previous, editRevision: 'middle' }, previous);
  expect(useProviders.getState().providers).toEqual([current]);
  await flush();
  expect(useProviders.getState().providers).toEqual([current]);
});

describe('ModelChecklist', () => {
  const showChecklist = (models: { id: string }[], visible: string[], onChange: (ids: string[]) => void) =>
    ui.renderAsync(createElement(ModelChecklist, { models, visible, onChange }));

  const row = (id: string) => ui.host.querySelector<HTMLElement>(`[role=row][data-sel-id="${CSS.escape(id)}"]`)!;
  const rows = () => Array.from(ui.host.querySelectorAll<HTMLElement>('[data-model-checklist] [role=row][data-sel-id]'));
  const checkedIds = () =>
    rows()
      .filter((r) => r.getAttribute('aria-selected') === 'true')
      .map((r) => r.getAttribute('data-sel-id'));
  const shiftClick = (el: HTMLElement) =>
    el.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        shiftKey: true,
      }),
    );

  it('is a list always in the selection mode: a row checks, the bar has Select All with its name and no Done', async () => {
    const onChange = vi.fn();
    const models = ['a', 'b', 'c'].map((id) => ({ id }));
    await showChecklist(models, ['a'], onChange);
    expect(ui.host.querySelector('[data-model-checklist] [data-collection="list"][data-selecting]')).not.toBeNull();
    expect(ui.host.querySelectorAll('[data-model-checklist] [data-check]').length).toBe(3);
    const bar = ui.host.querySelector('[data-model-checklist] .ui-selection-bar')!;
    expect(bar.textContent).toContain(t('ui.selection.all'));
    expect(bar.querySelector('[data-selection-done]')).toBeNull();
    expect(checkedIds()).toEqual(['a']);
    // Select All names every model; unticked, the last one is kept.
    await act(async () => bar.querySelector<HTMLInputElement>('[data-select-all]')!.click());
    expect(onChange).toHaveBeenLastCalledWith(['a', 'b', 'c']);
    await showChecklist(models, ['a', 'b', 'c'], onChange);
    const calls = onChange.mock.calls.length;
    await act(async () => ui.host.querySelector<HTMLInputElement>('[data-select-all]')!.click());
    expect(onChange.mock.calls.length).toBe(calls);
    expect(ui.host.textContent).toContain(t('providers.models.keepOne'));
  });

  it('takes a range of rows with Shift, from the last one clicked, on or off as the row clicked', async () => {
    const onChange = vi.fn();
    const models = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
    await showChecklist(models, ['a'], onChange);
    await act(async () => row('b').click());
    expect(onChange).toHaveBeenLastCalledWith(['a', 'b']);
    await showChecklist(models, ['a', 'b'], onChange);
    await act(async () => void shiftClick(row('d')));
    expect(onChange).toHaveBeenLastCalledWith(['a', 'b', 'c', 'd']);
    // Unticking with Shift takes the range out.
    await showChecklist(models, ['a', 'b', 'c', 'd'], onChange);
    await act(async () => void shiftClick(row('b')));
    expect(onChange).toHaveBeenLastCalledWith(['a']);
  });

  it('shows every model with an empty list, keeps one shown as saved, and shows later models only by its switch', async () => {
    const onChange = vi.fn();
    const models = [{ id: 'a' }, { id: 'b' }];
    await showChecklist(models, [], onChange);
    const follow = () => ui.host.querySelector<HTMLButtonElement>('.model-checklist-follow [role=switch]')!;
    expect(checkedIds()).toEqual(['a', 'b']);
    expect(follow().getAttribute('aria-checked')).toBe('true');
    await act(async () => row('a').click());
    expect(onChange).toHaveBeenLastCalledWith(['b']);
    await showChecklist(models, ['b'], onChange);
    expect(follow().getAttribute('aria-checked')).toBe('false');
    // Hiding the last one is refused on the spot: the rows stay as saved.
    const calls = onChange.mock.calls.length;
    await act(async () => row('b').click());
    expect(ui.host.textContent).toContain(t('providers.models.keepOne'));
    expect(onChange.mock.calls.length).toBe(calls);
    expect(checkedIds()).toEqual(['b']);
    // Checking every model names them: later ones stay hidden until the switch says otherwise.
    await act(async () => row('a').click());
    expect(onChange).toHaveBeenLastCalledWith(['a', 'b']);
    await act(async () => follow().click());
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('keeps the boxes of the models a filter hides: Select All takes the shown ones', async () => {
    const onChange = vi.fn();
    const models = ['gpt-5', 'gpt-5-mini', 'o3', 'o4-mini', 'claude-x', 'claude-y', 'claude-z'].map((id) => ({ id }));
    await showChecklist(models, ['o3'], onChange);
    const filter = ui.host.querySelector<HTMLInputElement>('.model-checklist-filter')!;
    await act(async () => type(filter, 'claude'));
    expect(rows().map((r) => r.getAttribute('data-sel-id'))).toEqual(['claude-x', 'claude-y', 'claude-z']);
    // Filtering alone changes nothing.
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => ui.host.querySelector<HTMLInputElement>('[data-select-all]')!.click());
    expect(onChange).toHaveBeenLastCalledWith(['o3', 'claude-x', 'claude-y', 'claude-z']);
  });

  it('says why the list is busy, and removes a model added by hand from its row', async () => {
    const onChange = vi.fn();
    const onRemoveManual = vi.fn();
    const props = { models: [{ id: 'a' }, { id: 'mine' }], visible: [], manual: ['mine'], onChange, onRemoveManual };
    await ui.renderAsync(createElement(ModelChecklist, { ...props, disabledReason: 'running' }));
    await act(async () => row('a').click());
    expect(onChange).not.toHaveBeenCalled();
    expect(ui.host.textContent).toContain(t('ui.disabled.running'));
    // No changes while busy.
    expect(ui.host.querySelector('[data-remove-model]')).toBeNull();
    expect(ui.host.querySelector('.model-checklist-add')).toBeNull();
    await ui.renderAsync(createElement(ModelChecklist, props));
    expect(row('a').querySelector('[data-remove-model]')).toBeNull();
    const remove = row('mine').querySelector<HTMLButtonElement>('[data-remove-model]')!;
    expect(remove.getAttribute('aria-label')).toBe(t('providers.models.removeManual'));
    await act(async () => remove.click());
    expect(onRemoveManual).toHaveBeenCalledWith('mine');
    // Its click is the button's, not the row's.
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reads loading, refreshing, fetchedAt and error directly from catalog state', async () => {
    const onChange = vi.fn();
    const onRefresh = vi.fn();
    const models = [{ id: 'gpt-5' }];
    const ready = receiveModels({ models, discoveredCount: 1, fetchedAt: '2026-01-02T03:04:00Z' });

    await ui.renderAsync(createElement(ModelChecklist, { models: [], catalog: beginModelsLoad(), visible: [], onChange, onRefresh }));
    expect(ui.host.textContent).toContain(t('providers.models.loading'));

    const refreshing = beginModelsRefresh(ready);
    await ui.renderAsync(createElement(ModelChecklist, { models, catalog: refreshing, visible: [], onChange, onRefresh }));
    const refreshBtn = ui.host.querySelector<HTMLButtonElement>('.model-checklist-head button')!;
    expect(refreshBtn.textContent).toContain(t('providers.models.refreshing'));
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(ui.host.querySelector('.model-checklist-meta')?.textContent).toContain(t('providers.models.count', { shown: 1, total: 1 }));
    expect(ui.host.querySelector('[role=alert]')).toBeNull();

    const errored = failModels(refreshing, 'upstream failed');
    await ui.renderAsync(createElement(ModelChecklist, { models, catalog: errored, visible: [], onChange, onRefresh }));
    expect(ui.host.querySelector('[role=alert]')?.textContent).toBe('upstream failed');
    expect(ui.host.querySelector<HTMLButtonElement>('.model-checklist-head button')?.textContent).toContain(t('providers.models.refresh'));
    expect(ui.host.querySelector('.model-checklist-meta')?.textContent).toContain(t('providers.models.count', { shown: 1, total: 1 }));
  });
});

describe('ModelPicker', () => {
  it('lists the shown models of the providers that can serve the purpose and writes provider and model together', async () => {
    const onChange = await renderPicker('');
    await act(async () => (ui.host.querySelector('.picker-button') as HTMLButtonElement).click());
    const rows = Array.from(document.querySelectorAll('.picker [role=option]')).map((r) => r.textContent);
    expect(rows.some((r) => r?.includes('gpt-5-mini'))).toBe(true);
    // The agent's own default is offered for the agent only.
    expect(rows.filter((r) => r?.includes(t('providers.picker.default'))).length).toBe(1);
    const pick = Array.from(document.querySelectorAll<HTMLElement>('.picker [role=option]')).find((r) =>
      r.textContent?.includes('gpt-5-mini'),
    )!;
    await act(async () => pick.click());
    expect(onChange).toHaveBeenCalledWith('work/gpt-5-mini');
  });

  it('keeps a value no longer offered listed and marked', async () => {
    await renderPicker('gone/old-model');
    expect(ui.host.querySelector('.picker-button')?.textContent).toContain('old-model');
  });

  it('completes onCreate and invokes onChange even after ModelPicker unmounts, and toasts failures when unmounted', async () => {
    let resolvePatch!: (v: ProviderView) => void;
    let rejectPatch!: (e: Error) => void;
    const firstPatch = new Promise<ProviderView>((res) => {
      resolvePatch = res;
    });
    const secondPatch = new Promise<ProviderView>((_res, rej) => {
      rejectPatch = rej;
    });
    const updateSpy = vi.spyOn(providerCommands, 'update').mockReturnValueOnce(firstPatch).mockReturnValueOnce(secondPatch);

    // 1. Unmount while update is in flight -> onChange still fires when update resolves.
    const onChange = await renderPicker('work/gpt-5-mini', true);
    await act(async () => (ui.host.querySelector('.picker-button') as HTMLButtonElement).click());
    const input = document.querySelector<HTMLInputElement>('.picker input')!;
    await act(async () => type(input, 'late-model'));
    const add = Array.from(document.querySelectorAll<HTMLElement>('.picker [role=option]')).find((r) =>
      r.textContent?.includes(t('providers.picker.addUse', { model: 'late-model', provider: 'Work' })),
    )!;
    await act(async () => add.click());
    expect(updateSpy).toHaveBeenCalledTimes(1);

    await ui.unmount();
    const saved = { ...list.providers[0]!, manualModels: ['late-model'], editRevision: 'after' };
    useProviders.setState({ providers: [saved, list.providers[1]!] });
    await act(async () => {
      resolvePatch(saved);
      await settle();
    });
    expect(onChange).toHaveBeenCalledWith('work/late-model');

    // 2. Unmount while update is in flight and it rejects -> error toast emitted.
    await renderPicker('work/gpt-5-mini', true);
    await act(async () => (ui.host.querySelector('.picker-button') as HTMLButtonElement).click());
    const input2 = document.querySelector<HTMLInputElement>('.picker input')!;
    await act(async () => type(input2, 'failing-model'));
    const add2 = Array.from(document.querySelectorAll<HTMLElement>('.picker [role=option]')).find((r) =>
      r.textContent?.includes(t('providers.picker.addUse', { model: 'failing-model', provider: 'Work' })),
    )!;
    await act(async () => add2.click());
    await ui.unmount();
    await act(async () => {
      rejectPatch(new Error('network boom'));
      await settle();
    });
    expect(useStore.getState().toasts.some((x) => x.kind === 'error' && x.msg.includes('network boom'))).toBe(true);
  });
});

describe('purposes', () => {
  it('says why a value is not offered', async () => {
    list.providers[0] = api({ id: 'work', name: 'Work', enabled: false });
    await renderPicker('work/gpt-5');
    await act(async () => (ui.host.querySelector('.picker-button') as HTMLButtonElement).click());
    const rows = Array.from(document.querySelectorAll('.picker [role=option]')).map((r) => r.textContent ?? '');
    expect(rows.find((r) => r.includes('gpt-5'))).toContain(t('providers.ready.providerOff', { provider: 'Work' }));
  });

  it.each([false, true])('uses a typed model only after adding it to the displayed provider (conflict %s)', async (conflict) => {
    const onChange = await renderPicker('work/gpt-5-mini', true);
    await act(async () => (ui.host.querySelector('.picker-button') as HTMLButtonElement).click());
    const input = document.querySelector<HTMLInputElement>('.picker input')!;
    await act(async () => type(input, 'my-model'));
    const add = Array.from(document.querySelectorAll<HTMLElement>('.picker [role=option]')).find((r) =>
      r.textContent?.includes(t('providers.picker.addUse', { model: 'my-model', provider: 'Work' })),
    );
    expect(add).toBeTruthy();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    if (conflict) list.providers[0] = api({ id: 'work', editRevision: 'changed' });
    await act(async () => add!.click());
    await flush();
    if (conflict) {
      expect(onChange).not.toHaveBeenCalled();
      expect(useProviders.getState().providers[0]?.editRevision).toBe('changed');
      expect(useProviders.getState().error).toBe(t('providers.changed'));
    } else expect(onChange).toHaveBeenCalledWith('work/my-model');
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
      url: '/api/p/providers/work?expectedRevision=before',
      body: { manualModels: ['my-model'] },
    });
  });

  it('says on each row whether its choice can run, and Back from its provider returns to it', async () => {
    useSettings.setState({
      values: {
        'purpose.ai.commit': { value: 'work/gpt-5-mini', source: 'global' },
      },
    });
    list.providers[0] = api({ id: 'work', name: 'Work', enabled: false });
    await renderPage('purpose.ai.commit');
    const row = () => ui.host.querySelector('.providers-purpose[data-key="purpose.ai.commit"]')!;
    expect(row().getAttribute('data-ready')).toBe('attention');
    expect(row().textContent).toContain(t('providers.ready.providerOff', { provider: 'Work' }));
    await act(async () => row().querySelector<HTMLButtonElement>('.providers-purpose-provider')!.click());
    expect(ui.host.querySelector('[data-provider-page="work"]')).not.toBeNull();
    const back = ui.host.querySelector<HTMLButtonElement>('[data-action="back"]')!;
    expect(back.textContent).toContain(t('providers.purposes.backTo'));
    await act(async () => back.click());
    expect(row()).not.toBeNull();
  });

  it('chooses a backup under a purpose that takes one, and says when it stands in', async () => {
    list.purposes[0] = {
      ...list.purposes[0]!,
      fallback: { key: 'purpose.ai.commit.fallback', value: '' },
    };
    list.providers[0] = api({ id: 'work', name: 'Work', enabled: false });
    const set = (own: string, backup: string) =>
      useSettings.setState({
        values: {
          'purpose.ai.commit': { value: own, source: 'global' },
          'purpose.ai.commit.fallback': { value: backup, source: 'global' },
        },
      });
    set('work/gpt-5-mini', 'claude/');
    await renderPage('purpose.ai.commit.fallback');
    const backup = () => ui.host.querySelector('.providers-purpose[data-key="purpose.ai.commit.fallback"]')!;
    // Opened at the backup's row; the own choice's provider is off, so the backup stands in.
    expect(backup().classList.contains('asked')).toBe(true);
    expect(backup().textContent).toContain(t('providers.purposes.backup'));
    expect(backup().getAttribute('data-ready')).toBe('ready');
    expect(backup().textContent).toContain(t('providers.ready.backupInUse'));
    // A chat's purpose takes none.
    expect(ui.host.querySelector('.providers-purpose[data-key="purpose.chat.claude.fallback"]')).toBeNull();
    // The backup's provider says the backup uses it, and Back returns to the backup.
    await act(async () => backup().querySelector<HTMLButtonElement>('.providers-purpose-provider')!.click());
    expect(ui.host.querySelector('[data-provider-used-by]')!.textContent).toContain(
      t('providers.purposes.backupOf', {
        purpose: purposeTitle(list.purposes[0]!),
      }),
    );
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-action="back"]')!.click());

    // The own choice again is no backup.
    await act(async () => set('claude/', 'claude/'));
    expect(backup().getAttribute('data-ready')).toBe('attention');
    expect(backup().textContent).toContain(t('providers.ready.backupSame'));

    // With the purpose off, a backup waits for its own choice.
    await act(async () => set('', ''));
    expect(backup().querySelector('[aria-disabled="true"]')).not.toBeNull();
  });
});

describe('AiPage', () => {
  async function newEndpoint() {
    const add = Array.from(ui.host.querySelectorAll('button')).find((b) => b.textContent?.includes(t('providers.add')))!;
    await act(async () => add.click());
    const item = useMenu
      .getState()
      .menu?.entries.filter(isItem)
      .find((i) => i.label === t('aiProviders.type.openai-compatible'));
    expect(item).toBeDefined();
    await act(async () => item!.run!());
    await flush();
    return ui.host.querySelector<HTMLFormElement>('.providers-provider-form')!;
  }

  async function submitEndpoint(form: HTMLFormElement, key?: string) {
    const name = 'Local LLM';
    const baseUrl = 'http://localhost:11434/v1';
    const field = (label: string) => form.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!;
    await act(async () => {
      type(field(t('providers.field.name')), name);
      type(field(t('providers.field.baseUrl')), baseUrl);
      if (key) type(field(t('providers.field.apiKey')), key);
    });
    expect(form.querySelector('button[type=submit]')?.getAttribute('aria-disabled')).toBeNull();
    await act(async () => form.requestSubmit());
    await flush();
    const created = calls.find((c) => c.method === 'POST' && c.url === '/api/p/providers');
    expect(created?.body).toEqual({ type: 'openai-compatible', name, baseUrl, ...(key ? { apiKey: key } : {}) });
  }

  it.each(['unchanged', 'replaced'])('undo uses the manual model removal receipt (%s)', async (state) => {
    const provider = api({
      id: 'custom-1',
      name: 'Custom API',
      type: 'openai-compatible',
      manualModels: ['custom/model-a', 'custom/model-b'],
      visibleModels: ['custom/model-a'],
    });
    list.providers = [provider];
    await renderPage('provider:custom-1', 1);
    const remove = ui.host.querySelector<HTMLButtonElement>('[role=row][data-sel-id="custom/model-a"] [data-remove-model]');
    expect(remove).not.toBeNull();
    await act(async () => remove!.click());
    const writes = () => calls.filter((c) => c.method === 'PATCH');
    expect(writes()).toEqual([
      {
        method: 'PATCH',
        url: '/api/p/providers/custom-1?expectedRevision=before',
        body: { manualModels: ['custom/model-b'], visibleModels: [] },
      },
    ]);
    await flush();
    expect(ui.host.querySelector('[role=row][data-sel-id="custom/model-a"]')).toBeNull();
    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast.msg).toContain('custom/model-a');
    const saved = useProviders.getState().providers[0]!;
    if (state === 'replaced') await act(async () => useProviders.setState({ providers: [{ ...saved, editRevision: 'other' }] }));
    await act(async () => {
      await toast.action!.run();
    });
    if (state === 'unchanged')
      expect(writes()[1]).toMatchObject({
        url: '/api/p/providers/custom-1?expectedRevision=after',
        body: {
          manualModels: provider.manualModels,
          visibleModels: provider.visibleModels,
        },
      });
    else expect(writes()).toHaveLength(1);
    await act(async () => useStore.setState({ toasts: [], settingsTab: undefined }));
  });

  it('lists the providers with their switches, adds an endpoint with its key, and never shows a key', async () => {
    await renderPage();
    // Grouped: the agents, then the APIs (by name), then this computer's.
    expect(Array.from(ui.host.querySelectorAll('.provider-row')).map((r) => r.getAttribute('data-provider'))).toEqual(['claude', 'work']);
    expect(Array.from(ui.host.querySelectorAll('.provider-rows .settings-group')).map((h) => h.textContent)).toEqual([
      t('providers.group.agent'),
      t('providers.group.api'),
    ]);
    const sw = ui.host.querySelector('.provider-row[data-provider=work] [role=switch]') as HTMLButtonElement;
    await act(async () => sw.click());
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
      url: '/api/p/providers/work?expectedRevision=before',
      body: { enabled: false },
    });

    const form = await newEndpoint();
    await submitEndpoint(form, 'secret-key-value');
    expect(ui.host.textContent).not.toContain('secret-key-value');
  });

  it('refreshes only after the key is saved, using the returned revision', async () => {
    list.providers[0]!.key = { set: false };
    await renderPage('provider:work');
    const input = ui.host.querySelector<HTMLInputElement>('[data-provider-endpoint] input[type=password]')!;
    vi.spyOn(providerCommands, 'setKey').mockRejectedValueOnce(new Error('save failed'));
    await act(async () => type(input, 'example'));
    await act(async () => input.form!.requestSubmit());
    expect(input.value.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.method === 'POST' && c.url.includes('/models'))).toBe(false);
    await act(async () => input.form!.requestSubmit());
    await flush();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      expect.objectContaining({ url: '/api/p/providers/work/models?expectedRevision=rotated' }),
    ]);
  });

  it("offers a row's actions in its menu: open, turn off, and remove", async () => {
    await renderPage();
    const row = ui.host.querySelector<HTMLElement>('.provider-row[data-provider=work]')!;
    await act(async () => void row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(items.map((i) => i.label)).toEqual([t('ui.row.open'), t('ui.row.turnOff'), t('providers.remove')]);
    await act(async () => items[1].run!());
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
      url: '/api/p/providers/work?expectedRevision=before',
      body: { enabled: false },
    });
    // A retained action still refers to the enabled entry.
    await act(async () => void items[2].run!());
    expect(useDialog.getState().current).toBeUndefined();
    expect(useProviders.getState().error).toBe(t('providers.changed'));
    const updated = ui.host.querySelector<HTMLElement>('.provider-row[data-provider=work]')!;
    await act(async () => void updated.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const remove = useMenu
      .getState()
      .menu?.entries.filter(isItem)
      .find((item) => item.label === t('providers.remove'));
    await act(async () => void remove!.run!());
    await flush();
    const req = useDialog.getState().current as {
      kind: string;
      resolve(ok: boolean): void;
    };
    expect(req.kind).toBe('confirm');
    await act(async () => {
      useDialog.setState({ current: undefined });
      req.resolve(true);
    });
    await flush();
    expect(calls.find((c) => c.method === 'DELETE')).toMatchObject({
      url: '/api/p/providers/work?expectedRevision=after',
    });
  });

  it("opens at a purpose's row on the purposes tab, and opens the provider", async () => {
    await renderPage('purpose.ai.commit');
    expect(ui.host.querySelector('.providers-purpose[data-key="purpose.ai.commit"]')).toBeTruthy();
    expect(ui.host.querySelector('.providers-purpose[data-key="purpose.chat.claude"]')).toBeTruthy();
    await act(async () => useStore.getState().openSettings({ page: 'aiproviders', row: 'provider:work' }));
    await flush();
    expect(ui.host.querySelector('[data-provider-page=work]')).toBeTruthy();
  });

  it("keeps a provider's model list through the changes its boxes make, and reads it again when its endpoint changes", async () => {
    await renderPage();
    await act(async () => useStore.getState().openSettings({ page: 'aiproviders', row: 'provider:work' }));
    await flush();
    const boxes = () => ui.host.querySelectorAll('[data-provider-models] input[type=checkbox]');
    expect(boxes().length).toBeGreaterThan(0);
    const reads = () => calls.filter((c) => c.method === 'GET' && c.url.endsWith('/work/models')).length;
    expect(reads()).toBe(1);
    // A box unchecked: the hub says the list changed; the models stay.
    list = {
      ...list,
      rev: 2,
      providers: list.providers.map((p) => (p.id === 'work' ? { ...p, visibleModels: ['gpt-5'], editRevision: 'after' } : p)),
    };
    await announceChange();
    expect(boxes().length).toBeGreaterThan(0);
    expect(reads()).toBe(1);
    // Another base URL: the models are read again.
    list = {
      ...list,
      rev: 3,
      providers: list.providers.map((p) =>
        p.id === 'work' ? { ...p, baseUrl: 'https://other.example/v1', editRevision: 'moved', modelRevision: 'other' } : p,
      ),
    };
    await announceChange();
    expect(reads()).toBe(2);
    expect(boxes().length).toBeGreaterThan(0);
    expect(useProviders.getState().providers[0]?.baseUrl).toBe('https://other.example/v1');
  });

  it('adds an endpoint in place: its fields as rows, Add saying what is missing, then the provider’s page', async () => {
    await renderPage();
    const form = await newEndpoint();
    // Each field a settings row: its name on the left, its field on the right.
    const fields = Array.from(form.querySelectorAll('.setting.providers-provider-field'));
    expect(fields.map((f) => f.querySelector('.setting-title')?.textContent)).toEqual([
      t('providers.field.name'),
      t('providers.field.baseUrl'),
      t('providers.field.apiKey'),
      t('providers.field.fim'),
    ]);
    expect(fields.every((f) => f.querySelector('.setting-end input, .setting-end .picker-button'))).toBe(true);
    // A compatible endpoint needs its address: Add says so and does nothing.
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(submit.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(submit)).toContain(t('ui.form.fill', { field: t('providers.field.baseUrl') }));
    await act(async () => submit.click());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await submitEndpoint(form);
    // Added, its own page opens.
    expect(ui.host.querySelector('[data-provider-page="local-llm"]')).not.toBeNull();
  });

  it('uses an opaque source revision to distinguish keys with equal hints', async () => {
    const provider = api({ id: 'same', key: { set: true, hint: 'abc…1234' } });
    const select = async (modelRevision: string) => {
      list = {
        ...list,
        rev: list.rev + 1,
        providers: [{ ...provider, modelRevision }],
      };
      await useProviders.getState().load(true);
    };
    await select('first');
    useProviders.setState({ models: { same: { status: 'ready', models: [{ id: 'kept' }] } } });
    await select('first');
    expect(discoveredModels(useProviders.getState().models.same)).toEqual([{ id: 'kept' }]);
    await select('second');
    expect(useProviders.getState().models.same).toBeUndefined();
  });

  it('retains Endpoint test notice across Back/return and completes confirmed URL/key writes after unmount', async () => {
    let resolveTest!: (v: { ok: true; latencyMs: number; models: number }) => void;
    const testPromise = new Promise<{ ok: true; latencyMs: number; models: number }>((res) => {
      resolveTest = res;
    });
    vi.spyOn(providerCommands, 'test').mockReturnValueOnce(testPromise);

    await renderPage('provider:work');
    const testBtn = Array.from(ui.host.querySelectorAll<HTMLButtonElement>('[data-provider-endpoint] button')).find((b) =>
      b.textContent?.includes(t('providers.test')),
    )!;
    await act(async () => testBtn.click());

    // Navigate Back while the connection test is still in flight.
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-action="back"]')!.click());
    expect(ui.host.querySelector('[data-provider-page="work"]')).toBeNull();

    // Test settles while unmounted, then user returns to the provider page -> notice is retained!
    await act(async () => {
      resolveTest({ ok: true, latencyMs: 42, models: 3 });
      await settle();
    });
    await act(async () => ui.host.querySelector<HTMLElement>('.provider-row[data-provider=work]')!.click());
    await flush();
    expect(ui.host.querySelector('.providers-provider-notice')?.textContent).toBe(t('providers.test.ok', { ms: 42, n: 3 }));

    // Confirmed baseUrl change (provider has a saved key) still runs after unmounting while confirmDialog is open.
    const urlInput = ui.host.querySelector<HTMLInputElement>(`input[aria-label="${t('providers.field.baseUrl')}"]`)!;
    await act(async () => type(urlInput, 'https://custom.example/v1'));
    const saveUrlBtn = Array.from(ui.host.querySelectorAll<HTMLButtonElement>('[data-provider-endpoint] button')).find(
      (b) => b.textContent === t('providers.baseUrl.save'),
    )!;
    await act(async () => saveUrlBtn.click());
    const urlConfirm = useDialog.getState().current;
    expect(urlConfirm?.kind).toBe('confirm');
    await ui.unmount();
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (urlConfirm?.kind === 'confirm') urlConfirm.resolve(true);
      await settle();
    });
    expect(calls.some((c) => c.method === 'PATCH' && (c.body as { baseUrl?: string })?.baseUrl === 'https://custom.example/v1')).toBe(true);

    // Confirmed removeKey failure after unmount surfaces an error toast.
    vi.spyOn(providerCommands, 'deleteKey').mockRejectedValueOnce(new Error('delete key failed'));
    await renderPage('provider:work');
    const removeKeyBtn = Array.from(ui.host.querySelectorAll<HTMLButtonElement>('[data-provider-endpoint] button')).find(
      (b) => b.textContent === t('providers.key.remove'),
    )!;
    await act(async () => removeKeyBtn.click());
    const keyConfirm = useDialog.getState().current;
    expect(keyConfirm?.kind).toBe('confirm');
    await ui.unmount();
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (keyConfirm?.kind === 'confirm') keyConfirm.resolve(true);
      await settle();
    });
    expect(useStore.getState().toasts.some((x) => x.kind === 'error' && x.msg.includes('delete key failed'))).toBe(true);
  });

  it('AddApiProvider still triggers refreshModels and toasts failures when unmounted mid-create', async () => {
    let resolveCreate!: (v: ProviderView) => void;
    const createPromise = new Promise<ProviderView>((res) => {
      resolveCreate = res;
    });
    const refreshSpy = vi.spyOn(providerCommands, 'refreshModels').mockResolvedValue(undefined);
    vi.spyOn(providerCommands, 'create').mockReturnValueOnce(createPromise);

    await renderPage();
    const form = await newEndpoint();
    const urlField = form.querySelector<HTMLInputElement>(`input[aria-label="${t('providers.field.baseUrl')}"]`)!;
    await act(async () => type(urlField, 'http://localhost:11434/v1'));
    await act(async () => form.requestSubmit());

    // Unmount AddApiProvider while create is still pending.
    await ui.unmount();
    const created = api({ id: 'unmounted-llm', name: 'Local', type: 'openai-compatible', key: { set: false } });
    useProviders.setState((s) => ({ providers: [...s.providers, created] }));
    await act(async () => {
      resolveCreate(created);
      await settle();
    });
    expect(refreshSpy).toHaveBeenCalledWith(created);

    // Failure after unmount emits an error toast.
    let rejectCreate!: (e: Error) => void;
    vi.spyOn(providerCommands, 'create').mockReturnValueOnce(
      new Promise<ProviderView>((_res, rej) => {
        rejectCreate = rej;
      }),
    );
    await renderPage();
    const form2 = await newEndpoint();
    const urlField2 = form2.querySelector<HTMLInputElement>(`input[aria-label="${t('providers.field.baseUrl')}"]`)!;
    await act(async () => type(urlField2, 'http://localhost:11435/v1'));
    await act(async () => form2.requestSubmit());
    await ui.unmount();
    await act(async () => {
      rejectCreate(new Error('provider create boom'));
      await settle();
    });
    expect(useStore.getState().toasts.some((x) => x.kind === 'error' && x.msg.includes('provider create boom'))).toBe(true);
  });
});

describe('providerErrorText', () => {
  it('says the code, the provider and model, and what the provider said', () => {
    const e = new ProviderError('auth_failed', 'HTTP 401', { id: 'work', model: 'gpt-5', status: 401 }, 'Incorrect API key');
    const text = providerErrorText(e, {
      names: (id) => (id === 'work' ? 'Work' : id),
    });
    expect(text).toBe(
      t('failure.withDetail', {
        text: `${t('aiProviders.error.auth_failed')} (Work · gpt-5)`,
        detail: 'HTTP 401: Incorrect API key',
      }),
    );
    // The endpoint's own code when it gave no message.
    expect(
      providerErrorText(
        new ProviderError('rate_limited', 'HTTP 429', {
          id: 'p',
          status: 429,
          code: 'rate_limit_error',
        }),
      ),
    ).toBe(
      t('failure.withDetail', {
        text: `${t('aiProviders.error.rate_limited')} (p)`,
        detail: 'HTTP 429: rate_limit_error',
      }),
    );
    // Structured CLI version detail without HTTP status (e.g. version_unsupported).
    expect(
      providerErrorText(
        new ProviderError(
          'version_unsupported',
          'version_unsupported',
          { id: 'claude', model: 'haiku' },
          'detected=2.0.50 required>=2.1.0',
        ),
      ),
    ).toBe(
      t('failure.withDetail', {
        text: `${t('aiProviders.error.version_unsupported')} (claude · haiku)`,
        detail: 'detected=2.0.50 required>=2.1.0',
      }),
    );
    // Whitespace-only detail does not mask provider code.
    expect(
      providerErrorText(new ProviderError('rate_limited', 'HTTP 429', { id: 'p', status: 429, code: 'rate_limit_error' }, '   ')),
    ).toBe(
      t('failure.withDetail', {
        text: `${t('aiProviders.error.rate_limited')} (p)`,
        detail: 'HTTP 429: rate_limit_error',
      }),
    );
  });

  it('reads the answer’s provider and detail', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            error: 'quota_exceeded',
            message: 'HTTP 402',
            detail: 'Your credit balance is too low',
            provider: { id: 'work', status: 402 },
          }),
          { status: 502 },
        ),
    );
    const e = await providerCommands.test(api({ id: 'work' })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).toMatchObject({
      code: 'quota_exceeded',
      detail: 'Your credit balance is too low',
      provider: { id: 'work', status: 402 },
      status: 502,
    });
    vi.unstubAllGlobals();
  });
});

function mountPanel(panel: Parameters<typeof registerProviderPanel>[1]) {
  return mountResidents((plan) => registerProviderPanel(plan, panel));
}

it('keeps the next registration and its position when an old panel is released', async () => {
  const first = {
    id: 'first',
    type: 'openai' as const,
    component: () => createElement('span', null, 'first'),
    replacesModels: true,
  };
  const release = mountPanel(first);
  const second = mountPanel({
    ...first,
    id: 'second',
    component: () => createElement('span', null, 'second'),
    replacesModels: false,
  });
  const replacement = mountPanel(first);
  release();
  try {
    await ui.renderAsync(createElement(ProviderPanels, { provider: api({ id: 'work' }) }, 'models'));
    expect(ui.host.textContent).toBe('firstsecond');
    await act(async () => replacement());
    expect(ui.host.textContent).toBe('secondmodels');
  } finally {
    await act(async () => {
      replacement();
      second();
    });
  }
});

describe('a provider row’s status', () => {
  it('is what the panels of its type put there (the chats: no connected machine has the agent)', async () => {
    const off = mountPanel({
      id: 'test.reach',
      type: 'agent',
      component: () => null,
      rowStatus: ({ provider }) =>
        createElement(StatusBadge, {
          status: 'unavailable',
          'data-reach': provider.id,
          children: 'nowhere',
        }),
    });
    try {
      await renderPage();
      const badge = ui.host.querySelector('.provider-row[data-provider=claude] [data-reach=claude]');
      expect(badge?.getAttribute('data-status')).toBe('unavailable');
      expect(ui.host.querySelector('.provider-row[data-provider=work] [data-reach]')).toBeNull();
    } finally {
      await act(async () => off());
    }
  });
});

function pendingModels() {
  let resolve!: (value: ProviderModelsResponse) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ProviderModelsResponse>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

it('drops cached models on reconnect and refreshes a catalog overtaken by a change', async () => {
  const release = mountResidents(installDiscovery);
  try {
    useProviders.setState({ loaded: true, rev: 8, models: { work: { status: 'ready', models: [] } } });
    const read = vi
      .spyOn(providersApi, 'list')
      .mockResolvedValueOnce(list)
      .mockResolvedValue({ ...list, rev: 2 });
    emitReconnect();
    expect(useProviders.getState().models).toEqual({});
    expect(read).toHaveBeenCalledOnce();
    providersMessage({ t: 'changed', rev: 2 });
    await useProviders.getState().load();
    expect(read).toHaveBeenCalledTimes(2);
    expect(useProviders.getState().rev).toBe(2);
  } finally {
    release();
  }
});

it('a late model read cannot undo invalidation or an explicit refresh', async () => {
  const forgotten = pendingModels();
  const replaced = pendingModels();
  const reads = vi.spyOn(providersApi, 'models').mockReturnValueOnce(forgotten.promise).mockReturnValueOnce(replaced.promise);
  const seen: string[] = [];
  const stop = useProviders.subscribe(({ models }) => {
    for (const entry of Object.values(models)) {
      const items = discoveredModels(entry);
      if (items) seen.push(...items.map((row) => row.id));
    }
  });
  try {
    const { ensureModels } = useProviders.getState();
    ensureModels('gone');
    invalidateProviderModels('gone');
    ensureModels('work');
    await providerCommands.refreshModels(list.providers[0]!);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: '/api/p/providers/work/models?expectedRevision=before' });
    expect(reads.mock.calls.every(([, , signal]) => signal?.aborted)).toBe(true);
    forgotten.resolve({ models: [{ id: 'retired' }], discoveredCount: 1 });
    replaced.resolve({ models: [{ id: 'old' }], discoveredCount: 1 });
    await Promise.all([forgotten.promise, replaced.promise]);
    expect(useProviders.getState().models.gone).toBeUndefined();
    expect(seen).toEqual(['new']);
  } finally {
    stop();
  }
});

it('a picker retries failed or unavailable reads only on new demand, and remembers a confirmed empty list', async () => {
  useProviders.setState({ loaded: true, providers: [list.providers[1]!] });
  const read = vi
    .spyOn(providersApi, 'models')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ models: [], discoveredCount: 0, unavailable: true })
    .mockResolvedValue({ models: [], discoveredCount: 0 });
  const open = async (key: string) => {
    await ui.renderAsync(createElement(ModelPicker, { key, purpose: list.purposes[1]!, value: '', onChange: () => {} }));
    await flush();
  };
  await open('first');
  expect(useProviders.getState().models.claude).toMatchObject({ status: 'error', error: expect.any(String) });
  await open('first');
  expect(read).toHaveBeenCalledTimes(1);
  await open('next');
  expect(useProviders.getState().models.claude).toEqual({ status: 'unavailable', models: [] });
  await open('ready');
  await open('again');
  expect(read).toHaveBeenCalledTimes(3);
  expect(useProviders.getState().models.claude).toEqual({ status: 'ready', models: [] });
});

it('preserves prior discovered models across refreshing and refresh errors without triggering ensureModels retries', async () => {
  const ready = receiveModels({ models: [{ id: 'gpt-5' }], discoveredCount: 1, fetchedAt: '2026-01-02T03:04:00Z' });
  useProviders.setState({ loaded: true, providers: [list.providers[0]!], models: { work: ready } });
  const pending = pendingModels();
  const read = vi.spyOn(providersApi, 'models');
  const refreshing = useProviders.getState().refreshModels('work', undefined, () => pending.promise);
  expect(useProviders.getState().models.work).toEqual({ status: 'refreshing', previous: ready });
  useProviders.getState().ensureModels('work');
  expect(read).not.toHaveBeenCalled();

  pending.reject(new Error('network down'));
  await refreshing;
  expect(useProviders.getState().models.work).toEqual({ status: 'error', error: 'network down', previous: ready });
  expect(discoveredModels(useProviders.getState().models.work)).toEqual([{ id: 'gpt-5' }]);
  useProviders.getState().ensureModels('work');
  expect(read).not.toHaveBeenCalled();
});

describe('per-machine model discovery', () => {
  withPlugins([stubPlugin('chat', { machineModels: true })]);
  it('uses a ready host and retires only its models through target reuse, removal and return to ready', async () => {
    const release = mountResidents(installDiscovery);
    const { machines, order } = useStore.getState();
    const localHost = machineState('local', { kind: 'local', status: 'disabled', label: 'Host', updated_at: 1, info: null });
    const machine = (target?: string, status: Exclude<MachineState['status'], 'error'> = 'ready') => {
      const gpu = machineState('gpu', { target, status, label: 'GPU', updated_at: 1, info: null });
      seedMachines(target ? [localHost, gpu] : [localHost]);
    };
    const key = modelKey('claude', 'gpu');
    const local = modelKey('claude', 'local');
    const first = pendingModels();
    const second = pendingModels();
    const read = vi
      .spyOn(providersApi, 'models')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue({ models: [{ id: 'current' }], discoveredCount: 1 });
    const seen: string[] = [];
    const stop = useProviders.subscribe(({ models }) => {
      const row = models[key];
      if (row?.status === 'error') seen.push(row.error);
      const items = discoveredModels(row);
      if (items) seen.push(...items.map((model) => model.id));
    });
    try {
      machine('A');
      useProviders.setState({ models: { [local]: { status: 'ready', models: [{ id: 'local-only' }] } } });
      await renderPage('provider:claude');
      expect(read.mock.calls[0]?.[1]).toBe('gpu');
      await act(async () => machine('B'));
      await act(async () => machine('A'));
      expect(read).toHaveBeenCalledTimes(3);
      expect(read.mock.calls.map(([, , signal]) => signal?.aborted)).toEqual([true, true, false]);
      await act(async () => {
        first.resolve({ models: [{ id: 'old' }], discoveredCount: 1 });
        second.reject(new Error('retired'));
      });
      expect(seen).toEqual(['current']);
      await act(async () => machine('A', 'connecting'));
      expect(useProviders.getState().models[key]).toBeUndefined();
      await act(async () => machine());
      expect(read).toHaveBeenCalledTimes(3);
      await act(async () => machine('A'));
      expect(read).toHaveBeenCalledTimes(4);
      expect(discoveredModels(useProviders.getState().models[local])).toEqual([{ id: 'local-only' }]);
    } finally {
      stop();
      await ui.renderAsync(null);
      release();
      useStore.setState({ machines, order });
    }
  });
});
