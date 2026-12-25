// Handing a native mux stream over to the in-process splice (`net-splice`).
import { describe, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { duplexPair } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { getLoadedNativeAddonSync, resolveNativeAddonSync } from '#shared/native/index.ts';
import { extended } from '#shared/testdata/extended.ts';
import type { MuxStream, StreamMux } from './mux.ts';
import { QuicMux } from './quicmux.ts';
import { NativeYamuxMux } from './yamux.ts';

interface Pair {
  near: StreamMux;
  far: StreamMux;
  /** Resolves once the native side of `near` can read what `stream` just ended. */
  finReachesNear(stream: MuxStream): Promise<unknown>;
}

async function quicPair(): Promise<Pair> {
  const token = randomBytes(32).toString('hex');
  const [far, near] = [new QuicMux(), new QuicMux()];
  const [farReady, nearReady] = await Promise.all([far.start(), near.start()]);
  const listening = await far.listen({ bind: '127.0.0.1:0', peerSpkiSha256: nearReady.spkiSha256, token });
  await Promise.all([near.dial({ addr: `127.0.0.1:${listening.port}`, peerSpkiSha256: farReady.spkiSha256, token }), listening.connected]);
  return { near, far, finReachesNear: (stream) => once(stream, 'finish') };
}

async function yamuxPair(): Promise<Pair> {
  const [a, b] = duplexPair();
  return {
    near: new NativeYamuxMux(a, true, { keepAliveMs: 0 }),
    far: new NativeYamuxMux(b, false, { keepAliveMs: 0 }),
    finReachesNear: () => once(a, 'data'),
  };
}

async function openPair({ near, far }: Pair) {
  const accepted = far.accept();
  const local = await near.open();
  local.write('hello');
  const remote = await accepted;
  await once(remote, 'readable');
  expect(String(remote.read())).toBe('hello');
  return { local, remote };
}

describe.skipIf(!resolveNativeAddonSync()).each([
  ['quic', quicPair],
  ['yamux', yamuxPair],
] as const)('%s', (_name, connect) => {
  extended('a stream whose FIN arrives during the handoff is relayed whole, FIN included, both ways', async () => {
    const pair = await connect();
    try {
      const target = await openPair(pair);
      const client = await openPair(pair);

      target.remote.write('reply');
      await once(target.local, 'readable');
      target.remote.end();
      await pair.finReachesNear(target.remote);
      // The native side reads the FIN while this thread is busy, so the handoff
      // starts before the stream's owner has heard of it.
      Bun.sleepSync(100);

      const from = await client.local.takeNativeSpliceHandle!();
      const to = await target.local.takeNativeSpliceHandle!();
      const splice = getLoadedNativeAddonSync()!.spliceStreams(from!.handle, to!.handle, to!.initialReadBytes);
      client.remote.end('request');

      const [down, up, report] = await Promise.all([buffer(client.remote), buffer(target.remote), splice.wait()]);
      expect({ down: String(down), up: String(up), outcome: report.outcome }).toEqual({
        down: 'reply',
        up: 'request',
        outcome: 'closed',
      });
    } finally {
      pair.near.close();
      pair.far.close();
    }
  });
});
