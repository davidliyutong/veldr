// The native session behind the `HublinkSession` interface, over loopback
// WebRTC, which is the transport that runs it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { resolveNativeAddonSync } from '../../native/index.ts';
import { extended } from '../../testdata/extended.ts';
import { generateX25519KeyPair } from './crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, type Hello } from './hello.ts';
import type { MuxStream } from './mux.ts';
import { startFusedRtcClient, startFusedRtcServer } from './rtcSession.ts';
import type { HublinkSession } from './session.ts';

const HELLO: Hello = {
  proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
  api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
  caps: [],
  build: 'test',
};

interface Pair {
  client: HublinkSession;
  server: HublinkSession;
  close(): Promise<void>;
}

async function connect(callbacks: { onStream(s: MuxStream): void; onSessionMessage(m: Uint8Array): void }): Promise<Pair> {
  const serverKeys = generateX25519KeyPair();
  const client = await startFusedRtcClient(
    { includeLoopback: true },
    { hello: HELLO, staticKeyPair: generateX25519KeyPair(), serverStaticPubKey: serverKeys.publicKey, handshakeTimeoutMs: 10_000 },
  );
  const server = await startFusedRtcServer(
    { includeLoopback: true },
    { hello: HELLO, staticKeyPair: serverKeys, lookupDevice: () => ({ status: 'ok', deviceId: 'dev' }), handshakeTimeoutMs: 10_000 },
  );
  const serverReady = Promise.withResolvers<void>();
  const clientReady = Promise.withResolvers<void>();
  client.onIceCandidate((c) => {
    if (c.candidate) void serverReady.promise.then(() => server.addIceCandidate(c));
  });
  server.onIceCandidate((c) => {
    if (c.candidate) void clientReady.promise.then(() => client.addIceCandidate(c));
  });
  await server.setRemoteDescription(await client.createOffer());
  serverReady.resolve();
  await client.setRemoteDescription(await server.createAnswer());
  clientReady.resolve();
  const [cs, ss] = await Promise.all([client.waitSession(), server.waitSession(callbacks)]);
  return {
    client: cs,
    server: ss,
    async close() {
      cs.close();
      ss.close();
      await Promise.all([client.close(), server.close()]);
    },
  };
}

describe.skipIf(!resolveNativeAddonSync())('native hublink session', () => {
  let pair: Pair;
  let onStream: (s: MuxStream) => void;
  let onSessionMessage: (m: Uint8Array) => void;

  beforeAll(async () => {
    pair = await connect({ onStream: (s) => onStream(s), onSessionMessage: (m) => onSessionMessage(m) });
  });
  beforeEach(() => {
    onStream = () => {};
    onSessionMessage = () => {};
  });
  afterAll(() => pair?.close());

  extended('a reader that runs late still gets every small message, and none while it pauses', async () => {
    const count = 6000;
    const received: number[] = [];
    let paused = false;
    let whilePaused = 0;
    const done = Promise.withResolvers<string>();
    onStream = (s) => {
      s.onCancel((_code, reason) => done.resolve(`cancelled: ${reason}`));
      s.onEnd(() => done.resolve('end'));
      s.onMessage((m) => {
        if (paused) whilePaused++;
        received.push(Buffer.from(m).readUInt32BE());
        if (received.length !== 10) return;
        paused = true;
        s.pause();
        setTimeout(() => {
          paused = false;
          s.resume();
        }, 20);
      });
    };
    const out = pair.client.openStream({ kind: 'channel' });
    for (let i = 0; i < count; i++) {
      const m = Buffer.alloc(4);
      m.writeUInt32BE(i);
      expect(out.trySend(m, { fin: i === count - 1 })).toBe(true);
    }
    // The whole burst arrives while the event loop cannot take it.
    Bun.sleepSync(200);
    expect(await done.promise).toBe('end');
    expect(received).toEqual(Array.from({ length: count }, (_, i) => i));
    expect(whilePaused).toBe(0);
    out.cancel();
  });

  test('a cancellation after the remote FIN is reported once, unless both directions ended', async () => {
    const events: string[] = [];
    let ended = Promise.withResolvers<void>();
    let cancelled = Promise.withResolvers<void>();
    onStream = (s) => {
      const name = Buffer.from(s.openPayload).toString();
      s.onEnd(() => {
        events.push(`${name} end`);
        ended.resolve();
      });
      s.onCancel((_code, reason) => {
        events.push(`${name} cancel ${reason}`);
        cancelled.resolve();
      });
      if (name !== 'unread') s.onMessage(() => {});
      if (name === 'finished') s.end();
    };

    const finished = pair.client.openStream({ kind: 'forward', payload: Buffer.from('finished') });
    const closed = Promise.withResolvers<void>();
    finished.onEnd(() => closed.resolve());
    finished.onMessage(() => {});
    finished.end();
    await Promise.all([ended.promise, closed.promise]);
    finished.cancel(undefined, 'late');

    for (const name of ['read', 'unread']) {
      ended = Promise.withResolvers();
      cancelled = Promise.withResolvers();
      const s = pair.client.openStream({ kind: 'forward', payload: Buffer.from(name), fin: true });
      await ended.promise;
      s.cancel(undefined, 'gone');
      await cancelled.promise;
    }
    expect(events).toEqual(['finished end', 'read end', 'read cancel gone', 'unread end', 'unread cancel gone']);
  });

  test('a handler that throws ends its own stream only', async () => {
    const cancelReason = (kind: string) => {
      const { promise, resolve } = Promise.withResolvers<string>();
      const s = pair.client.openStream({ kind: 'request', payload: Buffer.from(kind) });
      s.onCancel((_code, reason) => resolve(reason));
      s.onMessage((m) => resolve(Buffer.from(m).toString()));
      s.trySend(Buffer.from('hi'));
      return promise;
    };
    onStream = (s) => {
      const kind = Buffer.from(s.openPayload).toString();
      if (kind === 'stream') throw new Error('boom');
      s.onMessage((m) => {
        if (kind === 'message') throw new Error('boom');
        s.trySend(m);
      });
    };
    expect(await cancelReason('stream')).toBe('stream handler error');
    expect(await cancelReason('message')).toBe('stream handler error');
    expect(await cancelReason('ok')).toBe('hi');

    const second = Promise.withResolvers<string>();
    onSessionMessage = (m) => {
      const text = Buffer.from(m).toString();
      if (text === 'first') throw new Error('boom');
      second.resolve(text);
    };
    pair.client.mux.sendSessionMessage(Buffer.from('first'));
    pair.client.mux.sendSessionMessage(Buffer.from('second'));
    expect(await second.promise).toBe('second');
  });
});
