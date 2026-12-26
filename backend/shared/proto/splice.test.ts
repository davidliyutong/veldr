// Handing a native mux stream over to the in-process splice (`net-splice`).
import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { getLoadedNativeAddonSync, resolveNativeAddonSync } from '#shared/native/index.ts';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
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

  test('unixConnectSpliceHandle relays bidirectionally with initial bytes, half-close, and halfCloseTimeoutMs', async () => {
    if (process.platform === 'win32') return;
    const addon = getLoadedNativeAddonSync()!;
    expect(typeof addon.unixConnectSpliceHandle).toBe('function');

    const dir = tempDir('/tmp/sp-');
    const sockPath = join(dir, 'echo.sock');
    const pair = await connect();
    const srv = createServer({ allowHalfOpen: true }, (c: Socket) => {
      const chunks: Buffer[] = [];
      c.on('data', (d) => chunks.push(typeof d === 'string' ? Buffer.from(d) : d));
      c.once('end', () => {
        const body = Buffer.concat(chunks);
        c.end(Buffer.concat([Buffer.from('echo:'), body]));
      });
    });
    await new Promise<void>((res) => srv.listen(sockPath, res));
    try {
      // 1. Clean bidirectional splice with initial prefix + independent half-close.
      const { local, remote } = await openPair(pair);
      const unix = await addon.unixConnectSpliceHandle!(sockPath, 2000);
      const handoff = await local.takeNativeSpliceHandle!();
      expect(handoff).not.toBeNull();
      const prefix = Buffer.concat([Buffer.from('pre:'), handoff!.initialReadBytes ?? Buffer.alloc(0)]);
      const session = addon.spliceStreams(unix.handle, handoff!.handle, prefix, 64 * 1024, 5_000);
      unix.close();

      remote.end('body');
      const [reply, report] = await Promise.all([buffer(remote), session.wait()]);
      expect(String(reply)).toBe('echo:pre:body');
      expect(report.outcome).toBe('closed');
      expect(report.bToABytes).toBe('pre:body'.length);
      expect(report.aToBBytes).toBe('echo:pre:body'.length);

      // 2. Half-close timeout aborts a wedged Unix peer cleanly.
      const wedgedPath = join(dir, 'wedged.sock');
      const wedgedConns: Socket[] = [];
      const wedgedSrv = createServer({ allowHalfOpen: true }, (c: Socket) => {
        wedgedConns.push(c);
        c.resume(); // reads client FIN but intentionally never closes write side
      });
      await new Promise<void>((res) => wedgedSrv.listen(wedgedPath, res));
      try {
        const { local: l2, remote: r2 } = await openPair(pair);
        r2.on('error', () => {});
        const u2 = await addon.unixConnectSpliceHandle!(wedgedPath, 2000);
        const h2 = await l2.takeNativeSpliceHandle!();
        const s2 = addon.spliceStreams(u2.handle, h2!.handle, h2!.initialReadBytes, 64 * 1024, 80);
        u2.close();
        r2.end('done-writing');
        const rep2 = await s2.wait();
        expect(rep2.outcome).toBe('cancelled');
        expect(rep2.reason).toContain('half-close timeout');
      } finally {
        for (const c of wedgedConns) c.destroy();
        wedgedSrv.close();
      }

      // 3. Peer half-close ('received-fin') before takeNativeSpliceHandle() still splices cleanly.
      {
        const { local: l3, remote: r3 } = await openPair(pair);
        const receivedHead = new Promise<Buffer>((res) => l3.once('data', res));
        const receivedFin = new Promise<void>((res) => l3.once('end', res));
        r3.end('pipelined-fin-payload');
        const head = await receivedHead;
        await receivedFin;
        expect(l3.readableEnded).toBe(true);

        const u3 = await addon.unixConnectSpliceHandle!(sockPath, 2000);
        const h3 = await l3.takeNativeSpliceHandle!();
        expect(h3).not.toBeNull();
        const initial = h3!.initialReadBytes ? Buffer.concat([head, h3!.initialReadBytes]) : head;
        const s3 = addon.spliceStreams(u3.handle, h3!.handle, initial, 64 * 1024, 5000);
        u3.close();
        const remoteGot = (async () => {
          const parts: Buffer[] = [];
          for await (const c of r3) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        const rep3 = await s3.wait();
        expect(rep3.outcome).toBe('closed');
        expect((await remoteGot).toString()).toBe('echo:pipelined-fin-payload');
      }
    } finally {
      srv.close();
      pair.near.close();
      pair.far.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('adaptive scratch buffer returns exact-sized JS buffers and updates streamReadStats across interactive + bulk reads', async () => {
    const addon = getLoadedNativeAddonSync()!;
    expect(typeof addon.streamReadStats).toBe('function');
    expect(typeof addon.resetStreamReadStats).toBe('function');

    const pair = await connect();
    try {
      const { local, remote } = await openPair(pair);
      addon.resetStreamReadStats!();

      // Phase 1: Interactive small writes (32 bytes each) -> exact JS buffers & bounded 4 KiB scratch waste.
      for (let i = 0; i < 12; i++) {
        const msg = Buffer.from(`key-${String(i).padStart(2, '0')}-payload!`);
        remote.write(msg);
        const got = await new Promise<Buffer>((resolve) => local.once('data', resolve));
        expect(got.equals(msg)).toBe(true);
        // Zero JS slab pinning: backing ArrayBuffer matches exact delivered byte length.
        expect(got.buffer.byteLength).toBe(got.length);
      }
      const interactiveStats = addon.streamReadStats!();
      expect(interactiveStats.readCount).toBeGreaterThanOrEqual(12);
      expect(interactiveStats.le256B).toBeGreaterThanOrEqual(12);
      // With 4 KiB initial scratch (not 64 KiB), average wasted cap per read is <= 4 KiB.
      expect(interactiveStats.wastedCapBytes / interactiveStats.readCount).toBeLessThanOrEqual(4096);

      // Phase 2: Bulk transfer (1 MiB) -> adaptive scratch ramps up smoothly without losing bytes.
      addon.resetStreamReadStats!();
      const bulk = Buffer.alloc(1024 * 1024);
      for (let i = 0; i < bulk.length; i++) bulk[i] = i & 0xff;
      const recvBulk = (async () => {
        const parts: Buffer[] = [];
        let gotBytes = 0;
        for await (const chunk of local) {
          const b = Buffer.from(chunk);
          parts.push(b);
          gotBytes += b.length;
          if (gotBytes >= bulk.length) break;
        }
        return Buffer.concat(parts);
      })();
      remote.end(bulk);
      const gotBulk = await recvBulk;
      expect(gotBulk.equals(bulk)).toBe(true);

      const bulkStats = addon.streamReadStats!();
      expect(bulkStats.totalBytes).toBe(bulk.length);
      expect(bulkStats.le16KB + bulkStats.le64KB).toBeGreaterThan(0);
    } finally {
      pair.near.close();
      pair.far.close();
    }
  });
});

describe.skipIf(!resolveNativeAddonSync() || process.platform === 'win32')('unixConnectSpliceHandle errors & close cleanup', () => {
  test('preserves ENOENT and closes FD immediately on close() before splice', async () => {
    const addon = getLoadedNativeAddonSync()!;
    const dir = tempDir('/tmp/sp-err-');
    const missing = join(dir, 'nope.sock');
    await expect(addon.unixConnectSpliceHandle!(missing, 1000)).rejects.toThrow(/ENOENT/);

    const sock = join(dir, 'close.sock');
    let serverSawEof!: () => void;
    const eofPromise = new Promise<void>((res) => (serverSawEof = res));
    const srv = createServer((c) => {
      c.resume();
      c.once('end', () => serverSawEof());
    });
    await new Promise<void>((res) => srv.listen(sock, res));
    try {
      const h = await addon.unixConnectSpliceHandle!(sock, 2000);
      const id = h.handle;
      expect(id).toBeGreaterThan(0);
      h.close();
      expect(h.handle).toBe(0);
      await eofPromise;
      // Consuming a closed handle fails cleanly with invalid_handle.
      expect(() => addon.spliceStreams(id, id + 1)).toThrow(/invalid_handle/);
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
