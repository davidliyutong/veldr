// @vitest-environment jsdom
//
// The chat plugin on the page (plugins/chat): its switch and settings, its
// pane kind, the leaf's checked chat id and agent, the protocol's mirror
// of the chat host's values, and what it adds to the app (a new-tab item
// for each agent with chats, its panel, its status bar item, its command,
// the panes' statuses). Its views are in chatPane.test.tsx, its connection
// in chatConnection.test.ts, the rest in chatPlugin.test.tsx.

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import registry from '../../../../spec/generated/registry.json';
import { CHAT_PROVIDERS } from '../api';
import { hasMessage, setLocale, t } from '../../../../renderer/src/i18n';
import { chatPlugin } from '..';
import { detachedCacheSize, dropSources, holdSource } from '../source';
import { PluginHost } from '../../../../renderer/src/plugin-host/platform';
import { FakeChatHub } from './chatFake';
import * as P from '@workspace/conversation/wire';
import { chatRef } from '../view';
import { enableSetting, newTabGroups, pluginOn } from '../../../../renderer/src/plugin-host/registry';
import { useSettings } from '@host/settings';
import type { PluginView } from '@host/layout';
import { withPlugins } from '@test/plugins';

withPlugins([chatPlugin]);

beforeAll(() => setLocale('en'));
afterEach(() => {
  useSettings.setState({ values: {} });
  vi.unstubAllGlobals();
});

const ID = 'c0123456789abcdef';
const view = (extra: Record<string, unknown>): PluginView => ({ id: 'v1', plugin: 'chat', kind: 'chat', ...extra });

describe('the chat plugin', () => {
  it('is on by default, with its settings page, a new-tab item for each agent with chats, a panel and a status item', () => {
    expect(enableSetting(chatPlugin)).toBe('plugins.chat.enabled');
    expect(pluginOn(chatPlugin)).toBe(true);
    expect(chatPlugin.settings?.section).toBe('chat');
    expect(chatPlugin.settings?.layout).toBeDefined();
    expect(chatPlugin.paneViews?.chat.iconFor).toBeDefined();
    const defaults = registry.settings as Record<string, unknown>;
    expect(defaults['plugins.chat.enabled']).toBe(true);
    expect(defaults['chat.permissionMode']).toBe('default');
    expect(defaults['chat.allowFullAccess']).toBe(false);
    expect(defaults['chat.compactOptions']).toBe(false);
    expect(defaults['chat.minimap']).toBe(true);
    expect(CHAT_PROVIDERS).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok', 'pi']);
    const keys = [
      'chat.allowFullAccess',
      'chat.autoCompactRatio',
      'chat.compactOptions',
      'chat.contextWindowTokens',
      'chat.globalInstructions',
      'chat.handoffMaxKB',
      'chat.idleStopMinutes',
      'chat.maxChatMB',
      'chat.maxChats',
      'chat.maxLive',
      'chat.maxTotalMB',
      'chat.minimap',
      'chat.permissionMode',
      'chat.retentionDays',
    ];
    for (const k of CHAT_PROVIDERS) {
      keys.push(`chat.lastModel.${k}`, `chat.newTabMenu.${k}`, `chat.permissionMode.${k}`);
      expect(defaults[`chat.permissionMode.${k}`]).toBe('inherit');
      // Chats with each agent are a purpose of the AI provider registry, on by default with the agent's own model.
      expect(defaults[`purpose.chat.${k}`]).toBe(`${k}/`);
      expect(defaults[`chat.lastModel.${k}`]).toBe('');
      // Each agent is in the new-tab menu until the user takes it out.
      expect(defaults[`chat.newTabMenu.${k}`]).toBe(true);
    }
    expect(
      Object.keys(defaults)
        .filter((k) => k.startsWith('chat.'))
        .sort(),
    ).toEqual(keys.sort());
    // The modes' words are one vocabulary, shared with the chat's own menu.
    for (const mode of P.MODES) expect(registry.i18n).toContain(`vocab.chat.mode.${mode}`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 500 })),
    );
    expect(newTabGroups('a').map((g) => g.map((i) => i.id))).toEqual([['chat.claude', 'chat.codex', 'chat.agy', 'chat.kimi', 'chat.grok']]);
    vi.unstubAllGlobals();
    expect(hasMessage('chat.newTab.agy')).toBe(true);
    expect(chatPlugin.panels?.map((p) => p.id)).toEqual(['chat']);
    expect(chatPlugin.statusItems?.map((i) => (typeof i === 'object' ? i.id : ''))).toEqual(['chat.usage']);
    expect(Object.keys(chatPlugin.commands ?? {})).toEqual(['chat.new']);
    expect(chatPlugin.viewStatus).toBeDefined();
  });

  it('takes a leaf’s chat id only in the host’s form, and its agent only when the host runs it', () => {
    expect(chatRef(view({ chat: ID, agent: 'claude' }))).toEqual({ chat: ID, agent: 'claude' });
    expect(chatRef(view({ chat: ID, agent: 'kimi' }))).toEqual({ chat: ID, agent: 'kimi' });
    for (const bad of [
      '',
      'c0123',
      ID.toUpperCase(),
      `${ID}0`,
      `../${ID}`,
      `${ID}\n`,
      'd0123456789abcdef',
      7,
      null,
      undefined,
      { id: ID },
    ]) {
      expect(chatRef(view({ chat: bad, agent: 'codex' })).chat, String(bad)).toBeUndefined();
      expect(P.isChatId(bad)).toBe(false);
    }
    for (const bad of ['opencode', 'gemini', 'nobody', '', 3, undefined]) {
      expect(chatRef(view({ chat: ID, agent: bad })).agent, String(bad)).toBeUndefined();
    }
    const pane = chatPlugin.paneViews!.chat;
    expect(pane.title('m', view({ chat: ID, agent: 'codex' }))).toBe('Codex');
    expect(pane.title('m', view({ chat: ID, agent: 'rm -rf ~' }))).toBe(t('chat.pane'));
  });

  it('uses the page endpoints and option ids understood by the adapters', () => {
    expect(P.WS_PATH).toBe('/api/p/chat/ws');
    expect(P.STATES_PATH).toBe('/api/p/chat/states');
    expect(P.planOption('acceptEdits')).toBe('plan:acceptEdits');
    expect([P.OPTION_ALLOW_ONCE, P.OPTION_ALLOW_SESSION, P.OPTION_REJECT_ONCE]).toEqual(['allow_once', 'allow_session', 'reject_once']);
  });

  it('says every code of an error the page may receive in words, but the generic ones', () => {
    // failed and transport: what failed says it in its message.
    for (const code of P.ERROR_CODES.filter((c) => c !== 'failed' && c !== 'transport'))
      expect(hasMessage(`conversation.error.${code}`) || hasMessage(`chat.error.${code}`), code).toBe(true);
    for (const code of ['not_allowed', 'not_running', 'upgrading', 'no_terminal_core', 'start_failed', 'lost', 'not_attached'])
      expect(P.ERROR_CODES, code).toContain(code);
  });

  it('drops held chat sources and detached snapshots when the chat plugin deactivates', async () => {
    dropSources();
    const chats = new FakeChatHub();
    chats.install();
    const host = new PluginHost();
    host.register({
      id: 'chat',
      activate: (ctx) => chatPlugin.activate?.(ctx),
    });
    await host.activate('chat');
    const first = holdSource('m', ID);
    const stopSpy = vi.spyOn(first.source, 'stop');
    first.release();
    // Create a second held source and also verify deactivation drops held sources & clears detached cache.
    const second = holdSource('m', 'c0123456789abcde0');
    const secondStopSpy = vi.spyOn(second.source, 'stop');
    await host.deactivate('chat');
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(secondStopSpy).toHaveBeenCalledTimes(1);
    expect(detachedCacheSize()).toBe(0);
    // Holding again after deactivation creates a fresh ChatSourceImpl instance.
    const third = holdSource('m', ID);
    expect(third.source).not.toBe(first.source);
    third.release();
    dropSources();
  });
});
