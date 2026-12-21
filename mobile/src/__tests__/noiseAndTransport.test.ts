import { describe, expect, it, vi } from 'vitest';
import { generateX25519KeyPair, x25519PublicFromPrivate } from '../../../backend/shared/proto/hublink/crypto.ts';
import { FrameFlag, FrameType, decodeFrame, encodeFrame } from '../../../backend/shared/proto/hublink/frame.ts';
import { encodeHello, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, type Hello } from '../../../backend/shared/proto/hublink/hello.ts';
import { createMemoryTransportPair } from '../../../backend/shared/proto/hublink/memory.ts';
import { NoiseIKInitiatorAsync, derivePerLaneCiphersCore } from '../../../backend/shared/proto/hublink/noiseCore.ts';
import { acceptServerSession } from '../../../backend/shared/proto/hublink/session.ts';
import { LANE_ID, type LaneClass } from '../../../backend/shared/proto/hublink/transport.ts';
import { base64UrlEncode, hexEncode, utf8Decode, utf8Encode } from '../../../backend/shared/push/hpke.ts';
import noiseVectors from '../../../spec/vectors/hublink/noise-ik.json';
import { MobileCloudClient } from '../auth/cloudClient.ts';
import { generateMobileDeviceKeyBundle } from '../storage/index.ts';
import {
  MAX_LEASE_TTL_MS,
  MobileNoiseError,
  MobileTransportError,
  buildBrowserIceServers,
  connectBrowserWebRtcTransport,
  connectBrowserWssTransport,
  openMobileNoiseSession,
  webCryptoProvider,
  type BrowserDataChannelLike,
  type BrowserPeerConnectionLike,
  type BrowserWebSocketLike,
  type BrowserWebRtcConnectOptions,
  type Transport,
} from '../transport/index.ts';

// The browser doubles record deliveries in order. Each wait ends on the
// corresponding delivery, including when several arrive in the same turn.
class Deliveries<T> {
  readonly entries: T[] = [];
  private next = Promise.withResolvers<void>();

  push(item: T) {
    this.entries.push(item);
    this.next.resolve();
    this.next = Promise.withResolvers<void>();
  }

  async waitFor(count: number) {
    while (this.entries.length < count) await this.next.promise;
  }
}

class MockWebSocket implements BrowserWebSocketLike {
  readyState = 0;
  bufferedAmount = 0;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  readonly sent = new Deliveries<ArrayBuffer | ArrayBufferView | string>();
  closedReason?: string;

  signal(msg: Record<string, unknown>) {
    this.deliver(JSON.stringify({ sessionId: 'sess_rtc_1', ...msg }));
  }

  sentTypes() {
    return this.sent.entries.map((raw) => (JSON.parse(String(raw)) as { type: string }).type);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  deliver(data: unknown): void {
    this.onmessage?.({ data });
  }

  send(data: ArrayBuffer | ArrayBufferView | string): void {
    this.sent.push(data);
  }

  close(_code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedReason = reason;
    this.onclose?.({ code: 1000, reason });
  }
}

class MockDataChannel implements BrowserDataChannelLike {
  readonly label: string;
  readonly ordered: boolean;
  readyState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onbufferedamountlow: ((ev: unknown) => void) | null = null;
  readonly sent: Uint8Array[] = [];

  constructor(label: string, ordered = true) {
    this.label = label;
    this.ordered = ordered;
  }

  open(): void {
    this.readyState = 'open';
    this.onopen?.({});
  }

  send(data: ArrayBuffer | ArrayBufferView): void {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.sent.push(bytes.slice());
  }

  close(): void {
    this.readyState = 'closed';
    this.onclose?.({});
  }
}

class MockPeerConnection implements BrowserPeerConnectionLike {
  connectionState = 'new';
  iceConnectionState = 'new';
  sctp = { maxMessageSize: 131072 };
  onicecandidate:
    ((ev: { candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => void) | null = null;
  onconnectionstatechange: ((ev: unknown) => void) | null = null;
  oniceconnectionstatechange: ((ev: unknown) => void) | null = null;

  readonly channels = new Map<string, MockDataChannel>();
  readonly iceServers: unknown;
  readonly remoteCandidates = new Deliveries<unknown>();
  remoteDesc: { type: string; sdp?: string } | null = null;
  offerCalls: Array<{ iceRestart?: boolean }> = [];
  changeState(state: string) {
    this.connectionState = state;
    this.onconnectionstatechange?.({});
  }

  constructor(config: { iceServers: unknown }) {
    this.iceServers = config.iceServers;
  }

  createDataChannel(label: string, init?: { ordered?: boolean }): BrowserDataChannelLike {
    const dc = new MockDataChannel(label, init?.ordered ?? true);
    this.channels.set(label, dc);
    return dc;
  }

  async createOffer(options?: { iceRestart?: boolean }): Promise<{ type?: string; sdp?: string }> {
    this.offerCalls.push(options ?? {});
    return { type: 'offer', sdp: options?.iceRestart ? 'v=0\r\ns=restart\r\n' : 'v=0\r\ns=initial\r\n' };
  }

  async setLocalDescription(_desc: { type: string; sdp?: string }): Promise<void> {}

  async setRemoteDescription(desc: { type: string; sdp?: string }): Promise<void> {
    this.remoteDesc = desc;
  }

  async addIceCandidate(candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }): Promise<void> {
    this.remoteCandidates.push(candidate);
  }

  close(): void {
    this.connectionState = 'closed';
  }
}

/** Stop just before signaling opens, so tests can control the browser callbacks. */
async function pendingMockRtc(
  renew?: (init?: RequestInit) => Response | Promise<Response> | undefined,
  extra: Partial<
    Pick<BrowserWebRtcConnectOptions, 'signal' | 'iceRestartAfterMs' | 'iceRestartTimeoutMs' | 'highWaterMark' | 'lowWaterMark'>
  > = {},
) {
  const calls: string[] = [];
  const { promise: revokedPromise, resolve: resolveRevoke } = Promise.withResolvers<void>();
  const lease = (renewedCount: number) => ({
    id: 'lease_1',
    accountId: 'acc_1',
    hubId: 'hub_1',
    deviceId: 'dev_1',
    expiresAt: Date.now() + MAX_LEASE_TTL_MS,
    renewedCount,
    revokedAt: null,
  });
  const cloud = new MobileCloudClient({
    baseUrl: 'https://api.example.test',
    fetchImpl: async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/v1/signal/tickets')) {
        return new Response(
          JSON.stringify({
            ticketId: 'tkt_1',
            ticket: 'one-time-ticket',
            hubId: 'hub_1',
            role: 'client',
            deviceId: 'dev_1',
            expiresAt: Date.now() + 60_000,
            lease: { lease: lease(0), leaseToken: 'lease-secret-tok', ttlMs: MAX_LEASE_TTL_MS },
            turn: {
              urls: ['turns:turn.example.test:5349'],
              username: 'u1',
              credential: 'c1',
              ttlSeconds: 300,
              expiresAt: Date.now() + 300_000,
            },
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/v1/leases/lease_1/renew')) {
        return renew?.(init) ?? Response.json({ lease: lease(1), ttlMs: MAX_LEASE_TTL_MS });
      }
      if (url.endsWith('/v1/leases/lease_1/revoke')) {
        resolveRevoke();
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    },
  });
  let pc!: MockPeerConnection;
  let signalWs!: MockWebSocket;
  const { promise: wsCreated, resolve: resolveWsCreated } = Promise.withResolvers<void>();
  const out = {
    calls,
    revokedPromise,
    revokedReason: null as string | null,
    closeReason: null as string | null,
  };
  const connecting = connectBrowserWebRtcTransport({
    cloud,
    hubId: 'hub_1',
    deviceId: 'dev_1',
    sessionId: 'sess_rtc_1',
    ...extra,
    createPeerConnection: (cfg) => {
      pc = new MockPeerConnection(cfg);
      return pc;
    },
    createWebSocket: () => {
      signalWs = new MockWebSocket();
      resolveWsCreated();
      return signalWs;
    },
    onRevoked: (reason) => {
      out.revokedReason = reason;
    },
  });
  await wsCreated;
  return Object.assign(out, { pc, signalWs, connecting });
}

async function openMockRtc(...options: Parameters<typeof pendingMockRtc>) {
  const rig = await pendingMockRtc(...options);
  const { signalWs, pc, connecting } = rig;
  signalWs.open();
  await signalWs.sent.waitFor(1);
  signalWs.signal({ type: 'answer', sdp: 'v=0\r\ns=hub-answer\r\n' });
  for (const dc of pc.channels.values()) dc.open();
  pc.changeState('connected');
  const rtc = await connecting;
  rtc.onClose((reason) => {
    rig.closeReason = reason;
  });
  return Object.assign(rig, { rtc });
}

describe('Browser Noise IK Client & Hub Static Public Key Pinning', () => {
  it('completes Noise IK handshake with real backend hublink responder using non-extractable CryptoKey when Hub pubkey matches pin', async () => {
    const hubStatic = generateX25519KeyPair();
    const deviceKeys = await generateMobileDeviceKeyBundle('acc_mobile');
    expect(deviceKeys.noisePrivateKey.extractable).toBe(false);

    const { client: clientL0, server: serverL0 } = createMemoryTransportPair();

    const serverPromise = acceptServerSession(serverL0, {
      staticKeyPair: hubStatic,
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: ['mobile.v1', 'inbox', 'chat', 'terminal'],
        build: 'hub-test/1.0',
      },
      lookupDevice: (clientPub) => {
        expect(base64UrlEncode(clientPub)).toBe(deviceKeys.noisePublicKeyB64Url);
        return { status: 'ok', deviceId: 'dev_mobile_1' };
      },
    });

    const clientPromise = openMobileNoiseSession(clientL0 as unknown as Transport, {
      staticKeyPair: {
        privateKey: deviceKeys.noisePrivateKey,
        publicKey: deviceKeys.noisePublicKeyRaw,
      },
      pinnedHubPubkey: base64UrlEncode(hubStatic.publicKey),
    });

    const [clientSession, serverSession] = await Promise.all([clientPromise, serverPromise]);

    expect(clientSession.encrypted).toBe(true);
    expect(clientSession.proto).toBe(1);
    expect(clientSession.api).toBe(HUBLINK_API_VERSION);
    expect(clientSession.caps).toEqual(['mobile.v1', 'inbox', 'chat', 'terminal']);
    expect(clientSession.peerBuild).toBe('hub-test/1.0');
    expect(serverSession.deviceId).toBe('dev_mobile_1');
    // Both sides MUST arrive at the exact same 32-byte Noise handshake hash `h`.
    expect(hexEncode(clientSession.handshakeHash)).toBe(hexEncode(serverSession.handshakeHash!));

    // Verify per-lane AEAD encrypted transport interoperability: send an L1 PING frame
    // from the browser Noise session and assert the real Hub Mux replies with an encrypted PONG!
    const pongPromise = new Promise<Uint8Array>((resolve) => {
      clientSession.transport.lanes.control.onMessage((plain) => resolve(plain));
    });
    const pingNonce = utf8Encode('mobile-ping-42');
    clientSession.transport.lanes.control.send(encodeFrame(FrameType.PING, 0, 0, 0, pingNonce));
    const pongRaw = await pongPromise;
    const pongFrame = decodeFrame(pongRaw);
    expect(pongFrame.type).toBe(FrameType.PING);
    expect((pongFrame.flags & FrameFlag.PONG) !== 0).toBe(true);
    expect(utf8Decode(pongFrame.payload)).toBe('mobile-ping-42');

    clientSession.close();
    serverSession.close();
  });

  it('a Hub that cannot read the first message closes without a word: handshake_closed, not a key mismatch', async () => {
    const pinnedRealHub = generateX25519KeyPair();
    const mitmHub = generateX25519KeyPair();
    const deviceKeys = await generateMobileDeviceKeyBundle('acc_mobile');

    const { client: clientL0, server: serverL0 } = createMemoryTransportPair();
    let clientClosed = false;
    clientL0.onClose(() => {
      clientClosed = true;
    });

    // Responder holds the WRONG (MITM) static keypair, while client pinned `pinnedRealHub.publicKey`.
    const serverPromise = acceptServerSession(serverL0, {
      staticKeyPair: mitmHub,
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: ['mobile.v1'],
        build: 'mitm-hub/1.0',
      },
      lookupDevice: () => ({ status: 'ok', deviceId: 'dev_1' }),
    }).catch((e: unknown) => e);

    // The responder cannot read message 1 and closes; a phone cannot tell
    // that from a dropped network, so it does not claim a key mismatch.
    await expect(
      openMobileNoiseSession(clientL0 as unknown as Transport, {
        staticKeyPair: {
          privateKey: deviceKeys.noisePrivateKey,
          publicKey: deviceKeys.noisePublicKeyRaw,
        },
        pinnedHubPubkey: pinnedRealHub.publicKey,
        handshakeTimeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ name: 'MobileNoiseError', code: 'handshake_closed', closeReason: 'unknown' });

    const serverErr = await serverPromise;
    expect(serverErr).toBeInstanceOf(Error);
    expect(clientClosed).toBe(true);
  });

  it('says why the Hub closed a handshake when the transport carried its reason', async () => {
    const hubStatic = generateX25519KeyPair();
    const deviceKeys = await generateMobileDeviceKeyBundle('acc_mobile');
    const cases: Array<[string, string]> = [
      ['max_sessions', 'max_sessions'],
      ['max_handshakes', 'max_handshakes'],
      ['wss_changed', 'endpoint_restarted'],
      ['wss_cert_changed', 'endpoint_restarted'],
      ['wss_disabled', 'endpoint_stopped'],
      ['handshake timeout', 'handshake_timeout'],
      ['ws_closed:1006', 'unknown'],
    ];
    for (const [hubReason, expected] of cases) {
      const { client: clientL0, server: serverL0 } = createMemoryTransportPair();
      // The Hub drops the connection with its reason as soon as message 1 comes.
      serverL0.lanes.control.onMessage(() => serverL0.close(hubReason));
      let caught: unknown;
      try {
        await openMobileNoiseSession(clientL0 as unknown as Transport, {
          staticKeyPair: { privateKey: deviceKeys.noisePrivateKey, publicKey: deviceKeys.noisePublicKeyRaw },
          pinnedHubPubkey: hubStatic.publicKey,
          handshakeTimeoutMs: 2_000,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MobileNoiseError);
      expect([hubReason, (caught as MobileNoiseError).code, (caught as MobileNoiseError).closeReason]).toEqual([
        hubReason,
        'handshake_closed',
        expected,
      ]);
    }
  });

  it('keeps hub_pubkey_mismatch for an answer that fails Noise IK authentication', async () => {
    const hubStatic = generateX25519KeyPair();
    const deviceKeys = await generateMobileDeviceKeyBundle('acc_mobile');
    const { client: clientL0, server: serverL0, link } = createMemoryTransportPair();
    // Whoever answers on the way tampers with message 2.
    link.intercept((from, _lane, msg) => {
      if (from !== 'server') return msg;
      const forged = msg.slice();
      forged[forged.byteLength - 1] ^= 0xff;
      return forged;
    });
    void acceptServerSession(serverL0, {
      staticKeyPair: hubStatic,
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: ['mobile.v1'],
        build: 'hub/1.0',
      },
      lookupDevice: () => ({ status: 'ok', deviceId: 'dev_1' }),
    }).catch(() => {});
    await expect(
      openMobileNoiseSession(clientL0 as unknown as Transport, {
        staticKeyPair: { privateKey: deviceKeys.noisePrivateKey, publicKey: deviceKeys.noisePublicKeyRaw },
        pinnedHubPubkey: hubStatic.publicKey,
        handshakeTimeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: 'hub_pubkey_mismatch' });
  });

  it('surfaces device_revoked rejection cleanly from Hub responder', async () => {
    const hubStatic = generateX25519KeyPair();
    const deviceKeys = await generateMobileDeviceKeyBundle('acc_mobile');
    const { client: clientL0, server: serverL0 } = createMemoryTransportPair();

    const serverPromise = acceptServerSession(serverL0, {
      staticKeyPair: hubStatic,
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: ['mobile.v1'],
        build: 'hub/1.0',
      },
      rejectCloseDelayMs: 0,
      lookupDevice: () => ({ status: 'revoked' }),
    }).catch((e: unknown) => e);

    let caught: unknown;
    try {
      await openMobileNoiseSession(clientL0 as unknown as Transport, {
        staticKeyPair: {
          privateKey: deviceKeys.noisePrivateKey,
          publicKey: deviceKeys.noisePublicKeyRaw,
        },
        pinnedHubPubkey: hubStatic.publicKey,
      });
    } catch (err) {
      caught = err;
    }

    await serverPromise;
    expect(caught).toBeInstanceOf(MobileNoiseError);
    expect((caught as MobileNoiseError).code).toBe('device_revoked');
  });

  it('matches spec/vectors/hublink/noise-ik.json byte-for-byte via WebCrypto CryptoProvider + shared hublink kernel', async () => {
    const hex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
    const s = noiseVectors.hublinkSession;
    const cs = hex(s.clientStaticPriv);
    const ce = hex(s.clientEphemeralPriv);

    const init = new NoiseIKInitiatorAsync({
      crypto: webCryptoProvider,
      staticKeyPair: { privateKey: cs, publicKey: hex(s.clientStaticPub) },
      ephemeralKeyPair: { privateKey: ce, publicKey: x25519PublicFromPrivate(ce) },
      remoteStaticPubKey: hex(s.serverStaticPub),
      prologue: hex(s.prologueHex),
    });

    const msg1 = await init.writeMessage1(encodeHello(s.clientHello as Hello));
    expect(hexEncode(msg1)).toBe(s.msg1Hex);

    const r2 = await init.readMessage2(hex(s.msg2Hex));
    expect(hexEncode(r2.result.handshakeHash)).toBe(s.handshakeHashHex);

    const ciphers = derivePerLaneCiphersCore(r2.result.kInitiatorToResponder, r2.result.kResponderToInitiator, 'initiator');
    for (const sample of s.perLaneFrames) {
      const lane = sample.lane as LaneClass;
      const ad = Uint8Array.of(LANE_ID[lane]);
      if (sample.dir === 'i2r') {
        const ct = ciphers.send[lane].encryptWithAd(ad, hex(sample.plaintextHex));
        const wire = new Uint8Array(1 + ct.byteLength);
        wire[0] = LANE_ID[lane];
        wire.set(ct, 1);
        expect(hexEncode(wire)).toBe(sample.wireHex);
      } else {
        const pt = ciphers.recv[lane].decryptWithAd(ad, hex(sample.wireHex).subarray(1));
        expect(hexEncode(pt)).toBe(sample.plaintextHex);
      }
    }
    ciphers.destroy();
  });
});

describe('Browser WSS & WebRTC L0 Transport Adapters', () => {
  it('cancels pending sockets and releases the RTC lease without revoking the pairing', async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const ws = new MockWebSocket();
    const direct = connectBrowserWssTransport({ url: 'wss://hub.example.test/hublink', signal, createWebSocket: () => ws });
    const rig = await pendingMockRtc(undefined, { signal });
    rig.signalWs.open();
    rig.pc.channels.get('control')!.open();
    controller.abort();
    await expect(direct).rejects.toBe(signal.reason);
    await expect(rig.connecting).rejects.toBe(signal.reason);
    expect(ws.closedReason).toBe('aborted');
    expect(rig.signalWs.closedReason).toBe('aborted');
    expect(rig.pc.connectionState).toBe('closed');
    expect([...rig.pc.channels.values()].every((dc) => dc.readyState === 'closed')).toBe(true);
    expect(rig.revokedReason).toBeNull();
    await rig.revokedPromise;
    expect(rig.calls.filter((url) => url.endsWith('/revoke'))).toHaveLength(1);
  });

  it('WSS adapter rejects insecure ws:// URLs and handles wss:// binary frames + backpressure', async () => {
    expect(() => connectBrowserWssTransport({ url: 'ws://192.168.1.5:8443/hublink' })).toThrow(MobileTransportError);

    expect(() => connectBrowserWssTransport({ url: 'wss://user:pass@hub.example.test/hublink' })).toThrow(MobileTransportError);

    const mockWs = new MockWebSocket();
    const dial = new AbortController();
    const connectPromise = connectBrowserWssTransport({
      signal: dial.signal,
      url: 'wss://hub.example.test/hublink',
      highWaterMark: 65536,
      lowWaterMark: 16384,
      createWebSocket: () => mockWs,
    });
    mockWs.open();
    const transport = await connectPromise;
    dial.abort(); // An established transport has its own lifetime.

    expect(transport.kind).toBe('wss');
    expect(transport.lanes.control).toBe(transport.lanes.events);
    expect(transport.lanes.events).toBe(transport.lanes.bulk);

    mockWs.deliver(utf8Encode('hello-wss').buffer);
    mockWs.deliver(new ArrayBuffer(0));
    const received: string[] = [];
    transport.lanes.control.onMessage((msg) => {
      received.push(utf8Decode(msg));
      transport.lanes.events.onMessage((data) => received.push(utf8Decode(data)));
      mockWs.deliver(utf8Encode('next').buffer);
    });
    expect(received).toEqual(['hello-wss', '', 'next']);

    // Simulate backpressure
    mockWs.bufferedAmount = 100_000;
    expect(transport.lanes.control.send(utf8Encode('burst'))).toBe(false);
    transport.close('离'.repeat(120));
    expect(utf8Encode(mockWs.closedReason!).byteLength).toBeLessThanOrEqual(123);
    expect(mockWs.onmessage).toBeNull();
  });

  it('WebRTC adapter opens 3 ordered DataChannels (control/events/bulk), negotiates Cloud signaling + TURN, renews 5-min lease, and tears down on revocation', async () => {
    const renew = vi.fn<(init?: RequestInit) => Response | undefined>();
    const rig = await openMockRtc(renew, { highWaterMark: 65536, lowWaterMark: 16384 });
    const { pc, signalWs, rtc } = rig;
    expect(pc.iceServers).toEqual([{ urls: ['turns:turn.example.test:5349'], username: 'u1', credential: 'c1' }]);
    expect([...pc.channels.keys()].sort()).toEqual(['bulk', 'control', 'events']);
    for (const dc of pc.channels.values()) expect(dc.ordered).toBe(true);
    const sentOffer = JSON.parse(String(signalWs.sent.entries[0])) as { type: string; sessionId: string };
    expect(sentOffer.type).toBe('offer');
    expect(sentOffer.sessionId).toBe('sess_rtc_1');
    expect(rtc.kind).toBe('rtc');
    expect(rtc.maxMessage).toBe(131072);
    expect(rtc.leaseId).toBe('lease_1');

    // Verify independent 3-lane backpressure & drain
    const controlDc = pc.channels.get('control')!;
    let drained = false;
    rtc.lanes.control.onDrain(() => {
      drained = true;
    });
    controlDc.bufferedAmount = 70_000;
    expect(rtc.lanes.control.send(utf8Encode('cmd'))).toBe(false);
    controlDc.bufferedAmount = 0;
    controlDc.onbufferedamountlow?.({});
    expect(drained).toBe(true);

    // Verify in-place ICE restart does NOT close the L0 transport
    await Promise.all([rtc.iceRestart(), rtc.iceRestart()]);
    expect(pc.offerCalls).toEqual([{}, { iceRestart: true }]);
    expect(rig.closeReason).toBeNull();

    // Verify explicit lease renewal succeeds and increments renewedCount
    const renewed = await rtc.renewLeaseNow();
    expect(renewed?.renewedCount).toBe(1);
    expect(rtc.leaseRenewedCount).toBe(1);
    expect(rig.closeReason).toBeNull();

    // Verify Cloud revocation during lease renewal IMMEDIATELY tears down WebRTC transport!
    expect(renew.mock.calls[0]?.[0]?.credentials).toBe('include');
    renew.mockReturnValueOnce(Response.json({ error: 'device_revoked' }, { status: 403 }));
    await rtc.renewLeaseNow();
    expect(rig.revokedReason).toBe('device_revoked');
    expect(rig.closeReason).toBe('device_revoked');
    expect(pc.connectionState).toBe('closed');
  });

  it('shares one renewal with the scheduler, retries once and cancels the request on close', async () => {
    vi.useFakeTimers();
    const renew = vi
      .fn<(init?: RequestInit) => Response | Promise<Response>>()
      .mockReturnValueOnce(Response.json({ error: 'temporary' }, { status: 503 }))
      .mockImplementation(() => new Promise<Response>(() => {}));
    const { rtc, signalWs, pc } = await openMockRtc(renew);
    await vi.advanceTimersByTimeAsync(MAX_LEASE_TTL_MS * 0.6 - 1);
    await Promise.all([rtc.renewLeaseNow(), rtc.renewLeaseNow()]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(renew).toHaveBeenCalledTimes(2);
    const pending = rtc.renewLeaseNow();
    rtc.close('离'.repeat(120));
    await expect(pending).resolves.toBeNull();
    expect(renew.mock.calls[1]?.[0]?.signal?.aborted).toBe(true);
    expect(utf8Encode(signalWs.closedReason!).byteLength).toBeLessThanOrEqual(123);
    expect(pc.onconnectionstatechange).toBeNull();
  });

  it('a lease that lapsed while the phone slept ends the transport as a drop, not a revocation, and closing revokes the lease', async () => {
    const rig = await openMockRtc(
      () => new Response(JSON.stringify({ error: 'lease_expired', message: 'Session lease has expired' }), { status: 410 }),
    );
    await rig.rtc.renewLeaseNow();
    expect(rig.closeReason).toBe('lease_expired');
    expect(rig.revokedReason).toBeNull();
    expect(rig.pc.connectionState).toBe('closed');
    await rig.revokedPromise;
    expect(rig.calls.some((u) => u.endsWith('/v1/leases/lease_1/revoke'))).toBe(true);
  });

  it('losing the publisher registration drops the link without revoking the phone', async () => {
    const rig = await openMockRtc();
    rig.signalWs.signal({ type: 'revoked', reason: 'registration_revoked' });
    expect(rig.closeReason).toBe('registration_revoked');
    expect(rig.revokedReason).toBeNull();
    await rig.revokedPromise;
  });

  it('only Cloud revoking the device, its pairing or the account reads as revoked', async () => {
    for (const [status, error, revoked] of [
      [403, 'pairing_revoked', true],
      [403, 'account_disabled', true],
      [403, 'lease_revoked', false],
      [404, 'lease_not_found', false],
    ] as const) {
      const rig = await openMockRtc(() => new Response(JSON.stringify({ error }), { status }));
      await rig.rtc.renewLeaseNow();
      expect([error, rig.revokedReason]).toEqual([error, revoked ? error : null]);
      expect(rig.closeReason).not.toBeNull();
    }
  });

  it('restarts ICE once the connection stays disconnected, and ends the transport when that cannot help', async () => {
    vi.useFakeTimers();
    const open = () => openMockRtc(undefined, { iceRestartAfterMs: 10, iceRestartTimeoutMs: 20 });
    const disconnect = (pc: MockPeerConnection) => {
      pc.changeState('disconnected');
      return vi.advanceTimersByTimeAsync(10);
    };

    const back = await open();
    await disconnect(back.pc);
    const answer = Promise.withResolvers<void>();
    back.pc.setRemoteDescription = () => answer.promise;
    back.signalWs.signal({ type: 'answer', sdp: 'restart' });
    back.signalWs.signal({ type: 'ice', candidate: 'restart candidate' });
    await back.rtc.iceRestart();
    expect(back.signalWs.sentTypes()).toEqual(['offer', 'ice_restart', 'offer']);
    expect(back.pc.remoteCandidates.entries).toEqual([]);
    answer.resolve();
    await back.pc.remoteCandidates.waitFor(1);
    back.pc.changeState('connected');
    await vi.advanceTimersByTimeAsync(30);
    expect(back.closeReason).toBeNull();
    back.rtc.close();

    // The first attempt failed after the next one started.
    const recovered = await open();
    const stale = Promise.withResolvers<never>();
    vi.spyOn(recovered.pc, 'createOffer').mockReturnValueOnce(stale.promise);
    await disconnect(recovered.pc);
    recovered.pc.changeState('connected');
    await disconnect(recovered.pc);
    stale.reject(new Error('old offer'));
    await vi.advanceTimersByTimeAsync(1);
    expect(recovered.signalWs.sentTypes()).toEqual(['offer', 'ice_restart', 'ice_restart', 'offer']);
    recovered.pc.changeState('connected');
    await vi.advanceTimersByTimeAsync(30);
    expect(recovered.closeReason).toBeNull();
    recovered.rtc.close();

    // The restart does not connect in time: the transport ends, the caller connects anew.
    const stuck = await open();
    await disconnect(stuck.pc);
    expect(stuck.pc.offerCalls).toEqual([{}, { iceRestart: true }]);
    await vi.advanceTimersByTimeAsync(20);
    expect(stuck.closeReason).toBe('ice_restart_failed');

    // Without the signaling socket there is no restart: the transport ends.
    const alone = await open();
    alone.signalWs.close();
    expect(alone.closeReason).toBeNull();
    await disconnect(alone.pc);
    expect(alone.closeReason).toBe('rtc_disconnected');
    expect(alone.pc.offerCalls).toEqual([{}]);
  });

  it('buildBrowserIceServers splits STUN (without empty credentials) from authenticated TURN entries for Safari compatibility', () => {
    // STUN-only response with empty username/credential must NEVER attach username/credential fields
    expect(
      buildBrowserIceServers(undefined, {
        urls: ['stun:stun.cloudflare.com:3478'],
        username: '',
        credential: '',
      }),
    ).toEqual([{ urls: ['stun:stun.cloudflare.com:3478'] }]);

    // Mixed STUN + TURN response splits into two RTCIceServer objects
    expect(
      buildBrowserIceServers(['stun:stun.cloudflare.com:3478'], {
        urls: [
          'stun:stun.cloudflare.com:3478',
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
        ],
        username: 'u1',
        credential: 'c1',
      }),
    ).toEqual([
      { urls: ['stun:stun.cloudflare.com:3478'] },
      {
        urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
        username: 'u1',
        credential: 'c1',
      },
    ]);

    // Unauthenticated TURN URIs are omitted rather than crashing Safari RTCPeerConnection
    expect(
      buildBrowserIceServers(undefined, {
        urls: ['stun:stun.cloudflare.com:3478', 'turn:broken.example.test:3478'],
        username: '',
        credential: '',
      }),
    ).toEqual([{ urls: ['stun:stun.cloudflare.com:3478'] }]);
  });

  it('buffers local ICE until offer is sent and buffers remote ICE until setRemoteDescription(answer) resolves, with failure diagnostics', async () => {
    const { pc, signalWs: mockWs, connecting: connectPromise } = await pendingMockRtc();
    const installed = Promise.withResolvers<void>();
    pc.setLocalDescription = async () => {
      // Simulate browser firing onicecandidate BEFORE setLocalDescription resolves & offer is sent!
      pc.onicecandidate?.({
        candidate: {
          candidate: 'candidate:1 1 udp 2122252543 192.0.2.1 50000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      });
      pc.onicecandidate?.({
        candidate: {
          candidate: 'candidate:2 1 udp 16777215 198.51.100.2 50001 typ relay raddr 0.0.0.0 rport 0',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      });
    };
    pc.setRemoteDescription = (desc) => {
      pc.remoteDesc = desc;
      return installed.promise;
    };
    mockWs.open();
    mockWs.signal({ type: 'welcome' });
    await mockWs.sent.waitFor(3);
    expect(mockWs.sentTypes()).toEqual(['offer', 'ice', 'ice']);
    const before = { candidate: 'candidate:10 1 udp 2122252543 203.0.113.5 60000 typ srflx', sdpMid: '0', sdpMLineIndex: 0 };
    const during = { candidate: 'candidate:11 1 udp 16777215 203.0.113.6 60001 typ relay', sdpMid: '0', sdpMLineIndex: 0 };
    const answer = { type: 'answer', sdp: 'v=0\r\ns=answer\r\n' };
    mockWs.signal({ type: 'ice', ...before });
    mockWs.signal(answer);
    mockWs.signal({ type: 'answer', sdp: 'duplicate' });
    mockWs.signal({ type: 'ice', ...during });
    expect(pc.remoteDesc).toEqual(answer);
    expect(pc.remoteCandidates.entries).toHaveLength(0);
    installed.resolve();
    await pc.remoteCandidates.waitFor(2);
    expect(pc.remoteCandidates.entries).toEqual([before, during]);

    pc.iceConnectionState = 'failed';
    pc.changeState('failed');
    await expect(connectPromise).rejects.toThrow(
      /rtc_connection_failed \(ice=failed, ans=yes, turn=yes, local=1h\/0s\/1r, remote=0h\/1s\/1r\)/,
    );
  });
});
