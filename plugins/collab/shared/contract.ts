// Data exchanged between Collaboration's Hub and its pages. Transport
// identity, private routing records and page-local state belong to their owners.

/** Globally unique workspace identity verified on the backend. */
export interface WorkspaceRef {
  hubId: string;
  nodeId: string;
  workspaceId: string;
}

export interface WorkspaceIdentity extends WorkspaceRef {
  workspaceKey: string;
}

export interface WorkspaceState extends WorkspaceIdentity {
  mcpEnabled: boolean;
  managedConfigEnabled: boolean;
  /** Authenticated hub user who owns this workspace's collaboration toggle
   * (empty when unassigned / inherited from hub defaults). */
  ownerUser?: string;
  /** Whether toggles were explicitly saved for this workspace or inherited from defaults. */
  explicit: boolean;
  updatedAt: number;
}

export type WorkspacePatch = Partial<Pick<WorkspaceState, 'mcpEnabled' | 'managedConfigEnabled'>>;

export interface WorkspaceCancellations {
  cancelledApprovals: string[];
  cancelledDeliveries: string[];
  cancelledQuestions: string[];
}

export interface WorkspaceChange extends WorkspaceCancellations {
  workspace: WorkspaceState;
}

interface StoppedObjects {
  stoppedAgents: string[];
  closedTerminals: string[];
}

export interface WorkspaceStopped extends StoppedObjects {
  workspace: WorkspaceState;
  failed: Array<{ kind: 'agent' | 'terminal'; id: string; error: string }>;
}

export interface WorkspaceRemoved extends StoppedObjects {
  removed: true;
  endedSessions: string[];
}

/** The workspace session, also returned on its own by wake and resume. */
export interface AgentSession extends WorkspaceIdentity {
  sessionId: string;
  ownerUser?: string;
  agentKind: string;
  canSteer?: boolean;
  cwd: string;
  status: string;
  chainId?: string | null;
  chainDepth?: number;
  wakeEnabled: boolean;
  supersededBy?: string | null;
  supersedes?: string | null;
  supersededAt?: string | null;
  createdAt: number;
  updatedAt: number;
}

export const McpStatus = {
  /** The agent has the server's tools. */
  Injected: 'injected',
  /** The agent gets the server when it starts, or is starting. */
  Pending: 'pending',
  /** The agent runs without the server. */
  Failed: 'failed',
  /** Collaboration is off in the session's workspace: calls are refused. */
  Off: 'off',
} as const;
export type McpStatus = (typeof McpStatus)[keyof typeof McpStatus];

export interface McpLink {
  status: McpStatus;
  reason?: string;
  /** When the agent asked for the tools (injected). */
  at?: number;
}

/** Live fields supplied by the Hub's agent listing and state events. */
export interface AgentDetails {
  /** Its chat's state as the machine last told it ('unknown' before), and
   * whether its agent process runs. */
  state: string;
  running: boolean;
  /** Its nickname: its chat's title. */
  nickname?: string;
  /** The session of the agent that started it. */
  startedBy?: string;
  /** A chat's session (shown, stopped and deleted as its chat). */
  chat?: boolean;
  mcp?: McpLink;
}

/** Held by the Hub until a page confirms the tab's placement or the opening expires. */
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
  /** Shown as well: its tab selected and given the keyboard (confirmed by
   * the user, as any focus change); otherwise the tab opens behind. */
  focus: boolean;
  at: number;
}

export interface BrowserTakeover {
  viewId: string;
  reason?: string;
  at: number;
}

/** Keep the same activity window in the initial snapshot and subsequent events. */
export const MAX_ACTIVITY = 500;

export interface ActivityEntry {
  id: string;
  at: number;
  /** The agent session that called. */
  sessionId: string;
  nodeId: string;
  workspaceId: string;
  tool: string;
  /** The agent session the call was about (a message's receiver, the
   * agent started, stopped or deleted). */
  agent?: string;
  /** The terminal it was about. */
  terminal?: string;
  /** The file it was about. */
  path?: string;
  /** The browser view it was about (`<machine>|<pane id>`): the page an
   * agent drives, which its pane says while it does. */
  view?: string;
  ok: boolean;
  /** Why not: the failure's code (approval_denied, permission_denied, …). */
  error?: string;
  /** A message's delivery: what became of it so far (delivery.ts's
   * DeliveryStatus: queued, delivered_to_waiter, wake_off, …). */
  delivery?: string;
  /** How a delivery the hub ended went in (MessageVia: turn, steer, queue,
   * interrupt). */
  via?: string;
}

/** How soon a message enters its receiver's work: once it is idle
 * (normal), into the turn it runs at its next step (priority), or at once,
 * the turn it runs cancelled (urgent). */
export const MESSAGE_PRIORITIES = ['normal', 'priority', 'urgent'] as const;
export type MessagePriority = (typeof MESSAGE_PRIORITIES)[number];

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

/** The part of an agent message shown in the sender's and receiver's threads. */
export interface MessageSummary {
  id: string;
  chainId: string;
  replyTo?: string;
  fromSessionId: string;
  toSessionId: string;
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

/** An agent's messages: what it received (its receive queue first among
 * them) and what it sent (its outbox), the latest first. */
export interface CollabMessages {
  received: MessageSummary[];
  sent: MessageSummary[];
}

/** An answer to an approval. */
export const Decision = {
  Approve: 'approve',
  Deny: 'deny',
} as const;
export type Decision = (typeof Decision)[keyof typeof Decision];

/** The state of an approval or a question waiting for the user. */
export const PENDING = 'pending';

export type ApprovalReason = 'close_user_terminal' | 'end_user_agent' | 'protected_terminal' | 'ui_focus_change' | 'browser_automation';
export type ApprovalStatus = typeof PENDING | 'approved' | 'denied' | 'cancelled' | 'expired';
export type QuestionStatus = typeof PENDING | 'answered' | 'cancelled' | 'expired';

interface UserPrompt extends WorkspaceIdentity {
  id: string;
  agentSessionId: string;
  createdAt: number;
  expiresAt: number;
}

export interface CollabApproval extends UserPrompt {
  objectId: string;
  objectKind: string;
  action: string;
  reason: ApprovalReason;
  detail: Record<string, unknown>;
  status: ApprovalStatus;
}

export interface CollabQuestion extends UserPrompt {
  question: string;
  options?: string[];
  status: QuestionStatus;
  answer?: string;
}

export interface CollabNotification {
  id: string;
  sessionId: string;
  nodeId: string;
  workspaceId: string;
  title: string;
  body: string;
  level: 'info' | 'warn' | 'error';
  createdAt: number;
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

/** Where the managed config repository is on disk (GET /config): its
 * directory, and the hub's own machine (null for none), whose files routes
 * reach it. */
export interface ConfigRepository {
  node: string | null;
  path: string;
}

/** File and field names and codes only. A credential value must never be included. */
export interface ConfigProblem {
  path: string;
  code: string;
  reason?: string;
  key?: string;
}

/** A file of the repository's folders on disk, against the latest version:
 * the same, changed, or new. */
export interface WorkingFile {
  path: string;
  state: 'same' | 'modified' | 'added';
}

/** The repository's folders as they are on disk (what the user edits),
 * against the latest version. */
export interface WorkingTree {
  files: WorkingFile[];
  /** Files of the latest version that are no more. */
  removed: string[];
  problems: ConfigProblem[];
  /** Whether saving would make a version: something changed, and nothing
   * is wrong. */
  dirty: boolean;
}

/** The failure of a publication that runs MCP programs not confirmed yet:
 * its answer holds what to confirm. */
export const CONFIRMATION_REQUIRED = 'executable_mcp_confirmation_required';

export interface PendingExecMcpConfirmation {
  confirmationToken: string;
  bundleDigest: string;
  executableMcp: ExecutableMcpEntry[];
}

export type ConfigSaveReply =
  { status: 'published'; release: ManagedConfigRelease; working: WorkingTree } | { status: 'unchanged' | 'invalid'; working: WorkingTree };

export interface ManagedConfigSnapshot {
  releases: ManagedConfigRelease[];
  activations: NodeConfigActivation[];
  working: WorkingTree | null;
  repository: ConfigRepository | null;
  autoVersion: boolean;
}

export interface CollabSnapshot {
  hubId: string;
  supportedAgents: readonly string[];
  workspaces: WorkspaceState[];
  sessions: Array<AgentSession & AgentDetails>;
  superseded: Record<string, string>;
  approvals: CollabApproval[];
  questions: CollabQuestion[];
  configReleases: ManagedConfigRelease[];
  nodeActivations: NodeConfigActivation[];
  openings: CollabOpening[];
  activity: ActivityEntry[];
  takeovers: BrowserTakeover[];
}
