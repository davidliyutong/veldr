import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { generateX25519KeyPair } from './crypto';
import { FrameType, MAX_WIRE_FRAME, fragmentMessage } from './frame';
import { byteStreamTransport, encodeLengthPrefixed } from './framing';
import { HublinkHandshakeError, encodeHello, type Hello } from './hello';
import { createMemoryTransportPair } from './memory';
import { acceptServerSession, openClientSession } from './session';
import { connectSocket, listenSocket } from './socket';
import { stdioTransport } from './stdio';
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

  test('stdio preserves a fragmented message pipelined with the hello', async () => {
    const payload = Buffer.alloc(3 * MAX_WIRE_FRAME, 0x55);
    const frames = [encodeHello(baseHello()), ...fragmentMessage(FrameType.SESSION_MSG, 0, 0, payload)];
    const transport = byteStreamTransport(new PassThrough(), new PassThrough(), {
      kind: 'stdio',
      initialBytes: Buffer.concat(frames.map((m) => encodeLengthPrefixed(m))),
    });
    const received: Uint8Array[] = [];
    const session = await acceptServerSession(transport, { hello: baseHello(), mux: { onSessionMessage: (m) => received.push(m) } });
    session.close();
    expect(received).toHaveLength(1);
    expect(payload.equals(received[0]!)).toBe(true);
  });

  test('a malformed stdio reply and a failed device lookup close both receive paths', async () => {
    const fromHub = new PassThrough();
    const io = stdioTransport(fromHub, new PassThrough());
    const opening = openClientSession(io, { hello: baseHello() });
    fromHub.write(encodeLengthPrefixed(Buffer.from('{')));
    await expect(opening).rejects.toThrow(HublinkHandshakeError);
    expect(fromHub.listenerCount('data')).toBe(0);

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
  });

  test('stdio skips Noise IK, negotiates hello, and carries stdio verifyKey', async () => {
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    const clientT = stdioTransport(s2c, c2s);
    const serverT = stdioTransport(c2s, s2c);
    const key = 'ab'.repeat(32);

    const [cSess, sSess] = await Promise.all([
      openClientSession(clientT, { hello: baseHello({ verifyKey: key }) }),
      acceptServerSession(serverT, {
        hello: baseHello(),
        mux: {
          onStream(st) {
            st.onMessage((m) => void st.send(m, { fin: true }));
          },
        },
      }),
    ]);

    expect(cSess.encrypted).toBe(false);
    expect(sSess.encrypted).toBe(false);
    expect(cSess.handshakeHash).toBeUndefined();
    expect(cSess.verifyKey).toBe(key);
    expect(sSess.verifyKey).toBe(key);

    const st = cSess.openStream({ kind: 'request' });
    const echoed = new Promise<string>((r) => st.onMessage((m) => r(Buffer.from(m).toString())));
    await st.send(Buffer.from('stdio-hello'), { fin: true });
    expect(await echoed).toBe('stdio-hello');

    cSess.close();
    sSess.close();
  });

  test('non-stdio transports require Noise IK keys', async () => {
    const { client, server } = createMemoryTransportPair();
    await expect(openClientSession(client, { hello: baseHello() })).rejects.toThrow(HublinkHandshakeError);
    await expect(acceptServerSession(server, { hello: baseHello() })).rejects.toThrow(HublinkHandshakeError);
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
