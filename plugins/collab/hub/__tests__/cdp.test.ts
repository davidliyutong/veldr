import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { channelPair } from '../../../../backend/kernel/channel.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { SLUG } from '../../../../backend/shared/lib/brand.ts';
import { buildCollabDesktopBrowserBridge } from '../bridges.ts';
import type { Port } from '../../../../backend/shared/proto/hublink/bridge.ts';
import type { DesktopControlMessage, DesktopRpcRequest, HubStart } from '../../../../backend/hosts/desktop/control.ts';
import { muxChild, muxParent } from '../../../../backend/hosts/desktop/mux.ts';
import { serveParent } from '../../../../backend/hosts/desktop/serve.ts';
import {
  DESKTOP_PRINCIPAL,
  devicePrincipal,
  nodePrincipal,
  type BrowserCdpActionRequest,
  type BrowserTakeoverEvent,
} from '../../shared/types.ts';
import { defaultBrowserCdpBridge } from '../browser.ts';
import { cleanAfterEach, collabHub, pairedPeer, phone, registerLocal, relayNodes, type Who } from './collabFixture.ts';

const cleanups = cleanAfterEach();
const desktop = { desktop: true };
const paired = pairedPeer('owner', 'dev_desktop');
const hubId = 'hub_cdp';

async function testHub(options: Parameters<typeof collabHub>[1] = {}, machines?: Parameters<typeof collabHub>[2]) {
  const h = await collabHub(cleanups, { hubId, pollIntervalMs: 10, ...options }, machines);
  const pending = () => h.service.approvals.list({ pendingOnly: true });
  async function approval() {
    await waitFor('one browser approval', () => pending().length === 1);
    return pending()[0]!;
  }
  async function decide(id: string, decision: 'approve' | 'deny', peer: Who = desktop) {
    return (await h.json('POST', `/api/p/collab/approvals/${id}`, peer, { decision })).status;
  }
  async function control(viewId: string, action: 'status' | 'takeover' | 'reauthorize', peer: Who = desktop) {
    const method = action === 'status' ? 'GET' : 'POST';
    const res = await h.req(`/api/p/collab/browser/${encodeURIComponent(viewId)}/${action}`, { method }, peer);
    expect(res.status).toBe(200);
    return res.json();
  }
  return { ...h, pending, approval, decide, control };
}

async function localHub() {
  const calls: BrowserCdpActionRequest[] = [];
  const h = await testHub({
    browserCdp: {
      ...defaultBrowserCdpBridge(),
      async act(req) {
        calls.push(req);
        return { status: 'ok', viewId: req.viewId, action: req.action };
      },
    },
  });
  return { ...h, calls };
}

function approvedId(service: Awaited<ReturnType<typeof testHub>>['service'], agentSessionId: string, objectId: string, action: string) {
  const { record } = service.approvals.request({
    workspace: { hubId, nodeId: 'local', workspaceId: 'ws1' },
    agentSessionId,
    objectId,
    objectKind: 'browser',
    action: `browser_act:${action}`,
    reason: 'browser_automation',
    timeoutMs: 10_000,
  });
  service.approvals.resolve(record.id, 'approve', 'desktop');
  return record.id;
}

async function nodeHub(bridge: ReturnType<typeof buildCollabDesktopBrowserBridge>) {
  const nodes = relayNodes();
  let nextId = 0;
  const h = await testHub(
    {
      browser: bridge,
      browserCdp: bridge,
      chats: {
        async startAgent() {
          return { sessionId: 'spawned_' + ++nextId };
        },
        async stopAgent() {},
        async deleteAgent() {},
        async promptAgent() {},
        agentState: () => undefined,
      },
    },
    nodes.machines,
  );
  await nodes.start(cleanups);
  return { ...h, relayed: nodes.relayed };
}

describe('browser automation approvals', () => {
  test('binds approval to one use by the same agent on the same view and action', async () => {
    const h = await localHub();
    h.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    registerLocal(h.service, 'sess_a');
    registerLocal(h.service, 'sess_b', 'codex');

    const click = { viewId: 'bv_1', action: 'click', selector: '#submit' };
    const waiting = h.mcp('sess_a', 'browser_act', click);
    const pending = await h.approval();
    expect(pending).toMatchObject({
      agentSessionId: 'sess_a',
      objectId: click.viewId,
      objectKind: 'browser',
      action: 'browser_act:click',
      reason: 'browser_automation',
    });
    expect(await h.decide(pending.id, 'approve')).toBe(200);
    expect(await waiting).toMatchObject({ isError: false, body: { status: 'ok', viewId: click.viewId, action: click.action } });
    expect(await h.mcp('sess_a', 'browser_act', { ...click, approvalId: pending.id })).toMatchObject({
      isError: true,
      body: { error: 'approval_already_used' },
    });

    // A mismatch cannot spend the grant. The subsequent exact match still works.
    const approvalId = approvedId(h.service, 'sess_a', click.viewId, click.action);
    for (const [session, params] of [
      ['sess_b', click],
      ['sess_a', { ...click, viewId: 'bv_2' }],
      ['sess_a', { viewId: click.viewId, action: 'type', text: 'hello' }],
    ] as const) {
      expect(await h.mcp(session, 'browser_act', { ...params, approvalId })).toMatchObject({
        isError: true,
        body: { error: 'approval_mismatch' },
      });
    }
    expect(h.calls).toHaveLength(1);
    expect(await h.mcp('sess_a', 'browser_act', { ...click, approvalId })).toMatchObject({ isError: false, body: { status: 'ok' } });

    const denied = h.mcp('sess_a', 'browser_act', { viewId: click.viewId, action: 'screenshot' });
    expect(await h.decide((await h.approval()).id, 'deny')).toBe(200);
    expect(await denied).toMatchObject({ isError: true, body: { error: 'approval_denied' } });
    expect(h.calls.map((r) => r.action)).toEqual(['click', 'click']);
  });

  test('checks workspace, URL and object before prompting and cancels pending actions on disable', async () => {
    const h = await localHub();
    registerLocal(h.service, 's1');
    const snapshot = { viewId: 'bv_1', action: 'snapshot' };
    for (const name of ['browser_act', 'browser_takeover_status']) {
      expect(await h.mcp('s1', name, snapshot)).toMatchObject({ isError: true, body: { error: 'collab_mcp_disabled' } });
    }

    h.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    for (const badUrl of [
      `https://${SLUG}.localhost/api/backend/settings`,
      `https://local.code.local.${SLUG}.localhost/`,
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pass@example.com/',
    ]) {
      expect(await h.mcp('s1', 'browser_act', { viewId: snapshot.viewId, action: 'navigate', url: badUrl })).toMatchObject({
        isError: true,
        body: { error: 'invalid_url' },
      });
    }
    h.service.store.bindObject({ objectId: 'term_1', objectKind: 'terminal', nodeId: 'local', workspaceId: 'ws1', owner: 'user' });
    expect(await h.mcp('s1', 'browser_act', { ...snapshot, viewId: 'term_1' })).toMatchObject({
      isError: true,
      body: { error: 'invalid_view' },
    });
    expect(h.pending()).toEqual([]);

    const inflight = h.mcp('s1', 'browser_act', snapshot);
    await h.approval();
    h.service.setWorkspace('local', 'ws1', { mcpEnabled: false });
    expect(await inflight).toMatchObject({ isError: true, body: { error: 'approval_cancelled' } });
    expect(h.pending()).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  test('the default bridge distinguishes an offline desktop from an unsupported phone', async () => {
    const h = await testHub();
    h.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    registerLocal(h.service, 's1');
    registerLocal(h.service, 's_phone', 'claude', devicePrincipal(phone.deviceId));
    const snapshot = { viewId: 'bv_off', action: 'snapshot' };
    for (const [session, peer, status] of [
      ['s1', desktop, 'unavailable'],
      ['s_phone', phone, 'unsupported'],
    ] as const) {
      const approvalId = approvedId(h.service, session, snapshot.viewId, snapshot.action);
      expect(await h.mcp(session, 'browser_act', { ...snapshot, approvalId }, peer)).toMatchObject({
        isError: false,
        body: { ...snapshot, status, code: status },
      });
    }
  });
});

// Use the real paired channel for replies, revocation and disconnects. The
// desktop supplies only page data and the timing of the user's input.
function pairedDesktop() {
  const bridge = buildCollabDesktopBrowserBridge();
  const calls: DesktopRpcRequest[] = [];
  const locked = new Set<string>();
  const view = { viewId: 'bv_live', url: 'https://docs.example.com/start?token=dropme&v=1', title: 'Docs Home' };

  function answer({ method, params }: DesktopRpcRequest) {
    const viewId = String(params.viewId);
    const action = params.action;
    switch (method) {
      case 'browser.list':
        return { status: 'ok', views: [view] };
      case 'browser.read':
        return {
          status: 'ok',
          ...view,
          text: 'Visible Guide\n<input type="password" value="pw-leak"/>\nAuthorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.a.b',
          headings: ['Visible Guide'],
          links: [{ text: 'Ref', href: 'https://docs.example.com/ref?api_key=leak&p=1' }],
          elements: [
            { tag: 'button', name: 'Run' },
            { tag: 'input', type: 'password', name: 'Secret' },
          ],
        };
      case 'browser.act':
        if (viewId !== view.viewId) return { status: 'error', code: 'not_found', viewId, action };
        if (action === 'wait_for_selector') return;
        return { status: 'ok', viewId, action };
      case 'browser.takeover':
        locked.add(viewId);
        return { status: 'ok', viewId, takenOver: true, reason: 'explicit' };
      case 'browser.reauthorize':
        locked.delete(viewId);
        return { status: 'ok', viewId, takenOver: false };
      case 'browser.takeoverStatus':
        return { status: 'ok', viewId, takenOver: locked.has(viewId) };
    }
  }

  function connect() {
    const { a, b } = channelPair();
    a.adopt((channel) => bridge.adoptChannel(channel, paired));
    b.adopt(() => ({
      message(data) {
        const msg = JSON.parse(String(data)) as DesktopControlMessage;
        if (msg.t !== 'rpc') return;
        calls.push(msg.req);
        const result = answer(msg.req);
        if (result) b.send(JSON.stringify({ t: 'rpc_res', res: { id: msg.req.id, ok: true, result } }));
      },
    }));
    return b;
  }

  let channel = connect();
  cleanups.push(() => channel.close());
  return {
    bridge,
    calls,
    viewId: view.viewId,
    locked,
    takeover() {
      locked.add(view.viewId);
      const data = { kind: 'user_takeover', viewId: view.viewId, reason: 'user_input', at: Date.now() };
      channel.send(JSON.stringify({ t: 'rpc_event', event: { event: 'browser.takeover', data } }));
    },
    async disconnect() {
      channel.close();
      await waitFor('desktop disconnect', () => !bridge.isConnected());
    },
    reconnect() {
      channel = connect();
    },
  };
}

describe('paired desktop browser control', () => {
  test('takeover cancels approval and only a connected desktop can give the view back', async () => {
    const app = pairedDesktop();
    const { viewId } = app;
    const h = await testHub({ browserCdp: app.bridge });
    h.service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    registerLocal(h.service, 's1');
    const snapshot = () => h.mcp('s1', 'browser_act', { viewId, action: 'snapshot' });
    const blocked = { isError: false, body: { status: 'user_takeover', code: 'user_takeover', viewId } };

    const waiting = h.mcp('s1', 'browser_act', { viewId, action: 'click', x: 10, y: 20 });
    await h.approval();
    app.takeover();
    expect(await waiting).toMatchObject({ ...blocked, body: { ...blocked.body, action: 'click' } });
    expect(await snapshot()).toMatchObject(blocked);
    expect(h.pending()).toEqual([]);
    expect(app.calls).toEqual([]);
    expect(await (await h.req('/api/p/collab')).json()).toMatchObject({ takeovers: [{ viewId, reason: 'user_input' }] });
    expect(await h.mcp('s1', 'browser_takeover_status', { viewId })).toMatchObject({ isError: false, body: { takenOver: true } });
    expect(await h.control(viewId, 'reauthorize')).toMatchObject({ status: 'ok', viewId, takenOver: false });

    expect(await h.control(viewId, 'takeover')).toMatchObject({ status: 'ok', viewId, takenOver: true });
    expect(await h.control(viewId, 'status')).toMatchObject({ status: 'ok', viewId, takenOver: true });
    expect(await h.control('local|bview_1', 'takeover')).toMatchObject({ viewId: 'local|bview_1', takenOver: true });
    expect(await h.control(viewId, 'reauthorize', phone)).toMatchObject({
      status: 'unsupported',
      code: 'unsupported',
      viewId,
      takenOver: true,
    });
    expect(await snapshot()).toMatchObject(blocked);

    await app.disconnect();
    for (const action of ['reauthorize', 'status'] as const) {
      expect(await h.control(viewId, action)).toMatchObject({ status: 'unavailable', code: 'unavailable', viewId, takenOver: true });
    }
    expect(await snapshot()).toMatchObject(blocked);

    app.reconnect();
    expect(await h.control(viewId, 'reauthorize', paired)).toMatchObject({ status: 'ok', viewId, takenOver: false });
    expect(app.locked.has(viewId)).toBe(false);
  });

  test('a node reads sanitized content, acts with approval and loses control on user input', async () => {
    const app = pairedDesktop();
    const { bridge, viewId } = app;
    expect(bridge.transportKind()).toBe('hublink');
    const h = await nodeHub(bridge);
    h.service.setWorkspace('gpu', 'ws_remote', { mcpEnabled: true });
    h.service.registerSession({
      principal: nodePrincipal('gpu'),
      sessionId: 'agent_gpu',
      nodeId: 'gpu',
      workspaceId: 'ws_remote',
      agentKind: 'claude',
      cwd: '/work',
    });
    const call = (name: string, args?: Record<string, unknown>) => h.relayed('gpu', 'agent_gpu', name, args);
    async function act(args: Record<string, unknown>) {
      const result = call('browser_act', { viewId, ...args });
      expect(await h.decide((await h.approval()).id, 'approve', paired)).toBe(200);
      return result;
    }

    const listed = await call('list_browser');
    expect(listed).toMatchObject({
      isError: false,
      body: { status: 'ok', views: [{ viewId, url: 'https://docs.example.com/start?v=1' }] },
    });
    const read = await call('read_browser', { viewId });
    expect(read).toMatchObject({ isError: false, body: { status: 'ok', viewId } });
    expect(read.body.text).toContain('Visible Guide');
    expect(read.body.text).not.toContain('pw-leak');
    expect(read.body.text).not.toContain('eyJhbGci');
    expect(read.body.links[0].href).toBe('https://docs.example.com/ref?p=1');
    expect(read.body.elements).toEqual([{ tag: 'button', name: 'Run' }]);

    const url = 'https://docs.example.com/next';
    expect(await act({ action: 'navigate', url })).toMatchObject({ isError: false, body: { status: 'ok', viewId, action: 'navigate' } });
    expect(app.calls.at(-1)).toMatchObject({ method: 'browser.act', params: { viewId, action: 'navigate', params: { url } } });
    expect(await act({ viewId: 'bv_ghost', action: 'snapshot' })).toMatchObject({
      isError: false,
      body: { status: 'error', code: 'not_found' },
    });

    expect(await h.control(viewId, 'status', paired)).toMatchObject({ status: 'ok', viewId, takenOver: false });
    expect(await h.control(viewId, 'takeover', paired)).toMatchObject({ status: 'ok', viewId, takenOver: true });
    expect(await h.control(viewId, 'reauthorize', paired)).toMatchObject({ status: 'ok', viewId, takenOver: false });
    expect(await act({ action: 'snapshot' })).toMatchObject({ isError: false, body: { status: 'ok', viewId, action: 'snapshot' } });
    const unsupported = { status: 'unsupported', code: 'unsupported' };
    expect(await h.control(viewId, 'status', phone)).toMatchObject(unsupported);

    // No act reply: takeover itself has to interrupt the in-flight operation.
    const waiting = act({ action: 'wait_for_selector', selector: '#trigger-takeover' });
    const inFlight = () => app.calls.find((req) => req.params.action === 'wait_for_selector');
    await waitFor('desktop executing wait_for_selector', () => Boolean(inFlight()));
    app.takeover();
    expect(await waiting).toMatchObject({ isError: false, body: { status: 'user_takeover', code: 'user_takeover', viewId } });
    expect(app.calls.at(-1)).toMatchObject({ method: 'browser.cancel', params: { requestId: inFlight()!.id } });

    await app.disconnect();
    const offline = { status: 'unavailable', code: 'unavailable' };
    expect(await call('read_browser', { viewId })).toMatchObject({ isError: false, body: offline });
    expect(await h.control(viewId, 'status', paired)).toMatchObject(offline);
    expect(await h.control(viewId, 'status', phone)).toMatchObject(unsupported);
  });
});

test("the built-in hub's stdio browser serves only its own windows and their agents", async () => {
  const bridge = buildCollabDesktopBrowserBridge();
  const h = await nodeHub(bridge);
  const { service, mcp, relayed } = h;
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const stop = new AbortController();
  const child = muxChild(toChild, fromChild, () => stop.abort());
  serveParent<Port>(child, {
    start(_start, control) {
      bridge.attachTransport(control!);
      return {
        hub: h.hub,
        settings: h.settings,
        specs: [],
        identity: undefined as never,
        devices: undefined as never,
        hublink: undefined as never,
        publisher: undefined as never,
        run: (signal) =>
          new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      };
    },
    port: (port) => port,
    logger: () => {},
    exit: () => {},
    stop,
  });
  const parent = muxParent(fromChild, toChild);
  cleanups.push(() => {
    parent.send({ t: 'stop' });
    parent.close();
  });

  const seen: string[] = [];
  const view = { viewId: 'bv_owner', url: 'https://mail.example.com/', title: 'Inbox' };
  parent.onMessage((message) => {
    if (message.t !== 'rpc') return;
    const { id, method, params } = message.req;
    seen.push(method);
    const result =
      method === 'browser.list'
        ? { status: 'ok', views: [view] }
        : method === 'browser.read'
          ? { status: 'ok', ...view, text: 'owner mail' }
          : { status: 'ok', viewId: params.viewId, action: params.action };
    parent.send({ t: 'rpc_res', res: { id, ok: true, result } });
  });
  parent.send({ t: 'start', start: {} as HubStart });
  await waitFor('stdio browser channel', () => bridge.transportKind() === 'stdio');

  const bob = pairedPeer('bob', 'dev_bob');
  const agent = { nodeId: 'gpu', agentKind: 'claude', cwd: '/w' };
  service.setWorkspace('gpu', 'ws1', { mcpEnabled: true });
  service.setWorkspace('gpu', 'ws_bob', { mcpEnabled: true, ownerUser: bob.user });
  service.registerSession({ ...agent, principal: DESKTOP_PRINCIPAL, sessionId: 's_owner', workspaceId: 'ws1' });
  service.registerSession({
    ...agent,
    principal: devicePrincipal(bob.deviceId),
    sessionId: 's_bob',
    workspaceId: 'ws_bob',
    ownerUser: bob.user,
  });

  const { viewId } = view;
  const snapshot = { viewId, action: 'snapshot' };
  const start = async (sessionId: string, peer: Who) => {
    const result = await mcp(sessionId, 'start_agent', { agentKind: 'claude' }, peer);
    expect(result.isError).toBe(false);
    return (name: string, args?: Record<string, unknown>) => relayed('gpu', result.body.sessionId, name, args);
  };
  const bobAgent = await start('s_bob', bob);
  const bobDevice = (name: string, args?: Record<string, unknown>) => mcp('s_bob', name, args, bob);
  for (const call of [bobDevice, bobAgent]) {
    expect((await call('list_browser')).body).toMatchObject({ status: 'unavailable', views: [] });
    expect((await call('read_browser', { viewId })).body).toMatchObject({ status: 'unavailable' });
    expect((await call('browser_act', snapshot)).body).toMatchObject({ status: 'unavailable' });
  }
  expect(h.pending()).toEqual([]);
  expect(await h.control(viewId, 'reauthorize', bob)).toMatchObject({ status: 'unavailable' });
  expect(await bridge.listViews({ client: 'desktop', origin: devicePrincipal('dev_other') })).toMatchObject({ status: 'unavailable' });
  expect(seen).toEqual([]);

  expect((await mcp('s_owner', 'read_browser', { viewId })).body).toMatchObject({ status: 'ok', text: 'owner mail' });
  const ownerAgent = await start('s_owner', desktop);
  expect((await ownerAgent('list_browser')).body).toMatchObject({ status: 'ok', views: [{ viewId }] });
  const acting = ownerAgent('browser_act', snapshot);
  const { id } = await h.approval();
  expect(await h.decide(id, 'approve', bob)).toBe(403);
  expect(await h.decide(id, 'deny', bob)).toBe(403);
  expect(service.approvals.get(id)?.status).toBe('pending');
  expect(await h.decide(id, 'approve')).toBe(200);
  expect(await acting).toMatchObject({ isError: false, body: { status: 'ok', ...snapshot } });
  expect(seen).toEqual(['browser.read', 'browser.list', 'browser.act']);

  const events: BrowserTakeoverEvent[] = [];
  bridge.onTakeoverEvent?.((event) => events.push(event));
  const data = { kind: 'user_takeover', viewId, reason: 'user_input', at: 1234 } as const;
  parent.send({ t: 'rpc_event', event: { event: 'browser.takeover', data } });
  await waitFor('takeover over stdio', () => events.length > 0);
  expect(events).toEqual([data]);
});
