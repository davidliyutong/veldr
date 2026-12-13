// Identity/discovery, file/preview UI actions, and user communication MCP tools:
// whoami, guide, list_node, read_node, list_agent, open_file, open_preview, notify_user, ask_user.
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { OWNER_USER } from '#kernel/access/types.ts';
import { Fail } from '#kernel/fail.ts';
import { NAME, SLUG } from '#shared/lib/brand.ts';
import {
  DEFAULT_REPLY_WAIT_SECONDS,
  DEFAULT_WAIT_SECONDS,
  FIRST_WAVE_AGENT_KINDS,
  MAX_DELIVERIES_PER_HOUR,
  MAX_MESSAGE_BYTES,
  MAX_MESSAGES_PER_AGENT,
  MAX_NOTIFY_BYTES,
  MAX_QUESTION_BYTES,
  MAX_REPLY_WAIT_SECONDS,
  MAX_RETAINED_CONFIG_VERSIONS,
  MAX_WAIT_SECONDS,
  type CollabSession,
  validCollabId,
} from '../types.ts';
import { agentView, ENDED_STATES } from './agents.ts';
import { validCleanPosixPath, type ServiceContext } from './types.ts';

export function toolWhoami(ctx: ServiceContext, session: CollabSession) {
  const ws = ctx.getWorkspace(session.nodeId, session.workspaceId);
  return {
    hubId: session.hubId,
    nodeId: session.nodeId,
    workspaceId: session.workspaceId,
    workspaceKey: session.workspaceKey,
    sessionId: session.sessionId,
    ownerUser: session.ownerUser,
    agentKind: session.agentKind,
    canSteer: session.canSteer,
    cwd: session.cwd,
    wakeEnabled: session.wakeEnabled,
    chainId: session.chainId ?? null,
    chainDepth: session.chainDepth,
    ...(session.supersedes ? { supersedes: session.supersedes } : {}),
    mcpEnabled: ws.mcpEnabled,
    managedConfigEnabled: ws.managedConfigEnabled,
  };
}

export function toolGuide(session: CollabSession) {
  return {
    product: NAME,
    server: `${SLUG}-collab`,
    workspaceKey: session.workspaceKey,
    ownerUser: session.ownerUser,
    supportedAgents: FIRST_WAVE_AGENT_KINDS,
    rules: {
      trustPool:
        'Workspaces owned by the same user with Collaboration MCP enabled form a flat trust pool: agents can freely discover peers (list_agent, list_terminal), exchange messages (message_agent, reply), start child agents (start_agent), and hand off (handoff) across workspaces without inter-agent approval popups. Workspaces of other users are unreachable (workspace_unreachable), workspaces with MCP off return workspace_disabled, and every tool call enforces the session owner’s machine authorization.',
      sensitiveActions:
        'User confirmation is still required for: browser_act (every action), closing a user-owned terminal, operating a protected terminal, stopping or deleting a user-started agent, and changing UI focus (focus: true). Approvals and credentials never transfer through messages or handoffs.',
      messages:
        "Messages go into the receiver's work by priority (no inbox to read): normal (default) waits until idle and NEVER interrupts a working agent; priority is a mid-turn nudge ONLY for receivers with canSteer: true (Claude, Codex) and falls back to normal (waits for idle) on ACP agents (agy, kimi, grok); urgent interrupts immediately and is REQUIRED whenever you want to interrupt, stop, redirect, or urgently wake a working or waiting agent (cancels only its in-flight turn while preserving full conversation history and other queued messages). If message_agent reports effectiveDelivery: 'queued_until_idle' while the target is working/waiting, call withdraw_message and resend with priority: 'urgent' to interrupt immediately. Choose wait: true to wait for the reply, or continue and use check_messages / outbox. Reply with reply(messageId).",
      supersession:
        'When an agent is explicitly handed over (Switch & Handover or handoff), replies and messages addressed to the superseded session transparently route to the takeover session.',
      approvalBinding: 'Every sensitive-action confirmation binds strictly to (agentSession, objectId, action) and is single-use.',
      screenReads: 'Background terminal screen reads always use lines: 0 to avoid scrolling alternate-screen programs.',
      tabs: "Every agent start_agent or handoff starts, every terminal run_in_pane runs and every file, preview and page open_file, open_preview and open_browser open opens in a tab of its workspace for the user to see, behind the tab shown; focus: true also selects it. Give each agent you start a nickname: it is its tab's title.",
      ending:
        "stop_agent ends an agent's process and keeps its chat (a message resumes it; one the user stopped stays stopped until the user resumes it, and messages to it wait: stopped_by_user); delete_agent forgets its chat. Without confirmation only an agent started by another agent in your user pool; never yourself. list_agent tells each agent's live state and canSteer capability, leaving ended ones out unless includeEnded.",
    },
    limits: {
      maxMessageBytes: MAX_MESSAGE_BYTES,
      maxMessagesPerAgent: MAX_MESSAGES_PER_AGENT,
      messageRetentionDays: 7,
      defaultWaitSeconds: DEFAULT_WAIT_SECONDS,
      maxWaitSeconds: MAX_WAIT_SECONDS,
      defaultReplyWaitSeconds: DEFAULT_REPLY_WAIT_SECONDS,
      maxReplyWaitSeconds: MAX_REPLY_WAIT_SECONDS,
      maxDeliveriesPerHour: MAX_DELIVERIES_PER_HOUR,
      retainedConfigVersions: MAX_RETAINED_CONFIG_VERSIONS,
    },
  };
}

export function toolListNode(ctx: ServiceContext, session: CollabSession) {
  const nodes = ctx.listNodes().filter((n) => ctx.authorizeNode(session, n.id, 'hub', undefined, 'view'));
  return { hubId: ctx.hubId(), nodes };
}

export function toolReadNode(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>) {
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  if (!validCollabId(nodeId)) throw new Fail('invalid_node', 400, 'invalid nodeId');
  if (!ctx.authorizeNode(session, nodeId, 'hub', undefined, 'view')) {
    throw new Fail('forbidden', 403, `user '${session.ownerUser}' lacks access to node ${nodeId}`);
  }
  const node = ctx.listNodes().find((n) => n.id === nodeId);
  const workspaces = ctx.store.listWorkspaces().filter((w) => {
    if (w.nodeId !== nodeId) return false;
    if (w.ownerUser) return w.ownerUser === session.ownerUser;
    const owners = ctx.store.sessionOwnersInWorkspace(w.nodeId, w.workspaceId);
    if (owners.size > 0) return owners.has(session.ownerUser);
    return session.ownerUser === OWNER_USER || (w.nodeId === session.nodeId && w.workspaceId === session.workspaceId);
  });
  const sessions = ctx.store.listSessions({ nodeId }).filter((s) => s.ownerUser === session.ownerUser);
  const activation = ctx.store.listNodeActivations().find((a) => a.nodeId === nodeId) ?? null;
  return {
    hubId: ctx.hubId(),
    nodeId,
    node: node ?? { id: nodeId, label: nodeId, status: 'unknown', local: false },
    workspaces,
    activeAgentCount: sessions.length,
    configActivation: activation,
  };
}

export async function toolListAgent(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>, signal: AbortSignal) {
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: `agents:${nodeId}/${workspaceId}`,
    objectKind: 'agent',
    action: 'list_agent',
    operation: 'chat',
    plugin: 'chat',
    requiredLevel: 'view',
    signal,
  });
  const includeEnded = args.includeEnded === true;
  const sessions = ctx.store
    .listSessions({ nodeId, workspaceId, includeClosed: includeEnded })
    .filter((s) => s.ownerUser === session.ownerUser)
    .map((s) => agentView(ctx, s))
    .filter((a) => includeEnded || !ENDED_STATES.has(a.state))
    .map((a) => ({
      sessionId: a.sessionId,
      ...(a.nickname ? { nickname: a.nickname } : {}),
      agentKind: a.agentKind,
      canSteer: a.canSteer,
      nodeId: a.nodeId,
      workspaceId: a.workspaceId,
      workspaceKey: a.workspaceKey,
      cwd: a.cwd,
      state: a.state,
      running: a.running,
      ...(a.startedBy ? { startedBy: a.startedBy } : {}),
      ...(a.supersededBy ? { supersededBy: a.supersededBy } : {}),
      ...(a.supersedes ? { supersedes: a.supersedes } : {}),
      wakeEnabled: a.wakeEnabled,
    }));
  return { hubId: ctx.hubId(), agents: sessions };
}

export async function toolOpenFile(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const filePath = typeof args.path === 'string' ? args.path : '';
  if (!validCleanPosixPath(filePath)) throw new Fail('invalid_path', 400, 'path must be a clean absolute POSIX path');
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  const focus = args.focus === true;
  const line = typeof args.line === 'number' && Number.isInteger(args.line) && args.line > 0 ? args.line : undefined;
  const normalizedPath = posix.normalize(filePath);
  const objectId = `file:${nodeId}:${normalizedPath}`;

  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId,
    objectKind: 'file',
    action: 'open_file',
    operation: 'files',
    plugin: 'files',
    requiredLevel: 'operate',
    changesFocus: focus,
    approvalId,
    detail: { path: normalizedPath, line, focus },
    signal,
  });

  ctx.store.bindObject({
    objectId,
    objectKind: 'file',
    nodeId,
    workspaceId,
    owner: 'agent',
    createdBySession: session.sessionId,
    metadata: { path: normalizedPath, ...(line ? { line } : {}) },
  });
  ctx.openings.add({
    action: 'open_file',
    nodeId,
    workspaceId,
    path: normalizedPath,
    ...(line ? { line } : {}),
    ownerUser: session.ownerUser,
    focus,
  });
  return { ok: true, objectId, nodeId, workspaceId, path: normalizedPath, ...(line ? { line } : {}), focus };
}

export async function toolOpenPreview(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  const filePath = typeof args.path === 'string' ? args.path : '';
  if (!validCleanPosixPath(filePath)) throw new Fail('invalid_path', 400, 'path must be a clean absolute POSIX path');
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  const focus = args.focus === true;
  const normalizedPath = posix.normalize(filePath);
  const objectId = `preview:${nodeId}:${normalizedPath}`;

  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId,
    objectKind: 'pane',
    action: 'open_preview',
    operation: 'files',
    plugin: 'files',
    requiredLevel: 'operate',
    changesFocus: focus,
    approvalId,
    detail: { path: normalizedPath, focus },
    signal,
  });

  ctx.store.bindObject({
    objectId,
    objectKind: 'pane',
    nodeId,
    workspaceId,
    owner: 'agent',
    createdBySession: session.sessionId,
    metadata: { path: normalizedPath, kind: 'preview' },
  });
  ctx.openings.add({ action: 'open_preview', nodeId, workspaceId, path: normalizedPath, ownerUser: session.ownerUser, focus });
  return { ok: true, objectId, nodeId, workspaceId, path: normalizedPath, focus };
}

export function toolNotifyUser(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>) {
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  const body = typeof args.body === 'string' ? args.body : '';
  const level = args.level === 'warn' || args.level === 'error' ? args.level : 'info';
  if (!title && !body) throw new Fail('invalid_params', 400, 'notify_user requires title or body');
  if (Buffer.byteLength(title + body, 'utf8') > MAX_NOTIFY_BYTES) {
    throw new Fail('notification_too_large', 413, `notification exceeds ${MAX_NOTIFY_BYTES} bytes`);
  }
  const id = `notif_${randomBytes(8).toString('hex')}`;
  const notification = {
    id,
    sessionId: session.sessionId,
    nodeId: session.nodeId,
    workspaceId: session.workspaceId,
    workspaceKey: session.workspaceKey,
    title: title.slice(0, 200),
    body,
    level,
    createdAt: ctx.now(),
  };
  ctx.emit({ kind: 'notify', notification }, session.nodeId, session.ownerUser);
  return { ok: true, id };
}

export async function toolAskUser(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>, signal: AbortSignal) {
  const question = typeof args.question === 'string' ? args.question.trim() : '';
  if (!question) throw new Fail('invalid_params', 400, 'ask_user requires question');
  if (Buffer.byteLength(question, 'utf8') > MAX_QUESTION_BYTES) {
    throw new Fail('question_too_large', 413, `question exceeds ${MAX_QUESTION_BYTES} bytes`);
  }
  const options = Array.isArray(args.options)
    ? args.options.filter((o): o is string => typeof o === 'string' && o.trim() !== '').slice(0, 16)
    : undefined;
  const timeoutMs =
    typeof args.timeoutSec === 'number' && Number.isFinite(args.timeoutSec) && args.timeoutSec > 0
      ? Math.min(ctx.approvalTimeoutMs(), Math.round(args.timeoutSec * 1000))
      : ctx.approvalTimeoutMs();

  const { wait } = ctx.questions.ask({
    workspace: { hubId: session.hubId, nodeId: session.nodeId, workspaceId: session.workspaceId },
    agentSessionId: session.sessionId,
    question,
    options,
    timeoutMs,
    signal,
  });
  const resolved = await wait;
  if (resolved.status === 'cancelled') {
    throw new Fail('question_cancelled', 403, 'ask_user cancelled');
  }
  if (resolved.status === 'expired') {
    return { answered: false, status: 'expired', id: resolved.id };
  }
  return { answered: true, status: 'answered', id: resolved.id, answer: resolved.answer ?? '' };
}
