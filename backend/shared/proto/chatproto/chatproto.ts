// The protocol of the chat host's unix socket: JSON lines, one JSON object
// per line, UTF-8, at most MAX_LINE bytes each.
//
// The chat host is the long-lived process of a machine that runs coding
// agents headless, each through its adapter (Claude Code's SDK protocol,
// Codex's app-server, the Agent Client Protocol), and keeps what each
// conversation did in its log. A client (the hub, for its pages) connects
// to <run dir>/SOCKET_NAME and reads the host's Hello. It then sends one
// Request and reads one Response. Every request but Op.Attach and Op.Watch
// ends the connection after its response. After the response to Op.Attach
// the host writes the chat's stored events with a sequence number above
// Request.from, then every new one, live increments among them, an Event per
// line, until either side closes; meanwhile the client may send Command
// lines, each answered by an Event of type EventType.Ack. After the response
// to Op.Watch the host writes a ChatState line whenever a chat changes, and
// one in State.Deleted when a chat is no more, until either side closes.
//
// Requests name agents by their kinds (agentkinds ids with a Chat spec),
// never by a command line: what runs is the machine's to decide. Agents' own
// JSON (an ACP session update, a tool call) is handed on as the adapter made
// it (`unknown` members here).
import { randomBytes } from 'node:crypto';
import {
  type AgentStatus,
  type Chat,
  type ChatError,
  type ChatState,
  type CommandOp,
  type Delivery,
  EventType,
  type HostSessionInfo,
  type HostSettings,
  MODES,
  MAX_CHATS_MAX,
  Mode,
  type ModelOption,
  type Options,
  type Outcome,
  type PermissionOption,
  type Question,
  type Session,
  State,
  Status,
  type TrustedFolder,
  type Usage,
} from '../../../../packages/hub-contract/src/chat.ts';
export * from '../../../../packages/hub-contract/src/chat.ts';

/** The longest line either side sends or takes, in bytes without its newline. */
export const MAX_LINE = 16 << 20;
/** The most bytes of a stored event's JSON. The host cuts what is longer: a
 * tool call's output to its first and last TOOL_OUTPUT_END bytes, anything
 * else to a notice that it was left out. */
export const MAX_EVENT = 1 << 20;
/** How much of a tool call's output a stored event keeps at each end when
 * the whole would not fit MAX_EVENT. */
export const TOOL_OUTPUT_END = 16 << 10;
/** The most stored events returned in one Op.Events page or Op.Attach window. */
export const MAX_EVENTS_LIMIT = 1000;
/** Default UTF-8 byte budget of one Op.Events page or Op.Attach window. */
export const MAX_EVENTS_PAGE_BYTES = 2 << 20;
/** The Request.from of an Op.Attach that wants no stored event, only the
 * commands of its connection (the hub's handoff): after every sequence
 * number a chat reaches. Sequence numbers are safe integers: this is the
 * largest the host takes, and it refuses a larger one (Code.BadRequest). */
export const AFTER_ALL = Number.MAX_SAFE_INTEGER;
/** The socket's file name in the instance's run directory. */
export const SOCKET_NAME = 'chat.sock';
/** The longest a host takes to end once it stops (Op.Shutdown, a signal,
 * its idle end), in milliseconds: it gives its agents their grace and exits
 * at the latest then, what is left of them killed. A host that has not
 * served for longer is stuck. */
export const STOP_GRACE_MS = 30_000;

/** The first line of a connection, written by the host. */
export interface Hello {
  host: HostInfo;
}

/** Names a chat host. */
export interface HostInfo {
  pluginVersion?: string;
  proto: number;
  version: string;
  pid: number;
  /** Permission modes (MODES) this chat host accepts; omitted by hosts of
   * earlier builds (which accept default, acceptEdits, plan and full only). */
  modes?: Mode[];
}

/** The operations of a Request. */
export const Op = {
  /** Tells which of Request.kinds can be started on the machine
   * (Response.agents, one for each, in their order). */
  Agents: 'agents',
  /** Lists every chat the host keeps, closed ones included, the most
   * recently updated first (Response.chats). */
  Chats: 'chats',
  /** Makes a chat: it starts the agent of Request.kind in Request.cwd, with
   * a new session or with Request.resume's, under Request.options. The
   * answer comes at once, the chat in State.Starting (Response.chat); what
   * follows comes as events. A session another process runs is refused
   * (Code.InTerminal). */
  New: 'new',
  /** Subscribes to the events of Request.chat after Request.from
   * (Response.chat and Response.first, then events). */
  Attach: 'attach',
  /** Ends the agent process of Request.chat and keeps the chat, in
   * State.Closed, until the host's limits remove it. A closed chat takes
   * prompts again: the host resumes its session. */
  Close: 'close',
  /** Close only a live chat whose workspace and managed version still
   * match. A stale observation cannot stop a replacement agent. */
  CloseManaged: 'close_managed',
  /** Forgets Request.chat and its log, ending its agent process first. The
   * agent's own session files stay. */
  Delete: 'delete',
  /** Puts Request.chat away: its agent process ends as with Op.Close, what
   * the user had not seen of it counts as seen, and the chat is kept with its
   * log, in State.Closed with Chat.archived, until the host's limits remove
   * it (archived chats before the other closed ones). Op.Unarchive takes it
   * back, and so does a start of its agent (a prompt). */
  Archive: 'archive',
  Unarchive: 'unarchive',
  /** Lists the sessions the agent of Request.kind kept for the directory
   * Request.cwd, a page at a time from Request.cursor (Response.sessions,
   * Response.nextCursor). */
  Sessions: 'sessions',
  /** Subscribes to the states of every chat: Response.states holds them
   * all, as the other watchers were told them last, then each change comes
   * as a ChatState line, none older than what came before; a chat deleted
   * (Op.Delete) or removed by the host's limits comes one last time, in
   * State.Deleted. */
  Watch: 'watch',
  /** Tells that the user saw Request.chat up to Request.seq: a turn that
   * ended at or before it is no longer Status.Done. */
  Seen: 'seen',
  /** Gives the host the hub's settings for this machine
   * (Request.settings), which it clamps (clampHostSettings). The hub sends
   * it when it connects and when they change. */
  Configure: 'configure',
  /** Ends the host so that another version can take over. It is refused
   * with Code.Busy while a chat is in State.Working or State.Waiting;
   * otherwise the host ends every agent process, which the next host resumes
   * by session id at the next prompt. */
  Shutdown: 'shutdown',
  /** Trusts the directory Request.cwd, and every directory below it, on
   * this machine: an agent started there from then on loads the project's own
   * settings (its hooks, MCP servers and instructions) as it does in a folder
   * it trusts itself. Without that trust, of the agent's own or of this list,
   * an adapter that can starts the agent without them and tells so (the
   * notice untrusted_folder). The host keeps the list in its database; an
   * agent that runs already takes it at its next start. The host refuses
   * (Code.UnsafeFolder) "/", the user's home directory and the directories
   * above it, a directory that is not the user's or that its group or others
   * may write, and one below a directory others may write that has no sticky
   * bit; it keeps the device and inode of the directory, and a trusted path
   * that is another directory at an agent's start, or no longer one it would
   * take, is trusted no more. */
  Trust: 'trust',
  /** Takes back the trust that covers the directory Request.cwd: its own
   * (Op.Trust) and that of every directory above it. An agent that runs
   * already keeps what it loaded until its next start. */
  Untrust: 'untrust',
  /** Lists all persisted trusted folders on the machine (Response.trusted). */
  Trusted: 'trusted',
  /** Reports the running chat host's status, metadata, and active headless
   * agent sessions (Response.hostStatus). */
  HostStatus: 'host_status',
  /** Lists the models an agent kind offers (Response.models,
   * Response.fetchedAt). Without Request.refresh, returns the host's cached
   * list (empty when never fetched); with Request.refresh, probes the agent
   * and updates the cache. */
  Models: 'models',
  /** Forks Request.chat (up to Request.upToSeq, or its end) into a new chat
   * (Response.chat), using the agent's native fork where supported and a
   * context-seeded handoff otherwise. */
  Fork: 'fork',
  /** Exports context from Request.chat (up to Request.upToSeq, or its end)
   * and opens a new chat of Request.targetKind in the same directory seeded
   * with that handoff (Response.chat). */
  Switch: 'switch',
  /** Exports Request.chat's conversation (up to Request.upToSeq, or its end)
   * as a bounded Markdown handoff digest (Response.markdown). */
  Export: 'export',
  /** Reads one page of stored events of Request.chat before Request.before or
   * after Request.after (Response.events, first, last, hasEarlier, hasLater). */
  Events: 'events',
  /** Lets Request.chat, made without Request.collab, collaborate from now
   * on: the host keeps it with the chat, and its agent gets the
   * collaboration MCP server at each start. An agent that runs (or starts)
   * is started again at once, its session taken up again, which ends the
   * turn it runs; one that does not run gets the server at its next start
   * (Response.chat; Response.restarted says which). A host of an earlier
   * build refuses it as an unknown op (Code.BadRequest). */
  Collab: 'collab',
} as const;
export type Op = (typeof Op)[keyof typeof Op];

/** The most Options.models of a new chat. */
export const MAX_START_MODELS = 64;

/** The models a chat starts with, in the order to try them: Options.model,
 * then Options.models, without repeats or empty values. */
export function startModels(o: Options): string[] {
  const out: string[] = [];
  for (const m of [o.model ?? '', ...(o.models ?? [])]) if (m !== '' && !out.includes(m)) out.push(m);
  return out;
}

/** Hub-authoritative managed configuration state attached to every request or
 * command that may start or wake an agent. When absent (older hub) or
 * enabled is false, the node loads zero managed config content (fail closed). */
export interface ManagedConfigState {
  enabled: boolean;
  version: string;
}

/** The one line a client sends after the host's Hello. */
export interface Request {
  op: Op;
  /** The agents Op.Agents asks about. */
  kinds?: string[];
  /** The agent of Op.New and Op.Sessions. */
  kind?: string;
  /** The working directory of Op.New's chat, an absolute path, the
   * directory whose sessions Op.Sessions lists, the one Op.Trust trusts and
   * the one whose trust Op.Untrust takes back. */
  cwd?: string;
  /** The agent's id of a session Op.New takes up instead of making one. */
  resume?: string;
  /** Also brings resume's earlier conversation into the new chat's log, as
   * stored events before the first of its own. */
  import?: boolean;
  /** What Op.New's chat starts with. */
  options?: Options;
  /** Additional environment variables for Op.New's agent process (kept in
   * memory only, never persisted to the journal or logged). */
  env?: Record<string, string>;
  /** Op.New's, Op.Fork's and Op.Switch's chat collaborates: its agent gets
   * the collaboration MCP server (docs/features/47-agent-collab.md) as the
   * agent session of the chat's id, at each start; the host keeps it with
   * the chat. A host of an earlier build ignores it. */
  collab?: boolean;
  /** Workspace identity persisted with the chat (never the managed-config
   * toggle; the hub supplies Request.managed / Command.managed on each
   * start/wake). */
  workspaceId?: string;
  /** Hub-authoritative managed config state for starting or waking an agent
   * (Op.New, Op.Fork, Op.Switch, Op.Collab, Op.Attach). Absent or
   * enabled: false means zero managed content is loaded. */
  managed?: ManagedConfigState;
  /** The chat of Op.Attach, Op.Close, Op.Delete, Op.Archive, Op.Unarchive,
   * Op.Seen and Op.Collab. */
  chat?: string;
  /** The last sequence number an attaching client has: the stored events
   * after it are sent. */
  from?: number;
  /** When Op.Attach starts cold (from omitted/0), replay only up to this many
   * recent stored events (or window size around Request.around), bounded by
   * MAX_EVENTS_PAGE_BYTES. */
  tail?: number;
  /** When Op.Attach starts cold (from omitted/0), replay a bidirectional local
   * window centered on this sequence number (with size Request.tail). If newer
   * stored events exist after the window, Response.hasLater is true and live
   * timeline events are paused until the client catches up or jumps to latest. */
  around?: number;
  /** Exclusive upper seq bound for Op.Events (fetch earlier events < before). */
  before?: number;
  /** Exclusive lower seq bound for Op.Events (fetch later events > after). */
  after?: number;
  /** Maximum number of events for Op.Events (clamped to 1..MAX_EVENTS_LIMIT). */
  limit?: number;
  /** What Op.Seen tells the user saw. */
  seq?: number;
  /** The nextCursor of the page before, for Op.Sessions. */
  cursor?: string;
  /** Op.Configure's. */
  settings?: HostSettings;
  /** Forces a fresh probe for Op.Models instead of returning cached models. */
  refresh?: boolean;
  /** Inclusive upper sequence number bound for Op.Fork, Op.Switch and Op.Export. */
  upToSeq?: number;
  /** Op.Fork makes a side chat (`/btw`): a fork through the chat's newest
   * finished turn, also while a later turn runs (Request.upToSeq is then
   * the host's to say), which the running turn neither waits for nor
   * notices. The new chat is Chat.sideOf the forked one. Only the agent's
   * own fork of its session makes one: without it the request is refused
   * with Code.Unsupported, and with Code.Busy while no turn has finished. */
  side?: boolean;
  /** Optional title of Op.Fork's or Op.New's new chat (a collaborating
   * agent's nickname, start_agent); the agent's own titles do not replace
   * it, as after CommandOp.Rename. */
  title?: string;
  /** Destination agent kind for Op.Switch. */
  targetKind?: string;
  /** Output format for Op.Export: 'markdown' (default) or 'json' (raw events). */
  format?: 'markdown' | 'json';
  /** Optional UTF-8 byte budget for Markdown export or handoff digest (Op.Export, Op.Switch, Op.Fork). */
  maxBytes?: number;
}

/** Lossless raw JSON export of a chat and its stored events (Op.Export with format 'json'). */
export interface ChatExport {
  version: number;
  /** RFC 3339 timestamp when the export was produced. */
  exportedAt: string;
  chat: {
    id: string;
    kind: string;
    title: string;
    cwd: string;
    sessionId: string;
    state: string;
    created: string;
    updated: string;
    seq: number;
    agentVersion?: string;
    closed?: string;
    archived?: string;
    usage?: Usage;
  };
  upToSeq?: number;
  /** True when earlier events were omitted to keep the export under the wire limit. */
  truncated?: boolean;
  omittedEvents?: number;
  events: Event[];
}

/** The host's answer to a Request: ok with the members of the operation,
 * or error. A list that is asked for is there when it is empty. */
export interface Response {
  ok?: boolean;
  error?: ChatError;
  /** Answers Op.Agents, one for each kind asked about. */
  agents?: AgentStatus[];
  /** Answers Op.Chats. */
  chats?: Chat[];
  /** Answers Op.New, Op.Attach, Op.Fork, Op.Switch and Op.Collab. */
  chat?: Chat;
  /** Answers Op.Collab: whether its agent was started again (it ran). */
  restarted?: boolean;
  /** Answers Op.Attach and Op.Events: the lowest sequence number still stored,
   * or the next one's when none is. A client whose from is lower than first-1
   * missed events. */
  first?: number;
  /** Answers Op.Attach (when windowed by tail/around): lowest seq that will be
   * replayed on this subscription (clients have earlier history when > first). */
  replayFrom?: number;
  /** Answers Op.Attach (when windowed by tail/around): highest seq included in
   * this subscription's initial replay. */
  replayTo?: number;
  /** Answers Op.Attach (when windowed by tail/around): the stored queued
   * events (EventType.Queued, QueuedState.Waiting) of messages still waiting
   * that tell them from before replayFrom, the oldest first, which the
   * client takes as it takes those it is replayed. A window starts at the
   * oldest within the host's bound of its end instead. */
  queued?: Event[];
  /** Answers Op.Events: stored events in ascending seq order. */
  events?: Event[];
  /** Answers Op.Events: highest seq stored in the chat's journal. */
  last?: number;
  /** Answers Op.Events: whether stored events exist before the returned page. */
  hasEarlier?: boolean;
  /** Answers Op.Events and Op.Attach (around): whether stored events exist
   * after the returned page or initial window. */
  hasLater?: boolean;
  /** sessions and nextCursor answer Op.Sessions; nextCursor is left out on
   * the last page. */
  sessions?: Session[];
  nextCursor?: string;
  /** Answers Op.Watch: the state of every chat, as Op.Chats orders them. */
  states?: ChatState[];
  /** Answers Op.Trusted. */
  trusted?: TrustedFolder[];
  /** Answers Op.HostStatus. */
  hostStatus?: HostStatus;
  /** Answers Op.Models: available models for Request.kind, and when fetched (RFC 3339). */
  models?: ModelOption[];
  fetchedAt?: string;
  /** Answers Op.Export (format 'markdown'): bounded Markdown conversation digest. */
  markdown?: string;
  /** Answers Op.Export (format 'json'): structured raw chat metadata and stored events. */
  data?: ChatExport;
}

/** A running chat host process and its active sessions (Op.HostStatus). */
export interface HostStatus {
  proto: number;
  version: string;
  pid: number;
  /** Permission modes this host supports (HostInfo.modes). */
  modes?: Mode[];
  /** RFC 3339. */
  startedAt: string;
  socket?: string;
  base?: string;
  conns: number;
  watchers: number;
  liveAgents: number;
  totalChats: number;
  totalBytes: number;
  /** Whether shutdown would be refused, including work not yet visible in sessions. Older hosts omit this. */
  busy?: boolean;
  ending: number;
  settings: HostSettings;
  sessions: HostSessionInfo[];
}

/** The reasons of an AgentStatus that is not available. */
export const Reason = {
  /** The agent's program is not in the user's PATH. */
  NotFound: 'not_found',
  /** The kind has no chat (no Chat spec), or the program is a version the
   * adapter cannot drive. */
  Unsupported: 'unsupported',
} as const;

/** The status of a chat in state whose last turn ended at the sequence
 * number turnEnd (0 for none) and that the user saw up to seen. */
export function statusOf(state: string, turnEnd: number, seen: number): string {
  if (state === State.Working) return Status.Working;
  if (state === State.Waiting) return Status.Blocked;
  if (turnEnd > seen) return Status.Done;
  return Status.Idle;
}

/** A new random chat id. */
export const newChatID = (): string => 'c' + randomBytes(8).toString('hex');

/** What Op.Watch tells of the chat: its members that are empty (seen 0,
 * not unread, not archived) left out. */
export function stateOf(c: Chat): ChatState {
  return {
    id: c.id,
    kind: c.kind,
    title: c.title,
    cwd: c.cwd,
    state: c.state,
    status: c.status,
    updated: c.updated,
    seq: c.seq,
    ...(c.seen ? { seen: c.seen } : {}),
    ...(c.status === Status.Done ? { unread: true } : {}),
    sessionId: c.sessionId,
    ...(c.archived ? { archived: true } : {}),
    ...(c.sideOf ? { sideOf: c.sideOf } : {}),
    ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}),
    ...(c.managedVersion ? { managedVersion: c.managedVersion } : {}),
  };
}

// The bounds of HostSettings: their defaults, and the least and the most
// each may be (what the hub's settings offer, the chat plugin, and what
// clampHostSettings enforces whatever is asked).
export const IDLE_STOP_MINUTES_DEFAULT = 30;
export const IDLE_STOP_MINUTES_MIN = 5;
export const IDLE_STOP_MINUTES_MAX = 1440;
export const MAX_LIVE_DEFAULT = 8;
export const MAX_LIVE_MIN = 1;
export const MAX_LIVE_MAX = 32;
export const MAX_CHATS_DEFAULT = 500;
export const MAX_CHATS_MIN = 50;
export const RETENTION_DAYS_DEFAULT = 30;
export const RETENTION_DAYS_MIN = 1;
export const RETENTION_DAYS_MAX = 365;
export const MAX_TOTAL_MB_DEFAULT = 512;
export const MAX_TOTAL_MB_MIN = 64;
export const MAX_TOTAL_MB_MAX = 2048;
export const MAX_CHAT_MB_DEFAULT = 64;
export const MAX_CHAT_MB_MIN = 8;
export const MAX_CHAT_MB_MAX = 256;
export const CONTEXT_WINDOW_TOKENS_DEFAULT = 0;
export const CONTEXT_WINDOW_TOKENS_MIN = 1_000;
export const CONTEXT_WINDOW_TOKENS_MAX = 10_000_000;
export const AUTO_COMPACT_RATIO_DEFAULT = 0;
export const AUTO_COMPACT_RATIO_MIN = 0.1;
export const AUTO_COMPACT_RATIO_MAX = 0.95;
export const GLOBAL_INSTRUCTIONS_MAX_BYTES = 4096;

/** HostSettings as clampHostSettings returns them: every member set except
 * allowFull (present only when true), defaultModes (present only when
 * non-empty), and optional core harness config fields (present only when
 * configured). */
export type ClampedHostSettings = Required<
  Omit<HostSettings, 'allowFull' | 'defaultModes' | 'contextWindowTokens' | 'autoCompactRatio' | 'globalInstructions'>
> &
  Pick<HostSettings, 'allowFull' | 'defaultModes' | 'contextWindowTokens' | 'autoCompactRatio' | 'globalInstructions'>;

const MIB = 1 << 20;

/** The settings of a host nobody configured. */
export const defaultHostSettings = (): ClampedHostSettings => clampHostSettings({});

/** s with each member within its bounds: a member left out or 0 its
 * default, one out of its bounds the nearest bound, and a defaultMode (or
 * per-kind defaultModes entry) that is no mode, or Mode.Full without
 * allowFull, clamped to Mode.Default. What is no number (settings read from
 * JSON are not checked) counts as left out, and a fraction is cut to a whole
 * number. */
export function clampHostSettings(s: HostSettings): ClampedHostSettings {
  const allowFull = s.allowFull === true;
  const clampMode = (raw: unknown): Mode => {
    const m = typeof raw === 'string' ? raw : '';
    return (MODES as readonly string[]).includes(m) && !(m === Mode.Full && !allowFull) ? (m as Mode) : Mode.Default;
  };
  const out: ClampedHostSettings = {
    idleStopMinutes: clamp(s.idleStopMinutes, IDLE_STOP_MINUTES_DEFAULT, IDLE_STOP_MINUTES_MIN, IDLE_STOP_MINUTES_MAX),
    maxLive: clamp(s.maxLive, MAX_LIVE_DEFAULT, MAX_LIVE_MIN, MAX_LIVE_MAX),
    maxChats: clamp(s.maxChats, MAX_CHATS_DEFAULT, MAX_CHATS_MIN, MAX_CHATS_MAX),
    retentionDays: clamp(s.retentionDays, RETENTION_DAYS_DEFAULT, RETENTION_DAYS_MIN, RETENTION_DAYS_MAX),
    maxTotalBytes: clamp(s.maxTotalBytes, MAX_TOTAL_MB_DEFAULT * MIB, MAX_TOTAL_MB_MIN * MIB, MAX_TOTAL_MB_MAX * MIB),
    maxChatBytes: clamp(s.maxChatBytes, MAX_CHAT_MB_DEFAULT * MIB, MAX_CHAT_MB_MIN * MIB, MAX_CHAT_MB_MAX * MIB),
    defaultMode: clampMode(s.defaultMode),
  };
  if (s.defaultModes && typeof s.defaultModes === 'object' && !Array.isArray(s.defaultModes)) {
    const perKind: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.defaultModes)) {
      if (typeof k !== 'string' || !k || k.length > 64) continue;
      if (typeof v !== 'string' || !(MODES as readonly string[]).includes(v)) continue;
      perKind[k] = v === Mode.Full && !allowFull ? Mode.Default : v;
    }
    if (Object.keys(perKind).length > 0) out.defaultModes = perKind;
  }
  if (allowFull) out.allowFull = true;
  if (typeof s.contextWindowTokens === 'number' && Number.isFinite(s.contextWindowTokens) && s.contextWindowTokens > 0) {
    out.contextWindowTokens = Math.min(CONTEXT_WINDOW_TOKENS_MAX, Math.max(CONTEXT_WINDOW_TOKENS_MIN, Math.trunc(s.contextWindowTokens)));
  }
  if (typeof s.autoCompactRatio === 'number' && Number.isFinite(s.autoCompactRatio) && s.autoCompactRatio > 0) {
    const r = Math.min(AUTO_COMPACT_RATIO_MAX, Math.max(AUTO_COMPACT_RATIO_MIN, s.autoCompactRatio));
    out.autoCompactRatio = Math.round(r * 10_000) / 10_000;
  }
  if (typeof s.globalInstructions === 'string') {
    const trimmed = s.globalInstructions.replace(/\r\n?/g, '\n').trim();
    if (trimmed) {
      out.globalInstructions = sliceUtf8Bytes(trimmed, GLOBAL_INSTRUCTIONS_MAX_BYTES);
    }
  }
  return out;
}

function sliceUtf8Bytes(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    bytes += b;
    end += ch.length;
  }
  return s.slice(0, end);
}

function clamp(v: unknown, def: number, lo: number, hi: number): number {
  if (typeof v !== 'number' || Number.isNaN(v) || v === 0) return def;
  if (v < lo) return lo;
  if (v > hi) return hi;
  return Math.trunc(v);
}

/** The states of an EventType.Turn. */
export const TurnState = {
  Start: 'start',
  End: 'end',
  Error: 'error',
} as const;

/** Who answered a permission or a question (Event.by). */
export const By = {
  /** A client's CommandOp.Permission or CommandOp.Answer. */
  User: 'user',
  /** The turn was cancelled. */
  Cancel: 'cancel',
  /** The turn or the chat ended. */
  Ended: 'ended',
  /** An async question was superseded by a newer prompt or question. */
  Superseded: 'superseded',
} as const;

/** A line of an attached connection: something a chat did, or the answer
 * to a command.
 *
 * A stored event has a sequence number and stays in the chat's log within
 * the host's limits. A live event (live) is an increment of an item being
 * streamed (text, a thought, a tool's input or a command's output): it has no
 * sequence number, goes only to the clients attached at the time and is never
 * stored. Once an item is complete, or changes otherwise, the host stores one
 * event with its whole content under the same item: a client replaces what
 * it accumulated live for that item with it. A client that attaches again
 * gets the stored events after its from and discards the items it has only
 * live increments of. */
export interface Event {
  /** Numbers a chat's stored events from 1; left out for a live event or an
   * ack. */
  seq?: number;
  /** The event's type. */
  t: EventType;
  /** RFC 3339. */
  at?: string;
  /** The permission's (EventType.Permission, PermissionDone), the
   * question's (EventType.Question, QuestionDone) or the command's
   * (EventType.Ack). */
  id?: string;
  /** Marks a streaming increment. */
  live?: boolean;
  /** The id of the item an EventType.Update belongs to: a message, a
   * thought, a tool call. */
  item?: string;
  /** Transcript entry UUID (e.g. Claude Code JSONL line UUID), distinct from
   * item, used for native rewind (resumeSessionAt/rewindFiles) and partial fork. */
  entryUuid?: string;
  /** The tool call id of the subagent the event belongs to; left out for the
   * main agent's. */
  parent?: string;

  /** The session update (EventType.Update). */
  update?: unknown;
  /** A prompt's content blocks (EventType.User, EventType.Queued). */
  content?: unknown[];
  /** The page's id of the message (Command.clientId) for EventType.User and
   * EventType.Queued. */
  clientId?: string;
  /** The host's id of a queued message (EventType.Queued), which
   * CommandOp.CancelQueued names. */
  message?: string;
  /** A message waiting (EventType.Queued, QueuedState.Waiting) that already
   * went to the agent, which takes it into the running turn at its next
   * step (Delivery.Steer, CommandOp.SteerQueued): steering it again does
   * nothing, CommandOp.CancelQueued may still withdraw it. */
  steered?: boolean;
  /** The turn's (EventType.Turn), the chat's (EventType.State) or the queued
   * message's (EventType.Queued). */
  state?: string;
  stopReason?: string;
  error?: ChatError;
  /** A permission's: PermissionKind.Tool, Command, File, Plan, MCP or Other. */
  kind?: string;
  /** toolCall and options are what a permission is asked for, as an ACP
   * tool call, and the answers to choose from (EventType.Permission); outcome
   * and by how it was answered (EventType.PermissionDone). */
  toolCall?: unknown;
  options?: PermissionOption[];
  outcome?: Outcome;
  by?: string;
  /** questions are what EventType.Question asks; answers what
   * EventType.QuestionDone was answered, by Question.id. */
  questions?: Question[];
  answers?: Record<string, string[]>;
  /** True on EventType.Question when the question is non-blocking (does not
   * hold the turn in State.Waiting and survives Turn.End). */
  async?: boolean;
  /** Optional auto-resolution timeout in milliseconds for an async question. */
  autoResolutionMs?: number;
  /** The chat as it is now (EventType.Info). */
  chat?: Chat;
  /** method and params are a notice's (EventType.Notice). */
  method?: string;
  params?: unknown;
}

/** A line a client sends while attached. id is the client's, and comes
 * back in the command's ack. */
export interface Command {
  op: CommandOp;
  id: string;
  /** The content blocks of CommandOp.Prompt, as the Agent Client Protocol
   * defines them: text, image {mimeType, data} (at most MAX_IMAGE bytes each)
   * and resource_link (a file named with @); at most MAX_PROMPT bytes in all. */
  content?: unknown[];
  /** The page's id of CommandOp.Prompt's message, given back in its
   * EventType.User or EventType.Queued. */
  clientId?: string;
  /** The permission CommandOp.Permission answers, the question
   * CommandOp.Answer answers. */
  request?: string;
  /** The optionId chosen (CommandOp.Permission). */
  option?: string;
  /** CommandOp.Answer's, by Question.id: option labels, or the user's own
   * words for a question that allows them. */
  answers?: Record<string, string[]>;
  /** Answers a permission without an option, or skips a question. */
  cancelled?: boolean;
  /** config and value are the option CommandOp.SetConfig sets and its value. */
  config?: string;
  value?: string;
  /** The queued message CommandOp.CancelQueued withdraws or
   * CommandOp.SteerQueued promotes. */
  message?: string;
  /** How CommandOp.Prompt or CommandOp.SteerQueued is delivered while busy. */
  delivery?: Delivery;
  /** CommandOp.Rename's. */
  title?: string;
  /** CommandOp.StopTask's BackgroundTask.id. */
  task?: string;
  /** CommandOp.Rewind's target EventType.User sequence number. */
  seq?: number;
  /** CommandOp.Rewind: also restore file checkpoints when supported. */
  restoreFiles?: boolean;
  /** CommandOp.Compact: optional compaction guidance. */
  instructions?: string;
  /** Hub-authoritative managed config state for wake-capable commands
   * (Prompt, SetConfig, Compact, Rewind). */
  managed?: ManagedConfigState;
}

/** A ChatError as text: "<code>: <message>". */
export const errorText = (e: ChatError): string => `${e.code}: ${e.message}`;

/** A ChatError to throw; its JSON is the ChatError's. */
export class ChatProtoError extends Error {
  readonly error: ChatError;

  constructor(error: ChatError) {
    super(errorText(error));
    this.error = error;
    this.name = 'ChatProtoError';
  }

  get code(): string {
    return this.error.code;
  }

  toJSON(): ChatError {
    return this.error;
  }
}

/** e without stderr: e itself when it has none, undefined for undefined. */
export function withoutStderr(e: ChatError): ChatError;
export function withoutStderr(e: ChatError | undefined): ChatError | undefined;
export function withoutStderr(e: ChatError | undefined): ChatError | undefined {
  if (!e?.stderr) return e;
  return { code: e.code, message: e.message };
}

/** A chat without the agent's transient stderr. */
export function redactedChat(c: Chat): Chat {
  const r = { ...c };
  if (c.error) r.error = withoutStderr(c.error);
  return r;
}

/** Omit transient stderr when fitting an event into a bounded frame. */
export function redactedEvent(ev: Event): Event {
  const r = { ...ev };
  if (ev.error) r.error = withoutStderr(ev.error);
  if (ev.chat?.error?.stderr) r.chat = redactedChat(ev.chat);
  return r;
}
