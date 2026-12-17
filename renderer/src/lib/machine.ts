// The hub's machines as /ws and GET /api/machines report them, the agent
// states of their terminals, and helpers shared by the views that show them.

import {
  LOCAL_ID,
  MAX_TARGET_LEN,
  Unusable,
  createMachineState,
  isMachineAttempting,
  isMachineRetrying,
  isMachineStopped,
  sameMachineConnection,
  transitionMachineConnection,
  validTarget,
  type AgentInfo,
  type CoreKind,
  type MachineConnectionState,
  type MachineDeploy,
  type MachineErrorRecovery,
  type MachineHC,
  type MachineKind,
  type MachineSpec,
  type MachineState,
  type MachineStateBase,
  type MachineStatus,
  type MachineTransport,
  type UnusableCode,
} from '@workspace/hub-contract/machine';
import { hasMessage, t, type MessageKey } from '@workspace/session-i18n';
import { displayName, type TerminalRecord } from '@workspace/terminal/protocol';
import { statusRank, type AgentStatus } from '@workspace/terminal/agent';
export * from '@workspace/terminal/agent';
import { codeText } from './api';

export {
  LOCAL_ID,
  MAX_TARGET_LEN,
  Unusable,
  createMachineState,
  isMachineAttempting,
  isMachineRetrying,
  isMachineStopped,
  sameMachineConnection,
  transitionMachineConnection,
  validTarget,
  type AgentInfo,
  type CoreKind,
  type MachineConnectionState,
  type MachineDeploy,
  type MachineErrorRecovery,
  type MachineHC,
  type MachineKind,
  type MachineSpec,
  type MachineState,
  type MachineStateBase,
  type MachineStatus,
  type MachineTransport,
  type UnusableCode,
};

/** The version a core reports, without the built-in core's prefix
 * (internal-<build>). */
export const coreVersion = (version: string | undefined): string => (version ?? '').replace(/^internal-/, '');

/** What a deploy step says (an upload's bytes are its task's,
 * plugins/machines/ui/DeployProgress.tsx); an unknown step (a newer hub) says
 * nothing. */
export function deployText(d: MachineDeploy): string {
  const key = `machine.deploy.${d.step}`;
  return hasMessage(key) ? t(key as MessageKey) : '';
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
export function machineStatusLabel(m: Pick<MachineState, 'status' | 'recovery'>): string {
  return isMachineStopped(m) ? t('machine.stopped') : t(`machine.${m.status}` as MessageKey);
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
