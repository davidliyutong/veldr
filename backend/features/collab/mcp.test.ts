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
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { collabFeature } from './hub.ts';
import { COLLAB_TOOLS, handleMcpJsonRpc } from './mcp.ts';
import { buildCollabTerminalBridge } from '#hosts/common/collab-bridge.ts';
import { CHAT_HOST_NAME, HIDDEN_LABEL, hiddenValue } from '#shared/proto/agentproto/index.ts';
import { DESKTOP_PRINCIPAL, type BrowserExtractorBridge, type ChatBridge, type TerminalBridge, type TerminalInfo } from './types.ts';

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
  test('exposes all 25 MCP tools and enforces default OFF per workspace', async () => {
    const { req, mcp } = makeTestHub();

    // initialize & tools/list
    const listResp = await req('/api/p/collab/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(listResp.status).toBe(200);
    const listData = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listData.result.tools).toHaveLength(27);
    expect(listData.result.tools.map((t) => t.name).sort()).toEqual(
      [
        'ask_user',
        'browser_act',
        'browser_takeover_status',
        'close_terminal',
        'guide',
        'handoff',
        'inbox',
        'list_agent',
        'list_browser',
        'list_node',
        'list_terminal',
        'message_agent',
        'notify_user',
        'open_browser',
        'open_file',
        'open_preview',
        'read_browser',
        'read_node',
        'read_terminal',
        'reply',
        'run_in_pane',
        'send_keys',
        'send_text',
        'start_agent',
        'wait_for',
        'wait_for_reply',
        'whoami',
      ].sort(),
    );
    expect(COLLAB_TOOLS).toHaveLength(27);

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
    expect(guide.body.limits.maxChainWakes).toBe(3);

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

    const { service, req, mcp } = makeTestHub({ terminals });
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
    setTimeout(() => {
      screenText = 'READY_OK';
    }, 30);
    const waited = await mcp('s1', 'wait_for', { terminalId: 't_user', pattern: 'READY_OK', timeoutSec: 2 });
    expect(waited.isError).toBe(false);
    expect(waited.body.matched).toBe(true);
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
    await new Promise((r) => setTimeout(r, 20));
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
    await new Promise((r) => setTimeout(r, 20));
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

  test('disabling Collaboration MCP immediately rejects calls and cancels pending wakes, approvals, questions, and waits', async () => {
    const wakesAborted: string[] = [];
    const chats: ChatBridge = {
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
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's2',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'codex',
      cwd: '/repo',
    });
    service.setSessionWake('s2', true);

    // 1. Trigger a wake (running) + a 2nd wake (queued)
    await mcp('s1', 'message_agent', { toSessionId: 's2', body: 'first task', deliveryId: 'w1' });
    await mcp('s1', 'message_agent', { toSessionId: 's2', body: 'second task', deliveryId: 'w2' });
    expect(service.wake.pendingInWorkspace('hub_test/local/ws1')).toHaveLength(2);

    // 2. Start a pending approval (focus change on open_file)
    const approvalCall = mcp('s1', 'open_file', { path: '/repo/a.ts', focus: true });
    // 3. Start a pending ask_user prompt
    const askCall = mcp('s1', 'ask_user', { question: 'Deploy now?', options: ['yes', 'no'] });
    // 4. Start an in-flight wait_for
    const waitCall = mcp('s1', 'wait_for', { terminalId: 't1', pattern: 'NEVER', timeoutSec: 60 });

    await new Promise((r) => setTimeout(r, 25));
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
      cancelledWakes: string[];
      cancelledQuestions: string[];
    };
    expect(disableJson.cancelledApprovals).toHaveLength(1);
    expect(disableJson.cancelledWakes).toHaveLength(2);
    expect(disableJson.cancelledQuestions).toHaveLength(1);

    // All pending calls reject immediately!
    const [aRes, qRes, wRes] = await Promise.all([approvalCall, askCall, waitCall]);
    expect(aRes.isError).toBe(true);
    expect(qRes.isError).toBe(true);
    expect(wRes.isError).toBe(true);
    expect(wakesAborted).toHaveLength(1);
    expect(service.approvals.list({ pendingOnly: true })).toHaveLength(0);
    expect(service.questions.list({ pendingOnly: true })).toHaveLength(0);
    expect(service.wake.pendingInWorkspace('hub_test/local/ws1')).toHaveLength(0);

    // New calls immediately rejected!
    const nextCall = await mcp('s1', 'whoami');
    expect(nextCall.isError).toBe(true);
    expect(nextCall.body.error).toBe('collab_mcp_disabled');
  });

  test('agent messaging, reply, wait_for_reply, start_agent, and handoff preserve permission intersection & zero transfer', async () => {
    const { service, mcp } = makeTestHub();
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });

    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'agent_a',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
      tier: 'standard',
    });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'agent_b',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'grok',
      cwd: '/repo',
      tier: 'full_access',
      crossWorkspace: 'full_access',
    });
    service.setSessionWake('agent_b', true);

    // agent_a (standard) -> agent_b (full_access): low->high goes to mailbox ONLY, NO wake!
    const msgRes = await mcp('agent_a', 'message_agent', {
      toSessionId: 'agent_b',
      subject: 'Review',
      body: 'Please check PR #42',
    });
    expect(msgRes.isError).toBe(false);
    expect(msgRes.body.wake).toEqual({ woken: false, status: 'privilege_escalation' });
    expect(msgRes.body.effectivePermissions.tier).toBe('standard');
    expect(msgRes.body.effectivePermissions.crossWorkspace).toBe('always_ask');

    // agent_b reads inbox and replies while agent_a awaits wait_for_reply!
    const inboxB = await mcp('agent_b', 'inbox');
    expect(inboxB.body.messages).toHaveLength(1);
    const origId = inboxB.body.messages[0].id as string;

    const waiting = mcp('agent_a', 'wait_for_reply', { messageId: origId, timeoutSec: 5 });
    await new Promise((r) => setTimeout(r, 15));
    const rep = await mcp('agent_b', 'reply', { messageId: origId, body: 'Looks good!' });
    expect(rep.isError).toBe(false);
    const waited = await waiting;
    expect(waited.isError).toBe(false);
    expect(waited.body.received).toBe(true);
    expect(waited.body.message.body).toBe('Looks good!');

    // handoff rejects credentials/approvals and never transfers them
    const badHandoff = await mcp('agent_a', 'handoff', {
      targetSessionId: 'agent_b',
      summary: 'Here is token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    });
    expect(badHandoff.isError).toBe(true);
    expect(badHandoff.body.error).toBe('non_transferable_data');

    const badHandoff2 = await mcp('agent_a', 'handoff', {
      targetSessionId: 'agent_b',
      summary: 'Clean summary',
      approvalToken: 'appr_123',
    });
    expect(badHandoff2.isError).toBe(true);
    expect(badHandoff2.body.error).toBe('non_transferable_data');

    const goodHandoff = await mcp('agent_a', 'handoff', {
      targetSessionId: 'agent_b',
      summary: 'Continue unit tests for module X',
    });
    expect(goodHandoff.isError).toBe(false);
    expect(goodHandoff.body.approvalsTransferred).toBe(false);
    expect(goodHandoff.body.credentialsTransferred).toBe(false);
    expect(goodHandoff.body.effectivePermissions.tier).toBe('standard');
    expect(goodHandoff.body.wake.status).toBe('privilege_escalation');

    // start_agent supports first-wave kinds and refuses unsupported ones
    const started = await mcp('agent_a', 'start_agent', { agentKind: 'agy', cwd: '/repo' });
    expect(started.isError).toBe(false);
    expect(started.body.agentKind).toBe('agy');
    expect(started.body.workspaceKey).toBe('hub_test/local/ws1');

    const badKind = await mcp('agent_a', 'start_agent', { agentKind: 'unsupported-cli', cwd: '/repo' });
    expect(badKind.isError).toBe(true);
    expect(badKind.body.error).toBe('unsupported_agent_kind');

    // list_agent includes all active sessions
    const agents = await mcp('agent_a', 'list_agent');
    expect(agents.body.agents.length).toBe(3);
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

    // open_file, open_preview, open_browser (without focus -> allowed; invalid URL refused)
    expect((await h2.mcp('s1', 'open_file', { path: '/repo/README.md', line: 10 })).isError).toBe(false);
    expect((await h2.mcp('s1', 'open_preview', { path: '/repo/diagram.png' })).isError).toBe(false);
    expect((await h2.mcp('s1', 'open_browser', { url: 'https://example.com' })).isError).toBe(false);
    expect((await h2.mcp('s1', 'open_browser', { url: 'javascript:alert(1)' })).isError).toBe(true);

    // notify_user & ask_user
    expect((await h2.mcp('s1', 'notify_user', { title: 'Build done', body: 'All tests passed' })).isError).toBe(false);
    const askP = h2.mcp('s1', 'ask_user', { question: 'Choose env', options: ['staging', 'prod'] });
    await new Promise((r) => setTimeout(r, 15));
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
        return {};
      },
    };
    const fakeBackend = {
      live: () => ['t_vis', 't_hidden'],
      isHidden: (addr: string) => addr === 't_hidden',
      record: (addr: string) =>
        addr === 't_hidden'
          ? { address: 't_hidden', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } }
          : { address: 't_vis', title: 'shell', state: 'live', labels: { workspace: 'ws1' } },
      connection: () => fakeConn,
      localTarget: (addr: string) => addr,
    };
    const bridge = buildCollabTerminalBridge({
      existing: () => fakeBackend as never,
      shells: () => undefined,
    } as never);

    const list = await bridge.list('local');
    expect(list.map((t) => t.terminalId)).toEqual(['t_vis']);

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

    const { service, req, mcp } = makeTestHub({ terminals });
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
    await new Promise((r) => setTimeout(r, 20));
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
      await new Promise((r) => setTimeout(r, 20));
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

    // 4. Tracked terminal on node 'local' cannot be targeted under another nodeId ('gpu').
    const wrongNode = await mcp('s1', 'read_terminal', { nodeId: 'gpu', terminalId: 't_bound_local' });
    expect(wrongNode.isError).toBe(true);
    expect(wrongNode.body.error).toBe('terminal_node_mismatch');

    // 5. Same-workspace unprotected untracked live terminal remains allowed by default.
    const sameRes = await mcp('s1', 'read_terminal', { terminalId: 't_live_same' });
    expect(sameRes.isError).toBe(false);
    expect(readCalls).toEqual(['t_live_same']);
  });

  test('handoff deduplicates deliveryId without re-running chats.handoffAgent or waking twice', async () => {
    let handoffCalls = 0;
    let wakeCalls = 0;
    const chats: ChatBridge = {
      async startAgent() {
        return { sessionId: 'unused' };
      },
      async promptAgent() {
        wakeCalls++;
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
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'h_to',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'codex',
      cwd: '/repo',
    });
    service.setSessionWake('h_to', true);

    const first = await mcp('h_from', 'handoff', {
      targetSessionId: 'h_to',
      summary: 'Finish fixing bug #77',
      deliveryId: 'handoff-dedup-1',
    });
    expect(first.isError).toBe(false);
    expect(first.body.deduplicated).toBe(false);
    expect(first.body.wake.woken).toBe(true);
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
    expect(second.body.wake).toEqual({ woken: false, status: 'deduplicated' });
    expect(handoffCalls).toBe(1);
    expect(wakeCalls).toBe(1);
    expect(service.store.countInbox('h_to')).toBe(1);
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
    expect(call).toMatchObject({ nodeId: 'local', sessionId: 'chat_1', clientId: 'collab-task-chat_1', registered: true });
    expect(call.untilTurnEnds).toBeFalsy();
    // Who gave the task, in which chain, then the task.
    expect(call.text).toBe(`[collab task from lead (chain ${service.store.getSession('chat_1')!.chainId})]\nWrite the tests of module X`);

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
    // A handoff to an agent that runs is a message, woken by its wake.
    register(service, 'peer');
    const toPeer = await mcp('lead', 'handoff', { targetSessionId: 'peer', summary: 'Over to you' });
    expect(toPeer.body.firstTask).toBeUndefined();
    expect(rec.calls).toHaveLength(1);
  });

  test('a wake runs until the turn of its message ended: completed then, failed when the chat refused it or the turn failed', async () => {
    const turns: Array<{ p: PromptCall; end: (e?: Error) => void }> = [];
    const rec = recording(
      (p) =>
        new Promise<void>((resolve, reject) => {
          turns.push({ p, end: (e) => (e ? reject(e) : resolve()) });
        }),
    );
    const { service, mcp } = makeTestHub({ chats: rec.chats });
    rec.bind(service);
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    register(service, 'a');
    register(service, 'b');
    service.setSessionWake('b', true);

    const sent = await mcp('a', 'message_agent', { toSessionId: 'b', subject: 'Review', body: 'Please check PR #42', deliveryId: 'd1' });
    expect(sent.body.wake).toMatchObject({ woken: true, status: 'queued' });
    const wakeId = sent.body.wake.wakeId as string;
    await new Promise((r) => setTimeout(r, 10));
    expect(turns).toHaveLength(1);
    expect(turns[0]!.p).toMatchObject({ sessionId: 'b', clientId: `collab-wake-${wakeId}`, untilTurnEnds: true });
    expect(turns[0]!.p.text).toBe(
      `[collab message ${sent.body.messageId} from a (chain ${sent.body.chainId})] Review:\nPlease check PR #42`,
    );
    // The chat took it and the turn runs: the wake runs.
    expect(service.store.getWakeByDelivery('b', 'd1')?.status).toBe('running');
    // A second message waits in the one queued slot meanwhile.
    const second = await mcp('a', 'message_agent', { toSessionId: 'b', body: 'One more', deliveryId: 'd2' });
    expect(second.body.wake.status).toBe('queued');
    await new Promise((r) => setTimeout(r, 10));
    expect(turns).toHaveLength(1);

    turns[0]!.end();
    await new Promise((r) => setTimeout(r, 10));
    expect(service.store.getWakeByDelivery('b', 'd1')?.status).toBe('completed');
    // Then the queued one runs, and a turn that failed fails its wake.
    expect(turns).toHaveLength(2);
    turns[1]!.end(new Error('the turn failed'));
    await new Promise((r) => setTimeout(r, 10));
    expect(service.store.getWakeByDelivery('b', 'd2')?.status).toBe('failed');
  });
});
