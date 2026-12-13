// Agents starting, ending and handing off to agents (docs/features/47-agent-collab.md):
// start_agent, stop_agent, delete_agent, handoff. An agent's first task (a
// start_agent prompt, a handoff to an agent it starts) is a message as any
// other, given to the agent as its first prompt once its session is
// registered, so that its first calls act as it and it can reply to it.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import { failureOf, messagePrompt } from '../delivery.ts';
import { assertNoTransferableSecretsOrApprovals } from '../policy.ts';
import {
  FIRST_WAVE_AGENT_KINDS,
  isFirstWaveAgentKind,
  isMessagePriority,
  MAX_MESSAGE_BYTES,
  nodePrincipal,
  type CollabSession,
  validCollabId,
} from '../types.ts';
import { agentView } from './agents.ts';
import { send, tellMessage, waitForReply } from './messages.ts';
import { validCleanPosixPath, type ServiceContext } from './types.ts';

/** The most characters of an agent's nickname. */
export const MAX_NICKNAME = 64;

/** An agent's nickname from a tool's arguments: undefined for none; text
 * with control characters, or longer than MAX_NICKNAME, is refused. */
export function nicknameOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const s = typeof v === 'string' ? v.trim() : '';
  // eslint-disable-next-line no-control-regex
  if (!s || [...s].length > MAX_NICKNAME || /[\u0000-\u001f\u007f]/.test(s)) {
    throw new Fail('invalid_params', 400, `nickname: 1 to ${MAX_NICKNAME} characters, no control characters`);
  }
  return s;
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
  const nickname = nicknameOf(args.nickname);
  if (!validCleanPosixPath(cwd)) throw new Fail('invalid_path', 400, 'cwd must be a clean absolute POSIX path');
  if (prompt) {
    assertNoTransferableSecretsOrApprovals({ text: prompt });
    if (Buffer.byteLength(prompt, 'utf8') > MAX_MESSAGE_BYTES)
      throw new Fail('message_too_large', 413, `prompt exceeds ${MAX_MESSAGE_BYTES} bytes`);
  }

  ctx.store.verifyWorkspace({ nodeId, workspaceId });

  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: `start_agent:${nodeId}/${workspaceId}/${agentKind}`,
    objectKind: 'agent',
    action: 'start_agent',
    operation: 'chat',
    plugin: 'chat',
    requiredLevel: 'operate',
    changesFocus: focus,
    approvalId,
    detail: { agentKind, cwd, focus, ...(nickname ? { nickname } : {}) },
    signal,
  });

  const spawnedId = ctx.chats
    ? (await ctx.chats.startAgent({ nodeId, workspaceId, agentKind, cwd, ...(nickname ? { title: nickname } : {}), signal })).sessionId
    : `sess_${randomBytes(12).toString('hex')}`;

  // Child session inherits the caller's ownerUser (per-user flat trust pool)
  // and origin, and never inherits approvals or credentials.
  const created = ctx.store.registerSession({
    sessionId: spawnedId,
    // The spawned agent runs on nodeId: it calls through that node's own
    // connection, not as its spawner, yet acts for its spawner's origin and user.
    principal: nodePrincipal(nodeId),
    origin: ctx.store.sessionOrigin(session.sessionId) ?? '',
    ownerUser: session.ownerUser,
    nodeId,
    workspaceId,
    agentKind,
    cwd,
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
  ctx.emit({ kind: 'session_updated', session: agentView(ctx, created) }, nodeId, created.ownerUser);
  // Every agent started is shown in a tab of its workspace; focus (which
  // the user confirmed) also selects it.
  ctx.openings.add({
    action: 'open_agent',
    nodeId,
    workspaceId,
    sessionId: created.sessionId,
    agentKind,
    ownerUser: session.ownerUser,
    focus,
  });
  // The first task goes to the chat once its session is registered, so
  // that the agent's first calls act as it. The agent runs either way: a
  // task the chat refused is told, for the caller to send it again
  // (message_agent).
  const task =
    prompt && ctx.chats
      ? await giveFirstTask(ctx, {
          sender: session,
          receiver: created,
          subject: 'Task',
          body: prompt,
          chainId: created.chainId ?? `chain_${randomBytes(8).toString('hex')}`,
          awaitsReply: args.wait === true,
          signal,
        })
      : undefined;
  const out = {
    sessionId: created.sessionId,
    ...(nickname ? { nickname } : {}),
    agentKind: created.agentKind,
    canSteer: created.canSteer,
    nodeId: created.nodeId,
    workspaceId: created.workspaceId,
    workspaceKey: created.workspaceKey,
    ...(task ? { taskMessageId: task.messageId, chainId: task.chainId, firstTask: task.firstTask } : {}),
  };
  // With wait, the call waits for the agent's reply to its task.
  if (!task?.firstTask.delivered || args.wait !== true) return out;
  return { ...out, ...(await waitForReply(ctx, session, task.messageId, args.timeoutSec, signal)) };
}

/** What became of giving an agent its first task. */
export interface FirstTask {
  delivered: boolean;
  error?: string;
  message?: string;
}

/** Gives the agent receiver, just started, its first task as a message from
 * sender: its chat's first prompt. The message is delivered once the agent
 * took it, failed when the chat refused it (its sender may send it again);
 * the delivery queue leaves it alone meanwhile. */
export async function giveFirstTask(
  ctx: ServiceContext,
  o: {
    sender: CollabSession;
    receiver: CollabSession;
    subject: string;
    body: string;
    chainId: string;
    awaitsReply: boolean;
    deliveryId?: string;
    signal: AbortSignal;
  },
): Promise<{ messageId: string; chainId: string; firstTask: FirstTask }> {
  const sent = ctx.store.sendMessage({
    deliveryId: o.deliveryId,
    chainId: o.chainId,
    fromSessionId: o.sender.sessionId,
    fromWorkspaceKey: o.sender.workspaceKey,
    toSessionId: o.receiver.sessionId,
    toWorkspaceKey: o.receiver.workspaceKey,
    subject: o.subject,
    body: o.body,
    awaitsReply: o.awaitsReply,
  });
  const m = sent.message;
  tellMessage(ctx, m);
  const settle = (status: 'delivered' | 'failed', error?: string) => {
    if (ctx.store.settleMessage(m.id, status, status === 'delivered' ? { via: 'first_task' } : { error }))
      tellMessage(ctx, ctx.store.getMessage(m.id) ?? m);
  };
  const release = ctx.delivery.claim(m.id);
  let firstTask: FirstTask;
  try {
    await ctx.chats!.promptAgent({
      nodeId: o.receiver.nodeId,
      sessionId: o.receiver.sessionId,
      clientId: `collab-task-${o.receiver.sessionId}`,
      text: messagePrompt(m, agentView(ctx, o.sender).nickname),
      until: 'taken',
      onTaken: () => settle('delivered'),
      signal: o.signal,
    });
    settle('delivered');
    firstTask = { delivered: true };
  } catch (e) {
    const f = failureOf(e);
    settle('failed', f.error);
    firstTask = { delivered: false, error: f.error, message: f.message };
  } finally {
    release();
  }
  return { messageId: m.id, chainId: m.chainId, firstTask };
}

/** The session an agent may stop or delete (stop_agent, delete_agent),
 * once the policy allows it: without the user's confirmation only an agent
 * another agent started in the caller's workspace (endingAgent); never the
 * caller itself, whose answer would not come back. */
async function agentToEnd(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  action: 'stop_agent' | 'delete_agent',
  approvalId: string | undefined,
  signal: AbortSignal,
): Promise<CollabSession> {
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId : '';
  if (!validCollabId(sessionId)) throw new Fail('invalid_params', 400, `${action} requires sessionId`);
  if (sessionId === session.sessionId)
    throw new Fail('cannot_end_self', 400, 'an agent cannot stop or delete itself; end the turn instead');
  const target = ctx.store.getSession(sessionId);
  if (!target) throw new Fail('recipient_not_found', 404, 'agent session not found');
  if (target.ownerUser !== session.ownerUser) throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
  if (target.status === 'closed') throw new Fail('recipient_not_found', 404, 'agent session not found');
  await ctx.enforcePolicy({
    session,
    targetNodeId: target.nodeId,
    targetWorkspaceId: target.workspaceId,
    objectId: sessionId,
    objectKind: 'agent',
    action,
    operation: 'chat',
    plugin: 'chat',
    requiredLevel: 'operate',
    targetObject: ctx.store.getObject(sessionId),
    targetSession: target,
    endingAgent: true,
    approvalId,
    detail: { sessionId, agentKind: target.agentKind },
    signal,
  });
  if (!ctx.chats) throw new Fail('chat_unavailable', 503, 'chat bridge unavailable');
  return target;
}

/** Stops an agent (stop_agent): its chat's agent process ends and the chat
 * stays, closed, in its tab with its log; a message or a prompt resumes it
 * (a chat the user stopped, only the user). What was being delivered to it
 * is cancelled (it stays queued). */
export async function toolStopAgent(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const target = await agentToEnd(ctx, session, args, 'stop_agent', approvalId, signal);
  ctx.delivery.cancelSession(target.sessionId);
  // An agent stopped it: a message resumes it (one the user stopped waits
  // for the user). Its states meanwhile are those of the turn it ends.
  ctx.stopping.add(target.sessionId);
  try {
    await ctx.chats!.stopAgent({ nodeId: target.nodeId, sessionId: target.sessionId, signal });
    ctx.store.setAgentStopped(target.sessionId, true);
  } finally {
    ctx.stopping.delete(target.sessionId);
  }
  return { stopped: true, sessionId: target.sessionId, nodeId: target.nodeId, state: 'closed' };
}

/** Deletes an agent (delete_agent): its chat and log are forgotten, its
 * agent process ended first (its own session files stay), and its agent
 * session ends: its tab shows the chat gone. */
export async function toolDeleteAgent(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const target = await agentToEnd(ctx, session, args, 'delete_agent', approvalId, signal);
  await ctx.chats!.deleteAgent({ nodeId: target.nodeId, sessionId: target.sessionId, signal });
  ctx.endSession(target.sessionId);
  return { deleted: true, sessionId: target.sessionId, nodeId: target.nodeId };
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

  const rawTargetSessionId = typeof args.targetSessionId === 'string' ? args.targetSessionId : '';
  // A target the handoff starts takes the handoff as its first task.
  const startsTarget = !rawTargetSessionId;
  let targetSessionId = rawTargetSessionId;
  let redirectedFrom: string | undefined;
  if (!startsTarget) {
    const resolved = ctx.resolveActiveSessionId(rawTargetSessionId);
    targetSessionId = resolved.targetId;
    redirectedFrom = resolved.redirectedFrom;
  } else {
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
        nickname: args.nickname,
      },
      approvalId,
      signal,
    )) as { sessionId: string };
    targetSessionId = started.sessionId;
  }

  if (targetSessionId === session.sessionId) {
    throw new Fail('invalid_params', 400, 'an agent cannot hand off to itself');
  }
  const receiver = ctx.store.getSession(targetSessionId);
  if (!receiver) {
    throw new Fail('recipient_not_found', 404, 'handoff target session not found');
  }
  if (receiver.ownerUser !== session.ownerUser) {
    throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
  }
  if (receiver.status === 'closed') {
    throw new Fail('recipient_not_found', 404, 'handoff target session not found');
  }

  // A target this handoff started was allowed with its start (the same
  // operation in the same workspace): do not check again.
  if (!startsTarget)
    await ctx.enforcePolicy({
      session,
      targetNodeId: receiver.nodeId,
      targetWorkspaceId: receiver.workspaceId,
      objectId: receiver.sessionId,
      objectKind: 'agent',
      action: 'handoff',
      operation: 'chat',
      plugin: 'chat',
      requiredLevel: 'operate',
      targetSession: receiver,
      detail: { fromSessionId: session.sessionId, toSessionId: receiver.sessionId },
      signal,
    });

  const deliveryId = typeof args.deliveryId === 'string' && args.deliveryId ? args.deliveryId : undefined;
  const chainId = session.chainId ?? `chain_${randomBytes(8).toString('hex')}`;
  const subject = typeof args.subject === 'string' ? args.subject : 'Handoff';
  const common = {
    handoffMessageId: '',
    targetSessionId: receiver.sessionId,
    deliveredToSessionId: receiver.sessionId,
    ...(redirectedFrom ? { redirectedFrom } : {}),
    approvalsTransferred: false,
    credentialsTransferred: false,
  };

  if (startsTarget) {
    // The target it started takes it as its first task.
    const task = await giveFirstTask(ctx, {
      sender: session,
      receiver,
      subject,
      body: summary,
      chainId,
      awaitsReply: false,
      deliveryId,
      signal,
    });
    const sup = ctx.supersedeSession({ fromSessionId: session.sessionId, toSessionId: receiver.sessionId, reason: 'handoff' });
    if (ctx.chats?.handoffAgent) {
      // Detach from caller's MCP stream signal and do not await: stopping the
      // caller's own agent process tears down its collab-mcp child and stream.
      void Promise.resolve(
        ctx.chats.handoffAgent({
          nodeId: receiver.nodeId,
          fromNodeId: session.nodeId,
          fromSessionId: session.sessionId,
          toSessionId: receiver.sessionId,
          summary,
        }),
      ).catch(() => {});
    }
    return {
      ...common,
      handoffMessageId: task.messageId,
      chainId: task.chainId,
      deliveryId: deliveryId ?? task.messageId,
      deduplicated: false,
      delivery: 'first_task',
      firstTask: task.firstTask,
      superseded: true,
      redirectedMessages: sup.redirectedMessages,
      reparentedChildren: sup.reparentedChildren,
    };
  }
  const sent = send(ctx, {
    sender: session,
    receiver,
    redirectedFrom,
    subject,
    body: summary,
    priority: priorityOf(args.priority),
    awaitsReply: false,
    chainId,
    deliveryId,
  });
  const sup = ctx.supersedeSession({ fromSessionId: session.sessionId, toSessionId: receiver.sessionId, reason: 'handoff' });
  if (!sent.deduplicated && ctx.chats?.handoffAgent) {
    // Detach from caller's MCP stream signal and do not await: stopping the
    // caller's own agent process tears down its collab-mcp child and stream.
    void Promise.resolve(
      ctx.chats.handoffAgent({
        nodeId: receiver.nodeId,
        fromNodeId: session.nodeId,
        fromSessionId: session.sessionId,
        toSessionId: receiver.sessionId,
        summary,
      }),
    ).catch(() => {});
  }
  return {
    ...common,
    handoffMessageId: sent.message.id,
    chainId: sent.message.chainId,
    deliveryId: deliveryId ?? sent.message.id,
    deduplicated: sent.deduplicated,
    delivery: sent.delivery,
    superseded: true,
    redirectedMessages: sup.redirectedMessages,
    reparentedChildren: sup.reparentedChildren,
  };
}

function priorityOf(v: unknown) {
  if (v === undefined || v === null || v === '') return 'normal' as const;
  if (!isMessagePriority(v)) throw new Fail('invalid_params', 400, 'priority: normal, priority or urgent');
  return v;
}
