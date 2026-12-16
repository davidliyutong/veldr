// Public chat page protocol. New host-only commands do not automatically
// become available to a page.
import { CommandOp, MAX_PROMPT, type ChatState, type Mode, type HostSettings, type HostSessionInfo } from './chat';

/** The hub's error codes, besides chatproto's and the machine's. */
export const HubCode = {
  /** The chat's machine is not connected. */
  Offline: 'offline',
  /** detach of a subscription the page does not have. */
  UnknownSub: 'unknown_sub',
  /** The page has MAX_SUBS subscriptions already, or MAX_SUBS_PER_MACHINE
   * of the machine; or the hub has as many connections to the machine's
   * chat host as it keeps (Limits.maxHostConns). */
  TooMany: 'too_many',
  /** command for a chat the page has no subscription to, or one that the
   * page detached before the command's answer came. */
  NotAttached: 'not_attached',
  /** The subscription's connection to the chat host ended (the host ended,
   * or dropped a connection that fell behind, or the connection broke)
   * while the machine stays connected: the page attaches again with its
   * last sequence number. A command whose answer had not come is told so
   * too: it may have been carried out. */
  Lost: 'lost',
  /** The feature was turned off; the WebSocket closes after telling each
   * subscription. */
  PluginDisabled: 'plugin_disabled',
  /** The machine or its chat host did not answer in time. */
  Timeout: 'timeout',
  /** The machine's chat host is of an earlier build and does not support the requested capability (e.g. Mode.Auto). */
  ChatHostOutdated: 'chat_host_outdated',
  /** The chat was explicitly handed over to a successor agent and is read-only. */
  HandedOver: 'handed_over',
} as const;

/** The longest message a page sends, in bytes: a command with a prompt of
 * MAX_PROMPT and its envelope. */
export const MAX_CLIENT_MESSAGE = MAX_PROMPT + (64 << 10);
/** The most subscriptions a page's WebSocket has at once, and the most of
 * them to one machine's chats. */
export const MAX_SUBS = 64;
export const MAX_SUBS_PER_MACHINE = 32;
/** The longest id of a subscription, a command or a machine a page gives,
 * in bytes. */
export const MAX_PAGE_ID = 64;

/** Public top-level inbound operations (`op`) accepted on `/api/p/chat/ws`. */
export const INBOUND_OPS = ['attach', 'command', 'detach'] as const;

/** The operations a page's command may have. */
export const COMMAND_OPS = [
  CommandOp.Prompt,
  CommandOp.Cancel,
  CommandOp.Permission,
  CommandOp.Answer,
  CommandOp.SetConfig,
  CommandOp.CancelQueued,
  CommandOp.SteerQueued,
  CommandOp.Compact,
  CommandOp.Rename,
  CommandOp.Handoff,
  CommandOp.StopTask,
  CommandOp.Rewind,
] as const;

// Successors are known only to the hub. The host owns the original chat.
export type PageChatState = ChatState & { handedOverTo?: string };

export const DATA_STATES = 'states';

/** The data of the chat feature's message on the hub's event channel for
 * machine m. */
export interface StatesData {
  t: typeof DATA_STATES;
  states: PageChatState[];
  /** states are every chat of the machine, and a chat the page has that is
   * not among them is gone; else they are the chats that changed, a chat
   * that is no more in State.Deleted. */
  full: boolean;
  /** The machine is not connected: its states were read when it was. */
  stale?: boolean;
  /** Numbers the machine's states since the hub started: each message has
   * the next number, and a snapshot the number of the last message it
   * holds. A page applies a message only when its rev is above the one it
   * has. */
  rev: number;
  /** The version of the machine's chat host as the watch read it last
   * (left out while none serves); outdated: that is not this hub's build,
   * whose host takes its place only when the user restarts it (POST
   * host/stop), which the page reminds of. */
  hostVersion?: string;
  outdated?: boolean;
  /** Permission modes the host advertises in Hello (omitted by earlier builds
   * that do not support Mode.Auto). */
  hostModes?: Mode[];
}

/** Answers GET /api/p/chat/states: the last states the hub read of each
 * machine's chats, full, by machine id. A machine whose chat host the hub
 * has not read since it started is not there. The states of a machine that
 * is not connected are those it had when it was. */
export interface StatesSnapshot {
  machines: Record<string, StatesData>;
}

/** Overview of a machine's headless chat host (GET /api/p/chat/hosts). */
export interface ChatHostOverview<Session = HostSessionInfo, Settings = HostSettings<Mode>> {
  machine: string;
  label: string;
  machineStatus: string;
  status: 'running' | 'stopped' | 'offline' | 'error';
  pid?: number;
  version?: string;
  proto?: number;
  terminalId?: string;
  /** RFC 3339. */
  startedAt?: string;
  socket?: string;
  base?: string;
  conns?: number;
  watchers?: number;
  liveAgents?: number;
  totalChats: number;
  totalBytes?: number;
  ending?: number;
  settings?: Settings;
  sessions: Session[];
  error?: string;
  message?: string;
}
