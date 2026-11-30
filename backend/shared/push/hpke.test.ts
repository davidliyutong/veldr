import { describe, expect, test } from 'bun:test';
import { createCipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman } from 'node:crypto';
import {
  AEAD_AES_128_GCM,
  AEAD_AES_256_GCM,
  HPKE_MODE_BASE,
  HpkeError,
  KDF_HKDF_SHA256,
  KEM_DHKEM_X25519_HKDF_SHA256,
  base64UrlEncode,
  deriveHpkeKeyPair,
  generateHpkeKeyPair,
  hexDecode,
  hexEncode,
  hpkeOpenBase,
  hpkeSealBase,
  openPushNotification,
  packHpkeEnvelope,
  sealPushNotification,
  unpackHpkeEnvelope,
  utf8Decode,
  utf8Encode,
  type HpkeAeadId,
  type PushNotificationPayload,
} from './index.ts';

// Independent Node.js `node:crypto` RFC 9180 Base mode reference implementation
// to cross-verify our pure Web Crypto implementation byte-for-byte.
function nodeHmacSha256(key: Uint8Array, data: Uint8Array): Buffer {
  const k = key.byteLength > 0 ? key : Buffer.alloc(32);
  return createHmac('sha256', k).update(data).digest();
}

function nodeLabeledExtract(salt: Uint8Array, label: string, ikm: Uint8Array, suiteId: Buffer): Buffer {
  return nodeHmacSha256(salt, Buffer.concat([Buffer.from('HPKE-v1'), suiteId, Buffer.from(label), ikm]));
}

function nodeLabeledExpand(prk: Uint8Array, label: string, info: Uint8Array, length: number, suiteId: Buffer): Buffer {
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(length, 0);
  const labeledInfo = Buffer.concat([lenBuf, Buffer.from('HPKE-v1'), suiteId, Buffer.from(label), info]);
  const blocks = Math.ceil(length / 32);
  const chunks: Uint8Array[] = [];
  let prev: Uint8Array = Buffer.alloc(0);
  for (let i = 1; i <= blocks; i++) {
    prev = nodeHmacSha256(prk, Buffer.concat([prev, labeledInfo, Buffer.from([i])]));
    chunks.push(prev);
  }
  return Buffer.concat(chunks).subarray(0, length);
}

const NODE_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const NODE_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function nodeReferenceHpkeSeal(input: {
  ikmR: Uint8Array;
  ikmE: Uint8Array;
  info: Uint8Array;
  aad: Uint8Array;
  plaintext: Uint8Array;
  aeadId: HpkeAeadId;
}): { pkR: string; enc: string; ciphertext: string } {
  const kemSuite = Buffer.from([0x4b, 0x45, 0x4d, 0x00, 0x20]); // "KEM" || 0x0020
  const derive = (ikm: Uint8Array) => {
    const prk = nodeLabeledExtract(Buffer.alloc(0), 'dkp_prk', ikm, kemSuite);
    const sk = nodeLabeledExpand(prk, 'sk', Buffer.alloc(0), 32, kemSuite);
    const priv = createPrivateKey({ key: Buffer.concat([NODE_PKCS8_PREFIX, sk]), format: 'der', type: 'pkcs8' });
    const pubDer = createPublicKey(priv).export({ format: 'der', type: 'spki' });
    const pk = pubDer.subarray(pubDer.length - 32);
    return { sk, pk, priv };
  };
  const r = derive(input.ikmR);
  const e = derive(input.ikmE);
  const pubR = createPublicKey({ key: Buffer.concat([NODE_SPKI_PREFIX, r.pk]), format: 'der', type: 'spki' });
  const dh = diffieHellman({ privateKey: e.priv, publicKey: pubR });
  const kemCtx = Buffer.concat([e.pk, r.pk]);
  const eaePrk = nodeLabeledExtract(Buffer.alloc(0), 'eae_prk', dh, kemSuite);
  const sharedSecret = nodeLabeledExpand(eaePrk, 'shared_secret', kemCtx, 32, kemSuite);

  const hpkeSuite = Buffer.alloc(10);
  hpkeSuite.write('HPKE', 0, 'ascii');
  hpkeSuite.writeUInt16BE(KEM_DHKEM_X25519_HKDF_SHA256, 4);
  hpkeSuite.writeUInt16BE(KDF_HKDF_SHA256, 6);
  hpkeSuite.writeUInt16BE(input.aeadId, 8);

  const pskIdHash = nodeLabeledExtract(Buffer.alloc(0), 'psk_id_hash', Buffer.alloc(0), hpkeSuite);
  const infoHash = nodeLabeledExtract(Buffer.alloc(0), 'info_hash', input.info, hpkeSuite);
  const ksCtx = Buffer.concat([Buffer.from([HPKE_MODE_BASE]), pskIdHash, infoHash]);
  const secret = nodeLabeledExtract(sharedSecret, 'secret', Buffer.alloc(0), hpkeSuite);
  const nk = input.aeadId === AEAD_AES_128_GCM ? 16 : 32;
  const key = nodeLabeledExpand(secret, 'key', ksCtx, nk, hpkeSuite);
  const nonce = nodeLabeledExpand(secret, 'base_nonce', ksCtx, 12, hpkeSuite);

  const cipherName = input.aeadId === AEAD_AES_128_GCM ? 'aes-128-gcm' : 'aes-256-gcm';
  const cipher = createCipheriv(cipherName, key, nonce);
  cipher.setAAD(input.aad);
  const ct = Buffer.concat([cipher.update(input.plaintext), cipher.final(), cipher.getAuthTag()]);
  return {
    pkR: r.pk.toString('hex'),
    enc: e.pk.toString('hex'),
    ciphertext: ct.toString('hex'),
  };
}

describe('RFC 9180 HPKE Base mode (pure Web Crypto)', () => {
  test('matches independent node:crypto RFC 9180 reference byte-for-byte for AES-256-GCM and AES-128-GCM', async () => {
    const ikmR = hexDecode('7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234');
    const ikmE = hexDecode('52c4a758a802cd8b936eceea314432798d5baf2d7e9235dc084ab1b9cfa2f736');
    const info = hexDecode('4f6465206f6e2061204772656369616e2055726e');
    const aad = hexDecode('436f756e742d30');
    const plaintext = hexDecode('4265617574792069732074727574682c20747275746820626561757479');

    for (const aeadId of [AEAD_AES_256_GCM, AEAD_AES_128_GCM] as const) {
      const ref = nodeReferenceHpkeSeal({ ikmR, ikmE, info, aad, plaintext, aeadId });
      const recipient = await deriveHpkeKeyPair(ikmR);
      expect(hexEncode(recipient.publicKey)).toBe(ref.pkR);

      const sealed = await hpkeSealBase({
        recipientPublicKey: recipient.publicKey,
        plaintext,
        info,
        aad,
        aeadId,
        ephemeralIkm: ikmE,
      });

      expect(hexEncode(sealed.enc)).toBe(ref.enc);
      expect(hexEncode(sealed.ciphertext)).toBe(ref.ciphertext);

      const opened = await hpkeOpenBase({
        recipient: { privateKey: recipient.secretKey, publicKey: recipient.publicKey },
        enc: sealed.enc,
        ciphertext: sealed.ciphertext,
        info,
        aad,
        aeadId,
      });
      expect(hexEncode(opened)).toBe(hexEncode(plaintext));
    }
  });

  test('round-trips with non-extractable Web Crypto CryptoKey (IndexedDB safe)', async () => {
    const kp = await generateHpkeKeyPair();
    expect(kp.privateKey.extractable).toBe(false);
    expect(kp.publicKeyRaw.byteLength).toBe(32);

    // Attempting to export the non-extractable private key MUST fail.
    await expect(crypto.subtle.exportKey('pkcs8', kp.privateKey)).rejects.toThrow();

    const plaintext = utf8Encode('Approve running `git push origin main` on build-box?');
    const info = utf8Encode('test-info');
    const aad = utf8Encode('evt-123');

    const sealed = await hpkeSealBase({
      recipientPublicKey: kp.publicKeyB64Url,
      plaintext,
      info,
      aad,
    });
    const opened = await hpkeOpenBase({
      recipient: { privateKey: kp.privateKey, publicKey: kp.publicKeyRaw },
      enc: sealed.enc,
      ciphertext: sealed.ciphertext,
      info,
      aad,
    });
    expect(utf8Decode(opened)).toBe(utf8Decode(plaintext));
  });

  test('fails decryption with wrong recipient key', async () => {
    const alice = await generateHpkeKeyPair();
    const bob = await generateHpkeKeyPair();
    const sealed = await hpkeSealBase({
      recipientPublicKey: alice.publicKeyRaw,
      plaintext: utf8Encode('secret message for alice'),
      aad: utf8Encode('evt-wrong-key'),
    });

    await expect(
      hpkeOpenBase({
        recipient: { privateKey: bob.privateKey, publicKey: bob.publicKeyRaw },
        enc: sealed.enc,
        ciphertext: sealed.ciphertext,
        aad: utf8Encode('evt-wrong-key'),
      }),
    ).rejects.toThrow(HpkeError);
  });

  test('detects tampering in ciphertext, enc, info, and aad', async () => {
    const kp = await generateHpkeKeyPair();
    const info = utf8Encode('push-info');
    const aad = utf8Encode('evt-tamper');
    const sealed = await hpkeSealBase({
      recipientPublicKey: kp.publicKeyRaw,
      plaintext: utf8Encode('authentic payload'),
      info,
      aad,
    });

    // Tampered ciphertext byte
    const badCt = sealed.ciphertext.slice();
    badCt[0] ^= 0x01;
    await expect(
      hpkeOpenBase({
        recipient: { privateKey: kp.privateKey, publicKey: kp.publicKeyRaw },
        enc: sealed.enc,
        ciphertext: badCt,
        info,
        aad,
      }),
    ).rejects.toThrow(HpkeError);

    // Tampered enc byte
    const badEnc = sealed.enc.slice();
    badEnc[5] ^= 0x80;
    await expect(
      hpkeOpenBase({
        recipient: { privateKey: kp.privateKey, publicKey: kp.publicKeyRaw },
        enc: badEnc,
        ciphertext: sealed.ciphertext,
        info,
        aad,
      }),
    ).rejects.toThrow(HpkeError);

    // Tampered AAD
    await expect(
      hpkeOpenBase({
        recipient: { privateKey: kp.privateKey, publicKey: kp.publicKeyRaw },
        enc: sealed.enc,
        ciphertext: sealed.ciphertext,
        info,
        aad: utf8Encode('evt-other'),
      }),
    ).rejects.toThrow(HpkeError);

    // Tampered info
    await expect(
      hpkeOpenBase({
        recipient: { privateKey: kp.privateKey, publicKey: kp.publicKeyRaw },
        enc: sealed.enc,
        ciphertext: sealed.ciphertext,
        info: utf8Encode('other-info'),
        aad,
      }),
    ).rejects.toThrow(HpkeError);
  });

  test('rejects low-order all-zero X25519 public key and invalid envelopes', async () => {
    const zeroPub = new Uint8Array(32);
    await expect(
      hpkeSealBase({
        recipientPublicKey: zeroPub,
        plaintext: utf8Encode('hello'),
      }),
    ).rejects.toThrow(HpkeError);

    expect(() => unpackHpkeEnvelope('')).toThrow(HpkeError);
    expect(() => unpackHpkeEnvelope(base64UrlEncode(new Uint8Array([99, 2, ...new Array(48).fill(1)])))).toThrow(HpkeError);
    expect(() => unpackHpkeEnvelope(base64UrlEncode(new Uint8Array([1, 99, ...new Array(48).fill(1)])))).toThrow(HpkeError);
  });

  test('seals and opens full PushNotificationPayload and prevents eventId transplantation', async () => {
    const kp = await generateHpkeKeyPair();
    const payload: PushNotificationPayload = {
      v: 1,
      eventId: 'chat.hub1.m1.c42.blocked.7',
      hubId: 'hub1',
      hubName: 'Home Mac Studio',
      machineId: 'm1',
      machineLabel: 'devbox',
      kind: 'blocked',
      agent: 'claude',
      displayAgent: 'Claude Code',
      chatId: 'c42',
      title: 'Claude Code: Fix migration script',
      body: 'Waiting for approval to run npm test',
      tag: 'hub1|chat:m1:c42',
      timestamp: 1_700_000_000_000,
    };

    const ct = await sealPushNotification({
      recipientPublicKey: kp.publicKeyB64Url,
      payload,
    });
    const unpacked = unpackHpkeEnvelope(ct);
    expect(unpacked.version).toBe(1);
    expect(unpacked.aeadId).toBe(AEAD_AES_256_GCM);
    expect(packHpkeEnvelope(unpacked.enc, unpacked.ciphertext, unpacked.aeadId)).toBe(ct);

    const opened = await openPushNotification({
      recipient: { privateKey: kp.privateKey, publicKey: kp.publicKeyRaw },
      eventId: payload.eventId,
      ciphertext: ct,
    });
    expect(opened).toEqual(payload);

    // Transplanting the ciphertext to a different outer eventId MUST fail AAD authentication.
    await expect(
      openPushNotification({
        recipient: { privateKey: kp.privateKey, publicKey: kp.publicKeyRaw },
        eventId: 'chat.hub1.m1.c42.blocked.8',
        ciphertext: ct,
      }),
    ).rejects.toThrow(HpkeError);
  });
});
