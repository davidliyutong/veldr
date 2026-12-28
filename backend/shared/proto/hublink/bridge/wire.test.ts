import { describe, expect, it } from 'bun:test';
import { createMemoryTransportPair } from '../memory';
import { Multiplexer } from '../mux';
import { HublinkStreamPort } from '../streamport';
import { Credit, bytesStream, pump } from './flow';
import {
  AUX_BYTES,
  AUX_CHUNK,
  AUX_JSON,
  AUX_TEXT,
  MAX_BODY_CHUNK,
  TOO_BIG,
  batchedElectronPort,
  compact,
  electronPort,
  isPort,
  nodePort,
  pipePort,
  type ElectronPort,
  type NodePort,
} from './wire';

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { ignoreBOM: true });

function streamPair(maxMessage?: number) {
  const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
  let serverPort!: HublinkStreamPort;
  const responder = new Multiplexer(server, {
    role: 'responder',
    onStream: (stream) => (serverPort = new HublinkStreamPort('server', stream, maxMessage)),
  });
  const caller = new Multiplexer(client, { role: 'initiator' });
  const clientPort = new HublinkStreamPort('client', caller.openStream({ kind: 'channel' }), maxMessage);
  const flush = () => link.flushAll();
  flush();
  return { clientPort, serverPort, caller, responder, flush };
}

function fakeElectronPort() {
  const posted: unknown[] = [];
  const messageListeners: Array<(e: { data: unknown }) => void> = [];
  const closeListeners: Array<() => void> = [];
  let started = false;
  let closeCalls = 0;

  const port: ElectronPort = {
    on(event: 'message' | 'close', fn: ((e: { data: unknown }) => void) | (() => void)) {
      if (event === 'message') messageListeners.push(fn as (e: { data: unknown }) => void);
      else closeListeners.push(fn as () => void);
    },
    start() {
      started = true;
    },
    close() {
      closeCalls++;
    },
    postMessage(msg: unknown) {
      posted.push(msg);
    },
  };

  return {
    port,
    posted,
    get started() {
      return started;
    },
    get closeCalls() {
      return closeCalls;
    },
    emitMessage(data: unknown) {
      for (const fn of messageListeners) fn({ data });
    },
    emitClose() {
      for (const fn of closeListeners) fn();
    },
  };
}

function unpackRaw(msg: unknown): Array<{ aux: number; data: Uint8Array }> {
  expect(msg).toBeObject();
  const obj = msg as { t: string; b: Uint8Array };
  expect(obj.t).toBe('raw');
  expect(obj.b).toBeInstanceOf(Uint8Array);
  const b = obj.b;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: Array<{ aux: number; data: Uint8Array }> = [];
  let off = 0;
  while (off < b.byteLength) {
    const aux = b[off]!;
    const len = view.getUint32(off + 1, true);
    off += 5;
    out.push({ aux, data: b.slice(off, off + len) });
    off += len;
  }
  expect(off).toBe(b.byteLength);
  return out;
}

describe('HublinkStreamPort raw hooks', () => {
  it('delivers raw (aux, bytes) frames untouched, including late listeners before FIN', async () => {
    const { clientPort, serverPort, flush } = streamPair();
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x00]);
    const invalidJson = enc.encode('{not-json');
    const binary = new Uint8Array([1, 2, 3, 4]);

    serverPort.postRaw(AUX_TEXT, invalidUtf8);
    serverPort.postRaw(AUX_JSON, invalidJson);
    serverPort.postRaw(AUX_BYTES, binary);
    serverPort.close();
    flush();

    const frames: Array<[number, number[]]> = [];
    let closed = 0;
    clientPort.listenRaw(
      (aux, data) => frames.push([aux, [...data]]),
      () => closed++,
    );
    await Promise.resolve();
    expect(frames).toEqual([
      [AUX_TEXT, [0xff, 0xfe, 0x00]],
      [AUX_JSON, [...invalidJson]],
      [AUX_BYTES, [1, 2, 3, 4]],
    ]);
    expect(closed).toBe(1);
  });

  it('enforces limit and rejectOversize in postRaw', () => {
    const { clientPort, serverPort, flush } = streamPair(4);
    const serverSeen: unknown[] = [];
    const clientSeen: unknown[] = [];
    let clientClosed = 0;
    serverPort.listen(
      (m) => serverSeen.push(m),
      () => {},
    );
    clientPort.listen(
      (m) => clientSeen.push(m),
      () => clientClosed++,
    );

    // Client oversize text/bytes sends { t: 'oversize' } without closing.
    clientPort.postRaw(AUX_BYTES, new Uint8Array(5));
    flush();
    expect(serverSeen).toEqual([{ t: 'oversize' }]);
    expect(clientClosed).toBe(0);

    // Server oversize text/bytes sends { t: 'close', code: TOO_BIG } and closes.
    serverPort.postRaw(AUX_TEXT, enc.encode('12345'));
    flush();
    expect(clientSeen).toEqual([{ t: 'close', code: TOO_BIG, reason: 'message too big' }]);
    expect(clientClosed).toBe(1);
  });

  it('closes on oversize AUX_JSON/AUX_CHUNK in postRaw', () => {
    const { clientPort, serverPort, flush } = streamPair(4);
    let serverClosed = 0;
    serverPort.listen(
      () => {},
      () => serverClosed++,
    );
    clientPort.postRaw(AUX_CHUNK, new Uint8Array(5));
    flush();
    expect(serverClosed).toBe(1);
  });
});

describe('batchedElectronPort and pipePort', () => {
  it('recognizes Port objects with isPort and rejects raw ElectronPort', () => {
    const fake = fakeElectronPort();
    expect(isPort(fake.port)).toBe(false);
    expect(isPort(electronPort(fake.port))).toBe(true);
    expect(isPort(batchedElectronPort(fake.port))).toBe(true);
    expect(isPort(null)).toBe(false);
    expect(isPort({})).toBe(false);
  });

  it('posts a single AUX_BYTES frame directly without packing and compacts subarray slabs', async () => {
    const fake = fakeElectronPort();
    const { clientPort, serverPort, flush } = streamPair();
    pipePort(batchedElectronPort(fake.port), clientPort);

    const bytes = new Uint8Array([10, 20, 30, 40]);
    serverPort.post(bytes);
    flush();
    expect(fake.posted.length).toBe(0);

    await Promise.resolve();
    expect(fake.posted.length).toBe(1);
    expect(fake.posted[0]).toBeInstanceOf(Uint8Array);
    expect([...(fake.posted[0] as Uint8Array)]).toEqual([10, 20, 30, 40]);

    // A single AUX_BYTES frame backed by a slice of a larger slab must be compacted
    // so structured cloning over Electron MessagePort never clones the whole backing buffer.
    const fakeSub = fakeElectronPort();
    const batched = batchedElectronPort(fakeSub.port);
    const slab = new Uint8Array(1024);
    slab.set([10, 20, 30, 40], 100);
    batched.postRaw!(AUX_BYTES, slab.subarray(100, 104));
    await Promise.resolve();
    expect(fakeSub.posted.length).toBe(1);
    const posted = fakeSub.posted[0] as Uint8Array;
    expect(posted).toBeInstanceOf(Uint8Array);
    expect([...posted]).toEqual([10, 20, 30, 40]);
    expect(posted.byteOffset).toBe(0);
    expect(posted.byteLength).toBe(4);
    expect(posted.buffer.byteLength).toBe(4);
  });

  it('coalesces multi-frame bursts into one { t: "raw", b } IPC message per microtask without Main decoding', async () => {
    const fake = fakeElectronPort();
    const { clientPort, serverPort, flush } = streamPair();
    pipePort(batchedElectronPort(fake.port), clientPort);

    serverPort.post({ t: 'open', protocol: 'v1' });
    serverPort.post('你好🚀');
    serverPort.post(new Uint8Array([7, 8, 9]));
    flush();
    expect(fake.posted.length).toBe(0);

    await Promise.resolve();
    expect(fake.posted.length).toBe(1);
    const records = unpackRaw(fake.posted[0]);
    expect(records.length).toBe(3);
    expect(records[0]!.aux).toBe(AUX_JSON);
    expect(JSON.parse(dec.decode(records[0]!.data))).toEqual({ t: 'open', protocol: 'v1' });
    expect(records[1]!.aux).toBe(AUX_TEXT);
    expect(dec.decode(records[1]!.data)).toBe('你好🚀');
    expect(records[2]!.aux).toBe(AUX_BYTES);
    expect([...records[2]!.data]).toEqual([7, 8, 9]);
  });

  it('flushes eagerly at 64 KiB queued bytes and at 128 queued frames', async () => {
    const fakeBytes = fakeElectronPort();
    const p1 = streamPair();
    pipePort(batchedElectronPort(fakeBytes.port), p1.clientPort);

    // 2 x 32 KiB reaches 65_536 -> flushes synchronously before microtask!
    p1.serverPort.post(new Uint8Array(32 * 1024).fill(1));
    p1.serverPort.post(new Uint8Array(32 * 1024).fill(2));
    p1.flush();
    expect(fakeBytes.posted.length).toBe(1);
    const batch = unpackRaw(fakeBytes.posted[0]);
    expect(batch.length).toBe(2);
    expect(batch[0]!.data.byteLength).toBe(32 * 1024);
    expect(batch[1]!.data.byteLength).toBe(32 * 1024);

    // 130 tiny frames -> 128 flush synchronously, remaining 2 flush on microtask!
    const fakeFrames = fakeElectronPort();
    const p2 = streamPair();
    pipePort(batchedElectronPort(fakeFrames.port), p2.clientPort);
    for (let i = 0; i < 130; i++) p2.serverPort.post(`m${i}`);
    p2.flush();
    expect(fakeFrames.posted.length).toBe(1);
    expect(unpackRaw(fakeFrames.posted[0]).length).toBe(128);

    await Promise.resolve();
    expect(fakeFrames.posted.length).toBe(2);
    const tail = unpackRaw(fakeFrames.posted[1]);
    expect(tail.map((r) => dec.decode(r.data))).toEqual(['m128', 'm129']);
  });

  it('flushes synchronously before close() when the hub ends the stream', () => {
    const fake = fakeElectronPort();
    const events: string[] = [];
    const origPost = fake.port.postMessage;
    const origClose = fake.port.close;
    fake.port.postMessage = (m) => {
      events.push('post');
      origPost(m);
    };
    fake.port.close = () => {
      events.push('close');
      origClose();
    };

    const { clientPort, serverPort, flush } = streamPair();
    pipePort(batchedElectronPort(fake.port), clientPort);

    serverPort.post('last');
    serverPort.post({ t: 'close', code: 1000, reason: 'bye' });
    serverPort.close();
    flush();

    expect(events).toEqual(['post', 'close']);
    const records = unpackRaw(fake.posted[0]);
    expect(records.map((r) => r.aux)).toEqual([AUX_TEXT, AUX_JSON]);
    expect(dec.decode(records[0]!.data)).toBe('last');
    expect(JSON.parse(dec.decode(records[1]!.data))).toEqual({ t: 'close', code: 1000, reason: 'bye' });
  });

  it('carries a workspace restart across MessagePort before closing it', () => {
    const fake = fakeElectronPort();
    const { serverPort, clientPort, flush } = streamPair();
    pipePort(batchedElectronPort(fake.port), clientPort);
    serverPort.cancel('workspace_restarting');
    flush();
    expect(fake.posted).toEqual([{ t: 'close', code: 1012, reason: 'workspace_restarting' }]);
    expect(fake.closeCalls).toBe(1);
  });

  it('forwards reverse renderer->hub messages directly and keeps plain electronPort decoded', async () => {
    const fakeBatched = fakeElectronPort();
    const p1 = streamPair();
    const serverReceived: unknown[] = [];
    let serverClosed = 0;
    p1.serverPort.listen(
      (m) => serverReceived.push(m),
      () => serverClosed++,
    );
    pipePort(batchedElectronPort(fakeBatched.port), p1.clientPort);

    fakeBatched.emitMessage('hello');
    fakeBatched.emitMessage(new Uint8Array([4, 5]));
    fakeBatched.emitMessage({ t: 'ack', n: 5 });
    p1.flush();
    expect(serverReceived).toEqual(['hello', new Uint8Array([4, 5]), { t: 'ack', n: 5 }]);

    // Peer close discards pending outbound raw frames and closes stream cleanly.
    p1.serverPort.post('unflushed');
    p1.flush();
    fakeBatched.emitClose();
    p1.flush();
    expect(fakeBatched.posted.length).toBe(0);
    expect(fakeBatched.closeCalls).toBe(1);
    expect(serverClosed).toBe(1);

    // Plain electronPort continues delivering decoded messages (used by HubHost.channel).
    const fakePlain = fakeElectronPort();
    const p2 = streamPair();
    pipePort(electronPort(fakePlain.port), p2.clientPort);
    p2.serverPort.post({ t: 'open', protocol: '' });
    p2.serverPort.post('plain-text');
    p2.flush();
    expect(fakePlain.posted).toEqual([{ t: 'open', protocol: '' }, 'plain-text']);
  });

  it('pump skips unnecessary compact() copies for HublinkStreamPort while electronPort/nodePort compact MessagePort subviews', async () => {
    const slab = new Uint8Array(MAX_BODY_CHUNK * 2 + 17);
    for (let i = 0; i < slab.byteLength; i++) slab[i] = i & 0xff;

    const sent: Uint8Array[] = [];
    const credit = new Credit(16);
    const ok = await pump(bytesStream(slab), credit, (chunk) => sent.push(chunk));
    expect(ok).toBe(true);
    expect(sent).toHaveLength(3);
    // Zero-copy subarray views directly referencing `slab.buffer`!
    expect(sent[0]!.buffer).toBe(slab.buffer);
    expect(sent[1]!.buffer).toBe(slab.buffer);
    expect(sent[2]!.buffer).toBe(slab.buffer);

    // electronPort & nodePort still compact subviews so MessagePort never structured-clones the whole slab.
    const fakeE = fakeElectronPort();
    const ep = electronPort(fakeE.port);
    ep.post({ t: 'chunk', data: sent[2]! });
    ep.post(sent[2]!);
    const eChunk = fakeE.posted[0] as { t: string; data: Uint8Array };
    expect(eChunk.data.byteLength).toBe(17);
    expect(eChunk.data.buffer.byteLength).toBe(17);
    const eRaw = fakeE.posted[1] as Uint8Array;
    expect(eRaw.byteLength).toBe(17);
    expect(eRaw.buffer.byteLength).toBe(17);

    const nodePosted: unknown[] = [];
    const np = nodePort({
      on() {},
      close() {},
      postMessage(m) {
        nodePosted.push(m);
      },
    } satisfies NodePort);
    np.post({ t: 'chunk', data: sent[2]! });
    const nChunk = nodePosted[0] as { t: string; data: Uint8Array };
    expect(nChunk.data.byteLength).toBe(17);
    expect(nChunk.data.buffer.byteLength).toBe(17);

    // Buffer.prototype.slice() returns a zero-copy view in Node/Bun; compact() and MessagePort
    // adapters MUST detach both oversized Buffer.alloc subarrays and pooled Buffer.from views.
    const bigBuf = Buffer.alloc(1 << 20, 0x5a);
    const bufSub = bigBuf.subarray(0, 100);
    const compacted = compact(bufSub);
    expect(compacted.byteLength).toBe(100);
    expect(compacted.buffer.byteLength).toBe(100);
    expect(compacted.buffer).not.toBe(bigBuf.buffer);

    const pooled = Buffer.from('hi');
    const fakeBufPort = fakeElectronPort();
    const epBuf = electronPort(fakeBufPort.port);
    epBuf.post({ t: 'chunk', data: bufSub });
    epBuf.post(pooled);
    const epChunk = fakeBufPort.posted[0] as { t: string; data: Uint8Array };
    expect(epChunk.data.byteLength).toBe(100);
    expect(epChunk.data.buffer.byteLength).toBe(100);
    const epPooled = fakeBufPort.posted[1] as Uint8Array;
    expect(epPooled.byteLength).toBe(2);
    expect(epPooled.buffer.byteLength).toBe(2);

    const fakeBatchedBuf = fakeElectronPort();
    const bpBuf = batchedElectronPort(fakeBatchedBuf.port);
    bpBuf.postRaw!(AUX_BYTES, bufSub);
    await Promise.resolve();
    const bpPosted = fakeBatchedBuf.posted[0] as Uint8Array;
    expect(bpPosted.byteLength).toBe(100);
    expect(bpPosted.buffer.byteLength).toBe(100);
  });
});
