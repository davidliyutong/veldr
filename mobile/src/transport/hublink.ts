// The phone's hublink session (PLAN.md §6.2 & §8.4): shares the Hub and
// desktop's Noise_IK_25519_ChaChaPoly_BLAKE2s kernel (`backend/shared/proto/hublink/noiseCore.ts`),
// hello codec (`hello.ts`), per-lane AEAD transport wrapper, and L1 multiplexer
// (`mux.ts`), injecting a WebCrypto `CryptoProvider` so the device's static
// X25519 private key stays a non-extractable `CryptoKey` in IndexedDB.
//
// Security invariants:
//   - Zero Node-only imports; raw static private key bytes never enter JS memory.
//   - Strictly pins the Hub's static public key from pairing; any MITM or
//     mismatched Hub key fails Noise IK authentication and tears down the
//     transport immediately.
//   - Derives 6 independent per-lane, per-direction CipherStates (`control`,
//     `events`, `bulk`).

import { CryptoError, DH_LEN, zeroize, type CryptoProvider, type X25519KeyPair } from '../../../backend/shared/proto/hublink/cryptoCore.ts';
import { ENCRYPTED_OVERHEAD, MAX_WIRE_FRAME } from '../../../backend/shared/proto/hublink/frame.ts';
import {
  HUBLINK_PROLOGUE,
  decodeHelloReply,
  encodeHello,
  type Hello,
  type HelloReply,
} from '../../../backend/shared/proto/hublink/hello.ts';
import { Multiplexer } from '../../../backend/shared/proto/hublink/mux.ts';
import {
  NoiseIKInitiatorAsync,
  derivePerLaneCiphersCore,
  wrapEncryptedTransport,
} from '../../../backend/shared/proto/hublink/noiseCore.ts';
import { PAIRING_CODE_CAPABILITY } from '../../../backend/shared/proto/hublink/pairing.ts';
import { base64UrlDecode, toBuffer } from '../../../backend/shared/push/hpke.ts';
import { MOBILE_BUILD_ID } from '../brand.ts';
import { isSinglePipe, type Transport } from './transport.ts';

const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

/** Non-extractable Web Crypto `CryptoKey` (or raw 32-byte Uint8Array for deterministic tests). */
export type BrowserX25519KeyPair = X25519KeyPair<CryptoKey | Uint8Array>;

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new CryptoError('unsupported', 'Web Crypto SubtleCrypto unavailable');
  return subtle;
}

async function resolvePrivateKey(sk: CryptoKey | Uint8Array): Promise<CryptoKey> {
  if (sk instanceof Uint8Array) {
    if (sk.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', `X25519 private key must be ${DH_LEN} bytes`);
    }
    const der = new Uint8Array(new ArrayBuffer(X25519_PKCS8_PREFIX.byteLength + DH_LEN));
    der.set(X25519_PKCS8_PREFIX, 0);
    der.set(sk, X25519_PKCS8_PREFIX.byteLength);
    try {
      return await getSubtle().importKey('pkcs8', der, { name: 'X25519' }, false, ['deriveBits']);
    } finally {
      der.fill(0);
    }
  }
  return sk;
}

/** Browser WebCrypto `CryptoProvider` for hublink's Noise IK kernel.
 * Operates directly on non-extractable X25519 `CryptoKey` handles. */
export const webCryptoProvider: CryptoProvider<CryptoKey | Uint8Array> = {
  async generateKeyPair(): Promise<BrowserX25519KeyPair> {
    const subtle = getSubtle();
    const kp = (await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
    const publicKey = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
    return { privateKey: kp.privateKey, publicKey };
  },

  async dh(privateKey: CryptoKey | Uint8Array, publicKeyRaw: Uint8Array): Promise<Uint8Array> {
    if (publicKeyRaw.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', `X25519 public key must be ${DH_LEN} bytes`);
    }
    const subtle = getSubtle();
    const priv = await resolvePrivateKey(privateKey);
    const pub = await subtle.importKey('raw', toBuffer(publicKeyRaw), { name: 'X25519' }, false, []);
    let bits: ArrayBuffer;
    try {
      bits = await subtle.deriveBits({ name: 'X25519', public: pub }, priv, DH_LEN * 8);
    } catch (err) {
      throw new CryptoError('invalid_dh', `X25519 DH failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const shared = new Uint8Array(bits);
    let nonZero = 0;
    for (let i = 0; i < shared.byteLength; i++) nonZero |= shared[i]!;
    if (shared.byteLength !== DH_LEN || nonZero === 0) {
      shared.fill(0);
      throw new CryptoError('invalid_dh', 'X25519 DH produced low-order all-zero shared secret');
    }
    return shared;
  },

  randomBytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    globalThis.crypto.getRandomValues(out);
    return out;
  },
};

/** The phone's hello capabilities; `pairing.code`: it pairs with a one-time
 * code (`../auth/directPairing.ts`). */
export const MOBILE_V1_CAPS: readonly string[] = ['mobile.v1', 'inbox', 'chat', 'terminal', PAIRING_CODE_CAPABILITY] as const;

export type MobileHandshakeErrorCode =
  | 'hub_pubkey_mismatch'
  | 'proto_mismatch'
  | 'api_mismatch'
  | 'device_unknown'
  | 'device_revoked'
  | 'bad_hello'
  | 'handshake_failed'
  | 'handshake_timeout'
  /** The connection closed before the Hub answered the handshake (`reason`
   * says why when the transport carried the Hub's reason). */
  | 'handshake_closed';

/** Why a connection closed before the Hub answered its handshake, when the
 * transport carried the Hub's reason (a WSS close frame does; a WebRTC
 * DataChannel does not):
 *   - `max_sessions`: the Hub has as many sessions (or handshakes) as it keeps;
 *   - `max_handshakes`: too many handshakes at once from this address;
 *   - `endpoint_restarted`: the WSS endpoint started again (`wss_changed`,
 *     `wss_cert_changed`) or the Hub stops (`server_shutdown`);
 *   - `endpoint_stopped`: the WSS endpoint was turned off (`wss_disabled`);
 *   - `handshake_timeout`: the Hub's own handshake timeout;
 *   - `unknown`: anything else — a network loss, or a Hub that could not read
 *     the first message, which it never answers: so does a Hub whose key is
 *     not the one this phone pinned, which the phone cannot tell apart. */
export type HandshakeCloseReason =
  'max_sessions' | 'max_handshakes' | 'endpoint_restarted' | 'endpoint_stopped' | 'handshake_timeout' | 'unknown';

const HUB_CLOSE_REASONS: Readonly<Record<string, HandshakeCloseReason>> = {
  max_sessions: 'max_sessions',
  max_handshakes: 'max_handshakes',
  wss_changed: 'endpoint_restarted',
  wss_cert_changed: 'endpoint_restarted',
  server_shutdown: 'endpoint_restarted',
  'server closed': 'endpoint_restarted',
  wss_disabled: 'endpoint_stopped',
  'handshake timeout': 'handshake_timeout',
};

/** The close reason the Hub gave, as HandshakeCloseReason. */
export function handshakeCloseReason(raw: string): HandshakeCloseReason {
  return HUB_CLOSE_REASONS[raw.trim()] ?? 'unknown';
}

export class MobileNoiseError extends Error {
  readonly code: MobileHandshakeErrorCode;
  /** For `handshake_closed`: why, as far as the transport told. */
  readonly closeReason?: HandshakeCloseReason;

  constructor(code: MobileHandshakeErrorCode, message: string, closeReason?: HandshakeCloseReason) {
    super(message);
    this.name = 'MobileNoiseError';
    this.code = code;
    if (closeReason !== undefined) this.closeReason = closeReason;
  }
}

export type MobileHello = Omit<Hello, 'verifyKey'>;

export interface OpenMobileNoiseSessionOptions {
  /** Device static X25519 keypair (non-extractable CryptoKey from IndexedDB). */
  readonly staticKeyPair: BrowserX25519KeyPair;
  /** Pinned Hub static X25519 public key (32 bytes or base64url) from QR pairing. */
  readonly pinnedHubPubkey: Uint8Array | string;
  readonly hello?: MobileHello;
  readonly handshakeTimeoutMs?: number;
  /** Optional deterministic ephemeral keypair for unit tests only. */
  readonly ephemeralKeyPair?: BrowserX25519KeyPair;
}

export interface MobileNoiseSession {
  readonly transportKind: Transport['kind'];
  readonly encrypted: true;
  readonly proto: number;
  readonly api: number;
  readonly caps: readonly string[];
  readonly peerBuild: string;
  /** `pairing` when the Hub does not know the device yet: it then takes only
   * a pair request, and every route is refused. */
  readonly mode: 'normal' | 'pairing';
  readonly pinnedHubPubkey: Uint8Array;
  readonly handshakeHash: Uint8Array;
  /** Per-lane AEAD-encrypted L0-compatible transport, carrying hublink's L1 frames. */
  readonly transport: Transport;
  close(reason?: string): void;
}

function parsePinnedHubPubkey(input: Uint8Array | string): Uint8Array {
  const bytes = typeof input === 'string' ? base64UrlDecode(input.trim()) : input.slice();
  if (bytes.byteLength !== DH_LEN) {
    throw new MobileNoiseError('hub_pubkey_mismatch', `Pinned Hub static public key must be ${DH_LEN} bytes, got ${bytes.byteLength}`);
  }
  return bytes;
}

function receiveFirstControlMessage(
  transport: Transport,
  timeoutMs: number,
): Promise<{
  readonly message: Uint8Array;
  drainOverflow(handler: (msg: Uint8Array) => void): void;
}> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const overflow: Uint8Array[] = [];

    const done = (err: Error | null, message?: Uint8Array) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (err) {
        overflow.length = 0;
        reject(err);
      } else {
        resolve({
          message: message!,
          drainOverflow(handler) {
            while (overflow.length > 0) handler(overflow.shift()!);
          },
        });
      }
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        transport.close('handshake_timeout');
        done(new MobileNoiseError('handshake_timeout', `Noise IK handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    // The Hub closes without a word what it cannot authenticate, also a first
    // message under another key: a close here is no proof of a key mismatch.
    transport.onClose((reason) => {
      done(
        new MobileNoiseError(
          'handshake_closed',
          `Connection closed during the Noise IK handshake (${reason})`,
          handshakeCloseReason(reason),
        ),
      );
    });

    transport.lanes.control.onMessage((msg) => {
      if (!settled) done(null, msg);
      else overflow.push(msg);
    });
  });
}

/**
 * Opens an authenticated, end-to-end encrypted Noise IK session from the Mobile
 * browser over an L0 Transport (WebRTC or WSS), strictly verifying the Hub's
 * static X25519 public key pinned during pairing.
 */
export async function openMobileNoiseSession(l0: Transport, opts: OpenMobileNoiseSessionOptions): Promise<MobileNoiseSession> {
  const rs = parsePinnedHubPubkey(opts.pinnedHubPubkey);
  if (opts.staticKeyPair.publicKey.byteLength !== DH_LEN) {
    l0.close('invalid_device_key');
    throw new MobileNoiseError('handshake_failed', 'Device static X25519 public key must be 32 bytes');
  }

  const hello: MobileHello = opts.hello ?? {
    proto: { min: 1, max: 1 },
    api: { min: 1, max: 1 },
    caps: MOBILE_V1_CAPS,
    build: MOBILE_BUILD_ID,
  };
  const helloBytes = encodeHello(hello);

  const initiator = new NoiseIKInitiatorAsync({
    crypto: webCryptoProvider,
    staticKeyPair: opts.staticKeyPair,
    remoteStaticPubKey: rs,
    prologue: HUBLINK_PROLOGUE,
    ...(opts.ephemeralKeyPair ? { ephemeralKeyPair: opts.ephemeralKeyPair } : {}),
  });

  // Message 1: `-> e, es, s, ss` + encrypted Hello payload
  let msg1: Uint8Array;
  try {
    msg1 = await initiator.writeMessage1(helloBytes);
  } catch (err) {
    initiator.destroy();
    l0.close('noise_init_failed');
    if (err instanceof MobileNoiseError) throw err;
    throw new MobileNoiseError('handshake_failed', err instanceof Error ? err.message : String(err));
  }

  const msg2Promise = receiveFirstControlMessage(l0, opts.handshakeTimeoutMs ?? 15_000);
  l0.lanes.control.send(msg1);

  let received: Awaited<typeof msg2Promise>;
  try {
    received = await msg2Promise;
  } catch (err) {
    initiator.destroy();
    throw err;
  }

  // Message 2: `<- e, ee, se` + encrypted HelloReply
  let replyBytes: Uint8Array;
  let result: Awaited<ReturnType<NoiseIKInitiatorAsync<CryptoKey | Uint8Array>['readMessage2']>>['result'];
  try {
    const r = await initiator.readMessage2(received.message);
    replyBytes = r.payload;
    result = r.result;
  } catch (err) {
    initiator.destroy();
    l0.close('hub_pubkey_mismatch');
    throw new MobileNoiseError(
      'hub_pubkey_mismatch',
      `Noise IK authentication failed (Hub public key mismatch or MITM): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const cleanupSplit = () => {
    zeroize(result.kInitiatorToResponder);
    zeroize(result.kResponderToInitiator);
    result.cInitiatorToResponder.destroy();
    result.cResponderToInitiator.destroy();
  };

  let reply: HelloReply;
  try {
    reply = decodeHelloReply(replyBytes);
  } catch (err) {
    cleanupSplit();
    l0.close('bad_hello');
    throw new MobileNoiseError('bad_hello', err instanceof Error ? err.message : String(err));
  }

  if (!reply.ok) {
    cleanupSplit();
    l0.close(reply.error);
    throw new MobileNoiseError(reply.error, `Hub rejected handshake: ${reply.error}`);
  }

  if (reply.proto < hello.proto.min || reply.proto > hello.proto.max) {
    cleanupSplit();
    l0.close('proto_mismatch');
    throw new MobileNoiseError('proto_mismatch', `Unsupported protocol version ${reply.proto}`);
  }
  if (reply.api < hello.api.min || reply.api > hello.api.max) {
    cleanupSplit();
    l0.close('api_mismatch');
    throw new MobileNoiseError('api_mismatch', `Unsupported API version ${reply.api}`);
  }

  const laneCiphers = derivePerLaneCiphersCore(result.kInitiatorToResponder, result.kResponderToInitiator, 'initiator');
  const handshakeHash = result.handshakeHash.slice();
  cleanupSplit();

  const wrapped = wrapEncryptedTransport(l0, laneCiphers);
  received.drainOverflow(wrapped.onControlWire);

  return {
    transportKind: l0.kind,
    encrypted: true,
    proto: reply.proto,
    api: reply.api,
    caps: reply.caps,
    peerBuild: reply.build,
    mode: reply.mode ?? 'normal',
    pinnedHubPubkey: rs,
    handshakeHash,
    transport: wrapped.transport,
    close(reason = 'closed') {
      wrapped.transport.close(reason);
    },
  };
}

export interface MobileHublinkSession {
  readonly noise: MobileNoiseSession;
  /** The L1 multiplexer: streams for requests and channels. */
  readonly mux: Multiplexer;
  readonly transportKind: Transport['kind'];
  /** Whether the session has ended (transport loss, Hub GOAWAY or close()). */
  readonly closed: boolean;
  onClose(fn: (reason: string) => void): void;
  close(reason?: string): void;
}

/** Opens a Noise IK session over l0 and starts hublink's L1 multiplexer on
 * it as the initiator, as `openClientSession` of the desktop does. */
export async function openMobileHublinkSession(l0: Transport, opts: OpenMobileNoiseSessionOptions): Promise<MobileHublinkSession> {
  const noise = await openMobileNoiseSession(l0, opts);
  const listeners = new Set<(reason: string) => void>();
  let closedReason: string | null = null;
  const finish = (reason: string) => {
    if (closedReason !== null) return;
    closedReason = reason;
    const list = [...listeners];
    listeners.clear();
    for (const fn of list) fn(reason);
  };
  // The mux takes the lanes' receivers over from the Noise wrapper's
  // pre-delivery queue, so frames the Hub sent right after its handshake
  // reply are not lost.
  const mux = new Multiplexer(noise.transport, {
    role: 'initiator',
    singlePipe: isSinglePipe(l0),
    maxFrameBytes: Math.min(MAX_WIRE_FRAME, l0.maxMessage) - ENCRYPTED_OVERHEAD,
    onClose: finish,
  });
  noise.transport.onClose(finish);
  return {
    noise,
    mux,
    transportKind: l0.kind,
    get closed() {
      return closedReason !== null;
    },
    onClose(fn) {
      if (closedReason !== null) {
        const reason = closedReason;
        queueMicrotask(() => fn(reason));
        return;
      }
      listeners.add(fn);
    },
    close(reason = 'closed') {
      mux.close(reason);
      noise.close(reason);
      finish(reason);
    },
  };
}
