// The phone's whole client stack against a real Hub: the Hub of the backend
// (its routes, guards and hublink server, run in process) and the PWA's
// Noise IK session, hublink multiplexer, stream bridge, operation link and
// operations client. The phone is a paired device of class `mobile`, so the
// Hub admits the mobile operation set and refuses every other route.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '../brand.ts';
import { HubOpsLink, MobileOpsClient, type MobileWireEvent } from '../ops/index.ts';
import { generateMobileDeviceKeyBundle } from '../storage/index.ts';
import { hubHost, hublinkChannel, hublinkRequest } from '../transport/index.ts';
import { hubRig as makeHubRig, type Cleanups } from './hubRig.ts';

const cleanups: Cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const hubRig = () => makeHubRig(cleanups);

describe('the phone on a real Hub (same hublink session layer as the desktop)', () => {
  it('sees an authenticated revocation when the Hub cancels the phone’s own removal request', async () => {
    const rig = hubRig();
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    const device = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const session = await rig.connect(keys);
    cleanups.push(rig.devices.onRevoke(() => rig.pauseAfterNextReply()));
    const acknowledgement = await hublinkRequest(session.mux, hubHost(rig.identity.hubId, APP_SLUG), {
      method: 'DELETE',
      path: '/api/devices/' + device.id,
    }).then(
      (reply) => reply.status,
      () => session.mux.peerGoaway,
    );
    expect(rig.devices.get(device.id)).toBeUndefined();
    expect([200, 'device_revoked']).toContain(acknowledgement);
  });

  it('shares a single opening inbox channel across concurrent subscriptions', async () => {
    const rig = hubRig();
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const session = await rig.connect(keys);
    const link = new HubOpsLink(session, { hubId: rig.identity.hubId });
    const opens = vi.spyOn(link, 'openChannel');
    const subscribe = () => link.execute('inbox.subscribe', {});
    await expect(Promise.all([subscribe(), subscribe()])).resolves.toEqual([{ subscribed: true }, { subscribed: true }]);
    await subscribe();
    expect(opens).toHaveBeenCalledTimes(1);
  });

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
    const inbox = await ops.call('inbox.list').promise;
    expect(inbox.ok).toBe(true);
    expect(inbox.result).toBeTypeOf('object');

    // The hub's event channel follows the states.
    await expect(ops.invoke('inbox.subscribe').promise).resolves.toMatchObject({ ok: true, result: { subscribed: true } });

    // Chat and terminal operations reach the chat and terminal features, which
    // answer for the machine (offline here): the Hub's answer, not a dropped session.
    const chats = await ops.invoke('chat.list', { machineId: 'm1' }).promise;
    expect(chats).toMatchObject({ ok: false });
    // A chat id as the chat host makes them ('c' + 16 hex digits).
    const send = await ops.call('chat.send', { machineId: 'm1', chatId: 'c0123456789abcdef', text: 'hello from the phone' }).promise;
    expect(send).toMatchObject({ ok: false, error: 'offline' });
    // Side chat (`/btw`): reaches the Hub's chat fork route (`side: true`) and validates params.
    const side = await ops.call('chat.side', { machineId: 'm1', chatId: 'c0123456789abcdef', title: 'Quick question' }).promise;
    expect(side).toMatchObject({ ok: false, error: 'offline' });
    const sideNoTitle = await ops.call('chat.side', { machineId: 'm1', chatId: 'c0123456789abcdef' }).promise;
    expect(sideNoTitle).toMatchObject({ ok: false, error: 'offline' });
    await expect(ops.invoke('chat.side', { machineId: 'm1', chatId: '' }).promise).resolves.toMatchObject({ ok: false, error: 'usage' });
    await expect(ops.invoke('chat.side', { machineId: 'm1', chatId: 'c0123456789abcdef', title: 123 }).promise).resolves.toMatchObject({
      ok: false,
      error: 'usage',
    });
    const terms = await ops.call('terminal.list', { machineId: 'm1' }).promise;
    expect(terms).toMatchObject({ ok: false, error: 'machine_offline' });

    // The session is alive throughout, and nothing is in doubt.
    expect(session.closed).toBe(false);
    expect(ops.connected).toBe(true);
    expect(ops.getUncertainActions()).toEqual([]);

    // The Hub saw an authenticated mobile session of that device.
    const opened = rig.audit.find((a) => a.event === 'hublink.session_open');
    expect(opened).toMatchObject({ device: device.id, device_class: 'mobile', transport: 'wss' });
  });

  it('carries the coding agents’ session operations to the agents plugin’s routes', async () => {
    const rig = hubRig();
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const session = await rig.connect(keys);
    const ops = new MobileOpsClient();
    ops.attachLink(new HubOpsLink(session, { hubId: rig.identity.hubId, readyTimeoutMs: 10_000 }));
    const S = '11111111-1111-4111-8111-111111111111';
    for (const call of [
      ops.call('agents.tail', { machineId: 'm1', s: `claude~${S}~0~b` }),
      ops.call('agents.tail', { machineId: 'm1', s: `claude~${S}~3`, wait: 2_000 }),
      ops.call('agents.resolve', { machineId: 'm1', kind: 'claude', session: S, cwd: '/home/dev' }),
      ops.call('agents.candidates', { machineId: 'm1', terminal: 't1' }),
    ]) {
      const reply = await call.promise;
      expect(reply).toMatchObject({ ok: false, error: 'offline' });
    }
    // The offline machine refuses the request, which is still audited.
    await expect(
      ops.call('agents.choose', { generation: 'g', machineId: 'm1', terminal: 't1', session: S }).promise,
    ).resolves.toMatchObject({
      ok: false,
      error: 'offline',
    });
    // A ref the route would not take is refused on the phone (usage).
    await expect(ops.call('agents.tail', { machineId: 'm1', s: 'claude~../../x~0' }).promise).resolves.toMatchObject({
      ok: false,
      error: 'usage',
    });
    expect(ops.getUncertainActions()).toEqual([]);
    expect(session.closed).toBe(false);
  });

  it('can manage devices and attach a terminal from the same paired session', async () => {
    const rig = hubRig();
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const session = await rig.connect(keys);
    const host = hubHost(rig.identity.hubId, APP_SLUG);

    expect((await hublinkRequest(session.mux, host, { method: 'GET', path: '/api/devices' })).status).toBe(200);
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

  it('gets only the pairing mode from a Hub that does not know the phone and takes pairing codes', async () => {
    const rig = hubRig();
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    // Without pairing codes the Hub refuses a phone it does not know at the handshake.
    await expect(rig.connect(keys)).rejects.toMatchObject({ code: 'device_unknown' });
    rig.server.setPolicy({ pairingCode: true });
    const session = await rig.connect(keys);
    expect(session.noise.mode).toBe('pairing');
    const ops = new MobileOpsClient();
    ops.attachLink(new HubOpsLink(session, { hubId: rig.identity.hubId }));
    // In pairing mode the Hub refuses every stream; the phone does not keep
    // a session it cannot use (App.tsx closes it).
    const res = await ops.call('inbox.list').promise.catch((e: Error) => e);
    expect(res).toBeInstanceOf(Error);
  });
});
