// @state collaboration-messages | Hub, receiver and delivery id | delivery, expiry or handover | read the durable queue and deduplicate retries | expire old messages and evict settled rows first | Collaboration messages and receipts
// @state-input collaboration-sessions | A committed handover redirects queued messages
// SQLite operations for the agents' messages: each agent's receive queue
// (what waits for it, by priority) and outbox (what it sent, and what became
// of it), bounded per receiver and kept 7 days.
import { randomBytes } from 'node:crypto';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import {
  MAX_MESSAGE_BYTES,
  MAX_MESSAGES_PER_AGENT,
  MESSAGE_RETENTION_MS,
  type CollabMessage,
  type MessageStatus,
  type MessageVia,
} from '../../shared/types.ts';
import { toMessage, type MessageRow, type SendMessageInput, type SendMessageResult, type StoreContext } from './schema.ts';

/** Urgent first, then priority, then normal; the oldest first within each. */
const QUEUE_ORDER = "CASE priority WHEN 'urgent' THEN 2 WHEN 'priority' THEN 1 ELSE 0 END DESC, created_at ASC, rowid ASC";

const expiryCutoff = (ctx: StoreContext): number => ctx.now() - MESSAGE_RETENTION_MS;

export function pruneExpiredMessages(ctx: StoreContext): number {
  const db = ctx.open();
  const cutoff = expiryCutoff(ctx);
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

    // Delivery ID deduplication per receiver.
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

    // At most MAX_MESSAGES_PER_AGENT to one receiver: the oldest of those
    // no longer queued go first, then the oldest.
    const countRow = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM collab_messages WHERE to_session_id = ?', input.toSessionId);
    let evicted = 0;
    const currentCount = Number(countRow?.c ?? 0);
    if (currentCount >= MAX_MESSAGES_PER_AGENT) {
      const toDrop = currentCount - MAX_MESSAGES_PER_AGENT + 1;
      const dropRows = db.all<{ id: string }>(
        `SELECT id FROM collab_messages
         WHERE to_session_id = ?
         ORDER BY CASE WHEN status = 'queued' THEN 1 ELSE 0 END ASC, created_at ASC, rowid ASC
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
        redirected_from, subject, body, body_bytes, effective_permissions_json,
        priority, awaits_reply, status, via, error, delivered_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 'queued', NULL, NULL, NULL, ?)`,
      id,
      hub,
      input.deliveryId ?? null,
      input.chainId,
      input.replyTo ?? null,
      input.fromSessionId,
      input.fromWorkspaceKey,
      input.toSessionId,
      input.toWorkspaceKey,
      input.redirectedFrom ?? null,
      subject,
      input.body,
      bodyBytes,
      input.priority ?? 'normal',
      input.awaitsReply ? 1 : 0,
      createdAt,
    );
    const inserted = db.get<MessageRow>('SELECT * FROM collab_messages WHERE id = ?', id)!;
    return { message: toMessage(inserted), deduplicated: false, evicted, prunedExpired };
  });
}

export function getMessage(ctx: StoreContext, messageId: string): CollabMessage | undefined {
  const db = ctx.open();
  const row = db.get<MessageRow>(
    'SELECT * FROM collab_messages WHERE id = ? AND hub_id = ? AND created_at >= ?',
    messageId,
    ctx.hubId(),
    expiryCutoff(ctx),
  );
  return row ? toMessage(row) : undefined;
}

export function getMessageByDeliveryId(
  ctx: StoreContext,
  fromSessionId: string,
  toSessionId: string,
  deliveryId: string,
): CollabMessage | undefined {
  const db = ctx.open();
  const row = db.get<MessageRow>(
    'SELECT * FROM collab_messages WHERE hub_id = ? AND from_session_id = ? AND to_session_id = ? AND delivery_id = ? AND created_at >= ?',
    ctx.hubId(),
    fromSessionId,
    toSessionId,
    deliveryId,
    expiryCutoff(ctx),
  );
  return row ? toMessage(row) : undefined;
}

/** Moves a queued message to status (delivered by via, withdrawn, or
 * failed with error): true when it was queued. A message leaves the queue
 * once. */
export function settleMessage(
  ctx: StoreContext,
  id: string,
  status: Exclude<MessageStatus, 'queued'>,
  o: { via?: MessageVia; error?: string } = {},
): boolean {
  const res = ctx
    .open()
    .run(
      "UPDATE collab_messages SET status = ?, via = ?, error = ?, delivered_at = ? WHERE id = ? AND status = 'queued'",
      status,
      o.via ?? null,
      o.error ?? null,
      status === 'delivered' ? ctx.now() : null,
      id,
    );
  return Number(res.changes) > 0;
}

export function hasQueued(ctx: StoreContext, sessionId: string): boolean {
  return !!ctx
    .open()
    .get(
      "SELECT 1 FROM collab_messages WHERE hub_id = ? AND to_session_id = ? AND status = 'queued' AND created_at >= ? LIMIT 1",
      ctx.hubId(),
      sessionId,
      expiryCutoff(ctx),
    );
}

/** The messages queued for sessionId, in the order they are delivered. */
export function listQueued(ctx: StoreContext, sessionId: string): CollabMessage[] {
  const db = ctx.open();
  return db
    .all<MessageRow>(
      `SELECT * FROM collab_messages WHERE to_session_id = ? AND status = 'queued' AND created_at >= ? ORDER BY ${QUEUE_ORDER}`,
      sessionId,
      expiryCutoff(ctx),
    )
    .map((r) => toMessage(r));
}

/** The sessions some message is queued for. */
export function sessionsWithQueued(ctx: StoreContext): string[] {
  return ctx
    .open()
    .all<{ s: string }>(
      "SELECT DISTINCT to_session_id AS s FROM collab_messages WHERE status = 'queued' AND hub_id = ? AND created_at >= ?",
      ctx.hubId(),
      expiryCutoff(ctx),
    )
    .map((r) => r.s);
}

export interface MessageFilter {
  status?: MessageStatus;
  /** Replies to this message. */
  replyTo?: string;
  /** Sent by this session (received), or to it (sent). */
  peer?: string;
  chainId?: string;
  limit?: number;
}

function filtered(ctx: StoreContext, column: 'to_session_id' | 'from_session_id', sessionId: string, f: MessageFilter): CollabMessage[] {
  const peerColumn = column === 'to_session_id' ? 'from_session_id' : 'to_session_id';
  const clauses = [`${column} = ?`, 'created_at >= ?'];
  const params: (string | number)[] = [sessionId, expiryCutoff(ctx)];
  if (f.status) {
    clauses.push('status = ?');
    params.push(f.status);
  }
  if (f.replyTo) {
    clauses.push('reply_to = ?');
    params.push(f.replyTo);
  }
  if (f.peer) {
    clauses.push(`${peerColumn} = ?`);
    params.push(f.peer);
  }
  if (f.chainId) {
    clauses.push('chain_id = ?');
    params.push(f.chainId);
  }
  const limit = Math.max(1, Math.min(MAX_MESSAGES_PER_AGENT, f.limit ?? 100));
  return ctx
    .open()
    .all<MessageRow>(
      `SELECT * FROM collab_messages WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ...params,
      limit,
    )
    .map((r) => toMessage(r));
}

/** What sessionId received, the latest first. */
export function listReceived(ctx: StoreContext, sessionId: string, f: MessageFilter = {}): CollabMessage[] {
  return filtered(ctx, 'to_session_id', sessionId, f);
}

/** What sessionId sent (its outbox), the latest first. */
export function listSent(ctx: StoreContext, sessionId: string, f: MessageFilter = {}): CollabMessage[] {
  return filtered(ctx, 'from_session_id', sessionId, f);
}

/** The ids of the replies to each of messageIds, the oldest first. */
export function repliesTo(ctx: StoreContext, messageIds: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (messageIds.length === 0) return out;
  const rows = ctx
    .open()
    .all<{ id: string; reply_to: string }>(
      `SELECT id, reply_to FROM collab_messages WHERE reply_to IN (${messageIds.map(() => '?').join(',')}) AND created_at >= ? ORDER BY created_at ASC, rowid ASC`,
      ...messageIds,
      expiryCutoff(ctx),
    );
  for (const r of rows) out.set(r.reply_to, [...(out.get(r.reply_to) ?? []), r.id]);
  return out;
}

/** Subjects (or brief previews) of recent messages sent from fromSessionIds to
 * toSessionId that are still queued or awaiting a reply without one yet. */
export function pendingSubjectsTo(ctx: StoreContext, fromSessionIds: readonly string[], toSessionId: string): string[] {
  if (fromSessionIds.length === 0) return [];
  const db = ctx.open();
  const cutoff = expiryCutoff(ctx);
  const rows = db.all<{ id: string; subject: string; body: string; status: string; awaits_reply: number }>(
    `SELECT m.id, m.subject, m.body, m.status, m.awaits_reply
     FROM collab_messages m
     WHERE m.hub_id = ?
       AND m.to_session_id = ?
       AND m.from_session_id IN (${fromSessionIds.map(() => '?').join(',')})
       AND m.created_at >= ?
       AND (m.status = 'queued' OR (m.status = 'delivered' AND NOT EXISTS (
         SELECT 1 FROM collab_messages r WHERE r.reply_to = m.id AND r.created_at >= ?
       )))
     ORDER BY m.created_at DESC, m.rowid DESC
     LIMIT 10`,
    ctx.hubId(),
    toSessionId,
    ...fromSessionIds,
    cutoff,
    cutoff,
  );
  const out: string[] = [];
  for (const r of rows) {
    const label = (r.subject || r.body.replace(/\s+/g, ' ').trim().slice(0, 80)).trim();
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

/** When the oldest message kept was sent. */
export function oldestMessageAt(ctx: StoreContext): number | undefined {
  const row = ctx.open().get<{ t: number | null }>('SELECT MIN(created_at) AS t FROM collab_messages');
  return row?.t === null || row?.t === undefined ? undefined : Number(row.t);
}
