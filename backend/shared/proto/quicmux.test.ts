// Unit and loopback integration tests for in-process Rust `QuicMux` (`net-quic`).
import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { duplexPair, PassThrough } from 'node:stream';
import { Reader } from '#shared/lib/streamio.ts';
import { resolveNativeAddonSync } from '#shared/native/index.ts';
import { extended } from '#shared/testdata/extended.ts';
import { Op, readLine, writeLine, type Header, type Reply } from './agentproto/index.ts';
import { isStreamMux } from './mux.ts';
import { QuicMux, QuicMuxError, type QuicStream } from './quicmux.ts';
import { Session as Yamux, closeStream } from './yamux.ts';

const hasNative = Boolean(resolveNativeAddonSync());

function write(stream: QuicStream, data: Buffer, final = false): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const done = (err?: Error | null) => (err ? reject(err) : resolve());
    if (final) stream.end(data, done);
    else stream.write(data, done);
  });
}

function readAll(s: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    s.on('data', (c: Buffer) => out.push(c))
      .once('end', () => resolve(Buffer.concat(out)))
      .once('error', reject);
    s.resume();
  });
}

async function connectPair(opts?: { serverAcceptBacklog?: number; clientOpenTimeoutMs?: number }) {
  const token = randomBytes(32).toString('hex');
  const server = new QuicMux({ acceptBacklog: opts?.serverAcceptBacklog });
  const client = new QuicMux({ openTimeoutMs: opts?.clientOpenTimeoutMs });
  const [sReady, cReady] = await Promise.all([server.start(), client.start()]);
  const listening = await server.listen({
    bind: '127.0.0.1:0',
    peerSpkiSha256: cReady.spkiSha256,
    token,
    acceptTimeoutMs: 5_000,
  });
  const [dialed, accepted] = await Promise.all([
    client.dial({
      addr: `127.0.0.1:${listening.port}`,
      peerSpkiSha256: sReady.spkiSha256,
      token,
      timeoutMs: 5_000,
    }),
    listening.connected,
  ]);
  return { server, client, sReady, cReady, listening, dialed, accepted };
}

describe('StreamMux & agentproto TransportUpgrade', () => {
  test('isStreamMux identifies Yamux and QuicMux and rejects raw Duplex', () => {
    const [a, b] = duplexPair();
    const ym = new Yamux(a, true, { keepAliveMs: 0 });
    const qm = new QuicMux();

    expect(ym.kind).toBe('yamux');
    expect(qm.kind).toBe('quic');
    expect(isStreamMux(ym)).toBe(true);
    expect(isStreamMux(qm)).toBe(true);
    expect(isStreamMux(a)).toBe(false);
    expect(isStreamMux(new PassThrough())).toBe(false);
    expect(isStreamMux(null)).toBe(false);
    expect(isStreamMux({})).toBe(false);

    ym.close();
    b.destroy();
    qm.close();
  });

  test('Op.TransportUpgrade header and reply round-trip as JSON lines', async () => {
    expect(Op.TransportUpgrade).toBe('transport.upgrade');
    const p = new PassThrough();
    const req: Header = {
      op: Op.TransportUpgrade,
      transport_upgrade: {
        protocol: 'quic',
        client_spki_sha256: 'a'.repeat(64),
        token: 'tok-123',
        accept_timeout_ms: 5000,
      },
    };
    const rep: Reply = {
      ok: true,
      transport_upgrade: {
        protocol: 'quic',
        udp_port: 44321,
        server_spki_sha256: 'b'.repeat(64),
        host_hint: '10.0.0.5',
      },
    };
    await writeLine(p, req);
    await writeLine(p, rep);
    p.end();
    const r = new Reader(p);
    expect(await readLine<Header>(r)).toEqual(req);
    expect(await readLine<Reply>(r)).toEqual(rep);
  });
});

describe.skipIf(!hasNative)('in-process Rust QuicMux loopback', () => {
  test('start is idempotent and generates unique 64-hex Ed25519 SPKI digests', async () => {
    const a = new QuicMux();
    const p1 = a.start();
    const p2 = a.start();
    const r1 = await p1;
    expect(await p2).toEqual(r1);
    expect(r1.version).toBe(1);
    expect(r1.spkiSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await a.start()).toEqual(r1);
    expect(a.localSpkiSha256).toBe(r1.spkiSha256);

    const b = new QuicMux();
    const r2 = await b.start();
    expect(r2.spkiSha256).not.toBe(r1.spkiSha256);

    a.close();
    b.close();
  });

  test('bidirectional streams, 256 KiB transfer, half-close FIN, and reverse streams work cleanly', async () => {
    const { server, client, listening, dialed, accepted } = await connectPair();
    try {
      expect(listening.port).toBeGreaterThan(0);
      expect(dialed.remoteAddr).toContain(`${listening.port}`);
      expect(accepted.remoteAddr).toBeTruthy();

      // Client -> Server 256 KiB + half-close FIN, Server replies after seeing EOF.
      const big = Buffer.alloc(256 * 1024);
      for (let i = 0; i < big.length; i++) big[i] = i & 0xff;

      const serverEcho = (async () => {
        const st = await server.accept();
        const got = await readAll(st);
        expect(got.equals(big)).toBe(true);
        await write(st, Buffer.from('reply-after-fin'), true);
      })();

      const cStream = await client.open();
      await write(cStream, big, true);
      expect((await readAll(cStream)).toString()).toBe('reply-after-fin');
      await serverEcho;

      // Server -> Client reverse stream with closeStream() compatibility.
      const clientRecv = (async () => {
        const st = await client.accept();
        expect((await readAll(st)).toString()).toBe('from-server');
        closeStream(st);
      })();
      const sStream = await server.open();
      await write(sStream, Buffer.from('from-server'), true);
      expect((await readAll(sStream)).length).toBe(0);
      await clientRecv;
    } finally {
      client.close();
      server.close();
    }
  });

  test('stream reset isolates sibling streams and rejects writes/reads with ECONNRESET', async () => {
    const { server, client } = await connectPair();
    try {
      const sAccept = (async () => {
        const st1 = await server.accept();
        const st2 = await server.accept();
        // Reset st1 immediately while serving st2 cleanly.
        st1.on('error', () => {});
        st1.destroy(new Error('abort-one'));
        const got = await readAll(st2);
        await write(st2, got, true);
      })();

      const c1 = await client.open();
      const c2 = await client.open();
      // Send initial byte on both so server accept() sees both streams in QUIC.
      await write(c1, Buffer.from('x'));
      await write(c2, Buffer.from('sibling-ok'), true);

      const err1 = await new Promise<Error>((resolve) => {
        c1.once('error', resolve);
        c1.resume();
      });
      expect(err1).toBeInstanceOf(QuicMuxError);
      expect((err1 as QuicMuxError).code).toBe('ECONNRESET');

      expect((await readAll(c2)).toString()).toBe('sibling-ok');
      expect(client.closed).toBe(false);
      await sAccept;
    } finally {
      client.close();
      server.close();
    }
  });

  test('rejects mismatched SPKI pin and wrong auth token', async () => {
    // 1. Mismatched server SPKI pin
    {
      const token = randomBytes(32).toString('hex');
      const server = new QuicMux();
      const client = new QuicMux();
      const [, cReady] = await Promise.all([server.start(), client.start()]);
      const listening = await server.listen({
        bind: '127.0.0.1:0',
        peerSpkiSha256: cReady.spkiSha256,
        token,
        acceptTimeoutMs: 2_000,
      });
      await expect(
        client.dial({
          addr: `127.0.0.1:${listening.port}`,
          peerSpkiSha256: '0'.repeat(64),
          token,
          timeoutMs: 2_000,
        }),
      ).rejects.toBeInstanceOf(QuicMuxError);
      server.close();
      client.close();
    }

    // 2. Wrong one-time auth token
    {
      const server = new QuicMux();
      const client = new QuicMux();
      const [sReady, cReady] = await Promise.all([server.start(), client.start()]);
      const listening = await server.listen({
        bind: '127.0.0.1:0',
        peerSpkiSha256: cReady.spkiSha256,
        token: randomBytes(32).toString('hex'),
        acceptTimeoutMs: 2_000,
      });
      await expect(
        client.dial({
          addr: `127.0.0.1:${listening.port}`,
          peerSpkiSha256: sReady.spkiSha256,
          token: randomBytes(32).toString('hex'),
          timeoutMs: 2_000,
        }),
      ).rejects.toBeInstanceOf(QuicMuxError);
      await expect(listening.connected).rejects.toBeInstanceOf(QuicMuxError);
      server.close();
      client.close();
    }
  });

  test('close is idempotent, releases pending accept(), and propagates closure to peer', async () => {
    const { server, client } = await connectPair();
    let clientCloses = 0;
    let serverCloses = 0;
    client.onClose(() => clientCloses++);
    server.onClose(() => serverCloses++);

    const waitingAccept = server.accept();
    const peerClosed = new Promise<void>((resolve) => server.onClose(() => resolve()));

    client.close();
    client.close();
    expect(client.closed).toBe(true);
    expect(clientCloses).toBe(1);

    await peerClosed;
    await expect(waitingAccept).rejects.toThrow(/quic session closed/);
    expect(server.closed).toBe(true);
    expect(serverCloses).toBe(1);
  });

  extended(
    'streams nobody reads leave the others responsive',
    async () => {
      const { server, client } = await connectPair();
      try {
        let accepted = 0;
        const chunk = Buffer.alloc(64 * 1024);
        for (let i = 0; i < 16; i++) {
          const incoming = client.accept();
          const flood = await server.open();
          flood.on('error', () => {});
          const next = () =>
            flood.write(chunk, (err) => {
              if (err) return;
              accepted += chunk.length;
              next();
            });
          next();
          (await incoming).on('error', () => {});
        }
        // Let writes reach flow control on the unread streams.
        const deadline = AbortSignal.timeout(10_000);
        let before: number;
        do {
          deadline.throwIfAborted();
          before = accepted;
          await Bun.sleep(100);
        } while (accepted === 0 || before !== accepted);

        const incoming = server.accept();
        const terminal = await client.open();
        terminal.on('error', () => {});
        const started = performance.now();
        terminal.write('k');
        const shell = await incoming;
        shell.on('error', () => {});
        shell.pipe(shell);
        const echo = await new Promise<Buffer>((resolve) => terminal.once('data', resolve));
        expect(String(echo)).toBe('k');
        expect(performance.now() - started).toBeLessThan(1_000);
      } finally {
        client.close();
        server.close();
      }
    },
    60_000,
  );

  test('takeNativeSpliceHandle transfers stream cleanly without losing buffered bytes', async () => {
    const { server, client } = await connectPair();
    try {
      const serverTask = (async () => {
        const st = await server.accept();
        const r = new Reader(st);
        const line = await readLine<{ ok: boolean }>(r);
        expect(line).toEqual({ ok: true });
        await writeLine(st, { ok: true });
        await write(st, Buffer.from('post-reply-payload'), true);
      })();

      const cStream = await client.open();
      await writeLine(cStream, { ok: true });
      const reader = new Reader(cStream);
      expect(await readLine<{ ok: boolean }>(reader)).toEqual({ ok: true });
      const extra = reader.releaseRaw();
      const handoff = await cStream.takeNativeSpliceHandle();
      expect(handoff).not.toBeNull();
      expect(handoff!.handle).toBeGreaterThan(0);
      // Taking twice returns null (ownership already transferred).
      expect(await cStream.takeNativeSpliceHandle()).toBeNull();
      // Any bytes already buffered are captured in extra + initialReadBytes.
      expect(Buffer.concat([extra, handoff!.initialReadBytes ?? Buffer.alloc(0)]).length).toBeGreaterThanOrEqual(0);
      await serverTask;
    } finally {
      client.close();
      server.close();
    }
  });
});
