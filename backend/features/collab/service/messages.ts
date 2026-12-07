// The agents' messages (docs/features/47-agent-collab.md): message_agent,
// reply, check_messages, outbox and withdraw_message, and the calls that
// wait for a message.
//
// A message goes into its receiver's work by its priority (delivery.ts):
// no agent reads a mailbox. Its sender chooses whether to wait for the
// reply (wait: a synchronous message) or to go on and find the reply later
// (it comes into its own work as any message, or check_messages takes it);
// its outbox tells what became of each message it sent (queued, delivered,
// withdrawn, failed, and the replies), and it may withdraw one still queued.
// A call that waits takes the reply it waits for, or a priority or urgent
// message (these go in at the agent's next step, and a call that waits is
// that step), before the delivery does: each message reaches its receiver
// once.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import type { DeliveryStatus } from '../delivery.ts';
import { assertNoTransferableSecretsOrApprovals, intersectPermissions, isPrivilegeEscalation } from '../policy.ts';
import {
  DEFAULT_REPLY_WAIT_SECONDS,
  MAX_REPLY_WAIT_SECONDS,
  isMessagePriority,
  type AgentPermissions,
  type CollabMessage,
  type CollabSession,
  type MessagePriority,
  type MessageStatus,
  type MessageVia,
  validCollabId,
} from '../types.ts';
import { clampWaitMs, type ServiceContext } from './types.ts';

const WITHDRAWN = Symbol('withdrawn');

interface Waiter {
  match: (m: CollabMessage) => boolean;
  take: (m: CollabMessage) => void;
  replyTo?: string;
  onWithdrawn?: () => void;
}

/** The calls of agents that wait for a message, by the waiting session. */
export class MessageWaiters {
  private readonly bySession = new Map<string, Set<Waiter>>();

  /** Gives m to one call of its receiver that waits for it: true when one
   * took it. */
  offer(m: CollabMessage): boolean {
    for (const w of this.bySession.get(m.toSessionId) ?? []) {
      if (!w.match(m)) continue;
      w.take(m);
      return true;
    }
    return false;
  }

  /** Wakes every waiter of sessionId that is waiting for a reply to sentId
   * once sentId is withdrawn so the caller does not hang until timeout. */
  withdrawn(sessionId: string, sentId: string): void {
    for (const w of [...(this.bySession.get(sessionId) ?? [])]) {
      if (w.replyTo === sentId) w.onWithdrawn?.();
    }
  }

  /** Waits until a message to sessionId that match accepts is offered
   * (resolves with it), the awaited message is withdrawn (WITHDRAWN), or
   * timeoutMs passed (undefined); rejects when signal ends. */
  wait(
    sessionId: string,
    match: (m: CollabMessage) => boolean,
    timeoutMs: number,
    signal: AbortSignal,
    replyTo?: string,
  ): Promise<CollabMessage | typeof WITHDRAWN | undefined> {
    return new Promise((resolve, reject) => {
      const set = this.bySession.get(sessionId) ?? new Set<Waiter>();
      this.bySession.set(sessionId, set);
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        set.delete(w);
        if (set.size === 0 && this.bySession.get(sessionId) === set) this.bySession.delete(sessionId);
      };
      const w: Waiter = {
        match,
        take: (m) => {
          done();
          resolve(m);
        },
        ...(replyTo
          ? {
              replyTo,
              onWithdrawn: () => {
                done();
                resolve(WITHDRAWN);
              },
            }
          : {}),
      };
      const onAbort = () => {
        done();
        reject(new Fail('collab_mcp_disabled', 403, 'the wait was cancelled'));
      };
      const timer = setTimeout(() => {
        done();
        resolve(undefined);
      }, timeoutMs);
      timer.unref?.();
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      set.add(w);
    });
  }
}

/** The message fields an agent is given (the store's, without what only
 * the hub reads). */
function shown(m: CollabMessage) {
  return {
    id: m.id,
    fromSessionId: m.fromSessionId,
    toSessionId: m.toSessionId,
    chainId: m.chainId,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    subject: m.subject,
    body: m.body,
    priority: m.priority,
    awaitsReply: m.awaitsReply,
    status: m.status,
    ...(m.via ? { via: m.via } : {}),
    ...(m.deliveredAt !== undefined ? { deliveredAt: m.deliveredAt } : {}),
    ...(m.error ? { error: m.error } : {}),
    createdAt: m.createdAt,
  };
}

/** Tells the pages of the receiver's machine message m as it is now. */
export function tellMessage(ctx: Pick<ServiceContext, 'store' | 'emit'>, m: CollabMessage): void {
  ctx.emit({ kind: 'message', message: m }, ctx.store.getSession(m.toSessionId)?.nodeId ?? '');
}

/** Marks m delivered to its receiver by via (once) and tells the pages. */
function delivered(ctx: ServiceContext, m: CollabMessage, via: MessageVia): CollabMessage {
  if (!ctx.store.settleMessage(m.id, 'delivered', { via })) return m;
  const now = ctx.store.getMessage(m.id) ?? m;
  tellMessage(ctx, now);
  return now;
}

/** What a sender gives one message. */
export interface Outgoing {
  sender: CollabSession;
  receiver: CollabSession;
  subject: string;
  body: string;
  priority: MessagePriority;
  awaitsReply: boolean;
  chainId: string;
  replyTo?: string;
  deliveryId?: string;
  effectivePermissions: AgentPermissions;
}

/** Queues message o for its receiver and puts it on its way: to a call of
 * the receiver that waits for it, else into its work by its priority. */
export function send(ctx: ServiceContext, o: Outgoing): { message: CollabMessage; deduplicated: boolean; delivery: DeliveryStatus } {
  const sent = ctx.store.sendMessage({
    deliveryId: o.deliveryId,
    chainId: o.chainId,
    replyTo: o.replyTo,
    fromSessionId: o.sender.sessionId,
    fromWorkspaceKey: o.sender.workspaceKey,
    toSessionId: o.receiver.sessionId,
    toWorkspaceKey: o.receiver.workspaceKey,
    subject: o.subject,
    body: o.body,
    effectivePermissions: o.effectivePermissions,
    priority: o.priority,
    awaitsReply: o.awaitsReply,
  });
  if (sent.deduplicated) return { message: sent.message, deduplicated: true, delivery: 'deduplicated' };
  tellMessage(ctx, sent.message);
  if (ctx.waiters.offer(sent.message)) {
    return { message: delivered(ctx, sent.message, 'call'), deduplicated: false, delivery: 'delivered_to_waiter' };
  }
  return { message: sent.message, deduplicated: false, delivery: ctx.delivery.submit(o.receiver, o.sender) };
}

/** Waits up to timeoutMs for a message to session that match accepts, or a
 * priority or urgent one (it goes in at the agent's next step, and this
 * call is it): the first queued already (not on its way into a turn), else
 * the next sent. It is delivered to the call. */
async function awaitMessage(
  ctx: ServiceContext,
  session: CollabSession,
  match: (m: CollabMessage) => boolean,
  timeoutMs: number,
  signal: AbortSignal,
  replyTo?: string,
): Promise<CollabMessage | typeof WITHDRAWN | undefined> {
  if (replyTo && ctx.store.getMessage(replyTo)?.status === 'withdrawn') return WITHDRAWN;
  const takes = (m: CollabMessage) => match(m) || m.priority !== 'normal';
  const ready = ctx.store.listQueued(session.sessionId).find((m) => takes(m) && !ctx.delivery.isInFlight(m.id));
  if (ready) return delivered(ctx, ready, 'call');
  const got = await ctx.waiters.wait(session.sessionId, takes, timeoutMs, signal, replyTo);
  if (got === WITHDRAWN) return WITHDRAWN;
  return got ? (ctx.store.getMessage(got.id) ?? got) : undefined;
}

/** What a call that waited for the reply to sentId tells: the reply, that the
 * message was withdrawn, the priority or urgent message that ended the wait,
 * or that it timed out. */
async function waitForReply(
  ctx: ServiceContext,
  session: CollabSession,
  sentId: string,
  timeoutSec: unknown,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const timeoutMs = clampWaitMs(
    typeof timeoutSec === 'number' ? timeoutSec : undefined,
    DEFAULT_REPLY_WAIT_SECONDS,
    MAX_REPLY_WAIT_SECONDS,
  );
  const started = ctx.now();
  const got = await awaitMessage(ctx, session, (m) => m.replyTo === sentId, timeoutMs, signal, sentId);
  const elapsedMs = ctx.now() - started;
  if (got === WITHDRAWN) return { replied: false, withdrawn: true, elapsedMs };
  if (!got) return { replied: false, timedOut: true, elapsedMs };
  if (got.replyTo === sentId) return { replied: true, reply: shown(got), elapsedMs };
  return { replied: false, interruptedBy: shown(got), elapsedMs };
}

function priorityOf(v: unknown): MessagePriority {
  if (v === undefined || v === null || v === '') return 'normal';
  if (!isMessagePriority(v)) throw new Fail('invalid_params', 400, 'priority: normal, priority or urgent');
  return v;
}

/** Refuses what may not go with a message: approvals, credentials. */
function assertTransferable(args: Record<string, unknown>, text: string): void {
  assertNoTransferableSecretsOrApprovals({
    text,
    metadata: typeof args.metadata === 'object' && args.metadata !== null ? (args.metadata as Record<string, unknown>) : undefined,
  });
  if ('approvals' in args || 'credentials' in args || 'env' in args || 'secrets' in args) {
    throw new Fail('non_transferable_data', 400, 'approvals and credentials cannot transfer with messages');
  }
}

/** Whether a message from sender to receiver needs the user's approval to
 * go into the receiver's work: one to an agent with more permissions,
 * unless the receiver asked for it (a reply to its message) or started the
 * sender. */
export function needsEscalationApproval(ctx: ServiceContext, sender: CollabSession, receiver: CollabSession, replyTo?: string): boolean {
  if (!isPrivilegeEscalation(sender.effectivePermissions, receiver.effectivePermissions)) return false;
  if (replyTo) {
    const original = ctx.store.getMessage(replyTo);
    if (original && original.fromSessionId === receiver.sessionId && original.toSessionId === sender.sessionId) return false;
  }
  return ctx.store.getObject(sender.sessionId)?.createdBySession !== receiver.sessionId;
}

export async function toolMessageAgent(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const toSessionId = typeof args.toSessionId === 'string' ? args.toSessionId : '';
  const body = typeof args.body === 'string' ? args.body : '';
  const subject = typeof args.subject === 'string' ? args.subject : '';
  const deliveryId = typeof args.deliveryId === 'string' && args.deliveryId ? args.deliveryId : undefined;
  const replyTo = typeof args.replyTo === 'string' && args.replyTo ? args.replyTo : undefined;
  const priority = priorityOf(args.priority);
  const wait = args.wait === true;
  if (!toSessionId || !body) throw new Fail('invalid_params', 400, 'message_agent requires toSessionId and body');
  // Approvals & credentials NEVER transfer with messages (§9.2).
  assertTransferable(args, `${subject}\n${body}`);
  if (toSessionId === session.sessionId) throw new Fail('invalid_params', 400, 'an agent cannot message itself');

  const receiver = ctx.store.getSession(toSessionId);
  if (!receiver || receiver.status === 'closed') {
    throw new Fail('recipient_not_found', 404, 'recipient agent session not found');
  }

  await ctx.enforcePolicy({
    session,
    targetNodeId: receiver.nodeId,
    targetWorkspaceId: receiver.workspaceId,
    objectId: receiver.sessionId,
    objectKind: 'agent',
    action: 'message_agent',
    capability: 'input',
    escalation: needsEscalationApproval(ctx, session, receiver, replyTo),
    approvalId,
    detail: { toSessionId: receiver.sessionId, subject, priority },
    signal,
  });

  const chainId =
    (typeof args.chainId === 'string' && validCollabId(args.chainId) ? args.chainId : undefined) ??
    session.chainId ??
    `chain_${randomBytes(8).toString('hex')}`;
  // Chain permission is at most the intersection of sender and receiver permissions (§9.2).
  const effectivePermissions = intersectPermissions(session.effectivePermissions, receiver.effectivePermissions);
  const sent = send(ctx, {
    sender: session,
    receiver,
    subject,
    body,
    priority,
    awaitsReply: wait,
    chainId,
    replyTo,
    deliveryId,
    effectivePermissions,
  });
  const out = {
    messageId: sent.message.id,
    toSessionId: receiver.sessionId,
    chainId: sent.message.chainId,
    deliveryId: deliveryId ?? sent.message.id,
    deduplicated: sent.deduplicated,
    priority: sent.message.priority,
    status: sent.message.status,
    delivery: sent.delivery,
    effectivePermissions,
  };
  // No reply comes while the user keeps the receiver stopped, or its
  // workspace's collaboration off: the call does not wait for one.
  if (!wait || sent.deduplicated || sent.delivery === 'stopped_by_user' || sent.delivery === 'workspace_disabled') return out;
  return { ...out, ...(await waitForReply(ctx, session, sent.message.id, args.timeoutSec, signal)) };
}

export async function toolReply(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const messageId = typeof args.messageId === 'string' ? args.messageId : '';
  const body = typeof args.body === 'string' ? args.body : '';
  if (!messageId || !body) throw new Fail('invalid_params', 400, 'reply requires messageId and body');

  const original = ctx.store.getMessage(messageId);
  if (!original) throw new Fail('message_not_found', 404, 'original message not found');
  if (original.toSessionId !== session.sessionId) {
    throw new Fail('forbidden', 403, 'cannot reply to a message addressed to another session');
  }

  // Inherit chainId and intersect permissions with the original chain's effective permissions.
  const senderWithChainPerms: CollabSession = {
    ...session,
    effectivePermissions: intersectPermissions(session.effectivePermissions, original.effectivePermissions),
    chainId: original.chainId,
  };
  return toolMessageAgent(
    ctx,
    senderWithChainPerms,
    {
      toSessionId: original.fromSessionId,
      body,
      subject: typeof args.subject === 'string' ? args.subject : original.subject ? `Re: ${original.subject}` : '',
      replyTo: original.id,
      chainId: original.chainId,
      ...(args.priority !== undefined ? { priority: args.priority } : {}),
      ...(args.wait === true ? { wait: true, timeoutSec: args.timeoutSec } : {}),
      ...(typeof args.deliveryId === 'string' ? { deliveryId: args.deliveryId } : {}),
    },
    approvalId,
    signal,
  );
}

/** check_messages: the caller's receive queue. Messages still queued that
 * match are taken (delivered to this call: no turn brings them again);
 * replyTo lists the replies to a message whatever became of them; all
 * lists those delivered already too. With waitSec and nothing matching,
 * waits for the next that matches (or a priority or urgent message). */
export async function toolCheckMessages(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>, signal: AbortSignal) {
  if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
  const replyTo = typeof args.replyTo === 'string' && args.replyTo ? args.replyTo : undefined;
  const from = typeof args.fromSessionId === 'string' && args.fromSessionId ? args.fromSessionId : undefined;
  const chainId = typeof args.chainId === 'string' && args.chainId ? args.chainId : undefined;
  const all = args.all === true || !!replyTo;
  const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 20;
  const match = (m: CollabMessage) =>
    (!replyTo || m.replyTo === replyTo) && (!from || m.fromSessionId === from) && (!chainId || m.chainId === chainId);

  const found = ctx.store
    .listReceived(session.sessionId, { ...(all ? {} : { status: 'queued' }), replyTo, peer: from, chainId, limit })
    .map((m) => (m.status === 'queued' ? delivered(ctx, m, 'fetched') : m));
  const waitSec = typeof args.waitSec === 'number' ? args.waitSec : undefined;
  if (found.length > 0 || waitSec === undefined) {
    return { sessionId: session.sessionId, messages: found.map(shown), queued: ctx.store.listQueued(session.sessionId).length };
  }
  const timeoutMs = clampWaitMs(waitSec, DEFAULT_REPLY_WAIT_SECONDS, MAX_REPLY_WAIT_SECONDS);
  const started = ctx.now();
  const got = await awaitMessage(ctx, session, match, timeoutMs, signal, replyTo);
  if (got === WITHDRAWN) {
    return {
      sessionId: session.sessionId,
      messages: [],
      withdrawn: true,
      elapsedMs: ctx.now() - started,
      queued: ctx.store.listQueued(session.sessionId).length,
    };
  }
  return {
    sessionId: session.sessionId,
    messages: got ? [shown(got)] : [],
    ...(got && !match(got) ? { interrupted: true } : {}),
    ...(got ? {} : { timedOut: true }),
    elapsedMs: ctx.now() - started,
    queued: ctx.store.listQueued(session.sessionId).length,
  };
}

/** outbox: what the caller sent, the latest first, with what became of
 * each and the ids of its replies; the body's beginning only. */
export function toolOutbox(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>) {
  if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
  const status = typeof args.status === 'string' ? args.status : undefined;
  if (status !== undefined && !['queued', 'delivered', 'withdrawn', 'failed'].includes(status))
    throw new Fail('invalid_params', 400, 'status: queued, delivered, withdrawn or failed');
  const to = typeof args.toSessionId === 'string' && args.toSessionId ? args.toSessionId : undefined;
  const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 20;
  const sent = ctx.store.listSent(session.sessionId, { ...(status ? { status: status as MessageStatus } : {}), peer: to, limit });
  const replies = ctx.store.repliesTo(sent.map((m) => m.id));
  return {
    sessionId: session.sessionId,
    messages: sent.map((m) => {
      const { body, ...rest } = shown(m);
      return {
        ...rest,
        preview: [...body].slice(0, 200).join(''),
        ...(m.status === 'queued' && ctx.delivery.isInFlight(m.id) ? { delivering: true } : {}),
        replies: replies.get(m.id) ?? [],
      };
    }),
  };
}

/** withdraw_message: takes back a message the caller sent that is still
 * queued (not delivered, nor on its way into its receiver's turn). */
export function toolWithdrawMessage(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>) {
  const messageId = typeof args.messageId === 'string' ? args.messageId : '';
  if (!validCollabId(messageId)) throw new Fail('invalid_params', 400, 'withdraw_message requires messageId');
  const m = ctx.store.getMessage(messageId);
  if (!m || m.fromSessionId !== session.sessionId) throw new Fail('message_not_found', 404, 'no such message of yours');
  withdraw(ctx, m);
  return { withdrawn: true, messageId: m.id, toSessionId: m.toSessionId };
}

/** Takes back message m while it is still queued (not delivered, nor on its
 * way into its receiver's turn), by its sender (withdraw_message) or the
 * user (the panel): not_withdrawable otherwise. Its sender's outbox then
 * says withdrawn. */
export function withdraw(ctx: ServiceContext, m: CollabMessage): CollabMessage {
  if (m.status !== 'queued' || ctx.delivery.isInFlight(m.id) || !ctx.store.settleMessage(m.id, 'withdrawn')) {
    throw new Fail('not_withdrawable', 409, `the message is ${ctx.delivery.isInFlight(m.id) ? 'being delivered' : m.status}`);
  }
  const now = ctx.store.getMessage(m.id) ?? m;
  tellMessage(ctx, now);
  ctx.waiters.withdrawn(m.fromSessionId, m.id);
  return now;
}

export { waitForReply, delivered, shown };
