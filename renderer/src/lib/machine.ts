// The hub's machines as /ws and GET /api/machines report them, the agent
// states of their terminals, and helpers shared by the views that show them.

import { hasMessage, t, type MessageKey } from '@workspace/session-i18n';
import { displayName, type TerminalRecord } from '@workspace/terminal/protocol';
import { statusRank, type AgentStatus } from '@workspace/terminal/agent';
export * from '@workspace/terminal/agent';
import { codeText } from './api';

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
  /** Structured failure details (code + redacted external detail) when state is 'error'. */
  error?: { code: string; detail?: string };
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

/** What a deploy step says (an upload's bytes are its task's,
 * plugins/machines/ui/DeployProgress.tsx); an unknown step (a newer hub) says
 * nothing. */
export function deployText(d: MachineDeploy): string {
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
