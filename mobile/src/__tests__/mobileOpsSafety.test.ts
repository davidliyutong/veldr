import { describe, expect, it } from 'vitest';
import {
  BoundedQueue,
  BoundedQueueFullError,
  MOBILE_OP_SET_VERSION,
  MobileActionUncertainError,
  MobileOpForbiddenError,
  MobileOpsClient,
  assertAllowedMobileOp,
  isAllowedMobileOp,
} from '../ops/index.ts';
import { createFakeLink } from './fakeLink.ts';

describe('Versioned Mobile v1 Operation Set Allowlist', () => {
  it('allows strictly v1 inbox, chat read/write/approval, and terminal subscribe/input ops', () => {
    expect(MOBILE_OP_SET_VERSION).toBe(1);
    const allowed = [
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
      'terminal.layout',
      'terminal.list',
      'terminal.subscribe',
      'terminal.unsubscribe',
      'terminal.input',
      'terminal.resize',
      'terminal.focus',
    ];
    for (const op of allowed) {
      expect(isAllowedMobileOp(op)).toBe(true);
      expect(assertAllowedMobileOp(op)).toBe(op);
    }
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
    client.listInbox();
    client.listInbox();
    expect(() => client.listInbox()).toThrow(BoundedQueueFullError);
    expect(client.controlQueueStats.size).toBe(2);
    expect(client.controlQueueStats.rejectedCount).toBe(1);

    // Terminal queue is independent of full control queue!
    client.sendTerminalInput('m1', '%1', 'ls\r');
    client.sendTerminalInput('m1', '%1', 'pwd\r');
    client.sendTerminalInput('m1', '%1', 'git status\r');
    expect(() => client.sendTerminalInput('m1', '%1', 'extra\r')).toThrow(BoundedQueueFullError);
    expect(client.terminalQueueStats.size).toBe(3);
    expect(client.terminalQueueStats.rejectedCount).toBe(1);
  });

  it('bounds the operations in flight per queue and keeps the rest queued in order', async () => {
    const client = new MobileOpsClient({ controlMaxInFlight: 1, terminalMaxInFlight: 2 });
    const f = createFakeLink();
    client.attachLink(f.link);

    const a = client.listInbox();
    client.listInbox();
    client.sendTerminalInput('m1', '%1', 'a');
    client.sendTerminalInput('m1', '%1', 'b');
    client.sendTerminalInput('m1', '%1', 'c');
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

describe('Reconnect Safety Invariant (PLAN.md §8.4)', () => {
  it('NEVER automatically resends unknown-outcome approvals, chat submissions, or terminal inputs after disconnect/reconnect', async () => {
    const client = new MobileOpsClient();
    const t1 = createFakeLink();
    client.attachLink(t1.link);

    // 1. Send an approval, a chat submission, and a terminal input over link 1.
    const approval = client.submitApproval({
      machineId: 'm1',
      chatId: 'c1',
      approvalId: 'ap_deploy_prod',
      decision: 'approve',
      summary: 'Approve production deploy',
    });
    const chatSubmit = client.sendChatMessage('c1', 'Go ahead and merge PR #42', 'm1');
    const termInput = client.sendTerminalInput('m1', '%1', 'rm -rf ./tmp-build\r');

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
    const send = client.sendChatMessage('c1', 'deploy now', 'm1');
    const list = client.listInbox();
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
    const first = client.sendChatMessage('c1', 'first msg', 'm1');
    const second = client.submitApproval({
      machineId: 'm1',
      chatId: 'c1',
      approvalId: 'ap_queued',
      decision: 'deny',
    });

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
    const inFlightA = client.sendTerminalInput('m1', '%1', 'echo A\r');
    tA.disconnect('switch');
    await expect(inFlightA.promise).rejects.toThrow(MobileActionUncertainError);
    expect(client.getUncertainActions().length).toBe(1);

    // Switch namespace -> replace with empty list -> disconnect on Hub B only records Hub B's action!
    client.replaceUncertainActions([]);
    const tB = createFakeLink();
    client.attachLink(tB.link);
    const inFlightB = client.sendChatMessage('cB', 'msg B', 'mB');
    tB.disconnect('drop');
    await expect(inFlightB.promise).rejects.toThrow(MobileActionUncertainError);
    expect(client.getUncertainActions().map((u) => u.summary)).toEqual(['msg B']);
  });
});
