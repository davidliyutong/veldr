// Shared constants, types, error/version mappers, handshake helpers, and
// concurrency primitives for the Codex app-server session.
import { randomBytes } from 'node:crypto';
import { NAME, SLUG } from '../../../../backend/shared/lib/brand.ts';
import { waitMs } from '../../../../backend/shared/lib/wait.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { ChatProtoError, Code, EventType, Mode, type ChatError, type Event } from '../../../../backend/shared/proto/chatproto/index.ts';
import { OPTION_ALLOW_ONCE, OPTION_ALLOW_SESSION, OPTION_REJECT_ONCE, planOptions, type ClientInfo } from '../adapter.ts';
import type { AgentProcess, StopTiming } from '../agentproc.ts';
import type { ClientRequests, Model, ServerNotificationMethod, ServerRequests, ThreadItem } from './appserver.gen.ts';
import { Models, modelListParams } from './config.ts';
import { cutText, isObj, type Obj } from './mapping.ts';
import { AbortedError, ClosedError, Conn, METHOD_NOT_FOUND, RpcError, type ServerRequest } from './rpc.ts';

/** A session's times, in milliseconds; shorter in tests. */
export interface CodexTiming extends StopTiming {
  /** Bounds starting the app-server and its thread, whatever the start's
   * signal allows. */
  start: number;
  /** How long a command may still run after the turn was interrupted
   * (Codex does not stop it) before the app-server is started again,
   * which ends it. */
  interruptGrace: number;
  /** How often a turn's usage reaches the host at most; the end of a turn
   * sends it in any case. */
  usageEvery: number;
}

/** The app-server has grace (2 s) to exit once its input is closed before
 * its group gets SIGTERM, term (5 s) more before SIGKILL: Codex killed
 * outright leaves its shell snapshots in ~/.codex/shell_snapshots. */
export const CODEX_TIMING: CodexTiming = { start: 60_000, interruptGrace: 2000, usageEvery: 5000, grace: 2000, term: 5000, drain: 1000 };

/** The prompt that has an approved plan carried out, as Codex's own client
 * words it. */
export const IMPLEMENT_PLAN = 'Implement the plan.';

/** The answers of a permission the host shows for Codex, which has none of
 * its own. */
export const PERMISSION_OPTIONS: chat.PermissionOption[] = [
  { optionId: OPTION_ALLOW_ONCE, name: 'Allow', kind: chat.OptionKind.AllowOnce },
  { optionId: OPTION_ALLOW_SESSION, name: 'Allow for this session', kind: chat.OptionKind.AllowAlways },
  { optionId: OPTION_REJECT_ONCE, name: 'Reject', kind: chat.OptionKind.RejectOnce },
];

/** The default plan approval options (without full access). */
export const PLAN_OPTIONS: chat.PermissionOption[] = planOptions([Mode.Default, Mode.AcceptEdits]);

/** Plan approval options for Codex: includes full access when allowed and
 * places preferred (the pre-plan permission mode) first as the primary choice. */
export const codexPlanOptions = (allowFull: boolean, preferred?: string): chat.PermissionOption[] =>
  planOptions(allowFull ? [Mode.Default, Mode.AcceptEdits, Mode.Full] : [Mode.Default, Mode.AcceptEdits], preferred);

/** The methods of the app-server's requests. */
export const M = {
  CommandApproval: 'item/commandExecution/requestApproval',
  FileChangeApproval: 'item/fileChange/requestApproval',
  RequestUserInput: 'item/tool/requestUserInput',
  McpElicitation: 'mcpServer/elicitation/request',
  PermissionsApproval: 'item/permissions/requestApproval',
  DynamicToolCall: 'item/tool/call',
} as const satisfies Record<string, keyof ServerRequests>;

/** The notifications that show nothing the conversation needs: the items
 * tell it. */
export const QUIET = new Set<string>([
  'thread/started',
  'thread/status/changed',
  'thread/settings/updated',
  'thread/readState/changed',
  'thread/goal/cleared',
  'thread/goal/updated',
  'turn/diff/updated',
  'turn/moderationMetadata',
  'turn/plan/updated',
  'item/reasoning/textDelta',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'hook/started',
  'hook/completed',
  'mcpServer/startupStatus/updated',
  'configWarning',
  'warning',
  'deprecationNotice',
  'remoteControl/status/changed',
  'account/updated',
  'skills/changed',
  'thread/compacted',
] satisfies ServerNotificationMethod[]);

/** What Codex 0.171.0 answers a thread/resume of a thread another process
 * of Codex has open ("thread <id> already has an active writer", "... a live
 * local writer"). */
export const ACTIVE_WRITER = ['already has an active writer', 'already has a live local writer'];

/** Bounds the maps of the tool calls that started and did not complete and
 * of the subagents' threads a session keeps (an app-server that never
 * completes what it starts would grow them without end): beyond it the
 * oldest goes. A call forgotten is not marked cancelled at its turn's end
 * nor given its output's increments; a thread forgotten is its own parent. */
export const MAX_TRACKED = 4096;
export const MAX_QUEUE = 16;
export const BACKGROUND_POLL_MS = 2000;

/** Sets k to v in m, the oldest entry going when m holds MAX_TRACKED. */
export function setBounded<K, V>(m: Map<K, V>, k: K, v: V): void {
  if (!m.has(k) && m.size >= MAX_TRACKED) m.delete(m.keys().next().value as K);
  m.set(k, v);
}

export const perr = (code: string, message: string): ChatProtoError => new ChatProtoError({ code, message });
export const errEnded = (): ChatProtoError => perr(Code.Ended, 'the session ended');

export const newID = (): string => 'm' + randomBytes(8).toString('hex');

/** An error of a request as the host's: Codex's answers about threads that
 * are not there are not_found, those about a thread another Codex writes (a
 * terminal's) in_terminal. */
export function callError(err: unknown): ChatError {
  if (err instanceof ChatProtoError) return { ...err.error };
  if (err instanceof RpcError) {
    let code: string = Code.Failed;
    if (['no rollout found', 'thread not found', 'thread not loaded', 'invalid thread id'].some((p) => err.message.startsWith(p)))
      code = Code.NotFound;
    if (ACTIVE_WRITER.some((p) => err.message.includes(p))) code = Code.InTerminal;
    return { code, message: err.message };
  }
  if (err instanceof ClosedError) return { code: Code.Ended, message: 'the app-server is gone' };
  if (err instanceof AbortedError) return { code: Code.Ended, message: 'the call was given up' };
  return { code: Code.Failed, message: (err as Error)?.message ?? String(err) };
}

/** Why a start failed: the app-server's own error, or its end with what it
 * wrote to its standard error. */
export function startError(proc: AgentProcess, err: unknown): ChatError {
  if (err instanceof ChatProtoError) return { ...err.error };
  const stderr = proc.stderr();
  const withStderr = (e: ChatError): ChatError => (stderr ? { ...e, stderr } : e);
  if (err instanceof ClosedError) return withStderr({ code: Code.StartFailed, message: 'the app-server ended' });
  if (err instanceof AbortedError) return withStderr({ code: Code.StartFailed, message: 'the app-server did not answer in time' });
  return callError(err);
}

/** The version a user agent "<name>/<version> (...)" states. */
export function agentVersion(ua: unknown): string {
  if (typeof ua !== 'string') return '';
  const slash = ua.indexOf('/');
  if (slash < 0) return '';
  return cutText(ua.slice(slash + 1).split(' ')[0]!, 64);
}

/** The handshake; resolves with the app-server's version (from its user
 * agent). */
export async function initialize(c: Conn, client: ClientInfo, signal: AbortSignal): Promise<string> {
  const res = await c.call(
    'initialize',
    {
      clientInfo: { name: SLUG, title: client.name || NAME, version: client.version || '0' },
      // requestAttestation is required: there is none to give.
      capabilities: { experimentalApi: true, requestAttestation: false },
    },
    signal,
  );
  c.notify('initialized');
  return agentVersion(isObj(res) ? res.userAgent : undefined);
}

/** The models model/list offers (the hidden ones left out); none when it
 * fails unless strict is true (Op.Models). */
export async function listModels(c: Conn, signal: AbortSignal, logf: (l: string) => void, strict = false): Promise<Models> {
  const out: Model[] = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    let res: ClientRequests['model/list']['result'];
    try {
      res = await c.call('model/list', modelListParams(cursor), signal);
    } catch (e) {
      if (strict) throw e;
      logf(`model/list: ${(e as Error).message}`);
      break;
    }
    for (const m of Array.isArray(res?.data) ? res.data : []) if (isObj(m) && !m.hidden && Models.slug(m) !== '') out.push(m);
    if (!res?.nextCursor) break;
    cursor = res.nextCursor;
  }
  return new Models(out);
}

/** Refuses a start without a sign-in Codex needs. */
export async function checkAccount(c: Conn, signal: AbortSignal): Promise<void> {
  let res: ClientRequests['account/read']['result'];
  try {
    res = await c.call('account/read', { refreshToken: false }, signal);
  } catch {
    return;
  }
  if (isObj(res) && res.requiresOpenaiAuth && (res.account === undefined || res.account === null))
    throw perr(Code.AuthRequired, 'Codex is not signed in');
}

/** The answer of a request of the app-server the user does not answer:
 * approvals cancelled, questions unanswered, MCP elicitations declined,
 * extra permissions not granted, dynamic tools (the session registers none)
 * failed; tokens and attestations (the session has none to give) and what
 * the adapter does not know get "method not found". */
export function refuse(r: ServerRequest): void {
  switch (r.method) {
    case M.CommandApproval:
    case M.FileChangeApproval:
      return r.reply({ decision: 'cancel' } satisfies ServerRequests[typeof M.CommandApproval]['result']);
    case M.RequestUserInput:
      return r.reply({ answers: {} } satisfies ServerRequests[typeof M.RequestUserInput]['result']);
    case M.McpElicitation:
      return r.reply({ action: 'decline', content: null, _meta: null } satisfies ServerRequests[typeof M.McpElicitation]['result']);
    case M.PermissionsApproval:
      return r.reply({ permissions: {}, scope: 'turn' } satisfies ServerRequests[typeof M.PermissionsApproval]['result']);
    case M.DynamicToolCall:
      return r.reply({
        contentItems: [{ type: 'inputText', text: 'This client has no such tool.' }],
        success: false,
      } satisfies ServerRequests[typeof M.DynamicToolCall]['result']);
  }
  r.fail(METHOD_NOT_FOUND, 'method not found: ' + cutText(r.method, 128));
}

/** A prompt the session queued or steered into a running turn. */
export interface Message {
  content: unknown[];
  handoffContext?: string;
  message: string;
  clientId: string;
}

export const wireBlocks = (content: unknown[], handoffContext?: string): unknown[] =>
  handoffContext ? [{ type: 'text', text: handoffContext }, ...content] : content;

/** A tool call of an item that started and did not complete. */
export interface OpenItem {
  type: string;
  item: ThreadItem;
  parent: string;
  /** The stored state of its tool call. */
  last: Obj;
  /** The log has it in progress (not cancelled at its turn's end). */
  shown: boolean;
}

/** A subagent's thread: the tool call that started it and its live run state. */
export interface Child {
  call: string;
  parent: string;
  state: Obj;
  agentPath: string;
  turnId: string;
  running: boolean;
  startedAt?: string;
}

/** A request of the app-server that waits for the user. */
export interface Pending {
  ac: AbortController;
  /** The app-server settled it on its own (serverRequest/resolved). */
  resolved: boolean;
  /** Non-blocking requestUserInput: survives Turn.End and does not block. */
  async?: boolean;
}

/** A plan's approval being asked, after the end of the turn that made the
 * plan (the host cancels what was asked before a turn's end). */
export interface PlanAsk {
  ac: AbortController;
  done: Promise<void>;
  /** A prompt came instead of an answer (or the session ended): the plan is
   * not carried out. */
  superseded: boolean;
}

/** An app-server process of the session and the connection to it. */
export interface AppServer {
  serial: number;
  proc: AgentProcess;
  conn: Conn;
}

/** One holder at a time, in the order they asked. */
export class Lock {
  private held = false;
  private readonly waiters: Array<() => void> = [];

  /** Resolves true once the caller holds the lock; false when signal ended
   * first. */
  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (!this.held) {
      this.held = true;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const take = () => {
        signal?.removeEventListener('abort', give);
        resolve(true);
      };
      const give = () => {
        const i = this.waiters.indexOf(take);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(false);
      };
      signal?.addEventListener('abort', give, { once: true });
      this.waiters.push(take);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.held = false;
  }
}

/** Resolves once p settles or signal ends; rejects with the call given up
 * in the latter case. */
export function until<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new AbortedError(signal.reason));
  return new Promise((resolve, reject) => {
    const abort = () => reject(new AbortedError(signal.reason));
    signal.addEventListener('abort', abort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', abort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(e);
      },
    );
  });
}

export const sleep = async (ms: number, signal: AbortSignal): Promise<void> => {
  try {
    await waitMs(ms, signal);
  } catch (e) {
    throw new AbortedError(e);
  }
};

/** Whether a prompt is the slash command /compact. */
export function isCompact(content: unknown[]): boolean {
  if (content.length !== 1) return false;
  const b = content[0];
  return isObj(b) && b.type === 'text' && typeof b.text === 'string' && b.text.trim() === '/compact';
}

export function queuedEvent(m: Message, state: string, content: boolean): Event {
  return {
    t: EventType.Queued,
    ...(content ? { content: m.content } : {}),
    ...(m.clientId ? { clientId: m.clientId } : {}),
    ...(m.message ? { message: m.message } : {}),
    state,
  };
}

export const userEvent = (m: Message): Event => ({
  t: EventType.User,
  content: m.content,
  ...(m.clientId ? { clientId: m.clientId } : {}),
});

/** The key of a request that waits: its app-server's and its id's. */
export const pendingKey = (srv: AppServer, id: string): string => `${srv.serial}/${id}`;
