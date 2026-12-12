// Backend P9 CDP browser automation & P8 desktop bridge tests (PLAN.md §9.2, §9.3, §10):
//   - Strict single-use (agentSession, viewId, action) approval binding for every browser_act action.
//   - Immediate refusal when workspace Collaboration MCP is disabled (plus mid-flight cancellation).
//   - Refusal of Hub origins, non-http(s) URLs, invalid/non-browser objects, and untracked views.
//   - Offline desktop -> `unavailable`, WebUI -> `unsupported`, user takeover -> `user_takeover`.
//   - End-to-end call chain: agent -> Node relay -> Backend Hub -> (stdio mux & hublink) -> Desktop.
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Access } from '#kernel/access/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import type { Dialer } from '#kernel/machines/machine.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { fakeAgent, running, sshSpec, testMachines, waitFor, type FakeAgent } from '#kernel/testing.ts';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { buildCollabDesktopBrowserBridge } from '#hosts/common/collab-bridge.ts';
import type { Composed } from '#hosts/common/compose.ts';
import type { Port } from '#kernel/hublink/bridge.ts';
import type {
  DesktopControlChannel,
  DesktopRpcEvent,
  DesktopRpcRequest,
  DesktopRpcResponse,
  FromHub,
  HubStart,
} from '#hosts/desktop/control.ts';
import { muxChild, muxParent } from '#hosts/desktop/mux.ts';
import { serveParent } from '#hosts/desktop/serve.ts';
import { collabFeature } from './hub.ts';
import { createNodeCollabMcpRelay } from './machine/relay.ts';
import {
  DESKTOP_PRINCIPAL,
  devicePrincipal,
  nodePrincipal,
  type BrowserCdpActionRequest,
  type BrowserCdpActionResult,
  type BrowserCdpBridge,
  type BrowserExtractorBridge,
  type BrowserTakeoverEvent,
} from './types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(join(tmpdir(), `${SLUG}-collab-cdp-`));
  dirs.push(d);
  return d;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeCdpTestHub(
  opts: {
    browser?: BrowserExtractorBridge;
    browserCdp?: BrowserCdpBridge;
    access?: Access;
    /** Machines gpu and box connect over agents in memory, whose streams
     * towards the hub carry what their nodes relay (relay). */
    nodes?: boolean;
  } = {},
) {
  const dir = tempDir();
  const feature = collabFeature({
    dbPath: join(dir, 'hub.db'),
    configRepoDir: join(dir, 'collab-config'),
    hubId: 'hub_cdp',
    pollIntervalMs: 10,
    browser: opts.browser,
    browserCdp: opts.browserCdp,
  });
  const modules = hubModules([feature]);
  const settings = new Settings('', { modules });
  const agents = new Map<string, FakeAgent>();
  const dialAgent: Dialer = async (spec) => {
    const agent = fakeAgent();
    agents.set(spec.id, agent);
    return { session: agent.session, platform: 'test/test' };
  };
  const machines = opts.nodes
    ? testMachines([sshSpec('gpu'), sshSpec('box')], { dial: dialAgent })
    : new Machines({
        specs: [
          { id: 'local', kind: 'local', label: 'Local', enabled: true },
          { id: 'gpu', kind: 'ssh', label: 'GPU', target: 'gpu-host', enabled: true },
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
  if (opts.nodes) {
    const stop = running(machines);
    cleanups.push(() => void stop());
  }
  /** Waits for the nodes' agents to connect. */
  const nodesReady = () => waitFor('nodes ready', () => ['gpu', 'box'].every((id) => machines.get(id)?.ready));
  /** The MCP relay of node nodeId: each call a stream over that node's own
   * agent connection, as its node opens one. */
  const relay = (nodeId: string) =>
    createNodeCollabMcpRelay({
      hub: () => {
        const agent = agents.get(nodeId);
        if (!agent) return null;
        return {
          async ask(h) {
            const conn = await agent.open(h);
            return { conn, reply: await readLine<Reply>(conn.reader) };
          },
        };
      },
    });

  const req = (
    path: string,
    init: RequestInit = {},
    peer: { desktop?: boolean; user?: string; deviceId?: string; deviceClass?: 'desktop' | 'mobile' } = { desktop: true },
  ) => {
    const headers = new Headers(init.headers);
    if (peer.user) headers.set('x-user', peer.user);
    return hub.fetch(new Request(`http://127.0.0.1${path}`, { ...init, headers }), {
      remote: '127.0.0.1',
      desktop: peer.desktop ?? true,
      ...(peer.deviceId ? { deviceId: peer.deviceId, ...(peer.user ? { user: peer.user } : {}) } : {}),
      ...(peer.deviceClass ? { deviceClass: peer.deviceClass } : {}),
    });
  };

  const mcp = async (
    sessionId: string,
    name: string,
    args: Record<string, unknown> = {},
    peer: { desktop?: boolean; nodeHeader?: string; user?: string; deviceId?: string; deviceClass?: 'desktop' | 'mobile' } = {
      desktop: true,
    },
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-collab-session': sessionId,
    };
    if (peer.nodeHeader) headers['x-collab-node'] = peer.nodeHeader;
    const r = await req(
      '/api/p/collab/mcp',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      },
      {
        desktop: peer.desktop ?? true,
        ...(peer.user ? { user: peer.user } : {}),
        ...(peer.deviceId ? { deviceId: peer.deviceId } : {}),
        ...(peer.deviceClass ? { deviceClass: peer.deviceClass } : {}),
      },
    );
    const json = (await r.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown };
      error?: { code: number; message: string };
    };
    const parsed = json.result?.content?.[0]?.text ? JSON.parse(json.result.content[0].text) : undefined;
    return { status: r.status, raw: json, isError: Boolean(json.result?.isError), body: parsed };
  };

  return { hub, feature, service: feature.service()!, req, mcp, relay, nodesReady };
}

/** Creates a mock BrowserCdpBridge with controllable takeover events and call log. */
function makeMockCdpBridge(onAct?: (req: BrowserCdpActionRequest, signal?: AbortSignal) => Promise<BrowserCdpActionResult>) {
  const calls: BrowserCdpActionRequest[] = [];
  const listeners = new Set<(ev: BrowserTakeoverEvent) => void>();
  const takenOver = new Set<string>();

  const bridge: BrowserCdpBridge = {
    async act(req, ctx) {
      calls.push(req);
      if (ctx.client === 'remote') {
        return { status: 'unsupported', code: 'unsupported', viewId: req.viewId, action: req.action };
      }
      if (takenOver.has(req.viewId)) {
        return { status: 'user_takeover', code: 'user_takeover', message: 'user took control', viewId: req.viewId, action: req.action };
      }
      if (onAct) return onAct(req, ctx.signal);
      return { status: 'ok', viewId: req.viewId, action: req.action, data: { ok: true } };
    },
    async takeOver(viewId, ctx) {
      if (ctx.client === 'remote') return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      takenOver.add(viewId);
      return { status: 'ok', viewId, takenOver: true, reason: ctx.reason ?? 'explicit', takenOverAt: Date.now() };
    },
    async reauthorize(viewId, ctx) {
      if (ctx.client === 'remote') return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      takenOver.delete(viewId);
      return { status: 'ok', viewId, takenOver: false };
    },
    async takeoverStatus(viewId, ctx) {
      if (ctx.client === 'remote') return { status: 'unsupported', code: 'unsupported', viewId, takenOver: false };
      return { status: 'ok', viewId, takenOver: takenOver.has(viewId) };
    },
    onTakeoverEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const emitTakeover = (ev: BrowserTakeoverEvent) => {
    if (ev.kind === 'user_takeover') takenOver.add(ev.viewId);
    if (ev.kind === 'takeover_cleared') takenOver.delete(ev.viewId);
    for (const fn of [...listeners]) fn(ev);
  };

  return { bridge, calls, emitTakeover, takenOver };
}

describe('P9 Backend CDP browser automation authorization & bridges (§10 + §9.2)', () => {
  test('enforces strict single-use (agentSession, viewId, action) approval binding even in same workspace and Full Access', async () => {
    const mock = makeMockCdpBridge();
    const { service, req, mcp } = makeCdpTestHub({ browserCdp: mock.bridge });

    service.setWorkspace('local', 'ws1', { mcpEnabled: true, crossWorkspaceMode: 'full_access' });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'sess_a',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
      tier: 'full_access',
      crossWorkspace: 'full_access',
    });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'sess_b',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'codex',
      cwd: '/repo',
      tier: 'full_access',
      crossWorkspace: 'full_access',
    });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 'sess_restricted',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'kimi',
      cwd: '/repo',
      tier: 'restricted',
    });

    // Restricted session lacks uiActions capability -> denied immediately.
    const noCap = await mcp('sess_restricted', 'browser_act', { viewId: 'bv_1', action: 'snapshot' });
    expect(noCap.isError).toBe(true);
    expect(noCap.body.error).toBe('permission_denied');

    // 1. Even Full Access in same workspace MUST ask for user approval with reason 'browser_automation'.
    const pendingCall = mcp('sess_a', 'browser_act', { viewId: 'bv_1', action: 'click', selector: '#submit' });
    await waitFor('pending browser_act approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    const pending = service.approvals.list({ pendingOnly: true });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      agentSessionId: 'sess_a',
      objectId: 'bv_1',
      objectKind: 'browser',
      action: 'browser_act:click',
      reason: 'browser_automation',
    });
    // Approve it -> executes and succeeds!
    const approveRes = await req(`/api/p/collab/approvals/${pending[0]!.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    expect(approveRes.status).toBe(200);
    const okRes = await pendingCall;
    expect(okRes.isError).toBe(false);
    expect(okRes.body).toMatchObject({ status: 'ok', viewId: 'bv_1', action: 'click' });
    expect(mock.calls).toHaveLength(1);

    // 2. Single-use enforcement: presenting that already-consumed approvalId again fails!
    const reused = await mcp('sess_a', 'browser_act', {
      viewId: 'bv_1',
      action: 'click',
      selector: '#submit',
      approvalId: pending[0]!.id,
    });
    expect(reused.isError).toBe(true);
    expect(reused.body.error).toBe('approval_already_used');
    expect(mock.calls).toHaveLength(1);

    // 3. Create an approved-but-unconsumed grant bound strictly to (sess_a, bv_1, browser_act:click).
    const { record } = service.approvals.request({
      workspace: { hubId: 'hub_cdp', nodeId: 'local', workspaceId: 'ws1' },
      agentSessionId: 'sess_a',
      objectId: 'bv_1',
      objectKind: 'browser',
      action: 'browser_act:click',
      reason: 'browser_automation',
      timeoutMs: 10_000,
    });
    service.approvals.resolve(record.id, 'approve', 'desktop');

    // Mismatched session -> approval_mismatch (and grant stays unconsumed).
    const wrongSession = await mcp('sess_b', 'browser_act', {
      viewId: 'bv_1',
      action: 'click',
      selector: '#submit',
      approvalId: record.id,
    });
    expect(wrongSession.isError).toBe(true);
    expect(wrongSession.body.error).toBe('approval_mismatch');

    // Mismatched viewId -> approval_mismatch.
    const wrongView = await mcp('sess_a', 'browser_act', {
      viewId: 'bv_2',
      action: 'click',
      selector: '#submit',
      approvalId: record.id,
    });
    expect(wrongView.isError).toBe(true);
    expect(wrongView.body.error).toBe('approval_mismatch');

    // Mismatched action (type instead of click) -> approval_mismatch.
    const wrongAction = await mcp('sess_a', 'browser_act', {
      viewId: 'bv_1',
      action: 'type',
      text: 'hello',
      approvalId: record.id,
    });
    expect(wrongAction.isError).toBe(true);
    expect(wrongAction.body.error).toBe('approval_mismatch');
    expect(mock.calls).toHaveLength(1);

    // Exact match (sess_a, bv_1, browser_act:click) succeeds and consumes the grant!
    const exact = await mcp('sess_a', 'browser_act', {
      viewId: 'bv_1',
      action: 'click',
      selector: '#submit',
      approvalId: record.id,
    });
    expect(exact.isError).toBe(false);
    expect(exact.body.status).toBe('ok');
    expect(mock.calls).toHaveLength(2);

    // 4. Denied approval rejects cleanly with approval_denied and never reaches bridge.
    const denyCall = mcp('sess_a', 'browser_act', { viewId: 'bv_1', action: 'screenshot' });
    await waitFor('pending deny approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    const denyAppr = service.approvals.list({ pendingOnly: true })[0]!;
    await req(`/api/p/collab/approvals/${denyAppr.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });
    const denyRes = await denyCall;
    expect(denyRes.isError).toBe(true);
    expect(denyRes.body.error).toBe('approval_denied');
    expect(mock.calls).toHaveLength(2);
  });

  test('refuses MCP-disabled workspaces, cancels mid-flight on MCP disable, blocks Hub origins & non-browser objects', async () => {
    const mock = makeMockCdpBridge();
    const { service, mcp } = makeCdpTestHub({ browserCdp: mock.bridge });

    // Workspace MCP defaults OFF -> immediately rejected!
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's_off',
      nodeId: 'local',
      workspaceId: 'ws_off',
      agentKind: 'claude',
      cwd: '/repo',
    });
    const disabledAct = await mcp('s_off', 'browser_act', { viewId: 'bv_1', action: 'snapshot' });
    expect(disabledAct.isError).toBe(true);
    expect(disabledAct.body.error).toBe('collab_mcp_disabled');

    const disabledStatus = await mcp('s_off', 'browser_takeover_status', { viewId: 'bv_1' });
    expect(disabledStatus.isError).toBe(true);
    expect(disabledStatus.body.error).toBe('collab_mcp_disabled');

    // Enable MCP -> test URL & object validation BEFORE approval prompt.
    service.setWorkspace('local', 'ws_off', { mcpEnabled: true });

    for (const badUrl of [
      `https://${SLUG}.localhost/api/settings`,
      `https://local.code.local.${SLUG}.localhost/`,
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pass@example.com/',
    ]) {
      const bad = await mcp('s_off', 'browser_act', { viewId: 'bv_1', action: 'navigate', url: badUrl });
      expect(bad.isError).toBe(true);
      expect(bad.body.error).toBe('invalid_url');
      expect(service.approvals.list({ pendingOnly: true })).toHaveLength(0);
    }

    // Passing a terminal object ID as viewId is rejected immediately.
    service.store.bindObject({
      objectId: 'term_1',
      objectKind: 'terminal',
      nodeId: 'local',
      workspaceId: 'ws_off',
      owner: 'user',
    });
    const wrongKind = await mcp('s_off', 'browser_act', { viewId: 'term_1', action: 'snapshot' });
    expect(wrongKind.isError).toBe(true);
    expect(wrongKind.body.error).toBe('invalid_view');

    // Disabling MCP while awaiting browser_act approval immediately cancels approval & rejects call.
    const inflight = mcp('s_off', 'browser_act', { viewId: 'bv_1', action: 'snapshot' });
    await waitFor('inflight approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    expect(service.approvals.list({ pendingOnly: true })).toHaveLength(1);
    service.setWorkspace('local', 'ws_off', { mcpEnabled: false });
    const cancelled = await inflight;
    expect(cancelled.isError).toBe(true);
    expect(cancelled.body.error).toBe('approval_cancelled');
    expect(service.approvals.list({ pendingOnly: true })).toHaveLength(0);
    expect(mock.calls).toHaveLength(0);
  });

  test('propagates offline desktop -> unavailable, WebUI -> unsupported, and user_takeover with HTTP takeover/reauthorize routes', async () => {
    // 1. Offline desktop (default bridge) -> unavailable on desktop, unsupported on WebUI.
    const offline = makeCdpTestHub();
    offline.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    offline.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });

    const { record: ap1 } = offline.service.approvals.request({
      workspace: { hubId: 'hub_cdp', nodeId: 'local', workspaceId: 'ws1' },
      agentSessionId: 's1',
      objectId: 'bv_off',
      objectKind: 'browser',
      action: 'browser_act:snapshot',
      reason: 'browser_automation',
      timeoutMs: 10_000,
    });
    offline.service.approvals.resolve(ap1.id, 'approve', 'desktop');
    const offRes = await offline.mcp('s1', 'browser_act', { viewId: 'bv_off', action: 'snapshot', approvalId: ap1.id }, { desktop: true });
    expect(offRes.isError).toBe(false);
    expect(offRes.body).toMatchObject({ status: 'unavailable', code: 'unavailable', viewId: 'bv_off', action: 'snapshot' });

    const { record: ap2 } = offline.service.approvals.request({
      workspace: { hubId: 'hub_cdp', nodeId: 'local', workspaceId: 'ws1' },
      agentSessionId: 's1',
      objectId: 'bv_off',
      objectKind: 'browser',
      action: 'browser_act:snapshot',
      reason: 'browser_automation',
      timeoutMs: 10_000,
    });
    offline.service.approvals.resolve(ap2.id, 'approve', 'browser');
    // A client that is no desktop app (none reaches the MCP route: mobile
    // devices are refused Collaboration) gets unsupported.
    const webuiRes = await offline.service.callTool(
      's1',
      'browser_act',
      { viewId: 'bv_off', action: 'snapshot', approvalId: ap2.id },
      { client: 'remote', principal: DESKTOP_PRINCIPAL },
    );
    expect(webuiRes).toMatchObject({ status: 'unsupported', code: 'unsupported', viewId: 'bv_off', action: 'snapshot' });

    // 2. User takeover event cancels pending approval, locks view -> user_takeover, and reauthorize unlocks.
    const mock = makeMockCdpBridge();
    const online = makeCdpTestHub({ browserCdp: mock.bridge });
    online.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    online.service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });

    // Start browser_act awaiting approval, then Desktop emits user_takeover -> resolves immediately as user_takeover!
    const waitingOp = online.mcp('s1', 'browser_act', { viewId: 'bv_live', action: 'click', x: 10, y: 20 });
    await waitFor('pending takeover approval', () => online.service.approvals.list({ pendingOnly: true }).length === 1);
    expect(online.service.approvals.list({ pendingOnly: true })).toHaveLength(1);
    mock.emitTakeover({ kind: 'user_takeover', viewId: 'bv_live', reason: 'user_input', at: Date.now() });
    const takenRes = await waitingOp;
    expect(takenRes.isError).toBe(false);
    expect(takenRes.body).toMatchObject({ status: 'user_takeover', code: 'user_takeover', viewId: 'bv_live', action: 'click' });
    expect(online.service.approvals.list({ pendingOnly: true })).toHaveLength(0);

    // Subsequent browser_act while locked returns user_takeover immediately without opening a prompt!
    const blocked = await online.mcp('s1', 'browser_act', { viewId: 'bv_live', action: 'snapshot' });
    expect(blocked.isError).toBe(false);
    expect(blocked.body).toMatchObject({ status: 'user_takeover', code: 'user_takeover' });
    expect(online.service.approvals.list({ pendingOnly: true })).toHaveLength(0);

    // The pages' snapshot tells it, so that the user can give it back.
    const snap = (await (await online.req('/api/p/collab')).json()) as { takeovers: unknown[] };
    expect(snap.takeovers).toMatchObject([{ viewId: 'bv_live', reason: 'user_input' }]);

    // browser_takeover_status reports takenOver: true
    const st1 = await online.mcp('s1', 'browser_takeover_status', { viewId: 'bv_live' });
    expect(st1.isError).toBe(false);
    expect(st1.body.takenOver).toBe(true);

    // Reauthorize via Hub HTTP route unlocks the view!
    const reauthHttp = await online.req('/api/p/collab/browser/bv_live/reauthorize', { method: 'POST' });
    expect(reauthHttp.status).toBe(200);
    expect(((await reauthHttp.json()) as { takenOver: boolean }).takenOver).toBe(false);

    // Explicit takeover via Hub HTTP route locks again!
    const takeHttp = await online.req('/api/p/collab/browser/bv_live/takeover', { method: 'POST' });
    expect(takeHttp.status).toBe(200);
    expect(((await takeHttp.json()) as { takenOver: boolean }).takenOver).toBe(true);

    const statusHttp = await online.req('/api/p/collab/browser/bv_live/status');
    expect(statusHttp.status).toBe(200);
    expect(((await statusHttp.json()) as { takenOver: boolean }).takenOver).toBe(true);

    // A browser pane's view, `<machine>|<pane id>`, in a route.
    const paneView = await online.req(`/api/p/collab/browser/${encodeURIComponent('local|bview_1')}/takeover`, { method: 'POST' });
    expect((await paneView.json()) as { viewId: string; takenOver: boolean }).toMatchObject({ viewId: 'local|bview_1', takenOver: true });

    // Viewer-only user is refused mutating takeover/reauthorize routes (403 forbidden).
    const viewOnly = makeCdpTestHub({ access: new Access([{ subject: '*', tag: '*', level: 'view' }]) });
    const deniedTake = await viewOnly.req('/api/p/collab/browser/bv_live/takeover', { method: 'POST' }, { desktop: false });
    expect(deniedTake.status).toBe(403);
    const deniedReauth = await viewOnly.req('/api/p/collab/browser/bv_live/reauthorize', { method: 'POST' }, { desktop: false });
    expect(deniedReauth.status).toBe(403);
  });

  test('end-to-end call chain: agent -> Node relay -> Backend -> hublink DesktopControlChannel -> Desktop (read_browser, browser_act, takeover, disconnect)', async () => {
    // Wire a mock hublink DesktopControlChannel connected to a simulated Desktop handler.
    const respListeners = new Set<(res: DesktopRpcResponse) => void>();
    const eventListeners = new Set<(ev: DesktopRpcEvent) => void>();
    const disconnectListeners = new Set<() => void>();
    let connected = true;
    const desktopSeenRpcs: DesktopRpcRequest[] = [];
    const desktopViews = new Map<string, { url: string; title: string; takenOver: boolean }>([
      ['bv_e2e', { url: 'https://docs.example.com/start?token=dropme&v=1', title: 'Docs Home', takenOver: false }],
    ]);

    let inflightTakeoverTrigger: (() => void) | undefined;

    const hublinkChannel: DesktopControlChannel = {
      get connected() {
        return connected;
      },
      transportKind: 'hublink',
      sendRpc(req) {
        desktopSeenRpcs.push(req);
        queueMicrotask(() => {
          if (req.method === 'browser.list') {
            const views = [...desktopViews.entries()].map(([viewId, v]) => ({ viewId, url: v.url, title: v.title }));
            for (const fn of respListeners) fn({ id: req.id, ok: true, result: { status: 'ok', views } });
            return;
          }
          if (req.method === 'browser.read') {
            const viewId = String(req.params.viewId ?? '');
            const v = desktopViews.get(viewId);
            if (!v) {
              for (const fn of respListeners)
                fn({ id: req.id, ok: true, result: { status: 'unavailable', code: 'not_found', message: 'untracked' } });
              return;
            }
            for (const fn of respListeners) {
              fn({
                id: req.id,
                ok: true,
                result: {
                  status: 'ok',
                  viewId,
                  url: v.url,
                  title: v.title,
                  text: 'Visible Guide\n<input type="password" value="pw-leak"/>\nAuthorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.a.b',
                  headings: ['Visible Guide'],
                  links: [{ text: 'Ref', href: 'https://docs.example.com/ref?api_key=leak&p=1' }],
                  elements: [
                    { tag: 'button', name: 'Run' },
                    { tag: 'input', type: 'password', name: 'Secret' },
                  ],
                },
              });
            }
            return;
          }
          if (req.method === 'browser.act') {
            const viewId = String(req.params.viewId ?? '');
            const action = String(req.params.action ?? '');
            const params = (req.params.params ?? {}) as Record<string, unknown>;
            const v = desktopViews.get(viewId);
            if (!v) {
              for (const fn of respListeners) fn({ id: req.id, ok: true, result: { status: 'error', code: 'not_found', viewId, action } });
              return;
            }
            if (v.takenOver) {
              for (const fn of respListeners)
                fn({ id: req.id, ok: true, result: { status: 'user_takeover', code: 'user_takeover', viewId, action } });
              return;
            }
            if (action === 'wait_for_selector' && params.selector === '#trigger-takeover') {
              inflightTakeoverTrigger = () => {
                v.takenOver = true;
                for (const fn of eventListeners) {
                  fn({ event: 'browser.takeover', data: { kind: 'user_takeover', viewId, reason: 'user_input', at: Date.now() } });
                }
                for (const fn of respListeners) {
                  fn({ id: req.id, ok: true, result: { status: 'user_takeover', code: 'user_takeover', viewId, action } });
                }
              };
              return;
            }
            if (action === 'navigate' && typeof params.url === 'string') {
              v.url = params.url;
            }
            for (const fn of respListeners) {
              fn({ id: req.id, ok: true, result: { status: 'ok', viewId, action, data: { url: v.url, executed: action } } });
            }
            return;
          }
          if (req.method === 'browser.reauthorize') {
            const viewId = String(req.params.viewId ?? '');
            const v = desktopViews.get(viewId);
            if (v) v.takenOver = false;
            for (const fn of respListeners) fn({ id: req.id, ok: true, result: { status: 'ok', viewId, takenOver: false } });
            return;
          }
          if (req.method === 'browser.takeoverStatus') {
            const viewId = String(req.params.viewId ?? '');
            const v = desktopViews.get(viewId);
            for (const fn of respListeners)
              fn({ id: req.id, ok: true, result: { status: 'ok', viewId, takenOver: Boolean(v?.takenOver) } });
            return;
          }
          for (const fn of respListeners) fn({ id: req.id, ok: true, result: {} });
        });
      },
      onRpcResponse(fn) {
        respListeners.add(fn);
        return () => respListeners.delete(fn);
      },
      onEvent(fn) {
        eventListeners.add(fn);
        return () => eventListeners.delete(fn);
      },
      onDisconnect(fn) {
        disconnectListeners.add(fn);
        return () => disconnectListeners.delete(fn);
      },
    };

    const desktopBridge = buildCollabDesktopBrowserBridge(hublinkChannel);
    expect(desktopBridge.isConnected()).toBe(true);
    expect(desktopBridge.transportKind()).toBe('hublink');

    const { service, mcp, relay, nodesReady } = makeCdpTestHub({ browser: desktopBridge, browserCdp: desktopBridge, nodes: true });
    await nodesReady();
    service.setWorkspace('gpu', 'ws_remote', { mcpEnabled: true });
    // The agent runs on node gpu: its calls come over gpu's own connection.
    service.registerSession({
      principal: nodePrincipal('gpu'),
      sessionId: 'agent_gpu',
      nodeId: 'gpu',
      workspaceId: 'ws_remote',
      agentKind: 'claude',
      cwd: '/work',
    });

    // Node-side relay (`agent -> Node -> Backend`): the hub takes the node from its connection.
    const nodeRelay = relay('gpu');
    const wrongNodeRelay = relay('box');

    const callViaNode = async (via: typeof nodeRelay, name: string, args: Record<string, unknown> = {}) => {
      const rpc = (await via.call('agent_gpu', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return { isError: Boolean(rpc.result.isError), body: JSON.parse(rpc.result.content[0]!.text) };
    };

    // Another node trying to use agent_gpu's session is rejected, as is a client over HTTP.
    const spoofed = await callViaNode(wrongNodeRelay, 'list_browser');
    expect(spoofed.isError).toBe(true);
    expect(spoofed.body.error).toBe('session_principal_mismatch');
    const overHttp = await mcp('agent_gpu', 'list_browser');
    expect(overHttp.isError).toBe(true);
    expect(overHttp.body.error).toBe('session_principal_mismatch');
    const whoami = await callViaNode(nodeRelay, 'whoami');
    expect(whoami.isError).toBe(false);
    expect(whoami.body).toMatchObject({ sessionId: 'agent_gpu', nodeId: 'gpu' });

    // 1. list_browser & read_browser end-to-end (defensively sanitized!)
    const listed = await callViaNode(nodeRelay, 'list_browser');
    expect(listed.isError).toBe(false);
    expect(listed.body.views[0].url).toBe('https://docs.example.com/start?v=1');

    const read = await callViaNode(nodeRelay, 'read_browser', { viewId: 'bv_e2e' });
    expect(read.isError).toBe(false);
    expect(read.body.text).toContain('Visible Guide');
    expect(read.body.text).not.toContain('pw-leak');
    expect(read.body.text).not.toContain('eyJhbGci');
    expect(read.body.links[0].href).toBe('https://docs.example.com/ref?p=1');
    expect(read.body.elements).toEqual([{ tag: 'button', name: 'Run' }]);

    // 2. Approved browser_act navigate -> Desktop executes over hublink!
    const navCall = callViaNode(nodeRelay, 'browser_act', {
      viewId: 'bv_e2e',
      action: 'navigate',
      url: 'https://docs.example.com/next',
    });
    await waitFor('nav approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    const navAppr = service.approvals.list({ pendingOnly: true })[0]!;
    service.approvals.resolve(navAppr.id, 'approve', 'desktop');
    const navRes = await navCall;
    expect(navRes.isError).toBe(false);
    expect(navRes.body).toMatchObject({ status: 'ok', viewId: 'bv_e2e', action: 'navigate' });

    // 3. Untracked view refused cleanly by Desktop.
    const untrackedCall = callViaNode(nodeRelay, 'browser_act', { viewId: 'bv_ghost', action: 'snapshot' });
    await waitFor('untracked approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    service.approvals.resolve(service.approvals.list({ pendingOnly: true })[0]!.id, 'approve', 'desktop');
    const untrackedRes = await untrackedCall;
    expect(untrackedRes.isError).toBe(false);
    expect(untrackedRes.body).toMatchObject({ status: 'error', code: 'not_found' });

    // 4. Mid-flight user takeover on Desktop propagates all the way back to the agent on Node!
    const waitCall = callViaNode(nodeRelay, 'browser_act', {
      viewId: 'bv_e2e',
      action: 'wait_for_selector',
      selector: '#trigger-takeover',
    });
    await waitFor('wait_for_selector approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    service.approvals.resolve(service.approvals.list({ pendingOnly: true })[0]!.id, 'approve', 'desktop');
    await waitFor('inflight takeover trigger', () => inflightTakeoverTrigger !== undefined);
    expect(inflightTakeoverTrigger).toBeDefined();
    inflightTakeoverTrigger!();
    const waitRes = await waitCall;
    expect(waitRes.isError).toBe(false);
    expect(waitRes.body).toMatchObject({ status: 'user_takeover', code: 'user_takeover', viewId: 'bv_e2e' });

    // 5. Desktop disconnect -> subsequent calls gracefully report `unavailable`.
    connected = false;
    for (const fn of [...disconnectListeners]) fn();
    expect(desktopBridge.isConnected()).toBe(false);
    const afterDisconnect = await callViaNode(nodeRelay, 'read_browser', { viewId: 'bv_e2e' });
    expect(afterDisconnect.isError).toBe(false);
    expect(afterDisconnect.body).toMatchObject({ status: 'unavailable', code: 'unavailable' });
    expect(desktopSeenRpcs.some((r) => r.method === 'browser.act')).toBe(true);
  });

  test('stdio mux control channel (`serveParent` + `muxChild` + `muxParent`) carries hub<->desktop browser RPC and takeover events', async () => {
    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    const stop = new AbortController();
    let capturedControl: DesktopControlChannel | undefined;
    const replies: FromHub[] = [];

    const child = muxChild(toChild, fromChild, () => {
      if (!stop.signal.aborted) stop.abort();
    });

    const tc = makeCdpTestHub();
    serveParent<Port>(child, {
      start: (_s, control): Composed => {
        capturedControl = control;
        return {
          hub: tc.hub,
          settings: undefined as never,
          identity: undefined as never,
          devices: undefined as never,
          hublink: undefined as never,
          publisher: undefined as never,
          specs: [],
          run: (sig) => new Promise((r) => (sig.aborted ? r() : sig.addEventListener('abort', () => r(), { once: true }))),
        };
      },
      port: (p) => p,
      logger: () => {},
      exit: () => {},
      stop,
    });

    const parent = muxParent(fromChild, toChild);
    parent.onMessage((m) => {
      replies.push(m);
      if (m.t === 'rpc') {
        if (m.req.method === 'browser.list') {
          parent.send({
            t: 'rpc_res',
            res: {
              id: m.req.id,
              ok: true,
              result: { status: 'ok', views: [{ viewId: 'stdio_v1', url: 'https://example.com', title: 'Stdio' }] },
            },
          });
        } else if (m.req.method === 'browser.act') {
          parent.send({
            t: 'rpc_res',
            res: { id: m.req.id, ok: true, result: { status: 'ok', viewId: 'stdio_v1', action: 'snapshot', data: { elements: [] } } },
          });
        }
      }
    });

    parent.send({ t: 'start', start: {} as HubStart });
    await waitFor('captured control channel', () => capturedControl !== undefined);
    expect(capturedControl).toBeDefined();
    expect(capturedControl!.transportKind).toBe('stdio');

    const bridge = buildCollabDesktopBrowserBridge(capturedControl);
    const receivedEvents: BrowserTakeoverEvent[] = [];
    bridge.onTakeoverEvent?.((ev) => receivedEvents.push(ev));

    // The stdio channel serves the desktop app's own windows (and the agents they started) only.
    const listRes = await bridge.listViews({ client: 'desktop', origin: DESKTOP_PRINCIPAL });
    expect(listRes.status).toBe('ok');
    expect(listRes.views[0]!.viewId).toBe('stdio_v1');
    expect(await bridge.listViews({ client: 'desktop', origin: devicePrincipal('dev_other') })).toMatchObject({ status: 'unavailable' });

    const actRes = await bridge.act(
      { viewId: 'stdio_v1', action: 'snapshot', params: {} },
      { client: 'desktop', origin: DESKTOP_PRINCIPAL },
    );
    expect(actRes.status).toBe('ok');

    // Unsolicited takeover event from Desktop parent -> Hub child over stdio mux!
    parent.send({
      t: 'rpc_event',
      event: { event: 'browser.takeover', data: { kind: 'user_takeover', viewId: 'stdio_v1', reason: 'user_input', at: 1234 } },
    });
    await waitFor('takeover event over stdio', () => receivedEvents.length > 0);
    expect(receivedEvents).toEqual([{ kind: 'user_takeover', viewId: 'stdio_v1', reason: 'user_input', at: 1234 }]);

    parent.send({ t: 'stop' });
    parent.close();
  });

  test('standalone remote Hub (desktop: false) serves node-relayed MCP over the node connection and paired remote desktop takeover calls, refusing unauthenticated MCP callers', async () => {
    const respListeners = new Set<(res: DesktopRpcResponse) => void>();
    const eventListeners = new Set<(ev: DesktopRpcEvent) => void>();
    const disconnectListeners = new Set<() => void>();
    let connected = true;
    const views = new Map<string, { url: string; title: string; takenOver: boolean }>([
      ['bv_remote', { url: 'https://docs.example.com/remote', title: 'Remote Docs', takenOver: false }],
    ]);

    const makeChannel = (): DesktopControlChannel => ({
      get connected() {
        return connected;
      },
      transportKind: 'hublink',
      sendRpc(req) {
        queueMicrotask(() => {
          const viewId = String(req.params.viewId ?? '');
          const v = views.get(viewId);
          if (req.method === 'browser.list') {
            for (const fn of respListeners) {
              fn({
                id: req.id,
                ok: true,
                result: {
                  status: 'ok',
                  views: [...views.entries()].map(([id, item]) => ({ viewId: id, url: item.url, title: item.title })),
                },
              });
            }
            return;
          }
          if (req.method === 'browser.read') {
            for (const fn of respListeners) {
              fn({
                id: req.id,
                ok: true,
                result: v
                  ? {
                      status: 'ok',
                      viewId,
                      url: v.url,
                      title: v.title,
                      text: 'Remote guide content',
                      headings: ['Remote Docs'],
                      links: [],
                      elements: [],
                    }
                  : { status: 'unavailable', code: 'not_found' },
              });
            }
            return;
          }
          if (req.method === 'browser.act') {
            const action = String(req.params.action ?? '');
            for (const fn of respListeners) {
              fn({
                id: req.id,
                ok: true,
                result: v
                  ? v.takenOver
                    ? { status: 'user_takeover', code: 'user_takeover', viewId, action }
                    : { status: 'ok', viewId, action, data: { url: v.url, ok: true } }
                  : { status: 'error', code: 'not_found', viewId, action },
              });
            }
            return;
          }
          if (req.method === 'browser.takeover') {
            if (v) v.takenOver = true;
            for (const fn of respListeners)
              fn({ id: req.id, ok: true, result: { status: 'ok', viewId, takenOver: true, reason: 'explicit' } });
            return;
          }
          if (req.method === 'browser.reauthorize') {
            if (v) v.takenOver = false;
            for (const fn of respListeners) fn({ id: req.id, ok: true, result: { status: 'ok', viewId, takenOver: false } });
            return;
          }
          if (req.method === 'browser.takeoverStatus') {
            for (const fn of respListeners)
              fn({ id: req.id, ok: true, result: { status: 'ok', viewId, takenOver: Boolean(v?.takenOver) } });
            return;
          }
          for (const fn of respListeners) fn({ id: req.id, ok: true, result: {} });
        });
      },
      onRpcResponse(fn) {
        respListeners.add(fn);
        return () => respListeners.delete(fn);
      },
      onEvent(fn) {
        eventListeners.add(fn);
        return () => eventListeners.delete(fn);
      },
      onDisconnect(fn) {
        disconnectListeners.add(fn);
        return () => disconnectListeners.delete(fn);
      },
    });

    const bridge = buildCollabDesktopBrowserBridge(makeChannel());
    const { service, req, mcp, relay, nodesReady } = makeCdpTestHub({ browser: bridge, browserCdp: bridge, nodes: true });
    await nodesReady();
    service.setWorkspace('gpu', 'ws_r', { mcpEnabled: true });
    service.registerSession({
      principal: nodePrincipal('gpu'),
      sessionId: 'agent_r',
      nodeId: 'gpu',
      workspaceId: 'ws_r',
      agentKind: 'claude',
      cwd: '/work',
    });

    // 1. Node-relayed MCP calls on a standalone remote Hub (over the node's own connection) reach the desktop over hublink!
    const remoteNodeRelay = relay('gpu');

    const callRemote = async (name: string, args: Record<string, unknown> = {}) => {
      const rpc = (await remoteNodeRelay.call('agent_r', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return { isError: Boolean(rpc.result.isError), body: JSON.parse(rpc.result.content[0]!.text) };
    };

    const listed = await callRemote('list_browser');
    expect(listed.isError).toBe(false);
    expect(listed.body.status).toBe('ok');
    expect(listed.body.views[0].viewId).toBe('bv_remote');

    const read = await callRemote('read_browser', { viewId: 'bv_remote' });
    expect(read.isError).toBe(false);
    expect(read.body).toMatchObject({ status: 'ok', viewId: 'bv_remote', text: 'Remote guide content' });

    const actPromise = callRemote('browser_act', { viewId: 'bv_remote', action: 'snapshot' });
    await waitFor('remote browser_act approval', () => service.approvals.list({ pendingOnly: true }).length === 1);
    service.approvals.resolve(service.approvals.list({ pendingOnly: true })[0]!.id, 'approve', 'paired-desktop');
    const actRes = await actPromise;
    expect(actRes.isError).toBe(false);
    expect(actRes.body).toMatchObject({ status: 'ok', viewId: 'bv_remote', action: 'snapshot' });

    // 2. Paired remote Desktop session (`desktop: false`, `deviceId`, `deviceClass: 'desktop'`) reaches takeover routes!
    const pairedPeer = { desktop: false, deviceId: 'dev_desktop_1', deviceClass: 'desktop' as const };
    const stOk = await req('/api/p/collab/browser/bv_remote/status', {}, pairedPeer);
    expect(stOk.status).toBe(200);
    expect(await stOk.json()).toMatchObject({ status: 'ok', viewId: 'bv_remote', takenOver: false });

    const takeOk = await req('/api/p/collab/browser/bv_remote/takeover', { method: 'POST' }, pairedPeer);
    expect(takeOk.status).toBe(200);
    expect(await takeOk.json()).toMatchObject({ status: 'ok', viewId: 'bv_remote', takenOver: true });

    const reauthOk = await req('/api/p/collab/browser/bv_remote/reauthorize', { method: 'POST' }, pairedPeer);
    expect(reauthOk.status).toBe(200);
    expect(await reauthOk.json()).toMatchObject({ status: 'ok', viewId: 'bv_remote', takenOver: false });

    // 3. A caller of no authenticated identity (`desktop: false`, no `deviceId`) is refused MCP, a node's header or not;
    // a plain WebUI browser still gets `unsupported` from the takeover routes even when hublink is online!
    const webList = await mcp('agent_r', 'list_browser', {}, { desktop: false });
    expect(webList.status).toBe(401);
    expect((webList.raw as unknown as { error: string }).error).toBe('unauthenticated');
    const forged = await mcp('agent_r', 'read_browser', { viewId: 'bv_remote' }, { desktop: false, nodeHeader: 'gpu' });
    expect(forged.status).toBe(403);
    expect((forged.raw as unknown as { error: string }).error).toBe('node_identity_refused');

    const webStatus = await req('/api/p/collab/browser/bv_remote/status', {}, { desktop: false });
    expect(await webStatus.json()).toMatchObject({ status: 'unsupported', code: 'unsupported' });

    // 4. When hublink Desktop disconnects: Node-relayed & paired remote desktop receive `unavailable`, while plain WebUI stays `unsupported`!
    connected = false;
    for (const fn of [...disconnectListeners]) fn();

    const offlineNodeRead = await callRemote('read_browser', { viewId: 'bv_remote' });
    expect(offlineNodeRead.body).toMatchObject({ status: 'unavailable', code: 'unavailable' });

    const offlinePairedStatus = await req('/api/p/collab/browser/bv_remote/status', {}, pairedPeer);
    expect(await offlinePairedStatus.json()).toMatchObject({ status: 'unavailable', code: 'unavailable' });

    const offlineWebStatus = await req('/api/p/collab/browser/bv_remote/status', {}, { desktop: false });
    expect(await offlineWebStatus.json()).toMatchObject({ status: 'unsupported', code: 'unsupported' });
  });

  test('POST /browser/:viewId/reauthorize preserves active takeover lockout when Desktop is offline or caller is plain WebUI', async () => {
    const respListeners = new Set<(res: DesktopRpcResponse) => void>();
    const eventListeners = new Set<(ev: DesktopRpcEvent) => void>();
    const disconnectListeners = new Set<() => void>();
    let connected = true;
    let desktopTakenOver = false;

    const makeChannel = (): DesktopControlChannel => ({
      get connected() {
        return connected;
      },
      transportKind: 'hublink',
      sendRpc(req) {
        queueMicrotask(() => {
          const viewId = String(req.params.viewId ?? '');
          if (req.method === 'browser.takeover') {
            desktopTakenOver = true;
            for (const fn of respListeners)
              fn({ id: req.id, ok: true, result: { status: 'ok', viewId, takenOver: true, reason: 'explicit' } });
            return;
          }
          if (req.method === 'browser.reauthorize') {
            desktopTakenOver = false;
            for (const fn of respListeners) fn({ id: req.id, ok: true, result: { status: 'ok', viewId, takenOver: false } });
            return;
          }
          if (req.method === 'browser.takeoverStatus') {
            for (const fn of respListeners) fn({ id: req.id, ok: true, result: { status: 'ok', viewId, takenOver: desktopTakenOver } });
            return;
          }
          for (const fn of respListeners)
            fn({ id: req.id, ok: true, result: { status: 'ok', viewId, action: String(req.params.action ?? '') } });
        });
      },
      onRpcResponse(fn) {
        respListeners.add(fn);
        return () => respListeners.delete(fn);
      },
      onEvent(fn) {
        eventListeners.add(fn);
        return () => eventListeners.delete(fn);
      },
      onDisconnect(fn) {
        disconnectListeners.add(fn);
        return () => disconnectListeners.delete(fn);
      },
    });

    const bridge = buildCollabDesktopBrowserBridge(makeChannel());
    const { service, req, mcp } = makeCdpTestHub({ browser: bridge, browserCdp: bridge });
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's_lock',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });

    // Lock the view via explicit takeover.
    const takeRes = await req('/api/p/collab/browser/bv_lock/takeover', { method: 'POST' }, { desktop: true });
    expect(await takeRes.json()).toMatchObject({ status: 'ok', viewId: 'bv_lock', takenOver: true });

    // 1. Plain WebUI `/reauthorize` returns `unsupported` and MUST NOT clear the backend takeover lock!
    const webReauth = await req('/api/p/collab/browser/bv_lock/reauthorize', { method: 'POST' }, { desktop: false });
    expect(webReauth.status).toBe(200);
    expect(await webReauth.json()).toMatchObject({ status: 'unsupported', code: 'unsupported', viewId: 'bv_lock', takenOver: true });

    const stillLocked1 = await mcp('s_lock', 'browser_act', { viewId: 'bv_lock', action: 'snapshot' }, { desktop: true });
    expect(stillLocked1.body).toMatchObject({ status: 'user_takeover', code: 'user_takeover' });

    // 2. Disconnect Desktop -> `/reauthorize` from desktop returns `unavailable` and MUST NOT clear the backend takeover lock!
    connected = false;
    for (const fn of [...disconnectListeners]) fn();

    const offlineReauth = await req('/api/p/collab/browser/bv_lock/reauthorize', { method: 'POST' }, { desktop: true });
    expect(offlineReauth.status).toBe(200);
    expect(await offlineReauth.json()).toMatchObject({ status: 'unavailable', code: 'unavailable', viewId: 'bv_lock', takenOver: true });

    const offlineStatus = await req('/api/p/collab/browser/bv_lock/status', {}, { desktop: true });
    expect(await offlineStatus.json()).toMatchObject({ status: 'unavailable', viewId: 'bv_lock', takenOver: true });

    const stillLocked2 = await mcp('s_lock', 'browser_act', { viewId: 'bv_lock', action: 'snapshot' }, { desktop: true });
    expect(stillLocked2.body).toMatchObject({ status: 'user_takeover', code: 'user_takeover' });

    // 3. Reconnect Desktop -> `/reauthorize` succeeds (`status: 'ok'`) and clears the lock!
    connected = true;
    bridge.attachTransport(makeChannel());
    const okReauth = await req(
      '/api/p/collab/browser/bv_lock/reauthorize',
      { method: 'POST' },
      { desktop: false, deviceId: 'dev_desktop_1', deviceClass: 'desktop' },
    );
    expect(okReauth.status).toBe(200);
    expect(await okReauth.json()).toMatchObject({ status: 'ok', viewId: 'bv_lock', takenOver: false });
    expect(desktopTakenOver).toBe(false);
  });

  test("a published built-in hub's own browser serves its windows and the agents they started, never another user's paired device", async () => {
    // The built-in hub's stdio channel: its owner's logged-in browser.
    const seen: DesktopRpcRequest[] = [];
    const respListeners = new Set<(res: DesktopRpcResponse) => void>();
    const stdio: DesktopControlChannel = {
      connected: true,
      transportKind: 'stdio',
      sendRpc(req) {
        seen.push(req);
        const viewId = String(req.params.viewId ?? '');
        const result =
          req.method === 'browser.list'
            ? { status: 'ok', views: [{ viewId: 'bv_owner', url: 'https://mail.example.com/', title: 'Inbox' }] }
            : req.method === 'browser.read'
              ? { status: 'ok', viewId, url: 'https://mail.example.com/', title: 'Inbox', text: 'owner mail' }
              : { status: 'ok', viewId, action: String(req.params.action ?? '') };
        queueMicrotask(() => {
          for (const fn of respListeners) fn({ id: req.id, ok: true, result });
        });
      },
      onRpcResponse(fn) {
        respListeners.add(fn);
        return () => respListeners.delete(fn);
      },
      onEvent: () => () => {},
      onDisconnect: () => () => {},
    };
    const bridge = buildCollabDesktopBrowserBridge(stdio);
    const { service, req, mcp, relay, nodesReady } = makeCdpTestHub({ browser: bridge, browserCdp: bridge, nodes: true });
    await nodesReady();
    service.setWorkspace('gpu', 'ws1', { mcpEnabled: true });
    // Bob's paired desktop app (another user than the hub's owner).
    const bob = { desktop: false, user: 'bob', deviceId: 'dev_bob', deviceClass: 'desktop' as const };
    service.registerSession({
      principal: devicePrincipal('dev_bob'),
      sessionId: 's_bob',
      nodeId: 'gpu',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/w',
    });
    service.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's_owner',
      nodeId: 'gpu',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/w',
    });

    // Bob's own calls, over HTTP from his device.
    expect((await mcp('s_bob', 'list_browser', {}, bob)).body).toMatchObject({ status: 'unavailable', views: [] });
    expect((await mcp('s_bob', 'read_browser', { viewId: 'bv_owner' }, bob)).body).toMatchObject({ status: 'unavailable' });
    expect((await mcp('s_bob', 'browser_act', { viewId: 'bv_owner', action: 'snapshot' }, bob)).body).toMatchObject({
      status: 'unavailable',
    });
    expect(service.approvals.list({ pendingOnly: true })).toEqual([]);

    // An agent Bob started on node gpu, its calls relayed by the node.
    const started = await mcp('s_bob', 'start_agent', { agentKind: 'claude' }, bob);
    expect(started.isError).toBe(false);
    const viaNode = async (sessionId: string, name: string, args: Record<string, unknown> = {}) => {
      const rpc = (await relay('gpu').call(sessionId, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return JSON.parse(rpc.result.content[0]!.text) as Record<string, unknown>;
    };
    const bobAgent = started.body.sessionId as string;
    expect(await viaNode(bobAgent, 'list_browser')).toMatchObject({ status: 'unavailable', views: [] });
    expect(await viaNode(bobAgent, 'read_browser', { viewId: 'bv_owner' })).toMatchObject({ status: 'unavailable' });
    expect(await viaNode(bobAgent, 'browser_act', { viewId: 'bv_owner', action: 'snapshot' })).toMatchObject({ status: 'unavailable' });
    // Takeover routes from Bob's device do not reach the owner's browser either.
    expect(await (await req('/api/p/collab/browser/bv_owner/reauthorize', { method: 'POST' }, bob)).json()).toMatchObject({
      status: 'unavailable',
    });
    expect(seen).toEqual([]);

    // The owner's windows, and an agent they started on gpu, reach it.
    expect((await mcp('s_owner', 'read_browser', { viewId: 'bv_owner' })).body).toMatchObject({ status: 'ok', text: 'owner mail' });
    const ownerStarted = await mcp('s_owner', 'start_agent', { agentKind: 'claude' });
    const ownerAgent = ownerStarted.body.sessionId as string;
    expect(await viaNode(ownerAgent, 'list_browser')).toMatchObject({ status: 'ok', views: [{ viewId: 'bv_owner' }] });

    // A browser_act of the owner's agent: Bob may not decide it, the owner's windows do.
    const acting = viaNode(ownerAgent, 'browser_act', { viewId: 'bv_owner', action: 'snapshot' });
    await waitFor('owner agent approval', () => service.approvals.list({ pendingOnly: true }).length > 0);
    const pending = service.approvals.list({ pendingOnly: true })[0]!;
    const decide = (decision: string, peer: Parameters<typeof req>[2]) =>
      req(`/api/p/collab/approvals/${pending.id}`, { method: 'POST', body: JSON.stringify({ decision }) }, peer);
    expect((await decide('approve', bob)).status).toBe(403);
    expect((await decide('deny', bob)).status).toBe(403);
    expect(service.approvals.get(pending.id)?.status).toBe('pending');
    expect((await decide('approve', { desktop: true })).status).toBe(200);
    expect(await acting).toMatchObject({ status: 'ok', viewId: 'bv_owner', action: 'snapshot' });
    expect(seen.map((r) => r.method)).toEqual(['browser.read', 'browser.list', 'browser.act']);
  });
});
