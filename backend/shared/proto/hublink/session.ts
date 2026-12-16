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
  type SessionMode,
} from './hello';
import { Multiplexer, type MuxOptions, type MuxStream } from './mux';
import { NoiseIKInitiator, NoiseIKResponder, derivePerLaneCiphers, wrapEncryptedTransport } from './noise';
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

function receiveOnce(transport: Transport, timeoutMs: number) {
  return firstControl(transport, {
    timeoutMs,
    timeoutReason: 'handshake timeout',
    error: (reason) =>
      new HublinkHandshakeError(
        'handshake_failed',
        reason === undefined ? `handshake timed out after ${timeoutMs}ms` : `transport closed during handshake: ${reason}`,
      ),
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
    let reply: ReturnType<typeof decodeHelloReply>;
    try {
      reply = decodeHelloReply(received.message);
    } catch (err) {
      transport.close('bad_hello');
      throw err;
    }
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
    const mux = new Multiplexer(received.transport, {
      ...opts.mux,
      role: 'initiator',
      singlePipe: isSinglePipe(transport),
      maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage),
    });
    received.resume();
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
    noise.destroy();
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
  const enc = wrapEncryptedTransport(received.transport, laneCiphers);
  const mux = new Multiplexer(enc, {
    ...opts.mux,
    role: 'initiator',
    singlePipe: isSinglePipe(transport),
    maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage) - ENCRYPTED_OVERHEAD,
  });
  received.resume();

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
    const mux = new Multiplexer(received.transport, {
      ...opts.mux,
      role: 'responder',
      singlePipe: isSinglePipe(transport),
      maxFrameBytes: Math.min(MAX_WIRE_FRAME, transport.maxMessage),
    });
    transport.lanes.control.send(encodeHelloReply(accept));
    received.resume();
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
    noise.destroy();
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

  let lookup: DeviceLookupResult;
  try {
    lookup = await opts.lookupDevice(remoteStaticPubKey, clientHello);
  } catch (err) {
    noise.destroy();
    transport.close('device lookup failed');
    throw err;
  }
  if (lookup.status === 'drop') {
    noise.destroy();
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
    ...(lookup.status === 'ok' ? { deviceId: lookup.deviceId } : {}),
    handshakeHash,
    verifyKey,
    mux,
    openStream: (o) => mux.openStream(o),
    ping: (p, t) => mux.ping(p, t),
    close: (r) => mux.close(r),
  };
}
