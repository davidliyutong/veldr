import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fail } from '#kernel/fail.ts';
import { running, testHub } from '#kernel/testing.ts';
import { SLUG } from '#shared/lib/brand.ts';
import { collabFeature } from './hub.ts';
import { defaultPermissions } from './policy.ts';
import { CollabStore } from './store.ts';
import { DESKTOP_PRINCIPAL, MAILBOX_RETENTION_MS, MAX_MESSAGE_BYTES, MAX_MESSAGES_PER_MAILBOX } from './types.ts';
import { WakeController } from './wake.ts';

const dirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(join(tmpdir(), `${SLUG}-collab-mb-`));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('SQLite mailbox & wake controller (§9.4)', () => {
  test('enforces 16 KiB message limit, 500 messages/mailbox cap, and 7-day retention in SQLite', () => {
    let now = 1_700_000_000_000;
    const dbPath = join(tempDir(), 'hub-test.db');
    const store = new CollabStore({ dbPath, hubId: 'hub_mb', now: () => now });
    try {
      const wsKey = 'hub_mb/node_1/ws_1';
      const perms = defaultPermissions(wsKey);

      // Exact 16 KiB succeeds.
      const exact16k = 'a'.repeat(MAX_MESSAGE_BYTES);
      const ok = store.sendMessage({
        chainId: 'chain_size',
        fromSessionId: 's1',
        fromWorkspaceKey: wsKey,
        toSessionId: 's2',
        toWorkspaceKey: wsKey,
        body: exact16k,
        effectivePermissions: perms,
      });
      expect(ok.message.bodyBytes).toBe(MAX_MESSAGE_BYTES);

      // 16 KiB + 1 byte is rejected.
      expect(() =>
        store.sendMessage({
          chainId: 'chain_size',
          fromSessionId: 's1',
          fromWorkspaceKey: wsKey,
          toSessionId: 's2',
          toWorkspaceKey: wsKey,
          body: 'a'.repeat(MAX_MESSAGE_BYTES + 1),
          effectivePermissions: perms,
        }),
      ).toThrow(Fail);

      // Delivery ID deduplication returns existing message without duplicating.
      const first = store.sendMessage({
        deliveryId: 'deliv-1',
        chainId: 'chain_dedup',
        fromSessionId: 's1',
        fromWorkspaceKey: wsKey,
        toSessionId: 's3',
        toWorkspaceKey: wsKey,
        body: 'hello once',
        effectivePermissions: perms,
      });
      const dup = store.sendMessage({
        deliveryId: 'deliv-1',
        chainId: 'chain_dedup',
        fromSessionId: 's1',
        fromWorkspaceKey: wsKey,
        toSessionId: 's3',
        toWorkspaceKey: wsKey,
        body: 'hello duplicate',
        effectivePermissions: perms,
      });
      expect(dup.deduplicated).toBe(true);
      expect(dup.message.id).toBe(first.message.id);
      expect(store.countInbox('s3')).toBe(1);

      // 500 messages per mailbox cap.
      for (let i = 0; i < MAX_MESSAGES_PER_MAILBOX + 10; i++) {
        now += 10;
        store.sendMessage({
          chainId: 'chain_cap',
          fromSessionId: 's1',
          fromWorkspaceKey: wsKey,
          toSessionId: 's_cap',
          toWorkspaceKey: wsKey,
          body: `msg-${i}`,
          effectivePermissions: perms,
        });
      }
      expect(store.countInbox('s_cap')).toBe(MAX_MESSAGES_PER_MAILBOX);
      const newest = store.listInbox('s_cap', { limit: 1, markRead: false });
      expect(newest[0]?.body).toBe(`msg-${MAX_MESSAGES_PER_MAILBOX + 9}`);

      // 7-day retention pruning.
      now += MAILBOX_RETENTION_MS + 1000;
      expect(store.listInbox('s_cap', { markRead: false })).toEqual([]);
      expect(store.countInbox('s_cap')).toBe(0);
    } finally {
      store.close();
    }
  });

  test('wake rules: opt-in toggle, low->high suppression, delivery dedup, chain max 3, queue max 1, and workspace cancel', async () => {
    const store = new CollabStore({ hubId: 'hub_wk' });
    try {
      let mcpOn = true;
      const dispatched: string[] = [];
      const resolvers: Array<() => void> = [];
      const aborts: string[] = [];

      const wake = new WakeController({
        store,
        isWorkspaceMcpEnabled: () => mcpOn,
        dispatch: (task) =>
          new Promise<void>((resolve) => {
            dispatched.push(task.wake.deliveryId);
            task.controller.signal.addEventListener('abort', () => {
              aborts.push(task.wake.deliveryId);
              resolve();
            });
            resolvers.push(resolve);
          }),
      });

      const senderStd = store.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 'sender_std',
        nodeId: 'n1',
        workspaceId: 'w1',
        agentKind: 'claude',
        cwd: '/repo',
        tier: 'standard',
      });
      const senderLow = store.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 'sender_low',
        nodeId: 'n1',
        workspaceId: 'w1',
        agentKind: 'codex',
        cwd: '/repo',
        tier: 'restricted',
      });
      let receiver = store.registerSession({
        principal: DESKTOP_PRINCIPAL,
        sessionId: 'recv_std',
        nodeId: 'n1',
        workspaceId: 'w1',
        agentKind: 'kimi',
        cwd: '/repo',
        tier: 'standard',
        wakeEnabled: false,
      });

      const mkMsg = (from: typeof senderStd, chainId: string, deliveryId: string) =>
        store.sendMessage({
          deliveryId,
          chainId,
          fromSessionId: from.sessionId,
          fromWorkspaceKey: from.workspaceKey,
          toSessionId: receiver.sessionId,
          toWorkspaceKey: receiver.workspaceKey,
          body: `ping ${deliveryId}`,
          effectivePermissions: from.effectivePermissions,
        }).message;

      // 1. Default wake opt-in OFF -> does not wake.
      const m0 = mkMsg(senderStd, 'chain_optin', 'd0');
      expect(wake.considerWake({ sender: senderStd, receiver, message: m0, deliveryId: 'd0' })).toEqual({
        woken: false,
        status: 'opt_in_disabled',
      });

      // Enable opt-in for receiver.
      receiver = store.setSessionWake(receiver.sessionId, true);

      // 2. Low-permission -> high-permission NEVER wakes (mailbox only!).
      const mLow = mkMsg(senderLow, 'chain_priv', 'd_low');
      expect(wake.considerWake({ sender: senderLow, receiver, message: mLow, deliveryId: 'd_low' })).toEqual({
        woken: false,
        status: 'privilege_escalation',
      });
      expect(dispatched).toEqual([]);

      // 3. Same-permission with opt-in ON wakes, and max 1 queued auto-turn at a time!
      const m1 = mkMsg(senderStd, 'chain_limit', 'd1');
      const r1 = wake.considerWake({ sender: senderStd, receiver, message: m1, deliveryId: 'd1' });
      expect(r1.woken).toBe(true);
      expect(dispatched).toEqual(['d1']); // d1 is now running!

      // Delivery ID dedup blocks duplicate deliveryId.
      expect(wake.considerWake({ sender: senderStd, receiver, message: m1, deliveryId: 'd1' }).status).toBe('deduplicated');

      // While d1 is running, d2 fills the 1 queued slot.
      const m2 = mkMsg(senderStd, 'chain_limit', 'd2');
      expect(wake.considerWake({ sender: senderStd, receiver, message: m2, deliveryId: 'd2' }).woken).toBe(true);
      expect(wake.queuedCount(receiver.sessionId)).toBe(1);

      // While d2 is queued, d3 is rejected by agent_queue_full (max 1 queued turn per agent)!
      const m3q = mkMsg(senderStd, 'chain_limit', 'd3_blocked_queue');
      expect(wake.considerWake({ sender: senderStd, receiver, message: m3q, deliveryId: 'd3_blocked_queue' })).toEqual({
        woken: false,
        status: 'agent_queue_full',
      });

      // Finish d1 -> d2 pumps automatically -> finish d2 -> now chain has 2 completed wakes.
      resolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();
      expect(dispatched).toEqual(['d1', 'd2']);
      resolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();

      // 3rd wake in chain_limit succeeds.
      const m3 = mkMsg(senderStd, 'chain_limit', 'd3');
      expect(wake.considerWake({ sender: senderStd, receiver, message: m3, deliveryId: 'd3' }).woken).toBe(true);
      resolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();

      // 4th wake in same collaboration chain hits MAX_CHAIN_WAKES (3)!
      const m4 = mkMsg(senderStd, 'chain_limit', 'd4');
      expect(wake.considerWake({ sender: senderStd, receiver, message: m4, deliveryId: 'd4' })).toEqual({
        woken: false,
        status: 'chain_limit_reached',
      });

      // 4. Disabling workspace MCP immediately cancels running + queued wakes!
      const m5 = mkMsg(senderStd, 'chain_cancel', 'd5');
      const m6 = mkMsg(senderStd, 'chain_cancel', 'd6');
      expect(wake.considerWake({ sender: senderStd, receiver, message: m5, deliveryId: 'd5' }).woken).toBe(true);
      expect(wake.considerWake({ sender: senderStd, receiver, message: m6, deliveryId: 'd6' }).woken).toBe(true);
      mcpOn = false;
      const cancelled = wake.cancelWorkspace(receiver.workspaceKey);
      expect(cancelled.length).toBe(2);
      expect(aborts).toContain('d5');
      expect(wake.queuedCount(receiver.sessionId)).toBe(0);
      expect(wake.isRunning(receiver.sessionId)).toBe(false);
    } finally {
      store.close();
    }
  });

  test('collabFeature arms retention prune timer only after unexpired messages exist', async () => {
    const feature = collabFeature({ hubId: 'hub_ret' });
    const h = testHub({
      features: [feature],
      settings: { 'plugins.collab.enabled': true, 'collab.mcpDefault': true },
    });
    const stop = running(h.hub);
    try {
      // Zero messages at startup -> zero retention timer armed.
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
});
