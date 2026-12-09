// Verifies all deterministic byte vectors in `spec/vectors/hublink/` under Bun.
// The same four vector files are also verified in Node/Electron by
// `desktop/src/hublink.test.ts`.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../../lib/repo';
import {
  CancelCode,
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
  concatChunks,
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
  negotiateHello,
  x25519PublicFromPrivate,
  type FrameTypeCode,
  type Hello,
  type HelloReply,
  type LaneClass,
  type NegotiationOutcome,
  type StreamKind,
} from './index';

const VEC_DIR = join(REPO_ROOT, 'spec/vectors/hublink');
const loadJson = <T>(name: string): T => JSON.parse(readFileSync(join(VEC_DIR, name), 'utf8')) as T;
const hex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('spec/vectors/hublink byte vectors', () => {
  test('frames.json: L1 wire frames, OPEN aux encoding, L0 length prefix, dial relay magic', () => {
    const vec = loadJson<{
      constants: {
        headerLen: number;
        maxWireFrame: number;
        encryptedOverhead: number;
        maxPlaintextFrame: number;
        maxFramePayload: number;
        dialRelayMagicHex: string;
      };
      openFrames: Array<{
        name: string;
        type: FrameTypeCode;
        flags: number;
        streamId: number;
        aux: number;
        kind: StreamKind;
        lanes: { init: LaneClass; resp: LaneClass };
        payloadHex: string;
        frameHex: string;
        lengthPrefixedHex: string;
      }>;
      frames: Array<{
        name: string;
        type: FrameTypeCode;
        flags: number;
        streamId: number;
        aux: number;
        payloadHex: string;
        frameHex: string;
        reason?: string;
        cumulative?: string;
        goawayCode?: number;
        goawayReason?: string;
      }>;
    }>('frames.json');

    expect(vec.constants.headerLen).toBe(FRAME_HEADER_LEN);
    expect(vec.constants.maxWireFrame).toBe(MAX_WIRE_FRAME);
    expect(vec.constants.encryptedOverhead).toBe(ENCRYPTED_OVERHEAD);
    expect(vec.constants.maxPlaintextFrame).toBe(MAX_PLAINTEXT_FRAME);
    expect(vec.constants.maxFramePayload).toBe(MAX_FRAME_PAYLOAD);
    expect(vec.constants.dialRelayMagicHex).toBe(toHex(DIAL_RELAY_MAGIC));

    for (const f of vec.openFrames) {
      const encoded = encodeFrame(f.type as FrameTypeCode, f.flags, f.streamId, f.aux, hex(f.payloadHex));
      expect(toHex(encoded)).toBe(f.frameHex);
      expect(toHex(encodeLengthPrefixed(encoded))).toBe(f.lengthPrefixedHex);
      const decoded = decodeFrame(hex(f.frameHex));
      expect(decoded.type).toBe(f.type);
      expect(decoded.flags).toBe(f.flags);
      expect(decoded.streamId).toBe(f.streamId);
      expect(decoded.aux).toBe(f.aux);
      expect(toHex(decoded.payload)).toBe(f.payloadHex);
      expect(decodeOpenAux(decoded.aux)).toEqual({ kind: f.kind, lanes: f.lanes });
    }

    for (const f of vec.frames) {
      const encoded = encodeFrame(f.type as FrameTypeCode, f.flags, f.streamId, f.aux, hex(f.payloadHex));
      expect(toHex(encoded)).toBe(f.frameHex);
      const decoded = decodeFrame(hex(f.frameHex));
      expect(decoded.type).toBe(f.type);
      expect(decoded.flags).toBe(f.flags);
      expect(decoded.streamId).toBe(f.streamId);
      expect(decoded.aux).toBe(f.aux);
      expect(toHex(decoded.payload)).toBe(f.payloadHex);
      if (f.type === FrameType.CANCEL && f.reason !== undefined) {
        expect(f.aux).toBe(CancelCode.OVERFLOW);
        expect(decodeCancelReason(decoded.payload)).toBe(f.reason);
      }
      if (f.type === FrameType.CREDIT && f.cumulative !== undefined) {
        expect(decodeCreditPayload(decoded.payload)).toBe(BigInt(f.cumulative));
      }
      if (f.type === FrameType.GOAWAY && f.goawayCode !== undefined) {
        expect(decodeGoawayPayload(decoded.payload)).toEqual({ code: f.goawayCode, reason: f.goawayReason! });
      }
    }
  });

  test('fragmentation.json: deterministic fragment bytes and reassembly', () => {
    const vec = loadJson<{
      cases: Array<{
        name: string;
        type: 1 | 2 | 7;
        streamId: number;
        aux: number;
        maxPayload: number;
        fin: boolean;
        messageHex: string;
        framesHex: string[];
      }>;
    }>('fragmentation.json');

    for (const c of vec.cases) {
      const frames = fragmentMessage(c.type, c.streamId, c.aux, hex(c.messageHex), c.maxPayload, c.fin);
      expect(frames.map(toHex)).toEqual(c.framesHex);
      const chunks = frames.map((raw) => decodeFrame(raw).payload);
      const total = chunks.reduce((a, b) => a + b.byteLength, 0);
      expect(toHex(concatChunks(chunks, total))).toBe(c.messageHex);
    }
  });

  test('hello.json: canonical encoding, decoding, and negotiation', () => {
    const vec = loadJson<{
      prologueHex: string;
      hellos: Array<{ name: string; hello: Hello; bytesHex: string }>;
      replies: Array<{ name: string; reply: HelloReply; bytesHex: string }>;
      negotiation: Array<{ name: string; client: Hello; server: Hello; expected: NegotiationOutcome }>;
    }>('hello.json');

    expect(vec.prologueHex).toBe(toHex(HUBLINK_PROLOGUE));
    for (const h of vec.hellos) {
      expect(toHex(encodeHello(h.hello))).toBe(h.bytesHex);
      expect(decodeHello(hex(h.bytesHex))).toEqual(h.hello);
    }
    for (const r of vec.replies) {
      expect(toHex(encodeHelloReply(r.reply))).toBe(r.bytesHex);
      expect(decodeHelloReply(hex(r.bytesHex))).toEqual(r.reply);
    }
    for (const n of vec.negotiation) {
      expect(negotiateHello(n.client, n.server)).toEqual(n.expected);
    }
  });

  test('noise-ik.json: official cacophony vector + hublink session handshake, per-lane frames, and verifyKey', () => {
    const vec = loadJson<{
      cacophony: {
        init_prologue: string;
        init_static: string;
        init_ephemeral: string;
        init_remote_static: string;
        resp_static: string;
        resp_ephemeral: string;
        handshake_hash: string;
        messages: Array<{ payload: string; ciphertext: string }>;
      };
      hublinkSession: {
        prologueHex: string;
        clientStaticPriv: string;
        clientStaticPub: string;
        clientEphemeralPriv: string;
        serverStaticPriv: string;
        serverStaticPub: string;
        serverEphemeralPriv: string;
        clientHello: Hello;
        serverReply: HelloReply;
        msg1Hex: string;
        msg2Hex: string;
        handshakeHashHex: string;
        verifyKeyInfo: string;
        sessionVerifyKey: string;
        perLaneFrames: Array<{ dir: 'i2r' | 'r2i'; lane: LaneClass; plaintextHex: string; wireHex: string }>;
      };
    }>('noise-ik.json');

    // 1. Official cacophony Noise_IK_25519_ChaChaPoly_BLAKE2s vector
    const c = vec.cacophony;
    const cInitS = hex(c.init_static);
    const cInitE = hex(c.init_ephemeral);
    const cRespS = hex(c.resp_static);
    const cRespE = hex(c.resp_ephemeral);
    expect(toHex(x25519PublicFromPrivate(cRespS))).toBe(c.init_remote_static);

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

    const m1 = init.writeMessage1(hex(c.messages[0]!.payload));
    expect(toHex(m1)).toBe(c.messages[0]!.ciphertext);
    const r1 = resp.readMessage1(m1);
    expect(toHex(r1.payload)).toBe(c.messages[0]!.payload);

    const r2 = resp.writeMessage2(hex(c.messages[1]!.payload));
    expect(toHex(r2.message)).toBe(c.messages[1]!.ciphertext);
    const i2 = init.readMessage2(r2.message);
    expect(toHex(i2.payload)).toBe(c.messages[1]!.payload);
    expect(toHex(i2.result.handshakeHash)).toBe(c.handshake_hash);
    expect(toHex(r2.result.handshakeHash)).toBe(c.handshake_hash);

    const empty = new Uint8Array(0);
    for (let idx = 2; idx < c.messages.length; idx++) {
      const m = c.messages[idx]!;
      const initToResp = idx % 2 === 0;
      const enc = initToResp ? i2.result.cInitiatorToResponder : r2.result.cResponderToInitiator;
      const dec = initToResp ? r2.result.cInitiatorToResponder : i2.result.cResponderToInitiator;
      const ct = enc.encryptWithAd(empty, hex(m.payload));
      expect(toHex(ct)).toBe(m.ciphertext);
      expect(toHex(dec.decryptWithAd(empty, ct))).toBe(m.payload);
    }

    // 2. Hublink session vector (hello + per-lane ciphers + session verify key)
    const s = vec.hublinkSession;
    expect(s.verifyKeyInfo).toBe(SESSION_VERIFY_KEY_INFO);
    const cs = hex(s.clientStaticPriv);
    const ce = hex(s.clientEphemeralPriv);
    const ss = hex(s.serverStaticPriv);
    const se = hex(s.serverEphemeralPriv);
    expect(toHex(x25519PublicFromPrivate(cs))).toBe(s.clientStaticPub);
    expect(toHex(x25519PublicFromPrivate(ss))).toBe(s.serverStaticPub);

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

    const hm1 = hInit.writeMessage1(encodeHello(s.clientHello));
    expect(toHex(hm1)).toBe(s.msg1Hex);
    const hr1 = hResp.readMessage1(hm1);
    expect(decodeHello(hr1.payload)).toEqual(s.clientHello);

    const hr2 = hResp.writeMessage2(encodeHelloReply(s.serverReply));
    expect(toHex(hr2.message)).toBe(s.msg2Hex);
    const hi2 = hInit.readMessage2(hr2.message);
    expect(decodeHelloReply(hi2.payload)).toEqual(s.serverReply);
    expect(toHex(hi2.result.handshakeHash)).toBe(s.handshakeHashHex);
    expect(deriveSessionVerifyKey(hi2.result.handshakeHash)).toBe(s.sessionVerifyKey);

    const ic = derivePerLaneCiphers(hi2.result.kInitiatorToResponder, hi2.result.kResponderToInitiator, 'initiator');
    const rc = derivePerLaneCiphers(hr2.result.kInitiatorToResponder, hr2.result.kResponderToInitiator, 'responder');

    for (const sample of s.perLaneFrames) {
      const ad = Uint8Array.of(LANE_ID[sample.lane]);
      const sender = sample.dir === 'i2r' ? ic.send[sample.lane] : rc.send[sample.lane];
      const receiver = sample.dir === 'i2r' ? rc.recv[sample.lane] : ic.recv[sample.lane];
      const ct = sender.encryptWithAd(ad, hex(sample.plaintextHex));
      const wire = new Uint8Array(1 + ct.byteLength);
      wire[0] = LANE_ID[sample.lane];
      wire.set(ct, 1);
      expect(toHex(wire)).toBe(sample.wireHex);
      expect(toHex(receiver.decryptWithAd(ad, wire.subarray(1)))).toBe(sample.plaintextHex);
    }
    ic.destroy();
    rc.destroy();
  });
});
