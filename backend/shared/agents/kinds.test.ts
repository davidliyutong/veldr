import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ADAPTERS,
  Adapter,
  ONE_SHOT_ISOLATIONS,
  PLACEHOLDER,
  all,
  byId,
  chatIds,
  chatKinds,
  chatSpec,
  oneShots,
  validSessionId,
  validSessionIdFor,
  type Kind,
} from './kinds.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { MODES } from '#shared/proto/chatproto/index.ts';
import { PROVIDERS } from '../../../plugins/usage/hub/settings.ts';
import { acpIsolationMode } from '../../../plugins/chat/machine/acp/oneshot.ts';

const repo = REPO_ROOT;
const ids = (list: Kind[]) => list.map((k) => k.id);
const sorted = (list: string[]) => [...list].sort();

// The detector's manifests (features/agents/machine/detect/manifests), by
// id: each file's top-level id.
function manifestIds(): string[] {
  const dir = join(repo, 'plugins/agents/machine/detect/manifests');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.toml'))
    .map((f) => {
      const id = readFileSync(join(dir, f), 'utf8').match(/^id\s*=\s*"([^"]+)"/m)?.[1];
      if (!id) throw new Error(`${f}: no id`);
      return id;
    })
    .sort();
}

// The registry the web UI reads (spec/generated/registry.json).
const registry = () => JSON.parse(readFileSync(join(repo, 'spec/generated/registry.json'), 'utf8'));

// The registry, the detector's manifests and the settings' list of agents
// name the same agents; each provider of the AI usage plugin a kind names
// is one of its providers.
test('kinds match the manifests and the settings', () => {
  const manifests = manifestIds();
  const got = ids(all());
  expect(new Set(got).size).toBe(got.length);
  expect(sorted(got)).toEqual(manifests);
  // The settings' list of silent agents offers the kinds' ids
  // (uisettings.Agents); its default is one of them.
  const muted = registry().settings['notifications.mutedAgents'] as string[];
  for (const id of muted) expect(got).toContain(id);
  for (const k of all()) {
    expect(k.title).not.toBe('');
    if (k.usageProvider !== undefined) expect<readonly string[]>(PROVIDERS).toContain(k.usageProvider);
    if (k.usageLimits !== undefined) {
      expect(k.usageLimits).toBe(true);
      expect(k.usageProvider).toBeDefined();
    }
    if (k.transcript !== undefined) {
      expect(k.resumeById).toBeDefined();
      expect(k.continueLatest).toBeDefined();
    }
    if (k.newSession !== undefined) expect(k.start).toBeDefined();
    for (const tokens of [k.newSession, k.resumeById]) if (tokens) expect(tokens).toContain(PLACEHOLDER);
  }
  expect(byId('agy')?.usageProvider).toBe('antigravity');
});

// The values the web UI had in its own tables before the registry: the
// commands that continue a directory's latest conversation, and the agents
// the command palette starts, in its order.
test('kinds keep the UI’s commands', () => {
  const cont: Record<string, string> = {};
  const started: string[] = [];
  for (const k of all()) {
    if (k.continueLatest) cont[k.id] = k.continueLatest.join(' ');
    if (k.start) {
      started.push(k.id);
      expect(k.start).toEqual([k.id]);
    }
  }
  expect(cont).toEqual({
    claude: 'claude --continue',
    codex: 'codex resume --last',
    agy: 'agy --continue',
    opencode: 'opencode --continue',
    kimi: 'kimi --continue',
    grok: 'grok --continue',
    pi: 'pi --continue',
  });
  expect(started).toEqual(['claude', 'codex', 'agy', 'gemini', 'opencode', 'kimi', 'grok', 'cursor', 'copilot', 'qwen', 'amp', 'pi']);
  expect(byId('pi')?.resumeById).toEqual(['pi', '--session', PLACEHOLDER]);
  expect(byId('pi')?.newSession).toEqual(['--session-id', PLACEHOLDER]);
  const claude = byId('claude')!;
  expect(claude.resumeById).toEqual(['claude', '--resume', PLACEHOLDER]);
  expect([...claude.start!, ...claude.newSession!]).toEqual(['claude', '--session-id', PLACEHOLDER]);
  const codex = byId('codex')!;
  expect(codex.resumeById).toEqual(['codex', 'resume', PLACEHOLDER]);
  expect(codex.newSession).toBeUndefined();
  const agy = byId('agy')!;
  expect(agy.resumeById).toEqual(['agy', '--resume', PLACEHOLDER]);
  expect(agy.newSession).toBeUndefined();
  expect(byId('kimi')?.resumeById).toEqual(['kimi', '--session', PLACEHOLDER]);
  expect(byId('grok')?.resumeById).toEqual(['grok', '--resume', PLACEHOLDER]);
  expect(byId('opencode')?.resumeById).toEqual(['opencode', '--session', PLACEHOLDER]);
  expect(byId('nobody')).toBeUndefined();
});

// Only a lower-case UUID is a session id: quotes, separators,
// substitutions and newlines are refused.
test('session ids', () => {
  const good = '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f';
  expect(validSessionId(good)).toBe(true);
  for (const bad of [
    '',
    '0B6F5C1E-8D3A-4C2B-9E1F-2A3B4C5D6E7F',
    good + ' ',
    ' ' + good,
    good + '\n',
    good + '; rm -rf ~',
    '$(id)',
    '`id`',
    'x; rm -rf ~',
    "'" + good + "'",
    '0b6f5c1e8d3a4c2b9e1f2a3b4c5d6e7f',
    '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7',
    '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7f0',
    '../../etc/passwd',
    '0b6f5c1e-8d3a-4c2b-9e1f-2a3b4c5d6e7g',
  ]) {
    expect(validSessionId(bad)).toBe(false);
    expect(validSessionIdFor('claude', bad)).toBe(false);
    expect(validSessionIdFor('opencode', bad)).toBe(false);
  }
  expect(validSessionIdFor('opencode', 'ses_abc12345')).toBe(true);
  expect(validSessionIdFor('opencode', good)).toBe(true);
  expect(validSessionIdFor('claude', 'ses_abc12345')).toBe(false);
  expect(validSessionIdFor('opencode', 'ses_../bad')).toBe(false);
});

// The registry cannot be changed through what all, byId, chatKinds and
// chatSpec return.
test('kinds are copies', () => {
  const k = byId('claude')!;
  k.start![0] = 'rm';
  k.chat!.adapter = Adapter.ACP;
  all()[0]!.resumeById![0] = 'rm';
  chatKinds()[0]!.start![0] = 'rm';
  const spec = chatSpec('claude')!;
  spec.argv[0] = 'rm';
  spec.adapter = Adapter.ACP;
  const grok = chatSpec('grok')!;
  grok.modes.push('plan');
  grok.oneShot!.isolation = 'strict';
  oneShots()[0]![1].isolation = 'opt_in';
  byId('kimi')!.chat!.modes.push('acceptEdits');
  grok.newSessionMeta!.yoloMode = true;
  grok.argv.splice(1, grok.argv.length - 1, '--yolo');
  const again = byId('claude')!;
  expect(again.start![0]).toBe('claude');
  expect(again.resumeById![0]).toBe('claude');
  expect(again.chat!.adapter).toBe(Adapter.Claude);
  expect(chatSpec('claude')).toEqual({
    adapter: Adapter.Claude,
    modes: ['default', 'acceptEdits', 'plan', 'full'],
    argv: ['claude'],
    oneShot: { isolation: 'strict', minVersion: '2.1.0' },
  });
  expect(chatSpec('grok')!.newSessionMeta).toEqual({ yoloMode: false });
  expect(chatSpec('grok')!.argv).toEqual(['grok', 'agent', '--no-leader', 'stdio']);
  expect(chatSpec('grok')!.modes).toEqual(['default', 'acceptEdits', 'full']);
  expect(chatSpec('grok')!.oneShot).toEqual({ isolation: 'ephemeral_home' });
  expect(oneShots()[0]).toEqual(['claude', { isolation: 'strict', minVersion: '2.1.0' }]);
  expect(byId('kimi')!.chat!.modes).toEqual(['default', 'plan', 'auto', 'full']);
  expect(() => (ADAPTERS as string[]).push('x')).toThrow();
  expect(() => (ONE_SHOT_ISOLATIONS as string[]).push('x')).toThrow();
});

// The kinds the chat host runs: each has a detector manifest (so its
// terminals are recognized too), an adapter of the host's, and a command
// whose program is the one the kind starts in a terminal; ACP's session
// metadata is a JSON object. OpenCode has none: its ACP mode listens on a
// TCP port without authentication.
test('chat kinds', () => {
  const manifests = manifestIds();
  expect(ids(chatKinds())).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok', 'pi']);
  expect(chatIds()).toEqual(ids(chatKinds()));
  for (const k of all()) {
    const spec = chatSpec(k.id);
    if (!k.chat) {
      expect(spec).toBeUndefined();
      expect(ids(chatKinds())).not.toContain(k.id);
      continue;
    }
    expect(spec?.adapter).toBe(k.chat.adapter);
    expect(manifests).toContain(k.id);
    expect(ADAPTERS).toContain(k.chat.adapter);
    expect(spec!.argv.length).toBeGreaterThan(0);
    expect(k.start?.length).toBeGreaterThan(0);
    expect(spec!.argv[0]).toBe(k.start![0]!);
    // Its permission modes: some of chatproto's, in their order, the
    // default first, as the kind's JSON has them.
    expect(spec!.modes[0]).toBe(k.id === 'pi' ? 'full' : 'default');
    expect(spec!.modes).toEqual(MODES.filter((m) => spec!.modes.includes(m)));
    expect(k.chat.modes).toEqual(spec!.modes);
    // Its one-shot's tier, which the UI tells (an opt-in agent).
    expect(k.chat.isolation).toBe(spec!.oneShot?.isolation);
    const meta = spec!.newSessionMeta;
    if (meta !== undefined) {
      expect(k.chat.adapter).toBe(Adapter.ACP);
      expect(typeof meta === 'object' && meta !== null && !Array.isArray(meta)).toBe(true);
    }
  }
  expect(byId('opencode')!.chat).toBeUndefined();
  expect(chatSpec('opencode')).toBeUndefined();
  const want: Record<string, string> = {
    claude: 'claude [claude]',
    codex: 'codex [codex app-server --listen stdio://]',
    agy: 'acp [agy acp --stdio]',
    kimi: 'acp [kimi acp]',
    grok: 'acp [grok agent --no-leader stdio]',
    pi: 'pi [pi]',
  };
  for (const [id, w] of Object.entries(want)) {
    const spec = chatSpec(id)!;
    expect(`${spec.adapter} [${spec.argv.join(' ')}]`).toBe(w);
  }
  expect(ADAPTERS).toEqual(['claude', 'codex', 'acp', 'pi']);
  const modes = Object.fromEntries(chatKinds().map((k) => [k.id, k.chat!.modes.join(' ')]));
  expect(modes).toEqual({
    claude: 'default acceptEdits plan full',
    codex: 'default acceptEdits plan full',
    agy: 'default acceptEdits plan auto full',
    kimi: 'default plan auto full',
    grok: 'default acceptEdits full',
    pi: 'full',
  });
});

// The AI assistant's one-shots: kinds with a chat, each with a tier; an
// ACP agent's tier is its sandbox profile's (an ephemeral home needs one
// that knows where its credentials are), and only a strict tier names the
// oldest version that has its flags.
test('one-shots', () => {
  const got = Object.fromEntries(oneShots().map(([id, o]) => [id, o]));
  expect(got).toEqual({
    claude: { isolation: 'strict', minVersion: '2.1.0' },
    codex: { isolation: 'strict', minVersion: '0.172.0' },
    agy: { isolation: 'opt_in' },
    kimi: { isolation: 'ephemeral_home' },
    grok: { isolation: 'ephemeral_home' },
    pi: { isolation: 'strict', minVersion: '1.0.4' },
  });
  for (const [id, o] of oneShots()) {
    const spec = chatSpec(id)!;
    expect(spec.oneShot).toEqual(o);
    expect(ONE_SHOT_ISOLATIONS).toContain(o.isolation);
    if (o.minVersion !== undefined) expect(o.minVersion).toMatch(/^\d+\.\d+\.\d+$/);
    if (spec.adapter === Adapter.ACP) expect(acpIsolationMode(id)).toBe(o.isolation as 'ephemeral_home' | 'opt_in');
    else expect(o.isolation).toBe('strict');
  }
});

// What the features derive from the kinds, as the registry's settings
// write it: each chat kind's permission mode, purpose, last model and item
// in the new-tab menu, and each usage provider's switch.
test('the settings of each kind', () => {
  const settings = registry().settings as Record<string, unknown>;
  for (const id of chatIds()) {
    expect(settings[`chat.permissionMode.${id}`]).toBe('inherit');
    expect(settings[`purpose.chat.${id}`]).toBe(`${id}/`);
    expect(settings[`chat.lastModel.${id}`]).toBe('');
    expect(settings[`chat.newTabMenu.${id}`]).toBe(true);
  }
  for (const k of all()) if (k.usageProvider) expect(settings[`usage.providers.${k.usageProvider}`]).toBe(true);
});

describe('JSON', () => {
  // The kinds' JSON, as the web UI reads it from the generated registry.
  test('a kind', () => {
    expect(JSON.stringify(byId('codex'))).toBe(
      '{"id":"codex","title":"Codex","usageProvider":"codex","usageLimits":true,"start":["codex"],"continueLatest":["codex","resume","--last"],"resumeById":["codex","resume","{id}"],"transcript":"codex","chat":{"adapter":"codex","modes":["default","acceptEdits","plan","full"],"isolation":"strict"}}',
    );
    expect(JSON.stringify(byId('agy'))).toBe(
      '{"id":"agy","title":"Antigravity","usageProvider":"antigravity","usageLimits":true,"start":["agy"],"continueLatest":["agy","--continue"],"resumeById":["agy","--resume","{id}"],"transcript":"agy","chat":{"adapter":"acp","modes":["default","acceptEdits","plan","auto","full"],"isolation":"opt_in"}}',
    );
    // A chat's command, environment, session metadata and one-shot's
    // minimum version stay on the machine's and the hub's side.
    expect(JSON.stringify(byId('grok'))).toBe(
      '{"id":"grok","title":"Grok","usageProvider":"grok","usageLimits":true,"start":["grok"],"continueLatest":["grok","--continue"],"resumeById":["grok","--resume","{id}"],"transcript":"grok","chat":{"adapter":"acp","modes":["default","acceptEdits","full"],"isolation":"ephemeral_home"}}',
    );
    expect(JSON.stringify(byId('kimi'))).toBe(
      '{"id":"kimi","title":"Kimi Code","usageProvider":"kimi","usageLimits":true,"start":["kimi"],"continueLatest":["kimi","--continue"],"resumeById":["kimi","--session","{id}"],"transcript":"kimi","chat":{"adapter":"acp","modes":["default","plan","auto","full"],"isolation":"ephemeral_home"}}',
    );
    expect(JSON.stringify(byId('opencode'))).toBe(
      '{"id":"opencode","title":"OpenCode","usageProvider":"opencode","start":["opencode"],"continueLatest":["opencode","--continue"],"resumeById":["opencode","--session","{id}"],"transcript":"opencode"}',
    );
    expect(JSON.stringify(byId('droid'))).toBe('{"id":"droid","title":"Droid"}');
  });

  // The registry the hub generates (kernel/config/registry.ts) is the same,
  // member for member and in order.
  test('the generated registry', () => {
    expect(JSON.stringify(registry().agents)).toBe(JSON.stringify(all()));
  });
});
