// Host data is decoded before use. Keep unknown future options on the
// transport, but expose only controls the page can render.
import { ClientCode } from '@workspace/client-core/clientCode';
import * as Host from '@workspace/hub-contract/chat';
import { isObject } from './model/decode';
import { HubCode, type PageChatState as ChatState } from '@workspace/hub-contract/chatPage';
import { seqOf, type Command } from './chatProtocol';
import type { ChatBatch } from './chatRevisions';
export { COMMAND_OPS, type Command, type CommandOp } from './chatProtocol';
export {
  PROTO,
  MAX_STDERR,
  validChatID as isChatId,
  planOption,
  type ChatStateName,
  type ChatStatus,
  type Mode,
  type AgentStatus,
  type ModelOption,
  type TrustedFolder,
  type HarnessAppliedItem,
  type HostSessionInfo as ChatHostSession,
  type Options,
  type Usage as ChatUsage,
} from '@workspace/hub-contract/chat';
export {
  MAX_PAGE_ID,
  MAX_SUBS,
  MAX_SUBS_PER_MACHINE,
  MAX_CLIENT_MESSAGE,
  type PageChatState as ChatState,
  type StatesData,
  type StatesSnapshot,
} from '@workspace/hub-contract/chatPage';
export {
  CATEGORY_MODE,
  CATEGORY_MODEL,
  CATEGORY_THOUGHT_LEVEL,
  DELIVERIES,
  MAX_IMAGE,
  MAX_PROMPT,
  MODES,
  OPTION_ALLOW_ONCE,
  OPTION_ALLOW_SESSION,
  OPTION_REJECT_ONCE,
  PLAN_OPTION_PREFIX,
  TASK_KINDS,
  TASK_STATUSES,
  type BackgroundTask,
  type Capabilities,
  type ChatError,
  type ChatEvent as Event,
  type ConfigOption,
  type ConfigValue,
  type Delivery,
  type Limit,
  type Question,
  type SlashCommand,
  type TaskKind,
  type TaskStatus,
} from './model/types';
export const STATE_DELETED = Host.State.Deleted;
export const CHAT_STATES = Object.values(Host.State).filter((s) => s !== STATE_DELETED);
export const CHAT_STATUSES = Object.values(Host.Status);
export type Chat = Host.Chat<typeof Host.CONFIG_SELECT>;
export type HostSettings = Host.HostSettings<Host.Mode>;
export type Session = Host.Session & { hidden?: boolean };

export type { ChatHostOverview } from '@workspace/hub-contract/chatPage';

export const WS_PATH = '/api/p/chat/ws';
export const STATES_PATH = '/api/p/chat/states';

/** A message of the page: subscribe to a chat's events after from,
 * unsubscribe, or send a command. */
export type ClientMessage =
  | { op: 'attach'; sub: string; m: string; chat: string; from?: number; tail?: number; around?: number }
  | { op: 'detach'; sub: string }
  | { op: 'command'; id: string; m: string; chat: string; cmd: Command };

export const HOST_CODES = Object.values(Host.Code);
export const HUB_CODES = Object.values(HubCode);

/** The machine's codes of reaching its chat host (its agent's open
 * action): not_running, no chat host serves and the hub may not start
 * one on a passive read; upgrading, a chat host of another version
 * serves until its chats are idle; no_terminal_core, the terminal core
 * that runs the host does not run; start_failed, the host did not start;
 * transport, the connection broke. */
export const MACHINE_CODES = ['not_running', 'upgrading', 'no_terminal_core', 'start_failed', 'transport'] as const;

/** Every code of an error the page may receive: the host's, the
 * machine's, the hub's, and network when the page did not reach the
 * hub. */
export const ERROR_CODES = [...new Set<string>([...HOST_CODES, ...MACHINE_CODES, ...HUB_CODES, ClientCode.Network])];

export const MAX_MACHINES = 1000;
export const MAX_CHATS = Host.MAX_CHATS_MAX;
export const MAX_TITLE = 500;
export const MAX_PATH = 4096;
export const MAX_SESSION_ID = 256;
export const str = (v: unknown, max = MAX_TITLE) => (typeof v === 'string' ? v.slice(0, max) : '');
export const seq = (v: unknown) => seqOf(v) ?? 0;
export { isObject };

/** What the host tells of a chat (a ChatState, or a Chat's members of
 * one), read; undefined without a chat id in the host's form. */
export function readState(v: unknown): ChatState | undefined {
  if (!isObject(v) || !Host.validChatID(v.id)) return undefined;
  const position = v.seq === undefined ? 0 : seqOf(v.seq);
  if (position === undefined) return undefined;
  const out: ChatState = {
    id: v.id,
    kind: str(v.kind, 64),
    title: str(v.title),
    cwd: str(v.cwd, MAX_PATH),
    state: str(v.state, 32),
    status: str(v.status, 32),
    updated: str(v.updated, 64),
    seq: position,
    sessionId: str(v.sessionId, 200),
  };
  const seen = seqOf(v.seen);
  if (seen !== undefined) out.seen = seen;
  if (v.unread === true) out.unread = true;
  if (v.stale === true) out.stale = true;
  if (v.archived === true || (typeof v.archived === 'string' && v.archived !== '')) out.archived = true;
  if (Host.validChatID(v.sideOf)) out.sideOf = v.sideOf;
  if (typeof v.workspaceId === 'string' && v.workspaceId) out.workspaceId = v.workspaceId.slice(0, 128);
  if (typeof v.managedVersion === 'string' && v.managedVersion) out.managedVersion = v.managedVersion.slice(0, 64);
  return out;
}

// Only the hub's state and list routes attest to standalone handovers.
export function readListedState(raw: unknown) {
  const state = readState(raw);
  if (state && isObject(raw) && Host.validChatID(raw.handedOverTo) && raw.handedOverTo !== state.id) state.handedOverTo = raw.handedOverTo;
  return state;
}

// A full snapshot replaces the old list. Never interpret truncation or a
// malformed member as deletion of other chats. Deltas also carry tombstones.
export function readChatBatch(v: unknown): ChatBatch<ChatState> | undefined {
  if (!isObject(v) || (v.full !== undefined && typeof v.full !== 'boolean')) return;
  const rev = v.rev === undefined ? 0 : seqOf(v.rev);
  if (rev === undefined || !Array.isArray(v.states) || v.states.length > MAX_CHATS + 1000) return;
  const states: ChatState[] = [];
  for (const item of v.states) {
    const state = readListedState(item);
    if (!state) return;
    states.push(state);
  }
  return { states, rev, full: v.full === true };
}

/** An absent machine can retire a list. Only a complete GET may do so.
 * Older snapshots omit full and rev, and the mobile inbox can omit t. */
export function readChatSnapshot<T extends ChatBatch<ChatState>>(
  raw: unknown,
  read: (value: unknown) => T | undefined,
): Map<string, T> | undefined {
  if (!isObject(raw) || !isObject(raw.machines)) return;
  const entries = Object.entries(raw.machines);
  if (entries.length > MAX_MACHINES) return;
  const out = new Map<string, T>();
  for (const [machine, entry] of entries) {
    if (!machine || !isObject(entry) || entry.full === false) return;
    if (entry.t !== undefined && entry.t !== 'states') return;
    const batch = read(entry);
    if (!batch) return;
    out.set(machine, { ...batch, full: true });
  }
  return out;
}
