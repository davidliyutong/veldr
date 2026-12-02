// SQLite state for Agent Collaboration: hub identity, per-workspace toggles,
// agent sessions, object ownership bindings, bounded 7-day mailbox, wake audit
// records, and managed config release history.
// Uses #shared/store/openShared (hub-<host>.db) or an in-memory SQLite DB when
// no settings path exists.
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DB, openShared } from '#shared/store/index.ts';
import { LAYOUT } from '#shared/store/shared.ts';
import { Fail } from '#kernel/fail.ts';
import { defaultPermissions } from './policy.ts';
import {
  isFirstWaveAgentKind,
  MAILBOX_RETENTION_MS,
  MAX_MESSAGE_BYTES,
  MAX_MESSAGES_PER_MAILBOX,
  type AgentPermissions,
  type CollabSession,
  type CrossWorkspaceMode,
  type ExecutableMcpEntry,
  type FirstWaveAgentKind,
  type MailboxMessage,
  type ManagedConfigRelease,
  type NodeConfigActivation,
  type ObjectKind,
  type ObjectOwner,
  type PermissionTier,
  type TrackedObject,
  type WakeRecord,
  type WakeStatus,
  type WorkspaceRef,
  type WorkspaceState,
  validCollabId,
  workspaceKey,
} from './types.ts';

const MIGRATIONS: readonly string[] = [
  `CREATE TABLE collab_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE collab_workspaces (
    hub_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    mcp_enabled INTEGER NOT NULL DEFAULT 0,
    managed_config_enabled INTEGER NOT NULL DEFAULT 0,
    cross_workspace_mode TEXT NOT NULL DEFAULT 'always_ask',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (hub_id, node_id, workspace_id)
  );
  CREATE TABLE collab_sessions (
    session_id TEXT PRIMARY KEY,
    hub_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    agent_kind TEXT NOT NULL,
    cwd TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'idle',
    permissions_json TEXT NOT NULL,
    effective_permissions_json TEXT NOT NULL,
    wake_enabled INTEGER NOT NULL DEFAULT 0,
    chain_id TEXT,
    chain_depth INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX collab_sessions_ws ON collab_sessions (hub_id, node_id, workspace_id);
  CREATE TABLE collab_objects (
    object_id TEXT PRIMARY KEY,
    object_kind TEXT NOT NULL,
    hub_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    created_by_session TEXT,
    protected INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX collab_objects_ws ON collab_objects (hub_id, node_id, workspace_id);
  CREATE TABLE collab_messages (
    id TEXT PRIMARY KEY,
    hub_id TEXT NOT NULL,
    delivery_id TEXT,
    chain_id TEXT NOT NULL,
    reply_to TEXT,
    from_session_id TEXT NOT NULL,
    from_workspace_key TEXT NOT NULL,
    to_session_id TEXT NOT NULL,
    to_workspace_key TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    body_bytes INTEGER NOT NULL,
    effective_permissions_json TEXT NOT NULL,
    read_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX collab_messages_dedup ON collab_messages (to_session_id, delivery_id) WHERE delivery_id IS NOT NULL;
  CREATE INDEX collab_messages_to ON collab_messages (to_session_id, created_at);
  CREATE INDEX collab_messages_created ON collab_messages (created_at);
  CREATE INDEX collab_messages_chain ON collab_messages (chain_id, created_at);
  CREATE TABLE collab_wakes (
    id TEXT PRIMARY KEY,
    delivery_id TEXT NOT NULL,
    chain_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    source_session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE UNIQUE INDEX collab_wakes_dedup ON collab_wakes (target_session_id, delivery_id);
  CREATE INDEX collab_wakes_chain ON collab_wakes (chain_id, status);
  CREATE INDEX collab_wakes_target ON collab_wakes (target_session_id, status);
  CREATE TABLE collab_config_releases (
    version TEXT PRIMARY KEY,
    commit_sha TEXT NOT NULL,
    bundle_digest TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    has_executable_mcp INTEGER NOT NULL DEFAULT 0,
    executable_mcp_json TEXT NOT NULL DEFAULT '[]',
    publisher TEXT NOT NULL DEFAULT '',
    confirmed INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE collab_node_activations (
    node_id TEXT PRIMARY KEY,
    active_version TEXT,
    active_path TEXT,
    retained_versions_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
  );`,
  // The caller a session is bound to (CollabPrincipal); sessions of before
  // are bound to none, so no caller can use them until registered again.
  `ALTER TABLE collab_sessions ADD COLUMN principal TEXT NOT NULL DEFAULT '';`,
  // The principal that started a session's chain (sessionOrigin): the
  // registering caller of a session registered over HTTP, its spawner's
  // origin for one start_agent spawned; spawned sessions of before have
  // none, so they reach no owner's browser.
  `ALTER TABLE collab_sessions ADD COLUMN origin TEXT NOT NULL DEFAULT '';
   UPDATE collab_sessions SET origin = principal WHERE principal NOT LIKE 'node:%';`,
];

function openMemoryDB(): DB {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const step of LAYOUT) sqlite.exec(step);
  for (const step of MIGRATIONS) sqlite.exec(step);
  return new DB({ sqlite, readOnly: false, version: LAYOUT.length, depth: 0, statements: new Map() });
}

export interface CollabStoreOptions {
  /** Absolute path to the hub shared SQLite DB, or empty for in-memory. */
  dbPath?: string;
  /** Fixed hub ID (for tests); otherwise persisted in collab_meta. */
  hubId?: string;
  /** Clock in ms (for deterministic retention tests). */
  now?: () => number;
}

export interface SendMessageInput {
  deliveryId?: string;
  chainId: string;
  replyTo?: string;
  fromSessionId: string;
  fromWorkspaceKey: string;
  toSessionId: string;
  toWorkspaceKey: string;
  subject?: string;
  body: string;
  effectivePermissions: AgentPermissions;
}

export interface SendMessageResult {
  message: MailboxMessage;
  deduplicated: boolean;
  evicted: number;
  prunedExpired: number;
}

interface WorkspaceRow {
  hub_id: string;
  node_id: string;
  workspace_id: string;
  mcp_enabled: number;
  managed_config_enabled: number;
  cross_workspace_mode: string;
  updated_at: number;
}

interface SessionRow {
  session_id: string;
  hub_id: string;
  node_id: string;
  workspace_id: string;
  agent_kind: string;
  cwd: string;
  status: string;
  permissions_json: string;
  effective_permissions_json: string;
  wake_enabled: number;
  chain_id: string | null;
  chain_depth: number;
  created_at: number;
  updated_at: number;
  principal: string;
  origin: string;
}

interface ObjectRow {
  object_id: string;
  object_kind: string;
  hub_id: string;
  node_id: string;
  workspace_id: string;
  owner: string;
  created_by_session: string | null;
  protected: number;
  metadata_json: string;
  created_at: number;
}

interface MessageRow {
  id: string;
  hub_id: string;
  delivery_id: string | null;
  chain_id: string;
  reply_to: string | null;
  from_session_id: string;
  from_workspace_key: string;
  to_session_id: string;
  to_workspace_key: string;
  subject: string;
  body: string;
  body_bytes: number;
  effective_permissions_json: string;
  read_at: number | null;
  created_at: number;
}

interface WakeRow {
  id: string;
  delivery_id: string;
  chain_id: string;
  target_session_id: string;
  source_session_id: string;
  message_id: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
}

interface ReleaseRow {
  version: string;
  commit_sha: string;
  bundle_digest: string;
  summary: string;
  has_executable_mcp: number;
  executable_mcp_json: string;
  publisher: string;
  confirmed: number;
  file_count: number;
  created_at: number;
}

interface ActivationRow {
  node_id: string;
  active_version: string | null;
  active_path: string | null;
  retained_versions_json: string;
  updated_at: number;
}

export class CollabStore {
  private readonly dbPath: string;
  private readonly fixedHubId?: string;
  private readonly now: () => number;
  private db: DB | null = null;
  private cachedHubId: string | null = null;

  constructor(opts: CollabStoreOptions = {}) {
    this.dbPath = opts.dbPath ?? '';
    this.fixedHubId = opts.hubId;
    this.now = opts.now ?? Date.now;
  }

  private open(): DB {
    if (this.db && !this.db.closed) return this.db;
    if (this.dbPath) {
      const db = openShared(this.dbPath);
      if (!db.readOnly) db.migrate('collab', MIGRATIONS);
      this.db = db;
    } else {
      this.db = openMemoryDB();
    }
    return this.db;
  }

  close(): void {
    if (this.db && !this.db.closed) this.db.close();
    this.db = null;
  }

  /** Stable Hub identifier verified on every workspace ref. */
  hubId(): string {
    if (this.fixedHubId) return this.fixedHubId;
    if (this.cachedHubId) return this.cachedHubId;
    const db = this.open();
    const row = db.get<{ value: string }>('SELECT value FROM collab_meta WHERE key = ?', 'hub_id');
    if (row?.value) {
      this.cachedHubId = row.value;
      return row.value;
    }
    const generated = `hub_${randomBytes(12).toString('hex')}`;
    if (!db.readOnly) {
      db.run('INSERT OR IGNORE INTO collab_meta (key, value) VALUES (?, ?)', 'hub_id', generated);
    }
    const saved = db.get<{ value: string }>('SELECT value FROM collab_meta WHERE key = ?', 'hub_id')?.value ?? generated;
    this.cachedHubId = saved;
    return saved;
  }

  /** Verifies that a workspace ref belongs to this Hub and has valid IDs. */
  verifyWorkspace(ref: { hubId?: string; nodeId: string; workspaceId: string }): WorkspaceRef {
    const ownHub = this.hubId();
    if (ref.hubId && ref.hubId !== ownHub) {
      throw new Fail('workspace_hub_mismatch', 403, 'workspace hubId does not match this hub');
    }
    if (!validCollabId(ref.nodeId) || !validCollabId(ref.workspaceId)) {
      throw new Fail('invalid_workspace', 400, 'invalid nodeId or workspaceId');
    }
    return { hubId: ownHub, nodeId: ref.nodeId, workspaceId: ref.workspaceId };
  }

  // --- Workspaces ---

  getWorkspace(
    nodeId: string,
    workspaceId: string,
    defaults: { mcpEnabled: boolean; managedConfigEnabled: boolean } = { mcpEnabled: false, managedConfigEnabled: false },
  ): WorkspaceState {
    const ref = this.verifyWorkspace({ nodeId, workspaceId });
    const db = this.open();
    const row = db.get<WorkspaceRow>(
      'SELECT * FROM collab_workspaces WHERE hub_id = ? AND node_id = ? AND workspace_id = ?',
      ref.hubId,
      ref.nodeId,
      ref.workspaceId,
    );
    if (!row) {
      return {
        hubId: ref.hubId,
        nodeId: ref.nodeId,
        workspaceId: ref.workspaceId,
        workspaceKey: workspaceKey(ref),
        mcpEnabled: defaults.mcpEnabled,
        managedConfigEnabled: defaults.managedConfigEnabled,
        crossWorkspaceMode: 'always_ask',
        explicit: false,
        updatedAt: 0,
      };
    }
    return this.toWorkspaceState(row);
  }

  listWorkspaces(): WorkspaceState[] {
    const db = this.open();
    const rows = db.all<WorkspaceRow>('SELECT * FROM collab_workspaces WHERE hub_id = ? ORDER BY node_id, workspace_id', this.hubId());
    return rows.map((r) => this.toWorkspaceState(r));
  }

  setWorkspace(
    nodeId: string,
    workspaceId: string,
    patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean; crossWorkspaceMode?: CrossWorkspaceMode },
    defaults: { mcpEnabled: boolean; managedConfigEnabled: boolean } = { mcpEnabled: false, managedConfigEnabled: false },
  ): { before: WorkspaceState; after: WorkspaceState } {
    const ref = this.verifyWorkspace({ nodeId, workspaceId });
    const db = this.open();
    return db.update(() => {
      const before = this.getWorkspace(ref.nodeId, ref.workspaceId, defaults);
      const mcpEnabled = patch.mcpEnabled ?? before.mcpEnabled;
      const managedConfigEnabled = patch.managedConfigEnabled ?? before.managedConfigEnabled;
      const crossWorkspaceMode = patch.crossWorkspaceMode ?? before.crossWorkspaceMode;
      const updatedAt = this.now();
      db.run(
        `INSERT INTO collab_workspaces (hub_id, node_id, workspace_id, mcp_enabled, managed_config_enabled, cross_workspace_mode, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (hub_id, node_id, workspace_id) DO UPDATE SET
           mcp_enabled = excluded.mcp_enabled,
           managed_config_enabled = excluded.managed_config_enabled,
           cross_workspace_mode = excluded.cross_workspace_mode,
           updated_at = excluded.updated_at`,
        ref.hubId,
        ref.nodeId,
        ref.workspaceId,
        mcpEnabled ? 1 : 0,
        managedConfigEnabled ? 1 : 0,
        crossWorkspaceMode,
        updatedAt,
      );
      const after: WorkspaceState = {
        hubId: ref.hubId,
        nodeId: ref.nodeId,
        workspaceId: ref.workspaceId,
        workspaceKey: workspaceKey(ref),
        mcpEnabled,
        managedConfigEnabled,
        crossWorkspaceMode,
        explicit: true,
        updatedAt,
      };
      return { before, after };
    });
  }

  private toWorkspaceState(row: WorkspaceRow): WorkspaceState {
    return {
      hubId: row.hub_id,
      nodeId: row.node_id,
      workspaceId: row.workspace_id,
      workspaceKey: `${row.hub_id}/${row.node_id}/${row.workspace_id}`,
      mcpEnabled: row.mcp_enabled === 1,
      managedConfigEnabled: row.managed_config_enabled === 1,
      crossWorkspaceMode: row.cross_workspace_mode === 'full_access' ? 'full_access' : 'always_ask',
      explicit: true,
      updatedAt: Number(row.updated_at),
    };
  }

  // --- Sessions ---

  /** Registers an agent session bound to principal (the caller that
   * registers it); registering an existing id again is its own principal's
   * only: another's is refused (409 session_exists) and changes nothing. */
  registerSession(input: {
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
    wakeEnabled?: boolean;
    chainId?: string;
    chainDepth?: number;
  }): CollabSession {
    if (!isFirstWaveAgentKind(input.agentKind)) {
      throw new Fail('unsupported_agent_kind', 400, `unsupported agent kind: ${input.agentKind}`);
    }
    if (!input.principal) throw new Fail('unauthenticated', 401, 'a session is bound to an authenticated caller');
    const ref = this.verifyWorkspace({ nodeId: input.nodeId, workspaceId: input.workspaceId });
    const wsKey = workspaceKey(ref);
    const sessionId = input.sessionId ?? `sess_${randomBytes(12).toString('hex')}`;
    if (!validCollabId(sessionId)) throw new Fail('invalid_session_id', 400, 'invalid sessionId');
    const now = this.now();
    const basePerms = input.permissions ?? defaultPermissions(wsKey, input.tier ?? 'standard', input.crossWorkspace ?? 'always_ask');
    const effPerms = input.effectivePermissions ?? basePerms;
    const db = this.open();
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
      input.wakeEnabled ? 1 : 0,
      input.chainId ?? null,
      input.chainDepth ?? 0,
      now,
      now,
      input.principal,
      input.origin ?? input.principal,
    );
    if (Number(res.changes) === 0) throw new Fail('session_exists', 409, 'the session id belongs to another caller');
    return this.getSession(sessionId)!;
  }

  /** The caller a session is bound to; undefined for an unknown session and
   * "" for one registered before sessions were bound (usable by none). */
  sessionPrincipal(sessionId: string): string | undefined {
    const db = this.open();
    return db.get<{ principal: string }>(
      'SELECT principal FROM collab_sessions WHERE session_id = ? AND hub_id = ?',
      sessionId,
      this.hubId(),
    )?.principal;
  }

  /** The principal that started a session's chain: the caller that
   * registered it, or for a session start_agent spawned its spawner's
   * origin; "" for none (spawned before origins were kept). */
  sessionOrigin(sessionId: string): string | undefined {
    const db = this.open();
    return db.get<{ origin: string }>('SELECT origin FROM collab_sessions WHERE session_id = ? AND hub_id = ?', sessionId, this.hubId())
      ?.origin;
  }

  getSession(sessionId: string): CollabSession | undefined {
    const db = this.open();
    const row = db.get<SessionRow>('SELECT * FROM collab_sessions WHERE session_id = ? AND hub_id = ?', sessionId, this.hubId());
    return row ? this.toSession(row) : undefined;
  }

  listSessions(filter?: { nodeId?: string; workspaceId?: string; includeClosed?: boolean }): CollabSession[] {
    const db = this.open();
    const clauses = ['hub_id = ?'];
    const params: Array<string | number> = [this.hubId()];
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
    return rows.map((r) => this.toSession(r));
  }

  setSessionWake(sessionId: string, enabled: boolean): CollabSession {
    const existing = this.getSession(sessionId);
    if (!existing) throw new Fail('session_not_found', 404, 'agent session not found');
    const db = this.open();
    db.run('UPDATE collab_sessions SET wake_enabled = ?, updated_at = ? WHERE session_id = ?', enabled ? 1 : 0, this.now(), sessionId);
    return this.getSession(sessionId)!;
  }

  setSessionPermissions(
    sessionId: string,
    patch: { tier?: PermissionTier; crossWorkspace?: CrossWorkspaceMode; permissions?: AgentPermissions },
  ): CollabSession {
    const existing = this.getSession(sessionId);
    if (!existing) throw new Fail('session_not_found', 404, 'agent session not found');
    const nextPerms: AgentPermissions =
      patch.permissions ??
      defaultPermissions(
        existing.workspaceKey,
        patch.tier ?? existing.permissions.tier,
        patch.crossWorkspace ?? existing.permissions.crossWorkspace,
      );
    const db = this.open();
    db.run(
      'UPDATE collab_sessions SET permissions_json = ?, effective_permissions_json = ?, updated_at = ? WHERE session_id = ?',
      JSON.stringify(nextPerms),
      JSON.stringify(nextPerms),
      this.now(),
      sessionId,
    );
    return this.getSession(sessionId)!;
  }

  setSessionStatus(sessionId: string, status: CollabSession['status']): void {
    const db = this.open();
    db.run('UPDATE collab_sessions SET status = ?, updated_at = ? WHERE session_id = ?', status, this.now(), sessionId);
  }

  deleteSession(sessionId: string): boolean {
    const db = this.open();
    const res = db.run(
      'UPDATE collab_sessions SET status = ?, updated_at = ? WHERE session_id = ? AND hub_id = ?',
      'closed',
      this.now(),
      sessionId,
      this.hubId(),
    );
    return Number(res.changes) > 0;
  }

  private toSession(row: SessionRow): CollabSession {
    return {
      sessionId: row.session_id,
      hubId: row.hub_id,
      nodeId: row.node_id,
      workspaceId: row.workspace_id,
      workspaceKey: `${row.hub_id}/${row.node_id}/${row.workspace_id}`,
      agentKind: row.agent_kind as FirstWaveAgentKind,
      cwd: row.cwd,
      status: row.status as CollabSession['status'],
      permissions: JSON.parse(row.permissions_json) as AgentPermissions,
      effectivePermissions: JSON.parse(row.effective_permissions_json) as AgentPermissions,
      wakeEnabled: row.wake_enabled === 1,
      ...(row.chain_id ? { chainId: row.chain_id } : {}),
      chainDepth: Number(row.chain_depth),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // --- Tracked Objects (Workspace Ownership) ---

  bindObject(input: {
    objectId: string;
    objectKind: ObjectKind;
    nodeId: string;
    workspaceId: string;
    owner: ObjectOwner;
    createdBySession?: string;
    protected?: boolean;
    metadata?: Record<string, unknown>;
  }): TrackedObject {
    const ref = this.verifyWorkspace({ nodeId: input.nodeId, workspaceId: input.workspaceId });
    const now = this.now();
    const db = this.open();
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
    return this.getObject(input.objectId)!;
  }

  getObject(objectId: string): TrackedObject | undefined {
    const db = this.open();
    const row = db.get<ObjectRow>('SELECT * FROM collab_objects WHERE object_id = ? AND hub_id = ?', objectId, this.hubId());
    return row ? this.toObject(row) : undefined;
  }

  listObjects(filter?: { nodeId?: string; workspaceId?: string; objectKind?: ObjectKind }): TrackedObject[] {
    const db = this.open();
    const clauses = ['hub_id = ?'];
    const params: Array<string> = [this.hubId()];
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
    return rows.map((r) => this.toObject(r));
  }

  removeObject(objectId: string): void {
    const db = this.open();
    db.run('DELETE FROM collab_objects WHERE object_id = ? AND hub_id = ?', objectId, this.hubId());
  }

  private toObject(row: ObjectRow): TrackedObject {
    return {
      objectId: row.object_id,
      objectKind: row.object_kind as ObjectKind,
      hubId: row.hub_id,
      nodeId: row.node_id,
      workspaceId: row.workspace_id,
      workspaceKey: `${row.hub_id}/${row.node_id}/${row.workspace_id}`,
      owner: row.owner as ObjectOwner,
      ...(row.created_by_session ? { createdBySession: row.created_by_session } : {}),
      protected: row.protected === 1,
      metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
      createdAt: Number(row.created_at),
    };
  }

  // --- Mailbox (16 KiB/msg, 500 msgs/mailbox, 7-day retention) ---

  pruneExpiredMessages(): number {
    const db = this.open();
    const cutoff = this.now() - MAILBOX_RETENTION_MS;
    const res = db.run('DELETE FROM collab_messages WHERE created_at < ?', cutoff);
    return Number(res.changes);
  }

  sendMessage(input: SendMessageInput): SendMessageResult {
    const bodyBytes = Buffer.byteLength(input.body, 'utf8');
    if (bodyBytes > MAX_MESSAGE_BYTES) {
      throw new Fail('message_too_large', 413, `message body exceeds ${MAX_MESSAGE_BYTES} bytes`);
    }
    const subject = (input.subject ?? '').slice(0, 256);
    if (Buffer.byteLength(subject, 'utf8') + bodyBytes > MAX_MESSAGE_BYTES + 256) {
      throw new Fail('message_too_large', 413, 'message exceeds size limit');
    }
    const db = this.open();
    const hub = this.hubId();
    return db.update(() => {
      const prunedExpired = this.pruneExpiredMessages();

      // Delivery ID deduplication per recipient mailbox.
      if (input.deliveryId) {
        const existing = db.get<MessageRow>(
          'SELECT * FROM collab_messages WHERE to_session_id = ? AND delivery_id = ?',
          input.toSessionId,
          input.deliveryId,
        );
        if (existing) {
          return { message: this.toMessage(existing), deduplicated: true, evicted: 0, prunedExpired };
        }
      }

      // Enforce max 500 messages per mailbox (evict oldest read first, then oldest overall).
      const countRow = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM collab_messages WHERE to_session_id = ?', input.toSessionId);
      let evicted = 0;
      const currentCount = Number(countRow?.c ?? 0);
      if (currentCount >= MAX_MESSAGES_PER_MAILBOX) {
        const toDrop = currentCount - MAX_MESSAGES_PER_MAILBOX + 1;
        const dropRows = db.all<{ id: string }>(
          `SELECT id FROM collab_messages
           WHERE to_session_id = ?
           ORDER BY CASE WHEN read_at IS NOT NULL THEN 0 ELSE 1 END ASC, created_at ASC, rowid ASC
           LIMIT ?`,
          input.toSessionId,
          toDrop,
        );
        for (const r of dropRows) {
          db.run('DELETE FROM collab_messages WHERE id = ?', r.id);
          evicted++;
        }
      }

      const id = `msg_${randomBytes(12).toString('hex')}`;
      const createdAt = this.now();
      db.run(
        `INSERT INTO collab_messages (
          id, hub_id, delivery_id, chain_id, reply_to,
          from_session_id, from_workspace_key, to_session_id, to_workspace_key,
          subject, body, body_bytes, effective_permissions_json, read_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        id,
        hub,
        input.deliveryId ?? null,
        input.chainId,
        input.replyTo ?? null,
        input.fromSessionId,
        input.fromWorkspaceKey,
        input.toSessionId,
        input.toWorkspaceKey,
        subject,
        input.body,
        bodyBytes,
        JSON.stringify(input.effectivePermissions),
        createdAt,
      );
      const inserted = db.get<MessageRow>('SELECT * FROM collab_messages WHERE id = ?', id)!;
      return { message: this.toMessage(inserted), deduplicated: false, evicted, prunedExpired };
    });
  }

  getMessage(messageId: string): MailboxMessage | undefined {
    this.pruneExpiredMessages();
    const db = this.open();
    const row = db.get<MessageRow>('SELECT * FROM collab_messages WHERE id = ? AND hub_id = ?', messageId, this.hubId());
    return row ? this.toMessage(row) : undefined;
  }

  listInbox(sessionId: string, opts: { unreadOnly?: boolean; limit?: number; markRead?: boolean } = {}): MailboxMessage[] {
    const db = this.open();
    const limit = Math.max(1, Math.min(MAX_MESSAGES_PER_MAILBOX, opts.limit ?? 100));
    return db.update(() => {
      this.pruneExpiredMessages();
      const sql = opts.unreadOnly
        ? 'SELECT * FROM collab_messages WHERE to_session_id = ? AND read_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?'
        : 'SELECT * FROM collab_messages WHERE to_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?';
      const rows = db.all<MessageRow>(sql, sessionId, limit);
      if (opts.markRead && rows.length > 0) {
        const readAt = this.now();
        for (const r of rows) {
          if (r.read_at === null) {
            db.run('UPDATE collab_messages SET read_at = ? WHERE id = ?', readAt, r.id);
            r.read_at = readAt;
          }
        }
      }
      return rows.map((r) => this.toMessage(r));
    });
  }

  countInbox(sessionId: string): number {
    this.pruneExpiredMessages();
    const db = this.open();
    const row = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM collab_messages WHERE to_session_id = ?', sessionId);
    return Number(row?.c ?? 0);
  }

  findReply(originalMessageId: string, toSessionId: string): MailboxMessage | undefined {
    this.pruneExpiredMessages();
    const db = this.open();
    const row = db.get<MessageRow>(
      'SELECT * FROM collab_messages WHERE reply_to = ? AND to_session_id = ? ORDER BY created_at ASC LIMIT 1',
      originalMessageId,
      toSessionId,
    );
    return row ? this.toMessage(row) : undefined;
  }

  private toMessage(row: MessageRow): MailboxMessage {
    return {
      id: row.id,
      hubId: row.hub_id,
      ...(row.delivery_id ? { deliveryId: row.delivery_id } : {}),
      chainId: row.chain_id,
      ...(row.reply_to ? { replyTo: row.reply_to } : {}),
      fromSessionId: row.from_session_id,
      fromWorkspaceKey: row.from_workspace_key,
      toSessionId: row.to_session_id,
      toWorkspaceKey: row.to_workspace_key,
      subject: row.subject,
      body: row.body,
      bodyBytes: Number(row.body_bytes),
      effectivePermissions: JSON.parse(row.effective_permissions_json) as AgentPermissions,
      ...(row.read_at !== null ? { readAt: Number(row.read_at) } : {}),
      createdAt: Number(row.created_at),
    };
  }

  // --- Wakes ---

  getWakeByDelivery(targetSessionId: string, deliveryId: string): WakeRecord | undefined {
    const db = this.open();
    const row = db.get<WakeRow>('SELECT * FROM collab_wakes WHERE target_session_id = ? AND delivery_id = ?', targetSessionId, deliveryId);
    return row ? this.toWake(row) : undefined;
  }

  /** Counts automatic wakes consumed on a collaboration chain (queued, running, or completed). */
  countChainWakes(chainId: string): number {
    const db = this.open();
    const row = db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM collab_wakes WHERE chain_id = ? AND status IN ('queued', 'running', 'completed')",
      chainId,
    );
    return Number(row?.c ?? 0);
  }

  countQueuedWakesForSession(targetSessionId: string): number {
    const db = this.open();
    const row = db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM collab_wakes WHERE target_session_id = ? AND status = 'queued'",
      targetSessionId,
    );
    return Number(row?.c ?? 0);
  }

  insertWake(input: {
    deliveryId: string;
    chainId: string;
    targetSessionId: string;
    sourceSessionId: string;
    messageId: string;
    status?: WakeStatus;
  }): WakeRecord {
    const db = this.open();
    const id = `wake_${randomBytes(12).toString('hex')}`;
    const createdAt = this.now();
    const status = input.status ?? 'queued';
    db.run(
      `INSERT INTO collab_wakes (id, delivery_id, chain_id, target_session_id, source_session_id, message_id, status, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      id,
      input.deliveryId,
      input.chainId,
      input.targetSessionId,
      input.sourceSessionId,
      input.messageId,
      status,
      createdAt,
    );
    return {
      id,
      deliveryId: input.deliveryId,
      chainId: input.chainId,
      targetSessionId: input.targetSessionId,
      sourceSessionId: input.sourceSessionId,
      messageId: input.messageId,
      status,
      createdAt,
    };
  }

  updateWakeStatus(wakeId: string, status: WakeStatus): void {
    const db = this.open();
    const resolved = status === 'completed' || status === 'cancelled' || status === 'failed' ? this.now() : null;
    db.run('UPDATE collab_wakes SET status = ?, resolved_at = COALESCE(?, resolved_at) WHERE id = ?', status, resolved, wakeId);
  }

  listWakes(filter?: { targetSessionId?: string; chainId?: string; status?: WakeStatus }): WakeRecord[] {
    const db = this.open();
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.targetSessionId) {
      clauses.push('target_session_id = ?');
      params.push(filter.targetSessionId);
    }
    if (filter?.chainId) {
      clauses.push('chain_id = ?');
      params.push(filter.chainId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.all<WakeRow>(`SELECT * FROM collab_wakes ${where} ORDER BY created_at DESC LIMIT 200`, ...params).map((r) => this.toWake(r));
  }

  private toWake(row: WakeRow): WakeRecord {
    return {
      id: row.id,
      deliveryId: row.delivery_id,
      chainId: row.chain_id,
      targetSessionId: row.target_session_id,
      sourceSessionId: row.source_session_id,
      messageId: row.message_id,
      status: row.status as WakeStatus,
      createdAt: Number(row.created_at),
      ...(row.resolved_at !== null ? { resolvedAt: Number(row.resolved_at) } : {}),
    };
  }

  // --- Managed Config Releases & Node Activations ---

  recordConfigRelease(release: ManagedConfigRelease): void {
    const db = this.open();
    db.run(
      `INSERT OR REPLACE INTO collab_config_releases (
        version, commit_sha, bundle_digest, summary, has_executable_mcp, executable_mcp_json, publisher, confirmed, file_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      release.version,
      release.commitSha,
      release.bundleDigest,
      release.summary,
      release.hasExecutableMcp ? 1 : 0,
      JSON.stringify(release.executableMcp),
      release.publisher,
      release.confirmed ? 1 : 0,
      release.fileCount,
      release.createdAt,
    );
  }

  listConfigReleases(): ManagedConfigRelease[] {
    const db = this.open();
    return db.all<ReleaseRow>('SELECT * FROM collab_config_releases ORDER BY created_at DESC LIMIT 100').map((r) => ({
      version: r.version,
      commitSha: r.commit_sha,
      bundleDigest: r.bundle_digest,
      summary: r.summary,
      hasExecutableMcp: r.has_executable_mcp === 1,
      executableMcp: JSON.parse(r.executable_mcp_json) as ExecutableMcpEntry[],
      publisher: r.publisher,
      confirmed: r.confirmed === 1,
      fileCount: Number(r.file_count),
      createdAt: Number(r.created_at),
    }));
  }

  recordNodeActivation(act: NodeConfigActivation): void {
    const db = this.open();
    db.run(
      `INSERT INTO collab_node_activations (node_id, active_version, active_path, retained_versions_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (node_id) DO UPDATE SET
         active_version = excluded.active_version,
         active_path = excluded.active_path,
         retained_versions_json = excluded.retained_versions_json,
         updated_at = excluded.updated_at`,
      act.nodeId,
      act.activeVersion,
      act.activePath,
      JSON.stringify(act.retainedVersions),
      act.updatedAt,
    );
  }

  listNodeActivations(): NodeConfigActivation[] {
    const db = this.open();
    return db.all<ActivationRow>('SELECT * FROM collab_node_activations ORDER BY node_id').map((r) => ({
      nodeId: r.node_id,
      activeVersion: r.active_version,
      activePath: r.active_path,
      retainedVersions: JSON.parse(r.retained_versions_json) as string[],
      updatedAt: Number(r.updated_at),
    }));
  }

  forgetNode(nodeId: string): void {
    const db = this.open();
    db.run('DELETE FROM collab_node_activations WHERE node_id = ?', nodeId);
  }
}
