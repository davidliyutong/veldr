import { afterEach, describe, expect, jest, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';

import { extended } from '../../testdata/extended.ts';
import { RtcHelperManager, RtcTransportError, type RtcChildProcess, type RtcIceRestartEvent } from './rtc.ts';
import {
  decodeBackpressureAmount,
  decodeCreditAmount,
  encodeBackpressureAmount,
  encodeCreditAmount,
  encodeRtcCommand,
  encodeRtcCredit,
  encodeRtcData,
  encodeRtcEvent,
  encodeRtcFrame,
  RTC_PROTOCOL_VERSION,
  RtcFrameDecoder,
  RtcFrameType,
  RtcFramingError,
  RtcLaneId,
  type RtcCommand,
  type RtcEvent,
  type RtcStdioFrame,
} from './rtcProto.ts';
import { isSinglePipe, MIN_MAX_MESSAGE } from './transport.ts';

interface FakeHelperRig {
  readonly proc: RtcChildProcess;
  readonly stdin: PassThrough;
  readonly receivedFrames: RtcStdioFrame[];
  readonly receivedCmds: Array<{ sid: number; cmd: RtcCommand }>;
  readonly receivedData: Array<{ sid: number; lane: number; payload: Uint8Array }>;
  readonly receivedCredits: Array<{ sid: number; lane: number; grant: number }>;
  onCmd(fn: (sid: number, cmd: RtcCommand) => void): void;
  onData(fn: (entry: { sid: number; lane: number; payload: Uint8Array }) => void): void;
  onCredit(fn: (entry: { sid: number; lane: number; grant: number }) => void): void;
  emitEvent(sid: number, ev: RtcEvent): void;
  emitData(sid: number, lane: number, payload: Uint8Array): void;
  emitPause(sid: number, lane: number, buffered: number): void;
  emitDrain(sid: number, lane: number, buffered: number): void;
  emitCredit(sid: number, lane: number, grant: number): void;
  crash(code?: number, signal?: NodeJS.Signals | null): void;
  readonly killSignals: Array<NodeJS.Signals | number | undefined>;
}

/** Deterministic in-process mock of the Go/Pion rtc-transport stdio helper. */
function createFakeHelper(opts: { autoRespond?: boolean; maxMessage?: number; highWaterMarkStdin?: number } = {}): FakeHelperRig {
  const autoRespond = opts.autoRespond ?? true;
  const maxMessage = opts.maxMessage ?? 131072;
  const stdin = new PassThrough({ highWaterMark: opts.highWaterMarkStdin ?? 16 * 1024 });
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  const receivedFrames: RtcStdioFrame[] = [];
  const receivedCmds: Array<{ sid: number; cmd: RtcCommand }> = [];
  const receivedData: Array<{ sid: number; lane: number; payload: Uint8Array }> = [];
  const receivedCredits: Array<{ sid: number; lane: number; grant: number }> = [];
  const cmdListeners: Array<(sid: number, cmd: RtcCommand) => void> = [];
  const dataListeners: Array<(entry: { sid: number; lane: number; payload: Uint8Array }) => void> = [];
  const creditListeners: Array<(entry: { sid: number; lane: number; grant: number }) => void> = [];
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];
  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  let exited = false;
  let restartGen = 0;

  const fireExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exited) return;
    exited = true;
    stdout.end();
    stderr.end();
    for (const fn of exitListeners.splice(0)) fn(code, signal);
  };

  const emitEvent = (sid: number, ev: RtcEvent) => {
    if (exited) return;
    stdout.write(encodeRtcEvent(sid, ev));
  };
  const emitData = (sid: number, lane: number, payload: Uint8Array) => {
    if (exited) return;
    stdout.write(encodeRtcData(sid, lane as 0 | 1 | 2 | 3, payload));
  };
  const emitPause = (sid: number, lane: number, buffered: number) => {
    if (exited) return;
    stdout.write(encodeRtcFrame({ type: RtcFrameType.Pause, lane, sid, body: encodeBackpressureAmount(buffered) }));
  };
  const emitDrain = (sid: number, lane: number, buffered: number) => {
    if (exited) return;
    stdout.write(encodeRtcFrame({ type: RtcFrameType.Drain, lane, sid, body: encodeBackpressureAmount(buffered) }));
  };
  const emitCredit = (sid: number, lane: number, grant: number) => {
    if (exited) return;
    stdout.write(encodeRtcCredit(sid, lane as 0 | 1 | 2 | 3, grant));
  };

  const decoder = new RtcFrameDecoder();
  stdin.on('data', (chunk: Buffer) => {
    decoder.push(chunk, (frame) => {
      receivedFrames.push(frame);
      if (frame.type === RtcFrameType.Data) {
        const entry = { sid: frame.sid, lane: frame.lane, payload: Buffer.from(frame.body) };
        receivedData.push(entry);
        for (const fn of dataListeners) fn(entry);
        return;
      }
      if (frame.type === RtcFrameType.Credit) {
        const entry = { sid: frame.sid, lane: frame.lane, grant: decodeCreditAmount(frame.body) };
        receivedCredits.push(entry);
        for (const fn of creditListeners) fn(entry);
        return;
      }
      if (frame.type !== RtcFrameType.Cmd) return;
      const cmd = JSON.parse(Buffer.from(frame.body).toString('utf8')) as RtcCommand;
      receivedCmds.push({ sid: frame.sid, cmd });
      for (const fn of cmdListeners) fn(frame.sid, cmd);
      if (!autoRespond) return;

      switch (cmd.op) {
        case 'shutdown':
          fireExit(0, null);
          break;
        case 'init':
          emitEvent(frame.sid, { op: 'ack', opRef: 'init' });
          break;
        case 'createOffer':
          emitEvent(frame.sid, { op: 'sdp', type: 'offer', sdp: 'v=0\r\na=ice-ufrag:init1\r\n' });
          break;
        case 'createAnswer':
          emitEvent(frame.sid, { op: 'sdp', type: 'answer', sdp: 'v=0\r\na=ice-ufrag:ans1\r\n' });
          break;
        case 'setRemoteDescription':
          emitEvent(frame.sid, { op: 'ack', opRef: 'setRemoteDescription' });
          if (cmd.type === 'answer' && restartGen > 0) {
            emitEvent(frame.sid, { op: 'iceRestart', phase: 'completed', generation: restartGen });
          } else {
            emitEvent(frame.sid, {
              op: 'open',
              maxMessage,
              lanes: ['control', 'events', 'bulk', 'media'],
              media: true,
            });
          }
          break;
        case 'iceRestart':
          restartGen++;
          emitEvent(frame.sid, { op: 'iceRestart', phase: 'started', generation: restartGen });
          emitEvent(frame.sid, {
            op: 'sdp',
            type: 'offer',
            sdp: `v=0\r\na=ice-ufrag:restart${restartGen}\r\n`,
            iceRestart: true,
          });
          break;
        case 'close':
          emitEvent(frame.sid, { op: 'closed', reason: cmd.reason ?? 'closed' });
          break;
        case 'addIceCandidate':
          break;
      }
    });
  });

  stdin.on('end', () => {
    fireExit(0, null);
  });

  const proc: RtcChildProcess = {
    stdin,
    stdout,
    stderr,
    kill(signal) {
      killSignals.push(signal);
      fireExit(null, typeof signal === 'string' ? signal : 'SIGTERM');
      return true;
    },
    onExit(fn) {
      if (exited) {
        queueMicrotask(() => fn(0, null));
        return;
      }
      exitListeners.push(fn);
    },
  };

  // Emit ready event asynchronously as the Go binary does on startup.
  queueMicrotask(() => {
    emitEvent(0, { op: 'ready', protocol: RTC_PROTOCOL_VERSION, version: '0.1.0-test', maxFrame: 1 << 20 });
  });

  return {
    proc,
    stdin,
    receivedFrames,
    receivedCmds,
    receivedData,
    receivedCredits,
    onCmd: (fn) => void cmdListeners.push(fn),
    onData: (fn) => void dataListeners.push(fn),
    onCredit: (fn) => void creditListeners.push(fn),
    emitEvent,
    emitData,
    emitPause,
    emitDrain,
    emitCredit,
    crash(code = 1, signal = null) {
      fireExit(code, signal);
    },
    killSignals,
  };
}

describe('rtcProto binary stdio framing', () => {
  test('roundtrips all frame types across arbitrary chunk boundaries', () => {
    const frames: RtcStdioFrame[] = [
      { type: RtcFrameType.Cmd, lane: 0, sid: 1, body: Buffer.from('{"op":"init","role":"offerer"}') },
      { type: RtcFrameType.Event, lane: 0, sid: 0, body: Buffer.from('{"op":"ready","protocol":1}') },
      { type: RtcFrameType.Data, lane: RtcLaneId.Control, sid: 42, body: new Uint8Array([1, 2, 3, 4]) },
      { type: RtcFrameType.Data, lane: RtcLaneId.Media, sid: 42, body: Buffer.alloc(65536, 0xcd) },
      { type: RtcFrameType.Pause, lane: RtcLaneId.Bulk, sid: 42, body: encodeBackpressureAmount(1048576) },
      { type: RtcFrameType.Drain, lane: RtcLaneId.Bulk, sid: 42, body: encodeBackpressureAmount(8192) },
      { type: RtcFrameType.Credit, lane: RtcLaneId.Bulk, sid: 42, body: encodeCreditAmount(262144) },
    ];

    const wire = Buffer.concat(frames.map((f) => encodeRtcFrame(f)));
    const decoder = new RtcFrameDecoder();
    const out: RtcStdioFrame[] = [];

    // Feed 1 byte at a time for first 40 bytes, then irregular chunks.
    for (let i = 0; i < Math.min(40, wire.length); i++) {
      decoder.push(wire.subarray(i, i + 1), (f) => out.push(f));
    }
    let pos = 40;
    const step = 137;
    while (pos < wire.length) {
      decoder.push(wire.subarray(pos, Math.min(wire.length, pos + step)), (f) => out.push(f));
      pos += step;
    }

    expect(decoder.pendingBytes).toBe(0);
    expect(out.length).toBe(frames.length);
    for (let i = 0; i < frames.length; i++) {
      expect(out[i]!.type).toBe(frames[i]!.type);
      expect(out[i]!.lane).toBe(frames[i]!.lane);
      expect(out[i]!.sid).toBe(frames[i]!.sid);
      expect(Buffer.from(out[i]!.body).equals(Buffer.from(frames[i]!.body))).toBe(true);
    }
    expect(decodeBackpressureAmount(out[4]!.body)).toBe(1048576);
    expect(decodeBackpressureAmount(out[5]!.body)).toBe(8192);
    expect(decodeCreditAmount(out[6]!.body)).toBe(262144);
  });

  test('rejects malformed frames (too short, too large, unknown type, invalid lane, invalid credit)', () => {
    const tooShort = Buffer.alloc(4);
    tooShort.writeUInt32BE(5, 0);
    expect(() => new RtcFrameDecoder().push(tooShort, () => {})).toThrow(RtcFramingError);

    const tooLarge = Buffer.alloc(4);
    tooLarge.writeUInt32BE(6 + (1 << 20) + 1, 0);
    expect(() => new RtcFrameDecoder().push(tooLarge, () => {})).toThrow(RtcFramingError);

    const unknownType = Buffer.alloc(10);
    unknownType.writeUInt32BE(6, 0);
    unknownType[4] = 0x7f;
    expect(() => new RtcFrameDecoder().push(unknownType, () => {})).toThrow(RtcFramingError);

    const badLane = Buffer.alloc(10);
    badLane.writeUInt32BE(6, 0);
    badLane[4] = RtcFrameType.Data;
    badLane[5] = 4;
    expect(() => new RtcFrameDecoder().push(badLane, () => {})).toThrow(RtcFramingError);

    expect(() => decodeBackpressureAmount(new Uint8Array([1, 2, 3]))).toThrow(RtcFramingError);
    expect(() => decodeCreditAmount(new Uint8Array([1, 2, 3]))).toThrow(RtcFramingError);
    expect(() => decodeCreditAmount(new Uint8Array([0, 0, 0, 0]))).toThrow(RtcFramingError);
    expect(() => encodeCreditAmount(0)).toThrow(RtcFramingError);

    const badCreditLane = Buffer.alloc(14);
    badCreditLane.writeUInt32BE(10, 0);
    badCreditLane[4] = RtcFrameType.Credit;
    badCreditLane[5] = 4;
    badCreditLane.writeUInt32BE(1024, 10);
    expect(() => new RtcFrameDecoder().push(badCreditLane, () => {})).toThrow(RtcFramingError);
  });

  test('encodes exact Go-compatible wire header layout', () => {
    const cmdBuf = encodeRtcCommand(7, { op: 'close', reason: 'bye' });
    const totalLen = cmdBuf.readUInt32BE(0);
    expect(totalLen).toBe(cmdBuf.length - 4);
    expect(cmdBuf[4]).toBe(0x01);
    expect(cmdBuf[5]).toBe(0);
    expect(cmdBuf.readUInt32BE(6)).toBe(7);
    expect(JSON.parse(cmdBuf.subarray(10).toString('utf8'))).toEqual({ op: 'close', reason: 'bye' });
  });
});

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

afterEach(() => {
  jest.useRealTimers();
});

describe('RtcHelperManager & RtcTransport', () => {
  test('spawns helper lazily only when remote capability is enabled', async () => {
    let spawnCount = 0;
    const manager = new RtcHelperManager({
      enabled: false,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        spawnCount++;
        return createFakeHelper().proc;
      },
    });

    expect(manager.isRunning).toBe(false);
    expect(spawnCount).toBe(0);

    await expect(manager.openSession({ role: 'offerer' })).rejects.toMatchObject({
      name: 'RtcTransportError',
      code: 'remote_disabled',
    });
    expect(spawnCount).toBe(0);

    // Enabling still does NOT eagerly spawn until a session is requested.
    await manager.setEnabled(true);
    expect(manager.isRunning).toBe(false);
    expect(spawnCount).toBe(0);

    const transport = await manager.openSession({ role: 'offerer' });
    expect(spawnCount).toBe(1);
    expect(manager.isRunning).toBe(true);
    expect(transport.kind).toBe('rtc');
    expect(isSinglePipe(transport)).toBe(false);
    expect(transport.media).toBeDefined();

    // Disabling cleanly shuts down helper and closes active session.
    let closeReason = '';
    transport.onClose((r) => {
      closeReason = r;
    });
    await manager.setEnabled(false);
    expect(manager.isRunning).toBe(false);
    expect(closeReason).toBe('remote_disabled');
  });

  test('exposes 3 ordered lanes + optional media lane and negotiates SCTP maxMessage', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper({ maxMessage: 131072 });
        return rig.proc;
      },
    });

    const t = await manager.openSession({ role: 'offerer', enableMedia: true });
    const offer = await t.createOffer();
    expect(offer.type).toBe('offer');
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    const openInfo = await t.waitForOpen(2000);

    expect(openInfo.maxMessage).toBe(131072);
    expect(openInfo.media).toBe(true);
    expect(t.maxMessage).toBe(131072);
    expect(t.lanes.control).not.toBe(t.lanes.events);
    expect(t.lanes.events).not.toBe(t.lanes.bulk);
    expect(t.media).toBeDefined();

    // Pre-handler buffering works and delivers in order upon registration.
    rig.emitData(t.sid, RtcLaneId.Control, Buffer.from('ctrl-1'));
    rig.emitData(t.sid, RtcLaneId.Events, Buffer.from('evt-1'));
    rig.emitData(t.sid, RtcLaneId.Bulk, Buffer.from('bulk-1'));
    rig.emitData(t.sid, RtcLaneId.Media, Buffer.from('frame-1'));
    await flush();

    const got: Record<string, string[]> = { control: [], events: [], bulk: [], media: [] };
    t.lanes.control.onMessage((m) => got.control!.push(Buffer.from(m).toString('utf8')));
    t.lanes.events.onMessage((m) => got.events!.push(Buffer.from(m).toString('utf8')));
    t.lanes.bulk.onMessage((m) => got.bulk!.push(Buffer.from(m).toString('utf8')));
    t.media!.onMessage((m) => got.media!.push(Buffer.from(m).toString('utf8')));

    expect(got).toEqual({
      control: ['ctrl-1'],
      events: ['evt-1'],
      bulk: ['bulk-1'],
      media: ['frame-1'],
    });

    // Rejects messages exceeding negotiated maxMessage.
    expect(() => t.lanes.bulk.send(new Uint8Array(131073))).toThrow(RtcTransportError);

    // Sending valid payloads on all 4 lanes writes matching DATA frames to helper stdin.
    const fourReceived = Promise.withResolvers<void>();
    rig.onData(() => {
      if (rig.receivedData.length >= 4) fourReceived.resolve();
    });
    expect(t.lanes.control.send(Buffer.from('c'))).toBe(true);
    expect(t.lanes.events.send(Buffer.from('e'))).toBe(true);
    expect(t.lanes.bulk.send(Buffer.from('b'))).toBe(true);
    expect(t.media!.send(Buffer.from('m'))).toBe(true);
    if (rig.receivedData.length < 4) await fourReceived.promise;
    expect(rig.receivedData.map((d) => [d.lane, Buffer.from(d.payload).toString('utf8')])).toEqual([
      [RtcLaneId.Control, 'c'],
      [RtcLaneId.Events, 'e'],
      [RtcLaneId.Bulk, 'b'],
      [RtcLaneId.Media, 'm'],
    ]);

    await manager.shutdown();
  });

  test('handles per-lane PAUSE/DRAIN backpressure without blocking sibling lanes', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper();
        return rig.proc;
      },
    });

    const t = await manager.openSession({ role: 'offerer' });
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await t.waitForOpen(2000);

    let bulkDrains = 0;
    let controlDrains = 0;
    const bulkDrained = Promise.withResolvers<void>();
    t.lanes.bulk.onDrain(() => {
      bulkDrains++;
      bulkDrained.resolve();
    });
    t.lanes.control.onDrain(() => controlDrains++);

    // Helper signals backpressure on bulk lane only.
    rig.emitPause(t.sid, RtcLaneId.Bulk, 1048576);
    await flush();

    expect(t.lanes.bulk.send(Buffer.from('chunk-1'))).toBe(false);
    // Sibling control lane remains completely unblocked!
    expect(t.lanes.control.send(Buffer.from('urgent-ctrl'))).toBe(true);

    // Helper signals bulk lane drained below low-water mark.
    rig.emitDrain(t.sid, RtcLaneId.Bulk, 4096);
    await bulkDrained.promise;

    expect(bulkDrains).toBe(1);
    expect(controlDrains).toBe(0);
    expect(t.lanes.bulk.send(Buffer.from('chunk-2'))).toBe(true);

    await manager.shutdown();
  });

  test('waits for both local stdin pipe drain and helper DRAIN before emitting lane onDrain', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper({ highWaterMarkStdin: 64 });
        return rig.proc;
      },
    });

    const t = await manager.openSession({ role: 'offerer' });
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await t.waitForOpen(2000);

    let drains = 0;
    const drained = Promise.withResolvers<void>();
    t.lanes.bulk.onDrain(() => {
      drains++;
      drained.resolve();
    });

    // Pause reading from fake stdin so writes fill the 64-byte stream buffer and return false.
    rig.stdin.pause();
    rig.emitPause(t.sid, RtcLaneId.Bulk, 256 * 1024);
    await flush();

    let returnedFalse = false;
    for (let i = 0; i < 8; i++) {
      if (!t.lanes.bulk.send(Buffer.alloc(128, 0xaa))) {
        returnedFalse = true;
      }
    }
    expect(returnedFalse).toBe(true);

    // Helper sends DRAIN while stdin pipe is STILL paused -> lane must NOT drain yet.
    rig.emitDrain(t.sid, RtcLaneId.Bulk, 0);
    await flush();
    await flush();
    expect(drains).toBe(0);

    // Resuming stdin drains the pipe -> now onDrain fires cleanly.
    rig.stdin.resume();
    await drained.promise;
    expect(drains).toBe(1);

    await manager.shutdown();
  });

  test('executes in-process ICE restart transparently without closing L0 transport', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper();
        return rig.proc;
      },
    });

    const t = await manager.openSession({ role: 'offerer' });
    let closeCalls = 0;
    t.onClose(() => closeCalls++);

    const restartEvents: RtcIceRestartEvent[] = [];
    const restartCompleted = Promise.withResolvers<void>();
    t.onIceRestart((ev) => {
      restartEvents.push(ev);
      if (ev.phase === 'completed') restartCompleted.resolve();
    });

    const received: string[] = [];
    const gotBefore = Promise.withResolvers<void>();
    const gotAfter = Promise.withResolvers<void>();
    t.lanes.control.onMessage((m) => {
      received.push(Buffer.from(m).toString('utf8'));
      if (received.length === 1) gotBefore.resolve();
      if (received.length === 2) gotAfter.resolve();
    });

    await t.createOffer();
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await t.waitForOpen(2000);

    rig.emitData(t.sid, RtcLaneId.Control, Buffer.from('before'));
    await gotBefore.promise;

    // Trigger ICE restart; answer completes restart without closing Transport.
    const restartOffer = await t.iceRestart();
    expect(restartOffer.type).toBe('offer');
    expect(restartOffer.iceRestart).toBe(true);
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await restartCompleted.promise;

    expect(closeCalls).toBe(0);
    expect(t.iceRestartCount).toBe(1);
    expect(restartEvents.map((e) => e.phase)).toEqual(['started', 'completed']);

    // Existing onMessage handler continues receiving seamlessly post-restart.
    rig.emitData(t.sid, RtcLaneId.Control, Buffer.from('after'));
    await gotAfter.promise;
    expect(received).toEqual(['before', 'after']);

    await manager.shutdown();
  });

  test('enforces maxSessions, recovers from helper crash, and honors idle shutdown', async () => {
    const rigs: FakeHelperRig[] = [];
    const manager = new RtcHelperManager({
      enabled: true,
      maxSessions: 2,
      idleTimeoutMs: 40,
      spawnProcess: () => {
        const rig = createFakeHelper();
        rigs.push(rig);
        return rig.proc;
      },
    });

    const s1 = await manager.openSession({ role: 'offerer' });
    const s2 = await manager.openSession({ role: 'answerer' });
    await expect(manager.openSession({ role: 'offerer' })).rejects.toMatchObject({
      code: 'max_sessions_reached',
    });

    // Unexpected helper exit closes all active sessions and allows lazy respawn.
    const reasons: string[] = [];
    const s1Closed = Promise.withResolvers<void>();
    const s2Closed = Promise.withResolvers<void>();
    s1.onClose((r) => {
      reasons.push(r);
      s1Closed.resolve();
    });
    s2.onClose((r) => {
      reasons.push(r);
      s2Closed.resolve();
    });
    rigs[0]!.crash(137, null);
    await Promise.all([s1Closed.promise, s2Closed.promise]);
    await flush();

    expect(reasons).toEqual(['helper_exited:137', 'helper_exited:137']);
    expect(manager.isRunning).toBe(false);
    expect(manager.activeSessionCount).toBe(0);

    // Next openSession lazily spawns a fresh helper, and closing it triggers idle teardown.
    const s3 = await manager.openSession({ role: 'offerer' });
    expect(rigs.length).toBe(2);
    expect(manager.isRunning).toBe(true);
    jest.useFakeTimers();
    s3.close('done');
    expect(manager.activeSessionCount).toBe(0);

    jest.advanceTimersByTime(50);
    jest.useRealTimers();
    await flush();
    expect(manager.isRunning).toBe(false);
  });

  test('rejects open event with negotiated maxMessage below 64 KiB', async () => {
    let rig!: FakeHelperRig;
    const initSent = Promise.withResolvers<void>();
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper({ autoRespond: false });
        rig.onCmd((_sid, cmd) => {
          if (cmd.op === 'init') initSent.resolve();
        });
        return rig.proc;
      },
    });

    const openP = manager.openSession({ role: 'offerer' });
    await initSent.promise;
    rig.emitEvent(1, { op: 'ack', opRef: 'init' });
    const t = await openP;

    let closeReason = '';
    t.onClose((r) => {
      closeReason = r;
    });
    const waitP = t.waitForOpen(2000);
    rig.emitEvent(t.sid, { op: 'open', maxMessage: MIN_MAX_MESSAGE - 1, lanes: ['control', 'events', 'bulk'] });

    await expect(waitP).rejects.toMatchObject({ code: 'session_closed' });
    expect(closeReason).toBe('max_message_too_small');

    await manager.shutdown();
  });

  test('enforces per-(sid, lane) byte credit without blocking sibling lanes or other sessions', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper();
        return rig.proc;
      },
    });

    const s1 = await manager.openSession({
      role: 'offerer',
      highWaterMark: 32 * 1024,
      lowWaterMark: 8 * 1024,
      preHandlerQueueCap: 64 * 1024,
    });
    const s2 = await manager.openSession({
      role: 'offerer',
      highWaterMark: 32 * 1024,
      lowWaterMark: 8 * 1024,
      preHandlerQueueCap: 64 * 1024,
    });
    await s1.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await s2.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await Promise.all([s1.waitForOpen(2000), s2.waitForOpen(2000)]);

    // init command propagates inboundCredit matching preHandlerQueueCap.
    const init1 = rig.receivedCmds.find((c) => c.sid === s1.sid && c.cmd.op === 'init');
    expect(init1?.cmd.op === 'init' && init1.cmd.inboundCredit).toBe(64 * 1024);

    let s1BulkDrains = 0;
    let s2BulkDrains = 0;
    const s1BulkDrained = Promise.withResolvers<void>();
    s1.lanes.bulk.onDrain(() => {
      s1BulkDrains++;
      s1BulkDrained.resolve();
    });
    s2.lanes.bulk.onDrain(() => {
      s2BulkDrains++;
    });

    // Exhaust Session 1 bulk's 32 KiB outbound credit in two 16 KiB chunks.
    expect(s1.lanes.bulk.send(Buffer.alloc(16 * 1024, 1))).toBe(true);
    expect(s1.lanes.bulk.send(Buffer.alloc(16 * 1024, 2))).toBe(false);

    // Session 1's sibling control/events lanes and Session 2's bulk/control lanes stay completely unblocked.
    expect(s1.lanes.control.send(Buffer.from('s1-ctrl'))).toBe(true);
    expect(s1.lanes.events.send(Buffer.from('s1-evt'))).toBe(true);
    expect(s2.lanes.bulk.send(Buffer.alloc(16 * 1024, 3))).toBe(true);
    expect(s2.lanes.control.send(Buffer.from('s2-ctrl'))).toBe(true);

    // Replenishing credit for Session 1 bulk wakes ONLY Session 1 bulk.
    rig.emitCredit(s1.sid, RtcLaneId.Bulk, 24 * 1024);
    await s1BulkDrained.promise;
    expect(s1BulkDrains).toBe(1);
    expect(s2BulkDrains).toBe(0);
    expect(s1.lanes.bulk.send(Buffer.alloc(8 * 1024, 4))).toBe(true);

    // Consuming inbound reliable data emits batched FrameCredit back to the helper; media does not.
    const creditSent = Promise.withResolvers<{ sid: number; lane: number; grant: number }>();
    rig.onCredit((entry) => {
      if (entry.sid === s1.sid && entry.lane === RtcLaneId.Bulk) creditSent.resolve(entry);
    });
    rig.emitData(s1.sid, RtcLaneId.Bulk, Buffer.alloc(16 * 1024, 0x11));
    for (const id of [1, 2, 3]) rig.emitData(s1.sid, RtcLaneId.Media, Buffer.alloc(32 * 1024, id));
    await flush();
    expect(rig.receivedCredits).toEqual([]);
    s1.lanes.bulk.onMessage(() => {});
    const media: number[] = [];
    s1.media!.onMessage((frame) => media.push(frame[0]!));
    expect(media).toEqual([2, 3]);
    const granted = await creditSent.promise;
    expect(granted).toEqual({ sid: s1.sid, lane: RtcLaneId.Bulk, grant: 16 * 1024 });
    expect(rig.receivedCredits.some((c) => c.lane === RtcLaneId.Media)).toBe(false);

    await manager.shutdown();
  });

  test('caps inbound FrameCredit batch against maxMessage so small preHandlerQueueCap cannot deadlock Go waitRecvCredit', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper({ maxMessage: 131072 });
        return rig.proc;
      },
    });

    // 1. preQueueCap <= maxMessage (64 KiB <= 128 KiB): effectiveBatch clamps to 1,
    //    so consuming a 1 KiB frame flushes FrameCredit(1024) immediately instead of
    //    leaving Go's recvCredit below a subsequent 64 KiB frame.
    const smallCap = await manager.openSession({ role: 'offerer', preHandlerQueueCap: 64 * 1024 });
    await smallCap.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await smallCap.waitForOpen(2000);

    const smallGrant = Promise.withResolvers<{ sid: number; lane: number; grant: number }>();
    rig.onCredit((entry) => {
      if (entry.sid === smallCap.sid && entry.lane === RtcLaneId.Bulk) smallGrant.resolve(entry);
    });
    smallCap.lanes.bulk.onMessage(() => {});
    rig.emitData(smallCap.sid, RtcLaneId.Bulk, Buffer.alloc(1024, 0x55));
    expect(await smallGrant.promise).toEqual({ sid: smallCap.sid, lane: RtcLaneId.Bulk, grant: 1024 });

    // 2. Default 4 MiB preQueueCap with 128 KiB maxMessage keeps full 256 KiB batching.
    const defaultCap = await manager.openSession({ role: 'offerer' });
    await defaultCap.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await defaultCap.waitForOpen(2000);
    defaultCap.lanes.bulk.onMessage(() => {});
    rig.emitData(defaultCap.sid, RtcLaneId.Bulk, Buffer.alloc(1024, 0x66));
    await flush();
    expect(rig.receivedCredits.some((c) => c.sid === defaultCap.sid && c.lane === RtcLaneId.Bulk)).toBe(false);

    const batchedGrant = Promise.withResolvers<{ sid: number; lane: number; grant: number }>();
    rig.onCredit((entry) => {
      if (entry.sid === defaultCap.sid && entry.lane === RtcLaneId.Bulk) batchedGrant.resolve(entry);
    });
    rig.emitData(defaultCap.sid, RtcLaneId.Bulk, Buffer.alloc(255 * 1024, 0x77));
    expect(await batchedGrant.promise).toEqual({ sid: defaultCap.sid, lane: RtcLaneId.Bulk, grant: 256 * 1024 });

    await manager.shutdown();
  });

  test('does not pause sibling session when one session triggers stdin pipe backpressure', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper({ highWaterMarkStdin: 64 });
        return rig.proc;
      },
    });

    const s1 = await manager.openSession({ role: 'offerer' });
    const s2 = await manager.openSession({ role: 'offerer' });
    await s1.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await s2.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await Promise.all([s1.waitForOpen(2000), s2.waitForOpen(2000)]);

    // Session 2 is paused only by helper PAUSE (never wrote into full stdin).
    let s2Drains = 0;
    const s2Drained = Promise.withResolvers<void>();
    s2.lanes.bulk.onDrain(() => {
      s2Drains++;
      s2Drained.resolve();
    });
    rig.emitPause(s2.sid, RtcLaneId.Bulk, 256 * 1024);
    await flush();

    // Session 1 fills stdin while stdin is paused -> sets waitingForPipeDrain ONLY on s1.lanes.bulk.
    rig.stdin.pause();
    expect(s1.lanes.bulk.send(Buffer.alloc(256, 0xaa))).toBe(false);

    // Helper sends DRAIN to Session 2 while stdin is still paused -> Session 2 drains immediately!
    rig.emitDrain(s2.sid, RtcLaneId.Bulk, 0);
    await s2Drained.promise;
    expect(s2Drains).toBe(1);

    rig.stdin.resume();
    await manager.shutdown();
  });

  test('preserves structured Go error codes and dispatches unmatched async errors without rejecting unrelated pending ops', async () => {
    let rig!: FakeHelperRig;
    const managerErrors: Array<{ sid: number; err: RtcTransportError }> = [];
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      onError: (err, sid) => managerErrors.push({ sid, err }),
      spawnProcess: () => {
        rig = createFakeHelper({ autoRespond: false });
        return rig.proc;
      },
    });

    const openP = manager.openSession({ role: 'offerer' });
    // Wait for init command to arrive on fake stdin, then ack it.
    await flush();
    rig.emitEvent(1, { op: 'ack', opRef: 'init' });
    const t = await openP;

    const sessionErrors: RtcTransportError[] = [];
    const offError = t.onError((err) => sessionErrors.push(err));

    // 1. Pending setRemoteDescription must NOT be rejected by async errors with no opRef or opRef='data'.
    const remoteDescP = t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await flush();
    rig.emitEvent(t.sid, { op: 'error', code: 'datachannel_error', message: 'lane bulk: sctp reset' });
    rig.emitEvent(t.sid, { op: 'error', code: 'send_failed', message: 'lane bulk not open', opRef: 'data' });
    rig.emitEvent(t.sid, { op: 'error', code: 'future_unknown_code', message: 'future error' });
    rig.emitEvent(0, { op: 'error', code: 'framing_error', message: 'bad frame' });
    rig.emitEvent(t.sid, { op: 'ack', opRef: 'setRemoteDescription' });

    await expect(remoteDescP).resolves.toBeUndefined();
    expect(sessionErrors.map((e) => [e.code, e.helperCode, e.opRef])).toEqual([
      ['datachannel_error', 'datachannel_error', undefined],
      ['send_failed', 'send_failed', 'data'],
      ['protocol_error', 'future_unknown_code', undefined],
    ]);
    expect(managerErrors.map((x) => [x.sid, x.err.code, x.err.helperCode])).toEqual([
      [t.sid, 'datachannel_error', 'datachannel_error'],
      [t.sid, 'send_failed', 'send_failed'],
      [t.sid, 'protocol_error', 'future_unknown_code'],
      [0, 'framing_error', 'framing_error'],
    ]);

    // 2. Unsubscribe stops further session error callbacks.
    offError();

    // 3. Matched opRef error rejects that exact pending op with the real Go error code!
    const offerP = t.createOffer();
    await flush();
    rig.emitEvent(t.sid, { op: 'error', code: 'offer_failed', message: 'sdp generation failed', opRef: 'createOffer' });
    await expect(offerP).rejects.toMatchObject({
      name: 'RtcTransportError',
      code: 'offer_failed',
      helperCode: 'offer_failed',
      opRef: 'createOffer',
    });
    expect(sessionErrors.length).toBe(3);

    await manager.shutdown();
  });

  extended(
    'end-to-end loopback with real compiled Go/Pion rtc-transport helper (4 lanes + ICE restart)',
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'rtc-helper-it-'));
      const os = process.platform === 'win32' ? 'windows' : process.platform;
      const arch = process.arch === 'x64' ? 'amd64' : process.arch;
      const ext = process.platform === 'win32' ? '.exe' : '';
      const prebuilt = resolve(import.meta.dir, `../../../../dist/native/rtc-${os}-${arch}${ext}`);
      const binPath = join(tmp, `rtc-transport${ext}`);

      try {
        if (existsSync(prebuilt)) {
          // CI artifact downloads strip POSIX execute bits; copy into tmp and chmod +x.
          copyFileSync(prebuilt, binPath);
          if (process.platform !== 'win32') chmodSync(binPath, 0o755);
        } else {
          const buildSh = resolve(import.meta.dir, '../../../../native/build.sh');
          if (process.platform === 'win32') {
            execFileSync('bash', [buildSh, 'host', 'rtc', binPath], { stdio: 'pipe' });
          } else {
            execFileSync(buildSh, ['host', 'rtc', binPath], { stdio: 'pipe' });
          }
        }

        const offerMgr = new RtcHelperManager({
          enabled: true,
          binaryPath: binPath,
          args: ['--allow-loopback'],
          idleTimeoutMs: 0,
        });
        const answerMgr = new RtcHelperManager({
          enabled: true,
          binaryPath: binPath,
          args: ['--allow-loopback'],
          idleTimeoutMs: 0,
        });

        try {
          const offerer = await offerMgr.openSession({ role: 'offerer', enableMedia: true, includeLoopback: true });
          const answerer = await answerMgr.openSession({ role: 'answerer', enableMedia: true, includeLoopback: true });

          offerer.onIceCandidate((c) => answerer.addIceCandidate(c));
          answerer.onIceCandidate((c) => offerer.addIceCandidate(c));

          const offer = await offerer.createOffer();
          await answerer.setRemoteDescription(offer);
          const answer = await answerer.createAnswer();
          await offerer.setRemoteDescription(answer);

          const [openA, openB] = await Promise.all([offerer.waitForOpen(10_000), answerer.waitForOpen(10_000)]);
          expect(openA.maxMessage).toBeGreaterThanOrEqual(MIN_MAX_MESSAGE);
          expect(openB.maxMessage).toBeGreaterThanOrEqual(MIN_MAX_MESSAGE);

          // Wait for answerer media lane if opened slightly after core 3.
          await new Promise<void>((resolveMedia) => answerer.onMediaReady(() => resolveMedia()));

          // Exchange messages on all 4 lanes.
          const recv = new Promise<string[]>((resolveRecv) => {
            const items: string[] = [];
            const push = (tag: string, m: Uint8Array) => {
              items.push(`${tag}:${Buffer.from(m).toString('utf8')}`);
              if (items.length === 4) resolveRecv(items);
            };
            answerer.lanes.control.onMessage((m) => push('control', m));
            answerer.lanes.events.onMessage((m) => push('events', m));
            answerer.lanes.bulk.onMessage((m) => push('bulk', m));
            answerer.media!.onMessage((m) => push('media', m));
          });

          offerer.lanes.control.send(Buffer.from('c0'));
          offerer.lanes.events.send(Buffer.from('e0'));
          offerer.lanes.bulk.send(Buffer.from('b0'));
          offerer.media!.send(Buffer.from('m0'));

          const items = await recv;
          expect(items.sort()).toEqual(['bulk:b0', 'control:c0', 'events:e0', 'media:m0']);

          // Real in-process ICE restart through the Go/Pion binary.
          let closed = false;
          offerer.onClose(() => {
            closed = true;
          });
          const restartDone = new Promise<void>((resolveRestart) => {
            offerer.onIceRestart((ev) => {
              if (ev.phase === 'completed') resolveRestart();
            });
          });
          const restartOffer = await offerer.iceRestart();
          await answerer.setRemoteDescription(restartOffer);
          const restartAnswer = await answerer.createAnswer();
          await offerer.setRemoteDescription(restartAnswer);
          await restartDone;
          expect(closed).toBe(false);
          expect(offerer.iceRestartCount).toBe(1);

          // Confirm post-restart delivery across the same open Transport.
          const postMsg = new Promise<string>((resolvePost) => {
            offerer.lanes.events.onMessage((m) => resolvePost(Buffer.from(m).toString('utf8')));
          });
          answerer.lanes.events.send(Buffer.from('post-ice-restart-ok'));
          expect(await postMsg).toBe('post-ice-restart-ok');
        } finally {
          await offerMgr.shutdown();
          await answerMgr.shutdown();
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
