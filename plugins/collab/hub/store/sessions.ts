// @state collaboration-sessions | Hub, workspace and authenticated session | transfer, close or workspace removal | follow the committed successor and child links | prune expired closed sessions with their agent objects | Collaboration session ownership
// @state-input collaboration-workspaces | Removing a workspace ends its sessions
import { randomBytes } from 'node:crypto';
import { OWNER_USER } from '../../../../backend/plugin-api/access.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import {
  isFirstWaveAgentKind,
  type CollabMessage,
  type CollabSession,
  type ObjectKind,
  type ObjectOwner,
  type SupersedeSessionInput,
  type TrackedObject,
  validCollabId,
} from '../../shared/types.ts';
import { pruneExpiredMessages } from './messages.ts';
import { toMessage, toObject, toSession, type MessageRow, type ObjectRow, type SessionRow, type StoreContext } from './schema.ts';

export interface RegisterSessionInput {
  sessionId?: string;
  /** Who may call tools as the session (CollabPrincipal). */
  principal: string;
  /** The principal that started the session's chain (sessionOrigin);
   * principal by default. */
  origin?: string;
  /** Authenticated hub user who owns this session's trust pool (defaults to OWNER_USER). */
  ownerUser?: string;
  nodeId: string;
  workspaceId: string;
  agentKind: string;
  cwd: string;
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
  const sessionId = input.sessionId ?? `sess_${randomBytes(12).toString('hex')}`;
  if (!validCollabId(sessionId)) throw new Fail('invalid_session_id', 400, 'invalid sessionId');
  const now = ctx.now();
  const ownerUser = input.ownerUser?.trim() || OWNER_USER;
  const db = ctx.open();
  const res = db.run(
    `INSERT INTO collab_sessions (
      session_id, hub_id, node_id, workspace_id, agent_kind, cwd, status,
      permissions_json, effective_permissions_json, wake_enabled, chain_id, chain_depth, created_at, updated_at, principal, origin, owner_user
    ) VALUES (?, ?, ?, ?, ?, ?, 'idle', '{}', '{}', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id) DO UPDATE SET
      cwd = excluded.cwd,
      status = 'idle',
      updated_at = excluded.updated_at
    WHERE collab_sessions.principal = excluded.principal AND collab_sessions.hub_id = excluded.hub_id`,
    sessionId,
    ref.hubId,
    ref.nodeId,
    ref.workspaceId,
    input.agentKind,
    input.cwd,
    input.wakeEnabled === false ? 0 : 1,
    input.chainId ?? null,
    input.chainDepth ?? 0,
    now,
    now,
    input.principal,
    input.origin ?? input.principal,
    ownerUser,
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

/** Removes non-agent objects bound to a removed node, including any created in
 * implicit workspaces that never had an explicit `collab_workspaces` row. */
export function forgetNodeObjects(ctx: StoreContext, nodeId: string): void {
  const db = ctx.open();
  db.run("DELETE FROM collab_objects WHERE hub_id = ? AND node_id = ? AND object_kind != 'agent'", ctx.hubId(), nodeId);
}

/** Distinct owner_user values of active (or all) sessions in a workspace. */
export function sessionOwnersInWorkspace(ctx: StoreContext, nodeId: string, workspaceId: string): Set<string> {
  const rows = ctx
    .open()
    .all<{ owner_user: string }>(
      "SELECT DISTINCT owner_user FROM collab_sessions WHERE hub_id = ? AND node_id = ? AND workspace_id = ? AND status != 'closed'",
      ctx.hubId(),
      nodeId,
      workspaceId,
    );
  return new Set(rows.map((r) => r.owner_user || OWNER_USER));
}

/** Lists all superseded session links (fromSessionId -> toSessionId) on this hub. */
export function listSuperseded(ctx: StoreContext, nodeId?: string): Array<{ fromSessionId: string; toSessionId: string; nodeId: string }> {
  const db = ctx.open();
  const rows = nodeId
    ? db.all<{ session_id: string; superseded_by: string; node_id: string }>(
        'SELECT session_id, superseded_by, node_id FROM collab_sessions WHERE hub_id = ? AND node_id = ? AND superseded_by IS NOT NULL',
        ctx.hubId(),
        nodeId,
      )
    : db.all<{ session_id: string; superseded_by: string; node_id: string }>(
        'SELECT session_id, superseded_by, node_id FROM collab_sessions WHERE hub_id = ? AND superseded_by IS NOT NULL',
        ctx.hubId(),
      );
  return rows.map((r) => ({ fromSessionId: r.session_id, toSessionId: r.superseded_by, nodeId: r.node_id }));
}

/** Resolves any supersession chain starting at sessionId (max 16 hops, cycle-checked). */
export function resolveActiveSessionId(ctx: StoreContext, sessionId: string, maxHops = 16): { targetId: string; redirectedFrom?: string } {
  const db = ctx.open();
  const hub = ctx.hubId();
  let cur = sessionId;
  const visited = new Set<string>([cur]);
  let hops = 0;
  while (hops < maxHops) {
    const row = db.get<{ superseded_by: string | null }>(
      'SELECT superseded_by FROM collab_sessions WHERE session_id = ? AND hub_id = ?',
      cur,
      hub,
    );
    const next = row?.superseded_by;
    if (!next) return hops === 0 ? { targetId: cur } : { targetId: cur, redirectedFrom: sessionId };
    if (visited.has(next)) {
      throw new Fail('supersession_cycle', 409, 'session supersession chain contains a cycle');
    }
    visited.add(next);
    cur = next;
    hops++;
  }
  const tail = db.get<{ superseded_by: string | null }>(
    'SELECT superseded_by FROM collab_sessions WHERE session_id = ? AND hub_id = ?',
    cur,
    hub,
  );
  if (tail?.superseded_by) {
    throw new Fail('supersession_cycle', 409, 'session supersession chain exceeded maximum depth');
  }
  return { targetId: cur, redirectedFrom: sessionId };
}

export interface SupersedeTxResult {
  from: CollabSession;
  to: CollabSession;
  idempotent: boolean;
  reparentedChildren: string[];
  redirectedMessages: CollabMessage[];
}

/** Atomically supersedes fromSessionId with toSessionId: marks from closed +
 * superseded_by (single successor; idempotent on same target; already_superseded
 * on a different target), reparents child collab_objects, and redirects queued
 * messages to toSessionId. Same ownerUser only. */
export function supersedeSessionTx(ctx: StoreContext, input: SupersedeSessionInput): SupersedeTxResult {
  if (!validCollabId(input.fromSessionId) || !validCollabId(input.toSessionId)) {
    throw new Fail('invalid_session_id', 400, 'invalid sessionId');
  }
  if (input.fromSessionId === input.toSessionId) {
    throw new Fail('invalid_params', 400, 'cannot supersede a session with itself');
  }
  const db = ctx.open();
  const hub = ctx.hubId();
  return db.update(() => {
    const from = getSession(ctx, input.fromSessionId);
    if (!from) throw new Fail('session_not_found', 404, 'source session not found');
    const to = getSession(ctx, input.toSessionId);
    if (!to) throw new Fail('session_not_found', 404, 'target session not found');
    if (from.ownerUser !== to.ownerUser) {
      throw new Fail('workspace_unreachable', 403, 'cannot supersede a session across different users');
    }
    if (from.supersededBy) {
      if (from.supersededBy === to.sessionId) {
        return { from, to, idempotent: true, reparentedChildren: [], redirectedMessages: [] };
      }
      throw new Fail('already_superseded', 409, `session ${from.sessionId} was already superseded by ${from.supersededBy}`);
    }
    if (to.status === 'closed' || to.supersededBy) {
      throw new Fail('recipient_not_found', 409, 'target session is already closed or superseded');
    }
    // Guard against creating a cycle (e.g. toSessionId already superseded by an ancestor of fromSessionId).
    const resolvedTo = resolveActiveSessionId(ctx, to.sessionId);
    if (resolvedTo.targetId === from.sessionId) {
      throw new Fail('supersession_cycle', 409, 'supersession would create a cycle');
    }

    const now = ctx.now();
    const supersededAt = new Date(now).toISOString();
    db.run(
      "UPDATE collab_sessions SET status = 'closed', superseded_by = ?, superseded_at = ?, updated_at = ? WHERE session_id = ? AND hub_id = ?",
      to.sessionId,
      supersededAt,
      now,
      from.sessionId,
      hub,
    );
    db.run(
      'UPDATE collab_sessions SET supersedes = COALESCE(supersedes, ?), updated_at = ? WHERE session_id = ? AND hub_id = ?',
      from.sessionId,
      now,
      to.sessionId,
      hub,
    );

    const childRows = db.all<{ object_id: string; object_kind: string }>(
      'SELECT object_id, object_kind FROM collab_objects WHERE hub_id = ? AND created_by_session = ? AND object_id != ?',
      hub,
      from.sessionId,
      from.sessionId,
    );
    const reparentedChildren = childRows.filter((r) => r.object_kind === 'agent').map((r) => r.object_id);
    if (childRows.length > 0) {
      db.run(
        'UPDATE collab_objects SET created_by_session = ? WHERE hub_id = ? AND created_by_session = ? AND object_id != ?',
        to.sessionId,
        hub,
        from.sessionId,
        from.sessionId,
      );
    }

    pruneExpiredMessages(ctx);
    const queuedRows = db.all<MessageRow>(
      "SELECT * FROM collab_messages WHERE hub_id = ? AND to_session_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC",
      hub,
      from.sessionId,
    );
    const redirectedMessages: CollabMessage[] = [];
    for (const row of queuedRows) {
      if (row.delivery_id) {
        const dup = db.get<{ id: string }>(
          'SELECT id FROM collab_messages WHERE to_session_id = ? AND delivery_id = ?',
          to.sessionId,
          row.delivery_id,
        );
        if (dup) {
          db.run("UPDATE collab_messages SET status = 'withdrawn' WHERE id = ?", row.id);
          continue;
        }
      }
      const orig = row.redirected_from || from.sessionId;
      db.run(
        'UPDATE collab_messages SET to_session_id = ?, to_workspace_key = ?, redirected_from = ? WHERE id = ?',
        to.sessionId,
        to.workspaceKey,
        orig,
        row.id,
      );
      const updated = db.get<MessageRow>('SELECT * FROM collab_messages WHERE id = ?', row.id);
      if (updated) redirectedMessages.push(toMessage(updated));
    }

    return {
      from: getSession(ctx, from.sessionId)!,
      to: getSession(ctx, to.sessionId)!,
      idempotent: false,
      reparentedChildren,
      redirectedMessages,
    };
  });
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

/** When the oldest closed session kept was closed. */
export function oldestClosedSessionAt(ctx: StoreContext): number | undefined {
  const row = ctx
    .open()
    .get<{ oldest: number | null }>(
      "SELECT MIN(updated_at) AS oldest FROM collab_sessions WHERE status = 'closed' AND hub_id = ?",
      ctx.hubId(),
    );
  return row?.oldest === null || row?.oldest === undefined ? undefined : Number(row.oldest);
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
