// Runtime-agnostic Noise_IK_25519_ChaChaPoly_BLAKE2s kernel (Noise Revision 34),
// per-lane CipherState derivation, and encrypted L0 transport wrapper.
//
// Uses NO Node built-in modules and NO Buffer global: both Node/Bun (`./noise.ts`,
// `./session.ts`) and the browser Mobile PWA (`mobile/src/transport/hublink.ts`)
// share this single Noise IK state machine by injecting a `CryptoProvider`.
import {
  AEAD_KEY_LEN,
  AEAD_NONCE_LEN,
  AEAD_TAG_LEN,
  CryptoError,
  DH_LEN,
  HASH_LEN,
  blake2s256Pure,
  chacha20Poly1305DecryptPure,
  chacha20Poly1305EncryptPure,
  hmacBlake2sWith,
  noiseHkdf2With,
  zeroize,
  type CryptoProvider,
  type SymmetricPrimitives,
  type X25519KeyPair,
} from './cryptoCore';
import { ENCRYPTED_OVERHEAD, MAX_WIRE_FRAME } from './frame';
import { LANE_ID, isSinglePipe, laneFromId, type Lane, type LaneClass, type Transport } from './transport';

export const NOISE_PROTOCOL_NAME = 'Noise_IK_25519_ChaChaPoly_BLAKE2s';

/** Noise spec §3 maximum Noise message length (bytes, including 16-byte tag). */
export const MAX_NOISE_MESSAGE = 65535;

/** Nonce value 2^64 - 1 is reserved for Rekey() and may never encrypt transport data. */
export const MAX_NONCE = 0xffffffffffffffffn;

const EMPTY = new Uint8Array(0);
const ZEROS_32 = new Uint8Array(32);
const UTF8_ENCODER = new TextEncoder();

const LANE_LABEL_I2R: Readonly<Record<LaneClass, Uint8Array>> = {
  control: UTF8_ENCODER.encode('hublink lane v1 i2r control'),
  events: UTF8_ENCODER.encode('hublink lane v1 i2r events'),
  bulk: UTF8_ENCODER.encode('hublink lane v1 i2r bulk'),
};

const LANE_LABEL_R2I: Readonly<Record<LaneClass, Uint8Array>> = {
  control: UTF8_ENCODER.encode('hublink lane v1 r2i control'),
  events: UTF8_ENCODER.encode('hublink lane v1 r2i events'),
  bulk: UTF8_ENCODER.encode('hublink lane v1 r2i bulk'),
};

const LANE_AD: Readonly<Record<LaneClass, Uint8Array>> = {
  control: Uint8Array.of(LANE_ID.control),
  events: Uint8Array.of(LANE_ID.events),
  bulk: Uint8Array.of(LANE_ID.bulk),
};

function encodeNoiseNonce(n: bigint): Uint8Array {
  // Noise §4.2 ChaChaPoly nonce: 4 zero bytes || u64le(n).
  const nonce = new Uint8Array(AEAD_NONCE_LEN);
  const view = new DataView(nonce.buffer);
  view.setBigUint64(4, n, true);
  return nonce;
}

function zeroizeIfRaw(key: unknown): void {
  if (key instanceof Uint8Array) zeroize(key);
}

/** Noise CipherState (Revision 34 §5.1). */
export class CipherStateCore {
  private key: Uint8Array | null = null;
  private n = 0n;
  private readonly encryptFn: (key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, plaintext: Uint8Array) => Uint8Array;
  private readonly decryptFn: (key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, ciphertextWithTag: Uint8Array) => Uint8Array;

  constructor(key?: Uint8Array, primitives?: SymmetricPrimitives) {
    this.encryptFn = primitives?.chacha20Poly1305Encrypt ?? chacha20Poly1305EncryptPure;
    this.decryptFn = primitives?.chacha20Poly1305Decrypt ?? chacha20Poly1305DecryptPure;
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
    const ct = this.encryptFn(this.key, encodeNoiseNonce(this.n), ad, plaintext);
    this.n += 1n;
    return ct;
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.key === null) return ciphertext.slice();
    if (this.n >= MAX_NONCE) throw new CryptoError('nonce_exhausted', 'Noise CipherState nonce exhausted');
    const pt = this.decryptFn(this.key, encodeNoiseNonce(this.n), ad, ciphertext);
    // Increment nonce only after authentication succeeds (Noise §5.1).
    this.n += 1n;
    return pt;
  }

  rekey(): void {
    if (this.key === null) throw new CryptoError('invalid_state', 'cannot rekey CipherState without key');
    const next = this.encryptFn(this.key, encodeNoiseNonce(MAX_NONCE), EMPTY, ZEROS_32).subarray(0, AEAD_KEY_LEN);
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
export class SymmetricStateCore {
  private readonly primitives?: SymmetricPrimitives;
  private readonly hashFn: (...parts: Uint8Array[]) => Uint8Array;
  private readonly cipher: CipherStateCore;
  private ck: Uint8Array;
  private h: Uint8Array;

  constructor(protocolName: string = NOISE_PROTOCOL_NAME, primitives?: SymmetricPrimitives) {
    this.primitives = primitives;
    this.hashFn = primitives?.blake2s256 ?? blake2s256Pure;
    this.cipher = new CipherStateCore(undefined, primitives);
    const nameBytes = UTF8_ENCODER.encode(protocolName);
    if (nameBytes.byteLength <= HASH_LEN) {
      this.h = new Uint8Array(HASH_LEN);
      this.h.set(nameBytes, 0);
    } else {
      this.h = this.hashFn(nameBytes);
    }
    this.ck = this.h.slice();
  }

  mixKey(ikm: Uint8Array): void {
    const [nextCk, tempK] = noiseHkdf2With(this.hashFn, this.ck, ikm);
    zeroize(this.ck);
    this.ck = nextCk;
    this.cipher.initializeKey(tempK);
    zeroize(tempK);
  }

  mixHash(data: Uint8Array): void {
    const next = this.hashFn(this.h, data);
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
    readonly cInitiatorToResponder: CipherStateCore;
    readonly cResponderToInitiator: CipherStateCore;
    readonly handshakeHash: Uint8Array;
  } {
    const [k1, k2] = noiseHkdf2With(this.hashFn, this.ck, EMPTY);
    const handshakeHash = this.h.slice();
    zeroize(this.ck);
    this.cipher.destroy();
    return {
      kInitiatorToResponder: k1,
      kResponderToInitiator: k2,
      cInitiatorToResponder: new CipherStateCore(k1, this.primitives),
      cResponderToInitiator: new CipherStateCore(k2, this.primitives),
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
  readonly cInitiatorToResponder: CipherStateCore;
  /** Standard Noise responder -> initiator CipherState (matches Noise spec vectors). */
  readonly cResponderToInitiator: CipherStateCore;
  /** 32-byte Noise handshake hash `h`, binding all static/ephemeral keys and payloads. */
  readonly handshakeHash: Uint8Array;
  /** Authenticated peer static public key (32 bytes). */
  readonly remoteStaticPubKey: Uint8Array;
}

export interface NoiseIKInitiatorBaseOptions<TPriv> {
  readonly staticKeyPair: X25519KeyPair<TPriv>;
  readonly remoteStaticPubKey: Uint8Array;
  readonly prologue?: Uint8Array;
  /** Deterministic ephemeral keypair override for test vectors only. */
  readonly ephemeralKeyPair?: X25519KeyPair<TPriv>;
}

/** Shared Noise IK Initiator state transitions (`-> e, es, s, ss`, `<- e, ee, se`).
 * Subclassed by both async (`NoiseIKInitiatorAsync`) and sync (`NoiseIKInitiator`)
 * wrappers so the handshake transcript, validation and key zeroization exist once. */
export class NoiseIKInitiatorBase<TPriv> {
  protected readonly ss: SymmetricStateCore;
  protected readonly s: X25519KeyPair<TPriv>;
  protected readonly rs: Uint8Array;
  protected readonly fixedE?: X25519KeyPair<TPriv>;
  protected e?: X25519KeyPair<TPriv>;
  protected step: 'init' | 'sent1' | 'done' = 'init';

  constructor(opts: NoiseIKInitiatorBaseOptions<TPriv>, primitives?: SymmetricPrimitives) {
    if (opts.staticKeyPair.publicKey.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', 'staticKeyPair must contain 32-byte X25519 keys');
    }
    if (opts.staticKeyPair.privateKey instanceof Uint8Array && opts.staticKeyPair.privateKey.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', 'staticKeyPair must contain 32-byte X25519 keys');
    }
    if (opts.remoteStaticPubKey.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', 'remoteStaticPubKey must be 32 bytes');
    }
    this.s = opts.staticKeyPair;
    this.rs = opts.remoteStaticPubKey.slice();
    this.fixedE = opts.ephemeralKeyPair;
    this.ss = new SymmetricStateCore(NOISE_PROTOCOL_NAME, primitives);
    this.ss.mixHash(opts.prologue ?? EMPTY);
    // Pre-message `<- s`
    this.ss.mixHash(this.rs);
  }

  protected beginMessage1(): void {
    if (this.step !== 'init') throw new CryptoError('invalid_state', 'writeMessage1 already called');
  }

  protected mixEsAndEncryptStatic(es: Uint8Array): Uint8Array {
    try {
      this.ss.mixKey(es);
    } finally {
      zeroize(es);
    }
    return this.ss.encryptAndHash(this.s.publicKey);
  }

  protected finishMessage1(ssShared: Uint8Array, ephemeralPub: Uint8Array, encryptedS: Uint8Array, payload: Uint8Array): Uint8Array {
    try {
      this.ss.mixKey(ssShared);
    } finally {
      zeroize(ssShared);
    }
    const encryptedPayload = this.ss.encryptAndHash(payload);
    const totalLen = DH_LEN + encryptedS.byteLength + encryptedPayload.byteLength;
    if (totalLen > MAX_NOISE_MESSAGE) {
      throw new CryptoError('message_too_large', `Noise message 1 length ${totalLen} exceeds ${MAX_NOISE_MESSAGE}`);
    }
    const out = new Uint8Array(totalLen);
    out.set(ephemeralPub, 0);
    out.set(encryptedS, DH_LEN);
    out.set(encryptedPayload, DH_LEN + encryptedS.byteLength);
    this.step = 'sent1';
    return out;
  }

  protected beginMessage2(message: Uint8Array): { readonly re: Uint8Array; readonly encryptedPayload: Uint8Array } {
    if (this.step !== 'sent1' || !this.e) {
      throw new CryptoError('invalid_state', 'readMessage2 called before writeMessage1');
    }
    if (message.byteLength < DH_LEN + AEAD_TAG_LEN || message.byteLength > MAX_NOISE_MESSAGE) {
      throw new CryptoError('invalid_message', `Noise message 2 invalid length ${message.byteLength}`);
    }
    const re = message.subarray(0, DH_LEN);
    const encryptedPayload = message.subarray(DH_LEN);
    this.ss.mixHash(re);
    return { re, encryptedPayload };
  }

  protected mixDh(shared: Uint8Array): void {
    try {
      this.ss.mixKey(shared);
    } finally {
      zeroize(shared);
    }
  }

  protected finishMessage2(
    se: Uint8Array,
    encryptedPayload: Uint8Array,
  ): { readonly payload: Uint8Array; readonly result: NoiseHandshakeResult } {
    this.mixDh(se);
    const payload = this.ss.decryptAndHash(encryptedPayload);
    const split = this.ss.split();
    if (this.e && !this.fixedE) zeroizeIfRaw(this.e.privateKey);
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

  destroy(): void {
    this.ss.destroy();
    if (this.e && !this.fixedE) zeroizeIfRaw(this.e.privateKey);
    this.e = undefined;
  }
}

export interface NoiseIKInitiatorAsyncOptions<TPriv = Uint8Array> extends NoiseIKInitiatorBaseOptions<TPriv> {
  readonly crypto: CryptoProvider<TPriv>;
}

/** Async Initiator side of Noise_IK_25519_ChaChaPoly_BLAKE2s (supports WebCrypto `CryptoKey`). */
export class NoiseIKInitiatorAsync<TPriv = Uint8Array> extends NoiseIKInitiatorBase<TPriv> {
  private readonly crypto: CryptoProvider<TPriv>;

  constructor(opts: NoiseIKInitiatorAsyncOptions<TPriv>) {
    super(opts, opts.crypto);
    this.crypto = opts.crypto;
  }

  async writeMessage1(payload: Uint8Array = EMPTY): Promise<Uint8Array> {
    this.beginMessage1();
    const e = this.fixedE ?? (await this.crypto.generateKeyPair());
    this.e = e;
    this.ss.mixHash(e.publicKey);
    const es = await this.crypto.dh(e.privateKey, this.rs);
    const encryptedS = this.mixEsAndEncryptStatic(es);
    const ssShared = await this.crypto.dh(this.s.privateKey, this.rs);
    return this.finishMessage1(ssShared, e.publicKey, encryptedS, payload);
  }

  async readMessage2(message: Uint8Array): Promise<{ readonly payload: Uint8Array; readonly result: NoiseHandshakeResult }> {
    const { re, encryptedPayload } = this.beginMessage2(message);
    const ee = await this.crypto.dh(this.e!.privateKey, re);
    this.mixDh(ee);
    const se = await this.crypto.dh(this.s.privateKey, re);
    return this.finishMessage2(se, encryptedPayload);
  }
}

export interface NoiseIKResponderBaseOptions<TPriv> {
  readonly staticKeyPair: X25519KeyPair<TPriv>;
  readonly prologue?: Uint8Array;
  /** Deterministic ephemeral keypair override for test vectors only. */
  readonly ephemeralKeyPair?: X25519KeyPair<TPriv>;
}

/** Shared Noise IK Responder state transitions. */
export class NoiseIKResponderBase<TPriv> {
  protected readonly ss: SymmetricStateCore;
  protected readonly s: X25519KeyPair<TPriv>;
  protected readonly fixedE?: X25519KeyPair<TPriv>;
  protected re?: Uint8Array;
  protected rs?: Uint8Array;
  protected step: 'init' | 'read1' | 'done' = 'init';

  constructor(opts: NoiseIKResponderBaseOptions<TPriv>, primitives?: SymmetricPrimitives) {
    if (opts.staticKeyPair.publicKey.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', 'staticKeyPair must contain 32-byte X25519 keys');
    }
    if (opts.staticKeyPair.privateKey instanceof Uint8Array && opts.staticKeyPair.privateKey.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_key', 'staticKeyPair must contain 32-byte X25519 keys');
    }
    this.s = opts.staticKeyPair;
    this.fixedE = opts.ephemeralKeyPair;
    this.ss = new SymmetricStateCore(NOISE_PROTOCOL_NAME, primitives);
    this.ss.mixHash(opts.prologue ?? EMPTY);
    // Pre-message `<- s`
    this.ss.mixHash(this.s.publicKey);
  }

  protected beginMessage1(message: Uint8Array): {
    readonly re: Uint8Array;
    readonly encryptedS: Uint8Array;
    readonly encryptedPayload: Uint8Array;
  } {
    if (this.step !== 'init') throw new CryptoError('invalid_state', 'readMessage1 already called');
    const minLen = DH_LEN + (DH_LEN + AEAD_TAG_LEN) + AEAD_TAG_LEN;
    if (message.byteLength < minLen || message.byteLength > MAX_NOISE_MESSAGE) {
      throw new CryptoError('invalid_message', `Noise message 1 invalid length ${message.byteLength}`);
    }
    const re = message.subarray(0, DH_LEN).slice();
    const encryptedS = message.subarray(DH_LEN, DH_LEN + DH_LEN + AEAD_TAG_LEN);
    const encryptedPayload = message.subarray(DH_LEN + DH_LEN + AEAD_TAG_LEN);
    this.ss.mixHash(re);
    return { re, encryptedS, encryptedPayload };
  }

  protected mixEsAndDecryptStatic(es: Uint8Array, encryptedS: Uint8Array): Uint8Array {
    try {
      this.ss.mixKey(es);
    } finally {
      zeroize(es);
    }
    const rs = this.ss.decryptAndHash(encryptedS);
    if (rs.byteLength !== DH_LEN) {
      throw new CryptoError('invalid_message', 'decrypted remote static key has wrong length');
    }
    return rs;
  }

  protected finishMessage1(
    ssShared: Uint8Array,
    re: Uint8Array,
    rs: Uint8Array,
    encryptedPayload: Uint8Array,
  ): { readonly payload: Uint8Array; readonly remoteStaticPubKey: Uint8Array } {
    try {
      this.ss.mixKey(ssShared);
    } finally {
      zeroize(ssShared);
    }
    const payload = this.ss.decryptAndHash(encryptedPayload);
    this.re = re;
    this.rs = rs;
    this.step = 'read1';
    return { payload, remoteStaticPubKey: rs.slice() };
  }

  protected beginMessage2(): { readonly re: Uint8Array; readonly rs: Uint8Array } {
    if (this.step !== 'read1' || !this.re || !this.rs) {
      throw new CryptoError('invalid_state', 'writeMessage2 called before readMessage1');
    }
    return { re: this.re, rs: this.rs };
  }

  protected mixDh(shared: Uint8Array): void {
    try {
      this.ss.mixKey(shared);
    } finally {
      zeroize(shared);
    }
  }

  protected finishMessage2(
    se: Uint8Array,
    e: X25519KeyPair<TPriv>,
    payload: Uint8Array,
  ): { readonly message: Uint8Array; readonly result: NoiseHandshakeResult } {
    this.mixDh(se);
    const encryptedPayload = this.ss.encryptAndHash(payload);
    if (!this.fixedE) zeroizeIfRaw(e.privateKey);
    const totalLen = DH_LEN + encryptedPayload.byteLength;
    if (totalLen > MAX_NOISE_MESSAGE) {
      throw new CryptoError('message_too_large', `Noise message 2 length ${totalLen} exceeds ${MAX_NOISE_MESSAGE}`);
    }
    const message = new Uint8Array(totalLen);
    message.set(e.publicKey, 0);
    message.set(encryptedPayload, DH_LEN);
    const split = this.ss.split();
    const rs = this.rs!.slice();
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

  destroy(): void {
    this.ss.destroy();
    this.re = undefined;
    this.rs = undefined;
  }
}

export interface NoiseIKResponderAsyncOptions<TPriv = Uint8Array> extends NoiseIKResponderBaseOptions<TPriv> {
  readonly crypto: CryptoProvider<TPriv>;
}

/** Async Responder side of Noise_IK_25519_ChaChaPoly_BLAKE2s. */
export class NoiseIKResponderAsync<TPriv = Uint8Array> extends NoiseIKResponderBase<TPriv> {
  private readonly crypto: CryptoProvider<TPriv>;

  constructor(opts: NoiseIKResponderAsyncOptions<TPriv>) {
    super(opts, opts.crypto);
    this.crypto = opts.crypto;
  }

  async readMessage1(message: Uint8Array): Promise<{ readonly payload: Uint8Array; readonly remoteStaticPubKey: Uint8Array }> {
    const { re, encryptedS, encryptedPayload } = this.beginMessage1(message);
    const es = await this.crypto.dh(this.s.privateKey, re);
    const rs = this.mixEsAndDecryptStatic(es, encryptedS);
    const ssShared = await this.crypto.dh(this.s.privateKey, rs);
    return this.finishMessage1(ssShared, re, rs, encryptedPayload);
  }

  async writeMessage2(payload: Uint8Array = EMPTY): Promise<{ readonly message: Uint8Array; readonly result: NoiseHandshakeResult }> {
    const { re, rs } = this.beginMessage2();
    const e = this.fixedE ?? (await this.crypto.generateKeyPair());
    this.ss.mixHash(e.publicKey);
    const ee = await this.crypto.dh(e.privateKey, re);
    this.mixDh(ee);
    const se = await this.crypto.dh(e.privateKey, rs);
    return this.finishMessage2(se, e, payload);
  }
}

// ---- Per-lane, per-direction CipherState derivation

export interface PerLaneCiphers {
  readonly send: Readonly<Record<LaneClass, CipherStateCore>>;
  readonly recv: Readonly<Record<LaneClass, CipherStateCore>>;
  destroy(): void;
}

/** Derives 6 independent CipherStates (3 lanes x 2 directions) from the Noise IK
 * handshake split keys so all 3 lanes can arrive out-of-order cleanly. */
export function derivePerLaneCiphersCore(
  kInitiatorToResponder: Uint8Array,
  kResponderToInitiator: Uint8Array,
  role: 'initiator' | 'responder',
  primitives?: SymmetricPrimitives,
): PerLaneCiphers {
  const hashFn = primitives?.blake2s256 ?? blake2s256Pure;
  const makeDir = (rootKey: Uint8Array, labels: Readonly<Record<LaneClass, Uint8Array>>): Record<LaneClass, CipherStateCore> => {
    const kc = hmacBlake2sWith(hashFn, rootKey, labels.control);
    const ke = hmacBlake2sWith(hashFn, rootKey, labels.events);
    const kb = hmacBlake2sWith(hashFn, rootKey, labels.bulk);
    try {
      return {
        control: new CipherStateCore(kc, primitives),
        events: new CipherStateCore(ke, primitives),
        bulk: new CipherStateCore(kb, primitives),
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

/** Wraps an L0 Transport with 6 independent per-lane, per-direction Noise CipherStates.
 * Each wire message is `[u8 laneId][ChaChaPoly(key[lane,dir], nonce++, ad=[laneId], plaintext)]`,
 * guaranteeing cross-lane out-of-order decryption on 3-lane transports and lane
 * demultiplexing on single-pipe transports. */
export function wrapEncryptedTransport<T extends Transport>(
  l0: T,
  ciphers: PerLaneCiphers,
): {
  readonly transport: Omit<Transport, 'kind'> & { readonly kind: T['kind'] };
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
    if (wire.byteLength < ENCRYPTED_OVERHEAD) {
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
    if (wire.byteLength < ENCRYPTED_OVERHEAD) {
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
