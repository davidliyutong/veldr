import { describe, expect, test } from 'bun:test';
import { Fail } from '#kernel/fail.ts';
import {
  ApprovalManager,
  assertNoTransferableSecretsOrApprovals,
  defaultPermissions,
  evaluateActionPolicy,
  intersectPermissions,
  isPrivilegeEscalation,
  QuestionManager,
} from './policy.ts';
import { FIRST_WAVE_AGENT_KINDS, isFirstWaveAgentKind, type CollabSession, type TrackedObject, workspaceKey } from './types.ts';

function makeSession(overrides: Partial<CollabSession> = {}): CollabSession {
  const hubId = overrides.hubId ?? 'hub_1';
  const nodeId = overrides.nodeId ?? 'node_a';
  const workspaceId = overrides.workspaceId ?? 'ws_1';
  const wsKey = `${hubId}/${nodeId}/${workspaceId}`;
  const perms = overrides.permissions ?? defaultPermissions(wsKey, 'standard', 'always_ask');
  return {
    sessionId: overrides.sessionId ?? 'sess_1',
    hubId,
    nodeId,
    workspaceId,
    workspaceKey: wsKey,
    agentKind: overrides.agentKind ?? 'claude',
    cwd: overrides.cwd ?? '/repo',
    status: overrides.status ?? 'idle',
    permissions: perms,
    effectivePermissions: overrides.effectivePermissions ?? perms,
    wakeEnabled: overrides.wakeEnabled ?? false,
    chainDepth: overrides.chainDepth ?? 0,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('collab policy & workspace scoping (§9.2)', () => {
  test('supports exact first-wave agent kinds only', () => {
    expect(FIRST_WAVE_AGENT_KINDS).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok']);
    for (const k of FIRST_WAVE_AGENT_KINDS) expect(isFirstWaveAgentKind(k)).toBe(true);
    expect(isFirstWaveAgentKind('opencode')).toBe(false);
    expect(isFirstWaveAgentKind('unknown')).toBe(false);
  });

  test('validates workspace identity components', () => {
    expect(workspaceKey({ hubId: 'hub_1', nodeId: 'local', workspaceId: 'ws-main' })).toBe('hub_1/local/ws-main');
    expect(() => workspaceKey({ hubId: 'hub_1', nodeId: '../bad', workspaceId: 'ws' })).toThrow(Fail);
    expect(() => workspaceKey({ hubId: 'hub_1', nodeId: 'a/b', workspaceId: 'ws' })).toThrow(Fail);
  });

  test('same-workspace defaults allow read & input, but require confirmation for sensitive actions', () => {
    const s = makeSession();
    const userTerm: TrackedObject = {
      objectId: 't1',
      objectKind: 'terminal',
      hubId: s.hubId,
      nodeId: s.nodeId,
      workspaceId: s.workspaceId,
      workspaceKey: s.workspaceKey,
      owner: 'user',
      protected: false,
      metadata: {},
      createdAt: 1,
    };
    const agentTerm: TrackedObject = { ...userTerm, objectId: 't2', owner: 'agent', createdBySession: s.sessionId };
    const protectedTerm: TrackedObject = { ...agentTerm, objectId: 't3', protected: true };

    // Normal read & input allowed in same workspace.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: s.workspaceKey,
        action: 'read_terminal',
        capability: 'read',
        targetObject: userTerm,
      }),
    ).toEqual({ decision: 'allow' });
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: s.workspaceKey,
        action: 'send_text',
        capability: 'input',
        targetObject: userTerm,
      }),
    ).toEqual({ decision: 'allow' });

    // Closing an agent's own non-protected terminal in same workspace is allowed.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: s.workspaceKey,
        action: 'close_terminal',
        capability: 'manageTerminals',
        targetObject: agentTerm,
        closingTerminal: true,
      }),
    ).toEqual({ decision: 'allow' });

    // Closing a user terminal requires user confirmation.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: s.workspaceKey,
        action: 'close_terminal',
        capability: 'manageTerminals',
        targetObject: userTerm,
        closingTerminal: true,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'close_user_terminal' });

    // Operating a protected terminal (even agent-owned) requires user confirmation.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: s.workspaceKey,
        action: 'send_text',
        capability: 'input',
        targetObject: protectedTerm,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'protected_terminal' });

    // Changing UI focus requires user confirmation.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: s.workspaceKey,
        action: 'open_file',
        capability: 'uiActions',
        changesFocus: true,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'ui_focus_change' });

    // Disabled MCP immediately denies everything.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: false,
        targetWorkspaceKey: s.workspaceKey,
        action: 'read_terminal',
        capability: 'read',
      }),
    ).toMatchObject({ decision: 'deny', code: 'collab_mcp_disabled' });
  });

  test('cross-workspace enforces Always Ask by default and permits Full Access when explicitly enabled', () => {
    const askSession = makeSession({ permissions: defaultPermissions('hub_1/node_a/ws_1', 'standard', 'always_ask') });
    const fullSession = makeSession({ permissions: defaultPermissions('hub_1/node_a/ws_1', 'full_access', 'full_access') });
    const otherWs = 'hub_1/node_b/ws_2';

    expect(
      evaluateActionPolicy({
        session: askSession,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: otherWs,
        action: 'read_terminal',
        capability: 'read',
      }),
    ).toMatchObject({ decision: 'approve', reason: 'cross_workspace' });

    expect(
      evaluateActionPolicy({
        session: fullSession,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: otherWs,
        action: 'read_terminal',
        capability: 'read',
      }),
    ).toEqual({ decision: 'allow' });

    // Full Access still requires confirmation for UI focus changes or protected terminals.
    expect(
      evaluateActionPolicy({
        session: fullSession,
        workspaceMcpEnabled: true,
        targetWorkspaceKey: otherWs,
        action: 'open_file',
        capability: 'uiActions',
        changesFocus: true,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'ui_focus_change' });
  });

  test('chain permission intersection and low->high privilege escalation detection', () => {
    const low = defaultPermissions('hub_1/node_a/ws_1', 'restricted', 'always_ask');
    const std = defaultPermissions('hub_1/node_a/ws_1', 'standard', 'always_ask');
    const high = defaultPermissions('hub_1/node_a/ws_1', 'full_access', 'full_access');

    const inter = intersectPermissions(low, high);
    expect(inter.tier).toBe('restricted');
    expect(inter.crossWorkspace).toBe('always_ask');
    expect(inter.read).toBe(true);
    expect(inter.input).toBe(false);
    expect(inter.manageTerminals).toBe(false);
    expect(inter.allowedWorkspaces).toEqual(['hub_1/node_a/ws_1']);

    const interStdHigh = intersectPermissions(std, high);
    expect(interStdHigh.tier).toBe('standard');
    expect(interStdHigh.crossWorkspace).toBe('always_ask');

    // Low -> High is escalation; High -> Low and Same -> Same are not.
    expect(isPrivilegeEscalation(low, std)).toBe(true);
    expect(isPrivilegeEscalation(std, high)).toBe(true);
    expect(isPrivilegeEscalation(low, high)).toBe(true);
    expect(isPrivilegeEscalation(high, std)).toBe(false);
    expect(isPrivilegeEscalation(high, low)).toBe(false);
    expect(isPrivilegeEscalation(std, std)).toBe(false);

    // Different workspace scope is also escalation if receiver reaches workspaces sender does not.
    const ws2 = defaultPermissions('hub_1/node_b/ws_2', 'standard', 'always_ask');
    expect(isPrivilegeEscalation(std, ws2)).toBe(true);
  });

  test('approval binding rejects wrong session, wrong object, wrong action, and reuse', async () => {
    let clock = 10_000;
    const mgr = new ApprovalManager({ now: () => clock });
    const ws = { hubId: 'hub_1', nodeId: 'node_a', workspaceId: 'ws_1' };
    const wsKey = workspaceKey(ws);

    const { record, wait } = mgr.request({
      workspace: ws,
      agentSessionId: 'sess_a',
      objectId: 'term_1',
      objectKind: 'terminal',
      action: 'close_terminal',
      reason: 'close_user_terminal',
      timeoutMs: 30_000,
    });

    mgr.resolve(record.id, 'approve', 'alice');
    const resolved = await wait;
    expect(resolved.status).toBe('approved');

    // Wrong session -> rejected!
    expect(() =>
      mgr.verifyAndConsume(record.id, {
        agentSessionId: 'sess_other',
        objectId: 'term_1',
        action: 'close_terminal',
        workspaceKey: wsKey,
      }),
    ).toThrow(/approval binding mismatch/);

    // Wrong objectId -> rejected!
    expect(() =>
      mgr.verifyAndConsume(record.id, {
        agentSessionId: 'sess_a',
        objectId: 'term_2',
        action: 'close_terminal',
        workspaceKey: wsKey,
      }),
    ).toThrow(/approval binding mismatch/);

    // Wrong action -> rejected!
    expect(() =>
      mgr.verifyAndConsume(record.id, {
        agentSessionId: 'sess_a',
        objectId: 'term_1',
        action: 'send_text',
        workspaceKey: wsKey,
      }),
    ).toThrow(/approval binding mismatch/);

    // Exact match succeeds once.
    const consumed = mgr.verifyAndConsume(record.id, {
      agentSessionId: 'sess_a',
      objectId: 'term_1',
      action: 'close_terminal',
      workspaceKey: wsKey,
    });
    expect(consumed.consumed).toBe(true);

    // Reuse fails!
    expect(() =>
      mgr.verifyAndConsume(record.id, {
        agentSessionId: 'sess_a',
        objectId: 'term_1',
        action: 'close_terminal',
        workspaceKey: wsKey,
      }),
    ).toThrow(/already been consumed/);

    // Workspace cancellation immediately cancels pending & unconsumed approvals and questions.
    const qMgr = new QuestionManager({ now: () => clock });
    const req2 = mgr.request({
      workspace: ws,
      agentSessionId: 'sess_a',
      objectId: 'term_2',
      objectKind: 'terminal',
      action: 'close_terminal',
      reason: 'close_user_terminal',
      timeoutMs: 30_000,
    });
    const qReq = qMgr.ask({
      workspace: ws,
      agentSessionId: 'sess_a',
      question: 'Proceed?',
      timeoutMs: 30_000,
    });
    expect(mgr.cancelWorkspace(wsKey)).toEqual([req2.record.id]);
    expect(qMgr.cancelWorkspace(wsKey)).toEqual([qReq.record.id]);
    expect((await req2.wait).status).toBe('cancelled');
    expect((await qReq.wait).status).toBe('cancelled');
    clock += 1000;
  });

  test('rejects approvals and credentials in transferable payloads', () => {
    expect(() => assertNoTransferableSecretsOrApprovals({ text: 'Normal message about refactoring' })).not.toThrow();
    expect(() => assertNoTransferableSecretsOrApprovals({ metadata: { approvalId: 'appr_123' } })).toThrow(Fail);
    expect(() => assertNoTransferableSecretsOrApprovals({ metadata: { credentials: 'x' } })).toThrow(Fail);
    expect(() => assertNoTransferableSecretsOrApprovals({ text: 'Use sk-proj-abcdefghijklmnopqrstuvwxyz12345' })).toThrow(Fail);
    expect(() => assertNoTransferableSecretsOrApprovals({ text: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc' })).toThrow(Fail);
  });
});
