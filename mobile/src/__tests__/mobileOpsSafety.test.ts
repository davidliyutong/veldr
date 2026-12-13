import { describe, expect, it, vi } from 'vitest';
import {
  BoundedQueue,
  BoundedQueueFullError,
  HubOpError,
  HubOpsLink,
  MOBILE_OP_SET_VERSION,
  MOBILE_V1_ALLOWED_OPS,
  MobileActionUncertainError,
  MobileOpForbiddenError,
  MobileOpsClient,
  assertAllowedMobileOp,
  isAllowedMobileOp,
} from '../ops/index.ts';
import type { MobileHublinkSession } from '../transport/index.ts';
import { createFakeLink } from './fakeLink.ts';

describe('Versioned Mobile v1 Operation Set Allowlist', () => {
  it('allows strictly v1 hub info, inbox, chat read/write/approval, terminal subscribe/input/end, own push target and agent session ops', () => {
    expect(MOBILE_OP_SET_VERSION).toBe(1);
    const allowed = [
      'hub.info',
      'machines.list',
      'inbox.list',
      'inbox.subscribe',
      'inbox.markSeen',
      'chat.list',
      'chat.read',
      'chat.subscribe',
      'chat.unsubscribe',
      'chat.send',
      'chat.approve',
      'chat.deny',
      'chat.answer',
      'chat.cancel',
      'chat.configure',
      'chat.withdraw',
      'chat.steer',
      'chat.compact',
      'chat.stopTask',
      'chat.close',
      'chat.archive',
      'chat.unarchive',
      'chat.side',
      'terminal.watch',
      'terminal.unwatch',
      'terminal.layout',
      'terminal.list',
      'terminal.subscribe',
      'terminal.unsubscribe',
      'terminal.input',
      'terminal.answer',
      'terminal.ack',
      'terminal.resize',
      'terminal.focus',
      'terminal.kill',
      'push.setTarget',
      'push.clearTarget',
      'push.presence',
      'agents.tail',
      'agents.resolve',
      'agents.candidates',
      'agents.choose',
    ];
    for (const op of allowed) {
      expect(isAllowedMobileOp(op)).toBe(true);
      expect(assertAllowedMobileOp(op)).toBe(op);
    }
    expect([...MOBILE_V1_ALLOWED_OPS].sort()).toEqual([...allowed].sort());
  });

  it('explicitly blocks files, vault, VS Code, GUI, generic HTTP forwarding, and unknown ops', () => {
    const client = new MobileOpsClient();
    const forbidden = [
      'files.list',
      'files.read',
      'files.write',
      'files.upload',
      'files.download',
      'vault.unlock',
      'vault.get',
      'vault.list',
      'vscode.open',
      'vscode.proxy',
      'gui.open',
      'gui.frame',
      'gui.input',
      'http.forward',
      'forward.open',
      'browser.open',
      '/api/m/local/p/files/read',
      'https://127.0.0.1:8080/internal',
      'admin.shutdown',
      // A terminal removed, relabelled or started, and the layout written: not the phone's.
      'terminal.rm',
      'terminal.label',
      'terminal.run',
      'doc.set',
    ];

    for (const op of forbidden) {
      expect(isAllowedMobileOp(op)).toBe(false);
      expect(() => assertAllowedMobileOp(op)).toThrow(MobileOpForbiddenError);
      expect(() => client.invoke(op, {})).toThrow(MobileOpForbiddenError);
    }
  });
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
    const choice = client.call('agents.choose', { machineId: 'm1', terminal: 't1', session: '22222222-2222-4222-8222-222222222222' });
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
    client.explicitlyResendUncertainAction(id);
    expect(next.sent.map((s) => [s.op, s.params.session])).toEqual([['agents.choose', '22222222-2222-4222-8222-222222222222']]);
  });
});

describe('Reconnect Safety Invariant (PLAN.md §8.4)', () => {
  it('NEVER automatically resends unknown-outcome approvals, chat submissions, or terminal inputs after disconnect/reconnect', async () => {
    const client = new MobileOpsClient();
    const t1 = createFakeLink();
    client.attachLink(t1.link);

    // 1. Send an approval, a chat submission, and a terminal input over link 1.
    const approval = client.call(
      'chat.approve',
      { machineId: 'm1', chatId: 'c1', approvalId: 'ap_deploy_prod' },
      { summary: 'Approve production deploy' },
    );
    const chatSubmit = client.call('chat.send', { machineId: 'm1', chatId: 'c1', text: 'Go ahead and merge PR #42' });
    const termInput = client.call('terminal.input', { machineId: 'm1', terminal: '%1', data: 'rm -rf ./tmp-build\r' });

    // All 3 went to the Hub and are currently in-flight with UNKNOWN outcome on Hub!
    expect(t1.sent.length).toBe(3);
    expect(client.inFlightCount).toBe(3);

    // 2. Link 1 abruptly disconnects BEFORE Hub sends any answer!
    t1.disconnect('network_lost');

    // All 3 promises reject with MobileActionUncertainError and move into uncertain state.
    await expect(approval.promise).rejects.toThrow(MobileActionUncertainError);
    await expect(chatSubmit.promise).rejects.toThrow(MobileActionUncertainError);
    await expect(termInput.promise).rejects.toThrow(MobileActionUncertainError);

    expect(client.inFlightCount).toBe(0);
    const uncertain = client.getUncertainActions();
    expect(uncertain.length).toBe(3);
    expect(uncertain.map((u) => u.kind)).toEqual(['approval', 'chat', 'terminal']);

    // 3. Attach a brand-new reconnected link 2!
    const t2 = createFakeLink();
    client.attachLink(t2.link);

    // CRITICAL INVARIANT: ZERO operations may be sent automatically on reconnect!
    expect(t2.sent.length).toBe(0);
    expect(client.inFlightCount).toBe(0);
    expect(client.getUncertainActions().length).toBe(3);

    // 4. User dismisses the terminal input (checked terminal, saw it already ran) -> still 0 sent.
    const termUncertain = uncertain.find((u) => u.kind === 'terminal')!;
    expect(client.dismissUncertainAction(termUncertain.id)).toBe(true);
    expect(t2.sent.length).toBe(0);
    expect(client.getUncertainActions().length).toBe(2);

    // 5. User explicitly chooses to resend the approval AFTER verifying it is still pending -> sends ONCE with a NEW id!
    const approvalUncertain = uncertain.find((u) => u.kind === 'approval')!;
    const resent = client.explicitlyResendUncertainAction(approvalUncertain.id);
    expect(resent.action.id).not.toBe(approvalUncertain.id);
    expect(t2.sent.length).toBe(1);
    expect(t2.sent[0]!.op).toBe('chat.approve');
    expect(t2.sent[0]!.params.approvalId).toBe('ap_deploy_prod');

    // Hub acknowledges the explicitly resent approval.
    t2.sent[0]!.resolve({});
    const reply = await resent.promise;
    expect(reply.ok).toBe(true);
    expect(client.getUncertainActions().length).toBe(1);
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
    expect(client.connected).toBe(true);
    expect(client.getUncertainActions().map((u) => u.kind)).toEqual(['chat']);
    // Nothing is resent by itself.
    expect(f.sent.length).toBe(2);
  });

  it('also quarantines queued mutating actions on disconnect so reconnect never replays stale commands', async () => {
    const client = new MobileOpsClient({ controlMaxInFlight: 1 });
    const t1 = createFakeLink();
    client.attachLink(t1.link);

    // The first goes in flight; the second sits queued locally.
    const first = client.call('chat.send', { machineId: 'm1', chatId: 'c1', text: 'first msg' });
    const second = client.call('chat.deny', { machineId: 'm1', chatId: 'c1', approvalId: 'ap_queued' });

    expect(t1.sent.length).toBe(1);
    expect(client.controlQueueStats.size).toBe(1);

    // Disconnect before the answer -> BOTH are quarantined as uncertain and NEVER auto-sent on reconnect!
    t1.disconnect('wifi_switch');
    await expect(first.promise).rejects.toThrow(MobileActionUncertainError);
    await expect(second.promise).rejects.toThrow(MobileActionUncertainError);

    const t2 = createFakeLink();
    client.attachLink(t2.link);
    expect(t2.sent.length).toBe(0);
    expect(client.getUncertainActions().length).toBe(2);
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
    const resent = client.explicitlyResendUncertainAction('u_reload_approve');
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
