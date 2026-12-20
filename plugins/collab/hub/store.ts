// @state collaboration-workspaces | Hub, node and workspace | setup change or machine removal | read the setup under its original owner | remove setup when the workspace or node is forgotten | Hub collaboration registrations
// @state-input collaboration-schema | Workspace registration requires the current database layout
import { randomBytes } from 'node:crypto';
import { DB, openShared } from '../../../backend/plugin-api/store.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { WorkspacePatch } from '../shared/contract.ts';
import {
  MESSAGE_RETENTION_MS,
  type CollabMessage,
  type CollabSession,
  type MessageStatus,
  type MessageVia,
  type ManagedConfigRelease,
  type NodeConfigActivation,
  type ObjectKind,
  type SupersedeSessionInput,
  type TrackedObject,
  type WorkspaceRef,
  type WorkspaceState,
  validCollabId,
  workspaceKey,
} from '../shared/types.ts';
import * as configsStore from './store/configs.ts';
import * as messagesStore from './store/messages.ts';
import type { MessageFilter } from './store/messages.ts';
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
  private readonly onRetention?: (timestamp: number) => void;
  private db: DB | null = null;
  private cachedHubId: string | null = null;
  private readonly ctx: StoreContext;

  constructor(opts: CollabStoreOptions = {}) {
    this.dbPath = opts.dbPath ?? '';
    this.fixedHubId = opts.hubId;
    this.now = opts.now ?? Date.now;
    this.onRetention = opts.onRetention;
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
      try {
        if (!db.readOnly) db.migrate('collab', MIGRATIONS);
        this.db = db;
      } catch (error) {
        db.close();
        throw error;
      }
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
    defaults: Required<WorkspacePatch> = { mcpEnabled: false, managedConfigEnabled: false },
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
    patch: WorkspacePatch & { ownerUser?: string },
    defaults: Required<WorkspacePatch> = { mcpEnabled: false, managedConfigEnabled: false },
  ): { before: WorkspaceState; after: WorkspaceState } {
    const ref = this.verifyWorkspace({ nodeId, workspaceId });
    const db = this.open();
    return db.update(() => {
      const before = this.getWorkspace(ref.nodeId, ref.workspaceId, defaults);
      const mcpEnabled = patch.mcpEnabled ?? before.mcpEnabled;
      const managedConfigEnabled = patch.managedConfigEnabled ?? before.managedConfigEnabled;
      // Changing switches cannot transfer workspace ownership.
      const ownerUser = before.ownerUser || (patch.ownerUser ?? '');
      const updatedAt = this.now();
      db.run(
        `INSERT INTO collab_workspaces (hub_id, node_id, workspace_id, mcp_enabled, managed_config_enabled, cross_workspace_mode, owner_user, updated_at)
         VALUES (?, ?, ?, ?, ?, 'always_ask', ?, ?)
         ON CONFLICT (hub_id, node_id, workspace_id) DO UPDATE SET
           mcp_enabled = excluded.mcp_enabled,
           managed_config_enabled = excluded.managed_config_enabled,
           owner_user = CASE WHEN collab_workspaces.owner_user != '' THEN collab_workspaces.owner_user ELSE excluded.owner_user END,
           updated_at = excluded.updated_at`,
        ref.hubId,
        ref.nodeId,
        ref.workspaceId,
        mcpEnabled ? 1 : 0,
        managedConfigEnabled ? 1 : 0,
        ownerUser,
        updatedAt,
      );
      const after: WorkspaceState = {
        hubId: ref.hubId,
        nodeId: ref.nodeId,
        workspaceId: ref.workspaceId,
        workspaceKey: workspaceKey(ref),
        mcpEnabled,
        managedConfigEnabled,
        ...(ownerUser ? { ownerUser } : {}),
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

  /** Whether an agent stopped sessionId's chat (stop_agent): a message
   * resumes it, unlike one the user stopped. */
  agentStopped(sessionId: string): boolean {
    return sessionsStore.agentStopped(this.ctx, sessionId);
  }

  setAgentStopped(sessionId: string, on: boolean): void {
    sessionsStore.setAgentStopped(this.ctx, sessionId, on);
  }

  /** When sessionId's agent last asked its collaboration server for its
   * tools since it started (0: not yet). */
  mcpAttachedAt(sessionId: string): number {
    return sessionsStore.mcpAttachedAt(this.ctx, sessionId);
  }

  setMcpAttachedAt(sessionId: string, at: number): void {
    sessionsStore.setMcpAttachedAt(this.ctx, sessionId, at);
  }

  /** Forgets a workspace's switches and the terminals and files bound to
   * it; true when it was configured. */
  deleteWorkspace(nodeId: string, workspaceId: string): boolean {
    return sessionsStore.deleteWorkspace(this.ctx, nodeId, workspaceId);
  }

  sessionOwnersInWorkspace(nodeId: string, workspaceId: string): Set<string> {
    return sessionsStore.sessionOwnersInWorkspace(this.ctx, nodeId, workspaceId);
  }

  listSuperseded(nodeId?: string): Array<{ fromSessionId: string; toSessionId: string; nodeId: string }> {
    return sessionsStore.listSuperseded(this.ctx, nodeId);
  }

  resolveActiveSessionId(sessionId: string, maxHops = 16): { targetId: string; redirectedFrom?: string } {
    return sessionsStore.resolveActiveSessionId(this.ctx, sessionId, maxHops);
  }

  supersedeSessionTx(input: SupersedeSessionInput): sessionsStore.SupersedeTxResult {
    const tx = sessionsStore.supersedeSessionTx(this.ctx, input);
    if (!tx.idempotent) this.onRetention?.(tx.from.updatedAt);
    return tx;
  }

  setSessionStatus(sessionId: string, status: CollabSession['status']): void {
    sessionsStore.setSessionStatus(this.ctx, sessionId, status);
    if (status === 'closed') this.onRetention?.(this.now());
  }

  deleteSession(sessionId: string): boolean {
    const deleted = sessionsStore.deleteSession(this.ctx, sessionId);
    if (deleted) this.onRetention?.(this.now());
    return deleted;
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

  // --- Messages (16 KiB each, 500 to an agent, kept 7 days) ---

  /** Removes sessions closed longer than a message is kept. */
  pruneClosedSessions(): number {
    return sessionsStore.pruneClosedSessions(this.ctx, this.ctx.now() - MESSAGE_RETENTION_MS);
  }

  oldestClosedSessionAt(): number | undefined {
    return sessionsStore.oldestClosedSessionAt(this.ctx);
  }

  pruneExpiredMessages(): number {
    return messagesStore.pruneExpiredMessages(this.ctx);
  }

  sendMessage(input: SendMessageInput): SendMessageResult {
    const res = messagesStore.sendMessage(this.ctx, input);
    if (!res.deduplicated) this.onRetention?.(res.message.createdAt);
    return res;
  }

  getMessage(messageId: string): CollabMessage | undefined {
    return messagesStore.getMessage(this.ctx, messageId);
  }

  getMessageByDeliveryId(fromSessionId: string, toSessionId: string, deliveryId: string): CollabMessage | undefined {
    return messagesStore.getMessageByDeliveryId(this.ctx, fromSessionId, toSessionId, deliveryId);
  }

  /** Moves a queued message on (delivered, withdrawn or failed): true when
   * it was queued. */
  settleMessage(messageId: string, status: Exclude<MessageStatus, 'queued'>, o: { via?: MessageVia; error?: string } = {}): boolean {
    return messagesStore.settleMessage(this.ctx, messageId, status, o);
  }

  /** The messages queued for sessionId, urgent first, the oldest first. */
  hasQueued(sessionId: string): boolean {
    return messagesStore.hasQueued(this.ctx, sessionId);
  }

  listQueued(sessionId: string): CollabMessage[] {
    return messagesStore.listQueued(this.ctx, sessionId);
  }

  sessionsWithQueued(): string[] {
    return messagesStore.sessionsWithQueued(this.ctx);
  }

  listReceived(sessionId: string, filter: MessageFilter = {}): CollabMessage[] {
    return messagesStore.listReceived(this.ctx, sessionId, filter);
  }

  listSent(sessionId: string, filter: MessageFilter = {}): CollabMessage[] {
    return messagesStore.listSent(this.ctx, sessionId, filter);
  }

  repliesTo(messageIds: readonly string[]): Map<string, string[]> {
    return messagesStore.repliesTo(this.ctx, messageIds);
  }

  pendingSubjectsTo(fromSessionIds: readonly string[], toSessionId: string): string[] {
    return messagesStore.pendingSubjectsTo(this.ctx, fromSessionIds, toSessionId);
  }

  oldestMessageAt(): number | undefined {
    return messagesStore.oldestMessageAt(this.ctx);
  }

  // --- Managed Config Releases & Node Activations ---

  recordConfigRelease(release: ManagedConfigRelease): void {
    configsStore.recordConfigRelease(this.ctx, release);
  }

  listConfigReleases(): ManagedConfigRelease[] {
    return configsStore.listConfigReleases(this.ctx);
  }

  deleteConfigRelease(version: string): boolean {
    return configsStore.deleteConfigRelease(this.ctx, version);
  }

  recordNodeActivation(act: NodeConfigActivation): void {
    configsStore.recordNodeActivation(this.ctx, act);
  }

  listNodeActivations(): NodeConfigActivation[] {
    return configsStore.listNodeActivations(this.ctx);
  }

  forgetNode(nodeId: string): void {
    sessionsStore.forgetNodeObjects(this.ctx, nodeId);
    configsStore.forgetNode(this.ctx, nodeId);
  }
}
