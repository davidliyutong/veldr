// Agent Collaboration orchestrator: workspace toggles & cancellation,
// session/object registry, all 25 MCP tools (§9.3), mailbox/wake integration,
// browser extractor bridge, and Git-backed managed config distribution (§9.4).
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { Fail } from '#kernel/fail.ts';
import { NAME, SLUG } from '#shared/lib/brand.ts';
import type { Client } from '#kernel/http/env.ts';
import {
  defaultBrowserCdpBridge,
  defaultBrowserExtractorBridge,
  isSafeBrowserAutomationUrl,
  sanitizeBrowserCdpResult,
  sanitizeBrowserReadResult,
  sanitizeBrowserUrl,
} from './browser.ts';
import { ManagedConfigRepo, type PublishInput, type PublishResult } from './managedConfig.ts';
import {
  ApprovalManager,
  assertNoTransferableSecretsOrApprovals,
  defaultPermissions,
  evaluateActionPolicy,
  intersectPermissions,
  QuestionManager,
  type ActionCapability,
} from './policy.ts';
import type { CollabStore } from './store.ts';
import {
  BROWSER_CDP_ACTIONS,
  DEFAULT_WAIT_SECONDS,
  FIRST_WAVE_AGENT_KINDS,
  isFirstWaveAgentKind,
  MAX_CHAIN_WAKES,
  MAX_MESSAGE_BYTES,
  MAX_MESSAGES_PER_MAILBOX,
  MAX_NOTIFY_BYTES,
  MAX_QUEUED_TURNS_PER_AGENT,
  MAX_QUESTION_BYTES,
  MAX_RETAINED_CONFIG_VERSIONS,
  MAX_WAIT_SECONDS,
  nodePrincipal,
  type ApprovalRecord,
  type BrowserCaller,
  type BrowserCdpAction,
  type BrowserCdpBridge,
  type BrowserExtractorBridge,
  type BrowserTakeoverEvent,
  type BrowserTakeoverStatus,
  type ChatBridge,
  type CollabSession,
  type CrossWorkspaceMode,
  type MailboxMessage,
  type ManagedConfigRelease,
  type NodeConfigActivation,
  type ObjectKind,
  type PermissionTier,
  type TerminalBridge,
  type TerminalInfo,
  type TrackedObject,
  type UserQuestionRecord,
  type WorkspaceState,
  validCollabId,
  workspaceKey,
} from './types.ts';
import { WakeController, type WakeOutcome } from './wake.ts';

export interface NodeSummary {
  id: string;
  label: string;
  status: string;
  local: boolean;
  platform?: string;
}

export interface CollabServiceOptions {
  store: CollabStore;
  configRepo?: ManagedConfigRepo;
  terminals?: TerminalBridge;
  chats?: ChatBridge;
  browser?: BrowserExtractorBridge;
  browserCdp?: BrowserCdpBridge;
  /** Additional Hub origins refused for browser navigation/automation. */
  forbiddenBrowserOrigins?: readonly string[];
  listNodes?: () => NodeSummary[];
  /** Pushes an activated config bundle to a node via collabProtocol.activateConfig. */
  pushConfigToNode?: (
    nodeId: string,
    bundle: {
      version: string;
      commitSha: string;
      bundleDigest: string;
      files: Array<{ path: string; content: string; sha256: string }>;
    },
    signal?: AbortSignal,
  ) => Promise<{ activeVersion: string; activePath: string; retainedVersions: string[] }>;
  /** Resolves session-only config env from a node via collabProtocol.sessionConfigEnv. */
  fetchSessionConfigEnv?: (
    nodeId: string,
    params: { workspaceId: string; agentKind: string; sessionId?: string; enabled: boolean },
    signal?: AbortSignal,
  ) => Promise<{ env: Record<string, string>; configDir: string | null; version: string | null }>;
  isPluginEnabled?: () => boolean;
  defaultMcpEnabled?: () => boolean;
  defaultManagedConfigEnabled?: () => boolean;
  approvalTimeoutMs?: () => number;
  defaultWaitSeconds?: () => number;
  pollIntervalMs?: number;
  now?: () => number;
  broadcast?: (data: Record<string, unknown>, machine?: string) => void;
}

export interface ToolCallContext {
  client: Client;
  /** Who calls (CollabPrincipal), as the authenticated transport names it:
   * only the principal a session is bound to may call tools as it. */
  principal: string;
  /** For a call a node relayed over its own agent connection: that node's id
   * (the hub's machine of the connection), never a request's claim. */
  verifiedNodeId?: string;
  signal?: AbortSignal;
}

const KEY_SEQUENCES: Readonly<Record<string, string>> = {
  enter: '\r',
  return: '\r',
  tab: '\t',
  escape: '\x1b',
  esc: '\x1b',
  backspace: '\x7f',
  delete: '\x1b[3~',
  space: ' ',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
};

/** Encodes symbolic terminal key tokens (e.g. Enter, Ctrl+C, Up) to bytes. */
export function encodeTerminalKeys(keys: readonly string[]): string {
  const out: string[] = [];
  for (const raw of keys) {
    const low = raw.toLowerCase();
    if (low in KEY_SEQUENCES) {
      out.push(KEY_SEQUENCES[low]!);
      continue;
    }
    const ctrl = /^ctrl\+([a-z[\]\\^_])$/i.exec(raw);
    if (ctrl) {
      const ch = ctrl[1]!.toUpperCase().charCodeAt(0);
      out.push(String.fromCharCode(ch & 0x1f));
      continue;
    }
    if (raw.length === 1) {
      out.push(raw);
      continue;
    }
    throw new Fail('invalid_key', 400, `unsupported key token: ${raw}`);
  }
  return out.join('');
}

function validCleanPosixPath(p: string): boolean {
  if (!p || !p.startsWith('/') || p.includes('\0') || /[\x00-\x1f\x7f]/.test(p) || Buffer.byteLength(p, 'utf8') > 4096) {
    return false;
  }
  if (p === '/') return true;
  const segs = p.slice(1).split('/');
  return segs.every((s) => s !== '' && s !== '.' && s !== '..');
}

function clampWaitMs(timeoutSec: number | undefined, defaultSec: number): number {
  const sec = timeoutSec === undefined ? defaultSec : timeoutSec;
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) {
    throw new Fail('invalid_timeout', 400, 'timeoutSec must be a positive number');
  }
  const bounded = Math.min(MAX_WAIT_SECONDS, sec);
  return Math.round(bounded * 1000);
}

export class CollabService {
  readonly store: CollabStore;
  readonly approvals: ApprovalManager;
  readonly questions: QuestionManager;
  readonly wake: WakeController;
  readonly configRepo?: ManagedConfigRepo;
  private readonly terminals?: TerminalBridge;
  private readonly chats?: ChatBridge;
  private readonly browser: BrowserExtractorBridge;
  private readonly browserCdp: BrowserCdpBridge;
  private readonly forbiddenBrowserOrigins: readonly string[];
  private readonly unsubBrowserTakeover?: () => void;
  private readonly listNodesFn: () => NodeSummary[];
  private readonly pushConfigToNode?: CollabServiceOptions['pushConfigToNode'];
  private readonly fetchSessionConfigEnv?: CollabServiceOptions['fetchSessionConfigEnv'];
  private readonly isPluginEnabled: () => boolean;
  private readonly defaultMcpEnabled: () => boolean;
  private readonly defaultManagedConfigEnabled: () => boolean;
  private readonly approvalTimeoutMs: () => number;
  private readonly defaultWaitSeconds: () => number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly broadcastFn?: (data: Record<string, unknown>, machine?: string) => void;

  /** Active in-flight MCP waits/calls per workspaceKey so disabling MCP cancels them immediately. */
  private readonly activeCalls = new Map<string, Set<AbortController>>();
  /** Active in-flight P9 browser automation calls per viewId so user takeover aborts them immediately. */
  private readonly activeBrowserOps = new Map<string, Set<AbortController>>();
  /** Browser views locked out by user takeover until explicitly re-authorized. */
  private readonly takenOverViews = new Map<string, { reason?: 'user_input' | 'explicit' | 'devtools'; at: number }>();
  /** Waiters blocked in wait_for_reply keyed by target sessionId. */
  private readonly messageWaiters = new Map<string, Set<(msg: MailboxMessage) => void>>();

  constructor(opts: CollabServiceOptions) {
    this.store = opts.store;
    this.configRepo = opts.configRepo;
    this.terminals = opts.terminals;
    this.chats = opts.chats;
    this.browser = opts.browser ?? defaultBrowserExtractorBridge();
    this.browserCdp = opts.browserCdp ?? defaultBrowserCdpBridge();
    this.forbiddenBrowserOrigins = opts.forbiddenBrowserOrigins ?? [];
    this.listNodesFn = opts.listNodes ?? (() => []);
    this.pushConfigToNode = opts.pushConfigToNode;
    this.fetchSessionConfigEnv = opts.fetchSessionConfigEnv;
    this.isPluginEnabled = opts.isPluginEnabled ?? (() => true);
    this.defaultMcpEnabled = opts.defaultMcpEnabled ?? (() => false);
    this.defaultManagedConfigEnabled = opts.defaultManagedConfigEnabled ?? (() => false);
    this.approvalTimeoutMs = opts.approvalTimeoutMs ?? (() => 60_000);
    this.defaultWaitSeconds = opts.defaultWaitSeconds ?? (() => DEFAULT_WAIT_SECONDS);
    this.pollIntervalMs = opts.pollIntervalMs ?? 200;
    this.now = opts.now ?? Date.now;
    this.broadcastFn = opts.broadcast;

    this.approvals = new ApprovalManager({
      now: this.now,
      onCreated: (rec) => this.emit({ kind: 'approval_created', approval: rec }, rec.nodeId),
      onResolved: (rec) => this.emit({ kind: 'approval_resolved', approval: rec }, rec.nodeId),
      onCancelledWorkspace: (wsKey, ids) => this.emit({ kind: 'approvals_cancelled', workspaceKey: wsKey, ids }),
    });
    this.questions = new QuestionManager({
      now: this.now,
      onCreated: (rec) => this.emit({ kind: 'question_created', question: rec }, rec.nodeId),
      onResolved: (rec) => this.emit({ kind: 'question_resolved', question: rec }, rec.nodeId),
      onCancelledWorkspace: (wsKey, ids) => this.emit({ kind: 'questions_cancelled', workspaceKey: wsKey, ids }),
    });
    this.wake = new WakeController({
      store: this.store,
      isWorkspaceMcpEnabled: (nodeId, workspaceId) => this.isWorkspaceMcpEnabled(nodeId, workspaceId),
      dispatch: this.chats
        ? async (task) => {
            await this.chats!.wakeAgent({
              nodeId: task.target.nodeId,
              sessionId: task.target.sessionId,
              messageId: task.message.id,
              fromSessionId: task.message.fromSessionId,
              chainId: task.message.chainId,
              subject: task.message.subject,
              body: task.message.body,
              signal: task.controller.signal,
            });
          }
        : undefined,
      onWakeEvent: (ev) => this.emit({ ...ev, kind: 'wake_update', wakeEvent: ev.kind }),
    });
    this.unsubBrowserTakeover = this.browserCdp.onTakeoverEvent?.((ev) => this.handleBrowserTakeoverEvent(ev));
  }

  /** Handles takeover/reauthorize/close events pushed from Desktop over stdio or hublink. */
  private handleBrowserTakeoverEvent(ev: BrowserTakeoverEvent): void {
    if (!ev || typeof ev.viewId !== 'string' || !ev.viewId) return;
    if (ev.kind === 'user_takeover') {
      const reason = ev.reason === 'user_input' || ev.reason === 'explicit' || ev.reason === 'devtools' ? ev.reason : 'user_input';
      this.takenOverViews.set(ev.viewId, { reason, at: ev.at || this.now() });
      this.approvals.cancelObject(ev.viewId, 'browser_act:');
      const ops = this.activeBrowserOps.get(ev.viewId);
      if (ops) {
        for (const ac of [...ops]) ac.abort(new Fail('user_takeover', 409, 'user took control of browser view'));
        this.activeBrowserOps.delete(ev.viewId);
      }
      this.emit({ kind: 'browser_takeover', viewId: ev.viewId, takenOver: true, reason, at: ev.at || this.now() });
      return;
    }
    if (ev.kind === 'takeover_cleared') {
      this.takenOverViews.delete(ev.viewId);
      this.emit({ kind: 'browser_takeover', viewId: ev.viewId, takenOver: false, reason: 'reauthorized', at: ev.at || this.now() });
      return;
    }
    if (ev.kind === 'view_closed') {
      this.takenOverViews.delete(ev.viewId);
      this.approvals.cancelObject(ev.viewId, 'browser_act:');
      const ops = this.activeBrowserOps.get(ev.viewId);
      if (ops) {
        for (const ac of [...ops]) ac.abort(new Fail('not_found', 404, 'browser view was closed'));
        this.activeBrowserOps.delete(ev.viewId);
      }
      this.emit({ kind: 'browser_view_closed', viewId: ev.viewId, at: ev.at || this.now() });
    }
  }

  /** Explicit user takeover of a browser view (aborts in-flight CDP ops, detaches debugger, locks view). */
  async takeOverBrowserView(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    if (!viewId || !validCollabId(viewId)) throw new Fail('invalid_view', 400, 'invalid viewId');
    const at = this.now();
    this.takenOverViews.set(viewId, { reason: 'explicit', at });
    this.approvals.cancelObject(viewId, 'browser_act:');
    const ops = this.activeBrowserOps.get(viewId);
    if (ops) {
      for (const ac of [...ops]) ac.abort(new Fail('user_takeover', 409, 'user took control of browser view'));
      this.activeBrowserOps.delete(viewId);
    }
    this.emit({ kind: 'browser_takeover', viewId, takenOver: true, reason: 'explicit', at });
    const res = await this.browserCdp.takeOver(viewId, { ...caller, reason: 'explicit', signal });
    return {
      ...res,
      viewId,
      takenOver: true,
      reason: res.reason ?? 'explicit',
      takenOverAt: res.takenOverAt ?? at,
    };
  }

  /** Explicit user re-authorization unlocking agent browser automation on `viewId`. */
  async reauthorizeBrowserView(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    if (!viewId || !validCollabId(viewId)) throw new Fail('invalid_view', 400, 'invalid viewId');
    const res = await this.browserCdp.reauthorize(viewId, { ...caller, signal });
    if (res.status === 'ok' && !res.takenOver) {
      this.takenOverViews.delete(viewId);
      this.emit({ kind: 'browser_takeover', viewId, takenOver: false, reason: 'reauthorized', at: this.now() });
      return { ...res, viewId, takenOver: false };
    }
    const existing = this.takenOverViews.get(viewId);
    const takenOver = Boolean(res.takenOver || existing);
    const reason = res.reason ?? existing?.reason;
    const takenOverAt = res.takenOverAt ?? existing?.at;
    return {
      ...res,
      viewId,
      takenOver,
      ...(reason ? { reason } : {}),
      ...(takenOverAt !== undefined ? { takenOverAt } : {}),
    };
  }

  /** Queries current takeover status of `viewId` from desktop and backend cache. */
  async getBrowserTakeoverStatus(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    if (!viewId || !validCollabId(viewId)) throw new Fail('invalid_view', 400, 'invalid viewId');
    const remote = await this.browserCdp.takeoverStatus(viewId, { ...caller, signal });
    const local = this.takenOverViews.get(viewId);
    if (remote.status === 'ok') {
      if (remote.takenOver && !local) {
        this.takenOverViews.set(viewId, { reason: remote.reason ?? 'user_input', at: remote.takenOverAt ?? this.now() });
      }
      return {
        ...remote,
        takenOver: Boolean(remote.takenOver || local),
        ...((remote.reason ?? local?.reason) ? { reason: remote.reason ?? local?.reason } : {}),
        ...((remote.takenOverAt ?? local?.at) ? { takenOverAt: remote.takenOverAt ?? local?.at } : {}),
      };
    }
    return {
      ...remote,
      takenOver: Boolean(local),
      ...(local?.reason ? { reason: local.reason } : {}),
      ...(local?.at ? { takenOverAt: local.at } : {}),
    };
  }

  private emit(data: Record<string, unknown>, machine = ''): void {
    this.broadcastFn?.(data, machine);
  }

  private workspaceDefaults(): { mcpEnabled: boolean; managedConfigEnabled: boolean } {
    return {
      mcpEnabled: this.defaultMcpEnabled(),
      managedConfigEnabled: this.defaultManagedConfigEnabled(),
    };
  }

  hubId(): string {
    return this.store.hubId();
  }

  getWorkspace(nodeId: string, workspaceId: string): WorkspaceState {
    return this.store.getWorkspace(nodeId, workspaceId, this.workspaceDefaults());
  }

  isWorkspaceMcpEnabled(nodeId: string, workspaceId: string): boolean {
    if (!this.isPluginEnabled()) return false;
    return this.getWorkspace(nodeId, workspaceId).mcpEnabled;
  }

  isWorkspaceManagedConfigEnabled(nodeId: string, workspaceId: string): boolean {
    if (!this.isPluginEnabled()) return false;
    return this.getWorkspace(nodeId, workspaceId).managedConfigEnabled;
  }

  /** Updates workspace toggles; disabling Collaboration MCP immediately rejects
   * in-flight MCP calls and cancels all pending wakes, approvals, and questions. */
  setWorkspace(
    nodeId: string,
    workspaceId: string,
    patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean; crossWorkspaceMode?: CrossWorkspaceMode },
  ): {
    workspace: WorkspaceState;
    cancelledApprovals: string[];
    cancelledWakes: string[];
    cancelledQuestions: string[];
  } {
    const { before, after } = this.store.setWorkspace(nodeId, workspaceId, patch, this.workspaceDefaults());
    let cancelledApprovals: string[] = [];
    let cancelledWakes: string[] = [];
    let cancelledQuestions: string[] = [];

    if ((before.mcpEnabled && !after.mcpEnabled) || patch.mcpEnabled === false) {
      ({ cancelledApprovals, cancelledWakes, cancelledQuestions } = this.cancelWorkspaceRuntime(after.workspaceKey));
    }

    this.emit(
      {
        kind: 'workspace',
        workspace: after,
        cancelledApprovals,
        cancelledWakes,
        cancelledQuestions,
      },
      nodeId,
    );
    return { workspace: after, cancelledApprovals, cancelledWakes, cancelledQuestions };
  }

  /** Immediately cancels all pending wakes, approvals, and questions, and aborts
   * all active MCP calls/waits for a single workspace. */
  cancelWorkspaceRuntime(wsKey: string): {
    cancelledApprovals: string[];
    cancelledWakes: string[];
    cancelledQuestions: string[];
  } {
    const cancelledWakes = this.wake.cancelWorkspace(wsKey);
    const cancelledApprovals = this.approvals.cancelWorkspace(wsKey);
    const cancelledQuestions = this.questions.cancelWorkspace(wsKey);
    const active = this.activeCalls.get(wsKey);
    if (active) {
      for (const ac of [...active]) ac.abort(new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled'));
      this.activeCalls.delete(wsKey);
    }
    return { cancelledApprovals, cancelledWakes, cancelledQuestions };
  }

  /** Cancels every active workspace runtime (on plugin disable or hub shutdown). */
  disableAll(): void {
    this.unsubBrowserTakeover?.();
    this.wake.cancelAll();
    this.approvals.cancelAll();
    this.questions.cancelAll();
    for (const [wsKey, set] of [...this.activeCalls.entries()]) {
      for (const ac of [...set]) ac.abort(new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled'));
      this.activeCalls.delete(wsKey);
    }
    for (const [viewId, set] of [...this.activeBrowserOps.entries()]) {
      for (const ac of [...set]) ac.abort(new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled'));
      this.activeBrowserOps.delete(viewId);
    }
  }

  /** Cancels workspaces that were inheriting defaultMcpEnabled when the default flips OFF. */
  handleDefaultMcpDisabled(): void {
    for (const session of this.store.listSessions()) {
      if (!this.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
        this.cancelWorkspaceRuntime(session.workspaceKey);
      }
    }
  }

  /** Resolves session-only managed config environment variables for chat-host
   * sessions when Managed Config is enabled for (nodeId, workspaceId). */
  async resolveSessionConfigEnv(
    nodeId: string,
    workspaceId: string,
    agentKind = 'claude',
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    if (!this.isWorkspaceManagedConfigEnabled(nodeId, workspaceId)) return {};
    if (!this.fetchSessionConfigEnv) return {};
    try {
      const res = await this.fetchSessionConfigEnv(
        nodeId,
        { workspaceId, agentKind, ...(sessionId ? { sessionId } : {}), enabled: true },
        signal,
      );
      return res.env ?? {};
    } catch {
      return {};
    }
  }

  /** Registers an agent session bound to input.principal, the caller that
   * registers it: only it may call tools as the session. */
  registerSession(input: Parameters<CollabStore['registerSession']>[0]): CollabSession {
    const ws = this.getWorkspace(input.nodeId, input.workspaceId);
    const cross = input.crossWorkspace ?? ws.crossWorkspaceMode;
    const session = this.store.registerSession({ ...input, crossWorkspace: cross });
    this.store.bindObject({
      objectId: session.sessionId,
      objectKind: 'agent',
      nodeId: session.nodeId,
      workspaceId: session.workspaceId,
      owner: 'agent',
      createdBySession: session.sessionId,
      metadata: { agentKind: session.agentKind, cwd: session.cwd },
    });
    this.emit({ kind: 'session_updated', session }, session.nodeId);
    return session;
  }

  endSession(sessionId: string): boolean {
    const ok = this.store.deleteSession(sessionId);
    if (ok) {
      this.wake.cancelSession(sessionId);
      this.approvals.cancelSession(sessionId);
      this.emit({ kind: 'session_ended', sessionId });
    }
    return ok;
  }

  setSessionWake(sessionId: string, enabled: boolean): CollabSession {
    const session = this.store.setSessionWake(sessionId, enabled);
    if (!enabled) this.wake.cancelSession(sessionId);
    this.emit({ kind: 'session_updated', session }, session.nodeId);
    return session;
  }

  setSessionPermissions(sessionId: string, patch: { tier?: PermissionTier; crossWorkspace?: CrossWorkspaceMode }): CollabSession {
    const session = this.store.setSessionPermissions(sessionId, patch);
    this.emit({ kind: 'session_updated', session }, session.nodeId);
    return session;
  }

  /** Publishes a new managed config bundle into the Git repo and records metadata. */
  async publishConfig(input: PublishInput): Promise<PublishResult> {
    if (!this.configRepo) throw new Fail('config_repo_unavailable', 503, 'managed config repository is not configured');
    const result = await this.configRepo.publish(input);
    if (result.status === 'published') {
      this.store.recordConfigRelease(result.release);
      this.emit({ kind: 'config_published', release: result.release });
    }
    return result;
  }

  /** Pushes and atomically activates a published config version on target nodes. */
  async activateConfig(input: { version?: string; nodeIds: string[] }, signal?: AbortSignal): Promise<NodeConfigActivation[]> {
    if (!this.configRepo) throw new Fail('config_repo_unavailable', 503, 'managed config repository is not configured');
    const bundle = await this.configRepo.getBundle(input.version ?? 'HEAD');
    if (!bundle) throw new Fail('config_not_found', 404, 'no published managed config version found');
    const activations: NodeConfigActivation[] = [];
    for (const nodeId of input.nodeIds) {
      if (!validCollabId(nodeId)) throw new Fail('invalid_node', 400, `invalid nodeId: ${nodeId}`);
      if (!this.pushConfigToNode) throw new Fail('node_push_unavailable', 503, 'node activation transport unavailable');
      const res = await this.pushConfigToNode(nodeId, bundle, signal);
      const act: NodeConfigActivation = {
        nodeId,
        activeVersion: res.activeVersion,
        activePath: res.activePath,
        retainedVersions: res.retainedVersions,
        updatedAt: this.now(),
      };
      this.store.recordNodeActivation(act);
      activations.push(act);
      this.emit({ kind: 'config_activated', activation: act }, nodeId);
    }
    return activations;
  }

  snapshot(): {
    hubId: string;
    supportedAgents: readonly string[];
    workspaces: WorkspaceState[];
    sessions: CollabSession[];
    approvals: ApprovalRecord[];
    questions: UserQuestionRecord[];
    configReleases: ManagedConfigRelease[];
    nodeActivations: NodeConfigActivation[];
  } {
    return {
      hubId: this.hubId(),
      supportedAgents: FIRST_WAVE_AGENT_KINDS,
      workspaces: this.store.listWorkspaces(),
      sessions: this.store.listSessions(),
      approvals: this.approvals.list({ pendingOnly: true }),
      questions: this.questions.list({ pendingOnly: true }),
      configReleases: this.store.listConfigReleases(),
      nodeActivations: this.store.listNodeActivations(),
    };
  }

  // --- Workspace-scoped call tracking & authorization ---

  private trackCall<T>(wsKey: string, signal: AbortSignal | undefined, fn: (callSignal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController();
    let set = this.activeCalls.get(wsKey);
    if (!set) {
      set = new Set();
      this.activeCalls.set(wsKey, set);
    }
    set.add(ac);
    const onExternalAbort = () => ac.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) ac.abort(signal.reason);
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    return fn(ac.signal).finally(() => {
      signal?.removeEventListener('abort', onExternalAbort);
      const cur = this.activeCalls.get(wsKey);
      if (cur) {
        cur.delete(ac);
        if (cur.size === 0) this.activeCalls.delete(wsKey);
      }
    });
  }

  private requireActiveSession(sessionId: string, principal: string, verifiedNodeId?: string): CollabSession {
    if (!principal) throw new Fail('unauthenticated', 401, 'collaboration calls need an authenticated caller');
    if (!sessionId || !validCollabId(sessionId)) {
      throw new Fail('invalid_session', 401, 'valid collaboration session required');
    }
    const session = this.store.getSession(sessionId);
    if (!session || session.status === 'closed') {
      throw new Fail('session_not_found', 401, 'collaboration session not found or closed');
    }
    // A session's id is no credential (listed to every viewer): it is the
    // caller it is bound to that may act as it.
    if (this.store.sessionPrincipal(sessionId) !== principal) {
      throw new Fail('session_principal_mismatch', 403, 'the session belongs to another caller');
    }
    if (verifiedNodeId && session.nodeId !== verifiedNodeId) {
      throw new Fail('session_node_mismatch', 403, 'session does not belong to the relaying node');
    }
    // Verify workspace identity belongs to this Hub and Collaboration MCP is enabled.
    this.store.verifyWorkspace({ hubId: session.hubId, nodeId: session.nodeId, workspaceId: session.workspaceId });
    if (!this.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
      throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP is disabled for this workspace');
    }
    return session;
  }

  private async enforcePolicy(input: {
    session: CollabSession;
    targetNodeId: string;
    targetWorkspaceId: string;
    objectId: string;
    objectKind: ObjectKind;
    action: string;
    capability: ActionCapability;
    targetObject?: TrackedObject;
    changesFocus?: boolean;
    closingTerminal?: boolean;
    browserAutomation?: boolean;
    approvalId?: string;
    detail?: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<void> {
    const targetRef = this.store.verifyWorkspace({ nodeId: input.targetNodeId, workspaceId: input.targetWorkspaceId });
    const targetWsKey = workspaceKey(targetRef);
    const mcpEnabled = this.isWorkspaceMcpEnabled(input.session.nodeId, input.session.workspaceId);

    const decision = evaluateActionPolicy({
      session: input.session,
      workspaceMcpEnabled: mcpEnabled,
      targetWorkspaceKey: targetWsKey,
      action: input.action,
      capability: input.capability,
      targetObject: input.targetObject,
      changesFocus: input.changesFocus,
      closingTerminal: input.closingTerminal,
      browserAutomation: input.browserAutomation,
    });

    if (decision.decision === 'allow') {
      // Even when allowed, if caller explicitly passed an approvalId, verify binding so mismatched tokens never sneak through.
      if (input.approvalId) {
        this.approvals.verifyAndConsume(input.approvalId, {
          agentSessionId: input.session.sessionId,
          objectId: input.objectId,
          action: input.action,
          workspaceKey: input.session.workspaceKey,
        });
      }
      return;
    }

    if (decision.decision === 'deny') {
      throw new Fail(decision.code, 403, decision.message);
    }

    // Approval required!
    if (input.approvalId) {
      // Strictly verify binding to (agentSessionId, objectId, action, workspaceKey) and single-use!
      this.approvals.verifyAndConsume(input.approvalId, {
        agentSessionId: input.session.sessionId,
        objectId: input.objectId,
        action: input.action,
        workspaceKey: input.session.workspaceKey,
      });
      if (!this.isWorkspaceMcpEnabled(input.session.nodeId, input.session.workspaceId)) {
        throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled');
      }
      return;
    }

    const { record, wait } = this.approvals.request({
      workspace: { hubId: input.session.hubId, nodeId: input.session.nodeId, workspaceId: input.session.workspaceId },
      agentSessionId: input.session.sessionId,
      objectId: input.objectId,
      objectKind: input.objectKind,
      action: input.action,
      reason: decision.reason,
      detail: {
        targetNodeId: input.targetNodeId,
        targetWorkspaceId: input.targetWorkspaceId,
        ...(input.detail ?? {}),
      },
      timeoutMs: this.approvalTimeoutMs(),
      signal: input.signal,
    });

    const resolved = await wait;
    if (resolved.status !== 'approved') {
      const code =
        resolved.status === 'denied' ? 'approval_denied' : resolved.status === 'expired' ? 'approval_expired' : 'approval_cancelled';
      throw new Fail(code, 403, `action '${input.action}' not approved (${resolved.status})`);
    }
    if (!this.isWorkspaceMcpEnabled(input.session.nodeId, input.session.workspaceId)) {
      throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled');
    }
    // Consume strictly with (agentSessionId, objectId, action).
    this.approvals.verifyAndConsume(record.id, {
      agentSessionId: input.session.sessionId,
      objectId: input.objectId,
      action: input.action,
      workspaceKey: input.session.workspaceKey,
    });
  }

  private notifyMessageWaiters(msg: MailboxMessage): void {
    const waiters = this.messageWaiters.get(msg.toSessionId);
    if (!waiters) return;
    for (const fn of [...waiters]) fn(msg);
  }

  // --- All 25 MCP Tools (§9.3) ---

  async callTool(sessionId: string, toolName: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<unknown> {
    const session = this.requireActiveSession(sessionId, ctx.principal, ctx.verifiedNodeId);
    return this.trackCall(session.workspaceKey, ctx.signal, async (callSignal) => {
      // Re-verify MCP enabled inside tracked call.
      if (!this.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
        throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP is disabled for this workspace');
      }
      const approvalId = typeof args.approvalId === 'string' && args.approvalId ? args.approvalId : undefined;
      // Browser calls act for the principal that started the session's
      // chain: only the desktop app's own windows and the agents they
      // started reach the built-in hub's stdio channel (its owner's browser).
      const browserCaller: BrowserCaller = {
        client: ctx.client,
        ...(ctx.verifiedNodeId ? { viaNode: true } : {}),
        origin: this.store.sessionOrigin(session.sessionId) ?? '',
      };
      switch (toolName) {
        // 1. Identity & discovery
        case 'whoami':
          return this.toolWhoami(session);
        case 'guide':
          return this.toolGuide(session);
        case 'list_node':
          return this.toolListNode(session);
        case 'read_node':
          return this.toolReadNode(session, args);
        case 'list_terminal':
          return this.toolListTerminal(session, args, approvalId, callSignal);
        case 'read_terminal':
          return this.toolReadTerminal(session, args, approvalId, callSignal);
        case 'list_agent':
          return this.toolListAgent(session, args, approvalId, callSignal);

        // 2. Terminal ops
        case 'send_text':
          return this.toolSendText(session, args, approvalId, callSignal);
        case 'send_keys':
          return this.toolSendKeys(session, args, approvalId, callSignal);
        case 'wait_for':
          return this.toolWaitFor(session, args, approvalId, callSignal);
        case 'run_in_pane':
          return this.toolRunInPane(session, args, approvalId, callSignal);
        case 'close_terminal':
          return this.toolCloseTerminal(session, args, approvalId, callSignal);

        // 3. Agent collaboration
        case 'message_agent':
          return this.toolMessageAgent(session, args, approvalId, callSignal);
        case 'inbox':
          return this.toolInbox(session, args);
        case 'reply':
          return this.toolReply(session, args, approvalId, callSignal);
        case 'wait_for_reply':
          return this.toolWaitForReply(session, args, callSignal);
        case 'start_agent':
          return this.toolStartAgent(session, args, approvalId, callSignal);
        case 'handoff':
          return this.toolHandoff(session, args, approvalId, callSignal);

        // 4. Files, preview & web
        case 'open_file':
          return this.toolOpenFile(session, args, approvalId, callSignal);
        case 'open_preview':
          return this.toolOpenPreview(session, args, approvalId, callSignal);
        case 'open_browser':
          return this.toolOpenBrowser(session, args, approvalId, callSignal);
        case 'list_browser':
          return this.toolListBrowser(session, args, browserCaller, approvalId, callSignal);
        case 'read_browser':
          return this.toolReadBrowser(session, args, browserCaller, approvalId, callSignal);
        case 'browser_act':
          return this.toolBrowserAct(session, args, browserCaller, approvalId, callSignal);
        case 'browser_takeover_status':
          return this.toolBrowserTakeoverStatus(session, args, browserCaller, approvalId, callSignal);

        // 5. User comms
        case 'notify_user':
          return this.toolNotifyUser(session, args);
        case 'ask_user':
          return this.toolAskUser(session, args, callSignal);

        default:
          throw new Fail('unknown_tool', 400, `unknown tool: ${toolName}`);
      }
    });
  }

  private toolWhoami(session: CollabSession) {
    const ws = this.getWorkspace(session.nodeId, session.workspaceId);
    return {
      hubId: session.hubId,
      nodeId: session.nodeId,
      workspaceId: session.workspaceId,
      workspaceKey: session.workspaceKey,
      sessionId: session.sessionId,
      agentKind: session.agentKind,
      cwd: session.cwd,
      permissions: session.permissions,
      effectivePermissions: session.effectivePermissions,
      wakeEnabled: session.wakeEnabled,
      chainId: session.chainId ?? null,
      chainDepth: session.chainDepth,
      mcpEnabled: ws.mcpEnabled,
      managedConfigEnabled: ws.managedConfigEnabled,
    };
  }

  private toolGuide(session: CollabSession) {
    return {
      product: NAME,
      server: `${SLUG}-collab`,
      workspaceKey: session.workspaceKey,
      supportedAgents: FIRST_WAVE_AGENT_KINDS,
      rules: {
        sameWorkspace:
          'Reading and typing in same-workspace terminals is allowed by default; closing user terminals, operating protected terminals, and changing UI focus require user confirmation.',
        crossWorkspace: 'Cross-workspace operations require per-action approval unless Full Access is explicitly enabled by the user.',
        chainPermissions:
          'Effective permissions along a chain are the intersection of sender and receiver permissions; low-permission to high-permission messages go to mailbox only without waking; approvals and credentials never transfer.',
        approvalBinding: 'Every approval binds strictly to (agentSession, objectId, action) and is single-use.',
        screenReads: 'Background terminal screen reads always use lines: 0 to avoid scrolling alternate-screen programs.',
      },
      limits: {
        maxMessageBytes: MAX_MESSAGE_BYTES,
        maxMessagesPerMailbox: MAX_MESSAGES_PER_MAILBOX,
        mailboxRetentionDays: 7,
        defaultWaitSeconds: DEFAULT_WAIT_SECONDS,
        maxWaitSeconds: MAX_WAIT_SECONDS,
        maxChainWakes: MAX_CHAIN_WAKES,
        maxQueuedTurnsPerAgent: MAX_QUEUED_TURNS_PER_AGENT,
        retainedConfigVersions: MAX_RETAINED_CONFIG_VERSIONS,
      },
    };
  }

  private toolListNode(session: CollabSession) {
    if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
    return { hubId: this.hubId(), nodes: this.listNodesFn() };
  }

  private toolReadNode(session: CollabSession, args: Record<string, unknown>) {
    if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    if (!validCollabId(nodeId)) throw new Fail('invalid_node', 400, 'invalid nodeId');
    const node = this.listNodesFn().find((n) => n.id === nodeId);
    const workspaces = this.store.listWorkspaces().filter((w) => w.nodeId === nodeId);
    const sessions = this.store.listSessions({ nodeId });
    const activation = this.store.listNodeActivations().find((a) => a.nodeId === nodeId) ?? null;
    return {
      hubId: this.hubId(),
      nodeId,
      node: node ?? { id: nodeId, label: nodeId, status: 'unknown', local: false },
      workspaces,
      activeAgentCount: sessions.length,
      configActivation: activation,
    };
  }

  private async resolveTargetTerminal(
    session: CollabSession,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ nodeId: string; terminalId: string; workspaceId: string; tracked?: TrackedObject }> {
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    const terminalId = typeof args.terminalId === 'string' ? args.terminalId : '';
    if (!validCollabId(nodeId)) throw new Fail('invalid_node', 400, 'invalid nodeId');
    if (!terminalId || terminalId.length > 128 || /[\x00-\x1f\x7f/]/.test(terminalId)) {
      throw new Fail('invalid_terminal', 400, 'invalid terminalId');
    }
    const storeObj = this.store.getObject(terminalId);
    const rawTracked = storeObj?.objectKind === 'terminal' ? storeObj : undefined;
    const liveList = this.terminals ? await this.terminals.list(nodeId, signal) : [];
    const live = liveList.find((t) => t.terminalId === terminalId);

    // Reject node mismatch when the terminal is bound to another node and is not a
    // distinct live terminal on the requested node.
    if (rawTracked && rawTracked.nodeId !== nodeId && !live) {
      throw new Fail('terminal_node_mismatch', 403, 'terminal belongs to a different node');
    }
    const tracked = rawTracked && rawTracked.nodeId === nodeId ? rawTracked : undefined;
    const liveWorkspaceId = typeof live?.workspaceId === 'string' && live.workspaceId ? live.workspaceId : undefined;
    const workspaceId =
      tracked?.workspaceId ??
      liveWorkspaceId ??
      (typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId);
    if (!validCollabId(workspaceId)) throw new Fail('invalid_workspace', 400, 'invalid workspaceId');

    // Merge tracked store metadata and live terminal labels so protected/owner/workspace
    // checks always apply even to untracked user terminals.
    let targetObject: TrackedObject | undefined = tracked;
    if (tracked && live) {
      const ref = this.store.verifyWorkspace({ nodeId, workspaceId });
      targetObject = {
        ...tracked,
        workspaceId: ref.workspaceId,
        workspaceKey: workspaceKey(ref),
        owner: tracked.owner ?? live.owner ?? 'user',
        protected: Boolean(tracked.protected || live.protected),
      };
    } else if (!tracked && live) {
      const ref = this.store.verifyWorkspace({ nodeId, workspaceId });
      targetObject = {
        objectId: terminalId,
        objectKind: 'terminal',
        hubId: ref.hubId,
        nodeId: ref.nodeId,
        workspaceId: ref.workspaceId,
        workspaceKey: workspaceKey(ref),
        owner: live.owner ?? 'user',
        protected: Boolean(live.protected),
        metadata: {},
        createdAt: 0,
      };
    }

    return { nodeId, terminalId, workspaceId, tracked: targetObject };
  }

  private async toolListTerminal(
    session: CollabSession,
    args: Record<string, unknown>,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: `node:${nodeId}/ws:${workspaceId}`,
      objectKind: 'terminal',
      action: 'list_terminal',
      capability: 'read',
      approvalId,
      signal,
    });
    const raw: TerminalInfo[] = this.terminals ? await this.terminals.list(nodeId, signal) : [];
    const trackedById = new Map(this.store.listObjects({ nodeId, objectKind: 'terminal' }).map((o) => [o.objectId, o]));
    const terminals = raw
      .map((t) => {
        const obj = trackedById.get(t.terminalId);
        return {
          ...t,
          workspaceId: obj?.workspaceId ?? (t.workspaceId || workspaceId),
          owner: obj?.owner ?? t.owner ?? 'user',
          protected: Boolean(obj?.protected || t.protected),
        };
      })
      .filter((t) => t.workspaceId === workspaceId);
    return { nodeId, workspaceId, terminals };
  }

  private async toolReadTerminal(
    session: CollabSession,
    args: Record<string, unknown>,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const { nodeId, terminalId, workspaceId, tracked } = await this.resolveTargetTerminal(session, args, signal);
    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: terminalId,
      objectKind: 'terminal',
      action: 'read_terminal',
      capability: 'read',
      targetObject: tracked,
      approvalId,
      detail: { terminalId },
      signal,
    });
    if (!this.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
    // ALWAYS pass lines: 0 per AGENTS.md and PLAN.md §9.3 so background reads
    // never scroll alternate-screen programs.
    const res = await this.terminals.readScreen(nodeId, terminalId, { lines: 0, signal });
    return { nodeId, terminalId, lines: 0, text: res.text };
  }

  private async toolListAgent(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : undefined;
    const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : undefined;
    if (nodeId || workspaceId) {
      await this.enforcePolicy({
        session,
        targetNodeId: nodeId ?? session.nodeId,
        targetWorkspaceId: workspaceId ?? session.workspaceId,
        objectId: `agents:${nodeId ?? session.nodeId}/${workspaceId ?? session.workspaceId}`,
        objectKind: 'agent',
        action: 'list_agent',
        capability: 'read',
        approvalId,
        signal,
      });
    } else if (!session.effectivePermissions.read) {
      throw new Fail('permission_denied', 403, 'read permission required');
    }
    const sessions = this.store.listSessions({ nodeId, workspaceId }).map((s) => ({
      sessionId: s.sessionId,
      agentKind: s.agentKind,
      nodeId: s.nodeId,
      workspaceId: s.workspaceId,
      workspaceKey: s.workspaceKey,
      cwd: s.cwd,
      status: s.status,
      wakeEnabled: s.wakeEnabled,
      tier: s.effectivePermissions.tier,
      crossWorkspace: s.effectivePermissions.crossWorkspace,
    }));
    return { hubId: this.hubId(), agents: sessions };
  }

  private async toolSendText(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text) throw new Fail('invalid_params', 400, 'send_text requires non-empty text');
    if (Buffer.byteLength(text, 'utf8') > 64 * 1024) throw new Fail('text_too_large', 413, 'text exceeds 64 KiB');
    const { nodeId, terminalId, workspaceId, tracked } = await this.resolveTargetTerminal(session, args, signal);
    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: terminalId,
      objectKind: 'terminal',
      action: 'send_text',
      capability: 'input',
      targetObject: tracked,
      approvalId,
      detail: { terminalId, bytes: Buffer.byteLength(text, 'utf8') },
      signal,
    });
    if (!this.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
    await this.terminals.sendText(nodeId, terminalId, text, signal);
    return { ok: true, nodeId, terminalId, bytes: Buffer.byteLength(text, 'utf8') };
  }

  private async toolSendKeys(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const keys = Array.isArray(args.keys) ? args.keys : typeof args.keys === 'string' ? [args.keys] : [];
    if (keys.length === 0 || keys.length > 64 || !keys.every((k) => typeof k === 'string')) {
      throw new Fail('invalid_params', 400, 'send_keys requires 1-64 key strings');
    }
    const encoded = encodeTerminalKeys(keys as string[]);
    const { nodeId, terminalId, workspaceId, tracked } = await this.resolveTargetTerminal(session, args, signal);
    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: terminalId,
      objectKind: 'terminal',
      action: 'send_keys',
      capability: 'input',
      targetObject: tracked,
      approvalId,
      detail: { terminalId, keys },
      signal,
    });
    if (!this.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
    await this.terminals.sendKeys(nodeId, terminalId, encoded, signal);
    return { ok: true, nodeId, terminalId, sentKeys: keys.length };
  }

  private async toolWaitFor(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const pattern = typeof args.pattern === 'string' ? args.pattern : '';
    if (!pattern || pattern.length > 512) throw new Fail('invalid_params', 400, 'wait_for requires pattern (1-512 chars)');
    const useRegex = args.regex === true;
    let re: RegExp | undefined;
    if (useRegex) {
      try {
        re = new RegExp(pattern);
      } catch {
        throw new Fail('bad_regex', 400, 'invalid regex pattern');
      }
    }
    const timeoutMs = clampWaitMs(typeof args.timeoutSec === 'number' ? args.timeoutSec : undefined, this.defaultWaitSeconds());
    const { nodeId, terminalId, workspaceId, tracked } = await this.resolveTargetTerminal(session, args, signal);
    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: terminalId,
      objectKind: 'terminal',
      action: 'wait_for',
      capability: 'read',
      targetObject: tracked,
      approvalId,
      detail: { terminalId, timeoutMs },
      signal,
    });
    if (!this.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');

    const started = this.now();
    const deadline = started + timeoutMs;
    let lastText = '';
    while (true) {
      if (signal.aborted || !this.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
        throw new Fail('collab_mcp_disabled', 403, 'wait_for cancelled');
      }
      // Always lines: 0!
      const res = await this.terminals.readScreen(nodeId, terminalId, { lines: 0, signal });
      lastText = res.text;
      const matched = re ? re.test(lastText) : lastText.includes(pattern);
      if (matched) {
        return { matched: true, nodeId, terminalId, text: lastText, elapsedMs: this.now() - started };
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        return { matched: false, nodeId, terminalId, text: lastText, elapsedMs: this.now() - started };
      }
      await sleepAbortable(Math.min(this.pollIntervalMs, remaining), signal);
    }
  }

  private async toolRunInPane(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
    const command = typeof args.command === 'string' ? args.command : undefined;
    const cwd = typeof args.cwd === 'string' ? args.cwd : session.cwd;
    const focus = args.focus === true;
    if (cwd && !validCleanPosixPath(cwd)) throw new Fail('invalid_path', 400, 'cwd must be a clean absolute POSIX path');
    const objectId = `pane:${nodeId}/${workspaceId}`;

    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId,
      objectKind: 'terminal',
      action: 'run_in_pane',
      capability: 'manageTerminals',
      changesFocus: focus,
      approvalId,
      detail: { nodeId, workspaceId, command, focus },
      signal,
    });
    if (!this.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
    const created = await this.terminals.spawn(nodeId, {
      command,
      cwd,
      workspaceId,
      label: typeof args.label === 'string' ? args.label.slice(0, 64) : undefined,
      signal,
    });
    // Bind created terminal to target workspace as agent-owned (§9.2).
    const bound = this.store.bindObject({
      objectId: created.terminalId,
      objectKind: 'terminal',
      nodeId,
      workspaceId,
      owner: 'agent',
      createdBySession: session.sessionId,
      protected: false,
      metadata: { cwd, ...(command ? { command } : {}) },
    });
    if (focus) {
      this.emit({ kind: 'ui_action', action: 'focus_terminal', nodeId, workspaceId, terminalId: created.terminalId }, nodeId);
    }
    return {
      terminalId: created.terminalId,
      nodeId,
      workspaceId,
      workspaceKey: bound.workspaceKey,
      owner: bound.owner,
    };
  }

  private async toolCloseTerminal(
    session: CollabSession,
    args: Record<string, unknown>,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const { nodeId, terminalId, workspaceId, tracked } = await this.resolveTargetTerminal(session, args, signal);
    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: terminalId,
      objectKind: 'terminal',
      action: 'close_terminal',
      capability: 'manageTerminals',
      targetObject: tracked,
      closingTerminal: true,
      approvalId,
      detail: { terminalId, owner: tracked?.owner ?? 'user' },
      signal,
    });
    if (!this.terminals) throw new Fail('terminals_unavailable', 503, 'terminal bridge unavailable');
    await this.terminals.close(nodeId, terminalId, signal);
    const existing = this.store.getObject(terminalId);
    if (existing && existing.nodeId === nodeId) this.store.removeObject(terminalId);
    return { ok: true, nodeId, terminalId };
  }

  private async toolMessageAgent(
    session: CollabSession,
    args: Record<string, unknown>,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const toSessionId = typeof args.toSessionId === 'string' ? args.toSessionId : '';
    const body = typeof args.body === 'string' ? args.body : '';
    const subject = typeof args.subject === 'string' ? args.subject : '';
    const deliveryId = typeof args.deliveryId === 'string' && args.deliveryId ? args.deliveryId : undefined;
    const replyTo = typeof args.replyTo === 'string' && args.replyTo ? args.replyTo : undefined;
    if (!toSessionId || !body) throw new Fail('invalid_params', 400, 'message_agent requires toSessionId and body');

    // Approvals & credentials NEVER transfer with messages (§9.2).
    assertNoTransferableSecretsOrApprovals({
      text: `${subject}\n${body}`,
      metadata: typeof args.metadata === 'object' && args.metadata !== null ? (args.metadata as Record<string, unknown>) : undefined,
    });
    if ('approvals' in args || 'credentials' in args || 'env' in args || 'secrets' in args) {
      throw new Fail('non_transferable_data', 400, 'approvals and credentials cannot transfer with messages');
    }

    const receiver = this.store.getSession(toSessionId);
    if (!receiver || receiver.status === 'closed') {
      throw new Fail('recipient_not_found', 404, 'recipient agent session not found');
    }

    await this.enforcePolicy({
      session,
      targetNodeId: receiver.nodeId,
      targetWorkspaceId: receiver.workspaceId,
      objectId: receiver.sessionId,
      objectKind: 'agent',
      action: 'message_agent',
      capability: 'input',
      approvalId,
      detail: { toSessionId: receiver.sessionId, subject },
      signal,
    });

    const chainId =
      (typeof args.chainId === 'string' && validCollabId(args.chainId) ? args.chainId : undefined) ??
      session.chainId ??
      `chain_${randomBytes(8).toString('hex')}`;

    // Chain permission is at most the intersection of sender and receiver permissions (§9.2).
    const effectivePermissions = intersectPermissions(session.effectivePermissions, receiver.effectivePermissions);

    const sent = this.store.sendMessage({
      deliveryId,
      chainId,
      replyTo,
      fromSessionId: session.sessionId,
      fromWorkspaceKey: session.workspaceKey,
      toSessionId: receiver.sessionId,
      toWorkspaceKey: receiver.workspaceKey,
      subject,
      body,
      effectivePermissions,
    });

    const effectiveDeliveryId = deliveryId ?? sent.message.id;
    let wakeOutcome: WakeOutcome;
    if (sent.deduplicated) {
      wakeOutcome = { woken: false, status: 'deduplicated' };
    } else {
      this.notifyMessageWaiters(sent.message);
      this.emit({ kind: 'mailbox_message', message: sent.message }, receiver.nodeId);
      wakeOutcome = this.wake.considerWake({
        sender: session,
        receiver,
        message: sent.message,
        deliveryId: effectiveDeliveryId,
      });
    }

    return {
      messageId: sent.message.id,
      chainId: sent.message.chainId,
      deliveryId: effectiveDeliveryId,
      deduplicated: sent.deduplicated,
      effectivePermissions,
      wake: wakeOutcome,
    };
  }

  private toolInbox(session: CollabSession, args: Record<string, unknown>) {
    if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
    const unreadOnly = args.unreadOnly === true;
    const markRead = args.markRead !== false;
    const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : 50;
    const messages = this.store.listInbox(session.sessionId, { unreadOnly, markRead, limit });
    return {
      sessionId: session.sessionId,
      totalInMailbox: this.store.countInbox(session.sessionId),
      messages,
    };
  }

  private async toolReply(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const messageId = typeof args.messageId === 'string' ? args.messageId : '';
    const body = typeof args.body === 'string' ? args.body : '';
    if (!messageId || !body) throw new Fail('invalid_params', 400, 'reply requires messageId and body');

    const original = this.store.getMessage(messageId);
    if (!original) throw new Fail('message_not_found', 404, 'original message not found');
    if (original.toSessionId !== session.sessionId) {
      throw new Fail('forbidden', 403, 'cannot reply to a message addressed to another session');
    }

    // Inherit chainId and intersect permissions with the original chain's effective permissions.
    const senderWithChainPerms: CollabSession = {
      ...session,
      effectivePermissions: intersectPermissions(session.effectivePermissions, original.effectivePermissions),
      chainId: original.chainId,
    };
    return this.toolMessageAgent(
      senderWithChainPerms,
      {
        toSessionId: original.fromSessionId,
        body,
        subject: original.subject ? `Re: ${original.subject}` : '',
        replyTo: original.id,
        chainId: original.chainId,
        ...(typeof args.deliveryId === 'string' ? { deliveryId: args.deliveryId } : {}),
      },
      approvalId,
      signal,
    );
  }

  private async toolWaitForReply(session: CollabSession, args: Record<string, unknown>, signal: AbortSignal) {
    if (!session.effectivePermissions.read) throw new Fail('permission_denied', 403, 'read permission required');
    const messageId = typeof args.messageId === 'string' && args.messageId ? args.messageId : undefined;
    const chainId = typeof args.chainId === 'string' && args.chainId ? args.chainId : undefined;
    const timeoutMs = clampWaitMs(typeof args.timeoutSec === 'number' ? args.timeoutSec : undefined, this.defaultWaitSeconds());
    const started = this.now();

    if (messageId) {
      const existing = this.store.findReply(messageId, session.sessionId);
      if (existing) {
        return { received: true, message: existing, elapsedMs: 0 };
      }
    }

    return new Promise((resolve, reject) => {
      let waiters = this.messageWaiters.get(session.sessionId);
      if (!waiters) {
        waiters = new Set();
        this.messageWaiters.set(session.sessionId, waiters);
      }

      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const cur = this.messageWaiters.get(session.sessionId);
        if (cur) {
          cur.delete(onMsg);
          if (cur.size === 0) this.messageWaiters.delete(session.sessionId);
        }
      };

      const onMsg = (msg: MailboxMessage) => {
        if (messageId && msg.replyTo !== messageId) return;
        if (!messageId && chainId && msg.chainId !== chainId) return;
        cleanup();
        resolve({ received: true, message: msg, elapsedMs: this.now() - started });
      };

      const onAbort = () => {
        cleanup();
        reject(new Fail('collab_mcp_disabled', 403, 'wait_for_reply cancelled'));
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({ received: false, elapsedMs: this.now() - started });
      }, timeoutMs);
      timer.unref?.();

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      waiters.add(onMsg);
    });
  }

  private async toolStartAgent(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const agentKind = typeof args.agentKind === 'string' ? args.agentKind : '';
    if (!isFirstWaveAgentKind(agentKind)) {
      throw new Fail('unsupported_agent_kind', 400, `agentKind must be one of: ${FIRST_WAVE_AGENT_KINDS.join(', ')}`);
    }
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
    const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : session.cwd;
    const prompt = typeof args.prompt === 'string' ? args.prompt : undefined;
    const focus = args.focus === true;
    if (!validCleanPosixPath(cwd)) throw new Fail('invalid_path', 400, 'cwd must be a clean absolute POSIX path');
    if (prompt) assertNoTransferableSecretsOrApprovals({ text: prompt });

    const targetRef = this.store.verifyWorkspace({ nodeId, workspaceId });
    const targetWsKey = workspaceKey(targetRef);

    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: `start_agent:${nodeId}/${workspaceId}/${agentKind}`,
      objectKind: 'agent',
      action: 'start_agent',
      capability: 'manageAgents',
      changesFocus: focus,
      approvalId,
      detail: { agentKind, cwd, focus },
      signal,
    });

    const spawnedId = this.chats
      ? (await this.chats.startAgent({ nodeId, workspaceId, agentKind, cwd, prompt, signal })).sessionId
      : `sess_${randomBytes(12).toString('hex')}`;

    // Spawned session gets target workspace defaults intersected with caller's
    // effective permissions so a lower-privilege agent can never spawn a
    // higher-privilege one, and never inherits caller's approvals or credentials.
    const targetWs = this.getWorkspace(nodeId, workspaceId);
    const childBase = defaultPermissions(targetWsKey, 'standard', targetWs.crossWorkspaceMode);
    const intersected = intersectPermissions(session.effectivePermissions, {
      ...childBase,
      allowedWorkspaces: [targetWsKey],
    });
    const childEffective = {
      ...intersected,
      allowedWorkspaces: intersected.allowedWorkspaces.length ? intersected.allowedWorkspaces : [targetWsKey],
    };

    const created = this.store.registerSession({
      sessionId: spawnedId,
      // The spawned agent runs on nodeId: it calls through that node's own
      // connection, not as its spawner, yet acts for its spawner's origin.
      principal: nodePrincipal(nodeId),
      origin: this.store.sessionOrigin(session.sessionId) ?? '',
      nodeId,
      workspaceId,
      agentKind,
      cwd,
      permissions: childBase,
      effectivePermissions: childEffective,
      wakeEnabled: false,
      chainId: session.chainId ?? `chain_${randomBytes(8).toString('hex')}`,
      chainDepth: session.chainDepth + 1,
    });
    this.store.bindObject({
      objectId: created.sessionId,
      objectKind: 'agent',
      nodeId,
      workspaceId,
      owner: 'agent',
      createdBySession: session.sessionId,
      metadata: { agentKind, cwd },
    });
    this.emit({ kind: 'session_updated', session: created }, nodeId);
    if (focus) {
      this.emit({ kind: 'ui_action', action: 'focus_agent', nodeId, workspaceId, sessionId: created.sessionId }, nodeId);
    }
    return {
      sessionId: created.sessionId,
      agentKind: created.agentKind,
      nodeId: created.nodeId,
      workspaceId: created.workspaceId,
      workspaceKey: created.workspaceKey,
      effectivePermissions: created.effectivePermissions,
    };
  }

  private async toolHandoff(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const summary = typeof args.summary === 'string' ? args.summary : '';
    if (!summary) throw new Fail('invalid_params', 400, 'handoff requires summary');
    if (Buffer.byteLength(summary, 'utf8') > MAX_MESSAGE_BYTES) {
      throw new Fail('message_too_large', 413, `handoff summary exceeds ${MAX_MESSAGE_BYTES} bytes`);
    }
    // Approvals & credentials NEVER transfer with handoffs (§9.2).
    if ('approvals' in args || 'credentials' in args || 'env' in args || 'secrets' in args || 'approvalToken' in args) {
      throw new Fail('non_transferable_data', 400, 'approvals and credentials cannot transfer during handoff');
    }
    assertNoTransferableSecretsOrApprovals({
      text: summary,
      metadata: typeof args.context === 'object' && args.context !== null ? (args.context as Record<string, unknown>) : undefined,
    });

    let targetSessionId = typeof args.targetSessionId === 'string' ? args.targetSessionId : '';
    if (!targetSessionId) {
      if (typeof args.targetAgentKind !== 'string' || !args.targetAgentKind) {
        throw new Fail('invalid_params', 400, 'handoff requires targetSessionId or targetAgentKind');
      }
      const started = (await this.toolStartAgent(
        session,
        {
          agentKind: args.targetAgentKind,
          nodeId: args.nodeId,
          workspaceId: args.workspaceId,
          cwd: args.cwd,
          focus: args.focus,
        },
        approvalId,
        signal,
      )) as { sessionId: string };
      targetSessionId = started.sessionId;
    }

    const receiver = this.store.getSession(targetSessionId);
    if (!receiver || receiver.status === 'closed') {
      throw new Fail('recipient_not_found', 404, 'handoff target session not found');
    }

    await this.enforcePolicy({
      session,
      targetNodeId: receiver.nodeId,
      targetWorkspaceId: receiver.workspaceId,
      objectId: receiver.sessionId,
      objectKind: 'agent',
      action: 'handoff',
      capability: 'manageAgents',
      approvalId: args.targetSessionId ? approvalId : undefined,
      detail: { fromSessionId: session.sessionId, toSessionId: receiver.sessionId },
      signal,
    });

    const deliveryId = typeof args.deliveryId === 'string' && args.deliveryId ? args.deliveryId : undefined;
    const chainId = session.chainId ?? `chain_${randomBytes(8).toString('hex')}`;
    const effectivePermissions = intersectPermissions(session.effectivePermissions, receiver.effectivePermissions);
    const sent = this.store.sendMessage({
      deliveryId,
      chainId,
      fromSessionId: session.sessionId,
      fromWorkspaceKey: session.workspaceKey,
      toSessionId: receiver.sessionId,
      toWorkspaceKey: receiver.workspaceKey,
      subject: typeof args.subject === 'string' ? args.subject : 'Handoff',
      body: summary,
      effectivePermissions,
    });

    const effectiveDeliveryId = deliveryId ?? sent.message.id;
    let wake: WakeOutcome;
    if (sent.deduplicated) {
      wake = { woken: false, status: 'deduplicated' };
    } else {
      if (this.chats?.handoffAgent) {
        await this.chats.handoffAgent({
          nodeId: receiver.nodeId,
          fromSessionId: session.sessionId,
          toSessionId: receiver.sessionId,
          summary,
          signal,
        });
      }
      this.notifyMessageWaiters(sent.message);
      this.emit({ kind: 'mailbox_message', message: sent.message }, receiver.nodeId);
      wake = this.wake.considerWake({
        sender: session,
        receiver,
        message: sent.message,
        deliveryId: effectiveDeliveryId,
      });
    }

    return {
      handoffMessageId: sent.message.id,
      targetSessionId: receiver.sessionId,
      chainId: sent.message.chainId,
      deliveryId: effectiveDeliveryId,
      deduplicated: sent.deduplicated,
      effectivePermissions,
      approvalsTransferred: false,
      credentialsTransferred: false,
      wake,
    };
  }

  private async toolOpenFile(session: CollabSession, args: Record<string, unknown>, approvalId: string | undefined, signal: AbortSignal) {
    const filePath = typeof args.path === 'string' ? args.path : '';
    if (!validCleanPosixPath(filePath)) throw new Fail('invalid_path', 400, 'path must be a clean absolute POSIX path');
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
    const focus = args.focus === true;
    const line = typeof args.line === 'number' && Number.isInteger(args.line) && args.line > 0 ? args.line : undefined;
    const normalizedPath = posix.normalize(filePath);
    const objectId = `file:${nodeId}:${normalizedPath}`;

    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId,
      objectKind: 'file',
      action: 'open_file',
      capability: 'uiActions',
      changesFocus: focus,
      approvalId,
      detail: { path: normalizedPath, line, focus },
      signal,
    });

    this.store.bindObject({
      objectId,
      objectKind: 'file',
      nodeId,
      workspaceId,
      owner: 'agent',
      createdBySession: session.sessionId,
      metadata: { path: normalizedPath, ...(line ? { line } : {}) },
    });
    this.emit({ kind: 'ui_action', action: 'open_file', nodeId, workspaceId, path: normalizedPath, line, focus }, nodeId);
    return { ok: true, objectId, nodeId, workspaceId, path: normalizedPath, ...(line ? { line } : {}), focus };
  }

  private async toolOpenPreview(
    session: CollabSession,
    args: Record<string, unknown>,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const filePath = typeof args.path === 'string' ? args.path : '';
    if (!validCleanPosixPath(filePath)) throw new Fail('invalid_path', 400, 'path must be a clean absolute POSIX path');
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
    const focus = args.focus === true;
    const normalizedPath = posix.normalize(filePath);
    const objectId = `preview:${nodeId}:${normalizedPath}`;

    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId,
      objectKind: 'pane',
      action: 'open_preview',
      capability: 'uiActions',
      changesFocus: focus,
      approvalId,
      detail: { path: normalizedPath, focus },
      signal,
    });

    this.store.bindObject({
      objectId,
      objectKind: 'pane',
      nodeId,
      workspaceId,
      owner: 'agent',
      createdBySession: session.sessionId,
      metadata: { path: normalizedPath, kind: 'preview' },
    });
    this.emit({ kind: 'ui_action', action: 'open_preview', nodeId, workspaceId, path: normalizedPath, focus }, nodeId);
    return { ok: true, objectId, nodeId, workspaceId, path: normalizedPath, focus };
  }

  private async toolOpenBrowser(
    session: CollabSession,
    args: Record<string, unknown>,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const rawUrl = typeof args.url === 'string' ? args.url : '';
    if (!isSafeBrowserAutomationUrl(rawUrl, this.forbiddenBrowserOrigins)) {
      throw new Fail('invalid_url', 400, 'open_browser requires a safe external http(s) URL');
    }
    const safeUrl = sanitizeBrowserUrl(rawUrl, this.forbiddenBrowserOrigins);
    if (!safeUrl) throw new Fail('invalid_url', 400, 'open_browser requires a valid http(s) URL');
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
    const focus = args.focus === true;
    const viewId = `bview_${randomBytes(8).toString('hex')}`;

    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: viewId,
      objectKind: 'browser',
      action: 'open_browser',
      capability: 'uiActions',
      changesFocus: focus,
      approvalId,
      detail: { url: safeUrl, focus },
      signal,
    });

    this.store.bindObject({
      objectId: viewId,
      objectKind: 'browser',
      nodeId,
      workspaceId,
      owner: 'agent',
      createdBySession: session.sessionId,
      metadata: { url: safeUrl },
    });
    this.emit({ kind: 'ui_action', action: 'open_browser', nodeId, workspaceId, viewId, url: safeUrl, focus }, nodeId);
    return { ok: true, viewId, nodeId, workspaceId, url: safeUrl, focus };
  }

  private async toolListBrowser(
    session: CollabSession,
    args: Record<string, unknown>,
    caller: BrowserCaller,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId;
    const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId;
    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: `browser:${nodeId}/${workspaceId}`,
      objectKind: 'browser',
      action: 'list_browser',
      capability: 'read',
      approvalId,
      signal,
    });
    const res = await this.browser.listViews({ ...caller, nodeId, workspaceId, signal });
    return {
      status: res.status,
      ...(res.code ? { code: res.code } : {}),
      views: res.views.map((v) => ({ ...v, url: sanitizeBrowserUrl(v.url, this.forbiddenBrowserOrigins) })).filter((v) => v.url !== ''),
    };
  }

  private async toolReadBrowser(
    session: CollabSession,
    args: Record<string, unknown>,
    caller: BrowserCaller,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const viewId = typeof args.viewId === 'string' ? args.viewId : '';
    if (!viewId || !validCollabId(viewId)) throw new Fail('invalid_view', 400, 'read_browser requires a valid viewId');
    const tracked = this.store.getObject(viewId);
    if (tracked && tracked.objectKind !== 'browser') {
      throw new Fail('invalid_view', 400, 'target object is not a browser view');
    }
    const nodeId = tracked?.nodeId ?? (typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId);
    const workspaceId =
      tracked?.workspaceId ?? (typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId);

    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: viewId,
      objectKind: 'browser',
      action: 'read_browser',
      capability: 'read',
      targetObject: tracked,
      approvalId,
      detail: { viewId },
      signal,
    });

    const raw = await this.browser.readView(viewId, { ...caller, nodeId, workspaceId, signal });
    return sanitizeBrowserReadResult(raw);
  }

  private normalizeAndValidateBrowserAct(args: Record<string, unknown>): {
    viewId: string;
    action: BrowserCdpAction;
    params: Record<string, unknown>;
  } {
    const viewId = typeof args.viewId === 'string' ? args.viewId : '';
    if (!viewId || !validCollabId(viewId)) {
      throw new Fail('invalid_view', 400, 'browser_act requires a valid viewId');
    }
    const rawAction = typeof args.action === 'string' ? args.action : '';
    const mapped = rawAction === 'pressKey' ? 'press_key' : rawAction === 'waitForSelector' ? 'wait_for_selector' : rawAction;
    if (!(BROWSER_CDP_ACTIONS as readonly string[]).includes(mapped)) {
      throw new Fail('invalid_params', 400, `browser_act action must be one of: ${BROWSER_CDP_ACTIONS.join(', ')}`);
    }
    const action = mapped as BrowserCdpAction;
    const base =
      typeof args.params === 'object' && args.params !== null && !Array.isArray(args.params)
        ? { ...(args.params as Record<string, unknown>) }
        : {};
    for (const k of [
      'url',
      'selector',
      'ref',
      'text',
      'clear',
      'key',
      'modifiers',
      'x',
      'y',
      'button',
      'clickCount',
      'deltaX',
      'deltaY',
      'visible',
      'timeoutMs',
      'format',
      'quality',
      'fullPage',
      'maxElements',
      'maxBytes',
    ] as const) {
      if (args[k] !== undefined && base[k] === undefined) base[k] = args[k];
    }

    switch (action) {
      case 'navigate': {
        const url = typeof base.url === 'string' ? base.url : '';
        if (!isSafeBrowserAutomationUrl(url, this.forbiddenBrowserOrigins)) {
          throw new Fail('invalid_url', 400, 'navigate requires a safe external http(s) URL (Hub origins are forbidden)');
        }
        break;
      }
      case 'click': {
        const hasSel = typeof base.selector === 'string' && base.selector.trim().length > 0 && base.selector.length <= 512;
        const hasRef = typeof base.ref === 'string' && /^e\d{1,4}$/.test(base.ref.trim());
        const hasCoords =
          typeof base.x === 'number' &&
          typeof base.y === 'number' &&
          Number.isFinite(base.x) &&
          Number.isFinite(base.y) &&
          base.x >= 0 &&
          base.y >= 0;
        if (!hasSel && !hasRef && !hasCoords) {
          throw new Fail('invalid_params', 400, 'click requires selector, ref, or non-negative (x, y) coordinates');
        }
        break;
      }
      case 'type': {
        const text = typeof base.text === 'string' ? base.text : '';
        if (!text || Buffer.byteLength(text, 'utf8') > 16 * 1024) {
          throw new Fail('invalid_params', 400, 'type requires non-empty text (max 16 KiB)');
        }
        break;
      }
      case 'press_key': {
        const key = typeof base.key === 'string' ? base.key : '';
        if (!key || key.length > 32) {
          throw new Fail('invalid_params', 400, 'press_key requires a valid key string');
        }
        break;
      }
      case 'scroll': {
        const dx = base.deltaX === undefined ? 0 : base.deltaX;
        const dy = base.deltaY === undefined ? 300 : base.deltaY;
        if (
          typeof dx !== 'number' ||
          typeof dy !== 'number' ||
          !Number.isFinite(dx) ||
          !Number.isFinite(dy) ||
          Math.abs(dx) > 10_000 ||
          Math.abs(dy) > 10_000
        ) {
          throw new Fail('invalid_params', 400, 'scroll deltaX/deltaY must be finite within [-10000, 10000]');
        }
        break;
      }
      case 'wait_for_selector': {
        const sel = typeof base.selector === 'string' ? base.selector.trim() : '';
        if (!sel || sel.length > 512) {
          throw new Fail('invalid_params', 400, 'wait_for_selector requires a non-empty selector (max 512 chars)');
        }
        break;
      }
      case 'screenshot': {
        if (base.format !== undefined && base.format !== 'png' && base.format !== 'jpeg') {
          throw new Fail('invalid_params', 400, 'screenshot format must be png or jpeg');
        }
        if (base.quality !== undefined && (typeof base.quality !== 'number' || base.quality < 1 || base.quality > 100)) {
          throw new Fail('invalid_params', 400, 'screenshot quality must be between 1 and 100');
        }
        break;
      }
      case 'snapshot':
        break;
    }

    return { viewId, action, params: base };
  }

  private trackBrowserOp<T>(viewId: string, parentSignal: AbortSignal, fn: (opSignal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController();
    let set = this.activeBrowserOps.get(viewId);
    if (!set) {
      set = new Set();
      this.activeBrowserOps.set(viewId, set);
    }
    set.add(ac);
    const onParentAbort = () => ac.abort(parentSignal.reason);
    if (parentSignal.aborted) ac.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });

    return fn(ac.signal).finally(() => {
      parentSignal.removeEventListener('abort', onParentAbort);
      const cur = this.activeBrowserOps.get(viewId);
      if (cur) {
        cur.delete(ac);
        if (cur.size === 0) this.activeBrowserOps.delete(viewId);
      }
    });
  }

  private async toolBrowserAct(
    session: CollabSession,
    args: Record<string, unknown>,
    caller: BrowserCaller,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const { viewId, action, params } = this.normalizeAndValidateBrowserAct(args);
    const tracked = this.store.getObject(viewId);
    if (tracked && tracked.objectKind !== 'browser') {
      throw new Fail('invalid_view', 400, 'target object is not a browser view');
    }
    if (tracked && typeof tracked.metadata?.url === 'string' && tracked.metadata.url) {
      if (!isSafeBrowserAutomationUrl(tracked.metadata.url, this.forbiddenBrowserOrigins)) {
        throw new Fail('invalid_url', 403, 'refused automation on unsafe or Hub-origin view');
      }
    }
    if (!session.effectivePermissions.uiActions) {
      throw new Fail('permission_denied', 403, "session lacks 'uiActions' permission");
    }

    const nodeId = tracked?.nodeId ?? (typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId);
    const workspaceId =
      tracked?.workspaceId ?? (typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId);
    const approvalAction = `browser_act:${action}`;

    // If the view is already locked out by user takeover, still reject any mismatched
    // approvalId first, then return user_takeover immediately without nagging the user.
    if (this.takenOverViews.has(viewId)) {
      if (approvalId) {
        this.approvals.verifyAndConsume(approvalId, {
          agentSessionId: session.sessionId,
          objectId: viewId,
          action: approvalAction,
          workspaceKey: session.workspaceKey,
        });
      }
      return {
        status: 'user_takeover',
        code: 'user_takeover',
        message: 'user took control of browser view; re-authorization required',
        viewId,
        action,
      };
    }
    // A browser the session's calls do not reach (another's, or none
    // attached) asks nobody for an approval no one could give.
    if ((caller.client === 'desktop' || caller.viaNode) && this.browserCdp.decider && !this.browserCdp.decider(caller.origin)) {
      return { status: 'unavailable', code: 'unavailable', message: 'no desktop browser serves this session', viewId, action };
    }

    return this.trackBrowserOp(viewId, signal, async (opSignal) => {
      try {
        // Strict §10 + §9.2 per-action approval bound to (agentSessionId, viewId, browser_act:<action>).
        await this.enforcePolicy({
          session,
          targetNodeId: nodeId,
          targetWorkspaceId: workspaceId,
          objectId: viewId,
          objectKind: 'browser',
          action: approvalAction,
          capability: 'uiActions',
          targetObject: tracked,
          browserAutomation: true,
          approvalId,
          detail: {
            viewId,
            cdpAction: action,
            ...(action === 'navigate' && typeof params.url === 'string'
              ? { url: sanitizeBrowserUrl(params.url, this.forbiddenBrowserOrigins) }
              : {}),
          },
          signal: opSignal,
        });
      } catch (err) {
        if (
          this.takenOverViews.has(viewId) ||
          (opSignal.aborted && opSignal.reason instanceof Fail && opSignal.reason.code === 'user_takeover')
        ) {
          return {
            status: 'user_takeover',
            code: 'user_takeover',
            message: 'user took control of browser view',
            viewId,
            action,
          };
        }
        throw err;
      }

      if (!this.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
        throw new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled');
      }
      if (this.takenOverViews.has(viewId)) {
        return {
          status: 'user_takeover',
          code: 'user_takeover',
          message: 'user took control of browser view; re-authorization required',
          viewId,
          action,
        };
      }

      const raw = await this.browserCdp.act(
        { viewId, action, params, sessionId: session.sessionId },
        { ...caller, nodeId, workspaceId, signal: opSignal },
      );
      if (raw.status === 'user_takeover' || raw.code === 'user_takeover') {
        this.takenOverViews.set(viewId, { reason: 'user_input', at: this.now() });
        return {
          status: 'user_takeover',
          code: 'user_takeover',
          message: raw.message ?? 'user took control of browser view',
          viewId,
          action,
        };
      }
      return sanitizeBrowserCdpResult(raw);
    });
  }

  private async toolBrowserTakeoverStatus(
    session: CollabSession,
    args: Record<string, unknown>,
    caller: BrowserCaller,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) {
    const viewId = typeof args.viewId === 'string' ? args.viewId : '';
    if (!viewId || !validCollabId(viewId)) throw new Fail('invalid_view', 400, 'browser_takeover_status requires a valid viewId');
    const tracked = this.store.getObject(viewId);
    const nodeId = tracked?.nodeId ?? (typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : session.nodeId);
    const workspaceId =
      tracked?.workspaceId ?? (typeof args.workspaceId === 'string' && args.workspaceId ? args.workspaceId : session.workspaceId);

    await this.enforcePolicy({
      session,
      targetNodeId: nodeId,
      targetWorkspaceId: workspaceId,
      objectId: viewId,
      objectKind: 'browser',
      action: 'browser_takeover_status',
      capability: 'read',
      targetObject: tracked,
      approvalId,
      detail: { viewId },
      signal,
    });
    return this.getBrowserTakeoverStatus(viewId, caller, signal);
  }

  private toolNotifyUser(session: CollabSession, args: Record<string, unknown>) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const body = typeof args.body === 'string' ? args.body : '';
    const level = args.level === 'warn' || args.level === 'error' ? args.level : 'info';
    if (!title && !body) throw new Fail('invalid_params', 400, 'notify_user requires title or body');
    if (Buffer.byteLength(title + body, 'utf8') > MAX_NOTIFY_BYTES) {
      throw new Fail('notification_too_large', 413, `notification exceeds ${MAX_NOTIFY_BYTES} bytes`);
    }
    const id = `notif_${randomBytes(8).toString('hex')}`;
    const notification = {
      id,
      sessionId: session.sessionId,
      nodeId: session.nodeId,
      workspaceId: session.workspaceId,
      workspaceKey: session.workspaceKey,
      title: title.slice(0, 200),
      body,
      level,
      createdAt: this.now(),
    };
    this.emit({ kind: 'notify', notification }, session.nodeId);
    return { ok: true, id };
  }

  private async toolAskUser(session: CollabSession, args: Record<string, unknown>, signal: AbortSignal) {
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    if (!question) throw new Fail('invalid_params', 400, 'ask_user requires question');
    if (Buffer.byteLength(question, 'utf8') > MAX_QUESTION_BYTES) {
      throw new Fail('question_too_large', 413, `question exceeds ${MAX_QUESTION_BYTES} bytes`);
    }
    const options = Array.isArray(args.options)
      ? args.options.filter((o): o is string => typeof o === 'string' && o.trim() !== '').slice(0, 16)
      : undefined;
    const timeoutMs =
      typeof args.timeoutSec === 'number' && Number.isFinite(args.timeoutSec) && args.timeoutSec > 0
        ? Math.min(this.approvalTimeoutMs(), Math.round(args.timeoutSec * 1000))
        : this.approvalTimeoutMs();

    const { wait } = this.questions.ask({
      workspace: { hubId: session.hubId, nodeId: session.nodeId, workspaceId: session.workspaceId },
      agentSessionId: session.sessionId,
      question,
      options,
      timeoutMs,
      signal,
    });
    const resolved = await wait;
    if (resolved.status === 'cancelled') {
      throw new Fail('question_cancelled', 403, 'ask_user cancelled');
    }
    if (resolved.status === 'expired') {
      return { answered: false, status: 'expired', id: resolved.id };
    }
    return { answered: true, status: 'answered', id: resolved.id, answer: resolved.answer ?? '' };
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Fail('collab_mcp_disabled', 403, 'cancelled'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new Fail('collab_mcp_disabled', 403, 'cancelled'));
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
