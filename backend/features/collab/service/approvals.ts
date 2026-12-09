// Session verification and policy/approval enforcement for CollabService.
import { Fail } from '#kernel/fail.ts';
import { evaluateActionPolicy } from '../policy.ts';
import { type CollabSession, validCollabId, workspaceKey } from '../types.ts';
import type { EnforcePolicyInput, ServiceContext } from './types.ts';

export function requireActiveSession(ctx: ServiceContext, sessionId: string, principal: string, verifiedNodeId?: string): CollabSession {
  if (!principal) throw new Fail('unauthenticated', 401, 'collaboration calls need an authenticated caller');
  if (!sessionId || !validCollabId(sessionId)) {
    throw new Fail('invalid_session', 401, 'valid collaboration session required');
  }
  const session = ctx.store.getSession(sessionId);
  if (!session || session.status === 'closed') {
    throw new Fail('session_not_found', 401, 'collaboration session not found or closed');
  }
  // A session's id is no credential (listed to every viewer): it is the
  // caller it is bound to that may act as it.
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

export async function enforcePolicy(ctx: ServiceContext, input: EnforcePolicyInput): Promise<void> {
  const targetRef = ctx.store.verifyWorkspace({ nodeId: input.targetNodeId, workspaceId: input.targetWorkspaceId });
  const targetWsKey = workspaceKey(targetRef);
  const mcpEnabled = ctx.isWorkspaceMcpEnabled(input.session.nodeId, input.session.workspaceId);

  const decision = evaluateActionPolicy({
    session: input.session,
    workspaceMcpEnabled: mcpEnabled,
    targetWorkspaceKey: targetWsKey,
    action: input.action,
    capability: input.capability,
    targetObject: input.targetObject,
    changesFocus: input.changesFocus,
    closingTerminal: input.closingTerminal,
    endingAgent: input.endingAgent,
    browserAutomation: input.browserAutomation,
    escalation: input.escalation,
  });

  if (decision.decision === 'allow') {
    // Even when allowed, if caller explicitly passed an approvalId, verify binding so mismatched tokens never sneak through.
    if (input.approvalId) {
      ctx.approvals.verifyAndConsume(input.approvalId, {
        agentSessionId: input.session.sessionId,
        objectId: input.objectId,
        action: input.action,
        workspaceKey: input.session.workspaceKey,
      });
    }
    return;
  }

  if (decision.decision === 'deny') {
    throw new Fail(decision.code, 403, decision.message);
  }

  // Approval required!
  if (input.approvalId) {
    // Strictly verify binding to (agentSessionId, objectId, action, workspaceKey) and single-use!
    ctx.approvals.verifyAndConsume(input.approvalId, {
      agentSessionId: input.session.sessionId,
      objectId: input.objectId,
      action: input.action,
      workspaceKey: input.session.workspaceKey,
    });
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
  ctx.approvals.verifyAndConsume(record.id, {
    agentSessionId: input.session.sessionId,
    objectId: input.objectId,
    action: input.action,
    workspaceKey: input.session.workspaceKey,
  });
}
