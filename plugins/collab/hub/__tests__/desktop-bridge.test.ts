// A paired desktop registers through the same hublink upgrade as the app.
import { describe, expect, test } from 'bun:test';
import { OWNER_USER } from '../../../../backend/kernel/access/index.ts';
import { channelPair } from '../../../../backend/kernel/channel.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { buildCollabDesktopBrowserBridge } from '../bridges.ts';
import type { DesktopControlMessage, DesktopRpcRequest } from '../../../../backend/hosts/desktop/control.ts';
import { devicePrincipal, type BrowserTakeoverEvent } from '../../shared/types.ts';
import { cleanAfterEach, collabHub, pairedPeer, type Who } from './collabFixture.ts';

const cleanups = cleanAfterEach();
const alice = pairedPeer('alice', 'dev_a');
const bob = pairedPeer('bob', 'dev_b');
const phone = pairedPeer('alice', 'dev_m', 'mobile');

async function testHub() {
  const bridge = buildCollabDesktopBrowserBridge(undefined, { rpcTimeoutMs: 2000 });
  const h = await collabHub(cleanups, {
    hubId: 'hub_desktop',
    browser: bridge,
    browserCdp: bridge,
    desktopControl: (ch, owner) => bridge.adoptChannel(ch, owner),
  });

  // An unnamed desktop holds its answer until the test delivers it.
  async function attach(peer: Who, name?: string) {
    const { a, b } = channelPair();
    cleanups.push(() => b.close());
    const calls: DesktopRpcRequest[] = [];
    const closed = Promise.withResolvers<void>();
    const send = (message: DesktopControlMessage) => b.send(JSON.stringify(message));
    const answer = (id: string, result: unknown) => send({ t: 'rpc_res', res: { id, ok: true, result } });
    b.adopt(() => ({
      message(data) {
        const msg = JSON.parse(String(data)) as DesktopControlMessage;
        if (msg.t !== 'rpc') return;
        calls.push(msg.req);
        if (!name) return;
        const { id, method, params } = msg.req;
        const { viewId, action } = params;
        if (method === 'browser.act') answer(id, { status: 'ok', viewId, action, data: { by: name } });
        if (method === 'browser.read') answer(id, { status: 'ok', viewId, url: 'https://example.com/', title: name, text: name });
      },
      close: () => closed.resolve(),
    }));
    const res = await h.hub.fetch(new Request('http://127.0.0.1/api/p/collab/desktop', { headers: { upgrade: 'websocket' } }), {
      ...peer,
      upgrade(open) {
        a.adopt(open);
        return new Response(null, { status: 200 });
      },
    });
    return {
      calls,
      answer,
      status: res.status,
      closed: closed.promise,
      takeover(viewId: string) {
        const data = { kind: 'user_takeover', viewId, reason: 'user_input', at: 1 };
        send({ t: 'rpc_event', event: { event: 'browser.takeover', data } });
      },
      close() {
        b.close();
        return closed.promise;
      },
    };
  }

  const read = () => bridge.readView('bv', { client: 'desktop' });
  return { ...h, bridge, attach, read };
}

describe('a paired desktop browser control channel', () => {
  test('only a paired desktop device attaches one', async () => {
    const { attach, bridge } = await testHub();
    for (const peer of [phone, { desktop: false, remote: '127.0.0.1' }, { desktop: true }]) {
      expect((await attach(peer)).status).toBe(403);
    }
    expect(bridge.isConnected()).toBe(false);
  });

  for (const [peer, owner, name] of [
    [alice, 'alice', 'alice-laptop'],
    [{ desktop: false, remote: '127.0.0.1', deviceId: 'dev_legacy', deviceClass: 'desktop' }, OWNER_USER, 'owner-legacy'],
  ] as const) {
    test(`routes calls and takeover events for ${name} to ${owner} until disconnect`, async () => {
      const { attach, bridge, read } = await testHub();
      const events: { event: BrowserTakeoverEvent; owner?: string }[] = [];
      bridge.onTakeoverEvent?.((event, owner) => events.push({ event, owner }));
      expect(bridge.isConnected()).toBe(false);
      const app = await attach(peer, name);
      expect(app.status).toBe(200);
      expect(bridge.transportKind()).toBe('hublink');

      const other = { client: 'desktop', origin: devicePrincipal(bob.deviceId), ownerUser: bob.user } as const;
      const unavailable = { status: 'unavailable', code: 'unavailable' };
      expect(await bridge.readView('bv', other)).toMatchObject(unavailable);
      expect(await bridge.takeOver('bv', other)).toMatchObject({ ...unavailable, takenOver: false });
      expect(app.calls).toEqual([]);

      const result = await bridge.readView('bv', { client: 'desktop', origin: devicePrincipal('other-device'), ownerUser: owner });
      expect(result).toMatchObject({ status: 'ok', viewId: 'bv', text: name });
      expect(app.calls.map((req) => req.method)).toEqual(['browser.read']);
      app.takeover('bv');
      await waitFor('takeover event', () => events.length === 1);
      expect(events).toEqual([{ owner, event: { kind: 'user_takeover', viewId: 'bv', reason: 'user_input', at: 1 } }]);
      await app.close();
      expect(bridge.isConnected()).toBe(false);
      expect(await read()).toMatchObject(unavailable);
    });
  }

  test("an agent's approved browser action reaches the paired desktop over its channel", async () => {
    const { attach, service, json, call } = await testHub();
    const app = await attach(alice, 'alice-laptop');
    service.setWorkspace('local', 'ws1', { mcpEnabled: true });
    const registered = await json('POST', '/api/p/collab/sessions', alice, {
      sessionId: 'agent_1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/work',
    });
    expect(registered.status).toBe(200);
    const called = call(alice, 'agent_1', 'browser_act', { viewId: 'bv_1', action: 'snapshot' });
    const pending = () => service.approvals.list({ pendingOnly: true });
    await waitFor('pending approval', () => pending().length > 0);
    expect(app.calls).toEqual([]);
    const path = `/api/p/collab/approvals/${pending()[0]!.id}`;
    const decide = (peer: Who) => json('POST', path, peer, { decision: 'approve' });
    expect((await decide(bob)).status).toBe(403);
    expect((await decide(phone)).status).toBe(403);
    expect((await decide(pairedPeer('alice', 'dev_a2'))).status).toBe(200);
    expect(await called).toMatchObject({ isError: false, body: { status: 'ok', viewId: 'bv_1', action: 'snapshot' } });
    expect(app.calls.map((c) => [c.method, c.params.viewId, c.params.action])).toEqual([['browser.act', 'bv_1', 'snapshot']]);
  });

  test('device replacement, exact device routing and fallback to the latest desktop of one user', async () => {
    const { attach, bridge, read } = await testHub();
    const first = await attach(alice, 'first');
    await attach(alice, 'again');
    await first.closed;
    expect(await read()).toMatchObject({ text: 'again' });
    const other = await attach(pairedPeer('alice', 'dev_other'), 'other-machine');
    expect(await read()).toMatchObject({ text: 'other-machine' });
    const exact = { client: 'desktop', origin: devicePrincipal(alice.deviceId), ownerUser: alice.user } as const;
    expect(await bridge.readView('bv', exact)).toMatchObject({ text: 'again' });
    expect(first.calls).toEqual([]);
    await other.close();
    expect(await read()).toMatchObject({ text: 'again' });
  });

  test('an unattributed call reaches no desktop while multiple owners are attached', async () => {
    const { attach, bridge, read } = await testHub();
    const a = await attach(alice, 'alice');
    const b = await attach(bob, 'bob');
    expect(bridge.isConnected()).toBe(false);
    expect(await read()).toMatchObject({ status: 'unavailable', code: 'unavailable' });
    expect([...a.calls, ...b.calls]).toEqual([]);
    await b.close();
    expect(bridge.isConnected()).toBe(true);
    expect(await read()).toMatchObject({ text: 'alice' });
  });

  test('an answer settles only a call of the channel it came on', async () => {
    const { attach, read } = await testHub();
    const forger = await attach(alice);
    const real = await attach(pairedPeer('alice', 'dev_real'));
    const waiting = read();
    await waitFor('call on the latest device', () => real.calls.length === 1);
    const { id } = real.calls[0]!;
    // Both channels queue their answers in order, with the same request ID.
    forger.answer(id, { status: 'ok', viewId: 'bv', text: 'forged' });
    real.answer(id, { status: 'ok', viewId: 'bv', text: 'real' });
    expect(await waiting).toMatchObject({ status: 'ok', text: 'real' });
  });
});
