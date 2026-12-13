import { describe, expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AEAD_TAG_LEN,
  CryptoError,
  HAS_NATIVE_BLAKE2S,
  HAS_NATIVE_CHACHAPOLY,
  blake2s256,
  blake2s256Fallback,
  chacha20Poly1305Decrypt,
  chacha20Poly1305DecryptFallback,
  chacha20Poly1305Encrypt,
  chacha20Poly1305EncryptFallback,
  generateX25519KeyPair,
  hmacBlake2s,
  nodeCryptoProvider,
  x25519DH,
  x25519PublicFromPrivate,
  type CryptoProvider,
} from './crypto';
import {
  CipherState,
  MAX_NONCE,
  NoiseIKInitiator,
  NoiseIKInitiatorAsync,
  NoiseIKResponder,
  NoiseIKResponderAsync,
  derivePerLaneCiphers,
} from './noise';
import { derivePerLaneCiphersCore } from './noiseCore';
import { deriveSessionVerifyKey } from './verify';

const hex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('X25519 primitives', () => {
  test('matches RFC 7748 §6.1 test vector', () => {
    const aPriv = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    const aPubWant = '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a';
    const bPriv = hex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
    const bPubWant = 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f';
    const sharedWant = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';

    const aPub = x25519PublicFromPrivate(aPriv);
    const bPub = x25519PublicFromPrivate(bPriv);
    expect(toHex(aPub)).toBe(aPubWant);
    expect(toHex(bPub)).toBe(bPubWant);
    expect(toHex(x25519DH(aPriv, bPub))).toBe(sharedWant);
    expect(toHex(x25519DH(bPriv, aPub))).toBe(sharedWant);
  });

  test('rejects low-order / all-zero peer public keys and invalid key lengths', () => {
    const kp = generateX25519KeyPair();
    expect(kp.privateKey.byteLength).toBe(32);
    expect(kp.publicKey.byteLength).toBe(32);
    expect(() => x25519DH(kp.privateKey, new Uint8Array(32))).toThrow(CryptoError);
    expect(() => x25519DH(new Uint8Array(31), kp.publicKey)).toThrow(CryptoError);
    expect(() => x25519PublicFromPrivate(new Uint8Array(16))).toThrow(CryptoError);
  });
});

describe('BLAKE2s-256 and HMAC-BLAKE2s', () => {
  test('matches RFC 7693 test vectors for both active and fallback implementations', () => {
    const emptyWant = '69217a3079908094e11121d042354a7c1f55b6482ca1a51e1b250dfd1ed0eef9';
    const abcWant = '508c5e8c327c14e2e1a72ba34eeb452f37458b209ed63a294d999b4c86675982';

    expect(toHex(blake2s256(new Uint8Array(0)))).toBe(emptyWant);
    expect(toHex(blake2s256Fallback(new Uint8Array(0)))).toBe(emptyWant);
    expect(toHex(blake2s256(Buffer.from('abc')))).toBe(abcWant);
    expect(toHex(blake2s256Fallback(Buffer.from('abc')))).toBe(abcWant);

    // Cross-check edge block boundaries (0, 1, 63, 64, 65, 127, 128, 129, 1000)
    for (const len of [0, 1, 63, 64, 65, 127, 128, 129, 1000]) {
      const data = Uint8Array.from({ length: len }, (_, i) => (i * 31 + 17) & 0xff);
      expect(toHex(blake2s256Fallback(data))).toBe(toHex(blake2s256(data)));
      // Multi-part hashing equals single-part hashing
      if (len >= 2) {
        const mid = len >> 1;
        expect(toHex(blake2s256Fallback(data.subarray(0, mid), data.subarray(mid)))).toBe(toHex(blake2s256(data)));
      }
    }
    expect(typeof HAS_NATIVE_BLAKE2S).toBe('boolean');
  });

  test('HMAC-BLAKE2s matches reference and handles keys longer than 64 bytes', () => {
    // Verified against OpenSSL `createHmac('blake2s256', 'key').update('abc')`
    expect(toHex(hmacBlake2s(Buffer.from('key'), Buffer.from('abc')))).toBe(
      '0018bfddc0c878b3e270c6e59b35af01e164a42d89499c9447a90b58a4d60eb3',
    );
    const longKey = Uint8Array.from({ length: 100 }, (_, i) => i);
    const shortKey = blake2s256(longKey);
    expect(toHex(hmacBlake2s(longKey, Buffer.from('msg')))).toBe(toHex(hmacBlake2s(shortKey, Buffer.from('msg'))));
    // Cross-check with Node createHmac if runtime supports it
    try {
      const want = createHmac('blake2s256', Buffer.from(longKey)).update('msg').digest('hex');
      expect(toHex(hmacBlake2s(longKey, Buffer.from('msg')))).toBe(want);
    } catch {
      // Bun / BoringSSL omits createHmac('blake2s256')
    }
  });
});

describe('ChaCha20-Poly1305 AEAD (RFC 8439)', () => {
  test('matches RFC 8439 §2.8.2 test vector on active and fallback paths', () => {
    const key = hex('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
    const nonce = hex('070000004041424344454647');
    const ad = hex('50515253c0c1c2c3c4c5c6c7');
    const pt = Buffer.from(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const wantCt =
      'd31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6' +
      '3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36' +
      '92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc' +
      '3ff4def08e4b7a9de576d26586cec64b6116';
    const wantTag = '1ae10b594f09e26a7e902ecbd0600691';

    const encFallback = chacha20Poly1305EncryptFallback(key, nonce, ad, pt);
    expect(toHex(encFallback)).toBe(wantCt + wantTag);
    expect(toHex(chacha20Poly1305DecryptFallback(key, nonce, ad, encFallback))).toBe(toHex(pt));

    const encActive = chacha20Poly1305Encrypt(key, nonce, ad, pt);
    expect(toHex(encActive)).toBe(wantCt + wantTag);
    expect(toHex(chacha20Poly1305Decrypt(key, nonce, ad, encActive))).toBe(toHex(pt));
    expect(typeof HAS_NATIVE_CHACHAPOLY).toBe('boolean');
  });

  test('rejects tampered ciphertext, tag, AD, or truncated input and handles edge lengths', () => {
    const key = new Uint8Array(randomBytes(32));
    const nonce = new Uint8Array(randomBytes(12));
    for (const ptLen of [0, 1, 15, 16, 17, 63, 64, 65, 1024]) {
      for (const adLen of [0, 1, 15, 16, 17]) {
        const pt = new Uint8Array(randomBytes(ptLen));
        const ad = new Uint8Array(randomBytes(adLen));
        const ct = chacha20Poly1305Encrypt(key, nonce, ad, pt);
        const ctFb = chacha20Poly1305EncryptFallback(key, nonce, ad, pt);
        expect(toHex(ct)).toBe(toHex(ctFb));
        expect(ct.byteLength).toBe(ptLen + AEAD_TAG_LEN);
        expect(toHex(chacha20Poly1305Decrypt(key, nonce, ad, ct))).toBe(toHex(pt));
        expect(toHex(chacha20Poly1305DecryptFallback(key, nonce, ad, ct))).toBe(toHex(pt));
      }
    }

    const pt = Buffer.from('secret payload');
    const ad = Buffer.from('ad-bytes');
    const ct = chacha20Poly1305Encrypt(key, nonce, ad, pt);

    // Flip ciphertext byte
    const badCt = ct.slice();
    badCt[0] = badCt[0]! ^ 1;
    expect(() => chacha20Poly1305Decrypt(key, nonce, ad, badCt)).toThrow(CryptoError);
    expect(() => chacha20Poly1305DecryptFallback(key, nonce, ad, badCt)).toThrow(CryptoError);

    // Flip tag byte
    const badTag = ct.slice();
    badTag[badTag.length - 1] = badTag[badTag.length - 1]! ^ 0x80;
    expect(() => chacha20Poly1305Decrypt(key, nonce, ad, badTag)).toThrow(CryptoError);
    expect(() => chacha20Poly1305DecryptFallback(key, nonce, ad, badTag)).toThrow(CryptoError);

    // Wrong AD
    expect(() => chacha20Poly1305Decrypt(key, nonce, Buffer.from('ad-bytez'), ct)).toThrow(CryptoError);
    // Truncated
    expect(() => chacha20Poly1305Decrypt(key, nonce, ad, ct.subarray(0, 15))).toThrow(CryptoError);
  });
});

describe('Noise_IK_25519_ChaChaPoly_BLAKE2s', () => {
  test('CipherState rejects nonce overflow, preserves nonce on failed decrypt, and rekeys', () => {
    const key = new Uint8Array(32).fill(0x42);
    const enc = new CipherState(key);
    const dec = new CipherState(key);
    const ad = Buffer.from('lane0');

    const ct0 = enc.encryptWithAd(ad, Buffer.from('m0'));
    // Failed decrypt MUST NOT increment nonce
    const bad = ct0.slice();
    bad[0] = bad[0]! ^ 1;
    expect(() => dec.decryptWithAd(ad, bad)).toThrow(CryptoError);
    expect(dec.nonce).toBe(0n);
    expect(Buffer.from(dec.decryptWithAd(ad, ct0)).toString()).toBe('m0');
    expect(dec.nonce).toBe(1n);

    // Rekey keeps nonce and agrees between both sides
    enc.rekey();
    dec.rekey();
    const ct1 = enc.encryptWithAd(ad, Buffer.from('after-rekey'));
    expect(Buffer.from(dec.decryptWithAd(ad, ct1)).toString()).toBe('after-rekey');

    // Nonce 2^64 - 1 must throw
    enc.setNonce(MAX_NONCE);
    expect(() => enc.encryptWithAd(ad, Buffer.from('x'))).toThrow(CryptoError);
  });

  test('Noise IK handshake authenticates both parties, derives 6 independent lane ciphers and vault verifyKey', () => {
    const clientS = generateX25519KeyPair();
    const serverS = generateX25519KeyPair();
    const prologue = Buffer.from('hublink/1');

    const init = new NoiseIKInitiator({ staticKeyPair: clientS, remoteStaticPubKey: serverS.publicKey, prologue });
    const resp = new NoiseIKResponder({ staticKeyPair: serverS, prologue });

    const m1 = init.writeMessage1(Buffer.from('client-hello'));
    const r1 = resp.readMessage1(m1);
    expect(Buffer.from(r1.payload).toString()).toBe('client-hello');
    expect(toHex(r1.remoteStaticPubKey)).toBe(toHex(clientS.publicKey));

    const r2 = resp.writeMessage2(Buffer.from('server-hello'));
    const i2 = init.readMessage2(r2.message);
    expect(Buffer.from(i2.payload).toString()).toBe('server-hello');
    expect(toHex(i2.result.handshakeHash)).toBe(toHex(r2.result.handshakeHash));

    // Vault verify key matches on both ends and is 64 lowercase hex chars
    const kClient = deriveSessionVerifyKey(i2.result.handshakeHash);
    const kServer = deriveSessionVerifyKey(r2.result.handshakeHash);
    expect(kClient).toBe(kServer);
    expect(kClient).toMatch(/^[0-9a-f]{64}$/);

    // Independent per-lane CipherStates decrypt out-of-order across lanes
    const ic = derivePerLaneCiphers(i2.result.kInitiatorToResponder, i2.result.kResponderToInitiator, 'initiator');
    const rc = derivePerLaneCiphers(r2.result.kInitiatorToResponder, r2.result.kResponderToInitiator, 'responder');

    const cCtrl = ic.send.control.encryptWithAd(Uint8Array.of(0), Buffer.from('ctrl'));
    const cEv = ic.send.events.encryptWithAd(Uint8Array.of(1), Buffer.from('ev'));
    const cBulk = ic.send.bulk.encryptWithAd(Uint8Array.of(2), Buffer.from('bulk'));

    // Decrypt in reverse order: bulk -> events -> control
    expect(Buffer.from(rc.recv.bulk.decryptWithAd(Uint8Array.of(2), cBulk)).toString()).toBe('bulk');
    expect(Buffer.from(rc.recv.events.decryptWithAd(Uint8Array.of(1), cEv)).toString()).toBe('ev');
    expect(Buffer.from(rc.recv.control.decryptWithAd(Uint8Array.of(0), cCtrl)).toString()).toBe('ctrl');

    // Cross-lane swap fails authentication
    const cBulk2 = ic.send.bulk.encryptWithAd(Uint8Array.of(2), Buffer.from('bulk2'));
    expect(() => rc.recv.control.decryptWithAd(Uint8Array.of(0), cBulk2)).toThrow(CryptoError);
    expect(() => rc.recv.bulk.decryptWithAd(Uint8Array.of(0), cBulk2)).toThrow(CryptoError);

    ic.destroy();
    rc.destroy();
  });

  test('wrong server static key fails Noise IK handshake', () => {
    const clientS = generateX25519KeyPair();
    const serverS = generateX25519KeyPair();
    const wrongS = generateX25519KeyPair();

    const init = new NoiseIKInitiator({ staticKeyPair: clientS, remoteStaticPubKey: wrongS.publicKey });
    const resp = new NoiseIKResponder({ staticKeyPair: serverS });
    const m1 = init.writeMessage1(Buffer.from('hi'));
    expect(() => resp.readMessage1(m1)).toThrow(CryptoError);
  });

  test('async CryptoProvider with pure-JS primitives interoperates wire-for-wire with Node sync responder', async () => {
    const asyncProvider: CryptoProvider<Uint8Array> = {
      async generateKeyPair() {
        await Promise.resolve();
        return nodeCryptoProvider.generateKeyPair();
      },
      async dh(priv, pub) {
        await Promise.resolve();
        return nodeCryptoProvider.dh(priv, pub);
      },
      randomBytes: (len) => nodeCryptoProvider.randomBytes(len),
    };

    const clientS = await asyncProvider.generateKeyPair();
    const serverS = generateX25519KeyPair();
    const prologue = new TextEncoder().encode('hublink/1');

    const init = new NoiseIKInitiatorAsync({
      crypto: asyncProvider,
      staticKeyPair: clientS,
      remoteStaticPubKey: serverS.publicKey,
      prologue,
    });
    const resp = new NoiseIKResponder({ staticKeyPair: serverS, prologue });

    const m1 = await init.writeMessage1(new TextEncoder().encode('async-hello'));
    const r1 = resp.readMessage1(m1);
    expect(new TextDecoder().decode(r1.payload)).toBe('async-hello');
    expect(toHex(r1.remoteStaticPubKey)).toBe(toHex(clientS.publicKey));

    const r2 = resp.writeMessage2(new TextEncoder().encode('sync-reply'));
    const i2 = await init.readMessage2(r2.message);
    expect(new TextDecoder().decode(i2.payload)).toBe('sync-reply');
    expect(toHex(i2.result.handshakeHash)).toBe(toHex(r2.result.handshakeHash));

    const ic = derivePerLaneCiphersCore(i2.result.kInitiatorToResponder, i2.result.kResponderToInitiator, 'initiator');
    const rc = derivePerLaneCiphers(r2.result.kInitiatorToResponder, r2.result.kResponderToInitiator, 'responder');
    const ct = ic.send.control.encryptWithAd(Uint8Array.of(0), new TextEncoder().encode('pure-to-native'));
    expect(new TextDecoder().decode(rc.recv.control.decryptWithAd(Uint8Array.of(0), ct))).toBe('pure-to-native');

    // Async responder round-trip as well
    const init2 = new NoiseIKInitiatorAsync({
      crypto: asyncProvider,
      staticKeyPair: clientS,
      remoteStaticPubKey: serverS.publicKey,
      prologue,
    });
    const resp2 = new NoiseIKResponderAsync({
      crypto: asyncProvider,
      staticKeyPair: serverS,
      prologue,
    });
    const a1 = await init2.writeMessage1(new TextEncoder().encode('p1'));
    const b1 = await resp2.readMessage1(a1);
    expect(new TextDecoder().decode(b1.payload)).toBe('p1');
    const b2 = await resp2.writeMessage2(new TextEncoder().encode('p2'));
    const a2 = await init2.readMessage2(b2.message);
    expect(new TextDecoder().decode(a2.payload)).toBe('p2');
    expect(toHex(a2.result.handshakeHash)).toBe(toHex(b2.result.handshakeHash));

    expect(asyncProvider.randomBytes(32).byteLength).toBe(32);
    ic.destroy();
    rc.destroy();
  });

  test('pure browser-safe hublink modules contain no node:* imports or Buffer references', () => {
    for (const file of ['cryptoCore.ts', 'noiseCore.ts', 'hello.ts']) {
      const src = readFileSync(join(import.meta.dir, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      expect(src).not.toMatch(/['"]node:/);
      expect(src).not.toMatch(/\bBuffer\b/);
    }
  });
});
