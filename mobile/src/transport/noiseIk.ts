// Browser Noise_IK_25519_ChaChaPoly_BLAKE2s client for hublink (PLAN.md §6.2 & §8.4).
//
// Security invariants:
//   - Wire-compatible with `backend/shared/proto/hublink/noise.ts` & `session.ts`.
//   - Operates directly on the device's non-extractable X25519 `CryptoKey` stored in IndexedDB.
//   - Strictly pins the Hub's static public key from QR pairing; any MITM or mismatched Hub
//     key fails Noise IK authentication and tears down the transport immediately.
//   - Derives 6 independent per-lane, per-direction CipherStates (`control`, `events`, `bulk`).

import { PAIRING_CODE_CAPABILITY } from '../../../backend/shared/proto/hublink/pairing.ts';
import { base64UrlDecode, utf8Decode, utf8Encode } from '../../../backend/shared/push/hpke.ts';
import { MOBILE_BUILD_ID } from '../brand.ts';
import {
  AEAD_KEY_LEN,
  AEAD_NONCE_LEN,
  AEAD_TAG_LEN,
  DH_LEN,
  HASH_LEN,
  NoiseCryptoError,
  blake2s256,
  browserX25519DH,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  generateBrowserX25519KeyPair,
  hmacBlake2s,
  noiseHkdf2,
  zeroize,
  type BrowserX25519KeyPair,
} from './noiseCrypto.ts';
import { LANE_ID, isSinglePipe, laneFromId, type Lane, type LaneClass, type Transport } from './transport.ts';

export const NOISE_PROTOCOL_NAME = 'Noise_IK_25519_ChaChaPoly_BLAKE2s';
export const HUBLINK_PROLOGUE = utf8Encode('hublink/1');
export const MAX_NOISE_MESSAGE = 65535;
export const MAX_NONCE = 0xffffffffffffffffn;
export const ENCRYPTED_OVERHEAD = 1 + AEAD_TAG_LEN;

/** The phone's hello capabilities; `pairing.code`: it pairs with a one-time
 * code (`../auth/directPairing.ts`). */
export const MOBILE_V1_CAPS: readonly string[] = ['mobile.v1', 'inbox', 'chat', 'terminal', PAIRING_CODE_CAPABILITY] as const;

const EMPTY = new Uint8Array(0);

const LANE_LABEL_I2R: Readonly<Record<LaneClass, Uint8Array>> = {
  control: utf8Encode('hublink lane v1 i2r control'),
  events: utf8Encode('hublink lane v1 i2r events'),
  bulk: utf8Encode('hublink lane v1 i2r bulk'),
};

const LANE_LABEL_R2I: Readonly<Record<LaneClass, Uint8Array>> = {
  control: utf8Encode('hublink lane v1 r2i control'),
  events: utf8Encode('hublink lane v1 r2i events'),
  bulk: utf8Encode('hublink lane v1 r2i bulk'),
};

const LANE_AD: Readonly<Record<LaneClass, Uint8Array>> = {
  control: Uint8Array.of(LANE_ID.control),
  events: Uint8Array.of(LANE_ID.events),
  bulk: Uint8Array.of(LANE_ID.bulk),
};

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

function encodeNoiseNonce(n: bigint): Uint8Array {
  const nonce = new Uint8Array(AEAD_NONCE_LEN);
  new DataView(nonce.buffer).setBigUint64(4, n, true);
  return nonce;
}

export class BrowserCipherState {
  private key: Uint8Array | null = null;
  private n = 0n;

  constructor(key?: Uint8Array) {
    if (key) this.initializeKey(key);
  }

  initializeKey(key: Uint8Array | null): void {
    if (this.key) zeroize(this.key);
    if (key === null) {
      this.key = null;
      this.n = 0n;
      return;
    }
    if (key.byteLength !== AEAD_KEY_LEN) {
      throw new NoiseCryptoError('invalid_key', `CipherState key must be ${AEAD_KEY_LEN} bytes`);
    }
    this.key = key.slice();
    this.n = 0n;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.key === null) return plaintext.slice();
    if (this.n >= MAX_NONCE) throw new NoiseCryptoError('nonce_exhausted', 'Noise nonce exhausted');
    const ct = chacha20Poly1305Encrypt(this.key, encodeNoiseNonce(this.n), ad, plaintext);
    this.n += 1n;
    return ct;
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.key === null) return ciphertext.slice();
    if (this.n >= MAX_NONCE) throw new NoiseCryptoError('nonce_exhausted', 'Noise nonce exhausted');
    const pt = chacha20Poly1305Decrypt(this.key, encodeNoiseNonce(this.n), ad, ciphertext);
    this.n += 1n;
    return pt;
  }

  destroy(): void {
    if (this.key) {
      zeroize(this.key);
      this.key = null;
    }
  }
}

class BrowserSymmetricState {
  private readonly cipher = new BrowserCipherState();
  private ck: Uint8Array;
  private h: Uint8Array;

  constructor(protocolName: string = NOISE_PROTOCOL_NAME) {
    const nameBytes = utf8Encode(protocolName);
    if (nameBytes.byteLength <= HASH_LEN) {
      this.h = new Uint8Array(HASH_LEN);
      this.h.set(nameBytes, 0);
    } else {
      this.h = blake2s256(nameBytes);
    }
    this.ck = this.h.slice();
  }

  mixKey(ikm: Uint8Array): void {
    const [nextCk, tempK] = noiseHkdf2(this.ck, ikm);
    zeroize(this.ck);
    this.ck = nextCk;
    this.cipher.initializeKey(tempK);
    zeroize(tempK);
  }

  mixHash(data: Uint8Array): void {
    const next = blake2s256(this.h, data);
    zeroize(this.h);
    this.h = next;
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ct = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const pt = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  split(): {
    readonly kInitiatorToResponder: Uint8Array;
    readonly kResponderToInitiator: Uint8Array;
    readonly handshakeHash: Uint8Array;
  } {
    const [k1, k2] = noiseHkdf2(this.ck, EMPTY);
    const handshakeHash = this.h.slice();
    zeroize(this.ck);
    this.cipher.destroy();
    return { kInitiatorToResponder: k1, kResponderToInitiator: k2, handshakeHash };
  }

  destroy(): void {
    zeroize(this.ck);
    zeroize(this.h);
    this.cipher.destroy();
  }
}

export interface BrowserPerLaneCiphers {
  readonly send: Readonly<Record<LaneClass, BrowserCipherState>>;
  readonly recv: Readonly<Record<LaneClass, BrowserCipherState>>;
  destroy(): void;
}

function deriveInitiatorLaneCiphers(kI2R: Uint8Array, kR2I: Uint8Array): BrowserPerLaneCiphers {
  const makeDir = (rootKey: Uint8Array, labels: Readonly<Record<LaneClass, Uint8Array>>): Record<LaneClass, BrowserCipherState> => {
    const kc = hmacBlake2s(rootKey, labels.control);
    const ke = hmacBlake2s(rootKey, labels.events);
    const kb = hmacBlake2s(rootKey, labels.bulk);
    try {
      return {
        control: new BrowserCipherState(kc),
        events: new BrowserCipherState(ke),
        bulk: new BrowserCipherState(kb),
      };
    } finally {
      zeroize(kc);
      zeroize(ke);
      zeroize(kb);
    }
  };

  const send = makeDir(kI2R, LANE_LABEL_I2R);
  const recv = makeDir(kR2I, LANE_LABEL_R2I);
  return {
    send,
    recv,
    destroy() {
      send.control.destroy();
      send.events.destroy();
      send.bulk.destroy();
      recv.control.destroy();
      recv.events.destroy();
      recv.bulk.destroy();
    },
  };
}

export interface MobileHello {
  readonly proto: { readonly min: number; readonly max: number };
  readonly api: { readonly min: number; readonly max: number };
  readonly caps: readonly string[];
  readonly build: string;
}

interface HelloAcceptReply {
  readonly ok: true;
  readonly proto: number;
  readonly api: number;
  readonly caps: readonly string[];
  readonly build: string;
  readonly mode?: 'normal' | 'pairing';
}

interface HelloRejectReply {
  readonly ok: false;
  readonly error: MobileHandshakeErrorCode;
}

type HelloReply = HelloAcceptReply | HelloRejectReply;

function parseHelloReply(bytes: Uint8Array): HelloReply {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(bytes));
  } catch {
    throw new MobileNoiseError('bad_hello', 'Server HelloReply is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MobileNoiseError('bad_hello', 'Server HelloReply is not an object');
  }
  const o = parsed as Record<string, unknown>;
  if (o.ok === true) {
    if (typeof o.proto !== 'number' || typeof o.api !== 'number' || !Array.isArray(o.caps) || typeof o.build !== 'string') {
      throw new MobileNoiseError('bad_hello', 'Malformed HelloAccept payload');
    }
    return {
      ok: true,
      proto: o.proto,
      api: o.api,
      caps: o.caps.filter((c): c is string => typeof c === 'string'),
      build: o.build,
      mode: o.mode === 'pairing' ? 'pairing' : 'normal',
    };
  }
  if (o.ok === false && typeof o.error === 'string') {
    return { ok: false, error: o.error as MobileHandshakeErrorCode };
  }
  throw new MobileNoiseError('bad_hello', 'Invalid HelloReply payload');
}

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
  /** Per-lane AEAD-encrypted L0-compatible transport, carrying hublink's L1
   * frames (`./hublink.ts`). */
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

function wrapBrowserEncryptedTransport(
  l0: Transport,
  ciphers: BrowserPerLaneCiphers,
): { readonly transport: Transport; readonly onControlWire: (wire: Uint8Array) => void } {
  const single = isSinglePipe(l0);
  const maxWire = Math.min(MAX_NOISE_MESSAGE, l0.maxMessage);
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
    if (wire.byteLength < ENCRYPTED_OVERHEAD) {
      tearDown('encrypted frame truncated');
      return;
    }
    const lane = laneFromId(wire[0]!);
    if (!lane) {
      tearDown(`invalid lane tag ${wire[0]}`);
      return;
    }
    try {
      deliverPlain(lane, ciphers.recv[lane].decryptWithAd(LANE_AD[lane], wire.subarray(1)));
    } catch {
      tearDown('AEAD decryption failed');
    }
  };

  const handleMultiWire = (lane: LaneClass) => (wire: Uint8Array) => {
    if (closed) return;
    if (wire.byteLength < ENCRYPTED_OVERHEAD) {
      tearDown('encrypted frame truncated');
      return;
    }
    if (wire[0] !== LANE_ID[lane]) {
      tearDown(`lane tag mismatch on ${lane}`);
      return;
    }
    try {
      deliverPlain(lane, ciphers.recv[lane].decryptWithAd(LANE_AD[lane], wire.subarray(1)));
    } catch {
      tearDown('AEAD decryption failed');
    }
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
    onDrain(fn) {
      l0.lanes[lane].onDrain(fn);
    },
    onMessage(fn) {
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
      onClose(fn) {
        if (closed) {
          queueMicrotask(() => fn('closed'));
          return;
        }
        closeListeners.add(fn);
      },
    },
  };
}

/**
 * Opens an authenticated, end-to-end encrypted Noise IK session from the Mobile
 * browser over an L0 Transport (WebRTC or WSS), strictly verifying the Hub's
 * static X25519 public key pinned during QR pairing.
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
  const helloBytes = utf8Encode(JSON.stringify(hello));

  const ss = new BrowserSymmetricState(NOISE_PROTOCOL_NAME);
  ss.mixHash(HUBLINK_PROLOGUE);
  // Pre-message `<- s`: binds the pinned Hub static public key into the transcript hash `h`.
  ss.mixHash(rs);

  const e = opts.ephemeralKeyPair ?? (await generateBrowserX25519KeyPair());

  // Message 1: `-> e, es, s, ss` + encrypted Hello payload
  let msg1: Uint8Array;
  try {
    ss.mixHash(e.publicKey);
    const es = await browserX25519DH(e.privateKey, rs);
    try {
      ss.mixKey(es);
    } finally {
      zeroize(es);
    }

    const encryptedS = ss.encryptAndHash(opts.staticKeyPair.publicKey);
    // Uses the device's non-extractable CryptoKey directly via Web Crypto deriveBits!
    const ssShared = await browserX25519DH(opts.staticKeyPair.privateKey, rs);
    try {
      ss.mixKey(ssShared);
    } finally {
      zeroize(ssShared);
    }

    const encryptedPayload = ss.encryptAndHash(helloBytes);
    const totalLen = DH_LEN + encryptedS.byteLength + encryptedPayload.byteLength;
    if (totalLen > MAX_NOISE_MESSAGE) {
      throw new MobileNoiseError('handshake_failed', 'Noise message 1 exceeds max message size');
    }
    msg1 = new Uint8Array(totalLen);
    msg1.set(e.publicKey, 0);
    msg1.set(encryptedS, DH_LEN);
    msg1.set(encryptedPayload, DH_LEN + encryptedS.byteLength);
  } catch (err) {
    ss.destroy();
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
    ss.destroy();
    throw err;
  }

  // Message 2: `<- e, ee, se` + encrypted HelloReply
  let replyBytes: Uint8Array;
  let split: ReturnType<BrowserSymmetricState['split']>;
  try {
    const msg2 = received.message;
    if (msg2.byteLength < DH_LEN + AEAD_TAG_LEN || msg2.byteLength > MAX_NOISE_MESSAGE) {
      throw new NoiseCryptoError('invalid_message', `Invalid Noise message 2 length ${msg2.byteLength}`);
    }
    const re = msg2.subarray(0, DH_LEN);
    const encPayload = msg2.subarray(DH_LEN);

    ss.mixHash(re);
    const ee = await browserX25519DH(e.privateKey, re);
    try {
      ss.mixKey(ee);
    } finally {
      zeroize(ee);
    }
    const se = await browserX25519DH(opts.staticKeyPair.privateKey, re);
    try {
      ss.mixKey(se);
    } finally {
      zeroize(se);
    }
    replyBytes = ss.decryptAndHash(encPayload);
    split = ss.split();
  } catch (err) {
    ss.destroy();
    l0.close('hub_pubkey_mismatch');
    throw new MobileNoiseError(
      'hub_pubkey_mismatch',
      `Noise IK authentication failed (Hub public key mismatch or MITM): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const cleanupSplit = () => {
    zeroize(split.kInitiatorToResponder);
    zeroize(split.kResponderToInitiator);
  };

  let reply: HelloReply;
  try {
    reply = parseHelloReply(replyBytes);
  } catch (err) {
    cleanupSplit();
    l0.close('bad_hello');
    throw err;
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

  const laneCiphers = deriveInitiatorLaneCiphers(split.kInitiatorToResponder, split.kResponderToInitiator);
  const handshakeHash = split.handshakeHash.slice();
  cleanupSplit();

  const wrapped = wrapBrowserEncryptedTransport(l0, laneCiphers);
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
