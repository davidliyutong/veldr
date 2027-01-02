import { describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { channelPair } from '../../../../backend/kernel/channel.ts';
import { catalogModules } from '../../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import { cleanAfterEach, collabHub, pairedPeer, type Who } from './collabFixture.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import { withDependencies, agentDialer, memoryAudit, running, sshSpec, testMachines, waitFor } from '../../../../backend/kernel/testing.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { restartRequest } from '../../../../packages/hub-contract/src/plugins.ts';
import { Op, readLine, writeLine } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chatProto from '../../../../backend/shared/proto/chatproto/index.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { chatPlugin } from '../../../chat/hub/index.ts';
import { FakeChatHost, FAST, testChat } from '../../../chat/tests/fixtures/testing.ts';
import { collabPlugin } from '../index.ts';
import {
  DESKTOP_PRINCIPAL,
  devicePrincipal,
  nodePrincipal,
  type ApprovalReason,
  type BrowserCdpBridge,
  type BrowserExtractorBridge,
  type BrowserTakeoverEvent,
  type ChatBridge,
  type TerminalBridge,
  type TerminalInfo,
} from '../../shared/types.ts';

const cleanups = cleanAfterEach();
const BUILT_IN: Who = { desktop: true };
const ALICE = pairedPeer('alice', 'dev_alice');
const BOB = pairedPeer('bob', 'dev_bob');

async function makeFullChatCollabHub() {
  const dir = tempDir('collab-p02-chat-');
  const host = new FakeChatHost();
  const dial = agentDialer({ serve: (h, conn) => host.serve(h, conn) });
  const machines = testMachines([sshSpec('gpu')], { dial });

  const chatFeat = chatPlugin({
    sdk: { offline: true, cacheDir: realpathSync(tempDir('collab-p02-sdk-')) },
    timing: FAST,
  });
  const collab = collabPlugin({
    dbPath: join(dir, 'hub.db'),
    configRepoDir: join(dir, 'collab-config'),
    hubId: 'hub_p02',
  });
  const features = withDependencies([chatFeat, collab]);

  const settings = new Settings('', { catalog: catalogModules(features) });
  settings.set('plugins.collab.enabled', '', true);
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: memoryAudit().audit,
    logger: discard,
    machines,
    settings,
    catalog: features,
  });
  cleanups.push(running(hub));
  await hub.ready;
  await waitFor('gpu ready', () => machines.get('gpu')?.ready === true);
  const service = collab.service()!;
  service.setWorkspace('gpu', 'ws1', { mcpEnabled: true });

  const req = (method: string, path: string, body?: unknown, who: Who = BUILT_IN) =>
    hub.fetch(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      who,
    );

  const callTool = async (sessionId: string, toolName: string, args: Record<string, unknown> = {}) => {
    const principal = service.store.sessionPrincipal(sessionId) ?? nodePrincipal('gpu');
    return (await service.callTool(sessionId, toolName, args, {
      principal,
      client: 'desktop',
      verifiedNodeId: principal.startsWith('node:') ? principal.slice('node:'.length) : undefined,
    })) as Record<string, unknown>;
  };

  const newChat = async (workspace = 'ws1', who: Who = BUILT_IN) => {
    const response = await req('POST', '/api/m/gpu/p/chat/new', { kind: 'claude', cwd: '/repo', workspace }, who);
    expect(response.status).toBe(200);
    return ((await response.json()) as { chat: { id: string } }).chat.id;
  };
  return { host, hub, chatFeat, collab, service, req, callTool, newChat, settings, agent: dial.agents[0]! };
}

test('hot chat and collaboration withdrawals leave the node connected and distinguish disable from restart', async () => {
  const h = await makeFullChatCollabHub();
  const { hub, host, agent, collab } = h;
  const peer = hub.machines.get('gpu')!.live();
  const toggle = async (id: string, on: boolean) => {
    h.settings.set('plugins.' + id + '.enabled', '', on);
    await hub.plugins.idle();
    expect(hub.plugins.document().plugins.find((p) => p.id === id)!.state.kind).toBe(on ? 'active' : 'off');
    expect(hub.machines.get('gpu')!.live()).toBe(peer);
  };
  const stream = async () => {
    const conn = await agent.open({ op: Op.CollabMcp });
    expect(await readLine(conn.reader)).toEqual({ ok: true });
    return conn;
  };
  const lead = await h.newChat();
  const plain = await h.newChat('other');
  const version = 'v1-abc12345';
  const session = {
    kind: 'claude',
    cwd: '/repo',
    title: 'existing',
    state: chatProto.State.Working,
    status: chatProto.Status.Working,
    updated: '2026-01-01T00:00:00Z',
    bytes: 0,
  };
  host.hostStatus = {
    proto: chatProto.PROTO,
    version: 'test',
    pid: 1,
    startedAt: session.updated,
    conns: 1,
    watchers: 1,
    liveAgents: 2,
    totalChats: 2,
    totalBytes: 0,
    ending: 0,
    settings: chatProto.defaultHostSettings(),
    sessions: [
      { ...session, sessionId: 's-a', chat: lead, workspaceId: 'ws1', managedVersion: version },
      { ...session, sessionId: 's-b', chat: plain, workspaceId: 'other' },
    ],
  };
  const stops = () => host.requests.filter((r) => r.op === chatProto.Op.CloseManaged || r.op === chatProto.Op.Close);
  const first = await stream();
  await toggle('chat', false);
  await writeLine(first.stream, {
    session: lead,
    rpc: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } },
  });
  expect(await readLine(first.reader)).toMatchObject({ id: 1, result: { isError: false } });
  first.stream.end();
  await expect(h.callTool(lead, 'start_agent', { agentKind: 'codex' })).rejects.toMatchObject({ code: 'chat_unavailable' });
  await toggle('chat', true);
  expect((await h.callTool(lead, 'start_agent', { agentKind: 'codex' })).sessionId).toBeString();
  expect(stops()).toEqual([]);

  const next = await stream();
  const closed = next.reader.chunk().catch(() => null);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  host.beforeRequest = async (req) => {
    if (req.op === chatProto.Op.CloseManaged) {
      entered.resolve();
      await release.promise;
    }
  };
  try {
    const off = toggle('collab', false);
    await entered.promise;
    expect(await closed).toBeNull();
    expect(hub.plugins.document().plugins.find((p) => p.id === 'collab')!.state.kind).toBe('retiring');
    release.resolve();
    await off;
  } finally {
    release.resolve();
    host.beforeRequest = undefined;
  }
  expect(stops()).toMatchObject([{ op: chatProto.Op.CloseManaged, chat: lead, workspaceId: 'ws1', managed: { enabled: true, version } }]);
  const detached = await h.newChat();
  await toggle('collab', true);
  expect(collab.service()!.store.getSession(detached)).toBeUndefined();
  const after = await h.newChat();
  expect(collab.service()!.store.getSession(after)).toBeDefined();
  expect(hub.plugins.restart(restartRequest(hub.plugins.document()))).toHaveProperty('restart');
  await hub.plugins.idle();
  expect(hub.plugins.document().hubRestartRequired).toBe(false);
  expect(collab.service()!.store.getSession(after)).toBeDefined();
  expect(stops()).toHaveLength(1);
  expect(hub.machines.get('gpu')!.live()).toBe(peer);
});

async function makeMultiUserHub(opts: {
  machines?: string[];
  terminals?: TerminalBridge;
  chats?: ChatBridge;
  browser?: BrowserExtractorBridge;
  browserCdp?: BrowserCdpBridge;
}) {
  const { machines = ['m1', 'm2', 'm3'], ...bridges } = opts;
  const h = await collabHub(cleanups, { hubId: 'hub_auth', ...bridges }, testMachines(machines.map((id) => sshSpec(id))));
  const register = async (who: Who, sessionId: string, workspaceId: string, agentKind: string, cwd: string) => {
    const response = await h.json('POST', '/api/p/collab/sessions', who, { sessionId, nodeId: 'm1', workspaceId, agentKind, cwd });
    expect(response.status).toBe(200);
  };
  const session = (sessionId: string, principal: string, agentKind = 'claude') =>
    h.service.registerSession({ principal, sessionId, nodeId: 'm1', workspaceId: 'ws1', agentKind, cwd: '/repo' });
  const connectWs = async (who: Who) => {
    const { a, b } = channelPair();
    const events: Array<{ t: string; plugin?: string; m?: string; data?: Record<string, unknown> }> = [];
    b.adopt(() => ({
      message: (raw) => void events.push(JSON.parse(String(raw))),
    }));
    const res = await h.hub.fetch(new Request('http://127.0.0.1/ws', { headers: { upgrade: 'websocket' } }), {
      ...who,
      upgrade: (open) => {
        a.adopt(open);
        return new Response(null, { status: 200 });
      },
    });
    expect(res.status).toBe(200);
    cleanups.push(() => b.close());
    return { events };
  };

  return { ...h, req: h.json, mcp: h.call, connectWs, register, session };
}

describe('SessionSupersession & /switch handover', () => {
  test('Switch & Handover stops source A, makes A read-only, routes B replies & messages to A2, reparents B, and delivers takeover manifest', async () => {
    const h = await makeFullChatCollabHub();

    // Create Orchestrator A via POST /new (registered in collab with workspace ws1).
    const chatA = await h.newChat();
    expect(h.service.store.getSession(chatA)).toBeDefined();

    // Orchestrator A starts Worker B and sends it a task message.
    const startedB = await h.callTool(chatA, 'start_agent', { agentKind: 'codex', cwd: '/repo', nickname: 'WorkerB' });
    const chatB = String(startedB.sessionId);
    expect(h.service.store.getObject(chatB)?.createdBySession).toBe(chatA);
    // Tell the watch that A and B are live chats (B working with nickname WorkerB).
    const nowIso = new Date().toISOString();
    h.host.change({
      id: chatA,
      kind: 'claude',
      title: 'OrchA',
      cwd: '/repo',
      state: 'idle',
      status: 'idle',
      updated: nowIso,
      seq: 1,
      sessionId: 'sA',
    });
    h.host.change({
      id: chatB,
      kind: 'codex',
      title: 'WorkerB',
      cwd: '/repo',
      state: 'working',
      status: 'working',
      updated: nowIso,
      seq: 1,
      sessionId: 'sB',
    });
    await waitFor('B state watched', () => h.service.agentViews().find((s) => s.sessionId === chatB)?.nickname === 'WorkerB');

    const delegated = await h.callTool(chatA, 'message_agent', {
      toSessionId: chatB,
      subject: 'Implement parser',
      body: 'Please build the parser module.',
    });
    const taskMsgId = String(delegated.messageId);
    expect(delegated.deliveredToSessionId).toBe(chatB);

    // Orchestrator A switches to Kimi with handover: true -> A2.
    const rSwitch = await h.req('POST', '/api/m/gpu/p/chat/switch', {
      chat: chatA,
      targetKind: 'kimi',
      workspace: 'ws1',
      handover: true,
    });
    expect(rSwitch.status).toBe(200);
    const switchBody = (await rSwitch.json()) as {
      chat: { id: string };
      handover: { redirectedMessages: number; reparentedChildren: string[]; activeWorkers: Array<{ sessionId: string }> };
    };
    const chatA2 = switchBody.chat.id;
    expect(chatA2).not.toBe(chatA);
    expect(switchBody.handover.reparentedChildren).toEqual([chatB]);
    expect(switchBody.handover.activeWorkers.map((w) => w.sessionId)).toContain(chatB);

    // Source A was stopped on the chat host and marked read-only (POST /handoff returns 409 handed_over).
    expect(h.host.requests.some((r) => r.op === chatProto.Op.Close && r.chat === chatA)).toBe(true);
    const handoffAfter = await h.req('POST', `/api/m/gpu/p/chat/handoff?chat=${encodeURIComponent(chatA)}`);
    expect(handoffAfter.status).toBe(409);
    expect(await handoffAfter.json()).toMatchObject({ error: 'handed_over' });
    expect(h.collab.chatSupersededBy('gpu', chatA)).toBe(chatA2);

    // A2 received the Session Takeover manifest message listing Worker B and its pending task subject.
    const a2Received = h.service.store.listReceived(chatA2);
    const takeoverMsg = a2Received.find((m) => m.subject === 'Session Takeover');
    expect(takeoverMsg).toBeDefined();
    expect(takeoverMsg!.body).toContain(chatB);
    expect(takeoverMsg!.body).toContain('WorkerB');
    expect(takeoverMsg!.body).toContain('Implement parser');

    // Bring A2 to idle in the watch so DeliveryQueue delivers queued & routed prompts to A2.
    h.host.change({
      id: chatA2,
      kind: 'kimi',
      title: 'OrchA2',
      cwd: '/repo',
      state: 'idle',
      status: 'idle',
      updated: nowIso,
      seq: 1,
      sessionId: 'sA2',
    });
    await waitFor('A2 takeover prompt sent', () => h.host.commands.length >= 1);
    const firstClientId = h.host.commands[0]!.clientId ?? '';
    await h.host.emit(chatA2, { t: chatProto.EventType.User, clientId: firstClientId });
    await h.host.emit(chatA2, { t: chatProto.EventType.Turn, state: chatProto.TurnState.End, stopReason: 'end_turn' });
    await waitFor('takeover msg settled', () => h.service.store.getMessage(takeoverMsg!.id)?.status === 'delivered');

    // Clear recorded prompts so we can inspect exact envelopes delivered to A2.
    const promptsBefore = h.host.commands.length;

    // Worker B replies to the ORIGINAL taskMsgId (which was sent by A) -> routes transparently to A2!
    const rep = await h.callTool(chatB, 'reply', { messageId: taskMsgId, body: 'Parser finished!' });
    expect(rep).toMatchObject({
      deliveredToSessionId: chatA2,
      redirectedFrom: chatA,
    });

    // Worker B also calls message_agent explicitly addressed to old session A -> routes to A2!
    const followUp = await h.callTool(chatB, 'message_agent', {
      toSessionId: chatA,
      subject: 'Follow-up',
      body: 'All unit tests green.',
    });
    expect(followUp).toMatchObject({
      deliveredToSessionId: chatA2,
      redirectedFrom: chatA,
    });

    // Verify stored messages carry redirectedFrom and were delivered to A2 with routing note in envelope.
    const routedReply = h.service.store.getMessage(String(rep.messageId))!;
    expect(routedReply.toSessionId).toBe(chatA2);
    expect(routedReply.redirectedFrom).toBe(chatA);
    await waitFor('routed prompt sent to A2', () =>
      h.host.commands.slice(promptsBefore).some(
        (cmd) =>
          cmd.op === chatProto.CommandOp.Prompt &&
          Array.isArray(cmd.content) &&
          cmd.content.some((raw) => {
            const c = raw as { type?: string; text?: string };
            return (
              c?.type === 'text' &&
              typeof c.text === 'string' &&
              c.text.includes(`(addressed to ${chatA}, routed to your takeover session ${chatA2})`) &&
              c.text.includes('Parser finished!')
            );
          }),
      ),
    );

    // Child B was reparented to A2, so A2 can stop Worker B directly with ZERO approval popups!
    expect(h.service.store.getObject(chatB)?.createdBySession).toBe(chatA2);
    const stopped = await h.callTool(chatA2, 'stop_agent', { sessionId: chatB });
    expect(stopped).toMatchObject({ stopped: true, sessionId: chatB });
    expect(h.service.approvals.list({ pendingOnly: true })).toHaveLength(0);
  });

  test('Regular /switch (without handover) leaves A active and B replies still route to A', async () => {
    const h = await makeFullChatCollabHub();
    const chatA = await h.newChat();
    const startedB = await h.callTool(chatA, 'start_agent', { agentKind: 'codex', cwd: '/repo', nickname: 'WorkerB' });
    const chatB = String(startedB.sessionId);
    const delegated = await h.callTool(chatA, 'message_agent', { toSessionId: chatB, subject: 'Task', body: 'Do work' });
    const taskMsgId = String(delegated.messageId);

    // Switch WITHOUT handover (default false).
    const rSwitch = await h.req('POST', '/api/m/gpu/p/chat/switch', {
      chat: chatA,
      targetKind: 'kimi',
      workspace: 'ws1',
    });
    expect(rSwitch.status).toBe(200);
    const switchBody = (await rSwitch.json()) as { chat: { id: string }; handover?: unknown };
    const chatA2 = switchBody.chat.id;
    expect(switchBody.handover).toBeUndefined();

    // Source A is NOT closed and NOT superseded, and can still call collab MCP tools.
    expect(h.host.requests.some((r) => r.op === chatProto.Op.Close && r.chat === chatA)).toBe(false);
    expect(h.collab.chatSupersededBy('gpu', chatA)).toBeUndefined();
    const who = await h.callTool(chatA, 'whoami');
    expect(who.sessionId).toBe(chatA);

    // Worker B's reply still goes to A, NOT A2.
    const rep = await h.callTool(chatB, 'reply', { messageId: taskMsgId, body: 'Back to A' });
    expect(rep.deliveredToSessionId).toBe(chatA);
    expect(rep.redirectedFrom).toBeUndefined();
    expect(h.service.store.listReceived(chatA).some((m) => m.body === 'Back to A')).toBe(true);
    expect(h.service.store.listReceived(chatA2)).toEqual([]);
  });

  test('Second handover of already-superseded A returns already_superseded (409); same target is idempotent; ordinary switch stays allowed', async () => {
    const h = await makeFullChatCollabHub();
    const chatA = await h.newChat();

    // First handover A -> A2 succeeds.
    const first = await h.req('POST', '/api/m/gpu/p/chat/switch', {
      chat: chatA,
      targetKind: 'kimi',
      workspace: 'ws1',
      handover: true,
    });
    expect(first.status).toBe(200);
    const chatA2 = ((await first.json()) as { chat: { id: string } }).chat.id;

    // Second handover A -> A3 fails with 409 already_superseded BEFORE running Op.Switch on the host!
    const switchesBefore = h.host.requests.filter((r) => r.op === chatProto.Op.Switch).length;
    const second = await h.req('POST', '/api/m/gpu/p/chat/switch', {
      chat: chatA,
      targetKind: 'codex',
      workspace: 'ws1',
      handover: true,
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: 'already_superseded' });
    expect(h.host.requests.filter((r) => r.op === chatProto.Op.Switch)).toHaveLength(switchesBefore);

    // Direct supersedeSession: same target is idempotent; different target throws already_superseded.
    expect(() => h.service.supersedeSession({ fromSessionId: chatA, toSessionId: chatA2, reason: 'switch_agent' })).not.toThrow();
    const chatA3 = chatProto.newChatID();
    h.host.chats.set(chatA3, testChat({ id: chatA3, kind: 'codex' }));
    h.service.registerSession({
      principal: nodePrincipal('gpu'),
      sessionId: chatA3,
      nodeId: 'gpu',
      workspaceId: 'ws1',
      agentKind: 'codex',
      cwd: '/repo',
    });
    expect(() => h.service.supersedeSession({ fromSessionId: chatA, toSessionId: chatA3, reason: 'handoff' })).toThrow(Fail);
    try {
      h.service.supersedeSession({ fromSessionId: chatA, toSessionId: chatA3, reason: 'handoff' });
    } catch (e) {
      expect((e as Fail).code).toBe('already_superseded');
    }

    // Ordinary /switch (no handover) on already-superseded A is STILL allowed and creates an independent session.
    const plainSwitch = await h.req('POST', '/api/m/gpu/p/chat/switch', {
      chat: chatA,
      targetKind: 'codex',
      workspace: 'ws1',
    });
    expect(plainSwitch.status).toBe(200);
    const independentId = ((await plainSwitch.json()) as { chat: { id: string } }).chat.id;
    expect(independentId).not.toBe(chatA2);
    expect(h.service.resolveActiveSessionId(chatA).targetId).toBe(chatA2);
  });
});

describe('Interrupt semantics, canSteer, and busy hint', () => {
  test('normal & priority to working agy (canSteer: false) report queued_until_idle with explicit urgent hint; urgent reports interrupt_now; priority to working claude reports steer_next_step', async () => {
    const states = new Map<string, string>([
      ['s_lead', 'idle'],
      ['s_agy', 'working'],
      ['s_claude', 'working'],
    ]);
    const chats: ChatBridge = {
      startAgent: async () => ({ sessionId: 'unused' }),
      promptAgent: async () => {},
      stopAgent: async () => {},
      deleteAgent: async () => {},
      agentState: (_node, id) => (states.has(id) ? { state: states.get(id)! } : undefined),
    };
    const h = await makeMultiUserHub({
      machines: ['m1'],
      chats,
    });
    h.service.setWorkspace('m1', 'ws1', { mcpEnabled: true });
    h.session('s_lead', DESKTOP_PRINCIPAL, 'codex');
    for (const [id, kind] of [
      ['s_agy', 'agy'],
      ['s_claude', 'claude'],
    ] as const) {
      h.session(id, nodePrincipal('m1'), kind);
    }

    // whoami and list_agent expose accurate canSteer values.
    const whoAgy = (await h.service.callTool(
      's_agy',
      'whoami',
      {},
      { principal: nodePrincipal('m1'), client: 'desktop', verifiedNodeId: 'm1' },
    )) as Record<string, unknown>;
    expect(whoAgy.canSteer).toBe(false);
    const listed = await h.mcp(BUILT_IN, 's_lead', 'list_agent');
    const agents = listed.body.agents as Array<{ sessionId: string; canSteer: boolean }>;
    expect(agents.find((a) => a.sessionId === 's_agy')?.canSteer).toBe(false);
    expect(agents.find((a) => a.sessionId === 's_claude')?.canSteer).toBe(true);
    expect(agents.find((a) => a.sessionId === 's_lead')?.canSteer).toBe(true);

    // normal to working agy -> queued_until_idle + explicit urgent hint.
    const normalAgy = await h.mcp(BUILT_IN, 's_lead', 'message_agent', {
      toSessionId: 's_agy',
      body: 'normal to busy agy',
      priority: 'normal',
    });
    expect(normalAgy.isError).toBe(false);
    expect(normalAgy.body).toMatchObject({
      deliveredToSessionId: 's_agy',
      priority: 'normal',
      effectiveDelivery: 'queued_until_idle',
      receiverState: 'working',
    });
    expect(String(normalAgy.body.hint)).toContain('withdraw_message');
    expect(String(normalAgy.body.hint)).toContain("priority: 'urgent'");

    // priority to working agy (canSteer: false) -> STILL queued_until_idle + explicit urgent hint!
    const prioAgy = await h.mcp(BUILT_IN, 's_lead', 'message_agent', {
      toSessionId: 's_agy',
      body: 'priority to busy agy',
      priority: 'priority',
    });
    expect(prioAgy.isError).toBe(false);
    expect(prioAgy.body).toMatchObject({
      deliveredToSessionId: 's_agy',
      priority: 'priority',
      effectiveDelivery: 'queued_until_idle',
      receiverState: 'working',
    });
    expect(String(prioAgy.body.hint)).toContain('withdraw_message');
    expect(String(prioAgy.body.hint)).toContain("priority: 'urgent'");

    // urgent to working agy -> interrupt_now, no busy hint.
    const urgentAgy = await h.mcp(BUILT_IN, 's_lead', 'message_agent', {
      toSessionId: 's_agy',
      body: 'interrupt agy immediately',
      priority: 'urgent',
    });
    expect(urgentAgy.isError).toBe(false);
    expect(urgentAgy.body).toMatchObject({
      deliveredToSessionId: 's_agy',
      priority: 'urgent',
      effectiveDelivery: 'interrupt_now',
      receiverState: 'working',
    });
    expect(urgentAgy.body.hint).toBeUndefined();

    // priority to working claude (canSteer: true) -> steer_next_step, no busy hint.
    const prioClaude = await h.mcp(BUILT_IN, 's_lead', 'message_agent', {
      toSessionId: 's_claude',
      body: 'nudge claude',
      priority: 'priority',
    });
    expect(prioClaude.isError).toBe(false);
    expect(prioClaude.body).toMatchObject({
      deliveredToSessionId: 's_claude',
      priority: 'priority',
      effectiveDelivery: 'steer_next_step',
      receiverState: 'working',
    });
    expect(prioClaude.body.hint).toBeUndefined();
  });
});

describe('Workspace and session ownership', () => {
  test('agents can cross machines within their own workspaces and cannot reach another user’s workspace', async () => {
    const terms: TerminalInfo[] = [
      { nodeId: 'm1', terminalId: 't_alice', workspaceId: 'ws_alice', title: 'alice', state: 'running', owner: 'user' },
      { nodeId: 'm2', terminalId: 't_alice_2', workspaceId: 'ws_alice_2', title: 'alice2', state: 'running', owner: 'user' },
      { nodeId: 'm1', terminalId: 't_bob', workspaceId: 'ws_bob', title: 'bob', state: 'running', owner: 'user' },
    ];
    const terminals: TerminalBridge = {
      list: async (nodeId) => terms.filter((t) => t.nodeId === nodeId),
      readScreen: async () => ({ text: 'ok' }),
      sendText: async () => {},
      sendKeys: async () => {},
      spawn: async () => ({ terminalId: 't_new' }),
      close: async () => {},
    };
    const chats: ChatBridge = {
      startAgent: async () => ({ sessionId: 'spawned_1' }),
      promptAgent: async () => {},
      stopAgent: async () => {},
      deleteAgent: async () => {},
      agentState: () => ({ state: 'idle' }),
    };
    const h = await makeMultiUserHub({ machines: ['m1', 'm2'], terminals, chats });
    expect((await h.req('PUT', '/api/p/collab/workspaces/m1/ws_alice', ALICE, { mcpEnabled: true })).status).toBe(200);
    expect((await h.req('PUT', '/api/p/collab/workspaces/m2/ws_alice_2', ALICE, { mcpEnabled: true })).status).toBe(200);
    expect((await h.req('PUT', '/api/p/collab/workspaces/m1/ws_bob', BOB, { mcpEnabled: true })).status).toBe(200);

    // Register sessions for alice and bob.
    await h.register(ALICE, 's_alice', 'ws_alice', 'claude', '/alice');
    await h.register(BOB, 's_bob', 'ws_bob', 'codex', '/bob');

    const target = { nodeId: 'm2', workspaceId: 'ws_alice_2' };
    const ownCross = await h.mcp(ALICE, 's_alice', 'list_terminal', target);
    expect(ownCross.isError).toBe(false);
    expect((ownCross.body.terminals as Array<{ terminalId: string }>).map((t) => t.terminalId)).toEqual(['t_alice_2']);
    expect((await h.mcp(ALICE, 's_alice', 'start_agent', { ...target, agentKind: 'codex', cwd: '/repo' })).isError).toBe(false);
    expect(h.service.approvals.list({ pendingOnly: true })).toEqual([]);

    // Cross-user (alice -> bob's workspace / bob's agent): ALL return workspace_unreachable!
    const listBob = await h.mcp(ALICE, 's_alice', 'list_terminal', { workspaceId: 'ws_bob' });
    expect(listBob.isError).toBe(true);
    expect(listBob.body.error).toBe('workspace_unreachable');

    const keysBob = await h.mcp(ALICE, 's_alice', 'send_keys', { terminalId: 't_bob', workspaceId: 'ws_bob', keys: ['Enter'] });
    expect(keysBob.isError).toBe(true);
    expect(keysBob.body.error).toBe('workspace_unreachable');

    const startBob = await h.mcp(ALICE, 's_alice', 'start_agent', {
      agentKind: 'codex',
      nodeId: 'm1',
      workspaceId: 'ws_bob',
      cwd: '/bob',
    });
    expect(startBob.isError).toBe(true);
    expect(startBob.body.error).toBe('workspace_unreachable');

    const msgBob = await h.mcp(ALICE, 's_alice', 'message_agent', { toSessionId: 's_bob', body: 'hi bob' });
    expect(msgBob.isError).toBe(true);
    expect(msgBob.body.error).toBe('workspace_unreachable');
  });

  test('workspace state, sessions, approvals and questions belong to their user across machines', async () => {
    const browserCdp: BrowserCdpBridge = {
      act: async (o) => ({ status: 'ok', viewId: o.viewId, action: o.action }),
      takeOver: async (viewId) => ({ status: 'ok', viewId, takenOver: true }),
      reauthorize: async (viewId) => ({ status: 'ok', viewId, takenOver: false }),
      takeoverStatus: async (viewId) => ({ status: 'ok', viewId, takenOver: false }),
    };
    const h = await makeMultiUserHub({
      machines: ['m1', 'm2'],
      browserCdp,
    });
    h.service.setWorkspace('m1', 'ws1', { mcpEnabled: true, ownerUser: 'alice' });
    h.service.setWorkspace('m2', 'ws2', { mcpEnabled: true, ownerUser: 'bob' });
    h.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      ownerUser: 'alice',
      sessionId: 's_m1',
      nodeId: 'm1',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/m1',
    });
    h.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      ownerUser: 'bob',
      sessionId: 's_m2',
      nodeId: 'm2',
      workspaceId: 'ws2',
      agentKind: 'codex',
      cwd: '/m2',
    });
    // Seed a pending approval & question on both m1 and m2.
    const apprM1 = h.service.approvals.request({
      workspace: { hubId: 'hub_auth', nodeId: 'm1', workspaceId: 'ws1' },
      agentSessionId: 's_m1',
      objectId: 't1',
      objectKind: 'terminal',
      action: 'close_terminal',
      reason: 'close_user_terminal',
      timeoutMs: 30_000,
    });
    const apprM2 = h.service.approvals.request({
      workspace: { hubId: 'hub_auth', nodeId: 'm2', workspaceId: 'ws2' },
      agentSessionId: 's_m2',
      objectId: 't2',
      objectKind: 'terminal',
      action: 'close_terminal',
      reason: 'close_user_terminal',
      timeoutMs: 30_000,
    });
    const qM1 = h.service.questions.ask({
      workspace: { hubId: 'hub_auth', nodeId: 'm1', workspaceId: 'ws1' },
      agentSessionId: 's_m1',
      question: 'M1 question?',
      timeoutMs: 30_000,
    });
    const qM2 = h.service.questions.ask({
      workspace: { hubId: 'hub_auth', nodeId: 'm2', workspaceId: 'ws2' },
      agentSessionId: 's_m2',
      question: 'M2 secret question?',
      timeoutMs: 30_000,
    });

    // GET /api/p/collab snapshot as alice returns ONLY m1 resources (zero m2 leakage).
    const snapRes = await h.req('GET', '/api/p/collab', ALICE);
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as {
      workspaces: Array<{ nodeId: string }>;
      sessions: Array<{ nodeId: string }>;
      approvals: Array<{ id: string }>;
      questions: Array<{ id: string }>;
    };
    expect(snap.workspaces.map((w) => w.nodeId)).toEqual(['m1']);
    expect(snap.sessions.map((s) => s.nodeId)).toEqual(['m1']);
    expect(snap.approvals.map((a) => a.id)).toEqual([apprM1.record.id]);
    expect(snap.questions.map((q) => q.id)).toEqual([qM1.record.id]);

    // GET /workspaces and /sessions also filter strictly to m1.
    const wsList = (await (await h.req('GET', '/api/p/collab/workspaces', ALICE)).json()) as { workspaces: Array<{ nodeId: string }> };
    expect(wsList.workspaces.map((w) => w.nodeId)).toEqual(['m1']);
    const sessList = (await (await h.req('GET', '/api/p/collab/sessions', ALICE)).json()) as { sessions: Array<{ nodeId: string }> };
    expect(sessList.sessions.map((s) => s.nodeId)).toEqual(['m1']);

    // Mutating or reading m2 routes as alice is refused with 403.
    expect((await h.req('PUT', '/api/p/collab/workspaces/m2/ws2', ALICE, { mcpEnabled: false })).status).toBe(403);
    expect((await h.req('POST', '/api/p/collab/workspaces/m2/ws2/stop', ALICE)).status).toBe(403);
    expect((await h.req('DELETE', '/api/p/collab/workspaces/m2/ws2', ALICE)).status).toBe(403);
    expect(
      (
        await h.req('POST', '/api/p/collab/sessions', ALICE, {
          sessionId: 's_forged_m2',
          nodeId: 'm2',
          workspaceId: 'ws2',
          agentKind: 'claude',
          cwd: '/m2',
        })
      ).status,
    ).toBe(403);
    expect((await h.req('PUT', '/api/p/collab/sessions/s_m2/wake', ALICE, { enabled: false })).status).toBe(403);
    expect((await h.req('DELETE', '/api/p/collab/sessions/s_m2', ALICE)).status).toBe(403);
    expect((await h.req('POST', `/api/p/collab/approvals/${apprM2.record.id}`, ALICE, { decision: 'approve' })).status).toBe(403);
    expect((await h.req('POST', `/api/p/collab/questions/${qM2.record.id}`, ALICE, { answer: 'hacked' })).status).toBe(403);
    expect((await h.req('GET', '/api/p/collab/messages/s_m2', ALICE)).status).toBe(403);
    // A pruned session has no readable messages.
    expect((await h.req('GET', '/api/p/collab/messages/s_unknown_pruned', ALICE)).status).toBe(404);
    // Meanwhile, alice can operate her own m1 workspace and answer m1 prompts.
    expect((await h.req('PUT', '/api/p/collab/workspaces/m1/ws1', ALICE, { managedConfigEnabled: true })).status).toBe(200);
    expect((await h.req('POST', `/api/p/collab/approvals/${apprM1.record.id}`, ALICE, { decision: 'deny' })).status).toBe(200);
    expect((await h.req('POST', `/api/p/collab/questions/${qM1.record.id}`, ALICE, { answer: 'yes' })).status).toBe(200);
    await apprM1.wait;
    await qM1.wait;
  });
});

describe('Retained single-use confirmations vs zero inter-agent popups', () => {
  test('browser_act, closing user terminal, stopping user-started agent, and focus: true still require confirmation; message_agent, reply, and start_agent need none', async () => {
    let spawned = 0;
    const terminals: TerminalBridge = {
      list: async () => [{ nodeId: 'm1', terminalId: 't_user', workspaceId: 'ws1', title: 'user', state: 'running', owner: 'user' }],
      readScreen: async () => ({ text: '' }),
      sendText: async () => {},
      sendKeys: async () => {},
      spawn: async () => ({ terminalId: 't_agent' }),
      close: async () => {},
    };
    const chats: ChatBridge = {
      startAgent: async () => ({ sessionId: `child_${++spawned}` }),
      promptAgent: async () => {},
      stopAgent: async () => {},
      deleteAgent: async () => {},
      agentState: () => ({ state: 'idle' }),
    };
    const browserCdp: BrowserCdpBridge = {
      act: async () => ({ status: 'ok', viewId: 'm1|bv1', action: 'click' }),
      takeOver: async () => ({ status: 'ok', viewId: 'm1|bv1', takenOver: true }),
      reauthorize: async () => ({ status: 'ok', viewId: 'm1|bv1', takenOver: false }),
      takeoverStatus: async () => ({ status: 'ok', viewId: 'm1|bv1', takenOver: false }),
    };
    const h = await makeMultiUserHub({
      machines: ['m1'],
      terminals,
      chats,
      browserCdp,
    });
    h.service.setWorkspace('m1', 'ws1', { mcpEnabled: true });
    h.service.setWorkspace('m1', 'ws2', { mcpEnabled: true });
    h.session('s_a', DESKTOP_PRINCIPAL);
    h.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's_user_peer',
      nodeId: 'm1',
      workspaceId: 'ws2',
      agentKind: 'codex',
      cwd: '/repo2',
    });

    // Zero confirmations for message_agent, reply, and start_agent (even across same-user workspaces!).
    const m1 = await h.mcp(BUILT_IN, 's_a', 'message_agent', { toSessionId: 's_user_peer', body: 'hi across workspaces' });
    expect(m1.isError).toBe(false);
    const rep = await h.mcp(BUILT_IN, 's_user_peer', 'reply', { messageId: m1.body.messageId, body: 'hi back' });
    expect(rep.isError).toBe(false);
    const started = await h.mcp(BUILT_IN, 's_a', 'start_agent', { agentKind: 'codex', workspaceId: 'ws2', cwd: '/repo2' });
    expect(started.isError).toBe(false);
    expect(h.service.approvals.list()).toHaveLength(0);

    const expectSingleConfirmation = async (
      run: () => Promise<{ isError: boolean; body: Record<string, unknown> }>,
      expectedReason: ApprovalReason,
    ) => {
      const pending = run();
      await waitFor(`${expectedReason} approval`, () => h.service.approvals.list({ pendingOnly: true }).length === 1);
      const appr = h.service.approvals.list({ pendingOnly: true })[0]!;
      expect(appr.reason).toBe(expectedReason);
      await h.req('POST', `/api/p/collab/approvals/${appr.id}`, BUILT_IN, { decision: 'approve' });
      const res = await pending;
      expect(res.isError).toBe(false);
    };

    // 1. browser_act still requires single-use confirmation.
    await expectSingleConfirmation(
      () => h.mcp(BUILT_IN, 's_a', 'browser_act', { viewId: 'm1|bv1', action: 'click', selector: '#ok' }),
      'browser_automation',
    );
    // 2. Closing a user-owned terminal still requires single-use confirmation.
    await expectSingleConfirmation(() => h.mcp(BUILT_IN, 's_a', 'close_terminal', { terminalId: 't_user' }), 'close_user_terminal');
    // 3. Stopping a user-started agent still requires single-use confirmation.
    await expectSingleConfirmation(() => h.mcp(BUILT_IN, 's_a', 'stop_agent', { sessionId: 's_user_peer' }), 'end_user_agent');
    // 4. Changing UI focus (focus: true) still requires single-use confirmation.
    await expectSingleConfirmation(() => h.mcp(BUILT_IN, 's_a', 'open_file', { path: '/repo/README.md', focus: true }), 'ui_focus_change');
  });
});

describe('Security & concurrency regressions', () => {
  test('shared machine m1: alice cannot hijack bob workspace ownership, stop/delete ws_bob, or register a session in ws_bob', async () => {
    const h = await makeMultiUserHub({
      machines: ['m1'],
    });
    // Bob enables his workspace and registers a session on shared machine m1.
    expect((await h.req('PUT', '/api/p/collab/workspaces/m1/ws_bob', BOB, { mcpEnabled: true })).status).toBe(200);
    expect(h.service.store.getWorkspace('m1', 'ws_bob').ownerUser).toBe('bob');
    await h.register(BOB, 's_bob_shared', 'ws_bob', 'claude', '/bob');

    // Alice cannot hijack ws_bob via PUT, stop, delete, or register a session directly inside ws_bob.
    const hijackPut = await h.req('PUT', '/api/p/collab/workspaces/m1/ws_bob', ALICE, {});
    expect(hijackPut.status).toBe(403);
    expect(h.service.store.getWorkspace('m1', 'ws_bob').ownerUser).toBe('bob');

    expect((await h.req('POST', '/api/p/collab/workspaces/m1/ws_bob/stop', ALICE)).status).toBe(403);
    expect((await h.req('DELETE', '/api/p/collab/workspaces/m1/ws_bob', ALICE)).status).toBe(403);
    expect(
      (
        await h.req('POST', '/api/p/collab/sessions', ALICE, {
          sessionId: 's_alice_intruder',
          nodeId: 'm1',
          workspaceId: 'ws_bob',
          agentKind: 'codex',
          cwd: '/bob',
        })
      ).status,
    ).toBe(403);
    expect(h.service.store.getSession('s_alice_intruder')).toBeUndefined();

    // GET /api/p/collab for alice hides bob's workspace and session on shared m1.
    const snap = (await (await h.req('GET', '/api/p/collab', ALICE)).json()) as {
      workspaces: Array<{ workspaceId: string }>;
      sessions: Array<{ sessionId: string }>;
    };
    expect(snap.workspaces.map((w) => w.workspaceId)).not.toContain('ws_bob');
    expect(snap.sessions.map((s) => s.sessionId)).not.toContain('s_bob_shared');

    // The built-in hub window belongs to a different user as well.
    expect((await h.req('PUT', '/api/p/collab/workspaces/m1/ws_bob', BUILT_IN, { managedConfigEnabled: true })).status).toBe(403);
    expect(h.service.store.getWorkspace('m1', 'ws_bob').ownerUser).toBe('bob');
  });

  test('a post-commit failure creating the takeover notice still pumps queued messages to the new owner', async () => {
    const deliveries: string[] = [];
    const chats: ChatBridge = {
      startAgent: async () => ({ sessionId: 'unused' }),
      stopAgent: async () => {},
      deleteAgent: async () => {},
      agentState: () => ({ state: 'idle' }),
      promptAgent: async (o) => {
        deliveries.push(o.text);
        o.onTaken?.();
      },
    };
    const h = await makeMultiUserHub({ machines: ['m1'], chats });
    const svc = h.service;
    svc.setWorkspace('m1', 'ws1', { mcpEnabled: true });
    for (const id of ['sender', 'prior', 'fresh']) h.session(id, nodePrincipal('m1'));
    const key = svc.store.getSession('prior')!.workspaceKey;
    const { message } = svc.store.sendMessage({
      chainId: 'chain',
      fromSessionId: 'sender',
      fromWorkspaceKey: key,
      toSessionId: 'prior',
      toWorkspaceKey: key,
      subject: 'job',
      body: 'recover-after-notice',
      priority: 'normal',
      awaitsReply: false,
    });
    const send = svc.store.sendMessage;
    try {
      svc.store.sendMessage = () => {
        throw new Error('notice failed');
      };
      expect(() => svc.supersedeSession({ fromSessionId: 'prior', toSessionId: 'fresh', reason: 'switch_agent' })).toThrow('notice failed');
    } finally {
      svc.store.sendMessage = send;
    }
    expect(svc.store.getSession('prior')?.supersededBy).toBe('fresh');
    expect(svc.store.getMessage(message.id)?.toSessionId).toBe('fresh');
    await waitFor('redirected job despite failed notice', () => deliveries.some((d) => d.includes('recover-after-notice')));
    expect(deliveries).toHaveLength(1);
  });

  test('supersedeSession while a message is in-flight to A immediately pumps the redirected message to A2 and ignores late onTaken from A', async () => {
    const inFlightToA: Array<{
      resolve: () => void;
      reject: (e: Error) => void;
      onTaken?: () => void;
      signal?: AbortSignal;
    }> = [];
    const deliveredToA2: string[] = [];

    const chats: ChatBridge = {
      startAgent: async () => ({ sessionId: 'unused' }),
      stopAgent: async () => {},
      deleteAgent: async () => {},
      agentState: () => ({ state: 'idle' }),
      promptAgent: async (o) => {
        if (o.sessionId === 's_a') {
          return new Promise<void>((resolve, reject) => {
            inFlightToA.push({ resolve, reject, onTaken: o.onTaken, signal: o.signal });
          });
        }
        if (o.sessionId === 's_a2') {
          deliveredToA2.push(o.text);
          o.onTaken?.();
        }
      },
    };
    const h = await makeMultiUserHub({ machines: ['m1'], chats });
    h.service.setWorkspace('m1', 'ws1', { mcpEnabled: true });
    for (const id of ['s_sender', 's_a', 's_a2']) {
      h.session(id, id === 's_sender' ? DESKTOP_PRINCIPAL : nodePrincipal('m1'));
    }

    // Send message m to s_a: launches in-flight delivery to s_a, which has not yet been taken.
    const sent = await h.mcp(BUILT_IN, 's_sender', 'message_agent', { toSessionId: 's_a', subject: 'work', body: 'redirect-me-live' });
    expect(sent.isError).toBe(false);
    const msgId = sent.body.messageId as string;
    await waitFor('in-flight delivery to A', () => inFlightToA.length === 1);
    expect(h.service.store.getMessage(msgId)?.status).toBe('queued');

    // Supersede s_a -> s_a2 while m is still in-flight to s_a.
    const sup = h.service.supersedeSession({ fromSessionId: 's_a', toSessionId: 's_a2', reason: 'switch_agent' });
    expect(sup.redirectedMessages).toBe(1);
    expect(inFlightToA[0]!.signal?.aborted).toBe(true);

    // Late onTaken callback from A's cancelled delivery must be ignored and must not corrupt m.
    inFlightToA[0]!.onTaken?.();
    inFlightToA[0]!.reject(new Error('aborted'));

    // A2 must receive the redirected message immediately without being stranded in DeliveryQueue.inFlight.
    await waitFor('A2 received redirected message', () => deliveredToA2.some((t) => t.includes('redirect-me-live')));
    expect(deliveredToA2.some((t) => t.includes('addressed to s_a, routed to your takeover session s_a2'))).toBe(true);
    expect(h.service.store.getMessage(msgId)?.toSessionId).toBe('s_a2');
    expect(h.service.store.getMessage(msgId)?.status).toBe('delivered');
  });

  test('message_agent to a working agent blocked in check_messages(waitSec) reports immediate_idle with no withdraw/urgent hint; deduplicated and wake_off omit hint', async () => {
    const chats: ChatBridge = {
      startAgent: async () => ({ sessionId: 'unused' }),
      promptAgent: async () => {},
      stopAgent: async () => {},
      deleteAgent: async () => {},
      agentState: (_n, id) => (id === 's_waiter' || id === 's_wake_off' ? { state: 'working' } : { state: 'idle' }),
    };
    const h = await makeMultiUserHub({ machines: ['m1'], chats });
    h.service.setWorkspace('m1', 'ws1', { mcpEnabled: true });
    for (const id of ['s_orch', 's_waiter', 's_wake_off']) {
      h.session(id, id === 's_orch' ? DESKTOP_PRINCIPAL : nodePrincipal('m1'), 'agy');
    }
    h.service.setSessionWake('s_wake_off', false);

    // 1. Working agent waiting in check_messages(waitSec): delivered directly to waiter -> immediate_idle, no hint.
    const waiterCall = h.service.callTool(
      's_waiter',
      'check_messages',
      { waitSec: 5 },
      { principal: nodePrincipal('m1'), verifiedNodeId: 'm1', client: 'desktop' },
    );
    await Promise.resolve();
    const toWaiter = await h.mcp(BUILT_IN, 's_orch', 'message_agent', {
      toSessionId: 's_waiter',
      body: 'answer for waiting agent',
      priority: 'normal',
    });
    expect(toWaiter.isError).toBe(false);
    expect(toWaiter.body.delivery).toBe('delivered_to_waiter');
    expect(toWaiter.body.status).toBe('delivered');
    expect(toWaiter.body.effectiveDelivery).toBe('immediate_idle');
    expect(toWaiter.body.hint).toBeUndefined();
    const waiterRes = (await waiterCall) as { messages: Array<{ body: string }> };
    expect(waiterRes.messages.some((m) => m.body === 'answer for waiting agent')).toBe(true);

    // 2. Working agent with wake disabled (wake_off): must NOT emit withdraw/urgent hint.
    const toWakeOff = await h.mcp(BUILT_IN, 's_orch', 'message_agent', {
      toSessionId: 's_wake_off',
      body: 'queued while wake off',
      priority: 'normal',
      deliveryId: 'dedup-wake-off-1',
    });
    expect(toWakeOff.isError).toBe(false);
    expect(toWakeOff.body.delivery).toBe('wake_off');
    expect(toWakeOff.body.hint).toBeUndefined();

    // 3. Deduplicated retry against a working agent: must NOT emit withdraw/urgent hint.
    const first = await h.mcp(BUILT_IN, 's_orch', 'message_agent', {
      toSessionId: 's_waiter',
      body: 'first queued while working',
      priority: 'normal',
      deliveryId: 'dedup-busy-1',
    });
    expect(first.body.hint).toContain("priority: 'urgent'");
    const dup = await h.mcp(BUILT_IN, 's_orch', 'message_agent', {
      toSessionId: 's_waiter',
      body: 'first queued while working',
      priority: 'normal',
      deliveryId: 'dedup-busy-1',
    });
    expect(dup.body.deduplicated).toBe(true);
    expect(dup.body.hint).toBeUndefined();
  });

  test('POST /chat/switch with handover: true refuses cross-user handover BEFORE Op.Switch, Op.Close, or read-only lock', async () => {
    const h = await makeFullChatCollabHub();
    // Alice owns ws_alice and starts a collaborating chat there.
    h.service.setWorkspace('gpu', 'ws_alice', { mcpEnabled: true, ownerUser: 'alice' });
    const aChatId = chatProto.newChatID();
    h.host.chats.set(aChatId, testChat({ id: aChatId, kind: 'claude', cwd: '/repo', state: chatProto.State.Idle }));
    const aliceChatId = await h.newChat('ws_alice', ALICE);
    const reqsBefore = h.host.requests.length;

    // Bob attempts POST /chat/switch with handover: true against alice's chat -> 403 before any host ops!
    const hijack = await h.req(
      'POST',
      '/api/m/gpu/p/chat/switch',
      { chat: aliceChatId, targetKind: 'codex', workspace: 'ws_alice', handover: true },
      BOB,
    );
    expect(hijack.status).toBe(403);
    expect(((await hijack.json()) as { error: string }).error).toBe('workspace_unreachable');
    // Zero Op.Switch or Op.Close calls sent to chat host; alice's chat is NOT locked read-only.
    expect(h.host.requests.slice(reqsBefore)).toEqual([]);
    expect(h.collab.chatSupersededBy('gpu', aliceChatId)).toBeUndefined();
    expect(h.service.store.getSession(aliceChatId)?.status).toBe('idle');
  });

  test('toolHandoff returns cleanly even if handoffAgent aborts the caller signal synchronously and rejects', async () => {
    const callerCtrl = new AbortController();
    let seenSignal: AbortSignal | undefined;
    let handoffCalled = false;
    const chats: ChatBridge = {
      startAgent: async () => ({ sessionId: 'unused' }),
      promptAgent: async (o) => {
        o.onTaken?.();
      },
      stopAgent: async () => {},
      deleteAgent: async () => {},
      agentState: () => ({ state: 'idle' }),
      handoffAgent: async (o) => {
        handoffCalled = true;
        seenSignal = o.signal;
        // Simulate closing the calling agent's own process aborting its MCP stream mid-call.
        callerCtrl.abort(new Error('caller stream closed'));
        throw new Error('simulated close race error');
      },
    };
    const h = await makeMultiUserHub({ machines: ['m1'], chats });
    h.service.setWorkspace('m1', 'ws1', { mcpEnabled: true });
    for (const id of ['s_from', 's_to']) {
      h.session(id, DESKTOP_PRINCIPAL);
    }

    const res = (await h.service.callTool(
      's_from',
      'handoff',
      { targetSessionId: 's_to', summary: 'take over cleanly' },
      { principal: DESKTOP_PRINCIPAL, client: 'desktop', signal: callerCtrl.signal },
    )) as Record<string, unknown>;
    expect(handoffCalled).toBe(true);
    expect(seenSignal).toBeUndefined();
    expect(callerCtrl.signal.aborted).toBe(true);
    expect(res.superseded).toBe(true);
    expect(res.targetSessionId).toBe('s_to');
    expect(h.service.store.getSession('s_from')?.supersededBy).toBe('s_to');
  });

  test('#85-3: Multi-user isolation on shared machine m1 across HTTP snapshot, openings/done, maySeeSessionId, browser takeover, and /ws broadcasts', async () => {
    const cdpTakeOvers: string[] = [];
    const cdpReauths: string[] = [];
    const browserCdp: BrowserCdpBridge = {
      act: async (o) => ({ status: 'ok', viewId: o.viewId, action: o.action }),
      takeOver: async (viewId, ctx) => {
        if (ctx.client === 'remote') return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
        cdpTakeOvers.push(viewId);
        return { status: 'ok', viewId, takenOver: true, reason: 'explicit', takenOverAt: Date.now() };
      },
      reauthorize: async (viewId, ctx) => {
        if (ctx.client === 'remote') return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
        cdpReauths.push(viewId);
        return { status: 'ok', viewId, takenOver: false };
      },
      takeoverStatus: async (viewId) => ({ status: 'ok', viewId, takenOver: false }),
      decider: (origin, ownerUser) => {
        if (origin === DESKTOP_PRINCIPAL) return { kind: 'desktop' };
        if (ownerUser === 'alice' || origin === devicePrincipal('dev_alice')) return { kind: 'user', user: 'alice' };
        return undefined;
      },
    };
    const h = await makeMultiUserHub({
      machines: ['m1'],
      browserCdp,
    });

    const wsAlice = await h.connectWs(ALICE);
    const wsBob = await h.connectWs(BOB);

    // Alice enables her workspace and registers two sessions on shared machine m1.
    expect((await h.req('PUT', '/api/p/collab/workspaces/m1/ws_alice', ALICE, { mcpEnabled: true })).status).toBe(200);
    await h.register(ALICE, 's_alice_1', 'ws_alice', 'claude', '/alice');
    await h.register(ALICE, 's_alice_2', 'ws_alice', 'codex', '/alice');

    // Alice generates private message, opening, activity, notify, question, and pending browser_act approval.
    expect(
      (await h.mcp(ALICE, 's_alice_1', 'message_agent', { toSessionId: 's_alice_2', subject: 'Secret', body: 'Alice secret msg' })).isError,
    ).toBe(false);
    const openBrowser = await h.mcp(ALICE, 's_alice_1', 'open_browser', { url: 'https://example.com/alice' });
    expect(openBrowser.isError).toBe(false);
    const aliceViewId = String(openBrowser.body.viewId);
    const aliceOpeningId = h.service.openings.list()[0]!.id;
    expect((await h.mcp(ALICE, 's_alice_1', 'notify_user', { title: 'Private', body: 'Alice eyes only' })).isError).toBe(false);
    const pendingQuestion = h.mcp(ALICE, 's_alice_1', 'ask_user', { question: 'Alice secret prompt?' });
    const pendingAct = h.mcp(ALICE, 's_alice_1', 'browser_act', { viewId: aliceViewId, action: 'click', selector: '#go' });
    await waitFor('alice question & browser_act approval pending', () => {
      return h.service.questions.list({ pendingOnly: true }).length === 1 && h.service.approvals.list({ pendingOnly: true }).length === 1;
    });

    // Also create an orphaned approval referencing a nonexistent session id on m1 to test maySeeSessionId fail-closed.
    const orphanAppr = h.service.approvals.request({
      workspace: { hubId: 'hub_auth', nodeId: 'm1', workspaceId: 'ws_alice' },
      agentSessionId: 's_missing_pruned',
      objectId: 't_orphan',
      objectKind: 'terminal',
      action: 'close_terminal',
      reason: 'close_user_terminal',
      timeoutMs: 30_000,
    });

    // 1. Bob tries to take over Alice's active browser view -> 403 BEFORE mutating takenOverViews, cancelling approvals, or aborting ops!
    const bobTake = await h.req('POST', `/api/p/collab/browser/${encodeURIComponent(aliceViewId)}/takeover`, BOB);
    expect(bobTake.status).toBe(403);
    expect(cdpTakeOvers).toEqual([]);
    expect(h.service.snapshot().takeovers).toEqual([]);
    expect(h.service.approvals.list({ pendingOnly: true }).some((a) => a.objectId === aliceViewId)).toBe(true);

    const mobileTake = await h.req(
      'POST',
      `/api/p/collab/browser/${encodeURIComponent(aliceViewId)}/takeover`,
      pairedPeer('alice', 'dev_phone', 'mobile'),
    );
    expect(mobileTake.status).toBe(200);
    expect(await mobileTake.json()).toMatchObject({ status: 'unsupported', takenOver: false });
    expect(h.service.snapshot().takeovers).toEqual([]);
    expect(h.service.approvals.list({ pendingOnly: true }).some((a) => a.objectId === aliceViewId)).toBe(true);

    // Alice herself takes over her browser view -> succeeds, locks view, cancels pending approval, resolves pendingAct as user_takeover!
    const aliceTake = await h.req('POST', `/api/p/collab/browser/${encodeURIComponent(aliceViewId)}/takeover`, ALICE);
    expect(aliceTake.status).toBe(200);
    expect(await aliceTake.json()).toMatchObject({ status: 'ok', viewId: aliceViewId, takenOver: true });
    expect((await pendingAct).body).toMatchObject({ status: 'user_takeover', code: 'user_takeover' });

    // Bob cannot inspect status or reauthorize Alice's taken-over view!
    expect((await h.req('GET', `/api/p/collab/browser/${encodeURIComponent(aliceViewId)}/status`, BOB)).status).toBe(403);
    expect((await h.req('POST', `/api/p/collab/browser/${encodeURIComponent(aliceViewId)}/reauthorize`, BOB)).status).toBe(403);
    expect(cdpReauths).toEqual([]);
    expect(h.service.snapshot().takeovers.map((t) => t.viewId)).toEqual([aliceViewId]);

    // 2. Bob cannot dismiss Alice's opening via POST /openings/:id/done!
    expect((await h.req('POST', `/api/p/collab/openings/${aliceOpeningId}/done`, BOB)).status).toBe(403);
    expect(h.service.openings.list().map((o) => o.id)).toContain(aliceOpeningId);

    for (const outsider of [BOB, BUILT_IN]) {
      const snap = (await (await h.req('GET', '/api/p/collab', outsider)).json()) as {
        workspaces: unknown[];
        sessions: unknown[];
        approvals: unknown[];
        questions: unknown[];
        openings: unknown[];
        activity: unknown[];
        takeovers: unknown[];
      };
      expect(snap.workspaces).toEqual([]);
      expect(snap.sessions).toEqual([]);
      expect(snap.approvals).toEqual([]);
      expect(snap.questions).toEqual([]);
      expect(snap.openings).toEqual([]);
      expect(snap.activity).toEqual([]);
      expect(snap.takeovers).toEqual([]);
    }
    // Bob also gets 403 resolving orphaned approval whose session is missing (fail closed).
    expect((await h.req('POST', `/api/p/collab/approvals/${orphanAppr.record.id}`, BOB, { decision: 'approve' })).status).toBe(403);

    // Alice sees her own records (excluding orphaned missing-session approval).
    const aliceSnap = (await (await h.req('GET', '/api/p/collab', ALICE)).json()) as {
      sessions: Array<{ sessionId: string }>;
      questions: Array<{ id: string }>;
      openings: Array<{ id: string }>;
      activity: Array<{ sessionId: string }>;
      takeovers: Array<{ viewId: string }>;
      approvals: Array<{ id: string }>;
    };
    expect(aliceSnap.sessions.map((s) => s.sessionId).sort()).toEqual(['s_alice_1', 's_alice_2']);
    expect(aliceSnap.questions).toHaveLength(1);
    expect(aliceSnap.openings.map((o) => o.id)).toEqual([aliceOpeningId]);
    expect(aliceSnap.activity.length).toBeGreaterThan(0);
    expect(aliceSnap.takeovers.map((t) => t.viewId)).toEqual([aliceViewId]);
    expect(aliceSnap.approvals.map((a) => a.id)).not.toContain(orphanAppr.record.id);

    // Alice dismisses her opening & answers her question cleanly.
    expect((await h.req('POST', `/api/p/collab/openings/${aliceOpeningId}/done`, ALICE)).status).toBe(200);
    expect(h.service.openings.list()).toEqual([]);
    const qId = aliceSnap.questions[0]!.id;
    expect((await h.req('POST', `/api/p/collab/questions/${qId}`, ALICE, { answer: 'done' })).status).toBe(200);
    await pendingQuestion;
    h.service.approvals.resolve(orphanAppr.record.id, 'deny', 'cleanup');
    await orphanAppr.wait;

    await waitFor('alice ws events delivered', () => {
      const aKinds = new Set(wsAlice.events.filter((e) => e.plugin === 'collab').map((e) => String(e.data?.kind ?? '')));
      return [
        'session_updated',
        'message',
        'opening',
        'activity',
        'notify',
        'question_created',
        'approval_created',
        'browser_takeover',
      ].every((k) => aKinds.has(k));
    });
    expect(wsBob.events.filter((e) => e.plugin === 'collab')).toEqual([]);
  });

  test('#85-4: Browser MCP tools filter list_browser to authorized node/user and bind <machineId>| viewIds in read_browser, browser_act, and browser_takeover_status', async () => {
    const readCalls: string[] = [];
    const actCalls: string[] = [];
    const statusCalls: string[] = [];
    const browser: BrowserExtractorBridge = {
      listViews: async () => ({
        status: 'ok',
        views: [
          { viewId: 'm1|pane_alice', url: 'https://m1.example.com/', title: 'M1 Alice' },
          { viewId: 'm1|bview_bob', url: 'https://m1-bob.example.com/', title: 'M1 Bob' },
          { viewId: 'm2|pane_secret', url: 'https://m2.example.com/secret', title: 'M2 Secret' },
          { viewId: 'popup_unprefixed', url: 'https://popup.example.com/', title: 'Unprefixed Popup' },
        ],
      }),
      readView: async (viewId) => {
        readCalls.push(viewId);
        return { status: 'ok', viewId, url: 'https://example.com/', title: 'OK', text: 'content' };
      },
    };
    const browserCdp: BrowserCdpBridge = {
      act: async (o) => {
        actCalls.push(o.viewId);
        return { status: 'ok', viewId: o.viewId, action: o.action };
      },
      takeOver: async (viewId) => ({ status: 'ok', viewId, takenOver: true }),
      reauthorize: async (viewId) => ({ status: 'ok', viewId, takenOver: false }),
      takeoverStatus: async (viewId) => {
        statusCalls.push(viewId);
        return { status: 'ok', viewId, takenOver: false };
      },
    };
    const h = await makeMultiUserHub({
      machines: ['m1', 'm2'],
      browser,
      browserCdp,
    });
    h.service.setWorkspace('m1', 'ws_a1', { mcpEnabled: true, ownerUser: 'alice' });
    h.service.setWorkspace('m2', 'ws_a2', { mcpEnabled: true, ownerUser: 'alice' });
    h.service.setWorkspace('m1', 'ws_bob', { mcpEnabled: true, ownerUser: 'bob' });

    await h.register(ALICE, 's_alice_m1', 'ws_a1', 'claude', '/alice');
    await h.register(BOB, 's_bob_m1', 'ws_bob', 'codex', '/bob');
    h.service.store.bindObject({
      objectId: 'm1|bview_bob',
      objectKind: 'browser',
      nodeId: 'm1',
      workspaceId: 'ws_bob',
      owner: 'agent',
      createdBySession: 's_bob_m1',
      metadata: { url: 'https://m1-bob.example.com/' },
    });

    const listed = await h.mcp(ALICE, 's_alice_m1', 'list_browser');
    expect(listed.isError).toBe(false);
    expect((listed.body.views as Array<{ viewId: string }>).map((v) => v.viewId)).toEqual(['m1|pane_alice', 'popup_unprefixed']);

    // A caller cannot supply a different node for a prefixed view.
    for (const op of ['read_browser', 'browser_act', 'browser_takeover_status']) {
      const result = await h.mcp(ALICE, 's_alice_m1', op, { viewId: 'm2|pane_secret', nodeId: 'm1', action: 'snapshot' });
      expect(result.body.error).toBe('forbidden');
    }
    // Bob's tracked browser view on shared m1 is refused with workspace_unreachable.
    expect((await h.mcp(ALICE, 's_alice_m1', 'read_browser', { viewId: 'm1|bview_bob' })).body.error).toBe('workspace_unreachable');

    expect(readCalls).toEqual([]);
    expect(actCalls).toEqual([]);
    expect(statusCalls).toEqual([]);
    expect(h.service.approvals.list({ pendingOnly: true })).toEqual([]);

    const listedM2 = await h.mcp(ALICE, 's_alice_m1', 'list_browser', { nodeId: 'm2', workspaceId: 'ws_a2' });
    expect(listedM2.isError).toBe(false);
    expect((listedM2.body.views as Array<{ viewId: string }>).map((v) => v.viewId)).toEqual(['m2|pane_secret', 'popup_unprefixed']);
    const rdM2 = await h.mcp(ALICE, 's_alice_m1', 'read_browser', { viewId: 'm2|pane_secret', workspaceId: 'ws_a2' });
    expect(rdM2.isError).toBe(false);
    expect(readCalls).toEqual(['m2|pane_secret']);
  });

  test('#81-1: POST /chat/switch (handover: true) and POST /chat/fork with omitted workspace resolve effectiveWs from source collab session and run supersedeSession', async () => {
    const h = await makeFullChatCollabHub();
    const chatA = await h.newChat();
    const startedB = await h.callTool(chatA, 'start_agent', { agentKind: 'codex', cwd: '/repo', nickname: 'WorkerB' });
    const chatB = String(startedB.sessionId);
    const delegated = await h.callTool(chatA, 'message_agent', { toSessionId: chatB, subject: 'Task', body: 'Work on it' });
    const taskMsgId = String(delegated.messageId);

    // board.workspaceOf('gpu', chatA) is empty here (watch has no workspaceId for chatA),
    // so /switch must fall back to the source collab session's workspaceId ('ws1').
    expect(h.chatFeat.switchboard()!.workspaceOf('gpu', chatA)).toBeUndefined();

    const rSwitch = await h.req('POST', '/api/m/gpu/p/chat/switch', {
      chat: chatA,
      targetKind: 'kimi',
      handover: true,
    });
    expect(rSwitch.status).toBe(200);
    const swBody = (await rSwitch.json()) as {
      chat: { id: string };
      handover: { fromSessionId: string; toSessionId: string; reparentedChildren: string[] };
    };
    const chatA2 = swBody.chat.id;
    expect(h.host.requests.find((r) => r.op === chatProto.Op.Switch && r.chat === chatA)).toMatchObject({
      collab: true,
      workspaceId: 'ws1',
    });
    expect(h.service.store.getSession(chatA2)).toMatchObject({ nodeId: 'gpu', workspaceId: 'ws1', supersedes: chatA });
    expect(swBody.handover.reparentedChildren).toEqual([chatB]);
    expect(h.collab.chatSupersededBy('gpu', chatA)).toBe(chatA2);

    // Worker B's reply to the old task routes cleanly to A2!
    const rep = await h.callTool(chatB, 'reply', { messageId: taskMsgId, body: 'Done!' });
    expect(rep).toMatchObject({ deliveredToSessionId: chatA2, redirectedFrom: chatA });

    // POST /fork with omitted workspace also inherits ws1 and registers the forked collab session!
    const rFork = await h.req('POST', '/api/m/gpu/p/chat/fork', { chat: chatA2 });
    expect(rFork.status).toBe(200);
    const forkId = ((await rFork.json()) as { chat: { id: string } }).chat.id;
    expect(h.host.requests.find((r) => r.op === chatProto.Op.Fork && r.chat === chatA2)).toMatchObject({
      collab: true,
      workspaceId: 'ws1',
    });
    expect(h.service.store.getSession(forkId)).toMatchObject({ nodeId: 'gpu', workspaceId: 'ws1' });
  });

  test('#85-3: spoofed desktop takeover/cleared/closed events from Bob for Alice’s view leave takenOverViews, pending approvals, ownership, and /ws events untouched', async () => {
    const takeoverListeners = new Set<(ev: BrowserTakeoverEvent, ownerUser?: string) => void>();
    const emitDesktop = (ev: BrowserTakeoverEvent, ownerUser: string) => {
      for (const fn of [...takeoverListeners]) fn(ev, ownerUser);
    };
    const browserCdp: BrowserCdpBridge = {
      act: async (o) => ({ status: 'ok', viewId: o.viewId, action: o.action }),
      takeOver: async (viewId) => ({ status: 'ok', viewId, takenOver: true, reason: 'explicit', takenOverAt: Date.now() }),
      reauthorize: async (viewId) => ({ status: 'ok', viewId, takenOver: false }),
      takeoverStatus: async (viewId) => ({ status: 'ok', viewId, takenOver: false }),
      onTakeoverEvent: (fn) => {
        takeoverListeners.add(fn);
        return () => takeoverListeners.delete(fn);
      },
      decider: (origin, ownerUser) => {
        if (ownerUser === 'alice' || origin === devicePrincipal('dev_alice')) return { kind: 'user', user: 'alice' };
        return undefined;
      },
    };
    const h = await makeMultiUserHub({
      machines: ['m1'],
      browserCdp,
    });
    const wsAlice = await h.connectWs(ALICE);
    const wsBob = await h.connectWs(BOB);

    expect((await h.req('PUT', '/api/p/collab/workspaces/m1/ws_alice', ALICE, { mcpEnabled: true })).status).toBe(200);
    await h.register(ALICE, 's_alice_spoof', 'ws_alice', 'claude', '/alice');
    const opened = await h.mcp(ALICE, 's_alice_spoof', 'open_browser', { url: 'https://example.com/private' });
    expect(opened.isError).toBe(false);
    const aliceView = String(opened.body.viewId);

    // Start a pending browser_act approval for Alice's view (NOT yet taken over).
    const pendingAct = h.mcp(ALICE, 's_alice_spoof', 'browser_act', { viewId: aliceView, action: 'click', selector: '#ok' });
    await waitFor('alice browser_act pending', () => h.service.approvals.list({ pendingOnly: true }).length === 1);
    const apprId = h.service.approvals.list({ pendingOnly: true })[0]!.id;
    const aliceWsBefore = wsAlice.events.length;
    const bobWsBefore = wsBob.events.length;

    // 1. Before takeover: Bob pushes user_takeover, takeover_cleared, and view_closed for Alice's view -> ALL ignored!
    emitDesktop({ kind: 'user_takeover', viewId: aliceView, reason: 'user_input', at: 100 }, 'bob');
    emitDesktop({ kind: 'takeover_cleared', viewId: aliceView, reason: 'reauthorized', at: 101 }, 'bob');
    emitDesktop({ kind: 'view_closed', viewId: aliceView, reason: 'destroyed', at: 102 }, 'bob');

    expect(h.service.snapshot().takeovers).toEqual([]);
    expect(h.service.browserViewOwner(aliceView)).toBe('alice');
    expect(h.service.approvals.list({ pendingOnly: true }).map((a) => a.id)).toEqual([apprId]);
    expect(wsAlice.events.slice(aliceWsBefore)).toEqual([]);
    expect(wsBob.events.slice(bobWsBefore)).toEqual([]);

    // 2. Alice's own desktop pushes user_takeover -> locks view as alice, cancels approval, resolves pendingAct as user_takeover!
    emitDesktop({ kind: 'user_takeover', viewId: aliceView, reason: 'user_input', at: 200 }, 'alice');
    expect((await pendingAct).body).toMatchObject({ status: 'user_takeover', code: 'user_takeover' });
    expect(h.service.snapshot().takeovers).toMatchObject([{ viewId: aliceView, ownerUser: 'alice' }]);

    await waitFor('alice takeover ws event', () => wsAlice.events.some((e) => e.data?.kind === 'browser_takeover'));
    const aliceWsAfterTakeover = wsAlice.events.length;
    const bobWsAfterTakeover = wsBob.events.length;

    // 3. After takeover: Bob pushing user_takeover, takeover_cleared, or view_closed STILL does nothing!
    emitDesktop({ kind: 'user_takeover', viewId: aliceView, reason: 'explicit', at: 300 }, 'bob');
    emitDesktop({ kind: 'takeover_cleared', viewId: aliceView, reason: 'reauthorized', at: 301 }, 'bob');
    emitDesktop({ kind: 'view_closed', viewId: aliceView, reason: 'destroyed', at: 302 }, 'bob');

    expect(h.service.snapshot().takeovers).toMatchObject([{ viewId: aliceView, ownerUser: 'alice', reason: 'user_input' }]);
    expect(h.service.browserViewOwner(aliceView)).toBe('alice');
    expect(wsAlice.events.slice(aliceWsAfterTakeover)).toEqual([]);
    expect(wsBob.events.slice(bobWsAfterTakeover)).toEqual([]);

    // Alice can still reauthorize her own view cleanly.
    const reauth = await h.req('POST', `/api/p/collab/browser/${encodeURIComponent(aliceView)}/reauthorize`, ALICE);
    expect(reauth.status).toBe(200);
    expect(await reauth.json()).toMatchObject({ status: 'ok', viewId: aliceView, takenOver: false });
  });
});
