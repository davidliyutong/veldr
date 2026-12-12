// Hub API client and Zustand store for Agent Collaboration (/api/p/collab).
// A failure is a CollabError, said with collabErrorText: the text of its
// code (collab.error.<code>, else the common error.<code>), not the hub's
// message (lib/api.ts); the external text it carries (detail) follows it.
import { create } from 'zustand';
import { answer, ApiError, failureCode, jsonInit, makeErrorText, request, type AnswerBody } from '../../lib/api';
import { onReconnect } from '../../lib/reconnect';
import { COLLAB_API, COLLAB_ERRORS, CONFIRMATION_REQUIRED, PENDING, type Decision } from './constants';

export type ApprovalReason = 'close_user_terminal' | 'end_user_agent' | 'protected_terminal' | 'ui_focus_change' | 'browser_automation';

/** What an agent made that this page puts in a tab of its workspace (the
 * hub's CollabOpening, openings.ts). */
export interface CollabOpening {
  id: string;
  action: 'open_agent' | 'open_terminal' | 'open_file' | 'open_preview' | 'open_browser';
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  agentKind?: string;
  terminalId?: string;
  path?: string;
  line?: number;
  url?: string;
  paneId?: string;
  focus: boolean;
  at: number;
}

/** A browser view the user took over from the agents driving it (their
 * browser_act stops until the user gives it back; docs/features/48). Its
 * id is `<machine>|<pane id>` for a browser pane. */
export interface CollabTakeover {
  viewId: string;
  reason?: string;
  at: number;
  /** The user chose to keep it on this page: its card is gone, and the
   * panel still offers to give it back. */
  kept?: boolean;
}

/** An agent's last action on a browser view (CollabStoreState.drives). */
export interface CollabDrive {
  sessionId: string;
  /** When this page heard of it (Date.now()). */
  at: number;
}

/** One tool call of an agent (the hub's ActivityEntry). */
export interface CollabActivity {
  id: string;
  at: number;
  sessionId: string;
  nodeId: string;
  workspaceId: string;
  tool: string;
  agent?: string;
  terminal?: string;
  path?: string;
  /** The browser view it was about (`<machine>|<pane id>`). */
  view?: string;
  ok: boolean;
  error?: string;
  /** A message's delivery: what became of it so far (queued, taken by a
   * call that waited, or why it waits). */
  delivery?: string;
  /** How a delivery of messages the hub ended went in (turn, steer, queue,
   * interrupt). */
  via?: string;
}

/** The most activity entries the page keeps (as the hub). */
const MAX_ACTIVITY = 500;

export interface CollabWorkspace {
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  ownerUser?: string;
  mcpEnabled: boolean;
  managedConfigEnabled: boolean;
  explicit: boolean;
  updatedAt: number;
}

export interface CollabSession {
  sessionId: string;
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  ownerUser?: string;
  agentKind: string;
  canSteer?: boolean;
  cwd: string;
  status: string;
  /** Its chat's state as the machine last told it ('unknown' before), and
   * whether its agent process runs. */
  state?: string;
  running?: boolean;
  /** Its nickname: its chat's title. */
  nickname?: string;
  /** The session of the agent that started it. */
  startedBy?: string;
  /** A chat's session (shown, stopped and deleted as its chat). */
  chat?: boolean;
  /** A chat's session: whether its agent has its collaboration server. */
  mcp?: CollabMcpLink;
  chainId?: string | null;
  chainDepth?: number;
  wakeEnabled: boolean;
  supersededBy?: string | null;
  supersedes?: string | null;
  supersededAt?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Whether a chat's agent has its collaboration MCP server (the hub's
 * McpLink): injected (it asked for its tools, at), pending (it gets it when
 * it starts), failed (it runs without it) or off (the workspace's switch),
 * with why as a code. */
export interface CollabMcpLink {
  status: 'injected' | 'pending' | 'failed' | 'off';
  reason?: string;
  at?: number;
}

export interface CollabApproval {
  id: string;
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  agentSessionId: string;
  objectId: string;
  objectKind: string;
  action: string;
  reason: ApprovalReason;
  detail: Record<string, unknown>;
  status: typeof PENDING | 'approved' | 'denied' | 'cancelled' | 'expired';
  createdAt: number;
  expiresAt: number;
}

export interface CollabQuestion {
  id: string;
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  agentSessionId: string;
  question: string;
  options?: string[];
  status: typeof PENDING | 'answered' | 'cancelled' | 'expired';
  answer?: string;
  createdAt: number;
  expiresAt: number;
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

/** How soon a message enters its receiver's work. */
export type CollabPriority = 'normal' | 'priority' | 'urgent';

/** A message between agents (the hub's CollabMessage): queued for its
 * receiver, delivered (how: via), withdrawn by its sender, or failed (its
 * receiver's chat refused it, error). */
export interface CollabMessage {
  id: string;
  chainId: string;
  replyTo?: string;
  fromSessionId: string;
  toSessionId: string;
  subject: string;
  body: string;
  bodyBytes: number;
  priority: CollabPriority;
  awaitsReply: boolean;
  status: 'queued' | 'delivered' | 'withdrawn' | 'failed';
  via?: string;
  deliveredAt?: number;
  error?: string;
  createdAt: number;
}

/** An agent's messages: what it received (its receive queue first among
 * them) and what it sent (its outbox), the latest first. */
export interface CollabMessages {
  received: CollabMessage[];
  sent: CollabMessage[];
}

export interface ExecutableMcpEntry {
  path: string;
  serverName: string;
  command: string;
  args: string[];
}

export interface CollabConfigRelease {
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

export interface CollabNodeActivation {
  nodeId: string;
  activeVersion: string | null;
  activePath: string | null;
  retainedVersions: string[];
  updatedAt: number;
}

/** Where the managed config repository is on disk (told to administrators
 * only): its directory on the hub's own machine (node; null for none). */
export interface CollabConfigRepository {
  node: string | null;
  path: string;
}

/** What is wrong with a file of the managed config's folders, by codes:
 * what (collab.config.problem.<code>) and why (collab.config.reason.
 * <reason>); key is the field or variable of the user's own file that
 * holds a credential. */
export interface CollabConfigProblem {
  path: string;
  code: string;
  reason?: string;
  key?: string;
}

/** The managed config's folders as they are on disk against the latest
 * version (the hub's WorkingTree). */
export interface CollabConfigWorking {
  files: Array<{ path: string; state: 'same' | 'modified' | 'added' }>;
  removed: string[];
  problems: CollabConfigProblem[];
  dirty: boolean;
}

export interface PendingExecMcpConfirmation {
  confirmationToken: string;
  bundleDigest: string;
  executableMcp: ExecutableMcpEntry[];
}

/** Per-feature harness compatibility item reported by AgentHarnessCompiler (GET /config). */
export interface CollabHarnessAppliedItem {
  feature: 'mcp' | 'rules' | 'skills' | 'agents' | 'context_window' | 'auto_compact';
  status: 'native' | 'preamble_injected' | 'unsupported';
  detail?: string;
}

/** A failed request: its code, the hub's message for the log, the
 * answer's body (data), which a code may say more in, and the external
 * text it carries (detail: what git printed, which the app shows as it is
 * after the code's text). */
export class CollabError extends ApiError {
  readonly detail: string;

  constructor(
    code: string,
    message: string,
    status: number,
    readonly data: AnswerBody = {},
  ) {
    super(code, message, status);
    this.name = 'CollabError';
    this.detail = typeof data.detail === 'string' ? data.detail : '';
  }
}

/** A failure as the user reads it. */
export const collabErrorText = makeErrorText(CollabError, COLLAB_ERRORS);

const failure = (r: Response, j: AnswerBody): CollabError =>
  new CollabError(failureCode(r, j), typeof j.message === 'string' ? j.message : r.statusText, r.status, j);

interface CollabStoreState {
  hubId: string;
  loading: boolean;
  error: string;
  workspaces: CollabWorkspace[];
  sessions: CollabSession[];
  /** Superseded sessions (fromSessionId -> toSessionId) from handovers. */
  superseded: Record<string, string>;
  approvals: Record<string, CollabApproval>;
  questions: Record<string, CollabQuestion>;
  notifications: CollabNotification[];
  messagesBySession: Record<string, CollabMessages>;
  /** The managed config's folders on disk; null before they are read. */
  configWorking: CollabConfigWorking | null;
  configReleases: CollabConfigRelease[];
  nodeActivations: CollabNodeActivation[];
  configRepository: CollabConfigRepository | null;
  /** Per-agent-kind harness applicability report for the current managed config + core settings. */
  harnessReports: Record<string, CollabHarnessAppliedItem[]>;
  pendingConfirmation: PendingExecMcpConfirmation | null;
  /** What agents made that no page put in a tab yet, by id. */
  openings: Record<string, CollabOpening>;
  /** The agents' recent tool calls, the oldest first. */
  activity: CollabActivity[];
  /** Views the user took over, by view id (those not given back). */
  takeovers: Record<string, CollabTakeover>;
  /** The browser views agents drove while this page listened, by view id:
   * the session of the last action done on it, and when this page heard of
   * it (its own clock, so a hub's skew cannot keep a pane's notice up). */
  drives: Record<string, CollabDrive>;
  /** Whether the hub makes a version of the managed config as its files
   * are saved (GET /config autoVersion); a page makes it otherwise. */
  configAutoVersion: boolean;
  /** Counts the hub's word that a version saved waits for an executable MCP
   * server's confirmation (config_working with confirm): a page that shows
   * the tab asks for it. */
  configConfirmAsked: number;
}

export const useCollab = create<CollabStoreState>(() => ({
  hubId: '',
  loading: false,
  error: '',
  workspaces: [],
  sessions: [],
  superseded: {},
  approvals: {},
  questions: {},
  notifications: [],
  messagesBySession: {},
  configWorking: null,
  configReleases: [],
  nodeActivations: [],
  configRepository: null,
  harnessReports: {},
  pendingConfirmation: null,
  openings: {},
  activity: [],
  takeovers: {},
  drives: {},
  configAutoVersion: false,
  configConfirmAsked: 0,
}));

/** The managed config's routes, below COLLAB_API. */
const CONFIG = '/config';

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  return answer<T>(await request(`${COLLAB_API}${path}`, init), failure);
}

export async function loadCollab(): Promise<void> {
  useCollab.setState({ loading: true, error: '' });
  try {
    const [snap, cfg] = await Promise.all([
      req<{
        hubId: string;
        workspaces: CollabWorkspace[];
        sessions: CollabSession[];
        approvals: CollabApproval[];
        questions: CollabQuestion[];
        configReleases: CollabConfigRelease[];
        nodeActivations: CollabNodeActivation[];
        openings?: CollabOpening[];
        activity?: CollabActivity[];
        takeovers?: CollabTakeover[];
        superseded?: Record<string, string>;
      }>(''),
      req<{
        releases: CollabConfigRelease[];
        activations: CollabNodeActivation[];
        working?: CollabConfigWorking | null;
        repository?: CollabConfigRepository | null;
        autoVersion?: boolean;
        harnessReports?: Record<string, CollabHarnessAppliedItem[]>;
      }>(CONFIG),
    ]);
    const approvals: Record<string, CollabApproval> = {};
    for (const a of snap.approvals) if (a.status === PENDING) approvals[a.id] = a;
    const questions: Record<string, CollabQuestion> = {};
    for (const q of snap.questions) if (q.status === PENDING) questions[q.id] = q;
    useCollab.setState({
      hubId: snap.hubId,
      loading: false,
      error: '',
      workspaces: snap.workspaces,
      sessions: snap.sessions,
      superseded: snap.superseded ?? {},
      approvals,
      questions,
      configWorking: cfg.working ?? null,
      configReleases: cfg.releases,
      nodeActivations: cfg.activations,
      configRepository: cfg.repository ?? null,
      harnessReports: cfg.harnessReports ?? {},
      configAutoVersion: cfg.autoVersion === true,
      openings: Object.fromEntries((snap.openings ?? []).map((o) => [o.id, o])),
      activity: (snap.activity ?? []).slice(-MAX_ACTIVITY),
      // What this page kept stays kept.
      takeovers: Object.fromEntries(
        (snap.takeovers ?? []).map((v) => [v.viewId, useCollab.getState().takeovers[v.viewId]?.kept ? { ...v, kept: true } : v]),
      ),
    });
    for (const o of snap.openings ?? []) openingSink(o);
  } catch (e) {
    useCollab.setState({ loading: false, error: collabErrorText(e) });
  }
}

export async function setWorkspaceToggles(
  nodeId: string,
  workspaceId: string,
  patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean },
): Promise<CollabWorkspace> {
  const res = await req<{
    workspace: CollabWorkspace;
    cancelledApprovals: string[];
    cancelledQuestions: string[];
  }>(`/workspaces/${encodeURIComponent(nodeId)}/${encodeURIComponent(workspaceId)}`, jsonInit('PUT', patch));
  useCollab.setState((s) => {
    const nextWs = [...s.workspaces.filter((w) => w.workspaceKey !== res.workspace.workspaceKey), res.workspace].sort((a, b) =>
      a.workspaceKey.localeCompare(b.workspaceKey),
    );
    const approvals = { ...s.approvals };
    for (const id of res.cancelledApprovals ?? []) delete approvals[id];
    const questions = { ...s.questions };
    for (const id of res.cancelledQuestions ?? []) delete questions[id];
    return { workspaces: nextWs, approvals, questions };
  });
  return res.workspace;
}

/** What ending a workspace's collaboration ended. */
export interface WorkspaceStopped {
  stoppedAgents: string[];
  closedTerminals: string[];
  failed?: Array<{ kind: 'agent' | 'terminal'; id: string; error: string }>;
}

const workspacePath = (nodeId: string, workspaceId: string) =>
  `/workspaces/${encodeURIComponent(nodeId)}/${encodeURIComponent(workspaceId)}`;

const putWorkspace = (ws: CollabWorkspace) =>
  useCollab.setState((s) => ({
    workspaces: [...s.workspaces.filter((w) => w.workspaceKey !== ws.workspaceKey), ws].sort((a, b) =>
      a.workspaceKey.localeCompare(b.workspaceKey),
    ),
  }));

/** Stops collaboration in a workspace: its switch off, the agents that
 * agents started there stopped, the terminals they ran closed. */
export async function stopWorkspace(nodeId: string, workspaceId: string): Promise<WorkspaceStopped> {
  const res = await req<WorkspaceStopped & { workspace: CollabWorkspace }>(`${workspacePath(nodeId, workspaceId)}/stop`, jsonInit('POST'));
  putWorkspace(res.workspace);
  return res;
}

/** Removes a workspace's collaboration: stopped, its agent sessions ended,
 * its switches forgotten. */
export async function removeWorkspace(nodeId: string, workspaceId: string): Promise<WorkspaceStopped> {
  const res = await req<WorkspaceStopped>(workspacePath(nodeId, workspaceId), { method: 'DELETE' });
  dropWorkspace(nodeId, workspaceId);
  return res;
}

function dropWorkspace(nodeId: string, workspaceId: string): void {
  useCollab.setState((s) => ({
    workspaces: s.workspaces.filter((w) => w.nodeId !== nodeId || w.workspaceId !== workspaceId),
    sessions: s.sessions.filter((x) => x.nodeId !== nodeId || x.workspaceId !== workspaceId),
  }));
}

export async function setSessionWake(sessionId: string, enabled: boolean): Promise<CollabSession> {
  const res = await req<{ session: CollabSession }>(`/sessions/${encodeURIComponent(sessionId)}/wake`, jsonInit('PUT', { enabled }));
  upsertSession(res.session);
  return res.session;
}

/** Takes back the user's stop of an agent: the messages for it go again,
 * the first resuming it (hubs of earlier releases answer not found). */
export async function resumeAgent(sessionId: string): Promise<CollabSession> {
  const res = await req<{ session: CollabSession }>(`/sessions/${encodeURIComponent(sessionId)}/resume`, jsonInit('POST'));
  upsertSession(res.session);
  return res.session;
}

export async function answerApproval(id: string, decision: Decision): Promise<void> {
  await req(`/approvals/${encodeURIComponent(id)}`, jsonInit('POST', { decision }));
  dropApproval(id);
}

export async function answerQuestion(id: string, input: { answer?: string; cancelled?: boolean }): Promise<void> {
  await req(`/questions/${encodeURIComponent(id)}`, jsonInit('POST', input));
  dropQuestion(id);
}

export async function loadMessages(sessionId: string): Promise<CollabMessages> {
  const res = await req<CollabMessages>(`/messages/${encodeURIComponent(sessionId)}`);
  const got = { received: res.received ?? [], sent: res.sent ?? [] };
  useCollab.setState((s) => ({ messagesBySession: { ...s.messagesBySession, [sessionId]: got } }));
  return got;
}

/** The user takes back a message still queued for its receiver. */
export async function withdrawMessage(id: string): Promise<CollabMessage> {
  const res = await req<{ message: CollabMessage }>(`/messages/${encodeURIComponent(id)}/withdraw`, jsonInit('POST'));
  putMessage(res.message);
  return res.message;
}

/** A message sent or moved on: in the lists of its receiver and its sender
 * the page read. */
function putMessage(msg: CollabMessage): void {
  useCollab.setState((s) => {
    const by = { ...s.messagesBySession };
    const to = by[msg.toSessionId];
    if (to) by[msg.toSessionId] = { ...to, received: upsertMessage(to.received, msg) };
    const from = by[msg.fromSessionId];
    if (from) by[msg.fromSessionId] = { ...from, sent: upsertMessage(from.sent, msg) };
    return { messagesBySession: by };
  });
}

/** m put in list (in its place, else first). */
function upsertMessage(list: readonly CollabMessage[], m: CollabMessage): CollabMessage[] {
  return list.some((x) => x.id === m.id) ? list.map((x) => (x.id === m.id ? m : x)) : [m, ...list];
}

/** What a save of the managed config's folders came to: a version, none
 * (nothing changed, or a file has a problem: the store's configWorking
 * says which), or a confirmation to give first. */
export type ConfigSaveStatus = 'published' | 'unchanged' | 'invalid' | 'confirmation_required';

/** Makes a version of the managed config's folders as they are on disk
 * (the user saved a file there). An executable MCP server added or changed
 * is confirmed first: the store's pendingConfirmation, then confirm. */
export async function saveManagedConfig(input: { confirm?: PendingExecMcpConfirmation; summary?: string } = {}): Promise<ConfigSaveStatus> {
  try {
    const res = await req<{ status: 'published' | 'unchanged' | 'invalid'; release?: CollabConfigRelease; working: CollabConfigWorking }>(
      `${CONFIG}/save`,
      jsonInit('POST', {
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.confirm ? { confirmExecutableMcp: true, confirmationToken: input.confirm.confirmationToken } : {}),
      }),
    );
    const rel = res.release;
    useCollab.setState((s) => ({
      pendingConfirmation: null,
      configWorking: res.working,
      configReleases: rel ? [rel, ...s.configReleases.filter((r) => r.version !== rel.version)] : s.configReleases,
    }));
    return res.status;
  } catch (e) {
    if (e instanceof CollabError && e.code === CONFIRMATION_REQUIRED) {
      useCollab.setState({
        pendingConfirmation: {
          confirmationToken: String(e.data.confirmationToken ?? ''),
          bundleDigest: String(e.data.bundleDigest ?? ''),
          executableMcp: Array.isArray(e.data.executableMcp) ? (e.data.executableMcp as ExecutableMcpEntry[]) : [],
        },
      });
      return 'confirmation_required';
    }
    throw e;
  }
}

/** Reads the managed config's folders on disk again. */
export async function loadConfigWorking(): Promise<void> {
  const cfg = await req<{
    working?: CollabConfigWorking | null;
    harnessReports?: Record<string, CollabHarnessAppliedItem[]>;
  }>(CONFIG);
  useCollab.setState({
    configWorking: cfg.working ?? null,
    ...(cfg.harnessReports ? { harnessReports: cfg.harnessReports } : {}),
  });
}

/** Makes an empty file of the managed config for the editor; its absolute
 * path on the hub's machine. */
export async function createConfigFile(path: string): Promise<string> {
  const res = await req<{ file: string; working: CollabConfigWorking }>(`${CONFIG}/file`, jsonInit('POST', { path }));
  useCollab.setState({ configWorking: res.working });
  return res.file;
}

/** Makes the folders a version is made of, for a page about to show them. */
export async function ensureConfigFolders(): Promise<void> {
  await req(`${CONFIG}/folders`, jsonInit('POST'));
}

export async function activateManagedConfig(nodeIds: string[], version?: string): Promise<CollabNodeActivation[]> {
  const res = await req<{ activations: CollabNodeActivation[] }>(`${CONFIG}/activate`, jsonInit('POST', { nodeIds, version }));
  useCollab.setState((s) => {
    const map = new Map(s.nodeActivations.map((a) => [a.nodeId, a]));
    for (const a of res.activations) map.set(a.nodeId, a);
    return { nodeActivations: [...map.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)) };
  });
  return res.activations;
}

/** Takes a version off the list of versions (an administrator's; not the
 * newest, nor one a machine runs or keeps): its commit stays in the
 * repository. */
export async function removeConfigRelease(version: string): Promise<boolean> {
  const res = await req<{ removed: boolean }>(`${CONFIG}/releases/${encodeURIComponent(version)}`, { method: 'DELETE' });
  useCollab.setState((s) => ({ configReleases: s.configReleases.filter((r) => r.version !== version) }));
  return res.removed;
}

/** Stops nodes injecting their active managed config version (each keeps
 * the versions it retains). */
export async function deactivateManagedConfig(nodeIds: string[]): Promise<CollabNodeActivation[]> {
  const res = await req<{ activations: CollabNodeActivation[] }>(`${CONFIG}/deactivate`, jsonInit('POST', { nodeIds }));
  useCollab.setState((s) => {
    const map = new Map(s.nodeActivations.map((a) => [a.nodeId, a]));
    for (const a of res.activations) map.set(a.nodeId, a);
    return { nodeActivations: [...map.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)) };
  });
  return res.activations;
}

function dropTakeover(viewId: string): void {
  useCollab.setState((s) => {
    if (!s.takeovers[viewId]) return s;
    const takeovers = { ...s.takeovers };
    delete takeovers[viewId];
    return { takeovers };
  });
}

/** Gives a view the user took over back to the agents. */
export async function giveBackView(viewId: string): Promise<void> {
  await req(`/browser/${encodeURIComponent(viewId)}/reauthorize`, jsonInit('POST'));
  dropTakeover(viewId);
}

/** Takes a view over from the agents driving it, from its pane: its
 * operation stops and agents act on it no more until it is given back. The
 * pane says so, so the notification card of a takeover is not shown (kept). */
export async function takeOverView(viewId: string): Promise<void> {
  await req(`/browser/${encodeURIComponent(viewId)}/takeover`, jsonInit('POST'));
  useCollab.setState((s) => ({
    takeovers: { ...s.takeovers, [viewId]: { ...(s.takeovers[viewId] ?? { viewId, at: Date.now(), reason: 'explicit' }), kept: true } },
  }));
}

/** Keeps the view taken over: its card goes, and the panel still offers to
 * give it back. */
export function keepView(viewId: string): void {
  useCollab.setState((s) =>
    s.takeovers[viewId] ? { takeovers: { ...s.takeovers, [viewId]: { ...s.takeovers[viewId], kept: true } } } : s,
  );
}

export function dismissNotification(id: string): void {
  useCollab.setState((s) => ({ notifications: s.notifications.filter((n) => n.id !== id) }));
}

/** Dismisses every notification; those it dismissed, to put back. */
export function dismissAllNotifications(): CollabNotification[] {
  const gone = useCollab.getState().notifications;
  useCollab.setState({ notifications: [] });
  return gone;
}

/** Puts notifications back (an Undo), after any that came meanwhile. */
export function restoreNotifications(list: readonly CollabNotification[]): void {
  useCollab.setState((s) => ({
    notifications: [...s.notifications, ...list.filter((n) => !s.notifications.some((x) => x.id === n.id))].slice(0, 12),
  }));
}

export function clearPendingConfirmation(): void {
  useCollab.setState({ pendingConfirmation: null });
}

function dropApproval(id: string): void {
  useCollab.setState((s) => {
    if (!(id in s.approvals)) return s;
    const approvals = { ...s.approvals };
    delete approvals[id];
    return { approvals };
  });
}

function dropQuestion(id: string): void {
  useCollab.setState((s) => {
    if (!(id in s.questions)) return s;
    const questions = { ...s.questions };
    delete questions[id];
    return { questions };
  });
}

/** A session as the hub sent it, keeping what the page knew of its live
 * state where the hub sent the bare session (an update). */
function upsertSession(session: CollabSession): void {
  useCollab.setState((s) => {
    const prev = s.sessions.find((x) => x.sessionId === session.sessionId);
    const next = prev ? { ...prev, ...session } : session;
    return { sessions: [next, ...s.sessions.filter((x) => x.sessionId !== session.sessionId)] };
  });
}

/** Where an opening goes once known (openings.ts places it); set by the
 * plugin, so that this module needs no layout. */
let openingSink: (o: CollabOpening) => void = () => {};
export function onOpening(fn: (o: CollabOpening) => void): void {
  openingSink = fn;
}

/** This page put opening id in its layout: every page drops it. */
export async function openingDone(id: string): Promise<void> {
  await req(`/openings/${encodeURIComponent(id)}/done`, jsonInit('POST'));
  dropOpening(id);
}

function dropOpening(id: string): void {
  useCollab.setState((s) => {
    if (!s.openings[id]) return s;
    const openings = { ...s.openings };
    delete openings[id];
    return { openings };
  });
}

/** Lets a chat made before its workspace's Collaboration MCP was on
 * collaborate: its agent, if it runs, starts again with the collaboration
 * server (restarted); else it gets it at its next start. */
export async function enableChatCollab(machine: string, chat: string, workspace: string): Promise<{ restarted: boolean }> {
  const r = await request(`/api/m/${encodeURIComponent(machine)}/p/chat/collab`, jsonInit('POST', { chat, workspace }));
  const res = await answer<{ restarted?: boolean }>(r, failure);
  return { restarted: res.restarted === true };
}

/** Stops an agent: its chat's agent process ends, the chat stays, closed. */
export async function stopAgent(machine: string, chat: string): Promise<void> {
  const r = await request(`/api/m/${encodeURIComponent(machine)}/p/chat/close?chat=${encodeURIComponent(chat)}`, jsonInit('POST'));
  await answer(r, failure);
}

/** Deletes an agent: its chat and log are forgotten and its session ends. */
export async function deleteAgent(machine: string, chat: string): Promise<void> {
  const r = await request(`/api/m/${encodeURIComponent(machine)}/p/chat/chat?chat=${encodeURIComponent(chat)}`, { method: 'DELETE' });
  await answer(r, failure);
}

/** Ends an agent session whose chat is no more, or another client's. */
export async function endSession(sessionId: string): Promise<void> {
  await req(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  useCollab.setState((s) => ({ sessions: s.sessions.filter((x) => x.sessionId !== sessionId) }));
}

/** Handles live `/ws` `{t: "plugin", plugin: "collab", m, data}` pushes from the hub. */
export function collabMessage(_m: string, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as Record<string, unknown>;
  switch (data.kind) {
    case 'workspace': {
      const ws = data.workspace as CollabWorkspace | undefined;
      const cancelledApprovals = Array.isArray(data.cancelledApprovals) ? (data.cancelledApprovals as string[]) : [];
      const cancelledQuestions = Array.isArray(data.cancelledQuestions) ? (data.cancelledQuestions as string[]) : [];
      useCollab.setState((s) => {
        const workspaces = ws
          ? [...s.workspaces.filter((w) => w.workspaceKey !== ws.workspaceKey), ws].sort((a, b) =>
              a.workspaceKey.localeCompare(b.workspaceKey),
            )
          : s.workspaces;
        const approvals = { ...s.approvals };
        for (const id of cancelledApprovals) delete approvals[id];
        const questions = { ...s.questions };
        for (const id of cancelledQuestions) delete questions[id];
        return { workspaces, approvals, questions };
      });
      break;
    }
    case 'approval_created': {
      const a = data.approval as CollabApproval | undefined;
      if (a && a.status === PENDING) {
        useCollab.setState((s) => ({ approvals: { ...s.approvals, [a.id]: a } }));
      }
      break;
    }
    case 'approval_resolved': {
      const a = data.approval as CollabApproval | undefined;
      if (a) dropApproval(a.id);
      break;
    }
    case 'approvals_cancelled': {
      const ids = Array.isArray(data.ids) ? (data.ids as string[]) : [];
      useCollab.setState((s) => {
        const approvals = { ...s.approvals };
        for (const id of ids) delete approvals[id];
        return { approvals };
      });
      break;
    }
    case 'question_created': {
      const q = data.question as CollabQuestion | undefined;
      if (q && q.status === PENDING) {
        useCollab.setState((s) => ({ questions: { ...s.questions, [q.id]: q } }));
      }
      break;
    }
    case 'question_resolved': {
      const q = data.question as CollabQuestion | undefined;
      if (q) dropQuestion(q.id);
      break;
    }
    case 'questions_cancelled': {
      const ids = Array.isArray(data.ids) ? (data.ids as string[]) : [];
      useCollab.setState((s) => {
        const questions = { ...s.questions };
        for (const id of ids) delete questions[id];
        return { questions };
      });
      break;
    }
    case 'notify': {
      const n = data.notification as CollabNotification | undefined;
      if (n) {
        useCollab.setState((s) => ({
          notifications: [n, ...s.notifications.filter((x) => x.id !== n.id)].slice(0, 12),
        }));
      }
      break;
    }
    case 'message': {
      const msg = data.message as CollabMessage | undefined;
      if (msg) putMessage(msg);
      break;
    }
    case 'session_updated': {
      const session = data.session as CollabSession | undefined;
      if (session) upsertSession(session);
      break;
    }
    case 'session_superseded': {
      const fromSessionId = typeof data.fromSessionId === 'string' ? data.fromSessionId : '';
      const toSessionId = typeof data.toSessionId === 'string' ? data.toSessionId : '';
      if (fromSessionId && toSessionId) {
        useCollab.setState((s) => ({
          superseded: { ...s.superseded, [fromSessionId]: toSessionId },
          sessions: s.sessions.filter((x) => x.sessionId !== fromSessionId),
        }));
      }
      break;
    }
    case 'opening': {
      const o = data.opening as CollabOpening | undefined;
      if (o && typeof o.id === 'string') {
        useCollab.setState((s) => ({ openings: { ...s.openings, [o.id]: o } }));
        openingSink(o);
      }
      break;
    }
    case 'opening_done': {
      if (typeof data.id === 'string') dropOpening(data.id);
      break;
    }
    case 'agent_state': {
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
      if (!sessionId) break;
      useCollab.setState((s) => ({
        sessions: s.sessions.map((x) =>
          x.sessionId === sessionId
            ? {
                ...x,
                state: typeof data.state === 'string' ? data.state : x.state,
                running: data.running === true,
                nickname: typeof data.nickname === 'string' ? data.nickname : undefined,
                mcp: data.mcp && typeof data.mcp === 'object' ? (data.mcp as CollabMcpLink) : x.mcp,
              }
            : x,
        ),
      }));
      break;
    }
    case 'activity': {
      const e = data.entry as CollabActivity | undefined;
      if (e && typeof e.id === 'string') {
        const drove = e.tool === 'browser_act' && e.ok && typeof e.view === 'string' && e.view ? e.view : undefined;
        useCollab.setState((s) => ({
          activity: [...s.activity, e].slice(-MAX_ACTIVITY),
          ...(drove ? { drives: { ...s.drives, [drove]: { sessionId: e.sessionId, at: Date.now() } } } : {}),
        }));
      }
      break;
    }
    case 'browser_takeover': {
      const viewId = typeof data.viewId === 'string' ? data.viewId : '';
      if (!viewId) break;
      if (data.takenOver !== true) dropTakeover(viewId);
      else {
        const v: CollabTakeover = { viewId, at: typeof data.at === 'number' ? data.at : Date.now() };
        if (typeof data.reason === 'string') v.reason = data.reason;
        // A takeover kept here (taken from the pane) stays kept.
        useCollab.setState((s) => ({ takeovers: { ...s.takeovers, [viewId]: s.takeovers[viewId]?.kept ? { ...v, kept: true } : v } }));
      }
      break;
    }
    case 'browser_view_closed': {
      if (typeof data.viewId === 'string') {
        const viewId = data.viewId;
        dropTakeover(viewId);
        useCollab.setState((s) => {
          if (!s.drives[viewId]) return s;
          const drives = { ...s.drives };
          delete drives[viewId];
          return { drives };
        });
      }
      break;
    }
    case 'session_ended': {
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
      if (sessionId) {
        useCollab.setState((s) => ({ sessions: s.sessions.filter((x) => x.sessionId !== sessionId) }));
      }
      break;
    }
    case 'workspace_removed': {
      if (typeof data.nodeId === 'string' && typeof data.workspaceId === 'string') dropWorkspace(data.nodeId, data.workspaceId);
      break;
    }
    case 'config_working': {
      const working = data.working as CollabConfigWorking | undefined;
      if (working && Array.isArray(working.files)) useCollab.setState({ configWorking: working });
      // The hub's own version of a save waits for a confirmation.
      if (data.confirm === true) useCollab.setState((s) => ({ configConfirmAsked: s.configConfirmAsked + 1 }));
      break;
    }
    case 'config_published': {
      const rel = data.release as CollabConfigRelease | undefined;
      if (rel) {
        useCollab.setState((s) => ({
          configReleases: [rel, ...s.configReleases.filter((r) => r.version !== rel.version)],
        }));
      }
      break;
    }
    case 'config_release_removed': {
      const version = data.version;
      if (typeof version === 'string')
        useCollab.setState((s) => ({ configReleases: s.configReleases.filter((r) => r.version !== version) }));
      break;
    }
    case 'config_activated': {
      const act = data.activation as CollabNodeActivation | undefined;
      if (act) {
        useCollab.setState((s) => ({
          nodeActivations: [...s.nodeActivations.filter((a) => a.nodeId !== act.nodeId), act].sort((a, b) =>
            a.nodeId.localeCompare(b.nodeId),
          ),
        }));
      }
      break;
    }
  }
}

onReconnect(() => {
  const st = useCollab.getState();
  if (!st.hubId && !st.workspaces.length && !st.sessions.length) return;
  void loadCollab();
  for (const sid of Object.keys(st.messagesBySession)) {
    void loadMessages(sid).catch(() => {});
  }
});
