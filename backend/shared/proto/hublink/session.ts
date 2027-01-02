// L2 Session for hublink: Noise_IK_25519_ChaChaPoly_BLAKE2s handshake +
// hello version/capability negotiation + per-lane AEAD encryption + L1 Mux
// (PLAN.md §6.2 & §6.8).
//
// Depends ONLY on L0 Transport types (`./transport`), L1 Mux (`./frame`,
// `./mux`), and L2 Noise/Hello/Verify primitives.
import { zeroize, type X25519KeyPair } from './crypto';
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
  type HelloReply,
  type SessionMode,
} from './hello';
import { Multiplexer, type MuxLike, type MuxOptions, type MuxStream } from './mux';
import { acceptNativeServerSession, openNativeClientSession, tryGetBridgeNativeAddon } from './nativeSession';
import { NoiseIKInitiator, NoiseIKResponder, derivePerLaneCiphers, wrapEncryptedTransport, type NoiseHandshakeResult } from './noise';
import { firstControl, isSinglePipe, type Transport } from './transport';
import { deriveSessionVerifyKey } from './verify';

export type DeviceLookupResult =
  | { readonly status: 'ok'; readonly deviceId: string }
  | { readonly status: 'unknown'; readonly allowPairing?: boolean }
  | { readonly status: 'revoked' }
  /** The server takes no session now (it has as many as it keeps): the
   * transport closes with reason and no reply, as a connection the server
   * refuses before its handshake does, so the hello's replies stay as they are. */
  | { readonly status: 'drop'; readonly reason: string };

export type LookupDevice = (clientStaticPubKey: Uint8Array, clientHello: Hello) => DeviceLookupResult | Promise<DeviceLookupResult>;

export type SessionMuxOptions = Omit<MuxOptions, 'role' | 'singlePipe' | 'maxFrameBytes'>;

export interface ClientSessionOptions {
  readonly hello: Hello;
  /** Client static X25519 keypair for Noise IK. */
  readonly staticKeyPair: X25519KeyPair;
  /** Server's pinned static X25519 public key (32 bytes) for Noise IK. */
  readonly serverStaticPubKey: Uint8Array;
  /** Deterministic ephemeral keypair override for test vectors only. */
  readonly ephemeralKeyPair?: X25519KeyPair;
  /** Handshake timeout in milliseconds. Default: 15000. */
  readonly handshakeTimeoutMs?: number;
  readonly mux?: SessionMuxOptions;
}

export interface ServerSessionOptions {
  readonly hello: Hello;
  /** Server's static X25519 keypair for Noise IK. */
  readonly staticKeyPair: X25519KeyPair;
  /** Static pubkey lookup against paired_devices for Noise IK. */
  readonly lookupDevice: LookupDevice;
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
  /** 32-byte Noise IK handshake hash `h`. */
  readonly handshakeHash?: Uint8Array;
  /** 64-char hex vault verify key derived from the Noise handshake hash (PLAN.md §6.8). */
  readonly verifyKey?: string;
  /** Underlying L1 Multiplexer for streams, ping, goaway, and session messages. */
  readonly mux: MuxLike;
  openStream: MuxLike['openStream'];
  ping: MuxLike['ping'];
  close(reason?: string): void;
}

export type { MuxStream };

type PeerMetadata = { proto?: Hello['proto']; api?: Hello['api']; build?: string };

function peerMetadata(hello: Hello): PeerMetadata {
  return { proto: hello.proto, api: hello.api, build: hello.build };
}

function destroyHandshakeResult(result: NoiseHandshakeResult): void {
  zeroize(result.kInitiatorToResponder);
  zeroize(result.kResponderToInitiator);
  result.cInitiatorToResponder.destroy();
  result.cResponderToInitiator.destroy();
}

function abortHandshake<E>(transport: Transport, reason: string, err: E, cleanup?: () => void): E {
  cleanup?.();
  transport.close(reason);
  return err;
}

function receiveOnce(transport: Transport, timeoutMs: number, onFail?: () => void) {
  return firstControl(transport, {
    timeoutMs,
    timeoutReason: 'handshake timeout',
    error: (reason) => {
      onFail?.();
      return new HublinkHandshakeError(
        'handshake_failed',
        reason === undefined ? `handshake timed out after ${timeoutMs}ms` : `transport closed during handshake: ${reason}`,
        undefined,
        true,
      );
    },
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

function validateClientHelloReply(
  reply: HelloReply,
  hello: Hello,
):
  | { readonly ok: true; readonly accept: HelloAccept }
  | { readonly ok: false; readonly closeReason: string; readonly error: HublinkHandshakeError } {
  if (!reply.ok) {
    return {
      ok: false,
      closeReason: reply.error,
      error: new HublinkHandshakeError(reply.error, `handshake rejected: ${reply.error}`, {
        proto: reply.proto,
        api: reply.api,
        build: reply.build,
      }),
    };
  }
  const peer: PeerMetadata = { proto: reply.peer?.proto, api: reply.peer?.api, build: reply.build };
  if (reply.proto < hello.proto.min || reply.proto > hello.proto.max) {
    return {
      ok: false,
      closeReason: 'proto_mismatch',
      error: new HublinkHandshakeError('proto_mismatch', `server selected out-of-range proto ${reply.proto}`, peer),
    };
  }
  if (reply.api < hello.api.min || reply.api > hello.api.max) {
    return {
      ok: false,
      closeReason: 'api_mismatch',
      error: new HublinkHandshakeError('api_mismatch', `server selected out-of-range api ${reply.api}`, peer),
    };
  }
  return { ok: true, accept: reply };
}

function createHublinkSession(params: {
  role: 'initiator' | 'responder';
  transportKind: Transport['kind'];
  mode: SessionMode;
  proto: number;
  api: number;
  caps: readonly string[];
  peerBuild: string;
  peerStaticPubKey: Uint8Array;
  deviceId?: string;
  handshakeHash: Uint8Array;
  mux: Multiplexer;
}): HublinkSession {
  const { mux, deviceId } = params;
  return {
    role: params.role,
    transportKind: params.transportKind,
    encrypted: true,
    mode: params.mode,
    proto: params.proto,
    api: params.api,
    caps: params.caps,
    peerBuild: params.peerBuild,
    peerStaticPubKey: params.peerStaticPubKey,
    ...(deviceId !== undefined ? { deviceId } : {}),
    handshakeHash: params.handshakeHash,
    verifyKey: deriveSessionVerifyKey(params.handshakeHash),
    mux,
    openStream: (o) => mux.openStream(o),
    ping: (p, t) => mux.ping(p, t),
    close: (r) => mux.close(r),
  };
}

/** Opens a client (initiator) Noise_IK_25519_ChaChaPoly_BLAKE2s hublink session
 * over an L0 Transport. Built-in desktop stdio uses the L1 Multiplexer directly. */
export async function openClientSession(transport: Transport, opts: ClientSessionOptions): Promise<HublinkSession> {
  const timeoutMs = opts.handshakeTimeoutMs ?? 15_000;

  if (transport.kind === 'stdio') {
    throw abortHandshake(
      transport,
      'stdio unsupported',
      new HublinkHandshakeError(
        'handshake_failed',
        'hublink L2 session requires a Noise IK transport; stdio uses the L1 multiplexer directly',
      ),
    );
  }
  if (transport.kind !== 'memory' && !opts.ephemeralKeyPair && isSinglePipe(transport)) {
    const addon = tryGetBridgeNativeAddon();
    if (!addon)
      throw abortHandshake(
        transport,
        'native session unavailable',
        new HublinkHandshakeError('handshake_failed', 'native session unavailable'),
      );
    return openNativeClientSession(addon, transport, opts);
  }
  const clientHelloBytes = encodeHello(opts.hello);

  const noise = new NoiseIKInitiator({
    staticKeyPair: opts.staticKeyPair,
    remoteStaticPubKey: opts.serverStaticPubKey,
    prologue: HUBLINK_PROLOGUE,
    ephemeralKeyPair: opts.ephemeralKeyPair,
  });

  const msg1 = noise.writeMessage1(clientHelloBytes);
  const msg2Promise = receiveOnce(transport, timeoutMs, () => noise.destroy());
  transport.lanes.control.send(msg1);

  const received = await msg2Promise;
  let decryptedPayload: Uint8Array;
  let result: NoiseHandshakeResult;
  try {
    const r = noise.readMessage2(received.message);
    decryptedPayload = r.payload;
    result = r.result;
  } catch (err) {
    throw abortHandshake(
      transport,
      'noise handshake failed',
      new HublinkHandshakeError('handshake_failed', err instanceof Error ? err.message : String(err)),
      () => noise.destroy(),
    );
  }

  const failAfterSplit = <E>(reason: string, err: E): E => abortHandshake(transport, reason, err, () => destroyHandshakeResult(result));

  let reply: HelloReply;
  try {
    reply = decodeHelloReply(decryptedPayload);
  } catch (err) {
    throw failAfterSplit('bad_hello', err);
  }

  const verdict = validateClientHelloReply(reply, opts.hello);
  if (!verdict.ok) {
    throw failAfterSplit(verdict.closeReason, verdict.error);
  }

  const laneCiphers = derivePerLaneCiphers(result.kInitiatorToResponder, result.kResponderToInitiator, 'initiator');
  const handshakeHash = result.handshakeHash.slice();
  const peerStaticPubKey = result.remoteStaticPubKey.slice();
  destroyHandshakeResult(result);

  const enc = wrapEncryptedTransport(received.transport, laneCiphers);
  const mux = new Multiplexer(enc, {
    ...opts.mux,
    role: 'initiator',
    singlePipe: isSinglePipe(transport),
    maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage) - ENCRYPTED_OVERHEAD,
  });
  received.resume();

  return createHublinkSession({
    role: 'initiator',
    transportKind: transport.kind,
    mode: verdict.accept.mode ?? 'normal',
    proto: verdict.accept.proto,
    api: verdict.accept.api,
    caps: verdict.accept.caps,
    peerBuild: verdict.accept.build,
    peerStaticPubKey,
    handshakeHash,
    mux,
  });
}

/** Accepts a server (responder) Noise_IK_25519_ChaChaPoly_BLAKE2s hublink session
 * over an L0 Transport. Built-in desktop stdio uses the L1 Multiplexer directly. */
export async function acceptServerSession(transport: Transport, opts: ServerSessionOptions): Promise<HublinkSession> {
  const timeoutMs = opts.handshakeTimeoutMs ?? 15_000;
  const rejectCloseDelayMs = opts.rejectCloseDelayMs ?? 1000;

  if (transport.kind === 'stdio') {
    throw abortHandshake(
      transport,
      'stdio unsupported',
      new HublinkHandshakeError(
        'handshake_failed',
        'hublink L2 session requires a Noise IK transport; stdio uses the L1 multiplexer directly',
      ),
    );
  }
  if (transport.kind !== 'memory' && !opts.ephemeralKeyPair && isSinglePipe(transport)) {
    const addon = tryGetBridgeNativeAddon();
    if (!addon)
      throw abortHandshake(
        transport,
        'native session unavailable',
        new HublinkHandshakeError('handshake_failed', 'native session unavailable'),
      );
    return acceptNativeServerSession(addon, transport, opts);
  }

  const noise = new NoiseIKResponder({
    staticKeyPair: opts.staticKeyPair,
    prologue: HUBLINK_PROLOGUE,
    ephemeralKeyPair: opts.ephemeralKeyPair,
  });

  const abort = <E>(reason: string, err: E): E => abortHandshake(transport, reason, err, () => noise.destroy());

  const rejectWith = (rej: HelloReject, detail: string, peer?: PeerMetadata): HublinkHandshakeError => {
    const { message: msg2, result } = noise.writeMessage2(encodeHelloReply(rej));
    destroyHandshakeResult(result);
    transport.lanes.control.send(msg2);
    scheduleRejectClose(transport, rej.error, rejectCloseDelayMs);
    return new HublinkHandshakeError(rej.error, detail, peer);
  };

  const received = await receiveOnce(transport, timeoutMs, () => noise.destroy());
  let clientPayload: Uint8Array;
  let remoteStaticPubKey: Uint8Array;
  try {
    const r = noise.readMessage1(received.message);
    clientPayload = r.payload;
    remoteStaticPubKey = r.remoteStaticPubKey;
  } catch (err) {
    // Cannot authenticate client or decrypt hello: fail silently without replying.
    throw abort('noise handshake failed', new HublinkHandshakeError('handshake_failed', err instanceof Error ? err.message : String(err)));
  }

  let clientHello: Hello;
  try {
    clientHello = decodeHello(clientPayload);
  } catch {
    throw rejectWith({ ok: false, error: 'bad_hello', build: opts.hello.build }, 'client hello invalid');
  }

  let lookup: DeviceLookupResult;
  try {
    lookup = await opts.lookupDevice(remoteStaticPubKey, clientHello);
  } catch (err) {
    throw abort('device lookup failed', err);
  }

  const clientPeer = peerMetadata(clientHello);
  if (lookup.status === 'drop') {
    throw abort(lookup.reason, new HublinkHandshakeError('handshake_failed', `connection dropped: ${lookup.reason}`, clientPeer));
  }
  if (lookup.status === 'revoked') {
    throw rejectWith({ ok: false, error: 'device_revoked', build: opts.hello.build }, 'device is revoked', clientPeer);
  }
  if (lookup.status === 'unknown' && !lookup.allowPairing) {
    throw rejectWith({ ok: false, error: 'device_unknown', build: opts.hello.build }, 'device is unknown', clientPeer);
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
      clientPeer,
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
  destroyHandshakeResult(result);

  // Install encrypted transport + L1 mux BEFORE sending msg2 so immediate
  // pipelined client frames arriving right after msg2 are never missed.
  const enc = wrapEncryptedTransport(received.transport, laneCiphers);
  const mux = new Multiplexer(enc, {
    ...opts.mux,
    role: 'responder',
    singlePipe: isSinglePipe(transport),
    maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage) - ENCRYPTED_OVERHEAD,
  });

  // Send handshake msg2 in plaintext on L0 control lane (encrypted by Noise IK handshake).
  transport.lanes.control.send(msg2);
  received.resume();

  return createHublinkSession({
    role: 'responder',
    transportKind: transport.kind,
    mode,
    proto: neg.negotiated.proto,
    api: neg.negotiated.api,
    caps: neg.negotiated.caps,
    peerBuild: clientHello.build,
    peerStaticPubKey: remoteStaticPubKey,
    ...(lookup.status === 'ok' ? { deviceId: lookup.deviceId } : {}),
    handshakeHash,
    mux,
  });
}
