// Workspace scoping, permission lattice & chain intersection, strict
// (agentSession, objectId, action) approval binding, and ask_user prompts.
// Implements PLAN.md §9.2.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import {
  MAX_PENDING_APPROVALS,
  MAX_PENDING_QUESTIONS,
  type AgentPermissions,
  type ApprovalReason,
  type ApprovalRecord,
  type CollabSession,
  type CrossWorkspaceMode,
  type ObjectKind,
  type PermissionTier,
  type TrackedObject,
  type UserQuestionRecord,
  type WorkspaceRef,
  workspaceKey,
} from './types.ts';

const TIER_RANK: Record<PermissionTier, number> = {
  restricted: 0,
  standard: 1,
  full_access: 2,
};

function minTier(a: PermissionTier, b: PermissionTier): PermissionTier {
  return TIER_RANK[a] <= TIER_RANK[b] ? a : b;
}

/** Builds default permissions for a managed agent session in its home workspace. */
export function defaultPermissions(
  homeWorkspaceKey: string,
  tier: PermissionTier = 'standard',
  crossWorkspace: CrossWorkspaceMode = 'always_ask',
): AgentPermissions {
  if (tier === 'restricted') {
    return {
      tier: 'restricted',
      crossWorkspace: 'always_ask',
      read: true,
      input: false,
      manageTerminals: false,
      manageAgents: false,
      uiActions: false,
      allowedWorkspaces: [homeWorkspaceKey],
    };
  }
  const effectiveCross: CrossWorkspaceMode = tier === 'full_access' ? crossWorkspace : crossWorkspace;
  return {
    tier,
    crossWorkspace: effectiveCross,
    read: true,
    input: true,
    manageTerminals: true,
    manageAgents: true,
    uiActions: true,
    allowedWorkspaces: [homeWorkspaceKey],
  };
}

/** Effective permission along a collaboration chain is at most the intersection
 * of sender and receiver permissions (§9.2). */
export function intersectPermissions(sender: AgentPermissions, receiver: AgentPermissions): AgentPermissions {
  const receiverSet = new Set(receiver.allowedWorkspaces);
  const allowedWorkspaces = sender.allowedWorkspaces.filter((w) => receiverSet.has(w));
  return {
    tier: minTier(sender.tier, receiver.tier),
    crossWorkspace: sender.crossWorkspace === 'full_access' && receiver.crossWorkspace === 'full_access' ? 'full_access' : 'always_ask',
    read: sender.read && receiver.read,
    input: sender.input && receiver.input,
    manageTerminals: sender.manageTerminals && receiver.manageTerminals,
    manageAgents: sender.manageAgents && receiver.manageAgents,
    uiActions: sender.uiActions && receiver.uiActions,
    allowedWorkspaces,
  };
}

/** True whenever receiver holds strictly higher privilege than sender on any
 * axis (tier, cross-workspace access, capabilities, or allowed workspaces).
 * Low-perm -> high-perm messages MUST go to mailbox only without waking. */
export function isPrivilegeEscalation(sender: AgentPermissions, receiver: AgentPermissions): boolean {
  if (TIER_RANK[receiver.tier] > TIER_RANK[sender.tier]) return true;
  if (receiver.crossWorkspace === 'full_access' && sender.crossWorkspace !== 'full_access') return true;
  if (receiver.read && !sender.read) return true;
  if (receiver.input && !sender.input) return true;
  if (receiver.manageTerminals && !sender.manageTerminals) return true;
  if (receiver.manageAgents && !sender.manageAgents) return true;
  if (receiver.uiActions && !sender.uiActions) return true;
  const senderWs = new Set(sender.allowedWorkspaces);
  for (const ws of receiver.allowedWorkspaces) {
    if (!senderWs.has(ws)) return true;
  }
  return false;
}

/** Keys forbidden from transferring through messages or handoffs (§9.2). */
const FORBIDDEN_TRANSFER_KEY_RE =
  /^(?:approval|approvalId|approvalToken|approvals|credential|credentials|secret|secrets|token|tokens|password|passwd|apiKey|api_key|auth|authorization|cookie|cookies|vault|vaultEnv|env)$/i;

/** Secret-looking value patterns rejected from inter-agent transfers. */
const TRANSFER_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
];

/** Verifies that a message/handoff payload carries neither approval tokens nor
 * credentials. Throws Fail('non_transferable_data', 400) if detected. */
export function assertNoTransferableSecretsOrApprovals(input: { text?: string; metadata?: Record<string, unknown> }): void {
  if (input.metadata) {
    for (const key of Object.keys(input.metadata)) {
      if (FORBIDDEN_TRANSFER_KEY_RE.test(key)) {
        throw new Fail('non_transferable_data', 400, `field '${key}' cannot transfer across messages or handoffs`);
      }
      const val = input.metadata[key];
      if (typeof val === 'string') {
        for (const pat of TRANSFER_SECRET_PATTERNS) {
          if (pat.test(val)) {
            throw new Fail('non_transferable_data', 400, 'credentials cannot transfer across messages or handoffs');
          }
        }
      }
    }
  }
  if (input.text) {
    for (const pat of TRANSFER_SECRET_PATTERNS) {
      if (pat.test(input.text)) {
        throw new Fail('non_transferable_data', 400, 'credentials cannot transfer across messages or handoffs');
      }
    }
  }
}

export type ActionCapability = 'read' | 'input' | 'manageTerminals' | 'manageAgents' | 'uiActions';

export interface PolicyCheckInput {
  session: CollabSession;
  workspaceMcpEnabled: boolean;
  targetWorkspaceKey: string;
  action: string;
  capability: ActionCapability;
  targetObject?: TrackedObject;
  /** True when the operation mutates UI focus (always requires confirmation). */
  changesFocus?: boolean;
  /** True when closing a terminal whose ownership is not proven agent-owned. */
  closingTerminal?: boolean;
  /** True when stopping or deleting an agent (stop_agent, delete_agent):
   * without confirmation only one another agent started in the caller's
   * workspace. */
  endingAgent?: boolean;
  /** True for P9 CDP browser automation actions (ALWAYS requires per-action user approval). */
  browserAutomation?: boolean;
  /** True for a message the receiver did not ask for (no reply to it, not
   * to the agent that started the sender) to an agent with more
   * permissions than the sender (isPrivilegeEscalation): it goes into that
   * agent's work only once the user allowed it. */
  escalation?: boolean;
}

export type PolicyDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; code: string; message: string }
  | { decision: 'approve'; reason: ApprovalReason; message: string };

/** Evaluates §9.2 permission rules for a single MCP action. */
export function evaluateActionPolicy(input: PolicyCheckInput): PolicyDecision {
  if (!input.workspaceMcpEnabled) {
    return { decision: 'deny', code: 'collab_mcp_disabled', message: 'collaboration MCP is disabled for this workspace' };
  }
  const perms = input.session.effectivePermissions;
  if (!perms[input.capability]) {
    return { decision: 'deny', code: 'permission_denied', message: `session lacks '${input.capability}' permission` };
  }

  // Sensitive actions ALWAYS require user confirmation, even in the same workspace.
  if (input.targetObject?.protected) {
    return {
      decision: 'approve',
      reason: 'protected_terminal',
      message: `operating protected ${input.targetObject.objectKind} requires user confirmation`,
    };
  }
  if (input.closingTerminal) {
    const isSameWorkspaceAgentOwned =
      input.targetObject?.owner === 'agent' && input.targetObject.workspaceKey === input.session.workspaceKey;
    if (!isSameWorkspaceAgentOwned) {
      return {
        decision: 'approve',
        reason: 'close_user_terminal',
        message: 'closing a user terminal requires user confirmation',
      };
    }
  }
  if (input.endingAgent) {
    const t = input.targetObject;
    const startedByAgent =
      t?.objectKind === 'agent' &&
      t.owner === 'agent' &&
      !!t.createdBySession &&
      t.createdBySession !== t.objectId &&
      t.workspaceKey === input.session.workspaceKey;
    if (!startedByAgent) {
      return {
        decision: 'approve',
        reason: 'end_user_agent',
        message: `${input.action === 'delete_agent' ? 'deleting' : 'stopping'} an agent no agent started in this workspace requires user confirmation`,
      };
    }
  }
  if (input.changesFocus) {
    return {
      decision: 'approve',
      reason: 'ui_focus_change',
      message: 'changing UI focus requires user confirmation',
    };
  }
  if (input.browserAutomation) {
    return {
      decision: 'approve',
      reason: 'browser_automation',
      message: `browser automation action '${input.action}' requires explicit user approval`,
    };
  }
  if (input.escalation) {
    return {
      decision: 'approve',
      reason: 'privilege_escalation',
      message: 'a message to an agent with more permissions than its sender requires user approval',
    };
  }

  // Cross-workspace operations: Always Ask unless Full Access was explicitly enabled.
  const sameWorkspace = input.targetWorkspaceKey === input.session.workspaceKey;
  if (!sameWorkspace) {
    const allowedExplicitly = perms.allowedWorkspaces.includes(input.targetWorkspaceKey);
    if (!allowedExplicitly && perms.crossWorkspace !== 'full_access') {
      return {
        decision: 'approve',
        reason: 'cross_workspace',
        message: 'cross-workspace operation requires user approval',
      };
    }
  }

  return { decision: 'allow' };
}

interface PendingApprovalEntry {
  record: ApprovalRecord;
  resolve: (record: ApprovalRecord) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal?: () => void;
}

export interface ApprovalManagerOptions {
  now?: () => number;
  onCreated?: (rec: ApprovalRecord) => void;
  onResolved?: (rec: ApprovalRecord) => void;
  onCancelledWorkspace?: (workspaceKey: string, ids: string[]) => void;
}

/** Manages in-flight user approval prompts and strict single-use binding to
 * (agentSessionId, objectId, action). */
export class ApprovalManager {
  private readonly now: () => number;
  private readonly onCreated?: (rec: ApprovalRecord) => void;
  private readonly onResolved?: (rec: ApprovalRecord) => void;
  private readonly onCancelledWorkspace?: (workspaceKey: string, ids: string[]) => void;
  private readonly pending = new Map<string, PendingApprovalEntry>();
  private readonly records = new Map<string, ApprovalRecord>();

  constructor(opts: ApprovalManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.onCreated = opts.onCreated;
    this.onResolved = opts.onResolved;
    this.onCancelledWorkspace = opts.onCancelledWorkspace;
  }

  list(filter?: { pendingOnly?: boolean; workspaceKey?: string }): ApprovalRecord[] {
    const out: ApprovalRecord[] = [];
    for (const r of this.records.values()) {
      if (filter?.pendingOnly && r.status !== 'pending') continue;
      if (filter?.workspaceKey && r.workspaceKey !== filter.workspaceKey) continue;
      out.push({ ...r, detail: { ...r.detail } });
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): ApprovalRecord | undefined {
    const r = this.records.get(id);
    return r ? { ...r, detail: { ...r.detail } } : undefined;
  }

  /** Creates a pending approval bound strictly to (agentSessionId, objectId, action)
   * and waits for user decision, timeout, abort, or workspace cancellation. */
  request(input: {
    workspace: WorkspaceRef;
    agentSessionId: string;
    objectId: string;
    objectKind: ObjectKind;
    action: string;
    reason: ApprovalReason;
    detail?: Record<string, unknown>;
    timeoutMs: number;
    signal?: AbortSignal;
  }): { record: ApprovalRecord; wait: Promise<ApprovalRecord> } {
    if (this.pending.size >= MAX_PENDING_APPROVALS) {
      throw new Fail('too_many_approvals', 429, 'too many pending approval requests');
    }
    const wsKey = workspaceKey(input.workspace);
    const createdAt = this.now();
    const id = `appr_${randomBytes(12).toString('hex')}`;
    const record: ApprovalRecord = {
      id,
      hubId: input.workspace.hubId,
      nodeId: input.workspace.nodeId,
      workspaceId: input.workspace.workspaceId,
      workspaceKey: wsKey,
      agentSessionId: input.agentSessionId,
      objectId: input.objectId,
      objectKind: input.objectKind,
      action: input.action,
      reason: input.reason,
      detail: { ...(input.detail ?? {}) },
      status: 'pending',
      consumed: false,
      createdAt,
      expiresAt: createdAt + Math.max(100, input.timeoutMs),
    };
    this.pruneOldResolved();
    this.records.set(id, record);

    const wait = new Promise<ApprovalRecord>((resolve) => {
      const finish = (status: ApprovalRecord['status'], resolvedBy?: string) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupSignal?.();
        entry.record.status = status;
        entry.record.resolvedAt = this.now();
        if (resolvedBy) entry.record.resolvedBy = resolvedBy;
        this.onResolved?.({ ...entry.record, detail: { ...entry.record.detail } });
        resolve({ ...entry.record, detail: { ...entry.record.detail } });
      };

      const timer = setTimeout(() => finish('expired'), Math.max(100, input.timeoutMs));
      timer.unref?.();

      let cleanupSignal: (() => void) | undefined;
      if (input.signal) {
        if (input.signal.aborted) {
          clearTimeout(timer);
          record.status = 'cancelled';
          record.resolvedAt = this.now();
          resolve({ ...record, detail: { ...record.detail } });
          return;
        }
        const onAbort = () => finish('cancelled');
        input.signal.addEventListener('abort', onAbort, { once: true });
        cleanupSignal = () => input.signal?.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, { record, resolve, timer, cleanupSignal });
      this.onCreated?.({ ...record, detail: { ...record.detail } });
    });

    return { record: { ...record, detail: { ...record.detail } }, wait };
  }

  /** Resolves a pending approval. First answer wins. */
  resolve(id: string, decision: 'approve' | 'deny', resolvedBy = ''): ApprovalRecord {
    const entry = this.pending.get(id);
    if (!entry) {
      const existing = this.records.get(id);
      if (!existing) throw new Fail('not_found', 404, 'approval request not found');
      throw new Fail('already_resolved', 409, `approval already ${existing.status}`);
    }
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupSignal?.();
    entry.record.status = decision === 'approve' ? 'approved' : 'denied';
    entry.record.resolvedAt = this.now();
    if (resolvedBy) entry.record.resolvedBy = resolvedBy;
    const snap = { ...entry.record, detail: { ...entry.record.detail } };
    this.onResolved?.(snap);
    entry.resolve(snap);
    return snap;
  }

  /** Verifies strict binding to (agentSessionId, objectId, action) and marks
   * the approval consumed so it can never be reused. */
  verifyAndConsume(
    id: string,
    expected: { agentSessionId: string; objectId: string; action: string; workspaceKey: string },
  ): ApprovalRecord {
    const rec = this.records.get(id);
    if (!rec) throw new Fail('approval_not_found', 403, 'approval not found');
    if (rec.status !== 'approved') {
      throw new Fail('approval_not_granted', 403, `approval is ${rec.status}`);
    }
    if (rec.consumed) {
      throw new Fail('approval_already_used', 403, 'approval has already been consumed');
    }
    if (this.now() > rec.expiresAt) {
      rec.status = 'expired';
      throw new Fail('approval_expired', 403, 'approval has expired');
    }
    if (
      rec.agentSessionId !== expected.agentSessionId ||
      rec.objectId !== expected.objectId ||
      rec.action !== expected.action ||
      rec.workspaceKey !== expected.workspaceKey
    ) {
      throw new Fail(
        'approval_mismatch',
        403,
        'approval binding mismatch: approvals are bound strictly to (agentSession, objectId, action)',
      );
    }
    rec.consumed = true;
    return { ...rec, detail: { ...rec.detail } };
  }

  /** Immediately cancels all pending and unconsumed approvals for a workspace
   * (called when Collaboration MCP is disabled on that workspace). */
  cancelWorkspace(wsKey: string): string[] {
    const cancelled: string[] = [];
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.record.workspaceKey !== wsKey) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      entry.record.status = 'cancelled';
      entry.record.resolvedAt = this.now();
      cancelled.push(id);
      const snap = { ...entry.record, detail: { ...entry.record.detail } };
      this.onResolved?.(snap);
      entry.resolve(snap);
    }
    // Also revoke any approved-but-not-yet-consumed grants for that workspace.
    for (const rec of this.records.values()) {
      if (rec.workspaceKey === wsKey && rec.status === 'approved' && !rec.consumed) {
        rec.status = 'cancelled';
        rec.resolvedAt = this.now();
        if (!cancelled.includes(rec.id)) cancelled.push(rec.id);
      }
    }
    if (cancelled.length > 0) this.onCancelledWorkspace?.(wsKey, cancelled);
    return cancelled;
  }

  /** Cancels all pending and unconsumed approvals for a session. */
  cancelSession(sessionId: string): string[] {
    const cancelled: string[] = [];
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.record.agentSessionId !== sessionId) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      entry.record.status = 'cancelled';
      entry.record.resolvedAt = this.now();
      cancelled.push(id);
      const snap = { ...entry.record, detail: { ...entry.record.detail } };
      this.onResolved?.(snap);
      entry.resolve(snap);
    }
    for (const rec of this.records.values()) {
      if (rec.agentSessionId === sessionId && rec.status === 'approved' && !rec.consumed) {
        rec.status = 'cancelled';
        rec.resolvedAt = this.now();
        if (!cancelled.includes(rec.id)) cancelled.push(rec.id);
      }
    }
    return cancelled;
  }

  /** Cancels all pending and unconsumed approvals for an object (e.g. a browser
   * view taken over by the user). */
  cancelObject(objectId: string, actionPrefix?: string): string[] {
    const cancelled: string[] = [];
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.record.objectId !== objectId) continue;
      if (actionPrefix && !entry.record.action.startsWith(actionPrefix)) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      entry.record.status = 'cancelled';
      entry.record.resolvedAt = this.now();
      cancelled.push(id);
      const snap = { ...entry.record, detail: { ...entry.record.detail } };
      this.onResolved?.(snap);
      entry.resolve(snap);
    }
    for (const rec of this.records.values()) {
      if (rec.objectId !== objectId) continue;
      if (actionPrefix && !rec.action.startsWith(actionPrefix)) continue;
      if (rec.status === 'approved' && !rec.consumed) {
        rec.status = 'cancelled';
        rec.resolvedAt = this.now();
        if (!cancelled.includes(rec.id)) cancelled.push(rec.id);
      }
    }
    return cancelled;
  }

  /** Cancels every pending and unconsumed approval across all workspaces. */
  cancelAll(): string[] {
    const workspaces = new Set<string>();
    for (const r of this.records.values()) {
      if (r.status === 'pending' || (r.status === 'approved' && !r.consumed)) workspaces.add(r.workspaceKey);
    }
    const cancelled: string[] = [];
    for (const ws of workspaces) cancelled.push(...this.cancelWorkspace(ws));
    return cancelled;
  }

  private pruneOldResolved(): void {
    if (this.records.size < MAX_PENDING_APPROVALS * 4) return;
    const now = this.now();
    for (const [id, r] of this.records) {
      if (r.status !== 'pending' && (r.consumed || now > r.expiresAt + 60_000)) {
        this.records.delete(id);
      }
    }
  }
}

interface PendingQuestionEntry {
  record: UserQuestionRecord;
  resolve: (record: UserQuestionRecord) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal?: () => void;
}

export interface QuestionManagerOptions {
  now?: () => number;
  onCreated?: (rec: UserQuestionRecord) => void;
  onResolved?: (rec: UserQuestionRecord) => void;
  onCancelledWorkspace?: (workspaceKey: string, ids: string[]) => void;
}

/** Manages in-flight `ask_user` prompts, with immediate workspace cancellation. */
export class QuestionManager {
  private readonly now: () => number;
  private readonly onCreated?: (rec: UserQuestionRecord) => void;
  private readonly onResolved?: (rec: UserQuestionRecord) => void;
  private readonly onCancelledWorkspace?: (workspaceKey: string, ids: string[]) => void;
  private readonly pending = new Map<string, PendingQuestionEntry>();
  private readonly records = new Map<string, UserQuestionRecord>();

  constructor(opts: QuestionManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.onCreated = opts.onCreated;
    this.onResolved = opts.onResolved;
    this.onCancelledWorkspace = opts.onCancelledWorkspace;
  }

  list(filter?: { pendingOnly?: boolean; workspaceKey?: string }): UserQuestionRecord[] {
    const out: UserQuestionRecord[] = [];
    for (const r of this.records.values()) {
      if (filter?.pendingOnly && r.status !== 'pending') continue;
      if (filter?.workspaceKey && r.workspaceKey !== filter.workspaceKey) continue;
      out.push({ ...r, ...(r.options ? { options: [...r.options] } : {}) });
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  ask(input: {
    workspace: WorkspaceRef;
    agentSessionId: string;
    question: string;
    options?: string[];
    timeoutMs: number;
    signal?: AbortSignal;
  }): { record: UserQuestionRecord; wait: Promise<UserQuestionRecord> } {
    if (this.pending.size >= MAX_PENDING_QUESTIONS) {
      throw new Fail('too_many_questions', 429, 'too many pending user questions');
    }
    const wsKey = workspaceKey(input.workspace);
    const createdAt = this.now();
    const id = `q_${randomBytes(12).toString('hex')}`;
    const record: UserQuestionRecord = {
      id,
      hubId: input.workspace.hubId,
      nodeId: input.workspace.nodeId,
      workspaceId: input.workspace.workspaceId,
      workspaceKey: wsKey,
      agentSessionId: input.agentSessionId,
      question: input.question,
      ...(input.options?.length ? { options: [...input.options] } : {}),
      status: 'pending',
      createdAt,
      expiresAt: createdAt + Math.max(100, input.timeoutMs),
    };
    this.records.set(id, record);

    const wait = new Promise<UserQuestionRecord>((resolve) => {
      const finish = (status: UserQuestionRecord['status'], answer?: string) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupSignal?.();
        entry.record.status = status;
        entry.record.resolvedAt = this.now();
        if (answer !== undefined) entry.record.answer = answer;
        const snap = { ...entry.record, ...(entry.record.options ? { options: [...entry.record.options] } : {}) };
        this.onResolved?.(snap);
        resolve(snap);
      };
      const timer = setTimeout(() => finish('expired'), Math.max(100, input.timeoutMs));
      timer.unref?.();

      let cleanupSignal: (() => void) | undefined;
      if (input.signal) {
        if (input.signal.aborted) {
          clearTimeout(timer);
          record.status = 'cancelled';
          record.resolvedAt = this.now();
          resolve({ ...record });
          return;
        }
        const onAbort = () => finish('cancelled');
        input.signal.addEventListener('abort', onAbort, { once: true });
        cleanupSignal = () => input.signal?.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, { record, resolve, timer, cleanupSignal });
      this.onCreated?.({ ...record, ...(record.options ? { options: [...record.options] } : {}) });
    });

    return { record: { ...record }, wait };
  }

  answer(id: string, input: { answer?: string; cancelled?: boolean }): UserQuestionRecord {
    const entry = this.pending.get(id);
    if (!entry) {
      const existing = this.records.get(id);
      if (!existing) throw new Fail('not_found', 404, 'question not found');
      throw new Fail('already_resolved', 409, `question already ${existing.status}`);
    }
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupSignal?.();
    entry.record.status = input.cancelled ? 'cancelled' : 'answered';
    entry.record.resolvedAt = this.now();
    if (!input.cancelled) entry.record.answer = input.answer ?? '';
    const snap = { ...entry.record, ...(entry.record.options ? { options: [...entry.record.options] } : {}) };
    this.onResolved?.(snap);
    entry.resolve(snap);
    return snap;
  }

  cancelWorkspace(wsKey: string): string[] {
    const cancelled: string[] = [];
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.record.workspaceKey !== wsKey) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      entry.record.status = 'cancelled';
      entry.record.resolvedAt = this.now();
      cancelled.push(id);
      const snap = { ...entry.record };
      this.onResolved?.(snap);
      entry.resolve(snap);
    }
    if (cancelled.length > 0) this.onCancelledWorkspace?.(wsKey, cancelled);
    return cancelled;
  }

  cancelAll(): string[] {
    const workspaces = new Set<string>();
    for (const entry of this.pending.values()) workspaces.add(entry.record.workspaceKey);
    const cancelled: string[] = [];
    for (const ws of workspaces) cancelled.push(...this.cancelWorkspace(ws));
    return cancelled;
  }
}
