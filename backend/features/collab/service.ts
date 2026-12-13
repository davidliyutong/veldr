// Agent Collaboration orchestrator: workspace toggles & cancellation,
// session/object registry, the MCP tools (§9.3), the agents' messages and their delivery,
// browser extractor bridge, and Git-backed managed config distribution (§9.4).
import { randomBytes } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import { defaultBrowserCdpBridge, defaultBrowserExtractorBridge } from './browser.ts';
import { ManagedConfigRepo, type PublishInput, type PublishResult, type SaveResult, type WorkingTree } from './managedConfig.ts';
import { QuestionManager, SensitiveActionGate } from './policy.ts';
import type { CollabStore } from './store.ts';
import {
  DEFAULT_WAIT_SECONDS,
  FIRST_WAVE_AGENT_KINDS,
  type ActiveWorkerSummary,
  type ApprovalRecord,
  type BrowserCaller,
  type BrowserCdpBridge,
  type BrowserExtractorBridge,
  type BrowserTakeoverStatus,
  type ChatBridge,
  type CollabMessage,
  type CollabOpening,
  type CollabSession,
  type ManagedConfigRelease,
  type NodeConfigActivation,
  nodePrincipal,
  parseWorkspaceKey,
  type SupersedeSessionInput,
  type SupersedeSessionResult,
  type TerminalBridge,
  type UserQuestionRecord,
  type WorkspaceState,
  validCollabId,
  workspaceKey,
} from './types.ts';
import { DeliveryQueue, type DeliveryEvent } from './delivery.ts';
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
  delivered,
  MessageWaiters,
  tellMessage,
  toolCheckMessages,
  toolMessageAgent,
  toolOutbox,
  toolReply,
  toolWithdrawMessage,
  withdraw,
} from './service/messages.ts';
import { toolDeleteAgent, toolHandoff, toolStartAgent, toolStopAgent } from './service/team.ts';
import { Openings } from './service/openings.ts';
import { Activity, deliveryOf, subjectOf, WAKE_ACTIVITY, type ActivityEntry } from './service/activity.ts';
import { agentView, ENDED_STATES, isChatSession, RUNNING_STATES, type AgentView } from './service/agents.ts';
import { McpLinks } from './service/mcplink.ts';

/** A chat's session is ended for its chat missing from all of its node's
 * chats only once registered this long: a listing read before the chat
 * was made may come after its session. */
const CHAT_SETTLE_MS = 60_000;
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

/** What of an agent's view the pages were last told (agent_state). */
const toldKey = (v: AgentView): string => `${v.state}\0${v.nickname ?? ''}\0${v.mcp?.status ?? ''}`;

export class CollabService {
  readonly store: CollabStore;
  readonly approvals: SensitiveActionGate;
  readonly questions: QuestionManager;
  readonly delivery: DeliveryQueue;
  readonly configRepo?: ManagedConfigRepo;
  private readonly terminals?: TerminalBridge;
  private readonly chats?: ChatBridge;
  private readonly browser: BrowserExtractorBridge;
  private readonly browserCdp: BrowserCdpBridge;
  private readonly forbiddenBrowserOrigins: readonly string[];
  private readonly listNodesFn: () => NodeSummary[];
  private readonly pushConfigToNode?: CollabServiceOptions['pushConfigToNode'];
  private readonly deactivateOnNode?: CollabServiceOptions['deactivateOnNode'];
  private readonly fetchSessionConfigEnv?: CollabServiceOptions['fetchSessionConfigEnv'];
  private readonly isPluginEnabled: () => boolean;
  private readonly defaultMcpEnabled: () => boolean;
  private readonly defaultManagedConfigEnabled: () => boolean;
  private readonly approvalTimeoutMs: () => number;
  private readonly defaultWaitSeconds: () => number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly broadcastFn?: (data: Record<string, unknown>, machine?: string, ownerUser?: string) => void;
  private readonly authorizeNodeFn: NonNullable<CollabServiceOptions['authorizeNode']>;
  private readonly authorizeAllNodesFn: NonNullable<CollabServiceOptions['authorizeAllNodes']>;

  /** Active in-flight MCP waits/calls per workspaceKey so disabling MCP cancels them immediately. */
  private readonly activeCalls = new Map<string, Set<AbortController>>();
  /** Pending stopManagedChats promises kicked off synchronously by setWorkspace/disable hooks. */
  private readonly pendingManagedStops = new Set<Promise<unknown>>();
  /** The managed config repository's writes, one at a time: a save from a
   * page and one the hub makes as a file is saved would both commit what
   * changed, the second an empty version. */
  private configQueue: Promise<unknown> = Promise.resolve();
  private readonly waiters = new MessageWaiters();
  /** What agents made that the pages put in tabs. */
  readonly openings: Openings;
  /** What agents did through the tools, for the pages. */
  readonly activity: Activity;
  /** The agent states last told the pages, by session (agent_state). */
  private readonly toldStates = new Map<string, string>();
  private readonly stopStates: () => void;
  private readonly browserRuntime: BrowserAutomationRuntime;
  /** Whether each chat's agent has its collaboration server. */
  private readonly mcp: McpLinks;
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
    this.deactivateOnNode = opts.deactivateOnNode;
    this.fetchSessionConfigEnv = opts.fetchSessionConfigEnv;
    this.isPluginEnabled = opts.isPluginEnabled ?? (() => true);
    this.defaultMcpEnabled = opts.defaultMcpEnabled ?? (() => false);
    this.defaultManagedConfigEnabled = opts.defaultManagedConfigEnabled ?? (() => false);
    this.approvalTimeoutMs = opts.approvalTimeoutMs ?? (() => 60_000);
    this.defaultWaitSeconds = opts.defaultWaitSeconds ?? (() => DEFAULT_WAIT_SECONDS);
    this.pollIntervalMs = opts.pollIntervalMs ?? 200;
    this.now = opts.now ?? Date.now;
    this.broadcastFn = opts.broadcast;
    this.authorizeNodeFn = opts.authorizeNode ?? (() => true);
    this.authorizeAllNodesFn = opts.authorizeAllNodes ?? (() => true);

    const workspaceOwnerOf = (wsKey: string): { nodeId: string; ownerUser?: string } => {
      const ref = parseWorkspaceKey(wsKey);
      if (!ref) return { nodeId: '' };
      const ws = this.store.getWorkspace(ref.nodeId, ref.workspaceId);
      if (ws.ownerUser) return { nodeId: ref.nodeId, ownerUser: ws.ownerUser };
      const owners = this.store.sessionOwnersInWorkspace(ref.nodeId, ref.workspaceId);
      return { nodeId: ref.nodeId, ...(owners.size === 1 ? { ownerUser: [...owners][0] } : {}) };
    };

    this.approvals = new SensitiveActionGate({
      now: this.now,
      onCreated: (rec) =>
        this.emit({ kind: 'approval_created', approval: rec }, rec.nodeId, this.store.getSession(rec.agentSessionId)?.ownerUser),
      onResolved: (rec) =>
        this.emit({ kind: 'approval_resolved', approval: rec }, rec.nodeId, this.store.getSession(rec.agentSessionId)?.ownerUser),
      onCancelledWorkspace: (wsKey, ids) => {
        const w = workspaceOwnerOf(wsKey);
        this.emit({ kind: 'approvals_cancelled', workspaceKey: wsKey, ids }, w.nodeId, w.ownerUser);
      },
    });
    this.questions = new QuestionManager({
      now: this.now,
      onCreated: (rec) =>
        this.emit({ kind: 'question_created', question: rec }, rec.nodeId, this.store.getSession(rec.agentSessionId)?.ownerUser),
      onResolved: (rec) =>
        this.emit({ kind: 'question_resolved', question: rec }, rec.nodeId, this.store.getSession(rec.agentSessionId)?.ownerUser),
      onCancelledWorkspace: (wsKey, ids) => {
        const w = workspaceOwnerOf(wsKey);
        this.emit({ kind: 'questions_cancelled', workspaceKey: wsKey, ids }, w.nodeId, w.ownerUser);
      },
    });
    this.delivery = new DeliveryQueue({
      store: this.store,
      chats: this.chats,
      isWorkspaceMcpEnabled: (nodeId, workspaceId) => this.isWorkspaceMcpEnabled(nodeId, workspaceId),
      chatState: (sess) => (isChatSession(this.ctx, sess) ? agentView(this.ctx, sess).state : undefined),
      nameOf: (id) => {
        const sess = this.store.getSession(id);
        return sess ? agentView(this.ctx, sess).nickname : undefined;
      },
      mayResume: (sess) => this.store.agentStopped(sess.sessionId),
      now: this.now,
      onMessage: (m) => tellMessage(this.ctx, m),
      onEvent: (ev) => this.noteDelivery(ev),
    });

    this.openings = new Openings(
      () => this.now(),
      (data, machine, ownerUser) => this.emit(data, machine, ownerUser),
    );
    this.activity = new Activity(
      () => this.now(),
      (data, machine, ownerUser) => this.emit(data, machine, ownerUser),
    );
    this.mcp = new McpLinks({
      store: this.store,
      now: this.now,
      isWorkspaceMcpEnabled: (nodeId, workspaceId) => this.isWorkspaceMcpEnabled(nodeId, workspaceId),
      onChange: (sessionId) => this.tellSession(sessionId),
      graceMs: opts.mcpAttachGraceMs,
    });
    this.stopStates = this.chats?.onStates?.((nodeId, states, o) => this.chatStates(nodeId, states, o)) ?? (() => {});
    this.ctx = {
      store: this.store,
      approvals: this.approvals,
      questions: this.questions,
      delivery: this.delivery,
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
      emit: (data, machine, ownerUser) => this.emit(data, machine, ownerUser),
      authorizeNode: (session, targetNodeId, operation, plugin, requiredLevel) =>
        this.authorizeNodeFn(session, targetNodeId, operation, plugin, requiredLevel),
      authorizeAllNodes: (session, operation, plugin, requiredLevel) => this.authorizeAllNodesFn(session, operation, plugin, requiredLevel),
      enforcePolicy: (input) => enforcePolicy(this.ctx, input),
      resolveActiveSessionId: (sessionId) => this.resolveActiveSessionId(sessionId),
      supersedeSession: (input) => this.supersedeSession(input),
      waiters: this.waiters,
      openings: this.openings,
      stopping: new Set(),
      endSession: (sessionId) => this.endSession(sessionId),
      mcp: this.mcp,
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

  /** Owning user of a browser view (from takeover state, tracked browser object,
   * in-flight browser ops, or pending browser_act approvals). */
  browserViewOwner(viewId: string): string | undefined {
    return this.browserRuntime.viewOwner(viewId);
  }

  /** A delivery of messages the hub ended, or held for the hourly bound,
   * is activity of the agent it went to (tool WAKE_ACTIVITY), by the first
   * message's sender; the pages are told each that starts or ends
   * (delivery). */
  private noteDelivery(ev: DeliveryEvent): void {
    const r = ev.receiver;
    this.emit(
      {
        kind: 'delivery',
        event: ev.kind,
        sessionId: r.sessionId,
        ...(ev.via ? { via: ev.via } : {}),
        messageIds: ev.messages.map((m) => m.id),
        ...(ev.error ? { error: ev.error } : {}),
      },
      r.nodeId,
      r.ownerUser,
    );
    if (ev.kind === 'started') return;
    const from = ev.messages[0]?.fromSessionId;
    this.activity.add({
      sessionId: r.sessionId,
      nodeId: r.nodeId,
      workspaceId: r.workspaceId,
      ownerUser: r.ownerUser,
      tool: WAKE_ACTIVITY,
      ...(from ? { agent: from } : {}),
      ...(ev.via ? { via: ev.via } : {}),
      ok: ev.kind === 'completed',
      ...(ev.kind === 'completed' ? {} : { error: ev.kind === 'failed' ? (ev.error ?? 'failed') : ev.kind }),
    });
  }

  private emit(data: Record<string, unknown>, machine = '', ownerUser?: string): void {
    this.broadcastFn?.(data, machine, ownerUser);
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

  /** Hub-authoritative Managed Config state stamped onto every chat start/wake
   * for (nodeId, workspaceId). Fails closed unless both the workspace toggle
   * is enabled and the node has an active published version. */
  managedConfigState(nodeId: string, workspaceId: string): { enabled: boolean; version: string } {
    if (!workspaceId || !this.isWorkspaceManagedConfigEnabled(nodeId, workspaceId)) {
      return { enabled: false, version: '' };
    }
    const version = this.store.listNodeActivations().find((a) => a.nodeId === nodeId)?.activeVersion ?? '';
    return version ? { enabled: true, version } : { enabled: false, version: '' };
  }

  /** Stops running chat processes on nodeId that currently carry Managed Config
   * so disabling or deactivating Managed Config takes effect immediately. */
  stopManagedWorkspaceChats(
    nodeId: string,
    opts: { workspaceId?: string; excludeWorkspaces?: readonly string[]; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    const fn = this.chats?.stopManagedChats;
    if (!fn) return Promise.resolve([]);
    const p = fn({
      nodeId,
      ...(opts.workspaceId !== undefined ? { workspaceId: opts.workspaceId } : {}),
      ...(opts.excludeWorkspaces ? { excludeWorkspaces: opts.excludeWorkspaces } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }).catch(() => [] as string[]);
    this.pendingManagedStops.add(p);
    void p.finally(() => this.pendingManagedStops.delete(p));
    return p;
  }

  /** Waits for any in-flight managed-chat stops triggered by synchronous toggle updates. */
  async flushManagedStops(): Promise<void> {
    if (this.pendingManagedStops.size === 0) return;
    await Promise.all([...this.pendingManagedStops]);
  }

  /** Updates workspace toggles; disabling Collaboration MCP immediately rejects
   * in-flight MCP calls and cancels all deliveries, approvals, and questions;
   * enabling it delivers what waits. */
  setWorkspace(
    nodeId: string,
    workspaceId: string,
    patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean; ownerUser?: string },
  ): {
    workspace: WorkspaceState;
    cancelledApprovals: string[];
    cancelledDeliveries: string[];
    cancelledQuestions: string[];
  } {
    const { before, after } = this.store.setWorkspace(nodeId, workspaceId, patch, this.workspaceDefaults());
    let cancelledApprovals: string[] = [];
    let cancelledDeliveries: string[] = [];
    let cancelledQuestions: string[] = [];

    if ((before.mcpEnabled && !after.mcpEnabled) || patch.mcpEnabled === false) {
      ({ cancelledApprovals, cancelledDeliveries, cancelledQuestions } = this.cancelWorkspaceRuntime(after.workspaceKey));
    } else if (!before.mcpEnabled && after.mcpEnabled) this.delivery.pumpAll();

    // Disabling Managed Config immediately stops running managed chats in this
    // workspace so they do not keep stale managed MCP/rules/skills alive; the
    // next prompt wakes them with managed: { enabled: false, version: '' }.
    if ((before.managedConfigEnabled && !after.managedConfigEnabled) || patch.managedConfigEnabled === false) {
      void this.stopManagedWorkspaceChats(nodeId, { workspaceId });
    }

    this.emit(
      {
        kind: 'workspace',
        workspace: after,
        cancelledApprovals,
        cancelledDeliveries,
        cancelledQuestions,
      },
      nodeId,
      after.ownerUser || undefined,
    );
    // Its agents' servers answer, or refuse, from now on.
    if (before.mcpEnabled !== after.mcpEnabled) {
      for (const s of this.store.listSessions({ nodeId, workspaceId })) this.tellSession(s.sessionId);
    }
    return { workspace: after, cancelledApprovals, cancelledDeliveries, cancelledQuestions };
  }

  /** Tells the pages a session as it is now (session_updated). */
  private tellSession(sessionId: string): void {
    const s = this.store.getSession(sessionId);
    if (!s || s.status === 'closed') return;
    const v = agentView(this.ctx, s);
    if (this.toldStates.has(sessionId)) this.toldStates.set(sessionId, toldKey(v));
    this.emit({ kind: 'session_updated', session: v }, s.nodeId, s.ownerUser);
  }

  /** A node relayed a request of the agent session sessionId (its tools,
   * a call): that agent has its collaboration server. False when the
   * session is not this hub's. */
  agentAsked(nodeId: string, sessionId: string): boolean {
    return this.mcp.seen(nodeId, sessionId);
  }

  /** Stops collaboration in a workspace and ends what it started there:
   * Collaboration MCP off (calls refused, deliveries, approvals, questions
   * and waits cancelled), the agents other agents started there stopped
   * (their chats stay, closed, and are the user's to resume), and the
   * terminals agents ran there closed. The chats the user made stay as
   * they are, without collaboration. What could not be ended is told in
   * failed, and stays for the user to end. */
  async stopWorkspace(
    nodeId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<{
    workspace: WorkspaceState;
    stoppedAgents: string[];
    closedTerminals: string[];
    failed: Array<{ kind: 'agent' | 'terminal'; id: string; error: string }>;
  }> {
    const { workspace } = this.setWorkspace(nodeId, workspaceId, { mcpEnabled: false });
    const stoppedAgents: string[] = [];
    const closedTerminals: string[] = [];
    const failed: Array<{ kind: 'agent' | 'terminal'; id: string; error: string }> = [];
    const codeOf = (e: unknown) => (e instanceof Fail ? e.code : 'failed');
    const ending: Promise<void>[] = [];
    for (const s of this.store.listSessions({ nodeId, workspaceId })) {
      const v = agentView(this.ctx, s);
      if (!v.chat || !v.startedBy || !v.running || !this.chats) continue;
      ending.push(
        this.chats.stopAgent({ nodeId, sessionId: s.sessionId, signal }).then(
          () => {
            // The user's stop: no message resumes it.
            this.store.setAgentStopped(s.sessionId, false);
            stoppedAgents.push(s.sessionId);
          },
          (e) => void failed.push({ kind: 'agent', id: s.sessionId, error: codeOf(e) }),
        ),
      );
    }
    for (const o of this.store.listObjects({ nodeId, workspaceId, objectKind: 'terminal' })) {
      if (o.owner !== 'agent') continue;
      if (!this.terminals) {
        failed.push({ kind: 'terminal', id: o.objectId, error: 'terminals_unavailable' });
        continue;
      }
      ending.push(
        this.terminals.close(nodeId, o.objectId, signal).then(
          () => {
            this.store.removeObject(o.objectId);
            closedTerminals.push(o.objectId);
          },
          (e) => {
            // One closed already is ended.
            if (codeOf(e) === 'not_found') this.store.removeObject(o.objectId);
            else failed.push({ kind: 'terminal', id: o.objectId, error: codeOf(e) });
          },
        ),
      );
    }
    await Promise.all(ending);
    this.openings.forgetTerminals(nodeId, closedTerminals);
    return { workspace, stoppedAgents, closedTerminals, failed };
  }

  /** Removes a workspace's collaboration: stopped as stopWorkspace does,
   * then its agent sessions ended and its switches forgotten (the
   * defaults' again). Nothing is removed while something it started could
   * not be ended (409 workspace_busy with what is left), so nothing is
   * left running without an owner the user sees. */
  async removeWorkspace(
    nodeId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<{ removed: true; stoppedAgents: string[]; closedTerminals: string[]; endedSessions: string[] }> {
    const ref = this.store.verifyWorkspace({ nodeId, workspaceId });
    const stopped = await this.stopWorkspace(nodeId, workspaceId, signal);
    if (stopped.failed.length > 0) {
      throw new Fail('workspace_busy', 409, 'some agents or terminals of the workspace could not be ended', {
        detail: stopped.failed.map((f) => `${f.kind} ${f.id}: ${f.error}`).join(', '),
      });
    }
    const wsOwner = this.store.getWorkspace(nodeId, workspaceId).ownerUser || undefined;
    const endedSessions: string[] = [];
    for (const s of this.store.listSessions({ nodeId, workspaceId })) {
      if (this.endSession(s.sessionId)) endedSessions.push(s.sessionId);
    }
    this.store.deleteWorkspace(nodeId, workspaceId);
    this.emit({ kind: 'workspace_removed', nodeId, workspaceId, workspaceKey: workspaceKey(ref) }, nodeId, wsOwner);
    return { removed: true, stoppedAgents: stopped.stoppedAgents, closedTerminals: stopped.closedTerminals, endedSessions };
  }

  /** A machine the user removed: its agent sessions end, and its
   * workspaces' collaboration setups, the objects agents made there and its
   * config activations are forgotten (the pages told each workspace's
   * removal), so an id that comes back later inherits nothing. */
  forgetNode(nodeId: string): void {
    for (const s of this.store.listSessions({ nodeId })) this.endSession(s.sessionId);
    this.openings.forgetNode(nodeId);
    for (const w of this.store.listWorkspaces()) {
      if (w.nodeId !== nodeId || !this.store.deleteWorkspace(nodeId, w.workspaceId)) continue;
      // To every page: the machine is no more, so none is told as its.
      this.emit(
        { kind: 'workspace_removed', nodeId, workspaceId: w.workspaceId, workspaceKey: w.workspaceKey },
        '',
        w.ownerUser || undefined,
      );
    }
    this.store.forgetNode(nodeId);
  }

  /** Immediately cancels all deliveries, approvals, and questions, and aborts
   * all active MCP calls/waits for a single workspace. */
  cancelWorkspaceRuntime(wsKey: string): {
    cancelledApprovals: string[];
    cancelledDeliveries: string[];
    cancelledQuestions: string[];
  } {
    const cancelledDeliveries = this.delivery.cancelWorkspace(wsKey);
    const cancelledApprovals = this.approvals.cancelWorkspace(wsKey);
    const cancelledQuestions = this.questions.cancelWorkspace(wsKey);
    const active = this.activeCalls.get(wsKey);
    if (active) {
      for (const ac of [...active]) ac.abort(new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled'));
      this.activeCalls.delete(wsKey);
    }
    return { cancelledApprovals, cancelledDeliveries, cancelledQuestions };
  }

  /** Cancels every active workspace runtime (on plugin disable or hub shutdown). */
  /** Stops following the chats' states (the hub stops). */
  dispose(): void {
    this.stopStates();
    this.mcp.dispose();
  }

  /** The agents of the chats of node nodeId whose states the hub read: a
   * change of an agent's state or nickname is told to the pages
   * (agent_state); the session of a chat that is no more (deleted, or not
   * among all of the node's chats a minute after it was registered) ends,
   * so no session outlives its chat. Stale states (the node offline) end
   * nothing. */
  private chatStates(
    nodeId: string,
    states: readonly { id: string; state: string; title?: string; archived?: boolean }[],
    o: { full: boolean; stale: boolean },
  ): void {
    const seen = new Set<string>();
    for (const st of states) {
      seen.add(st.id);
      const s = this.store.getSession(st.id);
      if (!s || s.nodeId !== nodeId || !isChatSession(this.ctx, s)) continue;
      if (s.status === 'closed') continue;
      if (st.state === 'deleted') {
        if (!o.stale) this.endSession(st.id);
        continue;
      }
      // A chat an agent stopped that runs again was resumed: once it is
      // closed again, it is the user who closed it.
      if (st.state !== 'closed' && !o.stale && !this.ctx.stopping.has(st.id) && this.store.agentStopped(st.id))
        this.store.setAgentStopped(st.id, false);
      // An agent that stopped has its collaboration server no more; one
      // that runs is given time to ask for its tools. Stale states say
      // nothing of either.
      if (!o.stale) this.mcp.state(s, RUNNING_STATES.has(st.archived ? 'archived' : st.state));
      const v = agentView(this.ctx, s);
      const told = toldKey(v);
      if (this.toldStates.get(st.id) === told) continue;
      this.toldStates.set(st.id, told);
      this.emit(
        {
          kind: 'agent_state',
          sessionId: st.id,
          state: v.state,
          running: v.running,
          ...(v.nickname ? { nickname: v.nickname } : {}),
          ...(v.mcp ? { mcp: v.mcp } : {}),
        },
        nodeId,
        s.ownerUser,
      );
    }
    // What waits for an agent may go in once its state changed.
    this.delivery.statesChanged(states.map((st) => st.id));
    if (!o.full || o.stale) return;
    const settled = this.now() - CHAT_SETTLE_MS;
    for (const s of this.store.listSessions({ nodeId })) {
      if (!seen.has(s.sessionId) && s.createdAt < settled && isChatSession(this.ctx, s)) this.endSession(s.sessionId);
    }
  }

  /** Agent sessions as the pages show them (agentView). */
  agentViews(filter: { nodeId?: string; workspaceId?: string } = {}): AgentView[] {
    return this.store.listSessions(filter).map((s) => agentView(this.ctx, s));
  }

  disableAll(): void {
    this.browserRuntime.disableAll();
    this.delivery.cancelAll();
    this.approvals.cancelAll();
    this.questions.cancelAll();
    for (const [wsKey, set] of [...this.activeCalls.entries()]) {
      for (const ac of [...set]) ac.abort(new Fail('collab_mcp_disabled', 403, 'collaboration MCP was disabled'));
      this.activeCalls.delete(wsKey);
    }
    const nodes = new Set<string>(this.store.listNodeActivations().map((a) => a.nodeId));
    for (const n of this.listNodesFn()) nodes.add(n.id);
    for (const nodeId of nodes) void this.stopManagedWorkspaceChats(nodeId);
  }

  /** Cancels workspaces that were inheriting defaultMcpEnabled when the default flips OFF. */
  handleDefaultMcpDisabled(): void {
    for (const session of this.store.listSessions()) {
      if (!this.isWorkspaceMcpEnabled(session.nodeId, session.workspaceId)) {
        this.cancelWorkspaceRuntime(session.workspaceKey);
      }
    }
  }

  /** Stops running managed chats in workspaces that inherited defaultManagedConfigEnabled
   * when the global default flips OFF (preserving workspaces with explicit ON). */
  handleDefaultManagedConfigDisabled(): void {
    const explicitEnabledByNode = new Map<string, string[]>();
    for (const w of this.store.listWorkspaces()) {
      if (w.explicit && w.managedConfigEnabled) {
        const list = explicitEnabledByNode.get(w.nodeId) ?? [];
        list.push(w.workspaceId);
        explicitEnabledByNode.set(w.nodeId, list);
      }
    }
    const nodes = new Set<string>(this.store.listNodeActivations().map((a) => a.nodeId));
    for (const n of this.listNodesFn()) nodes.add(n.id);
    for (const nodeId of nodes) {
      void this.stopManagedWorkspaceChats(nodeId, { excludeWorkspaces: explicitEnabledByNode.get(nodeId) ?? [] });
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
    const session = this.store.registerSession(input);
    // A chat's agent may have asked for its tools before its session was
    // registered.
    if (input.principal === nodePrincipal(session.nodeId)) this.mcp.registered(session);
    this.store.bindObject({
      objectId: session.sessionId,
      objectKind: 'agent',
      nodeId: session.nodeId,
      workspaceId: session.workspaceId,
      owner: 'agent',
      createdBySession: session.sessionId,
      metadata: { agentKind: session.agentKind, cwd: session.cwd },
    });
    this.emit({ kind: 'session_updated', session: agentView(this.ctx, session) }, session.nodeId, session.ownerUser);
    return session;
  }

  endSession(sessionId: string): boolean {
    const prev = this.store.getSession(sessionId);
    const ok = this.store.deleteSession(sessionId);
    if (ok) {
      this.store.pruneClosedSessions();
      this.toldStates.delete(sessionId);
      this.mcp.forget(sessionId);
      this.openings.forgetSession(sessionId);
      this.delivery.cancelSession(sessionId);
      this.approvals.cancelSession(sessionId);
      this.emit({ kind: 'session_ended', sessionId }, prev?.nodeId ?? '', prev?.ownerUser);
    }
    return ok;
  }

  /** The user takes back a message still queued for its receiver (the
   * panel's Withdraw): as its sender's withdraw_message does. */
  withdrawMessage(messageId: string): CollabMessage {
    const m = validCollabId(messageId) ? this.store.getMessage(messageId) : undefined;
    if (!m) throw new Fail('message_not_found', 404, 'no such message');
    return withdraw(this.ctx, m);
  }

  setSessionWake(sessionId: string, enabled: boolean): CollabSession {
    const session = this.store.setSessionWake(sessionId, enabled);
    // Off, what waits stays queued until the agent checks it; on, it goes.
    if (!enabled) this.delivery.cancelSession(sessionId);
    else this.delivery.pump(sessionId);
    this.emit({ kind: 'session_updated', session: agentView(this.ctx, session) }, session.nodeId, session.ownerUser);
    return session;
  }

  /** The user takes back stopping an agent: messages may resume it again,
   * as they resume one an agent stopped, and those waiting go; the agent
   * starts only with the first of them, its stopped turn not again. */
  resumeSession(sessionId: string): CollabSession {
    const session = this.store.getSession(sessionId);
    if (!session || session.status === 'closed') throw new Fail('session_not_found', 404, 'session not found');
    if (!isChatSession(this.ctx, session) || agentView(this.ctx, session).state !== 'closed')
      throw new Fail('not_stopped', 409, 'the agent is not stopped');
    this.store.setAgentStopped(sessionId, true);
    this.delivery.pump(sessionId);
    this.emit({ kind: 'session_updated', session: agentView(this.ctx, session) }, session.nodeId, session.ownerUser);
    return session;
  }

  /** Resolves a possibly superseded session id to its current active takeover session (max 16 hops). */
  resolveActiveSessionId(sessionId: string): { targetId: string; redirectedFrom?: string } {
    return this.store.resolveActiveSessionId(sessionId);
  }

  /** Explicitly hands over a collaboration session to a takeover successor:
   * marks fromSessionId closed+superseded_by (single successor; idempotent on
   * same target; already_superseded on a second target), reparents child
   * objects/workers, redirects queued messages & pending waiters, and sends
   * the active worker manifest to toSessionId via DeliveryQueue. */
  supersedeSession(input: SupersedeSessionInput): SupersedeSessionResult {
    const tx = this.store.supersedeSessionTx(input);
    const activeWorkers: ActiveWorkerSummary[] = [];
    for (const childId of tx.reparentedChildren) {
      const child = this.store.getSession(childId);
      if (!child || child.status === 'closed') continue;
      const v = agentView(this.ctx, child);
      const settled = this.now() - child.createdAt >= 60_000;
      if (ENDED_STATES.has(v.state) && (v.state !== 'gone' || settled)) continue;
      const state = v.state === 'gone' ? 'starting' : v.state;
      const pendingSubjects = this.store.pendingSubjectsTo([tx.from.sessionId, tx.to.sessionId], child.sessionId);
      activeWorkers.push({
        sessionId: child.sessionId,
        displayName: v.nickname || `${child.agentKind} ${child.sessionId}`,
        agentKind: child.agentKind,
        state,
        pendingSubjects,
      });
    }
    if (tx.idempotent) {
      return { redirectedMessages: 0, reparentedChildren: [], activeWorkers };
    }

    this.toldStates.delete(tx.from.sessionId);
    this.mcp.forget(tx.from.sessionId);
    this.openings.forgetSession(tx.from.sessionId);
    this.delivery.cancelSession(tx.from.sessionId);
    this.approvals.cancelSession(tx.from.sessionId);
    this.waiters.migrateSession(tx.from.sessionId, tx.to.sessionId);

    let hasQueuedForTo = false;
    for (const m of tx.redirectedMessages) {
      tellMessage(this.ctx, m);
      if (this.waiters.offer(m)) {
        delivered(this.ctx, m, 'call');
      } else {
        hasQueuedForTo = true;
      }
    }

    this.emit(
      {
        kind: 'session_superseded',
        fromSessionId: tx.from.sessionId,
        toSessionId: tx.to.sessionId,
        reason: input.reason,
        reparentedChildren: tx.reparentedChildren,
        redirectedMessages: tx.redirectedMessages.length,
      },
      tx.to.nodeId,
      tx.to.ownerUser,
    );
    this.emit({ kind: 'session_updated', session: agentView(this.ctx, tx.to) }, tx.to.nodeId, tx.to.ownerUser);
    for (const childId of tx.reparentedChildren) this.tellSession(childId);

    if (input.reason === 'switch_agent' || activeWorkers.length > 0) {
      const lines = [
        `You have taken over collaboration session ${tx.from.sessionId} (reason: ${input.reason}). Replies and messages addressed to ${tx.from.sessionId} now route to your session (${tx.to.sessionId}).`,
      ];
      if (activeWorkers.length > 0) {
        lines.push('', 'In-flight child workers transferred to your control:');
        for (const w of activeWorkers) {
          const pending = w.pendingSubjects.length > 0 ? ` — pending: ${w.pendingSubjects.join('; ')}` : '';
          lines.push(`- ${w.sessionId} (${w.displayName}, ${w.agentKind}, state: ${w.state})${pending}`);
        }
      }
      const notice = this.store.sendMessage({
        chainId: tx.to.chainId ?? tx.from.chainId ?? `chain_${randomBytes(8).toString('hex')}`,
        fromSessionId: tx.from.sessionId,
        fromWorkspaceKey: tx.from.workspaceKey,
        toSessionId: tx.to.sessionId,
        toWorkspaceKey: tx.to.workspaceKey,
        subject: 'Session Takeover',
        body: lines.join('\n'),
        priority: 'normal',
        awaitsReply: false,
      });
      tellMessage(this.ctx, notice.message);
      if (this.waiters.offer(notice.message)) {
        delivered(this.ctx, notice.message, 'call');
      } else {
        hasQueuedForTo = true;
      }
    }
    if (hasQueuedForTo) {
      this.delivery.submitSystem(tx.to);
    }

    return {
      redirectedMessages: tx.redirectedMessages.length,
      reparentedChildren: tx.reparentedChildren,
      activeWorkers,
    };
  }

  /** Publishes a new managed config bundle into the Git repo and records metadata. */
  async publishConfig(input: PublishInput): Promise<PublishResult> {
    const repo = this.configRepo;
    if (!repo) throw new Fail('config_repo_unavailable', 503, 'managed config repository is not configured');
    const result = await this.inConfigQueue(() => repo.publish(input));
    if (result.status === 'published') {
      this.store.recordConfigRelease(result.release);
      this.emit({ kind: 'config_published', release: result.release });
    }
    return result;
  }

  /** The managed config's folders as they are on disk against the latest
   * version (what the user edits as files). */
  async configWorking(): Promise<WorkingTree | null> {
    return this.configRepo ? this.configRepo.working() : null;
  }

  /** Makes a version of the managed config's folders as they are on disk,
   * once the user saved a file there: none while a file has a problem. */
  async saveConfig(input: Omit<PublishInput, 'files'>): Promise<SaveResult> {
    const repo = this.configRepo;
    if (!repo) throw new Fail('config_repo_unavailable', 503, 'managed config repository is not configured');
    const result = await this.inConfigQueue(() => repo.save(input));
    if (result.status === 'published') {
      this.store.recordConfigRelease(result.release);
      this.emit({ kind: 'config_published', release: result.release });
    }
    if (result.status !== 'confirmation_required') this.emit({ kind: 'config_working', working: result.working });
    return result;
  }

  /** A file of the managed config's folders changed on disk (the hub
   * follows them: configWatch.ts): a version is made of them as a save from
   * the panel makes one, by no one in particular (publisher ''). Nothing
   * changed or a file with a problem makes none, and the pages are told
   * the folders' state either way; an executable MCP server added or
   * changed is not confirmed here: the pages are told it waits for an
   * administrator (config_working with confirm), whose panel asks. */
  async configChanged(): Promise<SaveResult['status']> {
    const result = await this.saveConfig({ publisher: '' });
    if (result.status === 'confirmation_required') {
      const working = await this.configWorking();
      if (working) this.emit({ kind: 'config_working', working, confirm: true });
    }
    return result.status;
  }

  private inConfigQueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.configQueue.then(fn, fn);
    this.configQueue = run.catch(() => {});
    return run;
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

  /** Stops target nodes injecting their active config version: chat
   * sessions started from then on get no managed config there until a
   * version is activated again; the versions a node retains stay. */
  async deactivateConfig(input: { nodeIds: string[] }, signal?: AbortSignal): Promise<NodeConfigActivation[]> {
    const out: NodeConfigActivation[] = [];
    for (const nodeId of input.nodeIds) {
      if (!validCollabId(nodeId)) throw new Fail('invalid_node', 400, `invalid nodeId: ${nodeId}`);
      if (!this.deactivateOnNode) throw new Fail('node_push_unavailable', 503, 'node activation transport unavailable');
      const res = await this.deactivateOnNode(nodeId, signal);
      const act: NodeConfigActivation = {
        nodeId,
        activeVersion: res.activeVersion,
        activePath: res.activePath,
        retainedVersions: res.retainedVersions,
        updatedAt: this.now(),
      };
      this.store.recordNodeActivation(act);
      out.push(act);
      this.emit({ kind: 'config_activated', activation: act }, nodeId);
      // Stop running managed chats on this node immediately so stale managed MCP/rules end.
      await this.stopManagedWorkspaceChats(nodeId, { signal });
    }
    return out;
  }

  snapshot(): {
    hubId: string;
    supportedAgents: readonly string[];
    workspaces: WorkspaceState[];
    sessions: AgentView[];
    superseded: Record<string, string>;
    approvals: ApprovalRecord[];
    questions: UserQuestionRecord[];
    configReleases: ManagedConfigRelease[];
    nodeActivations: NodeConfigActivation[];
    openings: CollabOpening[];
    activity: ActivityEntry[];
    takeovers: { viewId: string; reason?: string; at: number; ownerUser?: string }[];
  } {
    const superseded: Record<string, string> = {};
    for (const link of this.store.listSuperseded()) superseded[link.fromSessionId] = link.toSessionId;
    return {
      hubId: this.hubId(),
      supportedAgents: FIRST_WAVE_AGENT_KINDS,
      workspaces: this.store.listWorkspaces(),
      sessions: this.agentViews(),
      superseded,
      approvals: this.approvals.list({ pendingOnly: true }),
      questions: this.questions.list({ pendingOnly: true }),
      configReleases: this.store.listConfigReleases(),
      nodeActivations: this.store.listNodeActivations(),
      openings: this.openings.list(),
      activity: this.activity.list(),
      takeovers: this.browserRuntime.takeovers(),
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

  // --- The MCP tools (§9.3) ---

  async callTool(sessionId: string, toolName: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<unknown> {
    // Idempotent retry of a handoff that already superseded this session:
    // verify the caller's principal first, then return the deduplicated result
    // without re-running chats.handoffAgent or re-delivering the message.
    if (toolName === 'handoff' && typeof args.deliveryId === 'string' && args.deliveryId) {
      const prev = this.store.getSession(sessionId);
      if (prev && prev.status === 'closed' && prev.supersededBy) {
        const ownerPrincipal = this.store.sessionPrincipal(sessionId);
        if (!ctx.principal || !ownerPrincipal || ownerPrincipal !== ctx.principal) {
          throw new Fail('session_principal_mismatch', 403, 'caller is not authorized to act as this session');
        }
        if (ctx.verifiedNodeId && prev.nodeId !== ctx.verifiedNodeId) {
          throw new Fail('session_node_mismatch', 403, `session ${sessionId} does not belong to node ${ctx.verifiedNodeId}`);
        }
        if (!this.ctx.authorizeNode(prev, prev.nodeId, 'collab', 'collab', 'operate')) {
          throw new Fail('forbidden', 403, `user '${prev.ownerUser}' lacks 'operate' permission for 'collab' on node ${prev.nodeId}`);
        }
        const existing = this.store.getMessageByDeliveryId(sessionId, prev.supersededBy, args.deliveryId);
        if (existing) {
          return {
            handoffMessageId: existing.id,
            chainId: existing.chainId,
            targetSessionId: existing.toSessionId,
            deliveredToSessionId: existing.toSessionId,
            deliveryId: args.deliveryId,
            deduplicated: true,
            delivery: 'deduplicated',
            approvalsTransferred: false,
            credentialsTransferred: false,
            superseded: true,
          };
        }
      }
    }
    const session = requireActiveSession(this.ctx, sessionId, ctx.principal, ctx.verifiedNodeId);
    const note = (result: unknown, error?: unknown) =>
      this.activity.add({
        sessionId,
        nodeId: session.nodeId,
        workspaceId: session.workspaceId,
        ownerUser: session.ownerUser,
        tool: toolName.slice(0, 64),
        ...subjectOf(toolName, args, result),
        ...deliveryOf(result),
        ok: error === undefined,
        ...(error !== undefined ? { error: error instanceof Fail ? error.code : 'failed' } : {}),
      });
    try {
      const result = await this.callToolAs(session, toolName, args, ctx);
      note(result);
      return result;
    } catch (e) {
      note(undefined, e);
      throw e;
    }
  }

  private async callToolAs(
    session: CollabSession,
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolCallContext,
  ): Promise<unknown> {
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
        ownerUser: session.ownerUser,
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
          return toolListTerminal(this.ctx, session, args, callSignal);
        case 'read_terminal':
          return toolReadTerminal(this.ctx, session, args, approvalId, callSignal);
        case 'list_agent':
          return toolListAgent(this.ctx, session, args, callSignal);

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
          return toolMessageAgent(this.ctx, session, args, callSignal);
        case 'reply':
          return toolReply(this.ctx, session, args, callSignal);
        case 'check_messages':
          return toolCheckMessages(this.ctx, session, args, callSignal);
        case 'outbox':
          return toolOutbox(this.ctx, session, args);
        case 'withdraw_message':
          return toolWithdrawMessage(this.ctx, session, args);
        case 'start_agent':
          return toolStartAgent(this.ctx, session, args, approvalId, callSignal);
        case 'handoff':
          return toolHandoff(this.ctx, session, args, approvalId, callSignal);
        case 'stop_agent':
          return toolStopAgent(this.ctx, session, args, approvalId, callSignal);
        case 'delete_agent':
          return toolDeleteAgent(this.ctx, session, args, approvalId, callSignal);

        // 4. Files, preview & web
        case 'open_file':
          return toolOpenFile(this.ctx, session, args, approvalId, callSignal);
        case 'open_preview':
          return toolOpenPreview(this.ctx, session, args, approvalId, callSignal);
        case 'open_browser':
          return toolOpenBrowser(this.ctx, session, args, approvalId, callSignal);
        case 'list_browser':
          return toolListBrowser(this.ctx, session, args, browserCaller, callSignal);
        case 'read_browser':
          return toolReadBrowser(this.ctx, session, args, browserCaller, callSignal);
        case 'browser_act':
          return toolBrowserAct(this.ctx, this.browserRuntime, session, args, browserCaller, approvalId, callSignal);
        case 'browser_takeover_status':
          return toolBrowserTakeoverStatus(this.ctx, this.browserRuntime, session, args, browserCaller, callSignal);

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
