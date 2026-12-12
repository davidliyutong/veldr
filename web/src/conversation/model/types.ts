// The conversation's types: ACP's session updates, the chat host's events
// and what a session carries (its options, commands, limits, tasks and
// capabilities: chatproto's, which the chat plugin's protocol relays), the
// items they reduce to, and the empty conversation.
import { APP_SLUG } from '../../brand';

// ---- ACP v1 ----

export interface Annotations {
  audience?: ('user' | 'assistant')[];
  priority?: number;
  lastModified?: string;
}

export interface TextContent {
  type: 'text';
  text: string;
  annotations?: Annotations;
}
export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
  uri?: string;
  annotations?: Annotations;
}
export interface AudioContent {
  type: 'audio';
  data: string;
  mimeType: string;
  annotations?: Annotations;
}
export interface ResourceLink {
  type: 'resource_link';
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
  annotations?: Annotations;
}
export interface TextResourceContents {
  uri: string;
  text: string;
  mimeType?: string;
}
export interface BlobResourceContents {
  uri: string;
  blob: string;
  mimeType?: string;
}
export interface EmbeddedResource {
  type: 'resource';
  resource: TextResourceContents | BlobResourceContents;
  annotations?: Annotations;
}
/** A content block. A block of another type may come from a newer agent:
 * readers go by `type` and pass over the ones they do not know. */
export type ContentBlock = TextContent | ImageContent | AudioContent | ResourceLink | EmbeddedResource;

export const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];
/** A tool call's status; cancelled is ACP v2's. */
export const TOOL_STATUSES = ['pending', 'in_progress', 'completed', 'failed', 'cancelled'] as const;
export type ToolStatus = (typeof TOOL_STATUSES)[number];

export interface ToolCallLocation {
  path: string;
  line?: number | null;
}

/** A diff as ACP v1 has it: one file's text before and after (oldText
 * null or absent for a new file). */
export interface DiffV1 {
  type: 'diff';
  path: string;
  oldText?: string | null;
  newText: string;
}
/** A change of a v2 diff. */
export interface DiffChange {
  operation: 'add' | 'delete' | 'modify' | 'move' | 'copy';
  path: string;
  oldPath?: string;
  fileType?: 'text' | 'binary' | 'directory' | 'symlink';
  mimeType?: string;
}
/** A diff as ACP v2 has it: the files changed, and the patch. */
export interface DiffV2 {
  type: 'diff';
  changes: DiffChange[];
  patch?: { format: string; text: string };
}
export type ToolDiff = DiffV1 | DiffV2;

export type ToolCallContent = { type: 'content'; content: ContentBlock } | ToolDiff | { type: 'terminal'; terminalId: string };

/** Whether a diff is v2's (changes and a patch) rather than v1's. */
export const isDiffV2 = (d: ToolDiff): d is DiffV2 => Array.isArray((d as DiffV2).changes);

export const PLAN_STATUSES = ['pending', 'in_progress', 'completed'] as const;

export interface PlanEntry {
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: (typeof PLAN_STATUSES)[number];
}

export interface AvailableCommand {
  name: string;
  description: string;
  input?: { hint: string } | null;
}

export interface Cost {
  amount: number;
  currency: string;
}

interface Chunk {
  content: ContentBlock;
  /** The message the chunk belongs to, when the agent says. */
  messageId?: string;
}
export interface UserMessageChunk extends Chunk {
  sessionUpdate: 'user_message_chunk';
}
export interface AgentMessageChunk extends Chunk {
  sessionUpdate: 'agent_message_chunk';
}
export interface AgentThoughtChunk extends Chunk {
  sessionUpdate: 'agent_thought_chunk';
}
export type MessageChunk = UserMessageChunk | AgentMessageChunk | AgentThoughtChunk;
export interface ToolCall {
  sessionUpdate: 'tool_call';
  toolCallId: string;
  title: string;
  kind?: ToolKind;
  status?: ToolStatus;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
}
export interface ToolCallUpdate {
  sessionUpdate: 'tool_call_update';
  toolCallId: string;
  title?: string | null;
  kind?: ToolKind | null;
  status?: ToolStatus | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}
export interface PlanUpdate {
  sessionUpdate: 'plan';
  entries: PlanEntry[];
}
export interface AvailableCommandsUpdate {
  sessionUpdate: 'available_commands_update';
  availableCommands: AvailableCommand[];
}
export interface CurrentModeUpdate {
  sessionUpdate: 'current_mode_update';
  currentModeId: string;
}
export interface ConfigOptionUpdate {
  sessionUpdate: 'config_option_update';
  configOptions: unknown[];
}
export interface SessionInfoUpdate {
  sessionUpdate: 'session_info_update';
  title?: string | null;
  updatedAt?: string | null;
}
/** How much of the context window the session uses, and its cost so far. */
export interface UsageUpdate {
  sessionUpdate: 'usage_update';
  used: number;
  size: number;
  cost?: Cost | null;
}

export type KnownSessionUpdate =
  | MessageChunk
  | ToolCall
  | ToolCallUpdate
  | PlanUpdate
  | AvailableCommandsUpdate
  | CurrentModeUpdate
  | ConfigOptionUpdate
  | SessionInfoUpdate
  | UsageUpdate;
export type SessionUpdateKind = KnownSessionUpdate['sessionUpdate'];
/** The update member of a session/update notification; an update of a kind
 * this version does not know is tolerated (isUpdate tells them apart). */
export type SessionUpdate = KnownSessionUpdate | { sessionUpdate: string; [key: string]: unknown };

/** Whether an update is of a kind, typed as that kind. */
export function isUpdate<K extends SessionUpdateKind>(
  u: SessionUpdate | undefined,
  kind: K,
): u is Extract<KnownSessionUpdate, { sessionUpdate: K }> {
  return !!u && u.sessionUpdate === kind;
}

export type StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

export interface PermissionOutcome {
  outcome: 'selected' | 'cancelled';
  optionId?: string;
}

// ---- events ----

/** The types of an event: update, user, turn and notice come from
 * transcripts and the chat host alike; the others from the chat host
 * only. */
export type ChatEventType =
  | 'update'
  | 'user'
  | 'turn'
  | 'notice'
  | 'state'
  | 'permission'
  | 'permission_done'
  | 'question'
  | 'question_done'
  | 'queued'
  | 'queue'
  | 'info'
  | 'ack';

/** What a permission is asked for (chatproto.Permission*): plan is the
 * approval of a plan, whose options name the mode to go on in
 * (PLAN_OPTION_PREFIX). */
export const PERMISSION_KINDS = ['tool', 'command', 'file', 'plan', 'mcp', 'other'] as const;
export type PermissionKind = (typeof PERMISSION_KINDS)[number];

/** An answer to choose for a question; answers name options by label. */
export interface QuestionOption {
  label: string;
  description?: string;
  /** What choosing it would look like (Markdown). */
  preview?: string;
}

/** A question the agent asks the user (chatproto.Question). */
export interface Question {
  id: string;
  /** A short label of the question. */
  header?: string;
  question: string;
  /** More than one option may be chosen. */
  multiSelect?: boolean;
  /** An answer of the user's own words may be given. */
  allowOther?: boolean;
  /** The answer is not shown as typed. */
  secret?: boolean;
  /** Submitting without answering this question is allowed. */
  optional?: boolean;
  options?: QuestionOption[];
}

/** Where a message sent while a turn ran is (chatproto.Queued*): waiting,
 * taken by the agent, or withdrawn before it reached it. */
export type QueuedState = 'queued' | 'taken' | 'cancelled';

/** Why something failed, by its code. */
export interface ChatError {
  code: string;
  message: string;
  stderr?: string;
}

/** An event of a conversation.
 *
 * The chat host's are stored (with a seq) or live: a live event (live) is
 * an increment of an item being streamed, without a seq, never stored.
 * Once an item is complete, or changes otherwise, a stored event carries
 * its whole content under the same item, which replaces what was taken
 * live for it (a stored notice under the item, when the host left the
 * item out, too); after attaching again, items that only have live
 * increments are dropped; once the turn ended, what arrived live and no
 * stored state followed stays as it is. */
export interface ChatEvent {
  /** Its place in the conversation. None for a live event and an ack. */
  seq?: number;
  t: ChatEventType;
  /** RFC 3339. */
  at?: string;
  /** The permission's (permission, permission_done), the question's
   * (question, question_done) or the command's (ack). */
  id?: string;
  /** A streaming increment (text, a thought, a tool's input, a command's
   * output). */
  live?: boolean;
  /** The id of the item an update belongs to: a message, a thought, a
   * tool call. */
  item?: string;
  /** The tool call id of the subagent the event belongs to; none for the
   * main agent's. */
  parent?: string;
  /** update */
  update?: SessionUpdate;
  /** user, queued: the prompt's content blocks. */
  content?: ContentBlock[];
  /** user, queued: the page's id of the message. */
  clientId?: string;
  /** queued: the host's id of the message. */
  message?: string;
  /** queued (waiting): the agent has the message already, steered into
   * the running turn. */
  steered?: boolean;
  /** queue: the digest of an entry's text, by which its removal names it. */
  key?: string;
  /** turn: start, end or error; state: the chat's; queued: the message's
   * (QueuedState). */
  state?: string;
  stopReason?: StopReason | string;
  error?: ChatError;
  /** permission: its kind, what is asked about and the answers to choose
   * from. */
  kind?: PermissionKind;
  toolCall?: Omit<ToolCallUpdate, 'sessionUpdate'>;
  options?: PermissionOption[];
  /** permission_done: how it was answered; permission_done and
   * question_done: by whom (user, cancel, ended). */
  outcome?: PermissionOutcome;
  by?: string;
  /** question: what is asked. */
  questions?: Question[];
  /** question: non-blocking async question that survives turn end. */
  async?: boolean;
  /** question: auto-resolution timeout in ms, when the agent reports one. */
  autoResolutionMs?: number;
  /** question_done: the answers by question id (option labels or the
   * user's own words); none when it was skipped or cancelled. */
  answers?: Record<string, string[]>;
  /** info: the chat as it is now. */
  chat?: Record<string, unknown>;
  /** notice */
  method?: string;
  params?: unknown;
}

/** What a source says when what it gave so far no longer holds (another
 * file, another session, or a rewind reset): the view starts over. */
export interface ResetEvent {
  t: 'reset';
  seq?: number;
}
/** What a source says when it attached again after losing its connection:
 * the stored events it gives next follow those it gave, but live increments
 * may have been lost, so what only arrived live is dropped (an item that
 * has only live increments goes; one with a stored state goes back to it). */
export interface ReattachEvent {
  t: 'reattach';
}
export type SourceEvent = ChatEvent | ResetEvent | ReattachEvent;

// ---- what a session carries (chatproto) ----

/** A value of a configuration option. */
export interface ConfigValue {
  value: string;
  name: string;
  description?: string;
  /** Choosing it gives the agent full access (the mode full or the
   * agent's own equivalent, as Kimi's yolo): a read-only page may not, and
   * the chat host refuses it (not_allowed) while the machine's setting
   * chat.allowFullAccess (HostSettings.allowFull) is off. */
  full?: boolean;
}

/** A session configuration option (chatproto.ConfigOption), as ACP's: the
 * model, the effort (thought_level), the mode and the agents' own. */
export interface ConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: 'select';
  currentValue: string;
  options: ConfigValue[];
}

/** A slash command the agent takes ("/<name> ..."). */
export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
}

/** A rate limit window of the agent's subscription. */
export interface Limit {
  id: string;
  label?: string;
  /** 0 to 100. */
  usedPercent: number;
  /** Seconds since the epoch. */
  resetsAt?: number;
  windowMinutes?: number;
}

/** How a prompt sent while a turn runs is delivered (chatproto.Delivery). */
export const DELIVERIES = ['queue', 'steer', 'interrupt'] as const;
export type Delivery = (typeof DELIVERIES)[number];

/** The kind of a running or recent background task (chatproto.TaskKind). */
export const TASK_KINDS = ['shell', 'subagent', 'monitor', 'workflow', 'other'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** The lifecycle state of a background task (chatproto.TaskStatus). */
export const TASK_STATUSES = ['running', 'pending', 'completed', 'failed', 'stopped'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** A background task or subagent tracked by a live chat session (chatproto.BackgroundTask). */
export interface BackgroundTask {
  id: string;
  kind: TaskKind;
  status: TaskStatus;
  description: string;
  command?: string;
  agentType?: string;
  toolCallId?: string;
  parentTaskId?: string;
  pid?: number;
  backgrounded?: boolean;
  stoppable?: boolean;
  startedAt?: string;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
}

/** What a chat's agent can do. */
export interface Capabilities {
  images: boolean;
  compact: boolean;
  queue: boolean;
  plan: boolean;
  questions: boolean;
  effort: boolean;
  model: boolean;
  cancelQueued: boolean;
  /** Mid-turn steering via Delivery.Steer (prompt / steer_queued). */
  steer?: boolean;
  /** Terminate individual running background tasks/subagents (stop_task). */
  stopTask?: boolean;
  /** Native session fork (Op.Fork; host falls back to context-seeded fork when false). */
  fork?: boolean;
  /** Truncate/rewind conversation history to an earlier user turn (rewind). */
  rewind?: boolean;
  /** Restore file edits/checkpoints on rewind (Claude with checkpointing). */
  rewindFiles?: boolean;
}

// ---- limits and names (chatproto, adapters) ----

/** The most content a prompt carries: the JSON of its blocks, in bytes. */
export const MAX_PROMPT = 8 << 20;
/** The most bytes of an image of a prompt, decoded. */
export const MAX_IMAGE = 5 << 20;
/** The permission options the host shows for an agent without its own. */
export const OPTION_ALLOW_ONCE = 'allow_once';
export const OPTION_ALLOW_SESSION = 'allow_session';
export const OPTION_REJECT_ONCE = 'reject_once';
/** A plan's approval: plan:<mode> approves it and goes on in that mode. */
export const PLAN_OPTION_PREFIX = 'plan:';
/** The categories of configuration options the view offers selectors for. */
export const CATEGORY_MODE = 'mode';
export const CATEGORY_MODEL = 'model';
export const CATEGORY_THOUGHT_LEVEL = 'thought_level';
/** The permission modes of the chat host (chatproto.Modes). */
export const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'full'] as const;

/** The method of a notice: an ACP extension method, `_<slug>/<name>`
 * (agentproto.NoticeMethod). */
export const noticeMethod = (name: string): string => `_${APP_SLUG}/${name}`;

/** The notices of a transcript, by name. */
export const NOTICES = {
  compacted: noticeMethod('compacted'),
  command: noticeMethod('command'),
  /** params: {message, willRetry?}: willRetry when the agent tries again. */
  error: noticeMethod('error'),
  /** A line of the transcript too long to read was passed over. */
  skipped: noticeMethod('skipped'),
  /** The agent switched models mid-session (params: {model}). */
  model: noticeMethod('model'),
} as const;

/** The notices of the chat host and its adapters, by name. */
export const CHAT_NOTICES = {
  /** The agent began to compact the context; compacted follows. No item:
   * the view says so while the turn works. */
  compacting: noticeMethod('compacting'),
  /** The session went on in a terminal (handoff). */
  handedOff: noticeMethod('handed_off'),
  /** The agent was started again (params: {mode?}): to switch to a
   * permission mode it takes only at its start. */
  restarted: noticeMethod('restarted'),
  /** What follows was imported from the agent's own record of the session
   * (params: {lossy?}: parts may differ or be missing). */
  imported: noticeMethod('imported'),
  /** The agent started without the project's own settings (its hooks, MCP
   * servers and instructions): nothing trusts the folder (params: {cwd}).
   * The view offers to trust it (ChatSource.trust). */
  untrustedFolder: noticeMethod('untrusted_folder'),
  /** The chat had full access, which the machine's settings no longer
   * allow: its agent started in the default mode (params: {mode}). */
  fullAccessOff: noticeMethod('full_access_off'),
  /** The chat was forked from an earlier conversation. */
  forked: noticeMethod('forked'),
  /** The chat was switched from another agent with transferred context
   * (params: {fromKind?, fromChat?, fromSeq?, injection?, totalTurns?, keptTurns?, omittedTurns?, estimatedTokens?}). */
  switched: noticeMethod('switched'),
  /** The conversation was rewound to an earlier user turn (params: {restoreFiles?}). */
  rewound: noticeMethod('rewound'),
} as const;

/** The notice the view adds when a turn ends for another reason than the
 * agent's being done (params: {stopReason}). */
export const STOPPED = noticeMethod('stopped');

/** The stop reasons of a turn the view tells the user about (STOPPED). */
export const NOTABLE_STOPS = ['cancelled', 'max_tokens', 'max_turn_requests', 'refusal'] as const;

// ---- conversation items and state ----

/** An async follow-up question attached to an agent message (Codex
 * AgentMessageThreadItem.questions, stored in `_meta.<slug>.questions`). */
export interface AsyncFollowUpQuestion {
  title: string;
  options?: string[];
}

export interface MessageItem {
  kind: 'message';
  id: string;
  role: 'user' | 'agent';
  content: ContentBlock[];
  /** Journal sequence number of a stored user message (for rewind / fork-from-here). */
  seq?: number;
  /** Message delivery mode when annotated by the adapter (e.g. 'async'). */
  delivery?: string;
  /** Follow-up questions attached to an agent message for history replay. */
  followUpQuestions?: AsyncFollowUpQuestion[];
  /** Its text is still arriving (live increments): the view draws it a
   * part at a time until its stored event gives it whole. */
  live?: boolean;
  at?: string;
}
export interface ThoughtItem {
  kind: 'thought';
  id: string;
  content: ContentBlock[];
  /** The tokens the agent thought, as it estimates them: for a thought
   * whose text it keeps to itself (`_meta.<slug>.estimatedTokens`). */
  estimatedTokens?: number;
  live?: boolean;
  at?: string;
}
export interface ToolItem {
  kind: 'tool';
  /** The tool call's id in the tool calls' own namespace (toolItemId):
   * `tool:<toolCallId>`. */
  id: string;
  title: string;
  toolKind?: ToolKind;
  status?: ToolStatus;
  content: ToolCallContent[];
  locations: ToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** The tool call's `_meta`, ACP's member for extensions: under the
   * product's slug, a command's exitCode and whether it was interrupted. */
  meta?: Record<string, unknown>;
  /** The conversation of the subagent the call runs (events whose parent
   * is the call's id), reduced as a conversation of its own. */
  sub?: Conversation;
  at?: string;
}
export interface PlanItem {
  kind: 'plan';
  id: string;
  entries: PlanEntry[];
  at?: string;
}
export interface NoticeItem {
  kind: 'notice';
  id: string;
  method: string;
  params?: unknown;
  at?: string;
}
/** A permission the agent asked for: what (call), of which kind, the
 * answers to choose from, and once answered how and by whom. */
export interface PermissionItem {
  kind: 'permission';
  id: string;
  /** The host's id of the permission, which an answer names. */
  request: string;
  permission: PermissionKind;
  /** The tool call it is asked for. */
  call: ToolItem;
  options: PermissionOption[];
  /** The subagent's tool call that asked; none for the main agent. */
  parent?: string;
  /** Set once answered (permission_done). */
  outcome?: PermissionOutcome;
  /** Who answered: user, cancel (the turn was cancelled), ended. */
  by?: string;
  at?: string;
}
/** Questions the agent asked the user together. */
export interface QuestionItem {
  kind: 'question';
  id: string;
  request: string;
  questions: Question[];
  parent?: string;
  /** Non-blocking async question (stays interactive across turn end without blocking composer). */
  async?: boolean;
  /** Auto-resolution timeout in ms, when reported by the agent. */
  autoResolutionMs?: number;
  /** Correlated agent message item key (`ev.item`) to suppress duplicate inline follow-up questions. */
  sourceItem?: string;
  /** Answered or skipped (question_done). */
  done?: boolean;
  /** The answers by question id; none when skipped or cancelled. */
  answers?: Record<string, string[]>;
  by?: string;
  at?: string;
}
/** What the view shows, in order; an item is replaced by one of its id. */
export type Item = MessageItem | ThoughtItem | ToolItem | PlanItem | NoticeItem | PermissionItem | QuestionItem;

/** The context window, cost and the subscription's limits (usage_update,
 * the chat's usage); size 0 while it is not known. */
export interface Usage {
  used: number;
  size: number;
  /** The agent's own measure of the context in use, 0 to 100. */
  percentage?: number;
  /** True after compaction until the agent reports fresh usage. */
  stale?: boolean;
  cost?: Cost;
  limits?: Limit[];
}

/** A message sent while a turn ran, waiting for the agent to take it. */
export interface QueuedMessage {
  /** The host's id, which cancelling it names. */
  message: string;
  clientId?: string;
  content: ContentBlock[];
  at?: string;
  /** It went to the agent already, which takes it into the running turn
   * at its next step: it cannot be steered again (ChatEvent.steered). */
  steered?: boolean;
}

/** An entry of an agent's own queue of the messages sent while it works,
 * as its transcript tells it (queue events; the terminal preview's): the
 * user's has its text, the program's own (a task's notification) none. */
export interface AgentQueued {
  key?: string;
  content?: ContentBlock[];
  at?: string;
}

/** The operations of a queue event (agentproto QueueOp). */
export const QUEUE_OPS = ['enqueue', 'dequeue', 'remove', 'clear'] as const;

/** What the chat states (an info event's chat), each member checked. */
export interface ChatInfo {
  title?: string;
  cwd?: string;
  state?: string;
  status?: string;
  error?: ChatError;
  handedOff?: boolean;
  agentVersion?: string;
  config: ConfigOption[];
  commands: SlashCommand[];
  usage?: Usage;
  tasks?: BackgroundTask[];
  capabilities: Capabilities;
}

/** The capabilities of a chat nobody told of: none. */
export const NO_CAPABILITIES: Capabilities = Object.freeze({
  images: false,
  compact: false,
  queue: false,
  plan: false,
  questions: false,
  effort: false,
  model: false,
  cancelQueued: false,
  steer: false,
  stopTask: false,
  fork: false,
  rewind: false,
  rewindFiles: false,
});

export interface Conversation {
  items: Item[];
  /** An item's index in items, by its id. A state shares this index with
   * the states reduced from it, which may have added ids at indexes beyond
   * its own items: an entry holds for a state when it is below
   * items.length (itemById). */
  byId: Record<string, number>;
  usage?: Usage;
  title?: string;
  turn: 'idle' | 'working';
  /** Events and updates of kinds the view does not show. */
  unknown: number;
  /** What the chat states (info events). */
  chat?: ChatInfo;
  /** The chat's state (chatproto.State*: state and info events), and why
   * it failed. */
  state?: string;
  stateError?: ChatError;
  /** Messages waiting for the agent, in the order sent. */
  queued?: QueuedMessage[];
  /** The agent's own queue as its transcript tells it (queue events), in
   * its order: what it took or dropped before is gone. */
  agentQueue?: AgentQueued[];
  /** The host's ids of messages taken or withdrawn that were not waiting
   * here (queued on an earlier page): a page of earlier events no longer
   * has them waiting (join), the latest MAX_LIST.queued. */
  dequeued?: string[];
  /** What the agent does in the current turn besides its items. */
  activity?: 'compacting';
  /** The live overlay: for each item that took live increments since its
   * last stored state, that state (null: it has none, it only arrived
   * live). A stored event for the item, or a reattach, puts it back. */
  live?: Record<string, Item | null>;
  // What the reducer keeps of the events it took, for those that follow
  // and for a page of earlier ones (prepend).
  /** The lowest and the highest seq taken. */
  first?: number;
  last?: number;
  /** Where in items the current turn starts. */
  turnStart?: number;
  /** Where in items the first turn whose start was taken starts. */
  head?: number;
  /** A turn's start or end was taken. */
  turnSeen?: boolean;
  /** The id of the current turn's plan. */
  plan?: string;
  /** The first item was begun by a chunk without a message id: the last
   * item of its kind of an earlier page continues into it. */
  open?: boolean;
}

export function emptyConversation(): Conversation {
  return { items: [], byId: {}, turn: 'idle', unknown: 0 };
}
