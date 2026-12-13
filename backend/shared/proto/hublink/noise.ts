// Node/Bun Noise_IK_25519_ChaChaPoly_BLAKE2s bindings built over `./noiseCore.ts`
// with `nodeCryptoProvider` injected by default.
import { nodeCryptoProvider, type SyncCryptoProvider, type X25519KeyPair } from './crypto';
import {
  CipherStateCore,
  MAX_NOISE_MESSAGE,
  MAX_NONCE,
  NOISE_PROTOCOL_NAME,
  NoiseIKInitiatorAsync,
  NoiseIKInitiatorBase,
  NoiseIKResponderAsync,
  NoiseIKResponderBase,
  SymmetricStateCore,
  derivePerLaneCiphersCore,
  wrapEncryptedTransport,
  type NoiseHandshakeResult,
  type NoiseIKInitiatorAsyncOptions,
  type NoiseIKInitiatorBaseOptions,
  type NoiseIKResponderAsyncOptions,
  type NoiseIKResponderBaseOptions,
  type PerLaneCiphers,
} from './noiseCore';

export {
  MAX_NOISE_MESSAGE,
  MAX_NONCE,
  NOISE_PROTOCOL_NAME,
  NoiseIKInitiatorAsync,
  NoiseIKResponderAsync,
  wrapEncryptedTransport,
  type NoiseHandshakeResult,
  type NoiseIKInitiatorAsyncOptions,
  type NoiseIKResponderAsyncOptions,
  type PerLaneCiphers,
};

const EMPTY = new Uint8Array(0);

/** Noise CipherState (Revision 34 §5.1) using Node/Bun crypto primitives by default. */
export class CipherState extends CipherStateCore {
  constructor(key?: Uint8Array) {
    super(key, nodeCryptoProvider);
  }
}

/** Noise SymmetricState (Revision 34 §5.2) using Node/Bun crypto primitives by default. */
export class SymmetricState extends SymmetricStateCore {
  constructor(protocolName: string = NOISE_PROTOCOL_NAME) {
    super(protocolName, nodeCryptoProvider);
  }
}

export interface NoiseIKInitiatorOptions extends NoiseIKInitiatorBaseOptions<Uint8Array> {
  readonly staticKeyPair: X25519KeyPair;
  readonly crypto?: SyncCryptoProvider<Uint8Array>;
}

/** Synchronous Initiator side of Noise_IK_25519_ChaChaPoly_BLAKE2s (Node/Bun default).
 *
 * Pattern IK:
 *   <- s
 *   ...
 *   -> e, es, s, ss
 *   <- e, ee, se
 */
export class NoiseIKInitiator extends NoiseIKInitiatorBase<Uint8Array> {
  private readonly crypto: SyncCryptoProvider<Uint8Array>;

  constructor(opts: NoiseIKInitiatorOptions) {
    const provider = opts.crypto ?? nodeCryptoProvider;
    super(opts, provider);
    this.crypto = provider;
  }

  /** Produces handshake message 1 (`-> e, es, s, ss` + encrypted payload). */
  writeMessage1(payload: Uint8Array = EMPTY): Uint8Array {
    this.beginMessage1();
    const e = this.fixedE ?? this.crypto.generateKeyPair();
    this.e = e;
    this.ss.mixHash(e.publicKey);
    const es = this.crypto.dh(e.privateKey, this.rs);
    const encryptedS = this.mixEsAndEncryptStatic(es);
    const ssShared = this.crypto.dh(this.s.privateKey, this.rs);
    return this.finishMessage1(ssShared, e.publicKey, encryptedS, payload);
  }

  /** Consumes handshake message 2 (`<- e, ee, se` + encrypted payload) and splits keys. */
  readMessage2(message: Uint8Array): { readonly payload: Uint8Array; readonly result: NoiseHandshakeResult } {
    const { re, encryptedPayload } = this.beginMessage2(message);
    const ee = this.crypto.dh(this.e!.privateKey, re);
    this.mixDh(ee);
    const se = this.crypto.dh(this.s.privateKey, re);
    return this.finishMessage2(se, encryptedPayload);
  }
}

export interface NoiseIKResponderOptions extends NoiseIKResponderBaseOptions<Uint8Array> {
  readonly staticKeyPair: X25519KeyPair;
  readonly crypto?: SyncCryptoProvider<Uint8Array>;
}

/** Synchronous Responder side of Noise_IK_25519_ChaChaPoly_BLAKE2s (Node/Bun default). */
export class NoiseIKResponder extends NoiseIKResponderBase<Uint8Array> {
  private readonly crypto: SyncCryptoProvider<Uint8Array>;

  constructor(opts: NoiseIKResponderOptions) {
    const provider = opts.crypto ?? nodeCryptoProvider;
    super(opts, provider);
    this.crypto = provider;
  }

  /** Consumes handshake message 1 (`-> e, es, s, ss` + encrypted payload). */
  readMessage1(message: Uint8Array): { readonly payload: Uint8Array; readonly remoteStaticPubKey: Uint8Array } {
    const { re, encryptedS, encryptedPayload } = this.beginMessage1(message);
    const es = this.crypto.dh(this.s.privateKey, re);
    const rs = this.mixEsAndDecryptStatic(es, encryptedS);
    const ssShared = this.crypto.dh(this.s.privateKey, rs);
    return this.finishMessage1(ssShared, re, rs, encryptedPayload);
  }

  /** Produces handshake message 2 (`<- e, ee, se` + encrypted payload) and splits keys. */
  writeMessage2(payload: Uint8Array = EMPTY): { readonly message: Uint8Array; readonly result: NoiseHandshakeResult } {
    const { re, rs } = this.beginMessage2();
    const e = this.fixedE ?? this.crypto.generateKeyPair();
    this.ss.mixHash(e.publicKey);
    const ee = this.crypto.dh(e.privateKey, re);
    this.mixDh(ee);
    const se = this.crypto.dh(e.privateKey, rs);
    return this.finishMessage2(se, e, payload);
  }
}

/** Derives 6 independent CipherStates (3 lanes x 2 directions) from the Noise IK
 * handshake split keys using Node/Bun crypto primitives. */
export function derivePerLaneCiphers(
  kInitiatorToResponder: Uint8Array,
  kResponderToInitiator: Uint8Array,
  role: 'initiator' | 'responder',
): PerLaneCiphers {
  return derivePerLaneCiphersCore(kInitiatorToResponder, kResponderToInitiator, role, nodeCryptoProvider);
}
