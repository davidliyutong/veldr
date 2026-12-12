import { afterAll, describe, expect, jest, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { INITIAL_WINDOW, Session, Stream, closeStream } from './yamux.ts';
import { end, Reader } from '#shared/lib/streamio.ts';
import { extended } from '#shared/testdata/extended.ts';

// xorshift32: a pattern both ends compute.
function* pattern(n: number, seed: number, size = 64 * 1024): Generator<Buffer> {
  let s = (Math.imul(seed >>> 0, 2654435761) | 1) >>> 0;
  for (let left = n; left > 0;) {
    const m = Math.min(size, left);
    const b = Buffer.allocUnsafe(m);
    for (let i = 0; i < m; i++) {
      s = (s ^ (s << 13)) >>> 0;
      s = (s ^ (s >>> 17)) >>> 0;
      s = (s ^ (s << 5)) >>> 0;
      b[i] = s & 0xff;
    }
    left -= m;
    yield b;
  }
}
const digest = (parts: Iterable<Buffer>) => {
  const h = createHash('sha256');
  let n = 0;
  for (const b of parts) {
    h.update(b);
    n += b.length;
  }
  return `${n} ${h.digest('hex')}`;
};

async function writeAll(s: Stream, parts: Iterable<Buffer>) {
  for (const b of parts) if (!s.write(b)) await new Promise((r) => s.once('drain', r));
}
/** Everything until the other end's FIN, keeping the stream writable: a
 * for-await loop would destroy the stream once it ends, which resets a
 * half-closed one (Node's destroyOnReturn). */
function readAll(s: Stream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    s.on('data', (c: Buffer) => out.push(c))
      .once('end', () => resolve(Buffer.concat(out)))
      .once('error', reject);
    s.resume();
  });
}
/** The first line of a stream, and what came after it; the stream stays
 * open and paused (leaving a for-await loop early would destroy it). */
function readLine(s: Stream): Promise<[string, Buffer]> {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const done = (line: string, rest: Buffer) => {
      s.off('data', data).off('end', end).off('error', reject);
      s.pause();
      resolve([line, rest]);
    };
    const data = (c: Buffer) => {
      acc = Buffer.concat([acc, c]);
      const i = acc.indexOf(10);
      if (i >= 0) done(acc.subarray(0, i).toString(), acc.subarray(i + 1));
    };
    const end = () => done(acc.toString(), Buffer.alloc(0));
    s.on('data', data).once('end', end).once('error', reject);
  });
}

/** Answers the client's commands (echo, sink, source). */
async function serve(s: Stream) {
  const [line, rest] = await readLine(s);
  const f = line.trim().split(/\s+/);
  if (f[0] === 'echo') {
    if (rest.length) s.write(rest);
    s.pipe(s);
  } else if (f[0] === 'sink') {
    const all = Buffer.concat([rest, await readAll(s)]);
    s.end(`${digest([all])}\n`);
  } else if (f[0] === 'source') {
    await writeAll(s, pattern(Number(f[1]), Number(f[2])));
    s.end();
  }
}
function serveAll(sess: Session) {
  (async () => {
    for (;;) {
      let s: Stream;
      try {
        s = await sess.accept();
      } catch {
        return;
      }
      serve(s).catch(() => s.destroy());
    }
  })();
}

/** The client's checks, against a server. */
async function exercise(sess: Session, size: number) {
  const echoes = await Promise.all(
    Array.from({ length: 32 }, async (_, i) => {
      const s = await sess.open();
      const n = Math.floor((size * (i + 1)) / 32);
      s.write('echo\n');
      const got = readAll(s);
      await writeAll(s, pattern(n, i));
      s.end();
      return digest([await got]) === digest(pattern(n, i));
    }),
  );
  expect(echoes.every(Boolean)).toBe(true);

  let s = await sess.open();
  s.write('sink\n');
  const answer = readLine(s);
  await writeAll(s, pattern(size, 7));
  s.end(); // a half-close: the answer still arrives
  expect((await answer)[0]).toBe(digest(pattern(size, 7)));

  s = await sess.open();
  s.end(`source ${size} 9\n`);
  expect(digest([await readAll(s)])).toBe(digest(pattern(size, 9)));

  expect(await sess.ping()).toBeGreaterThanOrEqual(0);
}

const dir = mkdtempSync(join(tmpdir(), 'yamux-'));
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A client session to a TypeScript server over a unix socket. */
async function pair(serverConfig = {}, clientConfig = {}): Promise<[Session, Session]> {
  const path = join(dir, `s${servers.length}`);
  const serverReady = Promise.withResolvers<Session>();
  const srv = createServer((c) => {
    serverReady.resolve(new Session(c, false, serverConfig));
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(path, r));
  const c = connect(path);
  await new Promise((r) => c.once('connect', r));
  const client = new Session(c, true, clientConfig);
  const server = await serverReady.promise;
  return [client, server];
}

test('a stream reset just before it is closed fails nothing (its error comes a tick later)', async () => {
  const errors: unknown[] = [];
  const onUncaught = (e: unknown) => errors.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    const st = new Duplex({
      read() {},
      write(_c, _e, cb) {
        cb();
      },
    });
    const reader = new Reader(st);
    st.destroy(new Error('stream reset'));
    reader.release();
    closeStream(st);
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  expect(errors).toEqual([]);
});

describe('TypeScript to TypeScript', () => {
  test('the receive limit is checked as soon as the data header is complete', () => {
    const conn = new Duplex({
      read() {},
      write(_chunk, _encoding, cb) {
        cb();
      },
    });
    const session = new Session(conn, false, { maxStreamWindow: INITIAL_WINDOW, keepAliveMs: 0 });
    let closed: Error | undefined;
    session.onClose((err) => (closed = err));
    const h = Buffer.alloc(12);
    h.writeUInt32BE(1, 4);
    h.writeUInt32BE(INITIAL_WINDOW + 1, 8);
    conn.emit('data', h.subarray(0, 5));
    expect(session.closed).toBe(false);
    conn.emit('data', h.subarray(5));
    expect(closed).toMatchObject({ code: 'EPROTO' });
    expect(session.closed).toBe(true);
  });

  test('a reader that takes the whole buffer at once keeps the window open', async () => {
    // Reader.exactly reads with read() and no size: it takes everything
    // buffered, a full window's worth, after Node already called _read.
    const [client, server] = await pair();
    const s = await client.open();
    const accepted = await server.accept();
    const n = 3_000_000;
    const sent = Buffer.alloc(n, 7);
    s.end(sent);
    const got = await new Reader(accepted).exactly(n);
    expect(got.equals(sent)).toBe(true);
    client.close();
  }, 10_000);

  // A stream of bulk data (program windows' frames) lets its peer send
  // more than the session's window before it reads.
  test('a grown window allows a single large write before the peer reads', async () => {
    const [client, server] = await pair();
    try {
      const s = await client.open();
      const accepted = await server.accept();
      accepted.growWindow(8 << 20);
      await client.ping(); // The window update reaches the client before the write.

      const sent = Buffer.concat([...pattern(3 << 20, 1)]);
      s.write(sent);
      await end(s);

      expect((await readAll(accepted)).equals(sent)).toBe(true);
      expect(client.closed).toBe(false);
      expect(server.closed).toBe(false);
    } finally {
      client.close();
      server.close();
    }
  }, 10_000);

  // Some 150 MiB of patterns made and digested byte by byte.
  extended(
    'echo, half-close, source',
    async () => {
      const [client, server] = await pair();
      serveAll(server);
      await exercise(client, 4 << 20);
      client.close();
    },
    60_000,
  );

  extended('a sender stops at the window until the reader reads', async () => {
    const [client, server] = await pair();
    const s = await client.open();
    const accepted = await server.accept();
    accepted.pause();
    let written = 0;
    const chunk = Buffer.alloc(64 * 1024);
    const writing = (async () => {
      for (let i = 0; i < 64; i++) {
        if (!s.write(chunk)) await new Promise((r) => s.once('drain', r));
        written += chunk.length;
      }
    })();
    await Bun.sleep(1000);
    // the window the server grew to (1 MiB) plus what the writable buffers
    expect(written).toBeLessThan(4 << 20);
    expect(written).toBeGreaterThanOrEqual(INITIAL_WINDOW);
    accepted.resume();
    await writing;
    expect(written).toBe(4 << 20);
    client.close();
  });

  test('a destroyed stream resets the other end', async () => {
    const [client, server] = await pair();
    const s = await client.open();
    s.write('x');
    const accepted = await server.accept();
    const err = new Promise<Error>((r) => accepted.once('error', r));
    s.destroy();
    expect(((await err) as NodeJS.ErrnoException).code).toBe('ECONNRESET');
    client.close();
  });

  test('streams beyond the backlog are refused', async () => {
    const [client] = await pair({ acceptBacklog: 2 });
    const streams = await Promise.all([client.open(), client.open(), client.open()]);
    const err = new Promise<Error>((r) => streams[2].once('error', r));
    streams[2].write('x');
    expect(((await err) as NodeJS.ErrnoException).code).toBe('ECONNRESET');
    client.close();
  });

  extended('destroy, reset and half-close before ACK keep the session open', async () => {
    const [client, server] = await pair({ acceptBacklog: 1 }, { streamOpenTimeoutMs: 500 });
    try {
      const cancelled = await client.open();
      cancelled.destroy();
      await client.ping(); // the server has handled the SYN and RST
      expect(server.numStreams).toBe(0);

      const waiting = await client.open();
      const refused = await client.open();
      const error = await new Promise<NodeJS.ErrnoException>((r) => refused.once('error', r));
      expect(error.code).toBe('ECONNRESET');
      expect((await server.accept()).id).toBe(waiting.id);
      await client.ping(); // the ACK reached the remaining stream

      const halfClosed = await client.open();
      halfClosed.end('request'); // the peer never accepts or acknowledges it
      await Bun.sleep(600);
      expect(await client.ping()).toBeGreaterThanOrEqual(0);
      expect(server.numStreams).toBe(2);
    } finally {
      client.close();
    }
  });

  test('SYN and RST in the same chunk while accept() awaits never throws an uncaught error', async () => {
    const conn = new Duplex({
      read() {},
      write(_chunk, _encoding, cb) {
        cb();
      },
    });
    const server = new Session(conn, false, { keepAliveMs: 0 });
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      const makeFrame = (flags: number, id: number) => {
        const b = Buffer.alloc(12);
        b[0] = 0; // version
        b[1] = 1; // T_WINDOW
        b.writeUInt16BE(flags, 2);
        b.writeUInt32BE(id, 4);
        b.writeUInt32BE(0, 8);
        return b;
      };
      // Case 1: accept() waiter attaches an error listener on microtask resume.
      const streamErrors: unknown[] = [];
      const accepted1 = server.accept().then((st) => {
        st.on('error', (e) => streamErrors.push(e));
        return st;
      });
      conn.emit('data', Buffer.concat([makeFrame(0x1 /* SYN */, 1), makeFrame(0x8 /* RST */, 1)]));
      const st1 = await accepted1;
      await new Promise((r) => setTimeout(r, 0));
      expect(st1.destroyed).toBe(true);
      expect(streamErrors.map((e) => (e as NodeJS.ErrnoException).code)).toEqual(['ECONNRESET']);

      // Case 2: accept() waiter attaches no error listener at all.
      const accepted2 = server.accept();
      conn.emit('data', Buffer.concat([makeFrame(0x1 /* SYN */, 3), makeFrame(0x8 /* RST */, 3)]));
      const st2 = await accepted2;
      await new Promise((r) => setTimeout(r, 0));
      expect(st2.destroyed).toBe(true);
      expect(server.closed).toBe(false);
    } finally {
      process.off('uncaughtException', onUncaught);
      server.close();
    }
    expect(uncaught).toEqual([]);
  });

  test('closing the session ends the streams and fails new ones', async () => {
    const [client, server] = await pair();
    const s = await client.open();
    s.write('hi');
    const accepted = await server.accept();
    const reading = readAll(accepted);
    client.close();
    expect((await reading).toString()).toBe('hi');
    expect(client.open()).rejects.toThrow('session shutdown');
  });

  test('an unanswered keepalive closes the session', async () => {
    const path = join(dir, 'silent');
    const srv = createServer(() => {}); // accepts and never answers
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(path, r));
    const c = connect(path);
    await new Promise((r) => c.once('connect', r));
    const sess = new Session(c, true, { keepAliveMs: 20, writeTimeoutMs: 50 });
    const closed = await new Promise<Error | undefined>((r) => sess.onClose(r));
    expect(closed?.message).toBe('keepalive timeout');
  });

  test('traffic-aware keepalive stays alive across >30s delayed ping replies while T_DATA/T_WINDOW arrive, and times out on true silence', async () => {
    jest.useFakeTimers();
    const flushMicrotasks = async () => {
      for (let k = 0; k < 4; k++) await Promise.resolve();
    };
    const sentFrames: Buffer[] = [];
    const conn = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        sentFrames.push(Buffer.from(chunk));
        cb();
      },
    });
    const makeWindowFrame = (flags: number, id: number, delta: number) => {
      const b = Buffer.alloc(12);
      b.writeUInt8(0, 0); // VERSION
      b.writeUInt8(1, 1); // T_WINDOW
      b.writeUInt16BE(flags, 2);
      b.writeUInt32BE(id, 4);
      b.writeUInt32BE(delta, 8);
      return b;
    };
    const makeDataFrame = (id: number, payload: Buffer) => {
      const h = Buffer.alloc(12);
      h.writeUInt8(0, 0); // VERSION
      h.writeUInt8(0, 1); // T_DATA
      h.writeUInt16BE(0, 2);
      h.writeUInt32BE(id, 4);
      h.writeUInt32BE(payload.length, 8);
      return Buffer.concat([h, payload]);
    };

    const sess = new Session(conn, true, {
      keepAliveMs: 15_000,
      writeTimeoutMs: 30_000,
      streamOpenTimeoutMs: 0,
      now: () => Date.now(),
    });
    let closeErr: Error | undefined;
    sess.onClose((e) => (closeErr = e));

    try {
      const st = await sess.open();
      // Acknowledge stream open so stream state is established.
      conn.emit('data', makeWindowFrame(0x2 /* ACK */, st.id, 0));

      // Phase 1: continuous inbound T_DATA / T_WINDOW every 10s for 60s ->
      // keepalive never even needs to send a PING and session stays alive.
      sentFrames.length = 0;
      for (let i = 0; i < 6; i++) {
        jest.advanceTimersByTime(10_000);
        await flushMicrotasks();
        conn.emit('data', i % 2 === 0 ? makeDataFrame(st.id, Buffer.alloc(16, i)) : makeWindowFrame(0, st.id, 1024));
        expect(sess.closed).toBe(false);
      }
      // Verify no PING frame (type === 2) was sent during continuous traffic.
      expect(sentFrames.some((b) => b.length >= 12 && b[1] === 2)).toBe(false);

      // Phase 2: go idle for 15s so a keepalive PING probe IS sent, then
      // saturate inbound with T_DATA/T_WINDOW without ever answering the PING
      // for 50s (> 30s writeTimeoutMs). Session must remain alive!
      jest.advanceTimersByTime(15_000);
      await flushMicrotasks();
      expect(sentFrames.some((b) => b.length >= 12 && b[1] === 2)).toBe(true);
      for (let i = 0; i < 5; i++) {
        jest.advanceTimersByTime(10_000);
        await flushMicrotasks();
        conn.emit('data', makeDataFrame(st.id, Buffer.alloc(16, 0xaa)));
        await flushMicrotasks();
        expect(sess.closed).toBe(false);
      }

      // Phase 3: genuine silence (no frames at all) -> keepalive eventually times out.
      jest.advanceTimersByTime(15_000);
      await flushMicrotasks();
      expect(sess.closed).toBe(false);
      jest.advanceTimersByTime(30_000);
      await flushMicrotasks();
      expect(sess.closed).toBe(true);
      expect(closeErr?.message).toBe('keepalive timeout');
    } finally {
      sess.close();
      jest.useRealTimers();
    }
  });
});
