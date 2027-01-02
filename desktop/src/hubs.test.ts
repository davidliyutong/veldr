import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, readFile, mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  asBytes,
  serveHublinkChannel as serveChannel,
  serveHublinkRequest as serveRequest,
  type ChannelHead,
  type Port,
  type RequestHead,
} from '../../backend/shared/proto/hublink/bridge';
import {
  acceptServerSession,
  CancelCode,
  createMemoryTransportPair,
  deriveSessionVerifyKey,
  generateX25519KeyPair,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  openClientSession,
  type Hello,
  type HublinkSession,
  type MuxStream,
  type Transport,
  type X25519KeyPair,
} from '../../backend/shared/proto/hublink/index';
import { WssEndpointServer, connectWssTransport } from '../../backend/shared/proto/hublink-transports/wss';
import { writeAtomic, type SafeStorage } from './unlockStore';
import {
  DEVICE_KEY_FILE,
  DeviceKeyStore,
  formatRemoteAgentNotification,
  HubKeyMismatchError,
  HubsStore,
  parseRevokedCloseReason,
  RemoteHubManager,
  runSystemSshPair,
  type SshPairCommandResult,
} from './hubs';
import { CloudStore, cloudRouteId } from './hubs/cloudStore';
import { channels } from './bridge';
import { extended } from './extended';
import { createIpcRouter, type IpcEventLike, type IpcWebContentsLike } from './ipcContract';
import { APP_ORIGIN, HUB_DIR_PREFIX, remoteHubOrigin, remoteHubPartition } from './origin';
import { serveRemoteHub } from './protocol';
import { openRelay, relayKey } from './relay';
import { DownloadRecords, type DownloadsHost } from './downloads';
import { RemoteForwardsManager } from './remoteForwards';
import { AUX_JSON } from '../../backend/shared/proto/hublink/bridgewire';
import { HublinkStreamPort } from '../../backend/shared/proto/hublink/streamport';
import { RemoteWindowRouter, sendHublinkRequest, type RemoteSessionSnapshot } from './remoteRouter';
import { RemoteVaultRouter } from './remoteVault';
import { proofMac, verifier } from './verify';
import { HUB_BIN } from '../../backend/shared/lib/brand';

function fakeSafeStorage(available = true): SafeStorage {
  const prefix = Buffer.from('ENC:');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.concat([prefix, Buffer.from(plain, 'utf8')]),
    decryptString: (buf) => {
      assert.ok(buf.subarray(0, prefix.length).equals(prefix), 'expected encrypted blob');
      return buf.subarray(prefix.length).toString('utf8');
    },
  };
}

function makeServerHello(overrides: Partial<Hello> = {}): Hello {
  return {
    proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
    api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
    caps: ['forward.stream', 'vault.verify.session', 'pair.request'],
    build: 'test-hub-1.0',
    ...overrides,
  };
}

/** Server-side hublink harness speaking the exact wire framing of
 * `backend/kernel/hublink/{bridge,forward,server}.ts` over real Noise IK memory transports. */
interface MockRemoteHub {
  readonly hubId: string;
  readonly keyPair: X25519KeyPair;
  readonly pubkeyHex: string;
  readonly requests: Array<{ method: string; path: string; headers: Record<string, string>; body: string }>;
  readonly channels: Array<{ path: string; received: string[]; closed: boolean; send: (msg: unknown) => void; close: () => void }>;
  readonly forwardRequests: Array<{ m: string; port: number }>;
  readonly pairRequests: Array<Record<string, unknown>>;
  lastServerSession?: HublinkSession;
  waitForChannel(
    path: string,
  ): Promise<{ path: string; received: string[]; closed: boolean; send: (msg: unknown) => void; close: () => void }>;
  acceptTransport(
    transport: Transport,
    opts?: {
      hello?: Hello;
      authorize?: (peerPub: Uint8Array) => 'normal' | 'pairing' | 'revoked';
      onHttp?: (req: { method: string; path: string; body: string }) => Response | Promise<Response>;
      onForward?: (stream: MuxStream, m: string, port: number) => void;
    },
  ): Promise<HublinkSession>;
}

function createMockRemoteHub(hubId: string): MockRemoteHub {
  const keyPair = generateX25519KeyPair();
  const pubkeyHex = Buffer.from(keyPair.publicKey).toString('hex');
  const requests: MockRemoteHub['requests'] = [];
  const channels: MockRemoteHub['channels'] = [];
  const channelWaiters: Array<{ path: string; resolve: (ch: MockRemoteHub['channels'][number]) => void }> = [];
  const forwardRequests: MockRemoteHub['forwardRequests'] = [];
  const pairRequests: MockRemoteHub['pairRequests'] = [];

  const mock: MockRemoteHub = {
    hubId,
    keyPair,
    pubkeyHex,
    requests,
    channels,
    forwardRequests,
    pairRequests,
    waitForChannel(path) {
      const existing = channels.find((c) => c.path === path);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => channelWaiters.push({ path, resolve }));
    },
    async acceptTransport(transport, opts) {
      let authMode: 'normal' | 'pairing' = 'normal';
      const serverSession = await acceptServerSession(transport, {
        hello: opts?.hello ?? makeServerHello(),
        staticKeyPair: keyPair,
        lookupDevice: (peerPub) => {
          const decision = opts?.authorize?.(peerPub) ?? 'normal';
          if (decision === 'revoked') return { status: 'revoked' };
          if (decision === 'pairing') {
            authMode = 'pairing';
            return { status: 'unknown', allowPairing: true };
          }
          authMode = 'normal';
          return { status: 'ok', deviceId: 'dev-1' };
        },
        mux: {
          onStream: (stream) => {
            const rawOpen = Buffer.from(stream.openPayload).toString('utf8');
            if (authMode === 'pairing') {
              try {
                const req = JSON.parse(rawOpen) as Record<string, unknown>;
                pairRequests.push(req);
                const reply = {
                  ok: true,
                  hubId,
                  request: {
                    id: 'pr-test-1',
                    pubkey: Buffer.from(serverSession.peerStaticPubKey ?? new Uint8Array(32)).toString('hex'),
                    deviceName: String(req.deviceName ?? 'Desktop'),
                    deviceClass: 'desktop',
                    createdAt: Date.now(),
                    expiresAt: Date.now() + 86_400_000,
                  },
                };
                stream.trySend(Buffer.from(JSON.stringify(reply), 'utf8'), { aux: AUX_JSON });
                stream.end();
              } catch {
                stream.cancel(CancelCode.PROTOCOL_ERROR, 'bad pair request');
              }
              return;
            }

            if (stream.kind === 'request' || stream.kind === 'upload' || stream.kind === 'download') {
              const parsed = JSON.parse(rawOpen) as { t: string; head: RequestHead };
              const port = new HublinkStreamPort('server', stream);
              void serveRequest(port, parsed.head, async (req) => {
                const u = new URL(req.url);
                const body = await req.text();
                const hdrs: Record<string, string> = {};
                req.headers.forEach((v, k) => {
                  hdrs[k] = v;
                });
                requests.push({ method: req.method, path: u.pathname + u.search, headers: hdrs, body });
                if (opts?.onHttp) return opts.onHttp({ method: req.method, path: u.pathname + u.search, body });
                return Response.json({ hub: hubId, path: u.pathname });
              });
              return;
            }

            if (stream.kind === 'channel') {
              const parsed = JSON.parse(rawOpen) as { t: string; head: ChannelHead };
              const port = new HublinkStreamPort('server', stream);
              const path = new URL(parsed.head.url).pathname;
              void serveChannel(port, parsed.head, async (_req, upgrade) =>
                upgrade((ch) => {
                  const entry = {
                    path,
                    received: [] as string[],
                    closed: false,
                    send: (m: unknown) => ch.send(typeof m === 'string' ? m : JSON.stringify(m)),
                    close: () => ch.close(),
                  };
                  channels.push(entry);
                  for (const w of channelWaiters.splice(0)) {
                    if (w.path === path) w.resolve(entry);
                    else channelWaiters.push(w);
                  }
                  return {
                    message: (data) => {
                      if (typeof data === 'string') {
                        entry.received.push(data);
                        ch.send(`${hubId}:${data}`);
                      } else ch.send(asBytes(data));
                    },
                    close: () => {
                      entry.closed = true;
                    },
                  };
                }),
              );
              return;
            }

            if (stream.kind === 'forward') {
              assert.equal(stream.sendLane, 'bulk');
              assert.equal(stream.recvLane, 'bulk');
              const meta = JSON.parse(rawOpen) as { t?: string; m?: string; port?: number };
              if (typeof meta.m !== 'string' || typeof meta.port !== 'number') {
                stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid forward open');
                return;
              }
              forwardRequests.push({ m: meta.m, port: meta.port });
              if (opts?.onForward) {
                opts.onForward(stream, meta.m, meta.port);
                return;
              }
              stream.onEnd(() => stream.end());
              stream.onMessage((payload) => {
                const prefix = Buffer.from(`[${hubId}]`);
                stream.trySend(Buffer.concat([prefix, Buffer.from(payload)]));
              });
            }
          },
        },
      });
      mock.lastServerSession = serverSession;
      return serverSession;
    },
  };
  return mock;
}

function makeLocalMockHub(localTag = 'local-builtin'): {
  requests: Array<{ method: string; path: string; origin: string }>;
  channels: string[];
  localHub: {
    request(req: Request, origin: string | undefined): Promise<Response>;
    connect(head: ChannelHead, end: unknown): Promise<void>;
  };
} {
  const requests: Array<{ method: string; path: string; origin: string }> = [];
  const channels: string[] = [];
  return {
    requests,
    channels,
    localHub: {
      async request(req: Request) {
        const u = new URL(req.url);
        requests.push({ method: req.method, path: u.pathname + u.search, origin: u.origin });
        return Response.json({ hub: localTag, path: u.pathname });
      },
      async connect(head: ChannelHead, end: unknown) {
        const path = new URL(head.url).pathname;
        channels.push(path);
        void serveChannel(end as Port, head, async (_req, upgrade) =>
          upgrade((ch) => ({
            message: (data) => {
              if (typeof data === 'string') ch.send(`${localTag}:${data}`);
            },
          })),
        );
      },
    },
  };
}

function makeFakePortPair(): [Port, Port] {
  let aMsg: ((d: unknown) => void) | undefined;
  let aClose: (() => void) | undefined;
  let bMsg: ((d: unknown) => void) | undefined;
  let bClose: (() => void) | undefined;
  const qa: unknown[] = [];
  const qb: unknown[] = [];
  let closed = false;
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    queueMicrotask(() => {
      aClose?.();
      bClose?.();
    });
  };
  const a: Port = {
    post: (m) => {
      if (closed) return;
      if (bMsg) bMsg(m);
      else qb.push(m);
    },
    listen: (m, c) => {
      aMsg = m;
      aClose = c;
      while (qa.length) m(qa.shift());
      if (closed) queueMicrotask(c);
    },
    close: closeBoth,
  };
  const b: Port = {
    post: (m) => {
      if (closed) return;
      if (aMsg) aMsg(m);
      else qa.push(m);
    },
    listen: (m, c) => {
      bMsg = m;
      bClose = c;
      while (qb.length) m(qb.shift());
      if (closed) queueMicrotask(c);
    },
    close: closeBoth,
  };
  return [a, b];
}

function tcpExchange(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    sock.on('connect', () => {
      sock.end(payload);
    });
    sock.setTimeout(5000, () => sock.destroy(Error('forward did not close')));
    sock.on('data', (d) => {
      chunks.push(typeof d === 'string' ? Buffer.from(d) : d);
    });
    sock.on('error', (err) => {
      reject(err);
    });
    sock.on('close', () => {
      if (chunks.length === 0) reject(new Error('closed_without_data'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Device Key Store & safeStorage
// ---------------------------------------------------------------------------
test('DeviceKeyStore generates & persists X25519 keypair via safeStorage (0600) and fails closed if unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-devkey-'));
  try {
    const unavailable = new DeviceKeyStore(dir, fakeSafeStorage(false));
    assert.equal(await unavailable.loadOrCreate(), null);

    const store1 = new DeviceKeyStore(dir, fakeSafeStorage(true));
    const id1 = await store1.loadOrCreate();
    assert.ok(id1);
    assert.equal(id1.publicKeyHex.length, 64);
    assert.equal(id1.keyPair.publicKey.length, 32);
    assert.equal(id1.keyPair.privateKey.length, 32);

    if (process.platform !== 'win32') {
      const st = await stat(join(dir, DEVICE_KEY_FILE));
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Reloading from disk recovers the exact same keypair.
    const store2 = new DeviceKeyStore(dir, fakeSafeStorage(true));
    const id2 = await store2.load();
    assert.ok(id2);
    assert.equal(id2.publicKeyHex, id1.publicKeyHex);
    assert.deepEqual(id2.keyPair.privateKey, id1.keyPair.privateKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DeviceKeyStore & RemoteHubManager never touch prepareKeychain or safeStorage on startup or listSnapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-lazy-kc-'));
  try {
    const makeSpySafe = () => {
      const base = fakeSafeStorage(true);
      const calls = { available: 0, encrypt: 0, decrypt: 0 };
      const safe: SafeStorage = {
        isEncryptionAvailable: () => (calls.available++, base.isEncryptionAvailable()),
        encryptString: (plain) => (calls.encrypt++, base.encryptString(plain)),
        decryptString: (buf) => (calls.decrypt++, base.decryptString(buf)),
      };
      return { safe, calls };
    };

    // 1. No device-key.json and 0 remote hubs: start(), listSnapshot(), load(), readPublicKeyHex() touch nothing.
    let prepareCalls = 0;
    const spy1 = makeSpySafe();
    const mgrEmpty = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: spy1.safe,
      appVersion: '1.0.0-test',
      prepareKeychain: async () => {
        prepareCalls++;
        return { use: true };
      },
    });
    await mgrEmpty.start();
    const emptySnap = await mgrEmpty.listSnapshot('local');
    assert.equal(emptySnap.devicePubkey, '');
    assert.deepEqual(emptySnap.hubs, []);
    assert.equal(await mgrEmpty.deviceKeys.load(), null);
    assert.equal(await mgrEmpty.deviceKeys.readPublicKeyHex(), '');
    assert.equal(prepareCalls, 0);
    assert.deepEqual(spy1.calls, { available: 0, encrypt: 0, decrypt: 0 });
    mgrEmpty.dispose();

    // 1b. Calling listSnapshot() BEFORE start() loads hubs.json single-flight without false catalogError: true.
    const dirPre = await mkdtemp(join(tmpdir(), 'hubs-pre-start-'));
    try {
      const mgrMissing = new RemoteHubManager({
        userDataDir: dirPre,
        safeStorage: fakeSafeStorage(true),
        appVersion: '1.0.0-test',
      });
      const missingSnap = await mgrMissing.listSnapshot('local');
      assert.equal(missingSnap.catalogError, undefined);
      assert.deepEqual(missingSnap.hubs, []);
      mgrMissing.dispose();

      await writeFile(
        join(dirPre, 'hubs.json'),
        JSON.stringify({
          version: 1,
          hubs: [{ id: 'lab', name: 'Lab', pubkey: 'aa'.repeat(32), address: { kind: 'ssh', target: 'lab' }, notifications: false }],
        }),
        { mode: 0o600 },
      );
      const mgrEarly = new RemoteHubManager({
        userDataDir: dirPre,
        safeStorage: fakeSafeStorage(true),
        appVersion: '1.0.0-test',
      });
      let loadCalls = 0;
      const origLoad = mgrEarly.store.load.bind(mgrEarly.store);
      mgrEarly.store.load = () => {
        loadCalls++;
        return origLoad();
      };
      const [earlySnap] = await Promise.all([mgrEarly.listSnapshot('local'), mgrEarly.start()]);
      assert.equal(loadCalls, 1);
      assert.equal(earlySnap.catalogError, undefined);
      assert.equal(earlySnap.hubs.length, 1);
      assert.equal(earlySnap.hubs[0]?.id, 'lab');
      mgrEarly.dispose();
    } finally {
      await rm(dirPre, { recursive: true, force: true });
    }

    // 2. Corrupt device-key.json: load() and loadOrCreate() return null without touching keychain.
    await writeFile(join(dir, DEVICE_KEY_FILE), '{not-json', { mode: 0o600 });
    let corruptPrepare = 0;
    const spyCorrupt = makeSpySafe();
    const corruptStore = new DeviceKeyStore(dir, spyCorrupt.safe, {
      prepare: async () => {
        corruptPrepare++;
        return { use: true };
      },
    });
    assert.equal(await corruptStore.readPublicKeyHex(), '');
    assert.equal(await corruptStore.load(), null);
    assert.equal(await corruptStore.loadOrCreate(), null);
    assert.equal(corruptPrepare, 0);
    assert.deepEqual(spyCorrupt.calls, { available: 0, encrypt: 0, decrypt: 0 });
    await rm(join(dir, DEVICE_KEY_FILE));

    // 3. Persist a valid device-key.json, then verify fresh start() & listSnapshot() read plaintext pubkey only.
    const seeded = await new DeviceKeyStore(dir, fakeSafeStorage(true)).loadOrCreate();
    assert.ok(seeded);

    let seededPrepare = 0;
    const spy2 = makeSpySafe();
    const mgrWithKey = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: spy2.safe,
      appVersion: '1.0.0-test',
      prepareKeychain: async () => {
        seededPrepare++;
        return { use: true };
      },
    });
    await mgrWithKey.start();
    const snapWithKey = await mgrWithKey.listSnapshot('local');
    assert.equal(snapWithKey.devicePubkey, seeded.publicKeyHex);
    assert.equal(mgrWithKey.deviceKeys.cachedPublicKeyHex(), seeded.publicKeyHex);
    assert.equal(seededPrepare, 0);
    assert.deepEqual(spy2.calls, { available: 0, encrypt: 0, decrypt: 0 });

    // 4. With a paired hub that has notifications disabled, start() & listSnapshot() still never touch keychain.
    const hubsStore = new HubsStore(dir);
    await hubsStore.upsert({
      id: 'quiet-hub',
      name: 'Quiet Hub',
      address: { kind: 'ssh', target: 'dev@quiet' },
      pubkey: '33'.repeat(32),
      notifications: false,
    });
    let quietPrepare = 0;
    const spy3 = makeSpySafe();
    const mgrQuiet = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: spy3.safe,
      appVersion: '1.0.0-test',
      prepareKeychain: async () => {
        quietPrepare++;
        return { use: true };
      },
    });
    await mgrQuiet.start();
    const quietSnap = await mgrQuiet.listSnapshot('local');
    assert.equal(quietSnap.devicePubkey, seeded.publicKeyHex);
    assert.equal(quietSnap.hubs.length, 1);
    assert.equal(quietPrepare, 0);
    assert.deepEqual(spy3.calls, { available: 0, encrypt: 0, decrypt: 0 });

    // Explicit load() decrypts the private key using prepare + safeStorage on demand.
    const loaded = await mgrQuiet.deviceKeys.load();
    assert.ok(loaded);
    assert.deepEqual(loaded.keyPair.privateKey, seeded.keyPair.privateKey);
    assert.equal(quietPrepare, 1);
    assert.equal(spy3.calls.decrypt, 1);
    assert.equal(spy3.calls.encrypt, 0);

    mgrWithKey.dispose();
    mgrQuiet.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. hubs.json 0600, unknown address.kind preservation, and pubkey pinning
// ---------------------------------------------------------------------------
test('HubsStore writes 0600, preserves unknown future address kinds untouched, and locks pinned pubkeys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-store-'));
  try {
    const pk1 = '11'.repeat(32);
    const pk2 = '22'.repeat(32);
    const pk3 = '33'.repeat(32);
    const pkFuture = '44'.repeat(32);
    const pin = `sha256/${Buffer.alloc(32, 5).toString('base64')}`;
    const bin = '/Applications/Hub.app/Contents/Resources/bin/hub';

    const initial = {
      version: 1,
      hubs: [
        {
          id: 'hub-ssh',
          name: 'SSH Box',
          address: { kind: 'ssh', target: 'dev@box', instance: 'work', binary: bin },
          pubkey: pk1,
          notifications: true,
        },
        { id: 'hub-wss', name: 'WSS Relay', address: { kind: 'wss', url: 'wss://hub.example/ws', spkiPin: pin }, pubkey: pk2 },
        // Dropped: plaintext ws://, credentials in the URL, a pin of another form, a relative binary.
        { id: 'hub-ws', name: 'Plain', address: { kind: 'wss', url: 'ws://hub.example/ws' }, pubkey: pk2 },
        { id: 'hub-cred', name: 'Cred', address: { kind: 'wss', url: 'wss://u:p@hub.example/ws' }, pubkey: pk2 },
        { id: 'hub-pin', name: 'Pin', address: { kind: 'wss', url: 'wss://hub.example/ws', spkiPin: 'sha256/abc' }, pubkey: pk2 },
        { id: 'hub-bin', name: 'Bin', address: { kind: 'ssh', target: 'dev@box', binary: 'bin/hub' }, pubkey: pk1 },
        { id: 'hub-rtc', name: 'RTC Peer', address: { kind: 'rtc', hubId: 'hub-rtc', cloudUrl: 'https://cloud.example' }, pubkey: pk3 },
        {
          id: 'hub-future',
          name: 'Quantum Link',
          address: { kind: 'quic-v9', endpoint: 'quic://future.invalid:9999', extraFlag: true },
          pubkey: pkFuture,
        },
      ],
    };
    const store = new HubsStore(dir);
    await writeFile(store.file, JSON.stringify(initial, null, 2), { mode: 0o600 });

    const loaded = await store.load();
    assert.equal(store.connectionRecord('hub-ssh'), undefined);
    assert.deepEqual(
      loaded.map((h) => h.id),
      ['hub-ssh', 'hub-wss', 'hub-rtc', 'hub-future'],
    );
    assert.deepEqual(store.get('hub-ssh')?.address, { kind: 'ssh', target: 'dev@box', instance: 'work', binary: bin });
    assert.deepEqual(store.get('hub-wss')?.address, { kind: 'wss', url: 'wss://hub.example/ws', spkiPin: pin });
    assert.deepEqual(store.get('hub-future')?.address, {
      kind: 'quic-v9',
      endpoint: 'quic://future.invalid:9999',
      extraFlag: true,
    });

    await assert.rejects(store.patchMetadata('hub-ssh', { notifications: false }));
    await writeFile(store.file, JSON.stringify({ version: 1, hubs: loaded }));
    await store.load();
    assert.deepEqual(store.connectionRecord('hub-ssh'), store.get('hub-ssh'));
    assert.equal(store.connectionRecord('hub-future'), undefined);
    // Mutate another hub and save: unknown future hub & fields MUST remain untouched, file mode stays 0600.
    await store.patchMetadata('hub-ssh', { notifications: false });
    if (process.platform !== 'win32') {
      const st = await stat(store.file);
      assert.equal(st.mode & 0o777, 0o600);
    }

    const reloaded = new HubsStore(dir);
    await reloaded.load();
    assert.deepEqual(reloaded.get('hub-future')?.address, {
      kind: 'quic-v9',
      endpoint: 'quic://future.invalid:9999',
      extraFlag: true,
    });
    assert.equal(reloaded.get('hub-ssh')?.notifications, false);

    // Re-pairing the same hubId with a DIFFERENT pubkey must fail with HubKeyMismatchError!
    await assert.rejects(
      () =>
        reloaded.upsert({
          id: 'hub-ssh',
          name: 'MITM Box',
          address: { kind: 'ssh', target: 'dev@box' },
          pubkey: 'ff'.repeat(32),
        }),
      (err: unknown) => err instanceof HubKeyMismatchError,
    );
    assert.equal(reloaded.get('hub-ssh')?.pubkey, pk1);
    await assert.rejects(
      () =>
        reloaded.upsert({
          id: 'hub-rtc',
          name: 'Different route',
          address: { kind: 'ssh', target: 'dev@box' },
          pubkey: pk3,
        }),
      HubKeyMismatchError,
    );
    assert.equal(reloaded.get('hub-rtc')?.address.kind, 'rtc');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Catalog integrity and explicit hub partition cleanup
// ---------------------------------------------------------------------------
test('startup preserves partitions and refuses writes with an incomplete hub catalog', async () => {
  const work = { id: 'work', name: 'Work', pubkey: 'aa'.repeat(32), address: { kind: 'ssh', target: 'work' }, notifications: true };
  const partial = JSON.stringify({ version: 1, hubs: [work, { ...work, pubkey: 'bb'.repeat(32) }] });
  for (const raw of ['{', '{"version":2,"hubs":[]}', '{"version":1,"hubs":[{}]}', partial, ' '.repeat(262145), undefined]) {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-incomplete-'));
    const dials: string[] = [];
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: 'test',
      dialTransport: (_address, { hubId }) => {
        dials.push(hubId);
        throw new Error('unexpected dial');
      },
    });
    try {
      const part = join(dir, 'Partitions', 'hub-work');
      await mkdir(part, { recursive: true });
      await writeFile(join(part, 'sentinel'), 'kept');
      if (raw !== undefined) await writeFile(mgr.store.file, raw);
      await mgr.start();
      const { catalogError, hubs } = await mgr.listSnapshot('local');
      assert.equal(catalogError, true);
      if (raw === partial) {
        assert.equal(hubs[0]?.name, work.name);
        assert.equal(hubs[0]?.supportedAddress, true);
        assert.equal(mgr.store.connectionRecord(work.id), undefined);
        mgr.attachWindow('main', work.id);
        assert.equal((await mgr.connect(work.id)).state, 'disconnected');
        assert.equal(await mgr.reconnect(work.id), false);
        assert.equal(await mgr.setNotifications(work.id, false), false);
        assert.equal(await mgr.removeHub(work.id), false);
      }
      assert.deepEqual(dials, []);
      assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept');
      await assert.rejects(mgr.store.upsert(work));
      if (raw !== undefined) assert.equal(await readFile(mgr.store.file, 'utf8'), raw);
    } finally {
      mgr.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('a new pairing cannot claim a retained partition or the contents of a linked parent', async () => {
  for (const scenario of ['unlisted', 'late', 'alias', 'linked-parent'] as const) {
    const dir = await mkdtemp(join(tmpdir(), 'pair-origin-'));
    try {
      const store = new HubsStore(dir);
      const parent = join(dir, 'Partitions');
      const original = '{"version":1,"hubs":[]}';
      if (scenario !== 'late') await writeFile(store.file, original);
      await store.load();
      const outside = join(dir, 'other');
      await mkdir(outside);
      const link = async (name: string) => symlink(outside, name, process.platform === 'win32' ? 'junction' : 'dir');
      if (scenario === 'linked-parent') await link(parent);
      else {
        await mkdir(parent);
        const part = join(parent, 'hub-work');
        if (scenario === 'alias') await link(part);
        else await mkdir(part);
        await writeFile(join(part, 'sentinel'), 'kept');
      }
      await assert.rejects(
        store.upsert({
          id: scenario === 'late' ? 'another' : 'work',
          name: 'New',
          pubkey: 'aa'.repeat(32),
          address: { kind: 'ssh', target: 'work' },
        }),
      );
      if (scenario !== 'linked-parent') assert.equal(await readFile(join(parent, 'hub-work', 'sentinel'), 'utf8'), 'kept');
      if (scenario === 'late') await assert.rejects(stat(store.file));
      else assert.equal(await readFile(store.file, 'utf8'), original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('cleanup decisions count outcomes without recording hub identity, paths or exceptions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-decisions-'));
  try {
    const observations: unknown[] = [];
    const store = new HubsStore(dir, (entry) => {
      observations.push(entry);
      throw new Error('observer');
    });
    for (const id of ['sensitive-a', 'sensitive-b', 'sensitive-c']) {
      await store.upsert({ id, name: id, pubkey: 'ab'.repeat(32), address: { kind: 'ssh', target: id } });
      await mkdir(join(dir, 'Partitions', 'hub-' + id), { recursive: true });
      await store.remove(id, {
        detach: async () => {},
        clear: async () => {
          if (id !== 'sensitive-c') throw new Error(id);
        },
      });
    }
    assert.deepEqual(observations, [
      { catalog: 'complete', outcome: 'cleanup_failed', count: 1 },
      { catalog: 'complete', outcome: 'cleanup_failed', count: 2 },
      { catalog: 'complete', outcome: 'removed', count: 1 },
    ]);
    assert.doesNotMatch(JSON.stringify(observations), /sensitive|hub-decisions/);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('re-pairing or replacing the catalog while windows close revokes cleanup', async () => {
  for (const change of ['pair', 'disk']) {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-reuse-'));
    try {
      const store = new HubsStore(dir);
      const rec = await store.upsert({ id: 'work', name: 'Work', pubkey: 'ab'.repeat(32), address: { kind: 'ssh', target: 'work' } });
      const partition = join(dir, 'Partitions', 'hub-work');
      await mkdir(partition, { recursive: true });
      await writeFile(join(partition, 'sentinel'), 'kept');
      let cleared = false;
      await store.remove('work', {
        detach: async () => {
          if (change === 'pair') await store.upsert(rec);
          else await writeFile(store.file, '{');
        },
        clear: async () => {
          cleared = true;
        },
      });
      assert.equal(cleared, false);
      assert.equal(store.writable, change === 'pair');
      assert.equal(await readFile(join(partition, 'sentinel'), 'utf8'), 'kept');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('a removal prepared before a same-id pairing cannot remove the newer record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-repeat-'));
  try {
    const store = new HubsStore(dir);
    const record = await store.upsert({ id: 'work', name: 'Work', pubkey: 'ab'.repeat(32), address: { kind: 'ssh', target: 'work' } });
    const removal = store.prepareRemoval(record.id)!;
    await store.upsert(record);
    assert.equal(removal.current(), false);
    assert.equal(await removal.commit(), false);
    assert.equal(store.get(record.id)?.pubkey, record.pubkey);
    assert.equal((await store.load()).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unpair never clears a replacement directory at the same path', async () => {
  for (const phase of ['detach', 'clear', 'alias']) {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-swap-'));
    try {
      const store = new HubsStore(dir);
      await store.upsert({ id: 'work', name: 'Work', pubkey: 'cd'.repeat(32), address: { kind: 'ssh', target: 'work' } });
      const part = join(dir, 'Partitions', 'hub-work');
      await mkdir(part, { recursive: true });
      const swap = async () => {
        await rename(part, join(dir, 'original'));
        await mkdir(part);
        await writeFile(join(part, 'sentinel'), 'kept');
      };
      if (phase === 'alias') {
        await rename(part, join(dir, 'original'));
        await writeFile(join(dir, 'original', 'sentinel'), 'kept');
        await symlink(join(dir, 'original'), part, process.platform === 'win32' ? 'junction' : 'dir');
      }
      let cleared = 0;
      await store.remove('work', {
        detach: async () => {
          if (phase === 'detach') await swap();
        },
        clear: async () => {
          cleared++;
          if (phase === 'clear') await swap();
        },
      });
      assert.equal(cleared, phase === 'clear' ? 1 : 0);
      assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('explicit hub partition removal preserves other hubs and refuses symlinks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-orphan-'));
  try {
    const store = new HubsStore(dir);
    for (const id of ['symlink-escape', 'stale-hub']) {
      await store.upsert({ id, name: id, pubkey: 'aa'.repeat(32), address: { kind: 'ssh', target: 'work' } });
    }
    const partDir = join(dir, 'Partitions');
    await mkdir(join(partDir, `${HUB_DIR_PREFIX}kept-hub`), { recursive: true });
    await mkdir(join(partDir, `${HUB_DIR_PREFIX}stale-hub`), { recursive: true });
    await mkdir(join(partDir, 'app'), { recursive: true });
    await mkdir(join(partDir, 'profile-work'), { recursive: true });

    const outside = join(dir, 'outside-target');
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(partDir, `${HUB_DIR_PREFIX}symlink-escape`), process.platform === 'win32' ? 'junction' : 'dir');

    const cleared: string[] = [];
    for (const id of ['symlink-escape', 'stale-hub']) {
      assert.equal(
        await store.remove(id, {
          detach: async () => {},
          clear: async () => {
            cleared.push(id);
          },
        }),
        true,
      );
    }
    assert.deepEqual(cleared, ['stale-hub']);

    await stat(join(partDir, `${HUB_DIR_PREFIX}kept-hub`));
    await stat(join(partDir, 'app'));
    await stat(join(partDir, 'profile-work'));
    await stat(outside);
    await assert.rejects(() => stat(join(partDir, `${HUB_DIR_PREFIX}stale-hub`)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unreadable hub catalog (permission error, symlink, invalid UTF-8, or mid-cleanup corruption) preserves partitions', async () => {
  const work = { id: 'work', name: 'Work', pubkey: 'aa'.repeat(32), address: { kind: 'ssh' as const, target: 'work' } };
  const modes: Array<'symlink' | 'dir' | 'invalid-utf8' | 'eacces'> =
    process.platform === 'win32' ? ['dir', 'invalid-utf8'] : ['symlink', 'dir', 'invalid-utf8'];
  if (process.platform !== 'win32' && process.getuid?.() !== 0) modes.push('eacces');

  for (const mode of modes) {
    const dir = await mkdtemp(join(tmpdir(), `hubs-unreadable-${mode}-`));
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: 'test',
    });
    try {
      const part = join(dir, 'Partitions', 'hub-work');
      await mkdir(part, { recursive: true });
      await writeFile(join(part, 'sentinel'), 'kept');

      if (mode === 'symlink') {
        const target = join(dir, 'real-hubs.json');
        await writeFile(target, JSON.stringify({ version: 1, hubs: [work] }));
        await symlink(target, mgr.store.file);
      } else if (mode === 'dir') {
        await mkdir(mgr.store.file);
      } else if (mode === 'invalid-utf8') {
        await writeFile(mgr.store.file, Buffer.from([0xff, 0xfe, 0xfd]));
      } else {
        await writeFile(mgr.store.file, JSON.stringify({ version: 1, hubs: [work] }));
        await chmod(mgr.store.file, 0o000);
      }

      await mgr.start();
      assert.equal(mgr.store.status, 'unreadable', mode);
      assert.equal(mgr.store.writable, false, mode);
      assert.equal((await mgr.listSnapshot('local')).catalogError, true, mode);
      assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept', mode);
      await assert.rejects(mgr.store.upsert(work));
    } finally {
      if (mode === 'eacces') await chmod(mgr.store.file, 0o600).catch(() => {});
      mgr.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Catalog becoming unreadable between session clear and directory removal must retain the partition.
  const dir = await mkdtemp(join(tmpdir(), 'hubs-unreadable-clear-'));
  try {
    const observations: Array<{ catalog: string; outcome: string }> = [];
    const store = new HubsStore(dir, (d) => observations.push({ catalog: d.catalog, outcome: d.outcome }));
    await store.upsert(work);
    const part = join(dir, 'Partitions', 'hub-work');
    await mkdir(part, { recursive: true });
    await writeFile(join(part, 'sentinel'), 'kept');
    let cleared = 0;
    await store.remove('work', {
      detach: async () => {},
      clear: async () => {
        cleared++;
        await writeFile(store.file, Buffer.from([0xff, 0xfe, 0xfd]));
      },
    });
    assert.equal(cleared, 1);
    assert.equal(store.status, 'unreadable');
    assert.equal(store.writable, false);
    assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept');
    assert.ok(observations.some((o) => o.outcome === 'catalog_changed' && o.catalog === 'unreadable'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stale HubsStore writer and identical-bytes external replacement cannot overwrite newer hubs or reclaim partitions', async () => {
  const work = { id: 'work', name: 'Work', pubkey: 'aa'.repeat(32), address: { kind: 'ssh' as const, target: 'work' } };
  const lab = { id: 'lab', name: 'Lab', pubkey: 'bb'.repeat(32), address: { kind: 'ssh' as const, target: 'lab' } };
  const other = { id: 'other', name: 'Other', pubkey: 'cc'.repeat(32), address: { kind: 'ssh' as const, target: 'other' } };

  // 1. Two-writer stale snapshot: storeB cannot overwrite storeA's newer active hub or reclaim partitions.
  {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-stale-writer-'));
    try {
      const storeA = new HubsStore(dir);
      const storeB = new HubsStore(dir);
      await storeA.upsert(work);
      await storeB.load();

      await storeA.upsert(lab);
      await mkdir(join(dir, 'Partitions', 'hub-work'), { recursive: true });
      await mkdir(join(dir, 'Partitions', 'hub-lab'), { recursive: true });
      await writeFile(join(dir, 'Partitions', 'hub-work', 'sentinel'), 'work-kept');
      await writeFile(join(dir, 'Partitions', 'hub-lab', 'sentinel'), 'lab-kept');

      await assert.rejects(storeB.upsert(other), /hub catalog unavailable or changed/);
      assert.equal(storeB.writable, false);
      await assert.rejects(storeB.patchMetadata('work', { name: 'Stale' }));
      assert.equal(await storeB.remove('work', { detach: async () => {}, clear: async () => {} }), false);

      const verify = new HubsStore(dir);
      const records = await verify.load();
      assert.deepEqual(
        records.map((r) => r.id),
        ['work', 'lab'],
      );
      assert.equal(await readFile(join(dir, 'Partitions', 'hub-work', 'sentinel'), 'utf8'), 'work-kept');
      assert.equal(await readFile(join(dir, 'Partitions', 'hub-lab', 'sentinel'), 'utf8'), 'lab-kept');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 2. External atomic replacement with IDENTICAL JSON bytes (new inode) right after rename (before read-back)
  //    or during detach/clear revokes cleanup and invalidates the catalog snapshot.
  for (const phase of ['before-readback', 'detach', 'clear'] as const) {
    const dir = await mkdtemp(join(tmpdir(), `hubs-same-bytes-${phase}-`));
    try {
      const observations: string[] = [];
      let armBeforeReadback = false;
      const replaceWithIdenticalBytes = async () => {
        const bytes = await readFile(store.file, 'utf8');
        const tmp = `${store.file}.external`;
        await writeFile(tmp, bytes, { mode: 0o600 });
        await rename(tmp, store.file);
      };
      const store = new HubsStore(
        dir,
        (d) => observations.push(d.outcome),
        phase === 'before-readback'
          ? async (file, body, random, beforeCommit) => {
              const written = await writeAtomic(file, body, random, beforeCommit);
              if (armBeforeReadback) await replaceWithIdenticalBytes();
              return written;
            }
          : undefined,
      );
      await store.upsert(work);
      const part = join(dir, 'Partitions', 'hub-work');
      await mkdir(part, { recursive: true });
      await writeFile(join(part, 'sentinel'), 'kept');
      armBeforeReadback = true;

      let cleared = 0;
      await store.remove('work', {
        detach: async () => {
          if (phase === 'detach') await replaceWithIdenticalBytes();
        },
        clear: async () => {
          cleared++;
          if (phase === 'clear') await replaceWithIdenticalBytes();
        },
      });
      assert.equal(cleared, phase === 'clear' ? 1 : 0, phase);
      assert.equal(store.writable, false, phase);
      assert.equal(store.status, 'invalid', phase);
      assert.ok(observations.includes('catalog_changed'), phase);
      assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept', phase);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 3. Superseded in-flight pairSsh racing with removeHub cannot write a stale record back.
  {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-stale-pair-'));
    const { promise: pairHold, resolve: releasePair } = Promise.withResolvers<void>();
    const { promise: pairEntered, resolve: markPairEntered } = Promise.withResolvers<void>();
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: 'test',
      runSshPair: async () => {
        markPairEntered();
        await pairHold;
        return { code: 0, stdout: JSON.stringify({ hubId: 'work', pubkey: work.pubkey }), stderr: '' };
      },
    });
    try {
      await mgr.start();
      await mgr.store.upsert(work);
      const stalePair = mgr.pairSsh({ target: 'dev@work', name: 'Stale' });
      await pairEntered;
      assert.equal(await mgr.removeHub('work'), true);
      releasePair();
      const pairRes = await stalePair;
      assert.equal(pairRes.ok, false);
      assert.equal(mgr.store.get('work'), undefined);
    } finally {
      mgr.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('disposing RemoteHubManager or failing detach during removeHub retains partition, and re-pairing during onRemoved blocks cleanup', async () => {
  const work = { id: 'work', name: 'Work', pubkey: 'aa'.repeat(32), address: { kind: 'ssh' as const, target: 'work' } };
  const other = { id: 'other', name: 'Other', pubkey: 'bb'.repeat(32), address: { kind: 'ssh' as const, target: 'other' } };

  // 1. Disposing while removeHub commit is queued behind another store edit aborts before writing hubs.json or touching partition.
  {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-dispose-queued-'));
    let onRemovedCalls = 0;
    let clearCalls = 0;
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: 'test',
      onRemoved: () => {
        onRemovedCalls++;
      },
      clearHubSession: () => {
        clearCalls++;
      },
    });
    try {
      await mgr.start();
      await mgr.store.upsert(work);
      await mgr.store.upsert(other);
      const part = join(dir, 'Partitions', 'hub-work');
      await mkdir(part, { recursive: true });
      await writeFile(join(part, 'sentinel'), 'kept');

      const pendingEdit = mgr.store.patchMetadata('other', { name: 'Other Updated' });
      const removing = mgr.removeHub('work');
      mgr.dispose();
      await pendingEdit;

      assert.equal(await removing, false);
      assert.equal(onRemovedCalls, 0);
      assert.equal(clearCalls, 0);
      assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept');
      const reloaded = await new HubsStore(dir).load();
      assert.ok(
        reloaded.some((r) => r.id === 'work'),
        'hubs.json still contains work',
      );
    } finally {
      mgr.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 2. Disposing during onRemoved skips clearHubSession and retains partition.
  {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-dispose-detach-'));
    let clearCalls = 0;
    const observations: string[] = [];
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: 'test',
      onPartitionDecision: (d) => observations.push(d.outcome),
      onRemoved: async () => {
        mgr.dispose();
      },
      clearHubSession: () => {
        clearCalls++;
      },
    });
    try {
      await mgr.start();
      await mgr.store.upsert(work);
      const part = join(dir, 'Partitions', 'hub-work');
      await mkdir(part, { recursive: true });
      await writeFile(join(part, 'sentinel'), 'kept');

      await mgr.removeHub('work');
      assert.equal(clearCalls, 0);
      assert.ok(observations.includes('cleanup_failed'));
      assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept');
    } finally {
      mgr.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 3. Throwing in onRemoved aborts before clearHubSession and retains partition.
  {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-detach-throw-'));
    let clearCalls = 0;
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: 'test',
      onRemoved: async () => {
        throw new Error('window close failed');
      },
      clearHubSession: () => {
        clearCalls++;
      },
    });
    try {
      await mgr.start();
      await mgr.store.upsert(work);
      const part = join(dir, 'Partitions', 'hub-work');
      await mkdir(part, { recursive: true });
      await writeFile(join(part, 'sentinel'), 'kept');

      await assert.rejects(mgr.removeHub('work'), /window close failed/);
      assert.equal(clearCalls, 0);
      assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept');
    } finally {
      mgr.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 4. Re-pairing the same hub via RemoteHubManager.pairSsh during onRemoved revokes partition cleanup.
  {
    const dir = await mkdtemp(join(tmpdir(), 'hubs-repair-onremoved-'));
    const remote = createMockRemoteHub('work');
    let clearCalls = 0;
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: 'test',
      runSshPair: async () => ({
        code: 0,
        stdout: JSON.stringify({ hubId: remote.hubId, pubkey: remote.pubkeyHex }),
        stderr: '',
      }),
      dialTransport: async () => {
        const { client, server } = createMemoryTransportPair();
        void remote.acceptTransport(server, { authorize: () => 'normal' }).catch(() => {});
        return client;
      },
      onRemoved: async () => {
        const rePaired = await mgr.pairSsh({ target: 'dev@work', name: 'Work Re-paired' });
        assert.equal(rePaired.ok, true);
      },
      clearHubSession: () => {
        clearCalls++;
      },
    });
    try {
      await mgr.start();
      await mgr.store.upsert({ ...work, pubkey: remote.pubkeyHex });
      const part = join(dir, 'Partitions', 'hub-work');
      await mkdir(part, { recursive: true });
      await writeFile(join(part, 'sentinel'), 'kept');

      await mgr.removeHub('work');
      assert.equal(clearCalls, 0);
      assert.equal(await readFile(join(part, 'sentinel'), 'utf8'), 'kept');
      assert.equal(mgr.store.get('work')?.pubkey, remote.pubkeyHex);
    } finally {
      mgr.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 4. SSH Pairing, MITM pubkey mismatch rejection, P6 dial-only pair request,
//    Multi-hub background notifications, & Hub removal cleanup
// ---------------------------------------------------------------------------
test('Cloud tries trusted WSS in order with its own Noise key. Removing it never disturbs the direct session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-cloud-'));
  const remote = createMockRemoteHub('lab');
  const session = {
    url: 'https://example.org/self',
    user: { id: 'u', username: 'ann', email: null, displayName: null },
    savedAt: 1,
    token: 'private-account-token',
  };
  const id = cloudRouteId(session, remote.hubId);
  const device = generateX25519KeyPair();
  const key = Buffer.from(device.publicKey).toString('hex');
  const secret = Buffer.from(device.privateKey).toString('hex');
  const peers = new Map<string, string>();
  const dials: string[] = [];
  let acknowledged = false;
  let cloudRequests = 0;
  let reject = false;
  let advertisedId = remote.hubId;
  const opts = {
    userDataDir: dir,
    appVersion: 'test',
    safeStorage: fakeSafeStorage(),
    cloudNetwork: {
      fetch: async () => {
        cloudRequests++;
        return Response.json({}, { status: 401 });
      },
    },
  };
  const manager = new RemoteHubManager({
    ...opts,
    dialTransport: (address, { hubId }) => {
      if (address.kind !== 'wss') throw new Error('Only WSS expected');
      dials.push(address.url);
      assert.equal(address.spkiPin, undefined);
      if (address.url.includes('offline')) throw new Error('unreachable');
      const { client, server } = createMemoryTransportPair();
      void remote
        .acceptTransport(server, {
          authorize: (pub) => {
            peers.set(hubId, Buffer.from(pub).toString('hex'));
            return reject ? 'revoked' : 'normal';
          },
          onHttp: ({ method, path }) => {
            if (method === 'GET' && path === '/api/devices')
              return Response.json({ hubId: advertisedId, devices: [{ id: 'registered', pubkey: key }] });
            return Response.json({ ok: acknowledged }, { status: acknowledged ? 200 : 409 });
          },
        })
        .catch(() => {});
      return Object.assign(client, { kind: 'wss' as const });
    },
  });
  try {
    const store = new CloudStore(opts);
    store.save('account', session);
    store.save(id, {
      secret,
      hubKey: remote.pubkeyHex,
      route: id,
      deviceId: 'cloud-device',
      pairingId: 'ps1',
      endpoints: [
        { kind: 'wss', priority: 20, url: 'wss://reachable.test/hublink' },
        { kind: 'wss', priority: 10, url: 'wss://offline.test/hublink' },
        { kind: 'wss', priority: 1, url: 'wss://user:password@unsafe.test/hublink' },
        { kind: 'wss', priority: 30, url: 'wss://unused.test/hublink' },
      ],
    });
    await manager.start();
    const record = { name: 'Lab', pubkey: remote.pubkeyHex, notifications: false };
    await manager.store.upsert({ ...record, id: remote.hubId, address: { kind: 'wss', url: 'wss://direct.test/hublink' } });
    await manager.store.upsert({ ...record, id, address: { kind: 'rtc', cloudUrl: session.url, hubId: remote.hubId } });
    const direct = await manager.ensureConnected('lab');
    assert.equal(direct.state, 'connected');
    assert.equal((await manager.ensureConnected(id)).state, 'connected');
    assert.deepEqual(dials, ['wss://direct.test/hublink', 'wss://offline.test/hublink', 'wss://reachable.test/hublink']);
    assert.equal(peers.get(id), key);
    assert.notEqual(peers.get('lab'), key);
    const snap = await manager.listSnapshot('lab');
    assert.equal(snap.hubs.length, 2);
    assert.equal(snap.hubs[1]?.transport, 'wss');
    const manifest = await readFile(join(dir, 'hubs.json'), 'utf8');
    assert.ok(!manifest.includes(secret) && !manifest.includes(session.token));
    if (process.platform !== 'win32') {
      for (const file of ['cloud-account.bin', 'cloud-' + id + '.bin']) assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
    }
    assert.deepEqual(await manager.cloudCommand({ action: 'remove', id }), { phase: 'error', error: 'cloud_revoke_failed' });
    assert.ok(manager.store.get(id));
    assert.deepEqual(JSON.parse(remote.requests.at(-1)!.body), { deviceId: 'cloud-device', pairingId: 'ps1' });
    manager.snapshot(id).session!.close('idle');
    advertisedId = 'another-hub';
    assert.equal((await manager.ensureConnected(id)).state, 'key_mismatch');
    advertisedId = remote.hubId;
    reject = true;
    assert.equal((await manager.ensureConnected(id)).state, 'revoked');
    assert.ok(!dials.some((url) => url.includes('unused')));
    assert.equal(cloudRequests, 0);
    reject = false;
    acknowledged = true;
    assert.deepEqual(await manager.cloudCommand({ action: 'remove', id }), { phase: 'removed' });
    assert.equal(manager.snapshot('lab').session, direct.session);
    assert.deepEqual(
      manager.store.list().map((h) => h.id),
      ['lab'],
    );
    assert.equal(direct.session!.mux.closed, false);
    assert.ok(await store.account());
    await assert.rejects(store.device(id, remote.pubkeyHex), { code: 'pairing_changed' });
  } finally {
    manager.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('RemoteHubManager handles SSH pairing, MITM key mismatch rejection, P6 pair request, notifications, and full removal cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-mgr-'));
  try {
    const remote = createMockRemoteHub('lab-hub');
    const mitm = createMockRemoteHub('lab-hub'); // Different keypair!
    let dialMitm = false;
    let revokedOnServer = false;
    const clearedPartitions: string[] = [];
    const removeOrder: string[] = [];
    const agentEvents: Array<{ hubId: string; machine: string; data: Record<string, unknown>; sound: boolean }> = [];

    await mkdir(join(dir, 'Partitions', `${HUB_DIR_PREFIX}orphan-1`), { recursive: true });
    const seedStore = new HubsStore(dir);
    await writeFile(
      seedStore.file,
      JSON.stringify({
        version: 1,
        hubs: [
          {
            id: 'future-hub',
            name: 'Future Hub',
            address: { kind: 'carrier-pigeon-v2', coop: 'north' },
            pubkey: 'aa'.repeat(32),
          },
        ],
      }),
      { mode: 0o600 },
    );

    const { promise: gotAgentEvent, resolve: resolveAgentEvent } = Promise.withResolvers<void>();

    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      defaultDeviceName: 'Test Desktop',
      reconnectMinMs: 60_000,
      runSshPair: async (opts) => {
        const payload = JSON.parse(opts.stdinJson) as { pubkey: string; name: string };
        assert.equal(payload.pubkey.length, 64);
        assert.equal(opts.bin, '/opt/hub/bin/hub');
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            hubId: remote.hubId,
            pubkey: remote.pubkeyHex,
            device: { id: 'dev-1', name: payload.name },
          }),
        };
      },
      dialTransport: async (_address, { hubId }) => {
        const { client, server } = createMemoryTransportPair();
        const target = dialMitm ? mitm : remote;
        void target
          .acceptTransport(server, {
            authorize: () => (hubId === 'p6-restricted' ? 'pairing' : 'normal'),
            onHttp: ({ method, path }) => {
              if (method === 'DELETE' && path === '/api/devices/dev-1') {
                revokedOnServer = true;
                return Response.json({ rev: 2, revoked: 'dev-1', disconnected: 1 });
              }
              return Response.json({ ok: true });
            },
          })
          .catch(() => {});
        return client;
      },
      clearHubSession: (partition) => {
        removeOrder.push(`clearSession:${partition}`);
        clearedPartitions.push(partition);
      },
      onRemoved: async (hubId) => {
        // Store must ALREADY have removed `hubId` before `onRemoved` spawns a replacement window.
        assert.equal(mgr.store.get(hubId), undefined);
        removeOrder.push(`onRemoved:start:${hubId}`);
        await new Promise((r) => setImmediate(r));
        removeOrder.push(`onRemoved:end:${hubId}`);
      },
      onAgentEvent: (ev) => {
        agentEvents.push({ hubId: ev.hubId, machine: ev.machine, data: ev.data, sound: ev.sound });
        resolveAgentEvent();
      },
    });

    const started = await mgr.start();
    assert.deepEqual(started.removedPartitions, []);
    await stat(join(dir, 'Partitions', 'hub-orphan-1'));

    // Future unknown kind hub is flagged as unsupported_address ("Update desktop app").
    const before = await mgr.listSnapshot('local');
    assert.equal(before.catalogError, undefined);
    const futureSummary = before.hubs.find((h) => h.id === 'future-hub');
    assert.ok(futureSummary);
    assert.equal(futureSummary.supportedAddress, false);
    assert.equal(futureSummary.state, 'unsupported_address');

    // Pair over SSH and verify it pins pubkey and connects cleanly.
    const paired = await mgr.pairSsh({ target: 'dev@lab', instance: 'work', name: 'Lab Box', binary: '/opt/hub/bin/hub' });
    assert.equal(paired.ok, true);
    assert.equal(paired.ok && paired.status, 'paired');
    assert.deepEqual(mgr.store.get('lab-hub')?.address, { kind: 'ssh', target: 'dev@lab', instance: 'work', binary: '/opt/hub/bin/hub' });
    assert.equal(mgr.snapshot('lab-hub').state, 'connected');
    assert.equal(mgr.store.get('lab-hub')?.pubkey, remote.pubkeyHex);

    // Enable multi-hub background notifications and verify real /ws AgentStatusEvent payloads propagate!
    await mgr.setNotifications('lab-hub', true);
    const wsChan = await remote.waitForChannel('/ws');
    assert.ok(wsChan, 'background notifications should open /ws on the remote hub');
    wsChan.send({
      t: 'agent',
      m: 'gpu-1',
      data: {
        agent_status: 'blocked',
        agent: 'claude',
        display_agent: 'Claude Code',
        title: 'Approve shell command',
        terminal: 't1',
      },
      sound: true,
    });
    await gotAgentEvent;
    assert.equal(agentEvents.length, 1);
    const formatted = formatRemoteAgentNotification({ ...agentEvents[0]!, hubName: 'Lab Box' }, (status, who) => `${who} ${status}`);
    assert.deepEqual(formatted, {
      status: 'blocked',
      who: 'Claude Code',
      title: 'Lab Box · Claude Code blocked',
      body: 'gpu-1\nApprove shell command',
      tag: 'remote:lab-hub:gpu-1:t1',
      urgency: 'critical',
      silent: false,
    });

    // Now simulate MITM presenting a DIFFERENT static key on reconnect: Noise handshake MUST fail closed!
    dialMitm = true;
    assert.equal(await mgr.reconnect('lab-hub'), false);
    const mitmSnap = mgr.snapshot('lab-hub');
    assert.notEqual(mitmSnap.state, 'connected');
    assert.equal(mitmSnap.session, undefined);

    // Restore genuine server and reconnect.
    dialMitm = false;
    assert.equal(await mgr.reconnect('lab-hub'), true);
    const original = mgr.snapshot('lab-hub').session!;
    const replacement = await mgr.pairSsh({ target: 'dev@lab-new', binary: '/opt/hub/bin/hub' });
    assert.equal(replacement.ok && replacement.status === 'paired' && replacement.hub.state, 'connected');
    assert.ok(original.mux.closed);
    assert.notEqual(mgr.snapshot('lab-hub').session, original);

    // P6 restricted-SSH dial-only pairing request flow.
    await mkdir(join(dir, 'guest'));
    const p6Mgr = new RemoteHubManager({
      userDataDir: join(dir, 'guest'),
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      defaultDeviceName: 'Test Desktop',
      runSshPair: async () => ({ ok: false, code: 126, stdout: '', stderr: 'restricted: dial only' }),
      dialTransport: async () => {
        const { client, server } = createMemoryTransportPair();
        void remote.acceptTransport(server, { authorize: () => 'pairing' }).catch(() => {});
        return client;
      },
    });
    await p6Mgr.start();
    const p6Res = await p6Mgr.pairSsh({ target: 'guest@lab', serverPubkey: remote.pubkeyHex });
    assert.equal(p6Res.ok, true);
    assert.equal(p6Res.ok && p6Res.status, 'pending_approval');
    if (p6Res.ok && p6Res.status === 'pending_approval') {
      assert.equal(p6Res.requestId, 'pr-test-1');
    }
    assert.equal(remote.pairRequests.length, 1);

    // Remove hub: must revoke device on backend, remove from store BEFORE onRemoved,
    // await onRemoved BEFORE clearing/deleting partition dir.
    await mkdir(join(dir, 'Partitions', `${HUB_DIR_PREFIX}lab-hub`), { recursive: true });
    const removed = await mgr.removeHub('lab-hub');
    assert.equal(removed, true);
    assert.equal(revokedOnServer, true);
    assert.deepEqual(clearedPartitions, [remoteHubPartition('lab-hub')]);
    assert.deepEqual(removeOrder, ['onRemoved:start:lab-hub', 'onRemoved:end:lab-hub', `clearSession:${remoteHubPartition('lab-hub')}`]);
    assert.equal(mgr.store.get('lab-hub'), undefined);
    await assert.rejects(() => stat(join(dir, 'Partitions', `${HUB_DIR_PREFIX}lab-hub`)));

    // Future unknown-kind hub is STILL untouched in hubs.json!
    assert.ok(mgr.store.get('future-hub'));
    mgr.dispose();
    p6Mgr.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Ownership-driven HTTP & WS dispatch + origin isolation + upgrade/revoked
// ---------------------------------------------------------------------------
test('SSH pairing says its own failures by code, leaving stderr to ssh and the remote command', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-pair-'));
  try {
    // ssh that is not there: spawn, nothing of Node's words in stderr.
    const missing = await runSystemSshPair({ target: 'dev@lab', stdinJson: '{}\n', sshBin: join(dir, 'no-ssh') });
    assert.equal(missing.failure, 'spawn');
    assert.equal(missing.stderr, '');
    const pair = async (res: SshPairCommandResult) => {
      const mgr = new RemoteHubManager({
        userDataDir: dir,
        safeStorage: fakeSafeStorage(true),
        appVersion: '1.0.0-test',
        defaultDeviceName: 'Test Desktop',
        runSshPair: async () => res,
      });
      await mgr.start();
      try {
        return await mgr.pairSsh({ target: 'dev@lab' });
      } finally {
        mgr.dispose();
      }
    };
    assert.deepEqual(await pair({ code: 124, stdout: '', stderr: 'partial', failure: 'timeout' }), {
      ok: false,
      error: 'timeout',
      message: 'ssh pair timed out',
      stderr: 'partial',
    });
    const spawned = await pair({ code: 1, stdout: '', stderr: '', failure: 'spawn' });
    assert.equal(!spawned.ok && spawned.error, 'ssh_unavailable');
    // The remote command's JSON failure: its code, and no stderr to show.
    const json = await pair({ code: 1, stdout: '', stderr: JSON.stringify({ error: 'invalid_instance', message: 'bad instance' }) });
    assert.equal(json.ok, false);
    assert.equal(!json.ok && json.error, 'invalid_instance');
    assert.equal(!json.ok && json.stderr, undefined);
    // A hub without `pair` (0.7 and earlier) answers with its usage line,
    // which names `dial` but is no dial-only key.
    const old = await pair({
      code: 2,
      stdout: '',
      stderr: `usage: ${HUB_BIN} [serve] [flags] | fetch-assets [flags] DIR | node serve|dial|stop [flags] | mcp [flags] | version\n`,
    });
    assert.equal(!old.ok && old.error, 'hub_too_old');
    // ssh's own words stay, under its code.
    const ssh = await pair({ code: 255, stdout: '', stderr: 'ssh: connect to host lab port 22: Network is unreachable' });
    assert.equal(!ssh.ok && ssh.error, 'pair_failed');
    assert.equal(!ssh.ok && ssh.stderr, 'ssh: connect to host lab port 22: Network is unreachable');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('RemoteWindowRouter & serveRemoteHub route ui routes/WS to local Hub, backend routes/WS over hublink, and enforce origin/version guards', async () => {
  const remote = createMockRemoteHub('prod-hub');
  const local = makeLocalMockHub('local-hub');
  const { client, server } = createMemoryTransportPair();
  const [clientSession] = await Promise.all([
    openClientSession(client, {
      hello: makeServerHello(),
      staticKeyPair: generateX25519KeyPair(),
      serverStaticPubKey: remote.keyPair.publicKey,
    }),
    remote.acceptTransport(server),
  ]);

  let currentSnap: RemoteSessionSnapshot = {
    state: 'connected',
    session: clientSession,
  };
  const router = new RemoteWindowRouter({
    hubId: 'prod-hub',
    localHub: local.localHub,
    remote: {
      snapshot: () => currentSnap,
      ensureConnected: async () => currentSnap,
    },
    portOf: (end) => end as Port,
  });

  const hubOrigin = remoteHubOrigin('prod-hub');
  let protocolHandler: ((req: Request) => Promise<Response>) | undefined;
  const shellAssets: Array<[string, string]> = [];
  serveRemoteHub(
    {
      protocol: {
        handle: (_scheme: string, fn: (req: Request) => Promise<Response>) => {
          protocolHandler = fn;
        },
      },
    } as never,
    router,
    hubOrigin,
    {
      assets: async (req, at) => {
        shellAssets.push([new URL(req.url).pathname, at.origin]);
        return Response.json({ hub: 'shell' });
      },
    },
  );
  assert.ok(protocolHandler);

  // The UI's files are the shell's own, at the remote window's origin: no hub serves them.
  for (const path of ['/', '/assets/main.js', '/m/local/gui/3']) {
    const res: Response = await protocolHandler(new Request(`${hubOrigin}${path}`));
    assert.equal(((await res.json()) as { hub: string }).hub, 'shell', path);
  }
  assert.deepEqual(
    shellAssets,
    ['/', '/assets/main.js', '/m/local/gui/3'].map((p) => [p, hubOrigin]),
  );

  // ui-owned routes MUST go to local built-in Hub (rewritten to APP_ORIGIN).
  for (const path of ['/api/ui', '/api/ui/new', '/api/ui/settings', '/api/ui/config', '/api/ui/keybindings', '/api/ui/capabilities']) {
    const res: Response = await protocolHandler(new Request(`${hubOrigin}${path}`));
    assert.equal(res.status, 200, `expected 200 for ${path}`);
    const body = (await res.json()) as { hub: string; path: string };
    assert.equal(body.hub, 'local-hub', `${path} must route to local built-in Hub`);
  }
  assert.equal(remote.requests.length, 0);
  assert.ok(local.requests.every((r) => r.origin === APP_ORIGIN));

  // Backend-owned routes & code-server proxies MUST route over remote hublink!
  for (const path of [
    '/api/machines',
    '/api/backend/settings',
    '/api/devices',
    '/m/local/code/index.html',
    '/api/uiX',
    '/api/unknown',
    '/new',
    '/m/local/gui/0',
  ]) {
    const res: Response = await protocolHandler(new Request(`${hubOrigin}${path}`));
    assert.equal(res.status, 200, `expected 200 for ${path}`);
    const body = (await res.json()) as { hub: string; path: string };
    assert.equal(body.hub, 'prod-hub', `${path} must route to remote Hub`);
  }
  assert.equal(remote.requests.length, 8);
  for (const path of ['/%61pi/ui/settings', '/api/%75i/settings', '/api/ui%2Fplugins/restart', '/%61ssets/x.js', '/ws%zz', '//host']) {
    const res: Response = await protocolHandler(new Request(hubOrigin + path));
    assert.equal(res.status, 400, path);
  }
  assert.equal(remote.requests.length, 8);
  assert.equal(local.requests.length, 6);

  // Cross-origin requests (APP_ORIGIN or another remote hub) MUST be refused with 403.
  const crossLocal = await protocolHandler(new Request(`${APP_ORIGIN}/api/machines`));
  assert.equal(crossLocal.status, 403);
  const crossOtherHub = await protocolHandler(new Request(`${remoteHubOrigin('other-hub')}/api/machines`));
  assert.equal(crossOtherHub.status, 403);

  // WebSocket ownership dispatch: /api/ui/ws and /api/ui/p/ai/speech/ws -> local; /ws and /api/v1/term -> remote hublink!
  const checkWs = async (path: string, expectedPrefix: string) => {
    const [pagePort, hostPort] = makeFakePortPair();
    void router.connectChannel({ url: `${hubOrigin}${path}`, headers: [] }, hostPort);
    const reply = await new Promise<string>((resolve, reject) => {
      pagePort.listen(
        (msg) => {
          if (msg && typeof msg === 'object' && (msg as { t?: string }).t === 'open') {
            pagePort.post('ping');
            return;
          }
          if (typeof msg === 'string') {
            resolve(msg);
          }
        },
        () => reject(new Error(`closed before reply for ${path}`)),
      );
    });
    pagePort.close();
    assert.equal(reply, `${expectedPrefix}:ping`, `WS ${path} routed to wrong hub`);
  };

  await checkWs('/api/ui/future', 'local-hub');
  await checkWs('/api/ui/ws', 'local-hub');
  await checkWs('/api/ui/p/ai/speech/ws', 'local-hub');
  await checkWs('/ws', 'prod-hub');
  await checkWs('/api/v1/term', 'prod-hub');
  await checkWs('/assets/main.js', 'prod-hub');

  // Revoked state -> backend returns 401 device_revoked, while UI routes STILL work locally!
  currentSnap = { state: 'revoked' };
  const revokedRes = await protocolHandler(new Request(`${hubOrigin}/api/machines`));
  assert.equal(revokedRes.status, 401);
  assert.equal(((await revokedRes.json()) as { error: string }).error, 'device_revoked');
  const uiStillWorks = await protocolHandler(new Request(`${hubOrigin}/api/ui/settings`));
  assert.equal(uiStillWorks.status, 200);

  // Out-of-window upgrade_required -> backend returns 426 upgrade_required!
  currentSnap = { state: 'upgrade_required' };
  const upgradeRes = await protocolHandler(new Request(`${hubOrigin}/api/machines`));
  assert.equal(upgradeRes.status, 426);
  assert.equal(((await upgradeRes.json()) as { error: string }).error, 'upgrade_required');

  clientSession.close('done');
});

// ---------------------------------------------------------------------------
// 6. Mode-gated IPC ports (folderQueue & privacy blocked in remote mode,
//    forwards blocked in local mode, hubs blocked in detached windows)
// ---------------------------------------------------------------------------
test('createIpcRouter enforces remote-mode port gating for folderQueue, privacy, forwards, and hubs', async () => {
  const remoteOrigin = remoteHubOrigin('prod-hub');
  const localMainSender: IpcWebContentsLike = { mainFrame: { origin: APP_ORIGIN, url: `${APP_ORIGIN}/` } };
  const remoteMainSender: IpcWebContentsLike = { mainFrame: { origin: remoteOrigin, url: `${remoteOrigin}/` } };
  const target = { id: 'det-1' };

  const fakeIpc = {
    handle: () => {},
    on: () => {},
  };

  const router = createIpcRouter(fakeIpc, {
    origin: APP_ORIGIN,
    platform: 'darwin',
    mainMode(s) {
      if (s === localMainSender) return 'local';
      if (s === remoteMainSender) return 'remote';
    },
    resolveTarget: (id) => (id === target.id ? target : undefined),
    allowOrigin: (frame, mainFrame, resolved) => {
      const expected = resolved.mode === 'remote' ? remoteOrigin : APP_ORIGIN;
      return frame === mainFrame && frame.origin === expected;
    },
  });

  const called: string[] = [];
  router.on('folderQueue.wanted', () => called.push('folderQueue.wanted'));
  router.on('privacy.grant', () => called.push('privacy.grant'));
  router.handle('forwards.list', async () => {
    called.push('forwards.list');
    return { ok: true, available: true, rev: 1, forwards: [] };
  });
  router.handle('hubs.list', async () => {
    called.push('hubs.list');
    return { activeHubId: 'local', devicePubkey: 'aa'.repeat(32), hubs: [] };
  });

  const ev = (sender: IpcWebContentsLike): IpcEventLike => ({ sender, senderFrame: sender.mainFrame });

  // Local main: folderQueue & privacy allowed; forwards.list BLOCKED!
  const localFolder = await router.dispatch(channels.foldersWanted, 'send', ev(localMainSender), true);
  assert.equal(localFolder.allowed, true);
  const localPrivacy = await router.dispatch(channels.grantPrivacy, 'send', ev(localMainSender), {
    permission: 'accessibility',
    programs: [],
  });
  assert.equal(localPrivacy.allowed, true);
  const localForwards = await router.dispatch(channels.forwardsList, 'call', ev(localMainSender));
  assert.equal(localForwards.allowed, false);
  assert.equal(localForwards.code, 'mode_not_allowed');

  // Remote main: folderQueue & privacy BLOCKED; forwards.list & hubs.list ALLOWED!
  const remoteFolder = await router.dispatch(channels.foldersWanted, 'send', ev(remoteMainSender), true);
  assert.equal(remoteFolder.allowed, false);
  assert.equal(remoteFolder.code, 'mode_not_allowed');
  const remotePrivacy = await router.dispatch(channels.grantPrivacy, 'send', ev(remoteMainSender), {
    permission: 'accessibility',
    programs: [],
  });
  assert.equal(remotePrivacy.allowed, false);
  assert.equal(remotePrivacy.code, 'mode_not_allowed');
  const remoteForwards = await router.dispatch(channels.forwardsList, 'call', ev(remoteMainSender));
  assert.equal(remoteForwards.allowed, true);
  const remoteHubs = await router.dispatch(channels.hubsList, 'call', ev(remoteMainSender));
  assert.equal(remoteHubs.allowed, true);

  // Detached remote window: hubs.list BLOCKED (main-only), forwards.list ALLOWED!
  const detachedHubs = await router.dispatch(channels.hubsList, 'call', ev(remoteMainSender), undefined, target);
  assert.equal(detachedHubs.allowed, false);
  assert.equal(detachedHubs.code, 'window_not_allowed');
  // Pairing by code: the main window only, its arguments decoded before the handler runs.
  router.handle('hubs.pairOffer', async (_s, args) => {
    called.push(`hubs.pairOffer:${args.offer}`);
    return { ok: false as const, error: 'cancelled' };
  });
  const offerFromDetached = await router.dispatch(channels.hubsPairOffer, 'call', ev(remoteMainSender), { offer: 'ABCDE-FGHJK' }, target);
  assert.equal(offerFromDetached.code, 'window_not_allowed');
  const badOffer = await router.dispatch(channels.hubsPairOffer, 'call', ev(localMainSender), { offer: 'x', binary: 'relative/hub' });
  assert.equal(badOffer.code, 'invalid_params');
  const goodOffer = await router.dispatch(channels.hubsPairOffer, 'call', ev(localMainSender), { offer: '  ABCDE-FGHJK\n' });
  assert.equal(goodOffer.allowed, true);
  assert.ok(called.includes('hubs.pairOffer:ABCDE-FGHJK'));
  const detachedForwards = await router.dispatch(channels.forwardsList, 'call', ev(remoteMainSender), undefined, target);
  assert.equal(detachedForwards.allowed, true);
});

// ---------------------------------------------------------------------------
// 7. Remote Loopback Port Forwarding (hub isolation, forward.stream cap,
//    disconnect keeps listener / rejects conns / resumes on reconnect,
//    revoke & stop close listeners immediately, idle expiry, port_in_use)
// ---------------------------------------------------------------------------
test('RemoteForwardsManager binds loopback, isolates listeners by hub, preserves listener across disconnect/reconnect, and closes on revoke/stop', async (t) => {
  const hubA = createMockRemoteHub('hub-a');
  const hubB = createMockRemoteHub('hub-b');
  const devKey = generateX25519KeyPair();

  const connectHub = async (hub: MockRemoteHub, caps: string[] = ['forward.stream']) => {
    // Both halves must support transfer of a native stream handle.
    const accepted = Promise.withResolvers<Transport>();
    const endpoint = new WssEndpointServer({
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      tls: { mode: 'self-signed' },
      onConnection: (link) => accepted.resolve(link),
    });
    t.after(() => endpoint.close());
    const { url, spkiPin } = await endpoint.start();
    const client = await connectWssTransport({ url, tls: { mode: 'pinned', pinnedSpkiSha256: spkiPin! } });
    const server = await accepted.promise;
    const [cSession] = await Promise.all([
      openClientSession(client, {
        hello: makeServerHello({ caps }),
        staticKeyPair: devKey,
        serverStaticPubKey: hub.keyPair.publicKey,
      }),
      hub.acceptTransport(server, { hello: makeServerHello({ caps }) }),
    ]);
    return cSession;
  };

  let sessionA = await connectHub(hubA);
  let sessionB = await connectHub(hubB);

  const sessions = new Map<string, RemoteSessionSnapshot>([
    ['hub-a', { state: 'connected', session: sessionA }],
    ['hub-b', { state: 'connected', session: sessionB }],
  ]);

  let nowMs = 1_000_000;
  const mgr = new RemoteForwardsManager({
    sessions: {
      snapshot: (id) => sessions.get(id) ?? { state: 'disconnected' },
      ensureConnected: async (id) => sessions.get(id) ?? { state: 'disconnected' },
    },
    getDeviceId: (id) => `dev-${id}`,
    idleMs: () => 60_000,
    now: () => nowMs,
  });

  try {
    // Advance the fake clock before any native splice can report real-time activity.
    const target = { m: 'local', port: 8080 };
    assert.ok((await mgr.open('hub-a', target)).ok);
    const openB = await mgr.open('hub-b', target);
    assert.equal(openB.ok, true);
    assert.ok((await mgr.set('hub-b', { ...target, mode: 'manual' })).ok);
    nowMs += 120_000;
    mgr.reap(60_000);
    assert.equal(mgr.list('hub-a').forwards.length, 0, 'auto forward should expire after idle timeout');
    assert.equal(mgr.list('hub-b').forwards.length, 1, 'manual forward must NOT expire on idle');

    // The same machine and port on two hubs need independent listeners.
    const openA = await mgr.open('hub-a', target);
    assert.equal(openA.ok, true);
    if (!openA.ok || !openB.ok) throw new Error('unreachable');

    assert.notEqual(openA.forward.local, openB.forward.local);
    assert.equal(mgr.list('hub-a').forwards.length, 1);
    assert.equal(mgr.list('hub-b').forwards.length, 1);

    // Traffic to A's local port reaches hub-a; traffic to B's reaches hub-b.
    assert.equal(await tcpExchange(openA.forward.local, 'hello'), '[hub-a]hello');
    assert.equal(await tcpExchange(openB.forward.local, 'hello'), '[hub-b]hello');

    // Strict rebind onto an occupied port returns port_in_use AND keeps the existing listener alive!
    const occupied = createServer();
    await new Promise<void>((r) => occupied.listen({ host: '127.0.0.1', port: 0 }, () => r()));
    const busyPort = (occupied.address() as AddressInfo).port;
    try {
      const rebindFail = await mgr.set('hub-a', { m: 'local', port: 8080, local: busyPort });
      assert.equal(rebindFail.ok, false);
      if (!rebindFail.ok) assert.equal(rebindFail.error, 'port_in_use');
      assert.equal(await tcpExchange(openA.forward.local, 'still-up'), '[hub-a]still-up');
    } finally {
      await new Promise<void>((r) => occupied.close(() => r()));
    }

    // Transient disconnect on hub-a: listener MUST stay open on the SAME local port,
    // refuse new connections cleanly, and resume forwarding on reconnect!
    const savedPort = openA.forward.local;
    sessions.set('hub-a', { state: 'disconnected' });
    sessionA.close('transient drop');
    mgr.onHubDisconnected('hub-a');

    const suspended = mgr.list('hub-a').forwards[0];
    assert.equal(suspended?.suspended, true);
    assert.equal(suspended?.local, savedPort);
    await assert.rejects(
      () => tcpExchange(savedPort, 'during-drop'),
      (err: NodeJS.ErrnoException) => err.code !== 'ECONNREFUSED',
    );

    // Reconnect hub-a with a fresh session -> forwarding resumes on the SAME local port!
    sessionA = await connectHub(hubA);
    sessions.set('hub-a', { state: 'connected', session: sessionA });
    mgr.onHubReconnected('hub-a', sessionA);
    assert.equal(mgr.list('hub-a').forwards[0]?.suspended, undefined);
    assert.equal(await tcpExchange(savedPort, 'after-reconnect'), '[hub-a]after-reconnect');

    // Revocation closes the loopback listener immediately.
    const portB = openB.forward.local;
    sessions.set('hub-b', { state: 'revoked' });
    mgr.onHubRevoked('hub-b');
    assert.equal(mgr.list('hub-b').forwards.length, 0);
    await assert.rejects(
      () => tcpExchange(portB, 'after-revoke'),
      (err: NodeJS.ErrnoException) => err.code === 'ECONNREFUSED' || err.message === 'closed_without_data',
    );

    // Backend lacking forward.stream capability -> returns upgrade_required!
    const oldHub = createMockRemoteHub('old-hub');
    const oldSession = await connectHub(oldHub, []); // no forward.stream!
    sessions.set('old-hub', { state: 'connected', session: oldSession });
    const oldRes = await mgr.open('old-hub', { m: 'local', port: 3000 });
    assert.equal(oldRes.ok, false);
    if (!oldRes.ok) assert.equal(oldRes.error, 'upgrade_required');
    oldSession.close('done');
  } finally {
    mgr.closeAll();
    sessionA.close('cleanup');
    sessionB.close('cleanup');
  }
});

// ---------------------------------------------------------------------------
// 8. Remote Vault Proof & Unlock via Noise IK session-derived verifyKey
// ---------------------------------------------------------------------------
test('RemoteVaultRouter signs proofs & relays with Noise-derived session verifyKey and never falls back to local key', async () => {
  const remote = createMockRemoteHub('vault-hub');
  const devKey = generateX25519KeyPair();
  const nonce = 'E'.repeat(43);
  const entryId = 'U'.repeat(22);
  const installId = 'install-0123456789ab';
  const ephPub = Buffer.alloc(65, 5);
  ephPub[0] = 0x04; // Uncompressed X9.63 P-256 public key

  const connect = async () => {
    const { client, server } = createMemoryTransportPair();
    const [cSession, sSession] = await Promise.all([
      openClientSession(client, {
        hello: makeServerHello(),
        staticKeyPair: devKey,
        serverStaticPubKey: remote.keyPair.publicKey,
      }),
      remote.acceptTransport(server, {
        onHttp: ({ path }) => {
          if (path === `/api/p/vault/proof/${nonce}`) {
            return Response.json({
              for: 'session',
              unlock: [
                {
                  id: entryId,
                  kind: 'enclave',
                  install: installId,
                  enclave: {
                    blob: Buffer.from('blob-bytes').toString('base64url'),
                    ephPub: ephPub.toString('base64url'),
                  },
                },
              ],
            });
          }
          return new Response('not found', { status: 404 });
        },
      }),
    ]);
    return { cSession, sSession };
  };

  let { cSession, sSession } = await connect();
  let current: RemoteSessionSnapshot = {
    state: 'connected',
    session: cSession,
  };

  const sharedVerifyDeps = {
    platform: 'darwin' as const,
    canPromptTouchID: () => true,
    promptTouchID: async () => {},
    hello: { available: async () => false, request: async () => false },
    t: (k: string) => k,
    enclave: {
      available: async () => ({ enclave: true, biometry: true }),
      create: async () => null,
      agree: async () => ({ ok: true as const, secret: Buffer.alloc(32, 9) }),
    },
    unlockStore: {
      available: async () => true,
      load: async () => ({ install: installId, secret: Buffer.alloc(32, 7) }),
      loadOrCreate: async () => ({ install: installId, secret: Buffer.alloc(32, 7) }),
    },
  };

  const localKey = '11'.repeat(32);
  const localVer = verifier(localKey, {
    ...sharedVerifyDeps,
    purpose: async () => ({ for: 'session' }),
  });

  const vaultRouter = new RemoteVaultRouter({
    localVerifier: () => localVer,
    sessions: {
      snapshot: () => current,
      ensureConnected: async () => current,
    },
    baseDeps: sharedVerifyDeps,
  });

  try {
    // Local mode signs with localKey.
    const localMac = await vaultRouter.prove('local', nonce);
    assert.equal(localMac, proofMac(localKey, nonce, { for: 'session' }));

    // Remote mode signs with deriveSessionVerifyKey(handshakeHash) — NEVER localKey!
    const expectedRemoteKey = deriveSessionVerifyKey(sSession.handshakeHash!);
    assert.notEqual(expectedRemoteKey, localKey);

    const remoteMac = await vaultRouter.prove('vault-hub', nonce);
    assert.equal(remoteMac, proofMac(expectedRemoteKey, nonce, { for: 'session' }));
    assert.notEqual(remoteMac, localMac);

    // Remote unlock seals the relay under the remote session verify key!
    const unlocked = await vaultRouter.unlock('vault-hub', nonce);
    assert.ok(unlocked && unlocked !== 'none');
    assert.equal(unlocked.id, entryId);
    const opened = openRelay(relayKey(expectedRemoteKey), 'session', nonce, entryId, unlocked.relay);
    assert.ok(opened, 'remote Hub must open relay using its own session-derived verifyKey');
    const wrongOpened = openRelay(relayKey(localKey), 'session', nonce, entryId, unlocked.relay);
    assert.equal(wrongOpened, null, 'local verifyKey must NOT open a remote session relay');

    // Disconnect -> prove returns null (never falls back to local verifier!).
    cSession.close('drop');
    sSession.close('drop');
    current = { state: 'disconnected' };
    vaultRouter.invalidate('vault-hub');
    assert.equal(await vaultRouter.prove('vault-hub', nonce), null);

    // Reconnect -> new Noise handshake hash yields a brand new verifyKey!
    ({ cSession, sSession } = await connect());
    current = { state: 'connected', session: cSession };
    const newRemoteKey = deriveSessionVerifyKey(sSession.handshakeHash!);
    assert.notEqual(newRemoteKey, expectedRemoteKey);
    const newMac = await vaultRouter.prove('vault-hub', nonce);
    assert.equal(newMac, proofMac(newRemoteKey, nonce, { for: 'session' }));
  } finally {
    cSession.close('done');
    sSession.close('done');
  }
});

// ---------------------------------------------------------------------------
// 9. Background agent notification formatting & early post-handshake close / GOAWAY
// ---------------------------------------------------------------------------
test('formatRemoteAgentNotification parses AgentStatusEvent payloads with per-pane/chat tags and filters non-notifiable states', () => {
  const fmt = (status: 'blocked' | 'done', who: string) => `${who}:${status}`;
  // Non-notifiable states are ignored.
  assert.equal(
    formatRemoteAgentNotification(
      { hubId: 'h1', hubName: 'Lab', machine: 'm1', data: { agent_status: 'working', agent: 'claude', terminal: 't1' }, sound: true },
      fmt,
    ),
    undefined,
  );
  assert.equal(
    formatRemoteAgentNotification(
      { hubId: 'h1', hubName: 'Lab', machine: 'm1', data: { state: 'blocked', summary: 'legacy' }, sound: true },
      fmt,
    ),
    undefined,
  );

  // Distinct terminals and chats on the same machine get distinct tags.
  const t1 = formatRemoteAgentNotification(
    {
      hubId: 'h1',
      hubName: 'Lab',
      machine: 'm1',
      data: { agent_status: 'blocked', agent: 'codex', display_agent: 'Codex', title: 'Run tests?', terminal: 'term-1' },
      sound: true,
    },
    fmt,
  );
  const t2 = formatRemoteAgentNotification(
    {
      hubId: 'h1',
      hubName: 'Lab',
      machine: 'm1',
      data: { agent_status: 'done', agent: 'claude', terminal: 'term-2' },
      sound: false,
    },
    fmt,
  );
  const chatEv = formatRemoteAgentNotification(
    {
      hubId: 'h1',
      hubName: 'Lab',
      machine: 'm1',
      data: { agent_status: 'done', agent: 'claude', chat: 'c-42', title: 'Refactored' },
      sound: true,
    },
    fmt,
  );
  assert.equal(t1?.tag, 'remote:h1:m1:term-1');
  assert.equal(t1?.urgency, 'critical');
  assert.equal(t1?.silent, false);
  assert.equal(t2?.tag, 'remote:h1:m1:term-2');
  assert.equal(t2?.urgency, 'normal');
  assert.equal(t2?.silent, true);
  assert.equal(t2?.body, 'm1');
  assert.equal(chatEv?.tag, 'remote:h1:m1:chat:c-42');
  assert.equal(chatEv?.body, 'm1\nRefactored');
});

test('RemoteHubManager handles immediate post-handshake close & GOAWAY revocation without leaving a dead connected session', async () => {
  assert.equal(parseRevokedCloseReason('device_revoked'), 'device_revoked');
  assert.equal(parseRevokedCloseReason('goaway(4): device_revoked'), 'device_revoked');
  assert.equal(parseRevokedCloseReason('EOF'), undefined);

  const dir = await mkdtemp(join(tmpdir(), 'hubs-early-close-'));
  try {
    const remote = createMockRemoteHub('early-hub');
    let mode: 'goaway_revoked' | 'eof' = 'goaway_revoked';
    const revokedEvents: string[] = [];
    const disconnectedEvents: string[] = [];

    const { promise: gotRevoked, resolve: resolveRevoked } = Promise.withResolvers<void>();
    const { promise: gotDisconnected, resolve: resolveDisconnected } = Promise.withResolvers<void>();

    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      defaultDeviceName: 'Test Desktop',
      reconnectMinMs: 60_000,
      dialTransport: async () => {
        const { client, server } = createMemoryTransportPair();
        void remote
          .acceptTransport(server)
          .then((serverSession) => {
            if (mode === 'goaway_revoked') {
              // Simulate backend post-handshake revocation sending GOAWAY + closing immediately.
              serverSession.mux.goaway(4, 'device_revoked');
              serverSession.close('device_revoked');
            } else {
              serverSession.close('EOF');
            }
          })
          .catch(() => {});
        return client;
      },
      onRevoked: (hubId, reason) => {
        revokedEvents.push(`${hubId}:${reason}`);
        resolveRevoked();
      },
      onDisconnected: (hubId, reason) => {
        disconnectedEvents.push(`${hubId}:${reason}`);
        resolveDisconnected();
      },
    });
    await mgr.start();
    await mgr.store.upsert({
      id: remote.hubId,
      name: 'Early Hub',
      address: { kind: 'ssh', target: 'dev@early' },
      pubkey: remote.pubkeyHex,
    });

    // Case 1: immediate post-handshake GOAWAY device_revoked -> transitions to 'revoked', never stuck 'connected'.
    mode = 'goaway_revoked';
    await mgr.connect(remote.hubId);
    await gotRevoked;
    const snap1 = mgr.snapshot(remote.hubId);
    assert.equal(snap1.state, 'revoked');
    assert.equal(snap1.session, undefined);
    assert.deepEqual(revokedEvents, ['early-hub:device_revoked']);

    // Case 2: immediate post-handshake EOF -> transitions to 'disconnected' (not stuck 'connected') & fires onDisconnected.
    mode = 'eof';
    await mgr.reconnect(remote.hubId);
    await gotDisconnected;
    const snap2 = mgr.snapshot(remote.hubId);
    assert.equal(snap2.state, 'disconnected');
    assert.equal(snap2.session, undefined);
    assert.ok(disconnectedEvents.length >= 1);

    mgr.dispose();
    await mgr.store.whenIdle();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function assertSequentialRequestsLeaveZeroStreams(count: number): Promise<void> {
  const remote = createMockRemoteHub('stream-cleanup');
  const devKey = generateX25519KeyPair();
  const { client, server } = createMemoryTransportPair();
  const [cSession, sSession] = await Promise.all([
    openClientSession(client, {
      hello: makeServerHello(),
      staticKeyPair: devKey,
      serverStaticPubKey: remote.keyPair.publicKey,
    }),
    remote.acceptTransport(server),
  ]);
  try {
    const origin = remoteHubOrigin('stream-cleanup');
    for (let i = 0; i < count; i++) {
      const res = await sendHublinkRequest(cSession, new Request(`${origin}/api/ping?i=${i}`));
      assert.equal(res.status, 200);
      await res.text();
    }
    // Allow final FIN frames to flush across memory transport turns.
    for (let i = 0; i < 50 && (cSession.mux.stats().openStreams > 0 || sSession.mux.stats().openStreams > 0); i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(cSession.mux.stats().openStreams, 0);
    assert.equal(sSession.mux.stats().openStreams, 0);
  } finally {
    cSession.close('done');
    sSession.close('done');
  }
}

test('HublinkStreamPort closes both ends so sequential requests leave zero open mux streams', async () => {
  await assertSequentialRequestsLeaveZeroStreams(16);
});

test('RemoteHubManager client keepAlive and onSystemResume recover half-open and backed-off sessions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-resume-'));
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async (turns = 6) => {
      for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
    };

    const remote = createMockRemoteHub('resume-hub');
    let dials = 0;
    let failDials = false;
    let dropTraffic = false;

    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      defaultDeviceName: 'Test Desktop',
      reconnectMinMs: 1_000,
      reconnectMaxMs: 30_000,
      keepAliveIntervalMs: 30_000,
      keepAliveTimeoutMs: 15_000,
      keepAliveMisses: 2,
      resumeProbeTimeoutMs: 5_000,
      dialTransport: async () => {
        dials++;
        if (failDials) throw new Error('vpn handshaking');
        const { client, server } = createMemoryTransportPair();
        // Wrap both ends' lane sends to blackhole traffic on demand (simulates a half-open VPN tunnel).
        for (const end of [client, server]) {
          for (const lane of [end.lanes.control, end.lanes.events, end.lanes.bulk]) {
            const orig = lane.send.bind(lane);
            lane.send = (data) => (dropTraffic ? true : orig(data));
          }
        }
        void remote.acceptTransport(server).catch(() => {});
        return client;
      },
    });
    await mgr.start();
    await mgr.store.upsert({
      id: remote.hubId,
      name: 'Resume Hub',
      address: { kind: 'ssh', target: 'dev@resume' },
      pubkey: remote.pubkeyHex,
      notifications: true,
    });

    // 1. Connect, then blackhole traffic: client-side keepAlive tears down the dead session after 2 misses and reconnects.
    const snap1 = await mgr.connect(remote.hubId);
    assert.equal(snap1.state, 'connected');
    const firstSess = snap1.session!;
    await settle();

    dropTraffic = true;
    // Miss 1: interval 30s + timeout 15s
    t.mock.timers.tick(30_000);
    await settle();
    t.mock.timers.tick(15_000);
    await settle();
    assert.equal(firstSess.mux.closed, false);
    // Miss 2: interval 30s + timeout 15s -> onDead closes session & schedules reconnect in 1s.
    t.mock.timers.tick(30_000);
    await settle();
    t.mock.timers.tick(15_000);
    await settle();
    assert.equal(firstSess.mux.closed, true);
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');

    // Reconnect timer fires after 1s and establishes a fresh session.
    dropTraffic = false;
    t.mock.timers.tick(1_000);
    await settle(12);
    const secondSess = mgr.snapshot(remote.hubId).session!;
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected');
    assert.ok(secondSess && secondSess !== firstSess);

    // 2. onSystemResume() immediately probes a half-open session and tears it down in 5s (not 90s keepAlive).
    dropTraffic = true;
    failDials = true;
    mgr.onSystemResume();
    await settle();
    t.mock.timers.tick(5_000);
    await settle();
    assert.equal(secondSess.mux.closed, true);
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');

    // 3. Let reconnect backoff grow (1s -> 2s -> 4s), then onSystemResume() cancels backoff and connects at once.
    t.mock.timers.tick(1_000);
    await settle();
    t.mock.timers.tick(2_000);
    await settle();
    const dialsBeforeWake = dials;
    dropTraffic = false;
    failDials = false;
    mgr.onSystemResume();
    await settle(12);
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected');
    assert.equal(dials, dialsBeforeWake + 1);

    mgr.dispose();
    await mgr.store.whenIdle();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('RemoteHubManager onSystemResume resets stale backoff during an in-flight pre-sleep dial', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-resume-inflight-'));
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async (turns = 6) => {
      for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
    };

    const remote = createMockRemoteHub('resume-inflight-hub');
    let dials = 0;
    let mode: 'fail' | 'hang' | 'succeed' = 'fail';
    let rejectInFlight: ((err: Error) => void) | undefined;

    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      defaultDeviceName: 'Test Desktop',
      reconnectMinMs: 1_000,
      reconnectMaxMs: 30_000,
      dialTransport: async () => {
        dials++;
        if (mode === 'fail') throw new Error('pre-sleep network down');
        if (mode === 'hang') {
          return await new Promise<Transport>((_resolve, reject) => {
            rejectInFlight = reject;
          });
        }
        const { client, server } = createMemoryTransportPair();
        void remote.acceptTransport(server).catch(() => {});
        return client;
      },
    });
    await mgr.start();
    await mgr.store.upsert({
      id: remote.hubId,
      name: 'Resume Inflight Hub',
      address: { kind: 'ssh', target: 'dev@resume-inflight' },
      pubkey: remote.pubkeyHex,
      notifications: true,
    });

    // Escalate reconnect backoff all the way to 30s (1s -> 2s -> 4s -> 8s -> 16s -> 30s).
    await mgr.connect(remote.hubId);
    for (const delay of [1_000, 2_000, 4_000, 8_000]) {
      t.mock.timers.tick(delay);
      await settle();
    }
    assert.equal(dials, 5);

    // Start the next pre-sleep dial after 16s (next backoff is now 30s) and leave it in flight.
    mode = 'hang';
    t.mock.timers.tick(16_000);
    await settle();
    assert.equal(dials, 6);
    assert.equal(mgr.snapshot(remote.hubId).state, 'connecting');
    assert.ok(rejectInFlight);

    // OS wakes while the pre-sleep dial is still in flight: backoff must reset to reconnectMinMs (1s).
    mgr.onSystemResume();
    assert.equal(dials, 6);

    // Pre-sleep dial fails moments after wake; next dial succeeds after 1s (not 30s).
    mode = 'succeed';
    rejectInFlight!(new Error('stale pre-sleep socket closed'));
    await settle();
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');

    t.mock.timers.tick(1_000);
    assert.equal(mgr.snapshot(remote.hubId).state, 'connecting');
    assert.equal((await mgr.connect(remote.hubId)).state, 'connected');
    assert.equal(dials, 7);

    // A dialer that ignores cancellation cannot overwrite a later explicit connection.
    await mgr.setNotifications(remote.hubId, false);
    mode = 'hang';
    mgr.attachWindow('last', remote.hubId);
    const abandoned = mgr.connect(remote.hubId);
    await settle();
    assert.equal(dials, 8);
    mgr.detachWindow('last');
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');
    mode = 'succeed';
    const manual = await mgr.connect(remote.hubId);
    rejectInFlight!(new Error('late dial failure'));
    await settle();
    assert.equal((await abandoned).state, 'disconnected');
    assert.equal(manual.state, 'connected');
    assert.equal(mgr.snapshot(remote.hubId).session, manual.session);

    mgr.dispose();
    await mgr.store.whenIdle();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

extended('HublinkStreamPort closes both ends so >1024 sequential requests leave zero open mux streams', async () => {
  await assertSequentialRequestsLeaveZeroStreams(1100);
});

test('RemoteHubManager.sendPresence feeds background /ws channels and sends urgent screenLocked even with attached window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-presence-'));
  try {
    const settle = async (turns = 10) => {
      for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
    };
    const remote = createMockRemoteHub('bg-presence-hub');
    const { promise: paused, resolve: release } = Promise.withResolvers<void>();
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      defaultDeviceName: 'Test Desktop',
      onAgentEvent: () => {},
      dialTransport: async () => {
        await paused;
        const { client, server } = createMemoryTransportPair();
        void remote.acceptTransport(server).catch(() => {});
        return client;
      },
    });
    await mgr.start();
    await mgr.store.upsert({
      id: remote.hubId,
      name: 'BG Presence Hub',
      address: { kind: 'ssh', target: 'dev@bg-presence' },
      pubkey: remote.pubkeyHex,
      notifications: false,
    });

    // Seed presence before connect so channel open delivers initial presence immediately.
    mgr.sendPresence({ idleMs: 1200, focused: true, screenLocked: false, mobilePolicy: 'suppress_when_desktop_active' }, false);
    const connecting = mgr.connect(remote.hubId);
    await mgr.setNotifications(remote.hubId, true);
    release();
    await connecting;
    const ws = await remote.waitForChannel('/ws');
    await settle();

    const parsed = () => ws.received.map((s) => JSON.parse(s) as Record<string, unknown>);
    assert.deepEqual(parsed(), [
      { t: 'active', idle: 1200, focused: true, screenLocked: false, mobilePolicy: 'suppress_when_desktop_active' },
    ]);

    // Routine update while no window is attached pushes over background /ws.
    mgr.sendPresence({ idleMs: 0, focused: true, screenLocked: false, mobilePolicy: 'suppress_when_desktop_active' }, false);
    await settle();
    assert.equal(ws.received.length, 2);

    // Attach a window: routine non-urgent updates skip background /ws (renderer owns its own /ws).
    mgr.attachWindow('win-1', remote.hubId);
    mgr.sendPresence({ idleMs: 500, focused: true, screenLocked: false, mobilePolicy: 'suppress_when_desktop_active' }, false);
    await settle();
    assert.equal(ws.received.length, 2, 'routine update skipped while window attached');

    // Urgent OS lock screen ALWAYS pushes over background /ws even while a window is attached.
    mgr.sendPresence({ idleMs: 500, focused: false, screenLocked: true, mobilePolicy: 'suppress_when_desktop_active' }, true);
    await settle();
    assert.equal(ws.received.length, 3);
    assert.deepEqual(parsed().at(-1), {
      t: 'active',
      idle: 500,
      focused: false,
      screenLocked: true,
      mobilePolicy: 'suppress_when_desktop_active',
    });

    // Detaching the window immediately resumes background /ws updates with the latest snapshot.
    mgr.detachWindow('win-1');
    await settle();
    assert.equal(ws.received.length, 4);

    mgr.dispose();
    await mgr.store.whenIdle();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('RemoteHubManager activity leases keep session alive across detachWindow and setNotifications(false), preserve across register(), and fire onDisconnected once on idle release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-activity-leases-'));
  try {
    const settle = async (turns = 10) => {
      for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
    };
    const remote = createMockRemoteHub('activity-hub');
    const disconnected: Array<{ hubId: string; reason: string }> = [];
    const revoked: Array<{ hubId: string; reason: string }> = [];
    const removed: string[] = [];

    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      defaultDeviceName: 'Test Desktop',
      onAgentEvent: () => {},
      onDisconnected: (hubId, reason) => disconnected.push({ hubId, reason }),
      onRevoked: (hubId, reason) => revoked.push({ hubId, reason }),
      onRemoved: (hubId) => {
        removed.push(hubId);
      },
      runSshPair: async () => ({
        code: 0,
        stdout: JSON.stringify({ ok: true, hubId: remote.hubId, pubkey: remote.pubkeyHex, deviceId: 'dev-repaired' }),
        stderr: '',
      }),
      dialTransport: async () => {
        const { client, server } = createMemoryTransportPair();
        void remote.acceptTransport(server).catch(() => {});
        return client;
      },
    });

    await mgr.start();
    await mgr.store.upsert({
      id: remote.hubId,
      name: 'Activity Hub',
      address: { kind: 'ssh', target: 'dev@activity' },
      pubkey: remote.pubkeyHex,
      notifications: true,
    });

    // 1. RemoteForwardsManager acquires one 'forward' lease per hub and keeps the session alive
    // across detachWindow and setNotifications(false) while closing /ws notifications.
    const forwards = new RemoteForwardsManager({
      sessions: mgr,
      getDeviceId: () => 'dev-1',
      acquireActivity: (hubId) => mgr.acquireActivity(hubId, 'forward'),
      listen: async (pref) => ({ local: pref, servers: [] }),
    });
    const fakeDlHost: DownloadsHost = {
      stat: () => undefined,
      showItemInFolder: () => {},
      openPath: async () => '',
      load: () => [],
      save: () => {},
      now: () => 1000,
    };
    const downloads = new DownloadRecords(fakeDlHost, undefined, (hubId) => mgr.acquireActivity(hubId, 'download'));

    mgr.attachWindow('main', remote.hubId);
    assert.equal((await mgr.connect(remote.hubId)).state, 'connected');
    const ws = await remote.waitForChannel('/ws');
    await settle();

    assert.equal((await forwards.open(remote.hubId, { m: 'box', port: 8080 })).ok, true);
    assert.equal((await forwards.set(remote.hubId, { m: 'box', port: 9090 })).ok, true);

    // Detach window and disable notifications -> /ws closes, but Hublink session MUST stay connected!
    mgr.detachWindow('main');
    assert.equal(await mgr.setNotifications(remote.hubId, false), true);
    await settle();
    assert.equal(ws.closed, true, 'disabling notifications must close /ws channel');
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected', 'active forwards must keep Hublink session alive');
    assert.equal(disconnected.length, 0);

    // Stopping one of two forwards still keeps the session alive.
    assert.equal(forwards.stop(remote.hubId, 'box', 8080), true);
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected');
    assert.equal(disconnected.length, 0);

    // Start a remote download too, then disable the last forward -> download still keeps session alive!
    const dlOrigin = remoteHubOrigin(remote.hubId);
    const makeDl = (id: string, resumable = true) => {
      const ev = new EventEmitter();
      const it = Object.assign(ev, {
        getURL: () => `${dlOrigin}/api/m/box/download?path=%2Fa.bin&dl=${id}`,
        getSavePath: () => '/tmp/a.bin',
        canResume: () => resumable,
        resume: () => {},
      });
      return {
        it,
        finish: (state: 'completed' | 'cancelled' | 'interrupted') => ev.emit('done', {}, state),
      };
    };
    const dl1 = makeDl('AbCdEfGhIjKlMnOpQrStUv');
    downloads.track(remote.hubId, dlOrigin, dl1.it);
    assert.equal(forwards.disable(remote.hubId, 'box', 9090), true);
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected', 'active download must keep Hublink session alive');
    assert.equal(disconnected.length, 0);

    // Interrupting the download releases the 'download' lease -> session goes idle & fires onDisconnected ONCE!
    dl1.finish('interrupted');
    await settle();
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');
    assert.deepEqual(disconnected, [{ hubId: remote.hubId, reason: 'idle' }]);

    // Resuming the interrupted download re-acquires the 'download' lease and holds a newly connected session.
    assert.equal((await mgr.connect(remote.hubId)).state, 'connected');
    assert.equal(downloads.resume(remote.hubId, 'AbCdEfGhIjKlMnOpQrStUv'), 'resumed');
    mgr.attachWindow('main', remote.hubId);
    mgr.detachWindow('main');
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected');
    assert.equal(disconnected.length, 1);

    // Completing the download releases the lease -> idle disconnect fires onDisconnected ONCE more.
    dl1.finish('completed');
    await settle();
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');
    assert.deepEqual(disconnected, [
      { hubId: remote.hubId, reason: 'idle' },
      { hubId: remote.hubId, reason: 'idle' },
    ]);

    // 2. register() (triggered via pairSsh re-pairing the same hub) MUST preserve active activities!
    assert.equal((await mgr.connect(remote.hubId)).state, 'connected');
    const releaseDirect = mgr.acquireActivity(remote.hubId, 'forward');
    const repaired = await mgr.pairSsh({ target: 'dev@activity', name: 'Activity Hub Re-paired' });
    assert.equal(repaired.ok, true);
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected');
    // Still maintained across detachWindow & setNotifications(false) after register() rebuilt HubRuntime!
    mgr.attachWindow('w2', remote.hubId);
    mgr.detachWindow('w2');
    assert.equal(await mgr.setNotifications(remote.hubId, false), true);
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected');
    const beforeRelease = disconnected.length;
    releaseDirect();
    releaseDirect(); // Idempotent double release must not double-fire.
    await settle();
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');
    assert.equal(disconnected.length, beforeRelease + 1);
    assert.equal(disconnected.at(-1)?.reason, 'idle');

    // 3. Reaping the last auto forward and forgetHub release their leases cleanly.
    let nowMs = 1_000;
    const autoForwards = new RemoteForwardsManager({
      sessions: mgr,
      getDeviceId: () => 'dev-1',
      acquireActivity: (hubId) => mgr.acquireActivity(hubId, 'forward'),
      listen: async (pref) => ({ local: pref, servers: [] }),
      now: () => nowMs,
    });
    assert.equal((await mgr.connect(remote.hubId)).state, 'connected');
    assert.equal((await autoForwards.open(remote.hubId, { m: 'box', port: 7070 })).ok, true);
    mgr.attachWindow('w3', remote.hubId);
    mgr.detachWindow('w3');
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected');
    nowMs += 60_000;
    assert.equal(autoForwards.reap(30_000), 1);
    await settle();
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');
    assert.equal(disconnected.length, beforeRelease + 2);

    // 4. Cancelled download and forgetHub release leases without leaking; removeHub does not fire onDisconnected.
    assert.equal((await mgr.connect(remote.hubId)).state, 'connected');
    const dl2 = makeDl('ZyXwVuTsRqPoNmLkJiHgFe', false);
    downloads.track(remote.hubId, dlOrigin, dl2.it);
    const dl3 = makeDl('MmNnOoPpQqRrSsTtUuVvWw', false);
    downloads.track(remote.hubId, dlOrigin, dl3.it);
    dl2.finish('cancelled');
    assert.equal(mgr.snapshot(remote.hubId).state, 'connected', 'second active download still holds lease');
    downloads.forgetHub(remote.hubId);
    await settle();
    assert.equal(mgr.snapshot(remote.hubId).state, 'disconnected');
    assert.equal(disconnected.length, beforeRelease + 3);

    // Removing a connected hub fires onRemoved, never onDisconnected.
    assert.equal((await mgr.connect(remote.hubId)).state, 'connected');
    const discBeforeRemove = disconnected.length;
    assert.equal(await mgr.removeHub(remote.hubId), true);
    assert.deepEqual(removed, [remote.hubId]);
    assert.equal(disconnected.length, discBeforeRemove);
    assert.deepEqual(revoked, []);

    autoForwards.closeAll();
    forwards.closeAll();
    mgr.dispose();
    await mgr.store.whenIdle();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
