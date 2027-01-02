import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { loadNativeAddonSync, resolveNativeAddonSync } from '../../native/index';
import { generateX25519KeyPair } from './crypto';
import { ENCRYPTED_OVERHEAD, FrameType, MAX_WIRE_FRAME, fragmentMessage } from './frame';
import { byteStreamTransport, encodeLengthPrefixed } from './framing';
import { HUBLINK_PROLOGUE, HublinkHandshakeError, encodeHelloReply, type Hello } from './hello';
import { createMemoryTransportPair } from './memory';
import { NativeHublinkMuxAdapter } from './nativeSession';
import { NoiseIKResponder, derivePerLaneCiphers } from './noise';
import { acceptServerSession, openClientSession } from './session';
import { connectSocket, listenSocket } from './socket';
import { stdioTransport } from './stdio';
import { MIN_MAX_MESSAGE, firstControl, type Lane, type Transport } from './transport';
import { deriveSessionVerifyKey } from './verify';

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

const baseHello = (overrides: Partial<Hello> = {}): Hello => ({
  proto: { min: 1, max: 2 },
  api: { min: 1, max: 3 },
  caps: ['forward.stream', 'vault.proof'],
  build: '1.0.0-test',
  ...overrides,
});

describe('L2 Session: Noise IK + Hello + Full Stack on memory', () => {
  test('full stack over 3-lane memory transport decrypts out-of-order across all 3 lanes and derives matching vault verifyKey', async () => {
    const clientKeys = generateX25519KeyPair();
    const serverKeys = generateX25519KeyPair();
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });

    const serverStreams = new Map<string, Uint8Array[]>();
    const clientReceived: Array<[string, string]> = [];

    const clientP = openClientSession(client, {
      hello: baseHello({ proto: { min: 1, max: 3 }, api: { min: 2, max: 4 }, caps: ['a', 'forward.stream', 'b'], build: 'desktop-1' }),
      staticKeyPair: clientKeys,
      serverStaticPubKey: serverKeys.publicKey,
    });
    const serverP = acceptServerSession(server, {
      hello: baseHello({ proto: { min: 1, max: 2 }, api: { min: 1, max: 3 }, caps: ['forward.stream', 'a', 'c'], build: 'hub-1' }),
      staticKeyPair: serverKeys,
      lookupDevice: (pub) => {
        if (toHex(pub) === toHex(clientKeys.publicKey)) return { status: 'ok', deviceId: 'dev-1' };
        return { status: 'unknown' };
      },
      mux: {
        onStream(st) {
          const list: Uint8Array[] = [];
          serverStreams.set(`${st.kind}:${st.id}`, list);
          st.onMessage((m) => {
            list.push(m);
            // Echo back on the stream's responder lane (`control`, `events`, or `bulk`)
            void st.send(Buffer.concat([Buffer.from(`echo:${st.kind}:`), m]), { fin: true });
          });
        },
      },
    });

    // Step handshake manually
    link.flushLane('client', 'control');
    await Promise.resolve();
    await Promise.resolve();
    link.flushLane('server', 'control');

    const [cSess, sSess] = await Promise.all([clientP, serverP]);

    // Negotiated highest common proto=2, api=3, common caps
    expect(cSess.encrypted).toBe(true);
    expect(sSess.encrypted).toBe(true);
    expect(cSess.proto).toBe(2);
    expect(sSess.proto).toBe(2);
    expect(cSess.api).toBe(3);
    expect(sSess.api).toBe(3);
    expect(cSess.caps).toEqual(['forward.stream', 'a']);
    expect(sSess.caps).toEqual(['forward.stream', 'a']);
    expect(cSess.peerBuild).toBe('hub-1');
    expect(sSess.peerBuild).toBe('desktop-1');
    expect(sSess.deviceId).toBe('dev-1');
    expect(toHex(sSess.peerStaticPubKey!)).toBe(toHex(clientKeys.publicKey));
    expect(toHex(cSess.peerStaticPubKey!)).toBe(toHex(serverKeys.publicKey));

    // Both ends agree on handshakeHash and derived session vault verifyKey (PLAN.md §6.8)
    expect(cSess.handshakeHash!.byteLength).toBe(32);
    expect(toHex(cSess.handshakeHash!)).toBe(toHex(sSess.handshakeHash!));
    expect(cSess.verifyKey).toBe(sSess.verifyKey);
    expect(cSess.verifyKey).toBe(deriveSessionVerifyKey(cSess.handshakeHash!));
    expect(cSess.verifyKey).toMatch(/^[0-9a-f]{64}$/);
    // Proof signed with client verifyKey verifies under server verifyKey
    const proof = createHmac('sha256', cSess.verifyKey!).update('vault-proof\nnonce\nsession').digest();
    const check = createHmac('sha256', sSess.verifyKey!).update('vault-proof\nnonce\nsession').digest();
    expect(proof.equals(check)).toBe(true);

    // Open 3 streams hitting ALL 3 lanes:
    //   - req (control -> control)
    //   - chan (control -> events)
    //   - fwd (bulk -> bulk)
    const req = cSess.openStream({ kind: 'request' });
    const chan = cSess.openStream({ kind: 'channel' });
    const fwd = cSess.openStream({ kind: 'forward' });
    req.onMessage((m) => clientReceived.push(['control', Buffer.from(m).toString()]));
    chan.onMessage((m) => clientReceived.push(['events', Buffer.from(m).toString()]));
    fwd.onMessage((m) => clientReceived.push(['bulk', Buffer.from(m).toString()]));

    void req.send(Buffer.from('R1'), { fin: true });
    void chan.send(Buffer.from('C1'), { fin: true });
    void fwd.send(Buffer.from('F1'), { fin: true });

    // Deliver client -> server OUT OF ORDER: bulk first, then control!
    link.flushLane('client', 'bulk');
    link.flushLane('client', 'control');

    // Now server has queued responses on ALL 3 lanes: bulk, events, control!
    // Deliver server -> client OUT OF ORDER: bulk -> events -> control!
    link.flushLane('server', 'bulk');
    link.flushLane('server', 'events');
    link.flushLane('server', 'control');

    expect(clientReceived).toEqual([
      ['bulk', 'echo:forward:F1'],
      ['events', 'echo:channel:C1'],
      ['control', 'echo:request:R1'],
    ]);

    // Every single encrypted wire message stayed <= 65535 bytes
    expect(link.sent.every((r) => r.bytes <= MAX_WIRE_FRAME)).toBe(true);

    cSess.close();
    sSess.close();
  });

  test('rejects proto_mismatch and api_mismatch with peer ranges', async () => {
    const clientKeys = generateX25519KeyPair();
    const serverKeys = generateX25519KeyPair();

    // 1. proto_mismatch
    {
      const { client, server } = createMemoryTransportPair();
      const cp = openClientSession(client, {
        hello: baseHello({ proto: { min: 1, max: 1 } }),
        staticKeyPair: clientKeys,
        serverStaticPubKey: serverKeys.publicKey,
      });
      const sp = acceptServerSession(server, {
        hello: baseHello({ proto: { min: 2, max: 3 }, build: 'hub-v2' }),
        staticKeyPair: serverKeys,
        lookupDevice: () => ({ status: 'ok', deviceId: 'd1' }),
      });

      const [ce, se] = await Promise.all([cp.catch((e) => e), sp.catch((e) => e)]);
      expect(ce).toBeInstanceOf(HublinkHandshakeError);
      expect(ce.code).toBe('proto_mismatch');
      expect(ce.peerProto).toEqual({ min: 2, max: 3 });
      expect(ce.peerBuild).toBe('hub-v2');
      expect(se).toBeInstanceOf(HublinkHandshakeError);
      expect(se.code).toBe('proto_mismatch');
    }

    // 2. api_mismatch
    {
      const { client, server } = createMemoryTransportPair();
      const cp = openClientSession(client, {
        hello: baseHello({ proto: { min: 1, max: 1 }, api: { min: 1, max: 2 } }),
        staticKeyPair: clientKeys,
        serverStaticPubKey: serverKeys.publicKey,
      });
      const sp = acceptServerSession(server, {
        hello: baseHello({ proto: { min: 1, max: 1 }, api: { min: 3, max: 4 } }),
        staticKeyPair: serverKeys,
        lookupDevice: () => ({ status: 'ok', deviceId: 'd1' }),
      });

      const [ce, se] = await Promise.all([cp.catch((e) => e), sp.catch((e) => e)]);
      expect(ce).toBeInstanceOf(HublinkHandshakeError);
      expect(ce.code).toBe('api_mismatch');
      expect(ce.peerApi).toEqual({ min: 3, max: 4 });
      expect(se).toBeInstanceOf(HublinkHandshakeError);
      expect(se.code).toBe('api_mismatch');
    }
  });

  test('rejects device_unknown and device_revoked, and supports P6 pairing-request hook', async () => {
    const clientKeys = generateX25519KeyPair();
    const serverKeys = generateX25519KeyPair();

    // device_unknown
    {
      const { client, server } = createMemoryTransportPair();
      const cp = openClientSession(client, {
        hello: baseHello(),
        staticKeyPair: clientKeys,
        serverStaticPubKey: serverKeys.publicKey,
      });
      const sp = acceptServerSession(server, {
        hello: baseHello(),
        staticKeyPair: serverKeys,
        lookupDevice: () => ({ status: 'unknown' }),
      });
      const [ce, se] = await Promise.all([cp.catch((e) => e), sp.catch((e) => e)]);
      expect(ce.code).toBe('device_unknown');
      expect(se.code).toBe('device_unknown');
    }

    // device_revoked
    {
      const { client, server } = createMemoryTransportPair();
      const cp = openClientSession(client, {
        hello: baseHello(),
        staticKeyPair: clientKeys,
        serverStaticPubKey: serverKeys.publicKey,
      });
      const sp = acceptServerSession(server, {
        hello: baseHello(),
        staticKeyPair: serverKeys,
        lookupDevice: () => ({ status: 'revoked' }),
      });
      const [ce, se] = await Promise.all([cp.catch((e) => e), sp.catch((e) => e)]);
      expect(ce.code).toBe('device_revoked');
      expect(se.code).toBe('device_revoked');
    }

    // P6 hook: unknown device with allowPairing=true enters mode='pairing'
    {
      const { client, server } = createMemoryTransportPair();
      const cp = openClientSession(client, {
        hello: baseHello(),
        staticKeyPair: clientKeys,
        serverStaticPubKey: serverKeys.publicKey,
      });
      const sp = acceptServerSession(server, {
        hello: baseHello(),
        staticKeyPair: serverKeys,
        lookupDevice: () => ({ status: 'unknown', allowPairing: true }),
      });
      const [cSess, sSess] = await Promise.all([cp, sp]);
      expect(cSess.mode).toBe('pairing');
      expect(sSess.mode).toBe('pairing');
      expect(sSess.deviceId).toBeUndefined();
      expect(toHex(sSess.peerStaticPubKey!)).toBe(toHex(clientKeys.publicKey));
      cSess.close();
      sSess.close();
    }
  });

  test('detects tampered encrypted frames and closes the session', async () => {
    const clientKeys = generateX25519KeyPair();
    const serverKeys = generateX25519KeyPair();
    const { client, server, link } = createMemoryTransportPair();

    const serverClosed = Promise.withResolvers<string>();
    const [cSess, sSess] = await Promise.all([
      openClientSession(client, {
        hello: baseHello(),
        staticKeyPair: clientKeys,
        serverStaticPubKey: serverKeys.publicKey,
      }),
      acceptServerSession(server, {
        hello: baseHello(),
        staticKeyPair: serverKeys,
        lookupDevice: () => ({ status: 'ok', deviceId: 'd1' }),
        mux: { onClose: (r) => serverClosed.resolve(r) },
      }),
    ]);

    // Flip a bit on the next client -> server encrypted frame
    link.intercept((from, _lane, msg) => {
      if (from === 'client') {
        const bad = msg.slice();
        bad[bad.length - 1] = bad[bad.length - 1]! ^ 0x01;
        return bad;
      }
      return msg;
    });

    const st = cSess.openStream({ kind: 'request' });
    void st.send(Buffer.from('tamper-me')).catch(() => {});
    expect(await serverClosed.promise).toContain('AEAD decryption failed');
    expect(sSess.mux.closed).toBe(true);
    cSess.close();
  });

  test('preserves encrypted fragmented frames pipelined with Noise msg2', async () => {
    const clientKeys = generateX25519KeyPair();
    const serverKeys = generateX25519KeyPair();
    const serverEphemeral = generateX25519KeyPair();
    const payload = Buffer.alloc(3 * (MAX_WIRE_FRAME - ENCRYPTED_OVERHEAD), 0x55);

    const fromServer = new PassThrough();
    const toServer = new PassThrough();
    const transport = byteStreamTransport(fromServer, toServer, { kind: 'socket' });

    const responder = new NoiseIKResponder({
      staticKeyPair: serverKeys,
      prologue: HUBLINK_PROLOGUE,
      ephemeralKeyPair: serverEphemeral,
    });
    const serverPeer = byteStreamTransport(toServer, fromServer, { kind: 'socket' });
    serverPeer.lanes.control.onMessage((msg1) => {
      responder.readMessage1(msg1);
      const accept = encodeHelloReply({ ok: true, proto: 1, api: 2, caps: [], build: 'hub-1', mode: 'normal' });
      const { message: msg2, result } = responder.writeMessage2(accept);
      const ciphers = derivePerLaneCiphers(result.kInitiatorToResponder, result.kResponderToInitiator, 'responder');
      const fragments = fragmentMessage(FrameType.SESSION_MSG, 0, 0, payload, MAX_WIRE_FRAME - ENCRYPTED_OVERHEAD - 12);
      const laneAd = Uint8Array.of(0);
      const wire = Buffer.concat([
        encodeLengthPrefixed(msg2),
        ...fragments.map((f) => encodeLengthPrefixed(Buffer.concat([laneAd, ciphers.send.control.encryptWithAd(laneAd, f)]))),
      ]);
      fromServer.write(wire);
    });

    const received: Uint8Array[] = [];
    const gotMessage = Promise.withResolvers<Uint8Array>();
    const session = await openClientSession(transport, {
      hello: baseHello(),
      staticKeyPair: clientKeys,
      serverStaticPubKey: serverKeys.publicKey,
      mux: {
        onSessionMessage: (m) => {
          received.push(m);
          gotMessage.resolve(m);
        },
      },
    });
    await gotMessage.promise;
    session.close();
    serverPeer.close();
    expect(received).toHaveLength(1);
    expect(payload.equals(received[0]!)).toBe(true);
  });

  test('malformed Noise reply, failed device lookup, and drop close receive paths and preserve errors', async () => {
    const fromHub = new PassThrough();
    const io = byteStreamTransport(fromHub, new PassThrough(), { kind: 'socket' });
    const serverKeys = generateX25519KeyPair();
    const opening = openClientSession(io, {
      hello: baseHello(),
      staticKeyPair: generateX25519KeyPair(),
      serverStaticPubKey: serverKeys.publicKey,
    });
    fromHub.write(encodeLengthPrefixed(Buffer.from('{')));
    await expect(opening).rejects.toMatchObject({ code: 'handshake_failed' });
    expect(fromHub.listenerCount('data')).toBe(0);

    // Failed lookupDevice preserves original error on server and closes client
    {
      const { client, server } = createMemoryTransportPair();
      const keys = generateX25519KeyPair();
      const answers = await Promise.allSettled([
        acceptServerSession(server, {
          hello: baseHello(),
          staticKeyPair: keys,
          lookupDevice: () => {
            throw new Error('lookup unavailable');
          },
        }),
        openClientSession(client, { hello: baseHello(), staticKeyPair: generateX25519KeyPair(), serverStaticPubKey: keys.publicKey }),
      ]);
      expect(answers).toMatchObject([
        { status: 'rejected', reason: { message: 'lookup unavailable' } },
        { status: 'rejected', reason: { code: 'handshake_failed' } },
      ]);
    }

    // Drop closes silently with reason and preserves peer metadata
    {
      const { client, server } = createMemoryTransportPair();
      const keys = generateX25519KeyPair();
      const answers = await Promise.allSettled([
        acceptServerSession(server, {
          hello: baseHello(),
          staticKeyPair: keys,
          lookupDevice: () => ({ status: 'drop', reason: 'max_sessions' }),
        }),
        openClientSession(client, {
          hello: baseHello({ build: 'peer-drop' }),
          staticKeyPair: generateX25519KeyPair(),
          serverStaticPubKey: keys.publicKey,
        }),
      ]);
      expect(answers).toMatchObject([
        { status: 'rejected', reason: { code: 'handshake_failed', peerBuild: 'peer-drop' } },
        { status: 'rejected', reason: { code: 'handshake_failed' } },
      ]);
    }
  });

  test('rejects stdio transports', async () => {
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    const clientStdio = stdioTransport(s2c, c2s);
    const serverStdio = stdioTransport(c2s, s2c);
    await expect(
      openClientSession(clientStdio, {
        hello: baseHello(),
        staticKeyPair: generateX25519KeyPair(),
        serverStaticPubKey: generateX25519KeyPair().publicKey,
      }),
    ).rejects.toMatchObject({ code: 'handshake_failed' });
    await expect(
      acceptServerSession(serverStdio, {
        hello: baseHello(),
        staticKeyPair: generateX25519KeyPair(),
        lookupDevice: () => ({ status: 'ok', deviceId: 'd1' }),
      }),
    ).rejects.toMatchObject({ code: 'handshake_failed' });
  });

  test('rejects encrypted server accept reply with out-of-range proto or api', async () => {
    const clientKeys = generateX25519KeyPair();
    const serverKeys = generateX25519KeyPair();

    for (const [badReply, expectedCode] of [
      [
        {
          ok: true as const,
          proto: 99,
          api: 2,
          caps: [],
          build: 'hub-bad',
          peer: { proto: { min: 99, max: 99 }, api: { min: 2, max: 2 } },
        },
        'proto_mismatch',
      ],
      [
        {
          ok: true as const,
          proto: 1,
          api: 99,
          caps: [],
          build: 'hub-bad',
          peer: { proto: { min: 1, max: 1 }, api: { min: 99, max: 99 } },
        },
        'api_mismatch',
      ],
    ] as const) {
      const { client, server } = createMemoryTransportPair();
      const responder = new NoiseIKResponder({ staticKeyPair: serverKeys, prologue: HUBLINK_PROLOGUE });
      server.lanes.control.onMessage((msg1) => {
        responder.readMessage1(msg1);
        const { message: msg2 } = responder.writeMessage2(encodeHelloReply(badReply));
        server.lanes.control.send(msg2);
      });
      await expect(
        openClientSession(client, {
          hello: baseHello(),
          staticKeyPair: clientKeys,
          serverStaticPubKey: serverKeys.publicKey,
        }),
      ).rejects.toMatchObject({ code: expectedCode, peerBuild: 'hub-bad' });
    }
  });

  test.skipIf(process.platform === 'win32')('full Noise IK + L1 session over single-pipe Unix socket transport', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hl-sess-'));
    const sockPath = join(dir, 'h.sock');
    const clientKeys = generateX25519KeyPair();
    const serverKeys = generateX25519KeyPair();

    try {
      let serverSessP!: Promise<Awaited<ReturnType<typeof acceptServerSession>>>;
      const srv = await listenSocket(
        sockPath,
        (t) => {
          serverSessP = acceptServerSession(t, {
            hello: baseHello(),
            staticKeyPair: serverKeys,
            lookupDevice: (pub) =>
              toHex(pub) === toHex(clientKeys.publicKey) ? { status: 'ok', deviceId: 'sock-dev' } : { status: 'unknown' },
            mux: {
              onStream(st) {
                st.onMessage((m) => void st.send(m, { fin: true }));
              },
            },
          });
        },
        { detectRelay: true },
      );

      try {
        const clientT = await connectSocket(sockPath, { relayed: true });
        const cSess = await openClientSession(clientT, {
          hello: baseHello(),
          staticKeyPair: clientKeys,
          serverStaticPubKey: serverKeys.publicKey,
        });
        const sSess = await serverSessP;
        expect(cSess.encrypted).toBe(true);
        expect(cSess.mux.singlePipe).toBe(true);
        expect(cSess.verifyKey).toBe(sSess.verifyKey);

        // Large 150 KiB payload fragmented + encrypted across single-pipe Unix socket!
        const big = Uint8Array.from({ length: 150_000 }, (_, i) => (i * 19 + 5) & 0xff);
        const st = cSess.openStream({ kind: 'upload' });
        const got = new Promise<Uint8Array>((r) => st.onMessage((m) => r(m)));
        await st.send(big, { fin: true });
        expect(Buffer.from(await got).equals(big)).toBe(true);

        const rtt = await cSess.ping();
        expect(rtt).toBeGreaterThanOrEqual(0);
        cSess.close();
        sSess.close();
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!resolveNativeAddonSync())('Wave 4D: Native Rust HublinkSession bridges (Mode A & Mode B)', () => {
  test.skipIf(process.platform === 'win32')(
    'client.sock uses NativeHublinkByteStreamBridge (relayed) and NativeHublinkMessageBridge (after peekFirstMessage), exposing takeNativeSpliceHandle',
    async () => {
      loadNativeAddonSync();
      const dir = mkdtempSync(join(tmpdir(), 'hl-native-sock-'));
      const sockPath = join(dir, 'h.sock');
      const clientKeys = generateX25519KeyPair();
      const serverKeys = generateX25519KeyPair();

      try {
        let serverSessP!: Promise<Awaited<ReturnType<typeof acceptServerSession>>>;
        let lastRelayed = false;
        const srv = await listenSocket(
          sockPath,
          (t, info) => {
            lastRelayed = info.relayed;
            if (!info.relayed) {
              // Simulate direct client.sock peekFirstMessage() wrapping via firstControl(peek: true)
              serverSessP = firstControl(t, {
                timeoutMs: 5_000,
                timeoutReason: 'peek timeout',
                error: (r) => new Error(r ?? 'peek'),
                peek: true,
              }).then((peeked) => {
                peeked.resume();
                return acceptServerSession(peeked.transport, {
                  hello: baseHello(),
                  staticKeyPair: serverKeys,
                  lookupDevice: () => ({ status: 'ok', deviceId: 'direct-dev' }),
                  mux: {
                    onStream(st) {
                      st.onMessage((m) => void st.send(m, { fin: true }));
                    },
                  },
                });
              });
            } else {
              serverSessP = acceptServerSession(t, {
                hello: baseHello(),
                staticKeyPair: serverKeys,
                lookupDevice: () => ({ status: 'ok', deviceId: 'relayed-dev' }),
                mux: {
                  onStream(st) {
                    st.onMessage((m) => void st.send(m, { fin: true }));
                  },
                },
              });
            }
          },
          { detectRelay: true },
        );

        try {
          for (const relayed of [true, false]) {
            const clientT = await connectSocket(sockPath, { relayed });
            const cSess = await openClientSession(clientT, {
              hello: baseHello(),
              staticKeyPair: clientKeys,
              serverStaticPubKey: serverKeys.publicKey,
            });
            const sSess = await serverSessP;
            expect(lastRelayed).toBe(relayed);
            expect(cSess.mux).toBeInstanceOf(NativeHublinkMuxAdapter);
            expect(sSess.mux).toBeInstanceOf(NativeHublinkMuxAdapter);
            expect(cSess.verifyKey).toBe(sSess.verifyKey);

            const st = cSess.openStream({ kind: 'forward', payload: Buffer.from('f') });
            expect(typeof st.takeNativeSpliceHandle).toBe('function');
            const payload = Buffer.alloc(128 * 1024, relayed ? 0x33 : 0x44);
            const got = new Promise<Uint8Array>((r) => st.onMessage((m) => r(m)));
            await st.send(payload, { fin: true });
            expect(Buffer.from(await got).equals(payload)).toBe(true);

            cSess.close('done');
            sSess.close('done');
          }
        } finally {
          await srv.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test('Mode A & Mode B preserve rejectCloseDelayMs encrypted HelloReject, lookupDevice errors, and lane backpressure', async () => {
    loadNativeAddonSync();
    const clientKeys = generateX25519KeyPair();
    const serverKeys = generateX25519KeyPair();

    // 1. Mode B (byteStreamTransport): server reject flushes HelloReject across rejectCloseDelayMs
    {
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      const ct = byteStreamTransport(s2c, c2s, { kind: 'ssh', endWritableOnClose: true });
      const st = byteStreamTransport(c2s, s2c, { kind: 'ssh', endWritableOnClose: true });
      const [ce, se] = await Promise.all([
        openClientSession(ct, {
          hello: baseHello({ proto: { min: 1, max: 1 } }),
          staticKeyPair: clientKeys,
          serverStaticPubKey: serverKeys.publicKey,
        }).catch((e) => e),
        acceptServerSession(st, {
          hello: baseHello({ proto: { min: 2, max: 3 }, build: 'hub-native-v2' }),
          staticKeyPair: serverKeys,
          rejectCloseDelayMs: 250,
          lookupDevice: () => ({ status: 'ok', deviceId: 'd1' }),
        }).catch((e) => e),
      ]);
      expect(ce).toBeInstanceOf(HublinkHandshakeError);
      expect(ce.code).toBe('proto_mismatch');
      expect(ce.peerProto).toEqual({ min: 2, max: 3 });
      expect(ce.peerBuild).toBe('hub-native-v2');
      expect(se).toBeInstanceOf(HublinkHandshakeError);
      expect(se.code).toBe('proto_mismatch');
      expect(s2c.listenerCount('data')).toBe(0);
    }

    // 2. Mode B: lookupDevice throwing preserves original error on server
    {
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      const ct = byteStreamTransport(s2c, c2s, { kind: 'socket', endWritableOnClose: true });
      const st = byteStreamTransport(c2s, s2c, { kind: 'socket', endWritableOnClose: true });
      const customErr = new Error('native-lookup-boom');
      const [ce, se] = await Promise.all([
        openClientSession(ct, {
          hello: baseHello({ proto: { min: 1, max: 1 } }),
          staticKeyPair: clientKeys,
          serverStaticPubKey: serverKeys.publicKey,
        }).catch((e) => e),
        acceptServerSession(st, {
          hello: baseHello(),
          staticKeyPair: serverKeys,
          lookupDevice: () => {
            throw customErr;
          },
        }).catch((e) => e),
      ]);
      expect(se).toBe(customErr);
      expect(ce).toBeInstanceOf(HublinkHandshakeError);
      expect(ce.code).toBe('handshake_failed');
      expect(s2c.listenerCount('data')).toBe(0);
    }

    // 3. Mode A (single-pipe WSS-like message Transport): backpressure via lane.send() -> false + onDrain()
    {
      let drainCount = 0;
      let backpressuredCount = 0;
      type MockEnd = {
        readonly transport: Transport;
        setPeer(p: MockEnd): void;
        deliver(msg: Uint8Array): void;
        close(reason: string): void;
      };
      const makeSinglePipePair = () => {
        const makeEnd = (): MockEnd => {
          let onMsg: ((m: Uint8Array) => void) | undefined;
          const drains = new Set<() => void>();
          const closes = new Set<(r: string) => void>();
          let closed = false;
          let peer!: MockEnd;
          let gate = false;
          const lane: Lane = {
            send(msg) {
              if (closed) return false;
              queueMicrotask(() => peer.deliver(msg));
              // Apply backpressure every 2nd message > 8 KiB and release via onDrain on next tick.
              if (msg.byteLength > 8192 && !gate) {
                gate = true;
                backpressuredCount++;
                setTimeout(() => {
                  gate = false;
                  drainCount++;
                  for (const fn of [...drains]) fn();
                }, 0);
                return false;
              }
              return !gate;
            },
            onDrain(fn) {
              drains.add(fn);
            },
            onMessage(fn) {
              onMsg = fn;
            },
          };
          const transport: Transport = {
            kind: 'wss',
            maxMessage: MIN_MAX_MESSAGE,
            lanes: { control: lane, events: lane, bulk: lane },
            close(reason = 'closed') {
              if (closed) return;
              closed = true;
              for (const fn of [...closes]) fn(reason);
              closes.clear();
              queueMicrotask(() => peer.close(reason));
            },
            onClose(fn) {
              if (closed) queueMicrotask(() => fn('closed'));
              else closes.add(fn);
            },
          };
          return {
            transport,
            setPeer(p: ReturnType<typeof makeEnd>) {
              peer = p;
            },
            deliver(msg: Uint8Array) {
              if (!closed) onMsg?.(msg);
            },
            close(reason: string) {
              transport.close(reason);
            },
          };
        };
        const a = makeEnd();
        const b = makeEnd();
        a.setPeer(b);
        b.setPeer(a);
        return { client: a.transport, server: b.transport };
      };

      const { client, server } = makeSinglePipePair();
      const recvDone = Promise.withResolvers<Uint8Array>();
      const [cSess, sSess] = await Promise.all([
        openClientSession(client, {
          hello: baseHello(),
          staticKeyPair: clientKeys,
          serverStaticPubKey: serverKeys.publicKey,
        }),
        acceptServerSession(server, {
          hello: baseHello(),
          staticKeyPair: serverKeys,
          lookupDevice: () => ({ status: 'ok', deviceId: 'wss-bp' }),
          mux: {
            onStream(st) {
              const parts: Buffer[] = [];
              st.onMessage((m) => parts.push(Buffer.from(m)));
              st.onEnd(() => recvDone.resolve(Buffer.concat(parts)));
            },
          },
        }),
      ]);
      expect(cSess.mux).toBeInstanceOf(NativeHublinkMuxAdapter);
      expect(sSess.mux).toBeInstanceOf(NativeHublinkMuxAdapter);

      const big = Buffer.alloc(256 * 1024, 0x5c);
      const st = cSess.openStream({ kind: 'upload' });
      await st.send(big, { fin: true });
      const got = await recvDone.promise;
      expect(Buffer.from(got).equals(big)).toBe(true);
      expect(backpressuredCount).toBeGreaterThan(0);
      expect(drainCount).toBeGreaterThan(0);

      cSess.close('done');
      sSess.close('done');
    }

    // 5. Stalled-peer `session.close('device_revoked')` closes transport promptly in BOTH Mode A (WSS) & Mode B (byte-stream).
    {
      // 5a. Mode A (WSS): server `lane.send()` stalls (`return false`, never emits drain).
      const makeStallableWssPair = () => {
        let serverStalled = false;
        let serverTransportClosed = false;
        const stalledP = Promise.withResolvers<void>();
        const serverClosedP = Promise.withResolvers<string>();
        interface StallEnd {
          transport: Transport;
          setPeer(p: StallEnd): void;
          deliver(msg: Uint8Array): void;
          close(reason: string): void;
        }
        const makeEnd = (isServer: boolean): StallEnd => {
          let onMsg: ((msg: Uint8Array) => void) | undefined;
          const drains = new Set<() => void>();
          const closes = new Set<(r: string) => void>();
          let closed = false;
          let peer!: StallEnd;
          const lane: Lane = {
            send(msg) {
              if (closed) return false;
              if (isServer && serverStalled) {
                stalledP.resolve();
                return false;
              }
              queueMicrotask(() => peer.deliver(msg));
              return true;
            },
            onDrain(fn) {
              drains.add(fn);
            },
            onMessage(fn) {
              onMsg = fn;
            },
          };
          const transport: Transport = {
            kind: 'wss',
            maxMessage: MIN_MAX_MESSAGE,
            lanes: { control: lane, events: lane, bulk: lane },
            close(reason = 'closed') {
              if (closed) return;
              closed = true;
              if (isServer) {
                serverTransportClosed = true;
                serverClosedP.resolve(reason);
              }
              for (const fn of [...closes]) fn(reason);
              closes.clear();
              queueMicrotask(() => peer.close(reason));
            },
            onClose(fn) {
              if (closed) queueMicrotask(() => fn('closed'));
              else closes.add(fn);
            },
          };
          return {
            transport,
            setPeer(p: StallEnd) {
              peer = p;
            },
            deliver(msg: Uint8Array) {
              if (!closed) onMsg?.(msg);
            },
            close(reason: string) {
              transport.close(reason);
            },
          };
        };
        const a = makeEnd(false);
        const b = makeEnd(true);
        a.setPeer(b);
        b.setPeer(a);
        return {
          client: a.transport,
          server: b.transport,
          stallServer() {
            serverStalled = true;
          },
          stalledP: stalledP.promise,
          get serverTransportClosed() {
            return serverTransportClosed;
          },
          serverClosedP: serverClosedP.promise,
        };
      };

      const pairA = makeStallableWssPair();
      const [cA, sA] = await Promise.all([
        openClientSession(pairA.client, {
          hello: baseHello(),
          staticKeyPair: clientKeys,
          serverStaticPubKey: serverKeys.publicKey,
        }),
        acceptServerSession(pairA.server, {
          hello: baseHello(),
          staticKeyPair: serverKeys,
          lookupDevice: () => ({ status: 'ok', deviceId: 'revoked-wss' }),
        }),
      ]);
      pairA.stallServer();
      const floodA = sA.openStream({ kind: 'download' });
      floodA.trySend(Buffer.alloc(128 * 1024, 0x11));
      await pairA.stalledP;
      await Promise.resolve();
      sA.close('device_revoked');
      const reasonA = await pairA.serverClosedP;
      expect(pairA.serverTransportClosed).toBe(true);
      expect(reasonA).toBe('device_revoked');
      cA.close('done');

      // 5b. Mode B (byte-stream): server `writable.write()` stalls (`return false`, never emits drain).
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      let stallBs = false;
      const stalledB = Promise.withResolvers<void>();
      const origS2cWrite = s2c.write.bind(s2c);
      s2c.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (stallBs) {
          stalledB.resolve();
          return false;
        }
        return (origS2cWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof s2c.write;
      const bsClient = byteStreamTransport(s2c, c2s, { kind: 'socket' });
      const bsServer = byteStreamTransport(c2s, s2c, { kind: 'socket' });
      const bsClosedP = Promise.withResolvers<string>();
      bsServer.onClose((r) => bsClosedP.resolve(r));

      const [cB, sB] = await Promise.all([
        openClientSession(bsClient, {
          hello: baseHello(),
          staticKeyPair: clientKeys,
          serverStaticPubKey: serverKeys.publicKey,
        }),
        acceptServerSession(bsServer, {
          hello: baseHello(),
          staticKeyPair: serverKeys,
          lookupDevice: () => ({ status: 'ok', deviceId: 'revoked-bs' }),
        }),
      ]);
      stallBs = true;
      const floodB = sB.openStream({ kind: 'download' });
      // Fill past ChannelIo high-water (> 2 MiB) so Rust writer task also blocks on ChannelIo::poll_write.
      for (let i = 0; i < 48; i++) {
        if (!floodB.trySend(Buffer.alloc(64 * 1024, 0x22))) break;
      }
      await stalledB.promise;
      await Promise.resolve();
      sB.close('device_revoked');
      const reasonB = await bsClosedP.promise;
      expect(reasonB).toBe('device_revoked');
      cB.close('done');

      // 5c. Mode B (byte-stream): stalled `writable.write()` + peer half-close `c2s.end()`
      //     (closes raw ByteStreamSender from reader task directly) must also wake drainWaiter and close transport.
      const c2sEof = new PassThrough();
      const s2cEof = new PassThrough();
      let stallBsEof = false;
      const stalledBEof = Promise.withResolvers<void>();
      const origS2cEofWrite = s2cEof.write.bind(s2cEof);
      s2cEof.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (stallBsEof) {
          stalledBEof.resolve();
          return false;
        }
        return (origS2cEofWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof s2cEof.write;
      const bsClientEof = byteStreamTransport(s2cEof, c2sEof, { kind: 'socket' });
      const bsServerEof = byteStreamTransport(c2sEof, s2cEof, { kind: 'socket' });
      const bsEofClosedP = Promise.withResolvers<string>();
      bsServerEof.onClose((r) => bsEofClosedP.resolve(r));

      const [cBEof, sBEof] = await Promise.all([
        openClientSession(bsClientEof, {
          hello: baseHello(),
          staticKeyPair: clientKeys,
          serverStaticPubKey: serverKeys.publicKey,
        }),
        acceptServerSession(bsServerEof, {
          hello: baseHello(),
          staticKeyPair: serverKeys,
          lookupDevice: () => ({ status: 'ok', deviceId: 'eof-bs' }),
        }),
      ]);
      stallBsEof = true;
      const floodBEof = sBEof.openStream({ kind: 'download' });
      for (let i = 0; i < 48; i++) {
        if (!floodBEof.trySend(Buffer.alloc(64 * 1024, 0x33))) break;
      }
      await stalledBEof.promise;
      await Promise.resolve();
      c2sEof.end();
      const reasonBEof = await bsEofClosedP.promise;
      expect(reasonBEof).toBe('eof');
      cBEof.close('done');
    }

    // 6. Mode A (WSS) inbound backpressure invokes pauseInbound while server awaits slow lookupDevice.
    {
      let pauses = 0;
      let resumes = 0;
      const pausedOnce = Promise.withResolvers<void>();
      const lookupStarted = Promise.withResolvers<void>();
      const lookupGate = Promise.withResolvers<void>();

      let serverOnMsg: ((m: Uint8Array) => void) | undefined;
      let clientOnMsg: ((m: Uint8Array) => void) | undefined;
      let pairClosed = false;
      const sCloses = new Set<(r: string) => void>();
      const cCloses = new Set<(r: string) => void>();
      const closeBoth = (reason = 'closed') => {
        if (pairClosed) return;
        pairClosed = true;
        for (const fn of [...sCloses]) fn(reason);
        for (const fn of [...cCloses]) fn(reason);
      };
      const cLane: Lane = {
        send(m) {
          if (pairClosed) return false;
          queueMicrotask(() => {
            if (!pairClosed) serverOnMsg?.(m);
          });
          return true;
        },
        onDrain() {},
        onMessage(fn) {
          clientOnMsg = fn;
        },
      };
      const sLane: Lane = {
        send(m) {
          if (pairClosed) return false;
          queueMicrotask(() => {
            if (!pairClosed) clientOnMsg?.(m);
          });
          return true;
        },
        onDrain() {},
        onMessage(fn) {
          serverOnMsg = fn;
        },
      };
      const wssClient: Transport = {
        kind: 'wss',
        maxMessage: MIN_MAX_MESSAGE,
        lanes: { control: cLane, events: cLane, bulk: cLane },
        close: closeBoth,
        onClose: (fn) => void cCloses.add(fn),
      };
      const wssServer: Transport = {
        kind: 'wss',
        maxMessage: MIN_MAX_MESSAGE,
        lanes: { control: sLane, events: sLane, bulk: sLane },
        close: closeBoth,
        onClose: (fn) => void sCloses.add(fn),
        pauseInbound() {
          pauses++;
          pausedOnce.resolve();
        },
        resumeInbound() {
          resumes++;
        },
      };

      const clientP = openClientSession(wssClient, {
        hello: baseHello(),
        staticKeyPair: clientKeys,
        serverStaticPubKey: serverKeys.publicKey,
      });
      const serverP = acceptServerSession(wssServer, {
        hello: baseHello(),
        staticKeyPair: serverKeys,
        rejectCloseDelayMs: 10,
        lookupDevice: async () => {
          lookupStarted.resolve();
          await lookupGate.promise;
          return { status: 'revoked' };
        },
      });
      clientP.catch(() => {});
      serverP.catch(() => {});

      await lookupStarted.promise;
      // Flood > 2 MiB of inbound frames behind msg1 while accept_server_session is parked in lookupDevice.
      const floodMsg = Buffer.alloc(64 * 1024, 0x33);
      for (let i = 0; i < 40 && pauses === 0; i++) {
        serverOnMsg!(floodMsg);
      }
      await pausedOnce.promise;
      expect(pauses).toBeGreaterThanOrEqual(1);

      lookupGate.resolve();
      await expect(serverP).rejects.toBeInstanceOf(HublinkHandshakeError);
      await expect(clientP).rejects.toBeInstanceOf(HublinkHandshakeError);
      expect(resumes).toBe(0);
    }

    // 7. Synchronous throw in hublinkAcceptServerOnBridge closes transport immediately (no leaked socket/tasks).
    {
      let transportClosed = false;
      const closes = new Set<(r: string) => void>();
      const lane: Lane = { send: () => true, onDrain: () => {}, onMessage: () => {} };
      const badTransport: Transport = {
        kind: 'wss',
        maxMessage: MIN_MAX_MESSAGE,
        lanes: { control: lane, events: lane, bulk: lane },
        close(reason = 'closed') {
          if (transportClosed) return;
          transportClosed = true;
          for (const fn of [...closes]) fn(reason);
        },
        onClose(fn) {
          closes.add(fn);
        },
      };
      const mismatchedKeys = { privateKey: serverKeys.privateKey, publicKey: clientKeys.publicKey };
      await expect(
        acceptServerSession(badTransport, {
          hello: baseHello(),
          staticKeyPair: mismatchedKeys,
          lookupDevice: () => ({ status: 'ok', deviceId: 'never' }),
        }),
      ).rejects.toThrow(/invalid_config/);
      expect(transportClosed).toBe(true);
    }
  });
});
