import { describe, expect, it, vi } from 'vitest';
import { TermChannel } from '../ops/hubChannels.ts';
import { BoundedQueue, BoundedQueueFullError, HubOpError, HubOpsLink, MobileActionUncertainError, MobileOpsClient } from '../ops/index.ts';
import type { MobileHublinkSession } from '../transport/index.ts';
import { createFakeLink } from './fakeLink.ts';

it('rejects unknown operation names before dispatch', () => {
  const client = new MobileOpsClient();
  for (const op of ['unknown', '/api/machines', '__proto__', 'constructor']) {
    expect(() => client.invoke(op, {})).toThrow(HubOpError);
  }
});

describe('Bounded Control & Terminal Queues', () => {
  it('enforces item-count and byte-size bounds cleanly on both reject and drop_oldest policies', () => {
    const strictQueue = new BoundedQueue<string>({
      name: 'control',
      maxItems: 2,
      maxBytes: 20,
      overflowPolicy: 'reject',
    });
    strictQueue.enqueue('a', 8);
    strictQueue.enqueue('b', 8);
    expect(() => strictQueue.enqueue('c', 4)).toThrow(BoundedQueueFullError);
    expect(strictQueue.stats().rejectedCount).toBe(1);
    expect(strictQueue.dequeue()).toBe('a');
    expect(() => strictQueue.enqueue('huge', 21)).toThrow(BoundedQueueFullError);

    const dropQueue = new BoundedQueue<string>({
      name: 'terminal',
      maxItems: 2,
      maxBytes: 100,
      overflowPolicy: 'drop_oldest',
    });
    dropQueue.enqueue('k1', 4);
    dropQueue.enqueue('k2', 4);
    const res = dropQueue.enqueue('k3', 4);
    expect(res.dropped).toEqual(['k1']);
    expect(dropQueue.stats().droppedCount).toBe(1);
    expect(dropQueue.dequeue()).toBe('k2');
    expect(dropQueue.dequeue()).toBe('k3');
  });

  it('limits queued UTF-8 bytes without evicting anything for an oversized input', async () => {
    const input = { machineId: 'm', terminal: 't', data: '猫🟢' };
    const bytes = new TextEncoder().encode('terminal.input' + JSON.stringify(input)).length;
    let now = 1;
    const client = new MobileOpsClient({ terminalQueueMaxBytes: bytes, terminalOverflowPolicy: 'drop_oldest', now: () => now });
    const old = client.call('terminal.input', input);
    expect(client.terminalQueueStats.bytes).toBe(bytes);
    expect(() => client.call('terminal.input', { ...input, data: input.data + 'x' })).toThrow(BoundedQueueFullError);
    expect(old.action.state).toBe('queued');
    const { action, promise } = client.call('terminal.input', input);
    await expect(old.promise).rejects.toThrow('queue overflow');
    expect(old.action).toMatchObject({ state: 'failed', error: 'dropped_queue_overflow', settledAt: 1 });
    expect(old.action.sentAt).toBeUndefined();
    const f = createFakeLink();
    now = 2;
    client.attachLink(f.link);
    expect(action).toMatchObject({ state: 'in_flight', sentAt: 2 });
    now = 3;
    f.sent[0]!.resolve({});
    await promise;
    expect(action).toMatchObject({ state: 'acked', sentAt: 2, settledAt: 3 });
  });

  it('maintains separate bounded caps for control commands vs terminal inputs inside MobileOpsClient', () => {
    const client = new MobileOpsClient({
      controlQueueMaxItems: 2,
      terminalQueueMaxItems: 3,
    });

    // Offline (no link attached): items accumulate in their respective bounded queues.
    client.call('inbox.list');
    client.call('inbox.list');
    expect(() => client.call('inbox.list')).toThrow(BoundedQueueFullError);
    expect(client.controlQueueStats.size).toBe(2);
    expect(client.controlQueueStats.rejectedCount).toBe(1);

    // Terminal queue is independent of full control queue!
    client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'ls\r' });
    client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'pwd\r' });
    client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'git status\r' });
    expect(() => client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'extra\r' })).toThrow(BoundedQueueFullError);
    expect(client.terminalQueueStats.size).toBe(3);
    expect(client.terminalQueueStats.rejectedCount).toBe(1);
  });

  it('bounds the operations in flight per queue and keeps the rest queued in order', async () => {
    const client = new MobileOpsClient({ controlMaxInFlight: 1, terminalMaxInFlight: 2 });
    const f = createFakeLink();
    client.attachLink(f.link);

    const a = client.call('inbox.list');
    client.call('inbox.list');
    client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'a' });
    client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'b' });
    client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'c' });
    expect(f.sent.map((s) => s.op)).toEqual(['inbox.list', 'terminal.input', 'terminal.input']);
    expect(client.controlQueueStats.size).toBe(1);
    expect(client.terminalQueueStats.size).toBe(1);

    // The first answer frees a place: the queued one goes, in order.
    f.sent[0]!.resolve({ states: [] });
    await expect(a.promise).resolves.toMatchObject({ ok: true, result: { states: [] } });
    expect(f.sent.map((s) => s.op)).toEqual(['inbox.list', 'terminal.input', 'terminal.input', 'inbox.list']);

    // A refusal of the Hub settles the action as failed (its outcome is known).
    f.sent[1]!.refuse('not_attached');
    await Promise.resolve();
    await Promise.resolve();
    expect(f.sent.map((s) => s.params.data ?? null)).toEqual([null, 'a', 'b', null, 'c']);
    expect(client.getUncertainActions()).toEqual([]);
  });
});

describe('a coding agent transcript’s pages (agents.tail)', () => {
  const S = '11111111-1111-4111-8111-111111111111';

  it('go in a queue of their own: a long poll holds no command’s place, and two at most are carried', async () => {
    const client = new MobileOpsClient({ controlMaxInFlight: 1 });
    const f = createFakeLink();
    client.attachLink(f.link);
    const long = client.call(
      'agents.tail',
      { machineId: 'm1', s: `claude~${S}~4`, wait: 10_000 },
      { signal: new AbortController().signal },
    );
    const back = client.call('agents.tail', { machineId: 'm1', s: `claude~${S}~4~b` });
    const third = client.call('agents.tail', { machineId: 'm1', s: `claude~${S}~0~b` });
    // The control queue's one place is still free for a command.
    client.call('inbox.list');
    expect(f.sent.map((s) => [s.op, s.params.s ?? null, s.params.wait ?? null])).toEqual([
      ['agents.tail', `claude~${S}~4`, 10_000],
      ['agents.tail', `claude~${S}~4~b`, null],
      ['inbox.list', null, null],
    ]);
    expect(client.inFlightOf('poll')).toBe(2);
    expect(client.pollQueueStats.size).toBe(1);
    // The page read answers: the queued one goes.
    f.sent[1]!.resolve({ tails: [] });
    await expect(back.promise).resolves.toMatchObject({ ok: true });
    expect(f.sent.map((s) => s.params.s ?? null).slice(-1)).toEqual([`claude~${S}~0~b`]);
    void long;
    void third;
  });

  it('end when aborted: out of the queue, or off the link, whose read is told to end, and its place freed', async () => {
    const client = new MobileOpsClient({ pollMaxInFlight: 1 });
    const f = createFakeLink();
    client.attachLink(f.link);
    const first = new AbortController();
    const second = new AbortController();
    const a = client.call('agents.tail', { machineId: 'm1', s: `claude~${S}~4`, wait: 10_000 }, { signal: first.signal });
    const b = client.call('agents.tail', { machineId: 'm1', s: `claude~${S}~4`, wait: 10_000 }, { signal: second.signal });
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.signal).toBe(first.signal);
    // The waiting one leaves its queue without reaching the link.
    second.abort();
    await expect(b.promise).rejects.toMatchObject({ code: 'aborted' });
    expect(client.pollQueueStats.size).toBe(0);
    // The one carried: the link's read sees the abort, its place is free.
    first.abort();
    await expect(a.promise).rejects.toMatchObject({ code: 'aborted' });
    expect(f.sent[0]!.signal!.aborted).toBe(true);
    expect(client.inFlightOf('poll')).toBe(0);
    const c = client.call('agents.tail', { machineId: 'm1', s: `claude~${S}~4`, wait: 10_000 });
    expect(f.sent).toHaveLength(2);
    // An answer that comes after the abort changes nothing.
    f.sent[0]!.resolve({ tails: [] });
    f.sent[1]!.resolve({ tails: [] });
    await expect(c.promise).resolves.toMatchObject({ ok: true });
    // Aborted before it was asked: never sent.
    const gone = new AbortController();
    gone.abort();
    await expect(
      client.call('agents.tail', { machineId: 'm1', s: `claude~${S}~4`, wait: 10_000 }, { signal: gone.signal }).promise,
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(f.sent).toHaveLength(2);
  });

  it('fail on a disconnect without being kept in doubt, and are asked again after it', async () => {
    const client = new MobileOpsClient();
    const f = createFakeLink();
    client.attachLink(f.link);
    const a = client.call('agents.tail', { machineId: 'm1', s: `claude~${S}~4`, wait: 10_000 });
    f.disconnect('wifi_drop');
    await expect(a.promise).rejects.toBeInstanceOf(Error);
    expect(a.action).toMatchObject({ state: 'failed', error: 'wifi_drop', sentAt: expect.any(Number), settledAt: expect.any(Number) });
    expect(client.getUncertainActions()).toEqual([]);
    // Asked while disconnected: it waits for the next session.
    const b = client.call('agents.tail', { machineId: 'm1', s: `claude~${S}~4`, wait: 10_000 });
    const next = createFakeLink();
    client.attachLink(next.link);
    expect(next.sent.map((s) => s.params.s)).toEqual([`claude~${S}~4`]);
    next.sent[0]!.resolve({ tails: [] });
    await expect(b.promise).resolves.toMatchObject({ ok: true });
  });
});

describe('a session’s choice (agents.choose)', () => {
  it('is kept in doubt when its outcome is unknown, never sent again by itself, and sent again only when asked', async () => {
    const client = new MobileOpsClient();
    const f = createFakeLink();
    client.attachLink(f.link);
    const choice = client.call('agents.choose', {
      generation: 'g',
      machineId: 'm1',
      terminal: 't1',
      session: '22222222-2222-4222-8222-222222222222',
    });
    expect(f.sent[0]).toMatchObject({
      op: 'agents.choose',
      params: { machineId: 'm1', terminal: 't1', session: '22222222-2222-4222-8222-222222222222' },
    });
    f.disconnect('wifi_drop');
    await expect(choice.promise).rejects.toBeInstanceOf(MobileActionUncertainError);
    expect(client.getUncertainActions().map((u) => [u.kind, u.targetId, u.payload.session])).toEqual([
      ['session', 't1', '22222222-2222-4222-8222-222222222222'],
    ]);
    const next = createFakeLink();
    client.attachLink(next.link);
    expect(next.sent).toEqual([]);
    const id = client.getUncertainActions()[0]!.id;
    await client.explicitlyResendUncertainAction(id);
    expect(next.sent.map((s) => [s.op, s.params.session])).toEqual([['agents.choose', '22222222-2222-4222-8222-222222222222']]);
  });
});

describe('Reconnect safety', () => {
  it.each([0, 1])('retires an opening channel after %i queued sends', async (sent) => {
    const emit = vi.fn();
    const close = vi.fn();
    let deliver!: (data: string | Uint8Array) => void;
    const send = vi.fn(() => {
      term.fail('lost');
      return true;
    });
    const term: TermChannel = new TermChannel(
      {
        emit,
        openChannel: async (_path, receive) => {
          deliver = receive;
          return { state: 'open', send, close };
        },
      },
      1000,
      1000,
    );
    const results = Promise.allSettled([term.ready('first', true), term.ready('second', true)]);
    if (!sent) term.fail('lost');
    expect((await results).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    deliver(JSON.stringify({ t: 'snapshot', m: 'first', terminals: [] }));
    expect(emit).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(sent);
    if (sent) expect(send).toHaveBeenCalledWith(JSON.stringify({ t: 'sub', m: 'first', passive: true }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('retires only the lost connection when a disconnect listener immediately attaches a successor', async () => {
    const client = new MobileOpsClient({ controlMaxInFlight: 1 });
    const old = createFakeLink();
    const next = createFakeLink();
    client.attachLink(old.link);
    const write = client.call('chat.send', { machineId: 'm', chatId: 'chat', text: 'old' });
    let read: Promise<unknown> | undefined;
    client.onConnection((up) => {
      if (up) return;
      client.attachLink(next.link);
      read = client.call('inbox.list').promise;
    });
    const events: boolean[] = [];
    client.onConnection((up) => events.push(up));
    old.disconnect();
    expect(events).toEqual([false, true]);
    await expect(write.promise).rejects.toBeInstanceOf(MobileActionUncertainError);
    expect(next.sent.map((item) => item.op)).toEqual(['inbox.list']);
    next.sent[0]!.resolve({});
    await expect(read).resolves.toMatchObject({ ok: true });
    expect(client.getUncertainActions().map((item) => item.id)).toEqual([write.action.id]);
  });

  it('isolates failing event and disconnect subscribers and still quarantines a pending write', async () => {
    const client = new MobileOpsClient();
    const link = createFakeLink();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      client.attachLink(link.link);
      const seen = vi.fn();
      const closed = vi.fn();
      const bad = () => {
        throw new Error('private payload');
      };
      client.onEvents(bad);
      client.onEvents(seen);
      client.onConnection(bad);
      client.onConnection(closed);
      link.emit({ v: 1, event: 'inbox.update', data: {} });
      expect(seen).toHaveBeenCalledTimes(1);
      const pending = client.call('chat.send', { machineId: 'm', chatId: 'c1', text: 'draft' });
      link.disconnect();
      await expect(pending.promise).rejects.toBeInstanceOf(MobileActionUncertainError);
      expect(closed).toHaveBeenCalledWith(false);
      expect(client.getUncertainActions()).toHaveLength(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private payload');
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves disconnected writes for review and only resends the confirmed approval', async () => {
    const client = new MobileOpsClient();
    const first = createFakeLink();
    client.attachLink(first.link);
    const target = { machineId: 'm1', chatId: 'c1' };
    const approval = client.call('chat.approve', { ...target, approvalId: 'confirm' }, { summary: 'Approve deployment' });
    const chat = client.call('chat.send', { ...target, text: 'go' });
    const input = client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'pwd\r' });
    expect(first.sent).toHaveLength(3);
    expect(client.inFlightCount).toBe(3);
    first.disconnect('network_lost');
    for (const { promise } of [approval, chat, input]) await expect(promise).rejects.toThrow(MobileActionUncertainError);
    expect(client.inFlightCount).toBe(0);

    const next = createFakeLink();
    client.attachLink(next.link);
    expect(client.getUncertainActions().map((row) => row.kind)).toEqual(['approval', 'chat', 'terminal']);
    expect(client.inFlightCount).toBe(0);
    expect(next.sent).toHaveLength(0);
    expect(client.dismissUncertainAction(input.action.id)).toBe(true);
    expect(next.sent).toHaveLength(0);
    expect(client.getUncertainActions()).toHaveLength(2);

    const resent = await client.explicitlyResendUncertainAction(approval.action.id);
    expect(resent.action.id).not.toBe(approval.action.id);
    expect(next.sent).toMatchObject([{ op: 'chat.approve', params: { ...target, approvalId: 'confirm' } }]);
    next.sent[0]!.resolve({});
    await expect(resent.promise).resolves.toMatchObject({ ok: true });
    expect(client.getUncertainActions().map((row) => row.id)).toEqual([chat.action.id]);
  });

  it('distinguishes a cancelled queued mutation from one already dispatched and ignores its late reply', async () => {
    const client = new MobileOpsClient({ terminalMaxInFlight: 1, now: () => 20 });
    const f = createFakeLink();
    client.attachLink(f.link);
    const first = new AbortController(),
      second = new AbortController();
    const send = (signal: AbortSignal) => client.call('terminal.input', { machineId: 'm', terminal: 't', data: 'x' }, { signal });
    const a = send(first.signal);
    const b = send(second.signal);
    expect(f.sent).toHaveLength(1);
    second.abort();
    await expect(b.promise).rejects.toMatchObject({ code: 'aborted' });
    first.abort();
    await expect(a.promise).rejects.toThrow(MobileActionUncertainError);
    f.sent[0]!.resolve({});
    await Promise.resolve();
    expect(client.getUncertainActions().map((x) => x.id)).toEqual([a.action.id]);
    expect(a.action).toMatchObject({ state: 'uncertain', sentAt: 20, settledAt: 20 });
    const preCancelled = send(first.signal);
    await expect(preCancelled.promise).rejects.toMatchObject({ code: 'aborted' });
    for (const { action } of [b, preCancelled]) {
      expect(action).toMatchObject({ state: 'failed', error: 'aborted', settledAt: 20 });
      expect(action.sentAt).toBeUndefined();
    }
    expect(f.sent).toHaveLength(1);
  });

  it('retains a terminal marker without allowing a resend when the input was not persisted', async () => {
    const client = new MobileOpsClient();
    client.replaceUncertainActions([
      { kind: 'terminal', id: 'old', payload: { machineId: 'm', terminal: 't' }, sentAt: 1, disconnectedAt: 2, targetId: 't', summary: '' },
    ]);
    const f = createFakeLink();
    client.attachLink(f.link);
    await expect(client.explicitlyResendUncertainAction('old')).rejects.toThrow();
    expect(client.getUncertainActions()).toHaveLength(1);
    expect(f.sent).toHaveLength(0);
  });

  it('quarantines a command the Hub reports lost (outcome unknown) without waiting for a disconnect', async () => {
    const client = new MobileOpsClient();
    const f = createFakeLink();
    client.attachLink(f.link);
    const send = client.call('chat.send', { machineId: 'm1', chatId: 'c1', text: 'deploy now' });
    const list = client.call('inbox.list');
    // The link stays up, but these two answers were lost (the chat
    // subscription ended before the Hub's ack).
    f.sent[0]!.lose('lost');
    f.sent[1]!.lose('lost');
    await expect(send.promise).rejects.toThrow(MobileActionUncertainError);
    await expect(list.promise).rejects.toThrow('lost');
    expect(list.action).toMatchObject({ state: 'failed', sentAt: expect.any(Number), settledAt: expect.any(Number), error: 'lost' });
    expect(client.connected).toBe(true);
    expect(client.getUncertainActions().map((u) => u.kind)).toEqual(['chat']);
    // Nothing is resent by itself.
    expect(f.sent.length).toBe(2);
  });

  it('fails an unsent mutation on disconnect and quarantines only the dispatched one', async () => {
    const client = new MobileOpsClient({ controlMaxInFlight: 1 });
    const t1 = createFakeLink();
    client.attachLink(t1.link);

    // The first goes in flight; the second sits queued locally.
    const first = client.call('chat.send', { machineId: 'm1', chatId: 'c1', text: 'first msg' });
    const second = client.call('chat.deny', { machineId: 'm1', chatId: 'c1', approvalId: 'ap_queued' });

    expect(t1.sent.length).toBe(1);
    expect(client.controlQueueStats.size).toBe(1);

    // The second operation never left the device.
    t1.disconnect('wifi_switch');
    await expect(first.promise).rejects.toThrow(MobileActionUncertainError);
    await expect(second.promise).rejects.toThrow('disconnected_before_dispatch');
    expect(second.action.state).toBe('failed');

    const t2 = createFakeLink();
    client.attachLink(t2.link);
    expect(t2.sent.length).toBe(0);
    expect(client.getUncertainActions().map((row) => row.id)).toEqual([first.action.id]);
  });

  it('supports reload hydration & namespace replacement via replaceUncertainActions without leaking across namespaces', async () => {
    const emitted: Array<readonly unknown[]> = [];
    const client = new MobileOpsClient({
      onUncertainChange: (items) => emitted.push(items),
    });

    // Hydrate persisted uncertain actions from IndexedDB (e.g. after PWA reload).
    client.replaceUncertainActions([
      {
        id: 'u_reload_approve',
        kind: 'approval',
        targetId: 'ap_reload',
        summary: 'Approve migration',
        payload: { machineId: 'm1', chatId: 'c1', approvalId: 'ap_reload', decision: 'approve' },
        sentAt: 1000,
        disconnectedAt: 1050,
      },
      {
        id: 'u_reload_dismiss',
        kind: 'chat',
        targetId: 'c1',
        summary: 'Hello after reload',
        payload: { machineId: 'm1', chatId: 'c1', text: 'Hello after reload' },
        sentAt: 1010,
        disconnectedAt: 1050,
      },
    ]);

    // Replacing on hydration/switch must NOT emit a stale write callback.
    expect(emitted.length).toBe(0);
    expect(client.getUncertainActions().length).toBe(2);

    // Dismissing a hydrated action works cleanly and emits updated list.
    expect(client.dismissUncertainAction('u_reload_dismiss')).toBe(true);
    expect(emitted.length).toBe(1);
    expect(client.getUncertainActions().map((u) => u.id)).toEqual(['u_reload_approve']);

    // Explicitly resending a hydrated approval works cleanly over a live link.
    const t = createFakeLink();
    client.attachLink(t.link);
    expect(t.sent.length).toBe(0);
    const resent = await client.explicitlyResendUncertainAction('u_reload_approve');
    expect(t.sent.length).toBe(1);
    expect(t.sent[0]!.op).toBe('chat.approve');
    t.sent[0]!.resolve({});
    await expect(resent.promise).resolves.toMatchObject({ ok: true });

    // Clearing via replaceUncertainActions([]) on namespace switch prevents old actions from leaking.
    const tA = createFakeLink();
    client.attachLink(tA.link);
    const inFlightA = client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'echo A\r' });
    tA.disconnect('switch');
    await expect(inFlightA.promise).rejects.toThrow(MobileActionUncertainError);
    expect(client.getUncertainActions().length).toBe(1);

    // Switch namespace -> replace with empty list -> disconnect on Hub B only records Hub B's action!
    client.replaceUncertainActions([]);
    const tB = createFakeLink();
    client.attachLink(tB.link);
    const inFlightB = client.call('chat.send', { machineId: 'mB', chatId: 'cB', text: 'msg B' });
    tB.disconnect('drop');
    await expect(inFlightB.promise).rejects.toThrow(MobileActionUncertainError);
    expect(client.getUncertainActions().map((u) => u.summary)).toEqual(['msg B']);
  });

  it('dropQueued drains queued ops across all queues as failed without quarantining or leaking onto the next Hub', async () => {
    const client = new MobileOpsClient();
    const ctrl = client.call('machines.list');
    const term = client.call('terminal.input', { machineId: 'm1', terminal: 't1', data: 'echo hi\r' });
    const poll = client.call('agents.tail', { machineId: 'm1', s: 'claude~11111111-1111-4111-8111-111111111111~0', wait: 5_000 });

    expect(client.controlQueueStats.size).toBe(1);
    expect(client.terminalQueueStats.size).toBe(1);
    expect(client.pollQueueStats.size).toBe(1);

    client.dropQueued('hub_changed');

    await expect(ctrl.promise).rejects.toThrow(/hub_changed/);
    await expect(term.promise).rejects.toThrow(/hub_changed/);
    await expect(poll.promise).rejects.toThrow(/hub_changed/);
    expect(ctrl.action.state).toBe('failed');
    expect(term.action.state).toBe('failed');
    expect(poll.action.state).toBe('failed');
    expect(client.controlQueueStats.size).toBe(0);
    expect(client.terminalQueueStats.size).toBe(0);
    expect(client.pollQueueStats.size).toBe(0);
    // Dropped queued ops must NOT be falsely quarantined as uncertain.
    expect(client.getUncertainActions()).toEqual([]);

    // Attaching a new Hub's link must receive zero ops from the previous Hub.
    const nextHub = createFakeLink();
    client.attachLink(nextHub.link);
    expect(nextHub.sent).toEqual([]);
  });

  it('validates chat command parameters synchronously before opening /api/p/chat/ws or quarantining uncertain actions', async () => {
    const openStream = vi.fn(() => {
      throw new Error('must not open stream for invalid params');
    });
    const session = {
      mux: { openStream },
      onClose: () => {},
      close: () => {},
    } as unknown as MobileHublinkSession;

    const link = new HubOpsLink(session, { hubId: 'hub_validate' });
    await expect(link.execute('chat.send', { machineId: 'm1', chatId: 'c1', text: '' })).rejects.toThrow(HubOpError);
    await expect(link.execute('chat.send', { machineId: 'm1', chatId: 'c1', text: 'hi', delivery: 'invalid' })).rejects.toMatchObject({
      code: 'usage',
    });
    await expect(link.execute('chat.approve', { machineId: 'm1', chatId: 'c1', approvalId: '' })).rejects.toMatchObject({
      code: 'usage',
    });
    await expect(link.execute('chat.answer', { machineId: 'm1', chatId: 'c1', questionId: 'q1' })).rejects.toMatchObject({
      code: 'usage',
    });
    await expect(link.execute('chat.steer', { machineId: 'm1', chatId: 'c1', message: 'msg1', delivery: 'queue' })).rejects.toMatchObject({
      code: 'usage',
    });
    await expect(link.execute('chat.configure', { machineId: 'm1', chatId: 'c1', config: 'model', value: '' })).rejects.toMatchObject({
      code: 'usage',
    });
    expect(openStream).not.toHaveBeenCalled();

    // Through MobileOpsClient, invalid mutating ops fail immediately with `usage` and are never quarantined as uncertain.
    const client = new MobileOpsClient();
    client.attachLink(link);
    const badSend = await client.invoke('chat.send', { machineId: 'm1', chatId: 'c1', text: '', delivery: 'invalid' } as never).promise;
    const badAnswer = await client.invoke('chat.answer', { machineId: 'm1', chatId: 'c1', questionId: 'q1' } as never).promise;
    expect(badSend.ok).toBe(false);
    expect(badSend.error).toBe('usage');
    expect(badAnswer.ok).toBe(false);
    expect(badAnswer.error).toBe('usage');
    expect(openStream).not.toHaveBeenCalled();
    expect(client.getUncertainActions()).toEqual([]);
  });
});

it('same-tick operations on two pages never share the same local review identity', () => {
  const make = () => new MobileOpsClient({ now: () => 123 }).call('chat.send', { machineId: 'm', chatId: 'c', text: 'hello' }).action.id;
  expect(make()).not.toBe(make());
});

it('merges delayed hydration without replacing a live action or reviving a local dismissal', async () => {
  let now = 10;
  const client = new MobileOpsClient({ now: () => now });
  const link = createFakeLink();
  client.attachLink(link.link);
  const finish = client.beginReviewLoad();
  const a = client.call('chat.send', { machineId: 'm', chatId: 'c', text: 'a' });
  now = 20;
  const b = client.call('chat.send', { machineId: 'm', chatId: 'c', text: 'b' });
  now = 30;
  link.disconnect('lost');
  await Promise.allSettled([a.promise, b.promise]);
  const [first, second] = client.getUncertainActions();
  client.dismissUncertainAction(first!.id);
  const other = { ...first!, id: 'persisted', sentAt: 1, disconnectedAt: 2 };
  finish([first!, { ...second!, summary: 'stale' }, other]);
  expect(client.getUncertainActions()).toEqual([other, second]);
  const old = client.beginReviewLoad();
  client.replaceUncertainActions([]);
  expect(old([first!])).toBeUndefined();
  expect(client.getUncertainActions()).toEqual([]);
});

it('undo cannot reinsert a stale row removed by another page', async () => {
  const item = { id: 'one', kind: 'chat' as const, targetId: 'chat', summary: 'one', payload: {}, sentAt: 0, disconnectedAt: 1 };
  const client = new MobileOpsClient({ initialUncertain: [item], persistReviews: async () => new Set<string>() });
  const undo = client.putAsideUncertainActions(['one']);
  await undo();
  expect(client.getUncertainActions()).toEqual([]);
});

it.each(['connection', 'pairing', 'capacity', 'dismissal'])('rechecks a %s change during reservation before resending', async (reason) => {
  const record = {
    id: 'retry',
    kind: 'chat' as const,
    targetId: 'c',
    summary: 'one',
    payload: { machineId: 'm', chatId: 'c', text: 'one' },
    sentAt: 10,
    disconnectedAt: 11,
  };
  const restore = vi.fn(async () => true);
  const settle = vi.fn(async () => true);
  const client = new MobileOpsClient({
    controlMaxInFlight: 1,
    initialUncertain: [record],
    reserveReview: async () => ({ markerId: 'held', restore, settle }),
  });
  const first = createFakeLink(),
    next = createFakeLink();
  client.attachLink(first.link);
  const retry = client.explicitlyResendUncertainAction(record.id);
  if (reason === 'connection') client.attachLink(next.link);
  else if (reason === 'pairing') client.replaceUncertainActions([record]);
  else if (reason === 'dismissal') client.dismissUncertainAction(record.id);
  else client.call('inbox.list');
  await expect(retry).rejects.toMatchObject({ code: reason === 'capacity' ? 'queue_full' : 'review_changed' });
  const dismissed = reason === 'dismissal';
  expect(restore).toHaveBeenCalledTimes(dismissed ? 0 : 1);
  expect(settle).toHaveBeenCalledTimes(dismissed ? 1 : 0);
  expect(client.getUncertainActions()).toEqual(dismissed ? [] : [record]);
  expect([...first.sent, ...next.sent].some((sent) => sent.op === 'chat.send')).toBe(false);
});

it('does not reuse a prior confirmation even if the replacement connection has the same review id', async () => {
  const item = { id: 'old', kind: 'chat' as const, targetId: 'chat', summary: 'one', payload: {}, sentAt: 0, disconnectedAt: 1 };
  const client = new MobileOpsClient({ initialUncertain: [item] });
  client.attachLink(createFakeLink().link);
  const original = client.connectionId;
  const link = createFakeLink();
  client.attachLink(link.link);
  await expect(client.explicitlyResendUncertainAction(item.id, original, item)).rejects.toMatchObject({ code: 'review_changed' });
  client.replaceUncertainActions([{ ...item, summary: 'another' }]);
  await expect(client.explicitlyResendUncertainAction(item.id, client.connectionId, item)).rejects.toMatchObject({
    code: 'review_changed',
  });
  expect(link.sent).toHaveLength(0);
});

it('a delayed review reload cannot remove a live action and refreshing metadata never discards a live terminal payload', async () => {
  const ops = new MobileOpsClient();
  const link = createFakeLink();
  ops.attachLink(link.link);
  let resolve!: () => void;
  const held = new Promise<void>((r) => {
    resolve = r;
  });
  const refresh = ops.refreshReviews(async () => {
    await held;
    return [];
  });
  const current = ops.call('terminal.input', { machineId: 'm', terminal: 't', data: 'text' });
  link.disconnect('dropped');
  await expect(current.promise).rejects.toMatchObject({ code: 'action_outcome_uncertain' });
  resolve();
  await refresh;
  const record = ops.getUncertainActions()[0]!;
  expect(record.payload.data).toBe('text');
  await ops.refreshReviews(async () => [{ ...record, summary: '', payload: { machineId: 'm', terminal: 't' } }]);
  expect(ops.getUncertainActions()[0]).toBe(record);
  await ops.refreshReviews(async () => [{ ...record, reviewOnly: 'previous_pairing', summary: '', targetId: '', payload: {} }]);
  expect(ops.getUncertainActions()[0]?.payload).toEqual({});
});

it('does not block a new pairing’s refresh or report a previous pairing’s late write failure', async () => {
  const item = { id: 'old', kind: 'chat' as const, targetId: 'c', summary: '', payload: {}, sentAt: 1, disconnectedAt: 2 };
  const current = { ...item, id: 'new' };
  const warning = vi.fn();
  let fail!: (error: Error) => void;
  const ops = new MobileOpsClient({
    initialUncertain: [item],
    persistReviews: () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    onReviewStorageError: warning,
  });
  const undo = ops.putAsideUncertainActions([item.id]);
  ops.replaceUncertainActions([]);
  await ops.refreshReviews(async () => [current]);
  expect(ops.getUncertainActions()).toEqual([current]);
  fail(Error('quota'));
  await undo();
  expect(warning).not.toHaveBeenCalled();
  expect(ops.getUncertainActions()).toEqual([current]);
  await ops.refreshReviews(async () => []);
  expect(ops.getUncertainActions()).toEqual([]);
});

it('keeps a live review after a failed write and warns before an empty reload can hide it', async () => {
  const warning = vi.fn();
  const ops = new MobileOpsClient({
    persistReviews: async () => {
      throw Error('quota');
    },
    onReviewStorageError: warning,
  });
  const link = createFakeLink();
  ops.attachLink(link.link);
  const current = ops.call('terminal.input', { machineId: 'm', terminal: 't', data: 'text' });
  link.disconnect('dropped');
  await expect(current.promise).rejects.toMatchObject({ code: 'action_outcome_uncertain' });
  expect(warning).toHaveBeenCalledTimes(1);
  const read = vi.fn(async () => []);
  await ops.refreshReviews(read);
  expect(read).not.toHaveBeenCalled();
  expect(ops.getUncertainActions()[0]?.payload.data).toBe('text');
  ops.replaceUncertainActions([]);
  await ops.refreshReviews(read);
  expect(read).toHaveBeenCalledOnce();
});

function approvalReview(fields: Record<string, unknown>) {
  const item = {
    id: 'review',
    kind: 'approval' as const,
    targetId: 'q',
    summary: '',
    payload: { machineId: 'm', chatId: 'c', ...fields },
    sentAt: 1,
    disconnectedAt: 2,
  };
  const ops = new MobileOpsClient({ initialUncertain: [item] });
  const link = createFakeLink();
  ops.attachLink(link.link);
  return { item, ops, link };
}

it.each([undefined, 'broken'])('never interprets an incomplete stored decision (%s) as an approval', async (decision) => {
  const { item, ops, link } = approvalReview({ approvalId: 'q', decision });
  await expect(ops.explicitlyResendUncertainAction(item.id)).rejects.toMatchObject({ code: 'review_changed' });
  expect(link.sent).toHaveLength(0);
});

it.each([
  ['chat.deny', { approvalId: 'q', decision: 'deny', optionId: 'no' }],
  ['chat.answer', { questionId: 'q', answers: { q: ['green'] } }],
  ['chat.answer', { questionId: 'q', cancelled: true }],
] as const)('keeps the original decision and request when resending %s', async (op, fields) => {
  const { item, ops, link } = approvalReview(fields);
  const retry = await ops.explicitlyResendUncertainAction(item.id);
  expect(link.sent).toMatchObject([{ op, params: item.payload }]);
  link.sent[0]!.resolve({});
  await retry.promise;
});

it('accepts a journaled prompt before a lost reply and matches reviews by pairing, machine, chat and ID', async () => {
  const client = new MobileOpsClient();
  const link = createFakeLink();
  client.attachLink(link.link);
  const target = { machineId: 'm', chatId: 'chat' };
  const send = client.call('chat.send', { ...target, text: 'hello' });
  const clientId = link.sent[0]!.params.clientId;
  expect(clientId).toBeTruthy();
  const ev = { t: 'user', seq: 4, clientId };
  link.emit({ v: 1, event: 'chat.event', data: { ...target, ev } });
  link.disconnect();
  await expect(send.promise).resolves.toMatchObject({ ok: true });
  expect(client.getUncertainActions()).toEqual([]);

  const item = {
    id: 'a',
    kind: 'chat' as const,
    targetId: 'chat',
    summary: '',
    payload: { ...target, clientId, text: 'hello' },
    sentAt: 1,
    disconnectedAt: 2,
  };
  client.replaceUncertainActions([item]);
  const next = createFakeLink();
  client.attachLink(next.link);
  for (const data of [
    { ...target, ev: { ...ev, live: true } },
    { ...target, ev: { ...ev, t: 'permission' } },
    { ...target, ev, chatId: 'other' },
    { ...target, ev, machineId: 'other' },
  ])
    next.emit({ v: 1, event: 'chat.event', data });
  expect(client.getUncertainActions()).toEqual([item]);
  const read = client.call('chat.read', { ...target, after: 0 });
  next.sent[0]!.resolve({ events: [ev] });
  await read.promise;
  expect(client.getUncertainActions()).toEqual([]);
  expect(next.sent.map((s) => s.op)).toEqual(['chat.read']);
});
