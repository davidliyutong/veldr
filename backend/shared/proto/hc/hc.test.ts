import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { duplexPair, type Duplex } from 'node:stream';
import { EOFError, Reader } from '#shared/lib/streamio.ts';
import { extended } from '#shared/testdata/extended.ts';
import {
  Conn,
  ERR_CLOSED,
  HCError,
  PATH_SCRIPT,
  SH_BIN,
  hasFeature,
  isolatedRun,
  probe,
  stripPath,
  validPathDir,
  withPath,
  type Hello,
} from './index.ts';
import { Queue } from './conn.ts';
import { EMPTY_BUF, HEADER_LEN, HcFramer, Kind, MAX_HELLO, MAX_PAYLOAD, MAX_QUEUED, encodeFrame, readFrame, type Frame } from './wire.ts';

const helloOK =
  '{"jsonrpc":"2.0","id":0,"result":{"generation":1,"version":"0.1.22","framed":true,"core":{"id":"c1","name":"box"},"methods":["hello"],"features":["automatic_input"]}}';

/** The core's end of a connection: answers the hello, then hands the test
 * every frame the client sends. */
class FakeCore {
  frames: Frame[] = [];
  private waiters: Array<() => void> = [];
  closed = false;
  helloRequest!: Promise<string>;

  readonly conn: Duplex;

  constructor(conn: Duplex) {
    this.conn = conn;
  }

  start(reply: string) {
    const r = new Reader(this.conn);
    this.helloRequest = (async () => {
      const line = await r.line(1 << 20);
      this.conn.write(reply + '\n');
      (async () => {
        try {
          for (let f = await readFrame(r); f; f = await readFrame(r)) {
            this.frames.push(f);
            this.wake();
          }
        } catch {
          // the client went away
        }
        this.closed = true;
        this.wake();
      })();
      return line;
    })();
  }

  private wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  async next(): Promise<Frame> {
    for (;;) {
      const f = this.frames.shift();
      if (f) return f;
      if (this.closed) throw new Error('client closed the connection');
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }

  /** The next call on channel 0. */
  async request(): Promise<{ id: number; method: string; params: string }> {
    const f = await this.next();
    expect([f.channel, f.kind]).toEqual([0, Kind.Data]);
    const m = JSON.parse(f.payload.toString());
    return { id: m.id, method: m.method, params: JSON.stringify(m.params) };
  }

  send(...frames: OutFrame[]) {
    this.conn.write(Buffer.concat(frames.map(([ch, kind, p]) => encodeFrame(ch, kind, typeof p === 'string' ? Buffer.from(p) : p))));
  }
}

type OutFrame = [number, number, (Uint8Array | string)?];

const result = (id: number, body: string): OutFrame => [0, Kind.Data, `{"jsonrpc":"2.0","id":${id},"result":${body}}`];

async function dial(reply: string): Promise<{ c: Conn; h: Hello; f: FakeCore }> {
  const [a, b] = duplexPair();
  const f = new FakeCore(b);
  f.start(reply);
  const dialing = Conn.dial(a, AbortSignal.timeout(5000));
  const req = JSON.parse(await f.helloRequest);
  expect(req).toMatchObject({ method: 'hello', params: { framed: true, generation: 1 } });
  const { conn, hello } = await dialing;
  return { c: conn, h: hello, f };
}

test('frames', async () => {
  const b = encodeFrame(7, Kind.Resize, Buffer.from([1, 2, 3, 4]));
  expect([...b]).toEqual([7, 0, 0, 0, 3, 4, 0, 0, 0, 1, 2, 3, 4]);
  const one = (bytes: Buffer) => {
    const [x, y] = duplexPair();
    x.end(bytes);
    return readFrame(new Reader(y));
  };
  expect(await one(b)).toEqual({ channel: 7, kind: Kind.Resize, payload: Buffer.from([1, 2, 3, 4]) });
  expect(await one(Buffer.alloc(0))).toBeNull();
  expect(one(b.subarray(0, 11))).rejects.toBeInstanceOf(EOFError);
  const big = Buffer.alloc(HEADER_LEN);
  big[0] = 1;
  big.writeUInt32LE(MAX_PAYLOAD + 1, 5);
  expect(one(big)).rejects.toThrow('exceeds');
});

test('hello', async () => {
  const { h, c } = await dial(helloOK);
  expect([h.version, h.core.name, hasFeature(h, 'automatic_input'), hasFeature(h, 'other')]).toEqual(['0.1.22', 'box', true, false]);
  c.close();
  const bad: Record<string, string> = {
    generation: '{"jsonrpc":"2.0","id":0,"result":{"generation":2,"framed":true}}',
    plain: '{"jsonrpc":"2.0","id":0,"result":{"generation":1,"framed":false}}',
    error: '{"jsonrpc":"2.0","id":0,"error":{"code":-32000,"message":"no","data":{"kind":"unsupported"}}}',
    garbage: 'hello',
    'too long': `{"x":"${'a'.repeat(MAX_HELLO + 1)}"}`,
  };
  for (const [name, reply] of Object.entries(bad)) {
    const err = await dial(reply).then(
      () => null,
      (e) => e,
    );
    expect([name, err !== null]).toEqual([name, true]);
    if (name === 'error') expect((err as HCError).kind).toBe('unsupported');
  }
});

test('probe asks and closes', async () => {
  const [a, b] = duplexPair();
  const f = new FakeCore(b);
  f.start('{"jsonrpc":"2.0","id":0,"result":{"generation":1,"version":"0.1.22","framed":false,"core":{"id":"c1","name":"box"}}}');
  const h = await probe(a, AbortSignal.timeout(5000));
  expect(JSON.parse(await f.helloRequest).params.framed).toBe(false);
  expect(h.version).toBe('0.1.22');
  expect(a.destroyed).toBe(true);
});

test('calls', async () => {
  const { c, f } = await dial(helloOK);
  const pa = c.call<Record<string, number>>('a');
  const pb = c.call('b');
  const ids: Record<string, number> = {};
  for (let i = 0; i < 2; i++) {
    const r = await f.request();
    expect(r.params).toBe('{}');
    ids[r.method] = r.id;
  }
  // Answered in the other order, one with an error.
  f.send([
    0,
    Kind.Data,
    `{"jsonrpc":"2.0","id":${ids.b},"error":{"code":-32000,"message":"no terminal t9","data":{"kind":"not_found","hint":"h"}}}`,
  ]);
  const e = (await pb.catch((e) => e)) as HCError;
  expect([e.kind, e.hint, e.code]).toEqual(['not_found', 'h', -32000]);
  f.send(result(ids.a, '{"n":3}'));
  expect((await pa).n).toBe(3);

  // A call given up is cancelled at the core, and its late reply dropped.
  const ac = new AbortController();
  const slow = c.call('slow', undefined, { signal: ac.signal });
  const { id } = await f.request();
  ac.abort();
  expect(slow).rejects.toThrow('aborted');
  const cancel = (await f.next()).payload.toString();
  expect(cancel).toContain('"$/cancelRequest"');
  expect(cancel).toContain(`"id":${id}`);
  f.send(result(id, '{}'));

  // The connection ending fails the calls waiting on it.
  const never = c.call('never');
  await f.request();
  f.conn.destroy();
  expect(never).rejects.toBeDefined();
  await c.done();
  expect(c.err).not.toBeNull();
  expect(c.call('x')).rejects.toBeDefined();
});

async function attach(c: Conn, f: FakeCore, reply: string, ...after: OutFrame[]) {
  const p = c.attach({ terminal: 't7', cols: 80, rows: 24, history: 100 }, { signal: AbortSignal.timeout(5000) });
  const { id, method, params } = await f.request();
  expect(method).toBe('terminal.attach');
  expect(JSON.parse(params)).toEqual({ terminal: 't7', cols: 80, rows: 24, history: 100 });
  // The reply and the first frames of the stream in one write: the channel
  // must be known before the frame behind the reply is read.
  f.send(result(id, reply), ...after);
  return p;
}

describe('streams', () => {
  test('attach', async () => {
    const { c, f } = await dial(helloOK);
    const { stream: s, attached: a } = await attach(
      c,
      f,
      '{"channel":5,"automatic_input":true,"resize_notifications":true,"terminal":{"address":"t7","state":"live","cols":80,"rows":24,"labels":{},"screen":"exact"}}',
      [5, Kind.Resize, Buffer.from([100, 0, 30, 0])],
      [5, Kind.Data, 'paint'],
    );
    expect([a.terminal.address, a.resize_notifications]).toEqual(['t7', true]);
    expect(await s.recv()).toEqual({ cols: 100, rows: 30 });
    expect(await s.recv()).toEqual({ data: Buffer.from('paint') });

    const expectFrame = async (kind: number, payload: number[] | string) => {
      const fr = await f.next();
      expect([fr.channel, fr.kind, fr.payload]).toEqual([5, kind, Buffer.from(payload as never)]);
    };
    s.ack(5);
    await expectFrame(Kind.Credit, [5, 0, 0, 0]);
    s.write(Buffer.from('ls\r'));
    await expectFrame(Kind.Data, 'ls\r');
    s.writeAutomatic(Buffer.from('\x1b[?1;2c'));
    await expectFrame(Kind.AutomaticInput, '\x1b[?1;2c');
    s.resize(120, 40);
    await expectFrame(Kind.Resize, [120, 0, 40, 0]);
    expect(() => s.resize(0, 40)).toThrow();
    expect(() => s.resize(70000, 40)).toThrow();
    s.focus(true);
    await expectFrame(Kind.Focus, [1]);
    s.facts({ bg: '#000000', cell: [8, 16] });
    await expectFrame(Kind.Facts, '{"bg":"#000000","cell":[8,16]}');

    // A stream waits without holding up calls or other streams.
    const abortRecv = new AbortController();
    const waiting = s.recv(abortRecv.signal);
    abortRecv.abort();
    await expect(waiting).rejects.toThrow();

    // The program ends: what was sent before is received, then the end.
    expect(s.exit()).toBeNull();
    f.send([5, Kind.Data, 'bye'], [5, Kind.Close, '{"reason":"exited","exit_code":3,"signal":null}']);
    expect(await s.recv()).toEqual({ data: Buffer.from('bye') });
    expect(await s.recv()).toBeNull();
    expect(s.exit()).toEqual({ reason: 'exited', exit_code: 3, signal: null });
    // Closing a stream the core ended sends nothing more.
    s.close();
    c.call('after').catch(() => {}); // answered by nobody: the connection closes below
    expect((await f.request()).method).toBe('after');
    c.close();
  });

  test('without automatic input; detaching', async () => {
    const { c, f } = await dial(helloOK);
    const { stream: s } = await attach(c, f, '{"channel":2,"terminal":{"address":"t7"}}');
    s.writeAutomatic(Buffer.from('r'));
    let fr = await f.next();
    expect([fr.kind, fr.payload.toString()]).toEqual([Kind.Data, 'r']);

    // Detaching closes the channel; output still on its way is dropped.
    s.close();
    fr = await f.next();
    expect([fr.channel, fr.kind, fr.payload.length]).toEqual([2, Kind.Close, 0]);
    f.send([2, Kind.Data, 'late'], [2, Kind.Close]);
    expect(s.recv()).rejects.toBe(ERR_CLOSED);
    s.close();
    const after = c.call('after');
    const { id, method } = await f.request(); // not a second close
    expect(method).toBe('after');
    f.send(result(id, '{}'));
    await after;
    c.close();
  });

  test('an attach given up is detached when the core attached anyway', async () => {
    const { c, f } = await dial(helloOK);
    const ac = new AbortController();
    const p = c.attach({ terminal: 't7', cols: 80, rows: 24 }, { signal: ac.signal });
    const { id } = await f.request();
    ac.abort();
    expect(p).rejects.toThrow('aborted');
    await f.next(); // $/cancelRequest
    f.send(result(id, '{"channel":9,"terminal":{"address":"t7"}}'), [9, Kind.Data, 'paint']);
    const fr = await f.next();
    expect([fr.channel, fr.kind]).toEqual([9, Kind.Close]);
    c.close();
  });

  test('a core ignoring credit is disconnected', async () => {
    const { c, f } = await dial(helloOK);
    const { stream: s } = await attach(c, f, '{"channel":3,"terminal":{"address":"t7"}}');
    const chunk = Buffer.alloc(64 << 10);
    for (let i = 0; i <= MAX_QUEUED / chunk.length; i++) f.send([3, Kind.Data, chunk]);
    const err = await c.done();
    expect(err?.message).toContain('credit');
    expect(s.recv()).rejects.toBeDefined();
  });
});

test('events', async () => {
  const { c, f } = await dial(helloOK);
  const p = c.subscribe({ labels: { app: 'x' } });
  const { id, method, params } = await f.request();
  expect([method, params]).toEqual(['events.subscribe', '{"labels":{"app":"x"}}']);
  // Lines arrive split anywhere, several to a frame.
  const lines =
    '{"jsonrpc":"2.0","method":"event","params":{"seq":42,"type":"status","terminal":"rohan/t7","data":{"status":{"state":"working"}}}}\n' +
    '{"jsonrpc":"2.0","method":"heartbeat","params":{"seq":42}}\n' +
    '{"jsonrpc":"2.0","method":"event","params":{"seq":43,"type":"doc","machine":"rohan","data":{"name":"layout","version":2}}}\n' +
    '{"jsonrpc":"2.0","method":"missed","params":{"seq":57,"terminals":[{"address":"t1","state":"live"}]}}\n';
  f.send(
    result(id, '{"channel":4,"seq":41,"terminals":[{"address":"t7","state":"live","status":{"state":"idle"}}]}'),
    [4, Kind.Data, lines.slice(0, 50)],
    [4, Kind.Data, lines.slice(50)],
  );
  const { events: e, subscribed: s } = await p;
  expect([s.seq, s.terminals?.length, s.terminals?.[0].status?.state]).toEqual([41, 1, 'idle']);
  let n = await e.recv();
  expect([n.method, n.seq, n.type, n.terminal]).toEqual(['event', 42, 'status', 'rohan/t7']);
  expect(JSON.stringify(n.data)).toContain('working');
  n = await e.recv();
  expect([n.method, n.seq]).toEqual(['heartbeat', 42]);
  n = await e.recv();
  expect([n.type, n.machine, n.terminal]).toEqual(['doc', 'rohan', '']);
  n = await e.recv();
  expect([n.method, n.seq, n.terminals?.[0].address]).toEqual(['missed', 57, 't1']);
  const credits = [await f.next(), await f.next()].map((fr) => [fr.channel, fr.kind, fr.payload.readUInt32LE(0)]);
  expect(credits).toEqual([
    [4, Kind.Credit, 50],
    [4, Kind.Credit, lines.length - 50],
  ]);
  e.close();
  const fr = await f.next();
  expect([fr.channel, fr.kind]).toEqual([4, Kind.Close]);
  expect(e.recv()).rejects.toBe(ERR_CLOSED);
  c.close();
});

test('a dial given up closes the connection', async () => {
  const [a, b] = duplexPair();
  b.resume(); // a core that never answers
  const ac = new AbortController();
  const dialing = Conn.dial(a, ac.signal);
  ac.abort();
  await expect(dialing).rejects.toThrow();
  expect(a.destroyed).toBe(true);
});

test("isolatedRun starts the program without the core's session and socket; what the core would refuse stays", () => {
  const env = ['/usr/bin/env', '-u', 'HC_SESSION', '-u', 'HC_SOCKET'];
  expect(isolatedRun({ argv: ['vim', 'a b'], cwd: '/' }, ['/bin/bash'])).toEqual({ argv: [...env, 'vim', 'a b'], cwd: '/' });
  expect(isolatedRun({ line: 'echo $HOME' }, undefined)).toEqual({ argv: [...env, 'sh', '-c', 'echo $HOME'] });
  expect(isolatedRun({ argv: [] }, ['/bin/zsh', '-l'])).toEqual({ argv: [...env, '/bin/zsh', '-l'] });
  // A node of an earlier release names no shell: the core picks it, as before.
  expect(isolatedRun({ keep: true }, undefined)).toEqual({ keep: true });
  for (const p of [{ argv: ['sh'], line: 'x' }, { argv: 'sh' }, { argv: [''] }, { argv: [1] }, { line: 5 }])
    expect(isolatedRun(p, ['/bin/sh'])).toBe(p);
});

test("isolatedRun puts the node's command directory first in PATH through the shell, which clients do not see", () => {
  const env = ['/usr/bin/env', '-u', 'HC_SESSION', '-u', 'HC_SOCKET'];
  const dir = '/home/u/.x/bin';
  const path = [SH_BIN, '-c', PATH_SCRIPT, 'sh', dir];
  expect(isolatedRun({ argv: ['vim', 'a b'] }, ['/bin/bash'], dir)).toEqual({ argv: [...env, ...path, 'vim', 'a b'] });
  expect(isolatedRun({ line: 'make' }, undefined, dir)).toEqual({ argv: [...env, ...path, 'sh', '-c', 'make'] });
  expect(isolatedRun({}, ['/bin/zsh', '-l'], dir)).toEqual({ argv: [...env, ...path, '/bin/zsh', '-l'] });
  // Without a program (a node naming no shell) the core picks it, as
  // before; a directory PATH cannot hold is not added.
  expect(isolatedRun({ keep: true }, undefined, dir)).toEqual({ keep: true });
  for (const bad of ['rel/bin', '/a:b', '/a\nb', '']) {
    expect(validPathDir(bad)).toBe(false);
    expect(isolatedRun({ argv: ['vim'] }, undefined, bad)).toEqual({ argv: [...env, 'vim'] });
  }
  expect(stripPath([...env, ...path, 'vim', 'a b'])).toEqual([...env, 'vim', 'a b']);
  expect(stripPath(withPath(['/bin/zsh'], dir))).toEqual(['/bin/zsh']);
  expect(stripPath([...env, 'vim'])).toBeUndefined();
});

extended('the PATH shell puts the directory first once and execs the program', () => {
  if (process.platform === 'win32') return;
  const run = (path: string | undefined, target: string[]) => {
    const [bin, ...args] = withPath(target, '/opt/x bin');
    return execFileSync(bin, args, { encoding: 'utf8', env: path === undefined ? {} : { PATH: path } });
  };
  expect(run('/usr/bin:/bin', ['/bin/sh', '-c', 'echo "$PATH"'])).toBe('/opt/x bin:/usr/bin:/bin\n');
  expect(run('/usr/bin:/opt/x bin:/bin', ['/bin/sh', '-c', 'echo "$PATH"'])).toBe('/usr/bin:/opt/x bin:/bin\n');
  // A program named without a path is still found when PATH was empty.
  expect(run('', ['sh', '-c', 'echo "$PATH"'])).toBe('/opt/x bin:/usr/bin:/bin\n');
  // The program gets its arguments as given.
  expect(run(undefined, ['/bin/sh', '-c', 'echo "$0" "$1"', 'a b', 'c'])).toBe('a b c\n');
});

test('Queue.pop dequeues FIFO with O(1) head pointer and compacts past >64 consumed items', async () => {
  const q = new Queue();
  // Push 200 small frames and pop 100 while interleaved with pushes to exercise compaction.
  for (let i = 0; i < 150; i++) {
    expect(q.push({ kind: Kind.Data, payload: Buffer.from(String(i)) })).toBe(true);
  }
  const got: number[] = [];
  for (let i = 0; i < 100; i++) {
    const it = await q.pop();
    expect(it).not.toBeNull();
    got.push(Number(it!.payload.toString('utf8')));
  }
  expect(got).toEqual(Array.from({ length: 100 }, (_, i) => i));
  // Compaction should have reclaimed the >64 consumed prefix slots without losing remaining items.
  const internal = q as unknown as { items: unknown[]; head: number };
  expect(internal.head).toBeLessThanOrEqual(64);
  expect(internal.items.length - internal.head).toBe(50);

  for (let i = 150; i < 200; i++) {
    expect(q.push({ kind: Kind.Data, payload: Buffer.from(String(i)) })).toBe(true);
  }
  q.end({ reason: 'exited', exit_code: 0, signal: null }, null);
  for (let i = 100; i < 200; i++) {
    const it = await q.pop();
    expect(Number(it!.payload.toString('utf8'))).toBe(i);
  }
  expect(await q.pop()).toBeNull();
  expect(internal.items.length).toBe(0);
  expect(internal.head).toBe(0);

  // discard() and end(err) reset head and drop buffered items cleanly.
  const q2 = new Queue();
  for (let i = 0; i < 10; i++) q2.push({ kind: Kind.Data, payload: Buffer.from('x') });
  await q2.pop();
  q2.discard();
  expect((q2 as unknown as { head: number; items: unknown[] }).head).toBe(0);
  q2.end(null, ERR_CLOSED);
  await expect(q2.pop()).rejects.toBe(ERR_CLOSED);
});

describe('HcFramer and event-driven Conn framing', () => {
  test('HcFramer decodes single-frame zero-copy, multi-frame shared, byte-by-byte, empty payload, and errors', () => {
    // Single large frame occupying whole chunk -> shared === false (zero-copy).
    const bigPayload = Buffer.alloc(65_527, 0x41);
    const singleChunk = encodeFrame(3, Kind.Data, bigPayload);
    expect(singleChunk.length).toBe(65_536);
    const f1 = new HcFramer();
    const got1: Array<{ frame: Frame; shared: boolean }> = [];
    f1.push(singleChunk, (frame, shared) => {
      got1.push({ frame, shared });
    });
    f1.finish();
    expect(got1).toHaveLength(1);
    expect(got1[0]!.shared).toBe(false);
    expect(got1[0]!.frame.channel).toBe(3);
    expect(got1[0]!.frame.payload.buffer).toBe(singleChunk.buffer);

    // Multi-frame chunk -> shared === true for non-empty payloads, EMPTY_BUF for zero-length.
    const multi = Buffer.concat([
      encodeFrame(1, Kind.Data, Buffer.from('abc')),
      encodeFrame(2, Kind.Close),
      encodeFrame(3, Kind.Data, Buffer.from('defg')),
    ]);
    const f2 = new HcFramer();
    const got2: Array<{ frame: Frame; shared: boolean }> = [];
    f2.push(multi, (frame, shared) => {
      got2.push({ frame, shared });
    });
    f2.finish();
    expect(got2.map((x) => [x.frame.channel, x.frame.kind, x.frame.payload.toString(), x.shared])).toEqual([
      [1, Kind.Data, 'abc', true],
      [2, Kind.Close, '', false],
      [3, Kind.Data, 'defg', true],
    ]);
    expect(got2[1]!.frame.payload).toBe(EMPTY_BUF);

    // Byte-by-byte chunking across headers and payloads.
    const f3 = new HcFramer();
    const got3: Frame[] = [];
    for (let i = 0; i < multi.length; i++) {
      f3.push(multi.subarray(i, i + 1), (frame) => {
        got3.push(frame);
      });
    }
    f3.finish();
    expect(got3.map((x) => [x.channel, x.kind, x.payload.toString()])).toEqual([
      [1, Kind.Data, 'abc'],
      [2, Kind.Close, ''],
      [3, Kind.Data, 'defg'],
    ]);

    // Truncated header and truncated payload throw EOFError(true) on finish().
    const fTruncHdr = new HcFramer();
    fTruncHdr.push(multi.subarray(0, 4), () => {});
    let truncErr: unknown;
    try {
      fTruncHdr.finish();
    } catch (e) {
      truncErr = e;
    }
    expect(truncErr).toBeInstanceOf(EOFError);
    expect((truncErr as EOFError).unexpected).toBe(true);

    const fTruncBody = new HcFramer();
    fTruncBody.push(encodeFrame(1, Kind.Data, Buffer.from('hello')).subarray(0, HEADER_LEN + 2), () => {});
    truncErr = undefined;
    try {
      fTruncBody.finish();
    } catch (e) {
      truncErr = e;
    }
    expect(truncErr).toBeInstanceOf(EOFError);
    expect((truncErr as EOFError).unexpected).toBe(true);

    // Oversized frame throws before allocating payload.
    const bad = Buffer.alloc(HEADER_LEN);
    bad.writeUInt32LE(1, 0);
    bad[4] = Kind.Data;
    bad.writeUInt32LE(MAX_PAYLOAD + 1, 5);
    expect(() => new HcFramer().push(bad, () => {})).toThrow('exceeds');

    // Returning false from onFrame stops parsing immediately.
    const fStop = new HcFramer();
    let count = 0;
    fStop.push(multi, () => {
      count++;
      return false;
    });
    expect(count).toBe(1);
  });

  test('Conn copies queued small frames from a large multi-frame chunk so slow viewers never pin 64 KiB slabs', async () => {
    const { c, f } = await dial(helloOK);
    try {
      const p = c.attach({ terminal: 't7', cols: 80, rows: 24 }, { signal: AbortSignal.timeout(5000) });
      const { id } = await f.request();
      // Pack channel-0 attach reply + small stream frame + 64 KiB padding frame on another channel in ONE chunk!
      const combined = Buffer.concat([
        encodeFrame(0, Kind.Data, Buffer.from(`{"jsonrpc":"2.0","id":${id},"result":{"channel":11,"terminal":{"address":"t7"}}}`)),
        encodeFrame(11, Kind.Data, Buffer.from('tiny-keystroke')),
        encodeFrame(99, Kind.Data, Buffer.alloc(64 * 1024, 0x7a)),
      ]);
      expect(combined.length).toBeGreaterThan(64 * 1024);
      f.conn.write(combined);

      const { stream } = await p;
      const out = await stream.recv();
      expect(out).toEqual({ data: Buffer.from('tiny-keystroke') });
      const buf = (out as { data: Buffer }).data;
      // Queued 14-byte payload must NOT pin the >64 KiB combined backing ArrayBuffer.
      expect(buf.buffer.byteLength).toBeLessThan(4096);
    } finally {
      c.close();
    }
  });

  test('Conn handles trailing bytes read ahead with hello and immediate EOF cleanly', async () => {
    // Clean EOF right after hello in one write+end.
    const [a1, b1] = duplexPair();
    const p1 = Conn.dial(a1, AbortSignal.timeout(5000));
    const r1 = new Reader(b1);
    await r1.line(1024);
    b1.end(helloOK + '\n');
    const { conn: c1 } = await p1;
    const err1 = await c1.done();
    expect(err1).toBeInstanceOf(EOFError);
    expect((err1 as EOFError).unexpected).toBe(false);

    // Truncated trailing frame coalesced right behind hello line -> unexpected EOFError(true).
    const [a2, b2] = duplexPair();
    const p2 = Conn.dial(a2, AbortSignal.timeout(5000));
    const r2 = new Reader(b2);
    await r2.line(1024);
    b2.end(Buffer.concat([Buffer.from(helloOK + '\n'), encodeFrame(1, Kind.Data, Buffer.from('abcdef')).subarray(0, 5)]));
    const { conn: c2 } = await p2;
    const err2 = await c2.done();
    expect(err2).toBeInstanceOf(EOFError);
    expect((err2 as EOFError).unexpected).toBe(true);
  });
});
