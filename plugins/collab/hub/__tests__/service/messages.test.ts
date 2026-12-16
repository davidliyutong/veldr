import { expect, test } from 'bun:test';
import type { CollabMessage } from '../../../shared/types.ts';
import { MessageWaiters, withdraw } from '../../service/messages.ts';
import type { ServiceContext } from '../../service/types.ts';

const message: CollabMessage = {
  id: 'message',
  hubId: 'hub',
  chainId: 'chain',
  fromSessionId: 'a',
  toSessionId: 'worker',
  fromWorkspaceKey: 'src',
  toWorkspaceKey: 'dst',
  body: '',
  bodyBytes: 0,
  subject: 'work',
  priority: 'normal',
  awaitsReply: true,
  status: 'queued',
  createdAt: 1,
};
const reply = { ...message, id: 'reply', fromSessionId: 'worker', toSessionId: 'c', replyTo: message.id };

for (const end of ['reply', 'abort', 'withdrawal']) {
  test(`a waiter moved twice stops consuming messages after ${end}`, async () => {
    const waiters = new MessageWaiters();
    const ctl = new AbortController();
    const waiting = waiters.wait('a', () => true, 60000, ctl.signal, message.id);
    expect(waiters.migrateSession('a', 'b')).toBe(1);
    expect(waiters.migrateSession('b', 'c')).toBe(1);
    try {
      if (end === 'abort') {
        ctl.abort();
        await expect(waiting).rejects.toMatchObject({ code: 'collab_mcp_disabled' });
      } else if (end === 'reply') {
        expect(waiters.offer(reply)).toBe(true);
        expect(await waiting).toBe(reply);
      } else {
        const ctx = {
          waiters,
          delivery: { isInFlight: () => false },
          store: { settleMessage: () => true, getMessage: () => ({ ...message, status: 'withdrawn' }), getSession: () => undefined },
          resolveActiveSessionId: () => ({ targetId: 'c' }),
          emit: () => {},
        } as unknown as ServiceContext;
        withdraw(ctx, message);
        expect(waiters.offer(reply)).toBe(false);
        expect(typeof (await waiting)).toBe('symbol');
      }
      expect(waiters.offer(reply)).toBe(false);
      const next = waiters.wait('c', () => true, 60000, new AbortController().signal);
      expect(waiters.offer(reply)).toBe(true);
      expect(waiters.offer(reply)).toBe(false);
      expect(await next).toBe(reply);
      expect(waiters.migrateSession('c', 'd')).toBe(0);
    } finally {
      ctl.abort();
      await waiting.catch(() => {});
    }
  });
}
