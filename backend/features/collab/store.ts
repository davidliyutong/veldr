// SQLite state for Agent Collaboration: hub identity, per-workspace toggles,
// agent sessions, object ownership bindings, bounded 7-day mailbox, wake audit
// records, and managed config release history.
// Uses #shared/store/openShared (hub-<host>.db) or an in-memory SQLite DB when
// no settings path exists.
import { randomBytes } from 'node:crypto';
import { DB, openShared } from '#shared/store/index.ts';
import { Fail } from '#kernel/fail.ts';
import {
  type AgentPermissions,
  type CollabSession,
  type CrossWorkspaceMode,
  type MailboxMessage,
  type ManagedConfigRelease,
  type NodeConfigActivation,
  type ObjectKind,
  type PermissionTier,
  type TrackedObject,
  type WakeRecord,
  type WakeStatus,
  type WorkspaceRef,
  type WorkspaceState,
  validCollabId,
  workspaceKey,
} from './types.ts';
import * as configsStore from './store/configs.ts';
import * as mailboxStore from './store/mailbox.ts';
import {
  MIGRATIONS,
  openMemoryDB,
  toWorkspaceState,
  type CollabStoreOptions,
  type SendMessageInput,
  type SendMessageResult,
  type StoreContext,
  type WorkspaceRow,
} from './store/schema.ts';
import * as sessionsStore from './store/sessions.ts';

export type { CollabStoreOptions, SendMessageInput, SendMessageResult } from './store/schema.ts';

export class CollabStore {
  private readonly dbPath: string;
  private readonly fixedHubId?: string;
  private readonly now: () => number;
  private db: DB | null = null;
  private cachedHubId: string | null = null;
  private readonly ctx: StoreContext;

  constructor(opts: CollabStoreOptions = {}) {
    this.dbPath = opts.dbPath ?? '';
    this.fixedHubId = opts.hubId;
    this.now = opts.now ?? Date.now;
    this.ctx = {
      open: () => this.open(),
      hubId: () => this.hubId(),
      now: () => this.now(),
      verifyWorkspace: (ref) => this.verifyWorkspace(ref),
    };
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
    return toWorkspaceState(row);
  }

  listWorkspaces(): WorkspaceState[] {
    const db = this.open();
    const rows = db.all<WorkspaceRow>('SELECT * FROM collab_workspaces WHERE hub_id = ? ORDER BY node_id, workspace_id', this.hubId());
    return rows.map((r) => toWorkspaceState(r));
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

  // --- Sessions ---

  registerSession(input: sessionsStore.RegisterSessionInput): CollabSession {
    return sessionsStore.registerSession(this.ctx, input);
  }

  sessionPrincipal(sessionId: string): string | undefined {
    return sessionsStore.sessionPrincipal(this.ctx, sessionId);
  }

  sessionOrigin(sessionId: string): string | undefined {
    return sessionsStore.sessionOrigin(this.ctx, sessionId);
  }

  getSession(sessionId: string): CollabSession | undefined {
    return sessionsStore.getSession(this.ctx, sessionId);
  }

  listSessions(filter?: { nodeId?: string; workspaceId?: string; includeClosed?: boolean }): CollabSession[] {
    return sessionsStore.listSessions(this.ctx, filter);
  }

  setSessionWake(sessionId: string, enabled: boolean): CollabSession {
    return sessionsStore.setSessionWake(this.ctx, sessionId, enabled);
  }

  setSessionPermissions(
    sessionId: string,
    patch: { tier?: PermissionTier; crossWorkspace?: CrossWorkspaceMode; permissions?: AgentPermissions },
  ): CollabSession {
    return sessionsStore.setSessionPermissions(this.ctx, sessionId, patch);
  }

  setSessionStatus(sessionId: string, status: CollabSession['status']): void {
    sessionsStore.setSessionStatus(this.ctx, sessionId, status);
  }

  deleteSession(sessionId: string): boolean {
    return sessionsStore.deleteSession(this.ctx, sessionId);
  }

  // --- Tracked Objects (Workspace Ownership) ---

  bindObject(input: sessionsStore.BindObjectInput): TrackedObject {
    return sessionsStore.bindObject(this.ctx, input);
  }

  getObject(objectId: string): TrackedObject | undefined {
    return sessionsStore.getObject(this.ctx, objectId);
  }

  listObjects(filter?: { nodeId?: string; workspaceId?: string; objectKind?: ObjectKind }): TrackedObject[] {
    return sessionsStore.listObjects(this.ctx, filter);
  }

  removeObject(objectId: string): void {
    sessionsStore.removeObject(this.ctx, objectId);
  }

  // --- Mailbox (16 KiB/msg, 500 msgs/mailbox, 7-day retention) ---

  pruneExpiredMessages(): number {
    return mailboxStore.pruneExpiredMessages(this.ctx);
  }

  sendMessage(input: SendMessageInput): SendMessageResult {
    return mailboxStore.sendMessage(this.ctx, input);
  }

  getMessage(messageId: string): MailboxMessage | undefined {
    return mailboxStore.getMessage(this.ctx, messageId);
  }

  listInbox(sessionId: string, opts: { unreadOnly?: boolean; limit?: number; markRead?: boolean } = {}): MailboxMessage[] {
    return mailboxStore.listInbox(this.ctx, sessionId, opts);
  }

  countInbox(sessionId: string): number {
    return mailboxStore.countInbox(this.ctx, sessionId);
  }

  findReply(originalMessageId: string, toSessionId: string): MailboxMessage | undefined {
    return mailboxStore.findReply(this.ctx, originalMessageId, toSessionId);
  }

  // --- Wakes ---

  getWakeByDelivery(targetSessionId: string, deliveryId: string): WakeRecord | undefined {
    return mailboxStore.getWakeByDelivery(this.ctx, targetSessionId, deliveryId);
  }

  countChainWakes(chainId: string): number {
    return mailboxStore.countChainWakes(this.ctx, chainId);
  }

  countQueuedWakesForSession(targetSessionId: string): number {
    return mailboxStore.countQueuedWakesForSession(this.ctx, targetSessionId);
  }

  insertWake(input: {
    deliveryId: string;
    chainId: string;
    targetSessionId: string;
    sourceSessionId: string;
    messageId: string;
    status?: WakeStatus;
  }): WakeRecord {
    return mailboxStore.insertWake(this.ctx, input);
  }

  updateWakeStatus(wakeId: string, status: WakeStatus): void {
    mailboxStore.updateWakeStatus(this.ctx, wakeId, status);
  }

  listWakes(filter?: { targetSessionId?: string; chainId?: string; status?: WakeStatus }): WakeRecord[] {
    return mailboxStore.listWakes(this.ctx, filter);
  }

  // --- Managed Config Releases & Node Activations ---

  recordConfigRelease(release: ManagedConfigRelease): void {
    configsStore.recordConfigRelease(this.ctx, release);
  }

  listConfigReleases(): ManagedConfigRelease[] {
    return configsStore.listConfigReleases(this.ctx);
  }

  recordNodeActivation(act: NodeConfigActivation): void {
    configsStore.recordNodeActivation(this.ctx, act);
  }

  listNodeActivations(): NodeConfigActivation[] {
    return configsStore.listNodeActivations(this.ctx);
  }

  forgetNode(nodeId: string): void {
    configsStore.forgetNode(this.ctx, nodeId);
  }
}
