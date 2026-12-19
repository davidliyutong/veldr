// Exercise the real hub over an in-memory WSS transport. Pairing actions
// use the same Access instance as the HTTP routes.
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '../../../backend/shared/proto/hublink/hello.ts';
import { createMemoryTransportPair, type MemoryLinkController } from '../../../backend/shared/proto/hublink/memory.ts';
import { PAIRING_CODE_CAPABILITY, normalizePairingCode } from '../../../backend/shared/proto/pairing/request.ts';
import { acceptServerSession } from '../../../backend/shared/proto/hublink/session.ts';
import { encodePairingOffer, type PairingOffer } from '../../../backend/shared/proto/pairing/offer.ts';
import type { Transport as BackendTransport } from '../../../backend/shared/proto/hublink/transport.ts';
import { base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import { codeDeadline, type DeviceClass, type PairCodeView } from '../../../backend/kernel/access/index.ts';
import type { PairedDevice } from '../../../backend/kernel/devices/index.ts';
import { HUBLINK_SERVER_CAPS, type HublinkServerOptions } from '../../../backend/kernel/hublink/server.ts';
import { gpu, local, testHublink } from '../../../backend/kernel/hublink/testing.ts';
import {
  LOCAL_ACCOUNT_ID,
  MemoryIndexedDbDriver,
  MobileNamespaceStore,
  generateMobileDeviceKeyBundle,
  type HubPairingRecord,
  type MobileDeviceKeyBundle,
} from '../storage/index.ts';
import { openMobileHublinkSession, type MobileHublinkSession, type Transport } from '../transport/index.ts';

export type Cleanups = Array<() => Promise<void> | void>;

/** The transport as the WSS endpoint makes it: single pipe, kind `wss`. */
const asWss = (t: BackendTransport): BackendTransport => ({
  kind: 'wss',
  maxMessage: t.maxMessage,
  lanes: t.lanes,
  close: (reason) => t.close(reason),
  onClose: (fn) => t.onClose(fn),
});

export type HubRig = ReturnType<typeof hubRig>;

export interface CodePairing {
  readonly code: string;
  /** Its id on the Hub (`/api/access/pair-codes/:cid`). */
  readonly id: string;
  view(): PairCodeView;
  /** How often the Hub took the code from a device: a resumed wait counts again. */
  readonly claims: number;
  /** The fingerprint of the claiming device's key, as the Hub's screen shows it. */
  readonly claimFingerprint: string | undefined;
  approve(): Promise<PairedDevice>;
  reject(): PairCodeView;
  /** The Hub's clock moves past the claim's deadline (or the code's), which lapses it. */
  expire(): void;
}

export function hubRig(
  cleanups: Cleanups,
  opts: {
    readonly server?: Partial<HublinkServerOptions>;
    /** The Hub's name, which its offers carry and it tells the phone
     * (`hub_name`); null: it has none to tell (`hub_name` null). */
    readonly hubName?: string | null;
    /** The label of the Hub's own machine, which it lists when given. */
    readonly localLabel?: string;
  } = {},
) {
  let hubName = opts.hubName === undefined ? 'Lab Hub' : opts.hubName;
  // The Hub's clock: expire() moves it past a deadline.
  let skew = 0;
  const now = () => Date.now() + skew;
  const rig = testHublink({
    now,
    specs: opts.localLabel ? [{ ...local, label: opts.localLabel }, gpu] : [gpu],
    hubName: () => hubName ?? '',
    serverOpts: opts.server,
  });
  cleanups.push(rig.mount());
  const { access, identity, devices, hub, server, records } = rig;

  /** The Hub's side of the connections still open, and their links. */
  const open = new Set<BackendTransport>();
  const links = new Map<BackendTransport, MemoryLinkController>();
  const pipe = () => {
    const { client, server: serverSide, link } = createMemoryTransportPair({ singlePipe: true });
    const hubSide = asWss(serverSide);
    open.add(hubSide);
    links.set(hubSide, link);
    hubSide.onClose(() => {
      open.delete(hubSide);
      links.delete(hubSide);
    });
    const transport = asWss(client) as unknown as Transport;
    cleanups.push(() => transport.close('test done'));
    return { hubSide, transport };
  };

  /** Opens a connection to the Hub as the phone's WSS transport would; urls records the URLs asked for. */
  const urls: string[] = [];
  const connectTransport = async (url = 'wss://hub.example.test/hublink'): Promise<Transport> => {
    urls.push(url);
    const { hubSide, transport } = pipe();
    void server.acceptTransport(hubSide, { remote: '192.0.2.7:50000' });
    return transport;
  };

  /** Opens a connection to a Hub of a release before pairing codes, with this
   * Hub's key: unknown devices enter its pairing-only mode, and its hello
   * lacks `pairing.code`. oldHubStreams records the kinds of the streams
   * devices open on it. */
  const oldHubStreams: string[] = [];
  const connectOldHub = async (url = 'wss://hub.example.test/hublink'): Promise<Transport> => {
    urls.push(url);
    const { hubSide, transport } = pipe();
    void acceptServerSession(hubSide, {
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: HUBLINK_SERVER_CAPS.filter((c) => c !== PAIRING_CODE_CAPABILITY),
        build: 'old-hub',
      },
      staticKeyPair: identity.staticKeyPair,
      lookupDevice: () => ({ status: 'unknown', allowPairing: true }),
      mux: { onStream: (stream) => void oldHubStreams.push(stream.kind) },
    }).catch(() => {});
    return transport;
  };

  /** Connects the phone with keys and the Hub's key pinned. */
  const connect = async (keys: MobileDeviceKeyBundle): Promise<MobileHublinkSession> => {
    const session = await openMobileHublinkSession(await connectTransport(), {
      staticKeyPair: { privateKey: keys.noisePrivateKey, publicKey: keys.noisePublicKeyRaw },
      pinnedHubPubkey: identity.staticKeyPair.publicKey,
    });
    cleanups.push(() => session.close('test done'));
    return session;
  };

  // The code offers carry by default: the last one issued.
  let offeredCode = 'ABCDE12345';

  /** A pairing offer of this Hub, as its Settings show it. */
  const offer = (o: Partial<PairingOffer> = {}): PairingOffer => ({
    v: 2,
    t: 'hublink-pair',
    hub: identity.hubId,
    key: base64UrlEncode(identity.staticKeyPair.publicKey),
    ...(hubName ? { name: hubName } : {}),
    code: offeredCode,
    exp: Date.now() + 10 * 60_000,
    cls: 'mobile',
    wss: [{ url: 'wss://hub.example.test/hublink' }],
    ...o,
  });

  const issueCode = (o: { readonly deviceClass?: DeviceClass } = {}): CodePairing => {
    server.setPolicy({ pairingCode: true });
    const { view, secret } = access.issuePairCode({ deviceClass: o.deviceClass ?? 'mobile', issuer: 'admin' });
    const id = view.id;
    offeredCode = normalizePairingCode(secret);
    const current = (): PairCodeView => {
      const v = access.pairCodes.get(id);
      if (!v) throw new Error(`pairing code ${id} is gone`);
      return v;
    };
    return {
      code: offeredCode,
      id,
      view: current,
      get claims() {
        return records().filter((a) => a.event === 'pairing.code_claim' && a.code_id === id).length;
      },
      get claimFingerprint() {
        return access.pairCodes.get(id)?.claim?.fingerprint;
      },
      async approve() {
        const { approved } = access.approvePairCode(id);
        const device = devices.get(approved.deviceId);
        if (!device) throw new Error(`device ${approved.deviceId} was not registered`);
        return device;
      },
      reject: () => access.cancelPairCode(id),
      expire() {
        const v = current();
        skew += Math.max(0, codeDeadline(v) - now()) + 1;
        access.pairCodes.prune();
      },
    };
  };

  return {
    hub,
    identity,
    access,
    devices,
    server,
    get audit() {
      return records();
    },
    connect,
    connectTransport,
    connectOldHub,
    oldHubStreams,
    urls,
    offer,
    offerLink: (o?: PairingOffer) => encodePairingOffer(o ?? offer()),
    /** The Hub's host is named anew: what it tells from then on. */
    rename(name: string) {
      hubName = name;
    },
    issueCode,
    /** Ends every open connection, as a lost network would. */
    drop() {
      for (const t of [...open]) t.close('network lost');
    },
    // End-to-end tests can deliver the first reply without the next
    // control message arriving in the same microtask queue.
    pauseAfterNextReply() {
      for (const link of links.values())
        link.intercept((from, lane, message) => {
          if (from === 'server') link.pause(from, lane);
          return message;
        });
    },
    /** Silences every open connection both ways without closing it, as a
     * phone that locked or left the network leaves its connections. */
    silence() {
      for (const link of links.values()) link.intercept(() => null);
    },
  };
}

/** A direct pairing per Hub. Optional connection times can differ from pairing order. */
export async function pairedPhone(
  rigs: ReadonlyArray<readonly [name: string, rig: HubRig, connectedAt?: number]>,
  store = new MobileNamespaceStore(new MemoryIndexedDbDriver()),
) {
  const keys = await generateMobileDeviceKeyBundle(LOCAL_ACCOUNT_ID);
  await store.saveDeviceKeys(keys);
  const pairings: HubPairingRecord[] = [];
  for (const [i, [name, rig, connectedAt]] of rigs.entries()) {
    const dev = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const rec = await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rig.identity.hubId,
      hubName: name,
      hubPubkey: rig.offer().key,
      deviceId: dev.id,
      deviceName: 'Phone',
      directEndpoints: [{ kind: 'wss', url: `wss://${name}.test/hublink`, priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 1_000 + i,
      revoked: false,
    });
    pairings.push(rec);
    if (connectedAt !== undefined) await store.updateSession(rec, { transport: 'wss', connectedAt, leaseExpiresAt: null });
  }
  const byUrl = new Map(rigs.map(([name, rig]) => [`wss://${name}.test/hublink`, rig]));
  let last: Transport | undefined;
  return {
    store,
    pairings,
    async connectWss(url: string) {
      const rig = byUrl.get(url);
      if (!rig) throw new Error(`no rig for ${url}`);
      const transport = await rig.connectTransport(url);
      last = transport;
      return transport;
    },
    closeLastTransport: (reason: string) => last?.close(reason),
  };
}
