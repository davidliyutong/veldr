import { afterEach, expect, test } from 'bun:test';
import { HEADER_LEN, WINDOW } from '#shared/proto/hc/wire.ts';
import { Checkpoint, FrameKind, type TerminalCursor } from '../../../packages/hub-contract/src/terminal.ts';
import { CreditStream, OutputWindow } from './output.ts';
import { VtTracker } from './vt.ts';

const terminals: VtTracker[] = [];
function terminal() {
  const tracker = new VtTracker(80, 20);
  terminals.push(tracker);
  return tracker;
}

afterEach(() => {
  for (const t of terminals.splice(0)) t.dispose();
});

function source() {
  const vt = terminal();
  const output = new OutputWindow();
  const streams = new Set<CreditStream>();
  function attach(sync: true | TerminalCursor) {
    const frames: { kind: number; bytes: Buffer }[] = [];
    const stream = new CreditStream({
      vt,
      output,
      channel: 1,
      terminalAddr: 't1',
      observe: false,
      resizeNotifications: true,
      sync,
      history: 40,
      writeFrame(buf) {
        frames.push({ kind: buf[4]!, bytes: buf.subarray(HEADER_LEN) });
      },
      onDetach() {
        streams.delete(stream);
      },
    });
    streams.add(stream);
    stream.flush();
    const drain = () => {
      const received = frames.splice(0);
      stream.addCredit(received.reduce((sum, frame) => sum + frame.bytes.length, 0));
      return received;
    };
    return { frames, drain };
  }
  function emit(change: string | Buffer | { cols: number; rows: number }) {
    const data = typeof change === 'string' ? Buffer.from(change) : change;
    if (Buffer.isBuffer(data)) {
      vt.feed(data);
      output.append(data);
    } else output.resize(vt, data.cols, data.rows);
    for (const stream of streams) stream.flush();
  }
  return { attach, emit, output, vt };
}

test('one stalled viewer gets an exact replacement after eviction while a current viewer stays incremental', () => {
  const { attach, emit, output, vt } = source();
  emit('shell\x1b[?1049h\x1b[Hbefore');
  const slow = attach(true);
  const fast = attach({ epoch: output.epoch, seq: String(output.end) });
  expect(fast.drain().map((f) => f.kind)).toEqual([FrameKind.Synced]);
  // An ignored NUL occupies exactly one byte of credit and no screen cells.
  const block = Buffer.alloc(64 << 10);
  let seq = output.end;
  for (let i = 0; i < 68; i++) {
    emit(block);
    for (const frame of fast.drain()) {
      expect(frame.kind).toBe(FrameKind.Output);
      seq += BigInt(frame.bytes.length - 8);
      expect(frame.bytes.readBigUInt64BE()).toBe(seq);
    }
  }
  emit('\x1b[2;2Hafter\x1b[3;');
  expect(slow.drain().reduce((n, f) => n + f.bytes.length, 0)).toBe(WINDOW);
  const replacement = slow.drain();
  const image = new Checkpoint(replacement[0]!.bytes, true);
  for (const f of replacement) {
    expect(f.kind).toBe(FrameKind.Snapshot);
    image.append(f.bytes);
  }
  expect(image.complete).toBe(true);
  expect(image.seq).toBe(output.end);
  const restored = terminal();
  restored.restore(image.bytes);
  emit('3Hcontinued');
  const suffix = slow.drain();
  expect(suffix).toHaveLength(1);
  expect(suffix[0]!.kind).toBe(FrameKind.Output);
  restored.feed(suffix[0]!.bytes.subarray(8));
  expect(restored.screenText()).toBe('before\n after\n  continued');
  expect(restored.screenText()).toBe(vt.screenText());
});

test('a cursor inside a write resumes at that byte and traverses a grid change in order', () => {
  const { attach, emit, output } = source();
  emit('x好');
  emit({ cols: 72, rows: 12 });
  emit('y');
  const { epoch } = output;
  const frames = attach({ epoch, seq: '2' }).drain();
  expect(frames.map((f) => [f.kind, f.bytes.readBigUInt64BE()])).toEqual([
    [FrameKind.Output, 4n],
    [FrameKind.Grid, 5n],
    [FrameKind.Output, 6n],
    [FrameKind.Synced, 6n],
  ]);
  expect(frames[0]!.bytes.subarray(8)).toEqual(Buffer.from('好').subarray(1));
  expect(frames[1]!.bytes.subarray(8)).toEqual(Buffer.from([0, 72, 0, 12]));
  output.invalidate();
  expect(attach({ epoch, seq: '6' }).frames[0]!.kind).toBe(FrameKind.Snapshot);
});

test('growing a full screen with no shared history cannot pull a viewer’s saved prelude into live rows', () => {
  const { attach, emit, vt } = source();
  emit(Array.from({ length: 20 }, (_, i) => String(i)).join('\r\n'));
  const viewer = attach(true);
  viewer.drain();
  emit({ cols: 80, rows: 22 });
  const frames = viewer.drain();
  const image = new Checkpoint(frames[0]!.bytes, true);
  for (const frame of frames) image.append(frame.bytes);
  const restored = terminal();
  restored.restore(image.bytes);
  expect(restored.screenText()).toBe(vt.screenText());
  expect(restored.rows).toBe(22);
});

test('a small history request retains a split control sequence and leaves the full history for other viewers', () => {
  const { vt, attach, emit } = source();
  emit('oldest\r\n' + 'long line '.repeat(7).concat('\r\n').repeat(900) + 'last\x1b[2;');
  const mobile = vt.snapshot(40);
  const desktop = vt.snapshot(2000);
  expect(mobile.bytes.length).toBeLessThan(desktop.bytes.length / 2);
  const a = terminal(),
    b = terminal();
  a.restore(mobile.bytes);
  b.restore(desktop.bytes);
  expect(a.readText(2000)).not.toContain('oldest');
  expect(b.readText(2000)).toContain('oldest');
  for (const view of [a, b]) view.feed(Buffer.from('3H!'));
  emit('3H!');
  expect(a.screenText().split('\n')[1]?.[2]).toBe('!');
  expect(a.screenText()).toEqual(b.screenText());
  expect(a.screenText()).toEqual(vt.screenText());
  emit('\x1b[20;1H');
  const phone = attach(true);
  phone.drain();
  emit({ cols: 80, rows: 90 });
  const frames = phone.drain();
  const image = new Checkpoint(frames[0]!.bytes, true);
  for (const f of frames) {
    expect(f.kind).toBe(FrameKind.Snapshot);
    image.append(f.bytes);
  }
  a.restore(image.bytes);
  expect(a.screenText()).toEqual(vt.screenText());
  expect(a.screenText().split('\n')[71]?.[2]).toBe('!');
});
