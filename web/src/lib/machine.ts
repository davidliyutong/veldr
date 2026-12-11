// The hub's machines as /ws and GET /api/machines report them, the agent
// states of their terminals, and helpers shared by the views that show them.

import { hasMessage, t, type MessageKey } from '../i18n';
import { displayName, statusOf, type TerminalRecord } from '../term/protocol';
import { agentKind, isSessionId, isSessionIdFor } from '../conversation/kinds';
import { codeText } from './api';
import { formatSize } from './files';

/** What a coding agent in a terminal is doing (docs/features/25-agent-detection.md). */
export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

export interface AgentInfo {
  version: string;
  os: string;
  arch: string;
  hostname: string;
  home: string;
  user: string;
  /** The agent's data directory (~/.<slug>[-<instance>]). */
  data_dir?: string;
}

export type MachineStatus = 'connecting' | 'ready' | 'auth_required' | 'error' | 'disabled';

/** The hub's connection to a machine's terminal core (docs/features/22). */
export interface MachineHC {
  state: 'starting' | 'ready' | 'error';
  code?: string;
  version?: string;
  /** The core that answers: the node's own (built-in) or herdr-core, the
   * fallback; absent until one answers. */
  kind?: 'internal' | 'herdr-core';
}

/** The version a core reports, without the built-in core's prefix
 * (internal-<build>). */
export const coreVersion = (version: string | undefined): string => (version ?? '').replace(/^internal-/, '');

/** What a connecting machine's dial is doing (the hub's State.deploy):
 * probing it, the machine downloading its build, the hub uploading it
 * (sent of total bytes), the machine installing it, starting its node. */
export interface MachineDeploy {
  step: 'probe' | 'download' | 'upload' | 'install' | 'start';
  sent?: number;
  total?: number;
}

/** The share of an upload done, 0-100; undefined for a step whose length
 * is not known. */
export function deployPercent(d: MachineDeploy): number | undefined {
  if (d.step !== 'upload' || !d.total) return undefined;
  return Math.min(100, Math.max(0, Math.floor(((d.sent ?? 0) / d.total) * 100)));
}

/** What a deploy step says; an unknown step (a newer hub) says nothing. */
export function deployText(d: MachineDeploy): string {
  if (d.step === 'upload' && d.total) return t('machine.deploy.upload', { sent: formatSize(d.sent ?? 0), total: formatSize(d.total) });
  const key = `machine.deploy.${d.step}`;
  return hasMessage(key) ? t(key as MessageKey) : '';
}

export interface MachineState {
  id: string;
  label: string;
  kind: 'local' | 'ssh';
  target?: string;
  enabled: boolean;
  status: MachineStatus;
  /** Why a machine in error is never connected: invalid_target for a
   * stored ssh target the hub refuses (machines.ValidTarget),
   * local_unsupported for the local machine where no agent runs
   * (Windows). */
  code?: string;
  error?: string;
  /** Why the machine build could not be deployed (platform_unsupported,
   * cpu_unsupported, libs_missing, build_unavailable); the hub tries
   * again. */
  failure?: string;
  /** What its dial is doing, while connecting. */
  deploy?: MachineDeploy;
  /** True while waiting to retry automatically after an error. */
  retrying?: boolean;
  /** True when the user interrupted connecting or automatic retries. */
  stopped?: boolean;
  platform?: string;
  info?: AgentInfo;
  hc?: MachineHC;
  updated_at: number;
}

/** Printable ASCII a target may hold besides letters and digits. */
const targetPunct = new Set('#%+,-./:=@[]^_~');

/** Whether an ssh target is one the hub takes (machines.ValidTarget; the
 * vectors of spec/vectors/machines/targets.json): at most 255 bytes of
 * UTF-8, not starting with "-", of ASCII letters, digits and
 * # % + , - . / : = @ [ ] ^ _ ~ and Unicode letters, marks and numbers. */
export function validTarget(t: string): boolean {
  if (!t || t.startsWith('-') || new TextEncoder().encode(t).length > 255) return false;
  for (const ch of t) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) {
      if (!/[A-Za-z0-9]/.test(ch) && !targetPunct.has(ch)) return false;
    } else if (!/^[\p{L}\p{M}\p{N}]$/u.test(ch)) return false;
  }
  return true;
}

/** An agent's status change in a terminal of a machine's terminal core,
 * or, with terminal "", in a pane of a plugin (a chat), which members of
 * the plugin's own name (chat) and the plugin finds (ViewStatusDef.paneOf). */
export interface AgentStatusEvent {
  terminal: string;
  agent_status: AgentStatus;
  agent?: string | null;
  display_agent?: string | null;
  title?: string | null;
  [member: string]: unknown;
}

// Status priority for aggregation and attention ordering, of terminals'
// agents and plugins' panes (plugins/api.ts ViewStatusDef) alike.
export const statusRank: Record<AgentStatus, number> = { blocked: 4, done: 3, working: 2, idle: 1, unknown: 0 };

const statuses = new Set<string>(Object.keys(statusRank));

/** The agent detected in a terminal, if any. */
export function agentOf(r: TerminalRecord | undefined): string | undefined {
  return typeof r?.agent === 'string' && r.agent ? r.agent : undefined;
}

/** Session sources from the agent's own process (agentproto's
 * EXACT_SESSION_SOURCES): used without a word. */
export const EXACT_SESSION_SOURCES: ReadonlySet<string> = new Set(['argv', 'pid', 'fd', 'hook']);

/** Session sources of a confident heuristic (the only session of the
 * directory made since the process started; the most recently active of
 * those the process holds open) and of the user's own choice: used, and
 * open to a correction (components/terminalPreview/SessionPicker.tsx). */
export const CORRECTABLE_SESSION_SOURCES: ReadonlySet<string> = new Set(['start', 'recent', 'user']);

/** Session sources that identify the terminal's session: never a guess. */
export const UNAMBIGUOUS_SESSION_SOURCES: ReadonlySet<string> = new Set([...EXACT_SESSION_SOURCES, ...CORRECTABLE_SESSION_SOURCES]);

/** The session of the agent detected in a terminal, and how the machine
 * found it (agentproto's session sources: argv, pid, fd, start, hook,
 * guess); undefined when none is known or the id is not a session id. */
export function agentSession(r: TerminalRecord | undefined): { id: string; source: string } | undefined {
  const id = r?.agent_session;
  if (!isSessionId(id)) return undefined;
  const source = r?.agent_session_source;
  return { id, source: typeof source === 'string' ? source : '' };
}

/** Like agentSession, also accepting agent-specific native IDs (e.g. OpenCode `ses_*`). */
export function agentSessionFor(r: TerminalRecord | undefined): { id: string; source: string } | undefined {
  const kind = agentOf(r);
  const id = r?.agent_session;
  if (!isSessionIdFor(kind, id)) return undefined;
  const source = r?.agent_session_source;
  return { id, source: typeof source === 'string' ? source : '' };
}

/** True when the terminal's session is explicitly ambiguous (multiple competing
 * sessions or peer terminals in the same cwd without PID/argv/FD disambiguation). */
export function isAmbiguousSession(r: TerminalRecord | undefined): boolean {
  if (!r) return false;
  if (r.agent_session_status === 'ambiguous') return true;
  if (r.agent_session_source === 'guess') return true;
  return false;
}

/** True when the user said none of the sessions offered is the terminal's
 * (the machine reports it until the agent's process ends). */
export function isDeclinedSession(r: TerminalRecord | undefined): boolean {
  return r?.agent_session_status === 'declined';
}

/** True when the terminal's session came from a heuristic or the user's
 * choice, which the user may correct. */
export function isCorrectableSession(r: TerminalRecord | undefined): boolean {
  return typeof r?.agent_session_source === 'string' && CORRECTABLE_SESSION_SOURCES.has(r.agent_session_source);
}

/** Returns `{ kind, session, source }` ONLY when the terminal runs a transcript-capable
 * agent whose session was unambiguously identified (never on guess or ambiguous). */
export function confirmedAgentSession(r: TerminalRecord | undefined): { kind: string; session: string; source: string } | undefined {
  const kind = agentOf(r);
  if (!kind || !agentKind(kind)?.transcript || isAmbiguousSession(r)) return undefined;
  const sess = agentSessionFor(r);
  if (!sess || !UNAMBIGUOUS_SESSION_SOURCES.has(sess.source)) return undefined;
  return { kind, session: sess.id, source: sess.source };
}

/** What a terminal's agent is doing: the detected state, else what the
 * program reported itself (OSC 7501). */
export function agentStatus(r: TerminalRecord | undefined): AgentStatus | undefined {
  if (!r) return undefined;
  const s = typeof r.agent_status === 'string' ? r.agent_status : statusOf(r);
  return s && statuses.has(s) ? (s as AgentStatus) : s === 'error' ? 'blocked' : undefined;
}

/** The name the user gave a terminal's pane (its "name" label). */
export function paneName(r: TerminalRecord | undefined): string {
  const labels = r?.labels as Record<string, unknown> | undefined;
  return typeof labels?.name === 'string' ? labels.name : '';
}

/** A terminal's title for lists: the pane's name, the terminal's name, its
 * title, its program. */
export function terminalTitle(r: TerminalRecord | undefined, address: string): string {
  return r ? paneName(r) || displayName(r) : address;
}

export function shortPath(p: string | undefined, home?: string): string {
  if (!p) return '';
  if (home && (p === home || p.startsWith(home + '/'))) p = '~' + p.slice(home.length);
  return p;
}

/** The highest-ranking status of several. */
export function aggregate(list: Array<AgentStatus | undefined>): AgentStatus | undefined {
  let best: AgentStatus | undefined;
  for (const s of list) if (s && (!best || statusRank[s] > statusRank[best])) best = s;
  return best;
}

/** What a machine's code means (invalid_target, local_unsupported). */
export const machineCodeText = (code: string): string => codeText(code, 'machine.code');

/** What the state of a machine's terminal service says (its code,
 * features/terminals/messages.ts Code). */
export const backendText = (code: string): string => codeText(code, 'backend');

/** Whether a machine is actively connecting or waiting to retry automatically
 * (offers Stop to interrupt dialing or park retries). */
export function isMachineAttempting(m: Pick<MachineState, 'status' | 'retrying' | 'code'>): boolean {
  return !m.code && (m.status === 'connecting' || (m.status === 'error' && !!m.retrying));
}

/** Whether a machine is in an error or auth_required state and can accept an
 * immediate manual Retry, Disable, or error inspection (including while
 * waiting between automatic slow retries). */
export function isMachineStoppedOrFailed(m: Pick<MachineState, 'status' | 'retrying' | 'code'>): boolean {
  return !m.code && (m.status === 'error' || m.status === 'auth_required');
}

/** Human-readable label for a machine's connection status. */
export function machineStatusLabel(m: Pick<MachineState, 'status' | 'stopped'>): string {
  return m.status === 'error' && m.stopped ? t('machine.stopped') : t(`machine.${m.status}` as MessageKey);
}

/** What to do about a deployment failure (MachineState.failure). */
export const failureText = (code: string): string => codeText(code, 'machine.failure');

const agentActivityListeners = new Set<(m: string, ev: AgentStatusEvent) => void>();

/** Broadcasts an agent status event (terminal or chat) to in-app subscribers without pulling in notification UI side effects. */
export function emitAgentActivity(m: string, ev: AgentStatusEvent) {
  for (const fn of [...agentActivityListeners]) fn(m, ev);
}

/** Subscribes to agent status events (terminal and chat agents) received from the hub. */
export function onAgentActivity(fn: (m: string, ev: AgentStatusEvent) => void): () => void {
  agentActivityListeners.add(fn);
  return () => {
    agentActivityListeners.delete(fn);
  };
}
