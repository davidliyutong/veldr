// Session identity, workspace ownership and confirmation of sensitive actions.
import { OWNER_USER } from '../../../../backend/plugin-api/access.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import { evaluateActionPolicy } from '../policy.ts';
import { type CollabSession, type ObjectKind, type TrackedObject, validCollabId } from '../../shared/types.ts';
import type { EnforcePolicyInput, ServiceContext } from './types.ts';

export interface PolicyTarget {
  nodeId: string;
  workspaceId: string;
  objectId: string;
  objectKind: ObjectKind;
  targetObject?: TrackedObject;
  targetSession?: CollabSession;
}

export type PolicyActionOptions = Omit<
  EnforcePolicyInput,
  'session' | 'targetNodeId' | 'targetWorkspaceId' | 'objectId' | 'objectKind' | 'targetObject' | 'targetSession'
>;

/** Verifies and consumes a single-use approval bound strictly to
 * (agentSessionId, objectId, action, workspaceKey). */
export function verifyApproval(ctx: ServiceContext, approvalId: string, session: CollabSession, objectId: string, action: string): void {
  ctx.approvals.verifyAndConsume(approvalId, {
    agentSessionId: session.sessionId,
    objectId,
    action,
    workspaceKey: session.workspaceKey,
  });
}

/** Resolves an active target session in the caller's same-user trust pool.
 * Checks ownerUser before closed status so cross-user probes never leak state. */
export function resolveTargetSession(
  ctx: ServiceContext,
  session: CollabSession,
  targetSessionId: string,
  notFoundMessage: string,
): CollabSession {
  const target = ctx.store.getSession(targetSessionId);
  if (!target) {
    throw new Fail('recipient_not_found', 404, notFoundMessage);
  }
  if (target.ownerUser !== session.ownerUser) {
    throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
  }
  if (target.status === 'closed') {
    throw new Fail('recipient_not_found', 404, notFoundMessage);
  }
  return target;
}

/** Runs ctx.enforcePolicy with common session/target fields while keeping each
 * operation's own action and sensitive-action flags explicit at the call site. */
export function enforceTargetPolicy(
  ctx: ServiceContext,
  session: CollabSession,
  target: PolicyTarget,
  opts: PolicyActionOptions,
): Promise<void> {
  return ctx.enforcePolicy({
    session,
    targetNodeId: target.nodeId,
    targetWorkspaceId: target.workspaceId,
    objectId: target.objectId,
    objectKind: target.objectKind,
    ...(target.targetObject ? { targetObject: target.targetObject } : {}),
    ...(target.targetSession ? { targetSession: target.targetSession } : {}),
    ...opts,
  });
}

export function requireActiveSession(ctx: ServiceContext, sessionId: string, principal: string, verifiedNodeId?: string): CollabSession {
  if (!principal) throw new Fail('unauthenticated', 401, 'collaboration calls need an authenticated caller');
  if (!sessionId || !validCollabId(sessionId)) {
    throw new Fail('invalid_session', 401, 'valid collaboration session required');
  }
  const session = ctx.store.getSession(sessionId);
  if (!session || session.status === 'closed') {
    throw new Fail('session_not_found', 401, 'collaboration session not found or closed');
  }
  // Session IDs are visible to other clients. Only their original principal can act as them.
  if (ctx.store.sessionPrincipal(sessionId) !== principal) {
    throw new Fail('session_principal_mismatch', 403, 'the session belongs to another caller');
  }
  if (verifiedNodeId && session.nodeId !== verifiedNodeId) {
    throw new Fail('session_node_mismatch', 403, 'session does not belong to the relaying node');
  }
  // Verify workspace identity belongs to this Hub and Collaboration MCP is enabled.
  ctx.store.verifyWorkspace({ hubId: session.hubId, nodeId: session.nodeId, workspaceId: session.workspaceId });
  if (!ctx.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
    throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP is disabled for this workspace');
  }
  return session;
}

/** Verifies that target (workspace and optional session) belongs to session's
 * own per-user flat trust pool. Different users' pools are invisible and
 * unreachable without leaking whether a target workspace exists. */
export function assertSameUserPool(
  ctx: ServiceContext,
  session: CollabSession,
  targetNodeId: string,
  targetWorkspaceId: string,
  targetSession?: CollabSession,
): void {
  if (targetSession && targetSession.ownerUser !== session.ownerUser) {
    throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
  }
  if (targetNodeId === session.nodeId && targetWorkspaceId === session.workspaceId) return;

  const targetWs = ctx.getWorkspace(targetNodeId, targetWorkspaceId);
  if (targetWs.ownerUser && targetWs.ownerUser !== session.ownerUser) {
    throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
  }
  const activeOwners = ctx.store.sessionOwnersInWorkspace(targetNodeId, targetWorkspaceId);
  if (activeOwners.size > 0 && !activeOwners.has(session.ownerUser)) {
    throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
  }
  if (!targetWs.ownerUser && activeOwners.size === 0 && session.ownerUser !== OWNER_USER) {
    throw new Fail('workspace_unreachable', 403, 'target workspace is unreachable');
  }
}

/** Whether a tracked object (terminal or agent) was created within session's
 * own user pool (relaxed from same-workspace to same-user pool). */
function objectInSameUserPool(ctx: ServiceContext, session: CollabSession, obj: TrackedObject | undefined): boolean {
  if (!obj) return false;
  if (obj.createdBySession) {
    const creator = ctx.store.getSession(obj.createdBySession);
    if (creator) return creator.ownerUser === session.ownerUser;
  }
  if (obj.objectKind === 'agent') {
    const target = ctx.store.getSession(obj.objectId);
    if (target) return target.ownerUser === session.ownerUser;
  }
  if (obj.workspaceKey === session.workspaceKey) return true;
  const ws = ctx.getWorkspace(obj.nodeId, obj.workspaceId);
  if (ws.ownerUser) return ws.ownerUser === session.ownerUser;
  const owners = ctx.store.sessionOwnersInWorkspace(obj.nodeId, obj.workspaceId);
  if (owners.size > 0) return owners.has(session.ownerUser);
  return session.ownerUser === OWNER_USER;
}

export async function enforcePolicy(ctx: ServiceContext, input: EnforcePolicyInput): Promise<void> {
  ctx.store.verifyWorkspace({ nodeId: input.targetNodeId, workspaceId: input.targetWorkspaceId });
  const callerMcpEnabled = ctx.isWorkspaceMcpEnabled(input.session.nodeId, input.session.workspaceId);
  if (!callerMcpEnabled) {
    throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP is disabled for this workspace');
  }

  // 1. Per-user flat trust pool isolation (checked BEFORE target mcpEnabled
  //    so cross-user probes never leak whether another user's workspace exists).
  assertSameUserPool(ctx, input.session, input.targetNodeId, input.targetWorkspaceId, input.targetSession);

  // 2. Target workspace must also have Collaboration MCP enabled.
  const sameWorkspace = input.targetNodeId === input.session.nodeId && input.targetWorkspaceId === input.session.workspaceId;
  if (!sameWorkspace && !ctx.isWorkspaceMcpEnabled(input.targetNodeId, input.targetWorkspaceId)) {
    throw new Fail('workspace_disabled', 403, 'collaboration MCP is disabled for target workspace');
  }

  // 3. Sensitive-action confirmation gate (protected/user terminals,
  //    user-started agents, UI focus changes, browser automation).
  const decision = evaluateActionPolicy({
    session: input.session,
    workspaceMcpEnabled: callerMcpEnabled,
    action: input.action,
    targetObject: input.targetObject,
    targetInSameUserPool: objectInSameUserPool(ctx, input.session, input.targetObject),
    changesFocus: input.changesFocus,
    closingTerminal: input.closingTerminal,
    endingAgent: input.endingAgent,
    browserAutomation: input.browserAutomation,
  });

  if (decision.decision === 'allow') {
    // Even when allowed, if caller explicitly passed an approvalId, verify binding so mismatched tokens never sneak through.
    if (input.approvalId) {
      verifyApproval(ctx, input.approvalId, input.session, input.objectId, input.action);
    }
    return;
  }

  if (decision.decision === 'deny') {
    throw new Fail(decision.code, 403, decision.message);
  }

  // Sensitive action confirmation required!
  if (input.approvalId) {
    // Strictly verify binding to (agentSessionId, objectId, action, workspaceKey) and single-use!
    verifyApproval(ctx, input.approvalId, input.session, input.objectId, input.action);
    if (!ctx.isWorkspaceMcpEnabled(input.session.nodeId, input.session.workspaceId)) {
      throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled');
    }
    return;
  }

  const { record, wait } = ctx.approvals.request({
    workspace: { hubId: input.session.hubId, nodeId: input.session.nodeId, workspaceId: input.session.workspaceId },
    agentSessionId: input.session.sessionId,
    objectId: input.objectId,
    objectKind: input.objectKind,
    action: input.action,
    reason: decision.reason,
    detail: {
      targetNodeId: input.targetNodeId,
      targetWorkspaceId: input.targetWorkspaceId,
      ...(input.detail ?? {}),
    },
    timeoutMs: ctx.approvalTimeoutMs(),
    signal: input.signal,
  });

  const resolved = await wait;
  if (resolved.status !== 'approved') {
    const code =
      resolved.status === 'denied' ? 'approval_denied' : resolved.status === 'expired' ? 'approval_expired' : 'approval_cancelled';
    throw new Fail(code, 403, `action '${input.action}' not approved (${resolved.status})`);
  }
  if (!ctx.isWorkspaceMcpEnabled(input.session.nodeId, input.session.workspaceId)) {
    throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled');
  }
  // Consume strictly with (agentSessionId, objectId, action).
  verifyApproval(ctx, record.id, input.session, input.objectId, input.action);
}
