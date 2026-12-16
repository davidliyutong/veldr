import { afterEach, describe, expect, jest, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { duplexPair, PassThrough } from 'node:stream';
import { Op, readLine, writeLine, type Header, type Reply } from './agentproto/index.ts';
import { isStreamMux } from './mux.ts';
import {
  QUIC_FRAME_OVERHEAD,
  QUIC_MAX_FRAME_BODY,
  QUIC_MAX_WRITE_CHUNK,
  QUIC_STREAM_CREDIT_MIN_CHARGE,
  QuicFrameDecoder,
  QuicFrameType,
  QuicFramingError,
  QuicMux,
  QuicMuxError,
  decodeQuicStreamCredit,
  encodeQuicCommand,
  encodeQuicEvent,
  encodeQuicFrame,
  encodeQuicStreamCredit,
  quicStreamCreditCharge,
  type QuicCommand,
  type QuicEvent,
  type QuicHelperProcess,
  type QuicMuxOptions,
  type QuicStream,
  type QuicStdioFrame,
} from './quicmux.ts';
import { Session as Yamux, closeStream } from './yamux.ts';
import { Reader } from '#shared/lib/streamio.ts';

const SPKI_A = 'a'.repeat(64);
const SPKI_B = 'b'.repeat(64);

type FakeHelper = ReturnType<typeof makeFakeHelper>;

/** In-process fake stdio pair mimicking the native/quic Go helper. */
function makeFakeHelper() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const decoder = new QuicFrameDecoder();
  const receivedFrames: QuicStdioFrame[] = [];
  const receivedCommands: QuicCommand[] = [];
  const kills: Array<NodeJS.Signals | number | undefined> = [];
  const cmdHooks: Array<(c: QuicCommand) => void> = [];

  stdin.on('data', (chunk: Buffer) => {
    decoder.push(chunk, (frame) => {
      receivedFrames.push(frame);
      if (frame.type === QuicFrameType.Cmd) {
        const cmd = JSON.parse(Buffer.from(frame.body).toString('utf8')) as QuicCommand;
        receivedCommands.push(cmd);
        for (const fn of cmdHooks) fn(cmd);
      }
    });
  });

  const proc: QuicHelperProcess = {
    stdin,
    stdout,
    stderr,
    kill(sig) {
      kills.push(sig);
      return true;
    },
    on(event, listener) {
      emitter.on(event, listener as (...args: unknown[]) => void);
      return proc;
    },
  };

  return {
    proc,
    frames(type: QuicStdioFrame['type'], streamId?: number) {
      return receivedFrames.filter((f) => f.type === type && (streamId === undefined || f.streamId === streamId));
    },
    receivedCommands,
    kills,
    emitEvent(ev: QuicEvent) {
      stdout.write(encodeQuicEvent(ev));
    },
    emitFrame(frame: QuicStdioFrame) {
      stdout.write(encodeQuicFrame(frame));
    },
    emitRaw(buf: Uint8Array) {
      stdout.write(buf);
    },
    exit(last?: QuicEvent) {
      emitter.emit('exit', 0, null);
      stdout.end(last ? encodeQuicEvent(last) : undefined);
    },
    onCommand(fn: (cmd: QuicCommand) => void) {
      cmdHooks.push(fn);
    },
  };
}

const auth = { peerSpkiSha256: SPKI_B, token: 'tok-abc' };
const listening: QuicEvent = { event: 'listening', port: 41234, addr: '0.0.0.0:41234', spkiSha256: SPKI_A };

async function ready(options: QuicMuxOptions = {}) {
  const h = makeFakeHelper();
  const mux = new QuicMux({ ...options, process: h.proc });
  h.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
  await mux.start();
  return { h, mux };
}

async function connected(options: QuicMuxOptions = {}, datagrams = true) {
  const { h, mux } = await ready(options);
  h.onCommand((c) => c.op === 'dial' && h.emitEvent({ event: 'connected', remoteAddr: c.addr, datagrams }));
  const addr = '127.0.0.1:41234';
  expect(await mux.dial({ ...auth, addr, timeoutMs: 3000 })).toEqual({ remoteAddr: addr, datagrams });
  return { h, mux };
}

function write(stream: QuicStream, data: Buffer, final = false) {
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

describe('StreamMux & agentproto TransportUpgrade', () => {
  test('isStreamMux identifies Yamux and QuicMux and rejects raw Duplex', () => {
    const [a, b] = duplexPair();
    const ym = new Yamux(a, true, { keepAliveMs: 0 });
    const fake = makeFakeHelper();
    const qm = new QuicMux({ process: fake.proc });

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
        client_spki_sha256: SPKI_A,
        token: 'tok-123',
        accept_timeout_ms: 5000,
      },
    };
    const rep: Reply = {
      ok: true,
      transport_upgrade: {
        protocol: 'quic',
        udp_port: 44321,
        server_spki_sha256: SPKI_B,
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

describe('QuicMux binary framing', () => {
  test('encodes exact 9-byte header wire format for all frame types', () => {
    const body = Buffer.from('hello');
    const wire = encodeQuicFrame({ type: QuicFrameType.StreamData, streamId: 0x01020304, body });
    expect(wire.length).toBe(QUIC_FRAME_OVERHEAD + body.length);
    // [0..3] length = 5 + len(body)
    expect(wire.readUInt32BE(0)).toBe(5 + body.length);
    // [4] type
    expect(wire[4]).toBe(0x03);
    // [5..8] streamId
    expect(wire.readUInt32BE(5)).toBe(0x01020304);
    // [9..] body
    expect(wire.subarray(9).equals(body)).toBe(true);

    // Empty body (STREAM_FIN / STREAM_RESET) -> length = 5, total = 9
    const fin = encodeQuicFrame({ type: QuicFrameType.StreamFin, streamId: 7, body: Buffer.alloc(0) });
    expect(fin.length).toBe(9);
    expect(fin.readUInt32BE(0)).toBe(5);
    expect(fin[4]).toBe(0x04);
    expect(fin.readUInt32BE(5)).toBe(7);

    // Command JSON helper encodes type=0x01, streamId=0
    const cmdWire = encodeQuicCommand({ op: 'shutdown' });
    expect(cmdWire[4]).toBe(QuicFrameType.Cmd);
    expect(cmdWire.readUInt32BE(5)).toBe(0);
    expect(JSON.parse(cmdWire.subarray(9).toString('utf8'))).toEqual({ op: 'shutdown' });
  });

  test('decodes byte-by-byte partial chunks and coalesced multi-frame chunks', () => {
    const frames: QuicStdioFrame[] = [
      { type: QuicFrameType.Cmd, streamId: 0, body: Buffer.from('{"op":"close"}') },
      { type: QuicFrameType.StreamData, streamId: 42, body: Buffer.from([1, 2, 3, 4, 5]) },
      { type: QuicFrameType.StreamFin, streamId: 42, body: Buffer.alloc(0) },
      { type: QuicFrameType.StreamReset, streamId: 99, body: Buffer.alloc(0) },
      { type: QuicFrameType.Datagram, streamId: 0, body: Buffer.from('dgram') },
    ];
    const wire = Buffer.concat(frames.map((f) => encodeQuicFrame(f)));

    // 1 byte at a time
    const dec1 = new QuicFrameDecoder();
    const got1: QuicStdioFrame[] = [];
    for (let i = 0; i < wire.length; i++) {
      dec1.push(wire.subarray(i, i + 1), (f) => got1.push({ ...f, body: Buffer.from(f.body) }));
    }
    expect(dec1.pendingBytes).toBe(0);
    expect(got1).toEqual(frames);

    // All frames coalesced in a single chunk
    const dec2 = new QuicFrameDecoder();
    const got2: QuicStdioFrame[] = [];
    dec2.push(wire, (f) => got2.push({ ...f, body: Buffer.from(f.body) }));
    expect(dec2.pendingBytes).toBe(0);
    expect(got2).toEqual(frames);
  });

  test('accepts max 1 MiB body and rejects oversized, undersized, or unknown frames', () => {
    const maxBody = Buffer.alloc(QUIC_MAX_FRAME_BODY, 0xab);
    const wire = encodeQuicFrame({ type: QuicFrameType.StreamData, streamId: 1, body: maxBody });
    const dec = new QuicFrameDecoder();
    let decodedLen = -1;
    dec.push(wire, (f) => {
      decodedLen = f.body.byteLength;
    });
    expect(decodedLen).toBe(QUIC_MAX_FRAME_BODY);

    // Oversized encode rejected
    expect(() => encodeQuicFrame({ type: QuicFrameType.StreamData, streamId: 1, body: Buffer.alloc(QUIC_MAX_FRAME_BODY + 1) })).toThrow(
      QuicFramingError,
    );

    // Unknown frame type encode rejected
    expect(() => encodeQuicFrame({ type: 0x08 as typeof QuicFrameType.Cmd, streamId: 0, body: Buffer.alloc(0) })).toThrow(QuicFramingError);

    // STREAM_CREDIT codec round-trip and min-charge accounting
    const creditWire = encodeQuicStreamCredit(42, 256 << 10);
    expect(creditWire.length).toBe(QUIC_FRAME_OVERHEAD + 4);
    expect(creditWire[4]).toBe(QuicFrameType.StreamCredit);
    expect(creditWire.readUInt32BE(5)).toBe(42);
    expect(decodeQuicStreamCredit(creditWire.subarray(9))).toBe(256 << 10);
    expect(decodeQuicStreamCredit(Buffer.alloc(4))).toBeNull();
    expect(decodeQuicStreamCredit(Buffer.alloc(2))).toBeNull();
    expect(quicStreamCreditCharge(0)).toBe(0);
    expect(quicStreamCreditCharge(1)).toBe(QUIC_STREAM_CREDIT_MIN_CHARGE);
    expect(quicStreamCreditCharge(4096)).toBe(4096);

    // Oversized decode rejected immediately on the 4-byte length prefix alone
    const decBig = new QuicFrameDecoder();
    const bigHdr = Buffer.alloc(4);
    bigHdr.writeUInt32BE(5 + QUIC_MAX_FRAME_BODY + 1, 0);
    expect(() => decBig.push(bigHdr, () => {})).toThrow(QuicFramingError);

    // Undersized decode (length < 5) rejected immediately
    const decSmall = new QuicFrameDecoder();
    const smallHdr = Buffer.alloc(4);
    smallHdr.writeUInt32BE(4, 0);
    expect(() => decSmall.push(smallHdr, () => {})).toThrow(QuicFramingError);

    // Unknown frame type decode rejected
    const decUnknown = new QuicFrameDecoder();
    const badType = Buffer.alloc(9);
    badType.writeUInt32BE(5, 0);
    badType[4] = 0x09;
    expect(() => decUnknown.push(badType, () => {})).toThrow(QuicFramingError);
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('QuicMux lifecycle & streams', () => {
  test('start captures the identity before or after startup and shares an in-flight request', async () => {
    const { mux } = await ready();
    expect(await mux.start()).toEqual({ version: 1, spkiSha256: SPKI_A });
    expect(mux.localSpkiSha256).toBe(SPKI_A);
    mux.close();

    const h = makeFakeHelper();
    const next = new QuicMux({ process: h.proc });
    const starting = next.start();
    expect(next.start()).toBe(starting);
    h.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_B });
    expect(await starting).toEqual({ version: 1, spkiSha256: SPKI_B });
    expect(next.localSpkiSha256).toBe(SPKI_B);
    next.close();
  });

  test('listening and connection share a read, with a bounded backlog and remote half-close', async () => {
    const { h, mux } = await ready({ acceptBacklog: 1 });
    const options = { ...auth, bind: '0.0.0.0:0', acceptTimeoutMs: 5000 };
    const bound = mux.listen(options);
    const info = { remoteAddr: '192.0.2.9:55555', datagrams: true };
    h.emitRaw(Buffer.concat([encodeQuicEvent(listening), encodeQuicEvent({ event: 'connected', ...info })]));
    const res = await bound;
    expect(res).toMatchObject({ port: 41234, addr: '0.0.0.0:41234', spkiSha256: SPKI_A });
    expect(await res.connected).toEqual(info);
    expect(h.receivedCommands[0]).toEqual({ op: 'listen', ...options });

    h.emitEvent({ event: 'streamOpened', streamId: 10, initiator: 'remote' });
    h.emitFrame({ type: QuicFrameType.StreamData, streamId: 10, body: Buffer.from('queued-msg') });
    h.emitFrame({ type: QuicFrameType.StreamFin, streamId: 10, body: Buffer.alloc(0) });
    h.emitEvent({ event: 'streamOpened', streamId: 12, initiator: 'remote' });
    expect(h.frames(QuicFrameType.StreamReset, 12)).toHaveLength(1);

    const s1 = await mux.accept();
    expect(s1.id).toBe(10);
    expect((await readAll(s1)).toString()).toBe('queued-msg');
    await write(s1, Buffer.from('reply'), true);
    expect(h.frames(QuicFrameType.StreamData, 10).map((f) => Buffer.from(f.body).toString())).toEqual(['reply']);
    expect(h.frames(QuicFrameType.StreamFin, 10)).toHaveLength(1);
    expect(h.frames(QuicFrameType.StreamReset, 10)).toHaveLength(0);
    expect(mux.numStreams).toBe(0);

    const awaiting = mux.accept();
    h.emitEvent({ event: 'streamOpened', streamId: 14, initiator: 'remote' });
    expect((await awaiting).id).toBe(14);
    mux.close();
  });

  test('dial, openStream, 64 KiB write chunking, half-close, and reset', async () => {
    const { h, mux } = await connected();
    let nextStreamId = 4;
    h.onCommand((cmd) => {
      if (cmd.op === 'openStream') {
        if (cmd.reqId === 2) {
          // Per-stream error must NOT kill the session
          h.emitEvent({ event: 'error', reqId: cmd.reqId, code: 'stream_limit', message: 'too many streams' });
          return;
        }
        const streamId = nextStreamId;
        nextStreamId += 4;
        h.emitEvent({ event: 'streamOpened', reqId: cmd.reqId, streamId, initiator: 'local' });
      }
    });

    // (1) Open stream 1, write 150 KiB -> verify <=64 KiB chunking + half-close FIN + read reply
    const s1 = await mux.open();
    expect(s1.id).toBe(4);
    const big = Buffer.alloc(150 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    await write(s1, big, true);

    const dataFrames = h.frames(QuicFrameType.StreamData, 4);
    expect(dataFrames.length).toBe(3); // 64K + 64K + 22K
    expect(dataFrames.every((f) => f.body.byteLength <= QUIC_MAX_WRITE_CHUNK)).toBe(true);
    expect(Buffer.concat(dataFrames.map((f) => f.body)).equals(big)).toBe(true);
    const finFrames = h.frames(QuicFrameType.StreamFin, 4);
    expect(finFrames.length).toBe(1);

    // Half-close: after local end(), remote can still send reply data + FIN
    const reading = readAll(s1);
    h.emitFrame({ type: QuicFrameType.StreamData, streamId: 4, body: Buffer.from('reply-after-fin') });
    h.emitFrame({ type: QuicFrameType.StreamFin, streamId: 4, body: Buffer.alloc(0) });
    expect((await reading).toString()).toBe('reply-after-fin');
    // Cleanly finished in both directions -> NO spurious STREAM_RESET
    expect(h.frames(QuicFrameType.StreamReset, 4).length).toBe(0);

    // (2) Per-stream error on reqId=2 rejects open() only; session stays alive
    const err = await mux.open().catch((e) => e);
    expect(err).toBeInstanceOf(QuicMuxError);
    expect((err as QuicMuxError).code).toBe('stream_limit');
    expect(mux.closed).toBe(false);

    // (3) Local destroy(err) sends STREAM_RESET
    const s3 = await mux.open();
    expect(s3.id).toBe(8);
    s3.on('error', () => {});
    s3.destroy(new Error('aborted'));
    expect(h.frames(QuicFrameType.StreamReset, 8).length).toBe(1);

    // (4) Remote STREAM_RESET destroys accepted stream with ECONNRESET and discards unaccepted cleanly
    const s4 = await mux.open();
    expect(s4.id).toBe(12);
    const resetErr = new Promise<Error>((r) => s4.once('error', r));
    h.emitFrame({ type: QuicFrameType.StreamReset, streamId: 12, body: Buffer.alloc(0) });
    expect(((await resetErr) as QuicMuxError).code).toBe('ECONNRESET');
    expect(s4.destroyed).toBe(true);

    // Unaccepted remote stream reset: silently dropped without unhandled error
    h.emitEvent({ event: 'streamOpened', streamId: 100, initiator: 'remote' });
    h.emitFrame({ type: QuicFrameType.StreamReset, streamId: 100, body: Buffer.alloc(0) });
    expect(mux.numStreams).toBe(0);

    // closeStream() compatibility check
    const s5 = await mux.open();
    const closed = new Promise<void>((resolve) => s5.once('close', resolve));
    closeStream(s5);
    h.emitFrame({ type: QuicFrameType.StreamFin, streamId: s5.id, body: Buffer.alloc(0) });
    await closed;
    expect(mux.numStreams).toBe(0);

    mux.close();
  });

  test('per-stream receive credit isolates paused Stream A from Stream B, datagrams, and StreamReset without pausing stdout', async () => {
    const { h, mux } = await connected({ streamCreditWindow: 8192, streamCreditBatch: 2048 });
    const dgrams: string[] = [];
    mux.onDatagram((d) => dgrams.push(Buffer.from(d).toString('utf8')));

    h.emitEvent({ event: 'streamOpened', streamId: 20, initiator: 'remote' });
    h.emitEvent({ event: 'streamOpened', streamId: 24, initiator: 'remote' });
    const streamA = await mux.accept();
    const streamB = await mux.accept();
    streamA.pause();

    // Push 8 KiB onto paused Stream A -> stdout MUST NEVER pause.
    for (let i = 0; i < 4; i++) {
      h.emitFrame({ type: QuicFrameType.StreamData, streamId: 20, body: Buffer.alloc(2048, i + 1) });
    }
    expect(h.proc.stdout.isPaused()).toBe(false);
    // Zero credit granted for Stream A while paused.
    expect(h.frames(QuicFrameType.StreamCredit, 20).length).toBe(0);

    // Sibling Stream B and DATAGRAM remain completely unblocked bidirectionally.
    const bRead = readAll(streamB);
    h.emitFrame({ type: QuicFrameType.StreamData, streamId: 24, body: Buffer.from('sibling-ok') });
    h.emitFrame({ type: QuicFrameType.StreamFin, streamId: 24, body: Buffer.alloc(0) });
    h.emitFrame({ type: QuicFrameType.Datagram, streamId: 0, body: Buffer.from('dg-while-A-paused') });
    expect((await bRead).toString()).toBe('sibling-ok');
    expect(dgrams).toEqual(['dg-while-A-paused']);
    expect(mux.sendDatagram(Buffer.from('dg-out'))).toBe(true);

    // Consuming Stream A while open emits batched STREAM_CREDIT frames totaling the charged bytes.
    const aChunks: Buffer[] = [];
    let aBytes = 0;
    const aDrained = new Promise<void>((resolve) => {
      streamA.on('data', (c: Buffer) => {
        aChunks.push(c);
        aBytes += c.length;
        if (aBytes >= 8192) resolve();
      });
    });
    streamA.resume();
    await aDrained;
    const credits = h.frames(QuicFrameType.StreamCredit, 20).map((f) => decodeQuicStreamCredit(f.body)!);
    expect(credits.reduce((a, b) => a + b, 0)).toBe(8192);

    const aEnded = new Promise<void>((resolve) => streamA.once('end', resolve));
    h.emitFrame({ type: QuicFrameType.StreamFin, streamId: 20, body: Buffer.alloc(0) });
    await aEnded;
    expect(Buffer.concat(aChunks).length).toBe(8192);

    // Destroying a paused Stream C sends STREAM_RESET immediately with no deadlock.
    h.emitEvent({ event: 'streamOpened', streamId: 28, initiator: 'remote' });
    const streamC = await mux.accept();
    streamC.pause();
    h.emitFrame({ type: QuicFrameType.StreamData, streamId: 28, body: Buffer.alloc(4096, 9) });
    streamC.on('error', () => {});
    streamC.destroy(new Error('cancel_paused'));
    expect(h.frames(QuicFrameType.StreamReset, 28).length).toBe(1);
    expect(h.proc.stdout.isPaused()).toBe(false);

    mux.close();
  });

  test('small windows charge each frame, split larger writes and release blocked writers on reset', async () => {
    const { h, mux } = await connected({ streamCreditWindow: 4096, streamCreditBatch: 1024 });
    h.onCommand((c) => {
      if (c.op === 'openStream') h.emitEvent({ event: 'streamOpened', reqId: c.reqId, streamId: 4 * c.reqId, initiator: 'local' });
    });
    const a = await mux.open();
    const b = await mux.open();
    const sizes = (stream: QuicStream) => h.frames(QuicFrameType.StreamData, stream.id).map((f) => f.body.byteLength);
    for (let i = 0; i < 4; i++) await write(a, Buffer.from([i]));
    const fifth = write(a, Buffer.from([99]));
    expect(sizes(a)).toEqual([1, 1, 1, 1]);

    // B and datagrams still move while A waits for credit. A large first
    // write must send the part that fits before it can earn more credit.
    const large = write(b, Buffer.alloc(4097));
    expect(sizes(b)).toEqual([4096]);
    h.emitRaw(encodeQuicStreamCredit(b.id, 1024));
    await large;
    expect(sizes(b)).toEqual([4096, 1]);
    expect(mux.sendDatagram(Buffer.from('dg-not-blocked'))).toBe(true);
    expect(h.frames(QuicFrameType.Datagram)).toHaveLength(1);
    expect(await Promise.race([fifth, Promise.resolve('pending')])).toBe('pending');

    h.emitRaw(encodeQuicStreamCredit(a.id, 1024));
    await fifth;
    expect(sizes(a)).toEqual([1, 1, 1, 1, 1]);
    a.on('error', () => {});
    const sixth = write(a, Buffer.from([100]));
    a.destroy(new Error('cancel_write_blocked'));
    await expect(sixth).rejects.toBeInstanceOf(Error);
    expect(sizes(a)).toHaveLength(5);
    expect(h.frames(QuicFrameType.StreamReset, a.id)).toHaveLength(1);

    h.emitRaw(encodeQuicStreamCredit(b.id, 1024));
    await write(b, Buffer.from('b-after-reset'));
    expect(sizes(b)).toHaveLength(3);
    expect(mux.sendDatagram(Buffer.from('dg-after-reset'))).toBe(true);
    expect(h.frames(QuicFrameType.Datagram)).toHaveLength(2);
    mux.close();
  });

  test('a pipe drain cannot revive a cancelled write or strand its sibling', async () => {
    const { h, mux } = await connected();
    for (const streamId of [4, 8]) h.emitEvent({ event: 'streamOpened', streamId, initiator: 'remote' });
    const a = await mux.accept();
    const b = await mux.accept();
    const pipe = h.proc.stdin;
    function fillPipe() {
      pipe.cork();
      expect(mux.sendDatagram(Buffer.alloc(pipe.writableHighWaterMark))).toBe(true);
    }
    fillPipe();
    a.on('error', () => {});
    const cancelled = write(a, Buffer.from('stale'));
    const sibling = write(b, Buffer.from('live'));
    h.emitFrame({ type: QuicFrameType.StreamReset, streamId: a.id, body: Buffer.alloc(0) });
    await expect(cancelled).rejects.toMatchObject({ code: 'ECONNRESET' });
    pipe.uncork();
    await sibling;
    expect(h.frames(QuicFrameType.StreamData).map((f) => f.streamId)).toEqual([b.id]);
    expect(h.frames(QuicFrameType.StreamReset)).toHaveLength(0);

    fillPipe();
    b.on('error', () => {});
    const broken = write(b, Buffer.from('lost'));
    pipe.destroy();
    await expect(broken).rejects.toBeInstanceOf(Error);
    expect(mux.closed).toBe(true);
  });

  test('RFC 9221 datagrams send, receive, unsubscribe, and respect datagrams capability', async () => {
    const { h, mux } = await connected();
    const received: string[] = [];
    const off = mux.onDatagram((d) => received.push(Buffer.from(d).toString('utf8')));

    expect(mux.sendDatagram(Buffer.from('ping-1'))).toBe(true);
    const sentDgrams = h.frames(QuicFrameType.Datagram);
    expect(sentDgrams.length).toBe(1);
    expect(sentDgrams[0]!.streamId).toBe(0);
    expect(Buffer.from(sentDgrams[0]!.body).toString('utf8')).toBe('ping-1');

    h.emitFrame({ type: QuicFrameType.Datagram, streamId: 0, body: Buffer.from('pong-1') });
    off();
    h.emitFrame({ type: QuicFrameType.Datagram, streamId: 0, body: Buffer.from('pong-2') });
    expect(received).toEqual(['pong-1']);

    // Oversized datagram rejected
    expect(mux.sendDatagram(Buffer.alloc(QUIC_MAX_FRAME_BODY + 1))).toBe(false);

    mux.close();
    expect(mux.sendDatagram(Buffer.from('after-close'))).toBe(false);

    // When helper reports datagrams: false, sendDatagram returns false
    const { mux: mux2 } = await connected({}, false);
    expect(mux2.sendDatagram(Buffer.from('nope'))).toBe(false);
    mux2.close();
  });

  test('startup, bind and connection failures settle the current request and stop the helper', async () => {
    jest.useFakeTimers();
    async function timeout(promise: Promise<unknown>, stage: string, h: FakeHelper) {
      jest.advanceTimersByTime(30);
      await expect(promise).rejects.toThrow(`${stage} timed out`);
      expect(h.kills).toHaveLength(1);
    }

    const h = makeFakeHelper();
    const mux = new QuicMux({ process: h.proc, readyTimeoutMs: 30 });
    await timeout(mux.start(), 'ready', h);
    expect(mux.closed).toBe(true);

    const dial = await ready();
    await timeout(dial.mux.dial({ ...auth, addr: '127.0.0.1:9', timeoutMs: 30 }), 'dial', dial.h);
    expect(dial.mux.closed).toBe(true);

    const bind = await ready();
    await timeout(bind.mux.listen({ ...auth, listenTimeoutMs: 30 }), 'listen', bind.h);

    const accept = await ready();
    const bound = accept.mux.listen({ ...auth, acceptTimeoutMs: 30 });
    accept.h.emitEvent(listening);
    await timeout((await bound).connected, 'accept', accept.h);

    const denied = await ready();
    const dialing = denied.mux.dial({ ...auth, addr: '127.0.0.1:9' });
    denied.h.emitEvent({ event: 'error', code: 'auth_failed', message: 'bad token' });
    await expect(dialing).rejects.toMatchObject({ code: 'auth_failed' });
    expect(denied.h.kills).toHaveLength(1);

    const failed = await ready();
    const starting = failed.mux.listen(auth);
    failed.h.emitEvent({ event: 'error', code: 'bind_failed', message: 'port in use' });
    await expect(starting).rejects.toThrow('port in use');
    expect(failed.h.kills).toHaveLength(1);
  });

  test('a failed accept in the same read as listening rejects the published connection', async () => {
    const { h, mux } = await ready();
    const bound = mux.listen(auth);
    h.emitRaw(Buffer.concat([encodeQuicEvent(listening), encodeQuicEvent({ event: 'error', code: 'auth_failed', message: 'bad token' })]));
    await expect((await bound).connected).rejects.toMatchObject({ code: 'auth_failed' });
    expect(mux.closed).toBe(true);
    expect(h.kills).toHaveLength(1);
  });

  test('late stream opens reset only their own stream and an immediate reset reaches the waiting accept', async () => {
    jest.useFakeTimers();
    const { h, mux } = await connected({ openTimeoutMs: 30 });
    const opening = mux.open();
    jest.advanceTimersByTime(30);
    await expect(opening).rejects.toThrow('openStream 1 timed out');
    h.emitEvent({ event: 'streamOpened', streamId: 4, initiator: 'local', reqId: 1 });
    expect(h.frames(QuicFrameType.StreamReset, 4)).toHaveLength(1);

    const accepted = mux.accept().then((stream) => new Promise<Error>((resolve) => stream.once('error', resolve)));
    h.emitRaw(
      Buffer.concat([
        encodeQuicEvent({ event: 'streamOpened', streamId: 8, initiator: 'remote' }),
        encodeQuicFrame({ type: QuicFrameType.StreamReset, streamId: 8, body: Buffer.alloc(0) }),
      ]),
    );
    expect(await accepted).toMatchObject({ code: 'ECONNRESET' });
    expect(mux.numStreams).toBe(0);
    expect(mux.closed).toBe(false);
    mux.close();
  });

  test('close releases pending work once and kills only a helper past its grace period', async () => {
    const { h, mux } = await connected({ shutdownGraceMs: 50 });
    h.onCommand((c) => {
      if (c.op === 'openStream' && c.reqId === 1) h.emitEvent({ event: 'streamOpened', reqId: 1, streamId: 4, initiator: 'local' });
      if (c.op === 'shutdown') h.exit();
    });
    const stream = await mux.open();
    const opening = mux.open();
    const accepting = mux.accept();
    let calls = 0;
    mux.onClose(() => calls++);

    jest.useFakeTimers();
    mux.close();
    mux.close();
    await expect(opening).rejects.toThrow('quic session closed');
    await expect(accepting).rejects.toThrow('quic session closed');
    expect(stream.destroyed).toBe(true);
    expect(calls).toBe(1);
    expect(h.receivedCommands.at(-1)).toEqual({ op: 'shutdown' });
    mux.onClose(() => calls++);
    expect(calls).toBe(2);
    jest.advanceTimersByTime(80);
    expect(h.kills).toHaveLength(0);

    const stalled = await ready({ shutdownGraceMs: 25 });
    stalled.mux.close();
    expect(stalled.h.kills).toHaveLength(0);
    jest.advanceTimersByTime(60);
    expect(stalled.h.kills).toHaveLength(1);

    // A final buffered helper event can carry the actual reason after exit.
    const remote = await connected();
    let closedErr: Error | undefined;
    remote.mux.onClose((err) => (closedErr = err));
    const waiting = remote.mux.accept();
    remote.h.exit({ event: 'closed', reason: 'idle_timeout' });
    await expect(waiting).rejects.toThrow('idle_timeout');
    expect(remote.mux.closed).toBe(true);
    expect(closedErr?.message).toContain('idle_timeout');
    jest.advanceTimersByTime(60);
    expect(remote.h.kills).toHaveLength(0);
  });
});
