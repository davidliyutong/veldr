// Supervised-mode Hublink tests (network !== undefined): listener desired-vs-actual,
// dynamic capability refresh, listenerClosed, publishRtc, surviving WSS preservation,
// reload-on-miss in admit(), synchronous disconnectDevice, and restored RTC adoption.
import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcError, RpcPeer, type BinaryPort, type Handlers } from '../../../packages/services/src/rpc.ts';
import {
  bindNetwork,
  network,
  ServiceMux,
  type HostControl,
  type ServiceEvent,
  type Supervisor,
  type WorkspaceControl,
} from '#shared/host/network.ts';
import { discard } from '#shared/lib/log.ts';
import { generateSelfSignedCert } from '#shared/proto/hublink-transports/cert.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { RemoteKey } from '../config/remote.ts';
import { waitFor } from '../testing.ts';
import { HubPublisher, PublishCloseReason } from './publisher.ts';
import { RemoteErrorCode } from './remote-types.ts';
import { saveCloudCredentials, type CloudFetch } from './cloud.ts';
import { testHublink } from './testing.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  bindNetwork(undefined);
});

function flushRpc() {
  return new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
}

function supervisedRig(
  handlers: Partial<Handlers<HostControl>> = {},
  opts: {
    flags?: Record<string, string>;
    offline?: boolean;
    headless?: boolean;
    strictFlags?: boolean;
    cloudFile?: string;
    fetch?: CloudFetch;
  } = {},
) {
  let wsRecv: ((chunk: Uint8Array) => void) | undefined;
  let wsClosed: (() => void) | undefined;
  let hostRecv: ((chunk: Uint8Array) => void) | undefined;
  let hostClosed: (() => void) | undefined;
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    wsClosed?.();
    hostClosed?.();
  };
  const wsPort: BinaryPort = {
    listen(recv, onEnd) {
      wsRecv = recv;
      wsClosed = onEnd;
    },
    send(chunk) {
      queueMicrotask(() => {
        if (!closed) hostRecv?.(chunk);
      });
    },
    close: end,
  };
  const hostPort: BinaryPort = {
    listen(recv, onEnd) {
      hostRecv = recv;
      hostClosed = onEnd;
    },
    send(chunk) {
      queueMicrotask(() => {
        if (!closed) wsRecv?.(chunk);
      });
    },
    close: end,
  };

  const calls: Array<{ method: string; input: unknown }> = [];
  const workspace: Supervisor = new RpcPeer(
    wsPort,
    { network: (ev, { bytes }) => network!.receive(ev, bytes) },
    { event: (ev) => network?.event(ev) },
  );
  const host = new RpcPeer<WorkspaceControl, HostControl, ServiceEvent, never>(hostPort, {
    loopback: () => ({ value: null }),
    catalog: () => ({ value: null }),
    claim: () => ({ value: { highest: 0, listeners: [] } }),
    ready: () => ({ value: null }),
    stdout: () => ({ value: null }),
    rtc(cmd, ctx) {
      calls.push({ method: 'rtc', input: cmd });
      return handlers.rtc ? handlers.rtc(cmd, ctx) : { value: null };
    },
    machine(cmd, ctx) {
      calls.push({ method: 'machine', input: cmd });
      return handlers.machine ? handlers.machine(cmd, ctx) : { value: null };
    },
    net(cmd, ctx) {
      calls.push({ method: 'net', input: cmd });
      if (handlers.net) return handlers.net(cmd, ctx);
      if (cmd.op === 'wss') return { value: { port: cmd.port || 9443 } };
      return { value: null };
    },
  });
  bindNetwork(workspace);

  const dir = tempDir('hl-sup-');
  const link = testHublink({ flags: opts.flags });
  const publisher = new HubPublisher({
    hublink: link.server,
    settings: link.settings,
    access: link.access,
    audit: link.audit,
    logger: discard,
    identity: link.identity,
    host: {
      nodeInstance: 'dev',
      selfSignedFile: join(dir, 'hub-wss.json'),
      cloudFile: opts.cloudFile ?? '',
      headless: opts.headless ?? false,
      strictFlags: opts.strictFlags ?? false,
      offline: opts.offline ?? false,
    },
    system: {
      platform: 'linux',
      execPath: '/opt/veldr/veldr',
      env: {},
      interfaces: () => ({}),
      hostname: () => 'hub.example',
      username: () => 'ann',
      socketPath: join(dir, 'client.sock'),
    },
    cloud: opts.fetch ? { fetch: opts.fetch } : undefined,
  });
  const unmount = link.mount(publisher);
  cleanups.push(async () => {
    await unmount();
    workspace.close();
    host.close();
  });
  return { ...link, publisher, host, calls, dir };
}

describe('HubPublisher supervised mode', () => {
  test('configures admission policy before binding SSH/WSS, then finalizes listeners and refreshes on plugin capability change', async () => {
    const r = supervisedRig();
    r.settings.set(RemoteKey.Ssh, '', 'on');
    r.settings.set(RemoteKey.WssListen, '', '127.0.0.1:0');
    await r.publisher.start();

    const ops = r.calls.map((c) => `${c.method}:${(c.input as { op: string }).op}`);
    const firstConfigure = ops.indexOf('net:configure');
    const socketBind = ops.indexOf('net:socket');
    const wssBind = ops.indexOf('net:wss');
    const lastConfigure = ops.lastIndexOf('net:configure');
    expect(firstConfigure).toBeGreaterThanOrEqual(0);
    expect(firstConfigure).toBeLessThan(socketBind);
    expect(firstConfigure).toBeLessThan(wssBind);
    expect(lastConfigure).toBeGreaterThan(wssBind);

    // First configure omits listeners (syncListeners: false); final configure includes both 1 and 2.
    expect((r.calls[firstConfigure]!.input as { listeners?: number[] }).listeners).toBeUndefined();
    expect((r.calls[lastConfigure]!.input as { listeners?: number[] }).listeners?.sort()).toEqual([1, 2]);

    // Removing a plugin with capabilities triggers a dynamic publishAdmission() refresh.
    const beforeCount = r.calls.filter((c) => c.method === 'net' && (c.input as { op: string }).op === 'configure').length;
    const browserPlugin = r.catalog.find((c) => 'declarations' in c && c.declarations().forward);
    expect(browserPlugin).toBeDefined();
    await r.hub.plugins.change({ remove: [browserPlugin!.manifest.id] });
    await flushRpc();
    await r.publisher.reconcile();
    const afterConfigures = r.calls.filter((c) => c.method === 'net' && (c.input as { op: string }).op === 'configure');
    expect(afterConfigures.length).toBeGreaterThan(beforeCount);
    const caps = (afterConfigures.at(-1)!.input as { config: { hello: { caps: string[] } } }).config.hello.caps;
    expect(caps).not.toContain('forward');
  });

  test('listenerClosed(2) clears WSS status, sets WssListenDenied, notifies remote, and reconciles Cloud', async () => {
    const r = supervisedRig();
    r.settings.set(RemoteKey.WssListen, '', '127.0.0.1:0');
    await r.publisher.start();
    expect(r.publisher.status().wss.listening).toBe(true);

    const events: string[] = [];
    r.access.onChange((ev) => events.push(ev.kind));
    let cloudReconciled = 0;
    const origReconcile = r.publisher.cloud.reconcile.bind(r.publisher.cloud);
    r.publisher.cloud.reconcile = async (cfg) => {
      cloudReconciled++;
      return origReconcile(cfg);
    };

    r.host.notify({ op: 'listenerClosed', listener: 2, reason: 'accept_failed' });
    await waitFor('listenerClosed handled', () => !r.publisher.status().wss.listening);

    expect(r.publisher.status().wss.listening).toBe(false);
    expect(r.publisher.status().wss.error).toBe(RemoteErrorCode.WssListenDenied);
    expect(events).toContain('remote');
    expect(cloudReconciled).toBeGreaterThanOrEqual(1);
  });

  test('applySsh closes sessions with ssh_disabled before awaiting stopListening', async () => {
    const r = supervisedRig();
    const kp = generateX25519KeyPair();
    const dev = r.devices.register({ pubkey: kp.publicKey, name: 'Desk', user: 'owner', deviceClass: 'desktop' });
    r.settings.set(RemoteKey.Ssh, '', 'on');
    await r.publisher.start();

    r.host.notify({
      op: 'connected',
      listener: 1,
      session: 10,
      identity: {
        mode: 'normal',
        transportKind: 'socket',
        proto: 1,
        api: 7,
        caps: [],
        peerBuild: 'cli',
        deviceId: dev.id,
        handshakeHash: null,
        peerStaticPubKey: [...kp.publicKey],
        verifyKey: null,
      },
      remote: null,
      relayed: true,
    });
    await flushRpc();
    expect(r.server.activeSessionCount).toBe(1);

    r.calls.length = 0;
    r.settings.set(RemoteKey.Ssh, '', 'off');
    await r.publisher.reconcile();

    const closeIdx = r.calls.findIndex(
      (c) =>
        c.method === 'net' &&
        (c.input as { op: string; session?: number; reason?: string }).op === 'close' &&
        (c.input as { session?: number }).session === 10 &&
        (c.input as { reason?: string }).reason === PublishCloseReason.SshDisabled,
    );
    const stopIdx = r.calls.findIndex(
      (c) =>
        c.method === 'net' &&
        (c.input as { op: string; listener?: number }).op === 'stop' &&
        (c.input as { listener?: number }).listener === 1,
    );
    expect(closeIdx).toBeGreaterThanOrEqual(0);
    expect(stopIdx).toBeGreaterThan(closeIdx);
  });

  test('publishRtc normalizes URL, omits when empty/offline/unsigned-in, isolates errors, and unpublishes on logout', async () => {
    let failRtc = true;
    const cloudDir = tempDir('hl-cloud-');
    const cloudFile = join(cloudDir, 'hub-cloud.json');
    saveCloudCredentials(cloudFile, {
      url: 'https://cloud.example',
      registration: 'reg-secret',
      registrationId: 'reg-1',
      user: { id: 'u1', username: 'ann', email: null, displayName: null },
      savedAt: Date.now(),
    });

    const fetchStub: CloudFetch = async (url) => {
      if (url.endsWith('/session')) {
        return Response.json({ token: 'tok', expiresAt: Date.now() + 60_000 });
      }
      return Response.json({ ok: true });
    };

    const r = supervisedRig(
      {
        rtc(cmd) {
          if (cmd.op === 'publish' && failRtc) throw new RpcError('rtc_down');
          return { value: null };
        },
      },
      { cloudFile, fetch: fetchStub },
    );

    // 1. Even if publishRtc throws, apply() still runs final publishAdmission().
    r.settings.set(RemoteKey.CloudUrl, '', 'https://cloud.example///');
    r.settings.set(RemoteKey.CloudPublish, '', true);
    await r.publisher.start();
    const firstPublish = r.calls.find((c) => c.method === 'rtc' && (c.input as { op: string }).op === 'publish');
    expect(firstPublish?.input).toEqual({ op: 'publish', url: 'https://cloud.example' });
    const configures = r.calls.filter((c) => c.method === 'net' && (c.input as { op: string }).op === 'configure');
    expect(configures.length).toBeGreaterThanOrEqual(2);

    // 2. Successful publishRtc followed by logout() explicitly sends url: undefined.
    failRtc = false;
    r.calls.length = 0;
    await r.publisher.reconcile();
    expect(r.calls.some((c) => c.method === 'rtc' && (c.input as { op: string; url?: string }).url === 'https://cloud.example')).toBe(true);

    r.calls.length = 0;
    await r.publisher.cloud.logout();
    const unpub = r.calls.filter((c) => c.method === 'rtc' && (c.input as { op: string }).op === 'publish');
    expect(unpub.some((c) => (c.input as { url?: string }).url === undefined)).toBe(true);

    // 2b. registrationExpired() also explicitly sends url: undefined.
    const cloudFile2 = join(cloudDir, 'hub-cloud-exp.json');
    saveCloudCredentials(cloudFile2, {
      url: 'https://cloud.example',
      registration: 'reg-secret',
      registrationId: 'reg-2',
      user: { id: 'u1', username: 'ann', email: null, displayName: null },
      savedAt: Date.now(),
    });
    const rExp = supervisedRig({}, { cloudFile: cloudFile2, fetch: fetchStub });
    rExp.settings.set(RemoteKey.CloudUrl, '', 'https://cloud.example');
    rExp.settings.set(RemoteKey.CloudPublish, '', true);
    await rExp.publisher.start();
    rExp.calls.length = 0;
    (rExp.publisher.cloud as unknown as { registrationExpired(): void }).registrationExpired();
    await flushRpc();
    expect(
      rExp.calls.some(
        (c) =>
          c.method === 'rtc' &&
          (c.input as { op: string; url?: string }).op === 'publish' &&
          (c.input as { url?: string }).url === undefined,
      ),
    ).toBe(true);

    // 3. Offline hub never publishes RTC URL.
    const rOffline = supervisedRig({}, { offline: true, cloudFile });
    rOffline.settings.set(RemoteKey.CloudUrl, '', 'https://cloud.example');
    rOffline.settings.set(RemoteKey.CloudPublish, '', true);
    await rOffline.publisher.start();
    const offPubs = rOffline.calls.filter((c) => c.method === 'rtc' && (c.input as { op: string }).op === 'publish');
    expect(offPubs.every((c) => (c.input as { url?: string }).url === undefined)).toBe(true);
  });

  test('preserves surviving Rust WSS listener 2 on workspace restart when operator cert is transiently unreadable', async () => {
    const r = supervisedRig({}, { strictFlags: true, flags: { 'wss-listen': '127.0.0.1:9443' } });
    const certPath = join(r.dir, 'op-cert.pem');
    const keyPath = join(r.dir, 'op-key.pem');
    r.settings.set(RemoteKey.WssCert, '', certPath);
    r.settings.set(RemoteKey.WssKey, '', keyPath);

    // Simulate claim() reporting a surviving WSS listener 2 from before workspace restart.
    network!.remember({ highest: 0, listeners: [{ listener: 2, kind: 'wss', host: '127.0.0.1', port: 9443 }] });
    await r.publisher.start();

    expect(r.publisher.status().wss).toMatchObject({
      listening: true,
      bound: 'wss://127.0.0.1:9443/hublink',
      error: RemoteErrorCode.WssCertUnreadable,
    });
    const finalConfigure = r.calls.filter((c) => c.method === 'net' && (c.input as { op: string }).op === 'configure').at(-1)!;
    expect((finalConfigure.input as { listeners?: number[] }).listeners).toContain(2);

    // Once the operator cert becomes readable, checkCert reloads it and reconciles Cloud.
    const cert = generateSelfSignedCert({ dnsNames: ['reloaded.example'] });
    writeFileSync(certPath, cert.certPem);
    writeFileSync(keyPath, cert.keyPem);
    let cloudReconciled = 0;
    const origReconcile = r.publisher.cloud.reconcile.bind(r.publisher.cloud);
    r.publisher.cloud.reconcile = async (cfg) => {
      cloudReconciled++;
      return origReconcile(cfg);
    };
    (r.publisher as unknown as { checkCert(): void }).checkCert();
    await r.publisher.reconcile();

    expect(r.publisher.status().wss).toMatchObject({
      listening: true,
      cert: { dnsNames: ['reloaded.example'] },
    });
    expect(r.publisher.status().wss.error).toBeUndefined();
    expect(cloudReconciled).toBeGreaterThanOrEqual(1);
  });

  test('admit() reloads stale PairedDevices cache on miss, accepts Rust-admitted relay even if TS policy lags, and disconnectDevice finishes ServiceMux synchronously', async () => {
    const r = supervisedRig();
    await r.publisher.start();
    // Simulate a device missing from TS cache until reload() runs.
    const kp = generateX25519KeyPair();
    let reloaded = false;
    let addedId = '';
    const origReload = r.devices.reload.bind(r.devices);
    r.devices.reload = () => {
      reloaded = true;
      const dev = r.devices.register({ pubkey: kp.publicKey, name: 'Late', user: 'owner', deviceClass: 'desktop' });
      addedId = dev.id;
      origReload();
    };
    // Precompute deterministic device id by registering in a separate check via reload stub:
    // Actually register before reload, hide it from get() until reload() runs.
    const realDev = r.devices.register({ pubkey: kp.publicKey, name: 'Late', user: 'owner', deviceClass: 'desktop' });
    addedId = realDev.id;
    let hidden = true;
    const origGet = r.devices.get.bind(r.devices);
    r.devices.get = (id) => (hidden && id === addedId ? undefined : origGet(id));
    r.devices.reload = () => {
      reloaded = true;
      hidden = false;
    };

    // Keep TS policy.relay === false to verify Rust-admitted relayed session is not wrongly rejected.
    r.server.setPolicy({ relay: false });
    await r.server.listen(join(r.dir, 'client.sock'));

    r.host.notify({
      op: 'connected',
      listener: 1,
      session: 77,
      identity: {
        mode: 'normal',
        transportKind: 'socket',
        proto: 1,
        api: 7,
        caps: [],
        peerBuild: 'cli',
        deviceId: addedId,
        handshakeHash: null,
        peerStaticPubKey: [...kp.publicKey],
        verifyKey: null,
      },
      remote: null,
      relayed: true,
    });
    await flushRpc();
    expect(reloaded).toBe(true);
    expect(r.server.activeSessionCount).toBe(1);

    // Supervised disconnectDevice synchronously finishes ServiceMux without issuing a duplicate net:close RPC.
    r.calls.length = 0;
    const closedCount = r.server.disconnectDevice(addedId);
    expect(closedCount).toBe(1);
    expect(r.server.activeSessionCount).toBe(0);
    expect(r.calls.filter((c) => c.method === 'net' && (c.input as { op: string }).op === 'close')).toEqual([]);
    // Verify ServiceNetwork removed session 77 immediately.
    await expect(
      network!.receive(
        {
          op: 'open',
          session: 77,
          stream: 1,
          kind: 'request',
          sendLane: 'control',
          recvLane: 'control',
          stats: {
            openStreams: 0,
            openingStreams: 0,
            sessionRecvBytes: 0,
            sessionReassemblyBytes: 0,
            framesSent: { control: 0, events: 0, bulk: 0 },
            framesRecv: { control: 0, events: 0, bulk: 0 },
          },
        },
        new Uint8Array(),
      ),
    ).rejects.toThrow('unknown session');
  });

  test('restored RTC sessions on listener 3 are adopted into CloudRtcBridge', async () => {
    const cloudDir = tempDir('hl-rtc-restored-');
    const cloudFile = join(cloudDir, 'hub-cloud.json');
    const kp = generateX25519KeyPair();
    const pubkeyHex = Buffer.from(kp.publicKey).toString('hex');
    saveCloudCredentials(cloudFile, {
      url: 'https://cloud.example',
      registration: 'reg-secret',
      registrationId: 'reg-1',
      user: { id: 'u1', username: 'ann', email: null, displayName: null },
      savedAt: Date.now(),
      cloudDevices: { [pubkeyHex]: { id: 'cdev-42', pairingId: 'p-1' } },
    });

    // Simulate Cloud transiently unreachable during workspace restart: existing RTC listener & sessions survive.
    const offlineFetch: CloudFetch = async () => {
      throw new Error('cloud unreachable');
    };
    const r = supervisedRig({}, { cloudFile, offline: false, fetch: offlineFetch });
    const dev = r.devices.register({ pubkey: kp.publicKey, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    r.settings.set(RemoteKey.CloudUrl, '', 'https://cloud.example');
    r.settings.set(RemoteKey.CloudPublish, '', true);
    await r.publisher.start();

    r.host.notify({
      op: 'connected',
      listener: 3,
      session: 99,
      identity: {
        mode: 'normal',
        transportKind: 'rtc',
        proto: 1,
        api: 7,
        caps: [],
        peerBuild: 'pwa',
        deviceId: dev.id,
        handshakeHash: null,
        peerStaticPubKey: [...kp.publicKey],
        verifyKey: null,
      },
      remote: 'cloud:cdev-42',
      relayed: false,
    });
    await flushRpc();

    expect(r.server.activeSessionCount).toBe(1);
    expect(r.publisher.cloud.status().activeSessions).toBe(1);

    // Closing Cloud connector closes the adopted restored RTC session too.
    r.calls.length = 0;
    await r.publisher.cloud.close();
    await flushRpc();
    expect(r.publisher.cloud.status().activeSessions).toBe(0);
    expect(r.calls).toContainEqual({ method: 'net', input: { op: 'close', session: 99, reason: 'server_shutdown' } });
    expect(ServiceMux).toBeDefined();
  });
});
