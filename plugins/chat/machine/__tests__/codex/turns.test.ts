// Unit tests for TurnController turn-targeted interrupt sequencing and steer framing.
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { Delivery, EventType, Mode, QueuedState, TurnState, type Event } from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Sink } from '../../adapter.ts';
import { SessionLifecycle } from '../../session-lifecycle.ts';
import { CodexTurnLifecycle } from '../../codex/lifecycle.ts';
import { Mapper } from '../../codex/mapping.ts';
import { NotificationRouter, type NotificationHost } from '../../codex/notifications.ts';
import { CODEX_TIMING, Lock, type AppServer, type Message } from '../../codex/protocol.ts';
import { Conn } from '../../codex/rpc.ts';
import { TurnController, type TurnHost } from '../../codex/turns.ts';

interface RpcCall {
  method: string;
  params: unknown;
}

function createHarness(onCall?: (method: string, params: unknown) => unknown) {
  const session = new SessionLifecycle();
  const turn = new CodexTurnLifecycle();
  const ac = new AbortController();
  const calls: RpcCall[] = [];
  const events: Event[] = [];
  const srv = {
    serial: 1,
    conn: {
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return onCall ? onCall(method, params) : {};
      },
    },
  } as unknown as AppServer;

  const host: TurnHost = {
    session,
    turn,
    thread: 'thread-1',
    cwd: '/tmp',
    srv,
    st: { model: 'gpt-5', effort: '', mode: Mode.Default },
    timing: { ...CODEX_TIMING, interruptGrace: 50 },
    signal: ac.signal,
    lock: new Lock(),
    hasPlanAsk: false,
    items: new Map(),
    children: new Map(),
    queue: [],
    emit: (...evs) => events.push(...evs),
    logf: () => {},
    commandRuns: () => false,
    restart: async () => {},
    supersedePlanAsk: () => null,
    cancelPlanAsk: () => {},
    supersedeAsyncAsk: () => {},
    takePending: () => [],
    markUsageStaleForCompact: () => {},
    resetNotificationsForRewind: () => {},
    clearTasksForRewind: () => {},
  };

  return {
    controller: new TurnController(host),
    host,
    session,
    turn,
    calls,
    events,
    signal: ac.signal,
  };
}

describe('Codex TurnController targeted interrupts', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test('cancel does not interrupt a subsequent turn if the compact turn ended before its id was polled', async () => {
    jest.useFakeTimers();
    const { controller, turn, calls, signal } = createHarness();

    // Turn A is an unidentified compaction turn.
    turn.beginCompact();
    const seqA = turn.seq;
    expect(seqA).toBeGreaterThan(0);

    const cancelling = controller.cancel(signal);

    // During the 20 ms poll wait, A receives its id and completes, then turn B begins and receives its id.
    turn.attachTurnId('turn-a', 'notification');
    expect(turn.seq).toBe(seqA);
    turn.complete();
    expect(turn.seq).toBe(0);
    turn.beginPrompt(Mode.Default, 'msg-b');
    const seqB = turn.seq;
    turn.attachTurnId('turn-b', 'reply');
    expect(turn.seq).toBe(seqB);
    expect(seqB).toBeGreaterThan(seqA);

    jest.advanceTimersByTime(20);
    await cancelling;

    expect(calls.filter((c) => c.method === 'turn/interrupt')).toEqual([]);
    expect(turn.isActive).toBe(true);
    expect(turn.turnId).toBe('turn-b');
  });

  test('Delivery.Interrupt does not interrupt the promoted message if the prior turn completes before its id arrives', async () => {
    jest.useFakeTimers();
    const { controller, host, turn, calls, signal } = createHarness((method) => {
      if (method === 'turn/start') return { turn: { id: 'turn-b' } };
      return {};
    });

    // Turn A is an unidentified prompt turn with an unrelated message already queued.
    turn.beginPrompt(Mode.Default, 'msg-a');
    const seqA = turn.seq;
    expect(seqA).toBeGreaterThan(0);
    const existingQueued: Message = {
      content: [{ type: 'text', text: 'later' }],
      message: 'msg-q',
      clientId: 'client-q',
    };
    host.queue.push(existingQueued);

    const interrupting = controller.prompt(
      {
        content: [{ type: 'text', text: 'urgent' }],
        delivery: Delivery.Interrupt,
        message: 'msg-m',
        clientId: 'client-m',
        recorded: false,
      },
      signal,
    );

    // Let prompt() acquire the lock, enqueue M at the front, release the lock, and enter the poll wait.
    await Promise.resolve();
    expect(host.queue.map((m) => m.message)).toEqual(['msg-m', 'msg-q']);

    // Turn A finishes normally before its id is polled; the front queued message M becomes turn B.
    const ended = turn.complete();
    expect(ended.interruptPolicy).toBe('drain');
    const next = host.queue.shift()!;
    expect(next.message).toBe('msg-m');
    await controller.sendQueued([next]);
    expect(turn.isActive).toBe(true);
    expect(turn.turnId).toBe('turn-b');
    expect(turn.seq).toBeGreaterThan(seqA);

    jest.advanceTimersByTime(20);
    await interrupting;

    expect(calls.filter((c) => c.method === 'turn/interrupt')).toEqual([]);
    expect(calls.filter((c) => c.method === 'turn/start')).toHaveLength(1);
    expect(host.queue).toEqual([existingQueued]);
    expect(turn.isActive).toBe(true);
    expect(turn.turnId).toBe('turn-b');
  });
});

interface OutboundRequest {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

function createStreamHarness() {
  const session = new SessionLifecycle();
  const turn = new CodexTurnLifecycle();
  const ac = new AbortController();
  const events: Event[] = [];
  const requests: OutboundRequest[] = [];
  const reqWaiters: Array<{ method: string; index: number; resolve: (r: OutboundRequest) => void }> = [];
  const evWaiters: Array<{ pred: (ev: Event) => boolean; resolve: (ev: Event) => void }> = [];

  let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({
    start(ctrl) {
      stdoutCtrl = ctrl;
    },
  });

  let stdinBuf = '';
  const decoder = new TextDecoder();
  const stdin = new WritableStream<Uint8Array>({
    write(chunk) {
      stdinBuf += decoder.decode(chunk, { stream: true });
      for (;;) {
        const nl = stdinBuf.indexOf('\n');
        if (nl < 0) break;
        const line = stdinBuf.slice(0, nl).trim();
        stdinBuf = stdinBuf.slice(nl + 1);
        if (!line) continue;
        const frame = JSON.parse(line) as OutboundRequest;
        requests.push(frame);
        for (let i = reqWaiters.length - 1; i >= 0; i--) {
          const w = reqWaiters[i]!;
          const matching = requests.filter((r) => r.method === w.method);
          if (matching.length > w.index) {
            reqWaiters.splice(i, 1);
            w.resolve(matching[w.index]!);
          }
        }
      }
    },
  });

  const sink: Sink = {
    event: () => {},
    permission: async () => ({ cancelled: true }),
    question: async () => ({ cancelled: true }),
    update: () => {},
  };

  let controller!: TurnController;
  let notifications!: NotificationRouter;
  let srv!: AppServer;

  const conn = new Conn(
    { stdin, stdout },
    {
      notification: (method, params, at) => notifications.notification(srv, method, params, at),
      request: () => {},
    },
    () => {},
  );
  srv = { serial: 1, conn } as unknown as AppServer;

  const host: TurnHost & NotificationHost = {
    session,
    turn,
    thread: 'thread-1',
    cwd: '/tmp',
    srv,
    st: { model: 'gpt-5', effort: '', mode: Mode.Default },
    timing: { ...CODEX_TIMING, interruptGrace: 50 },
    signal: ac.signal,
    lock: new Lock(),
    mapper: new Mapper('/tmp'),
    sink,
    hasPlanAsk: false,
    items: new Map(),
    children: new Map(),
    queue: [],
    current: (s) => s === srv,
    parentOf: (t) => ({ parent: '', main: typeof t !== 'string' || t === '' || t === 'thread-1' }),
    emit: (...evs) => {
      for (const ev of evs) {
        events.push(ev);
        for (let i = evWaiters.length - 1; i >= 0; i--) {
          const w = evWaiters[i]!;
          if (w.pred(ev)) {
            evWaiters.splice(i, 1);
            w.resolve(ev);
          }
        }
      }
    },
    logf: () => {},
    commandRuns: () => false,
    restart: async () => {},
    sendQueued: (q) => controller.sendQueued(q),
    startPlanAsk: () => () => {},
    supersedePlanAsk: () => null,
    cancelPlanAsk: () => {},
    startAsyncAsk: () => {},
    supersedeAsyncAsk: () => {},
    takePending: () => [],
    resolvePending: () => {},
    publishTasks: () => {},
    noteProcessIds: () => {},
    syncBgIfActive: () => {},
    syncBgAfterTurn: () => {},
    markUsageStaleForCompact: () => {},
    resetNotificationsForRewind: () => {},
    clearTasksForRewind: () => {},
  };

  notifications = new NotificationRouter(host);
  controller = new TurnController(host);

  const encoder = new TextEncoder();
  const pushFrames = (...frames: unknown[]) => {
    const payload = frames.map((f) => JSON.stringify(f)).join('\n') + '\n';
    stdoutCtrl.enqueue(encoder.encode(payload));
  };

  const waitForRequest = (method: string, index = 0): Promise<OutboundRequest> => {
    const matching = requests.filter((r) => r.method === method);
    if (matching.length > index) return Promise.resolve(matching[index]!);
    return new Promise((resolve) => reqWaiters.push({ method, index, resolve }));
  };

  const waitForEvent = (pred: (ev: Event) => boolean): Promise<Event> => {
    const found = events.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => evWaiters.push({ pred, resolve }));
  };

  const close = () => {
    conn.close();
    try {
      stdoutCtrl.close();
    } catch {
      // already closed
    }
  };

  return { controller, turn, events, requests, signal: ac.signal, pushFrames, waitForRequest, waitForEvent, close };
}

describe('Codex TurnController steer vs turn/completed framing', () => {
  const turnACompleted = {
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'turn-a', status: 'completed', items: [], error: null } },
  };

  test('(a) turn/completed before turn/steer "no active turn" error starts a new turn without losing m2', async () => {
    const h = createStreamHarness();
    try {
      h.turn.beginPrompt(Mode.Default, 'm1');
      h.turn.attachTurnId('turn-a', 'notification');

      const prompting = h.controller.prompt(
        { content: [{ type: 'text', text: 'more' }], delivery: Delivery.Steer, message: 'm2', clientId: 'c2', recorded: false },
        h.signal,
      );

      const steerReq = await h.waitForRequest('turn/steer');
      const turnAEnd = h.waitForEvent((e) => e.t === EventType.Turn && e.state === TurnState.End && e.item === 'turn-a');
      h.pushFrames(turnACompleted);
      await turnAEnd;

      h.pushFrames({ id: steerReq.id, error: { code: -32600, message: 'no active turn to steer' } });
      const startReq = await h.waitForRequest('turn/start');
      h.pushFrames({ id: startReq.id, result: { turn: { id: 'turn-b' } } });
      await prompting;

      const m2Queued = h.events.filter((e) => e.t === EventType.Queued && e.message === 'm2');
      expect(m2Queued.map((e) => e.state)).toEqual([QueuedState.Waiting, QueuedState.Taken]);
      const turnEndIdx = h.events.findIndex((e) => e.t === EventType.Turn && e.state === TurnState.End && e.item === 'turn-a');
      const takenIdx = h.events.findIndex((e) => e.t === EventType.Queued && e.message === 'm2' && e.state === QueuedState.Taken);
      expect(takenIdx).toBeGreaterThan(turnEndIdx);

      const starts = h.requests.filter((r) => r.method === 'turn/start');
      expect(starts).toHaveLength(1);
      expect(starts[0]!.params.clientUserMessageId).toBe('m2');
      expect((starts[0]!.params.input as Array<{ type: string; text?: string }>).map((x) => x.text)).toEqual(['more']);
      expect(h.turn.isActive).toBe(true);
      expect(h.turn.turnId).toBe('turn-b');
    } finally {
      h.close();
    }
  });

  test('(b) turn/steer "no active turn" error and turn/completed in the same read still starts a new turn', async () => {
    const h = createStreamHarness();
    try {
      h.turn.beginPrompt(Mode.Default, 'm1');
      h.turn.attachTurnId('turn-a', 'notification');

      const prompting = h.controller.prompt(
        { content: [{ type: 'text', text: 'more' }], delivery: Delivery.Steer, message: 'm2', clientId: 'c2', recorded: false },
        h.signal,
      );

      const steerReq = await h.waitForRequest('turn/steer');
      h.pushFrames({ id: steerReq.id, error: { code: -32600, message: 'no active turn to steer' } }, turnACompleted);

      const startReq = await h.waitForRequest('turn/start');
      h.pushFrames({ id: startReq.id, result: { turn: { id: 'turn-b' } } });
      await prompting;

      const m2Queued = h.events.filter((e) => e.t === EventType.Queued && e.message === 'm2');
      expect(m2Queued.map((e) => e.state)).toEqual([QueuedState.Waiting, QueuedState.Taken]);
      const turnEndIdx = h.events.findIndex((e) => e.t === EventType.Turn && e.state === TurnState.End && e.item === 'turn-a');
      const takenIdx = h.events.findIndex((e) => e.t === EventType.Queued && e.message === 'm2' && e.state === QueuedState.Taken);
      expect(takenIdx).toBeGreaterThan(turnEndIdx);

      const starts = h.requests.filter((r) => r.method === 'turn/start');
      expect(starts).toHaveLength(1);
      expect(starts[0]!.params.clientUserMessageId).toBe('m2');
      expect((starts[0]!.params.input as Array<{ type: string; text?: string }>).map((x) => x.text)).toEqual(['more']);
      expect(h.turn.isActive).toBe(true);
      expect(h.turn.turnId).toBe('turn-b');
    } finally {
      h.close();
    }
  });

  test('(c) turn/steer succeeding after turn/completed emits taken once without starting a new turn', async () => {
    const h = createStreamHarness();
    try {
      h.turn.beginPrompt(Mode.Default, 'm1');
      h.turn.attachTurnId('turn-a', 'notification');

      const prompting = h.controller.prompt(
        { content: [{ type: 'text', text: 'more' }], delivery: Delivery.Steer, message: 'm2', clientId: 'c2', recorded: false },
        h.signal,
      );

      const steerReq = await h.waitForRequest('turn/steer');
      const turnAEnd = h.waitForEvent((e) => e.t === EventType.Turn && e.state === TurnState.End && e.item === 'turn-a');
      h.pushFrames(turnACompleted);
      await turnAEnd;

      h.pushFrames({ id: steerReq.id, result: { turnId: 'turn-a' } });
      await prompting;

      const m2Queued = h.events.filter((e) => e.t === EventType.Queued && e.message === 'm2');
      expect(m2Queued.map((e) => e.state)).toEqual([QueuedState.Waiting, QueuedState.Taken]);
      const turnEndIdx = h.events.findIndex((e) => e.t === EventType.Turn && e.state === TurnState.End && e.item === 'turn-a');
      const takenIdx = h.events.findIndex((e) => e.t === EventType.Queued && e.message === 'm2' && e.state === QueuedState.Taken);
      expect(takenIdx).toBeGreaterThan(turnEndIdx);

      expect(h.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
      expect(h.turn.isActive).toBe(false);
    } finally {
      h.close();
    }
  });

  test('(d) cancel after steer withdraws the steer on "no active turn" instead of starting a new turn (turn/completed first)', async () => {
    const h = createStreamHarness();
    try {
      h.turn.beginPrompt(Mode.Default, 'm1');
      h.turn.attachTurnId('turn-a', 'notification');

      const prompting = h.controller.prompt(
        { content: [{ type: 'text', text: 'more' }], delivery: Delivery.Steer, message: 'm2', clientId: 'c2', recorded: false },
        h.signal,
      );

      const steerReq = await h.waitForRequest('turn/steer');
      const cancelling = h.controller.cancel(h.signal);
      const interruptReq = await h.waitForRequest('turn/interrupt');

      const turnAEnd = h.waitForEvent((e) => e.t === EventType.Turn && e.state === TurnState.End && e.item === 'turn-a');
      h.pushFrames(
        { id: interruptReq.id, result: {} },
        {
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-a', status: 'interrupted', items: [], error: null } },
        },
      );
      await turnAEnd;

      h.pushFrames({ id: steerReq.id, error: { code: -32600, message: 'no active turn to steer' } });
      await Promise.all([prompting, cancelling]);

      const m2Queued = h.events.filter((e) => e.t === EventType.Queued && e.message === 'm2');
      expect(m2Queued.map((e) => e.state)).toEqual([QueuedState.Waiting, QueuedState.Cancelled]);
      expect(h.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
      expect(h.turn.isActive).toBe(false);
    } finally {
      h.close();
    }
  });

  test('(e) cancel after steer withdraws the steer when "no active turn" and turn/completed arrive in the same read', async () => {
    const h = createStreamHarness();
    try {
      h.turn.beginPrompt(Mode.Default, 'm1');
      h.turn.attachTurnId('turn-a', 'notification');

      const prompting = h.controller.prompt(
        { content: [{ type: 'text', text: 'more' }], delivery: Delivery.Steer, message: 'm2', clientId: 'c2', recorded: false },
        h.signal,
      );

      const steerReq = await h.waitForRequest('turn/steer');
      const cancelling = h.controller.cancel(h.signal);
      const interruptReq = await h.waitForRequest('turn/interrupt');

      h.pushFrames(
        { id: interruptReq.id, result: {} },
        { id: steerReq.id, error: { code: -32600, message: 'no active turn to steer' } },
        {
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-a', status: 'interrupted', items: [], error: null } },
        },
      );
      await Promise.all([prompting, cancelling]);

      const m2Queued = h.events.filter((e) => e.t === EventType.Queued && e.message === 'm2');
      expect(m2Queued.map((e) => e.state)).toEqual([QueuedState.Waiting, QueuedState.Cancelled]);
      expect(h.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
      expect(h.turn.isActive).toBe(false);
    } finally {
      h.close();
    }
  });

  test('(f) cancel after turn/completed but before turn/steer "no active turn" reply still withdraws the steer', async () => {
    const h = createStreamHarness();
    try {
      h.turn.beginPrompt(Mode.Default, 'm1');
      h.turn.attachTurnId('turn-a', 'notification');

      const prompting = h.controller.prompt(
        { content: [{ type: 'text', text: 'more' }], delivery: Delivery.Steer, message: 'm2', clientId: 'c2', recorded: false },
        h.signal,
      );

      const steerReq = await h.waitForRequest('turn/steer');
      const turnAEnd = h.waitForEvent((e) => e.t === EventType.Turn && e.state === TurnState.End && e.item === 'turn-a');
      h.pushFrames(turnACompleted);
      await turnAEnd;

      await h.controller.cancel(h.signal);
      h.pushFrames({ id: steerReq.id, error: { code: -32600, message: 'no active turn to steer' } });
      await prompting;

      const m2Queued = h.events.filter((e) => e.t === EventType.Queued && e.message === 'm2');
      expect(m2Queued.map((e) => e.state)).toEqual([QueuedState.Waiting, QueuedState.Cancelled]);
      expect(h.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
      expect(h.turn.isActive).toBe(false);
    } finally {
      h.close();
    }
  });
});
