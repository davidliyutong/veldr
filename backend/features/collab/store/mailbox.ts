// SQLite operations for bounded 7-day agent mailbox and wake records.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import {
  MAILBOX_RETENTION_MS,
  MAX_MESSAGE_BYTES,
  MAX_MESSAGES_PER_MAILBOX,
  type MailboxMessage,
  type WakeRecord,
  type WakeStatus,
} from '../types.ts';
import {
  toMessage,
  toWake,
  type MessageRow,
  type SendMessageInput,
  type SendMessageResult,
  type StoreContext,
  type WakeRow,
} from './schema.ts';

export function pruneExpiredMessages(ctx: StoreContext): number {
  const db = ctx.open();
  const cutoff = ctx.now() - MAILBOX_RETENTION_MS;
  const res = db.run('DELETE FROM collab_messages WHERE created_at < ?', cutoff);
  return Number(res.changes);
}

export function sendMessage(ctx: StoreContext, input: SendMessageInput): SendMessageResult {
  const bodyBytes = Buffer.byteLength(input.body, 'utf8');
  if (bodyBytes > MAX_MESSAGE_BYTES) {
    throw new Fail('message_too_large', 413, `message body exceeds ${MAX_MESSAGE_BYTES} bytes`);
  }
  const subject = (input.subject ?? '').slice(0, 256);
  if (Buffer.byteLength(subject, 'utf8') + bodyBytes > MAX_MESSAGE_BYTES + 256) {
    throw new Fail('message_too_large', 413, 'message exceeds size limit');
  }
  const db = ctx.open();
  const hub = ctx.hubId();
  return db.update(() => {
    const prunedExpired = pruneExpiredMessages(ctx);

    // Delivery ID deduplication per recipient mailbox.
    if (input.deliveryId) {
      const existing = db.get<MessageRow>(
        'SELECT * FROM collab_messages WHERE to_session_id = ? AND delivery_id = ?',
        input.toSessionId,
        input.deliveryId,
      );
      if (existing) {
        return { message: toMessage(existing), deduplicated: true, evicted: 0, prunedExpired };
      }
    }

    // Enforce max 500 messages per mailbox (evict oldest read first, then oldest overall).
    const countRow = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM collab_messages WHERE to_session_id = ?', input.toSessionId);
    let evicted = 0;
    const currentCount = Number(countRow?.c ?? 0);
    if (currentCount >= MAX_MESSAGES_PER_MAILBOX) {
      const toDrop = currentCount - MAX_MESSAGES_PER_MAILBOX + 1;
      const dropRows = db.all<{ id: string }>(
        `SELECT id FROM collab_messages
         WHERE to_session_id = ?
         ORDER BY CASE WHEN read_at IS NOT NULL THEN 0 ELSE 1 END ASC, created_at ASC, rowid ASC
         LIMIT ?`,
        input.toSessionId,
        toDrop,
      );
      for (const r of dropRows) {
        db.run('DELETE FROM collab_messages WHERE id = ?', r.id);
        evicted++;
      }
    }

    const id = `msg_${randomBytes(12).toString('hex')}`;
    const createdAt = ctx.now();
    db.run(
      `INSERT INTO collab_messages (
        id, hub_id, delivery_id, chain_id, reply_to,
        from_session_id, from_workspace_key, to_session_id, to_workspace_key,
        subject, body, body_bytes, effective_permissions_json, read_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      id,
      hub,
      input.deliveryId ?? null,
      input.chainId,
      input.replyTo ?? null,
      input.fromSessionId,
      input.fromWorkspaceKey,
      input.toSessionId,
      input.toWorkspaceKey,
      subject,
      input.body,
      bodyBytes,
      JSON.stringify(input.effectivePermissions),
      createdAt,
    );
    const inserted = db.get<MessageRow>('SELECT * FROM collab_messages WHERE id = ?', id)!;
    return { message: toMessage(inserted), deduplicated: false, evicted, prunedExpired };
  });
}

export function getMessage(ctx: StoreContext, messageId: string): MailboxMessage | undefined {
  pruneExpiredMessages(ctx);
  const db = ctx.open();
  const row = db.get<MessageRow>('SELECT * FROM collab_messages WHERE id = ? AND hub_id = ?', messageId, ctx.hubId());
  return row ? toMessage(row) : undefined;
}

export function listInbox(
  ctx: StoreContext,
  sessionId: string,
  opts: { unreadOnly?: boolean; limit?: number; markRead?: boolean } = {},
): MailboxMessage[] {
  const db = ctx.open();
  const limit = Math.max(1, Math.min(MAX_MESSAGES_PER_MAILBOX, opts.limit ?? 100));
  return db.update(() => {
    pruneExpiredMessages(ctx);
    const sql = opts.unreadOnly
      ? 'SELECT * FROM collab_messages WHERE to_session_id = ? AND read_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?'
      : 'SELECT * FROM collab_messages WHERE to_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?';
    const rows = db.all<MessageRow>(sql, sessionId, limit);
    if (opts.markRead && rows.length > 0) {
      const readAt = ctx.now();
      for (const r of rows) {
        if (r.read_at === null) {
          db.run('UPDATE collab_messages SET read_at = ? WHERE id = ?', readAt, r.id);
          r.read_at = readAt;
        }
      }
    }
    return rows.map((r) => toMessage(r));
  });
}

export function countInbox(ctx: StoreContext, sessionId: string): number {
  pruneExpiredMessages(ctx);
  const db = ctx.open();
  const row = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM collab_messages WHERE to_session_id = ?', sessionId);
  return Number(row?.c ?? 0);
}

export function findReply(ctx: StoreContext, originalMessageId: string, toSessionId: string): MailboxMessage | undefined {
  pruneExpiredMessages(ctx);
  const db = ctx.open();
  const row = db.get<MessageRow>(
    'SELECT * FROM collab_messages WHERE reply_to = ? AND to_session_id = ? ORDER BY created_at ASC LIMIT 1',
    originalMessageId,
    toSessionId,
  );
  return row ? toMessage(row) : undefined;
}

// --- Wakes ---

export function getWakeByDelivery(ctx: StoreContext, targetSessionId: string, deliveryId: string): WakeRecord | undefined {
  const db = ctx.open();
  const row = db.get<WakeRow>('SELECT * FROM collab_wakes WHERE target_session_id = ? AND delivery_id = ?', targetSessionId, deliveryId);
  return row ? toWake(row) : undefined;
}

/** Counts automatic wakes consumed on a collaboration chain (queued, running, or completed). */
export function countChainWakes(ctx: StoreContext, chainId: string): number {
  const db = ctx.open();
  const row = db.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM collab_wakes WHERE chain_id = ? AND status IN ('queued', 'running', 'completed')",
    chainId,
  );
  return Number(row?.c ?? 0);
}

export function countQueuedWakesForSession(ctx: StoreContext, targetSessionId: string): number {
  const db = ctx.open();
  const row = db.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM collab_wakes WHERE target_session_id = ? AND status = 'queued'",
    targetSessionId,
  );
  return Number(row?.c ?? 0);
}

export function insertWake(
  ctx: StoreContext,
  input: {
    deliveryId: string;
    chainId: string;
    targetSessionId: string;
    sourceSessionId: string;
    messageId: string;
    status?: WakeStatus;
  },
): WakeRecord {
  const db = ctx.open();
  const id = `wake_${randomBytes(12).toString('hex')}`;
  const createdAt = ctx.now();
  const status = input.status ?? 'queued';
  db.run(
    `INSERT INTO collab_wakes (id, delivery_id, chain_id, target_session_id, source_session_id, message_id, status, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    id,
    input.deliveryId,
    input.chainId,
    input.targetSessionId,
    input.sourceSessionId,
    input.messageId,
    status,
    createdAt,
  );
  return {
    id,
    deliveryId: input.deliveryId,
    chainId: input.chainId,
    targetSessionId: input.targetSessionId,
    sourceSessionId: input.sourceSessionId,
    messageId: input.messageId,
    status,
    createdAt,
  };
}

export function updateWakeStatus(ctx: StoreContext, wakeId: string, status: WakeStatus): void {
  const db = ctx.open();
  const resolved = status === 'completed' || status === 'cancelled' || status === 'failed' ? ctx.now() : null;
  db.run('UPDATE collab_wakes SET status = ?, resolved_at = COALESCE(?, resolved_at) WHERE id = ?', status, resolved, wakeId);
}

export function listWakes(ctx: StoreContext, filter?: { targetSessionId?: string; chainId?: string; status?: WakeStatus }): WakeRecord[] {
  const db = ctx.open();
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter?.targetSessionId) {
    clauses.push('target_session_id = ?');
    params.push(filter.targetSessionId);
  }
  if (filter?.chainId) {
    clauses.push('chain_id = ?');
    params.push(filter.chainId);
  }
  if (filter?.status) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.all<WakeRow>(`SELECT * FROM collab_wakes ${where} ORDER BY created_at DESC LIMIT 200`, ...params).map((r) => toWake(r));
}
