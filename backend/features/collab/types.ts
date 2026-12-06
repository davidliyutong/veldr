// Shared domain types, workspace identity helpers, and external bridge
// contracts for Agent Collaboration (P8, docs/features/47-agent-collab.md).
import { chatIds } from '#shared/agents/kinds.ts';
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

/** Hard bounds for mailbox, wake controller, waits, and config bundles. */
export const MAX_MESSAGE_BYTES = 16 * 1024;
export const MAX_MESSAGES_PER_MAILBOX = 500;
export const MAILBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_WAIT_SECONDS = 30;
export const MAX_WAIT_SECONDS = 120;
export const MAX_CHAIN_WAKES = 3;
export const MAX_QUEUED_TURNS_PER_AGENT = 1;
export const MAX_RETAINED_CONFIG_VERSIONS = 3;
export const MAX_NOTIFY_BYTES = 4 * 1024;
export const MAX_QUESTION_BYTES = 4 * 1024;
export const MAX_PENDING_APPROVALS = 128;
export const MAX_PENDING_QUESTIONS = 64;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function validCollabId(id: string): boolean {
  return ID_RE.test(id) && !id.includes('..');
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

export type CrossWorkspaceMode = 'always_ask' | 'full_access';
export type PermissionTier = 'restricted' | 'standard' | 'full_access';
export type ObjectKind = 'terminal' | 'agent' | 'browser' | 'pane' | 'file';
export type ObjectOwner = 'user' | 'agent';

export interface AgentPermissions {
  tier: PermissionTier;
  crossWorkspace: CrossWorkspaceMode;
  read: boolean;
  input: boolean;
  manageTerminals: boolean;
  manageAgents: boolean;
  uiActions: boolean;
  /** Canonical workspace keys reachable without cross-workspace escalation. */
  allowedWorkspaces: readonly string[];
}

export interface WorkspaceState {
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  mcpEnabled: boolean;
  managedConfigEnabled: boolean;
  crossWorkspaceMode: CrossWorkspaceMode;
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
  permissions: AgentPermissions;
  effectivePermissions: AgentPermissions;
  wakeEnabled: boolean;
  chainId?: string;
  chainDepth: number;
  createdAt: number;
  updatedAt: number;
}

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

export interface MailboxMessage {
  id: string;
  hubId: string;
  deliveryId?: string;
  chainId: string;
  replyTo?: string;
  fromSessionId: string;
  fromWorkspaceKey: string;
  toSessionId: string;
  toWorkspaceKey: string;
  subject: string;
  body: string;
  bodyBytes: number;
  effectivePermissions: AgentPermissions;
  readAt?: number;
  createdAt: number;
}

export type ApprovalReason = 'close_user_terminal' | 'protected_terminal' | 'ui_focus_change' | 'cross_workspace' | 'browser_automation';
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

export type WakeStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';

export interface WakeRecord {
  id: string;
  deliveryId: string;
  chainId: string;
  targetSessionId: string;
  sourceSessionId: string;
  messageId: string;
  status: WakeStatus;
  createdAt: number;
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
    signal?: AbortSignal;
  }): Promise<{ sessionId: string }>;
  /** Sends text to the chat of sessionId as a prompt of clientId, which the
   * chat takes once. Resolves once the chat acked it, or with untilTurnEnds
   * once the turn that took it ended; rejects with the chat's refusal, a
   * turn that failed or was cancelled, a prompt withdrawn before the agent
   * took it, or a connection that broke. */
  promptAgent(opts: {
    nodeId: string;
    sessionId: string;
    clientId: string;
    text: string;
    untilTurnEnds?: boolean;
    signal?: AbortSignal;
  }): Promise<void>;
  handoffAgent?(opts: { nodeId: string; fromSessionId: string; toSessionId: string; summary: string; signal?: AbortSignal }): Promise<void>;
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
  onTakeoverEvent?(listener: (ev: BrowserTakeoverEvent) => void): () => void;
  /** Who decides the `browser_act` approvals of a session acting for
   * origin: the user of the browser its calls reach (undefined while they
   * reach none). Without it, the desktop app's own windows decide. */
  decider?(origin: CollabPrincipal | undefined): BrowserDecider | undefined;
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
