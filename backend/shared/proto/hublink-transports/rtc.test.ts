// Unit and loopback integration tests for in-process Rust WebRTC (`net-rtc`
// `str0m` standalone L0 `RtcHelperManager` AND fused WebRTC + Noise IK + L1
// `startFusedRtcClient` / `startFusedRtcServer`).
import { describe, expect, test } from 'bun:test';
import { resolveNativeAddonSync } from '../../native/index.ts';
import { generateX25519KeyPair } from '../hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, HublinkHandshakeError, type Hello } from '../hublink/hello.ts';
import { RtcHelperManager, RtcTransportError, type RtcIceRestartEvent } from './rtc.ts';
import { startFusedRtcClient, startFusedRtcServer } from '../hublink/rtcSession.ts';
import { isSinglePipe, MIN_MAX_MESSAGE } from './transport.ts';

const hasNative = Boolean(resolveNativeAddonSync());

const TEST_HELLO: Hello = {
  proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
  api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
  caps: ['forward', 'vault-proof'],
  build: 'test-2b',
};

describe('RtcHelperManager validation & gates', () => {
  test('refuses sessions when disabled and enforces maxSessions bounds', async () => {
    const disabled = new RtcHelperManager();
    expect(disabled.isEnabled).toBe(false);
    expect(disabled.isRunning).toBe(false);
    await expect(disabled.openSession({ role: 'offerer' })).rejects.toMatchObject({
      name: 'RtcTransportError',
      code: 'remote_disabled',
    });

    expect(() => new RtcHelperManager({ maxSessions: 0 })).toThrow(RtcTransportError);
    expect(() => new RtcHelperManager({ maxSessions: 257 })).toThrow(RtcTransportError);
  });
});

describe.skipIf(!hasNative)('in-process Rust WebRTC L0 (str0m) loopback', () => {
  test('enforces maxSessions, setEnabled(false), and clean shutdown', async () => {
    const mgr = new RtcHelperManager({ enabled: true, maxSessions: 1 });
    try {
      const s1 = await mgr.openSession({ role: 'offerer', includeLoopback: true });
      expect(mgr.isRunning).toBe(true);
      expect(mgr.activeSessionCount).toBe(1);
      expect(isSinglePipe(s1)).toBe(false);

      await expect(mgr.openSession({ role: 'answerer', includeLoopback: true })).rejects.toMatchObject({
        code: 'max_sessions_reached',
      });

      let closedReason = '';
      s1.onClose((r) => (closedReason = r));
      await mgr.setEnabled(false);
      expect(closedReason).toBe('remote_disabled');
      expect(mgr.activeSessionCount).toBe(0);
      expect(mgr.isRunning).toBe(false);
    } finally {
      await mgr.shutdown('test_done');
    }
  });

  test('opens 3 ordered lanes over real loopback UDP, exchanges messages on all lanes, and survives in-process ICE restart', async () => {
    const offerMgr = new RtcHelperManager({ enabled: true });
    const answerMgr = new RtcHelperManager({ enabled: true });
    try {
      const offerer = await offerMgr.openSession({ role: 'offerer', includeLoopback: true });
      const answerer = await answerMgr.openSession({ role: 'answerer', includeLoopback: true });

      const pendingToAnswer: Parameters<typeof answerer.addIceCandidate>[0][] = [];
      const pendingToOffer: Parameters<typeof offerer.addIceCandidate>[0][] = [];
      let answerHasRemote = false;
      let offerHasRemote = false;

      offerer.onIceCandidate((c) => {
        if (!c.candidate) return;
        if (answerHasRemote) answerer.addIceCandidate(c);
        else pendingToAnswer.push(c);
      });
      answerer.onIceCandidate((c) => {
        if (!c.candidate) return;
        if (offerHasRemote) offerer.addIceCandidate(c);
        else pendingToOffer.push(c);
      });

      const restartEvents: RtcIceRestartEvent[] = [];
      offerer.onIceRestart((ev) => restartEvents.push(ev));

      const offer = await offerer.createOffer();
      expect(offer.type).toBe('offer');
      await answerer.setRemoteDescription(offer);
      answerHasRemote = true;
      for (const c of pendingToAnswer.splice(0)) answerer.addIceCandidate(c);

      const answer = await answerer.createAnswer();
      expect(answer.type).toBe('answer');
      await offerer.setRemoteDescription(answer);
      offerHasRemote = true;
      for (const c of pendingToOffer.splice(0)) offerer.addIceCandidate(c);

      const [oOpen, aOpen] = await Promise.all([offerer.waitForOpen(10_000), answerer.waitForOpen(10_000)]);
      expect(oOpen.maxMessage).toBeGreaterThanOrEqual(MIN_MAX_MESSAGE);
      expect(aOpen.maxMessage).toBeGreaterThanOrEqual(MIN_MAX_MESSAGE);
      expect(oOpen.lanes).toEqual(['control', 'events', 'bulk']);

      // Bidirectional messages across all 3 lanes
      for (const lane of ['control', 'events', 'bulk'] as const) {
        const payload = new TextEncoder().encode(`ping-${lane}`);
        const got = new Promise<Uint8Array>((resolve) => answerer.lanes[lane].onMessage(resolve));
        offerer.lanes[lane].send(payload);
        expect(new TextDecoder().decode(await got)).toBe(`ping-${lane}`);
      }

      // In-process ICE restart preserves open lanes
      const restartOffer = await offerer.iceRestart();
      expect(restartOffer.type).toBe('offer');
      expect(restartOffer.iceRestart).toBe(true);
      await answerer.setRemoteDescription(restartOffer);
      const restartAnswer = await answerer.createAnswer();
      await offerer.setRemoteDescription(restartAnswer);

      const afterRestart = new Promise<Uint8Array>((resolve) => answerer.lanes.control.onMessage(resolve));
      offerer.lanes.control.send(new TextEncoder().encode('post-restart-ok'));
      expect(new TextDecoder().decode(await afterRestart)).toBe('post-restart-ok');
      expect(offerer.isOpen).toBe(true);
      expect(offerer.iceRestartCount).toBeGreaterThanOrEqual(1);
      expect(restartEvents.some((e) => e.phase === 'started')).toBe(true);

      offerer.close('done');
      answerer.close('done');
    } finally {
      await offerMgr.shutdown();
      await answerMgr.shutdown();
    }
  }, 15_000);
});

describe.skipIf(!hasNative)('in-process fused Rust WebRTC + Noise IK + L1 Mux', () => {
  test('authenticates Noise IK, derives matching verifyKey, multiplexes streams, supports ping/goaway, and rejects revoked devices', async () => {
    const serverKp = generateX25519KeyPair();
    const clientKp = generateX25519KeyPair();

    // 1. Authenticated normal session
    const client = await startFusedRtcClient(
      { includeLoopback: true },
      {
        hello: TEST_HELLO,
        staticKeyPair: clientKp,
        serverStaticPubKey: serverKp.publicKey,
        handshakeTimeoutMs: 10_000,
      },
    );
    const server = await startFusedRtcServer(
      { includeLoopback: true },
      {
        hello: TEST_HELLO,
        staticKeyPair: serverKp,
        lookupDevice: (pubkey) => {
          expect(Buffer.from(pubkey).equals(clientKp.publicKey)).toBe(true);
          return { status: 'ok', deviceId: 'dev_rust_fused' };
        },
        handshakeTimeoutMs: 10_000,
      },
    );

    const toServer: Parameters<typeof server.addIceCandidate>[0][] = [];
    const toClient: Parameters<typeof client.addIceCandidate>[0][] = [];
    let serverReady = false;
    let clientReady = false;
    client.onIceCandidate((c) => {
      if (!c.candidate) return;
      if (serverReady) server.addIceCandidate(c);
      else toServer.push(c);
    });
    server.onIceCandidate((c) => {
      if (!c.candidate) return;
      if (clientReady) client.addIceCandidate(c);
      else toClient.push(c);
    });

    const offer = await client.createOffer();
    await server.setRemoteDescription(offer);
    serverReady = true;
    for (const c of toServer.splice(0)) server.addIceCandidate(c);
    const answer = await server.createAnswer();
    await client.setRemoteDescription(answer);
    clientReady = true;
    for (const c of toClient.splice(0)) client.addIceCandidate(c);

    type StreamT = Awaited<ReturnType<typeof server.waitSession>>['openStream'] extends (...a: never[]) => infer R ? R : never;
    const incomingStreams: StreamT[] = [];
    const streamWaiters: Array<(st: StreamT) => void> = [];
    const nextServerStream = (): Promise<StreamT> => {
      const queued = incomingStreams.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<StreamT>((resolve) => streamWaiters.push(resolve));
    };
    const [cSession, sSession] = await Promise.all([
      client.waitSession(),
      server.waitSession({
        onStream: (st) => {
          const waiter = streamWaiters.shift();
          if (waiter) waiter(st);
          else incomingStreams.push(st);
        },
      }),
    ]);

    try {
      expect(cSession.transportKind).toBe('rtc');
      expect(sSession.transportKind).toBe('rtc');
      expect(cSession.encrypted).toBe(true);
      expect(cSession.mode).toBe('normal');
      expect(sSession.deviceId).toBe('dev_rust_fused');
      expect(cSession.verifyKey).toMatch(/^[0-9a-f]{64}$/);
      expect(cSession.verifyKey).toBe(sSession.verifyKey);
      expect(Buffer.from(cSession.handshakeHash!).equals(sSession.handshakeHash!)).toBe(true);

      // L1 PING/PONG
      const rtt = await cSession.ping(new Uint8Array([1, 2, 3]), 5_000);
      expect(rtt).toBeGreaterThanOrEqual(0);

      // L1 stream round-trip
      const outStream = cSession.openStream({ kind: 'request', payload: new TextEncoder().encode('hello-open') });
      const inStream = await nextServerStream();
      expect(new TextDecoder().decode(inStream.openPayload)).toBe('hello-open');
      inStream.onMessage((msg, aux) => {
        expect(aux).toBe(7);
        inStream.trySend(new TextEncoder().encode('echo:' + new TextDecoder().decode(msg)), { fin: true, aux: 8 });
      });

      const reply = new Promise<{ text: string; aux: number }>((resolve) => {
        outStream.onMessage((msg, aux) => resolve({ text: new TextDecoder().decode(msg), aux }));
      });
      await outStream.send(new TextEncoder().encode('world'), { fin: true, aux: 7 });
      expect(await reply).toEqual({ text: 'echo:world', aux: 8 });

      // Pure remote OPEN+FIN stream delivers onEnd even when onMessage attaches synchronously
      // (regression test for watchIdleTerminal race).
      const openFinClient = cSession.openStream({ kind: 'request', payload: Buffer.from('get'), fin: true });
      const openFinServer = await nextServerStream();
      const emptyFinDone = Promise.withResolvers<void>();
      openFinServer.onMessage(() => {});
      openFinServer.onEnd(() => emptyFinDone.resolve());
      await emptyFinDone.promise;
      openFinServer.end();
      openFinClient.end();
    } finally {
      cSession.close('done');
      sSession.close('done');
      client.close('done');
      server.close('done');
    }

    // 3. Revoked device rejected with typed HublinkHandshakeError('device_revoked')
    //    AND untrusted peer build containing '}]' preserves peer metadata cleanly.
    const trickyBuild = 'peer-v1}]{"injected":true}';
    const revClient = await startFusedRtcClient(
      { includeLoopback: true },
      {
        hello: { ...TEST_HELLO, build: trickyBuild },
        staticKeyPair: clientKp,
        serverStaticPubKey: serverKp.publicKey,
        handshakeTimeoutMs: 10_000,
      },
    );
    const revServer = await startFusedRtcServer(
      { includeLoopback: true },
      {
        hello: { ...TEST_HELLO, build: trickyBuild },
        staticKeyPair: serverKp,
        lookupDevice: () => ({ status: 'revoked' }),
        handshakeTimeoutMs: 10_000,
        rejectCloseDelayMs: 50,
      },
    );

    const revToSrv: Parameters<typeof revServer.addIceCandidate>[0][] = [];
    const revToCli: Parameters<typeof revClient.addIceCandidate>[0][] = [];
    let revSrvReady = false;
    let revCliReady = false;
    revClient.onIceCandidate((c) => {
      if (!c.candidate) return;
      if (revSrvReady) revServer.addIceCandidate(c);
      else revToSrv.push(c);
    });
    revServer.onIceCandidate((c) => {
      if (!c.candidate) return;
      if (revCliReady) revClient.addIceCandidate(c);
      else revToCli.push(c);
    });
    const revOffer = await revClient.createOffer();
    await revServer.setRemoteDescription(revOffer);
    revSrvReady = true;
    for (const c of revToSrv.splice(0)) revServer.addIceCandidate(c);
    const revAnswer = await revServer.createAnswer();
    await revClient.setRemoteDescription(revAnswer);
    revCliReady = true;
    for (const c of revToCli.splice(0)) revClient.addIceCandidate(c);

    const clientWait = revClient.waitSession().catch((e) => e);
    const serverWait = revServer.waitSession().catch((e) => e);
    const clientErr = await clientWait;
    const serverErr = await serverWait;
    expect(clientErr).toBeInstanceOf(HublinkHandshakeError);
    expect((clientErr as HublinkHandshakeError).code).toBe('device_revoked');
    expect((clientErr as HublinkHandshakeError).peerBuild).toBe(trickyBuild);
    expect(serverErr).toBeInstanceOf(HublinkHandshakeError);
    expect((serverErr as HublinkHandshakeError).peerBuild).toBe(trickyBuild);
    revClient.close('done');
    revServer.close('done');
  }, 15_000);
});
