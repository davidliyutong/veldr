import { afterEach, describe, expect, jest, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { discard } from '#shared/lib/log.ts';
import { UNIX_PATH_BYTES } from '#shared/host/hostdirs.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, HublinkHandshakeError, type Hello } from '#shared/proto/hublink/hello.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import { Multiplexer } from '#shared/proto/hublink/mux.ts';
import { HublinkStreamPort } from '#shared/proto/hublink/streamport.ts';
import {
  PAIRING_CODE_CAPABILITY,
  PairingErrorCode,
  keyFingerprint,
  submitPairCode,
  type PairReplyPending,
  type PairRequestMessage,
} from '#shared/proto/hublink/pairing.ts';
import { openClientSession, type HublinkSession } from '#shared/proto/hublink/session.ts';
import { connectSocket } from '#shared/proto/hublink/socket.ts';
import type { Transport } from '#shared/proto/hublink/transport.ts';
import { Access, DEFAULT_GRANTS, DEFAULT_MAX_PAIRING_SESSIONS, MAX_PENDING_PAIR_REQUESTS, PAIR_CODE_APPROVAL_MS } from '../access/index.ts';
import { auditLog } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { hubModules } from '../config/registry.ts';
import { Settings } from '../config/settings/index.ts';
import { PairedDevices, ephemeralHubIdentity } from '../devices/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { waitFor } from '../testing.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import {
  AUX_CHUNK,
  DEFAULT_MAX_SESSIONS,
  FORWARD_CAPABILITY,
  HublinkCloseReason,
  HublinkServer,
  MAX_BODY_CHUNK,
  bridgeRequest,
  callSocketOwner,
  clientSocketPathForBase,
  openHublinkChannel,
  openHublinkForward,
  sendHublinkRequest,
  serveHublinkRequest,
  submitHublinkPairRequest,
  type ForwardDialer,
  type HublinkServerOptions,
} from './index.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  jest.useRealTimers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'hl-test-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

const memoryTransportPair = () => {
  const { client, server } = createMemoryTransportPair();
  return [client, server] as const;
};

const clientHello = (build = 'desktop-test-1'): Hello => ({
  proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
  api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
  caps: [FORWARD_CAPABILITY, 'vault.proof', 'pairing.request', PAIRING_CODE_CAPABILITY],
  build,
});

function makeTestRig(
  opts: {
    access?: Access;
    dialForward?: ForwardDialer;
    serverOpts?: Partial<HublinkServerOptions>;
    specs?: Array<{ id: string; label: string; kind: 'local' | 'ssh'; target?: string; enabled: boolean }>;
    beforeRoutes?: (hub: ReturnType<typeof createHub>) => void;
  } = {},
) {
  const records: Array<Record<string, unknown>> = [];
  const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  const access = opts.access ?? new Access();
  const identity = ephemeralHubIdentity();
  const devices = new PairedDevices();
  const features = describedFeatures();
  const settings = new Settings('', { modules: hubModules(features) });
  const specs = opts.specs ?? [
    { id: 'local', label: 'Local', kind: 'local', enabled: true },
    { id: 'm1', label: 'GPU Box', kind: 'ssh', target: 'gpu.example', enabled: true },
  ];
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit,
    access,
    logger: discard,
    machines: new Machines({
      specs,
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('offline')),
    }),
    settings,
    features,
  });
  opts.beforeRoutes?.(hub);
  const stopRoutes = hostRoutes(hub, {
    settings,
    keybindings: new Keybindings(''),
    identity,
    devices,
    online: () => server.onlineDeviceIds(),
    sshLogin: false,
  });
  const server: HublinkServer = new HublinkServer({
    hub,
    identity,
    devices,
    access,
    audit,
    settings,
    logger: discard,
    dialForward: opts.dialForward,
    ...opts.serverOpts,
  });
  cleanups.push(async () => {
    await server.close();
    stopRoutes();
  });
  return { hub, access, identity, devices, server, records, settings };
}

describe.skipIf(process.platform === 'win32')('client.sock, socket-owner scope, and dial isolation', () => {
  test.skipIf(process.platform === 'win32')('client.sock uses Doc 40 short runtime path with 0600 permissions', async () => {
    const base = join(tempDir(), '.veldr-test');
    const sockPath = clientSocketPathForBase(base);
    expect(Buffer.byteLength(sockPath)).toBeLessThanOrEqual(UNIX_PATH_BYTES);

    const rig = makeTestRig();
    await rig.server.listen(sockPath);
    if (process.platform !== 'win32') expect(statSync(sockPath).mode & 0o777).toBe(0o600);
  });

  test.skipIf(process.platform === 'win32')('direct socket-owner allows pair and devices ONLY; rejects other ops', async () => {
    const sockPath = join(tempDir(), 'client.sock');
    const rig = makeTestRig();
    await rig.server.listen(sockPath);

    const kp = generateX25519KeyPair();
    const pubHex = Buffer.from(kp.publicKey).toString('hex');

    // Pair via socket-owner succeeds and returns hubId + backend pubkey.
    const pairRes = await callSocketOwner(sockPath, { op: 'pair', pubkey: pubHex, name: 'Work MacBook' });
    expect(pairRes.ok).toBe(true);
    if (!pairRes.ok) throw new Error('expected ok');
    expect(pairRes.hubId).toBe(rig.identity.hubId);
    expect(pairRes.pubkey).toBe(rig.identity.publicKeyHex);
    expect(pairRes.device?.user).toBe('owner');
    expect(pairRes.device?.deviceClass).toBe('desktop');

    // Devices list works.
    const listRes = await callSocketOwner(sockPath, { op: 'devices', action: 'list' });
    expect(listRes.ok).toBe(true);
    if (listRes.ok) expect(listRes.devices?.map((d) => d.id)).toEqual([pairRes.device!.id]);

    // Any op outside pair/devices is strictly forbidden.
    for (const badOp of ['http', 'exec', 'vault', 'access', 'terminal', 'forward']) {
      const denied = await callSocketOwner(sockPath, { op: badOp });
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.error).toBe('forbidden');
    }
    expect(rig.records.some((r) => r.event === 'denied.socket_owner' && r.op === 'vault')).toBe(true);
  });

  test('relayed connection (DIAL_RELAY_MAGIC) NEVER gets socket-owner', async () => {
    if (process.platform === 'win32') return;
    const sockPath = join(tempDir(), 'client.sock');
    const rig = makeTestRig();
    await rig.server.listen(sockPath);

    // Send DIAL_RELAY_MAGIC and attempt a socket-owner `pair` JSON message:
    // the server must treat it as Noise IK msg1, reject it, and register nothing.
    const transport = await connectSocket(sockPath, { relayed: true });
    const closed = new Promise<string>((r) => transport.onClose(r));
    const rogue = Buffer.from(
      JSON.stringify({ op: 'pair', pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'), name: 'Attacker' }),
      'utf8',
    );
    transport.lanes.control.send(new Uint8Array(rogue.buffer, rogue.byteOffset, rogue.byteLength));
    await closed;
    expect(rig.devices.list()).toHaveLength(0);
  });

  test('owner recovery via client.sock restores admin even when grants were removed and owner disabled', async () => {
    if (process.platform === 'win32') return;
    const sockPath = join(tempDir(), 'client.sock');
    const access = new Access([]); // no wildcard admin grant!
    access.createUser({ id: 'owner', name: 'Owner', disabled: true });
    const rig = makeTestRig({ access });
    await rig.server.listen(sockPath);

    const kp = generateX25519KeyPair();
    const pubHex = Buffer.from(kp.publicKey).toString('hex');
    const pairRes = await callSocketOwner(sockPath, { op: 'pair', pubkey: pubHex, name: 'Recovery Mac' });
    expect(pairRes.ok).toBe(true);

    // Connect over relayed client.sock (as `<slug> dial` does) and confirm admin access is restored.
    const t = await connectSocket(sockPath, { relayed: true });
    const session = await openClientSession(t, {
      hello: clientHello('desktop-recovery'),
      staticKeyPair: kp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    cleanups.push(() => session.close());

    const res = await sendHublinkRequest(session, {
      method: 'GET',
      url: `https://${rig.identity.hubId}.hub.localhost/api/devices`,
      headers: { Host: `${rig.identity.hubId}.hub.localhost` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { devices: Array<{ name: string }> };
    expect(body.devices.map((d) => d.name)).toEqual(['Recovery Mac']);
  });
});

describe('Hublink sessions: auth mapping, device class, revocation, limits, and audit', () => {
  test('routes HTTP and /ws through Hub guards with mapped user, ignores spoofed user header, enforces sameHost=false & deviceClass', async () => {
    const access = new Access([
      { subject: 'viewer', tag: '*', level: 'view' },
      // Port forwarding is no operation of a viewer: operate on that plugin
      // alone, to see sameHost below.
      { subject: 'viewer', tag: 'plugin:browser', level: 'operate' },
      { subject: 'mobileop', tag: '*', level: 'operate' },
    ]);
    const rig = makeTestRig({ access });

    const viewerKp = generateX25519KeyPair();
    const viewerDev = rig.devices.register({ pubkey: viewerKp.publicKey, name: 'Viewer Laptop', user: 'viewer', deviceClass: 'desktop' });
    const mobileKp = generateX25519KeyPair();
    rig.devices.register({ pubkey: mobileKp.publicKey, name: 'Phone', user: 'mobileop', deviceClass: 'mobile' });

    const [c1, s1] = memoryTransportPair();
    const accept1 = rig.server.acceptTransport(s1, { relayed: true });
    const sess1 = await openClientSession(c1, {
      hello: clientHello('desktop-1.2.3'),
      staticKeyPair: viewerKp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await accept1;
    cleanups.push(() => sess1.close());

    expect(sess1.mode).toBe('normal');
    expect(sess1.caps).toContain(FORWARD_CAPABILITY);
    expect(sess1.verifyKey).toMatch(/^[0-9a-f]{64}$/);

    const host = `${rig.identity.hubId}.hub.veldr.localhost`;
    // Authenticated hublink Peer.user wins; Remote-User header spoofing as 'admin' is ignored.
    const cfgRes = await sendHublinkRequest(sess1, {
      method: 'GET',
      url: `https://${host}/api/backend/config`,
      headers: { Host: host, Origin: `https://${host}`, 'Remote-User': 'admin' },
    });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { user: string; level: string; device_class: string };
    expect(cfg.user).toBe('viewer');
    expect(cfg.level).toBe('view');
    expect(cfg.device_class).toBe('desktop');

    // Foreign Origin is still rejected by Guard.
    const badOrigin = await sendHublinkRequest(sess1, {
      method: 'GET',
      url: `https://${host}/api/backend/config`,
      headers: { Host: host, Origin: 'https://evil.example' },
    });
    expect(badOrigin.status).toBe(403);

    // The hub serves no UI files: the desktop shell has them. A paired
    // session gets no page, whatever the path; a viewer is refused a GUI
    // window's page before (no operation of a viewer).
    for (const path of ['/', '/index.html', '/assets/app.js', '/licenses.md']) {
      const page = await sendHublinkRequest(sess1, { method: 'GET', url: `https://${host}${path}`, headers: { Host: host } });
      expect(page.status, path).toBe(404);
      expect(((await page.json()) as { error: string }).error, path).toBe('not_found');
    }
    const guiPage = await sendHublinkRequest(sess1, { method: 'GET', url: `https://${host}/m/m1/gui/1`, headers: { Host: host } });
    expect([guiPage.status, ((await guiPage.json()) as { error: string }).error]).toEqual([403, 'forbidden']);

    // Mutating route rejected for viewer.
    const mutRes = await sendHublinkRequest(sess1, {
      method: 'PUT',
      url: `https://${host}/api/m/m1/label`,
      headers: { Host: host, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Hacked' }),
    });
    expect(mutRes.status).toBe(403);

    // sameHost is always false on remote hublink sessions (local loopback forward refused).
    const fwRes = await sendHublinkRequest(sess1, {
      method: 'GET',
      url: `https://${host}/api/p/browser/forwards`,
      headers: { Host: host },
    });
    expect(fwRes.status).toBe(200);
    expect(((await fwRes.json()) as { available: boolean }).available).toBe(false);

    // /ws channel works over hublink `channel` stream.
    let wsOpened = false;
    let wsPong = false;
    let wsClosed = false;
    const chOpen = new Promise<void>((resolve) => {
      const ch = openHublinkChannel(
        sess1,
        { url: `https://${host}/ws`, headers: [['Host', host]] },
        {
          open() {
            wsOpened = true;
            ch.send(JSON.stringify({ t: 'ping', rid: 42 }));
          },
          message(data) {
            if (typeof data === 'string' && JSON.parse(data).t === 'pong') {
              wsPong = true;
              resolve();
            }
          },
          close() {
            wsClosed = true;
          },
        },
      );
    });
    await chOpen;
    expect(wsOpened).toBe(true);
    expect(wsPong).toBe(true);

    // Mobile device session: allowed bootstrap/chat/terminal, denied files & vault.
    const [c2, s2] = memoryTransportPair();
    const accept2 = rig.server.acceptTransport(s2, { relayed: true });
    const sess2 = await openClientSession(c2, {
      hello: clientHello('ios-1.0.0'),
      staticKeyPair: mobileKp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await accept2;
    cleanups.push(() => sess2.close());

    const mOk = await sendHublinkRequest(sess2, {
      method: 'GET',
      url: `https://${host}/api/machines`,
      headers: { Host: host },
    });
    expect(mOk.status).toBe(200);
    const mDenied = await sendHublinkRequest(sess2, {
      method: 'GET',
      url: `https://${host}/api/p/vault`,
      headers: { Host: host },
    });
    expect(mDenied.status).toBe(403);
    expect(((await mDenied.json()) as { error: string }).error).toBe('device_class_denied');

    // Revoking viewerDev disconnects sess1 and its /ws channel immediately!
    const sess1Closed = new Promise<void>((r) => c1.onClose(() => r()));
    const { disconnected } = rig.devices.revoke(viewerDev.id);
    expect(disconnected).toBe(1);
    await sess1Closed;
    await waitFor('wsClosed', () => wsClosed);
    expect(wsClosed).toBe(true);
    expect(rig.server.activeSessionCount).toBe(1);

    // Reconnecting with the revoked key fails with device_revoked.
    const [c3, s3] = memoryTransportPair();
    void rig.server.acceptTransport(s3, { relayed: true });
    await expect(
      openClientSession(c3, {
        hello: clientHello('desktop-1.2.3'),
        staticKeyPair: viewerKp,
        serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
      }),
    ).rejects.toMatchObject({ code: 'device_revoked' });

    // Audit records include session_open and session_close with subject, device, transport, build.
    const openedAudit = rig.records.find((r) => r.event === 'hublink.session_open' && r.device === viewerDev.id);
    const closedAudit = rig.records.find((r) => r.event === 'hublink.session_close' && r.device === viewerDev.id);
    expect(openedAudit).toMatchObject({ subject: 'viewer', device: viewerDev.id, transport: 'memory', build: 'desktop-1.2.3' });
    expect(closedAudit).toMatchObject({ subject: 'viewer', device: viewerDev.id, transport: 'memory', build: 'desktop-1.2.3' });
  });

  test('disabling a user immediately disconnects active hublink sessions', async () => {
    const access = new Access([{ subject: 'bob', tag: '*', level: 'operate' }]);
    access.createUser({ id: 'bob', name: 'Bob', defaultLevel: 'operate' });
    const rig = makeTestRig({ access });
    const kp = generateX25519KeyPair();
    rig.devices.register({ pubkey: kp.publicKey, name: 'Bob Laptop', user: 'bob' });

    const [c, s] = memoryTransportPair();
    const accept = rig.server.acceptTransport(s, { relayed: true });
    const sess = await openClientSession(c, {
      hello: clientHello(),
      staticKeyPair: kp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await accept;
    expect(rig.server.activeSessionCount).toBe(1);

    const closed = new Promise<void>((r) => c.onClose(() => r()));
    access.updateUser('bob', { disabled: true });
    await closed;
    expect(rig.server.activeSessionCount).toBe(0);
    sess.close();
  });

  test('enforces max 8 concurrent hublink sessions and per-session stream limits', async () => {
    const releases: Array<() => void> = [];
    let arrived = 0;
    let notifyTwo!: () => void;
    const twoInFlight = new Promise<void>((r) => {
      notifyTwo = r;
    });
    const rig = makeTestRig({
      serverOpts: { maxConcurrentRequests: 2 },
      beforeRoutes: (hub) => {
        hub.http.app.get('/api/test-slow', async (c) => {
          arrived++;
          if (arrived === 2) notifyTwo();
          await new Promise<void>((r) => releases.push(r));
          return c.json({ ok: true });
        });
      },
    });
    const kp = generateX25519KeyPair();
    rig.devices.register({ pubkey: kp.publicKey, name: 'Desk', user: 'owner' });

    const opened: Array<Awaited<ReturnType<typeof openClientSession>>> = [];
    for (let i = 0; i < DEFAULT_MAX_SESSIONS; i++) {
      const [c, s] = memoryTransportPair();
      const acc = rig.server.acceptTransport(s, { relayed: true });
      const sess = await openClientSession(c, {
        hello: clientHello(),
        staticKeyPair: kp,
        serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
      });
      await acc;
      opened.push(sess);
    }
    cleanups.push(() => {
      for (const s of opened) s.close();
    });
    expect(rig.server.activeSessionCount).toBe(8);

    // 9th concurrent session is refused/closed.
    const [c9, s9] = memoryTransportPair();
    void rig.server.acceptTransport(s9, { relayed: true });
    await expect(
      openClientSession(c9, {
        hello: clientHello(),
        staticKeyPair: kp,
        serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
        handshakeTimeoutMs: 1000,
      }),
    ).rejects.toBeInstanceOf(HublinkHandshakeError);

    // Closing one frees a slot.
    opened.pop()!.close();
    await waitFor('session count drops to 7', () => rig.server.activeSessionCount === 7);
    expect(rig.server.activeSessionCount).toBe(7);
    const [c10, s10] = memoryTransportPair();
    const acc10 = rig.server.acceptTransport(s10, { relayed: true });
    const sess10 = await openClientSession(c10, {
      hello: clientHello(),
      staticKeyPair: kp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await acc10;
    opened.push(sess10);
    expect(rig.server.activeSessionCount).toBe(8);

    // Exercise per-session maxConcurrentRequests=2 using the slow route registered before hostRoutes.
    const host = `${rig.identity.hubId}.hub.veldr.localhost`;
    const slowReq = () =>
      sendHublinkRequest(sess10, {
        method: 'GET',
        url: `https://${host}/api/test-slow`,
        headers: { Host: host },
      });
    const r1 = slowReq();
    const r2 = slowReq();
    await twoInFlight;

    // 3rd concurrent request exceeds maxConcurrentRequests=2 and is refused.
    await expect(slowReq()).rejects.toThrow(/too_many_requests/);

    // Release in-flight requests and consume their bodies; slots free up and a new request succeeds.
    for (const rel of releases.splice(0)) rel();
    const res1 = await r1;
    const res2 = await r2;
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true });
    expect(await res2.json()).toEqual({ ok: true });
    const r4 = sendHublinkRequest(sess10, {
      method: 'GET',
      url: `https://${host}/api/backend/config`,
      headers: { Host: host },
    });
    expect((await r4).status).toBe(200);
  });
});

describe('P6 restricted SSH unknown-device pairing-only mode', () => {
  test('unknown device enters pairing mode, cannot call normal routes/channels/forwards, submits request, and works once approved', async () => {
    const access = new Access([
      { subject: 'admin', tag: '*', level: 'admin' },
      { subject: 'alice', tag: 'machine:m1', level: 'operate' },
    ]);
    access.createUser({ id: 'alice', name: 'Alice' });
    const rig = makeTestRig({ access });

    const aliceKp = generateX25519KeyPair();
    const [c1, s1] = memoryTransportPair();
    const acc1 = rig.server.acceptTransport(s1, { relayed: true, remote: 'ssh:alice' });
    const pairingSess = await openClientSession(c1, {
      hello: clientHello('desktop-alice'),
      staticKeyPair: aliceKp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await acc1;
    expect(pairingSess.mode).toBe('pairing');

    // Normal HTTP request is strictly refused in pairing mode!
    await expect(
      sendHublinkRequest(pairingSess, {
        method: 'GET',
        url: 'https://hub.localhost/api/machines',
        headers: { Host: 'hub.localhost' },
      }),
    ).rejects.toThrow();

    // Forward stream is strictly refused in pairing mode!
    const fwStream = openHublinkForward(pairingSess, 'm1', 3000);
    const fwCancel = await new Promise<{ code: number; reason: string }>((resolve) =>
      fwStream.onCancel((code, reason) => resolve({ code, reason })),
    );
    expect(fwCancel.code).toBe(CancelCode.REFUSED);
    expect(fwCancel.reason).toBe('pairing_only');

    // Submitting a pairing request succeeds, binds pubkey to Noise peerStaticPubKey,
    // and keeps server-observed remote even if the peer claims another remote.
    const pr = await submitHublinkPairRequest(pairingSess, {
      deviceName: 'Alice MacBook',
      deviceClass: 'desktop',
      remote: 'spoofed:attacker',
    });
    expect(pr.ok).toBe(true);
    if (!pr.ok) throw new Error('expected ok');
    expect(pr.request.pubkey).toBe(Buffer.from(aliceKp.publicKey).toString('hex'));
    expect(pr.request.deviceName).toBe('Alice MacBook');
    expect(pr.request.remote).toBe('ssh:alice');
    expect(access.listPendingPairRequests()).toHaveLength(1);
    pairingSess.close();

    // Admin approves the pending pairing request mapped to alice.
    await access.approvePairRequest(pr.request.id, 'alice');
    expect(access.listPendingPairRequests()).toHaveLength(0);

    // Alice reconnects and now enters normal mode mapped to user 'alice'!
    const [c2, s2] = memoryTransportPair();
    const acc2 = rig.server.acceptTransport(s2, { relayed: true });
    const normalSess = await openClientSession(c2, {
      hello: clientHello('desktop-alice'),
      staticKeyPair: aliceKp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await acc2;
    cleanups.push(() => normalSess.close());
    expect(normalSess.mode).toBe('normal');

    const host = `${rig.identity.hubId}.hub.veldr.localhost`;
    const capsRes = await sendHublinkRequest(normalSess, {
      method: 'GET',
      url: `https://${host}/api/access/capabilities`,
      headers: { Host: host },
    });
    expect(capsRes.status).toBe(200);
    const caps = (await capsRes.json()) as { user: string; machines: Record<string, { canOperate: boolean }> };
    expect(caps.user).toBe('alice');
    expect(caps.machines.m1?.canOperate).toBe(true);
    // A machine it holds no level on is none it knows of.
    expect(caps.machines.local).toBeUndefined();
  });

  test('enforces 16 pending pair request cap across unknown devices', async () => {
    const rig = makeTestRig();
    for (let i = 0; i < MAX_PENDING_PAIR_REQUESTS; i++) {
      rig.access.submitPairRequest({
        pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'),
        deviceName: `dev-${i}`,
        deviceClass: 'desktop',
      });
    }
    const extraKp = generateX25519KeyPair();
    const [c, s] = memoryTransportPair();
    const acc = rig.server.acceptTransport(s, { relayed: true });
    const sess = await openClientSession(c, {
      hello: clientHello(),
      staticKeyPair: extraKp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await acc;
    cleanups.push(() => sess.close());

    const res = await submitHublinkPairRequest(sess, { deviceName: 'overflow-dev' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('pair_requests_full');
  });
});

/** The server end of a memory transport as the WSS endpoint hands it over. */
const asWss = (t: Transport): Transport => ({
  kind: 'wss',
  maxMessage: t.maxMessage,
  lanes: t.lanes,
  close: (reason) => t.close(reason),
  onClose: (fn) => t.onClose(fn),
});

/** Connects a device's keys over memory, relayed as by `dial` or as a WSS
 * connection; closed resolves with the reason the connection ended. */
function dial(rig: ReturnType<typeof makeTestRig>, kp: ReturnType<typeof generateX25519KeyPair>, via: 'relay' | 'wss') {
  const [c, s] = memoryTransportPair();
  const closed = new Promise<string>((r) => c.onClose(r));
  const accepted = rig.server.acceptTransport(via === 'wss' ? asWss(s) : s, via === 'relay' ? { relayed: true } : {});
  const opening = openClientSession(c, {
    hello: clientHello(),
    staticKeyPair: kp,
    serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    handshakeTimeoutMs: 2000,
  }).then(async (session: HublinkSession) => {
    cleanups.push(() => session.close());
    await accepted;
    return session;
  });
  return { opening, closed };
}

const pairRequest = (code?: string): PairRequestMessage => ({
  t: 'pair_request',
  deviceName: 'New device',
  deviceClass: 'mobile',
  ...(code !== undefined ? { code } : {}),
});

describe('Hublink policy: relays, pairing by transport, the pairing session cap, presence and the listener', () => {
  test('with relay off, dial-relayed connections are refused with ssh_disabled, paired or not, and WSS ones are not', async () => {
    const rig = makeTestRig();
    const kp = generateX25519KeyPair();
    rig.devices.register({ pubkey: kp.publicKey, name: 'Desk', user: 'owner' });
    expect(rig.server.policy).toEqual({ relay: true, pairingRequests: true, pairingCode: false });

    rig.server.setPolicy({ relay: false });
    expect(rig.server.policy).toEqual({ relay: false, pairingRequests: true, pairingCode: false });
    const refused = dial(rig, kp, 'relay');
    await expect(refused.opening).rejects.toBeInstanceOf(HublinkHandshakeError);
    expect(await refused.closed).toBe(HublinkCloseReason.SshDisabled);
    await expect(dial(rig, generateX25519KeyPair(), 'relay').opening).rejects.toBeInstanceOf(HublinkHandshakeError);
    expect((await dial(rig, kp, 'wss').opening).mode).toBe('normal');

    rig.server.setPolicy({ relay: true });
    expect((await dial(rig, kp, 'relay').opening).mode).toBe('normal');
  });

  test('an unknown device over WSS gets the pairing-only mode only with pairing codes on, and no request without a code', async () => {
    const rig = makeTestRig();
    const stranger = generateX25519KeyPair();
    await expect(dial(rig, stranger, 'wss').opening).rejects.toMatchObject({ code: 'device_unknown' });

    rig.server.setPolicy({ pairingCode: true });
    const sess = await dial(rig, stranger, 'wss').opening;
    expect(sess.mode).toBe('pairing');
    expect(await submitPairCode(sess, pairRequest(), { timeoutMs: 2000 })).toMatchObject({
      ok: false,
      error: PairingErrorCode.CodeRequired,
    });
    // The hub takes pairing codes: a wrong one is refused.
    expect(sess.caps).toContain(PAIRING_CODE_CAPABILITY);
    expect(await submitPairCode(sess, pairRequest('ABCDEFGHJK'), { timeoutMs: 2000 })).toMatchObject({
      ok: false,
      error: PairingErrorCode.CodeInvalid,
    });
    expect(rig.access.listPendingPairRequests()).toHaveLength(0);
  });

  test('over a relay an unknown device gets the pairing-only mode with pair requests or codes on, its requests checked against the policy now', async () => {
    const rig = makeTestRig({ serverOpts: { allowPairing: false } });
    expect(rig.server.policy.pairingRequests).toBe(false);
    const stranger = generateX25519KeyPair();
    await expect(dial(rig, stranger, 'relay').opening).rejects.toMatchObject({ code: 'device_unknown' });

    rig.server.setPolicy({ pairingCode: true });
    const sess = await dial(rig, stranger, 'relay').opening;
    expect(sess.mode).toBe('pairing');
    expect(await submitPairCode(sess, pairRequest(), { timeoutMs: 2000 })).toMatchObject({
      ok: false,
      error: PairingErrorCode.CodeRequired,
    });

    rig.server.setPolicy({ pairingCode: false });
    expect(await submitPairCode(sess, pairRequest(), { timeoutMs: 2000 })).toMatchObject({
      ok: false,
      error: PairingErrorCode.RequestsDisabled,
    });

    // The legacy request: one reply with fin, which submitPairCode reads too.
    rig.server.setPolicy({ pairingRequests: true });
    const queued = await submitPairCode(sess, pairRequest(), { timeoutMs: 2000 });
    expect(queued).toMatchObject({ ok: true, hubId: rig.identity.hubId, request: { deviceName: 'New device', deviceClass: 'mobile' } });
    expect(rig.access.listPendingPairRequests()).toHaveLength(1);

    // A code while codes are off: refused, and the session ends (one code per session).
    const closing = dial(rig, generateX25519KeyPair(), 'relay');
    const other = await closing.opening;
    expect(await submitPairCode(other, pairRequest('ABCDEFGHJK'), { timeoutMs: 2000 })).toMatchObject({
      ok: false,
      error: PairingErrorCode.CodeDisabled,
    });
    expect(await closing.closed).toBe(HublinkCloseReason.PairingDone);
  });

  test('pairing-only sessions beyond maxPairingSessions close with max_pairing_sessions, and paired devices keep their slots', async () => {
    const rig = makeTestRig();
    for (let i = 0; i < DEFAULT_MAX_PAIRING_SESSIONS; i++) {
      expect((await dial(rig, generateX25519KeyPair(), 'relay').opening).mode).toBe('pairing');
    }
    const extra = dial(rig, generateX25519KeyPair(), 'relay');
    expect(await extra.closed).toBe(HublinkCloseReason.MaxPairingSessions);
    // The device may or may not have finished its handshake before the close.
    await extra.opening.catch(() => undefined);
    expect(rig.server.activeSessionCount).toBe(DEFAULT_MAX_PAIRING_SESSIONS);

    const kp = generateX25519KeyPair();
    rig.devices.register({ pubkey: kp.publicKey, name: 'Desk', user: 'owner' });
    expect((await dial(rig, kp, 'relay').opening).mode).toBe('normal');
    expect(rig.server.activeSessionCount).toBe(DEFAULT_MAX_PAIRING_SESSIONS + 1);
  });

  test('onlineDeviceIds lists paired devices with a session, and closeTransportKind ends the sessions of one transport kind', async () => {
    const rig = makeTestRig();
    rig.server.setPolicy({ pairingCode: true });
    const kpA = generateX25519KeyPair();
    const kpB = generateX25519KeyPair();
    const devA = rig.devices.register({ pubkey: kpA.publicKey, name: 'A', user: 'owner' });
    const devB = rig.devices.register({ pubkey: kpB.publicKey, name: 'B', user: 'owner', deviceClass: 'mobile' });
    expect(rig.server.onlineDeviceIds()).toEqual([]);

    await dial(rig, kpA, 'relay').opening;
    await dial(rig, kpA, 'relay').opening;
    const b = dial(rig, kpB, 'wss');
    await b.opening;
    expect((await dial(rig, generateX25519KeyPair(), 'wss').opening).mode).toBe('pairing');
    expect(rig.server.onlineDeviceIds().sort()).toEqual([devA.id, devB.id].sort());
    // GET /api/devices lists them as online.
    const listed = await rig.hub.fetch(new Request('http://127.0.0.1:7780/api/devices', { headers: { Host: '127.0.0.1:7780' } }), {
      desktop: true,
    });
    expect(((await listed.json()) as { online: string[] }).online.sort()).toEqual([devA.id, devB.id].sort());

    expect(rig.server.closeTransportKind('wss', 'wss_disabled')).toBe(2);
    expect(await b.closed).toBe('wss_disabled');
    expect(rig.server.onlineDeviceIds()).toEqual([devA.id]);
    expect(rig.server.activeSessionCount).toBe(2);
  });

  test.skipIf(process.platform === 'win32')(
    'stopListening removes client.sock and refuses new connections while open sessions go on',
    async () => {
      const sockPath = join(tempDir(), 'client.sock');
      const rig = makeTestRig();
      const kp = generateX25519KeyPair();
      rig.devices.register({ pubkey: kp.publicKey, name: 'Desk', user: 'owner' });
      const connect = async () => {
        const session = await openClientSession(await connectSocket(sockPath, { relayed: true }), {
          hello: clientHello(),
          staticKeyPair: kp,
          serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
        });
        cleanups.push(() => session.close());
        return session;
      };

      await rig.server.listen(sockPath);
      const session = await connect();
      rig.server.stopListening();
      expect(rig.server.socketPath).toBeUndefined();
      expect(existsSync(sockPath)).toBe(false);
      await expect(connectSocket(sockPath, { relayed: true })).rejects.toThrow();

      const host = `${rig.identity.hubId}.hub.veldr.localhost`;
      const res = await sendHublinkRequest(session, { method: 'GET', url: `https://${host}/api/backend/config`, headers: { Host: host } });
      expect(res.status).toBe(200);
      expect(rig.server.activeSessionCount).toBe(1);

      // It may listen again.
      await rig.server.listen(sockPath);
      expect((await connect()).mode).toBe('normal');
      expect(rig.server.activeSessionCount).toBe(2);
    },
  );
});

describe('pairing codes over a hublink session', () => {
  /** A rig whose Access runs on a clock the test moves, with pairing codes on. */
  function codeRig(serverOpts: Partial<HublinkServerOptions> = {}) {
    const clock = { now: 1_800_000_000_000 };
    const rig = makeTestRig({ access: new Access(DEFAULT_GRANTS, { now: () => clock.now }), serverOpts });
    rig.server.setPolicy({ pairingCode: true });
    return { ...rig, clock };
  }

  test('a claim shows the administrator only an address the hub observed, never one the device names', async () => {
    const rig = codeRig();
    const relayed = rig.access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'admin' });
    const sess = await dial(rig, generateX25519KeyPair(), 'relay').opening;
    expect(sess.mode).toBe('pairing');
    const claimed = new Promise<void>((resolve) => {
      void submitPairCode(sess, { ...pairRequest(relayed.secret), remote: '10.0.0.5:22 (the admin laptop)' } as PairRequestMessage, {
        timeoutMs: 5000,
        onPending: () => resolve(),
      }).catch(() => undefined);
    });
    await claimed;
    const claim = rig.access.pairCodes.get(relayed.view.id)!.claim!;
    expect(claim.deviceName).toBe('New device');
    expect(claim.remote).toBeUndefined();
  });

  test('a device presents a code, waits pending, and is paired when the administrator approves', async () => {
    const rig = codeRig();
    const { view, secret } = rig.access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'admin' });
    const kp = generateX25519KeyPair();
    const d = dial(rig, kp, 'wss');
    const sess = await d.opening;
    expect(sess.mode).toBe('pairing');

    const pending: PairReplyPending[] = [];
    const reply = submitPairCode(sess, pairRequest(secret.toLowerCase()), {
      timeoutMs: 5000,
      onPending: (p) => {
        pending.push(p);
        // The administrator compares the fingerprint, then approves.
        const claimed = rig.access.pairCodes.get(view.id)!;
        expect(claimed.state).toBe('claimed');
        expect(claimed.claim?.fingerprint).toBe(keyFingerprint(kp.publicKey));
        void rig.access.approvePairCode(view.id);
      },
    });
    const final = await reply;
    expect(pending).toEqual([
      {
        ok: true,
        status: 'pending',
        hubId: rig.identity.hubId,
        request: { id: view.id, user: 'owner', deviceClass: 'mobile', decideBy: rig.clock.now + PAIR_CODE_APPROVAL_MS },
      },
    ]);
    const device = rig.devices.findByPubkey(kp.publicKey)!;
    expect(final).toEqual({
      ok: true,
      status: 'approved',
      hubId: rig.identity.hubId,
      device: { id: device.id, user: 'owner', deviceClass: 'mobile' },
    });
    expect(device).toMatchObject({ user: 'owner', deviceClass: 'mobile', name: 'New device' });
    // The owner user, missing in a new database, was created on approval.
    expect(rig.access.getUser('owner')).toBeDefined();
    expect(await d.closed).toBe(HublinkCloseReason.Paired);

    // Its next handshake opens a normal session.
    expect((await dial(rig, kp, 'wss').opening).mode).toBe('normal');
    const events = rig.records.map((r) => r.event);
    expect(events).toContain('pairing.code_claim');
    expect(rig.records.find((r) => r.event === 'device.pair')).toMatchObject({ device: device.id, via: 'pair_code', code_id: view.id });
  });

  test('a wrong code is refused and closes the session; one code per session', async () => {
    const rig = codeRig();
    rig.access.issuePairCode({ user: 'owner', deviceClass: 'desktop', issuer: 'admin' });
    const d = dial(rig, generateX25519KeyPair(), 'relay');
    const sess = await d.opening;
    const [first, second] = await Promise.all([
      submitPairCode(sess, { ...pairRequest('ABCDE-FGHJK'), deviceClass: 'desktop' }, { timeoutMs: 2000 }),
      submitPairCode(sess, { ...pairRequest('ZZZZZ-ZZZZZ'), deviceClass: 'desktop' }, { timeoutMs: 2000 }),
    ]);
    // Refusals name the hub too.
    expect(first).toMatchObject({ ok: false, error: PairingErrorCode.CodeInvalid, hubId: rig.identity.hubId });
    expect(second).toMatchObject({ ok: false, error: PairingErrorCode.CodeAttempts, hubId: rig.identity.hubId });
    expect(await d.closed).toBe(HublinkCloseReason.PairingDone);
    expect(rig.records.find((r) => r.event === 'pairing.code_fail')).toMatchObject({
      error: PairingErrorCode.CodeInvalid,
      transport: 'memory',
    });
    expect(rig.devices.list()).toEqual([]);
  });

  test('a device whose transport dropped resumes its claim: the same request and decideBy; approved offline, it opens a normal session', async () => {
    const rig = codeRig();
    const { view, secret } = rig.access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'admin' });
    const kp = generateX25519KeyPair();
    const first = await dial(rig, kp, 'wss').opening;
    let seen!: (p: PairReplyPending) => void;
    const firstPending = new Promise<PairReplyPending>((r) => (seen = r));
    void submitPairCode(first, pairRequest(secret), { timeoutMs: 5000, onPending: (p) => seen(p) }).catch(() => undefined);
    const p1 = await firstPending;
    first.close();

    rig.clock.now += 60_000;
    const again = await dial(rig, kp, 'wss').opening;
    let seenAgain!: (p: PairReplyPending) => void;
    const secondPending = new Promise<PairReplyPending>((r) => (seenAgain = r));
    const reply = submitPairCode(again, pairRequest(secret), { timeoutMs: 5000, onPending: (p) => seenAgain(p) });
    expect(await secondPending).toEqual(p1);
    again.close();
    await reply.catch(() => undefined);

    // Approved while the device is away: its next handshake is a normal session.
    await rig.access.approvePairCode(view.id);
    expect((await dial(rig, kp, 'wss').opening).mode).toBe('normal');
  });

  test('a rejected claim answers pairing_rejected, a lapsed one pairing_code_expired', async () => {
    const rig = codeRig();
    const a = rig.access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'one' });
    const b = rig.access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'two' });

    const first = await dial(rig, generateX25519KeyPair(), 'wss').opening;
    const rejected = submitPairCode(first, pairRequest(a.secret), {
      timeoutMs: 5000,
      onPending: () => void rig.access.cancelPairCode(a.view.id),
    });
    expect(await rejected).toEqual({
      ok: false,
      error: PairingErrorCode.Rejected,
      message: expect.any(String),
      hubId: rig.identity.hubId,
    } as never);
    expect(rig.access.pairCodes.get(a.view.id)?.state).toBe('rejected');

    const second = await dial(rig, generateX25519KeyPair(), 'wss').opening;
    const lapsed = submitPairCode(second, pairRequest(b.secret), {
      timeoutMs: 5000,
      onPending: () => {
        rig.clock.now += PAIR_CODE_APPROVAL_MS;
        rig.access.pairCodes.prune();
      },
    });
    expect(await lapsed).toMatchObject({ ok: false, error: PairingErrorCode.CodeExpired });
    expect(rig.devices.list()).toEqual([]);
  });

  test("the pairing-only idle timeout gives way to the claim's decideBy while the device waits", async () => {
    const rig = codeRig({ pairingIdleMs: 250 });
    const { view, secret } = rig.access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'admin' });
    // Without a claim the idle timeout ends a pairing-only session.
    jest.useFakeTimers();
    const idle = dial(rig, generateX25519KeyPair(), 'wss');
    await idle.opening;
    jest.advanceTimersByTime(300);
    expect(await idle.closed).toBe(HublinkCloseReason.PairingTimeout);

    const d = dial(rig, generateX25519KeyPair(), 'wss');
    const sess = await d.opening;
    let waited!: () => void;
    const pendingSeen = new Promise<void>((r) => (waited = r));
    const reply = submitPairCode(sess, pairRequest(secret), { timeoutMs: 10_000, onPending: () => waited() });
    await pendingSeen;
    jest.advanceTimersByTime(750);
    expect(rig.server.activeSessionCount).toBe(1);
    jest.useRealTimers();
    await rig.access.approvePairCode(view.id);
    expect(await reply).toMatchObject({ ok: true, status: 'approved' });
  });

  test('an earlier client without a code still pairs by request over a relay while codes are on', async () => {
    const rig = codeRig();
    const sess = await dial(rig, generateX25519KeyPair(), 'relay').opening;
    const res = await submitHublinkPairRequest(sess, { deviceName: 'Old desktop' });
    expect(res).toMatchObject({ ok: true, hubId: rig.identity.hubId, request: { deviceName: 'Old desktop', deviceClass: 'desktop' } });
    expect(rig.access.listPendingPairRequests()).toHaveLength(1);
  });
});

describe('Remote port forwarding over bulk-lane forward stream', () => {
  test('pipes data bidirectionally for user with operate grant and enforces view/mobile refusal & live teardown', async () => {
    const access = new Access([
      { subject: 'op', tag: 'machine:m1', level: 'operate' },
      { subject: 'viewer', tag: 'machine:m1', level: 'view' },
    ]);
    let dialCalls = 0;
    let lastSignal: AbortSignal | undefined;
    const dialForward: ForwardDialer = async (machine, port, signal) => {
      dialCalls++;
      lastSignal = signal;
      expect(machine.id).toBe('m1');
      expect(port).toBe(5173);
      // Echo stream
      const echo = new PassThrough();
      return {
        readable: echo,
        writable: echo,
        close: () => echo.destroy(),
      };
    };

    const rig = makeTestRig({ access, dialForward });
    const opKp = generateX25519KeyPair();
    const opDev = rig.devices.register({ pubkey: opKp.publicKey, name: 'Op Mac', user: 'op', deviceClass: 'desktop' });
    const viewKp = generateX25519KeyPair();
    rig.devices.register({ pubkey: viewKp.publicKey, name: 'View Mac', user: 'viewer', deviceClass: 'desktop' });
    const mobKp = generateX25519KeyPair();
    rig.devices.register({ pubkey: mobKp.publicKey, name: 'Op Mobile', user: 'op', deviceClass: 'mobile' });

    // 1. Viewer denied (insufficient_level) and dialForward NOT called.
    const [cv, sv] = memoryTransportPair();
    const accV = rig.server.acceptTransport(sv, { relayed: true });
    const sessV = await openClientSession(cv, {
      hello: clientHello(),
      staticKeyPair: viewKp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await accV;
    cleanups.push(() => sessV.close());

    const fwV = openHublinkForward(sessV, 'm1', 5173);
    const vCancel = await new Promise<{ code: number; reason: string }>((r) => fwV.onCancel((code, reason) => r({ code, reason })));
    expect(vCancel.code).toBe(CancelCode.REFUSED);
    expect(vCancel.reason).toBe('insufficient_level');
    expect(dialCalls).toBe(0);

    // 2. Mobile denied (device_class_denied) and dialForward NOT called.
    const [cm, sm] = memoryTransportPair();
    const accM = rig.server.acceptTransport(sm, { relayed: true });
    const sessM = await openClientSession(cm, {
      hello: clientHello(),
      staticKeyPair: mobKp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await accM;
    cleanups.push(() => sessM.close());

    const fwM = openHublinkForward(sessM, 'm1', 5173);
    const mCancel = await new Promise<{ code: number; reason: string }>((r) => fwM.onCancel((code, reason) => r({ code, reason })));
    expect(mCancel.code).toBe(CancelCode.REFUSED);
    expect(mCancel.reason).toBe('device_class_denied');
    expect(dialCalls).toBe(0);

    // 3. Operator on desktop succeeds on bulk lane and echoes bytes.
    const [co, so] = memoryTransportPair();
    const accO = rig.server.acceptTransport(so, { relayed: true });
    const sessO = await openClientSession(co, {
      hello: clientHello(),
      staticKeyPair: opKp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await accO;
    cleanups.push(() => sessO.close());

    const fwO = openHublinkForward(sessO, 'm1', 5173);
    expect(fwO.sendLane).toBe('bulk');
    expect(fwO.recvLane).toBe('bulk');

    const received: Buffer[] = [];
    const gotData = new Promise<string>((resolve) => {
      fwO.onMessage((chunk) => {
        received.push(Buffer.from(chunk));
        const str = Buffer.concat(received).toString('utf8');
        if (str.length >= 11) resolve(str);
      });
    });
    await fwO.send(Buffer.from('hello world', 'utf8'));
    expect(await gotData).toBe('hello world');
    expect(dialCalls).toBe(1);
    expect(lastSignal?.aborted).toBe(false);

    // Revoking device tears down the active forward stream immediately.
    rig.devices.revoke(opDev.id);
    await waitFor('forward signal aborted', () => lastSignal?.aborted === true);
    expect(lastSignal?.aborted).toBe(true);
  });

  test('enforces live maxConcurrentForwards cap while tunnels remain open and frees slots on close', async () => {
    const access = new Access([{ subject: 'op', tag: 'machine:m1', level: 'operate' }]);
    let dialCalls = 0;
    let closedCount = 0;
    const dialForward: ForwardDialer = async () => {
      dialCalls++;
      const echo = new PassThrough();
      return {
        readable: echo,
        writable: echo,
        close: () => {
          closedCount++;
          echo.destroy();
        },
      };
    };

    const rig = makeTestRig({ access, dialForward, serverOpts: { maxConcurrentForwards: 2 } });
    const kp = generateX25519KeyPair();
    rig.devices.register({ pubkey: kp.publicKey, name: 'Op Mac', user: 'op', deviceClass: 'desktop' });

    const [c, s] = memoryTransportPair();
    const acc = rig.server.acceptTransport(s, { relayed: true });
    const sess = await openClientSession(c, {
      hello: clientHello(),
      staticKeyPair: kp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await acc;
    cleanups.push(() => sess.close());

    const echoOnce = async (stream: ReturnType<typeof openHublinkForward>, text: string) => {
      const got = new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        stream.onMessage((chunk) => {
          chunks.push(Buffer.from(chunk));
          const str = Buffer.concat(chunks).toString('utf8');
          if (str.length >= text.length) resolve(str);
        });
      });
      await stream.send(Buffer.from(text, 'utf8'));
      expect(await got).toBe(text);
    };

    // Open 2 live forward tunnels and confirm both stay active after dial completes.
    const fw1 = openHublinkForward(sess, 'm1', 5173);
    const fw2 = openHublinkForward(sess, 'm1', 5174);
    await echoOnce(fw1, 'one');
    await echoOnce(fw2, 'two');
    expect(dialCalls).toBe(2);

    // 3rd live forward exceeds maxConcurrentForwards=2 and is refused without dialing.
    const fw3 = openHublinkForward(sess, 'm1', 5175);
    const cancel3 = await new Promise<{ code: number; reason: string }>((r) => fw3.onCancel((code, reason) => r({ code, reason })));
    expect(cancel3.code).toBe(CancelCode.REFUSED);
    expect(cancel3.reason).toBe('too_many_forwards');
    expect(dialCalls).toBe(2);

    // Closing fw1 frees a slot so a new forward succeeds.
    fw1.cancel(CancelCode.CANCELLED, 'client done');
    await waitFor('fw1 closed', () => closedCount === 1);
    const fw4 = openHublinkForward(sess, 'm1', 5176);
    await echoOnce(fw4, 'four');
    expect(dialCalls).toBe(3);

    fw2.cancel(CancelCode.CANCELLED, 'done');
    fw4.cancel(CancelCode.CANCELLED, 'done');
  });

  test('sequential HTTP requests past maxConcurrentStreams (1024) retire hublink streams back to 0', async () => {
    const rig = makeTestRig();
    const kp = generateX25519KeyPair();
    rig.devices.register({ pubkey: kp.publicKey, name: 'Stress Mac', user: 'alice', deviceClass: 'desktop' });

    const [c, s] = memoryTransportPair();
    const acc = rig.server.acceptTransport(s, { relayed: true });
    const sess = await openClientSession(c, {
      hello: clientHello(),
      staticKeyPair: kp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await acc;
    cleanups.push(() => sess.close());

    const total = 1100;
    for (let i = 0; i < total; i++) {
      const res = await sendHublinkRequest(sess, {
        method: 'GET',
        url: 'https://hub.localhost/api/backend/config',
        headers: [['host', 'hub.localhost']],
      });
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }

    // Drain microtasks/event loop so both sides finish FIN retirement.
    await waitFor('streams retired', () => sess.mux.stats().openStreams === 0 && rig.server.openStreamCount === 0);
    expect(sess.mux.stats().openStreams).toBe(0);
    expect(rig.server.openStreamCount).toBe(0);
  });

  test('sendHublinkRequest slices large string and Uint8Array bodies into <= 64 KiB AUX_CHUNK frames', async () => {
    const chunkSizes: number[] = [];
    const rig = makeTestRig({
      // Deliberately set per-stream recv cap below the 5 MiB request body so an
      // unchunked body would immediately fail with OVERFLOW.
      serverOpts: { maxStreamRecvBytes: 1 * 1024 * 1024 },
      beforeRoutes: (hub) => {
        hub.http.app.post('/api/test-echo-size', async (c) => {
          const buf = new Uint8Array(await c.req.arrayBuffer());
          return c.json({ len: buf.byteLength, first: buf[0], last: buf[buf.byteLength - 1] });
        });
      },
    });
    const kp = generateX25519KeyPair();
    rig.devices.register({ pubkey: kp.publicKey, name: 'Big Body Mac', user: 'owner', deviceClass: 'desktop' });

    const [c, s] = memoryTransportPair();
    const acc = rig.server.acceptTransport(s, { relayed: true });
    const sess = await openClientSession(c, {
      hello: clientHello(),
      staticKeyPair: kp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await acc;
    cleanups.push(() => sess.close());

    // Spy on openStream to inspect every AUX_CHUNK payload size passed to trySend.
    const origOpen = sess.openStream.bind(sess);
    const spySess: HublinkSession = {
      ...sess,
      openStream(opts) {
        const st = origOpen(opts);
        const origTrySend = st.trySend.bind(st);
        st.trySend = (msg, sendOpts) => {
          if (sendOpts?.aux === AUX_CHUNK) chunkSizes.push(msg.byteLength);
          return origTrySend(msg, sendOpts);
        };
        return st;
      },
    };

    const host = `${rig.identity.hubId}.hub.veldr.localhost`;
    // 1. 5 MiB Uint8Array body
    const binLen = 5 * 1024 * 1024;
    const bin = new Uint8Array(binLen);
    bin[0] = 0x5a;
    bin[binLen - 1] = 0xa5;
    const resBin = await sendHublinkRequest(spySess, {
      method: 'POST',
      url: `https://${host}/api/test-echo-size`,
      headers: { Host: host },
      body: bin,
    });
    expect(resBin.status).toBe(200);
    expect(await resBin.json()).toEqual({ len: binLen, first: 0x5a, last: 0xa5 });
    expect(chunkSizes.length).toBeGreaterThan(70);
    expect(chunkSizes.every((n) => n > 0 && n <= 64 * 1024 && n <= MAX_BODY_CHUNK)).toBe(true);

    // 2. 5 MiB string body
    chunkSizes.length = 0;
    const str = 'A' + 'x'.repeat(binLen - 2) + 'Z';
    const resStr = await sendHublinkRequest(spySess, {
      method: 'POST',
      url: `https://${host}/api/test-echo-size`,
      headers: { Host: host },
      body: str,
    });
    expect(resStr.status).toBe(200);
    expect(await resStr.json()).toEqual({ len: binLen, first: 0x41, last: 0x5a });
    expect(chunkSizes.length).toBeGreaterThan(70);
    expect(chunkSizes.every((n) => n > 0 && n <= 64 * 1024 && n <= MAX_BODY_CHUNK)).toBe(true);
  });

  test('channel over default HublinkServer accepts >4 MiB messages (e.g. 7 MiB chat/image WS frame) without OVERFLOW', async () => {
    const rig = makeTestRig({
      beforeRoutes: (hub) => {
        hub.http.app.get('/api/test-big-ws', (c) => {
          const upgrade = c.env.upgrade;
          if (!upgrade) return c.text('no upgrade', 400);
          return upgrade((ch) => ({
            message(data) {
              ch.send(String(typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength));
            },
          }));
        });
      },
    });
    const kp = generateX25519KeyPair();
    rig.devices.register({ pubkey: kp.publicKey, name: 'Chat Mac', user: 'owner', deviceClass: 'desktop' });

    const [c, s] = memoryTransportPair();
    const acc = rig.server.acceptTransport(s, { relayed: true });
    const sess = await openClientSession(c, {
      hello: clientHello(),
      staticKeyPair: kp,
      serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
    });
    await acc;
    cleanups.push(() => sess.close());

    const host = `${rig.identity.hubId}.hub.veldr.localhost`;
    const bigText = 'm'.repeat(7 * 1024 * 1024);
    const echoedLen = await new Promise<string>((resolve, reject) => {
      const ch = openHublinkChannel(
        sess,
        { url: `https://${host}/api/test-big-ws`, headers: [['Host', host]] },
        {
          open() {
            ch.send(bigText);
          },
          message(data) {
            resolve(String(data));
            ch.close();
          },
          close(code, reason) {
            reject(new Error(`channel closed early (${code}): ${reason}`));
          },
        },
      );
    });
    expect(echoedLen).toBe(String(bigText.length));
  });

  test('partial req.body read that triggers Inbound pause does not deadlock >512 KiB response credit', async () => {
    const { client, server } = createMemoryTransportPair({ singlePipe: true });
    let serverStreamRecvBytesWhilePaused = 0;
    const serverMux = new Multiplexer(server, {
      role: 'responder',
      onStream(stream) {
        const open = JSON.parse(new TextDecoder().decode(stream.openPayload)) as {
          head: { method: string; url: string; headers: [string, string][]; body: boolean };
        };
        const port = new HublinkStreamPort('server', stream);
        void serveHublinkRequest(port, open.head, async (req) => {
          const reader = req.body!.getReader();
          const first = await reader.read();
          expect(first.done).toBe(false);
          // Let client fill server Inbound past hwm=32 so port.pause() activates while req.bodyUsed === true.
          await waitFor('server stream buffered while paused', () => stream.recvBufferedBytes > 0, 2000);
          serverStreamRecvBytesWhilePaused = stream.recvBufferedBytes;
          // Return >512 KiB (> WINDOW=8 chunks) response without cancelling req.body.
          const resStream = new ReadableStream<Uint8Array>({
            start(c) {
              for (let i = 0; i < 16; i++) c.enqueue(new Uint8Array(64 * 1024).fill(i & 0xff));
              c.close();
            },
          });
          return new Response(resStream, { status: 200 });
        });
      },
    });
    const clientMux = new Multiplexer(client, { role: 'initiator' });
    cleanups.push(() => {
      clientMux.close();
      serverMux.close();
    });

    const head = { method: 'POST', url: 'https://app.localhost/m/local/code/echo', headers: [] as [string, string][], body: true };
    const stream = clientMux.openStream({
      kind: 'upload',
      payload: new TextEncoder().encode(JSON.stringify({ t: 'request', head })),
    });
    const port = new HublinkStreamPort('client', stream);
    const reqBody = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 48; i++) c.enqueue(new Uint8Array(64 * 1024).fill(1));
        c.close();
      },
    });

    const res = await bridgeRequest(port, head, reqBody);
    const body = new Uint8Array(await res.arrayBuffer());
    expect(res.status).toBe(200);
    expect(body.byteLength).toBe(16 * 64 * 1024);
    expect(body[0]).toBe(0);
    expect(body[body.byteLength - 1]).toBe(15);
    expect(serverStreamRecvBytesWhilePaused).toBeGreaterThan(0);
  });

  test('full-duplex 3 MiB streaming echo preserves byte order and bounded backpressure without deadlock', async () => {
    const { client, server } = createMemoryTransportPair({ singlePipe: true });
    const serverMux = new Multiplexer(server, {
      role: 'responder',
      onStream(stream) {
        const open = JSON.parse(new TextDecoder().decode(stream.openPayload)) as {
          head: { method: string; url: string; headers: [string, string][]; body: boolean };
        };
        const port = new HublinkStreamPort('server', stream);
        void serveHublinkRequest(port, open.head, async (req) => {
          // Stream transformed req.body directly back as res.body (true full-duplex).
          const reader = req.body!.getReader();
          const echoed = new ReadableStream<Uint8Array>({
            async pull(c) {
              const { done, value } = await reader.read();
              if (done) {
                c.close();
                return;
              }
              c.enqueue(value);
            },
            cancel() {
              return reader.cancel();
            },
          });
          return new Response(echoed, { status: 200 });
        });
      },
    });
    const clientMux = new Multiplexer(client, { role: 'initiator' });
    cleanups.push(() => {
      clientMux.close();
      serverMux.close();
    });

    const chunkCount = 48;
    const chunkSize = 64 * 1024;
    const expected = new Uint8Array(chunkCount * chunkSize);
    for (let i = 0; i < chunkCount; i++) expected.fill((i * 7 + 3) & 0xff, i * chunkSize, (i + 1) * chunkSize);

    const head = { method: 'POST', url: 'https://app.localhost/m/local/code/echo', headers: [] as [string, string][], body: true };
    const stream = clientMux.openStream({
      kind: 'upload',
      payload: new TextEncoder().encode(JSON.stringify({ t: 'request', head })),
    });
    const port = new HublinkStreamPort('client', stream);
    let sentChunks = 0;
    const reqBody = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sentChunks >= chunkCount) {
          c.close();
          return;
        }
        const i = sentChunks++;
        c.enqueue(expected.subarray(i * chunkSize, (i + 1) * chunkSize));
      },
    });

    const res = await bridgeRequest(port, head, reqBody);
    await waitFor('client response buffered while paused', () => stream.recvBufferedBytes > 0);
    const received = new Uint8Array(await res.arrayBuffer());
    expect(received.byteLength).toBe(expected.byteLength);
    expect(Buffer.compare(received, expected)).toBe(0);
  });

  test('legacy client abort ({t:"abort"} + FIN without L1 CANCEL) aborts req.signal even while server Inbound is paused', async () => {
    const { client, server } = createMemoryTransportPair({ singlePipe: true });
    let serverAborted = false;
    let buffered = () => 0;
    let releaseHandler!: () => void;
    const handlerWait = new Promise<void>((r) => (releaseHandler = r));
    const serverMux = new Multiplexer(server, {
      role: 'responder',
      onStream(stream) {
        buffered = () => stream.recvBufferedBytes;
        const open = JSON.parse(new TextDecoder().decode(stream.openPayload)) as {
          head: { method: string; url: string; headers: [string, string][]; body: boolean };
        };
        const port = new HublinkStreamPort('server', stream);
        void serveHublinkRequest(port, open.head, async (req) => {
          req.signal.addEventListener('abort', () => {
            serverAborted = true;
            releaseHandler();
          });
          await handlerWait;
          return new Response('aborted', { status: 499 });
        });
      },
    });
    const clientMux = new Multiplexer(client, { role: 'initiator' });
    cleanups.push(() => {
      releaseHandler?.();
      clientMux.close();
      serverMux.close();
    });

    const head = { method: 'POST', url: 'https://app.localhost/api/m/local/upload', headers: [] as [string, string][], body: true };
    const stream = clientMux.openStream({
      kind: 'upload',
      payload: new TextEncoder().encode(JSON.stringify({ t: 'request', head })),
    });
    const port = new HublinkStreamPort('client', stream);
    // Push > hwm (32) chunks so server Inbound pauses MuxStream before handler reads req.body.
    for (let i = 0; i < 36; i++) port.post({ t: 'chunk', data: new Uint8Array(1024).fill(i) });
    await waitFor('server upload buffered while paused', () => buffered() > 0);
    // Pre-Plan-04 client abort(): sends { t: 'abort' } + FIN (port.close()), never L1 CANCEL.
    port.post({ t: 'abort' });
    port.close();

    await waitFor('legacy abort reaches server req.signal', () => serverAborted, 1000);
    expect(serverAborted).toBe(true);
  });
});
