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
import {
  DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
  DEFAULT_MAX_SESSION_RECV_BYTES,
  DEFAULT_MAX_STREAM_RECV_BYTES,
  Multiplexer,
  type MuxStream,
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

describe('L1 Multiplexer', () => {
  test('fragments and reassembles multi-frame messages and rejects > maxMessageBytes', async () => {
    const { client, server, link } = createMemoryTransportPair();
    const serverGot: Uint8Array[] = [];
    const clientGot: Uint8Array[] = [];

    const sMux = new Multiplexer(server, {
      role: 'responder',
      maxFrameBytes: 1024,
      maxMessageBytes: 100_000,
      maxStreamRecvBytes: 200_000,
      maxSessionReassemblyBytes: 200_000,
      onStream(st) {
        st.onMessage((m) => {
          serverGot.push(m);
          void st.send(m, { fin: true });
        });
      },
    });
    const cMux = new Multiplexer(client, {
      role: 'initiator',
      maxFrameBytes: 1024,
      maxMessageBytes: 100_000,
      maxStreamRecvBytes: 200_000,
      maxSessionReassemblyBytes: 200_000,
    });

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
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    const serverStreams = new Map<number, MuxStream>();
    const serverCancels: Array<[number, number]> = [];
    const clientCancels: Array<[number, number]> = [];

    const sMux = new Multiplexer(server, {
      role: 'responder',
      maxFrameBytes: 512,
      maxSessionReassemblyBytes: 1000,
      maxStreamRecvBytes: 5000,
      maxSessionRecvBytes: 10_000,
      onStream(st) {
        serverStreams.set(st.id, st);
        st.onCancel((code) => serverCancels.push([st.id, code]));
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator', maxFrameBytes: 512 });

    const s1 = cMux.openStream({ kind: 'request' });
    const s2 = cMux.openStream({ kind: 'request' });
    s1.onCancel((code) => clientCancels.push([s1.id, code]));
    s2.onCancel((code) => clientCancels.push([s2.id, code]));
    link.flushAll();
    expect(serverStreams.size).toBe(2);

    // Inject raw partial fragments (MORE=1) on s1 (600B) then s2 (600B -> exceeds 1000B session reassembly cap!)
    client.lanes.control.send(encodeFrame(FrameType.DATA, FrameFlag.MORE, s1.id, 0, new Uint8Array(600)));
    link.flushAll();
    expect(sMux.stats().sessionReassemblyBytes).toBe(600);

    client.lanes.control.send(encodeFrame(FrameType.DATA, FrameFlag.MORE, s2.id, 0, new Uint8Array(600)));
    link.flushAll();

    // Only s2 is cancelled with OVERFLOW; s1 stays open and finishes its message!
    expect(serverCancels).toEqual([[s2.id, CancelCode.OVERFLOW]]);
    expect(clientCancels).toEqual([[s2.id, CancelCode.OVERFLOW]]);
    expect(sMux.stats().sessionReassemblyBytes).toBe(600);

    const s1Got: Uint8Array[] = [];
    serverStreams.get(s1.id)!.onMessage((m) => s1Got.push(m));
    client.lanes.control.send(encodeFrame(FrameType.DATA, 0, s1.id, 0, new Uint8Array(100)));
    link.flushAll();
    expect(s1Got.length).toBe(1);
    expect(s1Got[0]!.byteLength).toBe(700);
    expect(sMux.stats().sessionReassemblyBytes).toBe(0);

    cMux.close();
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

  test('handles cancel-before-open, bounded pre-open cancel table, and drops frames arriving after cancel', () => {
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    const acceptedIds: number[] = [];
    const receivedData: number[] = [];

    const sMux = new Multiplexer(server, {
      role: 'responder',
      maxPreOpenCancels: 3,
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
    expect(sMux.stats().preOpenCancels).toBe(1);

    // Now deliver bulk (OPEN + DATA for stream 1): OPEN must be rejected and DATA dropped!
    link.flushLane('client', 'bulk');
    expect(acceptedIds).toEqual([]);
    expect(receivedData).toEqual([]);
    expect(sMux.stats().openStreams).toBe(0);
    expect(sMux.stats().preOpenCancels).toBe(0);

    // Verify pre-open cancel table is strictly bounded to maxPreOpenCancels (3)
    for (const fakeId of [3, 5, 7, 9, 11]) {
      client.lanes.control.send(encodeFrame(FrameType.CANCEL, 0, fakeId, CancelCode.CANCELLED));
    }
    link.flushLane('client', 'control');
    expect(sMux.stats().preOpenCancels).toBe(3);

    // Stream IDs 7, 9, 11 remain in pre-open cancel table and reject subsequent OPEN
    for (const id of [7, 9, 11]) {
      client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, id, encodeOpenAux('upload'), Buffer.from('late')));
    }
    link.flushLane('client', 'bulk');
    expect(acceptedIds).toEqual([]);

    // Frames arriving on bulk AFTER an already-open stream is cancelled on control are dropped cleanly
    const sLive = cMux.openStream({ kind: 'upload' }); // id 3 (not in bounded table)
    link.flushAll();
    expect(acceptedIds).toEqual([3]);

    // Queue data on bulk, cancel on control, deliver control first, then stale bulk data
    sLive.trySend(Buffer.from('stale-after-cancel'));
    sLive.cancel();
    link.flushLane('client', 'control');
    expect(sMux.stats().openStreams).toBe(0);
    link.flushLane('client', 'bulk');
    expect(receivedData).toEqual([]);
    expect(sMux.closed).toBe(false);

    // Attempting to reuse already-seen stream ID 3 is ignored (never calls onStream twice)
    client.lanes.bulk.send(encodeFrame(FrameType.OPEN, 0, 3, encodeOpenAux('upload'), Buffer.from('reuse')));
    link.flushAll();
    expect(acceptedIds).toEqual([3]);

    cMux.close();
    sMux.close();
  });

  test('enforces per-stream and per-session recv buffer caps with OVERFLOW while keeping sibling streams healthy', () => {
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    const serverStreams = new Map<number, MuxStream>();
    const serverCancels: Array<[number, number]> = [];
    const clientCancels: Array<[number, number]> = [];

    const sMux = new Multiplexer(server, {
      role: 'responder',
      initialStreamWindow: 10_000,
      maxStreamRecvBytes: 1500,
      maxSessionRecvBytes: 2200,
      onStream(st) {
        serverStreams.set(st.id, st);
        st.pause(); // simulate stalled consumer
        st.onCancel((code) => serverCancels.push([st.id, code]));
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator', initialStreamWindow: 10_000 });

    const s1 = cMux.openStream({ kind: 'request' });
    const s2 = cMux.openStream({ kind: 'request' });
    const s3 = cMux.openStream({ kind: 'request' });
    s1.onCancel((code) => clientCancels.push([s1.id, code]));
    s2.onCancel((code) => clientCancels.push([s2.id, code]));
    s3.onCancel((code) => clientCancels.push([s3.id, code]));
    link.flushAll();

    // 1. Per-stream cap (1500): s1 sends 1000B then 600B -> exceeds 1500 -> s1 closed with OVERFLOW
    s1.trySend(new Uint8Array(1000));
    link.flushAll();
    expect(serverStreams.get(s1.id)!.recvBufferedBytes).toBe(1000);
    s1.trySend(new Uint8Array(600));
    link.flushAll();
    expect(serverCancels).toEqual([[s1.id, CancelCode.OVERFLOW]]);
    expect(clientCancels).toEqual([[s1.id, CancelCode.OVERFLOW]]);
    // Freed s1's buffered bytes immediately!
    expect(sMux.stats().sessionRecvBytes).toBe(0);

    // 2. Per-session cap (2200): s2 buffers 1200B, then s3 buffers 1200B -> exceeds 2200 -> ONLY s3 closed!
    s2.trySend(new Uint8Array(1200));
    link.flushAll();
    expect(sMux.stats().sessionRecvBytes).toBe(1200);
    s3.trySend(new Uint8Array(1200));
    link.flushAll();
    expect(serverCancels).toEqual([
      [s1.id, CancelCode.OVERFLOW],
      [s3.id, CancelCode.OVERFLOW],
    ]);
    expect(sMux.stats().sessionRecvBytes).toBe(1200);

    // s2 is still completely healthy and delivers its buffered 1200B once resumed!
    const s2Got: number[] = [];
    serverStreams.get(s2.id)!.onMessage((m) => s2Got.push(m.byteLength));
    serverStreams.get(s2.id)!.resume();
    expect(s2Got).toEqual([1200]);
    expect(sMux.stats().sessionRecvBytes).toBe(0);

    cMux.close();
    sMux.close();
  });

  test('flow credits are cumulative and monotonic even when arriving out of order', () => {
    const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
    let serverStream!: MuxStream;
    const serverGot: number[] = [];

    const sMux = new Multiplexer(server, {
      role: 'responder',
      initialStreamWindow: 1000,
      onStream(st) {
        serverStream = st;
        st.pause();
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator', initialStreamWindow: 1000 });

    const s = cMux.openStream({ kind: 'upload' });
    link.flushAll();

    // Send 2500B with initial window = 1000B -> only 1000B sent initially!
    let sendDone = false;
    void s.send(seqBytes(2500)).then(() => (sendDone = true));
    link.flushAll();
    expect(sendDone).toBe(false);
    expect(serverStream.recvBufferedBytes).toBe(1000);

    // Inject cumulative CREDIT frames OUT OF ORDER: 2500 first, then stale 1500
    server.lanes.control.send(encodeFrame(FrameType.CREDIT, 0, s.id, 0, encodeCreditPayload(2500n)));
    server.lanes.control.send(encodeFrame(FrameType.CREDIT, 0, s.id, 0, encodeCreditPayload(1500n)));
    serverStream.onMessage((m) => serverGot.push(m.byteLength));
    serverStream.resume();
    link.flushAll();

    // Stale 1500 did NOT reduce credit; full 2500B message arrived!
    expect(serverGot).toEqual([2500]);

    cMux.close();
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

    const { client, server } = createMemoryTransportPair();
    const sMux = new Multiplexer(server, {
      role: 'responder',
      onStream(st) {
        st.onMessage((m) => {
          void st.send(Buffer.from(String(m.byteLength)), { fin: true });
        });
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator' });

    const st = cMux.openStream({ kind: 'channel' });
    const reply = new Promise<string>((resolve, reject) => {
      st.onMessage((m) => resolve(Buffer.from(m).toString('utf8')));
      st.onCancel((code, reason) => reject(new Error(`unexpected cancel (${code}): ${reason}`)));
    });

    const payload = seqBytes(7 * 1024 * 1024, 3);
    await st.send(payload, { fin: true });
    expect(await reply).toBe(String(payload.byteLength));
    expect(sMux.stats().sessionReassemblyBytes).toBe(0);
    expect(sMux.stats().sessionRecvBytes).toBe(0);

    cMux.close();
    sMux.close();
  });

  test('fragmented message exceeding maxStreamRecvBytes cancels with OVERFLOW instead of deadlocking at cap', async () => {
    const { client, server } = createMemoryTransportPair();
    const got: number[] = [];
    const sMux = new Multiplexer(server, {
      role: 'responder',
      maxFrameBytes: 512,
      initialStreamWindow: 1000,
      maxStreamRecvBytes: 4000,
      maxSessionReassemblyBytes: 8000,
      maxSessionRecvBytes: 16_000,
      maxMessageBytes: 100_000,
      onStream(st) {
        st.onMessage((m) => {
          got.push(m.byteLength);
          void st.send(Buffer.from('ok'), { fin: true });
        });
      },
    });
    const cMux = new Multiplexer(client, { role: 'initiator', maxFrameBytes: 512, initialStreamWindow: 1000 });

    // Exact cap (4000 bytes) succeeds cleanly.
    const exact = cMux.openStream({ kind: 'channel' });
    const exactReply = new Promise<string>((resolve, reject) => {
      exact.onMessage((m) => resolve(Buffer.from(m).toString('utf8')));
      exact.onCancel((code, reason) => reject(new Error(`cancel (${code}): ${reason}`)));
    });
    await exact.send(seqBytes(4000), { fin: true });
    expect(await exactReply).toBe('ok');
    expect(got).toEqual([4000]);

    // cap + 1 and cap + 2000 both fail promptly with OVERFLOW instead of stalling.
    for (const size of [4001, 6000]) {
      const over = cMux.openStream({ kind: 'channel' });
      const cancelled = new Promise<number>((resolve) => over.onCancel((code) => resolve(code)));
      void over.send(seqBytes(size), { fin: true }).catch(() => {});
      expect(await cancelled).toBe(CancelCode.OVERFLOW);
    }
    expect(sMux.stats().sessionReassemblyBytes).toBe(0);

    cMux.close();
    sMux.close();
  });
});
