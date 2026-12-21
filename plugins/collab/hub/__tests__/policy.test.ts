import { describe, expect, test } from 'bun:test';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { assertNoTransferableSecretsOrApprovals, evaluateActionPolicy, QuestionManager, SensitiveActionGate } from '../policy.ts';
import {
  agentCanSteer,
  FIRST_WAVE_AGENT_KINDS,
  isFirstWaveAgentKind,
  type CollabSession,
  type TrackedObject,
  workspaceKey,
} from '../../shared/types.ts';

function makeSession(overrides: Partial<CollabSession> = {}): CollabSession {
  const hubId = overrides.hubId ?? 'hub_1';
  const nodeId = overrides.nodeId ?? 'node_a';
  const workspaceId = overrides.workspaceId ?? 'ws_1';
  const wsKey = `${hubId}/${nodeId}/${workspaceId}`;
  const agentKind = overrides.agentKind ?? 'claude';
  return {
    sessionId: overrides.sessionId ?? 'sess_1',
    hubId,
    nodeId,
    workspaceId,
    workspaceKey: wsKey,
    ownerUser: overrides.ownerUser ?? 'owner',
    agentKind,
    canSteer: overrides.canSteer ?? agentCanSteer(agentKind),
    cwd: overrides.cwd ?? '/repo',
    status: overrides.status ?? 'idle',
    wakeEnabled: overrides.wakeEnabled ?? false,
    chainDepth: overrides.chainDepth ?? 0,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('collab policy & SensitiveActionGate', () => {
  test('supports exact first-wave agent kinds and steer capabilities', () => {
    expect(FIRST_WAVE_AGENT_KINDS).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok', 'pi']);
    for (const k of FIRST_WAVE_AGENT_KINDS) expect(isFirstWaveAgentKind(k)).toBe(true);
    expect(isFirstWaveAgentKind('opencode')).toBe(false);
    expect(isFirstWaveAgentKind('unknown')).toBe(false);
    expect(agentCanSteer('claude')).toBe(true);
    expect(agentCanSteer('codex')).toBe(true);
    expect(agentCanSteer('agy')).toBe(false);
    expect(agentCanSteer('kimi')).toBe(false);
    expect(agentCanSteer('grok')).toBe(false);
    expect(agentCanSteer('pi')).toBe(false);
  });

  test('validates workspace identity components', () => {
    expect(workspaceKey({ hubId: 'hub_1', nodeId: 'local', workspaceId: 'ws-main' })).toBe('hub_1/local/ws-main');
    expect(() => workspaceKey({ hubId: 'hub_1', nodeId: '../bad', workspaceId: 'ws' })).toThrow(Fail);
    expect(() => workspaceKey({ hubId: 'hub_1', nodeId: 'a/b', workspaceId: 'ws' })).toThrow(Fail);
  });

  test('flat pool allows inter-agent & workspace actions, retaining only the 5 sensitive confirmations', () => {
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
    const userAgent: TrackedObject = { ...userTerm, objectId: 'a_user', objectKind: 'agent', owner: 'user' };
    const poolAgent: TrackedObject = {
      ...userTerm,
      objectId: 'a_child',
      objectKind: 'agent',
      workspaceId: 'ws_2',
      workspaceKey: `${s.hubId}/${s.nodeId}/ws_2`,
      owner: 'agent',
      createdBySession: 'other_in_pool',
    };

    // Normal read, input, and messaging are allowed without approval popups.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'read_terminal',
        targetObject: userTerm,
      }),
    ).toEqual({ decision: 'allow' });
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'send_text',
        targetObject: userTerm,
      }),
    ).toEqual({ decision: 'allow' });
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'message_agent',
      }),
    ).toEqual({ decision: 'allow' });

    // Closing an agent-owned terminal in the same user's pool is allowed.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'close_terminal',
        targetObject: agentTerm,
        targetInSameUserPool: true,
        closingTerminal: true,
      }),
    ).toEqual({ decision: 'allow' });

    // 1. Closing a user terminal requires user confirmation.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'close_terminal',
        targetObject: userTerm,
        targetInSameUserPool: true,
        closingTerminal: true,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'close_user_terminal' });

    // 2. Operating a protected terminal (even agent-owned) requires user confirmation.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'send_text',
        targetObject: protectedTerm,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'protected_terminal' });

    // 3. Stopping an agent started by another agent in the same user's pool (even in ws_2) is allowed;
    // stopping a user-started agent requires confirmation.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'stop_agent',
        targetObject: poolAgent,
        targetInSameUserPool: true,
        endingAgent: true,
      }),
    ).toEqual({ decision: 'allow' });
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'stop_agent',
        targetObject: userAgent,
        targetInSameUserPool: true,
        endingAgent: true,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'end_user_agent' });

    // 4. Changing UI focus requires user confirmation.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'open_file',
        changesFocus: true,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'ui_focus_change' });

    // 5. Browser automation always requires user confirmation.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: true,
        action: 'browser_act:click',
        browserAutomation: true,
      }),
    ).toMatchObject({ decision: 'approve', reason: 'browser_automation' });

    // Disabled MCP immediately denies everything.
    expect(
      evaluateActionPolicy({
        session: s,
        workspaceMcpEnabled: false,
        action: 'read_terminal',
      }),
    ).toMatchObject({ decision: 'deny', code: 'collab_mcp_disabled' });
  });

  test('SensitiveActionGate rejects wrong session, wrong object, wrong action, and reuse', async () => {
    let clock = 10_000;
    const mgr = new SensitiveActionGate({ now: () => clock });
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

    // Shared spec/redaction.json secret patterns (JWT, Google API key, GitLab PAT, pk-/rk-, URL credentials).
    const secretSamples = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'key=AIzaSyDummyKey1234567890abcd',
      'token glpat-abcdefghijklmnopqrstuvwx',
      'pk-live-1234567890abcdef',
      'rk-test-1234567890abcdef',
      'postgres://alice:s3cr3tp4ss@db.example.com:5432/prod',
      'https://user:supersecret@git.example.com/org/repo.git',
    ];
    for (const sample of secretSamples) {
      let err: unknown;
      try {
        assertNoTransferableSecretsOrApprovals({ text: `See ${sample} for access` });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Fail);
      expect((err as Fail).code).toBe('non_transferable_data');
      expect((err as Fail).status).toBe(400);

      // Also blocked inside metadata (including nested objects/arrays).
      expect(() => assertNoTransferableSecretsOrApprovals({ metadata: { note: sample } })).toThrow(Fail);
      expect(() => assertNoTransferableSecretsOrApprovals({ metadata: { nested: { items: [sample] } } })).toThrow(Fail);
    }
    expect(() => assertNoTransferableSecretsOrApprovals({ metadata: { nested: { password: 'x' } } })).toThrow(Fail);
  });
});
