// Pairing by code (hubPairing.ts) and dialing a hub's WSS endpoint (hubs.ts
// dialWss): against an in-process hub that answers pair requests with the
// pairing contract's framing (backend/shared/proto/pairing/request.ts), over
// memory transports and over a real WSS endpoint on 127.0.0.1; and against
// the hub itself (its access store's pairing codes, paired devices and
// hublink server), whose owner issues and approves the code.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptServerSession,
  createMemoryTransportPair,
  generateX25519KeyPair,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  type HublinkSession,
  type MuxStream,
  type Transport,
  type X25519KeyPair,
} from '../../backend/shared/proto/hublink/index';
import {
  encodePairMessage,
  keyFingerprint,
  PAIRING_CODE_CAPABILITY,
  PairingErrorCode,
  type PairReply,
  normalizePairingCode,
} from '../../backend/shared/proto/pairing/request';
import { testHublink } from '../../backend/kernel/hublink/testing';
import { generateSelfSignedCert } from '../../backend/shared/proto/hublink-transports/cert';
import { WssEndpointServer } from '../../backend/shared/proto/hublink-transports/wss';
import { encodePairingOffer, type PairingOffer } from '../../backend/shared/proto/pairing/offer';
import type { HubPairProgress, KnownHubAddress } from '@workspace/desktop-contract';
import { planOfferPairing, runOfferPairing, type OfferPairingArgs, type OfferPairingDeps } from './hubPairing';
import {
  CLIENT_HUBLINK_CAPS,
  dialWss,
  HubDialError,
  HubsStore,
  RemoteHubManager,
  type RemoteHubManagerOptions,
  type StoredHubRecord,
} from './hubs';
import { remoteHubOrigin } from './origin';
import { sendHublinkRequest } from './remoteRouter';
import type { SafeStorage } from './unlockStore';

const HUB_ID = 'a1'.repeat(16);
const CODE = 'ABCDEFGHJK';

function fakeSafeStorage(): SafeStorage {
  const prefix = Buffer.from('ENC:');
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.concat([prefix, Buffer.from(plain, 'utf8')]),
    decryptString: (buf) => buf.subarray(prefix.length).toString('utf8'),
  };
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const pinOf = (byte: number) => `sha256/${Buffer.alloc(32, byte).toString('base64')}`;
const hello = (caps: string[]) => ({
  proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
  api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
  caps,
  build: 'code-hub-1.0',
});

/** A hub that takes pairing codes, speaking the contract's framing: pending
 * replies on the request stream while the test decides, then the final
 * reply with fin, after which it closes the pairing session as the hub does. */
interface CodeHub {
  readonly keyPair: X25519KeyPair;
  readonly paired: Set<string>;
  readonly requests: Array<{ code?: string; deviceName?: string; deviceClass?: string; pubkey: string }>;
  readonly sessions: HublinkSession[];
  readonly cancelled: Promise<string>;
  accept(transport: Transport): Promise<void>;
  /** Answers every waiting device. */
  decide(outcome: 'approve' | 'reject'): void;
  /** Drops every session's transport. */
  dropAll(): void;
}

function createCodeHub(opts: { caps?: string[]; decideByMs?: number } = {}): CodeHub {
  const keyPair = generateX25519KeyPair();
  const paired = new Set<string>();
  const claims = new Map<string, { id: string; decideBy: number }>();
  const waiters = new Map<string, { stream: MuxStream; session: HublinkSession }>();
  const requests: CodeHub['requests'] = [];
  const sessions: HublinkSession[] = [];
  const cancelled = Promise.withResolvers<string>();
  const send = (stream: MuxStream, reply: PairReply, fin: boolean) =>
    stream.trySend(encodePairMessage(reply), fin ? { fin: true } : undefined);

  const hub: CodeHub = {
    keyPair,
    paired,
    requests,
    sessions,
    cancelled: cancelled.promise,
    async accept(transport) {
      let peer = '';
      const session: HublinkSession = await acceptServerSession(transport, {
        hello: hello(opts.caps ?? ['forward.stream', 'pairing.request', PAIRING_CODE_CAPABILITY]),
        staticKeyPair: keyPair,
        lookupDevice: (pub) => {
          peer = hex(pub);
          return paired.has(peer) ? { status: 'ok', deviceId: `dev-${peer.slice(0, 6)}` } : { status: 'unknown', allowPairing: true };
        },
        mux: {
          onStream: (stream) => {
            if (session.mode !== 'pairing' || stream.kind !== 'request') return;
            const req = JSON.parse(Buffer.from(stream.openPayload).toString('utf8')) as {
              t: string;
              code?: string;
              deviceName?: string;
              deviceClass?: string;
            };
            requests.push({ code: req.code, deviceName: req.deviceName, deviceClass: req.deviceClass, pubkey: peer });
            if (req.code !== CODE) {
              send(stream, { ok: false, error: PairingErrorCode.CodeInvalid }, true);
              return;
            }
            // The same key resumes its claim.
            let claim = claims.get(peer);
            if (!claim) {
              claim = { id: `pr-${claims.size + 1}`, decideBy: Date.now() + (opts.decideByMs ?? 300_000) };
              claims.set(peer, claim);
            }
            stream.onCancel(() => cancelled.resolve(peer));
            waiters.set(peer, { stream, session });
            send(
              stream,
              {
                ok: true,
                status: 'pending',
                hubId: HUB_ID,
                request: { id: claim.id, user: 'guest', deviceClass: 'desktop', decideBy: claim.decideBy },
              },
              false,
            );
          },
        },
      });
      sessions.push(session);
    },
    decide(outcome) {
      for (const [pub, { stream }] of waiters) {
        waiters.delete(pub);
        if (outcome === 'approve') {
          paired.add(pub);
          send(
            stream,
            {
              ok: true,
              status: 'approved',
              hubId: HUB_ID,
              device: { id: `dev-${pub.slice(0, 6)}`, user: 'guest', deviceClass: 'desktop' },
            },
            true,
          );
        } else {
          send(stream, { ok: false, error: PairingErrorCode.Rejected, message: 'declined' }, true);
        }
      }
    },
    dropAll() {
      waiters.clear();
      for (const s of sessions.splice(0)) s.close('dropped');
    },
  };
  return hub;
}

function offerFor(hub: CodeHub, extra: Partial<PairingOffer> = {}): string {
  return encodePairingOffer({
    v: 2,
    t: 'hublink-pair',
    hub: HUB_ID,
    key: Buffer.from(hub.keyPair.publicKey).toString('base64url'),
    name: 'Lab Hub',
    code: CODE,
    exp: Date.now() + 300_000,
    cls: 'desktop',
    ...extra,
  });
}

/** Progress events, and a promise of the next one at a stage. */
function progressLog() {
  const events: HubPairProgress[] = [];
  const waiters: Array<{ stage: string; resolve: (p: HubPairProgress) => void }> = [];
  return {
    events,
    push(p: HubPairProgress) {
      events.push(p);
      for (const w of waiters.splice(0)) {
        if (w.stage === p.stage) w.resolve(p);
        else waiters.push(w);
      }
    },
    next(stage: string): Promise<HubPairProgress> {
      return new Promise((resolve) => waiters.push({ stage, resolve }));
    },
  };
}

function dialMemory(hub: CodeHub) {
  const { client, server } = createMemoryTransportPair();
  void hub.accept(server).catch(() => {});
  return client;
}

async function withManager(
  hub: CodeHub,
  fn: (ctx: { mgr: RemoteHubManager; progress: ReturnType<typeof progressLog>; dialed: KnownHubAddress[]; dir: string }) => Promise<void>,
  extra: Partial<RemoteHubManagerOptions> = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'hub-pairing-'));
  const progress = progressLog();
  const dialed: KnownHubAddress[] = [];
  const mgr = new RemoteHubManager({
    userDataDir: dir,
    safeStorage: fakeSafeStorage(),
    appVersion: '1.0.0-test',
    defaultDeviceName: 'Test Desktop',
    reconnectMinMs: 60_000,
    pairTiming: { retryMinMs: 0, retryMaxMs: 0, wssTimeoutMs: 3_000 },
    onPairProgress: (p) => progress.push(p),
    dialTransport: (address) => {
      dialed.push(address);
      return dialMemory(hub);
    },
    ...extra,
  });
  await mgr.start();
  try {
    await fn({ mgr, progress, dialed, dir });
  } finally {
    mgr.dispose();
    hub.dropAll();
    await rm(dir, { recursive: true, force: true });
  }
}

test('pairing by code: waits with the fingerprint, then stores the approved hub and connects it', async () => {
  const hub = createCodeHub();
  await withManager(hub, async ({ mgr, progress, dialed }) => {
    assert.ok(CLIENT_HUBLINK_CAPS.includes(PAIRING_CODE_CAPABILITY));
    const device = await mgr.deviceKeys.loadOrCreate();
    assert.ok(device);
    const offer = offerFor(hub, { wss: [{ url: 'wss://hub.test:8443/hublink', pin: pinOf(7) }] });

    const waiting = progress.next('waiting');
    const result = mgr.pairOffer({ offer, deviceName: 'Lab Mac' });
    const w = await waiting;
    assert.deepEqual(w, {
      stage: 'waiting',
      hubId: HUB_ID,
      decideBy: w.decideBy,
      fingerprint: keyFingerprint(device.keyPair.publicKey),
      requestId: 'pr-1',
    });
    assert.ok(w.decideBy! > Date.now());
    // One pairing at a time.
    assert.deepEqual(await mgr.pairOffer({ offer }), { ok: false, error: 'busy' });
    hub.decide('approve');

    const res = await result;
    assert.equal(res.ok, true);
    assert.equal(res.ok && res.hub.id, HUB_ID);
    assert.equal(res.ok && res.hub.state, 'connected');
    assert.deepEqual(hub.requests, [{ code: CODE, deviceName: 'Lab Mac', deviceClass: 'desktop', pubkey: device.publicKeyHex }]);
    assert.deepEqual(
      progress.events.map((p) => p.stage),
      ['connecting', 'waiting', 'approved'],
    );
    const stored = mgr.store.get(HUB_ID);
    assert.deepEqual(stored?.address, { kind: 'wss', url: 'wss://hub.test:8443/hublink', spkiPin: pinOf(7) });
    assert.equal(stored?.pubkey, hex(hub.keyPair.publicKey));
    assert.equal(stored?.name, 'Lab Hub');
    assert.equal(stored?.deviceId, `dev-${device.publicKeyHex.slice(0, 6)}`);
    assert.equal(mgr.snapshot(HUB_ID).state, 'connected');
    // The pairing session, then the normal one.
    assert.equal(dialed.length, 2);
    assert.equal(mgr.cancelPair(), false);
  });
});

test('pairing by code with a device the hub knows already stores and connects without a request', async () => {
  const hub = createCodeHub();
  await withManager(hub, async ({ mgr }) => {
    const device = await mgr.deviceKeys.loadOrCreate();
    hub.paired.add(device!.publicKeyHex);
    const res = await mgr.pairOffer({ offer: offerFor(hub, { ssh: { user: 'dev', host: 'lab' } }) });
    assert.equal(res.ok, true);
    assert.equal(hub.requests.length, 0);
    assert.deepEqual(mgr.store.get(HUB_ID)?.address, { kind: 'ssh', target: 'dev@lab' });
    assert.equal(mgr.snapshot(HUB_ID).state, 'connected');

    // An external replacement blocks use of the cached catalog even if
    // its old bytes reappear. The already authenticated session survives.
    const session = mgr.snapshot(HUB_ID).session!;
    const original = await readFile(mgr.store.file);
    const removal = mgr.store.prepareRemoval(HUB_ID)!;
    await writeFile(mgr.store.file, '{"version":1,"hubs":[]}');
    await assert.rejects(mgr.setNotifications(HUB_ID, false));
    await writeFile(mgr.store.file, original);
    assert.equal(removal.current(), false);
    assert.equal((await mgr.listSnapshot(HUB_ID)).catalogError, true);
    assert.equal(await mgr.removeHub(HUB_ID), false);
    assert.equal(await mgr.reconnect(HUB_ID), false);
    await assert.rejects(mgr.store.patchMetadata(HUB_ID, { notifications: false }));
    assert.equal(mgr.snapshot(HUB_ID).session, session);
    assert.equal(session.mux.closed, false);
    await mgr.store.load();
    assert.equal(mgr.store.connectionRecord(HUB_ID)?.notifications, true);
  });
});

test('a delayed SSH reply respects a later removal, code pairing or notification change', async () => {
  for (const action of ['remove', 'pair', 'mute']) {
    const hub = createCodeHub();
    const pubkey = hex(hub.keyPair.publicKey);
    const { promise: reply, resolve: release } = Promise.withResolvers<void>();
    await withManager(
      hub,
      async ({ mgr }) => {
        const device = await mgr.deviceKeys.loadOrCreate();
        hub.paired.add(device!.publicKeyHex);
        await mgr.store.upsert({ id: HUB_ID, name: 'Lab', address: { kind: 'ssh', target: 'lab' }, pubkey, notifications: true });
        const delayed = mgr.pairSsh({ target: 'slow' });
        if (action === 'remove') assert.equal(await mgr.removeHub(HUB_ID), true);
        if (action === 'pair') {
          const result = await mgr.pairOffer({ offer: offerFor(hub, { ssh: { host: 'new' } }) });
          assert.equal(result.ok, true);
        }
        if (action === 'mute') assert.equal(await mgr.setNotifications(HUB_ID, false), true);
        release();
        const result = await delayed;
        const stored = mgr.store.get(HUB_ID);
        if (action === 'mute') {
          assert.ok(result.ok);
          assert.equal(stored?.notifications, false);
          assert.deepEqual(stored?.address, { kind: 'ssh', target: 'slow' });
        } else {
          assert.equal(!result.ok && result.error, 'save_failed');
          assert.deepEqual(stored?.address, action === 'remove' ? undefined : { kind: 'ssh', target: 'new' });
        }
      },
      {
        runSshPair: async () => {
          await reply;
          return { code: 0, stderr: '', stdout: JSON.stringify({ hubId: HUB_ID, pubkey }) };
        },
      },
    );
  }
});

test('pairing by code refuses a hub that does not take codes', async () => {
  const hub = createCodeHub({ caps: ['forward.stream', 'pairing.request'] });
  await withManager(hub, async ({ mgr, progress }) => {
    const res = await mgr.pairOffer({ offer: offerFor(hub, { ssh: { host: 'lab' } }) });
    assert.deepEqual(res, { ok: false, error: 'pairing_code_unsupported' });
    assert.equal(hub.requests.length, 0);
    assert.equal(mgr.store.get(HUB_ID), undefined);
    assert.deepEqual(progress.events.at(-1), { stage: 'error', error: 'pairing_code_unsupported' });
  });
});

function pairedDevice() {
  const hub = createCodeHub();
  const keyPair = generateX25519KeyPair();
  hub.paired.add(hex(keyPair.publicKey));
  const saved: StoredHubRecord[] = [];
  const deps: OfferPairingDeps = {
    keyPair,
    hello: hello([...CLIENT_HUBLINK_CAPS]),
    defaultDeviceName: 'Test Desktop',
    dial: async () => dialMemory(hub),
    lookupHubId: async () => HUB_ID,
    save: async (record) => {
      saved.push(record);
      return record;
    },
    connect: async () => ({ ...saved[0], notifications: true, supportedAddress: true, state: 'connected' }),
  };
  const offer = offerFor(hub, { wss: endpoints, ssh: { host: 'lab' } });
  const run = (overrides: Partial<OfferPairingDeps>, args: OfferPairingArgs = { offer }) =>
    runOfferPairing(args, { ...deps, ...overrides });
  return { hub, saved, run };
}

const endpoints = [{ url: 'wss://first.test/hublink' }, { url: 'wss://second.test/hublink' }];

test('cancelling ignores unresponsive dials and closes their late transports without falling back', async () => {
  const { hub, run } = pairedDevice();
  for (const wss of [endpoints, undefined]) {
    const stop = new AbortController();
    const gate = Promise.withResolvers<void>();
    const closed: Promise<void>[] = [];
    const offer = offerFor(hub, { wss, ssh: { host: 'lab' } });
    const result = run(
      {
        dial: async () => {
          const { client } = createMemoryTransportPair();
          closed.push(new Promise<void>((resolve) => client.onClose(() => resolve())));
          await gate.promise;
          return client;
        },
      },
      { offer, signal: stop.signal },
    );
    stop.abort();
    assert.deepEqual(await result, { ok: false, error: 'cancelled' });
    assert.equal(closed.length, wss?.length ?? 1);
    gate.resolve();
    await Promise.all(closed);
  }
});

test('the first of simultaneous WSS dials wins and the other transport closes', async () => {
  const { hub, run } = pairedDevice();
  const { client } = createMemoryTransportPair();
  let closed = false;
  client.onClose(() => {
    closed = true;
  });
  const result = await run({
    dial: async (address) => (address.kind === 'wss' && address.url === endpoints[0].url ? dialMemory(hub) : client),
  });
  assert.deepEqual(result.ok && result.hub.address, { kind: 'wss', ...endpoints[0] });
  assert.ok(closed);
});

test('a pin failure outranks failed SSH fallback', async () => {
  const { run } = pairedDevice();
  const attempts: string[] = [];
  const failed = await run({
    dial: async (address) => {
      attempts.push(address.kind);
      if (address.kind === 'wss' && address.url === endpoints[1].url) throw new HubDialError('tls_pin_mismatch', 'bad pin');
      throw new Error('offline');
    },
  });
  assert.deepEqual(attempts, ['wss', 'wss', 'ssh']);
  assert.equal(!failed.ok && failed.error, 'tls_pin_mismatch');
});

test('a failed or cancelled bare-code hub lookup closes the normal session and cannot save', async () => {
  const { hub, run, saved } = pairedDevice();
  for (const cancel of [true, false]) {
    const stop = new AbortController();
    const started = Promise.withResolvers<HublinkSession>();
    const lookup = Promise.withResolvers<string>();
    const result = run(
      {
        lookupHubId: (session) => {
          started.resolve(session);
          return lookup.promise;
        },
      },
      { offer: CODE, sshTarget: 'lab', hubKey: hex(hub.keyPair.publicKey), signal: stop.signal },
    );
    const session = await started.promise;
    if (cancel) stop.abort();
    else lookup.reject(new Error('lookup failed'));
    const reply = await result;
    assert.equal(!reply.ok && reply.error, cancel ? 'cancelled' : 'failed');
    assert.equal(session.mux.closed, true);
    lookup.resolve(HUB_ID);
    assert.equal(saved.length, 0);
  }
});

test('cancelling a pairing by code ends the wait and the request stream', async () => {
  const hub = createCodeHub();
  await withManager(hub, async ({ mgr, progress }) => {
    const waiting = progress.next('waiting');
    const result = mgr.pairOffer({ offer: offerFor(hub, { ssh: { host: 'lab' } }) });
    await waiting;
    assert.equal(mgr.cancelPair(), true);
    assert.deepEqual(await result, { ok: false, error: 'cancelled' });
    assert.equal(progress.events.at(-1)?.stage, 'cancelled');
    assert.equal(await hub.cancelled, hub.requests[0].pubkey);
    assert.equal(mgr.store.get(HUB_ID), undefined);
  });
});

test('a pairing whose connection drops while waiting dials again and resumes the claim', async () => {
  const hub = createCodeHub();
  await withManager(hub, async ({ mgr, progress, dialed }) => {
    const first = progress.next('waiting');
    const result = mgr.pairOffer({ offer: offerFor(hub, { ssh: { host: 'lab' } }) });
    const w1 = await first;
    const second = progress.next('waiting');
    hub.dropAll();
    const w2 = await second;
    assert.equal(w2.requestId, w1.requestId);
    hub.decide('approve');
    const res = await result;
    assert.equal(res.ok, true);
    assert.equal(hub.requests.length, 2);
    assert.ok(hub.requests.every((r) => r.code === CODE && r.pubkey === hub.requests[0]!.pubkey));
    assert.equal(dialed.length, 3);
  });
});

test('a rejected pairing and an expired offer end with their stages', async () => {
  const hub = createCodeHub();
  await withManager(hub, async ({ mgr, progress, dialed }) => {
    const waiting = progress.next('waiting');
    const result = mgr.pairOffer({ offer: offerFor(hub, { ssh: { host: 'lab' } }) });
    await waiting;
    hub.decide('reject');
    assert.deepEqual(await result, { ok: false, error: 'pairing_rejected', message: 'declined' });
    assert.deepEqual(progress.events.at(-1), { stage: 'rejected', error: 'pairing_rejected', hubId: HUB_ID });

    const before = dialed.length;
    const expired = await mgr.pairOffer({ offer: offerFor(hub, { ssh: { host: 'lab' }, exp: Date.now() - 1 }) });
    assert.deepEqual(expired, { ok: false, error: 'offer_expired' });
    assert.deepEqual(progress.events.at(-1), { stage: 'expired', error: 'offer_expired' });
    assert.equal(dialed.length, before);
  });
});

test('a bare code pairs over SSH with the hub key, the instance and the remote command path', async () => {
  const hub = createCodeHub();
  await withManager(hub, async ({ mgr, progress, dialed }) => {
    const bin = '/Applications/Hub.app/Contents/Resources/bin/hub';
    assert.deepEqual(await mgr.pairOffer({ offer: 'abcde-fghjk', sshTarget: 'guest@lab' }), {
      ok: false,
      error: 'hub_key_required',
      message: 'a pairing code needs the hub public key',
    });
    const noTarget = await mgr.pairOffer({ offer: 'abcde-fghjk', hubKey: hex(hub.keyPair.publicKey) });
    assert.equal(!noTarget.ok && noTarget.error, 'ssh_target_required');
    assert.equal(dialed.length, 0);

    const waiting = progress.next('waiting');
    const result = mgr.pairOffer({
      offer: 'abcde-fghjk',
      sshTarget: 'guest@lab',
      instance: 'work',
      binary: bin,
      hubKey: Buffer.from(hub.keyPair.publicKey).toString('base64url'),
      name: 'Lab',
    });
    await waiting;
    hub.decide('approve');
    assert.equal((await result).ok, true);
    const address = { kind: 'ssh', target: 'guest@lab', instance: 'work', binary: bin };
    assert.deepEqual(dialed[0], address);
    assert.deepEqual(mgr.store.get(HUB_ID)?.address, address);
    assert.equal(mgr.store.get(HUB_ID)?.name, 'Lab');
  });
});

test('planOfferPairing takes the SSH target from the offer or the arguments and refuses another class', () => {
  const now = 1_700_000_000_000;
  const key = Buffer.alloc(32, 9).toString('base64url');
  const offer = (extra: Partial<PairingOffer>) =>
    encodePairingOffer({ v: 2, t: 'hublink-pair', hub: HUB_ID, key, code: CODE, exp: now + 60_000, cls: 'desktop', ...extra });
  const plan = planOfferPairing(
    {
      offer: offer({
        ssh: { user: 'dev', host: 'lab', instance: 'work', bin: '/opt/hub/bin/hub' },
        wss: [{ url: 'wss://lab:8443/hublink' }],
      }),
    },
    now,
  );
  assert.deepEqual(plan.ssh, { kind: 'ssh', target: 'dev@lab', instance: 'work', binary: '/opt/hub/bin/hub' });
  assert.deepEqual(plan.wss, [{ kind: 'wss', url: 'wss://lab:8443/hublink' }]);
  assert.equal(plan.hubId, HUB_ID);
  assert.deepEqual([...plan.hubKey], [...Buffer.alloc(32, 9)]);
  // The arguments fill in and override the offer's SSH target.
  assert.deepEqual(planOfferPairing({ offer: offer({ ssh: { instance: 'work' } }), sshTarget: 'me@lab2' }, now).ssh, {
    kind: 'ssh',
    target: 'me@lab2',
    instance: 'work',
  });
  const refused = (args: Parameters<typeof planOfferPairing>[0]) => {
    try {
      planOfferPairing(args, now);
    } catch (err) {
      return (err as { code?: string }).code;
    }
    return undefined;
  };
  assert.equal(refused({ offer: offer({ cls: 'mobile', ssh: { host: 'lab' } }) }), 'device_class_mismatch');
  assert.equal(refused({ offer: offer({}) }), 'ssh_target_required');
  assert.equal(refused({ offer: 'https://example.com/pair' }), 'invalid_offer');
  assert.equal(refused({ offer: JSON.stringify({ v: 3, t: 'hublink-pair' }) }), 'unsupported_offer_version');
  assert.equal(refused({ offer: 'ABCDE-FGHJK', sshTarget: 'lab', hubKey: 'zz' }), 'invalid_pubkey');
});

// ---- Against the hub itself ----

/** The hub in process: its routes, access store (with its pairing codes),
 * paired devices and hublink server, with pairing codes on as a published
 * hub with remote.pairing.code on takes them. The app reaches it over memory
 * transports (kind `memory`, a network transport to the hub). */
function realHub() {
  const rig = testHublink();
  const { access, identity, devices, server, records } = rig;
  const close = rig.mount();
  server.setPolicy({ pairingCode: true });
  return {
    access,
    identity,
    devices,
    server,
    records,
    /** The app's dialer: each connection a memory transport to the hublink server. */
    dial: () => {
      const { client, server: hubSide } = createMemoryTransportPair();
      void server.acceptTransport(hubSide);
      return client;
    },
    /** The owner issues a desktop code (as POST /api/access/pair-codes does) and its offer's text. */
    issue(extra: Partial<PairingOffer> = {}) {
      const { view, secret } = access.issuePairCode({ deviceClass: 'desktop', issuer: 'owner' });
      const offer = encodePairingOffer({
        v: 2,
        t: 'hublink-pair',
        hub: identity.hubId,
        key: Buffer.from(identity.staticKeyPair.publicKey).toString('base64url'),
        name: 'Lab Hub',
        code: normalizePairingCode(secret),
        exp: view.expiresAt,
        cls: 'desktop',
        ssh: { host: 'lab' },
        ...extra,
      });
      return { id: view.id, offer };
    },
    close,
  };
}

test('pairing by code with the hub itself: the claim it shows, the approval, then a normal session', async () => {
  const real = realHub();
  try {
    const { id, offer } = real.issue();
    const hubId = real.identity.hubId;
    await withManager(
      createCodeHub(),
      async ({ mgr, progress }) => {
        const device = (await mgr.deviceKeys.loadOrCreate())!;
        const waiting = progress.next('waiting');
        const result = mgr.pairOffer({ offer, deviceName: 'Lab Mac' });
        const w = await waiting;

        // The owner sees the claim: the device's name and the fingerprint the app shows.
        const claimed = real.access.pairCodes.get(id)!;
        assert.equal(claimed.state, 'claimed');
        assert.equal(claimed.claim?.deviceName, 'Lab Mac');
        assert.equal(claimed.claim?.transport, 'memory');
        assert.equal(claimed.claim?.fingerprint, keyFingerprint(device.keyPair.publicKey));
        assert.deepEqual(w, {
          stage: 'waiting',
          hubId,
          decideBy: claimed.claim?.decideBy,
          fingerprint: claimed.claim?.fingerprint,
          requestId: id,
        });
        assert.ok(real.records().some((a) => a.event === 'pairing.code_claim' && a.code_id === id));

        const { approved } = real.access.approvePairCode(id);
        const res = await result;
        assert.equal(res.ok, true);
        assert.equal(real.access.pairCodes.get(id)?.state, 'approved');
        const paired = real.devices.get(approved.deviceId);
        assert.deepEqual(
          { user: paired?.user, deviceClass: paired?.deviceClass, name: paired?.name, pubkey: paired?.pubkey },
          { user: 'owner', deviceClass: 'desktop', name: 'Lab Mac', pubkey: device.publicKeyHex },
        );
        assert.equal(mgr.store.get(hubId)?.deviceId, approved.deviceId);
        assert.equal(mgr.store.get(hubId)?.pubkey, hex(real.identity.staticKeyPair.publicKey));

        // The next session is a normal one: the hub serves its routes to the paired device.
        const snap = mgr.snapshot(hubId);
        assert.equal(snap.state, 'connected');
        assert.equal(snap.session?.mode, 'normal');
        assert.deepEqual(real.server.onlineDeviceIds(), [approved.deviceId]);
        const config = await sendHublinkRequest(snap.session!, new Request(`${remoteHubOrigin(hubId)}/api/config`));
        assert.equal(config.status, 200);
        const { user, client, device_class } = await config.json();
        assert.deepEqual({ user, client, device_class }, { user: 'owner', client: 'remote', device_class: 'desktop' });
      },
      { dialTransport: real.dial },
    );

    // Another device with a wrong code: refused by the hub's code, nothing stored or paired.
    const wrong = real.issue({ code: 'ZZZZZ99999' });
    await withManager(
      createCodeHub(),
      async ({ mgr }) => {
        const res = await mgr.pairOffer({ offer: wrong.offer });
        assert.equal(!res.ok && res.error, PairingErrorCode.CodeInvalid);
        assert.equal(mgr.store.get(hubId), undefined);
        assert.equal(real.access.pairCodes.get(wrong.id)?.state, 'waiting');
        assert.equal(real.devices.size, 1);
      },
      { dialTransport: real.dial },
    );
  } finally {
    await real.close();
  }
});

// ---- Over a real WSS endpoint on 127.0.0.1 ----

async function withWssHub(hub: CodeHub, fn: (ep: { url: string; spkiPin: string }) => Promise<void>): Promise<void> {
  const server = new WssEndpointServer({
    enabled: true,
    host: '127.0.0.1',
    tls: { mode: 'self-signed' },
    onConnection: (t) => void hub.accept(t).catch(() => {}),
  });
  const { url, spkiPin } = await server.start();
  try {
    await fn({ url, spkiPin: spkiPin! });
  } finally {
    await server.close();
  }
}

test('pairing by code over WSS races the endpoints, pins the certificate and stores the winner', async () => {
  const hub = createCodeHub();
  await withWssHub(hub, async ({ url, spkiPin }) => {
    const wrong = generateSelfSignedCert().spkiPin;
    await withManager(
      hub,
      async ({ mgr, progress }) => {
        // A wrong pin alone fails in TLS, before any hublink byte.
        const refused = await mgr.pairOffer({ offer: offerFor(hub, { wss: [{ url, pin: wrong }] }) });
        assert.equal(!refused.ok && refused.error, 'tls_pin_mismatch');
        assert.equal(hub.requests.length, 0);

        const waiting = progress.next('waiting');
        const result = mgr.pairOffer({
          offer: offerFor(hub, {
            wss: [
              { url, pin: wrong },
              { url, pin: spkiPin },
            ],
          }),
        });
        await waiting;
        hub.decide('approve');
        const res = await result;
        assert.equal(res.ok, true);
        assert.deepEqual(mgr.store.get(HUB_ID)?.address, { kind: 'wss', url, spkiPin });
        assert.equal(mgr.snapshot(HUB_ID).state, 'connected');
        assert.equal(mgr.snapshot(HUB_ID).session?.transportKind, 'wss');
      },
      { dialTransport: undefined },
    );
  });
});

test('a stored WSS hub whose certificate does not match its pin is an error by code', async () => {
  const hub = createCodeHub();
  await withWssHub(hub, async ({ url }) => {
    const dir = await mkdtemp(join(tmpdir(), 'hub-wss-pin-'));
    const store = new HubsStore(dir);
    await writeFile(
      store.file,
      JSON.stringify({
        version: 1,
        hubs: [
          {
            id: HUB_ID,
            name: 'Lab',
            address: { kind: 'wss', url, spkiPin: generateSelfSignedCert().spkiPin },
            pubkey: hex(hub.keyPair.publicKey),
          },
        ],
      }),
      { mode: 0o600 },
    );
    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(),
      appVersion: '1.0.0-test',
      reconnectMinMs: 60_000,
    });
    try {
      await mgr.start();
      const snap = await mgr.connect(HUB_ID);
      assert.equal(snap.state, 'error');
      assert.equal(snap.errorCode, 'tls_pin_mismatch');
      assert.equal(hub.sessions.length, 0);
    } finally {
      mgr.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test('dialWss trusts the system store without a pin, with the host name checked', async () => {
  const cert = generateSelfSignedCert({ commonName: 'localhost', dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
  const server = new WssEndpointServer({
    enabled: true,
    host: '127.0.0.1',
    tls: { mode: 'provided', cert: cert.certPem, key: cert.keyPem },
  });
  const { port } = await server.start();
  const address: Extract<KnownHubAddress, { kind: 'wss' }> = { kind: 'wss', url: `wss://localhost:${port}/hublink` };
  try {
    const transport = await dialWss(address, { ca: cert.certPem });
    assert.equal(transport.kind, 'wss');
    transport.close('done');
    // Not in the trust store: refused by code.
    await assert.rejects(dialWss(address), (err: unknown) => err instanceof HubDialError && err.code === 'tls_cert_untrusted');
    // Pinned to the right key, the system's trust does not matter.
    const pinned = await dialWss({ ...address, spkiPin: cert.spkiPin });
    pinned.close('done');
    await assert.rejects(
      dialWss({ ...address, spkiPin: generateSelfSignedCert().spkiPin }),
      (err: unknown) => err instanceof HubDialError && err.code === 'tls_pin_mismatch',
    );
    await assert.rejects(
      dialWss({ kind: 'wss', url: `ws://localhost:${port}/hublink` }),
      (err: unknown) => err instanceof HubDialError && err.code === 'invalid_address',
    );
  } finally {
    await server.close();
  }
});
