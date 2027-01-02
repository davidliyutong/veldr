// @state collaboration-schema | Hub database or transient store | migration or store closure | migrate before accessing workspace rows | close the memory database with the store | Collaboration table versions
// @state-input shared-database | A persistent store must open its own namespace in the shared layout
// SQLite schema migrations, row types, and row mappers for CollabStore.
import { DatabaseSync } from 'node:sqlite';
import { OWNER_USER } from '../../../../backend/plugin-api/access.ts';
import { DB } from '../../../../backend/plugin-api/store.ts';
import { LAYOUT } from '../../../../backend/plugin-api/store.ts';
import {
  agentCanSteer,
  isMessagePriority,
  type CollabMessage,
  type CollabSession,
  type FirstWaveAgentKind,
  type MessagePriority,
  type MessageStatus,
  type MessageVia,
  type ObjectKind,
  type ObjectOwner,
  type TrackedObject,
  type WorkspaceRef,
  type WorkspaceState,
} from '../../shared/types.ts';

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
  // Messages go into their receivers' work by priority (a receive queue,
  // an outbox for their senders) instead of a mailbox the agents read; the
  // wakes' records go with the mailbox, and every agent's messages wake it
  // unless the user turned that off.
  `ALTER TABLE collab_messages ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal';
   ALTER TABLE collab_messages ADD COLUMN awaits_reply INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE collab_messages ADD COLUMN status TEXT NOT NULL DEFAULT 'queued';
   ALTER TABLE collab_messages ADD COLUMN via TEXT;
   ALTER TABLE collab_messages ADD COLUMN error TEXT;
   UPDATE collab_messages SET status = 'delivered', via = 'fetched' WHERE read_at IS NOT NULL;
   ALTER TABLE collab_messages RENAME COLUMN read_at TO delivered_at;
   CREATE INDEX collab_messages_queue ON collab_messages (to_session_id, status);
   CREATE INDEX collab_messages_from ON collab_messages (from_session_id, created_at);
   CREATE INDEX collab_messages_reply ON collab_messages (reply_to);
   DROP TABLE collab_wakes;
   UPDATE collab_sessions SET wake_enabled = 1;`,
  // A chat an agent stopped (stop_agent), which a message resumes; one the
  // user stopped waits for the user.
  `ALTER TABLE collab_sessions ADD COLUMN agent_stopped INTEGER NOT NULL DEFAULT 0;`,
  // When the agent of a chat's session last asked for its collaboration
  // server's tools (0: not since its agent started): what the pages show as
  // the server's state. The agents that run when this is added are taken
  // to have theirs.
  `ALTER TABLE collab_sessions ADD COLUMN mcp_attached_at INTEGER NOT NULL DEFAULT 0;
   UPDATE collab_sessions SET mcp_attached_at = updated_at WHERE status != 'closed';`,
  // Per-user flat trust pool (owner_user; existing rows default to OWNER_USER),
  // explicit session supersession links (superseded_by/supersedes/superseded_at),
  // workspace ownership, and redirected_from tracking on redirected messages.
  `ALTER TABLE collab_sessions ADD COLUMN owner_user TEXT NOT NULL DEFAULT 'owner';
   ALTER TABLE collab_sessions ADD COLUMN superseded_by TEXT;
   ALTER TABLE collab_sessions ADD COLUMN supersedes TEXT;
   ALTER TABLE collab_sessions ADD COLUMN superseded_at TEXT;
   CREATE INDEX collab_sessions_owner ON collab_sessions (hub_id, owner_user);
   CREATE INDEX collab_sessions_superseded ON collab_sessions (hub_id, superseded_by);
   ALTER TABLE collab_workspaces ADD COLUMN owner_user TEXT NOT NULL DEFAULT '';
   ALTER TABLE collab_messages ADD COLUMN redirected_from TEXT;`,
  // Partial indexes for queued message lookups, closed-session retention scans,
  // and session-owned object cleanup.
  `CREATE INDEX collab_messages_hub_queued ON collab_messages (hub_id, to_session_id) WHERE status = 'queued';
   CREATE INDEX collab_sessions_closed ON collab_sessions (hub_id, updated_at) WHERE status = 'closed';
   CREATE INDEX collab_objects_creator ON collab_objects (hub_id, created_by_session) WHERE created_by_session IS NOT NULL;`,
];

export function openMemoryDB(): DB {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const step of LAYOUT) sqlite.exec(step);
  for (const step of MIGRATIONS) sqlite.exec(step);
  return new DB({ sqlite, version: LAYOUT.length, depth: 0, statements: new Map() });
}

export interface CollabStoreOptions {
  /** Absolute path to the hub shared SQLite DB, or empty for in-memory. */
  dbPath?: string;
  /** Fixed hub ID (for tests); otherwise persisted in collab_meta. */
  hubId?: string;
  /** Clock in ms (for deterministic retention tests). */
  now?: () => number;
  /** Called right after a retained record (message or closed session) commits. */
  onRetention?: (timestamp: number) => void;
}

export interface SendMessageInput {
  deliveryId?: string;
  chainId: string;
  replyTo?: string;
  fromSessionId: string;
  fromWorkspaceKey: string;
  toSessionId: string;
  toWorkspaceKey: string;
  redirectedFrom?: string;
  subject?: string;
  body: string;
  priority?: MessagePriority;
  awaitsReply?: boolean;
}

export interface SendMessageResult {
  message: CollabMessage;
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
  owner_user: string;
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
  owner_user: string;
  superseded_by: string | null;
  supersedes: string | null;
  superseded_at: string | null;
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
  redirected_from: string | null;
  subject: string;
  body: string;
  body_bytes: number;
  effective_permissions_json: string;
  priority: string;
  awaits_reply: number;
  status: string;
  via: string | null;
  error: string | null;
  delivered_at: number | null;
  created_at: number;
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
    ...(row.owner_user ? { ownerUser: row.owner_user } : {}),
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
    ownerUser: row.owner_user || OWNER_USER,
    canSteer: agentCanSteer(row.agent_kind),
    wakeEnabled: row.wake_enabled === 1,
    ...(row.chain_id ? { chainId: row.chain_id } : {}),
    chainDepth: Number(row.chain_depth),
    ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
    ...(row.supersedes ? { supersedes: row.supersedes } : {}),
    ...(row.superseded_at ? { supersededAt: row.superseded_at } : {}),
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

export function toMessage(row: MessageRow): CollabMessage {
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
    ...(row.redirected_from ? { redirectedFrom: row.redirected_from } : {}),
    subject: row.subject,
    body: row.body,
    bodyBytes: Number(row.body_bytes),
    priority: isMessagePriority(row.priority) ? row.priority : 'normal',
    awaitsReply: row.awaits_reply === 1,
    status: row.status as MessageStatus,
    ...(row.via ? { via: row.via as MessageVia } : {}),
    ...(row.delivered_at !== null ? { deliveredAt: Number(row.delivered_at) } : {}),
    ...(row.error ? { error: row.error } : {}),
    createdAt: Number(row.created_at),
  };
}
