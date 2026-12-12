// @vitest-environment jsdom
//
// Settings › AI (web/src/ai): the providers' list and pages, the shared
// model boxes, the one picker that chooses a purpose's provider and model
// together, and how a provider's failure reads.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));

import { setLocale, t } from '../i18n';
import { AiPage } from '../ai/AiPage';
import { ModelChecklist } from '../ai/ModelChecklist';
import { ModelPicker } from '../ai/ModelPicker';
import { purposeTitle } from '../ai/labels';
import { ProviderError, providerErrorText, providersApi, providersMessage, useProviders } from '../ai/providers';
import { registerProviderPanel } from '../ai/panels';
import { StatusBadge } from '../ui';
import type { ProviderView, ProvidersResponse } from '../ai/types';
import { useSettings } from '../settings';
import { isItem, useMenu } from '../contextMenu';
import { useDialog } from '../dialog';
import { useStore } from '../state/store';
import { settle } from './fakeTerms';
import { tooltipText } from './tooltipText';

let host: HTMLDivElement;
let root: Root;
let calls: { method: string; url: string; body?: unknown }[];
let list: ProvidersResponse;

const api = (o: Partial<ProviderView> & { id: string }): ProviderView => ({
  type: 'openai',
  name: o.id,
  enabled: true,
  visibleModels: [],
  manualModels: [],
  caps: ['text'],
  status: { available: true },
  baseUrl: 'https://api.openai.com/v1',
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
    providers: [
      api({ id: 'work', name: 'Work' }),
      {
        id: 'claude',
        type: 'agent',
        kind: 'claude',
        name: '',
        enabled: true,
        visibleModels: [],
        manualModels: [],
        caps: ['chat:claude', 'text'],
        status: { available: true },
      },
    ],
    purposes: [
      { id: 'ai.commit', plugin: 'ai', needs: 'text', key: 'purpose.ai.commit', value: '', allowDefault: true, allowLast: false },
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
      if (u === '/api/p/providers' && method === 'GET') return new Response(JSON.stringify(list));
      if (u === '/api/p/providers' && method === 'POST') {
        const b = body as { name: string; type: ProviderView['type'] };
        return new Response(JSON.stringify(api({ id: 'local-llm', name: b.name, type: b.type, key: { set: false } })));
      }
      if (u.endsWith('/models') && method === 'GET')
        return new Response(JSON.stringify({ models: [{ id: 'gpt-5-mini' }, { id: 'gpt-5' }] }));
      if (method === 'PATCH') {
        const id = u.split('/').pop()!;
        const cur = list.providers.find((p) => p.id === id)!;
        return new Response(JSON.stringify({ ...cur, ...(body as object) }));
      }
      if (u === '/api/settings' && method === 'PUT') return new Response(JSON.stringify({ values: useSettings.getState().values }));
      return new Response('{}');
    }),
  );
  useProviders.setState({ loaded: false, rev: 0, providers: [], purposes: [], addable: [], models: {}, error: undefined, problems: [] });
  useSettings.setState({ values: {}, loaded: true, level: 'admin', viewOnly: false });
  useStore.getState().setViewOnly(false);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.querySelectorAll('.picker').forEach((e) => e.remove());
  useStore.getState().openSettings(false);
  vi.unstubAllGlobals();
});

const flush = async () => {
  await act(settle);
  await act(settle);
};

describe('ModelChecklist', () => {
  const row = (id: string) => host.querySelector<HTMLElement>(`[role=row][data-sel-id="${CSS.escape(id)}"]`)!;
  const rows = () => Array.from(host.querySelectorAll<HTMLElement>('[data-model-checklist] [role=row][data-sel-id]'));
  const checkedIds = () =>
    rows()
      .filter((r) => r.getAttribute('aria-selected') === 'true')
      .map((r) => r.getAttribute('data-sel-id'));
  const shiftClick = (el: HTMLElement) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));

  it('is a list always in the selection mode: a row checks, the bar has Select All with its name and no Done', async () => {
    const onChange = vi.fn();
    const models = ['a', 'b', 'c'].map((id) => ({ id }));
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: ['a'], onChange })));
    expect(host.querySelector('[data-model-checklist] [data-collection="list"][data-selecting]')).not.toBeNull();
    expect(host.querySelectorAll('[data-model-checklist] [data-check]').length).toBe(3);
    const bar = host.querySelector('[data-model-checklist] .ui-selection-bar')!;
    expect(bar.textContent).toContain(t('ui.selection.all'));
    expect(bar.querySelector('[data-selection-done]')).toBeNull();
    expect(checkedIds()).toEqual(['a']);
    // Select All names every model; unticked, the last one is kept.
    await act(async () => bar.querySelector<HTMLInputElement>('[data-select-all]')!.click());
    expect(onChange).toHaveBeenLastCalledWith(['a', 'b', 'c']);
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: ['a', 'b', 'c'], onChange })));
    const calls = onChange.mock.calls.length;
    await act(async () => host.querySelector<HTMLInputElement>('[data-select-all]')!.click());
    expect(onChange.mock.calls.length).toBe(calls);
    expect(host.textContent).toContain(t('aiProviders.models.keepOne'));
  });

  it('takes a range of rows with Shift, from the last one clicked, on or off as the row clicked', async () => {
    const onChange = vi.fn();
    const models = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: ['a'], onChange })));
    await act(async () => row('b').click());
    expect(onChange).toHaveBeenLastCalledWith(['a', 'b']);
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: ['a', 'b'], onChange })));
    await act(async () => void shiftClick(row('d')));
    expect(onChange).toHaveBeenLastCalledWith(['a', 'b', 'c', 'd']);
    // Unticking with Shift takes the range out.
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: ['a', 'b', 'c', 'd'], onChange })));
    await act(async () => void shiftClick(row('b')));
    expect(onChange).toHaveBeenLastCalledWith(['a']);
  });

  it('shows every model with an empty list, keeps one shown as saved, and shows later models only by its switch', async () => {
    const onChange = vi.fn();
    const models = [{ id: 'a' }, { id: 'b' }];
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: [], onChange })));
    const follow = () => host.querySelector<HTMLButtonElement>('.model-checklist-follow [role=switch]')!;
    expect(checkedIds()).toEqual(['a', 'b']);
    expect(follow().getAttribute('aria-checked')).toBe('true');
    await act(async () => row('a').click());
    expect(onChange).toHaveBeenLastCalledWith(['b']);
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: ['b'], onChange })));
    expect(follow().getAttribute('aria-checked')).toBe('false');
    // Hiding the last one is refused on the spot: the rows stay as saved.
    const calls = onChange.mock.calls.length;
    await act(async () => row('b').click());
    expect(host.textContent).toContain(t('aiProviders.models.keepOne'));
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
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: ['o3'], onChange })));
    const filter = host.querySelector<HTMLInputElement>('.model-checklist-filter')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, 'claude');
      filter.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rows().map((r) => r.getAttribute('data-sel-id'))).toEqual(['claude-x', 'claude-y', 'claude-z']);
    // Filtering alone changes nothing.
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLInputElement>('[data-select-all]')!.click());
    expect(onChange).toHaveBeenLastCalledWith(['o3', 'claude-x', 'claude-y', 'claude-z']);
  });

  it('says why a viewer cannot change it, and removes a model added by hand from its row', async () => {
    const onChange = vi.fn();
    const onRemoveManual = vi.fn();
    const models = [{ id: 'a' }, { id: 'mine' }];
    await act(async () =>
      root.render(
        createElement(ModelChecklist, { models, visible: [], manual: ['mine'], onChange, onRemoveManual, disabledReason: 'viewOnly' }),
      ),
    );
    await act(async () => row('a').click());
    expect(onChange).not.toHaveBeenCalled();
    expect(host.textContent).toContain(t('ui.disabled.viewOnly'));
    // A viewer has no Remove nor Add.
    expect(host.querySelector('[data-remove-model]')).toBeNull();
    expect(host.querySelector('.model-checklist-add')).toBeNull();
    await act(async () => root.render(createElement(ModelChecklist, { models, visible: [], manual: ['mine'], onChange, onRemoveManual })));
    expect(row('a').querySelector('[data-remove-model]')).toBeNull();
    const remove = row('mine').querySelector<HTMLButtonElement>('[data-remove-model]')!;
    expect(remove.getAttribute('aria-label')).toBe(t('aiProviders.models.removeManual'));
    await act(async () => remove.click());
    expect(onRemoveManual).toHaveBeenCalledWith('mine');
    // Its click is the button's, not the row's.
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('ModelPicker', () => {
  it('lists the shown models of the providers that can serve the purpose and writes provider and model together', async () => {
    await act(async () => useProviders.getState().load());
    const onChange = vi.fn();
    const purpose = list.purposes[0]!;
    await act(async () => root.render(createElement(ModelPicker, { purpose, value: '', onChange })));
    await flush();
    await act(async () => (host.querySelector('.picker-button') as HTMLButtonElement).click());
    const rows = Array.from(document.querySelectorAll('.picker [role=option]')).map((r) => r.textContent);
    expect(rows.some((r) => r?.includes('gpt-5-mini'))).toBe(true);
    // The agent's own default is offered for the agent only.
    expect(rows.filter((r) => r?.includes(t('aiProviders.picker.default'))).length).toBe(1);
    const pick = Array.from(document.querySelectorAll<HTMLElement>('.picker [role=option]')).find((r) =>
      r.textContent?.includes('gpt-5-mini'),
    )!;
    await act(async () => pick.click());
    expect(onChange).toHaveBeenCalledWith('work/gpt-5-mini');
  });

  it('keeps a value no longer offered listed and marked', async () => {
    await act(async () => useProviders.getState().load());
    await act(async () =>
      root.render(createElement(ModelPicker, { purpose: list.purposes[0]!, value: 'gone/old-model', onChange: () => {} })),
    );
    await flush();
    expect(host.querySelector('.picker-button')?.textContent).toContain('old-model');
  });
});

describe('purposes', () => {
  it('says why a value is not offered', async () => {
    list.providers[0] = api({ id: 'work', name: 'Work', enabled: false });
    await act(async () => useProviders.getState().load());
    await act(async () => root.render(createElement(ModelPicker, { purpose: list.purposes[0]!, value: 'work/gpt-5', onChange: () => {} })));
    await flush();
    await act(async () => (host.querySelector('.picker-button') as HTMLButtonElement).click());
    const rows = Array.from(document.querySelectorAll('.picker [role=option]')).map((r) => r.textContent ?? '');
    expect(rows.find((r) => r.includes('gpt-5'))).toContain(t('aiProviders.ready.providerOff', { provider: 'Work' }));
  });

  it('adds a typed model to its provider only through an item that says so', async () => {
    await act(async () => useProviders.getState().load());
    const onChange = vi.fn();
    await act(async () =>
      root.render(createElement(ModelPicker, { purpose: list.purposes[0]!, value: 'work/gpt-5-mini', canAdd: true, onChange })),
    );
    await flush();
    await act(async () => (host.querySelector('.picker-button') as HTMLButtonElement).click());
    const input = document.querySelector<HTMLInputElement>('.picker input')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'my-model');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const add = Array.from(document.querySelectorAll<HTMLElement>('.picker [role=option]')).find((r) =>
      r.textContent?.includes(t('aiProviders.picker.addUse', { model: 'my-model', provider: 'Work' })),
    );
    expect(add).toBeTruthy();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    await act(async () => add!.click());
    await flush();
    expect(onChange).toHaveBeenCalledWith('work/my-model');
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ url: '/api/p/providers/work', body: { manualModels: ['my-model'] } });
  });

  it('says on each row whether its choice can run, and Back from its provider returns to it', async () => {
    useSettings.setState({ values: { 'purpose.ai.commit': { value: 'work/gpt-5-mini', source: 'global' } } });
    list.providers[0] = api({ id: 'work', name: 'Work', enabled: false });
    useStore.getState().openSettings({ page: 'aiproviders', row: 'purpose.ai.commit' });
    await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();
    const row = () => host.querySelector('.ai-purpose[data-key="purpose.ai.commit"]')!;
    expect(row().getAttribute('data-ready')).toBe('attention');
    expect(row().textContent).toContain(t('aiProviders.ready.providerOff', { provider: 'Work' }));
    await act(async () => row().querySelector<HTMLButtonElement>('.ai-purpose-provider')!.click());
    expect(host.querySelector('[data-provider-page="work"]')).not.toBeNull();
    const back = host.querySelector<HTMLButtonElement>('[data-action="back"]')!;
    expect(back.textContent).toContain(t('aiProviders.purposes.backTo'));
    await act(async () => back.click());
    expect(row()).not.toBeNull();
  });

  it('chooses a backup under a purpose that takes one, and says when it stands in', async () => {
    list.purposes[0] = { ...list.purposes[0]!, fallback: { key: 'purpose.ai.commit.fallback', value: '' } };
    list.providers[0] = api({ id: 'work', name: 'Work', enabled: false });
    const set = (own: string, backup: string) =>
      useSettings.setState({
        values: {
          'purpose.ai.commit': { value: own, source: 'global' },
          'purpose.ai.commit.fallback': { value: backup, source: 'global' },
        },
      });
    set('work/gpt-5-mini', 'claude/');
    useStore.getState().openSettings({ page: 'aiproviders', row: 'purpose.ai.commit.fallback' });
    await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();
    const backup = () => host.querySelector('.ai-purpose[data-key="purpose.ai.commit.fallback"]')!;
    // Opened at the backup's row; the own choice's provider is off, so the backup stands in.
    expect(backup().classList.contains('asked')).toBe(true);
    expect(backup().textContent).toContain(t('aiProviders.purposes.backup'));
    expect(backup().getAttribute('data-ready')).toBe('ready');
    expect(backup().textContent).toContain(t('aiProviders.ready.backupInUse'));
    // A chat's purpose takes none.
    expect(host.querySelector('.ai-purpose[data-key="purpose.chat.claude.fallback"]')).toBeNull();
    // The backup's provider says the backup uses it, and Back returns to the backup.
    await act(async () => backup().querySelector<HTMLButtonElement>('.ai-purpose-provider')!.click());
    expect(host.querySelector('[data-provider-used-by]')!.textContent).toContain(
      t('aiProviders.purposes.backupOf', { purpose: purposeTitle(list.purposes[0]!) }),
    );
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="back"]')!.click());

    // The own choice again is no backup.
    await act(async () => set('claude/', 'claude/'));
    expect(backup().getAttribute('data-ready')).toBe('attention');
    expect(backup().textContent).toContain(t('aiProviders.ready.backupSame'));

    // With the purpose off, a backup waits for its own choice.
    await act(async () => set('', ''));
    expect(backup().querySelector('[aria-disabled="true"]')).not.toBeNull();
  });
});

describe('AiPage', () => {
  it('lists the providers with their switches, adds an endpoint with its key, and never shows a key', async () => {
    await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();
    // Grouped: the agents, then the APIs (by name), then this computer's.
    expect(Array.from(host.querySelectorAll('.provider-row')).map((r) => r.getAttribute('data-provider'))).toEqual(['claude', 'work']);
    expect(Array.from(host.querySelectorAll('.provider-rows .settings-group')).map((h) => h.textContent)).toEqual([
      t('aiProviders.group.agent'),
      t('aiProviders.group.api'),
    ]);
    const sw = host.querySelector('.provider-row[data-provider=work] [role=switch]') as HTMLButtonElement;
    await act(async () => sw.click());
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ url: '/api/p/providers/work', body: { enabled: false } });

    // Add an OpenAI-compatible endpoint through the form the Add menu opens.
    const add = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(t('aiProviders.add')))!;
    await act(async () => add.click());
    const item = Array.from(document.querySelectorAll<HTMLElement>('.context-menu [role=menuitem]')).find((m) =>
      m.textContent?.includes(t('aiProviders.type.openai-compatible')),
    );
    if (item) {
      await act(async () => item.click());
      await flush();
      const inputs = Array.from(host.querySelectorAll<HTMLInputElement>('.ai-provider-form input'));
      const set = (el: HTMLInputElement, v: string) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      await act(async () => {
        set(inputs[0]!, 'Local LLM');
        set(inputs[1]!, 'http://localhost:11434/v1');
        set(inputs[2]!, 'secret-key-value');
      });
      await act(async () => (host.querySelector('.ai-provider-form') as HTMLFormElement).requestSubmit());
      await flush();
      expect(calls.find((c) => c.method === 'POST')).toMatchObject({
        body: { type: 'openai-compatible', name: 'Local LLM', baseUrl: 'http://localhost:11434/v1', apiKey: 'secret-key-value' },
      });
      expect(host.textContent).not.toContain('secret-key-value');
    }
  });

  it("offers a row's actions in its menu: open, turn off, and remove for an administrator", async () => {
    useSettings.setState({ level: 'admin' });
    await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();
    const row = host.querySelector<HTMLElement>('.provider-row[data-provider=work]')!;
    await act(async () => void row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(items.map((i) => i.label)).toEqual([t('ui.row.open'), t('ui.row.turnOff'), t('aiProviders.remove')]);
    await act(async () => items[1].run!());
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ url: '/api/p/providers/work', body: { enabled: false } });
    await act(async () => void items[2].run!());
    await flush();
    const req = useDialog.getState().current as { kind: string; resolve(ok: boolean): void };
    expect(req.kind).toBe('confirm');
    await act(async () => {
      useDialog.setState({ current: undefined });
      req.resolve(true);
    });
    await flush();
    expect(calls.find((c) => c.method === 'DELETE')).toMatchObject({ url: '/api/p/providers/work' });
    // An operator's menu has no Remove.
    await act(async () => {
      useSettings.setState({ level: 'operate' });
      root.render(createElement(AiPage, { viewOnly: false, visit: 1, section: () => null }));
    });
    await act(
      async () =>
        void host
          .querySelector<HTMLElement>('.provider-row')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    );
    expect((useMenu.getState().menu?.entries ?? []).filter(isItem).map((i) => i.label)).not.toContain(t('aiProviders.remove'));
  });

  it("opens at a purpose's row on the purposes tab, and an operator is told who adds providers", async () => {
    useSettings.setState({ level: 'operate' });
    useStore.getState().openSettings({ page: 'aiproviders', row: 'purpose.ai.commit' });
    await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();
    expect(host.querySelector('.ai-purpose[data-key="purpose.ai.commit"]')).toBeTruthy();
    expect(host.querySelector('.ai-purpose[data-key="purpose.chat.claude"]')).toBeTruthy();
    await act(async () => useStore.getState().openSettings({ page: 'aiproviders', row: 'provider:work' }));
    await flush();
    expect(host.querySelector('[data-provider-page=work]')).toBeTruthy();
    // An operator neither adds nor removes, nor edits the endpoint.
    expect(Array.from(host.querySelectorAll('button')).some((b) => b.textContent?.includes(t('aiProviders.remove')))).toBe(false);
  });

  it("keeps a provider's model list through the changes its boxes make, and reads it again when its endpoint changes", async () => {
    await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();
    await act(async () => useStore.getState().openSettings({ page: 'aiproviders', row: 'provider:work' }));
    await flush();
    const boxes = () => host.querySelectorAll('[data-provider-models] input[type=checkbox]');
    expect(boxes().length).toBeGreaterThan(0);
    const reads = () => calls.filter((c) => c.method === 'GET' && c.url.endsWith('/work/models')).length;
    expect(reads()).toBe(1);
    // A box unchecked: the hub says the list changed; the models stay.
    list = { ...list, rev: 2, providers: list.providers.map((p) => (p.id === 'work' ? { ...p, visibleModels: ['gpt-5'] } : p)) };
    await act(async () => {
      providersMessage({ t: 'changed', rev: 2 });
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();
    expect(boxes().length).toBeGreaterThan(0);
    expect(reads()).toBe(1);
    // Another base URL: the models are read again.
    list = { ...list, rev: 3, providers: list.providers.map((p) => (p.id === 'work' ? { ...p, baseUrl: 'https://other.example/v1' } : p)) };
    await act(async () => {
      providersMessage({ t: 'changed', rev: 3 });
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();
    expect(reads()).toBe(2);
    expect(boxes().length).toBeGreaterThan(0);
  });

  it('adds an endpoint in place: its fields as rows, Add saying what is missing, then the provider’s page', async () => {
    await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();
    const add = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(t('aiProviders.add')))!;
    await act(async () => add.click());
    const item = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((i) => i.label === t('aiProviders.type.openai-compatible'))!;
    expect(item).toBeTruthy();
    await act(async () => item.run!());
    await flush();
    const form = host.querySelector<HTMLFormElement>('.ai-provider-form')!;
    // Each field a settings row: its name on the left, its field on the right.
    const fields = Array.from(form.querySelectorAll('.setting.ai-provider-field'));
    expect(fields.map((f) => f.querySelector('.setting-title')?.textContent)).toEqual([
      t('aiProviders.field.name'),
      t('aiProviders.field.baseUrl'),
      t('aiProviders.field.apiKey'),
      t('aiProviders.field.fim'),
    ]);
    expect(fields.every((f) => f.querySelector('.setting-end input, .setting-end .picker-button'))).toBe(true);
    // A compatible endpoint needs its address: Add says so and does nothing.
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(submit.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(submit)).toContain(t('ui.form.fill', { field: t('aiProviders.field.baseUrl') }));
    await act(async () => submit.click());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    const set = (el: HTMLInputElement, v: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      set(form.querySelector<HTMLInputElement>(`input[aria-label="${t('aiProviders.field.name')}"]`)!, 'Local LLM');
      set(form.querySelector<HTMLInputElement>(`input[aria-label="${t('aiProviders.field.baseUrl')}"]`)!, 'http://localhost:11434/v1');
    });
    expect(submit.getAttribute('aria-disabled')).toBeNull();
    await act(async () => form.requestSubmit());
    await flush();
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      body: { type: 'openai-compatible', name: 'Local LLM', baseUrl: 'http://localhost:11434/v1' },
    });
    // Added, its own page opens.
    expect(host.querySelector('[data-provider-page="local-llm"]')).not.toBeNull();
  });

  it('says why an operator cannot change an endpoint and a viewer cannot change anything', async () => {
    useSettings.setState({ level: 'operate' });
    useStore.getState().openSettings({ page: 'aiproviders', row: 'provider:work' });
    await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
    await flush();
    const name = host.querySelector<HTMLInputElement>(`[data-provider-endpoint] input[aria-label="${t('aiProviders.field.name')}"]`)!;
    expect(name.readOnly).toBe(true);
    expect(name.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(name)).toContain(t('ui.disabled.noPermission'));
    // No Test Connection, no key's buttons: those are an administrator's.
    expect(Array.from(host.querySelectorAll('button')).some((b) => b.textContent?.includes(t('aiProviders.test')))).toBe(false);
    // An operator still turns it on and off and chooses its models.
    expect(host.querySelector<HTMLButtonElement>('[data-provider-enabled] [role=switch]')!.disabled).toBe(false);
    await act(async () => root.render(createElement(AiPage, { viewOnly: true, visit: 0, section: () => null })));
    await flush();
    expect(
      tooltipText(host.querySelector<HTMLInputElement>(`[data-provider-endpoint] input[aria-label="${t('aiProviders.field.name')}"]`)!),
    ).toContain(t('ui.disabled.viewOnly'));
    expect(host.querySelector<HTMLButtonElement>('[data-provider-enabled] [role=switch]')!.disabled).toBe(true);
    const models = host.querySelector<HTMLElement>('[data-provider-models] [role=row][data-sel-id]')!;
    await act(async () => models.click());
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    expect(host.querySelector('[data-provider-models]')!.textContent).toContain(t('ui.disabled.viewOnly'));
  });

  it('reads the list again when the hub says it changed', async () => {
    await act(async () => useProviders.getState().load());
    list = { ...list, rev: 2, providers: [api({ id: 'other' })] };
    await act(async () => {
      providersMessage({ t: 'changed', rev: 2 });
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();
    expect(useProviders.getState().providers.map((p) => p.id)).toEqual(['other']);
  });
});

describe('providerErrorText', () => {
  it('says the code, the provider and model, and what the provider said', () => {
    const e = new ProviderError('auth_failed', 'HTTP 401', { id: 'work', model: 'gpt-5', status: 401 }, 'Incorrect API key');
    const text = providerErrorText(e, { names: (id) => (id === 'work' ? 'Work' : id) });
    expect(text).toBe(
      t('failure.withDetail', { text: `${t('aiProviders.error.auth_failed')} (Work · gpt-5)`, detail: 'HTTP 401: Incorrect API key' }),
    );
    // The endpoint's own code when it gave no message.
    expect(providerErrorText(new ProviderError('rate_limited', 'HTTP 429', { id: 'p', status: 429, code: 'rate_limit_error' }))).toBe(
      t('failure.withDetail', { text: `${t('aiProviders.error.rate_limited')} (p)`, detail: 'HTTP 429: rate_limit_error' }),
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
    ).toBe(t('failure.withDetail', { text: `${t('aiProviders.error.rate_limited')} (p)`, detail: 'HTTP 429: rate_limit_error' }));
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
    const e = await providersApi.test('work').catch((x: unknown) => x);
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

describe('a provider row’s status', () => {
  it('is what the panels of its type put there (the chats: no connected machine has the agent)', async () => {
    const off = registerProviderPanel({
      id: 'test.reach',
      type: 'agent',
      component: () => null,
      rowStatus: ({ provider }) => createElement(StatusBadge, { status: 'unavailable', 'data-reach': provider.id, children: 'nowhere' }),
    });
    try {
      await act(async () => root.render(createElement(AiPage, { viewOnly: false, visit: 0, section: () => null })));
      await flush();
      const badge = host.querySelector('.provider-row[data-provider=claude] [data-reach=claude]');
      expect(badge?.getAttribute('data-status')).toBe('unavailable');
      expect(host.querySelector('.provider-row[data-provider=work] [data-reach]')).toBeNull();
    } finally {
      await act(async () => off());
    }
  });
});
