// Identity/discovery, file/preview UI actions, and user communication MCP tools:
// whoami, guide, list_node, read_node, list_agent, open_file, open_preview, notify_user, ask_user.
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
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
    agentKind: session.agentKind,
    cwd: session.cwd,
    permissions: session.permissions,
    effectivePermissions: session.effectivePermissions,
    wakeEnabled: session.wakeEnabled,
    chainId: session.chainId ?? null,
    chainDepth: session.chainDepth,
    mcpEnabled: ws.mcpEnabled,
    managedConfigEnabled: ws.managedConfigEnabled,
  };
}

export function toolGuide(session: CollabSession) {
  return {
    product: NAME,
    server: `${SLUG}-collab`,
    workspaceKey: session.workspaceKey,
    supportedAgents: FIRST_WAVE_AGENT_KINDS,
    rules: {
      sameWorkspace:
        'Reading and typing in same-workspace terminals is allowed by default; closing user terminals, operating protected terminals, and changing UI focus require user confirmation.',
      crossWorkspace: 'Cross-workspace operations require per-action approval unless Full Access is explicitly enabled by the user.',
      chainPermissions:
        'Effective permissions along a chain are the intersection of sender and receiver permissions; a message to an agent with more permissions than yours goes in only once the user allowed it, unless it replies to that agent or that agent started you; approvals and credentials never transfer.',
      messages:
        "Messages go into the receiver's work by priority, no inbox to read: normal once it is idle (all that wait in one turn), priority into the turn it runs at its next step, urgent at once (its turn is cancelled: use it rarely). Choose whether to wait: message_agent with wait: true returns the reply (or the priority or urgent message that came first); without it, go on: the reply comes into your work as any message, check_messages({replyTo}) finds it (waitSec waits for it), outbox tells what became of what you sent and withdraw_message takes back one still queued. Reply to a message with reply and its id.",
      approvalBinding: 'Every approval binds strictly to (agentSession, objectId, action) and is single-use.',
      screenReads: 'Background terminal screen reads always use lines: 0 to avoid scrolling alternate-screen programs.',
      tabs: "Every agent start_agent or handoff starts, every terminal run_in_pane runs and every file, preview and page open_file, open_preview and open_browser open opens in a tab of its workspace for the user to see, behind the tab shown; focus: true also selects it. Give each agent you start a nickname: it is its tab's title.",
      ending:
        "stop_agent ends an agent's process and keeps its chat (a message resumes it; one the user stopped stays stopped until the user resumes it, and messages to it wait: stopped_by_user); delete_agent forgets its chat. Without confirmation only an agent another agent started in your workspace; never yourself. list_agent tells each agent's live state and leaves ended ones out unless includeEnded.",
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
  if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
  return { hubId: ctx.hubId(), nodes: ctx.listNodes() };
}

export function toolReadNode(ctx: ServiceContext, session: CollabSession, args: Record<string, unknown>) {
  if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  if (!validCollabId(nodeId)) throw new Fail('invalid_node', 400, 'invalid nodeId');
  const node = ctx.listNodes().find((n) => n.id === nodeId);
  const workspaces = ctx.store.listWorkspaces().filter((w) => w.nodeId === nodeId);
  const sessions = ctx.store.listSessions({ nodeId });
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

export async function toolListAgent(
  ctx: ServiceContext,
  session: CollabSession,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  signal: AbortSignal,
) {
  // One workspace's agents (the caller's by default), as list_terminal's
  // terminals: another workspace's are its own to show, by the policy.
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
  const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
  await ctx.enforcePolicy({
    session,
    targetNodeId: nodeId,
    targetWorkspaceId: workspaceId,
    objectId: `agents:${nodeId}/${workspaceId}`,
    objectKind: 'agent',
    action: 'list_agent',
    capability: 'read',
    approvalId,
    signal,
  });
  const includeEnded = args.includeEnded === true;
  const sessions = ctx.store
    .listSessions({ nodeId, workspaceId })
    .map((s) => agentView(ctx, s))
    .filter((a) => includeEnded || !ENDED_STATES.has(a.state))
    .map((a) => ({
      sessionId: a.sessionId,
      ...(a.nickname ? { nickname: a.nickname } : {}),
      agentKind: a.agentKind,
      nodeId: a.nodeId,
      workspaceId: a.workspaceId,
      workspaceKey: a.workspaceKey,
      cwd: a.cwd,
      state: a.state,
      running: a.running,
      ...(a.startedBy ? { startedBy: a.startedBy } : {}),
      wakeEnabled: a.wakeEnabled,
      tier: a.effectivePermissions.tier,
      crossWorkspace: a.effectivePermissions.crossWorkspace,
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
    capability: 'uiActions',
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
  ctx.openings.add({ action: 'open_file', nodeId, workspaceId, path: normalizedPath, ...(line ? { line } : {}), focus });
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
    capability: 'uiActions',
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
  ctx.openings.add({ action: 'open_preview', nodeId, workspaceId, path: normalizedPath, focus });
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
  ctx.emit({ kind: 'notify', notification }, session.nodeId);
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
