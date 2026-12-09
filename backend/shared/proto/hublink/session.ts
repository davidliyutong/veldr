// L2 Session for hublink: Noise_IK_25519_ChaChaPoly_BLAKE2s handshake +
// hello version/capability negotiation + per-lane AEAD encryption + L1 Mux
// (PLAN.md §6.2 & §6.8).
//
// Depends ONLY on L0 Transport types (`./transport`), L1 Mux (`./frame`,
// `./mux`), and L2 Noise/Hello/Verify primitives.
import { AEAD_TAG_LEN, zeroize, type X25519KeyPair } from './crypto';
import { ENCRYPTED_OVERHEAD, MAX_WIRE_FRAME } from './frame';
import {
  HUBLINK_PROLOGUE,
  HublinkHandshakeError,
  decodeHello,
  decodeHelloReply,
  encodeHello,
  encodeHelloReply,
  negotiateHello,
  type Hello,
  type HelloAccept,
  type HelloReject,
  type SessionMode,
} from './hello';
import { Multiplexer, type MuxOptions, type MuxStream } from './mux';
import { NoiseIKInitiator, NoiseIKResponder, derivePerLaneCiphers, type PerLaneCiphers } from './noise';
import { LANE_ID, isSinglePipe, laneFromId, type Lane, type LaneClass, type Transport } from './transport';
import { deriveSessionVerifyKey } from './verify';

const LANE_AD: Readonly<Record<LaneClass, Uint8Array>> = {
  control: Uint8Array.of(LANE_ID.control),
  events: Uint8Array.of(LANE_ID.events),
  bulk: Uint8Array.of(LANE_ID.bulk),
};

export type DeviceLookupResult =
  | { readonly status: 'ok'; readonly deviceId: string; readonly principal?: unknown }
  | { readonly status: 'unknown'; readonly allowPairing?: boolean }
  | { readonly status: 'revoked'; readonly deviceId?: string }
  /** The server takes no session now (it has as many as it keeps): the
   * transport closes with reason and no reply, as a connection the server
   * refuses before its handshake does, so the hello's replies stay as they are. */
  | { readonly status: 'drop'; readonly reason: string };

export type LookupDevice = (clientStaticPubKey: Uint8Array, clientHello: Hello) => DeviceLookupResult | Promise<DeviceLookupResult>;

export type SessionMuxOptions = Omit<MuxOptions, 'role' | 'singlePipe' | 'maxFrameBytes'>;

export interface ClientSessionOptions {
  readonly hello: Hello;
  /** Required for every non-stdio transport. */
  readonly staticKeyPair?: X25519KeyPair;
  /** Server's pinned static X25519 public key (32 bytes); required for non-stdio. */
  readonly serverStaticPubKey?: Uint8Array;
  /** Deterministic ephemeral keypair override for test vectors only. */
  readonly ephemeralKeyPair?: X25519KeyPair;
  /** Handshake timeout in milliseconds. Default: 15000. */
  readonly handshakeTimeoutMs?: number;
  readonly mux?: SessionMuxOptions;
}

export interface ServerSessionOptions {
  readonly hello: Hello;
  /** Server's static X25519 keypair; required for every non-stdio transport. */
  readonly staticKeyPair?: X25519KeyPair;
  /** Static pubkey lookup against paired_devices; required for non-stdio. */
  readonly lookupDevice?: LookupDevice;
  /** Deterministic ephemeral keypair override for test vectors only. */
  readonly ephemeralKeyPair?: X25519KeyPair;
  /** Handshake timeout in milliseconds. Default: 15000. */
  readonly handshakeTimeoutMs?: number;
  /** Grace delay before closing transport after sending an encrypted HelloReject. Default: 1000ms. */
  readonly rejectCloseDelayMs?: number;
  readonly mux?: SessionMuxOptions;
}

export interface HublinkSession {
  readonly role: 'initiator' | 'responder';
  readonly transportKind: Transport['kind'];
  readonly encrypted: boolean;
  readonly mode: SessionMode;
  readonly proto: number;
  readonly api: number;
  readonly caps: readonly string[];
  readonly peerBuild: string;
  /** Authenticated remote static X25519 public key (32 bytes) on Noise sessions. */
  readonly peerStaticPubKey?: Uint8Array;
  /** Device ID returned by server's lookupDevice (normal authenticated Noise sessions). */
  readonly deviceId?: string;
  /** Opaque principal returned by server's lookupDevice. */
  readonly principal?: unknown;
  /** 32-byte Noise IK handshake hash `h` (undefined on plaintext stdio). */
  readonly handshakeHash?: Uint8Array;
  /** 64-char hex vault verify key: derived from Noise handshake hash on remote
   * sessions (PLAN.md §6.8), or from stdio hello in built-in mode. */
  readonly verifyKey?: string;
  /** Underlying L1 Multiplexer for streams, ping, goaway, and session messages. */
  readonly mux: Multiplexer;
  openStream: Multiplexer['openStream'];
  ping: Multiplexer['ping'];
  close(reason?: string): void;
}

export type { MuxStream };

/** Wraps an L0 Transport with 6 independent per-lane, per-direction Noise CipherStates.
 * Each wire message is `[u8 laneId][ChaChaPoly(key[lane,dir], nonce++, ad=[laneId], plaintext)]`,
 * guaranteeing cross-lane out-of-order decryption on 3-lane transports and lane
 * demultiplexing on single-pipe transports. */
function wrapEncryptedTransport(
  l0: Transport,
  ciphers: PerLaneCiphers,
): {
  readonly transport: Transport;
  readonly onControlWire: (wire: Uint8Array) => void;
} {
  const single = isSinglePipe(l0);
  const maxWire = Math.min(MAX_WIRE_FRAME, l0.maxMessage);
  const maxPlain = maxWire - ENCRYPTED_OVERHEAD;
  let closed = false;
  const closeListeners = new Set<(reason: string) => void>();
  const receivers: Partial<Record<LaneClass, (msg: Uint8Array) => void>> = {};
  const preDeliver: Record<LaneClass, Uint8Array[]> = { control: [], events: [], bulk: [] };

  const tearDown = (reason: string) => {
    if (closed) return;
    closed = true;
    ciphers.destroy();
    preDeliver.control.length = 0;
    preDeliver.events.length = 0;
    preDeliver.bulk.length = 0;
    l0.close(reason);
    const list = [...closeListeners];
    closeListeners.clear();
    for (const fn of list) fn(reason);
  };

  l0.onClose((reason) => tearDown(reason));

  const deliverPlain = (lane: LaneClass, plain: Uint8Array) => {
    if (closed) return;
    const fn = receivers[lane];
    if (fn) fn(plain);
    else preDeliver[lane].push(plain);
  };

  const handleSingleWire = (wire: Uint8Array) => {
    if (closed) return;
    if (wire.byteLength < 1 + AEAD_TAG_LEN) {
      tearDown('encrypted frame truncated');
      return;
    }
    const lane = laneFromId(wire[0]!);
    if (!lane) {
      tearDown(`invalid lane tag ${wire[0]}`);
      return;
    }
    let plain: Uint8Array;
    try {
      plain = ciphers.recv[lane].decryptWithAd(LANE_AD[lane], wire.subarray(1));
    } catch {
      tearDown('AEAD decryption failed');
      return;
    }
    deliverPlain(lane, plain);
  };

  const handleMultiWire = (lane: LaneClass) => (wire: Uint8Array) => {
    if (closed) return;
    if (wire.byteLength < 1 + AEAD_TAG_LEN) {
      tearDown('encrypted frame truncated');
      return;
    }
    if (wire[0] !== LANE_ID[lane]) {
      tearDown(`lane tag mismatch on ${lane}: got ${wire[0]}`);
      return;
    }
    let plain: Uint8Array;
    try {
      plain = ciphers.recv[lane].decryptWithAd(LANE_AD[lane], wire.subarray(1));
    } catch {
      tearDown('AEAD decryption failed');
      return;
    }
    deliverPlain(lane, plain);
  };

  const onControlWire = single ? handleSingleWire : handleMultiWire('control');

  if (single) {
    l0.lanes.control.onMessage(onControlWire);
  } else {
    l0.lanes.control.onMessage(onControlWire);
    l0.lanes.events.onMessage(handleMultiWire('events'));
    l0.lanes.bulk.onMessage(handleMultiWire('bulk'));
  }

  const makeLane = (lane: LaneClass): Lane => ({
    send(plaintext: Uint8Array): boolean {
      if (closed) return false;
      if (plaintext.byteLength > maxPlain) {
        throw new RangeError(`plaintext frame ${plaintext.byteLength} exceeds max ${maxPlain}`);
      }
      const ct = ciphers.send[lane].encryptWithAd(LANE_AD[lane], plaintext);
      const wire = new Uint8Array(1 + ct.byteLength);
      wire[0] = LANE_ID[lane];
      wire.set(ct, 1);
      return l0.lanes[lane].send(wire);
    },
    onDrain(fn: () => void): void {
      l0.lanes[lane].onDrain(fn);
    },
    onMessage(fn: (msg: Uint8Array) => void): void {
      receivers[lane] = fn;
      while (!closed && preDeliver[lane].length > 0 && receivers[lane]) {
        receivers[lane]!(preDeliver[lane].shift()!);
      }
    },
  });

  return {
    onControlWire,
    transport: {
      kind: l0.kind,
      maxMessage: maxPlain,
      lanes: {
        control: makeLane('control'),
        events: makeLane('events'),
        bulk: makeLane('bulk'),
      },
      close(reason = 'closed') {
        tearDown(reason);
      },
      onClose(fn: (reason: string) => void) {
        if (closed) {
          queueMicrotask(() => fn('closed'));
          return;
        }
        closeListeners.add(fn);
      },
    },
  };
}

interface ReceivedOnce {
  readonly message: Uint8Array;
  /** Replays any pipelined control frames that arrived after `message` and
   * before the post-handshake handler was installed. */
  drainOverflow(handler: (msg: Uint8Array) => void): void;
}

function receiveOnce(transport: Transport, timeoutMs: number): Promise<ReceivedOnce> {
  return new Promise<ReceivedOnce>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const overflow: Uint8Array[] = [];

    const finish = (err: Error | null, msg?: Uint8Array) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (err) {
        overflow.length = 0;
        reject(err);
      } else {
        resolve({
          message: msg!,
          drainOverflow(handler: (m: Uint8Array) => void) {
            while (overflow.length > 0) handler(overflow.shift()!);
          },
        });
      }
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        transport.close('handshake timeout');
        finish(new HublinkHandshakeError('handshake_failed', `handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    }

    transport.onClose((reason) => {
      finish(new HublinkHandshakeError('handshake_failed', `transport closed during handshake: ${reason}`));
    });

    transport.lanes.control.onMessage((msg) => {
      if (!settled) finish(null, msg);
      else overflow.push(msg);
    });
  });
}

function scheduleRejectClose(transport: Transport, reason: string, delayMs: number): void {
  // Ignore any further inbound messages from the rejected peer while letting the
  // encrypted HelloReject frame flush cleanly.
  transport.lanes.control.onMessage(() => {});
  const timer = setTimeout(() => transport.close(reason), delayMs);
  (timer as { unref?: () => void }).unref?.();
  transport.onClose(() => clearTimeout(timer));
}

/** Opens a client (initiator) hublink session over an L0 Transport.
 * Uses Noise_IK_25519_ChaChaPoly_BLAKE2s for every non-stdio transport; skips
 * Noise on stdio. */
export async function openClientSession(transport: Transport, opts: ClientSessionOptions): Promise<HublinkSession> {
  const timeoutMs = opts.handshakeTimeoutMs ?? 15_000;

  if (transport.kind === 'stdio') {
    const clientHelloBytes = encodeHello(opts.hello);
    const replyPromise = receiveOnce(transport, timeoutMs);
    transport.lanes.control.send(clientHelloBytes);
    const received = await replyPromise;
    const reply = decodeHelloReply(received.message);
    if (!reply.ok) {
      transport.close(reply.error);
      throw new HublinkHandshakeError(reply.error, `stdio hello rejected: ${reply.error}`, {
        proto: reply.proto,
        api: reply.api,
        build: reply.build,
      });
    }
    if (reply.proto < opts.hello.proto.min || reply.proto > opts.hello.proto.max) {
      transport.close('proto_mismatch');
      throw new HublinkHandshakeError('proto_mismatch', `server chose unsupported proto ${reply.proto}`);
    }
    if (reply.api < opts.hello.api.min || reply.api > opts.hello.api.max) {
      transport.close('api_mismatch');
      throw new HublinkHandshakeError('api_mismatch', `server chose unsupported api ${reply.api}`);
    }
    let muxControlHandler: ((m: Uint8Array) => void) | undefined;
    const tapTransport: Transport = {
      ...transport,
      lanes: {
        ...transport.lanes,
        control: {
          send: (m) => transport.lanes.control.send(m),
          onDrain: (fn) => transport.lanes.control.onDrain(fn),
          onMessage: (fn) => {
            muxControlHandler = fn;
            transport.lanes.control.onMessage(fn);
          },
        },
      },
    };
    const mux = new Multiplexer(
      isSinglePipe(transport)
        ? {
            ...tapTransport,
            lanes: { control: tapTransport.lanes.control, events: tapTransport.lanes.control, bulk: tapTransport.lanes.control },
          }
        : tapTransport,
      {
        ...opts.mux,
        role: 'initiator',
        singlePipe: isSinglePipe(transport),
        maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage),
      },
    );
    if (muxControlHandler) received.drainOverflow(muxControlHandler);
    return {
      role: 'initiator',
      transportKind: transport.kind,
      encrypted: false,
      mode: reply.mode ?? 'normal',
      proto: reply.proto,
      api: reply.api,
      caps: reply.caps,
      peerBuild: reply.build,
      verifyKey: opts.hello.verifyKey,
      mux,
      openStream: (o) => mux.openStream(o),
      ping: (p, t) => mux.ping(p, t),
      close: (r) => mux.close(r),
    };
  }

  // Non-stdio: Noise IK is mandatory.
  if (!opts.staticKeyPair || !opts.serverStaticPubKey) {
    transport.close('missing noise keys');
    throw new HublinkHandshakeError('handshake_failed', 'Noise IK requires staticKeyPair and serverStaticPubKey on non-stdio transports');
  }
  // Never carry a plaintext verifyKey inside a Noise hello; remote mode derives it from handshake hash.
  const helloWithoutKey: Hello = {
    proto: opts.hello.proto,
    api: opts.hello.api,
    caps: opts.hello.caps,
    build: opts.hello.build,
  };
  const clientHelloBytes = encodeHello(helloWithoutKey);

  const noise = new NoiseIKInitiator({
    staticKeyPair: opts.staticKeyPair,
    remoteStaticPubKey: opts.serverStaticPubKey,
    prologue: HUBLINK_PROLOGUE,
    ephemeralKeyPair: opts.ephemeralKeyPair,
  });

  const msg1 = noise.writeMessage1(clientHelloBytes);
  const msg2Promise = receiveOnce(transport, timeoutMs);
  transport.lanes.control.send(msg1);

  const received = await msg2Promise;
  let decryptedPayload: Uint8Array;
  let result: ReturnType<NoiseIKInitiator['readMessage2']>['result'];
  try {
    const r = noise.readMessage2(received.message);
    decryptedPayload = r.payload;
    result = r.result;
  } catch (err) {
    transport.close('noise handshake failed');
    throw new HublinkHandshakeError('handshake_failed', err instanceof Error ? err.message : String(err));
  }

  const cleanupRawResult = () => {
    zeroize(result.kInitiatorToResponder);
    zeroize(result.kResponderToInitiator);
    result.cInitiatorToResponder.destroy();
    result.cResponderToInitiator.destroy();
  };

  let reply: ReturnType<typeof decodeHelloReply>;
  try {
    reply = decodeHelloReply(decryptedPayload);
  } catch (err) {
    cleanupRawResult();
    transport.close('bad_hello');
    throw err;
  }

  if (!reply.ok) {
    cleanupRawResult();
    transport.close(reply.error);
    throw new HublinkHandshakeError(reply.error, `handshake rejected: ${reply.error}`, {
      proto: reply.proto,
      api: reply.api,
      build: reply.build,
    });
  }

  if (reply.proto < opts.hello.proto.min || reply.proto > opts.hello.proto.max) {
    cleanupRawResult();
    transport.close('proto_mismatch');
    throw new HublinkHandshakeError('proto_mismatch', `server selected out-of-range proto ${reply.proto}`, {
      proto: reply.peer?.proto,
      api: reply.peer?.api,
      build: reply.build,
    });
  }
  if (reply.api < opts.hello.api.min || reply.api > opts.hello.api.max) {
    cleanupRawResult();
    transport.close('api_mismatch');
    throw new HublinkHandshakeError('api_mismatch', `server selected out-of-range api ${reply.api}`, {
      proto: reply.peer?.proto,
      api: reply.peer?.api,
      build: reply.build,
    });
  }

  const laneCiphers = derivePerLaneCiphers(result.kInitiatorToResponder, result.kResponderToInitiator, 'initiator');
  const handshakeHash = result.handshakeHash.slice();
  const peerStaticPubKey = result.remoteStaticPubKey.slice();
  cleanupRawResult();

  const verifyKey = deriveSessionVerifyKey(handshakeHash);
  const enc = wrapEncryptedTransport(transport, laneCiphers);
  const mux = new Multiplexer(enc.transport, {
    ...opts.mux,
    role: 'initiator',
    singlePipe: isSinglePipe(transport),
    maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage) - ENCRYPTED_OVERHEAD,
  });
  received.drainOverflow(enc.onControlWire);

  return {
    role: 'initiator',
    transportKind: transport.kind,
    encrypted: true,
    mode: reply.mode ?? 'normal',
    proto: reply.proto,
    api: reply.api,
    caps: reply.caps,
    peerBuild: reply.build,
    peerStaticPubKey,
    handshakeHash,
    verifyKey,
    mux,
    openStream: (o) => mux.openStream(o),
    ping: (p, t) => mux.ping(p, t),
    close: (r) => mux.close(r),
  };
}

/** Accepts a server (responder) hublink session over an L0 Transport.
 * Uses Noise_IK_25519_ChaChaPoly_BLAKE2s for every non-stdio transport; skips
 * Noise on stdio. */
export async function acceptServerSession(transport: Transport, opts: ServerSessionOptions): Promise<HublinkSession> {
  const timeoutMs = opts.handshakeTimeoutMs ?? 15_000;
  const rejectCloseDelayMs = opts.rejectCloseDelayMs ?? 1000;

  if (transport.kind === 'stdio') {
    const received = await receiveOnce(transport, timeoutMs);
    let clientHello: Hello;
    try {
      clientHello = decodeHello(received.message);
    } catch (err) {
      const rej: HelloReject = { ok: false, error: 'bad_hello', build: opts.hello.build };
      transport.lanes.control.send(encodeHelloReply(rej));
      scheduleRejectClose(transport, 'bad_hello', rejectCloseDelayMs);
      throw err;
    }
    const neg = negotiateHello(clientHello, opts.hello);
    if (!neg.ok) {
      const rej: HelloReject = {
        ok: false,
        error: neg.error,
        proto: opts.hello.proto,
        api: opts.hello.api,
        build: opts.hello.build,
      };
      transport.lanes.control.send(encodeHelloReply(rej));
      scheduleRejectClose(transport, neg.error, rejectCloseDelayMs);
      throw new HublinkHandshakeError(neg.error, `stdio negotiation failed: ${neg.error}`, {
        proto: clientHello.proto,
        api: clientHello.api,
        build: clientHello.build,
      });
    }
    const accept: HelloAccept = {
      ok: true,
      proto: neg.negotiated.proto,
      api: neg.negotiated.api,
      caps: neg.negotiated.caps,
      build: opts.hello.build,
      mode: 'normal',
      peer: { proto: opts.hello.proto, api: opts.hello.api },
    };
    let muxControlHandler: ((m: Uint8Array) => void) | undefined;
    const controlTap: Lane = {
      send: (m) => transport.lanes.control.send(m),
      onDrain: (fn) => transport.lanes.control.onDrain(fn),
      onMessage: (fn) => {
        muxControlHandler = fn;
        transport.lanes.control.onMessage(fn);
      },
    };
    const tapTransport: Transport = isSinglePipe(transport)
      ? { ...transport, lanes: { control: controlTap, events: controlTap, bulk: controlTap } }
      : { ...transport, lanes: { ...transport.lanes, control: controlTap } };
    const mux = new Multiplexer(tapTransport, {
      ...opts.mux,
      role: 'responder',
      singlePipe: isSinglePipe(transport),
      maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage),
    });
    transport.lanes.control.send(encodeHelloReply(accept));
    if (muxControlHandler) received.drainOverflow(muxControlHandler);
    return {
      role: 'responder',
      transportKind: transport.kind,
      encrypted: false,
      mode: 'normal',
      proto: neg.negotiated.proto,
      api: neg.negotiated.api,
      caps: neg.negotiated.caps,
      peerBuild: clientHello.build,
      verifyKey: clientHello.verifyKey,
      mux,
      openStream: (o) => mux.openStream(o),
      ping: (p, t) => mux.ping(p, t),
      close: (r) => mux.close(r),
    };
  }

  // Non-stdio: Noise IK is mandatory.
  if (!opts.staticKeyPair || !opts.lookupDevice) {
    transport.close('missing server noise config');
    throw new HublinkHandshakeError('handshake_failed', 'Noise IK server requires staticKeyPair and lookupDevice on non-stdio transports');
  }

  const noise = new NoiseIKResponder({
    staticKeyPair: opts.staticKeyPair,
    prologue: HUBLINK_PROLOGUE,
    ephemeralKeyPair: opts.ephemeralKeyPair,
  });

  const received = await receiveOnce(transport, timeoutMs);
  let clientPayload: Uint8Array;
  let remoteStaticPubKey: Uint8Array;
  try {
    const r = noise.readMessage1(received.message);
    clientPayload = r.payload;
    remoteStaticPubKey = r.remoteStaticPubKey;
  } catch (err) {
    // Cannot authenticate client or decrypt hello: fail silently without replying.
    transport.close('noise handshake failed');
    throw new HublinkHandshakeError('handshake_failed', err instanceof Error ? err.message : String(err));
  }

  const rejectWith = (
    rej: HelloReject,
    detail: string,
    peer?: { proto?: Hello['proto']; api?: Hello['api']; build?: string },
  ): HublinkHandshakeError => {
    const { message: msg2, result } = noise.writeMessage2(encodeHelloReply(rej));
    zeroize(result.kInitiatorToResponder);
    zeroize(result.kResponderToInitiator);
    result.cInitiatorToResponder.destroy();
    result.cResponderToInitiator.destroy();
    transport.lanes.control.send(msg2);
    scheduleRejectClose(transport, rej.error, rejectCloseDelayMs);
    return new HublinkHandshakeError(rej.error, detail, peer);
  };

  let clientHello: Hello;
  try {
    clientHello = decodeHello(clientPayload);
  } catch {
    throw rejectWith({ ok: false, error: 'bad_hello', build: opts.hello.build }, 'client hello invalid');
  }

  const lookup = await opts.lookupDevice(remoteStaticPubKey, clientHello);
  if (lookup.status === 'drop') {
    transport.close(lookup.reason);
    throw new HublinkHandshakeError('handshake_failed', `connection dropped: ${lookup.reason}`, {
      proto: clientHello.proto,
      api: clientHello.api,
      build: clientHello.build,
    });
  }
  if (lookup.status === 'revoked') {
    throw rejectWith({ ok: false, error: 'device_revoked', build: opts.hello.build }, 'device is revoked', {
      proto: clientHello.proto,
      api: clientHello.api,
      build: clientHello.build,
    });
  }
  if (lookup.status === 'unknown' && !lookup.allowPairing) {
    throw rejectWith({ ok: false, error: 'device_unknown', build: opts.hello.build }, 'device is unknown', {
      proto: clientHello.proto,
      api: clientHello.api,
      build: clientHello.build,
    });
  }

  const mode: SessionMode = lookup.status === 'unknown' ? 'pairing' : 'normal';
  const neg = negotiateHello(clientHello, opts.hello);
  if (!neg.ok) {
    throw rejectWith(
      {
        ok: false,
        error: neg.error,
        proto: opts.hello.proto,
        api: opts.hello.api,
        build: opts.hello.build,
      },
      `negotiation failed: ${neg.error}`,
      {
        proto: clientHello.proto,
        api: clientHello.api,
        build: clientHello.build,
      },
    );
  }

  const accept: HelloAccept = {
    ok: true,
    proto: neg.negotiated.proto,
    api: neg.negotiated.api,
    caps: neg.negotiated.caps,
    build: opts.hello.build,
    mode,
    peer: { proto: opts.hello.proto, api: opts.hello.api },
  };
  const { message: msg2, result } = noise.writeMessage2(encodeHelloReply(accept));
  const laneCiphers = derivePerLaneCiphers(result.kInitiatorToResponder, result.kResponderToInitiator, 'responder');
  const handshakeHash = result.handshakeHash.slice();
  zeroize(result.kInitiatorToResponder);
  zeroize(result.kResponderToInitiator);
  result.cInitiatorToResponder.destroy();
  result.cResponderToInitiator.destroy();

  // Install encrypted transport + L1 mux BEFORE sending msg2 so immediate
  // pipelined client frames arriving right after msg2 are never missed.
  const enc = wrapEncryptedTransport(transport, laneCiphers);
  const mux = new Multiplexer(enc.transport, {
    ...opts.mux,
    role: 'responder',
    singlePipe: isSinglePipe(transport),
    maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage) - ENCRYPTED_OVERHEAD,
  });

  // Send handshake msg2 in plaintext on L0 control lane (encrypted by Noise IK handshake).
  transport.lanes.control.send(msg2);
  received.drainOverflow(enc.onControlWire);

  const verifyKey = deriveSessionVerifyKey(handshakeHash);
  return {
    role: 'responder',
    transportKind: transport.kind,
    encrypted: true,
    mode,
    proto: neg.negotiated.proto,
    api: neg.negotiated.api,
    caps: neg.negotiated.caps,
    peerBuild: clientHello!.build,
    peerStaticPubKey: remoteStaticPubKey,
    ...(lookup.status === 'ok' ? { deviceId: lookup.deviceId, principal: lookup.principal } : {}),
    handshakeHash,
    verifyKey,
    mux,
    openStream: (o) => mux.openStream(o),
    ping: (p, t) => mux.ping(p, t),
    close: (r) => mux.close(r),
  };
}
