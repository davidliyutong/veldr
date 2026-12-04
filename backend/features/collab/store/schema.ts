// SQLite schema migrations, row types, and row mappers for CollabStore.
import { DatabaseSync } from 'node:sqlite';
import { DB } from '#shared/store/index.ts';
import { LAYOUT } from '#shared/store/shared.ts';
import type {
  AgentPermissions,
  CollabSession,
  FirstWaveAgentKind,
  MailboxMessage,
  ObjectKind,
  ObjectOwner,
  TrackedObject,
  WakeRecord,
  WakeStatus,
  WorkspaceRef,
  WorkspaceState,
} from '../types.ts';

export const MIGRATIONS: readonly string[] = [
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

export function openMemoryDB(): DB {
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

export interface StoreContext {
  open(): DB;
  hubId(): string;
  now(): number;
  verifyWorkspace(ref: { hubId?: string; nodeId: string; workspaceId: string }): WorkspaceRef;
}

export interface WorkspaceRow {
  hub_id: string;
  node_id: string;
  workspace_id: string;
  mcp_enabled: number;
  managed_config_enabled: number;
  cross_workspace_mode: string;
  updated_at: number;
}

export interface SessionRow {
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

export interface ObjectRow {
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

export interface MessageRow {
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

export interface WakeRow {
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

export interface ReleaseRow {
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

export interface ActivationRow {
  node_id: string;
  active_version: string | null;
  active_path: string | null;
  retained_versions_json: string;
  updated_at: number;
}

export function toWorkspaceState(row: WorkspaceRow): WorkspaceState {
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

export function toSession(row: SessionRow): CollabSession {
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

export function toObject(row: ObjectRow): TrackedObject {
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

export function toMessage(row: MessageRow): MailboxMessage {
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

export function toWake(row: WakeRow): WakeRecord {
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
