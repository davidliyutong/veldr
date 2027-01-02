import { afterAll, describe, expect, jest, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, duplexPair } from 'node:stream';
import { INITIAL_WINDOW, NativeYamuxMux, Session, Stream, closeStream, createYamux } from './yamux.ts';
import { end, Reader } from '#shared/lib/streamio.ts';
import { resolveNativeAddonSync } from '#shared/native/index.ts';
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

/** One direction of a simulated link: it takes up to `absorb` bytes at once
 * (an ssh process, whose channel window takes 2 MB from the pipe before
 * the network has carried any), sends rate bytes per virtual millisecond
 * and delivers each byte delay milliseconds after it was sent. */
class Lane {
  private queue: Buffer[] = [];
  private queued = 0;
  private blocked: Array<{ chunk: Buffer; cb: () => void }> = [];
  private flying: Array<{ at: number; chunk: Buffer }> = [];
  private readonly o: { rate: number; delay: number; absorb: number };
  private readonly deliver: (b: Buffer) => void;
  constructor(o: { rate: number; delay: number; absorb: number }, deliver: (b: Buffer) => void) {
    this.o = o;
    this.deliver = deliver;
  }
  write(chunk: Buffer, cb: () => void) {
    if (this.queued >= this.o.absorb) return void this.blocked.push({ chunk, cb });
    this.queue.push(chunk);
    this.queued += chunk.length;
    cb();
  }
  step(now: number) {
    for (let budget = this.o.rate; budget > 0 && this.queue.length;) {
      const head = this.queue[0]!;
      const n = Math.min(budget, head.length);
      this.flying.push({ at: now + this.o.delay, chunk: head.subarray(0, n) });
      if (n === head.length) this.queue.shift();
      else this.queue[0] = head.subarray(n);
      this.queued -= n;
      budget -= n;
    }
    while (this.flying.length && this.flying[0]!.at <= now) this.deliver(this.flying.shift()!.chunk);
    while (this.blocked.length && this.queued < this.o.absorb) {
      const { chunk, cb } = this.blocked.shift()!;
      this.write(chunk, cb);
    }
  }
}

/** Two connected ends over Lanes; time moves only in run(). */
class Link {
  now = 0;
  readonly a: Duplex;
  readonly b: Duplex;
  private readonly lanes: Lane[];
  constructor(o: { rate: number; delay: number; absorb: number }) {
    const end = (lane: () => Lane) =>
      new Duplex({
        read() {},
        write(chunk: Buffer, _enc, cb) {
          lane().write(chunk, cb);
        },
      });
    const ab = new Lane(o, (c) => this.b.push(c));
    const ba = new Lane(o, (c) => this.a.push(c));
    this.a = end(() => ab);
    this.b = end(() => ba);
    this.lanes = [ab, ba];
  }
  /** Advances ms virtual milliseconds, or until done. */
  async run(ms: number, done = () => false) {
    for (let i = 0; i < ms && !done(); i++) {
      this.now++;
      for (const l of this.lanes) l.step(this.now);
      await new Promise((r) => setImmediate(r));
    }
  }
}

describe('over a slow link', () => {
  // A file copied to a machine while its terminal echoes a key: the key's
  // round trip waits behind the transfer's bytes queued on the way (in
  // the pipe, in ssh, on the network), not behind all of the transfer's
  // window. 1 MB/s, 20 ms each way, ssh's 2 MB channel window.
  test('a small write is not queued behind a bulk stream, which still fills the link', async () => {
    const link = new Link({ rate: 1000, delay: 20, absorb: 2 << 20 });
    const config = { keepAliveMs: 0, streamOpenTimeoutMs: 0, now: () => link.now };
    const client = new Session(link.a, true, config);
    const server = new Session(link.b, false, config);
    let writing = true;
    try {
      const echo = await client.open();
      echo.write('hi');
      const echoed: Buffer[] = [];
      echo.on('data', (c: Buffer) => echoed.push(c));
      const bulk = await client.open();
      bulk.write('x');
      const served = server.accept();
      await link.run(100);
      const echoing = await served;
      echoing.pipe(echoing);
      const sink = await server.accept();
      sink.growWindow(4 << 20); // as file copies do (fileCopy.ts)
      let received = 0;
      sink.on('data', (c: Buffer) => (received += c.length));
      await link.run(100, () => echoed.length > 0);
      expect(Buffer.concat(echoed).toString()).toBe('hi');

      const chunk = Buffer.alloc(64 * 1024, 7);
      bulk.on('error', () => {}); // the session closes under it at the end
      void (async () => {
        while (writing && !bulk.destroyed) if (!bulk.write(chunk)) await new Promise((r) => bulk.once('drain', r));
      })();
      await link.run(3000);

      // Steady state: the link is full.
      const before = received;
      await link.run(1000);
      expect(received - before).toBeGreaterThan(0.8 * 1000 * 1000);

      echoed.length = 0;
      const sent = link.now;
      echo.write('k');
      await link.run(5000, () => echoed.length > 0);
      const roundTrip = link.now - sent;
      // Two propagation delays and a bounded queue, not seconds of it.
      expect(roundTrip).toBeLessThan(150);
    } finally {
      writing = false;
      client.close();
      server.close();
    }
  }, 30_000);

  // The least round trip of before is forgotten by its age: an idle
  // session adds no samples that would push it out.
  test('after a long idle time, a route of longer round trips still fills the link', async () => {
    const lane = { rate: 1000, delay: 10, absorb: 2 << 20 };
    const link = new Link(lane);
    const config = { keepAliveMs: 0, streamOpenTimeoutMs: 0, now: () => link.now };
    const client = new Session(link.a, true, config);
    const server = new Session(link.b, false, config);
    let writing = true;
    try {
      const bulk = await client.open();
      bulk.on('error', () => {});
      bulk.write('x');
      const accepted = server.accept();
      await link.run(100);
      const sink = await accepted;
      sink.growWindow(4 << 20);
      let received = 0;
      sink.on('data', (c: Buffer) => (received += c.length));
      await link.run(100);

      link.now += 60 * 60_000;
      lane.delay = 60;
      const chunk = Buffer.alloc(64 * 1024, 7);
      void (async () => {
        while (writing && !bulk.destroyed) if (!bulk.write(chunk)) await new Promise((r) => bulk.once('drain', r));
      })();
      await link.run(3000);
      const before = received;
      await link.run(1000);
      expect(received - before).toBeGreaterThan(0.8 * 1000 * 1000);
    } finally {
      writing = false;
      client.close();
      server.close();
    }
  }, 30_000);
});

test('a connection that keeps taking writes without ever draining stays open; one that takes nothing times out', async () => {
  jest.useFakeTimers();
  const taken: Array<() => void> = [];
  const conn = new Duplex({
    writableHighWaterMark: 1,
    read() {},
    write(_chunk, _enc, cb) {
      taken.push(cb);
    },
  });
  let drains = 0;
  conn.on('drain', () => drains++);
  const sess = new Session(conn, true, { keepAliveMs: 0, streamOpenTimeoutMs: 0, writeTimeoutMs: 30_000 });
  let closeErr: Error | undefined;
  sess.onClose((e) => (closeErr = e));
  const tick = () => new Promise<void>((r) => process.nextTick(r));
  try {
    sess.sendControl(Buffer.alloc(12));
    for (let i = 0; i < 6; i++) {
      sess.sendControl(Buffer.alloc(12));
      jest.advanceTimersByTime(20_000);
      taken.shift()!();
      await tick();
      expect(sess.closed).toBe(false);
    }
    expect(drains).toBe(0);
    jest.advanceTimersByTime(30_000);
    expect(closeErr?.message).toBe('connection write timeout');
  } finally {
    sess.close();
    jest.useRealTimers();
  }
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

  test('a sender stops at the window until the reader reads', async () => {
    const [client, server] = await pair({ maxStreamWindow: INITIAL_WINDOW });
    try {
      const s = await client.open();
      const accepted = await server.accept();
      accepted.pause();
      await new Promise<void>((resolve) => s.write(Buffer.alloc(INITIAL_WINDOW), () => resolve()));
      let sent = false;
      const extra = new Promise<void>((resolve) =>
        s.write('x', () => {
          sent = true;
          resolve();
        }),
      );
      await client.ping(); // The peer has processed the entire window.
      expect(sent).toBe(false);
      accepted.resume();
      await extra;
    } finally {
      client.close();
    }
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

  test('destroy, reset and half-close before ACK keep the session open', async () => {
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

      jest.useFakeTimers();
      try {
        const halfClosed = await client.open();
        halfClosed.end('request'); // the peer never accepts or acknowledges it
        await client.ping();
        jest.advanceTimersByTime(600);
      } finally {
        jest.useRealTimers();
      }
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

const hasNativeYamux = Boolean(resolveNativeAddonSync());

describe.skipIf(!hasNativeYamux)('in-process Rust NativeYamuxMux', () => {
  test('close() still delivers a write whose callback has run', async () => {
    const [a, b] = duplexPair();
    const client = new NativeYamuxMux(a, true, { keepAliveMs: 0 });
    const server = new NativeYamuxMux(b, false, { keepAliveMs: 0 });
    const accepted = server.accept();
    const far = await client.open();
    far.write('go');
    const near = await accepted;
    const received = new Promise<string>((resolve) => far.once('data', (d) => resolve(String(d))));

    await new Promise<void>((resolve, reject) => near.write('final reply', (err) => (err ? reject(err) : resolve())));
    server.close();
    expect(server.closed).toBe(true);
    await expect(server.open()).rejects.toThrow();
    const gone = new Promise<void>((resolve) => client.onClose(() => resolve()));
    expect(await received).toBe('final reply');
    await gone;
    expect(b.destroyed).toBe(true);
  });

  extended('close() ends the connection of a peer that takes nothing', async () => {
    const conn = new Duplex({ read() {}, write() {} });
    const mux = new NativeYamuxMux(conn, true, { keepAliveMs: 0 });
    await mux.open();
    mux.close();
    expect(conn.destroyed).toBe(false);
    await new Promise((resolve) => conn.once('close', resolve));
    expect(conn.destroyed).toBe(true);
  });

  test('bidirectional streams, 512 KiB transfers, growWindow, half-close, reset, ping, and TS interop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yamux-rust-'));
    const sock = join(dir, 's.sock');
    const srv = createServer();
    try {
      await new Promise<void>((r) => srv.listen(sock, r));
      const accepted = new Promise<Duplex>((r) => srv.once('connection', r));
      const clientConn = connect(sock);
      await new Promise<void>((r) => clientConn.once('connect', r));
      const serverConn = await accepted;

      const client = createYamux(clientConn, true, { keepAliveMs: 0 });
      const server = createYamux(serverConn, false, { keepAliveMs: 0 });
      expect(client).toBeInstanceOf(NativeYamuxMux);
      expect(server).toBeInstanceOf(NativeYamuxMux);

      const rtt = await client.ping!(5_000);
      expect(rtt).toBeGreaterThanOrEqual(0);

      const big = Buffer.concat([...pattern(512 * 1024, 42)]);
      const serverEcho = (async () => {
        const st = await server.accept();
        st.growWindow?.(2 << 20);
        const got = await readAll(st as unknown as Stream);
        expect(got.equals(big)).toBe(true);
        st.end(Buffer.from('rust-yamux-ok'));
      })();

      const cStream = await client.open();
      cStream.growWindow?.(2 << 20);
      await writeAll(cStream as unknown as Stream, [big]);
      cStream.end();
      expect((await readAll(cStream as unknown as Stream)).toString()).toBe('rust-yamux-ok');
      await serverEcho;

      // Wire parity: Rust NativeYamuxMux client <-> pure-TS Session server
      const accepted2 = new Promise<Duplex>((r) => srv.once('connection', r));
      const clientConn2 = connect(sock);
      await new Promise<void>((r) => clientConn2.once('connect', r));
      const serverConn2 = await accepted2;
      const rustClient = new NativeYamuxMux(clientConn2, true, { keepAliveMs: 0 });
      const tsServer = new Session(serverConn2, false, { keepAliveMs: 0 });
      const tsEcho = (async () => {
        const st = await tsServer.accept();
        const got = await readAll(st);
        st.end(Buffer.concat([Buffer.from('ts:'), got]));
      })();
      const s2 = await rustClient.open();
      s2.end(Buffer.from('hello-interop'));
      expect((await readAll(s2 as unknown as Stream)).toString()).toBe('ts:hello-interop');
      await tsEcho;

      // Splice handle handoff
      const s3 = await rustClient.open();
      const handoff = await s3.takeNativeSpliceHandle();
      expect(handoff).not.toBeNull();
      expect(handoff!.handle).toBeGreaterThan(0);
      expect(await s3.takeNativeSpliceHandle()).toBeNull();

      rustClient.close();
      tsServer.close();
      client.close();
      server.close();
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
