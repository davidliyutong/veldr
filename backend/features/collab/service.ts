// Agent Collaboration orchestrator: workspace toggles & cancellation,
// session/object registry, all 25 MCP tools (§9.3), mailbox/wake integration,
// browser extractor bridge, and Git-backed managed config distribution (§9.4).
import { Fail } from '#kernel/fail.ts';
import { defaultBrowserCdpBridge, defaultBrowserExtractorBridge } from './browser.ts';
import { ManagedConfigRepo, type PublishInput, type PublishResult } from './managedConfig.ts';
import { ApprovalManager, QuestionManager } from './policy.ts';
import type { CollabStore } from './store.ts';
import {
  DEFAULT_WAIT_SECONDS,
  FIRST_WAVE_AGENT_KINDS,
  type ApprovalRecord,
  type BrowserCaller,
  type BrowserCdpBridge,
  type BrowserExtractorBridge,
  type BrowserTakeoverStatus,
  type ChatBridge,
  type CollabSession,
  type CrossWorkspaceMode,
  type ManagedConfigRelease,
  type NodeConfigActivation,
  type PermissionTier,
  type TerminalBridge,
  type UserQuestionRecord,
  type WorkspaceState,
  validCollabId,
} from './types.ts';
import { WakeController, wakePrompt } from './wake.ts';
import { enforcePolicy, requireActiveSession } from './service/approvals.ts';
import {
  BrowserAutomationRuntime,
  toolBrowserAct,
  toolBrowserTakeoverStatus,
  toolListBrowser,
  toolOpenBrowser,
  toolReadBrowser,
} from './service/browser.ts';
import {
  MessageWaiterRegistry,
  toolHandoff,
  toolInbox,
  toolMessageAgent,
  toolReply,
  toolStartAgent,
  toolWaitForReply,
} from './service/mailbox.ts';
import {
  toolCloseTerminal,
  toolListTerminal,
  toolReadTerminal,
  toolRunInPane,
  toolSendKeys,
  toolSendText,
  toolWaitFor,
} from './service/terminals.ts';
import {
  toolAskUser,
  toolGuide,
  toolListAgent,
  toolListNode,
  toolNotifyUser,
  toolOpenFile,
  toolOpenPreview,
  toolReadNode,
  toolWhoami,
} from './service/tools.ts';
import type { CollabServiceOptions, NodeSummary, ServiceContext, ToolCallContext } from './service/types.ts';

export { encodeTerminalKeys, type CollabServiceOptions, type NodeSummary, type ToolCallContext } from './service/types.ts';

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
  private readonly messageWaiters = new MessageWaiterRegistry();
  private readonly browserRuntime: BrowserAutomationRuntime;
  private readonly ctx: ServiceContext;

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
      // A wake runs until the turn the message started ended: completed
      // then, failed when the chat refused it or the turn failed.
      dispatch: this.chats
        ? async (task) => {
            await this.chats!.promptAgent({
              nodeId: task.target.nodeId,
              sessionId: task.target.sessionId,
              clientId: `collab-wake-${task.wake.id}`,
              text: wakePrompt(task.message),
              untilTurnEnds: true,
              signal: task.controller.signal,
            });
          }
        : undefined,
      onWakeEvent: (ev) => this.emit({ ...ev, kind: 'wake_update', wakeEvent: ev.kind }),
    });

    this.ctx = {
      store: this.store,
      approvals: this.approvals,
      questions: this.questions,
      wake: this.wake,
      terminals: this.terminals,
      chats: this.chats,
      browser: this.browser,
      browserCdp: this.browserCdp,
      forbiddenBrowserOrigins: this.forbiddenBrowserOrigins,
      pollIntervalMs: this.pollIntervalMs,
      listNodes: () => this.listNodesFn(),
      now: () => this.now(),
      approvalTimeoutMs: () => this.approvalTimeoutMs(),
      defaultWaitSeconds: () => this.defaultWaitSeconds(),
      hubId: () => this.hubId(),
      getWorkspace: (nodeId, workspaceId) => this.getWorkspace(nodeId, workspaceId),
      isWorkspaceMcpEnabled: (nodeId, workspaceId) => this.isWorkspaceMcpEnabled(nodeId, workspaceId),
      emit: (data, machine) => this.emit(data, machine),
      enforcePolicy: (input) => enforcePolicy(this.ctx, input),
      notifyMessageWaiters: (msg) => this.messageWaiters.notify(msg),
    };
    this.browserRuntime = new BrowserAutomationRuntime(this.ctx);
  }

  /** Explicit user takeover of a browser view (aborts in-flight CDP ops, detaches debugger, locks view). */
  takeOverBrowserView(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    return this.browserRuntime.takeOverView(viewId, caller, signal);
  }

  /** Explicit user re-authorization unlocking agent browser automation on `viewId`. */
  reauthorizeBrowserView(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    return this.browserRuntime.reauthorizeView(viewId, caller, signal);
  }

  /** Queries current takeover status of `viewId` from desktop and backend cache. */
  getBrowserTakeoverStatus(viewId: string, caller: BrowserCaller, signal?: AbortSignal): Promise<BrowserTakeoverStatus> {
    return this.browserRuntime.getTakeoverStatus(viewId, caller, signal);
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
    this.browserRuntime.disableAll();
    this.wake.cancelAll();
    this.approvals.cancelAll();
    this.questions.cancelAll();
    for (const [wsKey, set] of [...this.activeCalls.entries()]) {
      for (const ac of [...set]) ac.abort(new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled'));
      this.activeCalls.delete(wsKey);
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

  // --- All 25 MCP Tools (§9.3) ---

  async callTool(sessionId: string, toolName: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<unknown> {
    const session = requireActiveSession(this.ctx, sessionId, ctx.principal, ctx.verifiedNodeId);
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
          return toolWhoami(this.ctx, session);
        case 'guide':
          return toolGuide(session);
        case 'list_node':
          return toolListNode(this.ctx, session);
        case 'read_node':
          return toolReadNode(this.ctx, session, args);
        case 'list_terminal':
          return toolListTerminal(this.ctx, session, args, approvalId, callSignal);
        case 'read_terminal':
          return toolReadTerminal(this.ctx, session, args, approvalId, callSignal);
        case 'list_agent':
          return toolListAgent(this.ctx, session, args, approvalId, callSignal);

        // 2. Terminal ops
        case 'send_text':
          return toolSendText(this.ctx, session, args, approvalId, callSignal);
        case 'send_keys':
          return toolSendKeys(this.ctx, session, args, approvalId, callSignal);
        case 'wait_for':
          return toolWaitFor(this.ctx, session, args, approvalId, callSignal);
        case 'run_in_pane':
          return toolRunInPane(this.ctx, session, args, approvalId, callSignal);
        case 'close_terminal':
          return toolCloseTerminal(this.ctx, session, args, approvalId, callSignal);

        // 3. Agent collaboration
        case 'message_agent':
          return toolMessageAgent(this.ctx, session, args, approvalId, callSignal);
        case 'inbox':
          return toolInbox(this.ctx, session, args);
        case 'reply':
          return toolReply(this.ctx, session, args, approvalId, callSignal);
        case 'wait_for_reply':
          return toolWaitForReply(this.ctx, this.messageWaiters, session, args, callSignal);
        case 'start_agent':
          return toolStartAgent(this.ctx, session, args, approvalId, callSignal);
        case 'handoff':
          return toolHandoff(this.ctx, session, args, approvalId, callSignal);

        // 4. Files, preview & web
        case 'open_file':
          return toolOpenFile(this.ctx, session, args, approvalId, callSignal);
        case 'open_preview':
          return toolOpenPreview(this.ctx, session, args, approvalId, callSignal);
        case 'open_browser':
          return toolOpenBrowser(this.ctx, session, args, approvalId, callSignal);
        case 'list_browser':
          return toolListBrowser(this.ctx, session, args, browserCaller, approvalId, callSignal);
        case 'read_browser':
          return toolReadBrowser(this.ctx, session, args, browserCaller, approvalId, callSignal);
        case 'browser_act':
          return toolBrowserAct(this.ctx, this.browserRuntime, session, args, browserCaller, approvalId, callSignal);
        case 'browser_takeover_status':
          return toolBrowserTakeoverStatus(this.ctx, this.browserRuntime, session, args, browserCaller, approvalId, callSignal);

        // 5. User comms
        case 'notify_user':
          return toolNotifyUser(this.ctx, session, args);
        case 'ask_user':
          return toolAskUser(this.ctx, session, args, callSignal);

        default:
          throw new Fail('unknown_tool', 400, `unknown tool: ${toolName}`);
      }
    });
  }
}
