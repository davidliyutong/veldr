// Agent kinds from the shared registry (@workspace/client-core/agents).
import { describe, expect, it } from 'vitest';
import {
  AGENT_KINDS,
  agentKind,
  CHAT_ADAPTERS,
  chatAdapter,
  chatKinds,
  isSessionId,
  oneShotIsolation,
  PLACEHOLDER,
  resumeCommand,
  continueLatestArgv,
  resumeArgv,
  startArgv,
  usageProvider,
} from '@workspace/client-core/agents';
import registry from '../../../spec/generated/registry.json';

const S1 = '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f';

describe('agent kinds', () => {
  it('are the registry’s, with what the UI had in its own tables', () => {
    expect(AGENT_KINDS.length).toBe(registry.agents.length);
    expect(AGENT_KINDS[0].id).toBe('claude');
    expect(agentKind('claude')?.title).toBe('Claude Code');
    expect(agentKind('nobody')).toBeUndefined();
    expect(agentKind(undefined)).toBeUndefined();
    // The commands that continue the directory's latest conversation.
    expect(continueLatestArgv('claude')?.join(' ')).toBe('claude --continue');
    expect(continueLatestArgv('codex')?.join(' ')).toBe('codex resume --last');
    expect(continueLatestArgv('agy')?.join(' ')).toBe('agy --continue');
    expect(continueLatestArgv('opencode')?.join(' ')).toBe('opencode --continue');
    expect(continueLatestArgv('kimi')?.join(' ')).toBe('kimi --continue');
    expect(continueLatestArgv('grok')?.join(' ')).toBe('grok --continue');
    expect(AGENT_KINDS.filter((k) => k.continueLatest).map((k) => k.id)).toEqual([
      'claude',
      'codex',
      'agy',
      'opencode',
      'kimi',
      'grok',
      'pi',
    ]);
    expect(continueLatestArgv('pi')?.join(' ')).toBe('pi --continue');
    // The agents the palette starts.
    expect(AGENT_KINDS.filter((k) => k.start).map((k) => k.id)).toEqual([
      'claude',
      'codex',
      'agy',
      'gemini',
      'opencode',
      'kimi',
      'grok',
      'cursor',
      'copilot',
      'qwen',
      'amp',
      'pi',
    ]);
    expect(agentKind('claude')?.transcript).toBe('claude');
    expect(agentKind('codex')?.transcript).toBe('codex');
    expect(agentKind('agy')?.transcript).toBe('agy');
    expect(agentKind('gemini')?.transcript).toBeUndefined();
  });

  it('map agent names to usage providers and require one for limits', () => {
    expect(usageProvider('agy')).toBe('antigravity');
    expect(usageProvider('claude')).toBe('claude');
    expect(usageProvider('droid')).toBeUndefined();
    for (const k of AGENT_KINDS) if (k.usageLimits) expect(k.usageProvider, k.id).toBeDefined();
  });

  it('put only a session id that is a UUID into a command', () => {
    expect(isSessionId(S1)).toBe(true);
    expect(resumeArgv('opencode', 'ses_abcd')).toEqual(['opencode', '--session', 'ses_abcd']);
    expect(resumeArgv('codex', 'ses_abcd')).toBeUndefined();
    expect(resumeCommand('claude', S1)).toBe(`claude --resume ${S1}`);
    expect(resumeCommand('pi', S1)).toBe(`pi --session ${S1}`);
    expect(resumeCommand('codex', S1)).toBe(`codex resume ${S1}`);
    for (const bad of [
      'x; rm -rf ~',
      `${S1}; rm -rf ~`,
      `${S1}\n`,
      `'${S1}'`,
      '$(reboot)',
      '`reboot`',
      S1.toUpperCase(),
      `${S1} --dangerously-skip-permissions`,
      '',
      undefined,
    ]) {
      expect(isSessionId(bad)).toBe(false);
      expect(resumeCommand('claude', bad)).toBeUndefined();
      expect(resumeCommand('codex', bad)).toBeUndefined();
      expect(startArgv('claude', bad)).toEqual(['claude']);
    }
    // An agent without either command, and an unknown one.
    expect(resumeCommand('gemini', S1)).toBeUndefined();
    expect(resumeCommand('rm -rf ~', S1)).toBeUndefined();
  });

  it('start with a session the page chose where the agent takes one', () => {
    expect(startArgv('claude', S1)).toEqual(['claude', '--session-id', S1]);
    expect(startArgv('claude')).toEqual(['claude']);
    expect(startArgv('codex', S1)).toEqual(['codex']);
    expect(startArgv('gemini')).toEqual(['gemini']);
    expect(startArgv('droid')).toBeUndefined();
    expect(startArgv('nobody')).toBeUndefined();
    expect(agentKind('claude')?.newSession).toContain(PLACEHOLDER);
  });

  it('name the chat host’s adapter of the agents it runs, never their command', () => {
    expect(chatKinds().map((k) => k.id)).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok', 'pi']);
    expect(chatAdapter('claude')).toBe('claude');
    expect(chatAdapter('codex')).toBe('codex');
    expect(chatAdapter('agy')).toBe('acp');
    expect(chatAdapter('kimi')).toBe('acp');
    expect(chatAdapter('grok')).toBe('acp');
    expect(chatAdapter('opencode')).toBeUndefined();
    expect(chatAdapter('nobody')).toBeUndefined();
    expect(chatAdapter(undefined)).toBeUndefined();
    for (const k of AGENT_KINDS) {
      if (k.chat) expect(CHAT_ADAPTERS as readonly string[], k.id).toContain(k.chat.adapter);
      expect(Object.keys(k.chat ?? {}), k.id).toEqual(
        k.chat ? ['adapter', 'modes', ...(k.chat.isolation ? ['isolation'] : []), ...(k.id === 'pi' ? ['privateSessions'] : [])] : [],
      );
      // The permission modes its chats can start in, the default first.
      if (k.chat) expect(k.chat.modes?.[0], k.id).toBe(k.id === 'pi' ? 'full' : 'default');
    }
    expect(agentKind('agy')?.chat?.modes).toEqual(['default', 'acceptEdits', 'plan', 'auto', 'full']);
    expect(agentKind('kimi')?.chat?.modes).toEqual(['default', 'plan', 'auto', 'full']);
    expect(agentKind('grok')?.chat?.modes).toEqual(['default', 'acceptEdits', 'full']);
    // The AI assistant's one-shot tiers: Antigravity is the opt-in one.
    expect(Object.fromEntries(chatKinds().map((k) => [k.id, oneShotIsolation(k.id)]))).toEqual({
      claude: 'strict',
      codex: 'strict',
      agy: 'opt_in',
      kimi: 'ephemeral_home',
      grok: 'ephemeral_home',
      pi: 'strict',
    });
    expect(oneShotIsolation('opencode')).toBeUndefined();
  });
});
