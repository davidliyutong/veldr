// The agents' messages (docs/features/47-agent-collab.md): their bounds in
// SQLite, each agent's receive queue in the order it is delivered and its
// outbox, and the delivery of messages into their receivers' work by
// priority (delivery.ts) against a chat bridge that records its prompts.
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { running, testHub } from '../../../../backend/kernel/testing.ts';
import { SLUG } from '../../../../backend/shared/lib/brand.ts';
import type { PeriodicTaskTimers } from '../../../../backend/shared/lib/periodic-task.ts';
import { ChatProtoError } from '../../../../backend/shared/proto/chatproto/index.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import { DeliveryQueue, messagePrompt, type DeliveryEvent } from '../delivery.ts';
import { collabPlugin } from '../index.ts';
import { CollabStore } from '../store.ts';
import {
  DESKTOP_PRINCIPAL,
  MAX_DELIVERIES_PER_HOUR,
  MAX_MESSAGE_BYTES,
  MAX_MESSAGES_PER_AGENT,
  MESSAGE_RETENTION_MS,
  type ChatBridge,
  type CollabSession,
  type MessagePriority,
} from '../../shared/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(join(tmpdir(), `${SLUG}-collab-msg-`));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('messages in SQLite', () => {
  test('a failed migration releases the handle before another open', () => {
    const dbPath = join(tempDir(), 'hub.db');
    const db = openShared(dbPath);
    const store = new CollabStore({ dbPath });
    try {
      db.exec("INSERT INTO store_features VALUES ('collab', 999)");
      expect(() => store.listWorkspaces()).toThrow('newer version');
      expect(db.pool!.refs).toBe(1);
      db.exec("DELETE FROM store_features WHERE feature='collab'");
      expect(store.listWorkspaces()).toEqual([]);
    } finally {
      store.close();
      db.close();
    }
  });

  test('16 KiB a message, 500 to an agent (delivered ones go first), 7 days, deduplicated by deliveryId', () => {
    let now = 1_700_000_000_000;
    const dbPath = join(tempDir(), 'hub-test.db');
    const store = new CollabStore({ dbPath, hubId: 'hub_mb', now: () => now });
    try {
      const wsKey = 'hub_mb/node_1/ws_1';
      const msg = (to: string, body: string, deliveryId?: string) =>
        store.sendMessage({
          ...(deliveryId ? { deliveryId } : {}),
          chainId: 'c',
          fromSessionId: 's1',
          fromWorkspaceKey: wsKey,
          toSessionId: to,
          toWorkspaceKey: wsKey,
          body,
        });

      expect(msg('s2', 'a'.repeat(MAX_MESSAGE_BYTES)).message.bodyBytes).toBe(MAX_MESSAGE_BYTES);
      expect(() => msg('s2', 'a'.repeat(MAX_MESSAGE_BYTES + 1))).toThrow(Fail);

      const first = msg('s3', 'hello once', 'deliv-1');
      const dup = msg('s3', 'hello duplicate', 'deliv-1');
      expect(dup.deduplicated).toBe(true);
      expect(dup.message.id).toBe(first.message.id);
      expect(store.listReceived('s3')).toHaveLength(1);

      // The first delivered message is evicted before any older queued one.
      const ids: string[] = [];
      for (let i = 0; i < MAX_MESSAGES_PER_AGENT; i++) {
        now += 10;
        ids.push(msg('s_cap', `msg-${i}`).message.id);
      }
      expect(store.settleMessage(ids[5]!, 'delivered', { via: 'fetched' })).toBe(true);
      msg('s_cap', 'one more');
      const kept = store.listReceived('s_cap', { limit: MAX_MESSAGES_PER_AGENT });
      expect(kept).toHaveLength(MAX_MESSAGES_PER_AGENT);
      expect(kept.some((m) => m.id === ids[5])).toBe(false);
      expect(kept.some((m) => m.id === ids[0])).toBe(true);
      msg('s_cap', 'and another');
      expect(store.listReceived('s_cap', { limit: MAX_MESSAGES_PER_AGENT }).some((m) => m.id === ids[0])).toBe(false);

      now += MESSAGE_RETENTION_MS + 1000;
      expect(store.listReceived('s_cap')).toEqual([]);
      expect(store.listSent('s1')).toEqual([]);
      expect(store.getMessage(ids[1]!)).toBeUndefined();
      expect(store.getMessageByDeliveryId('s1', 's3', 'deliv-1')).toBeUndefined();
      expect(store.hasQueued('s_cap')).toBe(false);
      expect(store.listQueued('s_cap')).toEqual([]);
      expect(store.sessionsWithQueued()).toEqual([]);
      expect(store.repliesTo([ids[1]!]).size).toBe(0);
      expect(store.pendingSubjectsTo(['s1'], 's_cap')).toEqual([]);
      // Read paths filter expired rows without deleting them; pruning removes them.
      expect(store.oldestMessageAt()).toBeDefined();
      expect(store.pruneExpiredMessages()).toBeGreaterThan(0);
      expect(store.oldestMessageAt()).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test('a receive queue goes urgent first, then priority, then normal; a message leaves it once; an outbox has the replies', () => {
    let now = 1_000;
    const store = new CollabStore({ hubId: 'hub_q', now: () => now });
    try {
      const wsKey = 'hub_q/n/w';
      const send = (from: string, to: string, body: string, priority: MessagePriority = 'normal', replyTo?: string) => {
        now += 1;
        return store.sendMessage({
          chainId: 'c',
          fromSessionId: from,
          fromWorkspaceKey: wsKey,
          toSessionId: to,
          toWorkspaceKey: wsKey,
          body,
          priority,
          ...(replyTo ? { replyTo } : {}),
        }).message;
      };
      const n1 = send('a', 'b', 'n1');
      const p1 = send('a', 'b', 'p1', 'priority');
      const n2 = send('a', 'b', 'n2');
      const u1 = send('a', 'b', 'u1', 'urgent');
      expect(store.listQueued('b').map((m) => m.body)).toEqual(['u1', 'p1', 'n1', 'n2']);
      expect(store.sessionsWithQueued()).toEqual(['b']);

      expect(store.settleMessage(u1.id, 'delivered', { via: 'interrupt' })).toBe(true);
      expect(store.settleMessage(u1.id, 'withdrawn')).toBe(false);
      expect(store.getMessage(u1.id)).toMatchObject({ status: 'delivered', via: 'interrupt', deliveredAt: now });
      expect(store.settleMessage(p1.id, 'withdrawn')).toBe(true);
      expect(store.settleMessage(n2.id, 'failed', { error: 'too_large' })).toBe(true);
      expect(store.getMessage(n2.id)).toMatchObject({ status: 'failed', error: 'too_large' });
      expect(store.listQueued('b').map((m) => m.id)).toEqual([n1.id]);

      const r1 = send('b', 'a', 'answer', 'normal', n1.id);
      const r2 = send('b', 'a', 'and more', 'normal', n1.id);
      expect(store.listSent('a').map((m) => m.body)).toEqual(['u1', 'n2', 'p1', 'n1']);
      expect(store.listSent('a', { status: 'queued' }).map((m) => m.id)).toEqual([n1.id]);
      expect(store.repliesTo([n1.id, p1.id]).get(n1.id)).toEqual([r1.id, r2.id]);
      expect(store.listReceived('a', { replyTo: n1.id }).map((m) => m.id)).toEqual([r2.id, r1.id]);
    } finally {
      store.close();
    }
  });

  test('oldestClosedSessionAt and oldestMessageAt track minimum expiry across messages and closed sessions', () => {
    let now = 1_700_000_000_000;
    const store = new CollabStore({ hubId: 'hub_ret_store', now: () => now });
    try {
      const s1 = store.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_old_1',
        nodeId: 'n1',
        workspaceId: 'w1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      const s2 = store.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_old_2',
        nodeId: 'n1',
        workspaceId: 'w1',
        agentKind: 'codex',
        cwd: '/repo',
      });
      expect(store.oldestClosedSessionAt()).toBeUndefined();

      const tMsg = now;
      store.sendMessage({
        chainId: 'c1',
        fromSessionId: s1.sessionId,
        fromWorkspaceKey: s1.workspaceKey,
        toSessionId: s2.sessionId,
        toWorkspaceKey: s2.workspaceKey,
        body: 'older than closed session',
      });
      expect(store.oldestMessageAt()).toBe(tMsg);
      expect(store.oldestClosedSessionAt()).toBeUndefined();

      now += 60_000;
      const tClose1 = now;
      expect(store.deleteSession(s1.sessionId)).toBe(true);
      expect(store.oldestClosedSessionAt()).toBe(tClose1);

      const earliestBefore = Math.min(store.oldestMessageAt()!, store.oldestClosedSessionAt()!) + MESSAGE_RETENTION_MS;
      expect(earliestBefore).toBe(tMsg + MESSAGE_RETENTION_MS);

      // Message expires first; closed session stays and defines the next expiry.
      now = tMsg + MESSAGE_RETENTION_MS + 1;
      expect(store.pruneExpiredMessages()).toBe(1);
      expect(store.pruneClosedSessions()).toBe(0);
      expect(store.oldestMessageAt()).toBeUndefined();
      expect(store.oldestClosedSessionAt()).toBe(tClose1);
      expect(store.oldestClosedSessionAt()! + MESSAGE_RETENTION_MS).toBe(tClose1 + MESSAGE_RETENTION_MS);

      now += 500;
      const tClose2 = now;
      expect(store.deleteSession(s2.sessionId)).toBe(true);
      expect(store.oldestClosedSessionAt()).toBe(tClose1);

      now = tClose1 + MESSAGE_RETENTION_MS + 1;
      expect(store.pruneClosedSessions()).toBe(1);
      expect(store.oldestClosedSessionAt()).toBe(tClose2);

      now = tClose2 + MESSAGE_RETENTION_MS + 1;
      expect(store.pruneClosedSessions()).toBe(1);
      expect(store.oldestClosedSessionAt()).toBeUndefined();
    } finally {
      store.close();
    }
  });
});

type PromptOpts = Parameters<ChatBridge['promptAgent']>[0];

/** A chat bridge whose prompts wait for the test to settle them. */
function fakeChats() {
  const calls: { opts: PromptOpts; resolve: () => void; reject: (e: unknown) => void }[] = [];
  const chats: ChatBridge = {
    startAgent: async () => ({ sessionId: 'unused' }),
    promptAgent: (opts) =>
      new Promise<void>((resolve, reject) => {
        calls.push({ opts, resolve, reject });
        opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    stopAgent: async () => {},
    deleteAgent: async () => {},
    agentState: () => undefined,
  };
  return { chats, calls };
}

function deliveryRig(o: { wake?: boolean } = {}) {
  let now = 1_700_000_000_000;
  const store = new CollabStore({ hubId: 'hub_d', now: () => now });
  const { chats, calls } = fakeChats();
  const states = new Map<string, string>();
  const events: DeliveryEvent[] = [];
  const agentStopped = new Set<string>();
  let mcpOn = true;
  const q = new DeliveryQueue({
    store,
    chats,
    isWorkspaceMcpEnabled: () => mcpOn,
    chatState: (s) => (s.sessionId.startsWith('chat') ? (states.get(s.sessionId) ?? 'unknown') : undefined),
    nameOf: (id) => (id === 'lead' ? 'Lead' : undefined),
    mayResume: (s) => agentStopped.has(s.sessionId),
    now: () => now,
    onEvent: (ev) => events.push(ev),
  });
  const reg = (sessionId: string, wakeEnabled = true) =>
    store.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId,
      nodeId: 'n1',
      workspaceId: 'w1',
      agentKind: 'claude',
      cwd: '/repo',
      wakeEnabled,
    });
  const lead = reg('lead');
  const worker = reg('chat_w', o.wake ?? true);
  const send = (body: string, priority: MessagePriority = 'normal', to: CollabSession = worker) => {
    now += 1;
    const m = store.sendMessage({
      chainId: 'c1',
      fromSessionId: lead.sessionId,
      fromWorkspaceKey: lead.workspaceKey,
      toSessionId: to.sessionId,
      toWorkspaceKey: to.workspaceKey,
      body,
      priority,
    }).message;
    return { m, status: q.submit(store.getSession(to.sessionId)!, lead) };
  };
  return {
    store,
    q,
    calls,
    states,
    events,
    lead,
    worker,
    reg,
    send,
    agentStopped,
    setMcp: (on: boolean) => (mcpOn = on),
    advance: (ms: number) => (now += ms),
  };
}

describe('delivery into the receivers’ work', () => {
  test('normal messages wait for the agent to be idle and go in one turn; the next ones after that turn', async () => {
    const r = deliveryRig();
    r.states.set('chat_w', 'working');
    const a = r.send('first');
    const b = r.send('second');
    expect(a.status).toBe('queued');
    expect(r.calls).toHaveLength(0);

    r.states.set('chat_w', 'idle');
    r.q.statesChanged(['chat_w']);
    expect(r.calls).toHaveLength(1);
    const turn = r.calls[0]!.opts;
    expect(turn).toMatchObject({ nodeId: 'n1', sessionId: 'chat_w', until: 'turnEnded' });
    expect(turn.delivery).toBeUndefined();
    expect(turn.text).toBe(`${messagePrompt(a.m, 'Lead')}\n\n${messagePrompt(b.m, 'Lead')}`);
    expect(turn.text).toStartWith(`[collab message ${a.m.id} from lead "Lead" (chain c1)]\nfirst`);

    // Another normal message waits for that turn to end, the state notwithstanding.
    const c = r.send('third');
    expect(r.calls).toHaveLength(1);
    turn.onTaken!();
    expect(r.store.getMessage(a.m.id)).toMatchObject({ status: 'delivered', via: 'turn' });
    expect(r.store.getMessage(b.m.id)?.status).toBe('delivered');
    expect(r.store.getMessage(c.m.id)?.status).toBe('queued');
    r.calls[0]!.resolve();
    await settle();
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]!.opts.text).toContain('third');
    expect(r.events.map((e) => e.kind)).toEqual(['started', 'completed', 'started']);
  });

  test('a priority message is steered into the running turn; an agent that does not steer gets it right after that turn', async () => {
    const r = deliveryRig();
    r.states.set('chat_w', 'working');
    r.send('normal waits');
    const p = r.send('look at this', 'priority');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.opts).toMatchObject({ delivery: 'steer', until: 'taken' });
    expect(r.calls[0]!.opts.text).toContain('· priority]');
    expect(r.calls[0]!.opts.text).not.toContain('normal waits');
    r.calls[0]!.reject(new ChatProtoError({ code: 'unsupported', message: 'the agent does not support steering' }));
    await settle();
    expect(r.store.getMessage(p.m.id)?.status).toBe('queued');
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]!.opts).toMatchObject({ delivery: 'queue', until: 'taken' });
    r.calls[1]!.opts.onTaken!();
    r.calls[1]!.resolve();
    await settle();
    expect(r.store.getMessage(p.m.id)).toMatchObject({ status: 'delivered', via: 'queue' });
  });

  test('an urgent message interrupts the turn, with whatever waits', () => {
    const r = deliveryRig();
    r.states.set('chat_w', 'working');
    r.send('normal waits');
    const u = r.send('stop: the build is broken', 'urgent');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.opts).toMatchObject({ delivery: 'interrupt', until: 'turnEnded' });
    expect(r.calls[0]!.opts.text).toStartWith(`[collab message ${u.m.id} from lead "Lead" (chain c1) · urgent]`);
    expect(r.calls[0]!.opts.text).toContain('normal waits');
    expect(r.q.isRunning('chat_w')).toBe(true);
  });

  test('nothing goes to an agent whose delivery is off, nor to a session that is no chat, nor into a workspace switched off', async () => {
    const r = deliveryRig({ wake: false });
    r.states.set('chat_w', 'idle');
    expect(r.send('later').status).toBe('wake_off');
    expect(r.calls).toHaveLength(0);
    r.store.setSessionWake('chat_w', true);
    r.q.pump('chat_w');
    expect(r.calls).toHaveLength(1);

    const plain = r.reg('plain');
    expect(r.send('hi', 'normal', plain).status).toBe('no_chat');

    // The switch off cancels what is on its way: what the agent did not take stays queued.
    r.setMcp(false);
    expect(r.q.cancelWorkspace(r.worker.workspaceKey)).toHaveLength(1);
    await settle();
    expect(r.store.listQueued('chat_w')).toHaveLength(1);
    expect(r.send('off').status).toBe('workspace_disabled');
    expect(r.calls).toHaveLength(1);
    r.setMcp(true);
    r.q.pumpAll();
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]!.opts.text).toContain('later');
    expect(r.calls[1]!.opts.text).toContain('off');
  });

  test('an agent the user stopped is not resumed by messages, which wait for the user to resume it; one an agent stopped is', async () => {
    const r = deliveryRig();
    r.states.set('chat_w', 'closed');
    const held = r.send('while you were out', 'urgent');
    expect(held.status).toBe('stopped_by_user');
    expect(r.calls).toHaveLength(0);
    r.q.statesChanged(['chat_w']);
    expect(r.calls).toHaveLength(0);
    // The user resumed it: what waits goes in.
    r.states.set('chat_w', 'idle');
    r.q.statesChanged(['chat_w']);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.opts.text).toContain('while you were out');
    r.calls[0]!.resolve();
    await settle();

    // Stopped by an agent (stop_agent): a message resumes it.
    r.states.set('chat_w', 'closed');
    r.agentStopped.add('chat_w');
    expect(r.send('next task').status).toBe('queued');
    expect(r.calls).toHaveLength(2);
  });

  test('a chat that refuses a message fails it; a node away keeps it queued until the agent’s next state', async () => {
    const r = deliveryRig();
    r.states.set('chat_w', 'idle');
    const big = r.send('too big');
    r.calls[0]!.reject(new ChatProtoError({ code: 'too_large', message: 'prompt over MAX_PROMPT' }));
    await settle();
    expect(r.store.getMessage(big.m.id)).toMatchObject({ status: 'failed', error: 'too_large' });
    expect(r.events.at(-1)).toMatchObject({ kind: 'failed', error: 'too_large' });

    const away = r.send('node away');
    expect(r.calls).toHaveLength(2);
    r.calls[1]!.reject(new Fail('chat_unavailable', 503, 'no switchboard'));
    await settle();
    expect(r.store.getMessage(away.m.id)?.status).toBe('queued');
    expect(r.calls).toHaveLength(2);
    r.q.statesChanged(['chat_w']);
    expect(r.calls).toHaveLength(3);
  });

  test('at most MAX_DELIVERIES_PER_HOUR deliveries an hour in one agent; the rest wait for the hour', async () => {
    const r = deliveryRig();
    r.states.set('chat_w', 'idle');
    for (let i = 0; i < MAX_DELIVERIES_PER_HOUR; i++) {
      r.send(`m${i}`);
      const c = r.calls.at(-1)!;
      c.opts.onTaken!();
      c.resolve();
      await settle();
    }
    expect(r.calls).toHaveLength(MAX_DELIVERIES_PER_HOUR);
    const held = r.send('one too many');
    expect(held.status).toBe('queued');
    expect(r.calls).toHaveLength(MAX_DELIVERIES_PER_HOUR);
    expect(r.events.at(-1)).toMatchObject({ kind: 'rate_limited' });
    expect(r.store.getMessage(held.m.id)?.status).toBe('queued');
    r.q.cancelAll();
  });
});

function fakePruneTimers() {
  let nextId = 1;
  const active = new Map<number, { fn: () => void; delayMs: number }>();
  const timers: PeriodicTaskTimers<unknown> = {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      active.set(id, { fn, delayMs: ms });
      return id;
    },
    clearTimeout: (id) => {
      active.delete(id as number);
    },
  };
  const delay = () => {
    expect(active.size).toBe(1);
    return [...active.values()][0]!.delayMs;
  };
  const fire = () => {
    expect(active.size).toBe(1);
    const [[id, entry]] = active.entries();
    active.delete(id);
    entry.fn();
  };
  return { timers, active, delay, fire };
}

describe('the retention timer', () => {
  test('collabPlugin arms its prune timer only once a message exists', async () => {
    const feature = collabPlugin({ hubId: 'hub_ret' });
    const h = testHub({
      catalog: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcp.default': true, 'plugins.chat.enabled': false },
    });
    const stop = running(h.hub);
    await h.hub.ready;
    try {
      expect(feature.hasPruneTimer()).toBe(false);
      const svc = feature.service()!;
      svc.setWorkspace('local', 'ws1', { mcpEnabled: true });
      const s1 = svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_ret_1',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      const s2 = svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_ret_2',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'codex',
        cwd: '/repo',
      });
      expect(feature.hasPruneTimer()).toBe(false);
      await svc.callTool(
        s1.sessionId,
        'message_agent',
        { toSessionId: s2.sessionId, body: 'hello retention' },
        { principal: DESKTOP_PRINCIPAL, client: 'desktop' },
      );
      expect(feature.hasPruneTimer()).toBe(true);
    } finally {
      await stop();
    }
    expect(feature.hasPruneTimer()).toBe(false);
  });

  test('endSession with zero messages arms the retention timer and prunes on expiry', async () => {
    let now = 1_700_000_000_000;
    const ft = fakePruneTimers();
    const feature = collabPlugin({ hubId: 'hub_ret_end', now: () => now, pruneTimers: ft.timers });
    const h = testHub({
      catalog: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcp.default': true, 'plugins.chat.enabled': false },
    });
    const stop = running(h.hub);
    await h.hub.ready;
    try {
      expect(feature.hasPruneTimer()).toBe(false);
      const svc = feature.service()!;
      svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_end_only',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      expect(feature.hasPruneTimer()).toBe(false);

      expect(svc.endSession('s_end_only')).toBe(true);
      expect(svc.store.oldestMessageAt()).toBeUndefined();
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(MESSAGE_RETENTION_MS + 1);

      now += MESSAGE_RETENTION_MS + 1;
      ft.fire();
      expect(svc.store.getSession('s_end_only')).toBeUndefined();
      expect(svc.store.getObject('s_end_only')).toBeUndefined();
      expect(svc.store.oldestClosedSessionAt()).toBeUndefined();
      expect(feature.hasPruneTimer()).toBe(false);
    } finally {
      await stop();
    }
  });

  test('supersedeSession with zero messages arms the retention timer and prunes on expiry', async () => {
    let now = 1_700_000_000_000;
    const ft = fakePruneTimers();
    const feature = collabPlugin({ hubId: 'hub_ret_sup', now: () => now, pruneTimers: ft.timers });
    const h = testHub({
      catalog: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcp.default': true, 'plugins.chat.enabled': false },
    });
    const stop = running(h.hub);
    await h.hub.ready;
    try {
      const svc = feature.service()!;
      svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_sup_from',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_sup_to',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'codex',
        cwd: '/repo',
      });
      expect(feature.hasPruneTimer()).toBe(false);

      svc.supersedeSession({ fromSessionId: 's_sup_from', toSessionId: 's_sup_to', reason: 'handoff' });
      expect(svc.store.oldestMessageAt()).toBeUndefined();
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(MESSAGE_RETENTION_MS + 1);

      now += MESSAGE_RETENTION_MS + 1;
      ft.fire();
      expect(svc.store.getSession('s_sup_from')).toBeUndefined();
      expect(svc.store.getSession('s_sup_to')?.status).toBe('idle');
      expect(feature.hasPruneTimer()).toBe(false);
    } finally {
      await stop();
    }
  });

  test('supersedeSession prunes expired queued messages and avoids expired delivery_id collisions', async () => {
    let now = 1_700_000_000_000;
    const ft = fakePruneTimers();
    const feature = collabPlugin({ hubId: 'hub_ret_sup_exp', now: () => now, pruneTimers: ft.timers });
    const h = testHub({
      catalog: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcp.default': true, 'plugins.chat.enabled': false },
    });
    const stop = running(h.hub);
    await h.hub.ready;
    try {
      const svc = feature.service()!;
      svc.setWorkspace('local', 'ws1', { mcpEnabled: true });
      const sender = svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_exp_sender',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      const from = svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_exp_from',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      const to = svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_exp_to',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'codex',
        cwd: '/repo',
      });

      // At t0, enqueue an expired message on `from` and an expired message with delivery_id 'dup-1' on `to`.
      const expiredOnFrom = svc.store.sendMessage({
        chainId: 'chain-exp',
        fromSessionId: sender.sessionId,
        fromWorkspaceKey: sender.workspaceKey,
        toSessionId: from.sessionId,
        toWorkspaceKey: from.workspaceKey,
        body: 'old queued on from',
      }).message;
      const expiredOnTo = svc.store.sendMessage({
        chainId: 'chain-exp',
        fromSessionId: sender.sessionId,
        fromWorkspaceKey: sender.workspaceKey,
        toSessionId: to.sessionId,
        toWorkspaceKey: to.workspaceKey,
        deliveryId: 'dup-1',
        body: 'old collision on to',
      }).message;

      // Just before t0 + MESSAGE_RETENTION_MS, enqueue a fresh message on `from` with the same delivery_id 'dup-1'
      // (sendMessage does NOT prune the t0 rows yet because they have not expired).
      now += MESSAGE_RETENTION_MS - 1_000;
      const liveOnFrom = svc.store.sendMessage({
        chainId: 'chain-exp',
        fromSessionId: sender.sessionId,
        fromWorkspaceKey: sender.workspaceKey,
        toSessionId: from.sessionId,
        toWorkspaceKey: from.workspaceKey,
        deliveryId: 'dup-1',
        body: 'fresh queued on from',
      }).message;

      // Advance past t0 + MESSAGE_RETENTION_MS so the t0 rows are expired while liveOnFrom is still live.
      now += 2_000;
      const res = svc.supersedeSession({ fromSessionId: from.sessionId, toSessionId: to.sessionId, reason: 'handoff' });

      // Only the live message is redirected and stays queued (not withdrawn due to expiredOnTo's delivery_id).
      expect(res.redirectedMessages).toBe(1);
      const redirected = svc.store.getMessage(liveOnFrom.id);
      expect(redirected?.status).toBe('queued');
      expect(redirected?.toSessionId).toBe(to.sessionId);
      expect(redirected?.redirectedFrom).toBe(from.sessionId);
      expect(svc.store.getMessage(expiredOnFrom.id)).toBeUndefined();
      expect(svc.store.getMessage(expiredOnTo.id)).toBeUndefined();
      expect(svc.store.oldestMessageAt()).toBe(liveOnFrom.createdAt);
    } finally {
      await stop();
    }
  });

  test('when a message is older than a closed session, expiry prunes the message and reschedules for the closed session', async () => {
    let now = 1_700_000_000_000;
    const ft = fakePruneTimers();
    const feature = collabPlugin({ hubId: 'hub_ret_both', now: () => now, pruneTimers: ft.timers });
    const h = testHub({
      catalog: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcp.default': true, 'plugins.chat.enabled': false },
    });
    const stop = running(h.hub);
    await h.hub.ready;
    try {
      const svc = feature.service()!;
      svc.setWorkspace('local', 'ws1', { mcpEnabled: true });
      const s1 = svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_both_1',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      const s2 = svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_both_2',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'codex',
        cwd: '/repo',
      });

      const tMsg = now;
      await svc.callTool(
        s1.sessionId,
        'message_agent',
        { toSessionId: s2.sessionId, body: 'msg before close' },
        { principal: DESKTOP_PRINCIPAL, client: 'desktop' },
      );
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(MESSAGE_RETENTION_MS + 1);

      now += 60_000;
      const tClose = now;
      expect(svc.endSession(s1.sessionId)).toBe(true);
      expect(ft.delay()).toBe(MESSAGE_RETENTION_MS + 1);

      // Message expires first; timer reschedules for closed session's remaining window.
      now = tMsg + MESSAGE_RETENTION_MS + 1;
      ft.fire();
      expect(svc.store.oldestMessageAt()).toBeUndefined();
      expect(svc.store.getSession(s1.sessionId)?.status).toBe('closed');
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(tClose + MESSAGE_RETENTION_MS - now + 1);

      now = tClose + MESSAGE_RETENTION_MS + 1;
      ft.fire();
      expect(svc.store.getSession(s1.sessionId)).toBeUndefined();
      expect(feature.hasPruneTimer()).toBe(false);
    } finally {
      await stop();
    }
  });

  test('transient prune failure reschedules with exponential backoff, resets on recovery, and still cancels on dispose', async () => {
    let now = 1_700_000_000_000;
    const ft = fakePruneTimers();
    const feature = collabPlugin({ hubId: 'hub_ret_retry', now: () => now, pruneTimers: ft.timers });
    const h = testHub({
      catalog: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcp.default': true, 'plugins.chat.enabled': false },
    });
    const stop = running(h.hub);
    await h.hub.ready;
    try {
      const svc = feature.service()!;
      svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_retry_1',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      expect(svc.endSession('s_retry_1')).toBe(true);
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(MESSAGE_RETENTION_MS + 1);

      // Fail pruneClosedSessions twice in a row: timer stays armed with doubling backoff (1m -> 2m), never a 1ms loop.
      const origPrune = svc.store.pruneClosedSessions.bind(svc.store);
      let failRemaining = 2;
      svc.store.pruneClosedSessions = () => {
        if (failRemaining > 0) {
          failRemaining--;
          throw new Error('sqlite busy');
        }
        return origPrune();
      };

      now += MESSAGE_RETENTION_MS + 1;
      ft.fire();
      expect(svc.store.getSession('s_retry_1')?.status).toBe('closed');
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(60_000);

      now += 60_000;
      ft.fire();
      expect(svc.store.getSession('s_retry_1')?.status).toBe('closed');
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(120_000);

      // Recovery deletes the expired closed session and returns the timer to idle.
      now += 120_000;
      ft.fire();
      expect(svc.store.getSession('s_retry_1')).toBeUndefined();
      expect(svc.store.oldestClosedSessionAt()).toBeUndefined();
      expect(feature.hasPruneTimer()).toBe(false);

      // A later failure starts back at the initial 1m backoff and is still cancelled on dispose.
      svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_retry_2',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      expect(svc.endSession('s_retry_2')).toBe(true);
      failRemaining = 1;
      now += MESSAGE_RETENTION_MS + 1;
      ft.fire();
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(60_000);
    } finally {
      await stop();
    }
    expect(feature.hasPruneTimer()).toBe(false);
    expect(ft.active.size).toBe(0);
  });

  test('startup DB read failure arms retention retry and recovers once storage becomes readable', async () => {
    let now = 1_700_000_000_000;
    const dbPath = join(tempDir(), 'hub.db');
    // Seed a closed session on disk, then simulate a transient open/migration failure at startup.
    const seed = new CollabStore({ dbPath, hubId: 'hub_ret_boot', now: () => now });
    seed.registerSession({
      principal: DESKTOP_PRINCIPAL,
      sessionId: 's_boot_1',
      nodeId: 'local',
      workspaceId: 'ws1',
      agentKind: 'claude',
      cwd: '/repo',
    });
    expect(seed.deleteSession('s_boot_1')).toBe(true);
    seed.close();

    const db = openShared(dbPath);
    const savedVersion = db.get<{ version: number }>("SELECT version FROM store_features WHERE feature = 'collab'")!.version;
    db.exec("UPDATE store_features SET version = 999 WHERE feature = 'collab'");

    const ft = fakePruneTimers();
    const feature = collabPlugin({ dbPath, hubId: 'hub_ret_boot', now: () => now, pruneTimers: ft.timers });
    const h = testHub({
      catalog: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcp.default': true, 'plugins.chat.enabled': false },
    });
    const stop = running(h.hub);
    await h.hub.ready;
    try {
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(60_000);

      // Restore schema version and advance past the closed session's retention window.
      db.run("UPDATE store_features SET version = ? WHERE feature = 'collab'", savedVersion);
      now += MESSAGE_RETENTION_MS + 1;
      ft.fire();
      expect(feature.service()!.store.getSession('s_boot_1')).toBeUndefined();
      expect(feature.hasPruneTimer()).toBe(false);
    } finally {
      await stop();
      db.close();
    }
  });

  test('supersedeSession arms retention even when announcing the takeover throws before emitting session_superseded', async () => {
    let now = 1_700_000_000_000;
    const ft = fakePruneTimers();
    const feature = collabPlugin({ hubId: 'hub_ret_sup_err', now: () => now, pruneTimers: ft.timers });
    const h = testHub({
      catalog: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcp.default': true, 'plugins.chat.enabled': false },
    });
    const stop = running(h.hub);
    await h.hub.ready;
    try {
      const svc = feature.service()!;
      svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_from',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'claude',
        cwd: '/repo',
      });
      svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_to',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'codex',
        cwd: '/repo',
      });
      svc.store.bindObject({
        objectId: 's_child',
        objectKind: 'agent',
        nodeId: 'local',
        workspaceId: 'ws1',
        owner: 'agent',
        createdBySession: 's_from',
      });
      svc.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 's_child',
        nodeId: 'local',
        workspaceId: 'ws1',
        agentKind: 'codex',
        cwd: '/repo',
      });

      const origGet = svc.store.getSession.bind(svc.store);
      let failChildLookup = true;
      svc.store.getSession = (id) => {
        if (failChildLookup && id === 's_child') {
          failChildLookup = false;
          throw new Error('transient lookup error');
        }
        return origGet(id);
      };

      expect(() => svc.supersedeSession({ fromSessionId: 's_from', toSessionId: 's_to', reason: 'handoff' })).toThrow(
        'transient lookup error',
      );
      expect(feature.hasPruneTimer()).toBe(true);
      expect(ft.delay()).toBe(MESSAGE_RETENTION_MS + 1);

      now += MESSAGE_RETENTION_MS + 1;
      ft.fire();
      expect(svc.store.getSession('s_from')).toBeUndefined();
      expect(feature.hasPruneTimer()).toBe(false);
    } finally {
      await stop();
    }
  });
});
