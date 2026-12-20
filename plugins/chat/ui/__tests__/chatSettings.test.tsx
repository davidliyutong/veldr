// @vitest-environment jsdom
//
// The chat plugin's settings page (plugins/chat/SettingsPage.tsx) and the
// chat helpers that read the AI provider registry: which agents chats
// offer (the agent's entry on, purpose.chat.<kind> not off), the models a
// chat's picker shows (the entry's visibleModels) and the model a new
// chat starts with (purpose.chat.<kind>'s model, @last the one chosen last).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn() } }));

import { storage } from '@workspace/client-core/brand';
import { setLocale, t } from '../../../../renderer/src/i18n';
import { ChatAgentPanel } from '../AgentPanel';
import { ChatSettingsPage } from '../SettingsPage';
import { isChatProviderEnabled, lastModelFor, modelUnavailable, rememberModel, startModelOptions, visibleModelsFor } from '../api';
import { offeredKinds, resetChats } from '../state';
import { supplyProviders, agent } from '@test/providers';
import { useSettings, type SettingDef, type SettingState, type SettingValue } from '@host/settings';
import { loadPref, useStore } from '../../../../renderer/src/state/store';
import { settle } from '@test/hub';

const ui = withTestRoot();

const DEFS: SettingDef[] = [
  {
    owner: 'backend',
    key: 'chat.permissionMode',
    vocab: 'chat.mode',
    type: 'enum',
    default: 'default',
    scope: 'machine',
    section: 'chat',
    order: 10,
  },
  { owner: 'backend', key: 'chat.idleStopMinutes', type: 'number', default: 30, scope: 'machine', section: 'chat', order: 20 },
  {
    owner: 'backend',
    key: 'chat.permissionMode.claude',
    type: 'enum',
    enum: ['inherit', 'default', 'plan'],
    default: 'inherit',
    scope: 'machine',
    section: 'chat',
    group: 'chatAgents',
    order: 80,
    inheritsFrom: 'chat.permissionMode',
    entity: { kind: 'agent', id: 'claude' },
  },
  {
    owner: 'ui',
    key: 'chat.newTabMenu.claude',
    type: 'bool',
    default: true,
    scope: 'app',
    section: 'chat',
    group: 'chatAgents',
    order: 100,
    entity: { kind: 'agent', id: 'claude' },
  },
  {
    owner: 'backend',
    key: 'chat.lastModel.claude',
    type: 'string',
    default: '',
    scope: 'app',
    section: 'chat',
    group: 'chatAgents',
    order: 120,
  },
];

const values = (v: Record<string, SettingValue>): Record<string, SettingState> =>
  Object.fromEntries(Object.entries(v).map(([k, x]) => [k, { value: x, source: 'global' as const }]));

beforeEach(() => {
  setLocale('en');
  storage.remove('chat.lastModel.claude');
  resetChats();
  useSettings.setState({ values: {}, defs: DEFS, loaded: true });
  supplyProviders([agent('claude'), agent('codex'), agent('agy')]);
});

afterEach(async () => {
  await ui.unmount();
  storage.remove('chat.lastModel.claude');
  useStore.getState().openSettings(false);
  resetChats();
  vi.unstubAllGlobals();
});

it('only offers a Full-only agent on a machine where its effective mode is Full and Full is allowed', () => {
  supplyProviders([agent('pi')]);
  const available = (m: string) => offeredKinds(m).some((k) => k.id === 'pi');
  expect(available('m1')).toBe(false);
  useSettings.setState({ values: values({ 'chat.allowFullAccess': true }) });
  expect(available('m1')).toBe(false);
  useSettings.setState({
    values: {
      ...values({ 'chat.permissionMode.pi': 'full' }),
      'chat.allowFullAccess': { value: false, source: 'global', machines: { m1: true } },
    },
  });
  expect(available('m1')).toBe(true);
  expect(available('m2')).toBe(false);
  useSettings.setState({ values: values({ 'chat.allowFullAccess': false, 'chat.permissionMode.pi': 'full' }) });
  expect(available('m1')).toBe(false);
});

describe('ChatSettingsPage', () => {
  const render = (machine?: string) =>
    ui.renderAsync(
      createElement(ChatSettingsPage, {
        // A machine's scope has its settings only (SettingsPage: machineScoped).
        defs: DEFS.filter((d) => !machine || d.scope !== 'app'),
        rows: (list) => createElement('div', { 'data-rows': list.map((d) => d.key).join(',') }),
        lead: createElement('div', { 'data-lead': '1' }),
        footer: createElement('div', { 'data-footer': '1' }),
        visit: 0,
        machine,
      }),
    );

  it('shows the chat settings, then each agent as one row leading to its page', async () => {
    await render();
    await act(settle);
    const rows = Array.from(ui.host.querySelectorAll('[data-rows]')).map((e) => e.getAttribute('data-rows'));
    // The plugin's own settings; the model chosen last is no setting to edit,
    // and an agent's own are on its page.
    expect(rows).toEqual(['chat.permissionMode,chat.idleStopMinutes']);
    const claude = ui.host.querySelector<HTMLElement>('[data-chat-agents] [data-agent="claude"]')!;
    // A setting's row: its name and state, what it starts with, its page's button at the end.
    expect(claude.classList.contains('setting')).toBe(true);
    expect(claude.querySelector('.setting-end button')?.textContent).toBe(t('chat.agent.open'));
    expect(claude.querySelector('.ui-badge')?.textContent).toBe(t('chat.agent.offered'));
    expect(claude.textContent).toContain(t('settings.followValue', { value: t('vocab.chat.mode.default') }));
    expect(ui.host.querySelectorAll('[data-chat-agents] [data-agent]').length).toBeGreaterThan(1);
    await act(async () => claude.querySelector<HTMLButtonElement>('button')!.click());
    expect(useStore.getState().settingsTab?.view).toMatchObject({ page: 'aiproviders', row: 'provider:claude' });
    expect(ui.host.querySelector('[data-footer]')).toBeTruthy();
  });

  it("lists the agents' modes as rows in a machine's scope, which can have its own", async () => {
    await render('m1');
    await act(settle);
    const rows = Array.from(ui.host.querySelectorAll('[data-rows]')).map((e) => e.getAttribute('data-rows'));
    expect(rows).toEqual(['chat.permissionMode,chat.idleStopMinutes,chat.permissionMode.claude']);
    expect(ui.host.querySelector('[data-chat-agents]')).toBeNull();
  });
});

describe("an agent's page", () => {
  it('has its chats’ rows: the start model, the mode and whether the new-tab menu lists it', async () => {
    await ui.renderAsync(createElement(ChatAgentPanel, { provider: agent('claude') }));
    await act(settle);
    const row = ui.host.querySelector<HTMLElement>('[data-agent-chats="claude"] [data-key="chat.newTabMenu.claude"]')!;
    expect(row.textContent).toContain('Show Claude Code in the new tab menu');
    expect(row.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
    expect(ui.host.querySelector('[data-key="chat.permissionMode.claude"]')).toBeTruthy();
  });

  it('links to Plugins settings when the Chats plugin is disabled', async () => {
    const openSettings = vi.fn();
    const prev = useStore.getState().openSettings;
    useStore.setState({ openSettings });
    useSettings.setState({ values: { ...useSettings.getState().values, 'plugins.chat.enabled': { value: false, source: 'global' } } });
    try {
      await ui.renderAsync(createElement(ChatAgentPanel, { provider: agent('claude') }));
      await act(settle);
      const btn = ui.host.querySelector<HTMLButtonElement>('.chat-agent-why button.link')!;
      expect(btn).not.toBeNull();
      await act(async () => btn.click());
      expect(openSettings).toHaveBeenCalledWith({ page: 'plugins', row: 'chat' });
    } finally {
      useStore.setState({ openSettings: prev });
    }
  });
});

describe('chat helpers on the registry', () => {
  it('offers an agent while its entry is on and its chat purpose is not off', () => {
    expect(isChatProviderEnabled({}, 'claude')).toBe(true);
    expect(isChatProviderEnabled(values({ 'purpose.chat.claude': '' }), 'claude')).toBe(false);
    supplyProviders([agent('claude', { enabled: false }), agent('codex')]);
    expect(isChatProviderEnabled({}, 'claude')).toBe(false);
    expect(isChatProviderEnabled({}, 'agy')).toBe(false);
    expect(offeredKinds('m1').map((k) => k.id)).not.toContain('claude');
    // Until the registry is read, every kind is offered.
    supplyProviders();
    expect(isChatProviderEnabled({}, 'claude')).toBe(true);
  });

  it("starts chats with the purpose's model among the shown ones, the one chosen last for @last", () => {
    supplyProviders([agent('claude', { visibleModels: ['opus', 'sonnet'] })]);
    expect(visibleModelsFor({}, 'claude')).toEqual(['opus', 'sonnet']);
    expect(startModelOptions(values({ 'purpose.chat.claude': 'claude/sonnet' }), 'claude')).toEqual({ model: 'sonnet', models: ['opus'] });
    expect(startModelOptions(values({ 'purpose.chat.claude': 'claude/@last', 'chat.lastModel.claude': 'opus' }), 'claude')).toEqual({
      model: 'opus',
      models: ['sonnet'],
    });
    expect(modelUnavailable({}, 'claude', 'haiku')).toBe('hidden');
    expect(modelUnavailable({}, 'claude', 'opus', ['sonnet'])).toBe('withdrawn');
    // All shown: the agent's default when none is chosen.
    supplyProviders([agent('claude')]);
    expect(startModelOptions(values({ 'purpose.chat.claude': 'claude/' }), 'claude')).toEqual({});
  });

  it('stores chat.lastModel MRU in client prefs with one-way fallback from legacy settings.json', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    // Falls back one-way to legacy settings.json value when no client pref exists yet.
    const legacy = values({ 'purpose.chat.claude': 'claude/@last', 'chat.lastModel.claude': 'opus' });
    expect(lastModelFor(legacy, 'claude')).toBe('opus');

    // Remembering a new model writes to client prefs only (zero PUT requests to settings.json).
    useSettings.setState({ values: legacy });
    await rememberModel('claude', 'sonnet');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(loadPref('chat.lastModel.claude', '')).toBe('sonnet');
    // Client pref takes precedence over stale legacy settings.json value.
    expect(lastModelFor(legacy, 'claude')).toBe('sonnet');
    expect(startModelOptions(legacy, 'claude')).toEqual({ model: 'sonnet' });
  });
});
