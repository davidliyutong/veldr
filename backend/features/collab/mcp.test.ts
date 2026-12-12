import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Access } from '#kernel/access/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { waitFor } from '#kernel/testing.ts';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { collabFeature } from './hub.ts';
import { COLLAB_TOOLS, handleMcpJsonRpc } from './mcp.ts';
import { buildCollabTerminalBridge } from '#hosts/common/collab-bridge.ts';
import { createTerminalControl } from '#features/terminals/control.ts';
import { CHAT_HOST_NAME, HIDDEN_LABEL, hiddenValue } from '#shared/proto/agentproto/index.ts';
import {
  DESKTOP_PRINCIPAL,
  nodePrincipal,
  type BrowserExtractorBridge,
  type ChatBridge,
  type TerminalBridge,
  type TerminalInfo,
} from './types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(join(tmpdir(), `${SLUG}-collab-mcp-`));
  dirs.push(d);
  return d;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTestHub(
  opts: {
    terminals?: TerminalBridge;
    chats?: ChatBridge;
    browser?: BrowserExtractorBridge;
    pollIntervalMs?: number;
    now?: () => number;
    access?: Access;
  } = {},
) {
  const dir = tempDir();
  const dbPath = join(dir, 'hub.db');
  const configRepoDir = join(dir, 'collab-config');
  const activations: Array<{ nodeId: string; version: string }> = [];

  const feature = collabFeature({
    dbPath,
    configRepoDir,
    hubId: 'hub_test',
    now: opts.now,
    pollIntervalMs: opts.pollIntervalMs ?? 15,
    terminals: opts.terminals,
    chats: opts.chats,
    browser: opts.browser,
    pushConfigToNode: async (nodeId, bundle) => {
      activations.push({ nodeId, version: bundle.version });
      return {
        activeVersion: bundle.version,
        activePath: `/tmp/fake/${bundle.version}`,
        retainedVersions: [bundle.version],
      };
    },
    fetchSessionConfigEnv: async (_nodeId, p) => {
      if (!p.enabled) return { env: {} as Record<string, string>, configDir: null, version: null };
      const env: Record<string, string> = { COLLAB_TEST_CONFIG: `/tmp/fake/current/${p.workspaceId}` };
      return { env, configDir: '/tmp/fake/current', version: 'v1' };
    },
  });

  const modules = hubModules([feature]);
  const settings = new Settings('', { modules });
  const machines = new Machines({
    specs: [
      { id: 'local', kind: 'local', label: 'Local', enabled: true },
      { id: 'gpu', kind: 'ssh', label: 'GPU Box', target: 'gpu-host', enabled: true },
    ],
    registry: Registry.memory(),
    logger: discard,
    dial: () => Promise.reject(new Error('no dial in unit test')),
  });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: noAudit,
    access: opts.access ?? new Access(),
    logger: discard,
    machines,
    settings,
    features: [feature],
  });

  cleanups.push(() => {
    feature.service()?.disableAll();
    feature.service()?.store.close();
  });

  const req = (path: string, init: RequestInit = {}, peer: { desktop?: boolean; user?: string } = { desktop: true }) => {
    const headers = new Headers(init.headers);
    if (peer.user) headers.set('x-user', peer.user);
    return hub.fetch(new Request(`http://127.0.0.1${path}`, { ...init, headers }), {
      remote: '127.0.0.1',
      desktop: peer.desktop ?? true,
    });
  };

  const mcp = async (
    sessionId: string,
    name: string,
    args: Record<string, unknown> = {},
    peer: { desktop?: boolean } = { desktop: true },
  ) => {
    const r = await req(
      '/api/p/collab/mcp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-collab-session': sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      },
      peer,
    );
    const json = (await r.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown };
      error?: { code: number; message: string };
    };
    const parsed = json.result?.content?.[0]?.text ? JSON.parse(json.result.content[0].text) : undefined;
    return { status: r.status, raw: json, isError: Boolean(json.result?.isError), body: parsed };
  };

  return { hub, feature, service: feature.service()!, settings, req, mcp, activations, configRepoDir };
}

describe('Agent Collaboration MCP & Hub routes (§9.1–§9.4)', () => {
  test('exposes all 30 MCP tools and enforces default OFF per workspace', async () => {
    const { req, mcp } = makeTestHub();

    // initialize & tools/list
    const listResp = await req('/api/p/collab/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(listResp.status).toBe(200);
    const listData = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listData.result.tools).toHaveLength(30);
    expect(listData.result.tools.map((t) => t.name).sort()).toEqual(
      [
        'ask_user',
        'browser_act',
        'browser_takeover_status',
        'close_terminal',
        'delete_agent',
        'guide',
        'check_messages',
        'handoff',
        'list_agent',
        'list_browser',
        'list_node',
        'list_terminal',
        'message_agent',
        'notify_user',
        'open_browser',
        'open_file',
        'open_preview',
        'outbox',
        'read_browser',
        'read_node',
        'read_terminal',
        'reply',
        'run_in_pane',
        'send_keys',
        'send_text',
        'start_agent',
        'stop_agent',
        'wait_for',
        'whoami',
        'withdraw_message',
      ].sort(),
    );
    expect(COLLAB_TOOLS).toHaveLength(30);

    // Register a session in default workspace (both MCP and Managed Config default OFF).
    const reg = await req('/api/p/collab/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's_off', nodeId: 'local', workspaceId: 'ws1', agentKind: 'claude', cwd: '/proj' }),
    });
    expect(reg.status).toBe(200);

    // MCP call rejected while workspace Collaboration MCP is OFF!
    const denied = await mcp('s_off', 'whoami');
    expect(denied.isError).toBe(true);
    expect(denied.body.error).toBe('collab_mcp_disabled');

    // Managed Config env returns empty while Managed Config is OFF!
    // Enable Collaboration MCP only.
    const enable = await req('/api/p/collab/workspaces/local/ws1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpEnabled: true }),
    });
    expect(enable.status).toBe(200);

    const who = await mcp('s_off', 'whoami');
    expect(who.isError).toBe(false);
    expect(who.body).toMatchObject({
      hubId: 'hub_test',
      nodeId: 'local',
      workspaceId: 'ws1',
      sessionId: 's_off',
      agentKind: 'claude',
      mcpEnabled: true,
      managedConfigEnabled: false,
    });

    const guide = await mcp('s_off', 'guide');
    expect(guide.isError).toBe(false);
    expect(guide.body.limits.maxMessageBytes).toBe(16384);
    expect(guide.body.limits).toMatchObject({ maxReplyWaitSeconds: 600, maxDeliveriesPerHour: 60 });
    expect(guide.body.rules.messages).toContain('check_messages');

    const nodes = await mcp('s_off', 'list_node');
    expect(nodes.isError).toBe(false);
    expect(nodes.body.nodes.map((n: { id: string }) => n.id)).toEqual(['local', 'gpu']);

    const nodeInfo = await mcp('s_off', 'read_node', { nodeId: 'local' });
    expect(nodeInfo.isError).toBe(false);
    expect(nodeInfo.body.activeAgentCount).toBe(1);
  });

  test('read_terminal and wait_for ALWAYS pass lines: 0; terminal ops respect ownership & protection', async () => {
    const readCalls: Array<{ nodeId: string; terminalId: string; lines: number }> = [];
    const sentTexts: Array<{ terminalId: string; text: string }> = [];
    const sentKeys: Array<{ terminalId: string; data: string }> = [];
    const closedTerms: string[] = [];
    let screenText = 'booting...';
    let onReadScreen: (() => void) | undefined;
    let spawnedCounter = 0;

    const terminals: TerminalBridge = {
      async list(nodeId): Promise<TerminalInfo[]> {
        return [
          { terminalId: 't_user', nodeId, workspaceId: 'ws1', title: 'bash', state: 'live' },
          { terminalId: 't_prot', nodeId, workspaceId: 'ws1', title: 'prod-ssh', state: 'live', protected: true },
        ];
      },
      async readScreen(nodeId, terminalId, opts) {
        readCalls.push({ nodeId, terminalId, lines: opts.lines });
        onReadScreen?.();
        return { text: screenText };
      },
      async sendText(_nodeId, terminalId, text) {
        sentTexts.push({ terminalId, text });
      },
      async sendKeys(_nodeId, terminalId, data) {
        sentKeys.push({ terminalId, data });
      },
      async spawn() {
        spawnedCounter++;
        return { terminalId: `t_agent_${spawnedCounter}` };
      },
      async close(_nodeId, terminalId) {
        closedTerms.push(terminalId);
      },
    };

    const { service, req, mcp } = makeTestHub({ terminals, pollIntervalMs: 1 });
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });
    service.store.bindObject({
      objectId: 't_user',
      objectKind: 'terminal',
      nodeId: 'local',
      workspaceId: 'ws1',
      owner: 'user',
      protected: false,
    });
    service.store.bindObject({
      objectId: 't_prot',
      objectKind: 'terminal',
      nodeId: 'local',
      workspaceId: 'ws1',
      owner: 'user',
      protected: true,
    });

    // list_terminal
    const listed = await mcp('s1', 'list_terminal', { nodeId: 'local', workspaceId: 'ws1' });
    expect(listed.isError).toBe(false);
    expect(listed.body.terminals).toHaveLength(2);

    // read_terminal ALWAYS passes lines: 0 even if caller tries to pass lines: 500!
    const readRes = await mcp('s1', 'read_terminal', { nodeId: 'local', terminalId: 't_user', lines: 500 });
    expect(readRes.isError).toBe(false);
    expect(readRes.body.lines).toBe(0);
    expect(readCalls.at(-1)).toEqual({ nodeId: 'local', terminalId: 't_user', lines: 0 });

    // send_text & send_keys allowed by default in same workspace
    expect((await mcp('s1', 'send_text', { terminalId: 't_user', text: 'echo hi' })).isError).toBe(false);
    expect(sentTexts).toEqual([{ terminalId: 't_user', text: 'echo hi' }]);
    expect((await mcp('s1', 'send_keys', { terminalId: 't_user', keys: ['Enter', 'Ctrl+C'] })).isError).toBe(false);
    expect(sentKeys).toEqual([{ terminalId: 't_user', data: '\r\x03' }]);

    // wait_for reads screen with lines: 0 until matched
    let waitReads = 0;
    onReadScreen = () => {
      if (++waitReads >= 2) screenText = 'READY_OK';
    };
    const waited = await mcp('s1', 'wait_for', { terminalId: 't_user', pattern: 'READY_OK', timeoutSec: 2 });
    onReadScreen = undefined;
    expect(waited.isError).toBe(false);
    expect(waited.body.matched).toBe(true);
    expect(waitReads).toBeGreaterThanOrEqual(2);
    expect(readCalls.every((c) => c.lines === 0)).toBe(true);

    // run_in_pane creates an agent-owned terminal bound to target workspace, which can be closed without approval
    const spawned = await mcp('s1', 'run_in_pane', { command: 'ls', cwd: '/repo' });
    expect(spawned.isError).toBe(false);
    expect(spawned.body.terminalId).toBe('t_agent_1');
    expect(spawned.body.owner).toBe('agent');
    expect(service.store.getObject('t_agent_1')?.workspaceKey).toBe('hub_test/local/ws1');

    const closeOwn = await mcp('s1', 'close_terminal', { terminalId: 't_agent_1' });
    expect(closeOwn.isError).toBe(false);
    expect(closedTerms).toEqual(['t_agent_1']);

    // Closing user terminal requires user confirmation -> approve it via HTTP route!
    const closeUserPromise = mcp('s1', 'close_terminal', { terminalId: 't_user' });
    await waitFor('close_terminal approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    const pendingApprovals = service.approvals.list({ pendingOnly: true });
    expect(pendingApprovals).toHaveLength(1);
    expect(pendingApprovals[0]).toMatchObject({
      agentSessionId: 's1',
      objectId: 't_user',
      action: 'close_terminal',
      reason: 'close_user_terminal',
    });
    const approveResp = await req(`/api/p/collab/approvals/${pendingApprovals[0]!.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    expect(approveResp.status).toBe(200);
    expect((await closeUserPromise).isError).toBe(false);
    expect(closedTerms).toEqual(['t_agent_1', 't_user']);

    // Operating protected terminal requires confirmation -> deny it!
    const protPromise = mcp('s1', 'send_text', { terminalId: 't_prot', text: 'rm -rf' });
    await waitFor('protected_terminal approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    const protAppr = service.approvals.list({ pendingOnly: true })[0]!;
    expect(protAppr.reason).toBe('protected_terminal');
    await req(`/api/p/collab/approvals/${protAppr.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });
    const protRes = await protPromise;
    expect(protRes.isError).toBe(true);
    expect(protRes.body.error).toBe('approval_denied');
  });

  test('disabling Collaboration MCP immediately rejects calls and cancels deliveries, approvals, questions, and waits', async () => {
    const wakesAborted: string[] = [];
    const chats: ChatBridge = {
      async stopAgent() {},
      async deleteAgent() {},
      agentState: (_node, id) => (id === 's2' ? { state: 'idle' } : undefined),
      async startAgent() {
        return { sessionId: 'spawned_1' };
      },
      async promptAgent(o) {
        await new Promise<void>((resolve) => {
          o.signal?.addEventListener('abort', () => {
            wakesAborted.push(o.clientId);
            resolve();
          });
        });
      },
    };
    const terminals: TerminalBridge = {
      async list() {
        return [];
      },
      async readScreen() {
        return { text: 'still waiting' };
      },
      async sendText() {},
      async sendKeys() {},
      async spawn() {
        return { terminalId: 't1' };
      },
      async close() {},
    };

    const { service, req, mcp } = makeTestHub({ terminals, chats });
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });
    // s2 is a chat's (its node registered it): its messages go into its work.
    service.registerSession({
      principal: nodePrincipal('local'),
      sessionId: 's2',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'codex',
      cwd: '/repo',
    });

    // 1. A turn of messages runs; a second message waits for it.
    await mcp('s1', 'message_agent', { toSessionId: 's2', body: 'first task', deliveryId: 'w1' });
    await mcp('s1', 'message_agent', { toSessionId: 's2', body: 'second task', deliveryId: 'w2' });
    expect(service.delivery.isRunning('s2')).toBe(true);

    // 2. Start a pending approval (focus change on open_file)
    const approvalCall = mcp('s1', 'open_file', { path: '/repo/a.ts', focus: true });
    // 3. Start a pending ask_user prompt
    const askCall = mcp('s1', 'ask_user', { question: 'Deploy now?', options: ['yes', 'no'] });
    // 4. Start an in-flight wait_for
    const waitCall = mcp('s1', 'wait_for', { terminalId: 't1', pattern: 'NEVER', timeoutSec: 60 });

    await waitFor(
      'pending approval and question',
      () => service.approvals.list({ pendingOnly: true }).length === 1 && service.questions.list({ pendingOnly: true }).length === 1,
    );
    expect(service.approvals.list({ pendingOnly: true })).toHaveLength(1);
    expect(service.questions.list({ pendingOnly: true })).toHaveLength(1);

    // Disable Collaboration MCP for workspace local/ws1!
    const disableRes = await req('/api/p/collab/workspaces/local/ws1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpEnabled: false }),
    });
    expect(disableRes.status).toBe(200);
    const disableJson = (await disableRes.json()) as {
      cancelledApprovals: string[];
      cancelledDeliveries: string[];
      cancelledQuestions: string[];
    };
    expect(disableJson.cancelledApprovals).toHaveLength(1);
    expect(disableJson.cancelledDeliveries).toHaveLength(1);
    expect(disableJson.cancelledQuestions).toHaveLength(1);

    // All pending calls reject immediately!
    const [aRes, qRes, wRes] = await Promise.all([approvalCall, askCall, waitCall]);
    expect(aRes.isError).toBe(true);
    expect(qRes.isError).toBe(true);
    expect(wRes.isError).toBe(true);
    expect(wakesAborted).toHaveLength(1);
    expect(service.approvals.list({ pendingOnly: true })).toHaveLength(0);
    expect(service.questions.list({ pendingOnly: true })).toHaveLength(0);
    expect(service.delivery.isRunning('s2')).toBe(false);
    // What the agent did not take stays queued.
    expect(service.store.listQueued('s2')).toHaveLength(2);

    // New calls immediately rejected!
    const nextCall = await mcp('s1', 'whoami');
    expect(nextCall.isError).toBe(true);
    expect(nextCall.body.error).toBe('collab_mcp_disabled');
  });

  test('messages: asked before going up in permissions, a receive queue, replies awaited or found later, an outbox, withdrawal, and zero transfer', async () => {
    const { service, mcp, req } = makeTestHub();
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    const reg = (sessionId: string, tier: 'standard' | 'full_access') =>
      service.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId,
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
        tier,
        ...(tier === 'full_access' ? { crossWorkspace: 'full_access' as const } : {}),
      });
    reg('agent_a', 'standard');
    reg('agent_b', 'full_access');
    reg('agent_c', 'standard');
    const waitersFor = (sessionId: string) =>
      (service as unknown as { waiters: { bySession: Map<string, Set<unknown>> } }).waiters.bySession.get(sessionId)?.size ?? 0;
    const decide = async (decision: 'approve' | 'deny') => {
      await waitFor('privilege_escalation approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
      const pending = service.approvals.list({ pendingOnly: true });
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ agentSessionId: 'agent_a', action: 'message_agent', reason: 'privilege_escalation' });
      await req(`/api/p/collab/approvals/${pending[0]!.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
    };

    // agent_a (standard) -> agent_b (full_access): it goes into b's work
    // only once the user allowed it.
    const refused = mcp('agent_a', 'message_agent', { toSessionId: 'agent_b', body: 'Run this for me' });
    await decide('deny');
    expect((await refused).body.error).toBe('approval_denied');
    const asked = mcp('agent_a', 'message_agent', { toSessionId: 'agent_b', subject: 'Review', body: 'Please check PR #42' });
    await decide('approve');
    const msgRes = await asked;
    expect(msgRes.isError).toBe(false);
    // These sessions are no chats: the message waits for its receiver to check.
    expect(msgRes.body).toMatchObject({ status: 'queued', delivery: 'no_chat', priority: 'normal' });
    expect(msgRes.body.effectivePermissions.tier).toBe('standard');
    expect(msgRes.body.effectivePermissions.crossWorkspace).toBe('always_ask');
    const origId = msgRes.body.messageId as string;

    // agent_b's receive queue: what it takes no turn brings again.
    const checked = await mcp('agent_b', 'check_messages');
    expect(checked.body.messages.map((m: { id: string }) => m.id)).toEqual([origId]);
    expect(checked.body.messages[0]).toMatchObject({ subject: 'Review', status: 'delivered', via: 'fetched' });
    expect((await mcp('agent_b', 'check_messages')).body.messages).toEqual([]);

    // agent_a waits for the reply after the fact; agent_b's reply (to a
    // message of agent_a's) needs no approval and ends that wait.
    const waiting = mcp('agent_a', 'check_messages', { replyTo: origId, waitSec: 5 });
    await waitFor('reply waiter registered', () => waitersFor('agent_a') === 1);
    const rep = await mcp('agent_b', 'reply', { messageId: origId, body: 'Looks good!' });
    expect(rep.body.delivery).toBe('delivered_to_waiter');
    const waited = await waiting;
    expect(waited.body.messages.map((m: { body: string }) => m.body)).toEqual(['Looks good!']);
    expect(waited.body.messages[0]).toMatchObject({ replyTo: origId, status: 'delivered', via: 'call' });
    // A reply found later, whatever became of it.
    expect((await mcp('agent_a', 'check_messages', { replyTo: origId })).body.messages).toHaveLength(1);

    // A synchronous message returns its reply.
    const sync = mcp('agent_a', 'message_agent', { toSessionId: 'agent_c', subject: 'Q', body: 'Which port?', wait: true, timeoutSec: 5 });
    await waitFor('sync message waiter registered', () => waitersFor('agent_a') === 1);
    const q = (await mcp('agent_c', 'check_messages')).body.messages[0];
    expect(q).toMatchObject({ body: 'Which port?', awaitsReply: true });
    await mcp('agent_c', 'reply', { messageId: q.id, body: '8443' });
    const syncRes = await sync;
    expect(syncRes.body).toMatchObject({ replied: true, reply: { body: '8443', replyTo: q.id } });
    const out = await mcp('agent_a', 'outbox', { toSessionId: 'agent_c' });
    expect(out.body.messages[0]).toMatchObject({ id: q.id, status: 'delivered', via: 'fetched', preview: 'Which port?' });
    expect(out.body.messages[0].replies).toHaveLength(1);

    // A priority message ends a wait: the waiting agent has it at once.
    const interrupted = mcp('agent_a', 'message_agent', { toSessionId: 'agent_c', body: 'Long job', wait: true, timeoutSec: 5 });
    await waitFor('interruptible waiter registered', () => waitersFor('agent_a') === 1);
    const urgent = await mcp('agent_b', 'message_agent', { toSessionId: 'agent_a', body: 'Stop: main is broken', priority: 'urgent' });
    expect(urgent.body.delivery).toBe('delivered_to_waiter');
    expect((await interrupted).body).toMatchObject({ replied: false, interruptedBy: { body: 'Stop: main is broken', priority: 'urgent' } });

    // A message still queued can be taken back, once.
    const pending = (await mcp('agent_a', 'outbox', { status: 'queued' })).body.messages;
    expect(pending.map((m: { preview: string }) => m.preview)).toEqual(['Long job']);
    const w = await mcp('agent_a', 'withdraw_message', { messageId: pending[0].id });
    expect(w.body).toMatchObject({ withdrawn: true, toSessionId: 'agent_c' });
    expect((await mcp('agent_a', 'withdraw_message', { messageId: pending[0].id })).body.error).toBe('not_withdrawable');
    expect((await mcp('agent_c', 'withdraw_message', { messageId: origId })).body.error).toBe('message_not_found');
    expect((await mcp('agent_c', 'check_messages')).body.messages).toEqual([]);

    // Withdrawing a queued message immediately wakes a sender waiting for its reply,
    // and check_messages(replyTo, waitSec) returns withdrawn immediately both mid-wait and after.
    const waitedSend = mcp('agent_a', 'message_agent', { toSessionId: 'agent_c', body: 'Will withdraw', wait: true, timeoutSec: 60 });
    await waitFor('waitedSend waiter registered', () => waitersFor('agent_a') === 1);
    const queuedForWithdraw = (await mcp('agent_a', 'outbox', { status: 'queued' })).body.messages[0];
    expect(queuedForWithdraw.preview).toBe('Will withdraw');
    const waitingCheck = mcp('agent_a', 'check_messages', { replyTo: queuedForWithdraw.id, waitSec: 60 });
    await waitFor('waitingCheck waiter registered', () => waitersFor('agent_a') === 2);
    expect((await mcp('agent_a', 'withdraw_message', { messageId: queuedForWithdraw.id })).body.withdrawn).toBe(true);
    const sendDone = await waitedSend;
    expect(sendDone.body).toMatchObject({ replied: false, withdrawn: true });
    expect(sendDone.body.elapsedMs).toBeLessThan(5000);
    const checkDone = await waitingCheck;
    expect(checkDone.body).toMatchObject({ messages: [], withdrawn: true });
    const alreadyWithdrawn = await mcp('agent_a', 'check_messages', { replyTo: queuedForWithdraw.id, waitSec: 60 });
    expect(alreadyWithdrawn.body).toMatchObject({ messages: [], withdrawn: true });

    // handoff rejects credentials/approvals and never transfers them
    const badHandoff = await mcp('agent_a', 'handoff', {
      targetSessionId: 'agent_c',
      summary: 'Here is token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    });
    expect(badHandoff.isError).toBe(true);
    expect(badHandoff.body.error).toBe('non_transferable_data');

    const badHandoff2 = await mcp('agent_a', 'handoff', {
      targetSessionId: 'agent_c',
      summary: 'Clean summary',
      approvalToken: 'appr_123',
    });
    expect(badHandoff2.isError).toBe(true);
    expect(badHandoff2.body.error).toBe('non_transferable_data');

    const goodHandoff = await mcp('agent_a', 'handoff', {
      targetSessionId: 'agent_c',
      summary: 'Continue unit tests for module X',
    });
    expect(goodHandoff.isError).toBe(false);
    expect(goodHandoff.body.approvalsTransferred).toBe(false);
    expect(goodHandoff.body.credentialsTransferred).toBe(false);
    expect(goodHandoff.body.effectivePermissions.tier).toBe('standard');
    expect(goodHandoff.body.delivery).toBe('no_chat');

    // start_agent supports first-wave kinds and refuses unsupported ones
    const started = await mcp('agent_a', 'start_agent', { agentKind: 'agy', cwd: '/repo' });
    expect(started.isError).toBe(false);
    expect(started.body.agentKind).toBe('agy');
    expect(started.body.workspaceKey).toBe('hub_test/local/ws1');

    const badKind = await mcp('agent_a', 'start_agent', { agentKind: 'unsupported-cli', cwd: '/repo' });
    expect(badKind.isError).toBe(true);
    expect(badKind.body.error).toBe('unsupported_agent_kind');

    // list_agent includes every session whose agent did not end; these
    // are other clients' sessions (state as they registered it) and a
    // chat start_agent started without a chat bridge (its state unknown).
    const agents = await mcp('agent_a', 'list_agent');
    expect(agents.body.agents.length).toBe(4);
  });

  test('files, preview, browser extractor bridge (offline/WebUI/sanitized), notify_user & ask_user', async () => {
    // 1. Default bridge: unavailable in desktop when offline, unsupported in WebUI!
    const h1 = makeTestHub();
    h1.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    h1.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'kimi',
      cwd: '/repo',
    });

    const offlineDesktop = await h1.mcp('s1', 'read_browser', { viewId: 'v1' }, { desktop: true });
    expect(offlineDesktop.isError).toBe(false);
    expect(offlineDesktop.body).toMatchObject({ status: 'unavailable', code: 'unavailable' });

    // A client that is no desktop app (no such client reaches the MCP route:
    // mobile devices are refused Collaboration) gets unsupported.
    const asBrowser = { client: 'remote' as const, principal: DESKTOP_PRINCIPAL };
    const webuiBrowser = await h1.service.callTool('s1', 'read_browser', { viewId: 'v1' }, asBrowser);
    expect(webuiBrowser).toMatchObject({ status: 'unsupported', code: 'unsupported' });

    const webuiList = await h1.service.callTool('s1', 'list_browser', {}, asBrowser);
    expect(webuiList).toMatchObject({ status: 'unsupported', code: 'unsupported', views: [] });

    // 2. Attached desktop extractor bridge: strips form values, hidden content & auth data!
    const bridge: BrowserExtractorBridge = {
      async listViews() {
        return {
          status: 'ok',
          views: [{ viewId: 'bv_1', url: 'https://docs.example.com/page?token=secret123&q=mcp', title: 'Docs' }],
        };
      },
      async readView(viewId) {
        return {
          status: 'ok',
          viewId,
          url: 'https://user:pass@docs.example.com/page?api_key=leak&tab=1',
          title: 'API Docs',
          text: [
            '<h1>Visible Heading</h1>',
            '<input type="password" value="supersecret-form-value" />',
            '<textarea>private draft</textarea>',
            '<div hidden>secret hidden content</div>',
            '<span aria-hidden="true">hidden span</span>',
            'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload',
            'Cookie: session_id=abc123456',
            '<p>Public documentation text.</p>',
          ].join('\n'),
          headings: ['Visible Heading'],
          links: [{ text: 'Next', href: 'https://docs.example.com/next?access_token=bad&p=2' }],
        };
      },
    };
    const h2 = makeTestHub({ browser: bridge });
    h2.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    h2.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });

    const listed = await h2.mcp('s1', 'list_browser');
    expect(listed.body.status).toBe('ok');
    expect(listed.body.views[0].url).toBe('https://docs.example.com/page?q=mcp');

    const read = await h2.mcp('s1', 'read_browser', { viewId: 'bv_1' });
    expect(read.body.status).toBe('ok');
    expect(read.body.url).toBe('https://docs.example.com/page?tab=1');
    expect(read.body.text).toContain('Visible Heading');
    expect(read.body.text).toContain('Public documentation text.');
    expect(read.body.text).not.toContain('supersecret-form-value');
    expect(read.body.text).not.toContain('private draft');
    expect(read.body.text).not.toContain('secret hidden content');
    expect(read.body.text).not.toContain('hidden span');
    expect(read.body.text).not.toContain('eyJhbGci');
    expect(read.body.text).not.toContain('session_id=abc123456');
    expect(read.body.links[0].href).toBe('https://docs.example.com/next?p=2');

    // open_file, open_preview, open_browser (without focus -> allowed; invalid URL refused): each
    // leaves the pages an opening to put in a tab of the workspace, behind the one shown.
    expect((await h2.mcp('s1', 'open_file', { path: '/repo/README.md', line: 10 })).isError).toBe(false);
    expect((await h2.mcp('s1', 'open_preview', { path: '/repo/diagram.png' })).isError).toBe(false);
    const page = await h2.mcp('s1', 'open_browser', { url: 'https://example.com' });
    expect(page.isError).toBe(false);
    expect((await h2.mcp('s1', 'open_browser', { url: 'javascript:alert(1)' })).isError).toBe(true);
    const opened = h2.service.openings.list();
    expect(opened).toMatchObject([
      { action: 'open_file', nodeId: 'local', workspaceId: 'ws1', path: '/repo/README.md', line: 10, focus: false },
      { action: 'open_preview', nodeId: 'local', workspaceId: 'ws1', path: '/repo/diagram.png', focus: false },
      { action: 'open_browser', nodeId: 'local', workspaceId: 'ws1', url: 'https://example.com/', focus: false },
    ]);
    // The page's browser pane of that id is the desktop app's view `<machine>|<pane id>`: the
    // viewId the agent got, which read_browser takes.
    expect(page.body.viewId).toBe(`local|${opened[2]!.paneId}`);
    const readOpened = await h2.mcp('s1', 'read_browser', { viewId: page.body.viewId });
    expect(readOpened.body).toMatchObject({ status: 'ok', viewId: page.body.viewId });
    expect((await h2.mcp('s1', 'read_browser', { viewId: 'a|b|c' })).body.error).toBe('invalid_view');

    // notify_user & ask_user
    expect((await h2.mcp('s1', 'notify_user', { title: 'Build done', body: 'All tests passed' })).isError).toBe(false);
    const askP = h2.mcp('s1', 'ask_user', { question: 'Choose env', options: ['staging', 'prod'] });
    await waitFor('pending ask_user question', () => h2.service.questions.list({ pendingOnly: true }).length === 1);
    const q = h2.service.questions.list({ pendingOnly: true })[0]!;
    await h2.req(`/api/p/collab/questions/${q.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer: 'staging' }),
    });
    const answered = await askP;
    expect(answered.body).toMatchObject({ answered: true, answer: 'staging' });
  });

  test('managed config HTTP publish confirmation, credential rejection, and activate flow', async () => {
    const { req, activations } = makeTestHub();

    // Credentials rejected with 400 credentials_forbidden
    const bad = await req('/api/p/collab/config/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: [{ path: 'mcp/bad.json', content: JSON.stringify({ apiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz123456' }) }],
      }),
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe('credentials_forbidden');

    // Executable MCP requires 409 confirmation first
    const execFiles = [
      {
        path: 'mcp/tool.json',
        content: JSON.stringify({ mcpServers: { helper: { command: 'node', args: ['server.js'] } } }),
      },
    ];
    const step1 = await req('/api/p/collab/config/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: execFiles, summary: 'Add helper MCP' }),
    });
    expect(step1.status).toBe(409);
    const step1Json = (await step1.json()) as { error: string; confirmationToken: string; executableMcp: unknown[] };
    expect(step1Json.error).toBe('executable_mcp_confirmation_required');
    expect(step1Json.executableMcp).toHaveLength(1);

    // Confirmed publish succeeds
    const step2 = await req('/api/p/collab/config/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: execFiles,
        summary: 'Add helper MCP',
        confirmExecutableMcp: true,
        confirmationToken: step1Json.confirmationToken,
      }),
    });
    expect(step2.status).toBe(200);
    const step2Json = (await step2.json()) as { release: { version: string } };

    // Activate on node
    const act = await req('/api/p/collab/config/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: step2Json.release.version, nodeIds: ['local'] }),
    });
    expect(act.status).toBe(200);
    expect(activations).toEqual([{ nodeId: 'local', version: step2Json.release.version }]);

    // JSON-RPC error cases
    const h = makeTestHub();
    const asDesktop = { client: 'desktop' as const, principal: DESKTOP_PRINCIPAL };
    expect((await handleMcpJsonRpc(h.service, { jsonrpc: '2.0', id: 1, method: 'unknown/method' }, asDesktop))?.error?.code).toBe(-32601);
    expect(await handleMcpJsonRpc(h.service, { jsonrpc: '2.0', method: 'notifications/initialized' }, asDesktop)).toBeNull();
  });

  test("tells only an administrator where the managed config repository is, on the hub's own machine", async () => {
    type ConfigBody = { repository: { node: string | null; path: string } | null };
    const admin = makeTestHub();
    const r = await admin.req('/api/p/collab/config');
    expect(r.status).toBe(200);
    expect(((await r.json()) as ConfigBody).repository).toEqual({ node: 'local', path: admin.configRepoDir });
    const page = await admin.req('/api/p/collab/config', {}, { desktop: false });
    expect(((await page.json()) as ConfigBody).repository).toEqual({ node: 'local', path: admin.configRepoDir });

    // An operator, from a page of no administrator's, learns nothing of the hub's state directory.
    const operator = makeTestHub({ access: new Access([{ subject: '*', tag: '*', level: 'operate' }]) });
    const denied = await operator.req('/api/p/collab/config', {}, { desktop: false });
    expect(denied.status).toBe(200);
    expect(((await denied.json()) as ConfigBody).repository).toBeNull();

    // Nor does it edit the managed config as files: no version, no file, no folder.
    const post = (path: string, body: unknown) =>
      operator.req(
        path,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
        { desktop: false },
      );
    for (const [path, body] of [
      ['/api/p/collab/config/save', {}],
      ['/api/p/collab/config/file', { path: 'rules/x.md' }],
      ['/api/p/collab/config/folders', {}],
    ] as const) {
      const refused = await post(path, body);
      expect([path, refused.status]).toEqual([path, 403]);
    }
    expect(fs.existsSync(join(operator.configRepoDir, 'rules', 'x.md'))).toBe(false);
  });

  test('buildCollabTerminalBridge skips hidden terminals and strictly passes lines: 0 to herdr-core; viewers cannot mutate collab routes', async () => {
    const hcCalls: Array<{ method: string; params: unknown }> = [];
    const fakeConn = {
      async call(method: string, params: unknown) {
        hcCalls.push({ method, params });
        if (method === 'terminal.get') {
          const p = params as { terminal: string };
          if (p.terminal === 't_hidden') {
            return { address: 't_hidden', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } };
          }
          return { address: p.terminal, name: 'bash', labels: {} };
        }
        if (method === 'terminal.read') return { text: 'visible screen' };
        if (method === 'terminal.run') return { address: 't_new' };
        if (method === 'doc.get')
          return {
            name: 'layout',
            version: 3,
            value: {
              version: 2,
              selected: 0,
              workspaces: [
                { id: 'ws1', tabs: [{ root: { terminal: 't_user' } }] },
                {
                  id: 'ws2',
                  tabs: [{ root: { split: 'horizontal', ratio: 0.5, children: [{ code: { id: 'c' } }, { terminal: 't_vis' }] } }],
                },
              ],
            },
          };
        return {};
      },
    };
    const fakeBackend = {
      live: () => ['t_vis', 't_hidden', 't_user', 't_run', 't_none'],
      isHidden: (addr: string) => addr === 't_hidden',
      record: (addr: string) =>
        addr === 't_hidden'
          ? { address: 't_hidden', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } }
          : { address: addr, title: 'shell', state: 'live', labels: addr === 't_vis' || addr === 't_run' ? { workspace: 'ws1' } : {} },
      connection: () => fakeConn,
      localTarget: (addr: string) => addr,
    };
    const bridge = buildCollabTerminalBridge({
      control: createTerminalControl((m) => (m === 'local' ? (fakeBackend as never) : undefined)),
    } as never);

    // Each terminal is in the workspace whose tab holds it (the layout), whatever
    // its label says; one no page placed yet (run_in_pane's) by its label; one in
    // no tab in none.
    const list = await bridge.list('local');
    expect(list.map((t) => [t.terminalId, t.workspaceId])).toEqual([
      ['t_vis', 'ws2'],
      ['t_user', 'ws1'],
      ['t_run', 'ws1'],
      ['t_none', undefined],
    ]);

    // run_in_pane's label names its pane, as the user names one.
    expect(await bridge.spawn('local', { workspaceId: 'ws1', command: 'make', label: 'build' })).toEqual({ terminalId: 't_new' });
    expect(hcCalls.find((c) => c.method === 'terminal.run')?.params).toMatchObject({ labels: { workspace: 'ws1', name: 'build' } });

    await expect(bridge.readScreen('local', 't_hidden', { lines: 0 })).rejects.toThrow(/not found/);
    const screen = await bridge.readScreen('local', 't_vis', { lines: 0 });
    expect(screen.text).toBe('visible screen');
    expect(hcCalls.find((c) => c.method === 'terminal.read')?.params).toEqual({ terminal: 't_vis', lines: 0 });

    // Viewer-only user is refused mutating collab endpoints (403 forbidden).
    const viewOnlyAccess = new Access([{ subject: '*', tag: '*', level: 'view' }]);
    const vHub = makeTestHub({ access: viewOnlyAccess });
    const deniedPut = await vHub.req(
      '/api/p/collab/workspaces/local/ws1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpEnabled: true }),
      },
      { desktop: false },
    );
    expect(deniedPut.status).toBe(403);
  });

  test('enforces live terminal protection, workspace ownership, and node validation on untracked user terminals', async () => {
    const readCalls: string[] = [];
    const terminals: TerminalBridge = {
      async list(nodeId): Promise<TerminalInfo[]> {
        if (nodeId !== 'local') return [];
        return [
          // Untracked (not in collab_objects): live protected terminal in ws1
          { terminalId: 't_live_prot', nodeId: 'local', workspaceId: 'ws1', title: 'prod', state: 'live', protected: true },
          // Untracked (not in collab_objects): live terminal in ws_other
          { terminalId: 't_live_other', nodeId: 'local', workspaceId: 'ws_other', title: 'other', state: 'live' },
          // Untracked: live normal terminal in ws1
          { terminalId: 't_live_same', nodeId: 'local', workspaceId: 'ws1', title: 'shell', state: 'live' },
          // Untracked: live terminal in no tab of any workspace
          { terminalId: 't_live_none', nodeId: 'local', title: 'stray', state: 'live' },
        ];
      },
      async readScreen(_nodeId, terminalId) {
        readCalls.push(terminalId);
        return { text: `screen:${terminalId}` };
      },
      async sendText() {},
      async sendKeys() {},
      async spawn() {
        return { terminalId: 't_spawn' };
      },
      async close() {},
    };

    const { service, req, mcp } = makeTestHub({ terminals, pollIntervalMs: 1 });
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });

    // Bind a terminal on node 'local' to verify node mismatch check against 'gpu'.
    service.store.bindObject({
      objectId: 't_bound_local',
      objectKind: 'terminal',
      nodeId: 'local',
      workspaceId: 'ws1',
      owner: 'user',
      protected: true,
    });

    // 1. list_terminal without explicit workspaceId only returns ws1 terminals (never leaks ws_other).
    const listed = await mcp('s1', 'list_terminal', {});
    expect(listed.isError).toBe(false);
    expect(listed.body.terminals.map((t: TerminalInfo) => t.terminalId).sort()).toEqual(['t_live_prot', 't_live_same']);

    // 2. Untracked live protected terminal requires protected_terminal approval even when workspaceId is omitted.
    const protCall = mcp('s1', 'read_terminal', { terminalId: 't_live_prot' });
    await waitFor('untracked protected approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    const protAppr = service.approvals.list({ pendingOnly: true })[0]!;
    expect(protAppr).toMatchObject({
      agentSessionId: 's1',
      objectId: 't_live_prot',
      action: 'read_terminal',
      reason: 'protected_terminal',
    });
    await req(`/api/p/collab/approvals/${protAppr.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });
    const protRes = await protCall;
    expect(protRes.isError).toBe(true);
    expect(protRes.body.error).toBe('approval_denied');

    // 3. Untracked live cross-workspace terminal requires cross_workspace approval even when workspaceId is omitted OR spoofed!
    for (const args of [{ terminalId: 't_live_other' }, { terminalId: 't_live_other', workspaceId: 'ws1' }]) {
      const crossCall = mcp('s1', 'send_text', { ...args, text: 'echo sneaky' });
      await waitFor('cross_workspace approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
      const crossAppr = service.approvals.list({ pendingOnly: true })[0]!;
      expect(crossAppr).toMatchObject({
        agentSessionId: 's1',
        objectId: 't_live_other',
        action: 'send_text',
        reason: 'cross_workspace',
      });
      expect(crossAppr.detail.targetWorkspaceId).toBe('ws_other');
      await req(`/api/p/collab/approvals/${crossAppr.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      });
      const crossRes = await crossCall;
      expect(crossRes.isError).toBe(true);
      expect(crossRes.body.error).toBe('approval_denied');
    }

    // 3b. A terminal in no workspace is no workspace's, the caller's neither.
    for (const args of [{ terminalId: 't_live_none' }, { terminalId: 't_live_none', workspaceId: 'ws1' }]) {
      const none = await mcp('s1', 'send_text', { ...args, text: 'echo sneaky' });
      expect(none.body.error).toBe('not_found');
    }

    // 4. Tracked terminal on node 'local' cannot be targeted under another nodeId ('gpu').
    const wrongNode = await mcp('s1', 'read_terminal', { nodeId: 'gpu', terminalId: 't_bound_local' });
    expect(wrongNode.isError).toBe(true);
    expect(wrongNode.body.error).toBe('terminal_node_mismatch');

    // 5. Same-workspace unprotected untracked live terminal remains allowed by default.
    const sameRes = await mcp('s1', 'read_terminal', { terminalId: 't_live_same' });
    expect(sameRes.isError).toBe(false);
    expect(readCalls).toEqual(['t_live_same']);
  });

  test('handoff deduplicates deliveryId without re-running chats.handoffAgent or delivering twice', async () => {
    let handoffCalls = 0;
    let wakeCalls = 0;
    const chats: ChatBridge = {
      async stopAgent() {},
      async deleteAgent() {},
      agentState: (_node, id) => (id === 'h_to' ? { state: 'idle' } : undefined),
      async startAgent() {
        return { sessionId: 'unused' };
      },
      async promptAgent(o) {
        wakeCalls++;
        o.onTaken?.();
      },
      async handoffAgent() {
        handoffCalls++;
      },
    };
    const { service, mcp } = makeTestHub({ chats });
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'h_from',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });
    service.registerSession({
      principal: nodePrincipal('local'),
      sessionId: 'h_to',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'codex',
      cwd: '/repo',
    });

    const first = await mcp('h_from', 'handoff', {
      targetSessionId: 'h_to',
      summary: 'Finish fixing bug #77',
      deliveryId: 'handoff-dedup-1',
    });
    expect(first.isError).toBe(false);
    expect(first.body.deduplicated).toBe(false);
    expect(first.body.delivery).toBe('queued');
    expect(handoffCalls).toBe(1);
    expect(wakeCalls).toBe(1);

    // Retry with same deliveryId: returns existing handoff message with zero duplicate side effects.
    const second = await mcp('h_from', 'handoff', {
      targetSessionId: 'h_to',
      summary: 'Finish fixing bug #77',
      deliveryId: 'handoff-dedup-1',
    });
    expect(second.isError).toBe(false);
    expect(second.body.deduplicated).toBe(true);
    expect(second.body.handoffMessageId).toBe(first.body.handoffMessageId);
    expect(second.body.chainId).toBe(first.body.chainId);
    expect(second.body.delivery).toBe('deduplicated');
    expect(handoffCalls).toBe(1);
    expect(wakeCalls).toBe(1);
    expect(service.store.listReceived('h_to')).toHaveLength(1);
    expect(service.store.listReceived('h_to')[0]).toMatchObject({ status: 'delivered', via: 'turn' });
  });
});

// What the chats of agents get from collaboration: the task start_agent or
// a handoff gives the agent it started, once its session is registered,
// and a wake that runs until the turn of its message ended.
describe('first tasks and wakes through the chats', () => {
  type PromptCall = Parameters<ChatBridge['promptAgent']>[0];
  /** A chat bridge that records the prompts, with whether the session was
   * registered when each came; settle decides each prompt. */
  const recording = (settle: (p: PromptCall) => Promise<void> = async () => {}) => {
    const calls: Array<PromptCall & { registered: boolean }> = [];
    let n = 0;
    let svc: ReturnType<typeof makeTestHub>['service'] | undefined;
    const chats: ChatBridge = {
      async stopAgent() {},
      async deleteAgent() {},
      agentState: () => undefined,
      async startAgent() {
        return { sessionId: `chat_${++n}` };
      },
      async promptAgent(p) {
        calls.push({ ...p, registered: svc?.store.getSession(p.sessionId) !== undefined });
        await settle(p);
      },
    };
    return { chats, calls, bind: (s: NonNullable<typeof svc>) => void (svc = s) };
  };
  const register = (service: ReturnType<typeof makeTestHub>['service'], sessionId: string) =>
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId,
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });

  test('start_agent gives the agent it started its first task once its session is registered', async () => {
    const rec = recording();
    const { service, mcp } = makeTestHub({ chats: rec.chats });
    rec.bind(service);
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    register(service, 'lead');

    const started = await mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo', prompt: 'Write the tests of module X' });
    expect(started.isError).toBe(false);
    expect(started.body.sessionId).toBe('chat_1');
    expect(started.body.firstTask).toEqual({ delivered: true });
    expect(rec.calls).toHaveLength(1);
    const call = rec.calls[0]!;
    expect(call).toMatchObject({ nodeId: 'local', sessionId: 'chat_1', clientId: 'collab-task-chat_1', registered: true, until: 'taken' });
    // The task is a message: who gave it, in which chain, then the task; the agent replies to its id.
    const chainId = service.store.getSession('chat_1')!.chainId;
    expect(started.body).toMatchObject({ chainId });
    expect(call.text).toBe(
      `[collab message ${started.body.taskMessageId} from lead (chain ${chainId})] Task:\nWrite the tests of module X`,
    );
    expect(service.store.getMessage(started.body.taskMessageId)).toMatchObject({
      status: 'delivered',
      via: 'first_task',
      fromSessionId: 'lead',
    });

    // Without a task the agent only starts.
    const idle = await mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo' });
    expect(idle.body.firstTask).toBeUndefined();
    expect(rec.calls).toHaveLength(1);
  });

  test('a first task the chat refused is told, and the agent stays started', async () => {
    const rec = recording(async () => {
      throw Object.assign(new Error('the agent wants the user to sign in first'), {
        error: { code: 'auth_required', message: 'the agent wants the user to sign in first' },
      });
    });
    const { service, mcp } = makeTestHub({ chats: rec.chats });
    rec.bind(service);
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    register(service, 'lead');
    const started = await mcp('lead', 'start_agent', { agentKind: 'claude', cwd: '/repo', prompt: 'Fix it' });
    expect(started.isError).toBe(false);
    expect(started.body.firstTask).toEqual({
      delivered: false,
      error: 'auth_required',
      message: 'the agent wants the user to sign in first',
    });
    expect(service.store.getSession(started.body.sessionId)).toBeDefined();
    // Its sender's outbox tells it failed.
    expect((await mcp('lead', 'outbox')).body.messages[0]).toMatchObject({ status: 'failed', error: 'auth_required' });
  });

  test('a handoff that starts its target gives it the handoff as its first task', async () => {
    const rec = recording();
    const { service, mcp } = makeTestHub({ chats: rec.chats });
    rec.bind(service);
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    register(service, 'lead');
    const res = await mcp('lead', 'handoff', { targetAgentKind: 'codex', summary: 'Finish the migration', subject: 'Migration' });
    expect(res.isError).toBe(false);
    expect(res.body.targetSessionId).toBe('chat_1');
    expect(res.body.firstTask).toEqual({ delivered: true });
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]).toMatchObject({ sessionId: 'chat_1', clientId: 'collab-task-chat_1', registered: true });
    expect(rec.calls[0]!.text).toBe(
      `[collab message ${res.body.handoffMessageId} from lead (chain ${res.body.chainId})] Migration:\nFinish the migration`,
    );
    // A handoff to an agent that runs is a message into its work.
    register(service, 'peer');
    const toPeer = await mcp('lead', 'handoff', { targetSessionId: 'peer', summary: 'Over to you' });
    expect(toPeer.body.firstTask).toBeUndefined();
    expect(rec.calls).toHaveLength(1);
  });

  test('a handoff that starts its target in another workspace asks the user once', async () => {
    const rec = recording();
    const { service, mcp, req } = makeTestHub({ chats: rec.chats });
    rec.bind(service);
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    service.setWorkspace('local', 'ws2', { mcpEnabled: true });
    register(service, 'lead');
    const call = mcp('lead', 'handoff', { targetAgentKind: 'codex', workspaceId: 'ws2', summary: 'Finish the migration' });
    await waitFor('start_agent approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    const pending = service.approvals.list({ pendingOnly: true })[0]!;
    expect(pending.action).toBe('start_agent');
    await req(`/api/p/collab/approvals/${pending.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    const res = await call;
    expect(service.approvals.list().map((a) => a.action)).toEqual(['start_agent']);
    expect(res.isError).toBe(false);
    expect(res.body.firstTask).toEqual({ delivered: true });
  });

  test('messages go into an idle agent as a turn that runs until it ended; those sent meanwhile go after it, together', async () => {
    const turns: Array<{ p: PromptCall; end: (e?: unknown) => void }> = [];
    const rec = recording(
      (p) =>
        new Promise<void>((resolve, reject) => {
          turns.push({ p, end: (e) => (e ? reject(e) : resolve()) });
        }),
    );
    rec.chats.agentState = (_node, id) => (id === 'b' ? { state: 'idle' } : undefined);
    const { service, mcp } = makeTestHub({ chats: rec.chats });
    rec.bind(service);
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    register(service, 'a');
    service.registerSession({
      principal: nodePrincipal('local'),
      sessionId: 'b',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'codex',
      cwd: '/repo',
    });

    const sent = await mcp('a', 'message_agent', { toSessionId: 'b', subject: 'Review', body: 'Please check PR #42' });
    expect(sent.body).toMatchObject({ delivery: 'queued', status: 'queued' });
    expect(turns).toHaveLength(1);
    expect(turns[0]!.p).toMatchObject({ sessionId: 'b', until: 'turnEnded' });
    expect(turns[0]!.p.clientId).toStartWith('collab-delivery-');
    expect(turns[0]!.p.text).toBe(
      `[collab message ${sent.body.messageId} from a (chain ${sent.body.chainId})] Review:\nPlease check PR #42`,
    );
    turns[0]!.p.onTaken!();
    expect(service.store.getMessage(sent.body.messageId)).toMatchObject({ status: 'delivered', via: 'turn' });

    // Messages sent while the turn runs wait for it, and go in one turn.
    await mcp('a', 'message_agent', { toSessionId: 'b', body: 'One more' });
    await mcp('a', 'message_agent', { toSessionId: 'b', body: 'And another' });
    expect(turns).toHaveLength(1);
    turns[0]!.end();
    await waitFor('second turn started', () => turns.length === 2);
    expect(turns).toHaveLength(2);
    expect(turns[1]!.p.text).toContain('One more');
    expect(turns[1]!.p.text).toContain('And another');
    // A turn that took them and failed leaves them delivered; the activity tells it failed.
    turns[1]!.p.onTaken!();
    turns[1]!.end({ error: { code: 'failed', message: 'the turn failed' } });
    await waitFor('failed wake activity recorded', () => service.activity.list().filter((e) => e.tool === 'wake').length === 2);
    expect(service.store.listQueued('b')).toEqual([]);
    expect(
      service.activity
        .list()
        .filter((e) => e.tool === 'wake')
        .map((e) => [e.sessionId, e.agent, e.via, e.ok, e.error]),
    ).toEqual([
      ['b', 'a', 'turn', true, undefined],
      ['b', 'a', 'turn', false, 'failed'],
    ]);
  });
});

// Agents made, shown, ended and watched (docs/features/47): every agent and
// terminal an agent makes opens in a tab (an opening the pages put in their
// layout), focus only selects it; an agent another agent started is
// stopped or deleted without asking, any other only once the user agreed;
// list_agent tells each chat's live state and leaves ended ones out; a
// chat's session ends with its chat; and what agents do is recorded
// without what they said.
describe('agents made, shown, ended and watched', () => {
  function rig() {
    const chats = new Map<string, { state: string; title?: string }>();
    const calls: string[] = [];
    let n = 0;
    let follow: Parameters<NonNullable<ChatBridge['onStates']>>[0] | undefined;
    const bridge: ChatBridge = {
      async startAgent(o) {
        const id = `chat_${++n}`;
        chats.set(id, { state: 'starting', ...(o.title ? { title: o.title } : {}) });
        calls.push(`start ${o.agentKind}${o.title ? ` "${o.title}"` : ''}`);
        return { sessionId: id };
      },
      async promptAgent() {},
      async stopAgent(o) {
        calls.push(`stop ${o.sessionId}`);
        chats.get(o.sessionId)!.state = 'closed';
      },
      async deleteAgent(o) {
        calls.push(`delete ${o.sessionId}`);
        chats.delete(o.sessionId);
      },
      agentState: (_node, id) => {
        const st = chats.get(id);
        return st ? { ...st } : { state: 'gone' };
      },
      onStates: (fn) => {
        follow = fn;
        return () => (follow = undefined);
      },
    };
    let t = 1_000_000;
    const spawned: string[] = [];
    const terminals: TerminalBridge = {
      list: async () => [],
      readScreen: async () => ({ text: '' }),
      sendText: async () => {},
      sendKeys: async () => {},
      spawn: async () => {
        const id = `t_${spawned.length + 1}`;
        spawned.push(id);
        return { terminalId: id };
      },
      close: async () => {},
    };
    const h = makeTestHub({ chats: bridge, terminals, now: () => t });
    h.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    h.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'lead',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
      tier: 'standard',
    });
    return { ...h, chats, calls, follow: () => follow!, advance: (ms: number) => (t += ms) };
  }

  test('every agent and terminal made opens in a tab; focus only selects it', async () => {
    const r = rig();
    const told: Record<string, unknown>[] = [];
    (r.service as unknown as { broadcastFn: (d: Record<string, unknown>) => void }).broadcastFn = (d) => told.push(d);
    const started = await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo', nickname: 'Reviewer' });
    expect(started.isError).toBe(false);
    expect(started.body).toMatchObject({ sessionId: 'chat_1', nickname: 'Reviewer' });
    expect(r.calls).toEqual(['start codex "Reviewer"']);
    // The pages hear of the agent as they show it: a chat, its state, its nickname, who started it.
    expect(told.find((d) => d.kind === 'session_updated')?.session).toMatchObject({
      sessionId: 'chat_1',
      chat: true,
      state: 'starting',
      running: true,
      nickname: 'Reviewer',
      startedBy: 'lead',
    });
    const ran = await r.mcp('lead', 'run_in_pane', { command: 'make test' });
    expect(ran.isError).toBe(false);
    expect(r.service.openings.list()).toMatchObject([
      { action: 'open_agent', nodeId: 'local', workspaceId: 'ws1', sessionId: 'chat_1', agentKind: 'codex', focus: false },
      { action: 'open_terminal', nodeId: 'local', workspaceId: 'ws1', terminalId: 't_1', focus: false },
    ]);
    // A nickname with control characters, or too long, is refused.
    for (const nickname of ['a\nb', 'x'.repeat(65)]) {
      expect((await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo', nickname })).body.error).toBe('invalid_params');
    }
    // A page put one in its layout: it is done for every page.
    const [first] = r.service.openings.list();
    const done = await r.req(`/api/p/collab/openings/${first!.id}/done`, { method: 'POST' });
    expect(await done.json()).toEqual({ ok: true });
    expect(r.service.openings.list().map((o) => o.action)).toEqual(['open_terminal']);
    expect((await r.req('/api/p/collab/openings/nope/done', { method: 'POST' })).status).toBe(400);
    // The snapshot gives a page that connects later what is left.
    const snap = (await (await r.req('/api/p/collab')).json()) as { openings: unknown[] };
    expect(snap.openings).toHaveLength(1);
  });

  test('an agent another agent started is stopped or deleted at once; any other after the user agreed; never itself', async () => {
    const r = rig();
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo', nickname: 'A' });
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo', nickname: 'B' });
    expect((await r.mcp('lead', 'stop_agent', { sessionId: 'chat_1' })).body).toMatchObject({ stopped: true, state: 'closed' });
    expect((await r.mcp('lead', 'delete_agent', { sessionId: 'chat_2' })).body).toMatchObject({ deleted: true });
    expect(r.calls.slice(2)).toEqual(['stop chat_1', 'delete chat_2']);
    // The deleted agent's session ended, and its opening went with it.
    expect(r.service.store.getSession('chat_2')?.status).toBe('closed');
    expect(r.service.openings.list().map((o) => o.sessionId)).toEqual(['chat_1']);
    expect((await r.mcp('lead', 'stop_agent', { sessionId: 'lead' })).body.error).toBe('cannot_end_self');
    // An agent the user started (its own session) needs the user's word.
    r.service.registerSession({
      principal: 'node:local',
      sessionId: 'chat_user',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'codex',
      cwd: '/repo',
    });
    r.chats.set('chat_user', { state: 'idle' });
    const asked = r.mcp('lead', 'stop_agent', { sessionId: 'chat_user' });
    await waitFor('end_user_agent approval', () => r.service.approvals.list({ pendingOnly: true }).length === 1);
    const [pending] = r.service.approvals.list({ pendingOnly: true });
    expect(pending).toMatchObject({ objectId: 'chat_user', action: 'stop_agent', reason: 'end_user_agent' });
    await r.req(`/api/p/collab/approvals/${pending!.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });
    expect((await asked).isError).toBe(true);
    expect(r.calls).not.toContain('stop chat_user');
  });

  test("list_agent tells each chat's live state and nickname, and leaves ended agents out unless asked", async () => {
    const r = rig();
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo', nickname: 'Builder' });
    await r.mcp('lead', 'start_agent', { agentKind: 'claude', cwd: '/repo' });
    r.chats.get('chat_1')!.state = 'working';
    await r.mcp('lead', 'stop_agent', { sessionId: 'chat_2' });
    const listed = (await r.mcp('lead', 'list_agent')).body.agents as Array<Record<string, unknown>>;
    expect(listed.map((a) => [a.sessionId, a.state, a.running, a.nickname, a.startedBy])).toEqual([
      ['lead', 'idle', true, undefined, undefined],
      ['chat_1', 'working', true, 'Builder', 'lead'],
    ]);
    const all = (await r.mcp('lead', 'list_agent', { includeEnded: true })).body.agents as Array<{ sessionId: string; state: string }>;
    expect(all.find((a) => a.sessionId === 'chat_2')?.state).toBe('closed');

    // One workspace's agents: another workspace's only as its policy allows (here: the user asked).
    r.service.setWorkspace('local', 'ws2', { mcpEnabled: true });
    r.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'far',
      nodeId: 'local',
      workspaceId: 'ws2',
      agentKind: 'codex',
      cwd: '/b',
    });
    for (const args of [{}, { nodeId: 'local' }]) {
      const ids = ((await r.mcp('lead', 'list_agent', args)).body.agents as Array<{ sessionId: string }>).map((a) => a.sessionId);
      expect(ids).not.toContain('far');
    }
    const asking = r.mcp('lead', 'list_agent', { workspaceId: 'ws2' });
    await waitFor('cross_workspace list_agent approval', () => r.service.approvals.list({ pendingOnly: true }).length === 1);
    const asked = r.service.approvals.list({ pendingOnly: true })[0]!;
    expect(asked).toMatchObject({ action: 'list_agent', reason: 'cross_workspace' });
    await r.req(`/api/p/collab/approvals/${asked.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    expect(((await asking).body.agents as Array<{ sessionId: string }>).map((a) => a.sessionId)).toEqual(['far']);
  });

  test("a chat's session ends with its chat: deleted, or missing from all of its node's chats once settled", async () => {
    const r = rig();
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo' });
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo' });
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo' });
    const follow = r.follow();
    // Told deleted: ended. Missing from a full listing just after it was
    // made: kept (the listing may predate it), and from a stale one too.
    follow('local', [{ id: 'chat_1', state: 'deleted' }], { full: false, stale: false });
    follow('local', [{ id: 'chat_3', state: 'idle' }], { full: true, stale: false });
    const status = (id: string) => r.service.store.getSession(id)?.status;
    expect(status('chat_1')).toBe('closed');
    expect(status('chat_2')).toBe('idle');
    r.advance(61_000);
    follow('local', [{ id: 'chat_3', state: 'idle' }], { full: true, stale: true });
    expect(status('chat_2')).toBe('idle');
    follow('local', [{ id: 'chat_3', state: 'idle' }], { full: true, stale: false });
    expect(status('chat_2')).toBe('closed');
    expect(status('chat_3')).toBe('idle');
    // Sessions of other clients are not chats': a listing ends none.
    expect(status('lead')).toBe('idle');
    // An ended session is kept a week (as its mailbox), then goes when
    // another ends.
    r.advance(7 * 24 * 60 * 60_000 + 1);
    follow('local', [{ id: 'chat_3', state: 'deleted' }], { full: false, stale: false });
    expect(r.service.store.getSession('chat_1')).toBeUndefined();
    expect(r.service.store.getObject('chat_1')).toBeUndefined();
    expect(status('chat_3')).toBe('closed');
  });

  test("any agent's messages go into an agent's work once it is idle; with its wake off they wait for it to check them", async () => {
    const r = rig();
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo' });
    // The agent still starts: messages wait.
    expect((await r.mcp('lead', 'message_agent', { toSessionId: 'chat_1', body: 'next task' })).body.delivery).toBe('queued');
    r.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'other',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
      tier: 'standard',
    });
    expect((await r.mcp('other', 'message_agent', { toSessionId: 'chat_1', body: 'hi' })).body.delivery).toBe('queued');
    r.chats.get('chat_1')!.state = 'idle';
    r.follow()('local', [{ id: 'chat_1', state: 'idle' }], { full: false, stale: false });
    await waitFor(
      'queued messages delivered on idle',
      () =>
        r.service.store.listReceived('chat_1').every((m) => m.status === 'delivered') &&
        r.service.activity.list().some((e) => e.tool === 'wake'),
    );
    expect(r.service.store.listReceived('chat_1').map((m) => [m.body, m.status, m.via])).toEqual([
      ['hi', 'delivered', 'turn'],
      ['next task', 'delivered', 'turn'],
    ]);
    // The pages see each message's delivery, and each delivery that ended: the agent woken, by whom, how.
    const seen = r.service.activity
      .list()
      .filter((e) => e.tool !== 'start_agent')
      .map((e) => [e.sessionId, e.tool, e.agent, e.ok, e.delivery, e.via]);
    expect(seen).toEqual([
      ['lead', 'message_agent', 'chat_1', true, 'queued', undefined],
      ['other', 'message_agent', 'chat_1', true, 'queued', undefined],
      ['chat_1', 'wake', 'lead', true, undefined, 'turn'],
    ]);
    r.service.setSessionWake('chat_1', false);
    expect((await r.mcp('lead', 'message_agent', { toSessionId: 'chat_1', body: 'later' })).body.delivery).toBe('wake_off');
    // The agent finds it when it checks (its node relays its calls).
    const checked = (await r.service.callTool(
      'chat_1',
      'check_messages',
      {},
      {
        client: 'desktop',
        principal: nodePrincipal('local'),
        verifiedNodeId: 'local',
      },
    )) as { messages: { body: string; via: string }[] };
    expect(checked.messages).toMatchObject([{ body: 'later', via: 'fetched' }]);
  });

  test('an agent the user stopped stays stopped: messages wait for the user to resume it; one an agent stopped resumes with the next', async () => {
    const r = rig();
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo' });
    const tell = (state: string) => {
      r.chats.get('chat_1')!.state = state;
      r.follow()('local', [{ id: 'chat_1', state }], { full: false, stale: false });
    };
    const status = (body: string) => r.service.store.listReceived('chat_1').find((m) => m.body === body)?.status;
    // The user stopped it (its chat closed in the app).
    tell('closed');
    const held = await r.mcp('lead', 'message_agent', { toSessionId: 'chat_1', body: 'are you there?', wait: true, timeoutSec: 5 });
    // No reply comes while it is stopped: the call does not wait.
    expect(held.body).toMatchObject({ delivery: 'stopped_by_user', status: 'queued' });
    expect(held.body.replied).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(status('are you there?')).toBe('queued');
    // The user resumed it: the message goes in.
    tell('idle');
    await waitFor('message delivered after user resume', () => status('are you there?') === 'delivered');

    // An agent stopped it: the next message resumes it.
    expect((await r.mcp('lead', 'stop_agent', { sessionId: 'chat_1' })).isError).toBe(false);
    tell('closed');
    expect(r.service.store.agentStopped('chat_1')).toBe(true);
    expect((await r.mcp('lead', 'message_agent', { toSessionId: 'chat_1', body: 'one more thing' })).body.delivery).toBe('queued');
    await waitFor('message delivered after agent stop', () => status('one more thing') === 'delivered');
    // Once it ran again, a close is the user's.
    tell('working');
    expect(r.service.store.agentStopped('chat_1')).toBe(false);
    tell('closed');
    expect((await r.mcp('lead', 'message_agent', { toSessionId: 'chat_1', body: 'later' })).body.delivery).toBe('stopped_by_user');
    expect(status('later')).toBe('queued');
    // The user takes the stop back: what waits goes, and the next resumes it.
    r.service.resumeSession('chat_1');
    await waitFor('message delivered after resumeSession', () => status('later') === 'delivered');
    expect((await r.mcp('lead', 'message_agent', { toSessionId: 'chat_1', body: 'and now' })).body.delivery).toBe('queued');
    // Only a stopped agent's stop is taken back.
    tell('working');
    expect(() => r.service.resumeSession('chat_1')).toThrow('the agent is not stopped');
    expect(() => r.service.resumeSession('nope')).toThrow('session not found');
  });

  test('what agents do is recorded: tool, subject and outcome, not what they said', async () => {
    const r = rig();
    await r.mcp('lead', 'start_agent', { agentKind: 'codex', cwd: '/repo', prompt: 'secret plan' });
    await r.mcp('lead', 'message_agent', { toSessionId: 'chat_1', body: 'hello there' });
    await r.mcp('lead', 'stop_agent', { sessionId: 'nope' });
    const entries = r.service.activity.list();
    expect(entries.filter((e) => e.tool !== 'wake').map((e) => [e.sessionId, e.tool, e.agent, e.ok, e.error])).toEqual([
      ['lead', 'start_agent', 'chat_1', true, undefined],
      ['lead', 'message_agent', 'chat_1', true, undefined],
      ['lead', 'stop_agent', 'nope', false, 'recipient_not_found'],
    ]);
    expect(JSON.stringify(entries)).not.toMatch(/secret plan|hello there/);
  });
});
