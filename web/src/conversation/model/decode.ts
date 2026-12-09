// Wire/transcript event decoding, type guards, metadata extraction, and block/tool normalization.
import { APP_SLUG } from '../../brand';
import type {
  BackgroundTask,
  Capabilities,
  ConfigOption,
  ConfigValue,
  Limit,
  SlashCommand,
  TaskKind,
  TaskStatus,
} from '../../plugins/chat/protocol';
import type { TaskMeta } from '../source';
import {
  CHAT_NOTICES,
  NO_CAPABILITIES,
  NOTICES,
  PLAN_STATUSES,
  STOPPED,
  TOOL_KINDS,
  TOOL_STATUSES,
  type AsyncFollowUpQuestion,
  type ChatError,
  type ChatInfo,
  type ContentBlock,
  type Cost,
  type Item,
  type MessageItem,
  type PermissionOption,
  type PlanEntry,
  type Question,
  type QuestionOption,
  type ToolCall,
  type ToolCallContent,
  type ToolCallLocation,
  type ToolCallUpdate,
  type ToolItem,
  type ToolKind,
  type ToolStatus,
  type Usage,
} from './types';

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A member of an event read as text: a string, else nothing. */
export const asText = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** A member read as text that is not empty. */
export const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** A content block: an object with a type, and a text block's text a
 * string. */
export const isBlock = (b: unknown): b is ContentBlock =>
  isObject(b) && typeof b.type === 'string' && (b.type !== 'text' || typeof b.text === 'string');

/** The text of content blocks, joined; what is no text block is passed
 * over (also in a list a machine sent, not yet checked). */
export function blocksText(blocks: readonly ContentBlock[]): string {
  let s = '';
  for (const b of blocks) if (isObject(b) && b.type === 'text' && typeof b.text === 'string') s += b.text;
  return s;
}

export const isToolKind = (k: unknown): k is ToolKind => typeof k === 'string' && (TOOL_KINDS as readonly string[]).includes(k);
export const isToolStatus = (s: unknown): s is ToolStatus => typeof s === 'string' && (TOOL_STATUSES as readonly string[]).includes(s);
export const settled = (s: ToolStatus | undefined) => s === 'completed' || s === 'failed' || s === 'cancelled';

/** A tool call's content of a type the view knows: a content block, a diff
 * (v1's texts, v2's changes, or a patch) or a terminal. */
export function isToolContent(x: unknown): x is ToolCallContent {
  if (!isObject(x)) return false;
  switch (x.type) {
    case 'content':
      return isBlock(x.content);
    case 'diff':
      return typeof x.newText === 'string' || Array.isArray(x.changes) || (isObject(x.patch) && typeof x.patch.text === 'string');
    case 'terminal':
      return typeof x.terminalId === 'string';
    default:
      return false;
  }
}

export const isLocation = (l: unknown): l is ToolCallLocation =>
  isObject(l) && typeof l.path === 'string' && l.path !== '' && (l.line == null || typeof l.line === 'number');

/** Plan entries as the view shows them: an entry without text is dropped,
 * an unknown status or priority is pending or medium. */
export function planEntries(entries: readonly unknown[]): PlanEntry[] {
  const out: PlanEntry[] = [];
  for (const e of entries) {
    if (!isObject(e) || typeof e.content !== 'string') continue;
    const status = (PLAN_STATUSES as readonly unknown[]).includes(e.status) ? (e.status as PlanEntry['status']) : 'pending';
    const priority = e.priority === 'high' || e.priority === 'low' ? e.priority : 'medium';
    out.push({ content: e.content, priority, status });
  }
  return out;
}

export const isCost = (c: unknown): c is Cost =>
  isObject(c) && typeof c.amount === 'number' && Number.isFinite(c.amount) && typeof c.currency === 'string';
export const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

// ---- what the chat host states, read from what a machine sent ----

/** The most of a list a machine sends the view keeps: configuration
 * options, their values, commands, limit windows, questions and their
 * options, permission options, queued messages. */
export const MAX_LIST = {
  config: 64,
  values: 256,
  commands: 500,
  limits: 16,
  questions: 16,
  options: 64,
  queued: 100,
  tasks: 64,
  agentQueue: 256,
} as const;

const TASK_KINDS_SET: ReadonlySet<string> = new Set(['shell', 'subagent', 'monitor', 'workflow', 'other']);
const TASK_STATUSES_SET: ReadonlySet<string> = new Set(['running', 'pending', 'completed', 'failed', 'stopped']);

function readTask(v: unknown): BackgroundTask | undefined {
  if (!isObject(v) || !nonEmpty(v.id)) return undefined;
  const kind: TaskKind = typeof v.kind === 'string' && TASK_KINDS_SET.has(v.kind) ? (v.kind as TaskKind) : 'other';
  const status: TaskStatus = typeof v.status === 'string' && TASK_STATUSES_SET.has(v.status) ? (v.status as TaskStatus) : 'running';
  const out: BackgroundTask = { id: v.id as string, kind, status, description: asText(v.description) ?? '' };
  const command = nonEmpty(v.command);
  if (command) out.command = command;
  const agentType = nonEmpty(v.agentType);
  if (agentType) out.agentType = agentType;
  const toolCallId = nonEmpty(v.toolCallId);
  if (toolCallId) out.toolCallId = toolCallId;
  const parentTaskId = nonEmpty(v.parentTaskId);
  if (parentTaskId) out.parentTaskId = parentTaskId;
  const pid = count(v.pid);
  if (pid !== undefined && pid > 0 && Number.isInteger(pid)) out.pid = pid;
  if (v.backgrounded === true) out.backgrounded = true;
  if (v.stoppable === true) out.stoppable = true;
  else if (v.stoppable === false) out.stoppable = false;
  const startedAt = nonEmpty(v.startedAt);
  if (startedAt) out.startedAt = startedAt;
  const tokens = count(v.tokens);
  if (tokens !== undefined) out.tokens = tokens;
  const toolUses = count(v.toolUses);
  if (toolUses !== undefined) out.toolUses = toolUses;
  const durationMs = count(v.durationMs);
  if (durationMs !== undefined) out.durationMs = durationMs;
  return out;
}

export function readError(e: unknown): ChatError | undefined {
  if (!isObject(e)) return undefined;
  const code = asText(e.code) ?? '';
  const message = asText(e.message) ?? '';
  if (!code && !message) return undefined;
  const stderr = asText(e.stderr);
  return stderr ? { code, message, stderr } : { code, message };
}

function readValue(v: unknown): ConfigValue | undefined {
  if (!isObject(v) || typeof v.value !== 'string') return undefined;
  const out: ConfigValue = { value: v.value, name: asText(v.name) || v.value };
  const d = asText(v.description);
  if (d) out.description = d;
  if (v.full === true) out.full = true;
  return out;
}

function readConfig(o: unknown): ConfigOption | undefined {
  if (!isObject(o) || !nonEmpty(o.id) || o.type !== 'select' || !Array.isArray(o.options)) return undefined;
  const options = o.options.slice(0, MAX_LIST.values).flatMap((v) => readValue(v) ?? []);
  const out: ConfigOption = {
    id: o.id as string,
    name: asText(o.name) || (o.id as string),
    type: 'select',
    currentValue: asText(o.currentValue) ?? '',
    options,
  };
  const d = asText(o.description);
  if (d) out.description = d;
  const c = asText(o.category);
  if (c) out.category = c;
  return out;
}

function readCommand(c: unknown): SlashCommand | undefined {
  if (!isObject(c)) return undefined;
  const name = asText(c.name)?.replace(/^\//, '').trim();
  if (!name || /\s/.test(name)) return undefined;
  const out: SlashCommand = { name };
  const d = asText(c.description);
  if (d) out.description = d;
  const h = asText(c.argumentHint);
  if (h) out.argumentHint = h;
  return out;
}

function readLimit(l: unknown): Limit | undefined {
  if (!isObject(l) || !nonEmpty(l.id)) return undefined;
  const used = count(l.usedPercent);
  if (used === undefined) return undefined;
  const out: Limit = { id: l.id as string, usedPercent: Math.min(100, used) };
  const label = asText(l.label);
  if (label) out.label = label;
  const resets = count(l.resetsAt);
  if (resets) out.resetsAt = resets;
  const minutes = count(l.windowMinutes);
  if (minutes) out.windowMinutes = minutes;
  return out;
}

/** A chat's usage, read from what a machine sent; undefined when it has
 * no count of tokens. */
export function readUsage(u: unknown): Usage | undefined {
  if (!isObject(u)) return undefined;
  const used = count(u.used);
  if (used === undefined) return undefined;
  const out: Usage = { used, size: count(u.size) ?? 0 };
  const pct = count(u.percentage);
  if (pct !== undefined && pct > 0) out.percentage = Math.min(100, pct);
  if (u.stale === true) out.stale = true;
  if (isCost(u.cost)) out.cost = { amount: u.cost.amount, currency: u.cost.currency };
  if (Array.isArray(u.limits)) {
    const limits = u.limits.slice(0, MAX_LIST.limits).flatMap((l) => readLimit(l) ?? []);
    if (limits.length) out.limits = limits;
  }
  return out;
}

function readCapabilities(c: unknown): Capabilities {
  if (!isObject(c)) return NO_CAPABILITIES;
  const out = { ...NO_CAPABILITIES };
  for (const k of Object.keys(out) as (keyof Capabilities)[]) out[k] = c[k] === true;
  return out;
}

/** What a chat states (chatproto.Chat), each member checked; undefined for
 * what is no object. */
export function readChat(chat: unknown): ChatInfo | undefined {
  if (!isObject(chat)) return undefined;
  const out: ChatInfo = {
    config: Array.isArray(chat.config) ? chat.config.slice(0, MAX_LIST.config).flatMap((o) => readConfig(o) ?? []) : [],
    commands: Array.isArray(chat.commands) ? chat.commands.slice(0, MAX_LIST.commands).flatMap((c) => readCommand(c) ?? []) : [],
    capabilities: readCapabilities(chat.capabilities),
  };
  for (const k of ['title', 'cwd', 'state', 'status', 'agentVersion'] as const) {
    const v = asText(chat[k]);
    if (v) out[k] = v;
  }
  const error = readError(chat.error);
  if (error) out.error = error;
  if (chat.handedOff === true) out.handedOff = true;
  const usage = readUsage(chat.usage);
  if (usage) out.usage = usage;
  if (Array.isArray(chat.tasks)) {
    const tasks = chat.tasks.slice(0, MAX_LIST.tasks).flatMap((t) => readTask(t) ?? []);
    if (tasks.length) out.tasks = tasks;
  }
  return out;
}

/** The configuration option of a category the chat has, when it offers
 * a choice (two values or more). */
export function configOf(chat: ChatInfo | undefined, category: string): ConfigOption | undefined {
  const o = chat?.config.find((x) => x.category === category);
  return o && o.options.length > 1 ? o : undefined;
}

/** A question's id, which names its answer in a record: not a member every
 * object has (__proto__, constructor, toString…). */
const questionId = (id: unknown): id is string => !!nonEmpty(id) && !Object.hasOwn(Object.prototype, id as string);

export function readQuestion(q: unknown): Question | undefined {
  if (!isObject(q) || !questionId(q.id)) return undefined;
  const text = nonEmpty(q.question);
  const header = nonEmpty(q.header);
  if (!text && !header) return undefined;
  const out: Question = { id: q.id as string, question: text ?? header! };
  if (header && text) out.header = header;
  if (q.multiSelect === true) out.multiSelect = true;
  if (q.allowOther === true) out.allowOther = true;
  if (q.secret === true) out.secret = true;
  if (q.optional === true) out.optional = true;
  if (Array.isArray(q.options)) {
    const options = q.options.slice(0, MAX_LIST.options).flatMap((o): QuestionOption[] => {
      if (!isObject(o) || !nonEmpty(o.label)) return [];
      const opt: QuestionOption = { label: o.label as string };
      const d = asText(o.description);
      if (d) opt.description = d;
      const p = asText(o.preview);
      if (p) opt.preview = p;
      return [opt];
    });
    if (options.length) out.options = options;
  }
  return out;
}

const PERMISSION_OPTION_KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always'] as const;

export function readOption(o: unknown): PermissionOption | undefined {
  if (!isObject(o) || !nonEmpty(o.optionId)) return undefined;
  const id = o.optionId as string;
  const kind = (PERMISSION_OPTION_KINDS as readonly unknown[]).includes(o.kind)
    ? (o.kind as PermissionOption['kind'])
    : id.startsWith('reject')
      ? 'reject_once'
      : 'allow_once';
  return { optionId: id, name: asText(o.name) ?? '', kind };
}

export function readAnswers(a: unknown): Record<string, string[]> | undefined {
  if (!isObject(a)) return undefined;
  const out: Record<string, string[]> = Object.create(null);
  let any = false;
  for (const [k, v] of Object.entries(a)) {
    if (!Array.isArray(v) || !questionId(k)) continue;
    out[k] = v.filter((x): x is string => typeof x === 'string');
    any = true;
  }
  return any ? out : undefined;
}

// ---- item ids, metadata, and normalization helpers ----

/** The id of the item of a tool call: its call id in a namespace of its
 * own, apart from the host's items (permission:…, question:…), the
 * messages' and the notices', whatever an agent names its calls. */
export const toolItemId = (toolCallId: string): string => `tool:${toolCallId}`;

/** The id of the user's message a client named (its clientId), or a
 * queued message the host named. */
export const clientItem = (clientId: string) => `message:user:c:${clientId}`;
export const queuedItem = (message: string) => `message:user:q:${message}`;

/** Blocks with another one added: text after text joins it. */
export function appendBlock(blocks: readonly ContentBlock[], block: ContentBlock): ContentBlock[] {
  const last = blocks[blocks.length - 1];
  if (last?.type === 'text' && block.type === 'text' && !('_meta' in last) && !('_meta' in block))
    return [...blocks.slice(0, -1), { ...last, text: last.text + block.text }];
  return [...blocks, block];
}

export const concat = (a: readonly ContentBlock[], b: readonly ContentBlock[]) => b.reduce(appendBlock, a as ContentBlock[]);

/** The marks of a chunk under the product's slug in `_meta` (truncated: its
 * text was cut short), put on its block, where the view reads them. */
export function marked(block: ContentBlock, meta: unknown): ContentBlock {
  const own = isObject(meta) ? meta[APP_SLUG] : undefined;
  if (!isObject(own) || own.truncated !== true) return block;
  const prev = (block as { _meta?: unknown })._meta;
  const mine = isObject(prev) && isObject(prev[APP_SLUG]) ? prev[APP_SLUG] : {};
  const out = { ...block, _meta: { ...(isObject(prev) ? prev : {}), [APP_SLUG]: { ...mine, truncated: true } } };
  return out as ContentBlock;
}

/** A thought's tokens as the agent estimates them, from its update's
 * `_meta` under the product's slug: a whole number above 0, or none. */
export function estimatedTokens(meta: unknown): number | undefined {
  const own = isObject(meta) ? meta[APP_SLUG] : undefined;
  const n = isObject(own) ? own.estimatedTokens : undefined;
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.round(n) : undefined;
}

/** The members a value has under the product's slug in its `_meta` (ACP's
 * member for extensions): a block's or a tool call's marks. */
export function ownMeta(x: unknown): Record<string, unknown> | undefined {
  const meta = isObject(x) ? x._meta : undefined;
  const own = isObject(meta) ? meta[APP_SLUG] : undefined;
  return isObject(own) ? own : undefined;
}

/** Merges two `_meta` records without losing earlier fields under the
 * product's slug (e.g. `task_started` metadata preserved across `task_progress`
 * updates). */
export function mergeMeta(prev: Record<string, unknown> | undefined, next: Record<string, unknown>): Record<string, unknown> {
  if (!prev) return { ...next };
  const out: Record<string, unknown> = { ...prev, ...next };
  const prevOwn = isObject(prev[APP_SLUG]) ? (prev[APP_SLUG] as Record<string, unknown>) : undefined;
  const nextOwn = isObject(next[APP_SLUG]) ? (next[APP_SLUG] as Record<string, unknown>) : undefined;
  if (prevOwn && nextOwn) {
    const mergedOwn: Record<string, unknown> = { ...prevOwn, ...nextOwn };
    if (isObject(prevOwn.task) && isObject(nextOwn.task)) {
      mergedOwn.task = { ...(prevOwn.task as Record<string, unknown>), ...(nextOwn.task as Record<string, unknown>) };
    }
    if (isObject(prevOwn.subagent) && isObject(nextOwn.subagent)) {
      mergedOwn.subagent = { ...(prevOwn.subagent as Record<string, unknown>), ...(nextOwn.subagent as Record<string, unknown>) };
    }
    out[APP_SLUG] = mergedOwn;
  }
  return out;
}

/** Structured task / subagent / background-process metadata extracted from a
 * tool call's `_meta.<slug>` and `rawInput`. */
export function taskMeta(item: ToolItem): TaskMeta | undefined {
  const own = ownMeta({ _meta: item.meta });
  const rawTask = isObject(own?.task) ? (own.task as Record<string, unknown>) : undefined;
  const rawSub = isObject(own?.subagent) ? (own.subagent as Record<string, unknown>) : undefined;
  const processId = nonEmpty(own?.processId);
  const rawInput = isObject(item.rawInput) ? item.rawInput : undefined;
  const runInBg = rawInput?.run_in_background === true || rawInput?.runInBackground === true;
  const codexAgentPath = nonEmpty(rawInput?.agentPath) ?? nonEmpty(rawSub?.agentPath);
  const codexThreadId = nonEmpty(rawSub?.threadId);
  const codexCollabTool = nonEmpty(rawSub?.tool) ?? (rawInput?.tool === 'spawnAgent' ? 'spawnAgent' : undefined);
  if (!rawTask && !rawSub && !processId && !runInBg && !codexAgentPath && !codexCollabTool) return undefined;

  const out: TaskMeta = {};
  const taskId = nonEmpty(rawTask?.taskId) ?? nonEmpty(rawTask?.task_id) ?? nonEmpty(rawTask?.id) ?? codexThreadId ?? processId;
  if (taskId) out.taskId = taskId;
  const type = nonEmpty(rawTask?.type) ?? (runInBg ? 'local_bash' : rawSub || codexAgentPath || codexCollabTool ? 'subagent' : undefined);
  if (type) out.type = type;
  const description = nonEmpty(rawTask?.description);
  if (description) out.description = description;
  const lastTool = nonEmpty(rawTask?.lastTool) ?? nonEmpty(rawTask?.last_tool_name);
  if (lastTool) out.lastTool = lastTool;
  const tokens = count(rawTask?.tokens);
  if (tokens !== undefined && tokens > 0) out.tokens = tokens;
  const toolUses = count(rawTask?.toolUses);
  if (toolUses !== undefined && toolUses > 0) out.toolUses = toolUses;
  const durationMs = count(rawTask?.durationMs);
  if (durationMs !== undefined && durationMs > 0) out.durationMs = durationMs;
  const summary = nonEmpty(rawTask?.summary);
  if (summary) out.summary = summary;
  if (rawTask?.backgrounded === true || rawTask?.is_backgrounded === true || type === 'local_bash' || runInBg || processId !== undefined) {
    out.backgrounded = true;
  }
  if (rawTask?.stoppable === true) out.stoppable = true;
  else if (rawTask?.stoppable === false) out.stoppable = false;
  const subagentType =
    nonEmpty(rawTask?.subagentType) ?? nonEmpty(rawTask?.subagent_type) ?? codexAgentPath ?? (codexCollabTool ? 'subagent' : undefined);
  if (subagentType) out.subagentType = subagentType;
  const parentTaskId = nonEmpty(rawTask?.parentTaskId) ?? nonEmpty(rawTask?.parent_task_id);
  if (parentTaskId) out.parentTaskId = parentTaskId;
  const error = nonEmpty(rawTask?.error);
  if (error) out.error = error;
  if (processId) out.processId = processId;
  return out;
}

/** Reads well-formed async follow-up questions from `_meta.<slug>.questions`. */
export function readFollowUpQuestions(v: unknown): AsyncFollowUpQuestion[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: AsyncFollowUpQuestion[] = [];
  for (const raw of v.slice(0, MAX_LIST.questions)) {
    if (!isObject(raw)) continue;
    const title = asText(raw.title)?.trim();
    if (!title) continue;
    const options = Array.isArray(raw.options)
      ? raw.options
          .slice(0, MAX_LIST.options)
          .map((o) => (typeof o === 'string' ? o.trim() : ''))
          .filter(Boolean)
      : [];
    out.push(options.length ? { title, options } : { title });
  }
  return out.length ? out : undefined;
}

export const withAt = <T extends Item>(item: T, at: unknown): T => (typeof at === 'string' && at ? { ...item, at } : item);

/** A tool call's content with live output added: text after text joins
 * it. */
export function appendOutput(prev: readonly ToolCallContent[], more: readonly ToolCallContent[]): ToolCallContent[] {
  const out = prev.slice();
  for (const x of more) {
    const last = out[out.length - 1];
    if (
      x.type === 'content' &&
      x.content.type === 'text' &&
      last?.type === 'content' &&
      last.content.type === 'text' &&
      !('_meta' in last.content) &&
      !('_meta' in x.content)
    )
      out[out.length - 1] = { type: 'content', content: { ...last.content, text: last.content.text + x.content.text } };
    else out.push(x);
  }
  return out;
}

/** A tool call after a call or an update of it: present members replace
 * the call's (a call for an id an update made first does not take a
 * settled status back); a live update adds its text output to the call's. */
export function applyTool(prev: ToolItem | undefined, id: string, u: ToolCall | ToolCallUpdate, live: boolean): ToolItem {
  const call = u.sessionUpdate === 'tool_call';
  const next: ToolItem = prev ? { ...prev } : { kind: 'tool', id, title: '', content: [], locations: [] };
  if (typeof u.title === 'string' && (u.title || !prev)) next.title = u.title;
  if (isToolKind(u.kind)) next.toolKind = u.kind;
  if (isToolStatus(u.status) && !(call && prev && settled(prev.status))) next.status = u.status;
  if (Array.isArray(u.content)) {
    const content = u.content.filter(isToolContent);
    if (live && !call) next.content = appendOutput(prev?.content ?? [], content);
    else if (!call || content.length || !prev) next.content = content;
  }
  if (Array.isArray(u.locations)) {
    const locations = u.locations.filter(isLocation);
    if (!call || locations.length || !prev) next.locations = locations;
  }
  if (u.rawInput !== undefined) next.rawInput = u.rawInput;
  if (u.rawOutput !== undefined) next.rawOutput = u.rawOutput;
  const meta = (u as { _meta?: unknown })._meta;
  if (isObject(meta)) next.meta = mergeMeta(prev?.meta, meta);
  return next;
}

export const isUserMessage = (it: Item | undefined): it is MessageItem => it?.kind === 'message' && it.role === 'user';
export const sameText = (a: MessageItem, b: readonly ContentBlock[]) =>
  a.content.length === b.length && blocksText(a.content) === blocksText(b);

export const NOTICE_METHODS: readonly string[] = [
  ...Object.values(NOTICES),
  CHAT_NOTICES.handedOff,
  CHAT_NOTICES.restarted,
  CHAT_NOTICES.imported,
  CHAT_NOTICES.untrustedFolder,
  CHAT_NOTICES.fullAccessOff,
  CHAT_NOTICES.forked,
  CHAT_NOTICES.switched,
  CHAT_NOTICES.rewound,
  STOPPED,
];
