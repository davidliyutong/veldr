// Hub API client and Zustand store for Agent Collaboration (/api/p/collab).
import { create } from 'zustand';
import { jsonBody, jsonInit, makeErrorText, PluginError } from '../../lib/pluginApi';
import { t } from '../../i18n';

export type CrossWorkspaceMode = 'always_ask' | 'full_access';
export type PermissionTier = 'restricted' | 'standard' | 'full_access';
export type ApprovalReason = 'close_user_terminal' | 'protected_terminal' | 'ui_focus_change' | 'cross_workspace' | 'browser_automation';

export interface CollabWorkspace {
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  mcpEnabled: boolean;
  managedConfigEnabled: boolean;
  crossWorkspaceMode: CrossWorkspaceMode;
  explicit: boolean;
  updatedAt: number;
}

export interface CollabSession {
  sessionId: string;
  hubId: string;
  nodeId: string;
  workspaceId: string;
  workspaceKey: string;
  agentKind: string;
  cwd: string;
  status: string;
  wakeEnabled: boolean;
  permissions: { tier: PermissionTier; crossWorkspace: CrossWorkspaceMode };
  effectivePermissions: { tier: PermissionTier; crossWorkspace: CrossWorkspaceMode };
  createdAt: number;
  updatedAt: number;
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
  status: 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired';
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
  status: 'pending' | 'answered' | 'cancelled' | 'expired';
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

export interface CollabMailboxMessage {
  id: string;
  chainId: string;
  replyTo?: string;
  fromSessionId: string;
  toSessionId: string;
  subject: string;
  body: string;
  bodyBytes: number;
  readAt?: number;
  createdAt: number;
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

export interface CollabConfigFile {
  path: string;
  content: string;
  sha256?: string;
}

export interface PendingExecMcpConfirmation {
  confirmationToken: string;
  bundleDigest: string;
  executableMcp: ExecutableMcpEntry[];
}

export class CollabError extends PluginError {
  constructor(
    code: string,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(code, message);
  }
}

export const collabErrorText = makeErrorText(CollabError, 'collab.error', {
  fallback: (e) => (e instanceof Error && e.message ? e.message : t('collab.error.generic')),
});

interface CollabStoreState {
  hubId: string;
  loading: boolean;
  error: string;
  workspaces: CollabWorkspace[];
  sessions: CollabSession[];
  approvals: Record<string, CollabApproval>;
  questions: Record<string, CollabQuestion>;
  notifications: CollabNotification[];
  mailboxBySession: Record<string, CollabMailboxMessage[]>;
  configFiles: CollabConfigFile[];
  configReleases: CollabConfigRelease[];
  nodeActivations: CollabNodeActivation[];
  pendingConfirmation: PendingExecMcpConfirmation | null;
}

export const useCollab = create<CollabStoreState>(() => ({
  hubId: '',
  loading: false,
  error: '',
  workspaces: [],
  sessions: [],
  approvals: {},
  questions: {},
  notifications: [],
  mailboxBySession: {},
  configFiles: [],
  configReleases: [],
  nodeActivations: [],
  pendingConfirmation: null,
}));

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`/api/p/collab${path}`, init);
  const body = await jsonBody(r);
  if (!r.ok) {
    throw new CollabError(body.error ?? `http_${r.status}`, body.message ?? r.statusText, body);
  }
  return body as T;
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
      }>(''),
      req<{ releases: CollabConfigRelease[]; activations: CollabNodeActivation[]; files: CollabConfigFile[] }>('/config'),
    ]);
    const approvals: Record<string, CollabApproval> = {};
    for (const a of snap.approvals) if (a.status === 'pending') approvals[a.id] = a;
    const questions: Record<string, CollabQuestion> = {};
    for (const q of snap.questions) if (q.status === 'pending') questions[q.id] = q;
    useCollab.setState({
      hubId: snap.hubId,
      loading: false,
      error: '',
      workspaces: snap.workspaces,
      sessions: snap.sessions,
      approvals,
      questions,
      configFiles: cfg.files,
      configReleases: cfg.releases,
      nodeActivations: cfg.activations,
    });
  } catch (e) {
    useCollab.setState({ loading: false, error: collabErrorText(e) });
  }
}

export async function setWorkspaceToggles(
  nodeId: string,
  workspaceId: string,
  patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean; crossWorkspaceMode?: CrossWorkspaceMode },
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

export async function setSessionWake(sessionId: string, enabled: boolean): Promise<CollabSession> {
  const res = await req<{ session: CollabSession }>(`/sessions/${encodeURIComponent(sessionId)}/wake`, jsonInit('PUT', { enabled }));
  upsertSession(res.session);
  return res.session;
}

export async function setSessionPermissions(
  sessionId: string,
  patch: { tier?: PermissionTier; crossWorkspace?: CrossWorkspaceMode },
): Promise<CollabSession> {
  const res = await req<{ session: CollabSession }>(`/sessions/${encodeURIComponent(sessionId)}/permissions`, jsonInit('PUT', patch));
  upsertSession(res.session);
  return res.session;
}

export async function answerApproval(id: string, decision: 'approve' | 'deny'): Promise<void> {
  await req(`/approvals/${encodeURIComponent(id)}`, jsonInit('POST', { decision }));
  dropApproval(id);
}

export async function answerQuestion(id: string, input: { answer?: string; cancelled?: boolean }): Promise<void> {
  await req(`/questions/${encodeURIComponent(id)}`, jsonInit('POST', input));
  dropQuestion(id);
}

export async function loadMailbox(sessionId: string): Promise<CollabMailboxMessage[]> {
  const res = await req<{ messages: CollabMailboxMessage[] }>(`/mailbox/${encodeURIComponent(sessionId)}`);
  useCollab.setState((s) => ({
    mailboxBySession: { ...s.mailboxBySession, [sessionId]: res.messages },
  }));
  return res.messages;
}

export async function publishManagedConfig(input: {
  files: Array<{ path: string; content: string }>;
  summary?: string;
  confirmExecutableMcp?: boolean;
  confirmationToken?: string;
}): Promise<{ published: boolean; confirmation?: PendingExecMcpConfirmation }> {
  try {
    const res = await req<{ release: CollabConfigRelease; files: CollabConfigFile[] }>('/config/publish', jsonInit('POST', input));
    useCollab.setState((s) => ({
      pendingConfirmation: null,
      configFiles: res.files,
      configReleases: [res.release, ...s.configReleases.filter((r) => r.version !== res.release.version)],
    }));
    return { published: true };
  } catch (e) {
    if (e instanceof CollabError && e.code === 'executable_mcp_confirmation_required' && e.data) {
      const confirmation: PendingExecMcpConfirmation = {
        confirmationToken: String(e.data.confirmationToken ?? ''),
        bundleDigest: String(e.data.bundleDigest ?? ''),
        executableMcp: Array.isArray(e.data.executableMcp) ? (e.data.executableMcp as ExecutableMcpEntry[]) : [],
      };
      useCollab.setState({ pendingConfirmation: confirmation });
      return { published: false, confirmation };
    }
    throw e;
  }
}

export async function activateManagedConfig(nodeIds: string[], version?: string): Promise<CollabNodeActivation[]> {
  const res = await req<{ activations: CollabNodeActivation[] }>('/config/activate', jsonInit('POST', { nodeIds, version }));
  useCollab.setState((s) => {
    const map = new Map(s.nodeActivations.map((a) => [a.nodeId, a]));
    for (const a of res.activations) map.set(a.nodeId, a);
    return { nodeActivations: [...map.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)) };
  });
  return res.activations;
}

export function dismissNotification(id: string): void {
  useCollab.setState((s) => ({ notifications: s.notifications.filter((n) => n.id !== id) }));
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

function upsertSession(session: CollabSession): void {
  useCollab.setState((s) => ({
    sessions: [session, ...s.sessions.filter((x) => x.sessionId !== session.sessionId)],
  }));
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
      if (a && a.status === 'pending') {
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
      if (q && q.status === 'pending') {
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
    case 'mailbox_message': {
      const msg = data.message as CollabMailboxMessage | undefined;
      if (msg) {
        useCollab.setState((s) => {
          const prev = s.mailboxBySession[msg.toSessionId] ?? [];
          if (prev.some((x) => x.id === msg.id)) return s;
          return {
            mailboxBySession: { ...s.mailboxBySession, [msg.toSessionId]: [msg, ...prev] },
          };
        });
      }
      break;
    }
    case 'session_updated': {
      const session = data.session as CollabSession | undefined;
      if (session) upsertSession(session);
      break;
    }
    case 'session_ended': {
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
      if (sessionId) {
        useCollab.setState((s) => ({ sessions: s.sessions.filter((x) => x.sessionId !== sessionId) }));
      }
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
