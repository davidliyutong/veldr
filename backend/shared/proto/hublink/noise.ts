// Noise Protocol Framework (Revision 34) implementation of
// Noise_IK_25519_ChaChaPoly_BLAKE2s, plus per-lane CipherState derivation
// for hublink's 3 independent ordered lanes (`control`, `events`, `bulk`).
import {
  AEAD_KEY_LEN,
  AEAD_NONCE_LEN,
  AEAD_TAG_LEN,
  CryptoError,
  DH_LEN,
  HASH_LEN,
  blake2s256,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  generateX25519KeyPair,
  hmacBlake2s,
  noiseHkdf2,
  x25519DH,
  zeroize,
  type X25519KeyPair,
} from './crypto';
import type { LaneClass } from './transport';

export const NOISE_PROTOCOL_NAME = 'Noise_IK_25519_ChaChaPoly_BLAKE2s';

/** Noise spec §3 maximum Noise message length (bytes, including 16-byte tag). */
export const MAX_NOISE_MESSAGE = 65535;

/** Nonce value 2^64 - 1 is reserved for Rekey() and may never encrypt transport data. */
export const MAX_NONCE = 0xffffffffffffffffn;

const EMPTY = new Uint8Array(0);
const ZEROS_32 = new Uint8Array(32);

function encodeNoiseNonce(n: bigint): Uint8Array {
  // Noise §4.2 ChaChaPoly nonce: 4 zero bytes || u64le(n).
  const nonce = new Uint8Array(AEAD_NONCE_LEN);
  const view = new DataView(nonce.buffer);
  view.setBigUint64(4, n, true);
  return nonce;
}

/** Noise CipherState (Revision 34 §5.1). */
export class CipherState {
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
      throw new CryptoError('invalid_key', `CipherState key must be ${AEAD_KEY_LEN} bytes`);
    }
    this.key = key.slice();
    this.n = 0n;
  }

  hasKey(): boolean {
    return this.key !== null;
  }

  get nonce(): bigint {
    return this.n;
  }

  setNonce(nonce: bigint): void {
    if (nonce < 0n || nonce > MAX_NONCE) throw new RangeError('nonce out of range');
    this.n = nonce;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.key === null) return plaintext.slice();
    if (this.n >= MAX_NONCE) throw new CryptoError('nonce_exhausted', 'Noise CipherState nonce exhausted');
    const ct = chacha20Poly1305Encrypt(this.key, encodeNoiseNonce(this.n), ad, plaintext);
    this.n += 1n;
    return ct;
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.key === null) return ciphertext.slice();
    if (this.n >= MAX_NONCE) throw new CryptoError('nonce_exhausted', 'Noise CipherState nonce exhausted');
    const pt = chacha20Poly1305Decrypt(this.key, encodeNoiseNonce(this.n), ad, ciphertext);
    // Increment nonce only after authentication succeeds (Noise §5.1).
    this.n += 1n;
    return pt;
  }

  rekey(): void {
    if (this.key === null) throw new CryptoError('invalid_state', 'cannot rekey CipherState without key');
    const next = chacha20Poly1305Encrypt(this.key, encodeNoiseNonce(MAX_NONCE), EMPTY, ZEROS_32).subarray(0, AEAD_KEY_LEN);
    zeroize(this.key);
    this.key = next.slice();
  }

  destroy(): void {
    if (this.key) {
      zeroize(this.key);
      this.key = null;
    }
  }
}

/** Noise SymmetricState (Revision 34 §5.2). */
export class SymmetricState {
  private readonly cipher = new CipherState();
  private ck: Uint8Array;
  private h: Uint8Array;

  constructor(protocolName: string = NOISE_PROTOCOL_NAME) {
    const nameBytes = Buffer.from(protocolName, 'ascii');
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

  getHandshakeHash(): Uint8Array {
    return this.h.slice();
  }

  split(): {
    readonly kInitiatorToResponder: Uint8Array;
    readonly kResponderToInitiator: Uint8Array;
    readonly cInitiatorToResponder: CipherState;
    readonly cResponderToInitiator: CipherState;
    readonly handshakeHash: Uint8Array;
  } {
    const [k1, k2] = noiseHkdf2(this.ck, EMPTY);
    const handshakeHash = this.h.slice();
    zeroize(this.ck);
    this.cipher.destroy();
    return {
      kInitiatorToResponder: k1,
      kResponderToInitiator: k2,
      cInitiatorToResponder: new CipherState(k1),
      cResponderToInitiator: new CipherState(k2),
      handshakeHash,
    };
  }

  destroy(): void {
    zeroize(this.ck);
    zeroize(this.h);
    this.cipher.destroy();
  }
}

export interface NoiseHandshakeResult {
  /** Root transport key for initiator -> responder from Noise Split(). */
  readonly kInitiatorToResponder: Uint8Array;
  /** Root transport key for responder -> initiator from Noise Split(). */
  readonly kResponderToInitiator: Uint8Array;
  /** Standard Noise initiator -> responder CipherState (matches Noise spec vectors). */
  readonly cInitiatorToResponder: CipherState;
  /** Standard Noise responder -> initiator CipherState (matches Noise spec vectors). */
  readonly cResponderToInitiator: CipherState;
  /** 32-byte Noise handshake hash `h`, binding all static/ephemeral keys and payloads. */
  readonly handshakeHash: Uint8Array;
  /** Authenticated peer static public key (32 bytes). */
  readonly remoteStaticPubKey: Uint8Array;
}

export interface NoiseIKInitiatorOptions {
  readonly staticKeyPair: X25519KeyPair;
  readonly remoteStaticPubKey: Uint8Array;
  readonly prologue?: Uint8Array;
  /** Deterministic ephemeral keypair override for test vectors only. */
  readonly ephemeralKeyPair?: X25519KeyPair;
}

/** Initiator side of Noise_IK_25519_ChaChaPoly_BLAKE2s.
 *
 * Pattern IK:
 *   <- s
 *   ...
 *   -> e, es, s, ss
 *   <- e, ee, se
 */
export class NoiseIKInitiator {
  private readonly ss: SymmetricState;
  private readonly s: X25519KeyPair;
  private readonly rs: Uint8Array;
  private readonly fixedE?: X25519KeyPair;
  private e?: X25519KeyPair;
  private step: 'init' | 'sent1' | 'done' = 'init';

  constructor(opts: NoiseIKInitiatorOptions) {
    if (opts.staticKeyPair.privateKey.byteLength !== DH_LEN || opts.staticKeyPair.publicKey.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', 'staticKeyPair must contain 32-byte X25519 keys');
    }
    if (opts.remoteStaticPubKey.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', 'remoteStaticPubKey must be 32 bytes');
    }
    this.s = opts.staticKeyPair;
    this.rs = opts.remoteStaticPubKey.slice();
    this.fixedE = opts.ephemeralKeyPair;
    this.ss = new SymmetricState(NOISE_PROTOCOL_NAME);
    this.ss.mixHash(opts.prologue ?? EMPTY);
    // Pre-message `<- s`
    this.ss.mixHash(this.rs);
  }

  /** Produces handshake message 1 (`-> e, es, s, ss` + encrypted payload). */
  writeMessage1(payload: Uint8Array = EMPTY): Uint8Array {
    if (this.step !== 'init') throw new CryptoError('invalid_state', 'writeMessage1 already called');
    const e = this.fixedE ?? generateX25519KeyPair();
    this.e = e;

    // e
    this.ss.mixHash(e.publicKey);
    // es: DH(e, rs)
    const es = x25519DH(e.privateKey, this.rs);
    try {
      this.ss.mixKey(es);
    } finally {
      zeroize(es);
    }
    // s
    const encryptedS = this.ss.encryptAndHash(this.s.publicKey);
    // ss: DH(s, rs)
    const ssShared = x25519DH(this.s.privateKey, this.rs);
    try {
      this.ss.mixKey(ssShared);
    } finally {
      zeroize(ssShared);
    }
    // payload
    const encryptedPayload = this.ss.encryptAndHash(payload);

    const totalLen = DH_LEN + encryptedS.byteLength + encryptedPayload.byteLength;
    if (totalLen > MAX_NOISE_MESSAGE) {
      throw new CryptoError('message_too_large', `Noise message 1 length ${totalLen} exceeds ${MAX_NOISE_MESSAGE}`);
    }
    const out = new Uint8Array(totalLen);
    out.set(e.publicKey, 0);
    out.set(encryptedS, DH_LEN);
    out.set(encryptedPayload, DH_LEN + encryptedS.byteLength);
    this.step = 'sent1';
    return out;
  }

  /** Consumes handshake message 2 (`<- e, ee, se` + encrypted payload) and splits keys. */
  readMessage2(message: Uint8Array): { readonly payload: Uint8Array; readonly result: NoiseHandshakeResult } {
    if (this.step !== 'sent1' || !this.e) {
      throw new CryptoError('invalid_state', 'readMessage2 called before writeMessage1');
    }
    if (message.byteLength < DH_LEN + AEAD_TAG_LEN || message.byteLength > MAX_NOISE_MESSAGE) {
      throw new CryptoError('invalid_message', `Noise message 2 invalid length ${message.byteLength}`);
    }
    const re = message.subarray(0, DH_LEN);
    const encryptedPayload = message.subarray(DH_LEN);

    // e
    this.ss.mixHash(re);
    // ee: DH(e, re)
    const ee = x25519DH(this.e.privateKey, re);
    try {
      this.ss.mixKey(ee);
    } finally {
      zeroize(ee);
    }
    // se: DH(s, re)
    const se = x25519DH(this.s.privateKey, re);
    try {
      this.ss.mixKey(se);
    } finally {
      zeroize(se);
    }
    // payload
    const payload = this.ss.decryptAndHash(encryptedPayload);
    const split = this.ss.split();
    if (!this.fixedE) zeroize(this.e.privateKey);
    this.e = undefined;
    this.step = 'done';
    return {
      payload,
      result: {
        ...split,
        remoteStaticPubKey: this.rs.slice(),
      },
    };
  }
}

export interface NoiseIKResponderOptions {
  readonly staticKeyPair: X25519KeyPair;
  readonly prologue?: Uint8Array;
  /** Deterministic ephemeral keypair override for test vectors only. */
  readonly ephemeralKeyPair?: X25519KeyPair;
}

/** Responder side of Noise_IK_25519_ChaChaPoly_BLAKE2s. */
export class NoiseIKResponder {
  private readonly ss: SymmetricState;
  private readonly s: X25519KeyPair;
  private readonly fixedE?: X25519KeyPair;
  private re?: Uint8Array;
  private rs?: Uint8Array;
  private step: 'init' | 'read1' | 'done' = 'init';

  constructor(opts: NoiseIKResponderOptions) {
    if (opts.staticKeyPair.privateKey.byteLength !== DH_LEN || opts.staticKeyPair.publicKey.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', 'staticKeyPair must contain 32-byte X25519 keys');
    }
    this.s = opts.staticKeyPair;
    this.fixedE = opts.ephemeralKeyPair;
    this.ss = new SymmetricState(NOISE_PROTOCOL_NAME);
    this.ss.mixHash(opts.prologue ?? EMPTY);
    // Pre-message `<- s`
    this.ss.mixHash(this.s.publicKey);
  }

  /** Consumes handshake message 1 (`-> e, es, s, ss` + encrypted payload). */
  readMessage1(message: Uint8Array): { readonly payload: Uint8Array; readonly remoteStaticPubKey: Uint8Array } {
    if (this.step !== 'init') throw new CryptoError('invalid_state', 'readMessage1 already called');
    const minLen = DH_LEN + (DH_LEN + AEAD_TAG_LEN) + AEAD_TAG_LEN;
    if (message.byteLength < minLen || message.byteLength > MAX_NOISE_MESSAGE) {
      throw new CryptoError('invalid_message', `Noise message 1 invalid length ${message.byteLength}`);
    }
    const re = message.subarray(0, DH_LEN).slice();
    const encryptedS = message.subarray(DH_LEN, DH_LEN + DH_LEN + AEAD_TAG_LEN);
    const encryptedPayload = message.subarray(DH_LEN + DH_LEN + AEAD_TAG_LEN);

    // e
    this.ss.mixHash(re);
    // es: DH(s, re)
    const es = x25519DH(this.s.privateKey, re);
    try {
      this.ss.mixKey(es);
    } finally {
      zeroize(es);
    }
    // s
    const rs = this.ss.decryptAndHash(encryptedS);
    if (rs.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_message', 'decrypted remote static key has wrong length');
    }
    // ss: DH(s, rs)
    const ssShared = x25519DH(this.s.privateKey, rs);
    try {
      this.ss.mixKey(ssShared);
    } finally {
      zeroize(ssShared);
    }
    // payload
    const payload = this.ss.decryptAndHash(encryptedPayload);

    this.re = re;
    this.rs = rs;
    this.step = 'read1';
    return { payload, remoteStaticPubKey: rs.slice() };
  }

  /** Produces handshake message 2 (`<- e, ee, se` + encrypted payload) and splits keys. */
  writeMessage2(payload: Uint8Array = EMPTY): { readonly message: Uint8Array; readonly result: NoiseHandshakeResult } {
    if (this.step !== 'read1' || !this.re || !this.rs) {
      throw new CryptoError('invalid_state', 'writeMessage2 called before readMessage1');
    }
    const e = this.fixedE ?? generateX25519KeyPair();

    // e
    this.ss.mixHash(e.publicKey);
    // ee: DH(e, re)
    const ee = x25519DH(e.privateKey, this.re);
    try {
      this.ss.mixKey(ee);
    } finally {
      zeroize(ee);
    }
    // se: DH(e, rs)
    const se = x25519DH(e.privateKey, this.rs);
    try {
      this.ss.mixKey(se);
    } finally {
      zeroize(se);
    }
    // payload
    const encryptedPayload = this.ss.encryptAndHash(payload);
    if (!this.fixedE) zeroize(e.privateKey);

    const totalLen = DH_LEN + encryptedPayload.byteLength;
    if (totalLen > MAX_NOISE_MESSAGE) {
      throw new CryptoError('message_too_large', `Noise message 2 length ${totalLen} exceeds ${MAX_NOISE_MESSAGE}`);
    }
    const message = new Uint8Array(totalLen);
    message.set(e.publicKey, 0);
    message.set(encryptedPayload, DH_LEN);

    const split = this.ss.split();
    const rs = this.rs.slice();
    this.re = undefined;
    this.rs = undefined;
    this.step = 'done';
    return {
      message,
      result: {
        ...split,
        remoteStaticPubKey: rs,
      },
    };
  }
}

// ---- Per-lane, per-direction CipherState derivation

export interface PerLaneCiphers {
  readonly send: Readonly<Record<LaneClass, CipherState>>;
  readonly recv: Readonly<Record<LaneClass, CipherState>>;
  destroy(): void;
}

const LANE_LABEL_I2R: Readonly<Record<LaneClass, Uint8Array>> = {
  control: Buffer.from('hublink lane v1 i2r control', 'ascii'),
  events: Buffer.from('hublink lane v1 i2r events', 'ascii'),
  bulk: Buffer.from('hublink lane v1 i2r bulk', 'ascii'),
};

const LANE_LABEL_R2I: Readonly<Record<LaneClass, Uint8Array>> = {
  control: Buffer.from('hublink lane v1 r2i control', 'ascii'),
  events: Buffer.from('hublink lane v1 r2i events', 'ascii'),
  bulk: Buffer.from('hublink lane v1 r2i bulk', 'ascii'),
};

/** Derives 6 independent CipherStates (3 lanes x 2 directions) from the Noise IK
 * handshake split keys so all 3 lanes can arrive out-of-order cleanly. */
export function derivePerLaneCiphers(
  kInitiatorToResponder: Uint8Array,
  kResponderToInitiator: Uint8Array,
  role: 'initiator' | 'responder',
): PerLaneCiphers {
  const makeDir = (rootKey: Uint8Array, labels: Readonly<Record<LaneClass, Uint8Array>>): Record<LaneClass, CipherState> => {
    const kc = hmacBlake2s(rootKey, labels.control);
    const ke = hmacBlake2s(rootKey, labels.events);
    const kb = hmacBlake2s(rootKey, labels.bulk);
    try {
      return {
        control: new CipherState(kc),
        events: new CipherState(ke),
        bulk: new CipherState(kb),
      };
    } finally {
      zeroize(kc);
      zeroize(ke);
      zeroize(kb);
    }
  };

  const i2r = makeDir(kInitiatorToResponder, LANE_LABEL_I2R);
  const r2i = makeDir(kResponderToInitiator, LANE_LABEL_R2I);
  const send = role === 'initiator' ? i2r : r2i;
  const recv = role === 'initiator' ? r2i : i2r;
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
