// A real Hub in process for the phone's tests: the backend's routes, guards,
// access store (its one-time pairing codes among them) and hublink server,
// which the PWA's client stack reaches over an in-memory single-pipe
// transport of kind `wss`, as the Hub's WSS endpoint hands its connections to
// the hublink server. An administrator's part (issuing a code, approving or
// rejecting its claim) goes through the Hub's Access, as its routes do; a
// Hub of a release before pairing codes is a bare hublink session.
import { discard } from '../../../backend/shared/lib/log.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '../../../backend/shared/proto/hublink/hello.ts';
import { createMemoryTransportPair, type MemoryLinkController } from '../../../backend/shared/proto/hublink/memory.ts';
import { PAIRING_CODE_CAPABILITY, normalizePairingCode } from '../../../backend/shared/proto/hublink/pairing.ts';
import { acceptServerSession } from '../../../backend/shared/proto/hublink/session.ts';
import { encodePairingOffer, type PairingOffer } from '../../../backend/shared/proto/pairing/offer.ts';
import type { Transport as BackendTransport } from '../../../backend/shared/proto/hublink/transport.ts';
import { base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import { Access, type DeviceClass, type PairCodeView } from '../../../backend/kernel/access/index.ts';
import { auditLog } from '../../../backend/kernel/audit.ts';
import { Keybindings } from '../../../backend/kernel/config/keybindings/index.ts';
import { hubModules } from '../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../backend/kernel/config/settings/index.ts';
import { PairedDevices, ephemeralHubIdentity, type PairedDevice } from '../../../backend/kernel/devices/index.ts';
import { createHub } from '../../../backend/kernel/hub.ts';
import { Guard } from '../../../backend/kernel/http/guard.ts';
import { HUBLINK_SERVER_CAPS, HublinkServer, type HublinkServerOptions } from '../../../backend/kernel/hublink/server.ts';
import { Machines } from '../../../backend/kernel/machines/manager.ts';
import { Registry } from '../../../backend/kernel/machines/registry.ts';
import { describedFeatures, hostRoutes } from '../../../backend/hosts/common/compose.ts';
import type { MobileDeviceKeyBundle } from '../storage/index.ts';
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

/** A code the Hub issued, and what the tests do with it as its administrator. */
export interface CodePairing {
  /** The code, as the administrator reads it out (normalized). */
  readonly code: string;
  /** Its id on the Hub (`/api/access/pair-codes/:cid`). */
  readonly id: string;
  /** The code as the administrators' pages see it. */
  view(): PairCodeView;
  /** How often the Hub took the code from a device: a resumed wait counts again. */
  readonly claims: number;
  /** The fingerprint of the claiming device's key, as the Hub's screen shows it. */
  readonly claimFingerprint: string | undefined;
  /** The administrator approves the claim: the Hub pairs the device. */
  approve(): Promise<PairedDevice>;
  /** The administrator rejects the claim (or withdraws an unclaimed code). */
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
  const audit: Array<Record<string, unknown>> = [];
  let hubName = opts.hubName === undefined ? 'Lab Hub' : opts.hubName;
  // The Hub's clock: expire() moves it past a deadline.
  let skew = 0;
  const now = () => Date.now() + skew;
  const access = new Access(undefined, { now });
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
      specs: [
        ...(opts.localLabel ? [{ id: 'local', label: opts.localLabel, kind: 'local' as const, enabled: true }] : []),
        { id: 'm1', label: 'GPU Box', kind: 'ssh', target: 'gpu.example', enabled: true },
      ],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('offline')),
    }),
    settings,
    features,
  });
  const stopRoutes = hostRoutes(hub, {
    settings,
    keybindings: new Keybindings(''),
    identity,
    devices,
    sshLogin: false,
    hubName: () => hubName ?? '',
  });

  const server = new HublinkServer({
    hub,
    identity,
    devices,
    access,
    audit: hub.http.options.audit,
    settings,
    logger: discard,
    ...opts.server,
  });
  cleanups.push(async () => {
    await server.close();
    stopRoutes();
  });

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

  /** An administrator issues a code (Access.issuePairCode, as POST
   * /api/access/pair-codes does) with pairing codes on, as a Hub with its
   * WSS endpoint published and remote.pairing.code on lets them in. Offers
   * carry it from then on. */
  const issueCode = (o: { readonly user?: string; readonly deviceClass?: DeviceClass } = {}): CodePairing => {
    server.setPolicy({ pairingCode: true });
    const { view, secret } = access.issuePairCode({ user: o.user ?? 'owner', deviceClass: o.deviceClass ?? 'mobile', issuer: 'admin' });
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
        return audit.filter((a) => a.event === 'pairing.code_claim' && a.code_id === id).length;
      },
      get claimFingerprint() {
        return access.pairCodes.get(id)?.claim?.fingerprint;
      },
      async approve() {
        const { approved } = await access.approvePairCode(id);
        const device = devices.get(approved.deviceId);
        if (!device) throw new Error(`device ${approved.deviceId} was not registered`);
        return device;
      },
      reject: () => access.cancelPairCode(id),
      expire() {
        const v = current();
        skew += Math.max(0, (v.claim?.decideBy ?? v.expiresAt) - now()) + 1;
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
    audit,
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
    /** Silences every open connection both ways without closing it, as a
     * phone that locked or left the network leaves its connections. */
    silence() {
      for (const link of links.values()) link.intercept(() => null);
    },
  };
}
