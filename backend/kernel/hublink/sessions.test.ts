// The hublink server's sessions over time: a phone's new session taking the
// place of its own (dead) ones, a full hub dropping others, and the liveness
// probes ending sessions whose peer stopped answering.
import { afterEach, describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair, type X25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROLOGUE, HUBLINK_PROTO_VERSION, encodeHello, type Hello } from '#shared/proto/hublink/hello.ts';
import { createMemoryTransportPair, type MemoryLinkController } from '#shared/proto/hublink/memory.ts';
import { NoiseIKInitiator } from '#shared/proto/hublink/noise.ts';
import { openClientSession, type HublinkSession } from '#shared/proto/hublink/session.ts';
import { Access, type DeviceClass } from '../access/index.ts';
import { auditLog } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { hubModules } from '../config/registry.ts';
import { Settings } from '../config/settings/index.ts';
import { PairedDevices, ephemeralHubIdentity } from '../devices/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { HublinkCloseReason, HublinkServer, sendHublinkRequest, type HublinkServerOptions } from './index.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const hello: Hello = {
  proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
  api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
  caps: [],
  build: 'sessions-test',
};

function rig(serverOpts: Partial<HublinkServerOptions> = {}) {
  const records: Array<Record<string, unknown>> = [];
  const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  const access = new Access();
  const identity = ephemeralHubIdentity();
  const devices = new PairedDevices();
  const features = describedFeatures();
  const settings = new Settings('', { modules: hubModules(features) });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit,
    access,
    logger: discard,
    machines: new Machines({
      specs: [{ id: 'local', label: 'Local', kind: 'local', enabled: true }],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('offline')),
    }),
    settings,
    features,
  });
  const stopRoutes = hostRoutes(hub, { settings, keybindings: new Keybindings(''), identity, devices, sshLogin: false });
  const server = new HublinkServer({ hub, identity, devices, access, audit, settings, logger: discard, ...serverOpts });
  cleanups.push(async () => {
    await server.close();
    stopRoutes();
  });

  const device = (deviceClass: DeviceClass) => {
    const keyPair = generateX25519KeyPair();
    const dev = devices.register({ pubkey: keyPair.publicKey, name: deviceClass, user: 'owner', deviceClass });
    return { keyPair, id: dev.id };
  };

  /** Opens a session of keyPair over a network transport; link cuts it. */
  const open = async (keyPair: X25519KeyPair) => {
    const { client, server: hubSide, link } = createMemoryTransportPair();
    const reason = new Promise<string>((r) => hubSide.onClose(r));
    const accepted = server.acceptTransport(hubSide, { remote: '192.0.2.10:5000' });
    let closedBy!: (reason: string) => void;
    const clientClosed = new Promise<string>((r) => (closedBy = r));
    const session = await openClientSession(client, {
      hello,
      staticKeyPair: keyPair,
      serverStaticPubKey: identity.staticKeyPair.publicKey,
      handshakeTimeoutMs: 2000,
      mux: { onClose: (why) => closedBy(why) },
    });
    await accepted;
    cleanups.push(() => session.close('test done'));
    return { session, link, hubClosed: reason, clientClosed };
  };

  return { server, devices, identity, records, device, open };
}

/** The link goes silent both ways, as a phone that locked or left the network. */
const cut = (link: MemoryLinkController) => link.intercept(() => null);

const closeOf = (records: Array<Record<string, unknown>>, device: string) =>
  records.filter((r) => r.event === 'hublink.session_close' && r.device === device).map((r) => r.reason);

const request = (r: ReturnType<typeof rig>, session: HublinkSession) => {
  const host = `${r.identity.hubId}.hub.veldr.localhost`;
  return sendHublinkRequest(session, { method: 'GET', url: `https://${host}/api/machines`, headers: { Host: host } });
};

/** The phone says whether its app is shown (PUT /api/push/presence). */
const presence = (r: ReturnType<typeof rig>, session: HublinkSession, foreground: boolean) => {
  const host = `${r.identity.hubId}.hub.veldr.localhost`;
  return sendHublinkRequest(session, {
    method: 'PUT',
    url: `https://${host}/api/push/presence`,
    headers: { Host: host, 'Content-Type': 'application/json' },
    body: JSON.stringify({ foreground }),
  });
};

/** What onPresence told: each device, and whether it was in the foreground then. */
const followPresence = (r: ReturnType<typeof rig>) => {
  const told: Array<[string, boolean]> = [];
  const stop = r.server.onPresence((id) => told.push([id, r.server.foregroundDeviceIds().includes(id)]));
  cleanups.push(stop);
  return told;
};

describe('a phone taking the place of its own sessions', () => {
  test('a phone reconnecting to a full hub replaces its dead session, the others stay', async () => {
    const r = rig({ maxSessions: 2, probeIntervalMs: 0 });
    const desk = r.device('desktop');
    const phone = r.device('mobile');
    const deskSession = await r.open(desk.keyPair);
    const first = await r.open(phone.keyPair);
    expect(r.server.activeSessionCount).toBe(2);

    // The phone locks: its session dies without the hub noticing.
    cut(first.link);
    const second = await r.open(phone.keyPair);
    expect(second.session.mode).toBe('normal');
    // Its slot is free at once; its transport ends a moment after the GOAWAY.
    expect(closeOf(r.records, phone.id)).toEqual([HublinkCloseReason.SessionReplaced]);
    expect(r.server.activeSessionCount).toBe(2);
    expect((await request(r, second.session)).status).toBe(200);
    expect((await request(r, deskSession.session)).status).toBe(200);
    expect(closeOf(r.records, phone.id)).toEqual([HublinkCloseReason.SessionReplaced]);
  });

  test('a live session that is replaced learns why from the GOAWAY', async () => {
    const r = rig({ probeIntervalMs: 0 });
    const phone = r.device('mobile');
    const first = await r.open(phone.keyPair);
    await r.open(phone.keyPair);
    expect(await first.clientClosed).toBe(`goaway(0): ${HublinkCloseReason.SessionReplaced}`);
    expect(r.server.activeSessionCount).toBe(1);
  });

  test('a replayed first handshake message never ends the device’s session', async () => {
    const r = rig({ probeIntervalMs: 0, replaceConfirmMs: 50 });
    const phone = r.device('mobile');
    const live = await r.open(phone.keyPair);

    // Someone resends the phone's first message (or anyone's, that the hub
    // can read): the hub answers, but nothing comes back under the keys.
    const { client, server: hubSide } = createMemoryTransportPair();
    const dropped = new Promise<string>((resolve) => hubSide.onClose(resolve));
    void r.server.acceptTransport(hubSide, { remote: '198.51.100.7:4000' });
    const noise = new NoiseIKInitiator({
      staticKeyPair: phone.keyPair,
      remoteStaticPubKey: r.identity.staticKeyPair.publicKey,
      prologue: HUBLINK_PROLOGUE,
    });
    client.lanes.control.onMessage(() => {});
    client.lanes.control.send(noise.writeMessage1(encodeHello(hello)));
    cleanups.push(() => client.close());

    expect(await dropped).toBe(HublinkCloseReason.PeerUnresponsive);
    expect(r.server.activeSessionCount).toBe(1);
    expect((await request(r, live.session)).status).toBe(200);
    expect(closeOf(r.records, phone.id)).toEqual([]);
  });

  test('a desktop key keeps its sessions, and a full hub drops another connection with max_sessions', async () => {
    const r = rig({ maxSessions: 2, probeIntervalMs: 0 });
    const desk = r.device('desktop');
    await r.open(desk.keyPair);
    await r.open(desk.keyPair);
    expect(r.server.activeSessionCount).toBe(2);

    const { client, server: hubSide } = createMemoryTransportPair();
    const dropped = new Promise<string>((resolve) => hubSide.onClose(resolve));
    void r.server.acceptTransport(hubSide, { remote: '192.0.2.10:5001' });
    await expect(
      openClientSession(client, {
        hello,
        staticKeyPair: desk.keyPair,
        serverStaticPubKey: r.identity.staticKeyPair.publicKey,
        handshakeTimeoutMs: 2000,
      }),
    ).rejects.toThrow(/max_sessions/);
    expect(await dropped).toBe(HublinkCloseReason.MaxSessions);
    expect(r.server.activeSessionCount).toBe(2);

    // A phone without a session of its own gets no slot either.
    const phone = r.device('mobile');
    const { client: c2, server: s2 } = createMemoryTransportPair();
    void r.server.acceptTransport(s2, { remote: '192.0.2.11:5000' });
    await expect(
      openClientSession(c2, {
        hello,
        staticKeyPair: phone.keyPair,
        serverStaticPubKey: r.identity.staticKeyPair.publicKey,
        handshakeTimeoutMs: 2000,
      }),
    ).rejects.toThrow(/max_sessions/);
  });
});

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("a session's presence (whether its client shows its app)", () => {
  test('a session starts shown, its phone says when it is hidden and shown, and its end is told once a replacement settled', async () => {
    const r = rig({ probeIntervalMs: 0 });
    const told = followPresence(r);
    const phone = r.device('mobile');
    const first = await r.open(phone.keyPair);
    await tick();
    expect(r.server.foregroundDeviceIds()).toEqual([phone.id]);
    expect(told).toEqual([[phone.id, true]]);

    const hidden = await presence(r, first.session, false);
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toEqual({ foreground: false });
    await tick();
    expect(r.server.foregroundDeviceIds()).toEqual([]);
    expect(r.server.onlineDeviceIds()).toEqual([phone.id]);
    // The same state again is no change.
    expect((await presence(r, first.session, false)).status).toBe(200);
    await tick();
    expect(told).toEqual([
      [phone.id, true],
      [phone.id, false],
    ]);

    // The phone comes back with a new session, which takes the place of the
    // hidden one: one change, the device shown, never gone in between.
    const second = await r.open(phone.keyPair);
    await tick();
    expect(told.slice(2)).toEqual([[phone.id, true]]);
    expect(r.server.foregroundDeviceIds()).toEqual([phone.id]);

    // Its session ends: told, and nothing of it is kept.
    await second.session.close('app closed');
    await second.hubClosed;
    await tick();
    expect(told.slice(3)).toEqual([[phone.id, false]]);
    expect(r.server.foregroundDeviceIds()).toEqual([]);
  });

  test('a session whose peer stopped answering is told gone; a desktop device cannot set a presence', async () => {
    const r = rig({ probeIntervalMs: 20, probeTimeoutMs: 20, probeMisses: 2 });
    const told = followPresence(r);
    const phone = r.device('mobile');
    const desk = r.device('desktop');
    const locked = await r.open(phone.keyPair);
    const deskSession = await r.open(desk.keyPair);
    const refused = await presence(r, deskSession.session, false);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe('device_class_denied');
    // Only mobile devices count in foregroundDeviceIds(); paired desktop sessions stay online
    // and report desktop presence via /ws into PresenceArbitrator instead.
    expect(r.server.foregroundDeviceIds()).toEqual([phone.id]);
    expect(r.server.onlineDeviceIds().sort()).toEqual([phone.id, desk.id].sort());

    // The phone locked before it could say so: the probes end its session.
    cut(locked.link);
    expect(await locked.hubClosed).toBe(HublinkCloseReason.PeerUnresponsive);
    await tick();
    expect(told.filter(([id]) => id === phone.id)).toEqual([
      [phone.id, true],
      [phone.id, false],
    ]);
    expect(r.server.foregroundDeviceIds()).toEqual([]);
    expect(r.server.onlineDeviceIds()).toEqual([desk.id]);
  });
});

describe('liveness probes', () => {
  test('a session whose peer stopped answering ends, a live one stays', async () => {
    const r = rig({ probeIntervalMs: 20, probeTimeoutMs: 20, probeMisses: 2 });
    const gone = r.device('desktop');
    const here = r.device('desktop');
    const dead = await r.open(gone.keyPair);
    const live = await r.open(here.keyPair);

    cut(dead.link);
    expect(await dead.hubClosed).toBe(HublinkCloseReason.PeerUnresponsive);
    expect(closeOf(r.records, gone.id)).toEqual([HublinkCloseReason.PeerUnresponsive]);
    // The live one answered every probe meanwhile.
    expect(live.session.mux.closed).toBe(false);
    expect(r.server.activeSessionCount).toBe(1);
    expect((await request(r, live.session)).status).toBe(200);
  });
});
