// Agent-to-agent collaboration tools & reply waiter tracking:
// message_agent, inbox, reply, wait_for_reply, start_agent, handoff.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import { assertNoTransferableSecretsOrApprovals, defaultPermissions, intersectPermissions } from '../policy.ts';
import {
  FIRST_WAVE_AGENT_KINDS,
  isFirstWaveAgentKind,
  MAX_MESSAGE_BYTES,
  nodePrincipal,
  type CollabSession,
  type MailboxMessage,
  validCollabId,
  workspaceKey,
} from '../types.ts';
import { wakePrompt, type WakeOutcome } from '../wake.ts';
import { clampWaitMs, validCleanPosixPath, type ServiceContext } from './types.ts';

/** Waiters blocked in wait_for_reply keyed by target sessionId. */
export class MessageWaiterRegistry {
  private readonly waiters = new Map<string, Set<(msg: MailboxMessage) => void>>();

  notify(msg: MailboxMessage): void {
    const list = this.waiters.get(msg.toSessionId);
    if (!list) return;
    for (const fn of [...list]) fn(msg);
  }

  wait(
    ctx: ServiceContext,
    session: CollabSession,
    opts: { messageId?: string; chainId?: string; timeoutMs: number; started: number },
    signal: AbortSignal,
  ): Promise<{ received: true; message: MailboxMessage; elapsedMs: number } | { received: false; elapsedMs: number }> {
    return new Promise((resolve, reject) => {
      let set = this.waiters.get(session.sessionId);
      if (!set) {
        set = new Set();
        this.waiters.set(session.sessionId, set);
      }

      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const cur = this.waiters.get(session.sessionId);
        if (cur) {
          cur.delete(onMsg);
          if (cur.size === 0) this.waiters.delete(session.sessionId);
        }
      };

      const onMsg = (msg: MailboxMessage) => {
        if (opts.messageId && msg.replyTo !== opts.messageId) return;
        if (!opts.messageId && opts.chainId && msg.chainId !== opts.chainId) return;
        cleanup();
        resolve({ received: true, message: msg, elapsedMs: ctx.now() - opts.started });
      };

      const onAbort = () => {
        cleanup();
        reject(new Fail('collab_mcp_disabled', 403, 'wait_for_reply cancelled'));
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({ received: false, elapsedMs: ctx.now() - opts.started });
      }, opts.timeoutMs);
      timer.unref?.();

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      set.add(onMsg);
    });
  }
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
  if (!toSessionId || !body) throw new Fail('invalid_params', 400, 'message_agent requires toSessionId and body');

  // Approvals & credentials NEVER transfer with messages (§9.2).
  assertNoTransferableSecretsOrApprovals({
    text: `${subject}\n${body}`,
    metadata: typeof args.metadata === 'object' && args.metadata !== null ? (args.metadata as Record<string, unknown>) : undefined,
  });
  if ('approvals' in args || 'credentials' in args || 'env' in args || 'secrets' in args) {
    throw new Fail('non_transferable_data', 400, 'approvals and credentials cannot transfer with messages');
  }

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
    approvalId,
    detail: { toSessionId: receiver.sessionId, subject },
    signal,
  });

  const chainId =
    (typeof args.chainId === 'string' && validCollabId(args.chainId) ? args.chainId : undefined) ??
    session.chainId ??
    `chain_${randomBytes(8).toString('hex')}`;

  // Chain permission is at most the intersection of sender and receiver permissions (§9.2).
  const effectivePermissions = intersectPermissions(session.effectivePermissions, receiver.effectivePermissions);

  const sent = ctx.store.sendMessage({
    deliveryId,
    chainId,
    replyTo,
    fromSessionId: session.sessionId,
    fromWorkspaceKey: session.workspaceKey,
    toSessionId: receiver.sessionId,
    toWorkspaceKey: receiver.workspaceKey,
    subject,
    body,
    effectivePermissions,
  });

  const effectiveDeliveryId = deliveryId ?? sent.message.id;
  let wakeOutcome: WakeOutcome;
  if (sent.deduplicated) {
    wakeOutcome = { woken: false, status: 'deduplicated' };
  } else {
    ctx.notifyMessageWaiters(sent.message);
    ctx.emit({ kind: 'mailbox_message', message: sent.message }, receiver.nodeId);
    wakeOutcome = ctx.wake.considerWake({
      sender: session,
      receiver,
      message: sent.message,
      deliveryId: effectiveDeliveryId,
    });
  }

  return {
    messageId: sent.message.id,
    chainId: sent.message.chainId,
    deliveryId: effectiveDeliveryId,
    deduplicated: sent.deduplicated,
    effectivePermissions,
    wake: wakeOutcome,
  };
}

export function toolInbox(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>) {
  if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
  const unreadOnly = args.unreadOnly === true;
  const markRead = args.markRead !== false;
  const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : 50;
  const messages = ctx.store.listInbox(session.sessionId, { unreadOnly, markRead, limit });
  return {
    sessionId: session.sessionId,
    totalInMailbox: ctx.store.countInbox(session.sessionId),
    messages,
  };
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
      subject: original.subject ? `Re: ${original.subject}` : '',
      replyTo: original.id,
      chainId: original.chainId,
      ...(typeof args.deliveryId === 'string' ? { deliveryId: args.deliveryId } : {}),
    },
    approvalId,
    signal,
  );
}

export async function toolWaitForReply(
  ctx: ServiceContext,
  waiters: MessageWaiterRegistry,
  session: CollabSession,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
  const messageId = typeof args.messageId === 'string' && args.messageId ? args.messageId : undefined;
  const chainId = typeof args.chainId === 'string' && args.chainId ? args.chainId : undefined;
  const timeoutMs = clampWaitMs(typeof args.timeoutSec === 'number' ? args.timeoutSec : undefined, ctx.defaultWaitSeconds());
  const started = ctx.now();

  if (messageId) {
    const existing = ctx.store.findReply(messageId, session.sessionId);
    if (existing) {
      return { received: true, message: existing, elapsedMs: 0 };
    }
  }

  return waiters.wait(ctx, session, { messageId, chainId, timeoutMs, started }, signal);
}

export async function toolStartAgent(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const agentKind = typeof args.agentKind === 'string' ? args.agentKind : '';
  if (!isFirstWaveAgentKind(agentKind)) {
    throw new Fail('unsupported_agent_kind', 400, `agentKind must be one of: ${FIRST_WAVE_AGENT_KINDS.join(', ')}`);
  }
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : session.cwd;
  const prompt = typeof args.prompt === 'string' ? args.prompt : undefined;
  const focus = args.focus === true;
  if (!validCleanPosixPath(cwd)) throw new Fail('invalid_path', 400, 'cwd must be a clean absolute POSIX path');
  if (prompt) assertNoTransferableSecretsOrApprovals({ text: prompt });

  const targetRef = ctx.store.verifyWorkspace({ nodeId, workspaceId });
  const targetWsKey = workspaceKey(targetRef);

  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: `start_agent:${nodeId}/${workspaceId}/${agentKind}`,
    objectKind: 'agent',
    action: 'start_agent',
    capability: 'manageAgents',
    changesFocus: focus,
    approvalId,
    detail: { agentKind, cwd, focus },
    signal,
  });

  const spawnedId = ctx.chats
    ? (await ctx.chats.startAgent({ nodeId, workspaceId, agentKind, cwd, signal })).sessionId
    : `sess_${randomBytes(12).toString('hex')}`;

  // Spawned session gets target workspace defaults intersected with caller's
  // effective permissions so a lower-privilege agent can never spawn a
  // higher-privilege one, and never inherits caller's approvals or credentials.
  const targetWs = ctx.getWorkspace(nodeId, workspaceId);
  const childBase = defaultPermissions(targetWsKey, 'standard', targetWs.crossWorkspaceMode);
  const intersected = intersectPermissions(session.effectivePermissions, {
    ...childBase,
    allowedWorkspaces: [targetWsKey],
  });
  const childEffective = {
    ...intersected,
    allowedWorkspaces: intersected.allowedWorkspaces.length ? intersected.allowedWorkspaces : [targetWsKey],
  };

  const created = ctx.store.registerSession({
    sessionId: spawnedId,
    // The spawned agent runs on nodeId: it calls through that node's own
    // connection, not as its spawner, yet acts for its spawner's origin.
    principal: nodePrincipal(nodeId),
    origin: ctx.store.sessionOrigin(session.sessionId) ?? '',
    nodeId,
    workspaceId,
    agentKind,
    cwd,
    permissions: childBase,
    effectivePermissions: childEffective,
    wakeEnabled: false,
    chainId: session.chainId ?? `chain_${randomBytes(8).toString('hex')}`,
    chainDepth: session.chainDepth + 1,
  });
  ctx.store.bindObject({
    objectId: created.sessionId,
    objectKind: 'agent',
    nodeId,
    workspaceId,
    owner: 'agent',
    createdBySession: session.sessionId,
    metadata: { agentKind, cwd },
  });
  ctx.emit({ kind: 'session_updated', session: created }, nodeId);
  if (focus) {
    ctx.emit({ kind: 'ui_action', action: 'focus_agent', nodeId, workspaceId, sessionId: created.sessionId }, nodeId);
  }
  // The first task goes to the chat once its session is registered, so
  // that the agent's first calls act as it. The agent runs either way: a
  // task the chat refused is told, for the caller to send it again
  // (message_agent).
  let firstTask: { delivered: boolean; error?: string; message?: string } | undefined;
  if (prompt && ctx.chats) {
    try {
      await ctx.chats.promptAgent({
        nodeId,
        sessionId: created.sessionId,
        clientId: `collab-task-${created.sessionId}`,
        text: taskPrompt(session.sessionId, created.chainId ?? '', prompt),
        signal,
      });
      firstTask = { delivered: true };
    } catch (e) {
      firstTask = { delivered: false, ...failureOf(e) };
    }
  }
  return {
    sessionId: created.sessionId,
    agentKind: created.agentKind,
    nodeId: created.nodeId,
    workspaceId: created.workspaceId,
    workspaceKey: created.workspaceKey,
    effectivePermissions: created.effectivePermissions,
    ...(firstTask ? { firstTask } : {}),
  };
}

/** The first task start_agent gives the agent it started, with who gave it
 * in which chain, so that the agent can reply. */
export function taskPrompt(fromSessionId: string, chainId: string, prompt: string): string {
  return `[collab task from ${fromSessionId}${chainId ? ` (chain ${chainId})` : ''}]\n${prompt}`;
}

/** The code and text of a failure of the chat feature (a ChatProtoError's
 * error) or another. */
function failureOf(e: unknown): { error: string; message: string } {
  if (e instanceof Fail) return { error: e.code, message: e.message };
  const inner = typeof e === 'object' && e !== null && 'error' in e ? (e as { error: unknown }).error : undefined;
  if (typeof inner === 'object' && inner !== null && typeof (inner as { code?: unknown }).code === 'string') {
    const ce = inner as { code: string; message?: unknown };
    return { error: ce.code, message: typeof ce.message === 'string' ? ce.message : '' };
  }
  return { error: 'failed', message: e instanceof Error ? e.message : String(e) };
}

export async function toolHandoff(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const summary = typeof args.summary === 'string' ? args.summary : '';
  if (!summary) throw new Fail('invalid_params', 400, 'handoff requires summary');
  if (Buffer.byteLength(summary, 'utf8') > MAX_MESSAGE_BYTES) {
    throw new Fail('message_too_large', 413, `handoff summary exceeds ${MAX_MESSAGE_BYTES} bytes`);
  }
  // Approvals & credentials NEVER transfer with handoffs (§9.2).
  if ('approvals' in args || 'credentials' in args || 'env' in args || 'secrets' in args || 'approvalToken' in args) {
    throw new Fail('non_transferable_data', 400, 'approvals and credentials cannot transfer during handoff');
  }
  assertNoTransferableSecretsOrApprovals({
    text: summary,
    metadata: typeof args.context === 'object' && args.context !== null ? (args.context as Record<string, unknown>) : undefined,
  });

  let targetSessionId = typeof args.targetSessionId === 'string' ? args.targetSessionId : '';
  // A target the handoff starts takes the handoff as its first task: its
  // session's wake is off.
  const startsTarget = !targetSessionId;
  if (!targetSessionId) {
    if (typeof args.targetAgentKind !== 'string' || !args.targetAgentKind) {
      throw new Fail('invalid_params', 400, 'handoff requires targetSessionId or targetAgentKind');
    }
    const started = (await toolStartAgent(
      ctx,
      session,
      {
        agentKind: args.targetAgentKind,
        nodeId: args.nodeId,
        workspaceId: args.workspaceId,
        cwd: args.cwd,
        focus: args.focus,
      },
      approvalId,
      signal,
    )) as { sessionId: string };
    targetSessionId = started.sessionId;
  }

  const receiver = ctx.store.getSession(targetSessionId);
  if (!receiver || receiver.status === 'closed') {
    throw new Fail('recipient_not_found', 404, 'handoff target session not found');
  }

  await ctx.enforcePolicy({
    session,
    targetNodeId: receiver.nodeId,
    targetWorkspaceId: receiver.workspaceId,
    objectId: receiver.sessionId,
    objectKind: 'agent',
    action: 'handoff',
    capability: 'manageAgents',
    approvalId: args.targetSessionId ? approvalId : undefined,
    detail: { fromSessionId: session.sessionId, toSessionId: receiver.sessionId },
    signal,
  });

  const deliveryId = typeof args.deliveryId === 'string' && args.deliveryId ? args.deliveryId : undefined;
  const chainId = session.chainId ?? `chain_${randomBytes(8).toString('hex')}`;
  const effectivePermissions = intersectPermissions(session.effectivePermissions, receiver.effectivePermissions);
  const sent = ctx.store.sendMessage({
    deliveryId,
    chainId,
    fromSessionId: session.sessionId,
    fromWorkspaceKey: session.workspaceKey,
    toSessionId: receiver.sessionId,
    toWorkspaceKey: receiver.workspaceKey,
    subject: typeof args.subject === 'string' ? args.subject : 'Handoff',
    body: summary,
    effectivePermissions,
  });

  const effectiveDeliveryId = deliveryId ?? sent.message.id;
  let wake: WakeOutcome;
  let firstTask: { delivered: boolean; error?: string; message?: string } | undefined;
  if (sent.deduplicated) {
    wake = { woken: false, status: 'deduplicated' };
  } else {
    if (ctx.chats?.handoffAgent) {
      await ctx.chats.handoffAgent({
        nodeId: receiver.nodeId,
        fromSessionId: session.sessionId,
        toSessionId: receiver.sessionId,
        summary,
        signal,
      });
    }
    ctx.notifyMessageWaiters(sent.message);
    ctx.emit({ kind: 'mailbox_message', message: sent.message }, receiver.nodeId);
    wake = ctx.wake.considerWake({
      sender: session,
      receiver,
      message: sent.message,
      deliveryId: effectiveDeliveryId,
    });
    if (startsTarget && ctx.chats) {
      try {
        await ctx.chats.promptAgent({
          nodeId: receiver.nodeId,
          sessionId: receiver.sessionId,
          clientId: `collab-task-${receiver.sessionId}`,
          text: wakePrompt(sent.message),
          signal,
        });
        firstTask = { delivered: true };
      } catch (e) {
        firstTask = { delivered: false, ...failureOf(e) };
      }
    }
  }

  return {
    handoffMessageId: sent.message.id,
    targetSessionId: receiver.sessionId,
    chainId: sent.message.chainId,
    deliveryId: effectiveDeliveryId,
    deduplicated: sent.deduplicated,
    effectivePermissions,
    approvalsTransferred: false,
    credentialsTransferred: false,
    wake,
    ...(firstTask ? { firstTask } : {}),
  };
}
