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
  type QuicStdioFrame,
} from './quicmux.ts';
import { Session as Yamux, closeStream } from './yamux.ts';
import { Reader } from '#shared/lib/streamio.ts';

const SPKI_A = 'a'.repeat(64);
const SPKI_B = 'b'.repeat(64);

interface FakeHelper {
  readonly proc: QuicHelperProcess;
  readonly receivedFrames: QuicStdioFrame[];
  readonly receivedCommands: QuicCommand[];
  readonly kills: Array<NodeJS.Signals | number | undefined>;
  emitEvent(ev: QuicEvent): void;
  emitFrame(frame: QuicStdioFrame): void;
  emitRaw(buf: Uint8Array): void;
  exit(code?: number | null, signal?: NodeJS.Signals | null): void;
  endStdout(): void;
  onFrame(fn: (frame: QuicStdioFrame) => void): void;
  onCommand(fn: (cmd: QuicCommand) => void): void;
}

/** In-process fake stdio pair mimicking the native/quic Go helper. */
function makeFakeHelper(): FakeHelper {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const decoder = new QuicFrameDecoder();
  const receivedFrames: QuicStdioFrame[] = [];
  const receivedCommands: QuicCommand[] = [];
  const kills: Array<NodeJS.Signals | number | undefined> = [];
  const frameHooks: Array<(f: QuicStdioFrame) => void> = [];
  const cmdHooks: Array<(c: QuicCommand) => void> = [];

  stdin.on('data', (chunk: Buffer) => {
    decoder.push(chunk, (frame) => {
      receivedFrames.push(frame);
      for (const fn of frameHooks) fn(frame);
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
    receivedFrames,
    receivedCommands,
    kills,
    emitEvent(ev) {
      stdout.write(encodeQuicEvent(ev));
    },
    emitFrame(frame) {
      stdout.write(encodeQuicFrame(frame));
    },
    emitRaw(buf) {
      stdout.write(buf);
    },
    exit(code = 0, signal = null) {
      stdout.end();
      emitter.emit('exit', code, signal);
    },
    endStdout() {
      stdout.end();
    },
    onFrame(fn) {
      frameHooks.push(fn);
    },
    onCommand(fn) {
      cmdHooks.push(fn);
    },
  };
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
  test('start captures localSpkiSha256 (both before and after start())', async () => {
    // Ready emitted before start()
    const h1 = makeFakeHelper();
    const m1 = new QuicMux({ process: h1.proc });
    h1.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    const info1 = await m1.start();
    expect(info1).toEqual({ version: 1, spkiSha256: SPKI_A });
    expect(m1.localSpkiSha256).toBe(SPKI_A);
    m1.close();

    // Ready emitted asynchronously after start()
    const h2 = makeFakeHelper();
    const m2 = new QuicMux({ process: h2.proc });
    const starting = m2.start();
    setTimeout(() => h2.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_B }), 0);
    const info2 = await starting;
    expect(info2).toEqual({ version: 1, spkiSha256: SPKI_B });
    expect(m2.localSpkiSha256).toBe(SPKI_B);
    m2.close();
  });

  test('listen emits listening + connected (even when coalesced) and accepts remote streams', async () => {
    const h = makeFakeHelper();
    const mux = new QuicMux({ process: h.proc });
    h.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await mux.start();

    h.onCommand((cmd) => {
      if (cmd.op === 'listen') {
        // Coalesce listening + connected in a single pipe write to test race-safety
        h.emitRaw(
          Buffer.concat([
            encodeQuicEvent({ event: 'listening', port: 41234, addr: '0.0.0.0:41234', spkiSha256: SPKI_A }),
            encodeQuicEvent({ event: 'connected', remoteAddr: '192.0.2.9:55555', datagrams: true }),
          ]),
        );
      }
    });

    const res = await mux.listen({
      bind: '0.0.0.0:0',
      peerSpkiSha256: SPKI_B,
      token: 'secret-token',
      acceptTimeoutMs: 5000,
    });
    expect(res.port).toBe(41234);
    expect(res.addr).toBe('0.0.0.0:41234');
    expect(res.spkiSha256).toBe(SPKI_A);
    expect(await res.connected).toEqual({ remoteAddr: '192.0.2.9:55555', datagrams: true });
    expect(h.receivedCommands[0]).toEqual({
      op: 'listen',
      bind: '0.0.0.0:0',
      peerSpkiSha256: SPKI_B,
      token: 'secret-token',
      acceptTimeoutMs: 5000,
    });

    // Queued remote stream before accept() + awaited remote stream after accept()
    h.emitEvent({ event: 'streamOpened', streamId: 10, initiator: 'remote' });
    h.emitFrame({ type: QuicFrameType.StreamData, streamId: 10, body: Buffer.from('queued-msg') });
    h.emitFrame({ type: QuicFrameType.StreamFin, streamId: 10, body: Buffer.alloc(0) });

    const s1 = await mux.accept();
    expect(s1.id).toBe(10);
    expect((await readAll(s1)).toString()).toBe('queued-msg');

    const awaiting = mux.accept();
    h.emitEvent({ event: 'streamOpened', streamId: 14, initiator: 'remote' });
    const s2 = await awaiting;
    expect(s2.id).toBe(14);

    mux.close();
  });

  test('dial, openStream, 64 KiB write chunking, half-close, and reset', async () => {
    const h = makeFakeHelper();
    const mux = new QuicMux({ process: h.proc });
    h.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await mux.start();

    let nextStreamId = 4;
    h.onCommand((cmd) => {
      if (cmd.op === 'dial') {
        h.emitEvent({ event: 'connected', remoteAddr: cmd.addr, datagrams: true });
      } else if (cmd.op === 'openStream') {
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

    const conn = await mux.dial({
      addr: '127.0.0.1:41234',
      peerSpkiSha256: SPKI_B,
      token: 'tok-abc',
      timeoutMs: 3000,
    });
    expect(conn).toEqual({ remoteAddr: '127.0.0.1:41234', datagrams: true });

    // (1) Open stream 1, write 150 KiB -> verify <=64 KiB chunking + half-close FIN + read reply
    const s1 = await mux.open();
    expect(s1.id).toBe(4);
    const big = Buffer.alloc(150 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    await new Promise<void>((resolve, reject) => s1.end(big, (e?: Error | null) => (e ? reject(e) : resolve())));

    const dataFrames = h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamData && f.streamId === 4);
    expect(dataFrames.length).toBe(3); // 64K + 64K + 22K
    expect(dataFrames.every((f) => f.body.byteLength <= QUIC_MAX_WRITE_CHUNK)).toBe(true);
    expect(Buffer.concat(dataFrames.map((f) => f.body)).equals(big)).toBe(true);
    const finFrames = h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamFin && f.streamId === 4);
    expect(finFrames.length).toBe(1);

    // Half-close: after local end(), remote can still send reply data + FIN
    const reading = readAll(s1);
    h.emitFrame({ type: QuicFrameType.StreamData, streamId: 4, body: Buffer.from('reply-after-fin') });
    h.emitFrame({ type: QuicFrameType.StreamFin, streamId: 4, body: Buffer.alloc(0) });
    expect((await reading).toString()).toBe('reply-after-fin');
    // Cleanly finished in both directions -> NO spurious STREAM_RESET
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamReset && f.streamId === 4).length).toBe(0);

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
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamReset && f.streamId === 8).length).toBe(1);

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
    closeStream(s5);
    h.emitFrame({ type: QuicFrameType.StreamFin, streamId: s5.id, body: Buffer.alloc(0) });
    await new Promise((r) => setTimeout(r, 0));
    expect(mux.numStreams).toBe(0);

    mux.close();
  });

  test('per-stream receive credit isolates paused Stream A from Stream B, datagrams, and StreamReset without pausing stdout', async () => {
    const h = makeFakeHelper();
    const mux = new QuicMux({
      process: h.proc,
      streamCreditWindow: 8192,
      streamCreditBatch: 2048,
    });
    h.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await mux.start();
    h.onCommand((c) => c.op === 'dial' && h.emitEvent({ event: 'connected', remoteAddr: c.addr, datagrams: true }));
    await mux.dial({ addr: '127.0.0.1:4444', peerSpkiSha256: SPKI_B, token: 't' });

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
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamCredit && f.streamId === 20).length).toBe(0);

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
    const credits = h.receivedFrames
      .filter((f) => f.type === QuicFrameType.StreamCredit && f.streamId === 20)
      .map((f) => decodeQuicStreamCredit(f.body)!);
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
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamReset && f.streamId === 28).length).toBe(1);
    expect(h.proc.stdout.isPaused()).toBe(false);

    mux.close();
  });

  test('per-stream outbound credit enforces 1 KiB min charge, pauses only stalled Stream A, and resumes on STREAM_CREDIT', async () => {
    const h = makeFakeHelper();
    const mux = new QuicMux({
      process: h.proc,
      streamCreditWindow: 4096,
      streamCreditBatch: 1024,
    });
    h.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await mux.start();
    let nextId = 4;
    h.onCommand((c) => {
      if (c.op === 'dial') h.emitEvent({ event: 'connected', remoteAddr: c.addr, datagrams: true });
      if (c.op === 'openStream') {
        const sid = nextId;
        nextId += 4;
        h.emitEvent({ event: 'streamOpened', reqId: c.reqId, streamId: sid, initiator: 'local' });
      }
    });
    await mux.dial({ addr: '127.0.0.1:4444', peerSpkiSha256: SPKI_B, token: 't' });

    const streamA = await mux.open();
    const streamB = await mux.open();

    // Send 4 tiny 1-byte chunks on Stream A -> each charges 1 KiB (4096 total = full window).
    for (let i = 0; i < 4; i++) {
      await new Promise<void>((resolve, reject) => streamA.write(Buffer.from([i]), (e?: Error | null) => (e ? reject(e) : resolve())));
    }
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamData && f.streamId === streamA.id).length).toBe(4);

    // 5th tiny chunk must block waiting on Stream A credit without hitting stdin.
    let fifthDone = false;
    const fifthP = new Promise<void>((resolve, reject) =>
      streamA.write(Buffer.from([99]), (e?: Error | null) => {
        fifthDone = true;
        if (e) reject(e);
        else resolve();
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(fifthDone).toBe(false);
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamData && f.streamId === streamA.id).length).toBe(4);

    // Sibling Stream B and DATAGRAM continue writing immediately while Stream A is credit-blocked.
    await new Promise<void>((resolve, reject) =>
      streamB.write(Buffer.from('b-not-blocked'), (e?: Error | null) => (e ? reject(e) : resolve())),
    );
    expect(mux.sendDatagram(Buffer.from('dg-not-blocked'))).toBe(true);
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamData && f.streamId === streamB.id).length).toBe(1);
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.Datagram).length).toBe(1);

    // Granting 1 KiB STREAM_CREDIT to Stream A immediately unblocks the 5th chunk (re-exhausting credit).
    h.emitRaw(encodeQuicStreamCredit(streamA.id, 1024));
    await fifthP;
    expect(fifthDone).toBe(true);
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamData && f.streamId === streamA.id).length).toBe(5);

    // Block Stream A on outbound credit again, then destroy() it: STREAM_RESET must
    // fire immediately and reject the pending write without deadlocking sibling streams.
    streamA.on('error', () => {});
    let sixthErr: Error | null | undefined;
    const sixthSettled = new Promise<void>((resolve) =>
      streamA.write(Buffer.from([100]), (e?: Error | null) => {
        sixthErr = e;
        resolve();
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamData && f.streamId === streamA.id).length).toBe(5);

    streamA.destroy(new Error('cancel_write_blocked'));
    await sixthSettled;
    expect(sixthErr).toBeInstanceOf(Error);
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamReset && f.streamId === streamA.id).length).toBe(1);

    // Sibling Stream B and datagrams still work cleanly after cancelling write-blocked Stream A.
    await new Promise<void>((resolve, reject) =>
      streamB.write(Buffer.from('b-after-reset'), (e?: Error | null) => (e ? reject(e) : resolve())),
    );
    expect(mux.sendDatagram(Buffer.from('dg-after-reset'))).toBe(true);
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.StreamData && f.streamId === streamB.id).length).toBe(2);
    expect(h.receivedFrames.filter((f) => f.type === QuicFrameType.Datagram).length).toBe(2);

    mux.close();
  });

  test('RFC 9221 datagrams send, receive, unsubscribe, and respect datagrams capability', async () => {
    const h = makeFakeHelper();
    const mux = new QuicMux({ process: h.proc });
    h.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await mux.start();
    h.onCommand((c) => c.op === 'dial' && h.emitEvent({ event: 'connected', remoteAddr: c.addr, datagrams: true }));
    await mux.dial({ addr: '127.0.0.1:5000', peerSpkiSha256: SPKI_B, token: 't' });

    const received: string[] = [];
    const off = mux.onDatagram((d) => received.push(Buffer.from(d).toString('utf8')));

    expect(mux.sendDatagram(Buffer.from('ping-1'))).toBe(true);
    const sentDgrams = h.receivedFrames.filter((f) => f.type === QuicFrameType.Datagram);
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
    const h2 = makeFakeHelper();
    const mux2 = new QuicMux({ process: h2.proc });
    h2.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await mux2.start();
    h2.onCommand((c) => c.op === 'dial' && h2.emitEvent({ event: 'connected', remoteAddr: c.addr, datagrams: false }));
    await mux2.dial({ addr: '127.0.0.1:5000', peerSpkiSha256: SPKI_B, token: 't' });
    expect(mux2.sendDatagram(Buffer.from('nope'))).toBe(false);
    mux2.close();
  });

  test('dial/listen/start error and timeout kill helper cleanly', async () => {
    // (1) start() timeout kills helper
    const h1 = makeFakeHelper();
    const m1 = new QuicMux({ process: h1.proc, readyTimeoutMs: 30 });
    await expect(m1.start()).rejects.toThrow('ready timed out');
    expect(h1.kills.length).toBe(1);
    expect(m1.closed).toBe(true);

    // (2) dial() timeout kills helper
    const h2 = makeFakeHelper();
    const m2 = new QuicMux({ process: h2.proc });
    h2.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await m2.start();
    await expect(m2.dial({ addr: '127.0.0.1:9', peerSpkiSha256: SPKI_B, token: 't', timeoutMs: 30 })).rejects.toThrow('dial timed out');
    expect(h2.kills.length).toBe(1);
    expect(m2.closed).toBe(true);

    // (3) dial() error event kills helper
    const h3 = makeFakeHelper();
    const m3 = new QuicMux({ process: h3.proc });
    h3.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await m3.start();
    h3.onCommand((c) => {
      if (c.op === 'dial') h3.emitEvent({ event: 'error', code: 'auth_failed', message: 'bad token' });
    });
    const err = await m3.dial({ addr: '127.0.0.1:9', peerSpkiSha256: SPKI_B, token: 'bad' }).catch((e) => e);
    expect(err).toBeInstanceOf(QuicMuxError);
    expect((err as QuicMuxError).code).toBe('auth_failed');
    expect(h3.kills.length).toBe(1);

    // (4) listen() error before listening kills helper without unhandled rejection
    const h4 = makeFakeHelper();
    const m4 = new QuicMux({ process: h4.proc });
    h4.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await m4.start();
    h4.onCommand((c) => {
      if (c.op === 'listen') h4.emitEvent({ event: 'error', code: 'bind_failed', message: 'port in use' });
    });
    await expect(m4.listen({ peerSpkiSha256: SPKI_B, token: 't' })).rejects.toThrow('port in use');
    expect(h4.kills.length).toBe(1);

    // (5) listen() acceptTimeoutMs expiry rejects connected and kills helper
    const h5 = makeFakeHelper();
    const m5 = new QuicMux({ process: h5.proc });
    h5.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await m5.start();
    h5.onCommand((c) => {
      if (c.op === 'listen') h5.emitEvent({ event: 'listening', port: 4444, addr: '0.0.0.0:4444', spkiSha256: SPKI_A });
    });
    const listenRes = await m5.listen({ peerSpkiSha256: SPKI_B, token: 't', acceptTimeoutMs: 30 });
    await expect(listenRes.connected).rejects.toThrow('accept timed out');
    expect(h5.kills.length).toBe(1);
  });

  test('close() sends shutdown, rejects waiters, destroys streams, fires onClose once, and kills only if helper hangs', async () => {
    // Graceful helper exits when it receives shutdown -> no kill needed
    const h1 = makeFakeHelper();
    const m1 = new QuicMux({ process: h1.proc, shutdownGraceMs: 50 });
    h1.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await m1.start();
    h1.onCommand((c) => {
      if (c.op === 'dial') h1.emitEvent({ event: 'connected', remoteAddr: c.addr, datagrams: true });
      if (c.op === 'openStream' && c.reqId === 1) h1.emitEvent({ event: 'streamOpened', reqId: 1, streamId: 4, initiator: 'local' });
      if (c.op === 'shutdown') h1.exit(0);
    });
    await m1.dial({ addr: '127.0.0.1:5000', peerSpkiSha256: SPKI_B, token: 't' });

    const openStream = await m1.open();
    const pendingOpen = m1.open(); // reqId=2 never answered
    const pendingAccept = m1.accept();

    let closeCalls = 0;
    m1.onClose(() => closeCalls++);

    jest.useFakeTimers();
    m1.close();
    m1.close(); // idempotent

    await expect(pendingOpen).rejects.toThrow('quic session closed');
    await expect(pendingAccept).rejects.toThrow('quic session closed');
    expect(openStream.destroyed).toBe(true);
    expect(closeCalls).toBe(1);
    expect(h1.receivedCommands.at(-1)).toEqual({ op: 'shutdown' });

    // Late onClose callback fires immediately
    let lateCalls = 0;
    m1.onClose(() => lateCalls++);
    expect(lateCalls).toBe(1);

    jest.advanceTimersByTime(80);
    expect(h1.kills.length).toBe(0);
    jest.useRealTimers();

    // Unresponsive helper ignores shutdown -> killed after shutdownGraceMs
    const h2 = makeFakeHelper();
    const m2 = new QuicMux({ process: h2.proc, shutdownGraceMs: 25 });
    h2.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await m2.start();
    jest.useFakeTimers();
    m2.close();
    expect(h2.kills.length).toBe(0);
    jest.advanceTimersByTime(60);
    expect(h2.kills.length).toBe(1);
    jest.useRealTimers();

    // Helper-initiated closed event tears down cleanly
    const h3 = makeFakeHelper();
    const m3 = new QuicMux({ process: h3.proc });
    h3.emitEvent({ event: 'ready', version: 1, spkiSha256: SPKI_A });
    await m3.start();
    h3.onCommand((c) => c.op === 'dial' && h3.emitEvent({ event: 'connected', remoteAddr: c.addr, datagrams: false }));
    await m3.dial({ addr: '127.0.0.1:5000', peerSpkiSha256: SPKI_B, token: 't' });
    let closedErr: Error | undefined;
    m3.onClose((e) => {
      closedErr = e;
    });
    const waiting = m3.accept();
    h3.emitEvent({ event: 'closed', reason: 'idle_timeout' });
    await expect(waiting).rejects.toThrow('idle_timeout');
    expect(m3.closed).toBe(true);
    expect(closedErr?.message).toContain('idle_timeout');
  });
});
