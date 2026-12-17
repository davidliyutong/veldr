import { describe, expect, test } from 'bun:test';
import {
  CancelCode,
  FRAME_HEADER_LEN,
  FrameFlag,
  FrameType,
  MAX_FRAME_PAYLOAD,
  MAX_PLAINTEXT_FRAME,
  MAX_WIRE_FRAME,
  decodeCreditPayload,
  decodeFrame,
  decodeOpenAux,
  encodeCreditPayload,
  encodeFrame,
  encodeOpenAux,
  fragmentMessage,
  lanesForKind,
} from './frame';
import { createMemoryTransportPair } from './memory';
import { MAX_PENDING_MESSAGES } from './transport';
import {
  DEFAULT_MAX_OUT_OF_ORDER_IDS,
  DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
  DEFAULT_MAX_SESSION_RECV_BYTES,
  DEFAULT_MAX_STREAM_RECV_BYTES,
  Multiplexer,
  type MuxOptions,
  type MuxStream,
  type OpenStreamOptions,
} from './mux';

const seqBytes = (len: number, seed = 1) => Uint8Array.from({ length: len }, (_, i) => (i * 13 + seed) & 0xff);

describe('L1 frame codec & fragmentation', () => {
  test('encodes stream kinds to exact fixed lanes and enforces frame bounds', () => {
    expect(lanesForKind('request')).toEqual({ init: 'control', resp: 'control' });
    expect(lanesForKind('upload')).toEqual({ init: 'bulk', resp: 'control' });
    expect(lanesForKind('download')).toEqual({ init: 'control', resp: 'bulk' });
    expect(lanesForKind('channel')).toEqual({ init: 'control', resp: 'events' });
    expect(lanesForKind('forward')).toEqual({ init: 'bulk', resp: 'bulk' });

    for (const kind of ['request', 'upload', 'download', 'channel', 'forward'] as const) {
      const aux = encodeOpenAux(kind);
      expect(decodeOpenAux(aux)).toEqual({ kind, lanes: lanesForKind(kind) });
    }
    expect(decodeOpenAux(0x0100)).toBeNull(); // reserved high bits

    // Large fragmentation keeps every frame <= MAX_PLAINTEXT_FRAME (<= 65535 with 17B overhead)
    const msg = seqBytes(200_000);
    const frames = fragmentMessage(FrameType.DATA, 1, 0, msg, MAX_FRAME_PAYLOAD, true);
    expect(frames.length).toBe(Math.ceil(msg.byteLength / MAX_FRAME_PAYLOAD));
    for (let i = 0; i < frames.length; i++) {
      expect(frames[i]!.byteLength).toBeLessThanOrEqual(MAX_PLAINTEXT_FRAME);
      expect(frames[i]!.byteLength + 17).toBeLessThanOrEqual(MAX_WIRE_FRAME);
      const d = decodeFrame(frames[i]!);
      expect((d.flags & FrameFlag.MORE) !== 0).toBe(i < frames.length - 1);
      expect((d.flags & FrameFlag.FIN) !== 0).toBe(i === frames.length - 1);
    }

    // u64be cumulative credit > 4 GiB round-trips cleanly
    const big = 0x00000003_deadbeefn;
    expect(decodeCreditPayload(encodeCreditPayload(big))).toBe(big);
  });
});

type Limits = Omit<MuxOptions, 'role' | 'onStream'>;

function manualStreams(options: Limits = {}) {
  const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
  let accepted!: MuxStream;
  const sMux = new Multiplexer(server, { role: 'responder', ...options, onStream: (stream) => (accepted = stream) });
  const { initialStreamWindow, maxFrameBytes } = options;
  const cMux = new Multiplexer(client, { role: 'initiator', initialStreamWindow, maxFrameBytes });
  function open(opts?: OpenStreamOptions) {
    const stream = cMux.openStream(opts);
    link.flushAll();
    expect(accepted.id).toBe(stream.id);
    return { stream, peer: accepted };
  }
  return { open, client, server, link, sMux };
}

function cancellations(...streams: MuxStream[]) {
  const seen: number[][] = [];
  for (const stream of streams) stream.onCancel((code) => seen.push([stream.id, code]));
  return seen;
}

function channelReplies(limits: Limits = {}) {
  const { client, server } = createMemoryTransportPair();
  const received: number[] = [];
  const sMux = new Multiplexer(server, {
    role: 'responder',
    ...limits,
    onStream(stream) {
      stream.onMessage((m) => {
        received.push(m.byteLength);
        void stream.send(Buffer.from(String(m.byteLength)), { fin: true });
      });
    },
  });
  const { initialStreamWindow, maxFrameBytes } = limits;
  const cMux = new Multiplexer(client, { role: 'initiator', initialStreamWindow, maxFrameBytes });
  const open = () => cMux.openStream({ kind: 'channel' });
  async function transfer(size: number) {
    const stream = open();
    const reply = Promise.withResolvers<string>();
    stream.onMessage((m) => reply.resolve(Buffer.from(m).toString()));
    stream.onCancel((code, reason) => reply.reject(new Error(`unexpected cancel (${code}): ${reason}`)));
    const [result] = await Promise.all([reply.promise, stream.send(seqBytes(size), { fin: true })]);
    expect(result).toBe(String(size));
    expect(received).toEqual([size]);
  }
  return { sMux, open, transfer, received };
}

describe('L1 Multiplexer', () => {
  test('delivers late FIN and cancellation once, suppressing a queued FIN on cancel', async () => {
    const { open, sMux } = manualStreams({ maxFrameBytes: 128, initialStreamWindow: 8 });
    const calls: string[] = [];
    const payload = seqBytes(260);
    const late = open({ payload, fin: true }).peer;
    expect(late.openPayload).toEqual(payload);
    late.onMessage(() => {}); // The bridge registers the message handler first.
    late.onEnd(() => calls.push('replaced'));
    late.onEnd(() => calls.push('end'));

    const cancelled = open({ fin: true }).peer;
    cancelled.onEnd(() => calls.push('cancelled end'));
    cancelled.cancel(CancelCode.REFUSED, 'first');
    cancelled.cancel();
    cancelled.onCancel(() => calls.push('replaced'));
    cancelled.onCancel((code, reason) => calls.push(`${code} ${reason}`));
    expect(calls).toEqual([]);
    await Promise.resolve();
    expect(calls).toEqual(['end', `${CancelCode.REFUSED} first`]);
    late.onEnd(() => calls.push('again'));
    cancelled.onCancel(() => calls.push('again'));
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    sMux.close();
  });

  test('fragments and reassembles multi-frame messages and rejects > maxMessageBytes', async () => {
    const { client, server, link } = createMemoryTransportPair();
    const serverGot: Uint8Array[] = [];
    const clientGot: Uint8Array[] = [];

    const limits = { maxFrameBytes: 1024, maxMessageBytes: 100_000, maxStreamRecvBytes: 200_000, maxSessionReassemblyBytes: 200_000 };
    const sMux = new Multiplexer(server, {
      role: 'responder',
      ...limits,
      onStream(st) {
        st.onMessage((m) => {
          serverGot.push(m);
          void st.send(m, { fin: true });
        });
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator', ...limits });
    const stream = cMux.openStream({ kind: 'upload' });
    const clientReceived = Promise.withResolvers<void>();
    stream.onMessage((m) => {
      clientGot.push(m);
      clientReceived.resolve();
    });

    // Rejects > maxMessageBytes locally
    await expect(stream.send(new Uint8Array(100_001))).rejects.toThrow();

    // Sends 25 KiB across ~26 fragments of <= 1024 bytes each
    const big = seqBytes(25_000, 7);
    await stream.send(big, { fin: true });
    await clientReceived.promise;

    expect(serverGot.length).toBe(1);
    expect(Buffer.from(serverGot[0]!).equals(big)).toBe(true);
    expect(clientGot.length).toBe(1);
    expect(Buffer.from(clientGot[0]!).equals(big)).toBe(true);

    // Every wire frame stayed <= 1024 bytes, upload init used bulk & response used control
    expect(link.sent.every((r) => r.bytes <= 1024)).toBe(true);
    expect(link.sent.some((r) => r.from === 'client' && r.lane === 'bulk')).toBe(true);
    expect(link.sent.some((r) => r.from === 'server' && r.lane === 'control')).toBe(true);

    cMux.close();
    sMux.close();
  });

  test('enforces bounded session reassembly buffer and cancels offending stream with OVERFLOW', () => {
    const { client, open, sMux, link } = manualStreams({
      maxFrameBytes: 512,
      maxSessionReassemblyBytes: 1000,
      maxStreamRecvBytes: 5000,
      maxSessionRecvBytes: 10_000,
    });
    const a = open();
    const b = open();
    const serverCancels = cancellations(a.peer, b.peer);
    const clientCancels = cancellations(a.stream, b.stream);
    expect(sMux.stats().openStreams).toBe(2);

    function fragment(stream: MuxStream, flags: number, bytes: number) {
      client.lanes.control.send(encodeFrame(FrameType.DATA, flags, stream.id, 0, new Uint8Array(bytes)));
      link.flushAll();
    }
    fragment(a.stream, FrameFlag.MORE, 600);
    expect(sMux.stats().sessionReassemblyBytes).toBe(600);
    fragment(b.stream, FrameFlag.MORE, 600);
    expect(serverCancels).toEqual([[b.stream.id, CancelCode.OVERFLOW]]);
    expect(clientCancels).toEqual(serverCancels);
    expect(sMux.stats().sessionReassemblyBytes).toBe(600);

    const received: number[] = [];
    a.peer.onMessage((m) => received.push(m.byteLength));
    fragment(a.stream, 0, 100);
    expect(received).toEqual([700]);
    expect(sMux.stats().sessionReassemblyBytes).toBe(0);
    sMux.close();
  });

  test('single-pipe scheduler enforces strict priority control > events > bulk, round-robin within priority, and bounded control latency', async () => {
    const { client, server, link } = createMemoryTransportPair({
      singlePipe: true,
      highWaterMark: 2048,
      lowWaterMark: 512,
      manualDelivery: true,
    });

    const receivedSizes = new Map<number, number>();
    // Intercept every wire frame sent by client to verify exact scheduling order
    const wireFrames: Array<{ type: number; streamId: number }> = [];
    link.intercept((from, _lane, msg) => {
      if (from === 'client') {
        const d = decodeFrame(msg);
        wireFrames.push({ type: d.type, streamId: d.streamId });
      }
      return msg;
    });

    const sMux = new Multiplexer(server, {
      role: 'responder',
      maxFrameBytes: 1024,
      onStream(st) {
        st.onMessage((m) => {
          receivedSizes.set(st.id, (receivedSizes.get(st.id) ?? 0) + m.byteLength);
        });
      },
    });
    const cMux = new Multiplexer(client, {
      role: 'initiator',
      maxFrameBytes: 1024,
      singlePipeBulkBurst: 2,
    });

    // Open 2 bulk streams (forward), 1 events-sending stream (explicit), 1 control stream (request)
    const bulk1 = cMux.openStream({ kind: 'forward' });
    const bulk2 = cMux.openStream({ kind: 'forward' });
    const evStream = cMux.openStream({ kind: 'request', lanes: { init: 'events', resp: 'events' } });
    const ctrlStream = cMux.openStream({ kind: 'request' });
    link.flushAll();
    wireFrames.length = 0;

    // Queue heavy bulk load on BOTH bulk streams (10 KiB each = ~20 frames total, hitting HWM immediately)
    const bulk1P = bulk1.send(seqBytes(10_000, 1));
    const bulk2P = bulk2.send(seqBytes(10_000, 2));

    // While bulk is backpressured in the pipe, enqueue events and control + PING!
    const evP = evStream.send(Buffer.from('event-1'));
    const ctrlP = ctrlStream.send(Buffer.from('ctrl-1'));
    const pingP = cMux.ping(Buffer.from('hi'));

    // Pump manual delivery + event loop turns until all sends and ping resolve
    let done = false;
    const allDone = Promise.all([bulk1P, bulk2P, evP, ctrlP, pingP]).then(() => {
      done = true;
    });
    for (let round = 0; round < 200 && (!done || link.pendingCount() > 0); round++) {
      while (link.pendingCount() > 0) {
        link.deliverNext('client', 'control');
        link.deliverNext('server', 'control');
      }
      if (!done) await new Promise((r) => setImmediate(r));
    }
    await allDone;

    const pingIdx = wireFrames.findIndex((f) => f.type === FrameType.PING);
    const ctrlIdx = wireFrames.findIndex((f) => f.streamId === ctrlStream.id);
    const evIdx = wireFrames.findIndex((f) => f.streamId === evStream.id);
    const bulkDataIndices = wireFrames.map((f, i) => (f.streamId === bulk1.id || f.streamId === bulk2.id ? i : -1)).filter((i) => i >= 0);

    // Latency upper bound: PING and control complete within at most 4 frames (at most 2 in-flight bulk + control)!
    expect(pingIdx).toBeGreaterThanOrEqual(0);
    expect(pingIdx).toBeLessThanOrEqual(3);
    expect(ctrlIdx).toBeGreaterThan(pingIdx);
    expect(ctrlIdx).toBeLessThanOrEqual(4);
    // Strict priority: control < events < remaining bulk
    expect(evIdx).toBeGreaterThan(ctrlIdx);
    expect(evIdx).toBeLessThan(bulkDataIndices[bulkDataIndices.length - 1]!);

    // Round-robin within same priority (bulk1 and bulk2 alternate!)
    const afterEvBulk = wireFrames
      .slice(evIdx + 1)
      .filter((f) => f.streamId === bulk1.id || f.streamId === bulk2.id)
      .map((f) => f.streamId);
    expect(afterEvBulk.length).toBeGreaterThanOrEqual(4);
    expect(afterEvBulk[0]).not.toBe(afterEvBulk[1]);
    expect(afterEvBulk[1]).not.toBe(afterEvBulk[2]);

    expect(receivedSizes.get(bulk1.id)).toBe(10_000);
    expect(receivedSizes.get(bulk2.id)).toBe(10_000);
    expect(receivedSizes.get(ctrlStream.id)).toBe(6);
    expect(receivedSizes.get(evStream.id)).toBe(7);

    cMux.close();
    sMux.close();
  });

  test('handles cancel-before-open without echoing CANCEL and drops frames arriving after cancel', () => {
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    const acceptedIds: number[] = [];
    const receivedData: number[] = [];
    const serverCancels: number[] = [];
    link.intercept((from, _lane, msg) => {
      if (from === 'server') {
        const d = decodeFrame(msg);
        if (d.type === FrameType.CANCEL) serverCancels.push(d.streamId);
      }
      return msg;
    });

    const sMux = new Multiplexer(server, {
      role: 'responder',
      onStream(st) {
        acceptedIds.push(st.id);
        st.onMessage(() => receivedData.push(st.id));
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator' });

    // Open stream 1 on bulk (`upload`), queue data on bulk, then immediately cancel on control!
    const s1 = cMux.openStream({ kind: 'upload', payload: Buffer.from('meta') });
    s1.trySend(Buffer.from('bulk-data-1'));
    s1.cancel(CancelCode.CANCELLED, 'changed mind');

    // Deliver control (CANCEL for stream 1) BEFORE bulk (OPEN + DATA for stream 1)!
    link.flushLane('client', 'control');

    // Now deliver bulk (OPEN + DATA for stream 1): OPEN must be ignored, DATA dropped, and no CANCEL echoed back!
    link.flushLane('client', 'bulk');
    link.flushLane('server', 'control');
    expect(acceptedIds).toEqual([]);
    expect(receivedData).toEqual([]);
    expect(serverCancels).toEqual([]);
    expect(sMux.stats().openStreams).toBe(0);

    // Pre-open CANCELs on high odd IDs mark them seen so late OPEN + DATA are ignored without echoing CANCEL.
    const preOpenIds = [1001, 1003, 1005, 1007, 1009];
    for (const fakeId of preOpenIds) {
      client.lanes.control.send(encodeFrame(FrameType.CANCEL, 0, fakeId, CancelCode.CANCELLED));
    }
    link.flushLane('client', 'control');

    for (const id of preOpenIds) {
      client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, id, encodeOpenAux('upload'), Buffer.from('late')));
      client.lanes.bulk.send(encodeFrame(FrameType.DATA, 0, id, 0, Buffer.from('late-data')));
    }
    link.flushLane('client', 'bulk');
    link.flushLane('server', 'control');
    expect(acceptedIds).toEqual([]);
    expect(receivedData).toEqual([]);
    expect(serverCancels).toEqual([]);

    // Frames arriving on bulk AFTER an already-open stream is cancelled on control are dropped cleanly
    const sLive = cMux.openStream({ kind: 'upload' }); // id 3 (distinct from high forged IDs)
    link.flushAll();
    expect(acceptedIds).toEqual([3]);

    // Queue data on bulk, cancel on control, deliver control first, then stale bulk data
    sLive.trySend(Buffer.from('stale-after-cancel'));
    sLive.cancel();
    link.flushLane('client', 'control');
    expect(sMux.stats().openStreams).toBe(0);
    link.flushLane('client', 'bulk');
    expect(receivedData).toEqual([]);
    expect(serverCancels).toEqual([]);
    expect(sMux.closed).toBe(false);

    // Attempting to reuse already-seen stream ID 3 is ignored (never calls onStream twice)
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, 3, encodeOpenAux('upload'), Buffer.from('reuse')));
    link.flushAll();
    expect(acceptedIds).toEqual([3]);
    expect(serverCancels).toEqual([]);

    cMux.close();
    sMux.close();
  });

  test('cancelling a stream whose OPEN was never sent fills the peer ID hole instead of stalling the watermark', () => {
    const { client, server, link } = createMemoryTransportPair({
      singlePipe: true,
      highWaterMark: 1,
      manualDelivery: true,
    });
    const acceptedIds: number[] = [];
    const sMux = new Multiplexer(server, {
      role: 'responder',
      onStream(st) {
        if (acceptedIds.length < 4) acceptedIds.push(st.id);
        st.end();
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator' });

    // Stream A's OPEN saturates highWaterMark: 1 and blocks the single-pipe writer.
    const streamA = cMux.openStream({ kind: 'request' });
    expect(link.pendingCount('client', 'control')).toBe(1);
    // Stream B's OPEN stays queued behind the blocked writer and is dropped on cancel,
    // while CANCEL is still sent so the responder fills the stream ID hole.
    const streamB = cMux.openStream({ kind: 'request' });
    streamB.cancel(CancelCode.CANCELLED, 'cancelled before open sent');
    link.flushAll();
    expect(acceptedIds).toEqual([streamA.id]);

    // Opening > DEFAULT_MAX_OUT_OF_ORDER_IDS (65536) subsequent streams must not trip
    // the out-of-order ID limit and close the session.
    const followUpStreams = DEFAULT_MAX_OUT_OF_ORDER_IDS + 1;
    for (let i = 0; i < followUpStreams; i++) {
      cMux.openStream({ kind: 'request', fin: true });
      link.flushAll();
    }

    expect(cMux.closed).toBe(false);
    expect(sMux.closed).toBe(false);
    expect(cMux.stats().openStreams).toBe(1);
    expect(sMux.stats().openStreams).toBe(1);

    cMux.close();
    sMux.close();
  });

  test('enforces per-stream and per-session recv buffer caps with OVERFLOW while keeping sibling streams healthy', () => {
    const { open, link, sMux } = manualStreams({
      initialStreamWindow: 10_000,
      maxStreamRecvBytes: 1500,
      maxSessionRecvBytes: 2200,
    });
    const a = open();
    const b = open();
    const c = open();
    for (const { peer } of [a, b, c]) peer.pause();
    const late = open();
    const serverCancels = cancellations(a.peer, b.peer, c.peer, late.peer);
    const clientCancels = cancellations(a.stream, b.stream, c.stream, late.stream);

    a.stream.trySend(new Uint8Array(1000));
    link.flushAll();
    expect(a.peer.recvBufferedBytes).toBe(1000);
    a.stream.trySend(new Uint8Array(600));
    link.flushAll();
    expect(serverCancels).toEqual([[a.stream.id, CancelCode.OVERFLOW]]);
    expect(clientCancels).toEqual(serverCancels);
    expect(sMux.stats().sessionRecvBytes).toBe(0);

    // The second buffered body fits on its stream but exceeds the session cap.
    b.stream.trySend(new Uint8Array(1200), { fin: true });
    link.flushAll();
    expect(sMux.stats().sessionRecvBytes).toBe(1200);
    c.stream.trySend(new Uint8Array(1200));
    link.flushAll();
    // Without a listener even empty messages need a queue entry.
    const empty = new Uint8Array();
    for (let i = 0; i < MAX_PENDING_MESSAGES; i++) late.stream.trySend(empty);
    link.flushAll();
    expect(late.peer.closed).toBe(false);
    late.stream.trySend(empty);
    link.flushAll();
    expect(serverCancels).toEqual([
      [a.stream.id, CancelCode.OVERFLOW],
      [c.stream.id, CancelCode.OVERFLOW],
      [late.stream.id, CancelCode.OVERFLOW],
    ]);
    expect(clientCancels).toEqual(serverCancels);
    expect(sMux.stats().sessionRecvBytes).toBe(1200);

    const received: Array<number | string> = [];
    b.peer.onMessage((m) => received.push(m.byteLength));
    b.peer.onEnd(() => received.push('end'));
    b.peer.end();
    link.flushAll();
    expect(sMux.stats().openStreams).toBe(1);
    expect(received).toEqual([]);
    b.peer.resume();
    expect(received).toEqual([1200, 'end']);
    expect(sMux.stats()).toMatchObject({ sessionRecvBytes: 0, openStreams: 0 });
    sMux.close();
  });

  test('flow credits are cumulative and monotonic even when arriving out of order', async () => {
    const { open, link, server, sMux } = manualStreams({ initialStreamWindow: 1000 });
    const { stream, peer } = open({ kind: 'upload' });
    peer.pause();
    const sent = stream.send(seqBytes(2500));
    stream.end();
    link.flushAll();
    expect(peer.recvBufferedBytes).toBe(1000);
    expect(await Promise.race([sent, Promise.resolve('pending')])).toBe('pending');

    // The stale credit must not shrink the window before delivery resumes.
    for (const credit of [2500n, 1500n]) {
      server.lanes.control.send(encodeFrame(FrameType.CREDIT, 0, stream.id, 0, encodeCreditPayload(credit)));
    }
    const received: Array<number | string> = [];
    peer.onMessage((m) => received.push(m.byteLength));
    peer.onEnd(() => received.push('end'));
    peer.resume();
    link.flushLane('server', 'control');
    link.flushLane('client', 'bulk');
    // The final bytes used all remaining credit. FIN still arrives.
    expect(received).toEqual([2500, 'end']);
    await sent;
    sMux.close();
  });

  test('per-lane backpressure pauses only the saturated lane on multi-lane transport', () => {
    const { client, server, link } = createMemoryTransportPair({
      highWaterMark: 1000,
      lowWaterMark: 200,
      manualDelivery: true,
    });
    const ctrlGot: string[] = [];
    const bulkGot: number[] = [];

    const sMux = new Multiplexer(server, {
      role: 'responder',
      maxFrameBytes: 600,
      onStream(st) {
        st.onMessage((m) => {
          if (st.kind === 'request') ctrlGot.push(Buffer.from(m).toString());
          else bulkGot.push(m.byteLength);
        });
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator', maxFrameBytes: 600 });

    const bulk = cMux.openStream({ kind: 'forward' });
    const ctrl = cMux.openStream({ kind: 'request' });
    link.flushAll();

    // Saturate bulk lane past highWaterMark (1000) without delivering bulk
    void bulk.send(seqBytes(3000));
    expect(link.bufferedAmount('client', 'bulk')).toBeGreaterThanOrEqual(1000);

    // Control lane continues sending & delivering freely while bulk is paused!
    void ctrl.send(Buffer.from('urgent'));
    link.flushLane('client', 'control');
    expect(ctrlGot).toEqual(['urgent']);
    expect(bulkGot).toEqual([]);

    // Now drain bulk lane -> paused bulk resumes and finishes completely!
    link.flushAll();
    expect(bulkGot).toEqual([3000]);

    cMux.close();
    sMux.close();
  });

  test('ping/pong and goaway work cleanly across sessions', async () => {
    const { client, server } = createMemoryTransportPair();
    const clientClosed = Promise.withResolvers<string>();
    const serverClosed = Promise.withResolvers<string>();
    const sMux = new Multiplexer(server, { role: 'responder', onClose: (r) => serverClosed.resolve(r) });
    const cMux = new Multiplexer(client, { role: 'initiator', onClose: (r) => clientClosed.resolve(r) });

    const rtt = await cMux.ping(Buffer.from('abc'));
    expect(rtt).toBeGreaterThanOrEqual(0);
    expect(FRAME_HEADER_LEN).toBe(10);

    sMux.goaway(0, 'maintenance');
    const [cc, sc] = await Promise.all([clientClosed.promise, serverClosed.promise]);
    expect(cc).toContain('maintenance');
    expect(sc).toContain('maintenance');
  });

  test('default stream/session caps allow >4 MiB fragmented messages (e.g. 7 MiB chat/image payloads) without OVERFLOW', async () => {
    expect(DEFAULT_MAX_STREAM_RECV_BYTES).toBe(16 * 1024 * 1024);
    expect(DEFAULT_MAX_SESSION_REASSEMBLY_BYTES).toBe(32 * 1024 * 1024);
    expect(DEFAULT_MAX_SESSION_RECV_BYTES).toBe(64 * 1024 * 1024);

    const { transfer, sMux } = channelReplies();
    await transfer(7 * 1024 * 1024);
    expect(sMux.stats()).toMatchObject({ sessionReassemblyBytes: 0, sessionRecvBytes: 0 });
    sMux.close();
  });

  test('fragmented message exceeding maxStreamRecvBytes cancels with OVERFLOW instead of deadlocking at cap', async () => {
    const { transfer, open, received, sMux } = channelReplies({
      maxFrameBytes: 512,
      initialStreamWindow: 1000,
      maxStreamRecvBytes: 4000,
      maxSessionReassemblyBytes: 8000,
      maxSessionRecvBytes: 16_000,
      maxMessageBytes: 100_000,
    });
    await transfer(4000);
    for (const size of [4001, 6000]) {
      const over = open();
      const cancelled = new Promise<number>((resolve) => over.onCancel((code) => resolve(code)));
      void over.send(seqBytes(size), { fin: true }).catch(() => {});
      expect(await cancelled).toBe(CancelCode.OVERFLOW);
    }
    expect(received).toEqual([4000]);
    expect(sMux.stats().sessionReassemblyBytes).toBe(0);
    sMux.close();
  });

  test('rejects abnormal multi-frame OPEN sequences without leaking openingStreams or reassembly bytes', () => {
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    const accepted: number[] = [];
    const sentCancels: Array<{ id: number; code: number }> = [];
    link.intercept((from, _lane, msg) => {
      if (from === 'server') {
        const d = decodeFrame(msg);
        if (d.type === FrameType.CANCEL) sentCancels.push({ id: d.streamId, code: d.aux & 0xff });
      }
      return msg;
    });

    const sMux = new Multiplexer(server, {
      role: 'responder',
      maxFrameBytes: 512,
      maxStreamRecvBytes: 1000,
      maxSessionReassemblyBytes: 2000,
      maxConcurrentStreams: 4,
      onStream: (st) => accepted.push(st.id),
    });

    const uploadAux = encodeOpenAux('upload');
    const requestAux = encodeOpenAux('request');
    const channelAux = encodeOpenAux('channel');

    // 1. Continuation OPEN fragment with invalid aux must release partial reassembly & mark ID seen.
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE, 1, uploadAux, new Uint8Array(200)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openingStreams: 1, sessionReassemblyBytes: 200 });
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, 1, 0x0f00, new Uint8Array(50)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0 });
    expect(sentCancels).toEqual([{ id: 1, code: CancelCode.PROTOCOL_ERROR }]);
    // Subsequent valid OPEN for rejected ID 1 is ignored.
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, 1, uploadAux, new Uint8Array(10)));
    link.flushAll();
    expect(accepted).toEqual([]);

    // 2. Continuation OPEN fragment on wrong lane releases partial reassembly.
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE, 3, uploadAux, new Uint8Array(150)));
    link.flushAll();
    client.lanes.control.send(encodeFrame(FrameType.OPEN, 0, 3, uploadAux, new Uint8Array(50)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0 });
    expect(sentCancels.at(-1)).toEqual({ id: 3, code: CancelCode.PROTOCOL_ERROR });

    // 3. Continuation OPEN fragment changing aux/kind on same lane is rejected cleanly.
    client.lanes.control.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE, 5, requestAux, new Uint8Array(120)));
    link.flushAll();
    client.lanes.control.send(encodeFrame(FrameType.OPEN, 0, 5, channelAux, new Uint8Array(40)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0 });
    expect(sentCancels.at(-1)).toEqual({ id: 5, code: CancelCode.PROTOCOL_ERROR });

    // 4. OPEN setting both MORE and FIN is rejected cleanly without leaking partial state.
    client.lanes.control.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE | FrameFlag.FIN, 7, requestAux, new Uint8Array(100)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0 });
    expect(sentCancels.at(-1)).toEqual({ id: 7, code: CancelCode.PROTOCOL_ERROR });

    // 5. DATA arriving before multi-frame OPEN completes cancels the pending open and frees reassembly.
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE, 9, uploadAux, new Uint8Array(180)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openingStreams: 1, sessionReassemblyBytes: 180 });
    client.lanes.bulk.send(encodeFrame(FrameType.DATA, 0, 9, 0, new Uint8Array(20)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0 });
    expect(sentCancels.at(-1)).toEqual({ id: 9, code: CancelCode.PROTOCOL_ERROR });
    // Trailing OPEN final fragment after DATA rejection is dropped cleanly.
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, 9, uploadAux, new Uint8Array(20)));
    link.flushAll();
    expect(accepted).toEqual([]);

    // 6. CANCEL arriving mid-multi-frame OPEN frees reassembly and drops later fragments.
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE, 11, uploadAux, new Uint8Array(160)));
    link.flushAll();
    client.lanes.control.send(encodeFrame(FrameType.CANCEL, 0, 11, CancelCode.CANCELLED));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0 });
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, 11, uploadAux, new Uint8Array(20)));
    link.flushAll();
    expect(accepted).toEqual([]);

    // 7. Pre-open CANCEL marks the ID seen so late multi-frame OPEN and DATA are dropped without echoing CANCEL.
    const cancelsBeforePreOpen = sentCancels.length;
    client.lanes.control.send(encodeFrame(FrameType.CANCEL, 0, 13, CancelCode.CANCELLED));
    link.flushAll();
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE, 13, uploadAux, new Uint8Array(80)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0 });
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, 13, uploadAux, new Uint8Array(20)));
    client.lanes.bulk.send(encodeFrame(FrameType.DATA, 0, 13, 0, new Uint8Array(20)));
    link.flushAll();
    expect(accepted).toEqual([]);
    expect(sentCancels.length).toBe(cancelsBeforePreOpen);

    // 8. Duplicate OPEN for an already-open stream (even with bad aux) does not disturb the live stream.
    let live!: MuxStream;
    const sMux2Pair = createMemoryTransportPair({ manualDelivery: true });
    const liveCancels: number[] = [];
    const sMux2 = new Multiplexer(sMux2Pair.server, {
      role: 'responder',
      onStream: (st) => {
        live = st;
        st.onCancel((c) => liveCancels.push(c));
      },
    });
    sMux2Pair.client.lanes.control.send(encodeFrame(FrameType.OPEN, 0, 1, requestAux, Buffer.from('ok')));
    sMux2Pair.link.flushAll();
    expect(live.id).toBe(1);
    sMux2Pair.client.lanes.control.send(encodeFrame(FrameType.OPEN, 0, 1, 0x0f00, Buffer.from('dup-bad')));
    sMux2Pair.link.flushAll();
    expect(live.closed).toBe(false);
    expect(liveCancels).toEqual([]);

    sMux.close();
    sMux2.close();
  });

  test('enforces parity, maxConcurrentStreams across opening/open, no-handler refusal, and goaway closing phase', () => {
    // 1. Invalid peer stream ID parity closes the mux and frees openingStreams.
    const p1 = createMemoryTransportPair({ manualDelivery: true });
    let closeReason = '';
    const r1 = new Multiplexer(p1.server, {
      role: 'responder',
      onStream: () => {},
      onClose: (reason) => (closeReason = reason),
    });
    p1.client.lanes.control.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE, 1, encodeOpenAux('request'), new Uint8Array(64)));
    p1.link.flushAll();
    expect(r1.stats()).toMatchObject({ openingStreams: 1, sessionReassemblyBytes: 64 });
    // Even stream ID from initiator violates responder's expected odd parity.
    p1.client.lanes.control.send(encodeFrame(FrameType.OPEN, 0, 2, encodeOpenAux('request'), new Uint8Array(8)));
    p1.link.flushAll();
    expect(r1.closed).toBe(true);
    expect(closeReason).toContain('parity');
    expect(r1.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0 });

    // 2. Inbound OPEN without an onStream handler is refused without leaking streams.
    const p2 = createMemoryTransportPair({ manualDelivery: true });
    const r2 = new Multiplexer(p2.server, { role: 'responder' });
    const c2 = new Multiplexer(p2.client, { role: 'initiator' });
    const s = c2.openStream({ kind: 'request' });
    const cancelled: Array<[number, string]> = [];
    s.onCancel((code, reason) => cancelled.push([code, reason]));
    p2.link.flushAll();
    expect(cancelled).toEqual([[CancelCode.REFUSED, 'no stream handler']]);
    expect(r2.stats().openStreams).toBe(0);
    expect(c2.stats().openStreams).toBe(0);
    c2.close();
    r2.close();

    // 3. GOAWAY grace period rejects new outbound and inbound OPENs and clears timer on early close.
    const p3 = createMemoryTransportPair({ manualDelivery: true });
    const accepted: number[] = [];
    const serverFrames: Array<{ type: number; streamId: number; aux: number }> = [];
    const origSend = p3.server.lanes.control.send.bind(p3.server.lanes.control);
    p3.server.lanes.control.send = (msg) => {
      const d = decodeFrame(msg);
      serverFrames.push({ type: d.type, streamId: d.streamId, aux: d.aux });
      return origSend(msg);
    };
    const r3 = new Multiplexer(p3.server, {
      role: 'responder',
      onStream: (st) => accepted.push(st.id),
    });
    const c3 = new Multiplexer(p3.client, { role: 'initiator' });
    r3.goaway(0, 'draining', 60_000);
    r3.goaway(0, 'duplicate', 60_000); // idempotent during closing
    expect(() => r3.openStream()).toThrow('multiplexer closing');
    const rejected = c3.openStream({ kind: 'request' });
    // Deliver client->server OPEN before delivering server->client GOAWAY so r3 sees OPEN while closing.
    p3.link.flushLane('client', 'control');
    expect(accepted).toEqual([]);
    expect(r3.stats().openStreams).toBe(0);
    expect(serverFrames).toEqual([
      { type: FrameType.GOAWAY, streamId: 0, aux: 0 },
      { type: FrameType.CANCEL, streamId: rejected.id, aux: CancelCode.REFUSED },
    ]);
    p3.link.flushLane('server', 'control');
    expect(c3.closed).toBe(true);
    r3.close('done');
    expect(r3.closed).toBe(true);
  });

  test('cancels stream without leaking when onStream throws synchronously or rejects asynchronously', async () => {
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    let mode: 'sync-throw' | 'cancel-then-throw' | 'async-reject' | 'ok' = 'sync-throw';
    const cancelsSent: number[] = [];
    link.intercept((from, _lane, msg) => {
      if (from === 'server') {
        const d = decodeFrame(msg);
        if (d.type === FrameType.CANCEL) cancelsSent.push(d.streamId);
      }
      return msg;
    });

    const sMux = new Multiplexer(server, {
      role: 'responder',
      onStream: ((stream: MuxStream) => {
        if (mode === 'sync-throw') {
          throw new Error('sync boom');
        }
        if (mode === 'cancel-then-throw') {
          stream.cancel(CancelCode.REFUSED, 'explicit');
          throw new Error('after cancel');
        }
        if (mode === 'async-reject') {
          return Promise.reject(new Error('async boom'));
        }
        stream.onMessage((m) => void stream.send(m, { fin: true }));
      }) as (stream: MuxStream) => void,
    });
    const cMux = new Multiplexer(client, { role: 'initiator' });

    const s1 = cMux.openStream({ kind: 'request' });
    const s1Cancel = cancellations(s1);
    link.flushAll();
    expect(s1Cancel).toEqual([[s1.id, CancelCode.CANCELLED]]);
    expect(sMux.stats().openStreams).toBe(0);

    // Handler cancelling before throwing must not double-send CANCEL.
    mode = 'cancel-then-throw';
    const s2 = cMux.openStream({ kind: 'request' });
    const s2Cancel = cancellations(s2);
    link.flushAll();
    expect(s2Cancel).toEqual([[s2.id, CancelCode.REFUSED]]);
    expect(cancelsSent.filter((id) => id === s2.id)).toHaveLength(1);
    expect(sMux.stats().openStreams).toBe(0);

    // Async rejection cancels stream cleanly once settled.
    mode = 'async-reject';
    const s3 = cMux.openStream({ kind: 'request' });
    const s3Cancel = cancellations(s3);
    link.flushAll();
    await Promise.resolve();
    await Promise.resolve();
    link.flushAll();
    expect(s3Cancel).toEqual([[s3.id, CancelCode.CANCELLED]]);
    expect(sMux.stats().openStreams).toBe(0);

    // Sibling stream still works normally after handler errors.
    mode = 'ok';
    const s4 = cMux.openStream({ kind: 'request' });
    const got: string[] = [];
    s4.onMessage((m) => got.push(Buffer.from(m).toString()));
    s4.trySend(Buffer.from('alive'), { fin: true });
    link.flushAll();
    expect(got).toEqual(['alive']);
    expect(sMux.stats().openStreams).toBe(0);
    expect(cMux.stats().openStreams).toBe(0);

    // Cancelling a cleanly closed stream is a no-op (no spurious CANCEL frame or onCancel).
    const lateCancel = cancellations(s4);
    s4.cancel(CancelCode.CANCELLED, 'too late');
    link.flushAll();
    await Promise.resolve();
    expect(lateCancel).toEqual([]);
    expect(cancelsSent.filter((id) => id === s4.id)).toEqual([]);

    cMux.close();
    sMux.close();
  });

  test('close isolates throwing onCancel callbacks and transport send failure during openStream closes mux cleanly', () => {
    // 1. Throwing onCancel on stream 1 still terminates stream 2, releases openingStreams, and invokes onClose.
    const { open, client, server, link, sMux } = manualStreams();
    const a = open();
    const b = open();
    // Add an opening stream with buffered reassembly bytes.
    client.lanes.control.send(encodeFrame(FrameType.OPEN, FrameFlag.MORE, 99, encodeOpenAux('request'), new Uint8Array(100)));
    link.flushAll();
    expect(sMux.stats()).toMatchObject({ openStreams: 2, openingStreams: 1, sessionReassemblyBytes: 100 });

    const seen: string[] = [];
    a.peer.onCancel(() => {
      seen.push('a');
      throw new Error('listener error');
    });
    b.peer.onCancel(() => seen.push('b'));
    let transportClosed = false;
    const origClose = server.close.bind(server);
    server.close = (reason?: string) => {
      transportClosed = true;
      origClose(reason);
    };

    expect(() => sMux.close('shutdown')).toThrow('listener error');
    expect(seen).toEqual(['a', 'b']);
    expect(transportClosed).toBe(true);
    expect(sMux.stats()).toMatchObject({ openStreams: 0, openingStreams: 0, sessionReassemblyBytes: 0, sessionRecvBytes: 0 });

    // 2. Synchronous transport.send() error during openStream tears down the mux with zero leaked streams.
    const brokenPair = createMemoryTransportPair({ manualDelivery: true });
    brokenPair.client.lanes.control.send = () => {
      throw new Error('broken pipe');
    };
    const closedReasons: string[] = [];
    const cBroken = new Multiplexer(brokenPair.client, {
      role: 'initiator',
      onClose: (r) => closedReasons.push(r),
    });
    const st = cBroken.openStream({ kind: 'request' });
    expect(cBroken.closed).toBe(true);
    expect(st.closed).toBe(true);
    expect(cBroken.stats().openStreams).toBe(0);
    expect(closedReasons).toEqual(['broken pipe']);
  });

  test('cancel still settles pending send and fires onCancel once when CANCEL send triggers nested close with a throwing sibling callback', async () => {
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    const sMux = new Multiplexer(server, { role: 'responder', initialStreamWindow: 1, onStream: () => {} });
    const cMux = new Multiplexer(client, { role: 'initiator', initialStreamWindow: 1 });

    const streamA = cMux.openStream({ kind: 'request' });
    const streamB = cMux.openStream({ kind: 'request' });
    link.flushAll();

    // Stream A fills its 1-byte credit window and blocks waiting for more credit.
    const sendA = streamA.send(new Uint8Array([1, 2, 3]));
    link.flushAll();

    let aCancels = 0;
    streamA.onCancel(() => {
      aCancels++;
    });
    streamB.onCancel(() => {
      throw new Error('stream B onCancel boom');
    });

    // Control lane throws on CANCEL, triggering nested close() which rethrows B's onCancel error.
    client.lanes.control.send = () => {
      throw new Error('control send failed');
    };

    expect(() => streamA.cancel(CancelCode.CANCELLED, 'local cancel')).toThrow('stream B onCancel boom');
    await expect(sendA).rejects.toThrow('local cancel');
    expect(aCancels).toBe(1);
    expect(streamA.closed).toBe(true);
    expect(cMux.closed).toBe(true);
    expect(cMux.stats().openStreams).toBe(0);
    sMux.close();

    // When both nested close() and A's own onCancel throw, the first error wins and A still settles.
    const both = createMemoryTransportPair({ manualDelivery: true });
    const sMux2 = new Multiplexer(both.server, { role: 'responder', initialStreamWindow: 1, onStream: () => {} });
    const cMux2 = new Multiplexer(both.client, { role: 'initiator', initialStreamWindow: 1 });
    const a2 = cMux2.openStream({ kind: 'request' });
    const b2 = cMux2.openStream({ kind: 'request' });
    both.link.flushAll();
    const sendA2 = a2.send(new Uint8Array([1, 2, 3]));
    both.link.flushAll();
    let a2Cancels = 0;
    a2.onCancel(() => {
      a2Cancels++;
      throw new Error('stream A onCancel boom');
    });
    b2.onCancel(() => {
      throw new Error('stream B first boom');
    });
    both.client.lanes.control.send = () => {
      throw new Error('control send failed');
    };
    expect(() => a2.cancel(CancelCode.CANCELLED, 'local cancel 2')).toThrow('stream B first boom');
    await expect(sendA2).rejects.toThrow('local cancel 2');
    expect(a2Cancels).toBe(1);
    expect(cMux2.closed).toBe(true);
    sMux2.close();
  });

  test('transport send failure on last frame rejects in-flight send and cancels instead of committing FIN', async () => {
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    const sMux = new Multiplexer(server, {
      role: 'responder',
      onStream: (st) => st.end(),
    });
    const cMux = new Multiplexer(client, { role: 'initiator' });

    // Open stream and receive remote FIN so local FIN would retire the stream as cleanly closed if committed prematurely.
    const st = cMux.openStream({ kind: 'request' });
    link.flushAll();

    const cancels: Array<[number, string]> = [];
    st.onCancel((code, reason) => cancels.push([code, reason]));

    client.lanes.control.send = () => {
      throw new Error('write failed');
    };

    const sendP = st.send(Buffer.from('final'), { fin: true });
    await expect(sendP).rejects.toThrow('write failed');
    expect(cancels).toEqual([[CancelCode.CANCELLED, 'write failed']]);
    expect(cMux.closed).toBe(true);
    expect(cMux.stats().openStreams).toBe(0);
    sMux.close();
  });
});
