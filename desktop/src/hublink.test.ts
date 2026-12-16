// Desktop-side (Node / Electron main process) verification of hublink L0/L1/L2
// and all deterministic byte vectors in `spec/vectors/hublink/`.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIAL_RELAY_MAGIC,
  ENCRYPTED_OVERHEAD,
  FRAME_HEADER_LEN,
  FrameType,
  HUBLINK_PROLOGUE,
  LANE_ID,
  MAX_FRAME_PAYLOAD,
  MAX_PLAINTEXT_FRAME,
  MAX_WIRE_FRAME,
  NoiseIKInitiator,
  NoiseIKResponder,
  SESSION_VERIFY_KEY_INFO,
  acceptServerSession,
  blake2s256,
  blake2s256Fallback,
  chacha20Poly1305DecryptFallback,
  chacha20Poly1305EncryptFallback,
  concatChunks,
  createMemoryTransportPair,
  decodeCancelReason,
  decodeCreditPayload,
  decodeFrame,
  decodeGoawayPayload,
  decodeHello,
  decodeHelloReply,
  decodeOpenAux,
  derivePerLaneCiphers,
  deriveSessionVerifyKey,
  encodeFrame,
  encodeHello,
  encodeHelloReply,
  encodeLengthPrefixed,
  fragmentMessage,
  generateX25519KeyPair,
  negotiateHello,
  openClientSession,
  x25519PublicFromPrivate,
  type FrameTypeCode,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  type Hello,
  type HelloReply,
  type LaneClass,
} from '../../backend/shared/proto/hublink/index';
import fragVectors from '../../spec/vectors/hublink/fragmentation.json';
import framesVectors from '../../spec/vectors/hublink/frames.json';
import helloVectors from '../../spec/vectors/hublink/hello.json';
import noiseVectors from '../../spec/vectors/hublink/noise-ik.json';
import { relayKey } from './relay';

const hex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

test('spec/vectors/hublink/frames.json matches L1 codec and L0 framing in Node/Electron', () => {
  assert.equal(framesVectors.constants.headerLen, FRAME_HEADER_LEN);
  assert.equal(framesVectors.constants.maxWireFrame, MAX_WIRE_FRAME);
  assert.equal(framesVectors.constants.encryptedOverhead, ENCRYPTED_OVERHEAD);
  assert.equal(framesVectors.constants.maxPlaintextFrame, MAX_PLAINTEXT_FRAME);
  assert.equal(framesVectors.constants.maxFramePayload, MAX_FRAME_PAYLOAD);
  assert.equal(framesVectors.constants.dialRelayMagicHex, toHex(DIAL_RELAY_MAGIC));

  for (const f of framesVectors.openFrames) {
    const encoded = encodeFrame(f.type as FrameTypeCode, f.flags, f.streamId, f.aux, hex(f.payloadHex));
    assert.equal(toHex(encoded), f.frameHex, f.name);
    assert.equal(toHex(encodeLengthPrefixed(encoded)), f.lengthPrefixedHex, f.name);
    const decoded = decodeFrame(hex(f.frameHex));
    assert.deepEqual(decodeOpenAux(decoded.aux), { kind: f.kind, lanes: f.lanes }, f.name);
  }

  for (const f of framesVectors.frames) {
    const encoded = encodeFrame(f.type as FrameTypeCode, f.flags, f.streamId, f.aux, hex(f.payloadHex));
    assert.equal(toHex(encoded), f.frameHex, f.name);
    const decoded = decodeFrame(hex(f.frameHex));
    assert.equal(toHex(decoded.payload), f.payloadHex, f.name);
    if (f.type === FrameType.CANCEL && 'reason' in f && typeof f.reason === 'string') {
      assert.equal(decodeCancelReason(decoded.payload), f.reason);
    }
    if (f.type === FrameType.CREDIT && 'cumulative' in f && typeof f.cumulative === 'string') {
      assert.equal(decodeCreditPayload(decoded.payload), BigInt(f.cumulative));
    }
    if (f.type === FrameType.GOAWAY && 'goawayCode' in f && typeof f.goawayCode === 'number') {
      assert.deepEqual(decodeGoawayPayload(decoded.payload), { code: f.goawayCode, reason: f.goawayReason });
    }
  }
});

test('spec/vectors/hublink/fragmentation.json matches L1 fragmentation & reassembly', () => {
  for (const c of fragVectors.cases) {
    const frames = fragmentMessage(c.type as 1 | 2 | 7, c.streamId, c.aux, hex(c.messageHex), c.maxPayload, c.fin);
    assert.deepEqual(frames.map(toHex), c.framesHex, c.name);
    const chunks = frames.map((raw) => decodeFrame(raw).payload);
    const total = chunks.reduce((a, b) => a + b.byteLength, 0);
    assert.equal(toHex(concatChunks(chunks, total)), c.messageHex, c.name);
  }
});

test('spec/vectors/hublink/hello.json matches canonical hello encoding and negotiation', () => {
  assert.equal(helloVectors.prologueHex, toHex(HUBLINK_PROLOGUE));
  for (const h of helloVectors.hellos) {
    assert.equal(toHex(encodeHello(h.hello as Hello)), h.bytesHex, h.name);
    assert.deepEqual(decodeHello(hex(h.bytesHex)), h.hello, h.name);
  }
  for (const r of helloVectors.replies) {
    assert.equal(toHex(encodeHelloReply(r.reply as HelloReply)), r.bytesHex, r.name);
    assert.deepEqual(decodeHelloReply(hex(r.bytesHex)), r.reply, r.name);
  }
  for (const n of helloVectors.negotiation) {
    assert.deepEqual(negotiateHello(n.client as Hello, n.server as Hello), n.expected, n.name);
  }
});

test('spec/vectors/hublink/noise-ik.json matches official cacophony vector, hublink session, and vault verifyKey', () => {
  const c = noiseVectors.cacophony;
  const cInitS = hex(c.init_static);
  const cInitE = hex(c.init_ephemeral);
  const cRespS = hex(c.resp_static);
  const cRespE = hex(c.resp_ephemeral);

  const init = new NoiseIKInitiator({
    staticKeyPair: { privateKey: cInitS, publicKey: x25519PublicFromPrivate(cInitS) },
    ephemeralKeyPair: { privateKey: cInitE, publicKey: x25519PublicFromPrivate(cInitE) },
    remoteStaticPubKey: hex(c.init_remote_static),
    prologue: hex(c.init_prologue),
  });
  const resp = new NoiseIKResponder({
    staticKeyPair: { privateKey: cRespS, publicKey: x25519PublicFromPrivate(cRespS) },
    ephemeralKeyPair: { privateKey: cRespE, publicKey: x25519PublicFromPrivate(cRespE) },
    prologue: hex(c.init_prologue),
  });

  const m1 = init.writeMessage1(hex(c.messages[0].payload));
  assert.equal(toHex(m1), c.messages[0].ciphertext);
  assert.equal(toHex(resp.readMessage1(m1).payload), c.messages[0].payload);

  const r2 = resp.writeMessage2(hex(c.messages[1].payload));
  assert.equal(toHex(r2.message), c.messages[1].ciphertext);
  const i2 = init.readMessage2(r2.message);
  assert.equal(toHex(i2.payload), c.messages[1].payload);
  assert.equal(toHex(i2.result.handshakeHash), c.handshake_hash);
  assert.equal(toHex(r2.result.handshakeHash), c.handshake_hash);

  const empty = new Uint8Array(0);
  for (let i = 2; i < c.messages.length; i++) {
    const m = c.messages[i];
    const enc = i % 2 === 0 ? i2.result.cInitiatorToResponder : r2.result.cResponderToInitiator;
    const dec = i % 2 === 0 ? r2.result.cInitiatorToResponder : i2.result.cResponderToInitiator;
    const ct = enc.encryptWithAd(empty, hex(m.payload));
    assert.equal(toHex(ct), m.ciphertext);
    assert.equal(toHex(dec.decryptWithAd(empty, ct)), m.payload);
  }

  // Hublink session vector + verifyKey feeds directly into desktop relayKey()
  const s = noiseVectors.hublinkSession;
  assert.equal(s.verifyKeyInfo, SESSION_VERIFY_KEY_INFO);
  const cs = hex(s.clientStaticPriv);
  const ce = hex(s.clientEphemeralPriv);
  const ss = hex(s.serverStaticPriv);
  const se = hex(s.serverEphemeralPriv);

  const hInit = new NoiseIKInitiator({
    staticKeyPair: { privateKey: cs, publicKey: hex(s.clientStaticPub) },
    ephemeralKeyPair: { privateKey: ce, publicKey: x25519PublicFromPrivate(ce) },
    remoteStaticPubKey: hex(s.serverStaticPub),
    prologue: hex(s.prologueHex),
  });
  const hResp = new NoiseIKResponder({
    staticKeyPair: { privateKey: ss, publicKey: hex(s.serverStaticPub) },
    ephemeralKeyPair: { privateKey: se, publicKey: x25519PublicFromPrivate(se) },
    prologue: hex(s.prologueHex),
  });

  const hm1 = hInit.writeMessage1(encodeHello(s.clientHello as Hello));
  assert.equal(toHex(hm1), s.msg1Hex);
  hResp.readMessage1(hm1);
  const hr2 = hResp.writeMessage2(encodeHelloReply(s.serverReply as HelloReply));
  assert.equal(toHex(hr2.message), s.msg2Hex);
  const hi2 = hInit.readMessage2(hr2.message);
  assert.equal(toHex(hi2.result.handshakeHash), s.handshakeHashHex);

  const vk = deriveSessionVerifyKey(hi2.result.handshakeHash);
  assert.equal(vk, s.sessionVerifyKey);
  assert.equal(relayKey(vk).length, 32);

  const ic = derivePerLaneCiphers(hi2.result.kInitiatorToResponder, hi2.result.kResponderToInitiator, 'initiator');
  const rc = derivePerLaneCiphers(hr2.result.kInitiatorToResponder, hr2.result.kResponderToInitiator, 'responder');
  for (const sample of s.perLaneFrames) {
    const lane = sample.lane as LaneClass;
    const ad = Uint8Array.of(LANE_ID[lane]);
    const sender = sample.dir === 'i2r' ? ic.send[lane] : rc.send[lane];
    const receiver = sample.dir === 'i2r' ? rc.recv[lane] : ic.recv[lane];
    const ct = sender.encryptWithAd(ad, hex(sample.plaintextHex));
    const wire = new Uint8Array(1 + ct.byteLength);
    wire[0] = LANE_ID[lane];
    wire.set(ct, 1);
    assert.equal(toHex(wire), sample.wireHex);
    assert.equal(toHex(receiver.decryptWithAd(ad, wire.subarray(1))), sample.plaintextHex);
  }
  ic.destroy();
  rc.destroy();
});

test('fallback crypto matches native OpenSSL in Node and full memory Noise IK session round-trips', async () => {
  // Cross-check pure-TS fallbacks (used in Electron BoringSSL & Bun) against Node OpenSSL
  const sample = Buffer.from('hublink-cross-runtime-check-1234567890');
  assert.equal(toHex(blake2s256Fallback(sample)), toHex(blake2s256(sample)));
  const k = new Uint8Array(32).fill(0x33);
  const n = new Uint8Array(12).fill(0x11);
  const ad = Buffer.from('ad');
  const ctFb = chacha20Poly1305EncryptFallback(k, n, ad, sample);
  assert.equal(toHex(chacha20Poly1305DecryptFallback(k, n, ad, ctFb)), toHex(sample));

  // Full L0 memory + L2 Noise IK + L1 Mux round-trip in Node
  const clientKeys = generateX25519KeyPair();
  const serverKeys = generateX25519KeyPair();
  const { client, server } = createMemoryTransportPair();
  const hello: Hello = {
    proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
    api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
    caps: ['forward.stream'],
    build: 'desktop-test',
  };

  const [cSess, sSess] = await Promise.all([
    openClientSession(client, { hello, staticKeyPair: clientKeys, serverStaticPubKey: serverKeys.publicKey }),
    acceptServerSession(server, {
      hello,
      staticKeyPair: serverKeys,
      lookupDevice: () => ({ status: 'ok', deviceId: 'dev-node' }),
      mux: {
        onStream(st) {
          st.onMessage((m) => void st.send(m, { fin: true }));
        },
      },
    }),
  ]);

  assert.equal(cSess.encrypted, true);
  assert.equal(cSess.verifyKey, sSess.verifyKey);
  const st = cSess.openStream({ kind: 'channel' });
  const echoed = new Promise<string>((r) => st.onMessage((m) => r(Buffer.from(m).toString())));
  await st.send(Buffer.from('hello-from-desktop'), { fin: true });
  assert.equal(await echoed, 'hello-from-desktop');

  cSess.close();
  sSess.close();
});
