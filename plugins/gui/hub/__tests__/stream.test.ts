// What waits between the hub and a machine's window manager and between
// the hub and a browser window: commands to the agent are never dropped
// (acknowledgements and pointer motion coalesced, an agent that takes
// nothing has its stream reset), and a browser window's events are never
// refused while its frames are (one that takes no events is closed).
import { describe, expect, test } from 'bun:test';
import { Duplex, duplexPair } from 'node:stream';
import { Reader } from '../../../../backend/shared/lib/streamio.ts';
import { readGUI, type GUICommand } from '../../../../backend/shared/proto/agentproto/index.ts';
import type { Channel, Message } from '../../../../backend/kernel/channel.ts';
import { Outbox } from '../outbox.ts';
import { AttachStream } from '../stream.ts';

describe('commands to the agent', () => {
  test('coalesced, never dropped, reset when the agent takes nothing', async () => {
    const [ours, theirs] = duplexPair();
    const s = new AttachStream({ stream: ours, reader: new Reader(ours) }, { maxCommands: 8, detachMs: 1000 });
    // The first command is on its way: the others wait in the queue.
    s.send({ cmd: 'focus', id: 1 });
    s.send({ cmd: 'ack', id: 1, seq: 3 });
    s.send({ cmd: 'pointer', id: 1, x: 1, y: 1 });
    s.send({ cmd: 'pointer', id: 1, x: 2, y: 2 });
    s.send({ cmd: 'ack', id: 1, seq: 5 });
    s.send({ cmd: 'ack', id: 2, seq: 1 });
    s.send({ cmd: 'button', id: 1, x: 2, y: 2, button: 1, down: true });
    s.send({ cmd: 'pointer', id: 1, x: 9, y: 9 });
    const r = new Reader(theirs);
    const got: GUICommand[] = [];
    for (let i = 0; i < 6; i++) got.push(JSON.parse((await readGUI(r)).payload.toString()));
    expect(got).toEqual([
      { cmd: 'focus', id: 1 },
      { cmd: 'ack', id: 1, seq: 5 },
      { cmd: 'pointer', id: 1, x: 2, y: 2 },
      { cmd: 'ack', id: 2, seq: 1 },
      { cmd: 'button', id: 1, x: 2, y: 2, button: 1, down: true },
      { cmd: 'pointer', id: 1, x: 9, y: 9 },
    ]);
    s.close();
    // An agent that takes nothing: past maxCommands the stream is reset.
    const stuck = new Duplex({ read() {}, write() {} });
    const t = new AttachStream({ stream: stuck, reader: new Reader(stuck) }, { maxCommands: 4, detachMs: 1000 });
    for (let i = 0; i < 5; i++) t.send({ cmd: 'key', id: 1, keycode: 38 + i, down: true });
    expect(stuck.destroyed).toBe(false);
    t.send({ cmd: 'key', id: 1, keycode: 50, down: true });
    expect(stuck.destroyed).toBe(true);
  });
});

/** A channel that holds what it was given until taken. */
function channel(): Channel & { got: Message[]; closedWith?: string; take(): void } {
  const ch = {
    got: [] as Message[],
    buffered: 0,
    closedWith: undefined as string | undefined,
    send(m: Message) {
      ch.got.push(m);
      ch.buffered += typeof m === 'string' ? m.length : m.length;
    },
    close(_code?: number, reason?: string) {
      ch.closedWith = reason ?? '';
    },
    take() {
      ch.buffered = 0;
    },
  };
  return ch;
}

describe('a browser window', () => {
  test('frames are refused when it is behind, events are not', () => {
    const ch = channel();
    const out = new Outbox(ch, { maxMessages: 2, maxEvents: 3, maxBuffered: 1, writeMs: 60_000, now: () => 0 });
    expect(out.push(new Uint8Array(4))).toBe(true); // to the channel
    expect(out.push(new Uint8Array(4))).toBe(true);
    expect(out.push(new Uint8Array(4))).toBe(true);
    expect(out.push(new Uint8Array(4))).toBe(false); // two frames wait
    expect(out.push('{"ev":"video"}')).toBe(true); // an event is not refused
    expect(out.push('{"ev":"role"}')).toBe(true);
    expect(ch.got).toHaveLength(1);
    // The channel took it: what waits goes, in order.
    ch.take();
    out.flush();
    expect(ch.got).toHaveLength(2);
    ch.take();
    out.flush();
    ch.take();
    out.flush();
    ch.take();
    out.flush();
    expect(ch.got.slice(1).map((m) => (typeof m === 'string' ? m : 'frame'))).toEqual([
      'frame',
      'frame',
      '{"ev":"video"}',
      '{"ev":"role"}',
    ]);
    // A window that takes no events at all is closed.
    for (let i = 0; i < 4; i++) out.push(`{"ev":"stats","n":${i}}`);
    expect(ch.closedWith).toBe('too slow');
    out.close();
  });
});
