// SQLite operations for agent sessions and tracked workspace objects.
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import { defaultPermissions } from '../policy.ts';
import {
  isFirstWaveAgentKind,
  type AgentPermissions,
  type CollabSession,
  type CrossWorkspaceMode,
  type ObjectKind,
  type ObjectOwner,
  type PermissionTier,
  type TrackedObject,
  validCollabId,
  workspaceKey,
} from '../types.ts';
import { toObject, toSession, type ObjectRow, type SessionRow, type StoreContext } from './schema.ts';

export interface RegisterSessionInput {
  sessionId?: string;
  /** Who may call tools as the session (CollabPrincipal). */
  principal: string;
  /** The principal that started the session's chain (sessionOrigin);
   * principal by default. */
  origin?: string;
  nodeId: string;
  workspaceId: string;
  agentKind: string;
  cwd: string;
  tier?: PermissionTier;
  crossWorkspace?: CrossWorkspaceMode;
  permissions?: AgentPermissions;
  effectivePermissions?: AgentPermissions;
  /** Its messages are delivered into its work (on unless false). */
  wakeEnabled?: boolean;
  chainId?: string;
  chainDepth?: number;
}

export interface BindObjectInput {
  objectId: string;
  objectKind: ObjectKind;
  nodeId: string;
  workspaceId: string;
  owner: ObjectOwner;
  createdBySession?: string;
  protected?: boolean;
  metadata?: Record<string, unknown>;
}

/** Registers an agent session bound to principal (the caller that
 * registers it); registering an existing id again is its own principal's
 * only: another's is refused (409 session_exists) and changes nothing. */
export function registerSession(ctx: StoreContext, input: RegisterSessionInput): CollabSession {
  if (!isFirstWaveAgentKind(input.agentKind)) {
    throw new Fail('unsupported_agent_kind', 400, `unsupported agent kind: ${input.agentKind}`);
  }
  if (!input.principal) throw new Fail('unauthenticated', 401, 'a session is bound to an authenticated caller');
  const ref = ctx.verifyWorkspace({ nodeId: input.nodeId, workspaceId: input.workspaceId });
  const wsKey = workspaceKey(ref);
  const sessionId = input.sessionId ?? `sess_${randomBytes(12).toString('hex')}`;
  if (!validCollabId(sessionId)) throw new Fail('invalid_session_id', 400, 'invalid sessionId');
  const now = ctx.now();
  const basePerms = input.permissions ?? defaultPermissions(wsKey, input.tier ?? 'standard', input.crossWorkspace ?? 'always_ask');
  const effPerms = input.effectivePermissions ?? basePerms;
  const db = ctx.open();
  const res = db.run(
    `INSERT INTO collab_sessions (
      session_id, hub_id, node_id, workspace_id, agent_kind, cwd, status,
      permissions_json, effective_permissions_json, wake_enabled, chain_id, chain_depth, created_at, updated_at, principal, origin
    ) VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id) DO UPDATE SET
      cwd = excluded.cwd,
      status = 'idle',
      permissions_json = excluded.permissions_json,
      effective_permissions_json = excluded.effective_permissions_json,
      updated_at = excluded.updated_at
    WHERE collab_sessions.principal = excluded.principal AND collab_sessions.hub_id = excluded.hub_id`,
    sessionId,
    ref.hubId,
    ref.nodeId,
    ref.workspaceId,
    input.agentKind,
    input.cwd,
    JSON.stringify(basePerms),
    JSON.stringify(effPerms),
    input.wakeEnabled === false ? 0 : 1,
    input.chainId ?? null,
    input.chainDepth ?? 0,
    now,
    now,
    input.principal,
    input.origin ?? input.principal,
  );
  if (Number(res.changes) === 0) throw new Fail('session_exists', 409, 'the session id belongs to another caller');
  return getSession(ctx, sessionId)!;
}

export function sessionPrincipal(ctx: StoreContext, sessionId: string): string | undefined {
  const db = ctx.open();
  return db.get<{ principal: string }>('SELECT principal FROM collab_sessions WHERE session_id = ? AND hub_id = ?', sessionId, ctx.hubId())
    ?.principal;
}

export function sessionOrigin(ctx: StoreContext, sessionId: string): string | undefined {
  const db = ctx.open();
  return db.get<{ origin: string }>('SELECT origin FROM collab_sessions WHERE session_id = ? AND hub_id = ?', sessionId, ctx.hubId())
    ?.origin;
}

export function getSession(ctx: StoreContext, sessionId: string): CollabSession | undefined {
  const db = ctx.open();
  const row = db.get<SessionRow>('SELECT * FROM collab_sessions WHERE session_id = ? AND hub_id = ?', sessionId, ctx.hubId());
  return row ? toSession(row) : undefined;
}

export function listSessions(
  ctx: StoreContext,
  filter?: { nodeId?: string; workspaceId?: string; includeClosed?: boolean },
): CollabSession[] {
  const db = ctx.open();
  const clauses = ['hub_id = ?'];
  const params: Array<string | number> = [ctx.hubId()];
  if (filter?.nodeId) {
    clauses.push('node_id = ?');
    params.push(filter.nodeId);
  }
  if (filter?.workspaceId) {
    clauses.push('workspace_id = ?');
    params.push(filter.workspaceId);
  }
  if (!filter?.includeClosed) {
    clauses.push("status != 'closed'");
  }
  const rows = db.all<SessionRow>(`SELECT * FROM collab_sessions WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`, ...params);
  return rows.map((r) => toSession(r));
}

export function setSessionWake(ctx: StoreContext, sessionId: string, enabled: boolean): CollabSession {
  const existing = getSession(ctx, sessionId);
  if (!existing) throw new Fail('session_not_found', 404, 'agent session not found');
  const db = ctx.open();
  db.run('UPDATE collab_sessions SET wake_enabled = ?, updated_at = ? WHERE session_id = ?', enabled ? 1 : 0, ctx.now(), sessionId);
  return getSession(ctx, sessionId)!;
}

/** Whether an agent stopped sessionId's chat (stop_agent), so that a
 * message may resume it: a chat the user stopped stays stopped. */
export function agentStopped(ctx: StoreContext, sessionId: string): boolean {
  const row = ctx.open().get<{ s: number }>('SELECT agent_stopped AS s FROM collab_sessions WHERE session_id = ?', sessionId);
  return row?.s === 1;
}

export function setAgentStopped(ctx: StoreContext, sessionId: string, on: boolean): void {
  ctx.open().run('UPDATE collab_sessions SET agent_stopped = ? WHERE session_id = ?', on ? 1 : 0, sessionId);
}

/** When sessionId's agent last asked its collaboration server for its
 * tools since it started; 0 for not yet. */
export function mcpAttachedAt(ctx: StoreContext, sessionId: string): number {
  const row = ctx.open().get<{ at: number }>('SELECT mcp_attached_at AS at FROM collab_sessions WHERE session_id = ?', sessionId);
  return Number(row?.at ?? 0);
}

export function setMcpAttachedAt(ctx: StoreContext, sessionId: string, at: number): void {
  ctx.open().run('UPDATE collab_sessions SET mcp_attached_at = ? WHERE session_id = ?', at, sessionId);
}

/** Forgets the workspace's row (its switches are the defaults again) and
 * the objects bound to it. */
export function deleteWorkspace(ctx: StoreContext, nodeId: string, workspaceId: string): boolean {
  const ref = ctx.verifyWorkspace({ nodeId, workspaceId });
  const db = ctx.open();
  return db.update(() => {
    db.run(
      "DELETE FROM collab_objects WHERE hub_id = ? AND node_id = ? AND workspace_id = ? AND object_kind != 'agent'",
      ref.hubId,
      ref.nodeId,
      ref.workspaceId,
    );
    const res = db.run(
      'DELETE FROM collab_workspaces WHERE hub_id = ? AND node_id = ? AND workspace_id = ?',
      ref.hubId,
      ref.nodeId,
      ref.workspaceId,
    );
    return Number(res.changes) > 0;
  });
}

export function setSessionPermissions(
  ctx: StoreContext,
  sessionId: string,
  patch: { tier?: PermissionTier; crossWorkspace?: CrossWorkspaceMode; permissions?: AgentPermissions },
): CollabSession {
  const existing = getSession(ctx, sessionId);
  if (!existing) throw new Fail('session_not_found', 404, 'agent session not found');
  const nextPerms: AgentPermissions =
    patch.permissions ??
    defaultPermissions(
      existing.workspaceKey,
      patch.tier ?? existing.permissions.tier,
      patch.crossWorkspace ?? existing.permissions.crossWorkspace,
    );
  const db = ctx.open();
  db.run(
    'UPDATE collab_sessions SET permissions_json = ?, effective_permissions_json = ?, updated_at = ? WHERE session_id = ?',
    JSON.stringify(nextPerms),
    JSON.stringify(nextPerms),
    ctx.now(),
    sessionId,
  );
  return getSession(ctx, sessionId)!;
}

export function setSessionStatus(ctx: StoreContext, sessionId: string, status: CollabSession['status']): void {
  const db = ctx.open();
  db.run('UPDATE collab_sessions SET status = ?, updated_at = ? WHERE session_id = ?', status, ctx.now(), sessionId);
}

export function deleteSession(ctx: StoreContext, sessionId: string): boolean {
  const db = ctx.open();
  const res = db.run(
    'UPDATE collab_sessions SET status = ?, updated_at = ? WHERE session_id = ? AND hub_id = ?',
    'closed',
    ctx.now(),
    sessionId,
    ctx.hubId(),
  );
  return Number(res.changes) > 0;
}

/** Removes sessions closed before cutoff, with their agent objects: a
 * closed session is kept as long as a message (MESSAGE_RETENTION_MS), then
 * goes. */
export function pruneClosedSessions(ctx: StoreContext, cutoff: number): number {
  const db = ctx.open();
  return db.update(() => {
    const old = "SELECT session_id FROM collab_sessions WHERE status = 'closed' AND updated_at < ? AND hub_id = ?";
    db.run(`DELETE FROM collab_objects WHERE object_kind = 'agent' AND object_id IN (${old})`, cutoff, ctx.hubId());
    const res = db.run("DELETE FROM collab_sessions WHERE status = 'closed' AND updated_at < ? AND hub_id = ?", cutoff, ctx.hubId());
    return Number(res.changes);
  });
}

export function bindObject(ctx: StoreContext, input: BindObjectInput): TrackedObject {
  const ref = ctx.verifyWorkspace({ nodeId: input.nodeId, workspaceId: input.workspaceId });
  const now = ctx.now();
  const db = ctx.open();
  db.run(
    `INSERT INTO collab_objects (
      object_id, object_kind, hub_id, node_id, workspace_id, owner, created_by_session, protected, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (object_id) DO UPDATE SET
      object_kind = excluded.object_kind,
      node_id = excluded.node_id,
      workspace_id = excluded.workspace_id,
      owner = excluded.owner,
      protected = excluded.protected,
      metadata_json = excluded.metadata_json`,
    input.objectId,
    input.objectKind,
    ref.hubId,
    ref.nodeId,
    ref.workspaceId,
    input.owner,
    input.createdBySession ?? null,
    input.protected ? 1 : 0,
    JSON.stringify(input.metadata ?? {}),
    now,
  );
  return getObject(ctx, input.objectId)!;
}

export function getObject(ctx: StoreContext, objectId: string): TrackedObject | undefined {
  const db = ctx.open();
  const row = db.get<ObjectRow>('SELECT * FROM collab_objects WHERE object_id = ? AND hub_id = ?', objectId, ctx.hubId());
  return row ? toObject(row) : undefined;
}

export function listObjects(
  ctx: StoreContext,
  filter?: { nodeId?: string; workspaceId?: string; objectKind?: ObjectKind },
): TrackedObject[] {
  const db = ctx.open();
  const clauses = ['hub_id = ?'];
  const params: Array<string> = [ctx.hubId()];
  if (filter?.nodeId) {
    clauses.push('node_id = ?');
    params.push(filter.nodeId);
  }
  if (filter?.workspaceId) {
    clauses.push('workspace_id = ?');
    params.push(filter.workspaceId);
  }
  if (filter?.objectKind) {
    clauses.push('object_kind = ?');
    params.push(filter.objectKind);
  }
  const rows = db.all<ObjectRow>(`SELECT * FROM collab_objects WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`, ...params);
  return rows.map((r) => toObject(r));
}

export function removeObject(ctx: StoreContext, objectId: string): void {
  const db = ctx.open();
  db.run('DELETE FROM collab_objects WHERE object_id = ? AND hub_id = ?', objectId, ctx.hubId());
}
