// @state collaboration-snapshot | Window and collaboration activation | reconnect or supersession | reload the authorized snapshot | drop transient state on deactivation | Hub collaboration sessions
// @state-input plugin-activation | Retiring the plugin cancels snapshot and thread reads
// Hub API client and Zustand store for Agent Collaboration (/api/p/collab).
// A failure is a CollabError, said with collabErrorText: the text of its
// code (collab.error.<code>, else the common error.<code>), not the hub's
// message (lib/api.ts); the external text it carries (detail) follows it.
import { create } from 'zustand';
import { answer, ApiError, failureCode, jsonInit, makeErrorText, request, type AnswerBody } from '@host/http';
import { readOwner, reconcileSnapshot } from '@host/listReader';
import { onReconnect } from '@host/reconnect';
import {
  beginSave,
  clearReview,
  finishSave,
  ownsSave,
  queueSave,
  refreshPublication,
  repositoryKey,
  type ConfigSave,
  type Publication,
} from './configPublication';
import { COLLAB_API, COLLAB_ERRORS, CONFIRMATION_REQUIRED, PENDING, type Decision } from './constants';

import type { HarnessAppliedItem } from '@workspace/hub-contract/chat';
import {
  MAX_ACTIVITY,
  type ActivityEntry as CollabActivity,
  type AgentDetails,
  type AgentSession,
  type BrowserTakeover,
  type CollabApproval,
  type CollabMessages,
  type CollabNotification,
  type CollabOpening,
  type CollabQuestion,
  type CollabSnapshot,
  type ConfigRepository as CollabConfigRepository,
  type ConfigSaveReply,
  type ExecutableMcpEntry,
  type ManagedConfigRelease as CollabConfigRelease,
  type ManagedConfigSnapshot,
  type McpLink as CollabMcpLink,
  type MessageSummary as CollabMessage,
  type NodeConfigActivation as CollabNodeActivation,
  type PendingExecMcpConfirmation,
  type WorkingTree as CollabConfigWorking,
  type WorkspaceChange,
  type WorkspacePatch,
  type WorkspaceRemoved,
  type WorkspaceState as CollabWorkspace,
  type WorkspaceStopped,
} from '../shared/contract.ts';

export type {
  CollabActivity,
  CollabApproval,
  CollabConfigRelease,
  CollabConfigWorking,
  CollabMcpLink,
  CollabMessage,
  CollabNodeActivation,
  CollabNotification,
  CollabOpening,
  CollabQuestion,
  CollabWorkspace,
};
export type { ConfigProblem as CollabConfigProblem } from '../shared/contract.ts';

/** Wake and resume reply with a bare session. Live details arrive separately. */
export type CollabSession = AgentSession & Partial<AgentDetails>;
type HarnessReports = Record<string, readonly HarnessAppliedItem[]>;

export interface CollabTakeover extends BrowserTakeover {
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
  messagesBySession: Record<string, CollabMessages & { scope?: string; error?: string }>;
  /** The managed config's folders on disk; null before they are read. */
  configWorking: CollabConfigWorking | null;
  configReleases: CollabConfigRelease[];
  nodeActivations: CollabNodeActivation[];
  configRepository: CollabConfigRepository | null;
  /** Per-agent-kind harness applicability report for the current managed config + core settings. */
  harnessReports: HarnessReports;
  configPublication: Publication;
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
  configPublication: { kind: 'idle' },
  openings: {},
  activity: [],
  takeovers: {},
  drives: {},
  configAutoVersion: false,
}));

/** The managed config's routes, below COLLAB_API. */
const CONFIG = '/config';

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  return answer<T>(await request(`${COLLAB_API}${path}`, init), failure);
}

// The Hub snapshot and managed config arrive separately. While either is
// pending, remember which cards were added or retired (including ones not
// loaded yet), and the latest live details for each agent.
interface AgentUpdate {
  nodeId: string;
  scope?: string;
  details: Partial<AgentDetails>;
}

function snapshotChanges() {
  return {
    approvals: new Set<string>(),
    questions: new Set<string>(),
    takeovers: new Set<string>(),
    agents: new Map<string, AgentUpdate>(),
  };
}
type SnapshotChanges = ReturnType<typeof snapshotChanges>;

function pending<T extends { id: string; status: string }>(rows: T[]): [string, T][] {
  return rows.filter((r) => r.status === PENDING).map((r) => [r.id, r]);
}

const snapshots = readOwner(
  async (context: { changes?: SnapshotChanges }, signal) => {
    const through = useCollab.getState().activity.at(-1);
    context.changes = snapshotChanges();
    useCollab.setState({ loading: true, error: '' });
    const [snap, cfg] = await Promise.all([
      req<CollabSnapshot>('', { signal }),
      req<ManagedConfigSnapshot & { harnessReports: HarnessReports }>(CONFIG, { signal }),
    ]);
    return { snap, cfg, through };
  },
  ({ snap, cfg, through }, context) => {
    const live = useCollab.getState();
    const sameHub = !live.hubId || live.hubId === snap.hubId;
    const sameRepository = repositoryKey(live.hubId, live.configRepository) === repositoryKey(snap.hubId, cfg.repository);
    const changes = sameHub && context.changes ? context.changes : snapshotChanges();
    // Activity is already bounded. Add only the tail received during this
    // read, in receipt order, without duplicating events in both streams.
    const activity = new Map((snap.activity ?? []).map((e) => [e.id, e]));
    if (sameHub) {
      const start = through ? live.activity.indexOf(through) + 1 : 0;
      for (const entry of live.activity.slice(start)) activity.set(entry.id, entry);
    }
    const takeovers = (snap.takeovers ?? []).map<[string, CollabTakeover]>((v) => [
      v.viewId,
      sameHub && live.takeovers[v.viewId]?.kept ? { ...v, kept: true } : v,
    ]);
    useCollab.setState({
      hubId: snap.hubId,
      loading: false,
      error: '',
      workspaces: snap.workspaces,
      sessions: snap.sessions.map((s) => {
        const patch = changes.agents.get(s.sessionId);
        if (!patch || (patch.nodeId && patch.nodeId !== s.nodeId) || (patch.scope && patch.scope !== messageScope(s))) return s;
        return { ...s, ...patch.details };
      }),
      superseded: snap.superseded ?? {},
      approvals: reconcileSnapshot(pending(snap.approvals), live.approvals, changes.approvals),
      questions: reconcileSnapshot(pending(snap.questions), live.questions, changes.questions),
      configPublication: refreshPublication(live.configPublication, sameRepository && !!cfg.working),
      configWorking: cfg.working ?? null,
      configReleases: cfg.releases,
      nodeActivations: cfg.activations,
      configRepository: cfg.repository ?? null,
      harnessReports: cfg.harnessReports ?? {},
      configAutoVersion: cfg.autoVersion === true,
      openings: Object.fromEntries((snap.openings ?? []).map((o) => [o.id, o])),
      activity: [...activity.values()].slice(-MAX_ACTIVITY),
      takeovers: reconcileSnapshot(takeovers, live.takeovers, changes.takeovers),
    });
  },
  (e) => useCollab.setState({ loading: false, error: collabErrorText(e) }),
);

export async function loadCollab(): Promise<void> {
  await snapshots.load('hub', {}, 'join').catch(() => {});
}

// A snapshot already in flight can predate a workspace, session or config change.
function invalidateSnapshot(reload = false) {
  if (reload || snapshots.current('hub')) void snapshots.load('hub', {}, 'refresh').catch(() => {});
}

function duringSnapshot(mark: (changes: SnapshotChanges) => void) {
  const context = snapshots.current('hub');
  if (!context?.changes) return;
  const changes = context.changes;
  mark(changes);
  // A stalled transport must not retain an unbounded number of IDs.
  // Beyond one activity window, coalesce a single trailing read instead.
  if (changes.approvals.size + changes.questions.size + changes.takeovers.size + changes.agents.size > MAX_ACTIVITY) {
    context.changes = undefined;
    invalidateSnapshot();
  }
}

/** A completed write still belongs to the activation and Hub that sent it. */
function captureHub() {
  const active = snapshots.capture();
  const { hubId } = useCollab.getState();
  return () => active() && hubId === useCollab.getState().hubId;
}

// The Hub may already have pushed this result and a later edit. Prefer
// the current row on a tie, including removal while the request waited.
function superseded<T extends { updatedAt: number }>(previous: T | undefined, current: T | undefined, reply: T) {
  return previous !== current && (!current || current.updatedAt >= reply.updatedAt);
}

export async function setWorkspaceToggles(nodeId: string, workspaceId: string, patch: WorkspacePatch): Promise<CollabWorkspace> {
  const current = captureHub();
  const previous = workspaceAt(nodeId, workspaceId);
  const res = await req<WorkspaceChange>(workspacePath(nodeId, workspaceId), jsonInit('PUT', patch));
  if (current()) putWorkspace(res.workspace, res.cancelledApprovals, res.cancelledQuestions, { previous });
  return res.workspace;
}

const workspacePath = (nodeId: string, workspaceId: string) =>
  `/workspaces/${encodeURIComponent(nodeId)}/${encodeURIComponent(workspaceId)}`;

function workspaceAt(nodeId: string, workspaceId: string) {
  return useCollab.getState().workspaces.find((w) => w.nodeId === nodeId && w.workspaceId === workspaceId);
}

// The Hub can push the change and a subsequent edit before the HTTP reply.
// Retire only the prompts the Hub named, even when its workspace row is old.
function putWorkspace(
  ws?: CollabWorkspace,
  cancelledApprovals: string[] = [],
  cancelledQuestions: string[] = [],
  source?: { previous?: CollabWorkspace },
) {
  invalidateSnapshot();
  useCollab.setState((s) => {
    const current = ws && workspaceAt(ws.nodeId, ws.workspaceId);
    const workspaces =
      ws && (!source || !superseded(source.previous, current, ws))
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
}

/** Stops collaboration in a workspace: its switch off, the agents that
 * agents started there stopped, the terminals they ran closed. */
export async function stopWorkspace(nodeId: string, workspaceId: string): Promise<WorkspaceStopped> {
  const current = captureHub();
  const previous = workspaceAt(nodeId, workspaceId);
  const res = await req<WorkspaceStopped>(`${workspacePath(nodeId, workspaceId)}/stop`, jsonInit('POST'));
  if (current()) putWorkspace(res.workspace, [], [], { previous });
  return res;
}

/** Removes a workspace's collaboration: stopped, its agent sessions ended,
 * its switches forgotten. */
export async function removeWorkspace(nodeId: string, workspaceId: string): Promise<WorkspaceRemoved> {
  const current = captureHub();
  const workspace = workspaceAt(nodeId, workspaceId);
  const sessions = useCollab.getState().sessions.filter((s) => s.nodeId === nodeId && s.workspaceId === workspaceId);
  const res = await req<WorkspaceRemoved>(workspacePath(nodeId, workspaceId), { method: 'DELETE' });
  if (current()) {
    const ended = new Set(res.endedSessions);
    dropWorkspace(nodeId, workspaceId, { workspace, sessions: new Set(sessions.filter((s) => ended.has(s.sessionId))) });
  }
  return res;
}

/** A removal event names the whole workspace. Its later HTTP reply may only
 * retire the original row and the confirmed sessions that still match. */
function dropWorkspace(nodeId: string, workspaceId: string, source?: { workspace?: CollabWorkspace; sessions: Set<CollabSession> }): void {
  invalidateSnapshot();
  useCollab.setState((s) => ({
    workspaces: s.workspaces.filter((w) => (source ? w !== source.workspace : w.nodeId !== nodeId || w.workspaceId !== workspaceId)),
    sessions: s.sessions.filter((x) => (source ? !source.sessions.has(x) : x.nodeId !== nodeId || x.workspaceId !== workspaceId)),
  }));
}

export async function setSessionWake(sessionId: string, enabled: boolean): Promise<CollabSession> {
  const current = captureHub();
  const previous = sessionAt(sessionId);
  const { session } = await req<{ session: AgentSession }>(`/sessions/${encodeURIComponent(sessionId)}/wake`, jsonInit('PUT', { enabled }));
  const row = sessionAt(sessionId);
  const scope = messageScope(session);
  if (!current() || !previous || !row || messageScope(previous) !== scope || messageScope(row) !== scope) return session;
  // An agent_state push can change the title or link without touching wake.
  const changed = row.wakeEnabled !== previous.wakeEnabled || row.updatedAt !== previous.updatedAt;
  if (!changed || !superseded(previous, row, session)) {
    invalidateSnapshot();
    useCollab.setState((s) => ({
      sessions: s.sessions.map((x) => (x === row ? { ...x, wakeEnabled: session.wakeEnabled, updatedAt: session.updatedAt } : x)),
    }));
  }
  return session;
}

/** Takes back the user's stop of an agent: the messages for it go again,
 * the first resuming it (hubs of earlier releases answer not found). */
export async function resumeAgent(sessionId: string): Promise<CollabSession> {
  // The acknowledgement contains no live state. Only the agent's next
  // event can say it resumed.
  const res = await req<{ session: AgentSession }>(`/sessions/${encodeURIComponent(sessionId)}/resume`, jsonInit('POST'));
  return res.session;
}

export async function answerApproval(id: string, decision: Decision): Promise<void> {
  await req(`/approvals/${encodeURIComponent(id)}`, jsonInit('POST', { decision }));
  dropCards('approvals', [id]);
}

export async function answerQuestion(id: string, input: { answer?: string; cancelled?: boolean }): Promise<void> {
  await req(`/questions/${encodeURIComponent(id)}`, jsonInit('POST', input));
  dropCards('questions', [id]);
}

// A machine may reuse a session ID. A nickname, running status or wake
// setting may change without creating a new conversation.
export function messageScope(session?: CollabSession) {
  return (
    session && JSON.stringify([session.hubId, session.nodeId, session.workspaceId, session.sessionId, session.ownerUser, session.createdAt])
  );
}

type MessageRead = { sessionId: string; scope?: string };
const sessionAt = (id: string) => useCollab.getState().sessions.find((s) => s.sessionId === id);
const scopeOf = (sessionId: string) => messageScope(sessionAt(sessionId));

function publishThread({ sessionId, scope }: MessageRead, result: CollabMessages | { error: string }) {
  if (scopeOf(sessionId) !== scope) return;
  useCollab.setState((s) => {
    const previous = s.messagesBySession[sessionId];
    const latest = previous?.scope === scope ? previous : undefined;
    const thread = 'error' in result ? { ...(latest ?? { received: [], sent: [] }), scope, error: result.error } : { ...result, scope };
    return { messagesBySession: { ...s.messagesBySession, [sessionId]: thread } };
  });
}

const threads = readOwner(
  async ({ sessionId }: MessageRead, signal) => {
    const res = await req<CollabMessages>(`/messages/${encodeURIComponent(sessionId)}`, { signal });
    return { received: res.received ?? [], sent: res.sent ?? [] };
  },
  (got, target) => publishThread(target, got),
  (error, target) => publishThread(target, { error: collabErrorText(error) }),
);

export async function loadMessages(sessionId: string, mode: 'join' | 'replace' = 'join'): Promise<void> {
  const scope = scopeOf(sessionId);
  const previous = threads.current(sessionId);
  if (previous && previous.scope !== scope) mode = 'replace';
  await threads.load(sessionId, { sessionId, scope }, mode).catch(() => {});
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
  // A live delivery or a withdrawal can overtake the read. Ask once more
  // before publishing a snapshot that might still show the queued message.
  for (const id of new Set([msg.fromSessionId, msg.toSessionId])) {
    const target = threads.current(id);
    if (target) void threads.load(id, target, 'refresh').catch(() => {});
  }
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
export type ConfigSaveStatus = ConfigSaveReply['status'] | 'confirmation_required';

const published = (list: CollabConfigRelease[], release: CollabConfigRelease) => [
  release,
  ...list.filter((r) => r.version !== release.version),
];

export function queueConfigSave(reason: 'opened' | 'changed') {
  useCollab.setState((s) => ({ configPublication: queueSave(s.configPublication, reason) }));
}

export function clearPendingConfirmation(review: PendingExecMcpConfirmation) {
  const state = useCollab.getState().configPublication;
  if (state.kind === 'review' && state.review === review) useCollab.setState({ configPublication: clearReview(state) });
}

export async function saveManagedConfig(input: ConfigSave = { kind: 'manual' }): Promise<ConfigSaveStatus | undefined> {
  const { configWorking, configReleases, configPublication } = useCollab.getState();
  const attempt = beginSave(configPublication, input);
  if (!attempt) return;
  useCollab.setState({ configPublication: attempt });
  const { request } = attempt;
  const current = () => ownsSave(useCollab.getState().configPublication, request);
  // A failed transport may be retried from the same dialog while the
  // working tree and release are still current.
  let review = request.kind === 'confirm' ? request.review : undefined;
  try {
    const res = await req<ConfigSaveReply>(
      `${CONFIG}/save`,
      jsonInit('POST', {
        ...(request.kind === 'manual' && request.summary ? { summary: request.summary } : {}),
        ...(request.kind === 'confirm' ? { confirmExecutableMcp: true, confirmationToken: request.review.confirmationToken } : {}),
      }),
    );
    if (!current()) return;
    review = undefined;
    const s = useCollab.getState();
    const rel = res.status === 'published' ? res.release : undefined;
    // An interleaved publication may have changed the release order.
    // Reconcile an unseen version from the Hub instead of making it newest.
    const changed = configReleases[0] !== s.configReleases[0];
    const sameHead = !changed || (!!rel && rel.version === s.configReleases[0]?.version);
    invalidateSnapshot(!!rel && changed && !s.configReleases.some((r) => r.version === rel.version));
    useCollab.setState({
      ...(sameHead && configWorking === s.configWorking ? { configWorking: res.working } : {}),
      ...(rel && !changed ? { configReleases: published(s.configReleases, rel) } : {}),
    });
    return res.status;
  } catch (e) {
    if (!current()) return;
    if (!(e instanceof CollabError && e.code === CONFIRMATION_REQUIRED)) throw e;
    review = {
      confirmationToken: String(e.data.confirmationToken ?? ''),
      bundleDigest: String(e.data.bundleDigest ?? ''),
      executableMcp: Array.isArray(e.data.executableMcp) ? (e.data.executableMcp as ExecutableMcpEntry[]) : [],
    };
    return 'confirmation_required';
  } finally {
    const s = useCollab.getState();
    if (s.configWorking !== configWorking || s.configReleases[0] !== configReleases[0]) review = undefined;
    useCollab.setState({ configPublication: finishSave(s.configPublication, request, review) });
  }
}

/** Makes an empty file of the managed config for the editor; its absolute
 * path on the hub's machine. */
export async function createConfigFile(path: string): Promise<string> {
  const current = captureHub();
  const { configWorking, configReleases } = useCollab.getState();
  const res = await req<{ file: string; working: CollabConfigWorking }>(`${CONFIG}/file`, jsonInit('POST', { path }));
  const state = useCollab.getState();
  if (current() && configWorking === state.configWorking && configReleases[0] === state.configReleases[0]) {
    invalidateSnapshot();
    useCollab.setState({ configWorking: res.working, configPublication: clearReview(state.configPublication) });
  }
  return res.file;
}

/** Makes the folders a version is made of, for a page about to show them. */
export async function ensureConfigFolders(): Promise<void> {
  await req(`${CONFIG}/folders`, jsonInit('POST'));
}

function putActivations(rows: CollabNodeActivation[], previous?: Map<string, CollabNodeActivation>) {
  invalidateSnapshot();
  useCollab.setState((s) => {
    const map = new Map(s.nodeActivations.map((a) => [a.nodeId, a]));
    for (const row of rows) {
      if (previous && superseded(previous.get(row.nodeId), map.get(row.nodeId), row)) continue;
      map.set(row.nodeId, row);
    }
    return { nodeActivations: [...map.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)) };
  });
}

async function changeActivations(action: 'activate' | 'deactivate', nodeIds: string[], version?: string) {
  const current = captureHub();
  const previous = new Map(useCollab.getState().nodeActivations.map((a) => [a.nodeId, a]));
  const { activations } = await req<{ activations: CollabNodeActivation[] }>(`${CONFIG}/${action}`, jsonInit('POST', { nodeIds, version }));
  if (current()) putActivations(activations, previous);
  return activations;
}

export function activateManagedConfig(nodeIds: string[], version?: string) {
  return changeActivations('activate', nodeIds, version);
}

/** Removing an unused release preserves its Git commit. */
export async function removeConfigRelease(version: string): Promise<boolean> {
  const current = captureHub();
  const previous = useCollab.getState().configReleases.find((r) => r.version === version);
  const res = await req<{ removed: boolean }>(`${CONFIG}/releases/${encodeURIComponent(version)}`, { method: 'DELETE' });
  if (current() && previous) {
    invalidateSnapshot();
    useCollab.setState((s) => ({ configReleases: s.configReleases.filter((r) => r !== previous) }));
  }
  return res.removed;
}

/** Stops nodes injecting their active managed config version (each keeps
 * the versions it retains). */
export function deactivateManagedConfig(nodeIds: string[]) {
  return changeActivations('deactivate', nodeIds);
}

function dropCards(kind: 'approvals' | 'questions' | 'takeovers', ids: readonly string[]): void {
  duringSnapshot((changes) => {
    for (const id of ids) changes[kind].add(id);
  });
  useCollab.setState((s) => {
    if (!ids.some((id) => Object.hasOwn(s[kind], id))) return s;
    const cards = { ...s[kind] };
    for (const id of ids) delete cards[id];
    return { [kind]: cards };
  });
}

/** Gives a view the user took over back to the agents. */
export async function giveBackView(viewId: string): Promise<void> {
  await req(`/browser/${encodeURIComponent(viewId)}/reauthorize`, jsonInit('POST'));
  dropCards('takeovers', [viewId]);
}

/** Takes a view over from the agents driving it, from its pane: its
 * operation stops and agents act on it no more until it is given back. The
 * pane says so, so the notification card of a takeover is not shown (kept). */
export async function takeOverView(viewId: string): Promise<void> {
  await req(`/browser/${encodeURIComponent(viewId)}/takeover`, jsonInit('POST'));
  duringSnapshot((changes) => changes.takeovers.add(viewId));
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

/** Only acknowledge the pending placement this page actually wrote. */
export async function openingDone(o: CollabOpening, signal: AbortSignal): Promise<void> {
  await req(`/openings/${encodeURIComponent(o.id)}/done`, { ...jsonInit('POST'), signal });
  if (!signal.aborted) dropOpening(o.id);
}

function dropOpening(id: string): void {
  invalidateSnapshot();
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
  const current = captureHub();
  const previous = sessionAt(sessionId);
  await req(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  if (current() && previous) {
    const row = sessionAt(sessionId);
    if (row === previous) dropSession(sessionId);
    else if (row && messageScope(row) === messageScope(previous)) invalidateSnapshot(true);
  }
}

function dropSession(sessionId: string) {
  invalidateSnapshot();
  useCollab.setState((s) => ({ sessions: s.sessions.filter((x) => x.sessionId !== sessionId) }));
}

/** Handles live `/ws` `{t: "plugin", plugin: "collab", m, data}` pushes from the hub. */
export function collabMessage(nodeId: string, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as Record<string, unknown>;
  switch (data.kind) {
    case 'workspace': {
      const ws = data.workspace as CollabWorkspace | undefined;
      const cancelledApprovals = Array.isArray(data.cancelledApprovals) ? (data.cancelledApprovals as string[]) : [];
      const cancelledQuestions = Array.isArray(data.cancelledQuestions) ? (data.cancelledQuestions as string[]) : [];
      putWorkspace(ws, cancelledApprovals, cancelledQuestions);
      break;
    }
    case 'approval_created': {
      const a = data.approval as CollabApproval | undefined;
      if (a && a.status === PENDING) {
        duringSnapshot((changes) => changes.approvals.add(a.id));
        useCollab.setState((s) => ({ approvals: { ...s.approvals, [a.id]: a } }));
      }
      break;
    }
    case 'approval_resolved': {
      const a = data.approval as CollabApproval | undefined;
      if (a) dropCards('approvals', [a.id]);
      break;
    }
    case 'approvals_cancelled': {
      const ids = Array.isArray(data.ids) ? (data.ids as string[]) : [];
      dropCards('approvals', ids);
      break;
    }
    case 'question_created': {
      const q = data.question as CollabQuestion | undefined;
      if (q && q.status === PENDING) {
        duringSnapshot((changes) => changes.questions.add(q.id));
        useCollab.setState((s) => ({ questions: { ...s.questions, [q.id]: q } }));
      }
      break;
    }
    case 'question_resolved': {
      const q = data.question as CollabQuestion | undefined;
      if (q) dropCards('questions', [q.id]);
      break;
    }
    case 'questions_cancelled': {
      const ids = Array.isArray(data.ids) ? (data.ids as string[]) : [];
      dropCards('questions', ids);
      break;
    }
    case 'notify': {
      const n = data.notification as CollabNotification | undefined;
      if (n) {
        useCollab.setState((s) => ({ notifications: [n, ...s.notifications.filter((x) => x.id !== n.id)].slice(0, 12) }));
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
      if (session) {
        invalidateSnapshot();
        useCollab.setState((s) => ({ sessions: [session, ...s.sessions.filter((x) => x.sessionId !== session.sessionId)] }));
      }
      break;
    }
    case 'session_superseded': {
      invalidateSnapshot();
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
        invalidateSnapshot();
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
      const row = sessionAt(sessionId);
      const target = row && (!nodeId || row.nodeId === nodeId) ? row : undefined;
      const details: Partial<AgentDetails> = {
        ...(typeof data.state === 'string' ? { state: data.state } : {}),
        running: data.running === true,
        nickname: typeof data.nickname === 'string' ? data.nickname : undefined,
        ...(data.mcp && typeof data.mcp === 'object' ? { mcp: data.mcp as CollabMcpLink } : {}),
      };
      duringSnapshot(({ agents }) => {
        const previous = agents.get(sessionId);
        const scope = messageScope(target);
        const prior = previous?.nodeId === nodeId && previous.scope === scope ? previous.details : undefined;
        agents.set(sessionId, { nodeId, scope, details: { ...prior, ...details } });
      });
      if (!target) break;
      useCollab.setState((s) => ({
        sessions: s.sessions.map((x) => (x === target ? { ...x, ...details } : x)),
      }));
      break;
    }
    case 'activity': {
      const e = data.entry as CollabActivity | undefined;
      if (e && typeof e.id === 'string') {
        const drove = e.tool === 'browser_act' && e.ok && typeof e.view === 'string' && e.view ? e.view : undefined;
        useCollab.setState((s) => ({
          activity: s.activity.some((a) => a.id === e.id) ? s.activity : [...s.activity, e].slice(-MAX_ACTIVITY),
          ...(drove ? { drives: { ...s.drives, [drove]: { sessionId: e.sessionId, at: Date.now() } } } : {}),
        }));
      }
      break;
    }
    case 'browser_takeover': {
      const viewId = typeof data.viewId === 'string' ? data.viewId : '';
      if (!viewId) break;
      if (data.takenOver !== true) dropCards('takeovers', [viewId]);
      else {
        duringSnapshot((changes) => changes.takeovers.add(viewId));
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
        dropCards('takeovers', [viewId]);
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
      if (sessionId) dropSession(sessionId);
      break;
    }
    case 'workspace_removed': {
      if (typeof data.nodeId === 'string' && typeof data.workspaceId === 'string') dropWorkspace(data.nodeId, data.workspaceId);
      break;
    }
    case 'config_working': {
      invalidateSnapshot();
      const working = data.working as CollabConfigWorking | undefined;
      if (working && Array.isArray(working.files))
        useCollab.setState((s) => ({
          configWorking: working,
          configPublication: data.confirm === true ? queueSave(s.configPublication, 'changed') : clearReview(s.configPublication),
        }));
      break;
    }
    case 'config_published': {
      const rel = data.release as CollabConfigRelease | undefined;
      if (rel) {
        invalidateSnapshot();
        useCollab.setState((s) => ({
          configReleases: published(s.configReleases, rel),
          configPublication: clearReview(s.configPublication),
        }));
      }
      break;
    }
    case 'config_release_removed': {
      const version = data.version;
      if (typeof version === 'string') {
        invalidateSnapshot();
        useCollab.setState((s) => ({ configReleases: s.configReleases.filter((r) => r.version !== version) }));
      }
      break;
    }
    case 'config_activated': {
      const act = data.activation as CollabNodeActivation | undefined;
      if (act) putActivations([act]);
      break;
    }
  }
}

export function bindCollab(signal: AbortSignal) {
  snapshots.bind(signal, () => useCollab.setState(useCollab.getInitialState(), true));
  threads.bind(signal, () => {});
  return onReconnect(() => {
    const st = useCollab.getState();
    if (!st.loading && !st.hubId && !st.workspaces.length && !st.sessions.length) return;
    void snapshots.load('hub', {}, 'replace').catch(() => {});
    for (const sid of Object.keys(st.messagesBySession)) {
      void loadMessages(sid, 'replace');
    }
  });
}
