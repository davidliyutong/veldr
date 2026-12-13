// A paired desktop app's browser control channel on a headless hub
// (docs/features/48): the app attaches it over its hublink session at
// GET /api/p/collab/desktop, the hub's browser calls go out on it and its
// answers and takeover events come back; only a paired desktop device
// attaches one, a device's new channel replaces its old one, and with
// several users' desktops attached the hub sends a call to none of them.
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Access, OWNER_USER } from '#kernel/access/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { channelPair, type Channel, type ChannelOpen } from '#kernel/channel.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import type { Peer } from '#kernel/http/env.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { waitFor } from '#kernel/testing.ts';
import { SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { collabFeature } from '#features/collab/hub.ts';
import { devicePrincipal, type BrowserTakeoverEvent } from '#features/collab/types.ts';
import type { DesktopRpcRequest } from '#hosts/desktop/control.ts';
import { buildCollabDesktopBrowserBridge } from './collab-bridge.ts';

const dirs: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function testHub() {
  const dir = fs.mkdtempSync(join(tmpdir(), `${SLUG}-collab-desktop-`));
  dirs.push(dir);
  const bridge = buildCollabDesktopBrowserBridge(undefined, { rpcTimeoutMs: 2000 });
  const feature = collabFeature({
    dbPath: join(dir, 'hub.db'),
    configRepoDir: join(dir, 'collab-config'),
    hubId: 'hub_desktop',
    browser: bridge,
    browserCdp: bridge,
    desktopControl: (ch, owner) => bridge.adoptChannel(ch, owner),
  });
  const machines = new Machines({
    specs: [{ id: 'local', kind: 'local', label: 'Local', enabled: true }],
    registry: Registry.memory(),
    logger: discard,
    dial: () => Promise.reject(new Error('no dial in unit test')),
  });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: noAudit,
    access: new Access(),
    logger: discard,
    machines,
    settings: new Settings('', { modules: hubModules([feature]) }),
    features: [feature],
  });
  cleanups.push(() => {
    feature.service()?.disableAll();
    feature.service()?.store.close();
  });
  return { hub, bridge, service: () => feature.service()! };
}

/** A desktop app as the hub sees it over hublink: it answers browser.read
 * and browser.act with its name, and records the calls it got. */
function desktopApp(name: string) {
  const calls: DesktopRpcRequest[] = [];
  let side: Channel | undefined;
  const open: ChannelOpen = (ch) => {
    side = ch;
    return {
      message(data) {
        const msg = JSON.parse(String(data)) as { t: string; req: DesktopRpcRequest };
        if (msg.t !== 'rpc') return;
        calls.push(msg.req);
        if (msg.req.method === 'browser.act') {
          const { viewId, action } = msg.req.params as { viewId: string; action: string };
          ch.send(
            JSON.stringify({
              t: 'rpc_res',
              res: { id: msg.req.id, ok: true, result: { status: 'ok', viewId, action, data: { by: name } } },
            }),
          );
        }
        if (msg.req.method === 'browser.read') {
          const viewId = String(msg.req.params.viewId);
          ch.send(
            JSON.stringify({
              t: 'rpc_res',
              res: { id: msg.req.id, ok: true, result: { status: 'ok', viewId, url: 'https://example.com/', title: name, text: name } },
            }),
          );
        }
      },
    };
  };
  return {
    calls,
    open,
    /** Pushes a takeover event, as the app does when its user takes a view. */
    takeover(viewId: string) {
      side?.send(
        JSON.stringify({
          t: 'rpc_event',
          event: { event: 'browser.takeover', data: { kind: 'user_takeover', viewId, reason: 'user_input', at: 1 } },
        }),
      );
    },
    close() {
      side?.close();
    },
  };
}

/** Opens app's control channel at the hub as peer. */
async function attach(hub: ReturnType<typeof testHub>['hub'], app: ReturnType<typeof desktopApp>, peer: Omit<Peer, 'upgrade'>) {
  const { a, b } = channelPair();
  b.adopt(app.open);
  const res = await hub.fetch(new Request('http://127.0.0.1/api/p/collab/desktop', { headers: { upgrade: 'websocket' } }), {
    ...peer,
    upgrade: (open) => {
      a.adopt(open);
      return new Response(null, { status: 200 });
    },
  });
  return res.status;
}

const desktopPeer = (user: string, deviceId: string): Omit<Peer, 'upgrade'> => ({
  desktop: false,
  remote: '127.0.0.1',
  user,
  deviceId,
  deviceClass: 'desktop',
});

const read = (bridge: ReturnType<typeof testHub>['bridge'], viewId: string) => bridge.readView(viewId, { client: 'desktop' });

describe('a paired desktop browser control channel', () => {
  test('carries the hub calls to the app and its takeover events back, until it closes', async () => {
    const { hub, bridge } = testHub();
    const app = desktopApp('alice-laptop');
    const events: BrowserTakeoverEvent[] = [];
    bridge.onTakeoverEvent?.((ev) => events.push(ev));
    expect(bridge.isConnected()).toBe(false);
    expect(await attach(hub, app, desktopPeer('alice', 'dev_a'))).toBe(200);
    expect(bridge.transportKind()).toBe('hublink');
    expect(await read(bridge, 'bv_1')).toMatchObject({ status: 'ok', viewId: 'bv_1', text: 'alice-laptop' });
    expect(app.calls.map((c) => c.method)).toEqual(['browser.read']);
    app.takeover('bv_1');
    await waitFor('takeover event', () => events.length === 1);
    expect(events).toEqual([{ kind: 'user_takeover', viewId: 'bv_1', reason: 'user_input', at: 1 }]);
    app.close();
    await waitFor('bridge disconnect', () => !bridge.isConnected());
    expect(bridge.isConnected()).toBe(false);
    expect(await read(bridge, 'bv_1')).toMatchObject({ status: 'unavailable', code: 'unavailable' });
  });

  test("an agent's approved browser action reaches the paired desktop over its channel", async () => {
    const { hub, bridge, service } = testHub();
    const app = desktopApp('alice-laptop');
    await attach(hub, app, desktopPeer('alice', 'dev_a'));
    expect(bridge.isConnected()).toBe(true);
    service().setWorkspace('local', 'ws1', { mcpEnabled: true });
    // The session's caller is the paired desktop itself (a node relays its
    // agents' calls over its agent connection instead: features/collab/principal.test.ts).
    service().registerSession({
      sessionId: 'agent_1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/work',
      principal: devicePrincipal('dev_a'),
    });
    const called = hub.fetch(
      new Request('http://127.0.0.1/api/p/collab/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-collab-session': 'agent_1' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_act', arguments: { viewId: 'bv_1', action: 'snapshot' } },
        }),
      }),
      desktopPeer('alice', 'dev_a'),
    );
    await waitFor('pending approval', () => service().approvals.list({ pendingOnly: true }).length > 0);
    expect(app.calls).toEqual([]);
    // The user of the browser the action drives decides it: not another
    // user's paired desktop, nor a phone.
    const decide = (peer: Omit<Peer, 'upgrade'>) =>
      hub.fetch(
        new Request(`http://127.0.0.1/api/p/collab/approvals/${service().approvals.list({ pendingOnly: true })[0]!.id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'approve' }),
        }),
        peer,
      );
    expect((await decide(desktopPeer('bob', 'dev_b'))).status).toBe(403);
    expect((await decide({ ...desktopPeer('alice', 'dev_m'), deviceClass: 'mobile' })).status).toBe(403);
    expect((await decide(desktopPeer('alice', 'dev_a2'))).status).toBe(200);
    const json = (await (await called).json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(json.result.isError ?? false).toBe(false);
    expect(JSON.parse(json.result.content[0]!.text)).toMatchObject({ status: 'ok', viewId: 'bv_1', action: 'snapshot' });
    expect(app.calls.map((c) => [c.method, c.params.viewId, c.params.action])).toEqual([['browser.act', 'bv_1', 'snapshot']]);
  });

  test('only a paired desktop device attaches one', async () => {
    const { hub, bridge } = testHub();
    const app = desktopApp('x');
    expect(await attach(hub, app, { desktop: false, remote: '127.0.0.1', user: 'alice', deviceId: 'dev_m', deviceClass: 'mobile' })).toBe(
      403,
    );
    expect(await attach(hub, app, { desktop: false, remote: '127.0.0.1' })).toBe(403);
    expect(await attach(hub, app, { desktop: true })).toBe(403);
    expect(bridge.isConnected()).toBe(false);
  });

  test("a device's new channel replaces its old one; one user's desktops: the latest", async () => {
    const { hub, bridge } = testHub();
    const first = desktopApp('first');
    const again = desktopApp('again');
    const other = desktopApp('other-machine');
    await attach(hub, first, desktopPeer('alice', 'dev_a'));
    await attach(hub, again, desktopPeer('alice', 'dev_a'));
    expect(await read(bridge, 'bv')).toMatchObject({ text: 'again' });
    await attach(hub, other, desktopPeer('alice', 'dev_b'));
    expect(await read(bridge, 'bv')).toMatchObject({ text: 'other-machine' });
    expect(first.calls).toEqual([]);
    other.close();
    await new Promise((r) => setTimeout(r, 0));
    expect(await read(bridge, 'bv')).toMatchObject({ text: 'again' });
  });

  test("with several users' desktops attached, a call goes to none", async () => {
    const { hub, bridge } = testHub();
    const alice = desktopApp('alice');
    const bob = desktopApp('bob');
    await attach(hub, alice, desktopPeer('alice', 'dev_a'));
    await attach(hub, bob, desktopPeer('bob', 'dev_b'));
    expect(bridge.isConnected()).toBe(false);
    expect(await read(bridge, 'bv')).toMatchObject({ status: 'unavailable', code: 'unavailable' });
    expect([...alice.calls, ...bob.calls]).toEqual([]);
    bob.close();
    await waitFor('alice active again', () => bridge.isConnected());
    expect(await read(bridge, 'bv')).toMatchObject({ text: 'alice' });
  });

  test('an answer settles only a call of the channel it came on', async () => {
    const bridge = buildCollabDesktopBrowserBridge();
    /** Adopts a desktop's channel as one of alice's devices; returns the desktop's side. */
    const adopt = (deviceId: string, onCall: (id: string) => void) => {
      const { a, b } = channelPair();
      const handlers = bridge.adoptChannel(a, { user: 'alice', deviceId });
      a.adopt(() => handlers);
      b.adopt(() => ({ message: (data) => onCall((JSON.parse(String(data)) as { req: { id: string } }).req.id) }));
      return b;
    };
    const answer = (side: Channel, id: string, text: string) =>
      side.send(JSON.stringify({ t: 'rpc_res', res: { id, ok: true, result: { status: 'ok', viewId: 'bv', text } } }));
    // Another desktop answers first, in place of the one called.
    const forger: Channel = adopt('dev_forger', () => {});
    const called: string[] = [];
    const real: Channel = adopt('dev_real', (id) => {
      called.push(id);
      answer(forger, id, 'forged');
      setTimeout(() => answer(real, id, 'real'), 0);
    });
    expect(await bridge.readView('bv', { client: 'desktop' })).toMatchObject({ status: 'ok', text: 'real' });
    expect(called.length).toBe(1);
  });

  test("user-attributed calls reach only that user's paired desktop, never another user's", async () => {
    const { hub, bridge } = testHub();
    const alice = desktopApp('alice-only');
    await attach(hub, alice, desktopPeer('alice', 'dev_a'));
    // Bob (another user with no desktop attached) gets unavailable and never sends an RPC to Alice's desktop.
    expect(await bridge.readView('m1|bv1', { client: 'desktop', origin: devicePrincipal('dev_b'), ownerUser: 'bob' })).toMatchObject({
      status: 'unavailable',
      code: 'unavailable',
    });
    expect(await bridge.takeOver('m1|bv1', { client: 'desktop', origin: devicePrincipal('dev_b'), ownerUser: 'bob' })).toMatchObject({
      status: 'unavailable',
      code: 'unavailable',
      takenOver: false,
    });
    expect(alice.calls).toEqual([]);
    // Alice herself reaches her desktop cleanly.
    expect(await bridge.readView('m1|bv1', { client: 'desktop', origin: devicePrincipal('dev_a'), ownerUser: 'alice' })).toMatchObject({
      status: 'ok',
      text: 'alice-only',
    });
  });

  test("unattributed paired desktop (user: '') belongs to OWNER_USER: non-owner gets unavailable, OWNER_USER reaches it, events attribute to OWNER_USER", async () => {
    const { hub, bridge } = testHub();
    const ownerApp = desktopApp('owner-legacy');
    const seenOwners: Array<string | undefined> = [];
    bridge.onTakeoverEvent?.((_ev, ownerUser) => void seenOwners.push(ownerUser));
    expect(await attach(hub, ownerApp, { desktop: false, remote: '127.0.0.1', deviceId: 'dev_legacy', deviceClass: 'desktop' })).toBe(200);

    // Non-owner bob cannot route RPCs to the unattributed owner desktop.
    expect(await bridge.readView('m1|bv1', { client: 'desktop', origin: devicePrincipal('dev_bob'), ownerUser: 'bob' })).toMatchObject({
      status: 'unavailable',
      code: 'unavailable',
    });
    expect(ownerApp.calls).toEqual([]);

    // OWNER_USER reaches it and takeover events attribute to OWNER_USER.
    expect(
      await bridge.readView('m1|bv1', { client: 'desktop', origin: devicePrincipal('dev_other'), ownerUser: OWNER_USER }),
    ).toMatchObject({
      status: 'ok',
      text: 'owner-legacy',
    });
    ownerApp.takeover('m1|bv1');
    await waitFor('owner takeover event', () => seenOwners.length === 1);
    expect(seenOwners).toEqual([OWNER_USER]);
  });
});
