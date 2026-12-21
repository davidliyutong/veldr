// Regression tests for chat host + AgentHarnessCompiler lifecycle:
//   - Sleep/wake keeps full managed MCP, rules, and core context config (zero amnesia)
//   - ACP firstTurnPreamble is injected once and NOT duplicated on subsequent wakes
//   - Disabling workspace Managed Config after creation yields zero managed content on wake
//   - Persisted workspaceId survives chat host restart without persisting managedConfigEnabled
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { Client, testHosts, text, type TestHost } from './testing.ts';

const { host, cleanup } = testHosts();
afterEach(cleanup);

function installNodeBundle(baseDir: string, version: string): void {
  const root = join(baseDir, 'collab-config');
  const verDir = join(root, 'versions', version);
  mkdirSync(join(verDir, 'mcp'), { recursive: true, mode: 0o700 });
  mkdirSync(join(verDir, 'rules'), { recursive: true, mode: 0o700 });
  mkdirSync(join(verDir, 'skills', 'release'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(verDir, 'mcp', 'docs.json'),
    JSON.stringify({ mcpServers: { docs: { command: '/usr/bin/env', args: ['node', 'docs.js'] } } }),
    'utf8',
  );
  writeFileSync(join(verDir, 'rules', 'policy.md'), '# Policy\nAlways run unit tests.\n', 'utf8');
  writeFileSync(join(verDir, 'skills', 'release', 'SKILL.md'), '# Release\nVerify changelog.\n', 'utf8');
  symlinkSync(verDir, join(root, 'current'));
}

function harnessSpecs(id: string): ChatSpec | undefined {
  if (id === 'codex') {
    return { adapter: 'codex' as ChatSpec['adapter'], modes: ['default', 'acceptEdits', 'plan', 'full'], argv: ['/bin/sh', '--codex'] };
  }
  if (id === 'agy') {
    return { adapter: 'acp' as ChatSpec['adapter'], modes: ['default', 'acceptEdits', 'plan', 'auto', 'full'], argv: ['/bin/sh', '--agy'] };
  }
  return undefined;
}

async function chatSnapshot(h: TestHost, id: string): Promise<chat.Chat | undefined> {
  const res = await h.request({ op: chat.Op.Chats });
  return res.chats?.find((c) => c.id === id);
}

describe('chat host harness compilation across sleep/wake and managed disable', () => {
  test('sleep/wake preserves managed MCP, rules, and core context config; disabling managed config strips all managed content on wake', async () => {
    const version = 'v1-deadbeef';
    const h = await host((t) => {
      installNodeBundle(t.base, version);
      t.o.adapters = { codex: t.fake, acp: t.fake };
      t.o.spec = harnessSpecs;
      t.o.settings = {
        ...chat.defaultHostSettings(),
        contextWindowTokens: 1_000_000,
        autoCompactRatio: 0.8,
        globalInstructions: 'Global test rule.',
      };
    });

    // 1. Start Codex chat with workspaceId + hub-authoritative managed: { enabled: true, version }.
    const res = await h.request({
      op: chat.Op.New,
      kind: 'codex',
      cwd: h.cwd,
      workspaceId: 'ws-alpha',
      managed: { enabled: true, version },
      options: { model: 'gpt-5.4' },
    });
    expect(res.ok).toBe(true);
    const id = res.chat!.id;
    expect(res.chat!.workspaceId).toBe('ws-alpha');

    const s1 = await h.fake.session();
    expect(s1.p.mcpServers?.map((m) => m.name)).toContain('docs');
    expect(String(s1.p.codexHarness?.threadConfig.developer_instructions)).toContain('Always run unit tests.');
    expect(String(s1.p.codexHarness?.threadConfig.developer_instructions)).toContain('Global test rule.');
    expect(s1.p.codexHarness?.threadConfig.model_context_window).toBe(1_000_000);
    expect(s1.p.codexHarness?.threadConfig.model_auto_compact_token_limit).toBe(800_000);
    expect((await chatSnapshot(h, id))?.managedVersion).toBe(version);

    // Run one turn so the chat acquires a sessionId to resume after sleep.
    const att = await h.attach(id);
    expect(
      await att.command({
        op: chat.CommandOp.Prompt,
        content: text('first'),
        managed: { enabled: true, version },
      }),
    ).toBeUndefined();
    expect(await s1.calls.next()).toBe('prompt:first');
    s1.endTurn('end_turn');
    await att.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);

    // 2. Simulate idle sleep (`stopAgent(State.Sleeping)`), then wake with a new prompt.
    const stopped = h.chat(id).stopAgent(chat.State.Sleeping);
    await h.host.endSession(stopped, false);
    expect((await chatSnapshot(h, id))?.state).toBe(chat.State.Sleeping);
    expect((await chatSnapshot(h, id))?.managedVersion).toBeUndefined();

    expect(
      await att.command({
        op: chat.CommandOp.Prompt,
        content: text('wake-with-managed'),
        managed: { enabled: true, version },
      }),
    ).toBeUndefined();
    const s2 = await h.fake.session();
    // Zero amnesia: woken session receives full managed MCP, rules, and core context config again!
    expect(s2.p.mcpServers?.map((m) => m.name)).toContain('docs');
    expect(String(s2.p.codexHarness?.threadConfig.developer_instructions)).toContain('Always run unit tests.');
    expect(String(s2.p.codexHarness?.threadConfig.developer_instructions)).toContain('Global test rule.');
    expect(s2.p.codexHarness?.threadConfig.model_context_window).toBe(1_000_000);
    expect(s2.p.codexHarness?.threadConfig.model_auto_compact_token_limit).toBe(800_000);
    expect((await chatSnapshot(h, id))?.managedVersion).toBe(version);
    expect(await s2.calls.next()).toBe('prompt:wake-with-managed');
    s2.endTurn('end_turn');
    await att.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);

    // 3. Disable Managed Config (stop running managed chat, then wake with managed: { enabled: false, version: '' }).
    const closeManaged = (workspaceId: string, expected: string) =>
      h.request({ op: chat.Op.CloseManaged, chat: id, workspaceId, managed: { enabled: true, version: expected } });
    expect((await closeManaged('ws-other', version)).error?.code).toBe(chat.Code.Ended);
    expect((await closeManaged('ws-alpha', 'v2-1234abcd')).error?.code).toBe(chat.Code.Ended);
    expect((await chatSnapshot(h, id))?.managedVersion).toBe(version);
    const closeRes = await closeManaged('ws-alpha', version);
    expect(closeRes.ok).toBe(true);
    expect(
      await att.command({
        op: chat.CommandOp.Prompt,
        content: text('wake-after-disable'),
        managed: { enabled: false, version: '' },
      }),
    ).toBeUndefined();
    const s3 = await h.fake.session();
    // Adapter MUST NOT receive any managed MCP, rules, or skills!
    expect(s3.p.mcpServers ?? []).toEqual([]);
    expect(String(s3.p.codexHarness?.threadConfig.developer_instructions ?? '')).not.toContain('Always run unit tests.');
    expect(String(s3.p.codexHarness?.threadConfig.developer_instructions ?? '')).not.toContain('release/SKILL.md');
    // Global core config still applies when managed config is off.
    expect(String(s3.p.codexHarness?.threadConfig.developer_instructions)).toContain('Global test rule.');
    expect((await chatSnapshot(h, id))?.managedVersion).toBeUndefined();
    expect(await s3.calls.next()).toBe('prompt:wake-after-disable');
    s3.endTurn('end_turn');
    await att.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);
    att.close();

    // 4. Restart the host and verify workspaceId persisted in journal, while absent `managed` fails closed!
    await h.restart();
    expect((await chatSnapshot(h, id))?.workspaceId).toBe('ws-alpha');
    const att2 = await h.attach(id);
    expect(await att2.command({ op: chat.CommandOp.Prompt, content: text('wake-no-managed-field') })).toBeUndefined();
    const s4 = await h.fake.session();
    expect(s4.p.mcpServers ?? []).toEqual([]);
    expect(String(s4.p.codexHarness?.threadConfig.developer_instructions ?? '')).not.toContain('Always run unit tests.');
    expect(await s4.calls.next()).toBe('prompt:wake-no-managed-field');
    s4.endTurn('end_turn');
    await att2.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);
    att2.close();
  });

  test('ACP firstTurnPreamble is injected once and persisted via onPreambleInjected so sleep/wake does not duplicate it', async () => {
    const version = 'v1-12345678';
    const h = await host((t) => {
      installNodeBundle(t.base, version);
      t.o.adapters = { codex: t.fake, acp: t.fake };
      t.o.spec = harnessSpecs;
    });

    const res = await h.request({
      op: chat.Op.New,
      kind: 'agy',
      cwd: h.cwd,
      workspaceId: 'ws-acp',
      managed: { enabled: true, version },
    });
    expect(res.ok).toBe(true);
    const id = res.chat!.id;
    const s1 = await h.fake.session();
    expect(s1.p.mcpServers?.map((m) => m.name)).toContain('docs');
    expect(s1.p.firstTurnPreamble).toContain('Always run unit tests.');
    expect(s1.p.firstTurnPreamble).toContain('release/SKILL.md');
    // Simulate ACP adapter marking preamble injected on Turn 1.
    s1.p.onPreambleInjected?.();

    const att = await h.attach(id);
    expect(
      await att.command({
        op: chat.CommandOp.Prompt,
        content: text('hi'),
        managed: { enabled: true, version },
      }),
    ).toBeUndefined();
    expect(await s1.calls.next()).toBe('prompt:hi');
    s1.endTurn('end_turn');
    await att.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);

    // Sleep and wake: managed MCP is still injected, but firstTurnPreamble is NOT duplicated!
    const stoppedAcp = h.chat(id).stopAgent(chat.State.Sleeping);
    await h.host.endSession(stoppedAcp, false);
    expect(
      await att.command({
        op: chat.CommandOp.Prompt,
        content: text('second'),
        managed: { enabled: true, version },
      }),
    ).toBeUndefined();
    const s2 = await h.fake.session();
    expect(s2.p.mcpServers?.map((m) => m.name)).toContain('docs');
    expect(s2.p.firstTurnPreamble).toBeUndefined();
    expect(await s2.calls.next()).toBe('prompt:second');
    s2.endTurn('end_turn');
    await att.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);
    att.close();
  });

  test('rewind to turn 1 restores managed config & resets preambleInjected; Op.Collab notifies watchers on sleeping chat; sink.update refines appliedReport', async () => {
    const version = 'v1-aabbccdd';
    const h = await host((t) => {
      installNodeBundle(t.base, version);
      t.o.adapters = { codex: t.fake, acp: t.fake };
      t.o.spec = harnessSpecs;
    });

    // 1. Start ACP chat with managed config and run Turn 1 (marking preambleInjected + capabilities.rewind).
    const res = await h.request({
      op: chat.Op.New,
      kind: 'agy',
      cwd: h.cwd,
      workspaceId: 'ws-rw',
      managed: { enabled: true, version },
    });
    expect(res.ok).toBe(true);
    const id = res.chat!.id;
    const s1 = await h.fake.session();
    s1.sink.update((c) => {
      c.capabilities = { ...c.capabilities, rewind: true };
      c.appliedReport = [
        ...(c.appliedReport ?? []).filter((i) => i.feature !== 'context_window'),
        { feature: 'context_window', status: 'native', detail: 'acp:1000000' },
      ];
    });
    // Verify dynamic sink.update appliedReport is applied immediately and preserved.
    expect((await chatSnapshot(h, id))?.appliedReport?.find((i) => i.feature === 'context_window')).toEqual({
      feature: 'context_window',
      status: 'native',
      detail: 'acp:1000000',
    });

    s1.p.onPreambleInjected?.();
    const att = await h.attach(id);
    expect(
      await att.command({
        op: chat.CommandOp.Prompt,
        content: text('turn-1'),
        managed: { enabled: true, version },
      }),
    ).toBeUndefined();
    const userEv = await att.until((e) => e.t === chat.EventType.User);
    expect(await s1.calls.next()).toBe('prompt:turn-1');
    s1.endTurn('end_turn');
    await att.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);

    // 2. Rewind to turn 1 with replacement content + managed config.
    //    Rewind stops s1 (clearing pendingManaged) and must restore cmd.managed
    //    AND reset preambleInjected=false before waking s2 with the follow-up prompt!
    expect(
      await att.command({
        op: chat.CommandOp.Rewind,
        seq: userEv.seq!,
        content: text('turn-1-edited'),
        managed: { enabled: true, version },
      }),
    ).toBeUndefined();
    const s2 = await h.fake.session();
    expect(s2.p.mcpServers?.map((m) => m.name)).toContain('docs');
    expect(s2.p.firstTurnPreamble).toContain('Always run unit tests.');
    expect(await s2.calls.next()).toBe('prompt:turn-1-edited');
    s2.endTurn('end_turn');
    await att.until((e) => e.t === chat.EventType.Turn && e.state === chat.TurnState.End);
    att.close();

    // 3. Op.Collab attaching workspaceId to a sleeping chat MUST notify active watchers!
    const created = await h.request({ op: chat.Op.New, kind: 'codex', cwd: h.cwd });
    expect(created.ok).toBe(true);
    const id2 = created.chat!.id;
    await h.fake.session();
    const stopped2 = h.chat(id2).stopAgent(chat.State.Sleeping);
    await h.host.endSession(stopped2, false);

    const w = await Client.dial(h.sock);
    try {
      await w.send({ op: chat.Op.Watch });
      const head = (await w.next()) as chat.Response;
      expect(head.ok).toBe(true);
      const collabRes = await h.request({ op: chat.Op.Collab, chat: id2, workspaceId: 'ws-sleep-notify' });
      expect(collabRes.ok).toBe(true);
      expect(collabRes.restarted).toBe(false);
      // Watch stream receives an immediate ChatState notification with the newly attached workspaceId!
      const st = (await w.next()) as unknown as chat.ChatState;
      expect(st.id).toBe(id2);
      expect(st.workspaceId).toBe('ws-sleep-notify');
    } finally {
      w.close();
    }
  });
});
