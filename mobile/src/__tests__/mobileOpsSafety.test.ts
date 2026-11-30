import { describe, expect, it } from 'vitest';
import { utf8Decode, utf8Encode } from '../../../backend/shared/push/hpke.ts';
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
import type { Lane, Transport } from '../transport/transport.ts';

function createMockTransport(): {
  readonly transport: Transport;
  readonly sentControl: Array<Record<string, unknown>>;
  setBackpressure: (paused: boolean) => void;
  triggerDrain: () => void;
  deliverControl: (payload: Record<string, unknown>) => void;
  disconnect: (reason?: string) => void;
} {
  let backpressure = false;
  let closed = false;
  const sentControl: Array<Record<string, unknown>> = [];
  const drainFns = new Set<() => void>();
  const closeFns = new Set<(reason: string) => void>();
  let controlRecv: ((msg: Uint8Array) => void) | null = null;
  let eventsRecv: ((msg: Uint8Array) => void) | null = null;

  const makeLane = (kind: 'control' | 'events' | 'bulk'): Lane => ({
    send(msg: Uint8Array): boolean {
      if (closed) return false;
      if (kind === 'control') {
        sentControl.push(JSON.parse(utf8Decode(msg)) as Record<string, unknown>);
      }
      return !backpressure;
    },
    onDrain(fn) {
      drainFns.add(fn);
    },
    onMessage(fn) {
      if (kind === 'control') controlRecv = fn;
      if (kind === 'events') eventsRecv = fn;
    },
  });

  const transport: Transport = {
    kind: 'rtc',
    maxMessage: 65536,
    lanes: {
      control: makeLane('control'),
      events: makeLane('events'),
      bulk: makeLane('bulk'),
    },
    close(reason = 'closed') {
      if (closed) return;
      closed = true;
      for (const fn of [...closeFns]) fn(reason);
    },
    onClose(fn) {
      closeFns.add(fn);
    },
  };

  return {
    transport,
    sentControl,
    setBackpressure(paused: boolean) {
      backpressure = paused;
    },
    triggerDrain() {
      backpressure = false;
      for (const fn of [...drainFns]) fn();
    },
    deliverControl(payload) {
      controlRecv?.(utf8Encode(JSON.stringify(payload)));
    },
    disconnect(reason = 'network_drop') {
      transport.close(reason);
      void eventsRecv;
    },
  };
}

describe('Versioned Mobile v1 Operation Set Allowlist', () => {
  it('allows strictly v1 inbox, chat read/write/approval, and terminal subscribe/input ops', () => {
    expect(MOBILE_OP_SET_VERSION).toBe(1);
    const allowed = [
      'inbox.list',
      'inbox.subscribe',
      'inbox.markSeen',
      'chat.list',
      'chat.read',
      'chat.subscribe',
      'chat.send',
      'chat.approve',
      'chat.deny',
      'terminal.list',
      'terminal.subscribe',
      'terminal.unsubscribe',
      'terminal.input',
      'terminal.resize',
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

    // Offline (no transport attached): items accumulate in their respective bounded queues.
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
});

describe('Reconnect Safety Invariant (PLAN.md §8.4)', () => {
  it('NEVER automatically resends unknown-outcome approvals, chat submissions, or terminal inputs after disconnect/reconnect', async () => {
    const client = new MobileOpsClient();
    const t1 = createMockTransport();
    client.attachTransport(t1.transport);

    // 1. Send an approval, a chat submission, and a terminal input over Transport 1.
    const approval = client.submitApproval({
      machineId: 'm1',
      chatId: 'c1',
      approvalId: 'ap_deploy_prod',
      decision: 'approve',
      summary: 'Approve production deploy',
    });
    const chatSubmit = client.sendChatMessage('c1', 'Go ahead and merge PR #42', 'm1');
    const termInput = client.sendTerminalInput('m1', '%1', 'rm -rf ./tmp-build\r');

    // All 3 hit Transport 1 and are currently in-flight with UNKNOWN outcome on Hub!
    expect(t1.sentControl.length).toBe(3);
    expect(client.inFlightCount).toBe(3);

    // 2. Transport 1 abruptly disconnects BEFORE Hub sends any ack!
    t1.disconnect('network_lost');

    // All 3 promises reject with MobileActionUncertainError and move into uncertain state.
    await expect(approval.promise).rejects.toThrow(MobileActionUncertainError);
    await expect(chatSubmit.promise).rejects.toThrow(MobileActionUncertainError);
    await expect(termInput.promise).rejects.toThrow(MobileActionUncertainError);

    expect(client.inFlightCount).toBe(0);
    const uncertain = client.getUncertainActions();
    expect(uncertain.length).toBe(3);
    expect(uncertain.map((u) => u.kind)).toEqual(['approval', 'chat', 'terminal']);

    // 3. Attach a brand-new reconnected Transport 2!
    const t2 = createMockTransport();
    client.attachTransport(t2.transport);

    // CRITICAL INVARIANT: ZERO messages may be sent automatically on reconnect!
    expect(t2.sentControl.length).toBe(0);
    expect(client.inFlightCount).toBe(0);
    expect(client.getUncertainActions().length).toBe(3);

    // 4. User dismisses the terminal input (checked terminal, saw it already ran) -> still 0 sent.
    const termUncertain = uncertain.find((u) => u.kind === 'terminal')!;
    expect(client.dismissUncertainAction(termUncertain.id)).toBe(true);
    expect(t2.sentControl.length).toBe(0);
    expect(client.getUncertainActions().length).toBe(2);

    // 5. User explicitly chooses to resend the approval AFTER verifying it is still pending -> sends ONCE with a NEW id!
    const approvalUncertain = uncertain.find((u) => u.kind === 'approval')!;
    const resent = client.explicitlyResendUncertainAction(approvalUncertain.id);
    expect(resent.action.id).not.toBe(approvalUncertain.id);
    expect(t2.sentControl.length).toBe(1);
    expect(t2.sentControl[0]!.op).toBe('chat.approve');
    expect(t2.sentControl[0]!.id).toBe(resent.action.id);

    // Hub acknowledges the explicitly resent approval.
    t2.deliverControl({ v: 1, id: resent.action.id, ok: true, result: { approved: true } });
    const reply = await resent.promise;
    expect(reply.ok).toBe(true);
    expect(client.getUncertainActions().length).toBe(1);
  });

  it('also quarantines backpressure-queued mutating actions on disconnect so reconnect never replays stale commands', async () => {
    const client = new MobileOpsClient();
    const t1 = createMockTransport();
    t1.setBackpressure(true);
    client.attachTransport(t1.transport);

    // First send triggers backpressure pause; second sits queued locally.
    const first = client.sendChatMessage('c1', 'first msg', 'm1');
    const second = client.submitApproval({
      machineId: 'm1',
      chatId: 'c1',
      approvalId: 'ap_queued',
      decision: 'deny',
    });

    expect(t1.sentControl.length).toBe(1);
    expect(client.controlQueueStats.size).toBe(1);

    // Disconnect before drain -> BOTH are quarantined as uncertain and NEVER auto-sent on reconnect!
    t1.disconnect('wifi_switch');
    await expect(first.promise).rejects.toThrow(MobileActionUncertainError);
    await expect(second.promise).rejects.toThrow(MobileActionUncertainError);

    const t2 = createMockTransport();
    client.attachTransport(t2.transport);
    expect(t2.sentControl.length).toBe(0);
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

    // Explicitly resending a hydrated approval works cleanly over a live transport.
    const t = createMockTransport();
    client.attachTransport(t.transport);
    expect(t.sentControl.length).toBe(0);
    const resent = client.explicitlyResendUncertainAction('u_reload_approve');
    expect(t.sentControl.length).toBe(1);
    expect(t.sentControl[0]!.op).toBe('chat.approve');
    t.deliverControl({ v: 1, id: resent.action.id, ok: true });
    await expect(resent.promise).resolves.toMatchObject({ ok: true });

    // Clearing via replaceUncertainActions([]) on namespace switch prevents old actions from leaking.
    const tA = createMockTransport();
    client.attachTransport(tA.transport);
    const inFlightA = client.sendTerminalInput('m1', '%1', 'echo A\r');
    tA.disconnect('switch');
    await expect(inFlightA.promise).rejects.toThrow(MobileActionUncertainError);
    expect(client.getUncertainActions().length).toBe(1);

    // Switch namespace -> replace with empty list -> disconnect on Hub B only records Hub B's action!
    client.replaceUncertainActions([]);
    const tB = createMockTransport();
    client.attachTransport(tB.transport);
    const inFlightB = client.sendChatMessage('cB', 'msg B', 'mB');
    tB.disconnect('drop');
    await expect(inFlightB.promise).rejects.toThrow(MobileActionUncertainError);
    expect(client.getUncertainActions().map((u) => u.summary)).toEqual(['msg B']);
  });
});
