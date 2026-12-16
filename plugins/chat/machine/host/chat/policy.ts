// Permission mode policies, bounds, protocol error helpers, and pure event
// inspection predicates shared across Chat submodules.
import { randomBytes } from 'node:crypto';
import type { ChatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import type { Logger } from '../../../../../backend/shared/lib/log.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Adapter, ClientInfo, McpServer, Session } from '../../adapter.ts';
import type { AgentProcesses } from '../../agentproc.ts';
import type { Env } from '../env.ts';
import { capStderr, isWellFormed, lineOf } from '../events.ts';
import type { Journal } from '../journal.ts';

/** Narrow Host interface consumed by Chat (eliminates even type-only host <-> chat cycles). */
export interface ChatHost {
  readonly o: { readonly startTimeout: number; readonly callTimeout: number; readonly minute: number; readonly infoDelay: number };
  /** Instance data directory (<base>); managed bundles live in <base>/collab-config. */
  readonly baseDir: string;
  readonly logger: Logger;
  readonly procs: AgentProcesses;
  readonly client: ClientInfo;
  readonly journal: Journal;
  readonly signal: AbortSignal;
  readonly stopping: boolean;
  readonly changes: ReadonlyMap<string | undefined, number>;
  settings(): chat.ClampedHostSettings;
  spec(kind: string | undefined): { spec: ChatSpec; adapter: Adapter } | chat.ChatError;
  /** The collaboration MCP server of the agent session chat; undefined when
   * the host has none to give (HostOptionsBase.collabMcp). */
  collabMcp(chat: string): McpServer | undefined;
  checkCwd(cwd: string | undefined): Promise<chat.ChatError | undefined>;
  env(signal: AbortSignal): Promise<Env>;
  trusted(dir: string): Promise<boolean>;
  inTerminal(kind: string, cwd: string, session: string): Promise<chat.ChatError | null>;
  makeRoom(except: unknown): boolean;
  endSession(sess: Session | null, wait: boolean): Promise<void>;
  endLate(sess: Session): Promise<void>;
  broadcast(st: chat.ChatState): void;
  track(p: Promise<unknown>): void;
  wrote(n: number): void;
  pokeQuiet(): void;
}

/** The most bytes of the JSON of each of what an adapter states of a chat
 * (its configuration options, slash commands, usage): with it, the list of
 * all chats fits a line, and the journal's rows stay small. */
export const STATE_BYTES = 64 << 10;
/** The most queued messages a chat follows (the adapters queue far fewer). */
export const MAX_QUEUED = 256;
/** The permissions and questions that may wait in a chat; an agent that
 * asks more is answered that they were cancelled. */
export const MAX_PENDING = 64;
/** How often attaching brings what a handed off session did in a terminal
 * into the log (it may run the agent to ask). */
export const CATCH_UP_MS = 10_000;
/** How many of a chat's last prompts a prompt with the page's id of one of
 * them is known by: it was taken already, and is not sent again. */
export const MAX_CLIENT_IDS = 256;
/** The most bytes of events a host's journal may have waiting: past it a
 * chat whose event comes fails (the journal does not keep up). */
export const MAX_BACKLOG = 64 << 20;
/** Disposable streaming increments waiting behind journal writes. */
export const MAX_LIVE_EVENTS = 2048;
export const MAX_LIVE_BYTES = 8 << 20;

/** The form of an agent's session id the host takes: what the agents make
 * (UUIDs, their own ids), and nothing that could read as more than one
 * argument or an option. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/** Standard UUID (Claude transcript entry UUIDs / prompt UUIDs). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether ev represents a user turn in the chat log (direct User or a
 * queued message that the agent took). */
export const isUserTurn = (ev: chat.Event): boolean =>
  ev.t === chat.EventType.User || (ev.t === chat.EventType.Queued && ev.state === chat.QueuedState.Taken);

/** Whether content is a bare `/compact` slash command (should not consume a pending handoff seed). */
export function isBareCompact(content: readonly unknown[]): boolean {
  if (content.length !== 1) return false;
  const b = content[0] as { type?: unknown; text?: unknown } | null;
  return !!b && b.type === 'text' && typeof b.text === 'string' && b.text.trim() === '/compact';
}

/** Returns a real transcript entry UUID for ev (from entryUuid, or item when
 * it is itself a UUID), never API message/tool IDs such as msg_01.../toolu_01.... */
export function transcriptUuid(ev: chat.Event): string | undefined {
  if (ev.entryUuid && UUID_RE.test(ev.entryUuid)) return ev.entryUuid;
  if (ev.item && UUID_RE.test(ev.item)) return ev.item;
  return undefined;
}

/** Finds the first event index belonging to the user turn at userIdx: if an
 * adapter emitted Turn(start) (and the host's State/Info right after it)
 * immediately before a Queued(taken) event, returns that Turn(start) index. */
export function turnBoundaryIdx(parsed: readonly chat.Event[], userIdx: number): number {
  let idx = userIdx;
  if (parsed[userIdx]?.t !== chat.EventType.Queued) return idx;
  for (let i = userIdx - 1; i >= 0; i--) {
    const ev = parsed[i]!;
    if (ev.t === chat.EventType.State || ev.t === chat.EventType.Info) continue;
    if (ev.t === chat.EventType.Turn && ev.state === chat.TurnState.Start && !ev.parent) {
      idx = i;
    }
    break;
  }
  return idx;
}

/** Whether s may be a value of a chat's Options. */
export function validOption(s: string): boolean {
  return Buffer.byteLength(s) <= 256 && isWellFormed(s) && !/[\u0000-\u001f\u007f]/.test(s);
}

export const perr = (code: string, message: string): chat.ChatError => ({ code, message });
export const refuse = (code: string, message: string) => new chat.ChatProtoError(perr(code, message));

/** What waits when the chat's agent ends. */
export const errEnded = () => perr(chat.Code.Ended, "the chat's agent ended");

/** A new random id with a prefix: of a permission, a question, a queued
 * message. */
export const newID = (prefix: string): string => prefix + randomBytes(8).toString('hex');

/** Now, as the host keeps times: ms since the epoch. */
export const now = (): number => Date.now();

/** The protocol's error for what an adapter threw: its own when it is one,
 * else failed; a call that signal ended is the end it stands for. */
export function errorOf(e: unknown, signal?: AbortSignal): chat.ChatError {
  if (e instanceof chat.ChatProtoError) return capStderr({ ...e.error });
  if (signal?.aborted) {
    const r = signal.reason as { name?: string } | undefined;
    if (r?.name === 'TimeoutError') return perr(chat.Code.Failed, 'the agent did not answer in time');
    return perr(chat.Code.Ended, 'the chat ended');
  }
  const name = (e as { name?: string } | null)?.name;
  if (name === 'TimeoutError') return perr(chat.Code.Failed, 'the agent did not answer in time');
  if (name === 'AbortError') return perr(chat.Code.Ended, 'the chat ended');
  return perr(chat.Code.Failed, e instanceof Error ? e.message : String(e));
}

/** The mode option of a chat's configuration; undefined for none. */
export const modeOption = (config: readonly chat.ConfigOption[] | undefined): chat.ConfigOption | undefined =>
  config?.find((o) => o.category === chat.Category.Mode);

/** Whether mode gives the agent full access: full, or a value of the
 * chat's mode option its adapter marked full. */
export function fullMode(config: readonly chat.ConfigOption[] | undefined, mode: string): boolean {
  if (mode === chat.Mode.Full) return true;
  for (const o of config ?? []) {
    if (o.category !== chat.Category.Mode) continue;
    if (o.options.some((v) => v.value === mode && v.full)) return true;
  }
  return false;
}

/** The value of a mode option that takes an agent out of a full access it
 * took by itself: the mode it had before (prev), the chat's mode (want),
 * the default mode, or the first of its values that gives no full access;
 * "" when it has none. */
export function safeMode(o: chat.ConfigOption, prev: string, want: string): string {
  const ok = (v: string) => v !== '' && v !== chat.Mode.Full && o.options.some((x) => x.value === v && !x.full);
  for (const v of [prev, want, chat.Mode.Default, 'ask']) if (ok(v)) return v;
  for (const x of o.options) if (ok(x.value)) return x.value;
  return '';
}

/** Whether v's JSON is at most STATE_BYTES. */
export function fits(v: unknown): boolean {
  const l = lineOf(v);
  return l !== null && Buffer.byteLength(l) <= STATE_BYTES;
}

/** Whether a member an adapter states of the chat is taken: one that fits,
 * or none, which takes the last one away (the last task ended, the
 * commands or the usage gone). */
export function takes(v: unknown): boolean {
  return v === undefined || fits(v);
}

/** Validates an optional prompt delivery mode; returns an error if unknown. */
export function checkDelivery(delivery: string | undefined): chat.ChatError | undefined {
  if (
    delivery !== undefined &&
    delivery !== chat.Delivery.Queue &&
    delivery !== chat.Delivery.Steer &&
    delivery !== chat.Delivery.Interrupt
  ) {
    return perr(chat.Code.BadRequest, 'delivery: queue, steer or interrupt');
  }
  return undefined;
}

/** Whether a mode value corresponds to accept-edits auto-approval of file edits. */
export function isAcceptEditsMode(value: string): boolean {
  return value === chat.Mode.AcceptEdits || value === 'accept-edits' || value === 'accept_edits';
}

/** The ways of history. */
export const Way = {
  /** The session's whole conversation (a new chat's import). */
  ImportAll: 0,
  /** What the session did in a terminal after the log's last item, as the
   * chat's agent starts. */
  CatchUpStart: 1,
  /** The same for an attach, while no agent runs or starts. */
  CatchUpAttach: 2,
} as const;
export type Way = (typeof Way)[keyof typeof Way];
