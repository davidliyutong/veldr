// The phone's whole client stack against a real Hub: the Hub of the backend
// (its routes, guards and hublink server, run in process) and the PWA's
// Noise IK session, hublink multiplexer, stream bridge, operation link and
// operations client. The phone is a paired device of class `mobile`, so the
// Hub admits the mobile operation set and refuses every other route.
import { afterEach, describe, expect, it } from 'vitest';
import { discard } from '../../../backend/shared/lib/log.ts';
import { createMemoryTransportPair } from '../../../backend/shared/proto/hublink/memory.ts';
import { Access } from '../../../backend/kernel/access/index.ts';
import { auditLog } from '../../../backend/kernel/audit.ts';
import { Keybindings } from '../../../backend/kernel/config/keybindings/index.ts';
import { hubModules } from '../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../backend/kernel/config/settings/index.ts';
import { PairedDevices, ephemeralHubIdentity } from '../../../backend/kernel/devices/index.ts';
import { createHub } from '../../../backend/kernel/hub.ts';
import { Guard } from '../../../backend/kernel/http/guard.ts';
import { HublinkServer } from '../../../backend/kernel/hublink/server.ts';
import { Machines } from '../../../backend/kernel/machines/manager.ts';
import { Registry } from '../../../backend/kernel/machines/registry.ts';
import { describedFeatures, hostRoutes } from '../../../backend/hosts/common/compose.ts';
import { APP_SLUG } from '../brand.ts';
import { HubOpsLink, MobileOpsClient, type MobileWireEvent } from '../ops/index.ts';
import { generateMobileDeviceKeyBundle, type MobileDeviceKeyBundle } from '../storage/index.ts';
import {
  hubHost,
  hublinkChannel,
  hublinkRequest,
  openMobileHublinkSession,
  type MobileHublinkSession,
  type Transport,
} from '../transport/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function hubRig() {
  const audit: Array<Record<string, unknown>> = [];
  const access = new Access();
  const identity = ephemeralHubIdentity();
  const devices = new PairedDevices();
  const features = describedFeatures();
  const settings = new Settings('', { modules: hubModules(features) });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: auditLog((line) => audit.push(JSON.parse(line) as Record<string, unknown>)),
    access,
    logger: discard,
    machines: new Machines({
      specs: [{ id: 'm1', label: 'GPU Box', kind: 'ssh', target: 'gpu.example', enabled: true }],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('offline')),
    }),
    settings,
    features,
  });
  const stopRoutes = hostRoutes(hub, { settings, keybindings: new Keybindings(''), identity, devices, sshLogin: false, web: null });
  const server = new HublinkServer({ hub, identity, devices, access, audit: hub.http.options.audit, settings, logger: discard });
  cleanups.push(async () => {
    await server.close();
    stopRoutes();
  });

  /** Connects the phone with keys over an in-memory transport, as its WSS or WebRTC one would. */
  const connect = async (keys: MobileDeviceKeyBundle): Promise<MobileHublinkSession> => {
    const { client, server: serverSide } = createMemoryTransportPair();
    void server.acceptTransport(serverSide, { remote: '192.0.2.7:50000' });
    const session = await openMobileHublinkSession(client as unknown as Transport, {
      staticKeyPair: { privateKey: keys.noisePrivateKey, publicKey: keys.noisePublicKeyRaw },
      pinnedHubPubkey: identity.staticKeyPair.publicKey,
    });
    cleanups.push(() => session.close('test done'));
    return session;
  };
  return { identity, devices, server, audit, connect };
}

describe('the phone on a real Hub (same hublink session layer as the desktop)', () => {
  it('carries the mobile operation set to the Hub routes and gets the Hub answers', async () => {
    const rig = hubRig();
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    const device = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const session = await rig.connect(keys);
    expect(session.noise.mode).toBe('normal');

    const events: MobileWireEvent[] = [];
    const ops = new MobileOpsClient({ onEvent: (ev) => events.push(ev) });
    ops.attachLink(new HubOpsLink(session, { hubId: rig.identity.hubId, readyTimeoutMs: 10_000 }));

    // Attention inbox: the chats' states of every machine.
    const inbox = await ops.listInbox().promise;
    expect(inbox.ok).toBe(true);
    expect(inbox.result).toBeTypeOf('object');

    // The hub's event channel follows the states.
    await expect(ops.invoke('inbox.subscribe').promise).resolves.toMatchObject({ ok: true, result: { subscribed: true } });

    // Chat and terminal operations reach the chat and terminal features, which
    // answer for the machine (offline here): the Hub's answer, not a dropped session.
    const chats = await ops.invoke('chat.list', { machineId: 'm1' }).promise;
    expect(chats).toMatchObject({ ok: false });
    expect(chats.error).not.toBe('device_class_denied');
    // A chat id as the chat host makes them ('c' + 16 hex digits).
    const send = await ops.sendChatMessage('c0123456789abcdef', 'hello from the phone', 'm1').promise;
    expect(send).toMatchObject({ ok: false, error: 'offline' });
    const terms = await ops.listTerminals('m1').promise;
    expect(terms).toMatchObject({ ok: false, error: 'machine_offline' });

    // The session is alive throughout, and nothing is in doubt.
    expect(session.closed).toBe(false);
    expect(ops.connected).toBe(true);
    expect(ops.getUncertainActions()).toEqual([]);

    // The Hub saw an authenticated mobile session of that device.
    const opened = rig.audit.find((a) => a.event === 'hublink.session_open');
    expect(opened).toMatchObject({ device: device.id, device_class: 'mobile', transport: 'memory' });
  });

  it('is refused every route outside the mobile operation set by the Hub itself', async () => {
    const rig = hubRig();
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const session = await rig.connect(keys);
    const host = hubHost(rig.identity.hubId, APP_SLUG);

    // Files, settings changes, the device list: refused for the device class,
    // even though the phone's own allowlist is bypassed here.
    for (const [method, path] of [
      ['GET', '/api/m/m1/list?path=/'],
      ['PUT', '/api/settings'],
      ['GET', '/api/devices'],
      ['GET', '/api/m/m1/p/vault/list'],
    ] as const) {
      const res = await hublinkRequest(session.mux, host, { method, path, ...(method === 'PUT' ? { body: {} } : {}) });
      expect([path, res.status]).toEqual([path, 403]);
      expect((res.json() as { error?: string }).error).toBe('device_class_denied');
    }
    // Machine discovery and the terminal protocol are the phone's.
    expect((await hublinkRequest(session.mux, host, { method: 'GET', path: '/api/machines' })).status).toBe(200);
    const opened = await new Promise<boolean>((resolve) => {
      const ch = hublinkChannel(session.mux, host, '/api/v1/term', {
        open: () => {
          ch.close();
          resolve(true);
        },
        message: () => {},
        close: () => resolve(false),
      });
    });
    expect(opened).toBe(true);
    expect(session.closed).toBe(false);
  });

  it('gets only the pairing mode from a Hub that does not know the phone', async () => {
    const rig = hubRig();
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    const session = await rig.connect(keys);
    expect(session.noise.mode).toBe('pairing');
    const ops = new MobileOpsClient();
    ops.attachLink(new HubOpsLink(session, { hubId: rig.identity.hubId }));
    // In pairing mode the Hub refuses every stream; the phone does not keep
    // a session it cannot use (App.tsx closes it).
    const res = await ops.listInbox().promise.catch((e: Error) => e);
    expect(res).toBeInstanceOf(Error);
  });
});
