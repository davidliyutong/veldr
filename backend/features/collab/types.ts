// Shared domain types, workspace identity helpers, and external bridge
// contracts for Agent Collaboration (P8, docs/features/47-agent-collab.md).
import { Adapter, chatIds, chatSpec } from '#shared/agents/kinds.ts';
import { Fail } from '#kernel/fail.ts';

/** The coding agent kinds collaboration starts and manages: those the chat
 * host runs (a chat spec in shared/agents/kinds.ts), in the order the UIs
 * offer them. */
export const FIRST_WAVE_AGENT_KINDS: readonly [string, ...string[]] = chatIds() as [string, ...string[]];
export type FirstWaveAgentKind = string;

const FIRST_WAVE_SET: ReadonlySet<string> = new Set(FIRST_WAVE_AGENT_KINDS);

export function isFirstWaveAgentKind(kind: string): kind is FirstWaveAgentKind {
  return FIRST_WAVE_SET.has(kind);
}

/** Whether coding agent kind supports mid-turn steering (`priority` delivery):
 * Claude and Codex steer; ACP agents (`agy`, `kimi`, `grok`) do not. */
export function agentCanSteer(agentKind: string): boolean {
  const spec = chatSpec(agentKind);
  return !!spec && spec.adapter !== Adapter.ACP;
}

/** Hard bounds for messages, their delivery, waits, and config bundles. */
export const MAX_MESSAGE_BYTES = 16 * 1024;
/** The most messages kept to one agent (delivered ones evicted first). */
export const MAX_MESSAGES_PER_AGENT = 500;
export const MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_WAIT_SECONDS = 30;
export const MAX_WAIT_SECONDS = 120;
/** How long a call waits for an agent's reply by default (message_agent and
 * start_agent with wait, check_messages with waitSec), and at most. */
export const DEFAULT_REPLY_WAIT_SECONDS = 300;
export const MAX_REPLY_WAIT_SECONDS = 600;
/** The most turns the hub starts, steers or interrupts with messages in one
 * agent in an hour: a runaway exchange slows to this, its messages wait. */
export const MAX_DELIVERIES_PER_HOUR = 60;
/** The most bytes of messages one delivery gives an agent at once. */
export const MAX_DELIVERY_BYTES = 64 * 1024;
export const MAX_RETAINED_CONFIG_VERSIONS = 3;
export const MAX_NOTIFY_BYTES = 4 * 1024;
export const MAX_QUESTION_BYTES = 4 * 1024;
export const MAX_PENDING_APPROVALS = 128;
export const MAX_PENDING_QUESTIONS = 64;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function validCollabId(id: string): boolean {
  return ID_RE.test(id) && !id.includes('..');
}

/** A browser view's id as the desktop app tracks it: a browser pane's is
 * `<machine>|<pane id>` (the page's frame key), a popup's an id of its
 * own. */
export function validBrowserViewId(id: string): boolean {
  const parts = id.split('|');
  return parts.length <= 2 && parts.every(validCollabId);
}

/** Globally unique workspace identity verified on the backend. */
export interface WorkspaceRef {
  hubId: string;
  nodeId: string;
  workspaceId: string;
}

export function workspaceKey(ref: WorkspaceRef): string {
  if (!validCollabId(ref.hubId) || !validCollabId(ref.nodeId) || !validCollabId(ref.workspaceId)) {
    throw new Fail('invalid_workspace', 400, 'invalid workspace identity');
  }
  return `${ref.hubId}/${ref.nodeId}/${ref.workspaceId}`;
}

/** Who presents an agent session's id: the session is bound to the caller
 * that registered it, as its authenticated transport names it (never a
 * request's own claim), and only that caller may call tools as it. */
export type CollabPrincipal = string;

/** The desktop app's built-in hub windows (its main process vouches for them). */
export const DESKTOP_PRINCIPAL: CollabPrincipal = 'desktop';

/** A paired hublink device, by the id its Noise IK key authenticated. */
export const devicePrincipal = (deviceId: string): CollabPrincipal => `device:${deviceId}`;

/** A node, by the machine whose agent connection a call came over: the
 * agents it runs (a session start_agent spawned on it) call through it. */
export const nodePrincipal = (nodeId: string): CollabPrincipal => `node:${nodeId}`;

export function parseWorkspaceKey(key: string): WorkspaceRef | undefined {
  const parts = key.split('/');
  if (parts.length !== 3) return undefined;
  const [hubId, nodeId, workspaceId] = parts as [string, string, string];
  if (!validCollabId(hubId) || !validCollabId(nodeId) || !validCollabId(workspaceId)) return undefined;
  return { hubId, nodeId, workspaceId };
}

export type ObjectKind = 'terminal' | 'agent' | 'browser' | 'pane' | 'file';
export type ObjectOwner = 'user' | 'agent';

export interface WorkspaceState {
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  mcpEnabled: boolean;
  managedConfigEnabled: boolean;
  /** Authenticated hub user who owns this workspace's collaboration toggle
   * (empty when unassigned / inherited from hub defaults). */
  ownerUser?: string;
  /** Whether toggles were explicitly saved for this workspace or inherited from defaults. */
  explicit: boolean;
  updatedAt: number;
}

export interface CollabSession {
  sessionId: string;
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  agentKind: FirstWaveAgentKind;
  cwd: string;
  status: 'idle' | 'working' | 'waiting' | 'closed';
  /** Authenticated hub user who owns this session's flat trust pool
   * (`OWNER_USER` on single-user hubs; child sessions inherit parent's). */
  ownerUser: string;
  /** Whether this agent supports mid-turn steering (`priority` delivery). */
  canSteer: boolean;
  /** Messages to it are delivered into its work by their priority (on by
   * default); off, they wait until it checks them (check_messages). */
  wakeEnabled: boolean;
  chainId?: string;
  chainDepth: number;
  /** Successor session id once explicitly handed over / superseded. */
  supersededBy?: string;
  /** Predecessor session id this session explicitly took over from. */
  supersedes?: string;
  /** ISO-8601 timestamp when this session was superseded. */
  supersededAt?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SupersedeSessionInput {
  readonly fromSessionId: string;
  readonly toSessionId: string;
  readonly reason: 'switch_agent' | 'handoff';
}

export interface ActiveWorkerSummary {
  sessionId: string;
  displayName: string;
  agentKind: string;
  state: string;
  pendingSubjects: string[];
}

export interface SupersedeSessionResult {
  readonly redirectedMessages: number;
  readonly reparentedChildren: string[];
  readonly activeWorkers: ReadonlyArray<ActiveWorkerSummary>;
}

export type EffectiveDelivery = 'immediate_idle' | 'steer_next_step' | 'queued_until_idle' | 'interrupt_now';

export interface TrackedObject {
  objectId: string;
  objectKind: ObjectKind;
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  owner: ObjectOwner;
  createdBySession?: string;
  protected: boolean;
  metadata: Record<string, unknown>;
  createdAt: number;
}

/** How soon a message enters its receiver's work: once it is idle
 * (normal), into the turn it runs at its next step (priority), or at once,
 * the turn it runs cancelled (urgent). */
export const MESSAGE_PRIORITIES = ['normal', 'priority', 'urgent'] as const;
export type MessagePriority = (typeof MESSAGE_PRIORITIES)[number];

export function isMessagePriority(v: unknown): v is MessagePriority {
  return typeof v === 'string' && (MESSAGE_PRIORITIES as readonly string[]).includes(v);
}

/** A message's place: in its receiver's queue, delivered to it (the agent
 * has it), withdrawn by its sender before that, or refused by its
 * receiver's chat. */
export type MessageStatus = 'queued' | 'delivered' | 'withdrawn' | 'failed';

/** How a message reached its receiver: a turn the hub started with it, the
 * running turn (steered in), the turn after the running one (queued in the
 * chat, where the agent does not steer), a turn it interrupted, a call of
 * the receiver that waited for it, the receiver's check_messages, or as the
 * first task of an agent started for it. */
export type MessageVia = 'turn' | 'steer' | 'queue' | 'interrupt' | 'call' | 'fetched' | 'first_task';

export interface CollabMessage {
  id: string;
  hubId: string;
  deliveryId?: string;
  chainId: string;
  replyTo?: string;
  fromSessionId: string;
  fromWorkspaceKey: string;
  toSessionId: string;
  toWorkspaceKey: string;
  /** When the message was originally addressed to a superseded session and
   * transparently routed to its takeover successor. */
  redirectedFrom?: string;
  subject: string;
  body: string;
  bodyBytes: number;
  priority: MessagePriority;
  /** Its sender waits for the reply (a synchronous message). */
  awaitsReply: boolean;
  status: MessageStatus;
  via?: MessageVia;
  deliveredAt?: number;
  /** Why its receiver's chat refused it (status failed): the chat's code. */
  error?: string;
  createdAt: number;
}

export type ApprovalReason = 'close_user_terminal' | 'end_user_agent' | 'protected_terminal' | 'ui_focus_change' | 'browser_automation';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired';

export interface ApprovalRecord {
  id: string;
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  agentSessionId: string;
  objectId: string;
  objectKind: ObjectKind;
  action: string;
  reason: ApprovalReason;
  detail: Record<string, unknown>;
  status: ApprovalStatus;
  consumed: boolean;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
}

export type QuestionStatus = 'pending' | 'answered' | 'cancelled' | 'expired';

export interface UserQuestionRecord {
  id: string;
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  agentSessionId: string;
  question: string;
  options?: string[];
  status: QuestionStatus;
  answer?: string;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number;
}

export interface ManagedConfigFile {
  path: string;
  content: string;
}

export interface ExecutableMcpEntry {
  path: string;
  serverName: string;
  command: string;
  args: string[];
}

export interface ManagedConfigRelease {
  version: string;
  commitSha: string;
  bundleDigest: string;
  summary: string;
  hasExecutableMcp: boolean;
  executableMcp: ExecutableMcpEntry[];
  publisher: string;
  confirmed: boolean;
  fileCount: number;
  createdAt: number;
}

export interface NodeConfigActivation {
  nodeId: string;
  activeVersion: string | null;
  activePath: string | null;
  retainedVersions: string[];
  updatedAt: number;
}

/** Terminal summary returned by list_terminal and TerminalBridge. */
export interface TerminalInfo {
  terminalId: string;
  nodeId: string;
  workspaceId?: string;
  title: string;
  state: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  protected?: boolean;
  owner?: ObjectOwner;
}

/** Clean bridge from collab to the terminals feature (wired in compose.ts).
 * Implementations MUST skip hidden terminals and MUST call herdr-core's
 * terminal.read with `lines: 0` only. */
export interface TerminalBridge {
  list(nodeId: string, signal?: AbortSignal): Promise<TerminalInfo[]>;
  /** Reads the visible screen only — implementations MUST pass lines: 0 to herdr-core. */
  readScreen(nodeId: string, terminalId: string, opts: { lines: 0; signal?: AbortSignal }): Promise<{ text: string }>;
  sendText(nodeId: string, terminalId: string, text: string, signal?: AbortSignal): Promise<void>;
  sendKeys(nodeId: string, terminalId: string, data: string, signal?: AbortSignal): Promise<void>;
  spawn(
    nodeId: string,
    opts: { command?: string; cwd?: string; workspaceId: string; label?: string; signal?: AbortSignal },
  ): Promise<{ terminalId: string }>;
  close(nodeId: string, terminalId: string, signal?: AbortSignal): Promise<void>;
}

/** Clean bridge from collab to the chat feature (wired in compose.ts). */
export interface ChatBridge {
  /** Makes a chat of agentKind in cwd on nodeId whose agent has the
   * collaboration MCP server; its session id is the chat's id. The chat
   * takes no prompt yet: its session is registered first (promptAgent). */
  startAgent(opts: {
    nodeId: string;
    workspaceId: string;
    agentKind: FirstWaveAgentKind;
    cwd: string;
    /** Its nickname: the chat's title (a host of an earlier release
     * ignores it). */
    title?: string;
    signal?: AbortSignal;
  }): Promise<{ sessionId: string }>;
  /** Sends text to the chat of sessionId as a prompt of clientId, which the
   * chat takes once. Resolves at what until names; rejects with the chat's
   * refusal, a turn that failed or was cancelled (waiting for its end), a
   * prompt withdrawn before the agent took it, or a connection that
   * broke. */
  promptAgent(opts: {
    nodeId: string;
    sessionId: string;
    clientId: string;
    text: string;
    /** How it reaches a chat whose turn runs (chatproto Delivery): after
     * the turn (queue, the default), into the turn at its next step
     * (steer, refused Unsupported by an agent that does not steer), or the
     * turn cancelled for it (interrupt). */
    delivery?: 'queue' | 'steer' | 'interrupt';
    /** What it resolves at: the chat's ack (the default), the agent taking
     * the prompt, or the end of the turn that took it. */
    until?: 'acked' | 'taken' | 'turnEnded';
    /** Called once when the agent took the prompt. */
    onTaken?: () => void;
    signal?: AbortSignal;
  }): Promise<void>;
  handoffAgent?(opts: {
    nodeId: string;
    fromNodeId?: string;
    fromSessionId: string;
    toSessionId: string;
    summary: string;
    signal?: AbortSignal;
  }): Promise<void>;
  /** Ends the agent of the chat of sessionId (chatproto Op.Close): the chat
   * stays, closed, with its log and its tab, and a prompt resumes its
   * session. */
  stopAgent(opts: { nodeId: string; sessionId: string; signal?: AbortSignal }): Promise<void>;
  /** Stops running chat processes on nodeId that were started with Managed Config
   * (scoped to workspaceId when given, or all non-excluded workspaces otherwise),
   * so disabling/deactivating Managed Config takes effect immediately. */
  stopManagedChats?(opts: {
    nodeId: string;
    workspaceId?: string;
    excludeWorkspaces?: readonly string[];
    signal?: AbortSignal;
  }): Promise<string[]>;
  /** Forgets the chat of sessionId and its log, ending its agent first
   * (chatproto Op.Delete); the agent's own session files stay. */
  deleteAgent(opts: { nodeId: string; sessionId: string; signal?: AbortSignal }): Promise<void>;
  /** The state of the chat of sessionId as its host last told the hub
   * (chatproto State: starting, idle, working, waiting, sleeping, failed,
   * closed; 'gone' for a chat the machine no longer keeps), and whether it
   * was archived; undefined while the hub has not read the machine's
   * chats. */
  agentState(nodeId: string, sessionId: string): { state: string; title?: string; archived?: boolean } | undefined;
  /** Calls fn with the states of node nodeId's chats each time the hub
   * reads them (all of them when full; stale: the node is offline, as read
   * before); returns how to stop. */
  onStates?(
    fn: (
      nodeId: string,
      states: readonly { id: string; state: string; title?: string; archived?: boolean }[],
      o: { full: boolean; stale: boolean },
    ) => void,
  ): () => void;
}

/** What an agent made that the pages show in a tab of its workspace:
 * every agent start_agent (or handoff) starts and every terminal
 * run_in_pane runs. The hub keeps it until a page put it in the layout
 * (POST /api/p/collab/openings/{id}/done) or OPENING_TTL_MS passed, so a
 * page that connects later still shows it. */
export interface CollabOpening {
  id: string;
  action: 'open_agent' | 'open_terminal' | 'open_file' | 'open_preview' | 'open_browser';
  nodeId: string;
  workspaceId: string;
  /** open_agent: the agent's session, its chat's id, and its kind. */
  sessionId?: string;
  agentKind?: string;
  /** open_terminal: the terminal's address. */
  terminalId?: string;
  /** open_file, open_preview: the file (open_file at line). */
  path?: string;
  line?: number;
  /** open_browser: the address, and the id of the browser pane to open, so
   * that its view's id is `<nodeId>|<paneId>`. */
  url?: string;
  paneId?: string;
  /** Authenticated hub user who owns the session that requested this opening. */
  ownerUser?: string;
  /** Shown as well: its tab selected and given the keyboard (confirmed by
   * the user, as any focus change); otherwise the tab opens behind. */
  focus: boolean;
  at: number;
}

export interface BrowserViewInfo {
  viewId: string;
  nodeId?: string;
  workspaceId?: string;
  url: string;
  title: string;
}

export interface BrowserElementDescriptor {
  ref?: string;
  tag: string;
  role?: string;
  name?: string;
  type?: string;
  href?: string;
  selector?: string;
  x?: number;
  y?: number;
  disabled?: boolean;
}

export type BrowserReadCode = 'unavailable' | 'unsupported' | 'not_found' | 'invalid_url' | 'timeout' | 'extract_failed';

export interface BrowserReadResult {
  status: 'ok' | 'unavailable' | 'unsupported';
  code?: BrowserReadCode;
  message?: string;
  viewId?: string;
  url?: string;
  title?: string;
  text?: string;
  headings?: string[];
  links?: Array<{ text: string; href: string }>;
  elements?: BrowserElementDescriptor[];
  truncated?: boolean;
}

/** Whom a browser call is for: what the browser bridges route by. */
export interface BrowserCaller {
  client: 'desktop' | 'remote';
  /** A call a node relayed for an agent it runs. */
  viaNode?: boolean;
  /** The principal the call acts for: the caller itself for an HTTP route,
   * the principal that started the calling session's chain for a tool call
   * (sessionOrigin). Only the desktop app's own windows (DESKTOP_PRINCIPAL)
   * reach the built-in hub's stdio channel, its owner's browser. */
  origin?: CollabPrincipal;
  /** Authenticated hub user the browser call acts for (when known). */
  ownerUser?: string;
  /** True when the HTTP caller holds hub-wide admin authorization. */
  isAdmin?: boolean;
}

/** A browser call's context: its caller, the session's node and workspace. */
export interface BrowserCallContext extends BrowserCaller {
  nodeId?: string;
  workspaceId?: string;
  signal?: AbortSignal;
}

/** Desktop browser extractor bridge hook.
 * Returns `unavailable` when desktop is offline and `unsupported` in browser WebUI. */
export interface BrowserExtractorBridge {
  listViews(ctx: BrowserCallContext): Promise<{
    status: 'ok' | 'unavailable' | 'unsupported';
    code?: 'unavailable' | 'unsupported';
    views: BrowserViewInfo[];
  }>;
  readView(viewId: string, ctx: BrowserCallContext): Promise<BrowserReadResult>;
}

/** Structured CDP browser automation actions (PLAN.md §10). */
export const BROWSER_CDP_ACTIONS = [
  'navigate',
  'snapshot',
  'click',
  'type',
  'press_key',
  'scroll',
  'wait_for_selector',
  'screenshot',
] as const;
export type BrowserCdpAction = (typeof BROWSER_CDP_ACTIONS)[number];

export type BrowserCdpErrorCode =
  | 'unavailable'
  | 'unsupported'
  | 'user_takeover'
  | 'not_found'
  | 'invalid_url'
  | 'invalid_params'
  | 'view_busy'
  | 'timeout'
  | 'debugger_attach_failed'
  | 'screenshot_too_large'
  | 'action_failed';

export interface BrowserCdpActionRequest {
  viewId: string;
  action: BrowserCdpAction;
  params: Record<string, unknown>;
  sessionId?: string;
}

export interface BrowserCdpActionResult {
  status: 'ok' | 'unavailable' | 'unsupported' | 'user_takeover' | 'error';
  code?: BrowserCdpErrorCode;
  message?: string;
  viewId: string;
  action: BrowserCdpAction;
  data?: Record<string, unknown>;
}

export interface BrowserTakeoverStatus {
  status: 'ok' | 'unavailable' | 'unsupported';
  code?: 'unavailable' | 'unsupported' | 'not_found';
  viewId: string;
  takenOver: boolean;
  reason?: 'user_input' | 'explicit' | 'devtools';
  takenOverAt?: number;
  activeAction?: string;
}

export interface BrowserTakeoverEvent {
  kind: 'user_takeover' | 'takeover_cleared' | 'view_closed';
  viewId: string;
  reason?: 'user_input' | 'explicit' | 'devtools' | 'reauthorized' | 'destroyed';
  at: number;
}

/** Desktop CDP automation bridge hook (PLAN.md §10).
 * Reaches Desktop over the local stdio control channel or remote hublink;
 * returns `unavailable` when desktop is offline and `unsupported` in WebUI. */
export interface BrowserCdpBridge {
  act(req: BrowserCdpActionRequest, ctx: BrowserCallContext): Promise<BrowserCdpActionResult>;
  takeOver(
    viewId: string,
    ctx: BrowserCaller & { reason?: 'explicit' | 'user_input'; signal?: AbortSignal },
  ): Promise<BrowserTakeoverStatus>;
  reauthorize(viewId: string, ctx: BrowserCaller & { signal?: AbortSignal }): Promise<BrowserTakeoverStatus>;
  takeoverStatus(viewId: string, ctx: BrowserCaller & { signal?: AbortSignal }): Promise<BrowserTakeoverStatus>;
  onTakeoverEvent?(listener: (ev: BrowserTakeoverEvent, ownerUser?: string) => void): () => void;
  /** Who decides the `browser_act` approvals of a session acting for
   * origin: the user of the browser its calls reach (undefined while they
   * reach none). Without it, the desktop app's own windows decide. */
  decider?(origin: CollabPrincipal | undefined, ownerUser?: string): BrowserDecider | undefined;
}

/** Who decides a `browser_act` approval: the desktop app's own windows
 * (`client: 'desktop'`) for its stdio channel, or a paired desktop device
 * of the user whose desktops' channels the call reaches. */
export type BrowserDecider =
  { readonly kind: typeof BrowserDeciderKind.Desktop } | { readonly kind: typeof BrowserDeciderKind.User; readonly user: string };

export const BrowserDeciderKind = {
  Desktop: 'desktop',
  User: 'user',
} as const;

/** The action prefix of a `browser_act` approval (`browser_act:<action>`). */
export const BROWSER_ACT_APPROVAL = 'browser_act:';
