// The host, hub and clients exchange these values. Transport framing, raw
// agent payloads and local view state belong to their respective endpoints.
// Agents may add modes and option types. Readers can restrict them after decoding.
/** The protocol's version, stated in the host's Hello. */
export const PROTO = 2;
export const MAX_CHATS_MAX = 2000;
/** The most content a prompt may carry: the JSON of its content blocks, in bytes. */
export const MAX_PROMPT = 8 << 20;
/** The most bytes an image block of a prompt may carry, its data decoded. */
export const MAX_IMAGE = 5 << 20;
/** The most bytes of an agent's standard error a ChatError carries
 * (ChatError.stderr): its end. */
export const MAX_STDERR = 2 << 10;
/** How a prompt sent while a turn runs is delivered. */
export const Delivery = {
  /** Wait in the FIFO queue until the running turn completes (default). */
  Queue: 'queue',
  /** Inject into the running turn where the agent supports mid-turn steering. */
  Steer: 'steer',
  /** Cancel only the active turn (preserving unrelated queued messages) and
   * run this prompt immediately. */
  Interrupt: 'interrupt',
} as const;
export type Delivery = (typeof Delivery)[keyof typeof Delivery];

/** The operations of a Command. Each is answered by an EventType.Ack. */
export const CommandOp = {
  /** Sends Command.content to the agent. While a turn runs, Command.delivery
   * selects queuing (default), mid-turn steering or interrupt-and-send
   * (EventType.Queued); a chat in State.Sleeping or State.Closed is resumed
   * first, unless another process runs its session (Code.InTerminal). A
   * prompt with the clientId of one of the chat's last 256 prompts its log
   * has (EventType.User, EventType.Queued) is that one sent again by a client
   * that did not get its ack: it is acked OK and not sent again; one with the
   * clientId of a prompt still being taken gets that one's ack. */
  Prompt: 'prompt',
  /** Cancels the turn, every permission and question that waits, and the
   * queued messages. */
  Cancel: 'cancel',
  /** Answers the permission Command.request with Command.option, or with
   * Command.cancelled. */
  Permission: 'permission',
  /** Answers the question Command.request with Command.answers, or skips it
   * with Command.cancelled. */
  Answer: 'answer',
  /** Sets the configuration option Command.config (a ConfigOption's id) to
   * Command.value, one of its values: the model, the effort, the mode and the
   * agents' own options. */
  SetConfig: 'set_config',
  /** Withdraws the queued message Command.message before the agent took it. */
  CancelQueued: 'cancel_queued',
  /** Promotes the queued message Command.message to be sent immediately via
   * Command.delivery ('steer' or 'interrupt', defaulting to 'steer'). */
  SteerQueued: 'steer_queued',
  /** Compacts (summarizes) the conversation's context, optionally guided by
   * Command.instructions. */
  Compact: 'compact',
  /** Sets the chat's title to Command.title. */
  Rename: 'rename',
  /** Ends the agent process so that its session can continue in a
   * terminal: the chat is then Chat.handedOff. Refused with Code.Busy while a
   * turn runs. */
  Handoff: 'handoff',
  /** Terminates a running background task or subagent named by Command.task
   * (BackgroundTask.id). */
  StopTask: 'stop_task',
  /** Rewinds an idle chat to just before the EventType.User at Command.seq,
   * optionally restoring file checkpoints (Command.restoreFiles) and
   * immediately sending edited Command.content. */
  Rewind: 'rewind',
} as const;
export type CommandOp = (typeof CommandOp)[keyof typeof CommandOp];

/** What a new chat starts with; left out, each is the agent's default (for
 * mode, HostSettings.defaultMode). Each is a value of the chat's
 * ConfigOption of that category, which the host checks once the agent listed
 * them. */
export interface Options {
  model?: string;
  effort?: string;
  mode?: string;
  /** The models to start with when the agent does not offer model (or none
   * is given), in the order they are tried (at most MAX_START_MODELS): the
   * first the agent lists is used; none of them leaves the agent's own.
   * A model the agent no longer offers never reaches it. */
  models?: string[];
}
/** The permission modes of the host's settings (HostSettings.defaultMode,
 * the setting chat.permissionMode): each adapter maps them to its agent's. */
export const Mode = {
  /** Asks before edits and commands. */
  Default: 'default',
  /** Makes edits in the working directory without asking. */
  AcceptEdits: 'acceptEdits',
  /** Plans first and asks to approve the plan. */
  Plan: 'plan',
  /** Agent's autonomous mode: lets safe actions run, still asks for risky or
   * external actions; collaborating chats auto-approve the host-injected
   * built-in collaboration MCP server. */
  Auto: 'auto',
  /** Asks for nothing: full access. */
  Full: 'full',
} as const;
export type Mode = (typeof Mode)[keyof typeof Mode];

/** The permission modes, Mode.Default first. */
export const MODES = [Mode.Default, Mode.AcceptEdits, Mode.Plan, Mode.Auto, Mode.Full] as const;
/** Per-feature harness compilation outcome reported back to the hub/UI. */
export type HarnessFeature = 'mcp' | 'rules' | 'skills' | 'agents' | 'context_window' | 'auto_compact';
export type HarnessAppliedStatus = 'native' | 'preamble_injected' | 'unsupported';

export interface HarnessAppliedItem {
  feature: HarnessFeature;
  status: HarnessAppliedStatus;
  detail?: string;
}
/** A model offered by an agent kind (Op.Models). */
export interface ModelOption {
  value: string;
  name: string;
  description?: string;
  /** Effort / thought-level values supported by this model, when known. */
  efforts?: string[];
  defaultEffort?: string;
  /** Whether the model accepts image inputs, when known. */
  images?: boolean;
}

/** The kind of a running or recent background task (BackgroundTask.kind). */
export const TaskKind = {
  Shell: 'shell',
  Subagent: 'subagent',
  Monitor: 'monitor',
  Workflow: 'workflow',
  Other: 'other',
} as const;
export type TaskKind = (typeof TaskKind)[keyof typeof TaskKind];

/** The lifecycle state of a background task (BackgroundTask.status). */
export const TaskStatus = {
  Running: 'running',
  Pending: 'pending',
  Completed: 'completed',
  Failed: 'failed',
  Stopped: 'stopped',
} as const;
export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus];

/** A background task or subagent tracked by a live chat session (Chat.tasks). */
export interface BackgroundTask {
  id: string;
  kind: TaskKind;
  status: TaskStatus;
  description: string;
  command?: string;
  agentType?: string;
  /** Tool call id in the conversation timeline that spawned this task. */
  toolCallId?: string;
  parentTaskId?: string;
  /** OS process id, when known. */
  pid?: number;
  /** True when detached/running in the background. */
  backgrounded?: boolean;
  /** True when CommandOp.StopTask can terminate this task. */
  stoppable?: boolean;
  startedAt?: string;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
}

/** A directory the user trusted on the machine (Op.Trusted). */
export interface TrustedFolder {
  cwd: string;
  at: string;
}

/** A chat whose agent process runs or is starting on the chat host
 * (Op.HostStatus). */
export interface HostSessionInfo {
  chat: string;
  kind: string;
  title: string;
  cwd: string;
  sessionId: string;
  state: string;
  status: string;
  pid?: number;
  starting?: boolean;
  idleSince?: string;
  updated: string;
  bytes: number;
  agentVersion?: string;
  /** Workspace identity of the chat, when known. */
  workspaceId?: string;
  /** Managed config version currently applied to the running agent process;
   * omitted when the agent started without managed config. */
  managedVersion?: string;
}
/** Whether an agent kind can be started. */
export interface AgentStatus {
  kind: string;
  available: boolean;
  /** The program's version, when it tells. */
  version?: string;
  /** Why the agent is not available. */
  reason?: string;
}

/** A session an agent kept for a directory. */
export interface Session {
  sessionId: string;
  cwd: string;
  title?: string;
  /** The time of the session's last activity (RFC 3339). */
  updatedAt?: string;
  /** The host's chat that has this session; left out for none. */
  chat?: string;
}

/** The states of a chat (Chat.state). */
export const State = {
  /** The agent is being started and the session made. */
  Starting: 'starting',
  /** The agent process runs; no turn does. */
  Idle: 'idle',
  /** A turn runs. */
  Working: 'working',
  /** A turn waits for a permission or a question nobody answered yet. */
  Waiting: 'waiting',
  /** No agent process (stopped when idle, or by a host that ended); the
   * next prompt resumes the session by its id. */
  Sleeping: 'sleeping',
  /** The agent could not start or ended unexpectedly; Chat.error says why. */
  Failed: 'failed',
  /** The user closed the chat (Op.Close). */
  Closed: 'closed',
  /** No state of a Chat: Op.Watch's last ChatState line of a chat that is no
   * more (Op.Delete, or the host's limits removed it), with Status.Idle. */
  Deleted: 'deleted',
} as const;

/** The statuses of a chat (Chat.status): what notifications and the UIs'
 * dots show, the vocabulary of the agents in terminals. */
export const Status = {
  /** A turn runs (State.Working). */
  Working: 'working',
  /** A permission or a question waits (State.Waiting). */
  Blocked: 'blocked',
  /** A turn ended after what the user saw (Chat.seen), and nobody saw it yet. */
  Done: 'done',
  /** Anything else. */
  Idle: 'idle',
} as const;
/** A conversation with an agent, as the host knows it. */
export interface Chat<K extends string = string> {
  id: string;
  kind: string;
  title: string;
  cwd: string;
  /** The agent's id of the session; "" until it exists. */
  sessionId: string;
  state: string;
  status: string;
  /** Why the chat is in State.Failed. */
  error?: ChatError;
  created: string;
  /** The time of the chat's last stored event (RFC 3339). */
  updated: string;
  /** The sequence number of the chat's last stored event. */
  seq: number;
  /** The last sequence number the user saw (Op.Seen). */
  seen: number;
  /** When the chat was closed (State.Closed, RFC 3339); the host's retention
   * counts from it. */
  closed?: string;
  /** When the chat was archived (Op.Archive, RFC 3339); left out while it is
   * not. The host's retention of an archived chat counts from the later of
   * it and closed. */
  archived?: string;
  /** The session went on in a terminal (Op.Handoff); what it did there is
   * brought into the log when the chat takes a prompt again. */
  handedOff?: boolean;
  /** The chat is a side chat of that chat (Op.Fork with Request.side): a
   * chat of its own in every other way; the chat it names may be gone. */
  sideOf?: string;
  /** Persisted workspace identity (never the managed-config toggle). */
  workspaceId?: string;
  /** Managed config version currently active on the running agent process;
   * omitted when not running or started without managed config. */
  managedVersion?: string;
  /** Effective harness compilation report for the active/last agent start. */
  appliedReport?: HarnessAppliedItem[];
  /** The version of the agent's program. */
  agentVersion?: string;
  /** The session's configuration options with their current values: model,
   * effort, mode and the agent's own. */
  config?: ConfigOption<K>[];
  /** The slash commands the agent offers. */
  commands?: SlashCommand[];
  /** The session's context and cost, once known. */
  usage?: Usage;
  /** Running background tasks and subagents while the agent process is live. */
  tasks?: BackgroundTask[];
  /** What the chat's agent can do. */
  capabilities: Capabilities;
}
/** What Op.Watch tells of a chat. Its state is a chat's, or State.Deleted
 * once the chat is no more. */
export interface ChatState {
  id: string;
  kind: string;
  title: string;
  cwd: string;
  state: string;
  status: string;
  updated: string;
  seq: number;
  seen?: number;
  unread?: boolean;
  stale?: boolean;
  sessionId: string;
  /** The chat was archived (Op.Archive). */
  archived?: boolean;
  /** The chat is a side chat of that chat (Chat.sideOf). */
  sideOf?: string;
  /** Persisted workspace identity of the chat (Chat.workspaceId). */
  workspaceId?: string;
  /** Managed config version currently applied to the running agent process. */
  managedVersion?: string;
}

/** What a chat's agent can do, for the UIs to offer. */
export interface Capabilities {
  /** Prompts may carry image blocks. */
  images: boolean;
  /** CommandOp.Compact. */
  compact: boolean;
  /** CommandOp.Prompt while a turn runs (EventType.Queued). */
  queue: boolean;
  /** The agent plans and asks to approve the plan (PermissionKind.Plan). */
  plan: boolean;
  /** The agent asks the user questions (EventType.Question). */
  questions: boolean;
  /** effort and model: the chat has a ConfigOption of that category. */
  effort: boolean;
  model: boolean;
  /** CommandOp.CancelQueued. */
  cancelQueued: boolean;
  /** Mid-turn steering via Delivery.Steer (CommandOp.Prompt / SteerQueued). */
  steer?: boolean;
  /** CommandOp.StopTask for running background tasks/subagents. */
  stopTask?: boolean;
  /** Native session fork (Op.Fork; host falls back to context-seeded fork when false). */
  fork?: boolean;
  /** CommandOp.Rewind (truncate conversation history to an earlier user turn). */
  rewind?: boolean;
  /** CommandOp.Rewind with restoreFiles: true (file checkpoints). */
  rewindFiles?: boolean;
}

/** The categories of a ConfigOption the UIs know; others are the agents'. */
export const Category = {
  Mode: 'mode',
  Model: 'model',
  ThoughtLevel: 'thought_level',
} as const;

/** The type of a ConfigOption with values to choose from, the only one
 * there is. */
export const CONFIG_SELECT = 'select';

/** A session configuration option, in the shape of the Agent Client
 * Protocol's: the effort is the category thought_level. Values of an
 * agent's grouped options are listed one after the other. */
export interface ConfigOption<K extends string = string> {
  id: string;
  name: string;
  description?: string;
  /** Category.Mode, Category.Model, Category.ThoughtLevel or an agent's own. */
  category?: string;
  type: K;
  currentValue: string;
  options: ConfigValue[];
}

/** A value of a ConfigOption. */
export interface ConfigValue {
  value: string;
  name: string;
  description?: string;
  /** Marks the value of a mode option that gives the agent full access
   * (Mode.Full, an agent's yolo): the host refuses it while
   * HostSettings.allowFull is off. */
  full?: boolean;
}

/** A command the agent takes as a prompt "/<name> ...". */
export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
}

/** A session's context window and cost. */
export interface Usage {
  /** used and size are the context window's tokens in use and in all; size
   * is 0 while unknown. */
  used: number;
  size: number;
  /** The agent's own measure of the context in use, when it gives one; else
   * used/size. */
  percentage?: number;
  /** True after manual compaction until the agent reports fresh context usage. */
  stale?: boolean;
  /** The session's cost so far. */
  cost?: Cost;
  /** The subscription's rate limit windows the agent reports. */
  limits?: Limit[];
}

/** An amount of money. */
export interface Cost {
  amount: number;
  currency: string;
}

/** A rate limit window of the agent's subscription. */
export interface Limit {
  id: string;
  label?: string;
  /** How much of the window's allowance is used, 0 to 100. */
  usedPercent: number;
  /** When the window starts again, in seconds since the epoch; left out when
   * unknown. */
  resetsAt?: number;
  /** The window's length. */
  windowMinutes?: number;
}
/** The hub's settings for a machine's chat host (Op.Configure). A member
 * left out (or 0) means its default. */
export interface HostSettings<M extends string = string> {
  /** An agent process with no turn and nothing waiting for this long is
   * ended; its chat sleeps. */
  idleStopMinutes?: number;
  /** The most agent processes at once; one more ends the one idle the
   * longest. */
  maxLive?: number;
  /** The most chats kept; the oldest closed ones go first. */
  maxChats?: number;
  /** A closed chat is kept this long. */
  retentionDays?: number;
  /** The most bytes of every chat's log together; the oldest closed chats
   * go first. */
  maxTotalBytes?: number;
  /** The most bytes of a chat's log; its oldest events go first. */
  maxChatBytes?: number;
  /** The permission mode of a chat whose Options name none (MODES). */
  defaultMode?: M;
  /** Optional per-agent-kind permission mode overrides (each in MODES);
   * takes precedence over defaultMode when Options.mode is omitted. */
  defaultModes?: Record<string, M>;
  /** Allows full access (Mode.Full, a ConfigValue.full): without it the
   * host refuses a chat or a configuration that asks for it, and a chat that
   * had it starts its agent again in Mode.Default (the notice
   * full_access_off). */
  allowFull?: boolean;
  /** Desired context window cap in tokens (0 / omitted = model native
   * default). Clamped per target model by AgentHarnessCompiler. */
  contextWindowTokens?: number;
  /** Auto-compaction trigger threshold as a ratio of the effective context
   * window (0 / omitted = agent default; 0.1..0.95 when set). */
  autoCompactRatio?: number;
  /** Optional global system instructions layered above workspace managed
   * rules. */
  globalInstructions?: string;
}
/** The types of an Event. */
export const EventType = {
  /** A session update in the shape of the Agent Client Protocol's (the
   * update member of a session/update's params), in Event.update. */
  Update: 'update',
  /** A prompt as the host accepted it, in Event.content, with the page's
   * Event.clientId. */
  User: 'user',
  /** A turn started, ended (Event.stopReason) or failed (Event.error);
   * Event.state is TurnState.Start, End or Error. */
  Turn: 'turn',
  /** The agent asks the permission Event.id, of Event.kind, for
   * Event.toolCall, to be answered with one of Event.options. */
  Permission: 'permission',
  /** The permission Event.id was answered with Event.outcome, by Event.by. */
  PermissionDone: 'permission_done',
  /** The agent asks the user Event.questions, together as the question
   * Event.id. */
  Question: 'question',
  /** The question Event.id was answered with Event.answers, by Event.by; no
   * answers when it was skipped or cancelled. */
  QuestionDone: 'question_done',
  /** A message sent while a turn ran, Event.message with Event.content and
   * the page's Event.clientId, is in Event.state: QueuedState.Waiting, Taken
   * or Cancelled. */
  Queued: 'queued',
  /** The chat is in Event.state now, for Event.error. */
  State: 'state',
  /** The chat as it is now, in Event.chat: once the session exists, and
   * when the host changed what a Chat states. */
  Info: 'info',
  /** Something of the session that is no session update, in Event.method
   * (an extension method, "_<product slug>/<name>", as agentproto's
   * noticeMethod makes them) and Event.params. */
  Notice: 'notice',
  /** The answer to the Command Event.id, with Event.error when it was
   * refused. Acks have no sequence number and are not stored. */
  Ack: 'ack',
  /** The chat's log was rewound/truncated to Event.seq; live clients reload
   * from the truncated head. Never stored. */
  Reset: 'reset',
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];
/** The states of an EventType.Queued. */
export const QueuedState = {
  /** The message waits for the turn to take it. */
  Waiting: 'queued',
  /** The agent took the message, into the running turn or as the next one. */
  Taken: 'taken',
  /** The message was withdrawn (CommandOp.CancelQueued, CommandOp.Cancel)
   * and never reached the agent. */
  Cancelled: 'cancelled',
} as const;

/** The kinds of a permission (Event.kind). */
export const PermissionKind = {
  /** A tool call of another kind. */
  Tool: 'tool',
  /** A command to run. */
  Command: 'command',
  /** A change of files. */
  File: 'file',
  /** The approval of a plan; its options name the mode to go on in (the
   * chat adapters' plan option prefix). */
  Plan: 'plan',
  /** A tool of an MCP server. */
  MCP: 'mcp',
  /** Anything else. */
  Other: 'other',
} as const;
/** The kinds of a PermissionOption. */
export const OptionKind = {
  AllowOnce: 'allow_once',
  AllowAlways: 'allow_always',
  RejectOnce: 'reject_once',
  RejectAlways: 'reject_always',
} as const;

/** An answer a user may give to a permission. */
export interface PermissionOption<K extends string = string> {
  optionId: string;
  name: string;
  /** OptionKind.AllowOnce, AllowAlways, RejectOnce or RejectAlways. */
  kind: K;
}

/** The outcomes of a permission (Outcome.outcome). */
export const OutcomeKind = {
  Selected: 'selected',
  Cancelled: 'cancelled',
} as const;

/** How a permission was answered. */
export interface Outcome<K extends string = string> {
  outcome: K;
  optionId?: string;
}

/** One question of an EventType.Question. */
export interface Question {
  id: string;
  /** A short label of the question (a chip, a tab). */
  header?: string;
  question: string;
  /** More than one option may be chosen. */
  multiSelect?: boolean;
  /** An answer of the user's own words may be given. */
  allowOther?: boolean;
  /** The answer is not to be shown as typed (a password). */
  secret?: boolean;
  /** The user may submit without answering this question. */
  optional?: boolean;
  options?: QuestionOption[];
}

/** An answer to choose. Answers name options by label. */
export interface QuestionOption {
  label: string;
  description?: string;
  /** What choosing it would look like (Markdown). */
  preview?: string;
}
/** The codes of a ChatError. */
export const Code = {
  /** The request, the command or the chat's directory is not what the
   * protocol asks for. */
  BadRequest: 'bad_request',
  /** The host has no such chat. */
  UnknownChat: 'unknown_chat',
  /** The host keeps as many chats as its settings allow and none can go. */
  TooMany: 'too_many',
  /** A turn runs, the chat still starts, or a chat works or waits
   * (Op.Shutdown). */
  Busy: 'busy',
  /** Too many session listings or model probes run at once. */
  ProbeBusy: 'probe_busy',
  /** The agent's program, the session, the permission or the question is
   * not there. */
  NotFound: 'not_found',
  /** The agent did not start or made no session. */
  StartFailed: 'start_failed',
  /** The agent speaks another version of its protocol. */
  Protocol: 'protocol',
  /** The agent wants the user to sign in first. */
  AuthRequired: 'auth_required',
  /** The agent lacks the capability. */
  Unsupported: 'unsupported',
  /** A line longer than MAX_LINE, a prompt over MAX_PROMPT or an image over
   * MAX_IMAGE. */
  TooLarge: 'too_large',
  /** The chat's agent is gone. */
  Ended: 'ended',
  /** The agent answered with an error, or not at all. */
  Failed: 'failed',
  /** Another process of the agent (a terminal's) runs the session; two
   * processes do not write one session. */
  InTerminal: 'in_terminal',
  /** The chat's session went on in a terminal (CommandOp.Handoff) and the
   * command needs its agent process. */
  HandedOff: 'handed_off',
  /** The chat has no agent process (State.Sleeping, State.Closed) and the
   * command needs one; a prompt resumes it. */
  Sleeping: 'sleeping',
  /** The machine's settings do not allow it: full access while
   * HostSettings.allowFull is off. */
  NotAllowed: 'not_allowed',
  /** Op.Trust of a directory that may not be trusted (see Op.Trust). */
  UnsafeFolder: 'unsafe_folder',
  /** The agent's adapter runs on a library the machine does not have and
   * could not get (Claude Code's adapter: Anthropic's
   * Agent SDK, fetched on use). */
  SdkUnavailable: 'sdk_unavailable',
} as const;

/** Why a request, a command, a turn or a chat failed. message is for logs and for a reader who wants the detail;
 * programs go by code. */
export interface ChatError {
  code: string;
  message: string;
  /** The end of what the agent wrote to its standard error, at most
   * MAX_STDERR bytes, for a chat or a turn that failed. It may tell what the
   * agent's environment holds: the host never stores it. It is on the chat's
   * error while the host runs, and on the events that carry an error
   * (EventType.State, EventType.Turn) and the Chat of an EventType.Info as
   * they are sent live; replayed, they have none. */
  stderr?: string;
}
export type OptionKind = (typeof OptionKind)[keyof typeof OptionKind];
export type OutcomeKind = (typeof OutcomeKind)[keyof typeof OutcomeKind];
export type PermissionKind = (typeof PermissionKind)[keyof typeof PermissionKind];
export type QueuedState = (typeof QueuedState)[keyof typeof QueuedState];
export type ChatStatus = (typeof Status)[keyof typeof Status];
export type ChatStateName = Exclude<(typeof State)[keyof typeof State], typeof State.Deleted>;

export const validChatID = (s: unknown): s is string => typeof s === 'string' && /^c[0-9a-f]{16}$/.test(s);

// The permission options the host shows for an agent that has none of its
// own (Claude Code, Codex), by optionId: adapters offer these, and the UIs
// know them.

/** Allows this call. */
export const OPTION_ALLOW_ONCE = 'allow_once';
/** Allows calls like it for the rest of the session, without writing a
 * setting (kind allow_always). */
export const OPTION_ALLOW_SESSION = 'allow_session';
/** Refuses this call. */
export const OPTION_REJECT_ONCE = 'reject_once';
/** Starts the options of a plan's approval (PermissionKind.Plan):
 * "plan:<mode>" approves the plan and goes on in that mode (a MODES value
 * other than plan); OPTION_REJECT_ONCE keeps planning. */
export const OPTION_PLAN_PREFIX = 'plan:';

/** The option that approves a plan and goes on in mode. */
export const planOption = (mode: string): string => OPTION_PLAN_PREFIX + mode;
