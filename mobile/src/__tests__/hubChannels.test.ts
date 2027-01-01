// Deterministic lifecycle tests for TermChannel, ChatChannel, and JsonChannel:
// unified attachment phase transitions, timeout/detach late-response isolation,
// re-attach generation isolation, and channel close cleanup.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FrameKind, decodeFrame, deltaPayload, encodeFrame } from '@workspace/terminal/protocol';
import { ACK_FRAME_MS, CHANNEL_CLOSED, COMMAND_SUB_IDLE_MS, ChatChannel, TermChannel, type HubChannelHost } from '../ops/hubChannels.ts';
import { MobileOpsClient } from '../ops/client.ts';
import { HubOpError, LinkLostError, type MobileOpEventName } from '../ops/hubTypes.ts';
import { queueKindOf } from '../ops/table.ts';
import type { HublinkChannel } from '../transport/bridge.ts';
import { createFakeLink } from './fakeLink.ts';

const CHAT = 'c0123456789abcdef';

function createChannelHarness(opts?: { deferOpen?: boolean; initialState?: HublinkChannel['state'] }) {
  const sent: Array<Record<string, unknown> | Uint8Array> = [];
  const events: Array<{ event: MobileOpEventName; data: Record<string, unknown> }> = [];
  let onMessage: (data: string | Uint8Array) => void = () => {};
  let onClose: (reason: string) => void = () => {};
  let resolveOpen!: (ch: HublinkChannel) => void;
  let rejectOpen!: (err: Error) => void;
  const closeFn = vi.fn(() => {
    wire.state = 'closed';
  });
  const wire: { state: HublinkChannel['state']; send: HublinkChannel['send']; close: HublinkChannel['close'] } = {
    state: opts?.initialState ?? 'open',
    send: (data) => {
      if (wire.state !== 'open') return false;
      sent.push(typeof data === 'string' ? (JSON.parse(data) as Record<string, unknown>) : data);
      return true;
    },
    close: closeFn,
  };
  const host: HubChannelHost = {
    openChannel(_path, msgCb, closeCb) {
      onMessage = msgCb;
      onClose = closeCb;
      if (opts?.deferOpen) {
        return new Promise((res, rej) => {
          resolveOpen = res;
          rejectOpen = rej;
        });
      }
      return Promise.resolve(wire);
    },
    emit: (event, data) => events.push({ event, data }),
  };
  const json = () => sent.filter((m): m is Record<string, unknown> => !(m instanceof Uint8Array));
  return {
    host,
    wire,
    sent,
    json,
    events,
    closeFn,
    hub: (msg: Record<string, unknown> | Uint8Array) => onMessage(msg instanceof Uint8Array ? msg : JSON.stringify(msg)),
    hubClose: (reason: string) => onClose(reason),
    finishOpen: () => resolveOpen(wire),
    failOpen: (err: Error) => rejectOpen(err),
  };
}

function dataFrame(stream: number, bytes = 8): Uint8Array {
  const f = new Uint8Array(5 + bytes).fill(0x61);
  new DataView(f.buffer).setUint32(0, stream, true);
  f[4] = 0;
  return f;
}

describe('TermChannel attachment lifecycle & late responses', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('binds the terminal epoch synchronously and preserves ordered frame payloads in the same read', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);
    const sync = { epoch: 'epoch', seq: '9007199254740993' };
    const display = { bg: '#152839', cell: [9, 16] as [number, number] };
    const attached = term.attach('m1', 't1', 100, 25, 40, sync, display);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const req = json().find((m) => m.t === 'attach')!;
    expect(req.sync).toEqual(sync);
    expect(req.display).toEqual(display);
    const data = deltaPayload(BigInt(sync.seq) + 1n, { cols: 100, rows: 25 });
    hub({ t: 'attached', rid: req.rid, s: 7, epoch: sync.epoch });
    hub(encodeFrame(7, FrameKind.Grid, data));
    expect(events.slice(-2)).toMatchObject([
      { event: 'terminal.attached', data: { s: 7, epoch: sync.epoch } },
      { event: 'terminal.output', data: { s: 7, kind: FrameKind.Grid, data } },
    ]);
    await expect(attached).resolves.toMatchObject({ stream: 7 });
    await term.facts(7, { bg: '#ffffff' });
    expect(json().at(-1)).toEqual({ t: 'facts', s: 7, display: { bg: '#ffffff' } });
  });

  it('ignores duplicate attached messages for a live stream without detaching it', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);
    const attached = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const req = json().find((m) => m.t === 'attach')!;
    hub({ t: 'attached', rid: req.rid, s: 7, cols: 80, rows: 24 });
    await expect(attached).resolves.toEqual({ stream: 7, cols: 80, rows: 24 });

    // A duplicate attached for the already-live stream must not emit again or detach stream 7.
    hub({ t: 'attached', rid: req.rid, s: 7, cols: 80, rows: 24 });
    expect(events.filter((e) => e.event === 'terminal.attached')).toHaveLength(1);
    expect(json().some((m) => m.t === 'detach')).toBe(false);
    hub(dataFrame(7, 4));
    expect(events.filter((e) => e.event === 'terminal.output')).toHaveLength(1);
  });

  it('rejects on attach timeout, ignores late attached/output, and detaches the orphaned stream', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);
    const attached = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const req = json().find((m) => m.t === 'attach')!;

    const rejection = expect(attached).rejects.toBeInstanceOf(LinkLostError);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;

    // Late answer arrives well after the timeout microtask settled.
    hub({ t: 'attached', rid: req.rid, s: 42, cols: 80, rows: 24 });
    hub(dataFrame(42, 16));
    expect(events.filter((e) => e.event === 'terminal.attached' || e.event === 'terminal.output')).toEqual([]);
    expect(json().filter((m) => m.t === 'detach')).toEqual([{ t: 'detach', s: 42 }]);
  });

  it('aborts an attach detached while waiting for backend ready without sending wire attach', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);
    const attached = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);

    await expect(term.detach('m1', 't1')).resolves.toEqual({});
    await expect(attached).rejects.toMatchObject({ code: 'detached' });

    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    expect(json().some((m) => m.t === 'attach')).toBe(false);
    expect(events.filter((e) => e.event === 'terminal.attached')).toEqual([]);
  });

  it('detaches cleanly while awaiting server attach and releases any late stream', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);
    const attached = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const req = json().find((m) => m.t === 'attach')!;

    await expect(term.detach('m1', 't1')).resolves.toEqual({});
    await expect(attached).rejects.toMatchObject({ code: 'detached' });

    // Late attached and binary frame for the detached attempt are ignored and detached on the Hub.
    hub({ t: 'attached', rid: req.rid, s: 11, cols: 80, rows: 24 });
    hub(dataFrame(11, 12));
    expect(events.filter((e) => e.event === 'terminal.attached' || e.event === 'terminal.output')).toEqual([]);
    expect(json().filter((m) => m.t === 'detach')).toEqual([{ t: 'detach', s: 11 }]);
  });

  it('isolates re-attach generations from late attached and closed messages of the prior attempt', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);
    const first = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const rid1 = json().find((m) => m.t === 'attach')!.rid;

    await term.detach('m1', 't1');
    await expect(first).rejects.toMatchObject({ code: 'detached' });

    const second = term.attach('m1', 't1', 100, 30, 0);
    await vi.advanceTimersByTimeAsync(0);
    const rid2 = json()
      .filter((m) => m.t === 'attach')
      .at(-1)!.rid;
    expect(rid2).not.toBe(rid1);

    // Late messages for generation 1 cannot touch generation 2.
    hub({ t: 'attached', rid: rid1, s: 11, cols: 80, rows: 24 });
    hub({ t: 'closed', s: 11, reason: 'eof' });
    expect(events.filter((e) => e.event === 'terminal.attached' || e.event === 'session.notice')).toEqual([]);
    expect(json().filter((m) => m.t === 'detach')).toEqual([{ t: 'detach', s: 11 }]);

    // Generation 2 completes normally.
    hub({ t: 'attached', rid: rid2, s: 22, cols: 100, rows: 30 });
    hub(dataFrame(22, 6));
    await expect(second).resolves.toEqual({ stream: 22, cols: 100, rows: 30 });
    expect(events.filter((e) => e.event === 'terminal.attached').map((e) => e.data.s)).toEqual([22]);
    expect(events.filter((e) => e.event === 'terminal.output').map((e) => e.data.s)).toEqual([22]);
  });

  it('handles Hub res error for attach and frees the slot for a subsequent attach', async () => {
    const { host, json, hub } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);
    const first = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const rid1 = json().find((m) => m.t === 'attach')!.rid;
    hub({ t: 'res', rid: rid1, error: { kind: 'not_found', message: 'gone' } });
    await expect(first).rejects.toMatchObject({ code: 'not_found' });

    const second = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    const rid2 = json()
      .filter((m) => m.t === 'attach')
      .at(-1)!.rid;
    hub({ t: 'attached', rid: rid2, s: 33, cols: 80, rows: 24 });
    await expect(second).resolves.toEqual({ stream: 33, cols: 80, rows: 24 });
  });

  it('settles all pending waiters on channel close, cancels ack timers, and rejects new ops immediately', async () => {
    const { host, json, hub, hubClose, events } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);
    const attached = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'attached', rid: json().find((m) => m.t === 'attach')!.rid, s: 5, cols: 80, rows: 24 });
    await attached;
    term.ack(5, 100);

    const pendingAttach = term.attach('m1', 't2', 80, 24, 0);
    const pendingPreparing = term.attach('m2', 't3', 80, 24, 0);
    const pendingReady = term.ready('m3');
    const pendingCall = term.call('m1', 'list', {});
    await vi.advanceTimersByTimeAsync(0);

    hubClose('hub_restart');
    expect(term.dead).toBe(true);
    await expect(pendingAttach).rejects.toBeInstanceOf(LinkLostError);
    await expect(pendingPreparing).rejects.toBeInstanceOf(LinkLostError);
    await expect(pendingReady).rejects.toBeInstanceOf(LinkLostError);
    await expect(pendingCall).rejects.toBeInstanceOf(LinkLostError);

    expect(events.filter((e) => e.event === 'session.notice').map((e) => e.data)).toEqual([
      { kind: 'terminal.closed', machineId: 'm1', terminal: 't1', reason: CHANNEL_CLOSED },
      { kind: 'terminal.channelClosed', reason: 'hub_restart' },
    ]);

    // Pending ack timer was cleared; advancing time sends no acks.
    const sentBefore = json().length;
    await vi.advanceTimersByTimeAsync(ACK_FRAME_MS * 2);
    expect(json()).toHaveLength(sentBefore);

    // Subsequent calls on a dead channel reject immediately rather than waiting on ready/answer timeouts.
    await expect(term.ready('m4')).rejects.toBeInstanceOf(LinkLostError);
    await expect(term.attach('m1', 't4', 80, 24, 0)).rejects.toBeInstanceOf(LinkLostError);
    await expect(term.call('m1', 'list', {})).rejects.toBeInstanceOf(LinkLostError);
  });

  it('orders s1 input/resize before focus:false and detach, blocks rapid s2 attach on the drain barrier, and ignores stale s1 ops', async () => {
    const { host, sent, json, hub } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);

    const a1 = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const rid1 = json().find((m) => m.t === 'attach')!.rid;
    hub({ t: 'attached', rid: rid1, s: 10, cols: 80, rows: 24 });
    await expect(a1).resolves.toEqual({ stream: 10, cols: 80, rows: 24 });

    const startLen = sent.length;
    // Rapid sequence on the same tick: s1 input -> s1 giveBack resize -> s1 detach -> immediate s2 attach.
    const in1 = term.input('m1', 't1', 'ls\r', 10);
    const res1 = term.resize('m1', 't1', 100, 30, 10);
    const det1 = term.detach('m1', 't1', 10);
    const a2 = term.attach('m1', 't1', 0, 0, 0);

    await expect(in1).resolves.toEqual({ sent: 3 });
    await expect(res1).resolves.toEqual({});
    await expect(det1).resolves.toEqual({});
    await vi.advanceTimersByTimeAsync(0);

    // Inspect exact wire order after s1 was attached:
    //   1. data(s=10) -> 2. resize(s=10) -> 3. focus(s=10, false) -> 4. detach(s=10) -> 5. attach(rid2)
    const wireAfter = sent.slice(startLen).map((item) => {
      if (item instanceof Uint8Array) {
        const f = decodeFrame(item)!;
        return ['data', f.stream, new TextDecoder().decode(f.payload)];
      }
      return [item.t, item.s ?? null, item.focused ?? (item.cols ? `${item.cols}x${item.rows}` : null)];
    });
    expect(wireAfter).toEqual([
      ['data', 10, 'ls\r'],
      ['resize', 10, '100x30'],
      ['focus', 10, false],
      ['detach', 10, null],
      ['attach', null, null],
    ]);

    // Complete s2 attach.
    const rid2 = json()
      .filter((m) => m.t === 'attach')
      .at(-1)!.rid;
    expect(rid2).not.toBe(rid1);
    hub({ t: 'attached', rid: rid2, s: 20, cols: 100, rows: 30 });
    await expect(a2).resolves.toEqual({ stream: 20, cols: 100, rows: 30 });

    // Stale s1 input/resize/focus reject with not_attached and never hit the wire; stale s1 detach is a no-op.
    const sentBeforeStale = sent.length;
    await expect(term.input('m1', 't1', 'stale', 10)).rejects.toMatchObject({ code: 'not_attached' });
    await expect(term.resize('m1', 't1', 40, 20, 10)).rejects.toMatchObject({ code: 'not_attached' });
    await expect(term.focus('m1', 't1', false, 10)).rejects.toMatchObject({ code: 'not_attached' });
    await expect(term.detach('m1', 't1', 10)).resolves.toEqual({});
    expect(sent).toHaveLength(sentBeforeStale);

    // s2 remains alive and accepts its own resize.
    await expect(term.resize('m1', 't1', 120, 40, 20)).resolves.toEqual({});
    expect(json().at(-1)).toEqual({ t: 'resize', s: 20, cols: 120, rows: 40 });
  });

  it('aborts a re-attach cancelled while waiting on the prior stream drain barrier without sending wire attach', async () => {
    const { host, json, hub } = createChannelHarness();
    const term = new TermChannel(host, 5_000, 1_000);

    const a1 = term.attach('m1', 't1', 80, 24, 0);
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'backend', m: 'm1', state: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    hub({ t: 'attached', rid: json().find((m) => m.t === 'attach')!.rid, s: 10, cols: 80, rows: 24 });
    await a1;

    const r1 = term.resize('m1', 't1', 100, 30, 10);
    const d1 = term.detach('m1', 't1', 10);
    const a2 = term.attach('m1', 't1', 0, 0, 0);
    // Detach s2 immediately while it is still preparing behind s1's drain barrier.
    const d2 = term.detach('m1', 't1');

    await expect(a2).rejects.toMatchObject({ code: 'detached' });
    await expect(r1).resolves.toEqual({});
    await expect(d1).resolves.toEqual({});
    await expect(d2).resolves.toEqual({});
    await vi.advanceTimersByTimeAsync(0);

    // Only the initial attach was ever sent; s2 never dispatched.
    expect(json().filter((m) => m.t === 'attach')).toHaveLength(1);
    expect(json().filter((m) => m.t === 'detach')).toEqual([{ t: 'detach', s: 10 }]);
  });

  it('queues terminal.unsubscribe in the terminal lane behind queued terminal.input and terminal.resize', async () => {
    expect(queueKindOf('terminal.unsubscribe')).toBe('terminal');
    const client = new MobileOpsClient({ terminalMaxInFlight: 1 });
    const fake = createFakeLink();
    client.attachLink(fake.link);

    const inOp = client.call('terminal.input', { machineId: 'm1', terminal: 't1', s: 7, data: 'a' });
    const resizeOp = client.call('terminal.resize', { machineId: 'm1', terminal: 't1', s: 7, cols: 100, rows: 30 });
    const unsubOp = client.call('terminal.unsubscribe', { machineId: 'm1', terminal: 't1', s: 7 });

    // Only terminal.input is dispatched initially; resize and unsubscribe wait strictly in FIFO order.
    expect(fake.sent.map((s) => s.op)).toEqual(['terminal.input']);
    fake.sent[0]!.resolve({});
    await inOp.promise;
    expect(fake.sent.map((s) => s.op)).toEqual(['terminal.input', 'terminal.resize']);
    fake.sent[1]!.resolve({});
    await resizeOp.promise;
    expect(fake.sent.map((s) => s.op)).toEqual(['terminal.input', 'terminal.resize', 'terminal.unsubscribe']);
    fake.sent[2]!.resolve({});
    await unsubOp.promise;
  });
});

describe('ChatChannel attachment lifecycle & late responses', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores out-of-order events before attach and ignores duplicate attached for a live sub', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const ch = new ChatChannel(host, 1_000);
    const subPromise = ch.subscribe('m1', CHAT, { tail: 20 }, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const sub = json().find((m) => m.op === 'attach')!.sub as string;

    // Event before attached must not leak to the view.
    hub({ t: 'event', sub, ev: { t: 'user', seq: 1 } });
    expect(events).toEqual([]);

    hub({ t: 'attached', sub, chat: { id: CHAT }, first: 1 });
    await expect(subPromise).resolves.toMatchObject({ first: 1 });

    // Duplicate attached must not re-emit chat.attached or detach the live subscription.
    hub({ t: 'attached', sub, chat: { id: CHAT }, first: 1 });
    hub({ t: 'event', sub, ev: { t: 'user', seq: 2 } });
    expect(events.map((e) => e.event)).toEqual(['chat.attached', 'chat.event']);
    expect(json().some((m) => m.op === 'detach')).toBe(false);
  });

  it('rejects on subscribe timeout, ignores late attached/event/detached, and detaches the orphaned sub', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const ch = new ChatChannel(host, 1_000);
    const subPromise = ch.subscribe('m1', CHAT, { tail: 20 }, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const sub = json().find((m) => m.op === 'attach')!.sub as string;

    const rejection = expect(subPromise).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;

    hub({ t: 'attached', sub, chat: { id: CHAT }, first: 1 });
    hub({ t: 'event', sub, ev: { t: 'user', seq: 1 } });
    hub({ t: 'detached', sub, error: { code: 'gone' } });
    expect(events).toEqual([]);
    expect(json().filter((m) => m.op === 'detach')).toEqual([{ op: 'detach', sub }]);
  });

  it('detaches cleanly while attaching and ignores late attached and detached replies', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const ch = new ChatChannel(host, 1_000);
    const subPromise = ch.subscribe('m1', CHAT, { tail: 20 }, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const sub = json().find((m) => m.op === 'attach')!.sub as string;

    await expect(ch.unsubscribe('m1', CHAT, 'v1')).resolves.toEqual({});
    await expect(subPromise).rejects.toMatchObject({ code: 'detached' });

    hub({ t: 'attached', sub, chat: { id: CHAT }, first: 1 });
    hub({ t: 'event', sub, ev: { t: 'user', seq: 1 } });
    hub({ t: 'detached', sub });
    expect(events).toEqual([]);
  });

  it('isolates re-subscribe generations under the same ref from stale responses', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const ch = new ChatChannel(host, 1_000);
    const first = ch.subscribe('m1', CHAT, { tail: 20 }, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const sub1 = json().find((m) => m.op === 'attach')!.sub as string;

    await ch.unsubscribe('m1', CHAT, 'v1');
    await expect(first).rejects.toMatchObject({ code: 'detached' });

    const second = ch.subscribe('m1', CHAT, { from: 5 }, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const sub2 = json()
      .filter((m) => m.op === 'attach')
      .at(-1)!.sub as string;
    expect(sub2).not.toBe(sub1);

    // Late responses for sub1 cannot affect sub2.
    hub({ t: 'attached', sub: sub1, chat: { id: CHAT }, first: 1 });
    hub({ t: 'event', sub: sub1, ev: { t: 'user', seq: 1 } });
    hub({ t: 'detached', sub: sub1, error: { code: 'expired' } });
    expect(events).toEqual([]);

    // sub2 attaches and streams normally.
    hub({ t: 'attached', sub: sub2, chat: { id: CHAT }, first: 1 });
    hub({ t: 'event', sub: sub2, ev: { t: 'user', seq: 6 } });
    await expect(second).resolves.toMatchObject({ first: 1 });
    expect(events.map((e) => [e.event, e.data.ref])).toEqual([
      ['chat.attached', 'v1'],
      ['chat.event', 'v1'],
    ]);
  });

  it('times out unanswered commands, ignores late acks, and cleans up waiters and idle timers on channel close', async () => {
    const { host, json, hub, hubClose, events } = createChannelHarness();
    const ch = new ChatChannel(host, 1_000);
    const timedOutCmd = ch.command('m1', CHAT, () => ({ op: 'cancel' }));
    await vi.advanceTimersByTimeAsync(0);
    const cmdSub = json().find((m) => m.op === 'attach')!.sub as string;
    hub({ t: 'attached', sub: cmdSub, chat: { id: CHAT }, first: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const cmdId = json().find((m) => m.op === 'command')!.id as string;

    const timedOutRejection = expect(timedOutCmd).rejects.toBeInstanceOf(LinkLostError);
    await vi.advanceTimersByTimeAsync(1_000);
    await timedOutRejection;
    // Late ack after timeout is ignored; commander sub now has an idle timer armed.
    hub({ t: 'ack', id: cmdId });

    // Start a view attach + another pending command, then close the channel.
    const viewAttach = ch.subscribe('m1', 'c2', { tail: 10 }, 'v2');
    const pendingCmd = ch.command('m1', CHAT, () => ({ op: 'cancel' }));
    await vi.advanceTimersByTimeAsync(0);

    hubClose('channel_down');
    expect(ch.dead).toBe(true);
    await expect(viewAttach).rejects.toBeInstanceOf(LinkLostError);
    await expect(pendingCmd).rejects.toBeInstanceOf(LinkLostError);
    expect(events.filter((e) => e.event === 'session.notice').map((e) => e.data)).toEqual([
      { kind: 'chat.detached', machineId: 'm1', chatId: 'c2', ref: 'v2', code: CHANNEL_CLOSED },
    ]);

    // Idle timer was cleared on close; advancing past COMMAND_SUB_IDLE_MS sends no detach.
    const sentBefore = json().length;
    await vi.advanceTimersByTimeAsync(COMMAND_SUB_IDLE_MS + 1_000);
    expect(json()).toHaveLength(sentBefore);

    // New operations on a dead channel fail immediately with LinkLostError.
    await expect(ch.subscribe('m1', 'c3')).rejects.toBeInstanceOf(LinkLostError);
    await expect(ch.command('m1', CHAT, () => ({ op: 'cancel' }))).rejects.toBeInstanceOf(LinkLostError);
  });

  it('rejects awaiting view subscribe and emits chat.detached when Hub rejects with detached', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const ch = new ChatChannel(host, 1_000);
    const subPromise = ch.subscribe('m1', CHAT, {}, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const sub = json().find((m) => m.op === 'attach')!.sub as string;

    hub({ t: 'detached', sub, error: { code: 'not_found', message: 'missing chat' } });
    await expect(subPromise).rejects.toBeInstanceOf(HubOpError);
    await expect(subPromise).rejects.toMatchObject({ code: 'not_found' });
    expect(events.map((e) => e.data)).toEqual([{ kind: 'chat.detached', machineId: 'm1', chatId: CHAT, ref: 'v1', code: 'not_found' }]);
  });

  it('demotes view subscription to a draining slot on unsubscribe while commands are pending, opens fresh view on return, and detaches immediately on ack', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const ch = new ChatChannel(host, 5_000);

    const view1 = ch.subscribe('m1', CHAT, { tail: 20 }, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const sub1 = json().find((m) => m.op === 'attach')!.sub as string;
    hub({ t: 'attached', sub: sub1, chat: { id: CHAT }, first: 1 });
    await view1;
    events.length = 0;

    // Start a command on the view subscription, then leave the page (unsubscribe) before ack arrives.
    const cmd1 = ch.command('m1', CHAT, (id) => ({ op: 'prompt', content: [{ type: 'text', text: 'hi' }], clientId: id }));
    await vi.advanceTimersByTimeAsync(0);
    const cmd1Id = json().find((m) => m.op === 'command')!.id as string;

    await expect(ch.unsubscribe('m1', CHAT, 'v1')).resolves.toEqual({});
    // Must NOT detach sub1 while cmd1 is pending.
    expect(json().filter((m) => m.op === 'detach')).toEqual([]);

    // Events arriving on draining sub1 carry no ref (do not reach the unmounted view).
    hub({ t: 'event', sub: sub1, ev: { t: 'user', seq: 2, clientId: cmd1Id } });
    expect(events.filter((e) => e.data.ref !== undefined)).toEqual([]);

    // Returning immediately (even with the same ref 'v1') opens a fresh view subscription sub2.
    const view2 = ch.subscribe('m1', CHAT, { from: 2 }, 'v1');
    await vi.advanceTimersByTimeAsync(0);
    const sub2 = json()
      .filter((m) => m.op === 'attach')
      .at(-1)!.sub as string;
    expect(sub2).not.toBe(sub1);
    hub({ t: 'attached', sub: sub2, chat: { id: CHAT }, first: 1 });
    await view2;

    // A new command uses sub2 (not draining sub1).
    const cmd2 = ch.command('m1', CHAT, () => ({ op: 'cancel' }));
    await vi.advanceTimersByTimeAsync(0);
    const cmd2Id = json()
      .filter((m) => m.op === 'command')
      .at(-1)!.id as string;

    // Settling cmd1 immediately detaches draining sub1 without waiting for COMMAND_SUB_IDLE_MS, while leaving sub2 intact.
    hub({ t: 'ack', id: cmd1Id });
    await expect(cmd1).resolves.toEqual({});
    expect(json().filter((m) => m.op === 'detach')).toEqual([{ op: 'detach', sub: sub1 }]);

    // sub2 still delivers events and completes cmd2.
    hub({ t: 'ack', id: cmd2Id });
    await expect(cmd2).resolves.toEqual({});
    hub({ t: 'event', sub: sub2, ev: { t: 'turn', seq: 3, state: 'end' } });
    expect(events.filter((e) => e.event === 'chat.event' && e.data.ref === 'v1')).toHaveLength(1);
    expect(json().filter((m) => m.op === 'detach')).toEqual([{ op: 'detach', sub: sub1 }]);
  });

  it('keeps an awaiting view sub alive while draining a pending command and suppresses chat.attached', async () => {
    const { host, json, hub, events } = createChannelHarness();
    const ch = new ChatChannel(host, 5_000);

    const view1 = ch.subscribe('m1', CHAT, { tail: 20 }, 'v1');
    const cmd1 = ch.command('m1', CHAT, () => ({ op: 'cancel' }));
    await vi.advanceTimersByTimeAsync(0);
    const sub1 = json().find((m) => m.op === 'attach')!.sub as string;

    // Unsubscribe while sub1 is still awaiting attached and cmd1 is pending on it.
    await expect(ch.unsubscribe('m1', CHAT, 'v1')).resolves.toEqual({});
    expect(json().filter((m) => m.op === 'detach')).toEqual([]);

    // Hub finishes attach -> no chat.attached emitted to unmounted view, cmd1 dispatches on sub1.
    hub({ t: 'attached', sub: sub1, chat: { id: CHAT }, first: 1 });
    await view1;
    await vi.advanceTimersByTimeAsync(0);
    expect(events.filter((e) => e.event === 'chat.attached')).toEqual([]);
    const cmd1Id = json().find((m) => m.op === 'command')!.id as string;

    // Ack settles cmd1 and immediately detaches sub1.
    hub({ t: 'ack', id: cmd1Id });
    await expect(cmd1).resolves.toEqual({});
    expect(json().filter((m) => m.op === 'detach')).toEqual([{ op: 'detach', sub: sub1 }]);
  });
});

describe('JsonChannel phase transitions & stale callback isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes cleanly without sending queued writes when openChannel resolves with a non-open channel', async () => {
    const { host, json, events } = createChannelHarness({ initialState: 'closed' });
    const ch = new ChatChannel(host, 1_000);
    const sub = ch.subscribe('m1', CHAT, {}, 'v1');
    await expect(sub).rejects.toBeInstanceOf(LinkLostError);
    expect(ch.dead).toBe(true);
    expect(json()).toEqual([]);
    expect(events.map((e) => e.data)).toEqual([{ kind: 'chat.detached', machineId: 'm1', chatId: CHAT, ref: 'v1', code: CHANNEL_CLOSED }]);
  });

  it('closes a late-resolved channel and ignores stale callbacks after fail while opening', async () => {
    const { host, json, hub, hubClose, finishOpen, closeFn, events } = createChannelHarness({ deferOpen: true });
    const ch = new ChatChannel(host, 1_000);
    const sub = ch.subscribe('m1', CHAT, {}, 'v1');
    ch.fail('session_gone');
    await expect(sub).rejects.toBeInstanceOf(LinkLostError);

    finishOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(closeFn).toHaveBeenCalledOnce();
    expect(json()).toEqual([]);

    hub({ t: 'attached', sub: 's1', chat: { id: CHAT }, first: 1 });
    hubClose('late_close');
    expect(events).toEqual([]);
  });
});
